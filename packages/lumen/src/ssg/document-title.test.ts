import { createElement, Fragment } from 'react';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { parseDocumentSync } from '@omnitron-dev/lumen-ast';
import { defineLumenConfig } from '../config/define.js';
import { CorpusGraph } from '../corpus/graph.js';
import { buildHtmlPage } from './assemble-html.js';
import { renderDocumentHtml } from './render-html.js';
import { buildStaticSite } from './ssg-engine.js';

function metadata(html: string) {
  const { window } = new JSDOM(html);
  try {
    const { head, body } = window.document;
    const titles = head.querySelectorAll('title');
    expect(titles).toHaveLength(1);
    const title = titles[0]!.textContent;
    expect(title?.trim()).toBeTruthy();
    return {
      title, og: head.querySelector('meta[property="og:title"]')?.getAttribute('content'),
      heading: body.querySelector('h1')?.textContent,
      status: body.querySelector('article.lumen-doc')?.getAttribute('data-status'),
    };
  } finally {
    window.close();
  }
}

const options = { titleTemplate: '{title} · {site}', siteTitle: 'Library' };
const document = (title: string) => parseDocumentSync(`---\ntitle: ${JSON.stringify(title)}\n---\nText`);

describe('document and tab titles', () => {
  it.each(['', '{site}', '{title} {title}', '{site}{title}{site}'])('rejects invalid template %s', titleTemplate => {
    expect(() => defineLumenConfig({ title: 'Library', titleTemplate })).toThrow(/titleTemplate/);
    expect(() => buildHtmlPage({ ...options, title: 'Page', titleTemplate, contentHtml: '' })).toThrow(/title/);
  });

  it('preserves the default and handles direct SSR fallbacks without using hidden metadata', async () => {
    expect(metadata(await renderDocumentHtml(document('Notes')))).toMatchObject({ title: 'Notes', og: 'Notes' });
    for (const ast of [document('  '), parseDocumentSync('# Example')]) {
      expect(metadata(await renderDocumentHtml(ast, options)))
        .toMatchObject({ title: 'Documentation · Library', og: 'Documentation' });
    }
    const restricted = parseDocumentSync('---\naccess: confidential\ntitle: Hidden\n---\n# Hidden');
    expect(metadata(await renderDocumentHtml(restricted, options)))
      .toMatchObject({ title: 'Restricted · Library', og: 'Restricted', heading: 'Restricted' });
    await expect(renderDocumentHtml(document('Notes'), { titleTemplate: options.titleTemplate }))
      .rejects.toThrow(/siteTitle/);
  });

  it('escapes interpolated text exactly once and does not modify the source on a second render', async () => {
    const title = 'A & "B" </title> {site}';
    const siteTitle = "Books & 'Notes' {title} $&";
    const ast = document(title);
    for (let i = 0; i < 2; ++i) {
      const html = await renderDocumentHtml(ast, { ...options, siteTitle });
      expect(metadata(html)).toMatchObject({ title: `${title} · ${siteTitle}`, og: title, heading: title });
      expect(html).toContain('&lt;/title&gt;');
    }
  });

  it.each([
    ['Library', 'Library'], ['Library news', '[Library] Library news!'],
    ['[Library] News!', '[Library] News!'], ['[Library] News', '[Library] [Library] News!'],
  ])('avoids only an exact match for %s', (title, expected) => {
    const html = buildHtmlPage({ ...options, titleTemplate: '[{site}] {title}!', title, contentHtml: '' });
    expect(metadata(html)).toMatchObject({ title: expected, og: title });
  });

  it('keeps a single explicit React or HTML title and ignores inert examples', async () => {
    const extraHead = [
      '<!-- <title>Comment</title> -->', '<script type="application/json">"<title>Code</title>"</script>',
      '<style>/* <title>Styles</title> */</style>', '<meta name="example" content="<title>Value</title>">',
      '<template><title>Template</title></template>',
    ];
    const ast = document('Notes');
    const html = await renderDocumentHtml(ast, { ...options, extraHead });
    expect(metadata(html)).toMatchObject({ title: 'Notes · Library', og: 'Notes' });
    const renderLayout = () => createElement('title', null, 'Own & </title>');
    expect(metadata(await renderDocumentHtml(ast, { ...options, extraHead, renderLayout })))
      .toMatchObject({ title: 'Own & </title>', og: 'Notes' });
    const custom = '<TiTle data-value=">">Own &amp; other</Title>';
    const explicit = await renderDocumentHtml(ast, { ...options, extraHead: [...extraHead, custom] });
    expect(metadata(explicit)).toMatchObject({ title: 'Own & other', og: 'Notes' });
    expect(explicit).toContain(custom);
  });

  it('fails with the route on duplicate or blank explicit titles', async () => {
    const ast = document('Notes');
    const renderLayout = () => createElement('title', null, 'One');
    const currentPath = '/guide/review';
    await expect(renderDocumentHtml(ast, { currentPath, renderLayout, extraHead: ['<title>Two</title>'] }))
      .rejects.toThrow(/Multiple.*\/guide\/review/);
    await expect(renderDocumentHtml(ast, { currentPath,
      renderLayout: () => createElement(Fragment, null, renderLayout(), renderLayout()) }))
      .rejects.toThrow(/Multiple.*\/guide\/review/);
    await expect(renderDocumentHtml(ast, { currentPath, extraHead: ['<title> &#32; </title>'] }))
      .rejects.toThrow(/Empty.*\/guide\/review/);
  });

  it('uses localized and visible names in SSG including home, 404, overrides and AST-less pages', async () => {
    const corpus = new CorpusGraph();
    function add(id: string, title: string, source?: string) {
      corpus.addDocument({ id, path: id + '.md', title, hash: id, anchors: [], mathObjects: [], backlinks: [],
        locale: id.startsWith('ru/') ? 'ru' : 'en',
        headers: [{ id: 'first', title, depth: 1 }],
        ...(source === undefined ? {} : { ast: parseDocumentSync(source) }) });
    }
    add('index', 'Home', '---\ntitle: Library\n---\nHome.');
    add('ru/access', 'Access', '---\ntitle: Условия ABAC\nstatus: \'review "A" & "B"\'\n---\nText.');
    add('404', 'Not found', '---\ntitle: "  "\nstatus: "  "\n---\nNothing here.');
    add('plain', 'Plain', '---\ntitleTemplate: false\nstatus: draft\n---\n# Plain');
    add('sections', 'HIDDEN_FIRST', '# HIDDEN_FIRST {access="confidential"}\n\nHIDDEN_BODY\n\n# Public\n\nVisible.');
    corpus.addDocument({ id: 'manual', path: 'manual.md', title: 'HIDDEN_FIRST', hash: 'manual',
      ast: parseDocumentSync('# HIDDEN_FIRST {access="confidential"}\n\nHIDDEN_BODY'),
      anchors: [], mathObjects: [], backlinks: [] });
    add('archive', 'A & B');
    const config = defineLumenConfig({ title: options.siteTitle, titleTemplate: options.titleTemplate, locales: ['en', 'ru'] });
    const result = await buildStaticSite(corpus, config);
    const page = (route: string) => metadata(result.pages.get(route)!);
    expect(page('/')).toMatchObject({ title: 'Library', status: null });
    expect(page('/ru/access')).toEqual({ title: 'Условия ABAC · Library', og: 'Условия ABAC',
      heading: 'Условия ABAC', status: 'review "A" & "B"' });
    expect(page('/404')).toEqual({ title: 'Not found · Library', og: 'Not found', heading: 'Not found', status: null });
    expect(page('/plain')).toMatchObject({ title: 'Plain', og: 'Plain', status: 'draft' });
    expect(page('/archive')).toMatchObject({ title: 'A & B · Library', og: 'A & B', heading: 'A & B' });
    expect(page('/sections')).toMatchObject({ title: 'Public · Library', og: 'Public' });
    expect(result.pages.get('/sections')).not.toContain('HIDDEN_');
    expect(page('/manual')).toMatchObject({ title: 'manual · Library', og: 'manual' });
    expect(result.pages.get('/manual')).not.toContain('HIDDEN_');
    expect(result.llmsFullTxt).not.toContain(' · Library');
  });
});
