import { Errors } from '@omnitron-dev/titan/errors';
import { sql, withTransactionRetry, type Kysely, type Transaction } from '@omnitron-dev/titan-database';
import type {
  LiveInboxBoundary, LiveInboxCursor, LiveInboxItem, LiveInboxKey, LiveInboxPage, LiveReadReceipt, LiveWorkflowOptions,
} from '../types.js';
import { UUID } from './channels.js';
import { readReceipt } from './inbox-receipts.js';
import { assignedStage, policyId, stageRecord } from './stages.js';
import { canReceiveEscalation, outstandingVotes } from './reminder-escalations.js';
import { asRevision, MAX_DOCUMENT_BYTES } from './revisions.js';
import type { LumenAuthoringDatabase } from './schema.js';

type Tx = Transaction<LumenAuthoringDatabase>;
type Principal = {
  corpus: string; recipient: string; postgres: boolean; workflow?: LiveWorkflowOptions; roles: readonly string[];
  authorize: (content: string) => void;
};
type Query = LiveInboxCursor & { id?: string; boundary?: string; documentHash?: string; readDocuments?: string[] };
type Action = 'list' | 'read' | 'through';
const token = (value: unknown) => typeof value === 'string' && UUID.test(value);
const allowed = { list: ['limit', 'before', 'unreadOnly'], read: ['id'], through: ['boundary', 'before'] };

export function validateCenter(input: LiveInboxCursor | LiveInboxKey | LiveInboxBoundary, action: Action) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(k => !allowed[action].includes(k)) ||
    (action === 'read' && (!('id' in input) || !Object.hasOwn(input, 'id') || !token(input.id))) ||
    (action === 'through' && (!('boundary' in input) || !Object.hasOwn(input, 'boundary') || !token(input.boundary))) ||
    ('before' in input && input.before !== undefined && !token(input.before)) ||
    ('limit' in input && input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 50)) ||
    ('unreadOnly' in input && input.unreadOnly !== undefined && typeof input.unreadOnly !== 'boolean'))
    throw Errors.badRequest('Invalid inbox key, cursor or page size');
}

/** All streams use the same commit-ordered inbox heads. Keep migration 008
 * rows and their one-delivery-per-action constraint intact. */
function pointers(tx: Tx, { corpus, recipient }: Principal) {
  const columns = ['corpus', 'recipient', 'path', 'position', 'id', 'document_hash'] as const;
  const ordinary = [
    sql<number | null>`cast(null as integer)`.as('escalation_round'),
    sql<string | null>`cast(null as varchar(128))`.as('escalation_stage'),
  ] as const;
  return tx.selectFrom('lumen_inbox').where('corpus', '=', corpus).where('recipient', '=', recipient)
    .select(columns).select(['notification_id', 'workflow_version', 'workflow_seen', sql<number | null>`null`.as('sent_at'), ...ordinary])
    .unionAll(tx.selectFrom('lumen_reminder_deliveries').where('corpus', '=', corpus).where('recipient', '=', recipient)
      .select(columns).select([sql<number | null>`null`.as('notification_id'), 'workflow_version', 'workflow_seen', 'sent_at', ...ordinary]))
    .unionAll(tx.selectFrom('lumen_escalation_deliveries').where('corpus', '=', corpus).where('recipient', '=', recipient)
      .select(columns).select([sql<number | null>`null`.as('notification_id'), 'workflow_version', 'workflow_seen', 'sent_at',
        'round as escalation_round', 'stage_id as escalation_stage']));
}

