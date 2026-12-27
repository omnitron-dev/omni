import { Errors } from '@omnitron-dev/titan/errors';
import { withTransactionRetry, type Kysely, type Transaction } from '@omnitron-dev/titan-database';
import type {
  LiveMention, LiveMentionPage, LiveMentionQuery, LiveNotificationCursor, LiveNotificationKey, LiveNotificationPage,
} from '../types.js';
import { candidates, readableBy } from './mentions.js';
import { indexDiscussionNotifications } from './notification-center.js';
import { readReceipt } from './inbox-receipts.js';
import { ReviewContext, type ReviewSession } from './review-context.js';
import type { LumenAuthoringDatabase } from './schema.js';

type Tx = Transaction<LumenAuthoringDatabase>;
const BATCH = 64;

/** Called under the head lock, in the same transaction as the action. Keep
 * numbers private to each inbox. A reply mentioning a participant wins over
 * the implicit subscription and produces exactly one delivery. */
export async function recordNotifications(
  tx: Tx, { corpus, path, author }: ReviewSession, threadId: number, version: number,
  root: string | undefined, mentions: readonly LiveMention[]
): Promise<boolean> {
  const mentioned = new Set(mentions.map(item => item.userId));
  const direct = new Set(mentioned);
  if (root) direct.add(root);
  direct.delete(author);
  let pending = false;
  async function insert(recipients: string[]) {
    if (!recipients.length) return;
    // One indexed last-ID lookup per inbox, in a single round-trip. A
    // grouped MAX would read a participant's entire history on every reply.
    const latest = await tx.selectNoFrom(recipients.map((recipient, i) =>
      tx.selectFrom('lumen_notifications').select('id')
        .where('corpus', '=', corpus).where('path', '=', path).where('recipient', '=', recipient)
        .orderBy('id', 'desc').limit(1).as('last_' + i))).executeTakeFirstOrThrow();
    const deliveries = recipients.map((recipient, i) => {
      const id = (latest['last_' + i] ?? 0) + 1;
      if (id > 2_147_483_647) throw Errors.unavailable('Notification ID limit reached');
      return { corpus, path, recipient, id, thread_id: threadId, version, seen: 0,
        kind: mentioned.has(recipient) ? 'mention' as const : 'reply' as const };
    });
    await tx.insertInto('lumen_notifications').values(deliveries).execute();
    await indexDiscussionNotifications(tx, corpus, path, deliveries);
    pending = true;
  }
  await insert([...direct]);
  if (root) {
    const participants = tx.selectFrom('lumen_discussion_actions').select('author').distinct()
      .where('corpus', '=', corpus).where('path', '=', path).where('thread_id', '=', threadId)
      .where('reply', 'is not', null).where('author', 'not in', [author, ...direct]).orderBy('author').limit(BATCH);
    let page = participants;
    while (true) {
      const rows = await page.execute();
      await insert(rows.map(row => row.author));
      if (rows.length < BATCH) break;
      page = participants.where('author', '>', rows.at(-1)!.author);
    }
  }
  return pending;
}

/** Emit only after commit. The primary ledger remains authoritative if the
 * process or the transport dies between commit and invalidation. */
export async function fanout(
  db: Kysely<LumenAuthoringDatabase>, { corpus, path }: ReviewSession,
  id: number, version: number, send: (recipient: string) => Promise<void>
) {
  const deliveries = db.selectFrom('lumen_notifications').select('recipient')
    .where('corpus', '=', corpus).where('path', '=', path).where('thread_id', '=', id)
    .where('version', '=', version).orderBy('recipient').limit(BATCH);
  let page = deliveries;
  while (true) {
    const rows = await page.execute();
    await Promise.all(rows.map(row => send(row.recipient)));
    if (rows.length < BATCH) break;
    page = deliveries.where('recipient', '>', rows.at(-1)!.recipient);
  }
}

export class Notifications extends ReviewContext {
  async targets({ query = '', limit = 20 }: LiveMentionQuery): Promise<LiveMentionPage> {
    // Never hold a transaction during a host lookup. Recheck content access
    // before exposing any accounts, including if the document was replaced.
    const { path: docId } = this.session;
    let source = await this.db.transaction().execute(tx => this.source(tx));
    const people = await candidates(this.session, query, limit + 1);
    if (people.length) source = await this.db.transaction().execute(tx => this.source(tx));
    const visible = people.filter(readableBy(this.session, source.content));
    return { docId, headRevision: source.revision, headHash: source.hash,
      targets: visible.slice(0, limit).map(({ userId }) => ({ userId })), more: visible.length > limit };
  }

  private inbox(tx: Tx) {
    const { corpus, path, author } = this.session;
    return tx.selectFrom('lumen_notifications as n')
      .innerJoin('lumen_discussion_actions as a', join => join
        .onRef('a.corpus', '=', 'n.corpus').onRef('a.path', '=', 'n.path')
        .onRef('a.thread_id', '=', 'n.thread_id').onRef('a.version', '=', 'n.version'))
      .innerJoin('lumen_discussions as d', join => join
        .onRef('d.corpus', '=', 'n.corpus').onRef('d.path', '=', 'n.path').onRef('d.id', '=', 'n.thread_id'))
      .where('n.corpus', '=', corpus).where('n.path', '=', path).where('n.recipient', '=', author)
      .select(['n.id', 'n.thread_id', 'n.version', 'n.kind', 'n.seen',
        'a.revision', 'a.anchor_revision as original_anchor', 'd.anchor_revision', 'd.created_revision']);
  }

  async list({ limit = 20, beforeId, unreadOnly }: LiveNotificationCursor): Promise<LiveNotificationPage> {
    const { path: docId } = this.session;
    return this.db.transaction().setIsolationLevel('serializable').execute(async tx => {
      const source = await this.source(tx);
      let query = this.inbox(tx).select(['a.author', 'a.created_at', 'a.reply', 'd.body']);
      if (beforeId !== undefined) query = query.where('n.id', '<', beforeId);
      if (unreadOnly) query = query.where('n.seen', '=', 0);
      const rows = await query.orderBy('n.id', 'desc').limit(limit + 1).execute();
      const count = await this.authorizePage(tx, source, [], rows.slice(0, limit).map(row =>
        [row.created_revision, row.anchor_revision, row.original_anchor, row.revision]));
      const notifications = rows.slice(0, count).map(row => ({
        id: row.id, threadId: row.thread_id, version: row.version, author: row.author,
        kind: row.kind, read: row.seen === 1, createdAt: Number(row.created_at),
        body: row.version === 1 ? row.body : row.reply!,
      }));
      return { docId, headRevision: source.revision, headHash: source.hash, notifications, more: rows.length > count };
    });
  }

  async mark({ id }: LiveNotificationKey) {
    const { corpus, path, author } = this.session;
    return withTransactionRetry(this.db, async tx => {
      const source = await this.source(tx, true);
      const row = await this.inbox(tx).where('n.id', '=', id).executeTakeFirst();
      if (!row) return { success: false };
      await this.authorizePage(tx, source, [row.created_revision, row.anchor_revision, row.original_anchor, row.revision]);
      if (row.seen) return { success: true };
      const changed = await tx.updateTable('lumen_notifications').set({ seen: 1 })
        .where('corpus', '=', corpus).where('path', '=', path).where('recipient', '=', author)
        .where('id', '=', id).where('seen', '=', 0).returning('id').executeTakeFirst();
      return { success: true, changed: changed ? readReceipt(path, row.thread_id, row.version) : undefined };
    }, { maxAttempts: 4, delayMs: 4, maxDelayMs: 16 });
  }
}
