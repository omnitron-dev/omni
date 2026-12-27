import { Errors } from '@omnitron-dev/titan/errors';
import { withTransactionRetry, type Transaction } from '@omnitron-dev/titan-database';
import type {
  LiveDiscussion, LiveDiscussionCursor, LiveDiscussionKey, LiveDiscussionPage,
  LiveDiscussionResult, LiveDiscussionWrite, LiveRangeEdit, LiveThread,
} from '../types.js';
import { DIGEST, sha256 } from './channels.js';
import { candidates, readableBy, storedMentions } from './mentions.js';
import { fanout, recordNotifications } from './notifications.js';
import { OPERATION_ID, split } from './range.js';
import { validPath } from './revisions.js';
import { ReviewContext, type ReviewSource } from './review-context.js';
import type { DiscussionRow, DocumentRow, LumenAuthoringDatabase } from './schema.js';

type Tx = Transaction<LumenAuthoringDatabase>;
type Outcome = { result: LiveDiscussionResult; changed?: true; delivery?: boolean };
const conflict: Outcome = { result: { success: false, conflict: true } };
const MAX_ID = 2_147_483_647;
const MAX_QUOTE = 4096;
const QUOTE = ['baseRevision', 'baseHash', 'from', 'to', 'quote'];
const TARGET = ['id', 'version'];
const ACTIONS = {
  create: [...QUOTE, 'body', 'mentions'],
  reply: [...TARGET, 'body', 'mentions'],
  resolve: TARGET,
  reopen: TARGET,
  reattach: [...TARGET, ...QUOTE],
};
const validId = (value: number) => Number.isSafeInteger(value) && value >= 1 && value <= MAX_ID;
const text = (value: string, max: number) => typeof value === 'string' && value.length <= max &&
  !!value.trim() && value.isWellFormed() && !value.includes('\0');

function fields(input: { docId: string }, keys: string[]) {
  return input && typeof input === 'object' && !Array.isArray(input) && validPath(input.docId) &&
    Object.keys(input).every(key => key === 'docId' || keys.includes(key));
}

export function validateDiscussionPage(input: LiveDiscussionCursor | LiveDiscussionKey, single: boolean): void {
  if (!fields(input, single ? ['id', 'afterId', 'limit'] : ['beforeId', 'limit', 'status']) ||
    (input.limit !== undefined && (!validId(input.limit) || input.limit > 50)) ||
    (single && !('id' in input && validId(input.id) &&
      (input.afterId === undefined || validId(input.afterId)))) ||
    ('beforeId' in input && input.beforeId !== undefined && !validId(input.beforeId)) ||
    ('status' in input && input.status !== undefined && input.status !== 'open' && input.status !== 'resolved'))
    throw Errors.badRequest('Invalid discussion cursor or page size');
}

export function validateDiscussionWrite(input: LiveDiscussionWrite): void {
  if (!input || typeof input.action !== 'string' || !Object.hasOwn(ACTIONS, input.action) ||
    !fields(input, ['action', 'operationId', ...ACTIONS[input.action]]) ||
    typeof input.operationId !== 'string' || !OPERATION_ID.test(input.operationId) ||
    (input.action !== 'create' && (!validId(input.id) || !validId(input.version))) ||
    ((input.action === 'create' || input.action === 'reply') && !text(input.body, 4000)))
    throw Errors.badRequest('Invalid discussion action, operation ID or message');
  if ((input.action === 'create' || input.action === 'reattach') &&
    (!Number.isSafeInteger(input.baseRevision) || input.baseRevision < 0 ||
      typeof input.baseHash !== 'string' || !DIGEST.test(input.baseHash) ||
      !Number.isSafeInteger(input.from) || !Number.isSafeInteger(input.to) ||
      input.from < 0 || input.to <= input.from || !text(input.quote, MAX_QUOTE) || input.to - input.from !== input.quote.length))
    throw Errors.badRequest('A discussion needs a nonempty UTF-16 selection and the exact source quote');
}

function matches(content: string, from: number, to: number, quote: string): boolean {
  return from >= 0 && to <= content.length && !split(content, from) && !split(content, to) && content.slice(from, to) === quote;
}

function thread(row: DiscussionRow, source: ReviewSource): LiveThread {
  const { start_offset: from, end_offset: to, quote } = row;
  const attached = source.projected && from !== null && to !== null && matches(source.content, from, to, quote);
  return {
    id: row.id, version: row.version, author: row.author, body: row.body,
    ...storedMentions(row.body, row.mentions),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
    resolved: row.resolved === 1, replyCount: row.reply_count, quote,
    from: attached ? from : null, to: attached ? to : null, detached: !attached,
    anchorRevision: attached ? source.revision : Number(row.anchor_revision),
  };
}

/** The document row is locked for both edits and discussions. Move only
 * known ranges, never rediscover a quote by searching the next revision. */
