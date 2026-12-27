import { editable } from './workflow-policy.js';
import { Errors } from '@omnitron-dev/titan/errors';
import { withTransactionRetry, type Transaction } from '@omnitron-dev/titan-database';
import type {
  LiveEditEvent, LiveEditResult, LiveRangeEdit, LiveSuggestion, LiveSuggestionCursor, LiveSuggestionPage,
  LiveSuggestionResult, LiveSuggestionStatus, LiveSuggestionWrite,
} from '../types.js';
import { DIGEST, sha256 } from './channels.js';
import { applyRange, OPERATION_ID, rangeRecord, validRange } from './range.js';
import { ReviewContext, type ReviewSource } from './review-context.js';
import { MAX_DOCUMENT_BYTES, validPath } from './revisions.js';
import type { DocumentRow, LumenAuthoringDatabase, SuggestionRow } from './schema.js';

type Tx = Transaction<LumenAuthoringDatabase>;
type Commit = (tx: Tx, edit: LiveRangeEdit) => Promise<LiveEditResult & { event?: LiveEditEvent }>;
type Outcome = { result: LiveSuggestionResult; changed?: true; event?: LiveEditEvent };
type Proposal = Extract<LiveSuggestionWrite, { action: 'propose' }>;
const conflict: Outcome = { result: { success: false, conflict: true } };
const MAX_ID = 2_147_483_647;
const MAX_UNITS = 4096;
const statuses = new Set<LiveSuggestionStatus>(['open', 'accepted', 'rejected', 'detached']);
const cursorKeys = new Set(['docId', 'status', 'limit', 'beforeId']);
const common = ['docId', 'operationId', 'baseRevision', 'baseHash', 'action'];
const proposeKeys = new Set([...common, 'from', 'to', 'quote', 'patch']);
const decisionKeys = new Set([...common, 'id']);
const validId = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= MAX_ID;
const text = (value: string) => typeof value === 'string' && value.length <= MAX_UNITS &&
  value.isWellFormed() && !value.includes('\0');

export function validateSuggestionCursor(input: LiveSuggestionCursor): void {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !validPath(input.docId) ||
    Object.keys(input).some(key => !cursorKeys.has(key)) ||
    (input.status !== undefined && !statuses.has(input.status)) ||
    (input.beforeId !== undefined && !validId(input.beforeId)) ||
    (input.limit !== undefined && (!validId(input.limit) || input.limit > 50)))
    throw Errors.badRequest('Invalid suggestion cursor or page size');
}

export function validateSuggestionWrite(input: LiveSuggestionWrite): void {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !validPath(input.docId) ||
    typeof input.operationId !== 'string' || !OPERATION_ID.test(input.operationId) ||
    !Number.isSafeInteger(input.baseRevision) || input.baseRevision < 0 || input.baseRevision >= Number.MAX_SAFE_INTEGER ||
    typeof input.baseHash !== 'string' || !DIGEST.test(input.baseHash))
    throw Errors.badRequest('A suggestion requires a document, operation ID, revision and hash');
  if (input.action === 'propose') {
    if (Object.keys(input).some(key => !proposeKeys.has(key)) || !validRange(input) ||
      !text(input.quote) || !text(input.patch) || input.to - input.from !== input.quote.length || input.quote === input.patch)
      throw Errors.badRequest('Expected a changed UTF-16 range with a quote and replacement up to 4096 units each');
  } else if (Object.keys(input).some(key => !decisionKeys.has(key)) ||
    (input.action !== 'accept' && input.action !== 'reject') || !validId(input.id))
    throw Errors.badRequest('Expected a suggestion ID and accept or reject');
}

const detached = { status: 'detached', start_offset: null, end_offset: null } as const;

/** The text writer owns the head lock. A zero-length anchor exists at a
 * particular gap, so two insertions at that same gap also conflict. */