function deliveries(tx: Tx, principal: Principal) {
  return tx.selectFrom(pointers(tx, principal).as('i'))
    .innerJoin('lumen_documents as h', join => join
      .onRef('i.corpus', '=', 'h.corpus').onRef('i.path', '=', 'h.path'))
    .leftJoin('lumen_notifications as n', join => join
      .onRef('i.corpus', '=', 'n.corpus').onRef('i.path', '=', 'n.path')
      .onRef('i.recipient', '=', 'n.recipient').onRef('i.notification_id', '=', 'n.id'))
    .leftJoin('lumen_discussion_actions as a', join => join
      .onRef('a.corpus', '=', 'n.corpus').onRef('a.path', '=', 'n.path')
      .onRef('a.thread_id', '=', 'n.thread_id').onRef('a.version', '=', 'n.version'))
    .leftJoin('lumen_discussions as d', join => join
      .onRef('d.corpus', '=', 'n.corpus').onRef('d.path', '=', 'n.path').onRef('d.id', '=', 'n.thread_id'))
    .leftJoin('lumen_workflow_events as w', join => join
      .onRef('i.corpus', '=', 'w.corpus').onRef('i.path', '=', 'w.path').onRef('i.workflow_version', '=', 'w.version'))
    // A sibling's vote advances the workflow version but leaves a pending
    // reviewer's original inbox row and its deadline in force.
    .leftJoin('lumen_workflow_events as active', join => join
      .onRef('active.corpus', '=', 'w.corpus').onRef('active.path', '=', 'w.path')
      .onRef('active.revision', '=', 'h.revision').onRef('active.hash', '=', 'h.hash')
      .onRef('active.revision', '=', 'w.revision')
      .on(eb => eb('active.version', '=', eb.selectFrom('lumen_workflow_events as last')
        .whereRef('last.corpus', '=', 'w.corpus').whereRef('last.path', '=', 'w.path')
        .select('last.version').orderBy('last.version', 'desc').limit(1))))
    .select(['i.id', 'i.path', 'i.notification_id', 'i.workflow_version', 'i.workflow_seen', 'i.sent_at',
      'i.escalation_round', 'i.escalation_stage', 'w.submitted_by',
      'h.bytes', 'h.revision as head', 'h.hash as head_hash',
      'n.kind', 'n.thread_id', 'n.seen', 'n.version', 'a.created_at', 'a.author', 'a.reply',
      'a.revision', 'a.anchor_revision as original_anchor', 'd.anchor_revision', 'd.created_revision', 'd.body',
      'w.action', 'w.created_at as event_time', 'w.revision as event_revision', 'w.author as event_author', 'w.hash as event_hash'])
    .select(['active.stage_record as active_stage', 'active.version as active_version'])
    .orderBy('i.position', 'desc');
}
type Delivery = Awaited<ReturnType<ReturnType<typeof deliveries>['execute']>>[number];
const snapshotKey = (path: string, revision: number) => revision + '/' + path;

function asItem(row: Delivery, principal: Principal): LiveInboxItem {
  const common = { id: row.id, docId: row.path };
  if (row.workflow_version !== null) {
    const event = { ...common, version: row.workflow_version, author: row.event_author!, read: row.workflow_seen === 1,
      kind: 'workflow' as const, createdAt: Number(row.sent_at ?? row.event_time), revision: Number(row.event_revision), action: row.action! };
    const active = stageRecord(row.active_stage);
    const stage = active?.stages.find(candidate => candidate.status === 'current');
    if (row.escalation_round !== null) {
      const current = stage && active && active.first === row.escalation_round && stage.id === row.escalation_stage &&
        principal.workflow && policyId(principal.workflow, active.templateId) === active.policy;
      return { ...event, escalation: true, ...(current && {
        stageLabel: stage.label, pendingVotes: outstandingVotes(stage), dueAt: stage.dueAt,
      }) };
    }
    const stageLabel = assignedStage(row.active_stage, principal.recipient, principal.workflow, principal.roles,
      row.workflow_version, row.sent_at !== null, row.active_version ?? 0);
    return { ...event, ...(stageLabel && { stageLabel }), ...(stageLabel && stage?.dueAt !== undefined && { dueAt: stage.dueAt }),
      ...(row.sent_at !== null && { reminder: true as const }) };
  }
  return { ...common, author: row.author!, version: row.version!, kind: row.kind!, read: row.seen === 1,
    body: row.version === 1 ? row.body! : row.reply!, threadId: row.thread_id!, createdAt: Number(row.created_at) };
}

