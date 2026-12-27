import { expect, it } from 'vitest';
import { parseResearchMarkdown } from './parse.js';

const parse = (s: string) => parseResearchMarkdown(s, 'doc', 'docusaurus').doc.content!;

it('keeps Docusaurus titles and exact source positions through frontmatter, astral text and CRLF', () => {
  const source = '---\r\ntitle: A\r\n---\r\n:::tip Заголовок 🌊\r\nBody\r\n:::\r\n\r\nAfter';
  const [first, last] = parse(source);
  expect(first).toMatchObject({
    type: 'admonition',
    attrs: { kind: 'tip', title: 'Заголовок 🌊', source: { start: { line: 4, offset: source.indexOf(':::tip') } } },
  });
  expect(first!.content![0]!.attrs!.source).toMatchObject({ start: { line: 5, offset: source.indexOf('Body') } });
  expect(last!.attrs!.source).toMatchObject({ start: { line: 8, offset: source.indexOf('After') } });
  expect(parseResearchMarkdown(source).doc.content![0]!.type).toBe('paragraph');
});

it('leaves literal examples intact next to a real titled admonition', () => {
  const literal = ':::tip A literal\ninside\n:::';
  const input = '~~~txt\n' + literal + '\n~~~\n\n:::warning <b>Data only</b>\nBody\n:::';
  const [code, real] = parse(input);
  expect(code!.content![0]!.text).toBe(literal);
  expect(real).toMatchObject({ type: 'admonition', attrs: { kind: 'warning', title: '<b>Data only</b>' } });
});

it('respects native attributes, nested fences and unterminated source', () => {
  expect(parse(':::note{title="A"}\nB\n:::')[0]!.attrs!.title).toBe('A');
  const [outer] = parse('::::info Outer\n:::caution Inner\nBody\n:::\n::::');
  expect(outer!.content![0]).toMatchObject({ type: 'admonition', attrs: { title: 'Inner' } });
  expect(parse(':::tip Unclosed\nBody')[0]!.type).toBe('paragraph');
  expect(parse(':::unknown Text\nBody\n:::')[0]!.type).not.toBe('admonition');
});

it('keeps columns and offsets in the original input with a BOM and no YAML', () => {
  const source = '\uFEFF## Intro {#intro}\r\n\r\n:::note After\r\nBody\r\n:::';
  const [heading, note] = parse(source);
  expect(heading!.attrs!.source).toMatchObject({ start: { line: 1, column: 2, offset: 1 } });
  expect(note).toMatchObject({
    type: 'admonition',
    attrs: { title: 'After', source: { start: { line: 3, column: 1, offset: source.indexOf(':::note') } } },
  });
});

it('keeps formulas and insufficient fences literal', () => {
  const literal = ':::note A formula\nx+1\n:::';
  const [math, note] = parse('$$\n' + literal + '\n$$\n\n:::tip Caption\nBody\n:::');
  expect(math!.attrs!.tex).toBe(literal);
  expect(note!.attrs!.title).toBe('Caption');
  expect(parse('::::warning Incomplete\nText\n:::')[0]!.type).toBe('paragraph');
});

it('does not treat escaped markers, code or character references as explicit heading IDs', () => {
  for (const ending of ['\\{#x\\}', '\\{#x}', '\x60{#x}\x60', '&#123;#x}', '*{#x}*']) {
    const result = parseResearchMarkdown('## Literal ' + ending, 'doc', 'docusaurus');
    expect(result.headings[0]).toMatchObject({ id: 'doc-literal-x', title: 'Literal {#x}' });
    expect(result.doc.content![0]!.content!.map((n) => n.text).join('')).toBe('Literal {#x}');
  }
});

it('resolves colliding explicit and generated IDs in source order', () => {
  const input = '# a\n# a-2\n## Same {#a}\n## *Next* {#a}\n# a-2';
  const result = parseResearchMarkdown(input, 'doc', 'docusaurus');
  expect(result.headings.map((h) => h.id)).toEqual(['doc-a', 'doc-a-2', 'doc-a-3', 'doc-a-4', 'doc-a-2-2']);
  expect(result.headings[3]!.title).toBe('Next');
  expect(result.diagnostics.map((d) => d.line)).toEqual([3, 4]);
});