export async function advanceSuggestions(tx: Tx, old: DocumentRow, edit?: LiveRangeEdit): Promise<void> {
  if (old.suggestion_revision == null) return;
  const active = tx.updateTable('lumen_suggestions').where('corpus', '=', old.corpus)
    .where('path', '=', old.path).where('status', '=', 'open').where('start_offset', 'is not', null);
  if (!edit || Number(old.suggestion_revision) !== Number(old.revision)) {
    await active.set(detached).execute();
    return;
  }
  const { from, to, patch } = edit;
  if (from === to && patch.length === 0) return;
  // Limit the overlap scan to the maximum possible quoted range.
  const nearby = active.where('start_offset', '>', from - MAX_UNITS);
  if (from === to) {
    await nearby.where('start_offset', '<=', from).where(eb => eb.or([
      eb.and([eb('start_offset', '<', from), eb('end_offset', '>', from)]),
      eb.and([eb('start_offset', '=', from), eb('end_offset', '=', from)]),
    ])).set(detached).execute();
  } else {
    await nearby.where('start_offset', '<', to).where('end_offset', '>', from).set(detached).execute();
  }
  const delta = patch.length - (to - from);
  if (delta) await active.where('start_offset', '>=', to).set(eb => ({
    start_offset: eb('start_offset', '+', delta), end_offset: eb('end_offset', '+', delta),
  })).execute();
}

function references(row: SuggestionRow): number[] {
  const refs = [Number(row.created_revision)];
  if (row.reviewed_revision !== null) {
    refs.push(Number(row.reviewed_revision));
    if (row.status === 'accepted') refs.push(Number(row.reviewed_revision) + 1);
  }
  return refs;
}

function suggestion(row: SuggestionRow, source: ReviewSource): LiveSuggestion {
  const status = row.status === 'open' && !source.projected ? 'detached' : row.status;
  const open = status === 'open';
  const { start_offset: from, end_offset: to, quote } = row;
  if (open && (from === null || to === null || to > source.content.length || source.content.slice(from, to) !== quote))
    throw new Error('Lumen suggestion anchor does not match the projected source');
  return {
    id: row.id, author: row.author, createdAt: Number(row.created_at), status,
    quote, patch: row.patch, from: open ? from : null, to: open ? to : null,
    anchorRevision: open ? source.revision : Number(row.created_revision),
    reviewer: row.reviewer, reviewedAt: row.reviewed_at === null ? null : Number(row.reviewed_at),
    acceptedRevision: status === 'accepted' ? Number(row.reviewed_revision) + 1 : null,
  };
}

export class Suggestions extends ReviewContext {
  protected override readonly projection = 'suggestion_revision';

  /** Proposed Markdown can itself introduce a restricted section. Check
   * that projection before handing the patch to another principal. */
  private preview(content: string, from: number, quote: string, patch: string): boolean {
    const to = from + quote.length;
    if (from < 0 || content.slice(from, to) !== quote) return false;
    const after = applyRange(content, { from, to, patch });
    if (after === undefined || Buffer.byteLength(after) > MAX_DOCUMENT_BYTES) return false;
    try { this.session.authorize(after); }
    catch (error) {
      if ((error as { code?: number }).code === 403) throw Errors.notFound('Review context');
      throw error;
    }
    return true;
  }

  private verify(source: ReviewSource, input: Proposal): boolean {
    if (input.baseRevision !== source.revision || input.baseHash !== source.hash) return false;
    const { maxDocumentBytes, maxPatchBytes } = this.session;
    const bytes = Buffer.byteLength(input.patch);
    if (bytes > maxPatchBytes || Buffer.byteLength(source.content) + bytes - Buffer.byteLength(input.quote) > maxDocumentBytes)
      throw Errors.badRequest('Suggestion exceeds the configured editing limits');
    return this.preview(source.content, input.from, input.quote, input.patch);
  }

