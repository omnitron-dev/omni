import { describe, expect, it } from 'vitest';
import {
  isText,
  parseDocumentSync,
  projectTextRange,
  toHtmlSsr,
  type LumenNode,
  type LumenTextNode,
} from '../src/index.js';
import { SourceText } from '../src/compiler/source-text.js';
import { htmlNodes, htmlFragment } from './html-oracle.js';

function leaves(nodes: LumenNode[]): LumenTextNode[] {
  return nodes.flatMap((n) => (isText(n) ? [n] : leaves(n.children ?? [])));
}

function textNode(input: string, from = 0, to = input.length): LumenTextNode {
  return { type: 'text', value: input.slice(from, to), position: SourceText.original(input).position(from, to) };
}

describe('projectTextRange', () => {
  it('counts a BOM at the start of the Markdown body after YAML', () => {
    const input = '---\r\ntitle: Title\r\n---\r\n\uFEFFA😀\r\n\r\n**Later**';
    const [first, later] = leaves(parseDocumentSync(input).children);
    const from = input.indexOf('A😀');
    expect(first?.position).toEqual({
      start: { offset: from, line: 4, column: 2 },
      end: { offset: from + 3, line: 4, column: 5 },
    });
    const source = { from: from + 1, to: from + 3 };
    const text = { from: 1, to: 3 };
    const exact = { kind: 'exact', source, text };
    expect(projectTextRange(input, first!, 'A😀', 'text', text)).toEqual(exact);
    expect(projectTextRange(input, first!, 'A😀', 'source', source)).toEqual(exact);
    expect(later?.position?.start).toEqual({ offset: input.indexOf('Later'), line: 6, column: 3 });
  });

  it('uses original offsets after frontmatter, repeated text and nested syntax', () => {
    const s = '\ufeff---\r\ntitle: Title\r\n---\r\n\r\nα😀 **α😀** and α😀';
    const node = leaves(parseDocumentSync(s).children).find((n) => n.value === 'α😀')!;
    expect(node?.value).toBe('α😀');
    const from = s.indexOf('**') + 3;
    const source = { from, to: from + 2 };
    const text = { from: 1, to: 3 };
    const expected = { kind: 'exact', source, text };
    expect(projectTextRange(s, node, node.value, 'text', text)).toEqual(expected);
    expect(projectTextRange(s, node, node.value, 'source', source)).toEqual(expected);
    expect(projectTextRange(s, node, node.value, 'source', { from: 0, to: 1 })).toEqual({
      kind: 'unavailable',
      reason: 'bounds',
    });
  });

  it('maps the actual text node after parsing the serialized HTML', () => {
    const input = 'Before\r\n😀\rAfter';
    const ast = parseDocumentSync(input);
    const leaf = leaves(ast.children)[0]!;
    const rendered = htmlNodes(htmlFragment(toHtmlSsr(ast))).find((n) => n.type === 'text')!.value;
    expect(rendered).toBe('Before\n😀\nAfter');
    expect(projectTextRange(input, leaf, rendered, 'text', { from: 7, to: 9 })).toEqual({
      kind: 'exact',
      source: { from: 8, to: 10 },
      text: { from: 7, to: 9 },
    });
  });

  it('projects both ways at every legal boundary in generated newline and astral sequences', () => {
    const parts = ['', '\r', '\n', '\r\n', '😀', 'a'];
    const cases = new Set(parts.flatMap((a) => parts.flatMap((b) => parts.map((c) => a + b + c))));
    for (const raw of cases) {
      const input = 'x' + raw + 'z';
      const node = textNode(input, 1, input.length - 1);
      // Measure each complete prefix after the renderer's newline conversion.
      const offsets = [...Array.from(raw.matchAll(/\r\n|./gsu), (match) => match.index), raw.length];
      const normalized = raw.replace(/\r\n?/g, '\n');
      for (const rendered of new Set([raw, normalized])) {
        const local = (i: number) => (rendered === raw ? i : raw.slice(0, i).replace(/\r\n?/g, '\n').length);
        for (const value of new Set([raw, rendered])) {
          const leaf = { ...node, value };
          for (const from of offsets)
            for (const to of offsets) {
              if (to < from) continue;
              const source = { from: 1 + from, to: 1 + to };
              const text = { from: local(from), to: local(to) };
              const exact = { kind: 'exact', source, text };
              expect(projectTextRange(input, leaf, rendered, 'source', source)).toEqual(exact);
              expect(projectTextRange(input, leaf, rendered, 'text', text)).toEqual(exact);
            }
        }
      }
    }
  });

  it.each(['\r\n', '😀'])('refuses leaf boundaries, carets and selections inside %j', (pair) => {
    const input = 'α' + pair + 'β';
    const node = textNode(input);
    for (const space of ['text', 'source'] as const) {
      for (const [from, to] of [
        [2, 2],
        [2, 3],
        [1, 2],
      ] as const) {
        expect(projectTextRange(input, node, input, space, { from, to })).toEqual({
          kind: 'unavailable',
          reason: 'split',
        });
      }
    }
    for (const leaf of [textNode(input, 0, 2), textNode(input, 2)]) {
      expect(projectTextRange(input, leaf, leaf.value, 'text', { from: 0, to: 0 })).toEqual({
        kind: 'unavailable',
        reason: 'position',
      });
    }
  });

  it('declines decoded entities, escapes and non-text nodes', () => {
    for (const input of ['a &amp; b', 'a \\* b']) {
      const leaf = leaves(parseDocumentSync(input).children)[0]!;
      expect(projectTextRange(input, leaf, leaf.value, 'text', { from: 0, to: 1 })).toEqual({
        kind: 'unavailable',
        reason: 'transformed',
      });
    }
    const math = parseDocumentSync('$x$').children[0]!.children![0]!;
    expect(projectTextRange('$x$', math as LumenTextNode, 'x', 'text', { from: 0, to: 1 })).toEqual({
      kind: 'unavailable',
      reason: 'transformed',
    });
  });

  it('requires the entire leaf to match, even when the selected prefix agrees', () => {
    const input = 'a\r\nb\rc';
    const node = textNode(input);
    const range = { from: 0, to: 1 };
    for (const changed of ['a', 'a\nb\rc', 'a\r\nb\nc', 'a\nb\nx', 'a\nb\ncd']) {
      expect(projectTextRange(input, node, changed, 'text', range)).toEqual({
        kind: 'unavailable',
        reason: 'transformed',
      });
      expect(projectTextRange(input, { ...node, value: changed }, 'a\nb\nc', 'source', range)).toEqual({
        kind: 'unavailable',
        reason: 'transformed',
      });
    }
    expect(projectTextRange('a\r\nb\rx', node, node.value, 'text', range)).toEqual({
      kind: 'unavailable',
      reason: 'transformed',
    });
  });

  it('returns an explicit refusal on absent or malformed positions', () => {
    const leaf = textNode('ab');
    const point = { line: 1, column: 1, offset: 0 };
    for (const position of [
      undefined,
      {},
      { start: point },
      { end: point },
      { start: point, end: {} },
      ...[-1, 3, 0.1, NaN, Infinity].flatMap((offset) => [
        { start: { ...point, offset }, end: point },
        { start: point, end: { ...point, offset } },
      ]),
      { start: { ...point, offset: 1 }, end: point },
    ]) {
      const invalid = { ...leaf, position } as LumenTextNode;
      expect(projectTextRange('ab', invalid, leaf.value, 'text', { from: 0, to: 0 })).toEqual({
        kind: 'unavailable',
        reason: 'position',
      });
    }
  });

  it('rejects unknown spaces and invalid ranges without clamping', () => {
    const input = 'xabz';
    const leaf = textNode(input, 1, 3);
    const unavailable = { kind: 'unavailable', reason: 'bounds' };
    for (const space of ['text', 'source'] as const) {
      const offset = space === 'source' ? 1 : 0;
      for (const invalid of [-1, 0.1, 3, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        for (const range of [
          { from: offset + invalid, to: offset + 2 },
          { from: offset, to: offset + invalid },
        ]) {
          expect(projectTextRange(input, leaf, leaf.value, space, range)).toEqual(unavailable);
        }
      }
      expect(projectTextRange(input, leaf, leaf.value, space, { from: offset + 1, to: offset })).toEqual(unavailable);
    }
    // @ts-expect-error JavaScript callers can pass an unknown coordinate space.
    expect(projectTextRange(input, leaf, leaf.value, 'other', { from: 0, to: 1 })).toEqual(unavailable);
  });

  it('accepts immutable inputs and returns independent ranges', () => {
    const input = 'x\r\n😀';
    const leaf = textNode(input);
    Object.freeze(leaf.position!.start);
    Object.freeze(leaf.position!.end);
    Object.freeze(leaf.position);
    Object.freeze(leaf);
    const text = Object.freeze({ from: 2, to: 4 });
    const result = projectTextRange(input, leaf, 'x\n😀', 'text', text);
    expect(result).toEqual({ kind: 'exact', text, source: { from: 3, to: 5 } });
    if (result.kind === 'exact') expect(result.text).not.toBe(text);
  });
});
