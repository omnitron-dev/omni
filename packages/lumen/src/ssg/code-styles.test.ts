import { createRequire } from 'node:module';
import { createElement } from 'react';
import { expect, it } from 'vitest';
import { parseDocument } from '@omnitron-dev/lumen-ast';
import { defineLumenConfig } from '../config/define.js';
import { CorpusGraph } from '../corpus/graph.js';
import { computeContentHash, computeSriHash } from '../manifest/hashing.js';
import { CodeStyles } from './code-styles.js';
import { buildStaticSite } from './ssg-engine.js';

// Keep the SSR runner in Node. Only the finished HTML needs a DOM.
const { JSDOM }: { JSDOM: new (html: string) => { window: Window } } = createRequire(import.meta.url)('jsdom');

function tokenRuns(document: Document, rules: Map<string, string>) {
  const code = document.querySelector('pre code')!;
  const style = document.defaultView!.getComputedStyle(document.querySelector('pre')!);
  const base = code.hasAttribute('data-lt')
    ? ['--shiki-light', '--shiki-dark'].map(key => key + ':' + style.getPropertyValue(key)).join(';') : '';
  return [...code.querySelectorAll('.line')].map(line => {
    const runs: { text: string; style: string }[] = [];
    for (const node of line.childNodes) {
      const element = node.nodeType === 1 ? node as Element : undefined;
      const id = element?.getAttribute('data-lt');
      const style = (id ? rules.get(id)! : element?.getAttribute('style') ?? base).toLowerCase();
      const previous = runs.at(-1);
      if (previous?.style === style) previous.text += node.textContent;
      else runs.push({ text: node.textContent!, style });
    }
    return runs;
  });
}

it('only publishes selected literal Shiki declarations, with a distinct ID per complete style', () => {
  const palette = new CodeStyles();
  const pair = '--shiki-light:#445;--shiki-dark:#ddeeff';
  const italic = pair + ';--shiki-light-font-style:italic;--shiki-dark-font-weight:700';
  const underline = pair + ';--shiki-dark-text-decoration:underline line-through';
  const id = palette.write(italic)!;
  expect(palette.write(italic)).toBe(id);
  expect(palette.write(underline)).not.toBe(id);
  expect(palette.write(pair)).not.toBe(id);
  for (const invalid of [
    'color:red', '--shiki-light:#fff', '--shiki-light:#12345;--shiki-dark:#123',
    pair + ';--shiki-light-bg:#fff;--shiki-dark-bg:#24292e',
    pair + ';--other:blue', pair + ';--shiki-light-font-style:italic}body{color:red',
    pair + ';--shiki-light-font-weight:url(/file)', pair + ';--shiki-dark-text-decoration:var(--other)',
    pair + ';--shiki-light-font-style:italic!important', pair + '\n',
  ]) expect(palette.write(invalid)).toBeUndefined();
  palette.markUsed(id);
  expect(palette.css()).toBe(`.shiki span[data-lt="${id}"]{${italic}}\n`);
});

it('only shares complete literal foreground and background pairs on code block roots', () => {
  const palette = new CodeStyles();
  const pair = '--shiki-light:#123;--shiki-dark:#445566';
  const root = pair + ';--shiki-light-bg:#fffa;--shiki-dark-bg:#112233ee';
  const alternate = root.replace('#fffa', '#fff');
  for (const invalid of [
    pair, root + ';color:red', root + '\n', root.replace('-dark-bg:', '-light-bg:'),
    root.replace('#fffa', 'url(/file)'), root.replace('#fffa', 'var(--bg)'),
    root.replace('#123', '#ff!important'), root.replace('#112233ee', '#444}body{color:red'),
  ]) expect(palette.useRoot(invalid)).toBeUndefined();
  expect(palette.css()).toBe('');
  const id = palette.useRoot(root)!;
  expect(palette.useRoot(root)).toBe(id);
  expect(palette.write(root)).toBeUndefined();
  palette.markUsed(id);
  expect(palette.css()).toBe('pre.lumen-code-block[data-lr="' + id + '"]{' + root + '}\n');
  const reverse = new CodeStyles();
  expect(reverse.useRoot(alternate)).toBe(palette.useRoot(alternate));
  expect(reverse.useRoot(root)).toBe(id);
  expect(palette.css()).toEqual(reverse.css());
});

