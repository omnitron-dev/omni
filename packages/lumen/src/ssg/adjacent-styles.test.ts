import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { expect, it } from 'vitest';
import { parseDocument } from '@omnitron-dev/lumen-ast';
import { defineLumenConfig } from '../config/define.js';
import { CorpusGraph } from '../corpus/graph.js';
import { prepareHtmlPage } from './assemble-html.js';
import { adjacentClientStyle, buildClientAssets } from './client-build.js';
import { buildStaticSite } from './ssg-engine.js';

it('runs the SSR style handoff before shared initial modules and keeps examples lazy', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'lumen-startup-'));
  try {
    // Each lazy example shares a different part of the actual initial UI.
    // A fixture without these imports would never split out Emotion's cache.
    const ui = JSON.stringify(fileURLToPath(import.meta.resolve('@omnitron-dev/prism/ui')));
    const widgets = ['Box', 'Stack', 'TextField', 'Button', 'Accordion', 'IconButton'];
    for (const widget of widgets) {
      writeFileSync(join(rootDir, `later-${widget}.js`),
        `export { ${widget} } from ${ui}; export const example = 'lazy-body-${widget}'`);
    }
    writeFileSync(join(rootDir, 'client.js'),
      `import { ${widgets.join(',')} } from ${ui}; window.register(${widgets.join(',')});` +
      "window.catalog = () => import('./catalog.js');");
    writeFileSync(join(rootDir, 'catalog.js'),
      "export const items = import.meta.glob('./later-*.js');");
    const config = defineLumenConfig({ title: 'Fixture', clientEntry: 'client.js', externalSsrStyles: true });
    const { scripts, preloads, assets } = await buildClientAssets(rootDir, config);
    expect(scripts).toHaveLength(1);
    const initial = [...preloads, ...scripts].map(name => String(assets.get(name)));
    const handoff = initial.find(code => code.includes('style[data-lumen-ssr]')) ?? '';
    const start = handoff.indexOf('style[data-lumen-ssr]');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(handoff.indexOf('style[data-emotion^=')).toBeGreaterThan(start);
    for (const widget of widgets) {
      expect(initial.some(code => code.includes('lazy-body-' + widget))).toBe(false);
      expect([...assets.values()].some(code => String(code).includes('lazy-body-' + widget))).toBe(true);
    }
    expect(preloads.length).toBeLessThanOrEqual(1);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

it('publishes adjacent site styles once without breaking lazy imports, base paths or integrity', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'lumen-adjacent-'));
  try {
    const graph = new CorpusGraph();
    for (const id of ['first', 'second']) {
      graph.addDocument({
        id, path: id + '.md', title: id, hash: id, anchors: [], mathObjects: [], backlinks: [],
        ast: await parseDocument('# Title\n\nHello'),
      });
    }
    writeFileSync(join(rootDir, 'client.js'), "import './root.css';window.next=()=>import('./later.js')");
    writeFileSync(join(rootDir, 'later.js'), "import './lazy.css';export const value=42");
    writeFileSync(join(rootDir, 'lazy.css'), '.secondary{color:blue}');
    writeFileSync(join(rootDir, 'root.css'), '.probe{color:red}');
    const config = defineLumenConfig({
      title: 'Fixture', baseUrl: '/kb/', clientEntry: 'client.js', externalSsrStyles: true,
      singleClientStylesheet: true,
    });
    const { assets, pages, manifest } = await buildStaticSite(graph, config, { rootDir });
    const sheets = [...assets.keys()].filter(asset => /^assets\/(?!lumen-ssr\.).*\.css$/.test(asset));
    expect(sheets).toEqual([expect.stringMatching(/^assets\/lumen-styles\./)]);
    const sheet = sheets[0]!;
    const css = assets.get(sheet)!;
    expect(css).toContain('.probe');
    expect(css).toContain('.secondary');
    expect(manifest[sheet]).toMatchObject({ sri: 'sha256-' + createHash('sha256').update(css).digest('base64') });
    expect(pages.size).toBe(2);
    for (const html of pages.values()) {
      expect(html.match(/rel="stylesheet"/g)).toHaveLength(1);
      expect(html).toContain('href="/kb/' + sheet + '"');
    }
    for (const [path, body] of assets) {
      if (path.startsWith('assets/') && path.endsWith('.js')) {
        expect(Buffer.from(body).toString()).not.toMatch(/assets\/[^"']+\.css/);
      }
    }
    writeFileSync(join(rootDir, 'later.js'), 'export const value=42');
    const ordinary = await buildStaticSite(graph, { ...config, singleClientStylesheet: false }, { rootDir });
    for (const html of ordinary.pages.values()) expect(html.match(/rel="stylesheet"/g)).toHaveLength(2);
    for (const options of [{ clientStyles: ['extra.css'] }, { serverStyles: ['extra.css'] }]) {
      const split = await buildStaticSite(graph, config, { rootDir, ...options });
      for (const html of split.pages.values()) {
        const links = Array.from(html.matchAll(/<link rel="stylesheet" href="\/kb\/([^"]+)/g), hit => hit[1]!);
        expect(links).toHaveLength(3);
        expect(links[1]).toBe('extra.css');
        expect(split.assets.get(links[0]!)).not.toContain('.probe');
        expect(split.assets.get(links[2]!)).toContain('.probe');
      }
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

it('exposes only emitted client binaries to a layout at their actual stylesheet URLs', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'lumen-font-'));
  try {
    const font = Buffer.alloc(6000, 42);
    writeFileSync(join(rootDir, 'client.js'), "import './type.css'");
    writeFileSync(join(rootDir, 'type.css'), '@font-face{font-family:test;src:url(./type.woff2)}.icon{background:url(./dot.png)}');
    writeFileSync(join(rootDir, 'type.woff2'), font);
    writeFileSync(join(rootDir, 'dot.png'), 'small');
    const source = (name: string) => pathToFileURL(join(rootDir, name));
    const graph = new CorpusGraph();
    graph.addDocument({
      id: 'home', path: 'index.md', title: 'Home', hash: 'home', anchors: [], mathObjects: [], backlinks: [],
      ast: await parseDocument('# Home'),
    });
    const config = defineLumenConfig({
      title: 'Fixture', baseUrl: '/manual', clientEntry: 'client.js', externalSsrStyles: true,
      singleClientStylesheet: true, theme: {
        layout: ({ clientAssetUrl, children }) => {
          expect(clientAssetUrl?.(source('dot.png'))).toBeUndefined();
          expect(clientAssetUrl?.(source('unused/type.woff2'))).toBeUndefined();
          expect(clientAssetUrl?.(source('client.js'))).toBeUndefined();
          return createElement('main', null, createElement('link', {
            rel: 'preload', as: 'font', href: clientAssetUrl?.(source('type.woff2')), crossOrigin: 'anonymous',
          }), children);
        },
      },
    });
    const { assets, pages } = await buildStaticSite(graph, config, { rootDir });
    const fonts = [...assets.keys()].filter(path => path.endsWith('.woff2'));
    expect(fonts).toHaveLength(1);
    expect(Buffer.from(assets.get(fonts[0]!)!)).toEqual(font);
    const href = '/manual/' + fonts[0]!;
    const html = [...pages.values()][0]!;
    expect(html.split('</head>')[0]).toContain('href="' + href + '"');
    expect(html.match(/as="font"/g)).toHaveLength(1);
    expect([...assets.values()].some(body => typeof body === 'string' && body.includes('url(' + href + ')'))).toBe(true);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

it('retains sheets whose URLs, leading rules or dependants prevent concatenation', () => {
  const path = 'assets/app.hash.css';
  const css = '.probe{background:url(./dot.png)}';
  const assets = new Map<string, string | Uint8Array>([[path, css], ['elsewhere/app.css', css]]);
  expect(adjacentClientStyle([path], assets)).toEqual({ path, css });
  expect(adjacentClientStyle(['elsewhere/app.css'], assets)).toBeUndefined();
  expect(adjacentClientStyle([path, 'other.css'], assets)).toBeUndefined();
  for (const reference of [path, new TextEncoder().encode('app.hash.css')]) {
    assets.set('assets/lazy.js', reference);
    expect(adjacentClientStyle([path], assets)).toBeUndefined();
  }
  for (const prefix of ['\uFEFF', '@import "a.css";', '@i\\6d port "a.css";', '@namespace url(x);', '@charset "utf-8";', '/*# sourceMappingURL=a */']) {
    expect(adjacentClientStyle([path], new Map([[path, prefix + css]]))).toBeUndefined();
  }
});

it('requests critical SSR styles before modules without moving the Emotion nodes or bypassing head policies', () => {
  const render = (first: string) => prepareHtmlPage({
    title: 'Example',
    contentHtml: '<style data-emotion="css first">' + '.x{color:red}'.repeat(60) + '</style>',
    writeStyle: () => '/assets/critical.css',
    extraHead: [first, '<link rel="modulepreload" href="/module.js">'],
  }).tail;
  const tail = render('');
  expect(tail.match(/as="style"/g)).toHaveLength(1);
  expect(tail.indexOf('as="style"')).toBeLessThan(tail.indexOf('modulepreload'));
  expect(tail.indexOf('data-lumen-ssr')).toBeGreaterThan(tail.indexOf('modulepreload'));
  for (const tag of ['<base href="/kb/">', '<meta http-equiv="Content-Security-Policy" content="style-src self">',
    '<meta name="referrer" content="no-referrer">']) {
    const guarded = render(tag);
    expect(guarded.indexOf('as="style"')).toBeGreaterThan(guarded.indexOf(tag));
  }
});
