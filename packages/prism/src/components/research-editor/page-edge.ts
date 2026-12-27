import { Selection, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import { closeHistory } from '@tiptap/pm/history';
import type { EditorView } from '@tiptap/pm/view';
import type { Direction } from './article-window.js';
import { editorSource, forEachEditorBlock, hydrateSource } from './source.js';
import { markRemote, markVisualEdit } from './visual-sync.js';
import { toMarkdownOffset } from './visual-positions.js';

export interface PageEdges {
  previous?: string;
  next?: string;
  open(direction: Direction, prepare: (source: string) => () => boolean): void;
}

export function edgeKey(
  view: EditorView,
  event: KeyboardEvent
): { direction: Direction; action: 'move' | 'join' | 'select' } | undefined {
  if (event.isComposing || view.composing || event.altKey || event.metaKey || event.ctrlKey || event.defaultPrevented)
    return undefined;
  const { selection, doc } = view.state;
  if (!(selection instanceof TextSelection)) return undefined;
  const { key, shiftKey } = event;
  const join = key === 'Backspace' || key === 'Delete';
  if (join && (shiftKey || !selection.empty)) return undefined;
  if (!join && (!['ArrowLeft', 'ArrowRight'].includes(key) || (!shiftKey && !selection.empty))) return undefined;
  const direction = key === 'Backspace' || key === 'ArrowLeft' ? -1 : 1;
  const end = direction === -1 ? Selection.atStart(doc) : Selection.atEnd(doc);
  if (selection.head !== end.head || !(end instanceof TextSelection)) return undefined;
  // Lists and nested widgets own their own delete/backspace commands.
  if (join && (selection.$head.depth !== 2 || selection.$head.parent.type.name !== 'paragraph')) return undefined;
  return { direction, action: join ? 'join' : shiftKey ? 'select' : 'move' };
}

// Extend the current ProseMirror document by inserting at one known edge.
// A minimal string diff would insert repeated paragraphs at the wrong end,
// moving the cursor and the targets of history steps.
export function expandPage(
  state: EditorState,
  source: string,
  direction: Direction,
  action: 'show' | 'select' | 'move' | 'join'
) {
  const { doc, selection } = state;
  const before = editorSource(doc);
  const prepend = direction === -1;
  if (prepend ? !source.endsWith(before) : !source.startsWith(before)) throw Error('stale_article_window');
  const next = state.schema.nodeFromJSON(hydrateSource(source, state.schema));
  const extra = next.childCount - doc.childCount;
  if (extra <= 0) throw Error('article_boundary');
  // A new definition can change an existing literal into a link. Never
  // substitute that interpretation or lose a pending local change.
  for (let i = 0; i < doc.childCount; i++) {
    if (!doc.child(i).content.eq(next.child(i + (prepend ? extra : 0)).content)) throw Error('article_reinterpreted');
  }
  const added = prepend
    ? next.content.cut(0, next.content.size - doc.content.size)
    : next.content.cut(doc.content.size);
  const seam = prepend ? added.size : doc.content.size;
  const tr = markRemote(closeHistory(state.tr)).insert(prepend ? 0 : seam, added);
  // The old page tail becomes the first incoming block's prefix.
  const index = prepend ? extra : doc.childCount;
  tr.setNodeAttribute(seam, 'prefix', next.child(index).attrs.prefix);
  tr.setNodeAttribute(seam, 'precededBy', tr.doc.child(index - 1).attrs.id);
  tr.setDocAttribute('tail', next.attrs.tail);
  if (editorSource(tr.doc) !== source) throw Error('article_roundtrip');
  const neighbor = Selection.findFrom(tr.doc.resolve(seam), direction);
  const original = Selection.findFrom(tr.doc.resolve(seam), -direction);
  if (!neighbor || !original) throw Error('article_selection');
  if (action === 'select' && neighbor instanceof TextSelection)
    tr.setSelection(TextSelection.create(tr.doc, selection.anchor + (prepend ? added.size : 0), neighbor.head));
  else if (action === 'show' && !selection.empty) tr.setSelection(selection.map(tr.doc, tr.mapping));
  else tr.setSelection(action === 'join' || action === 'show' ? original : neighbor);
  return { tr: tr.scrollIntoView(), seam };
}

// Preserve the literal slices on both sides of a selection, including math,
// significant spaces and the author's choice of Markdown delimiters. Retain
// the splice only when the normal parser proves it has exactly the new body.
function literalRange(tr: Transaction, left: number, right: number, patch: string) {
  const before = tr.before;
  const a = before.resolve(left),
    b = before.resolve(right);
  if (a.depth !== 2 || b.depth !== 2 || a.index(0) === b.index(0)) return;
  const from = toMarkdownOffset(before, left, true),
    to = toMarkdownOffset(before, right);
  if (from === undefined || to === undefined || from >= to) return;
  const pos = a.before(1);
  const original = editorSource(before);
  const expected = original.slice(0, from) + patch + original.slice(to);
  if (editorSource(tr.doc) !== expected) {
    let start = -1,
      end = -1,
      previous = 0;
    forEachEditorBlock(before, (_node, at, prefix, raw) => {
      previous += prefix.length;
      if (at === pos) start = previous;
      previous += raw.length;
      if (at === b.before(1)) end = previous;
    });
    if (start < 0 || start > from || end < to) return;
    const raw = original.slice(start, from) + patch + original.slice(to, end);
    const block = tr.doc.nodeAt(pos);
    if (!block) return;
    let candidate;
    try {
      candidate = tr.doc.type.schema.nodeFromJSON(hydrateSource(raw, tr.doc.type.schema));
    } catch {
      return;
    }
    const parsed = candidate.firstChild;
    if (!parsed || candidate.childCount !== 1 || parsed.attrs.raw !== raw || !parsed.content.eq(block.content)) return;
    tr.setNodeAttribute(pos, 'raw', raw);
    tr.setNodeAttribute(pos, 'baseline', parsed.attrs.baseline);
  }
  if (original !== expected && editorSource(tr.doc) === expected) markVisualEdit(tr, { from, to, patch });
}

// Native DOM replacement across two root blocks can flatten a math node's
// rendered KaTeX into duplicated plain text before PM sees the mutation.
// Commit against the model while both endpoints and atoms still exist.
export function replaceAcrossBlocks(view: EditorView, event: InputEvent) {
  if (event.defaultPrevented || !event.cancelable || !view.editable || view.composing || event.isComposing)
    return false;
  const { selection, tr } = view.state;
  if (!(selection instanceof TextSelection) || selection.$from.index(0) === selection.$to.index(0)) return false;
  const patch =
    event.inputType === 'insertText'
      ? event.data
      : ['deleteContentBackward', 'deleteContentForward'].includes(event.inputType)
        ? ''
        : null;
  if (patch === null) return false;
  event.preventDefault();
  if (patch) tr.insertText(patch);
  else tr.deleteSelection();
  literalRange(tr, selection.from, selection.to, patch);
  view.dispatch(closeHistory(tr).scrollIntoView());
  return true;
}

// Only remove a paragraph boundary in response to an explicit Delete or
// Backspace. Joining a heading, list, atom or table would lose structure.
export function joinAtSeam(view: EditorView, seam: number) {
  const { doc, tr } = view.state;
  const { nodeBefore: left, nodeAfter: right } = doc.resolve(seam);
  if (
    !left ||
    !right ||
    ![left, right].every((node) => node.childCount === 1 && node.firstChild!.type.name === 'paragraph')
  )
    return;
  const at = seam - 2;
  tr.delete(at, seam + 2);
  if (tr.doc.childCount !== doc.childCount - 1 || tr.doc.content.size !== doc.content.size - 4) return;
  tr.setSelection(TextSelection.create(tr.doc, at));
  literalRange(tr, at, seam + 2, '');
  view.dispatch(closeHistory(tr).scrollIntoView());
  view.dispatch(closeHistory(view.state.tr));
}
