import type { EditorState, Transaction } from '@tiptap/pm/state';
import { TextSelection, NodeSelection } from '@tiptap/pm/state';
import { closeHistory } from '@tiptap/pm/history';
import type { Node as ProseNode } from '@tiptap/pm/model';
import { editorSource, forEachEditorBlock, hydrateSource } from './source.js';
import { toEditorPosition, toMarkdownOffset } from './visual-positions.js';
import { markVisualEdit } from './visual-sync.js';
import { formulaEdit } from './formula-source.js';
import type { ResearchEdit } from './collaboration.js';

export interface FormulaTarget {
  source: string;
  from: number;
  to: number;
  display: boolean;
  editing: boolean;
  initial: string;
}

function requireTarget(condition: unknown): asserts condition {
  if (!condition) throw Error('stale_formula');
}

function envelopes(doc: ProseNode) {
  let end = 0;
  const result: { pos: number; from: number; to: number; node: ProseNode; raw: string }[] = [];
  forEachEditorBlock(doc, (node, pos, prefix, raw) => {
    const from = end + prefix.length;
    end = from + raw.length;
    result.push({ pos, from, to: end, node, raw });
  });
  return result;
}

export function selectedFormula(state: EditorState) {
  const selection = state.selection;
  return selection instanceof NodeSelection && ['mathBlock', 'mathInline'].includes(selection.node.type.name)
    ? selection.node
    : undefined;
}

/** Coordinates refer to the authorized full draft, even inside a paged editor. */
export function formulaTarget(
  state: EditorState,
  mode: 'inline' | 'display' | 'edit',
  source = editorSource(state.doc),
  offset = 0
): FormulaTarget {
  const { selection, doc } = state;
  requireTarget(source.startsWith(editorSource(doc), offset));
  const atom = selectedFormula(state);
  if (mode === 'display') {
    const block = envelopes(doc)[Math.min(selection.$from.index(0), doc.childCount - 1)];
    requireTarget(block);
    const at = offset + block.to;
    return { display: true, editing: false, from: at, to: at, source, initial: '' };
  }
  const editing = mode === 'edit';
  if (editing) requireTarget(atom);
  else
    requireTarget(
      selection instanceof TextSelection &&
        selection.$from.sameParent(selection.$to) &&
        !selection.$from.parent.type.spec.code
    );
  const start = toMarkdownOffset(doc, selection.from, true);
  const end = selection.empty ? start : toMarkdownOffset(doc, selection.to);
  requireTarget(start !== undefined && end !== undefined && start <= end);
  const from = offset + start,
    to = offset + end;
  const initial = editing ? String(atom!.attrs.tex) : source.slice(from, to);
  if (!editing) requireTarget(doc.textBetween(selection.from, selection.to) === initial);
  return { display: editing && atom!.type.name === 'mathBlock', editing, from, to, source, initial };
}

/** Never rediscover an equation by matching TeX. Repeated expressions are
 * distinct. Only a confirmed disjoint operation may move the target. */
export function rebaseFormula(target: FormulaTarget, edit: ResearchEdit, old: string): FormulaTarget | undefined {
  if (old !== target.source) return undefined;
  const before = edit.to <= target.from;
  if (!before && edit.from < target.to) return undefined;
  if (target.from === target.to && edit.from <= target.from && edit.to >= target.from) return undefined;
  const delta = before ? edit.patch.length - (edit.to - edit.from) : 0;
  return {
    ...target,
    source: old.slice(0, edit.from) + edit.patch + old.slice(edit.to),
    from: target.from + delta,
    to: target.to + delta,
  };
}

// The candidate must parse as one equation in its actual Markdown context.
// Replace only the affected block and keep all neighboring identities intact.
export function formulaTransaction(
  state: EditorState,
  target: FormulaTarget,
  tex: string,
  offset = 0
): Transaction | undefined {
  const { doc, schema } = state;
  const source = editorSource(doc);
  const from = target.from - offset,
    to = target.to - offset;
  requireTarget(target.source.startsWith(source, offset) && from >= 0 && to <= source.length && to >= from);
  if (tex === target.initial && target.editing) return undefined;
  const current = envelopes(doc).find((b) => from >= b.from && to <= b.to);
  requireTarget(current);
  const display = target.display;
  const separate = display && !target.editing;
  if (separate) requireTarget(from === current.to && from === to);
  const raw = target.editing ? source.slice(from, to) : '';
  const nl = raw.match(/\r\n?|\n/)?.[0] ?? source.match(/\r\n?|\n/)?.[0] ?? '\n';
  const text = tex.replace(/\r\n?|\n/g, nl);
  const update = formulaEdit(raw, target.initial, text, display, nl);
  const start = from + update.from,
    end = target.editing ? from + update.to : to;
  const next = separate
    ? update.patch
    : source.slice(current.from, start) + update.patch + source.slice(end, current.to);
  const parsed = hydrateSource(next, schema);
  const block = parsed.content?.[0];
  requireTarget(parsed.content?.length === 1 && block?.attrs?.raw === next);
  const add = separate && current.raw.length > 0;
  const prefix = add ? nl + nl : String(current.node.attrs.prefix ?? '');
  const replacement = schema.nodeFromJSON({
    ...block,
    attrs: {
      ...block.attrs,
      prefix,
      id: add ? block.attrs.id : current.node.attrs.id,
      precededBy: add ? current.node.attrs.id : current.node.attrs.precededBy,
    },
  });
  const pos = add ? current.pos + current.node.nodeSize : current.pos;
  const tr = closeHistory(state.tr.replaceWith(pos, add ? pos : pos + current.node.nodeSize, replacement));
  const at = separate ? pos + 1 : toEditorPosition(tr.doc, from, true);
  requireTarget(at !== undefined);
  const updated = tr.doc.nodeAt(at);
  requireTarget(updated?.type.name === (display ? 'mathBlock' : 'mathInline') && updated.attrs.tex === text);
  if (!separate) {
    const a = toEditorPosition(doc, from, true),
      b = from === to ? a : toEditorPosition(doc, to);
    requireTarget(a !== undefined && b !== undefined);
    if (target.editing) {
      const old = doc.nodeAt(a);
      requireTarget(old?.type === updated.type && old.attrs.tex === target.initial && a + old.nodeSize === b);
    }
    // Any markup change outside the exact requested span is a failed edit.
    const expected = state.tr.replaceWith(a, b, updated).doc;
    requireTarget(
      expected.childCount === tr.doc.childCount &&
        expected.child(doc.resolve(current.pos).index(0)).content.eq(replacement.content)
    );
  }
  const edit = { from: start, to: end, patch: (add ? prefix : '') + update.patch };
  markVisualEdit(tr, edit);
  return tr
    .setSelection(display ? NodeSelection.create(tr.doc, pos) : TextSelection.create(tr.doc, at + updated.nodeSize))
    .scrollIntoView();
}
