import { JSDOM } from 'jsdom';
import { expect, it, vi } from 'vitest';
import { parseDocument } from '@omnitron-dev/lumen-ast';
import { defineLumenConfig } from '../config/define.js';
import { CorpusGraph } from '../corpus/graph.js';
import { buildStaticSite } from './ssg-engine.js';

// Keep the chunk graph stable across changes in the bundler's split heuristics.
vi.mock('vite', () => {
  const chunk = (fileName: string, imports: string[]) => ({ type: 'chunk', fileName, imports, code: 'export {}' });
  return {
    build: async () => ({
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
    }),
  };
});

async function corpus() {
  const graph = new CorpusGraph();
  for (const [path, text] of [
    ['guide.md', '# Diagram\n\n```mermaid\nflowchart LR\nA --> B\n```'],
    ['plain.md', '# Plain article'],
  ] as const) {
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
