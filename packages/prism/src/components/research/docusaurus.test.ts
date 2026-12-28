import { createResearchArticle } from './article.js';
import { expect, it } from 'vitest';
import { parseResearchMarkdown, researchLimits } from './parse.js';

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

it.each(['tip', 'note', 'info', 'warning', 'danger', 'caution'])(
  'accepts complete %s titles without duplicating their text',
  (kind) => {
    for (const title of [
      ' Статья 🌊',
      '[Статья 🌊]',
      ' [Статья 🌊]',
      ' "Статья 🌊"',
      " 'Статья 🌊'",
      '{title="Статья 🌊"}',
    ]) {
      const source = '\uFEFF---\r\ntitle: X\r\n---\r\n:::' + kind + title + '\r\nBody\r\n:::\r\n\r\nNext';
      const [callout, next] = parse(source);
      expect(callout).toMatchObject({ type: 'admonition', attrs: { kind, title: 'Статья 🌊' } });
      expect(callout!.content).toHaveLength(1);
      expect(callout!.content![0]!.attrs!.source).toMatchObject({ start: { offset: source.indexOf('Body') } });
      expect(next!.attrs!.source).toMatchObject({ start: { offset: source.indexOf('Next') } });
    }
  }
);
it('reserves real closers for nested containers and preserves literal examples', () => {
  const source = '::::warning[Outer 🌊]\r\n:::tip "Inner"\r\n~~~\r\n:::\r\n~~~\r\n\r\n$$\r\n:::\r\n$$\r\n:::\r\n::::';
  const result = parse(source);
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({
    attrs: { title: 'Outer 🌊', source: { end: { offset: source.length } } },
    content: [
      {
        attrs: { title: 'Inner' },
        content: [
          { type: 'codeBlock', content: [{ text: ':::' }] },
          { type: 'mathBlock', attrs: { tex: ':::', source: { start: { offset: source.indexOf('$$') } } } },
        ],
      },
    ],
  });
  expect(parse(':::tip[No closer]\nBody')[0]!.type).toBe('paragraph');
  expect(parse(':::tip Missing\n~~~\n:::\n~~~')[0]!.type).toBe('paragraph');
});

it('keeps later headings and complete inner callouts after an unmatched title', () => {
  for (const title of ['[outer]', '{title="outer"}']) {
    const raw = '::::warning' + title;
    const source = raw + '\n:::note Inner\nBody\n:::\n\n# Next';
    expect(parse(source)).toMatchObject([
      { type: 'paragraph', content: [{ text: raw }] },
      { type: 'admonition', attrs: { title: 'Inner' } },
      { type: 'heading', attrs: { source: { start: { offset: source.indexOf('# Next') } } } },
    ]);
  }
});

it('retains a full callout across page probes without moving subsequent UTF-16 ranges', () => {
  const code = ':::tip Example\r\nBody\r\n:::';
  const source =
    '\uFEFF---\r\ntitle: text\r\n---\r\n# 🌊\r\n\r\n:::info[Пример]\r\n~~~\r\n' +
    code +
    '\r\n~~~\r\n:::\r\n\r\n## Next';
  const article = createResearchArticle(source, { documentId: 'doc', sourceProfile: 'docusaurus', pageSize: 20 });
  const blocks = article.pages.flatMap((_, i) => article.readPage(i).doc.content!);
  expect(blocks).toMatchObject([
    { type: 'heading' },
    { type: 'admonition', attrs: { title: 'Пример' }, content: [{ type: 'codeBlock', content: [{ text: code }] }] },
    { type: 'heading', attrs: { source: { start: { offset: source.indexOf('## Next') } } } },
  ]);
});

it('preserves literal HTML fences and parses the next callout at its original UTF-16 boundary', () => {
  for (const separator of ['\n', '\r\n']) {
    for (const lines of [
      ['<!--', ':::tip Literal -->'],
      ['<!--', ':::tip Literal', ':::', '-->'],
      ['<div class="example">', ':::tip Literal', ':::', '</div>'],
    ]) {
      const literal = lines.join(separator);
      const source = ['\uFEFF::::info Outer 🌊', literal, ':::note Adjacent', 'Text', ':::', '::::'].join(separator);
      const parsed = parse(source);
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toMatchObject({
        type: 'admonition',
        attrs: { title: 'Outer 🌊', source: { end: { offset: source.length } } },
        content: [
          { type: 'text', text: literal },
          {
            type: 'admonition',
            attrs: { title: 'Adjacent', source: { start: { offset: source.indexOf(':::note') } } },
            content: [{ type: 'paragraph', content: [{ text: 'Text' }] }],
          },
        ],
      });
      const article = createResearchArticle(source, { documentId: 'doc', sourceProfile: 'docusaurus', pageSize: 12 });
      expect(article.pages.flatMap((_, i) => article.readPage(i).doc.content!)).toEqual(parsed);
    }
  }
});

it('checks the depth of open containers before flattening incomplete directives', () => {
  const fences = Array.from({ length: researchLimits.depth + 1 }, (_, i) => ':'.repeat(i + 3));
  for (const openers of [fences, [...fences].reverse()]) {
    const start = openers.map((fence) => fence + 'tip Title').join('\n') + '\nBody';
    expect(() => parse(start)).toThrow('structure_limit');
    expect(() => parse(start + '\n' + [...openers].reverse().join('\n'))).toThrow('structure_limit');
    const [code] = parse('~~~\n' + start + '\n~~~');
    expect(code!.content![0]!.text).toBe(start);
  }
});

it('keeps exactly the matched nested callouts across title kinds and line endings', () => {
  const kinds = ['tip', 'note', 'info', 'warning', 'danger', 'caution'];
  const endings = [[':::'], ['::::'], [':::', '::::']];
  const pairs = kinds.flatMap((a) => kinds.map((b) => ({ a, b })));
  const prefixes = ['\n', '\r\n'].flatMap((nl) => ['', '\uFEFF'].map((bom) => ({ nl, bom })));
  const variants = prefixes.flatMap(({ nl, bom }) => endings.map((close) => ({ nl, bom, close })));
  for (const { a, b } of pairs) {
    for (const { nl, bom, close } of variants) {
      const outer = '::::' + a + ' Внешняя 🌊';
      const inner = ':::' + b + ' Внутренняя';
      const source = bom + [outer, inner, 'Тело', ...close, '', '## Далее'].join(nl);
      const nodes = parse(source);
      const found: unknown[] = [];
      let text = '';
      const collect = (children: typeof nodes) => {
        for (const child of children) {
          if (child.type === 'admonition') found.push(child.attrs);
          if (child.type === 'text') text += child.text;
          if (child.content) collect(child.content);
        }
      };
      collect(nodes);
      const expected = [];
      if (close.includes('::::')) {
        expected.push({ kind: a, title: 'Внешняя 🌊', source: { start: { offset: source.indexOf(outer) } } });
      }
      if (close.includes(':::')) {
        expected.push({ kind: b, title: 'Внутренняя', source: { start: { offset: source.indexOf(inner) } } });
      }
      expect(found).toMatchObject(expected);
      expect(text.includes(inner)).toBe(!close.includes(':::'));
      expect(text.includes(outer)).toBe(!close.includes('::::'));
      expect(text.split('Тело')).toHaveLength(2);
      if (close.length === 2) expect(nodes[0]!.content![0]!.type).toBe('admonition');
      expect(nodes.at(-1)).toMatchObject({
        type: 'heading',
        attrs: { source: { start: { offset: source.indexOf('## Далее'), line: 5 + close.length } } },
      });
    }
  }
});
