import { JSDOM } from 'jsdom';
import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { build } from 'vite';
import { parseDocument, renderCodeBlockHtml } from '@omnitron-dev/lumen-ast';
import { CodeBlock } from '@omnitron-dev/lumen-ui/blocks';
import { defineLumenConfig } from '../config/define.js';
import { CorpusGraph } from '../corpus/graph.js';
import { buildStaticSite } from './ssg-engine.js';

// Keep the chunk graph stable across changes in the bundler's split heuristics.
vi.mock('vite', () => {
  const chunk = (fileName: string, imports: string[]) => ({ type: 'chunk', fileName, imports, code: 'export {}' });
  return {
    build: vi.fn(async () => ({
      output: [
        chunk('assets/shared.js', ['assets/runtime.js']),
        chunk('assets/runtime.js', ['assets/client.js']),
        chunk('assets/lazy.js', ['assets/only-lazy.js']),
        chunk('assets/only-lazy.js', []),
        { type: 'asset', fileName: 'assets/worker.js', source: 'postMessage(1)' },
        chunk('assets/ui.js', ['assets/shared.js', 'assets/worker.js']),
        {
          ...chunk('assets/client.js', ['assets/ui.js', 'https://cdn.example/lib.js', 'assets/a&b.js']),
          isEntry: true,
          dynamicImports: ['assets/lazy.js'],
        },
        chunk('assets/a&b.js', ['assets/shared.js']),
      ],
    })),
  };
});

async function corpus(sources: Record<string, string> = {
  'guide.md': '# Diagram\n\n```mermaid\nflowchart LR\nA --> B\n```',
  'plain.md': '# Plain article',
}) {
  const graph = new CorpusGraph();
  for (const [path, text] of Object.entries(sources)) {
    graph.addDocument({
      id: path, path, title: path, hash: path, anchors: [], mathObjects: [], backlinks: [],
      ast: await parseDocument(text),
    });
  }
  return graph;
}

it('preloads the static client graph once and only on pages that load the client', async () => {
  const config = defineLumenConfig({ title: 'Guide', baseUrl: '/docs&notes' });
  const { pages } = await buildStaticSite(await corpus(), config);
  const html = pages.get('/guide')!;
  expect(html).toContain('href="/docs&amp;notes/assets/a&amp;b.js"');
  const { window } = new JSDOM(html);
  try {
    const document = window.document;
    const links = document.head.querySelectorAll('link[rel="modulepreload"]');
    expect(Array.from(links, link => link.getAttribute('href'))).toEqual([
      '/docs&notes/assets/ui.js',
      '/docs&notes/assets/a&b.js',
      '/docs&notes/assets/shared.js',
      '/docs&notes/assets/runtime.js',
    ]);
    expect(document.querySelector('script[type="module"]')?.getAttribute('src')).toBe('/docs&notes/assets/client.js');
  } finally {
    window.close();
  }
  expect(pages.get('/plain')).not.toMatch(/modulepreload|<script type="module"/);
});

it('loads one client for visible code blocks on the home page and inside Markdown containers', async () => {
  const graph = await corpus({
    'index.md': '# Home\n\n```js\nconst a = 1\n```\n\n```\nsecond\n```',
    'nested.md': '# Guide\n\n> ```\n> nested\n> ```',
    'indented.md': '# Indented\n\n    example',
    'inline.md': '# Prose\n\nUse `inline` code.',
  });
  const { pages } = await buildStaticSite(graph, defineLumenConfig({ title: 'Guide', baseUrl: '/manual' }));
  for (const path of ['/', '/nested', '/indented']) {
    const html = pages.get(path)!;
    expect(html).toContain('<pre');
    expect(html.match(/<script type="module" src="\/manual\/assets\/client\.js">/g)).toHaveLength(1);
    expect(html).toContain('rel="modulepreload" href="/manual/assets/ui.js"');
  }
  expect(pages.get('/inline')).not.toMatch(/modulepreload|<script type="module"/);
});

it('does not build a client for code hidden by document or section access', async () => {
  const graph = await corpus({
    'index.md': '# Home\n\n## Private {access=internal}\n\n```\nprivateSnippet\n```',
    'restricted.md': '---\naccess: internal\n---\n# Staff\n\n```\nprivateExample\n```',
  });
  const config = defineLumenConfig({ title: 'Guide' });
  const site = await buildStaticSite(graph, config);
  expect([...site.pages.keys()]).toEqual(['/']);
  expect(site.pages.get('/')).not.toMatch(/modulepreload|<script type="module"|privateSnippet/);
  expect(site.assets.has('assets/client.js')).toBe(false);
  const staff = await buildStaticSite(graph, config, { roles: ['staff'] });
  expect(staff.pages.size).toBe(2);
  for (const html of staff.pages.values()) expect(html).toContain('<script type="module" src="/assets/client.js">');
});

