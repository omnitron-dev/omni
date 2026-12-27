import { check, time } from './review-channel.js';
import { stageLabel } from './review-route.js';

export interface ResearchReviewOverview {
  readonly observedAt: number;
  readonly documents: number;
  readonly reviewedDocuments: number;
  readonly rounds: number;
  readonly active: number;
  readonly awaitingPublication: number;
  readonly published: number;
  readonly changesRequested: number;
  readonly withdrawn: number;
  readonly overdue: number;
  readonly pendingVotes: number;
  readonly delegations: number;
  readonly reassignments: number;
  readonly onTime: number;
  readonly deadlines: number;
  readonly clockSkew: number;
  readonly averageDecisionMs: number | null;
  readonly averagePublicationDelayMs: number | null;
  readonly stages: readonly {
    readonly label: string;
    readonly active: number;
    readonly overdue: number;
    readonly decisions: number;
    readonly averageDecisionMs: number | null;
  }[];
}

const count = (value: number) => Number.isSafeInteger(value) && value >= 0;
export function validateOverview(view: ResearchReviewOverview) {
  check(
    view &&
      time(view.observedAt) &&
      [
        view.documents,
        view.reviewedDocuments,
        view.rounds,
        view.active,
        view.awaitingPublication,
        view.published,
        view.changesRequested,
        view.withdrawn,
        view.overdue,
        view.pendingVotes,
        view.delegations,
        view.reassignments,
        view.onTime,
        view.deadlines,
        view.clockSkew,
      ].every(count)
  );
  const decisions = view.awaitingPublication + view.published + view.changesRequested;
  check(
    view.rounds === decisions + view.active + view.withdrawn &&
      view.reviewedDocuments <= view.documents &&
      view.reviewedDocuments <= view.rounds &&
      (!view.rounds || view.reviewedDocuments > 0) &&
      view.active + view.awaitingPublication <= view.reviewedDocuments &&
      view.pendingVotes >= view.active &&
      view.pendingVotes <= view.active * 8 &&
      view.overdue <= view.active &&
      view.clockSkew <= view.rounds &&
      view.onTime <= view.deadlines &&
      view.deadlines <= view.rounds * 8 &&
      view.delegations + view.reassignments <= view.rounds * 16 &&
      (view.averageDecisionMs === null ? decisions <= view.clockSkew : decisions > 0 && time(view.averageDecisionMs)) &&
      (view.averagePublicationDelayMs === null
        ? view.published <= view.clockSkew
        : view.published > 0 && time(view.averagePublicationDelayMs)) &&
      Array.isArray(view.stages) &&
      view.stages.length <= 10
  );
  const seen = new Set<string>();
  let active = 0,
    overdue = 0;
  for (const stage of view.stages as ResearchReviewOverview['stages']) {
    check(
      stage &&
        stageLabel(stage.label) &&
        !seen.has(stage.label) &&
        count(stage.active) &&
        count(stage.overdue) &&
        stage.overdue <= stage.active &&
        count(stage.decisions) &&
        (stage.averageDecisionMs === null || (stage.decisions > 0 && time(stage.averageDecisionMs)))
    );
    seen.add(stage.label);
    active += stage.active;
    overdue += stage.overdue;
  }
  check(active <= view.active && overdue <= view.overdue);
  return view;
}
