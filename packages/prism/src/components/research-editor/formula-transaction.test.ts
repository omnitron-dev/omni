import { EditorState, TextSelection, NodeSelection } from '@tiptap/pm/state';
import { getSchema } from '@tiptap/core';
import { expect, it } from 'vitest';
import { researchExtensions } from './extensions.js';
import { editorSource, hydrateSource } from './source.js';
import { formulaTarget, formulaTransaction, rebaseFormula } from './formula-transaction.js';
import { visualEdit } from './visual-sync.js';

const schema = getSchema(researchExtensions());
function open(source: string, occurrence = 0) {
  const doc = schema.nodeFromJSON(hydrateSource(source, schema));
  const positions: number[] = [];
  doc.descendants((node, pos) => {
    if (['mathInline', 'mathBlock'].includes(node.type.name)) positions.push(pos);
  });
  const pos = positions[occurrence];
  return EditorState.create({
    doc,
    selection: pos === undefined ? TextSelection.create(doc, 2) : NodeSelection.create(doc, pos),
  });
}
it('keeps exact byte spelling around an inline equation and emits the selected UTF-16 range', () => {
  const source = '\uFEFF# Heading\r\n\r\n__Proof__ 😀 $a$ and $a$ x   \r\n';
  const state = open(source, 1);
  const target = formulaTarget(state, 'edit');
  expect(formulaTransaction(state, target, 'a')).toBeUndefined();
  const change = formulaTransaction(state, target, '\\frac{a}{b}')!;
  const at = source.lastIndexOf('$a$') + 1;
  expect(editorSource(change.doc)).toBe(source.slice(0, at) + '\\frac{a}{b}' + source.slice(at + 1));
  expect(visualEdit(change)).toEqual({ from: at, to: at + 1, patch: '\\frac{a}{b}' });
});
it('preserves display fences and original ending, including CRLF', () => {
  const source = 'Before.\r\n\r\n$$$$\r\n x^{2} \r\n$$$$\r\n\r\nAfter.';
  const state = open(source);
  const change = formulaTransaction(state, formulaTarget(state, 'edit'), '\\sum_i x_i')!;
  expect(editorSource(change.doc)).toBe(source.replace(' x^{2} ', '\\sum_i x_i'));
});
it('inserts into an empty document or after an existing block without placeholder text', () => {
  for (const existing of ['', 'Statement.\r\n\r\nNext.']) {
    const state = open(existing);
    const change = formulaTransaction(state, formulaTarget(state, 'display'), '\\pi')!;
    expect(editorSource(change.doc)).toBe(
      existing ? 'Statement.\r\n\r\n$$\r\n\\pi\r\n$$\r\n\r\nNext.' : '$$\n\\pi\n$$'
    );
    const inline = formulaTransaction(state, formulaTarget(state, 'inline'), 'x^2')!;
    expect(editorSource(inline.doc)).toBe('$x^2$' + existing);
  }
});
it('rebases an open formula against the full draft, refusing an overlapping amendment', () => {
  const page = 'A $a$ and $a$ z',
    before = 'Chapter.\n\n';
  const state = open(page, 1);
  const target = formulaTarget(state, 'edit', before + page, before.length);
  const move = rebaseFormula(target, { from: 0, to: 0, patch: '😀' }, before + page)!;
  expect(move.from).toBe(target.from + 2);
  const tr = formulaTransaction(state, move, 'b', before.length + 2)!;
  expect(editorSource(tr.doc)).toBe('A $a$ and $b$ z');
  expect(rebaseFormula(move, { from: move.from + 1, to: move.to - 1, patch: 'b' }, move.source)).toBeUndefined();
});

it('retains custom emphasis and extra whitespace during in-place MathLive typing', () => {
  const source = '__Proof__  $x$ and _another_ $x$ word   \r\n';
  const state = open(source, 1);
  const tr = state.tr.setNodeAttribute(state.selection.from, 'tex', 'x^2');
  expect(editorSource(tr.doc)).toBe(source.replace('$x$ word', '$x^2$ word'));
});