it('shares one fingerprinted palette across locales and keeps prebuilt and no-JS output deterministic', async () => {
  const graph = new CorpusGraph();
  const snippet = 'const value = "<b>";\n\tvoid value; // [!code highlight]\n'.repeat(20);
  for (const [id, source] of [['first', snippet], ['fr/second', snippet], ['third', '// comment\n42;']] as const) {
    graph.addDocument({ id, title: id, path: id + '.md', hash: id, anchors: [], mathObjects: [], backlinks: [],
      locale: id === 'fr/second' ? 'fr' : 'en',
      ast: await parseDocument('# ' + id + '\n\n```ts\n' + source + '```') });
  }
  const reverse = new CorpusGraph();
  for (const doc of graph.getAllDocuments().reverse()) reverse.addDocument(doc);
  const subset = new CorpusGraph();
  subset.addDocument(graph.getDocument('third')!);
  const build = (externalSsrStyles: boolean, renderConcurrency: number, hide = false, corpus = graph) =>
    buildStaticSite(corpus, defineLumenConfig({
      title: 'Syntax', locales: ['en', 'fr'], baseUrl: '/kb', externalSsrStyles, renderConcurrency,
      theme: { layout: ({ children }) => createElement('main', null,
        createElement('span', { style: { color: 'tomato' } }, 'Example'), hide ? null : children) },
    }), { clientAssets: new Map() });
  const compact = await build(true, 1);
  const parallel = await build(true, 3, false, reverse);
  const inline = await build(false, 1);
  const hidden = await build(true, 2, true);
  const single = await build(true, 1, false, subset);
  expect(compact.pages).toEqual(parallel.pages);
  const file = (site: typeof compact) => [...site.assets.keys()].find(name => name.startsWith('assets/lumen-styles.'))!;
  const path = file(compact);
  const css = String(compact.assets.get(path));
  expect(css.match(/pre\.lumen-code-block\[data-lr=/g)).toHaveLength(1);
  expect(file(parallel)).toBe(path);
  expect(file(inline)).not.toBe(path);
  expect(file(hidden)).toBe(file(inline));
  expect(file(single)).not.toBe(path);
  expect(single.pages.get('/third')?.split('<body')[1]).toBe(compact.pages.get('/third')?.split('<body')[1]);
  expect(path).toBe(`assets/lumen-styles.${computeContentHash(css)}.css`);
  expect(compact.manifest['lumen-styles.css']).toEqual({
    path, sri: computeSriHash(css), sizeBytes: Buffer.byteLength(css), hash: computeContentHash(css),
  });
  const seen = new Set<string>();
  const rules = new Map<string, string>();
  for (const match of css.matchAll(/\.shiki span\[data-lt="([\w-]+)"\]\{([^}]+)\}/g)) {
    expect(rules.has(match[1]!)).toBe(false);
    rules.set(match[1]!, match[2]!);
  }
  for (const [route, page] of compact.pages) {
    const document = new JSDOM(page).window.document;
    const baseline = new JSDOM(inline.pages.get(route)!).window.document;
    expect(document.querySelectorAll('head link[rel="stylesheet"]')).toHaveLength(1);
    expect(document.querySelector('link[rel="stylesheet"]')?.getAttribute('href')).toBe('/kb/' + path);
    expect(document.querySelector('script')).toBeNull();
    expect(document.querySelector('main > span')?.getAttribute('style')).toBe('color:tomato');
    expect(document.querySelector('pre')?.dataset['code']).toBe(baseline.querySelector('pre')?.dataset['code']);
    expect(document.querySelector('pre code')?.textContent).toBe(baseline.querySelector('pre code')?.textContent);
    const pre = document.querySelector('pre')!;
    expect(pre.hasAttribute('style')).toBe(false);
    expect(pre.getAttribute('data-lr')).toMatch(/^[\w-]{6}$/);
    const sheet = document.createElement('style');
    sheet.textContent = css;
    document.head.append(sheet);
    const rootStyle = document.defaultView!.getComputedStyle(pre);
    const original = baseline.querySelector('pre')!.style;
    for (const key of ['--shiki-light', '--shiki-dark', '--shiki-light-bg', '--shiki-dark-bg']) {
      expect(original.getPropertyValue(key)).toMatch(/^#/);
      expect(rootStyle.getPropertyValue(key)).toBe(original.getPropertyValue(key));
    }
    expect(tokenRuns(document, rules)).toEqual(tokenRuns(baseline, rules));
    expect(document.querySelector('pre code span[style]')).toBeNull();
    const ids = [...document.querySelectorAll('pre code span[data-lt]')].map(span => span.getAttribute('data-lt')!);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) seen.add(id);
    if (route !== '/third') expect(page.length).toBeLessThan(inline.pages.get(route)!.length * 0.7);
    expect(compact.manifest[`routes${route}.html`]).toMatchObject({ sri: computeSriHash(page) });
    document.defaultView?.close();
    baseline.defaultView?.close();
  }
  expect([...rules.keys()]).toEqual([...seen].sort());
});
