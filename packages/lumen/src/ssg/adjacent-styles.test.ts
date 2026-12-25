import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parseDocument } from '@omnitron-dev/lumen-ast';
import { defineLumenConfig } from '../config/define.js';
import { CorpusGraph } from '../corpus/graph.js';
import { prepareHtmlPage } from './assemble-html.js';
import { adjacentClientStyle } from './client-build.js';
import { buildStaticSite } from './ssg-engine.js';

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
    expect(manifest[sheet]!.sri).toBe('sha256-' + createHash('sha256').update(css).digest('base64'));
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