/** Gather every historical reference before fetching Markdown. The same
 * document or anchor is checked once per page, including for bulk reads. */
async function visiblePrefix(tx: Tx, { corpus, authorize, workflow, roles, recipient }: Principal, rows: Delivery[]) {
  const revisions = tx.selectFrom('lumen_document_revisions').where('corpus', '=', corpus);
  const metadata = new Map<string, { path: string; revision: number; bytes: number; current: boolean }>();
  const refs = rows.map(row => {
    const group = row.workflow_version === null
      ? [row.created_revision, row.anchor_revision, row.original_anchor, row.revision]
      : [row.event_revision];
    if (group.some(n => n === null || !Number.isSafeInteger(Number(n)) || Number(n) < 0 || Number(n) > Number(row.head)))
      throw new Error('Invalid inbox source reference');
    const head = Number(row.head), path = row.path;
    return [...new Set([head, ...group.map(Number)])].map(revision => {
      const key = snapshotKey(path, revision);
      metadata.set(key, { path, revision, bytes: revision === head ? Number(row.bytes) : -1, current: revision === head });
      return key;
    });
  });
  const prior = [...metadata.values()].filter(m => !m.current);
  if (prior.length) {
    const sizes = await revisions.select(['path', 'revision', 'bytes']).where(eb => eb.or(prior.map(m =>
      eb.and([eb('path', '=', m.path), eb('revision', '=', m.revision)])))).execute();
    for (const m of sizes) metadata.get(snapshotKey(m.path, m.revision))!.bytes = Number(m.bytes);
  }
  const selected = new Set<string>();
  let count = 0, budget = 5 * MAX_DOCUMENT_BYTES;
  for (const keys of refs) {
    for (const key of keys) {
      const { bytes } = metadata.get(key)!;
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_DOCUMENT_BYTES)
        throw new Error('Invalid inbox snapshot metadata');
      if (!selected.has(key)) budget -= bytes;
    }
    if (budget < 0) break;
    for (const key of keys) selected.add(key);
    count++;
  }
  const sources = [...selected].map(key => metadata.get(key)!);
  const heads = sources.filter(m => m.current).map(m => m.path);
  const earlier = sources.filter(m => !m.current);
  const hashes = new Map<string, string>();
  for (const batch of [
    await tx.selectFrom('lumen_documents').selectAll().where('corpus', '=', corpus).where('path', 'in', heads).execute(),
    earlier.length ? await revisions.selectAll().where(eb => eb.or(earlier.map(m =>
      eb.and([eb('path', '=', m.path), eb('revision', '=', m.revision)])))).execute() : [],
  ]) {
    for (const source of batch) {
      const { docId, revision, content, hash } = asRevision(source);
      try { authorize(content); }
      catch (error) {
        if ((error as { code?: number }).code === 403) continue;
        throw error;
      }
      hashes.set(snapshotKey(docId, revision), hash);
    }
  }
  const visible = rows.slice(0, count).filter((row, i) =>
    (row.escalation_round === null || canReceiveEscalation(workflow, roles, row.submitted_by === recipient)) &&
    refs[i]!.every(key => hashes.has(key)) && hashes.get(snapshotKey(row.path, row.head)) === row.head_hash &&
    (row.workflow_version === null || hashes.get(snapshotKey(row.path, row.event_revision!)) === row.event_hash));
  return { visible, count };
}

export class Inbox {
  constructor(private readonly db: Kysely<LumenAuthoringDatabase>, private readonly scope: Principal) {}

