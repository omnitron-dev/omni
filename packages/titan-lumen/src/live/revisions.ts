import { extname } from 'node:path';
import { Errors } from '@omnitron-dev/titan/errors';
import type { Transaction } from '@omnitron-dev/titan-database';
import type { LiveRevision, LiveRevisionCursor, LiveRevisionKey, LiveRevisionRestore } from '../types.js';
import { isCanonicalDocumentPath } from '../corpus-files.js';
import { DIGEST, sha256 } from './channels.js';
import { OPERATION_ID } from './range.js';
import type { LumenAuthoringDatabase, RevisionRow } from './schema.js';

const EXTENSIONS = new Set(['.pdx', '.md', '.mdx']);
const CURSOR = new Set(['docId', 'beforeRevision', 'limit']);
const KEY = new Set(['docId', 'revision']);
const RESTORE = new Set([...KEY, 'hash', 'baseRevision', 'baseHash', 'operationId']);
export const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;

export function validPath(path: unknown): path is string {
  return isCanonicalDocumentPath(path, EXTENSIONS) && path.isWellFormed() && extname(path) !== '';
}

function validFields(request: { docId: string }, keys: Set<string>) {
  return !!request && typeof request === 'object' && !Array.isArray(request) &&
    validPath(request.docId) && Object.keys(request).every(key => keys.has(key));
}

export function validateCursor(cursor: LiveRevisionCursor): void {
  if (!validFields(cursor, CURSOR) || (cursor.beforeRevision !== undefined &&
    (!Number.isSafeInteger(cursor.beforeRevision) || cursor.beforeRevision < 1)) ||
    (cursor.limit !== undefined && (!Number.isSafeInteger(cursor.limit) || cursor.limit < 1 || cursor.limit > 50)))
    throw Errors.badRequest('Expected a revision cursor with a page size between 1 and 50');
}

export function validateKey(key: LiveRevisionKey): void {
  if (!validFields(key, KEY) || !Number.isSafeInteger(key.revision) || key.revision < 0)
    throw Errors.badRequest('Expected a document and a non-negative revision');
}

export function validateRestore(input: LiveRevisionRestore): void {
  if (!validFields(input, RESTORE) || !Number.isSafeInteger(input.revision) || input.revision < 0 ||
    !Number.isSafeInteger(input.baseRevision) || input.baseRevision >= Number.MAX_SAFE_INTEGER ||
    input.revision >= input.baseRevision || typeof input.hash !== 'string' || !DIGEST.test(input.hash) ||
    typeof input.baseHash !== 'string' || !DIGEST.test(input.baseHash) ||
    typeof input.operationId !== 'string' || !OPERATION_ID.test(input.operationId))
    throw Errors.badRequest('Restoration requires an older revision, both hashes and an operation ID');
}

export interface DocumentRevision {
  docId: string;
  content: string;
  revision: number;
  hash: string;
  updatedAt: number;
  access: string;
  byteLength: number;
  author: string;
}

export function asRevision(row: RevisionRow): DocumentRevision {
  const revision = Number(row.revision), bytes = Number(row.bytes), updatedAt = Date.parse(row.updated);
  if (typeof row.content !== 'string' || !row.content.isWellFormed() || row.content.includes('\0') ||
    !Number.isSafeInteger(revision) || revision < 0 ||
    !Number.isFinite(updatedAt) || !Number.isSafeInteger(bytes) || bytes !== Buffer.byteLength(row.content) ||
    row.hash !== sha256(row.content))
    throw new Error('Lumen authoring revision integrity check failed');
  return { docId: row.path, content: row.content, revision, hash: row.hash,
    updatedAt, access: row.access, byteLength: bytes, author: row.author };
}

/** Authorization depends on the complete Markdown. Budget the snapshots in
 * the same transaction before loading them, even for metadata-only pages. */
export async function revisionWindow(
  tx: Transaction<LumenAuthoringDatabase>, corpus: string, head: DocumentRevision,
  request: LiveRevisionKey | LiveRevisionCursor, authorize: (content: string) => void,
): Promise<LiveRevision[]> {
  const single = 'revision' in request;
  const top = single ? request.revision : Math.min(head.revision, (request.beforeRevision ?? Infinity) - 1);
  if (top > head.revision) return [];
  const limit = single ? 1 : Math.min(request.limit ?? 20, top + 1);
  const revisions = tx.selectFrom('lumen_document_revisions as v')
    .where('v.corpus', '=', corpus).where('v.path', '=', head.docId).where('v.revision', '<=', top)
    .orderBy('v.revision', 'desc');
  const sizes = await revisions.select(['v.revision', 'v.bytes']).limit(limit).execute();
  if (single && Number(sizes[0]?.revision) !== top) return [];
  if (sizes.length !== limit) throw new Error('Lumen revision history is incomplete');
  let count = 0, total = 0;
  for (const size of sizes) {
    const bytes = Number(size.bytes);
    if (Number(size.revision) !== top - count || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_DOCUMENT_BYTES)
      throw new Error('Lumen revision metadata is invalid');
    if (total + bytes > MAX_DOCUMENT_BYTES) break;
    total += bytes;
    count++;
  }
  const rows = await revisions
    .leftJoin('lumen_document_ranges as r', join => join.onRef('r.corpus', '=', 'v.corpus')
      .onRef('r.path', '=', 'v.path').onRef('r.revision', '=', 'v.revision'))
    .leftJoin('lumen_document_revisions as source', join => join.onRef('source.corpus', '=', 'v.corpus')
      .onRef('source.path', '=', 'v.path').onRef('source.revision', '=', 'r.restored_from'))
    .selectAll('v').select(['r.restored_from', 'source.hash as source_hash']).limit(count).execute();
  return rows.map(row => {
    const { docId, content, revision, hash, byteLength, updatedAt, author } = asRevision(row);
    const restoredFrom = row.restored_from == null ? null : Number(row.restored_from);
    if ((revision === head.revision && hash !== head.hash) || (restoredFrom !== null &&
      (!Number.isSafeInteger(restoredFrom) || restoredFrom < 0 || restoredFrom >= revision - 1 || row.source_hash !== hash)))
      throw new Error('Lumen revision provenance is inconsistent');
    if (hash !== head.hash) authorize(content);
    return { docId, content, revision, hash, byteLength, updatedAt, author: revision === 0 ? null : author, restoredFrom };
  });
}
