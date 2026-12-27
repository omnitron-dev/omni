import { randomUUID } from 'node:crypto';
import { withTransactionRetry, type Kysely, type Transaction } from '@omnitron-dev/titan-database';
import type { LiveEditActor, LiveWorkflowOptions, LiveWorkflowStage } from '../types.js';
import type { EscalationTask, LumenAuthoringDatabase, ReminderTask } from './schema.js';
import { sha256 } from './channels.js';
import { asRevision } from './revisions.js';
import { allocateInboxPositions } from './notification-center.js';
import { directory } from './reviewers.js';
import { currentReviewers, MAX_DECISIONS, policyId, stageRecord } from './stages.js';
import { allStages } from './routes.js';
import { currentStatus, events, verifyDecision } from './workflow-policy.js';
import { escalationAudience, outstandingVotes } from './reminder-escalations.js';

type Tx = Transaction<LumenAuthoringDatabase>;
type Store = Kysely<LumenAuthoringDatabase>;
type Schedule = {
  corpus: string; path: string; version: number; now: number;
  stages?: readonly LiveWorkflowStage[]; first?: number;
};

/** Replace the pending projection under the same document lock as the
 * workflow transition. A vote, transfer or withdrawal fences old workers. */
export async function scheduleReviewReminder(tx: Tx, { corpus, path, version, now, stages, first }: Schedule) {
  await tx.deleteFrom('lumen_reminder_tasks').where('corpus', '=', corpus).where('path', '=', path).execute();
  await tx.deleteFrom('lumen_escalation_tasks').where('corpus', '=', corpus).where('path', '=', path).execute();
  const stage = stages?.find(candidate => candidate.status === 'current');
  if (stage?.escalateAt !== undefined) {
    const { dueAt, escalateAt } = stage;
    if (!first || !dueAt || !Number.isSafeInteger(dueAt) || !Number.isSafeInteger(escalateAt) || escalateAt < dueAt)
      throw Error('Invalid review escalation schedule');
    // The recipients of an escalation are resolved once, at dispatch. A
    // partial vote or transfer must not reopen an already delivered stage.
    const sent = await tx.selectFrom('lumen_escalation_deliveries').select('id')
      .where('corpus', '=', corpus).where('path', '=', path).where('round', '=', first)
      .where('stage_id', '=', stage.id).limit(1).executeTakeFirst();
    if (!sent && outstandingVotes(stage) > 0) {
      await tx.insertInto('lumen_escalation_fences').values({ corpus, generation: randomUUID() })
        .onConflict(c => c.column('corpus').doNothing()).execute();
      await tx.insertInto('lumen_escalation_tasks').values({
        corpus, path, version, round: first, stage_id: stage.id, due_at: dueAt,
        escalate_at: escalateAt, ready_at: Math.max(now, escalateAt),
      }).execute();
    }
  }
  if (!stage || stage.remindAt === undefined) return;
  const { dueAt, remindAt } = stage;
  if (!first || !dueAt || !Number.isSafeInteger(dueAt) || !Number.isSafeInteger(remindAt) || remindAt >= dueAt)
    throw Error('Invalid review reminder schedule');
  const recipients = currentReviewers(stage);
  if (!recipients.length) return;
  const existing = await tx.selectFrom('lumen_reminder_deliveries').select('recipient')
    .where('corpus', '=', corpus).where('path', '=', path).where('round', '=', first)
    .where('stage_id', '=', stage.id).where('recipient', 'in', recipients).execute();
  const delivered = new Set(existing.map(row => row.recipient));
  const tasks = recipients.filter(recipient => !delivered.has(recipient)).map(recipient => ({
    corpus, path, version, recipient, round: first, stage_id: stage.id, due_at: dueAt,
    remind_at: remindAt, ready_at: Math.max(remindAt, now),
  }));
  if (tasks.length) await tx.insertInto('lumen_reminder_tasks').values(tasks).execute();
}

