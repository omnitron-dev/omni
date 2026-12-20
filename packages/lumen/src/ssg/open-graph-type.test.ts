import { createElement } from 'react';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { parseDocument } from '@omnitron-dev/lumen-ast';
import { defineLumenConfig } from '../config/define.js';
import { CorpusGraph } from '../corpus/graph.js';
import { renderDocumentHtml } from './render-html.js';
import { buildStaticSite } from './ssg-engine.js';

function types(html: string) {
  const { window } = new JSDOM(html);
  try {
    const tags = window.document.querySelectorAll<HTMLMetaElement>('meta[property="og:type" i]');
    return Array.from(tags, tag => [tag.parentElement?.tagName, tag.content]);
  } finally {
    window.close();
  }
}

describe('Open Graph page type', () => {
  it('uses the resolved route and document locale independently of the deployment prefix', async () => {
    const corpus = new CorpusGraph();
    const pages = [
      ['index.md', 'en', '/', 'website'],
      ['pt-BR/index.md', 'pt-BR', '/pt-BR', 'website'],
      ['pt-BR/guide/index.md', 'pt-BR', '/pt-BR/guide', 'article'],
      ['fr.md', 'en', '/fr', 'article'],
    ] as const;
    for (const [path, locale] of pages) {
      corpus.addDocument({
        id: path, path, locale, title: path, hash: path, anchors: [], mathObjects: [], backlinks: [],
        ast: await parseDocument('# Example'),
      });
    }
    const config = defineLumenConfig({ title: 'Example', baseUrl: '/manual/', trailingSlash: true });
    const result = await buildStaticSite(corpus, config);
    for (const [, , route, expected] of pages) {
      expect(types(result.pages.get(route)!)).toEqual([['HEAD', expected]]);
    }
  });

  it.each([
    [undefined, '', 'article'],
    ['/fr/', '', 'website'],
    ['/landing', 'layout: home', 'website'],
    ['/guide', 'ogType: website', 'website'],
    ['/', 'layout: home\nogType: article', 'article'],
    ['/guide', 'ogType: unexpected', 'article'],
    ['/private', 'ogType: website\naccess: internal', 'article'],
  ] as const)('classifies %s with metadata %s', async (currentPath, metadata, expected) => {
    const ast = await parseDocument(metadata ? `---\n${metadata}\n---\n# Example` : '# Example');
    const html = await renderDocumentHtml(ast, { locale: 'fr', currentPath });
    expect(types(html)).toEqual([['HEAD', expected]]);
  });

  it('accepts an external document without frontmatter', async () => {
    const ast = await parseDocument('# Example');
    Reflect.deleteProperty(ast, 'frontmatter');
    expect(types(await renderDocumentHtml(ast))).toEqual([['HEAD', 'article']]);
  });

  it('preserves an explicit layout declaration and prefers the first declaration across head sources', async () => {
    const ast = await parseDocument('# Example');
    const renderLayout = () => createElement('meta', { content: 'book', property: 'og:type' });
    expect(types(await renderDocumentHtml(ast, { renderLayout }))).toEqual([['HEAD', 'book']]);
    const html = await renderDocumentHtml(ast, {
      renderLayout,
      extraHead: ["<META content='article' PROPERTY='og:type'><meta property=og:type content=website>"],
    });
    expect(types(html)).toEqual([['HEAD', 'article']]);
  });

  it('leaves inert examples and unrelated metadata intact', async () => {
    const extraHead = [
      '<!-- <meta property="og:type" content="book"> -->',
      '<script type="application/json">{"html":"<meta property=og:type content=book>"}</script>',
      '<meta data-property="og:type" content="example property=og:type ">',
      '<meta property="og:image" content="/cover.png">',
    ];
    const html = await renderDocumentHtml(await parseDocument('# Example'), { currentPath: '/', extraHead });
    expect(types(html)).toEqual([['HEAD', 'website']]);
    for (const fragment of extraHead) expect(html).toContain(fragment);
  });
});
