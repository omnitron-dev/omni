import { randomUUID } from 'node:crypto';
import type { Kysely, Transaction } from '@omnitron-dev/titan-database';
import type { LiveEditActor, LiveWorkflowOptions } from '../types.js';
import type { LumenAuthoringDatabase } from './schema.js';
import { canReassign, type StageRecord } from './stages.js';
import { privileges } from './workflow-policy.js';

export const REBALANCE_INTERVAL = 60_000;
const LOOKUP_BUDGET = 10_000;

type Tx = Transaction<LumenAuthoringDatabase>;
export interface RebalanceClaim {
  corpus: string;
  path: string;
  version: number;
  lease: string;
  signal: AbortSignal;
}
export interface RebalanceGuard {
  confirm: () => Promise<boolean>;
  verify: (tx: Tx) => Promise<boolean>;
  signal: AbortSignal;
}

/** Keep an admission pointer even when workers are disabled. Hosts can
 * later opt in without replaying an unbounded history at startup. */
export async function scheduleRebalance(tx: Tx, corpus: string, path: string, version: number,
  round: StageRecord | undefined, now: number, policy?: LiveWorkflowOptions) {
  if (!round || !canReassign(round, version) || !round.stages.some(stage => stage.status === 'current')) {
    await tx.deleteFrom('lumen_review_rebalance').where('corpus', '=', corpus).where('path', '=', path).execute();
    return;
  }
  const ready = { version, ready_at: now + (policy?.rebalance?.intervalMs ?? REBALANCE_INTERVAL), lease: null };
  await tx.insertInto('lumen_review_rebalance').values({ corpus, path, ...ready })
    .onConflict(c => c.columns(['corpus', 'path']).doUpdateSet(ready)).execute();
}

/** Only host lookups may time out. Never abandon a running database write. */
async function lookup<T>(signal: AbortSignal, resolve: () => T | Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const canceled = Promise.withResolvers<never>();
  const stop = () => canceled.reject(new Error('Review directory request interrupted'));
  signal.addEventListener('abort', stop, { once: true });
  try { return await Promise.race([canceled.promise, Promise.resolve().then(resolve)]); }
  finally { signal.removeEventListener('abort', stop); }
}

function boundedDirectory(policy: LiveWorkflowOptions, signal: AbortSignal): LiveWorkflowOptions {
  const { resolveReviewers, resolveRecipients } = policy;
  return {
    ...policy,
    resolveReviewers: request => lookup(signal, () => resolveReviewers!(request)),
    ...(resolveRecipients && { resolveRecipients: request => lookup(signal, () => resolveRecipients(request)) }),
  };
}

export async function serviceActor(policy: LiveWorkflowOptions, task: RebalanceClaim): Promise<LiveEditActor | undefined> {
  const { actorId, resolveActor } = policy.rebalance!;
  const actor = await lookup(task.signal, () => resolveActor({ actorId, corpusId: task.corpus, docId: task.path }));
  if (!actor || actor.userId !== actorId || !Array.isArray(actor.roles) || actor.roles.some(role => typeof role !== 'string') ||
    !privileges(policy, actor.roles).author) return undefined;
  return { userId: actorId, roles: [...new Set(actor.roles)].sort() };
}

export async function runRebalanceQueue(db: Kysely<LumenAuthoringDatabase>, corpus: string,
  policy: LiveWorkflowOptions, signal: AbortSignal,
  run: (claim: RebalanceClaim, actor: LiveEditActor, bounded: LiveWorkflowOptions) => Promise<boolean>,
  warn: () => void): Promise<number> {
  const { batchSize = 4, intervalMs = REBALANCE_INTERVAL } = policy.rebalance!;
  const cutoff = Date.now();
  const due = await db.selectFrom('lumen_review_rebalance').select(['path', 'version'])
    .where('corpus', '=', corpus).where('ready_at', '<=', cutoff)
    .orderBy('ready_at').orderBy('path').limit(batchSize).execute();
  let count = 0;
  for (const { path, version } of due) {
    if (signal.aborted) break;
    const lease = randomUUID();
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), LOOKUP_BUDGET).unref();
    const task = { corpus, path, version, lease, signal: AbortSignal.any([signal, controller.signal]) };
    try {
      const claim = await db.updateTable('lumen_review_rebalance')
        .set({ lease, ready_at: Date.now() + LOOKUP_BUDGET + intervalMs })
        .where('corpus', '=', corpus).where('path', '=', path).where('version', '=', version)
        .where('ready_at', '<=', cutoff).returning('version').executeTakeFirst();
      if (!claim) continue;
      try {
        const actor = await serviceActor(policy, task);
        if (actor && await run(task, actor, boundedDirectory(policy, task.signal))) count++;
      } finally {
        // A concurrent decision, revocation, expired claim or successful
        // transfer will already have replaced this exact lease.
        await db.updateTable('lumen_review_rebalance').set({ lease: null, ready_at: Date.now() + (signal.aborted ? 0 : intervalMs) })
          .where('corpus', '=', corpus).where('path', '=', path).where('version', '=', version)
          .where('lease', '=', lease).execute();
      }
    } catch {
      if (!signal.aborted) warn();
    } finally {
      clearTimeout(deadline);
      controller.abort();
    }
  }
  return count;
}