it('shares one client build across copy targets introduced only by the rendered layout', async () => {
  const graph = await corpus({
    'index.md': '# Home', 'component.md': '# Component', 'disabled.md': '# Disabled', 'plain.md': '# Plain',
    'custom.md': '# Custom',
  });
  const render = vi.fn();
  const config = defineLumenConfig({ title: 'Guide', baseUrl: '/manual', theme: {
    layout: ({ document, children }) => {
      render(document.id);
      if (document.id === 'index.md') return createElement('main', {
        dangerouslySetInnerHTML: { __html: renderCodeBlockHtml('hello()', 'js') },
      });
      if (document.id === 'plain.md') return children;
      if (document.id === 'custom.md') return createElement('pre', { 'data-lumen-copy': '' }, createElement('code', null, 'custom'));
      return createElement(CodeBlock, { code: 'hello()', copyable: document.id !== 'disabled.md' });
    },
  } });
  vi.mocked(build).mockClear();
  const { pages, assets, manifest } = await buildStaticSite(graph, config);
  expect(build).toHaveBeenCalledTimes(1);
  expect(render).toHaveBeenCalledTimes(5);
  expect(assets.has('assets/client.js')).toBe(true);
  expect(manifest).toHaveProperty(['assets/client.js']);
  expect(pages.get('/')).toContain('data-code="hello()"');
  expect(pages.get('/component')).toContain('data-lumen-copy-slot=""');
  for (const path of ['/', '/component', '/custom']) {
    const html = pages.get(path)!;
    expect(html.split('src="/manual/assets/client.js"')).toHaveLength(2);
    expect(html).toContain('rel="modulepreload" href="/manual/assets/ui.js"');
  }
  for (const path of ['/plain', '/disabled']) {
    expect(pages.get(path)).not.toMatch(/modulepreload|<script type="module"/);
  }
  const staticOnly = await buildStaticSite(graph, config, { clientAssets: new Map() });
  expect(staticOnly.pages.get('/')).not.toMatch(/modulepreload|<script type="module"/);
  expect(build).toHaveBeenCalledTimes(1);
});

it('skips unrendered code and inert marker examples in the final layout', async () => {
  const graph = await corpus({ 'index.md': '```\nunused\n```' });
  const example = '<span data-lumen-copy-slot=""></span>';
  const config = defineLumenConfig({ title: 'Guide', theme: {
    layout: () => createElement('main', null,
      createElement('p', null, example),
      createElement('div', { dangerouslySetInnerHTML: {
        __html: `<!-- ${example} --><script type="application/json">${JSON.stringify(example)}</script><template>${example}</template>`,
      } })),
  } });
  vi.mocked(build).mockClear();
  const { pages } = await buildStaticSite(graph, config);
  expect(pages.get('/')).not.toMatch(/modulepreload|<script type="module"|unused/);
  expect(build).not.toHaveBeenCalled();
});

it('keeps code activation local while respecting layout islands and explicit client options', async () => {
  const graph = await corpus({ 'index.md': '```\nexample\n```', 'plain.md': '# Plain' });
  const config = defineLumenConfig({ title: 'Guide', theme: { layout: ({ children }) => children } });
  const local = await buildStaticSite(graph, config, { clientStyles: ['custom.css'] });
  expect(local.pages.get('/')).toContain('href="/custom.css"');
  expect(local.pages.get('/')).toContain('src="/assets/client.js"');
  expect(local.pages.get('/plain')).not.toMatch(/modulepreload|<script type="module"/);
  const layout = await buildStaticSite(await corpus(), config);
  expect(layout.pages.get('/plain')).toContain('src="/assets/client.js"');
  const custom = await buildStaticSite(graph, { ...config, clientEntry: 'custom.js' });
  expect(custom.pages.get('/plain')).toContain('src="/assets/client.js"');
  const external = await buildStaticSite(graph, config, { clientScripts: ['shared.js'] });
  expect(external.assets.has('assets/client.js')).toBe(false);
  for (const html of external.pages.values()) expect(html).toContain('src="/shared.js"');
  const staticOnly = await buildStaticSite(graph, config, { clientAssets: new Map() });
  expect(staticOnly.pages.get('/')).not.toMatch(/modulepreload|<script type="module"/);
});

it('does not guess dependencies for prebuilt assets without bundler metadata', async () => {
  const { pages } = await buildStaticSite(await corpus(), defineLumenConfig({ title: 'Guide' }), {
    clientAssets: new Map([['client.js', 'import "./lib.js"'], ['lib.js', 'export {}']]),
    clientScripts: ['client.js'],
  });
  for (const html of pages.values()) {
    expect(html).toContain('<script type="module" src="/client.js">');
    expect(html).not.toContain('modulepreload');
  }
});
