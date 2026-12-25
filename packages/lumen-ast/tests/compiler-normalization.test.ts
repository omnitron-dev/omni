import { describe, expect, it } from 'vitest';
import type { LumenNode } from '../src/ast/types.js';
import { preProcessDirectives } from '../src/compiler/directives.js';
import { normalizeLumenHtml } from '../src/compiler/html.js';
import { SourceText } from '../src/compiler/source-text.js';
import { toHtmlSsr } from '../src/transformers/to-html-ssr.js';
import { htmlText } from './html-oracle.js';

describe('directive edits', () => {
  it('keeps the original source map for ordinary directives', () => {
    const source = SourceText.original('Intro\n:::note{title="Note"}\nSee [guide](./guide).\n:::').slice(6);
    const result = preProcessDirectives(source);
    expect(result.source).toBe(source);
    expect(result.attrMap.size).toBe(0);
    expect(result.source.position(0, 3).start).toEqual({ line: 2, column: 1, offset: 6 });
  });

  it('keeps literals opaque and counts only real attributes, including without tabs', () => {
    const literal = ['~~~~', ':::theorem{items=["fenced"]}', '~~~~', '', '<pre>', ':::proof{x=[]}', '</pre>', ''].join('\n');
    const input = literal + '\n::::theorem{items=["real"]}\n::::\n\n::: proof{x=[]}\n:::';
    const { processedContent, attrMap } = preProcessDirectives(input);
    expect(processedContent).toBe(literal + '\n::::theorem{#__dir_token_0__}\n::::\n\n::: proof{#__dir_token_1__}\n:::');
    expect([...attrMap.values()]).toEqual([{ items: ['real'] }, { x: [] }]);
  });

  it('normalizes longer tab fences without counting examples inside code', () => {
    const literal = '~~~\n:::tabs\n:::tab\n~~~\n\n';
    const result = preProcessDirectives(literal + ':::::tabs\n:::tab\nExample\n:::\n:::::');
    expect(result.processedContent).toBe(literal + '::::tabs\n:::tab\nExample\n:::\n::::');
  });
});

describe('HTML normalization limits', () => {
  const leaf: LumenNode = { type: 'text', value: 'text' };
  const html: LumenNode = { type: 'rawHtmlPlaceholder', raw: '<br>' };

  it('enforces the count with or without raw input', () => {
    const nodes = Array<LumenNode>(100_000).fill(leaf);
    expect(normalizeLumenHtml(nodes)).toBe(nodes);
    expect(() => normalizeLumenHtml([...nodes, leaf])).toThrow(/node limit/);
    expect(() => normalizeLumenHtml([...nodes, html])).toThrow(/node limit/);
  });

  it('checks depth before and after finding a raw sibling', () => {
    let nodes = [leaf];
    for (let i = 0; i < 128; i++) nodes = [{ type: 'emphasis', children: nodes }];
    expect(normalizeLumenHtml(nodes)).toBe(nodes);
    const tooDeep = { type: 'emphasis', children: nodes };
    expect(() => normalizeLumenHtml([tooDeep])).toThrow(/nesting/);
    expect(() => normalizeLumenHtml([html, tooDeep])).toThrow(/nesting/);
  });

  it('still resolves nested raw HTML across Markdown nodes', () => {
    const nodes = normalizeLumenHtml([{ type: 'paragraph', children: [
      { type: 'rawHtmlPlaceholder', raw: '<span>' }, leaf, { type: 'rawHtmlPlaceholder', raw: '</span>' },
    ] }]);
    expect(nodes).toMatchObject([{ type: 'paragraph', children: [
      { type: 'htmlElement', tagName: 'span', children: [leaf] },
    ] }]);
    expect(normalizeLumenHtml(nodes)).toBe(nodes);
  });
});

describe('code presentation for search', () => {
  it.each([
    ['ts', 'const result = 1 < 2 && "日本語"; // [!code ++]\r\n// [!code focus]\r\nstart();\0\n\n'],
    ['ts twoslash', '// @errors: 2322\nconst v: number = "<tag>";\n//    ^?'],
    ['text', 'A\0 &amp; "literal" <script>bad()</script>\r </pre><img src=x>'],
    ['rs', 'x'.repeat(2049) + '\n\nliteral tail'],
  ])('preserves the parsed code and tooltip text for %s', (lang, value) => {
    const ast = { frontmatter: {}, children: [{ type: 'codeBlock', lang, value }], toc: [], diagnostics: [] };
    const rendered = toHtmlSsr(ast);
    const search = toHtmlSsr(ast, { codePresentation: 'search' });
    expect(htmlText(search)).toBe(htmlText(rendered));
    expect(search).toContain('<pre><code>');
    expect(search).not.toMatch(/<span|<script|<img|data-code|style=/);
    expect(rendered).toContain('data-code=');
    if (lang.includes('twoslash')) expect(rendered).toContain('role="tooltip"');
  });
});