interface Context {
  corpus: string;
  policy: LiveWorkflowOptions;
  postgres: boolean;
  signal: AbortSignal;
  canRead: (content: string, roles: readonly string[]) => boolean;
  notify: (path: string, recipient: string) => Promise<void>;
  failed: () => void;
}

const BATCH_SIZE = 32;
export const DEFAULT_REMINDER_INTERVAL = 60_000;
/** Structural subset of Titan Scheduler, an optional host provider. */
export interface ReminderScheduler {
  isRunning(): boolean;
  addInterval(name: string, milliseconds: number, handler: () => Promise<void>,
    options: { preventOverlap: boolean; persist: boolean }): unknown;
  deleteJob(name: string): boolean;
}

export function hasReminders(policy: LiveWorkflowOptions | undefined) {
  const timed = (stage: { remindBeforeMs?: number; escalateAfterMs?: number }) =>
    stage.remindBeforeMs !== undefined || stage.escalateAfterMs !== undefined;
  return !!(policy?.routeDesigner?.scheduling || policy?.stages?.some(timed) ||
    policy?.templates?.some(t => allStages(t).some(timed)));
}

type Candidate = (ReminderTask | (EscalationTask & { generation: string })) & {
  submitted_by: string | null; stage_record?: string | null; revision: number; hash: string;
};

/** An unavailable directory must never hold a DB transaction, block module
 * shutdown or authorize delivery from a previous reviewer snapshot. */
async function audience(context: Context, task: Candidate, templateId?: string): Promise<LiveEditActor[]> {
  const { corpus, policy, signal } = context;
  if (signal.aborted || !task.submitted_by) return [];
  const controller = Promise.withResolvers<never>();
  const cancel = () => controller.reject(Error('Review directory check interrupted'));
  const timeout = setTimeout(cancel, 10_000).unref();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const resolve = 'recipient' in task ? directory({
      corpus, path: task.path, author: task.submitted_by, workflow: policy,
    }, task.stage_id, '', 1, task.recipient, templateId) :
      escalationAudience(policy, task, task.submitted_by, templateId);
    return await Promise.race([controller.promise, resolve]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', cancel);
  }
}

async function dispatch(db: Store, context: Context, task: Candidate): Promise<string[]> {
  const { corpus, policy, signal } = context;
  const { path, version } = task;
  const round = stageRecord(task.stage_record, policy);
  if (!round || round.policy !== policyId(policy, round.templateId)) throw Error('Reminder policy changed');
  const actors = await audience(context, task, round.templateId);
  if (signal.aborted) return [];
  return withTransactionRetry(db, async tx => {
    const document = tx.selectFrom('lumen_documents').selectAll().where('corpus', '=', corpus).where('path', '=', path);
    const row = await (context.postgres ? document.forUpdate() : document).executeTakeFirst();
    if (signal.aborted || !row) return [];
    if ('generation' in task) {
      const authority = tx.selectFrom('lumen_escalation_fences').select('generation').where('corpus', '=', corpus);
      const fence = await (context.postgres ? authority.forUpdate() : authority).executeTakeFirstOrThrow();
      if (fence.generation !== task.generation) return [];
    }
    const now = Date.now();
    const pending = 'recipient' in task
      ? tx.deleteFrom('lumen_reminder_tasks').where('recipient', '=', task.recipient)
      : tx.deleteFrom('lumen_escalation_tasks');
    const claimed = await pending.where('corpus', '=', corpus).where('path', '=', path)
      .where('version', '=', version).where('ready_at', '<=', now)
      .returning('version').executeTakeFirst();
    if (!claimed || !actors.length) return [];

    const history = await events(tx, corpus, path).selectAll().limit(MAX_DECISIONS).execute();
    const latest = history[0];
    if (!latest || latest.version !== version) return [];
    verifyDecision(history, 0);
    const head = asRevision(row);
    const stage = round.stages.find(candidate => candidate.status === 'current');
    if (latest.stage_record !== task.stage_record || latest.submitted_by !== task.submitted_by ||
      round.first !== task.round || stage?.id !== task.stage_id || stage.dueAt !== Number(task.due_at) ||
      currentStatus(latest, head.revision, head.hash) !== 'submitted' || outstandingVotes(stage) <= 0) return [];
    if ('recipient' in task) {
      if (!currentReviewers(stage).includes(task.recipient) || actors[0]!.userId !== task.recipient ||
        stage.remindAt === undefined || stage.remindAt !== Number(task.remind_at) || stage.remindAt > now) return [];
    } else if (stage.escalateAt === undefined || stage.escalateAt !== Number(task.escalate_at) ||
      stage.escalateAt > now || Number(task.revision) !== head.revision || task.hash !== head.hash) return [];

    const recipients = actors.filter(actor => context.canRead(head.content, actor.roles)).map(actor => actor.userId);
    if (!recipients.length) return [];
    const positions = await allocateInboxPositions(tx, corpus, recipients);
    const table = 'recipient' in task ? 'lumen_reminder_deliveries' : 'lumen_escalation_deliveries';
    await tx.insertInto(table).values(positions.map(({ recipient, position }) => ({
      corpus, path, recipient, round: task.round, stage_id: stage.id, workflow_version: version, workflow_seen: 0,
      sent_at: now, document_hash: sha256(path), position, id: randomUUID(),
    }))).execute();
    return recipients;
  }, { maxAttempts: 4, delayMs: 4, maxDelayMs: 16 });
}