  private async page(tx: Tx, { before, limit = 20, id, unreadOnly, boundary, documentHash, readDocuments }: Query, lock = false) {
    const { workflow, postgres } = this.scope;
    let query = deliveries(tx, this.scope);
    if (!workflow) query = query.where('i.workflow_version', 'is', null);
    if (documentHash !== undefined) query = query.where('i.document_hash', '=', documentHash);
    if (readDocuments) query = query.where('i.document_hash', 'in', readDocuments)
      .where(eb => eb.or([eb('n.seen', '=', 1), eb('i.workflow_seen', '=', 1)]));
    if (id !== undefined) query = query.where('i.id', '=', id);
    if (unreadOnly) query = query.where(eb => eb.or([eb('n.seen', '=', 0), eb('i.workflow_seen', '=', 0)]));
    const tokens = tx.selectFrom(pointers(tx, this.scope).as('cursors')).select('position');
    if (before !== undefined) query = query.where('i.position', '<', tokens.where('id', '=', before));
    if (boundary !== undefined) query = query.where('i.position', '<=', tokens.where('id', '=', boundary));
    if (lock && postgres) query = query.forUpdate('h');
    const rows = await query.limit(limit + 1).execute();
    if (!rows.length) return { visible: [], next: undefined };
    const { visible, count } = await visiblePrefix(tx, this.scope, rows.slice(0, limit));
    return { visible, next: rows.length > count ? rows[count - 1]!.id : undefined };
  }

  async list(input: Query): Promise<LiveInboxPage> {
    return this.db.transaction().setIsolationLevel('serializable').execute(async tx => {
      const { visible, next } = await this.page(tx, input);
      const items = visible.map(row => asItem(row, this.scope));
      return { items, ...(next && { next }), ...(items.length && { boundary: items[0]!.id }) };
    });
  }

  async mark(input: LiveInboxKey | LiveInboxBoundary) {
    const { corpus, recipient } = this.scope;
    return withTransactionRetry(this.db, async tx => {
      const cursor = 'id' in input ? { id: input.id, limit: 1 } : { ...input, unreadOnly: true, limit: 50 };
      const { visible, next } = await this.page(tx, cursor, true);
      const comments = visible.filter(row => row.seen === 0);
      const events = visible.filter(row => row.workflow_seen === 0 && row.sent_at === null);
      const changed: LiveReadReceipt[] = [];
      if (comments.length) {
        const marked = await tx.updateTable('lumen_notifications').set({ seen: 1 })
          .where('corpus', '=', corpus).where('recipient', '=', recipient).where('seen', '=', 0)
          .where(eb => eb.or(comments.map(row => eb.and([eb('path', '=', row.path), eb('id', '=', row.notification_id!)]))))
          .returning(['path', 'thread_id', 'version']).execute();
        changed.push(...marked.map(row => readReceipt(row.path, row.thread_id, row.version)));
      }
      if (events.length) {
        const marked = await tx.updateTable('lumen_inbox').set({ workflow_seen: 1 })
          .where('corpus', '=', corpus).where('recipient', '=', recipient).where('workflow_seen', '=', 0)
          .where('id', 'in', events.map(row => row.id)).returning(['path', 'workflow_version']).execute();
        changed.push(...marked.map(row => readReceipt(row.path, null, row.workflow_version!)));
      }
      for (const kind of ['reminder', 'escalation'] as const) {
        const timed = visible.filter(row => row.workflow_seen === 0 && row.sent_at !== null &&
          (row.escalation_round !== null) === (kind === 'escalation'));
        if (!timed.length) continue;
        const table = kind === 'reminder' ? 'lumen_reminder_deliveries' : 'lumen_escalation_deliveries';
        const marked = await tx.updateTable(table).set({ workflow_seen: 1 })
          .where('corpus', '=', corpus).where('recipient', '=', recipient).where('workflow_seen', '=', 0)
          .where('id', 'in', timed.map(row => row.id)).returning(['path', 'workflow_version']).execute();
        changed.push(...marked.map(row => readReceipt(row.path, null, row.workflow_version, kind)));
      }
      return { success: visible.length > 0, changed, updated: changed.length, ...(next && { next }) };
    }, { maxAttempts: 4, delayMs: 4, maxDelayMs: 16 });
  }
}
