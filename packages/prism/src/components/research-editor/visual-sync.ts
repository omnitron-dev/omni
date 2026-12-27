import { Fragment, type Node as ProseNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { closeHistory } from '@tiptap/pm/history';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { editorSource, hydrateSource } from './source.js';
import type { ResearchEdit } from './collaboration.js';
import { compareVersions } from './source-input.js';
import { matches } from '../research/changes.js';

const REMOTE = 'prism:remote';
export const isRemote = (tr: Transaction) => tr.getMeta(REMOTE) === true;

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
export function visualEdit(tr: Transaction): ResearchEdit | undefined {
  if (!tr.docChanged || isRemote(tr)) return undefined;
  if (mapped.has(tr)) return mapped.get(tr);
  const before = editorSource(tr.before),
    after = editorSource(tr.doc);
  const [diff] = compareVersions(before, after);
  let edit = diff && { from: diff.fromA, to: diff.toA, patch: after.slice(diff.fromB, diff.toB) };
  if (tr.steps.length === 1) {
    // Anchor a text replacement to its actual StepMap, even in repeated
    // passages where a minimal Markdown diff would move someone else's quote.
    tr.mapping.maps[0]!.forEach((from, to, start, end) => {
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
  const tr = closeHistory(state.tr).setMeta(REMOTE, true).setMeta('addToHistory', false).setMeta('preventUpdate', true);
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
