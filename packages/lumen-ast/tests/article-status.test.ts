import { describe, expect, it } from 'vitest';
import { parseDocument, toHtmlSsr, toHtmlTree } from '../src/index.js';

describe('authored article status', () => {
  it.each([undefined, '', '  \t '])('omits an absent or blank value (%s) from both representations', async status => {
    const ast = await parseDocument(status === undefined ? '# Notes' : `---\nstatus: ${JSON.stringify(status)}\n---\n# Notes`);
    expect(ast.diagnostics).toEqual([]);
    const article = toHtmlTree(ast).children[0]!;
    expect(article).toMatchObject({ tagName: 'article', properties: { className: ['lumen-doc'] } });
    expect(article).not.toHaveProperty('properties.dataStatus');
    expect(toHtmlSsr(ast)).toMatch(/^<article class="lumen-doc">/);
  });

  it.each(['draft', 'canonical', 'verified', 'deprecated', 'ready for review', '  proposal  '])(
    'keeps an explicit %s on the article', async status => {
      const ast = await parseDocument(`---\nstatus: ${JSON.stringify(status)}\n---\n# Notes`);
      expect(toHtmlTree(ast).children[0]).toHaveProperty('properties.dataStatus', status);
      expect(toHtmlSsr(ast)).toContain(`data-status="${status}"`);
    });

  it('escapes custom status text only when serializing', async () => {
    const status = 'review "A" & "B"';
    const ast = await parseDocument(`---\nstatus: ${JSON.stringify(status)}\n---\n# Notes`);
    expect(toHtmlTree(ast).children[0]).toHaveProperty('properties.dataStatus', status);
    expect(toHtmlSsr(ast)).toContain('data-status="review &quot;A&quot; &amp; &quot;B&quot;"');
  });
});
