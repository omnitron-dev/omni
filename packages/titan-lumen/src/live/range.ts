import { sha256 } from './channels.js';
import type { LiveEditChange, LiveEditCursor, LiveEditPage, LiveRangeEdit } from '../types.js';
import type { RangeRow } from './schema.js';
import type { DocumentRevision } from './live-edit.service.js';

export const OPERATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURSOR_KEYS = new Set(['docId', 'afterRevision', 'afterHash', 'limit']);

export function validCursor(cursor: LiveEditCursor): boolean {
  return !!cursor && typeof cursor === 'object' && !Array.isArray(cursor) &&
    Object.keys(cursor).every(key => CURSOR_KEYS.has(key)) &&
    Number.isSafeInteger(cursor.afterRevision) && cursor.afterRevision >= 0 &&
    typeof cursor.afterHash === 'string' && /^[0-9a-f]{64}$/.test(cursor.afterHash) &&
    (cursor.limit === undefined || (Number.isSafeInteger(cursor.limit) && cursor.limit >= 1 && cursor.limit <= 100));
}

export function resetPage(docId: string): LiveEditPage {
  return { docId, changes: [], more: false, reset: true };
}

export function validRange(edit: Partial<LiveRangeEdit>): boolean {
  return Number.isSafeInteger(edit.from) && edit.from! >= 0 &&
    Number.isSafeInteger(edit.to) && edit.to! >= edit.from! &&
    typeof edit.operationId === 'string' && OPERATION_ID.test(edit.operationId);
}

export function split(text: string, offset: number) {
  const code = text.charCodeAt(offset);
  return (code >= 0xdc00 && code <= 0xdfff) || (code === 10 && text.charCodeAt(offset - 1) === 13);
}

/** Both versions need legal mapping boundaries. Even a deletion can join
 * previously separate line endings into a CRLF across the splice. */
export function applyRange(source: string, edit: Pick<LiveRangeEdit, 'from' | 'to' | 'patch'>): string | undefined {
  const { from, to, patch } = edit;
  if (to > source.length || split(source, from) || split(source, to)) return undefined;
  const next = source.slice(0, from) + patch + source.slice(to);
  if (split(next, from) || split(next, from + patch.length)) return undefined;
  return next;
}

export function rangeRecord(corpus: string, author: string, edit: LiveRangeEdit, restoredFrom?: number): RangeRow {
  const { docId, baseRevision, baseHash, operationId, from, to, patch } = edit;
  const request = restoredFrom === undefined
    ? [corpus, docId, author, operationId, baseRevision, baseHash, from, to, patch]
    : ['restore', corpus, docId, author, operationId, baseRevision, baseHash, restoredFrom, sha256(patch)];
  return {
    corpus, path: docId, revision: baseRevision + 1, author, operation_id: operationId,
    start_offset: from, end_offset: to, request_hash: sha256(JSON.stringify(request)),
    ...(restoredFrom === undefined ? {} : { restored_from: restoredFrom }),
  };
}

/** Reconstruct the exact insertion from the recorded offsets and adjacent
 * authorized snapshots. Repeated text never requires a guess about its source. */
export function recordedChange(
  before: DocumentRevision, after: DocumentRevision, record: RangeRow, userId: string,
): LiveEditChange {
  const { start_offset: from, end_offset: to, operation_id: operationId } = record;
  const restoredFrom = record.restored_from == null ? undefined : Number(record.restored_from);
  if (restoredFrom !== undefined && (!Number.isSafeInteger(restoredFrom) || restoredFrom < 0 ||
    restoredFrom >= before.revision || from !== 0 || to !== before.content.length))
    throw new Error('Lumen restored range integrity check failed');
  const inserted = after.content.length - before.content.length + to - from;
  const patch = after.content.slice(from, from + inserted);
  const edit: LiveRangeEdit = {
    mode: 'range', docId: before.docId, baseRevision: before.revision, baseHash: before.hash, operationId,
    from, to, patch,
  };
  if (Number(record.revision) !== after.revision || before.revision + 1 !== after.revision ||
    record.path !== before.docId || before.docId !== after.docId || record.author !== after.author ||
    !validRange(edit) || inserted < 0 || !patch.isWellFormed() || applyRange(before.content, edit) !== after.content ||
    record.request_hash !== rangeRecord(record.corpus, after.author, edit, restoredFrom).request_hash)
    throw new Error('Lumen edit range integrity check failed');
  return {
    revision: after.revision, hash: after.hash, from, to, patch,
    operationId: after.author === userId ? operationId : null,
  };
}
