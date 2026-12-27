import type { LiveReviewerCandidate, LiveWorkflowStage, LiveWorkflowWrite } from '../types.js';
import { sha256 } from './channels.js';
import { readableBy } from './mentions.js';
import { serviceActor, type RebalanceClaim } from './rebalance-queue.js';
import { acceptsWork, reviewerLoad } from './reviewer-load.js';
import { matchReviewers } from './reviewer-selection.js';
import { contributors, directory } from './reviewers.js';
import { roundMembers, seats } from './stages.js';
import { validateWorkflow, Workflow } from './workflow.js';

const reasons = [
  'Automatic reassignment because the reviewer is unavailable.',
  'Automatic reassignment because the reviewer is over capacity.',
  'Automatic reassignment to balance the review workload.',
];

type Seat = {
  stage: LiveWorkflowStage;
  reviewer: string;
  outstanding: number;
  priority: number;
  capacity?: number;
};

function priority(grant: LiveReviewerCandidate | undefined, outstanding: number) {
  if (!grant || grant.available === false) return 0;
  if (grant.maxOpenReviews !== undefined && outstanding > grant.maxOpenReviews) return 1;
  return 2;
}

/** No scheduler-only write path. The usual author command owns admission,
 * compare-and-swap, deadline preservation, quorum and inbox publication. */
export class ReviewBalancer extends Workflow {
  async run(task: RebalanceClaim) {
    const { corpus, author, roles, workflow, postgres } = this.session;
    const gap = workflow!.rebalance!.minLoadGap ?? 2;
    const { state, round, source, decisions } = await this.snapshot();
    if (!round || task.version !== state.version || !state.capabilities.reassign || author === state.submittedBy) return undefined;
    const former = roundMembers(round, decisions);
    if (former.has(author)) return undefined;
    former.add(author);
    former.add(state.submittedBy!);
    const mayRead = readableBy(this.session, source.content);
    const incumbent = async (stage: LiveWorkflowStage, id: string) => {
      const [actor] = await directory(this.session, stage.id, '', 1, id, round.templateId);
      return actor && mayRead(actor) ? actor : undefined;
    };

    const eligible = round.stages.filter(stage => stage.version === null)
      .flatMap(stage => seats(stage).filter(slot => slot.version === null)
        .map(slot => ({ stage, reviewer: slot.reviewerId! })));
    const load = await this.db.transaction().execute(tx => reviewerLoad(tx, corpus, eligible.map(s => s.reviewer)));
    const ordered: Seat[] = [];
    for (let i = 0; i < eligible.length; i += 4) {
      const group = eligible.slice(i, i + 4);
      const grants = await Promise.all(group.map(s => incumbent(s.stage, s.reviewer)));
      for (const [j, seat] of group.entries()) {
        const outstanding = load.get(seat.reviewer)?.outstanding;
        if (!outstanding) throw Error('Missing outstanding review');
        const rank = priority(grants[j], outstanding);
        if (rank < 2 || outstanding >= gap) ordered.push({ ...seat, outstanding,
          priority: rank, capacity: grants[j]?.maxOpenReviews });
      }
    }
    ordered.sort((a, b) => a.priority - b.priority ||
      Number(b.stage.status === 'current') - Number(a.stage.status === 'current') ||
      b.outstanding - a.outstanding || (a.reviewer < b.reviewer ? -1 : a.reviewer > b.reviewer ? 1 : 0));

    // One bounded candidate page per stage, even for a parallel group.
    const pages = new Map<string, LiveReviewerCandidate[]>();
    for (const seat of ordered) {
      const { stage, reviewer, outstanding } = seat;
      let page = pages.get(stage.id);
      if (!page) {
        page = (await directory(this.session, stage.id, '', 50, undefined, round.templateId, 'auto'))
          .filter(actor => !former.has(actor.userId) && mayRead(actor));
        pages.set(stage.id, page);
      }
      const candidates = page;
      const replacement = await this.db.transaction().setIsolationLevel('serializable').execute(async tx => {
        const ids = candidates.map(actor => actor.userId);
        const excluded = await contributors(tx, this.session, state.publishedRevision ?? 0, ids);
        const loads = await reviewerLoad(tx, corpus, ids);
        const choices = candidates.filter(actor => {
          const other = loads.get(actor.userId);
          return !excluded.has(actor.userId) && acceptsWork(actor, other) &&
            (seat.priority < 2 || outstanding - (other?.outstanding ?? 0) >= gap);
        });
        return matchReviewers([new Set(choices.map(actor => actor.userId))], loads)?.[0];
      });
      if (!replacement) continue;

      const input: LiveWorkflowWrite = {
        docId: task.path, version: task.version, baseHash: state.headHash, baseRevision: state.headRevision,
        operationId: 'balance-' + sha256(JSON.stringify([corpus, task.path, task.version, stage.id, reviewer, replacement])),
        action: 'reassign', stageId: stage.id, reviewerId: replacement, note: reasons[seat.priority]!,
        ...(stage.reviewers && { previousReviewerId: reviewer }),
      };
      validateWorkflow(input, 'write');
      let targetCapacity: number | undefined;
      const result = await this.write(input, { maxEntries: 0, maxBytes: 0 }, {
        signal: task.signal,
        confirm: async () => {
          const [actor, current, target] = await Promise.all([
            serviceActor(workflow!, task), incumbent(stage, reviewer), incumbent(stage, replacement),
          ]);
          if (!target || !acceptsWork(target, undefined)) return false;
          targetCapacity = target.maxOpenReviews;
          return !!actor && JSON.stringify(actor.roles) === JSON.stringify(roles) &&
            priority(current, outstanding) === seat.priority && current?.maxOpenReviews === seat.capacity;
        },
        verify: async tx => {
          const row = tx.selectFrom('lumen_review_rebalance').select('lease').where('corpus', '=', corpus)
            .where('path', '=', task.path).where('version', '=', task.version).where('ready_at', '>', Date.now());
          const claim = await (postgres ? row.forUpdate() : row).executeTakeFirst();
          if (claim?.lease !== task.lease) return false;
          // updateReviewerLoad has taken the recipient locks and already
          // moved one place. Reconstruct the two loads before the move.
          const adjusted = await reviewerLoad(tx, corpus, [reviewer, replacement]);
          const previous = (adjusted.get(reviewer)?.outstanding ?? 0) + 1;
          const target = adjusted.get(replacement)!.outstanding - 1;
          if (targetCapacity !== undefined && target >= targetCapacity) return false;
          if (seat.priority === 1) return previous > seat.capacity!;
          return seat.priority === 0 || previous - target >= gap;
        },
      });
      return result.delivery;
    }
    return undefined;
  }
}