export async function advanceDiscussionAnchors(tx: Tx, previous: DocumentRow, edit?: LiveRangeEdit): Promise<void> {
  if (previous.discussion_revision == null) return; // no threads, or a pre-004 database
  const { corpus, path } = previous;
  const revision = Number(previous.revision);
  const anchors = tx.updateTable('lumen_discussions').where('corpus', '=', corpus).where('path', '=', path)
    .where('start_offset', 'is not', null);
  const detach = anchors.set({ start_offset: null, end_offset: null });
  if (!edit || Number(previous.discussion_revision) !== revision) {
    await detach.execute();
  } else if (edit.from < previous.content.length && (edit.from !== edit.to || edit.patch.length)) {
    // Insertion at the left endpoint moves the quote. Insertion at its right
    // endpoint leaves it alone. A splice inside it invalidates both endpoints.
    // The quote length is bounded, so the partial start index can exclude
    // old paragraphs and detached threads on both sides of a small splice.
    await detach.where('start_offset', '>', edit.from - MAX_QUOTE)
      .where('start_offset', '<', edit.to).where('end_offset', '>', edit.from).execute();
    const delta = edit.patch.length - (edit.to - edit.from);
    if (delta) await anchors.where('start_offset', '>=', edit.to).set(eb => ({
      start_offset: eb('start_offset', '+', delta), end_offset: eb('end_offset', '+', delta),
    })).execute();
  }
}

export class Discussions extends ReviewContext {
  async list({ beforeId, status, limit = 20 }: LiveDiscussionCursor): Promise<LiveDiscussionPage> {
    const { corpus, path: docId } = this.session;
    return this.db.transaction().setIsolationLevel('serializable').execute(async tx => {
      const source = await this.source(tx);
      let query = tx.selectFrom('lumen_discussions').selectAll().where('corpus', '=', corpus).where('path', '=', docId);
      if (status) query = query.where('resolved', '=', status === 'resolved' ? 1 : 0);
      if (beforeId !== undefined) query = query.where('id', '<', beforeId);
      const rows = await query.orderBy('id', 'desc').limit(limit + 1).execute();
      const count = await this.authorizePage(tx, source, [], rows.slice(0, limit).map(row => [row.created_revision, row.anchor_revision]));
      return { docId, headRevision: source.revision, headHash: source.hash,
        threads: rows.slice(0, count).map(row => thread(row, source)), more: rows.length > count };
    });
  }

  async get({ id, afterId = 0, limit = 20 }: LiveDiscussionKey): Promise<LiveDiscussion | null> {
    const { corpus, path: docId } = this.session;
    return this.db.transaction().setIsolationLevel('serializable').execute(async tx => {
      const source = await this.source(tx);
      const root = await tx.selectFrom('lumen_discussions').selectAll().where('corpus', '=', corpus)
        .where('path', '=', docId).where('id', '=', id).executeTakeFirst();
      if (!root) return null;
      const rows = await tx.selectFrom('lumen_discussion_actions').selectAll().where('corpus', '=', corpus)
        .where('path', '=', docId).where('thread_id', '=', id).where('version', '>', afterId)
        .where('reply', 'is not', null).orderBy('version').limit(limit + 1).execute();
      const count = await this.authorizePage(tx, source, [root.created_revision, root.anchor_revision],
        rows.slice(0, limit).map(row => [row.revision, row.anchor_revision]));
      const replies = rows.slice(0, count).map(row => ({
        id: row.version, author: row.author, createdAt: Number(row.created_at), body: row.reply!,
        ...storedMentions(row.reply!, row.mentions),
      }));
      return { docId, headRevision: source.revision, headHash: source.hash,
        thread: thread(root, source), replies, more: rows.length > count };
    });
  }

  notify(id: number, version: number, send: (recipient: string) => Promise<void>) {
    return fanout(this.db, this.session, id, version, send);
  }