  private async visible(tx: Tx, source: ReviewSource, rows: SuggestionRow[], originals = new Map<number, string>()): Promise<LiveSuggestion[]> {
    originals.set(source.revision, source.content);
    const count = await this.authorizePage(tx, source, [], rows.map(references),
      (content, revision) => { originals.set(revision, content); });
    const items: LiveSuggestion[] = [];
    let bytes = 0;
    for (const row of rows.slice(0, count)) {
      const original = originals.get(Number(row.created_revision))!;
      bytes += Buffer.byteLength(original) + Buffer.byteLength(row.patch);
      if (items.length && bytes > 4 * MAX_DOCUMENT_BYTES) break;
      if (!this.preview(original, row.original_offset, row.quote, row.patch))
        throw new Error('Lumen suggestion does not match its original source');
      items.push(suggestion(row, source));
    }
    return items;
  }

  async list({ beforeId, limit = 20, status }: LiveSuggestionCursor): Promise<LiveSuggestionPage> {
    const { corpus, path: docId } = this.session;
    return this.db.transaction().setIsolationLevel('serializable').execute(async tx => {
      const source = await this.source(tx);
      let query = tx.selectFrom('lumen_suggestions').selectAll().where('corpus', '=', corpus).where('path', '=', docId);
      if (beforeId !== undefined) query = query.where('id', '<', beforeId);
      if (status && !source.projected && status === 'detached') query = query.where('status', 'in', ['open', 'detached']);
      else if (status) query = query.where('status', '=', status);
      const rows = status === 'open' && !source.projected ? [] : await query.orderBy('id', 'desc').limit(limit + 1).execute();
      const suggestions = await this.visible(tx, source, rows.slice(0, limit));
      return { docId, headRevision: source.revision, headHash: source.hash, suggestions, more: rows.length > suggestions.length };
    });
  }

