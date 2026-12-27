import { sql, type Kysely, type Transaction } from '@omnitron-dev/titan-database';
import type { LiveReviewerCandidate, LiveWorkflowStage } from '../types.js';
import type { LumenAuthoringDatabase } from './schema.js';
import { seats } from './stages.js';

type Store = Kysely<LumenAuthoringDatabase>;
export class ReviewCapacityConflict extends Error {}

/** A completed parallel group can leave non-voting slots marked pending.
 * Count future stages only while some stage is still active. */
function work(stages?: readonly LiveWorkflowStage[]) {
  const load = new Map<string, number>();
  const current = stages?.findIndex(stage => stage.status === 'current') ?? -1;
  if (stages && current >= 0) {
    for (const [i, stage] of stages.entries()) {
      if (i < current) continue;
      for (const slot of seats(stage)) {
        if (i === current ? slot.status === 'current' : stage.status === 'pending')
          load.set(slot.reviewerId!, Number(i === current));
      }
    }
  }
  return load;
}

export interface ReviewerLoad { outstanding: number; active: number }

export async function reviewerLoad(tx: Transaction<LumenAuthoringDatabase>, corpus: string, reviewers: string[]) {
  const rows = reviewers.length ? await tx.selectFrom('lumen_reviewer_load')
    .select(['reviewer', 'outstanding', 'active']).where('corpus', '=', corpus)
    .where('reviewer', 'in', reviewers).execute() : [];
  return new Map<string, ReviewerLoad>(rows.map(row => [row.reviewer, row]));
}

export function acceptsWork(actor: LiveReviewerCandidate, load: ReviewerLoad | undefined) {
  return actor.available !== false && (actor.maxOpenReviews === undefined ||
    (load?.outstanding ?? 0) < actor.maxOpenReviews);
}

/** Writers hold the document lock. The unique recipient key serializes
 * offers from *different* documents in the same corpus. Evaluate capacity in
 * the upsert itself and throw on rejection to roll back every earlier seat. */
async function reserve(db: Store, corpus: string, reviewer: string, active: number, cap?: number) {
  const saved = await db.insertInto('lumen_reviewer_load')
    .values({ corpus, reviewer, outstanding: 1, active })
    .onConflict(c => c.columns(['corpus', 'reviewer']).doUpdateSet({
      outstanding: sql<number>`lumen_reviewer_load.outstanding + 1`,
      active: sql<number>`lumen_reviewer_load.active + ${active}`,
    }).where('lumen_reviewer_load.outstanding', '<', cap ?? 2_147_483_647))
    .returning('reviewer').executeTakeFirst();
  if (!saved) throw new ReviewCapacityConflict();
}

export async function backfillReviewerLoad(db: Store, corpus: string, stages: readonly LiveWorkflowStage[]) {
  for (const [reviewer, active] of work(stages)) await reserve(db, corpus, reviewer, active);
}

export async function updateReviewerLoad(tx: Transaction<LumenAuthoringDatabase>, corpus: string,
  before: readonly LiveWorkflowStage[] | undefined, after: readonly LiveWorkflowStage[] | undefined,
  grants: readonly LiveReviewerCandidate[]) {
  const previous = work(before), next = work(after);
  const roster = new Map(grants.map(actor => [actor.userId, actor]));
  // All writers acquire the same set of recipient locks in the same order.
  for (const reviewer of [...new Set([...previous.keys(), ...next.keys()])].sort()) {
    const old = previous.get(reviewer), active = next.get(reviewer);
    if (old === active) continue;
    if (old === undefined) {
      const grant = roster.get(reviewer);
      if (!grant || !acceptsWork(grant, undefined)) throw new ReviewCapacityConflict();
      await reserve(tx, corpus, reviewer, active!, grant.maxOpenReviews);
      continue;
    }
    const entry = await tx.updateTable('lumen_reviewer_load').set(eb => ({
      outstanding: eb('outstanding', '-', Number(active === undefined)),
      active: eb('active', '+', (active ?? 0) - old),
    })).where('corpus', '=', corpus).where('reviewer', '=', reviewer)
      .returning('outstanding').executeTakeFirstOrThrow();
    if (!entry.outstanding) await tx.deleteFrom('lumen_reviewer_load').where('corpus', '=', corpus)
      .where('reviewer', '=', reviewer).where('outstanding', '=', 0).execute();
  }
}
