import { Fragment, type Node as ProseNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { closeHistory, isHistoryTransaction } from '@tiptap/pm/history';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { editorSource, forEachEditorBlock, hydrateSource } from './source.js';
import type { ResearchEdit } from './collaboration.js';
import { compareVersions } from './source-input.js';
import { matches } from '../research/changes.js';
import { toMarkdownOffset } from './visual-positions.js';

const REMOTE = 'prism:remote';
export const isRemote = (tr: Transaction) => tr.getMeta(REMOTE) === true;
export const markRemote = (tr: Transaction) =>
  tr.setMeta(REMOTE, true).setMeta('addToHistory', false).setMeta('preventUpdate', true);

// Use the editor's own serializer as the coordinate map. A marker lives only in
// a detached document, never in the view, history, transport, or stored source.
function sourcePosition(doc: ProseNode, from: number, to: number) {
  const start = doc.resolve(from);
  if (!start.parent.isTextblock || !start.sameParent(doc.resolve(to))) return undefined;
  const marker = '\uE000' + crypto.randomUUID() + '\uE001';
  const probe = doc.type.schema.text(marker, start.marks());
  const text = editorSource(new Transform(doc).replaceWith(from, to, probe).doc);
  const at = text.indexOf(marker);
  return at === -1 ? undefined : at;
}

const mapped = new WeakMap<Transaction, ResearchEdit>();
// History recreates the transaction, but retains the original block nodes.
// Keep only relative ranges for exact pairs still owned by the editor.
const changes = new WeakMap<ProseNode, WeakMap<ProseNode, ResearchEdit>>();
function blockChange(tr: Transaction) {
  if (tr.steps.length !== 1) return undefined;
  let change: { before: ProseNode; after: ProseNode; offset: number } | undefined;
  tr.mapping.maps[0]!.forEach((from, to, start, end) => {
    const before = tr.before.nodeAt(from),
      after = tr.doc.nodeAt(start);
    if (
      before?.type.name !== 'researchBlock' ||
      after?.type.name !== 'researchBlock' ||
      before.nodeSize !== to - from ||
      after.nodeSize !== end - start
    )
      return;
    let offset = 0;
    forEachEditorBlock(tr.before, (node, pos, prefix, raw) => {
      if (pos < from) offset += prefix.length + raw.length;
      else if (pos === from && node === before) change = { before, after, offset: offset + prefix.length };
    });
  });
  return change;
}
function remember(from: ProseNode, to: ProseNode, edit: ResearchEdit) {
  let entries = changes.get(from);
  if (!entries) changes.set(from, (entries = new WeakMap()));
  entries.set(to, edit);
}
/** Preserve an explicitly selected range, even when equal rows or words
 * would otherwise let a minimal diff slide to an earlier occurrence. */
export function markVisualEdit(tr: Transaction, edit: ResearchEdit) {
  const before = editorSource(tr.before),
    after = editorSource(tr.doc);
  const { from, to, patch } = edit;
  if (
    !matches(before, after, [{ fromA: from, toA: to, fromB: from, toB: from + patch.length }]) ||
    after.slice(from, from + patch.length) !== patch
  )
    throw Error('invalid_visual_edit');
  mapped.set(tr, { from, to, patch });
  const pair = blockChange(tr);
  if (pair) {
    const at = from - pair.offset;
    remember(pair.before, pair.after, { from: at, to: to - pair.offset, patch });
    remember(pair.after, pair.before, { from: at, to: at + patch.length, patch: before.slice(from, to) });
  }
}

// A DOM mutation can be represented by several identical PM steps when
// adjacent text repeats. Capture the user's target *before* the browser
// inserts text. Only an exact match against both sources is authoritative.
export function inputTarget(view: EditorView, event: InputEvent) {
  if (event.defaultPrevented || !view.editable || event.isComposing || view.composing) return undefined;
  const patch =
    event.inputType === 'insertText'
      ? event.data
      : event.inputType === 'deleteContentBackward' || event.inputType === 'deleteContentForward'
        ? ''
        : null;
  if (patch === null) return undefined;
  const { doc, selection } = view.state;
  const ranges = event.getTargetRanges?.() ?? [];
  if (ranges.length > 1) return undefined;
  const range = ranges[0];
  if (range && (!view.dom.contains(range.startContainer) || !view.dom.contains(range.endContainer))) return undefined;
  const from = range ? view.posAtDOM(range.startContainer, range.startOffset) : selection.from;
  const to = range ? view.posAtDOM(range.endContainer, range.endOffset) : selection.to;
  if (from < 0 || to < from || (!patch && from === to)) return undefined;
  return { doc, from, to, patch };
}

export function visualEdit(tr: Transaction, target?: ReturnType<typeof inputTarget>): ResearchEdit | undefined {
  if (!tr.docChanged || isRemote(tr)) return undefined;
  if (mapped.has(tr)) return mapped.get(tr);
  const before = editorSource(tr.before),
    after = editorSource(tr.doc);
  if (target?.doc === tr.before && before !== after && !isHistoryTransaction(tr)) {
    const from = toMarkdownOffset(tr.before, target.from, true);
    const to = target.from === target.to ? from : toMarkdownOffset(tr.before, target.to, false);
    const { patch } = target;
    if (
      from !== undefined &&
      to !== undefined &&
      after.startsWith(patch, from) &&
      matches(before, after, [{ fromA: from, toA: to, fromB: from, toB: from + patch.length }])
    ) {
      const change = { from, to, patch };
      mapped.set(tr, change);
      return change;
    }
  }
  if (isHistoryTransaction(tr)) {
    const pair = blockChange(tr);
    const known = pair && changes.get(pair.before)?.get(pair.after);
    if (pair && known) {
      const restored = { from: known.from + pair.offset, to: known.to + pair.offset, patch: known.patch };
      markVisualEdit(tr, restored);
      return restored;
    }
  }
  const [diff] = compareVersions(before, after);
  let edit = diff && { from: diff.fromA, to: diff.toA, patch: after.slice(diff.fromB, diff.toB) };
  if (tr.steps.length === 1) {
    // Anchor a text replacement to its actual StepMap, even in repeated
    // passages where a minimal Markdown diff would move someone else's quote.
    tr.mapping.maps[0]!.forEach((from, to, start, end) => {
      if (from < to && diff && !tr.before.resolve(from).sameParent(tr.before.resolve(to))) {
        // A visual range may span multiple root blocks. A Markdown separator
        // has a different width from the corresponding pair of PM wrappers.
        const a = toMarkdownOffset(tr.before, from, true);
        const b = toMarkdownOffset(tr.before, to);
        if (a !== undefined && b !== undefined && b > a) {
          const endB = after.length - (before.length - b);
          if (matches(before, after, [{ fromA: a, toA: b, fromB: a, toB: endB }])) {
            edit = { from: a, to: b, patch: after.slice(a, endB) };
            return;
          }
        }
      }
      const width = to - from,
        inserted = end - start;
      if (after.length - before.length !== inserted - width || (!width && !inserted)) return;
      // The suffix-first diff gives the leftmost match. When it consumes the
      // entire step and cannot slide right, avoid a second full serialization.
      if (
        diff &&
        diff.toA - diff.fromA === width &&
        diff.toB - diff.fromB === inserted &&
        before[diff.fromA] !== after[diff.fromB]
      )
        return;
      const at = sourcePosition(tr.before, from, to);
      if (at === undefined || !matches(before, after, [{ fromA: at, toA: at + width, fromB: at, toB: at + inserted }]))
        return;
      edit = { from: at, to: at + width, patch: after.slice(at, at + inserted) };
    });
  }
  if (edit) mapped.set(tr, edit);
  return edit;
}

function sameBody(a: ProseNode, b: ProseNode) {
  return a.content.eq(b.content) && a.attrs.prefix === b.attrs.prefix;
}

/** Apply an incoming edition as a non-history transaction. Match boundary
 * blocks by their rendered content so local block IDs and undo mappings live
 * across remote typing, changes to marks, and insertion of new blocks. */
export function remoteTransaction(state: EditorState, source: string, edit?: ResearchEdit) {
  const before = state.doc;
  if (editorSource(before) === source) return undefined;
  const next = state.schema.nodeFromJSON(hydrateSource(source, state.schema));
  const tr = markRemote(closeHistory(state.tr));
  let left = 0,
    right = 0;
  const count = Math.min(before.childCount, next.childCount);
  while (left < count && sameBody(before.child(left), next.child(left))) left++;
  while (
    right < count - left &&
    sameBody(before.child(before.childCount - right - 1), next.child(next.childCount - right - 1))
  )
    right++;

  const blocks: ProseNode[] = [];
  next.forEach((block, _pos, i) => {
    const index =
      i < left
        ? i
        : i >= next.childCount - right
          ? before.childCount - next.childCount + i
          : next.childCount === before.childCount
            ? i
            : -1;
    blocks.push(index < 0 ? block : before.child(index).copy(block.content));
  });
  const target = before.copy(Fragment.fromArray(blocks));
  const start = before.content.findDiffStart(target.content);
  const end = before.content.findDiffEnd(target.content);
  if (start !== null && end) {
    // The two diff bounds cross for repeated characters. Use the incoming
    // source coordinate when it disambiguates where the change occurred.
    let pos = start,
      replaced = 0;
    const first = Math.min(end.a, end.b);
    if (edit && first < start) {
      const at = sourcePosition(before, first, first);
      if (at !== undefined) {
        pos = Math.min(start, Math.max(first, first + edit.from - at));
        // Do not reduce a known replacement to a deletion of one identical
        // character. A caret inside the replaced range follows the inserted text.
        const width = edit.to - edit.from;
        if (
          width - edit.patch.length === end.a - end.b &&
          pos + width <= before.content.size &&
          pos + edit.patch.length <= target.content.size &&
          before.resolve(pos).sameParent(before.resolve(pos + width)) &&
          target.resolve(pos).sameParent(target.resolve(pos + edit.patch.length)) &&
          target.textBetween(pos, pos + edit.patch.length) === edit.patch &&
          before.textBetween(pos, pos + width) === editorSource(before).slice(edit.from, edit.to)
        )
          replaced = Math.min(width, edit.patch.length);
      }
    }
    const overlap = Math.max(0, pos - first) + replaced;
    tr.replace(pos, end.a + overlap, target.slice(pos, end.b + overlap));
    if (!tr.doc.content.eq(target.content)) throw Error('Unable to map the visual change');
  }
  // Metadata updates use identity position maps. Replacing block wrappers
  // just to refresh their raw source would destroy the editor's undo mapping.
  next.forEach((block, offset, index) => {
    const existing = tr.doc.child(index);
    const previousId = index ? tr.doc.child(index - 1).attrs.id : null;
    if (existing.attrs.precededBy !== previousId) tr.setNodeAttribute(offset, 'precededBy', previousId);
    for (const key of ['baseline', 'raw', 'prefix']) {
      if (block.attrs[key] !== existing.attrs[key]) tr.setNodeAttribute(offset, key, block.attrs[key]);
    }
  });
  if (next.attrs.tail !== before.attrs.tail) tr.setDocAttribute('tail', next.attrs.tail);
  if (editorSource(tr.doc) !== source) throw Error('Source cannot be represented losslessly');
  return tr;
}
