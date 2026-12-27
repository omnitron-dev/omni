import { randomUUID } from 'node:crypto';
import { withTransactionRetry, type Kysely, type Transaction } from '@omnitron-dev/titan-database';
import type { LiveWorkflowOptions, LiveWorkflowStage } from '../types.js';
import type { LumenAuthoringDatabase, ReminderTask } from './schema.js';
import { sha256 } from './channels.js';
import { asRevision } from './revisions.js';
import { allocateInboxPositions } from './notification-center.js';
import { directory } from './reviewers.js';
import { currentReviewers, MAX_DECISIONS, policyId, stageRecord } from './stages.js';
import { currentStatus, events, verifyDecision } from './workflow-policy.js';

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
  const stage = stages?.find(candidate => candidate.status === 'current');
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
  return !!(policy?.stages?.some(stage => stage.remindBeforeMs !== undefined) ||
    policy?.templates?.some(t => t.stages.some(stage => stage.remindBeforeMs !== undefined)));
}

type Candidate = ReminderTask & { submitted_by: string | null; stage_record?: string | null };

/** An unavailable directory must never hold a DB transaction, block module
 * shutdown or authorize delivery from a previous reviewer snapshot. */
async function resolveReviewer(context: Context, task: Candidate, templateId?: string) {
  const { corpus, policy, signal } = context;
  if (signal.aborted || !task.submitted_by) return undefined;
  const controller = Promise.withResolvers<never>();
  const cancel = () => controller.reject(Error('Review directory check interrupted'));
  const timeout = setTimeout(cancel, 10_000).unref();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const [actor] = await Promise.race([controller.promise, directory({
      corpus, path: task.path, author: task.submitted_by, workflow: policy,
    }, task.stage_id, '', 1, task.recipient, templateId)]);
    return actor;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', cancel);
  }
}

async function dispatch(db: Store, context: Context, task: Candidate) {
  const { corpus, policy, signal } = context;
  const { path, recipient, version } = task;
  const round = stageRecord(task.stage_record);
  if (!round || round.policy !== policyId(policy, round.templateId)) throw Error('Reminder policy changed');
  const actor = await resolveReviewer(context, task, round.templateId);
  if (signal.aborted) return false;
  return withTransactionRetry(db, async tx => {
    const document = tx.selectFrom('lumen_documents').selectAll().where('corpus', '=', corpus).where('path', '=', path);
    const row = await (context.postgres ? document.forUpdate() : document).executeTakeFirst();
    if (signal.aborted || !row) return false;
    const now = Date.now();
    const claimed = await tx.deleteFrom('lumen_reminder_tasks').where('corpus', '=', corpus).where('path', '=', path)
      .where('recipient', '=', recipient).where('version', '=', version).where('ready_at', '<=', now)
      .returning('version').executeTakeFirst();
    if (!claimed || !actor || actor.userId !== recipient) return false;

    const history = await events(tx, corpus, path).selectAll().limit(MAX_DECISIONS).execute();
    const latest = history[0];
    if (!latest || latest.version !== version) return false;
    verifyDecision(history, 0);
    const head = asRevision(row);
    const stage = round.stages.find(candidate => candidate.status === 'current');
    if (latest.stage_record !== task.stage_record || latest.submitted_by !== task.submitted_by ||
      round.first !== task.round || stage?.id !== task.stage_id || !currentReviewers(stage).includes(recipient) ||
      stage.remindAt === undefined || stage.remindAt !== Number(task.remind_at) || stage.dueAt !== Number(task.due_at) || stage.remindAt > now ||
      currentStatus(latest, head.revision, head.hash) !== 'submitted' || !context.canRead(head.content, actor.roles))
      return false;

    const [headPosition] = await allocateInboxPositions(tx, corpus, [recipient]);
    await tx.insertInto('lumen_reminder_deliveries').values({
      corpus, path, recipient, round: task.round, stage_id: stage.id, workflow_version: version, workflow_seen: 0,
      sent_at: now, document_hash: sha256(path), position: headPosition!.position, id: randomUUID(),
    }).execute();
    return true;
  }, { maxAttempts: 4, delayMs: 4, maxDelayMs: 16 });
}

/** Each instance scans a bounded due index. Only a transaction which consumes
 * the current task can append the durable message and then wake the recipient. */
export async function dispatchReminders(db: Store, context: Context): Promise<number> {
  const { corpus, policy, signal } = context;
  const tasks = await db.selectFrom('lumen_reminder_tasks as t')
    .innerJoin('lumen_workflow_events as w', join => join
      .onRef('w.corpus', '=', 't.corpus').onRef('w.path', '=', 't.path').onRef('w.version', '=', 't.version'))
    .selectAll('t').select(['w.submitted_by', 'w.stage_record'])
    .where('t.corpus', '=', corpus).where('t.ready_at', '<=', Date.now())
    .orderBy('t.ready_at').limit(BATCH_SIZE).execute();
  let delivered = 0;
  for (const task of tasks) {
    if (signal.aborted) break;
    try {
      if (!await dispatch(db, context, task)) continue;
      delivered++;
      await context.notify(task.path, task.recipient);
    } catch {
      if (signal.aborted) break;
      context.failed();
      // Do not let a temporarily unavailable directory starve unrelated
      // documents or move a replacement assignment's own schedule.
      await db.updateTable('lumen_reminder_tasks')
        .set({ ready_at: Math.max(Number(task.remind_at), Date.now() + (policy.reminderIntervalMs ?? DEFAULT_REMINDER_INTERVAL)) })
        .where('corpus', '=', corpus).where('path', '=', task.path).where('recipient', '=', task.recipient)
        .where('version', '=', task.version).where('ready_at', '=', task.ready_at).execute();
    }
  }
  return delivered;
}
