import { describe, it, expect } from 'vitest';
import { parseCodeDirectives, parseTwoslashAnnotations, LumenHighlighter, renderCodeBlockHtml } from '../src/index.js';

describe('Syntax Highlighter, Magic Diff Comments, and Twoslash Annotations', () => {
  it('parses magic comments for line highlight, additions, deletions, and focus', () => {
    const code = `const a = 1;
// [!code ++]
const b = 2;
const c = 3; // [!code --]
const d = 4; // [!code highlight]
const e = 5; // [!code focus]`;

    const lines = parseCodeDirectives(code);
    expect(lines).toHaveLength(5);
    expect(lines[0]?.type).toBe('normal');
    expect(lines[1]?.type).toBe('diff-add');
    expect(lines[1]?.text).toBe('const b = 2;');
    expect(lines[2]?.type).toBe('diff-del');
    expect(lines[2]?.text).toBe('const c = 3;');
    expect(lines[3]?.type).toBe('highlight');
    expect(lines[4]?.type).toBe('focus');
  });

  it('parses Twoslash type queries and error annotations', () => {
    const twoslashCode = `// @noErrors
// @errors: 2322, 2304
const greeting = "hello";
//    ^?`;

    const result = parseTwoslashAnnotations(twoslashCode);
    expect(result.hasNoErrors).toBe(true);
    expect(result.expectedErrors).toEqual([2322, 2304]);
    expect(result.annotations).toHaveLength(1);
    expect(result.annotations[0]?.type).toBe('hover');
    expect(result.annotations[0]?.column).toBe(6);
    expect(result.code).toBe('const greeting = "hello";');
  });

  it('renders code block HTML with CSS variable classes and escaped content', () => {
    const highlighter = new LumenHighlighter();
    const snippet = `const msg = "<script>alert(1)</script>"; // [!code ++]`;

    const html = highlighter.highlight(snippet, { language: 'typescript' });
    expect(html).toContain('lumen-code-block');
    expect(html).toContain('language-typescript');
    expect(html).toContain('diff add');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
  });

  it('compacts only opted-in static code, retaining the exact source and line boundaries', () => {
    const code = 'const sample = "<script>";\r\n\tvoid sample; // [!code focus]\r\n';
    const styles = new Set<string>();
    const inline = renderCodeBlockHtml(code, 'ts');
    const compact = renderCodeBlockHtml(code, 'ts', undefined, style => {
      styles.add(style);
      return 't';
    });
    expect(inline).toContain('<span style="--shiki-light:');
    expect(inline).not.toContain('data-lt');
    expect(compact).toContain('<span data-lt="t">');
    expect(compact).toContain('class="shiki language-ts has-focused-lines" data-lt=""');
    expect(compact).toContain('class="line focused" data-line="2"');
    expect(compact).not.toContain('<script>');
    expect(compact).not.toContain('<span style=');
    expect(styles.size).toBeGreaterThan(1);
    expect(compact.match(/data-code="[^"]*"/)?.[0]).toBe(inline.match(/data-code="[^"]*"/)?.[0]);
    expect(compact.match(/data-line="\d+"/g)).toEqual(inline.match(/data-line="\d+"/g));
    const visible = (html: string) => html.slice(html.indexOf('<code ')).replace(/<[^>]*>/g, '');
    expect(visible(compact)).toBe(visible(inline));
    expect(renderCodeBlockHtml(code, 'ts')).toBe(inline);
  });

  it('inherits the base foregrounds only when the writer accepts their token style', () => {
    const code = 'sample()';
    const inline = renderCodeBlockHtml(code, 'ts');
    const base = inline.match(/<span style="([^"]+)">\(\)<\/span>/)?.[1];
    expect(base).toBeDefined();
    expect(renderCodeBlockHtml(code, 'ts', undefined, () => undefined)).toBe(inline);

    const mixed = renderCodeBlockHtml(code, 'ts', undefined, style => style === base ? undefined : 'name');
    expect(mixed).toBe(inline.replace(/<span style="[^"]+">sample<\/span>/, '<span data-lt="name">sample</span>'));

    const compact = renderCodeBlockHtml(code, 'ts', undefined, style => style === base ? 'base' : 'name');
    expect(compact).toContain('<code class="shiki language-ts" data-lt="">');
    expect(compact).toContain('<span data-lt="name">sample</span>()');
  });

  it('keeps Twoslash separate, escapes IDs, and preserves styles the writer declines', () => {
    const code = 'const sample = 1;\n//    ^?\n';
    const html = renderCodeBlockHtml(code, 'ts', 'twoslash', () => '" onclick="x');
    expect(html).toContain('role="tooltip"');
    expect(html).toContain('data-code="const sample = 1;\n"');
    expect(html).not.toContain('" onclick="');
    expect(html).not.toContain('data-lt=""');
    expect(renderCodeBlockHtml(code, 'ts', 'twoslash', () => undefined)).toBe(renderCodeBlockHtml(code, 'ts', 'twoslash'));
    const plain = renderCodeBlockHtml('x < y\n', 'plain', undefined, () => 'unused');
    expect(plain).toContain('data-line="1">x &lt; y</span>');
    expect(plain).not.toContain('data-lt');
  });

  it('does not project foregrounds onto the plain tail of a partially highlighted block', () => {
    const tail = 'x'.repeat(2049);
    const html = renderCodeBlockHtml(`sample()\n${tail}`, 'ts', undefined, () => 'token');
    expect(html).toContain('<span data-lt="token">()</span>');
    expect(html).not.toContain('data-lt=""');
    expect(html).toContain(`data-line="2">${tail}</span>`);
  });

  it.each(['text', 'typescript'])('keeps mixed newline compiler lines and directives aligned for %s', language => {
    const html = new LumenHighlighter().highlight(
      'const first = 1;\r// [!code highlight]\rconst second = 2;\r\nconst third = 3;\nconst last = 4;',
      { language },
    );
    const displayed = html.slice(html.indexOf('<code ')).replace(/<[^>]*>/g, '');
    expect(displayed).toBe('const first = 1;\nconst second = 2;\nconst third = 3;\nconst last = 4;');
    expect(html).toContain('class="line highlighted" data-line="2"');
    expect(html).toContain('data-line="4"');
  });
});