  async write(input: LiveDiscussionWrite): Promise<Outcome> {
    const { corpus, path, author } = this.session;
    const { operationId } = input;
    // Ranges were copied into canonical order before the first await.
    const fingerprint = sha256(JSON.stringify([corpus, author, Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]));
    const mentions = input.action === 'create' || input.action === 'reply' ? input.mentions ?? [] : [];
    const stored = mentions.length ? { mentions: JSON.stringify(mentions) } : {};
    const ids = [...new Set(mentions.map(item => item.userId))];
    // A lost ACK must replay without requiring the directory to still list
    // old participants. Recheck the receipt under the write lock below.
    const lookup = ids.length > 0 && await this.db.transaction().execute(async tx => {
      await this.source(tx);
      return !await tx.selectFrom('lumen_discussion_actions').select('operation_id')
        .where('corpus', '=', corpus).where('path', '=', path).where('author', '=', author)
        .where('operation_id', '=', operationId).executeTakeFirst();
    });
    const people = lookup ? await candidates(this.session, '', ids.length, ids) : [];
    const verifyRecipients = (content: string) => {
      if (people.length !== ids.length || !people.every(readableBy(this.session, content)))
        throw Errors.badRequest('Mention target unavailable');
    };
    return withTransactionRetry(this.db, async (tx): Promise<Outcome> => {
      let source = await this.source(tx, true);
      if (!source.stored) {
        if (input.action !== 'create' || input.baseRevision !== 0 || input.baseHash !== source.hash ||
          !matches(source.content, input.from, input.to, input.quote)) return conflict;
        source = await this.claim(tx, source);
      }
      const roots = tx.selectFrom('lumen_discussions').where('corpus', '=', corpus).where('path', '=', path);
      const prior = await tx.selectFrom('lumen_discussion_actions').selectAll()
        .where('corpus', '=', corpus).where('path', '=', path).where('author', '=', author)
        .where('operation_id', '=', operationId).executeTakeFirst();
      const target = prior?.thread_id ?? (input.action === 'create' ? undefined : input.id);
      const root = target === undefined ? undefined : await roots.selectAll().where('id', '=', target).executeTakeFirst();
      if (target !== undefined && !root) return conflict;
      const verify = !prior && ids.length ? verifyRecipients : undefined;
      verify?.(source.content);
      if (root) await this.authorizePage(tx, source, [root.created_revision, root.anchor_revision,
        ...(prior ? [prior.revision, prior.anchor_revision] : [])], [], verify);
      if (prior) return prior.request_hash === fingerprint
        ? { result: { success: true, id: prior.thread_id, version: prior.version } } : conflict;

      if ((input.action === 'create' || input.action === 'reattach') &&
        (input.baseRevision !== source.revision || input.baseHash !== source.hash ||
          !matches(source.content, input.from, input.to, input.quote))) return conflict;
      const now = Date.now();
      let id: number, version: number;
      if (input.action === 'create') {
        // The head lock serializes ID allocation within one document.
        const last = await roots.select('id').orderBy('id', 'desc').limit(1).executeTakeFirst();
        id = (last?.id ?? 0) + 1;
        version = 1;
        if (id > MAX_ID) throw Errors.unavailable('Discussion ID limit reached');
      } else {
        if (!root || root.version !== input.version || root.version === MAX_ID ||
          (input.action === 'reattach' && !thread(root, source).detached) ||
          (input.action === 'reopen' && !root.resolved) ||
          ((input.action === 'resolve' || input.action === 'reply') && root.resolved)) return conflict;
        id = root.id;
        version = root.version + 1;
      }

      // A writer predating migration 004 can change the document without
      // advancing its anchor index. Never revive a stale offset on a later write.
      if (!source.projected) {
        await tx.updateTable('lumen_discussions').set({ start_offset: null, end_offset: null })
          .where('corpus', '=', corpus).where('path', '=', path).where('start_offset', 'is not', null).execute();
        await tx.updateTable('lumen_documents').set({ discussion_revision: source.revision })
          .where('corpus', '=', corpus).where('path', '=', path).execute();
      }

      if (input.action === 'create') {
        await tx.insertInto('lumen_discussions').values({
          corpus, path, id, version, author, body: input.body, created_at: now, updated_at: now, ...stored,
          resolved: 0, reply_count: 0, created_revision: source.revision, anchor_revision: source.revision,
          start_offset: input.from, end_offset: input.to, quote: input.quote,
        }).execute();
      } else {
        const change = input.action === 'reattach'
          ? { start_offset: input.from, end_offset: input.to, quote: input.quote, anchor_revision: source.revision }
          : input.action === 'reply' ? { reply_count: root!.reply_count + 1 }
            : { resolved: input.action === 'resolve' ? 1 : 0 };
        await tx.updateTable('lumen_discussions').set({ ...change, version, updated_at: now })
          .where('corpus', '=', corpus).where('path', '=', path).where('id', '=', id)
          .where('version', '=', input.version).returning('version').executeTakeFirstOrThrow();
      }
      await tx.insertInto('lumen_discussion_actions').values({
        corpus, path, thread_id: id, version, author, operation_id: operationId, request_hash: fingerprint,
        revision: source.revision, anchor_revision: root?.anchor_revision ?? source.revision, created_at: now,
        reply: input.action === 'reply' ? input.body : null,
        ...(input.action === 'reply' ? stored : {}),
      }).execute();
      const delivery = (input.action === 'create' || input.action === 'reply') &&
        await recordNotifications(tx, this.session, id, version, root?.author, mentions);
      return { result: { success: true, id, version }, changed: true, delivery };
    }, { maxAttempts: 4, delayMs: 4, maxDelayMs: 16 });
  }
}