/** Each instance scans a bounded due index. Only a transaction which consumes
 * the current task can append the durable message and then wake the recipient. */
export async function dispatchReminders(db: Store, context: Context): Promise<number> {
  const { corpus, policy, signal } = context;
  const now = Date.now();
  const escalations = policy.resolveEscalations ? await db.selectFrom('lumen_escalation_tasks as t')
    .innerJoin('lumen_escalation_fences as f', 'f.corpus', 't.corpus')
    .innerJoin('lumen_workflow_events as w', join => join
      .onRef('w.corpus', '=', 't.corpus').onRef('w.path', '=', 't.path').onRef('w.version', '=', 't.version'))
    .selectAll('t').select(['f.generation', 'w.submitted_by', 'w.stage_record', 'w.revision', 'w.hash'])
    .where('t.corpus', '=', corpus).where('t.ready_at', '<=', now)
    .orderBy('t.ready_at').limit(BATCH_SIZE).execute() : [];
  const tasks = await db.selectFrom('lumen_reminder_tasks as t')
    .innerJoin('lumen_workflow_events as w', join => join
      .onRef('w.corpus', '=', 't.corpus').onRef('w.path', '=', 't.path').onRef('w.version', '=', 't.version'))
    .selectAll('t').select(['w.submitted_by', 'w.stage_record', 'w.revision', 'w.hash'])
    .where('t.corpus', '=', corpus).where('t.ready_at', '<=', now)
    .orderBy('t.ready_at').limit(BATCH_SIZE).execute();
  let delivered = 0;
  for (const task of [...escalations, ...tasks]) {
    if (signal.aborted) break;
    try {
      const recipients = await dispatch(db, context, task);
      delivered += recipients.length;
      await Promise.all(recipients.map(recipient => context.notify(task.path, recipient)));
    } catch {
      if (signal.aborted) break;
      context.failed();
      // Do not let a temporarily unavailable directory starve unrelated
      // documents or move a replacement assignment's own schedule.
      const next = { ready_at: Math.max(Number(task.ready_at), Date.now() + (policy.reminderIntervalMs ?? DEFAULT_REMINDER_INTERVAL)) };
      if ('recipient' in task) {
        await db.updateTable('lumen_reminder_tasks').set(next).where('recipient', '=', task.recipient)
          .where('corpus', '=', corpus).where('path', '=', task.path)
          .where('version', '=', task.version).where('ready_at', '=', task.ready_at).execute();
      } else {
        await db.updateTable('lumen_escalation_tasks').set(next)
          .where('corpus', '=', corpus).where('path', '=', task.path)
          .where('version', '=', task.version).where('ready_at', '=', task.ready_at).execute();
      }
    }
  }
  return delivered;
}
