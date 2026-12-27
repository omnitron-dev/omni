import { Errors } from '@omnitron-dev/titan/errors';
import type { LiveReviewAnalytics, LiveReviewRound, LiveWorkflowEvent, LiveWorkflowPage } from '../types.js';
import { seats, stageRecord } from './stages.js';
import type { LiveWorkflowOptions } from '../types.js';
import type { WorkflowRow } from './schema.js';

export function workflowEvent(row: WorkflowRow, policy?: LiveWorkflowOptions): LiveWorkflowEvent {
  const record = stageRecord(row.stage_record, policy);
  const delegated = row.action === 'delegate' && record?.stages.find(s => s.id === record.target);
  return {
    ...(record && { stages: record.stages }),
    ...(record?.branch && { branch: record.branch }),
    ...(delegated && { stageId: delegated.id, reviewerId: seats(delegated)[record!.delegatedSlot!]!.reviewerId! }),
    ...(record?.templateId && { templateId: record.templateId, templateLabel: record.templateLabel }),
    version: row.version, action: row.action, author: row.author, revision: Number(row.revision),
    hash: row.hash, note: row.note, createdAt: Number(row.created_at),
  };
}

const PAGE_ROUNDS = 10;
/** Trim before loading historical sources. An inaccessible earlier revision
 * must not prevent reading a full page of more recent, authorized rounds. */
export function analyticsBoundary(
  rows: readonly Pick<LiveWorkflowEvent, 'action'>[],
  limit: number,
  hasCursor: boolean
) {
  const skip = Number(hasCursor);
  let end = skip,
    rounds = 0;
  for (let i = skip; i < Math.min(rows.length, limit); i++) {
    if (rows[i]!.action !== 'submit') continue;
    end = i + 1;
    if (++rounds === PAGE_ROUNDS) break;
  }
  if (end === skip && rows.length > skip) throw Error('Incomplete review timeline');
  return end;
}

/** The verified history is newest first. Transfers and parallel votes update
 * the same stage. Only a completed stage opens the next one. */
export function summarize(events: LiveWorkflowEvent[]): LiveReviewRound {
  const start = events.at(-1)!;
  const last = events[0]!;
  const decision = last.action === 'publish' ? events[1]! : last;
  // Preserve the recorded instants. A clock step on one writer makes
  // durations unreliable but cannot invalidate another writer's vote.
  const skew = events.some((e, i) => i > 0 && e.createdAt > events[i - 1]!.createdAt);
  const outcome =
    last.action === 'publish'
      ? 'published'
      : last.action === 'withdraw'
        ? 'withdrawn'
        : last.action === 'requestChanges'
          ? 'changesRequested'
          : last.action === 'approve' && (!last.stages || last.stages.every((s) => s.status === 'approved'))
            ? 'approved'
            : 'active';
  const stages: LiveReviewRound['stages'] = [];
  let openedAt = start.createdAt;
  for (const stage of last.stages ?? []) {
    const end = stage.version === null ? undefined : events[last.version - stage.version];
    if (stage.version !== null && !end) throw Error('Incomplete review timeline');
    const closedAt = end?.createdAt ?? (outcome === 'withdrawn' ? last.createdAt : undefined);
    const group = seats(stage);
    stages.push({
      id: stage.id,
      label: stage.label,
      openedAt,
      ...(closedAt !== undefined && { closedAt }),
      ...(stage.dueAt !== undefined && { dueAt: stage.dueAt }),
      outcome:
        stage.status === 'approved' || stage.status === 'changesRequested'
          ? stage.status
          : outcome === 'withdrawn'
            ? 'withdrawn'
            : 'active',
      approvals: group.filter((s) => s.status === 'approved').length,
      quorum: stage.quorum ?? group.length,
    });
    if (stage.status !== 'approved') break;
    openedAt = end!.createdAt;
  }
  return {
    first: start.version,
    last: last.version,
    revision: start.revision,
    outcome,
    startedAt: start.createdAt,
    ...(skew && { clockSkew: true as const }),
    ...(start.templateLabel && { templateLabel: start.templateLabel }),
    ...(start.branch && { branch: start.branch }),
    ...(outcome !== 'active' && { decisionAt: decision.createdAt }),
    ...(outcome === 'published' && { publishedAt: last.createdAt }),
    delegations: events.filter((e) => e.action === 'delegate').length,
    reassignments: events.filter((e) => e.action === 'reassign').length,
    stages,
  };
}

/** Use only events from the authorized history reader. No actor IDs,
 * assignments, notes or source text cross the wire in this report. */
export function reviewAnalytics(page: LiveWorkflowPage, before?: number): LiveReviewAnalytics {
  const { docId, events } = page;
  if (before !== undefined && (events[0]?.version !== before || events[0].action !== 'submit'))
    throw Errors.badRequest('Expected a submission version');
  const rounds: LiveReviewRound[] = [];
  let first = before === undefined ? 0 : 1;
  for (let i = first; i < events.length; i++) {
    if (i && events[i - 1]!.version !== events[i]!.version + 1) throw Error('Incomplete review history');
    if (events[i]!.action !== 'submit') continue;
    const round = summarize(events.slice(first, i + 1));
    if ((round.outcome === 'active' || round.outcome === 'approved') && first !== 0)
      throw Error('Incomplete review round');
    rounds.push(round);
    first = i + 1;
  }
  const more = page.more || first < events.length;
  if ((more && !rounds.length) || (!more && events.length && events.at(-1)!.version !== 1))
    throw Error('Incomplete review timeline');
  return { docId, observedAt: Date.now(), rounds, more };
}
