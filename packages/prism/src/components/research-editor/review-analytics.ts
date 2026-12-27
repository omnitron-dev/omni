import { check, time, operationId, positive } from './review-channel.js';
import { branchOf, type ResearchWorkflowBranch } from './review-branch.js';
import { stageLabel } from './review-route.js';
import type { ResearchWorkflowState } from './workflow.js';

export interface ResearchReviewStageTiming {
  readonly id: string;
  readonly label: string;
  readonly openedAt: number;
  readonly dueAt?: number;
  readonly closedAt?: number;
  readonly approvals: number;
  readonly quorum: number;
  readonly outcome: 'active' | 'approved' | 'changesRequested' | 'withdrawn';
}
export interface ResearchReviewRound {
  readonly clockSkew?: true;
  readonly first: number;
  readonly last: number;
  readonly revision: number;
  readonly templateLabel?: string;
  readonly branch?: ResearchWorkflowBranch;
  readonly startedAt: number;
  readonly decisionAt?: number;
  readonly publishedAt?: number;
  readonly outcome: 'active' | 'approved' | 'changesRequested' | 'withdrawn' | 'published';
  readonly reassignments: number;
  readonly delegations: number;
  readonly stages: readonly ResearchReviewStageTiming[];
}
export interface ResearchReviewAnalytics {
  readonly docId: string;
  readonly observedAt: number;
  readonly rounds: readonly ResearchReviewRound[];
  readonly more: boolean;
}

const counter = (value: number) => value === 0 || positive(value);

export function validateReport(
  report: ResearchReviewAnalytics,
  flow: Pick<ResearchWorkflowState, 'docId' | 'version' | 'headRevision'>,
  before?: number
) {
  check(
    report &&
      report.docId === flow.docId &&
      time(report.observedAt) &&
      typeof report.more === 'boolean' &&
      Array.isArray(report.rounds) &&
      report.rounds.length <= 10
  );
  let version = before === undefined ? flow.version : before - 1;
  for (const round of report.rounds as readonly ResearchReviewRound[]) {
    check(
      round &&
        round.last === version &&
        positive(round.first) &&
        round.first <= version &&
        version - round.first < 34 &&
        counter(round.revision) &&
        round.revision <= flow.headRevision &&
        time(round.startedAt) &&
        (round.clockSkew === undefined || round.clockSkew === true) &&
        counter(round.delegations) &&
        counter(round.reassignments) &&
        round.delegations + round.reassignments <= Math.min(16, version - round.first) &&
        ['active', 'approved', 'changesRequested', 'withdrawn', 'published'].includes(round.outcome) &&
        (round.templateLabel === undefined || stageLabel(round.templateLabel)) &&
        Array.isArray(round.stages) &&
        round.stages.length <= 8
    );
    if (branchOf(round.branch)) check(round.templateLabel);
    check(
      round.outcome === 'active'
        ? version === flow.version && round.decisionAt === undefined
        : round.decisionAt !== undefined &&
            time(round.decisionAt) &&
            (round.clockSkew || round.decisionAt >= round.startedAt)
    );
    check(
      round.outcome === 'published'
        ? round.publishedAt !== undefined &&
            time(round.publishedAt) &&
            (round.clockSkew || round.publishedAt >= round.decisionAt!)
        : round.publishedAt === undefined
    );
    let start = round.startedAt;
    const ids = new Set<string>();
    for (const stage of round.stages as readonly ResearchReviewStageTiming[]) {
      check(
        stage &&
          operationId(stage.id) &&
          !ids.has(stage.id) &&
          stageLabel(stage.label) &&
          stage.openedAt === start &&
          positive(stage.quorum) &&
          stage.quorum <= 8 &&
          counter(stage.approvals) &&
          stage.approvals <= stage.quorum &&
          (stage.approvals === stage.quorum) === (stage.outcome === 'approved') &&
          (stage.dueAt === undefined || (time(stage.dueAt) && stage.dueAt > start)) &&
          ['active', 'withdrawn', 'changesRequested', 'approved'].includes(stage.outcome)
      );
      ids.add(stage.id);
      check(
        stage.outcome === 'active'
          ? stage.closedAt === undefined
          : stage.closedAt !== undefined && time(stage.closedAt) && (round.clockSkew || stage.closedAt >= start)
      );
      if (stage !== round.stages.at(-1)) check(stage.outcome === 'approved');
      else if (round.outcome === 'withdrawn')
        check(
          stage.outcome === 'withdrawn'
            ? stage.closedAt === round.decisionAt
            : stage.outcome === 'approved' && (round.clockSkew || stage.closedAt! <= round.decisionAt!)
        );
      else
        check(
          stage.outcome === (round.outcome === 'published' ? 'approved' : round.outcome) &&
            stage.closedAt === round.decisionAt
        );
      start = stage.closedAt ?? start;
    }
    version = round.first - 1;
  }
  check(report.more ? report.rounds.length > 0 && version > 0 : version === 0);
  return report;
}

/** Count a round once, regardless of parallel votes. Keep waiting and
 * withdrawn stages separate from decision-time and deadline denominators. */
export function reviewMetrics(report: ResearchReviewAnalytics) {
  const rounds = report.rounds;
  const decisions = rounds.filter((r) => r.outcome !== 'active' && r.outcome !== 'withdrawn');
  const closed = rounds
    .flatMap((r) => (r.clockSkew ? [] : r.stages))
    .filter((s) => s.outcome === 'approved' || s.outcome === 'changesRequested');
  const timed = closed.filter((s) => s.dueAt !== undefined);
  const open = rounds.find((r) => r.outcome === 'active');
  const active = open?.stages.find((s) => s.outcome === 'active');
  const average = (durations: number[]) =>
    durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null;
  const published = rounds.filter((r) => r.outcome === 'published');
  return {
    rounds: rounds.length,
    approvals: decisions.filter((r) => r.outcome !== 'changesRequested').length,
    decisions: decisions.length,
    changesRequested: decisions.filter((r) => r.outcome === 'changesRequested').length,
    withdrawn: rounds.filter((r) => r.outcome === 'withdrawn').length,
    published: published.length,
    delegations: rounds.reduce((n, r) => n + r.delegations, 0),
    reassignments: rounds.reduce((n, r) => n + r.reassignments, 0),
    averageDecisionMs: average(decisions.filter((r) => !r.clockSkew).map((r) => r.decisionAt! - r.startedAt)),
    averagePublicationDelayMs: average(
      published.filter((r) => !r.clockSkew).map((r) => r.publishedAt! - r.decisionAt!)
    ),
    onTime: timed.filter((s) => s.closedAt! <= s.dueAt!).length,
    deadlines: timed.length,
    pendingVotes: active ? active.quorum - active.approvals : open ? 1 : 0,
    overdue: !!active && !open?.clockSkew && active.dueAt !== undefined && report.observedAt > active.dueAt,
  };
}