  async write(input: LiveSuggestionWrite, commit: Commit): Promise<Outcome> {
    const { corpus, path, author } = this.session;
    const { action, operationId, baseRevision, baseHash } = input;
    const fingerprint = sha256(JSON.stringify([corpus, path, author, operationId, baseRevision, baseHash, action,
      ...(input.action === 'propose' ? [input.from, input.to, input.quote, input.patch] : [input.id])]));
    const status = action === 'accept' ? 'accepted' : action === 'reject' ? 'rejected' : 'open';
    return withTransactionRetry(this.db, async (tx): Promise<Outcome> => {
      let source = await this.source(tx, true);
      if (!source.stored) {
        if (input.action !== 'propose' || !this.verify(source, input)) return conflict;
        source = await this.claim(tx, source);
      }
      const receipts = tx.selectFrom('lumen_suggestion_actions').where('corpus', '=', corpus).where('path', '=', path);
      const prior = await receipts.selectAll().where('author', '=', author).where('operation_id', '=', operationId).executeTakeFirst();
      if (prior && prior.request_hash !== fingerprint) return conflict;
      const target = prior?.suggestion_id ?? (input.action === 'propose' ? undefined : input.id);
      const rows = tx.selectFrom('lumen_suggestions').where('corpus', '=', corpus).where('path', '=', path);
      const row = target === undefined ? undefined : await rows.selectAll().where('id', '=', target).executeTakeFirst();
      const originals = new Map<number, string>();
      const item = row && (await this.visible(tx, source, [row], originals))[0];
      if (prior) {
        const revision = Number(prior.revision);
        const before = originals.get(baseRevision);
        if (!row || !item || before === undefined || sha256(before) !== baseHash ||
          revision !== baseRevision + (action === 'accept' ? 1 : 0) ||
          Number(action === 'propose' ? row.created_revision : row.reviewed_revision) !== baseRevision ||
          (action === 'propose' ? item.author !== author : item.status !== status || item.reviewer !== author))
          throw new Error('Lumen suggestion receipt integrity check failed');
        if (action !== 'accept') return { result: { success: true, id: item.id, status, revision, hash: baseHash } };
        // Reuse the already authorized pair and the exact recorded range.
        // A receipt by itself cannot prove a damaged or missing text edit.
        const saved = await tx.selectFrom('lumen_document_ranges').selectAll()
          .where('corpus', '=', corpus).where('path', '=', path).where('revision', '=', revision).executeTakeFirstOrThrow();
        const edit: LiveRangeEdit = { docId: path, mode: 'range', operationId, baseRevision, baseHash,
          from: saved.start_offset, to: saved.end_offset, patch: item.patch };
        const after = originals.get(revision);
        if (after === undefined || saved.author !== author || saved.operation_id !== operationId || saved.restored_from != null ||
          !validRange(edit) || before.slice(edit.from, edit.to) !== item.quote ||
          saved.request_hash !== rangeRecord(corpus, author, edit).request_hash || applyRange(before, edit) !== after)
          throw new Error('Lumen suggestion and accepted range disagree');
        return { result: { success: true, id: item.id, status, revision, hash: sha256(after) } };
      }
      if (baseRevision !== source.revision || baseHash !== source.hash) return conflict;
      if (action === 'reject' && !await editable(tx, this.session.workflow, this.session.roles,
        corpus, path, source.revision, source.hash)) return conflict;
      const used = await tx.selectFrom('lumen_document_ranges').select('revision')
        .where('corpus', '=', corpus).where('path', '=', path).where('author', '=', author)
        .where('operation_id', '=', operationId).executeTakeFirst();
      if (used) return conflict;

      let id: number, event: LiveEditEvent | undefined;
      if (input.action === 'propose') {
        if (!this.verify(source, input)) return conflict;
        const last = await rows.select('id').orderBy('id', 'desc').limit(1).executeTakeFirst();
        id = (last?.id ?? 0) + 1;
        if (id > MAX_ID) throw Errors.unavailable('Suggestion ID limit reached');
        if (!source.projected) {
          await tx.updateTable('lumen_suggestions').set(detached).where('corpus', '=', corpus)
            .where('path', '=', path).where('status', '=', 'open').execute();
          await tx.updateTable('lumen_documents').set({ suggestion_revision: source.revision })
            .where('corpus', '=', corpus).where('path', '=', path).execute();
        }
        await tx.insertInto('lumen_suggestions').values({
          corpus, path, id, author, status: 'open', created_at: Date.now(), created_revision: source.revision,
          original_offset: input.from, start_offset: input.from, end_offset: input.to,
          quote: input.quote, patch: input.patch, reviewer: null, reviewed_at: null, reviewed_revision: null,
        }).execute();
      } else {
        if (!item || (item.status !== 'open' && !(action === 'reject' && item.status === 'detached'))) return conflict;
        id = item.id;
        if (action === 'accept') {
          if (Buffer.byteLength(item.patch) > this.session.maxPatchBytes ||
            !this.preview(source.content, item.from!, item.quote, item.patch)) return conflict;
          const saved = await commit(tx, { docId: path, mode: 'range', from: item.from!, to: item.to!,
            patch: item.patch, baseRevision, baseHash, operationId });
          if (!saved.success || !saved.event) return conflict;
          event = saved.event;
        }
        // The normal splice may already have detached this anchor. The same
        // locked transaction records the decision and its durable receipt.
        await tx.updateTable('lumen_suggestions').set({
          ...detached, status, reviewer: author, reviewed_at: Date.now(), reviewed_revision: source.revision,
        }).where('corpus', '=', corpus).where('path', '=', path).where('id', '=', id)
          .where('status', 'in', ['open', 'detached']).returning('id').executeTakeFirstOrThrow();
      }
      const revision = event?.revision ?? source.revision, hash = event?.hash ?? source.hash;
      await tx.insertInto('lumen_suggestion_actions').values({
        corpus, path, author, operation_id: operationId, suggestion_id: id, request_hash: fingerprint, revision,
      }).execute();
      return { result: { success: true, id, status, revision, hash }, changed: true, event };
    }, { maxAttempts: 4, delayMs: 4, maxDelayMs: 16 });
  }
}
