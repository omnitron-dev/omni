import { check, operationId, time } from './review-channel.js';
import {
  detailQuery,
  validateDocuments,
  type ResearchReviewDetailQuery,
  type ResearchReviewDetails,
} from './review-documents.js';
import { stageLabel } from './review-route.js';

export interface ResearchReviewPeriod {
  readonly from: number;
  readonly until: number;
  readonly boundaries?: readonly number[];
}
export interface ResearchReviewOverviewFilter {
  readonly compare?: ResearchReviewPeriod;
  readonly boundaries?: readonly number[];
  /** Submission time in Unix milliseconds. The upper bound is exclusive. */
  readonly from?: number;
  readonly until?: number;
  /** Omit for any route, use null for submissions without a named template. */
  readonly templateId?: string | null;
}

export interface ResearchReviewOverviewRequest extends ResearchReviewOverviewFilter {
  readonly details?: ResearchReviewDetailQuery;
}
export interface ResearchReviewTotals {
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
}
export interface ResearchReviewBucket extends ResearchReviewTotals {
  readonly from: number;
  readonly until: number;
}
export interface ResearchReviewOverview extends ResearchReviewTotals {
  readonly comparison?: ResearchReviewTotals;
  readonly trend?: readonly ResearchReviewBucket[];
  readonly comparisonTrend?: readonly ResearchReviewBucket[];
  readonly details?: ResearchReviewDetails;
  readonly observedAt: number;
  readonly filter: ResearchReviewOverviewFilter;
  readonly templates: readonly { readonly id: string; readonly label: string }[];
  readonly fixed: boolean;
  readonly moreTemplates: boolean;
  readonly documents: number;
  readonly stages: readonly {
    readonly label: string;
    readonly active: number;
    readonly overdue: number;
    readonly decisions: number;
    readonly averageDecisionMs: number | null;
  }[];
}

const count = (value: number) => Number.isSafeInteger(value) && value >= 0;
function keys(input: object, allowed: string[]) {
  check(
    input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).every((k) => allowed.includes(k))
  );
}
function intervals(edges: readonly number[] | undefined, from?: number, until?: number) {
  if (edges === undefined) return {};
  check(Array.isArray(edges) && edges.length >= 2 && edges.length <= 367);
  const copy = [...edges];
  check(
    copy.every((n, i) => time(n) && (i === 0 || copy[i - 1] < n)) &&
      copy[0] >= (from ?? 0) &&
      copy[copy.length - 1] <= (until ?? 8.64e15)
  );
  return { boundaries: Object.freeze(copy) };
}
export function overviewFilter(input: ResearchReviewOverviewFilter): ResearchReviewOverviewFilter {
  keys(input, ['from', 'until', 'templateId', 'boundaries', 'compare']);
  const { from, until, templateId, compare } = input;
  check(
    (from === undefined || time(from)) &&
      (until === undefined || time(until)) &&
      (from === undefined || until === undefined || from < until) &&
      (templateId === undefined || templateId === null || operationId(templateId))
  );
  if (compare !== undefined) {
    keys(compare, ['from', 'until', 'boundaries']);
    check(time(compare.from) && time(compare.until) && compare.from < compare.until);
  }
  return Object.freeze({
    ...(from !== undefined && { from }),
    ...(until !== undefined && { until }),
    ...(templateId !== undefined && { templateId }),
    ...intervals(input.boundaries, from, until),
    ...(compare && {
      compare: Object.freeze({
        from: compare.from,
        until: compare.until,
        ...intervals(compare.boundaries, compare.from, compare.until),
      }),
    }),
  });
}
export function overviewRequest(input: ResearchReviewOverviewRequest) {
  keys(input, ['from', 'until', 'templateId', 'boundaries', 'compare', 'details']);
  const { details, ...rest } = input;
  const filter = overviewFilter(rest);
  return Object.freeze({ ...filter, ...(details !== undefined && { details: detailQuery(details, filter) }) });
}
function validateTotals(view: ResearchReviewTotals, documents: number) {
  check(
    view &&
      [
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
      view.reviewedDocuments <= documents &&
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
        : view.published > 0 && time(view.averagePublicationDelayMs))
  );
}
const additive = [
  'rounds',
  'active',
  'awaitingPublication',
  'published',
  'changesRequested',
  'withdrawn',
  'overdue',
  'pendingVotes',
  'delegations',
  'reassignments',
  'onTime',
  'deadlines',
  'clockSkew',
] as const;
function validateTrend(
  trend: readonly ResearchReviewBucket[] | undefined,
  range: Partial<ResearchReviewPeriod>,
  totals: ResearchReviewTotals
) {
  const { boundaries } = range;
  if (!boundaries) {
    check(trend === undefined);
    return;
  }
  check(Array.isArray(trend) && trend.length === boundaries.length - 1);
  for (let i = 0; i < trend.length; i++) {
    const bucket = trend[i];
    check(bucket && bucket.from === boundaries[i] && bucket.until === boundaries[i + 1]);
    validateTotals(bucket, totals.reviewedDocuments);
  }
  const full = boundaries[0] === range.from && boundaries.at(-1) === range.until;
  for (const key of additive) {
    const sum = trend.reduce((n, b) => n + b[key], 0);
    check(full ? sum === totals[key] : sum <= totals[key]);
  }
}
export function validateOverview(view: ResearchReviewOverview, requested?: ResearchReviewOverviewRequest) {
  const filter = overviewFilter(view?.filter);
  if (requested) {
    const { details, ...expected } = overviewRequest(requested);
    check(JSON.stringify(filter) === JSON.stringify(expected));
    validateDocuments(view, details);
  }
  check(time(view.observedAt) && count(view.documents));
  validateTotals(view, view.documents);
  validateTrend(view.trend, filter, view);
  if (filter.compare) {
    check(view.comparison);
    validateTotals(view.comparison, view.documents);
    validateTrend(view.comparisonTrend, filter.compare, view.comparison);
  } else check(view.comparison === undefined && view.comparisonTrend === undefined);
  check(
    Array.isArray(view.templates) &&
      view.templates.length <= 50 &&
      typeof view.fixed === 'boolean' &&
      typeof view.moreTemplates === 'boolean'
  );
  const routes = new Set<string>();
  for (const item of view.templates) {
    check(item && operationId(item.id) && stageLabel(item.label) && !routes.has(item.id));
    routes.add(item.id);
  }
  if ((view.rounds || view.comparison?.rounds) && filter.templateId !== undefined)
    check(filter.templateId === null ? view.fixed : routes.has(filter.templateId));
  check(Array.isArray(view.stages) && view.stages.length <= 10);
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
