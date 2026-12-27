import { check, text, positive, time } from './review-channel.js';
import type { ResearchReviewOverview, ResearchReviewOverviewFilter, ResearchReviewTotals } from './review-overview.js';
import type { ResearchReviewRound } from './review-analytics.js';
import type { ResearchWorkflowAction } from './workflow.js';
import { stageLabel } from './review-route.js';

export const reviewMeasures = [
  'active',
  'overdue',
  'approved',
  'awaitingPublication',
  'published',
  'changesRequested',
  'withdrawn',
] as const;
export type ResearchReviewMetric = (typeof reviewMeasures)[number];
export type ReportPeriod = 'primary' | 'comparison';
export interface ResearchReviewDetailQuery {
  readonly metric?: ResearchReviewMetric;
  readonly period?: ReportPeriod;
  readonly bucket?: number;
  readonly limit?: number;
  readonly after?: string;
}
export interface ResearchReviewDetail extends Pick<
  ResearchReviewTotals,
  | 'rounds'
  | 'active'
  | 'overdue'
  | 'published'
  | 'awaitingPublication'
  | 'withdrawn'
  | 'changesRequested'
  | 'pendingVotes'
> {
  readonly docId: string;
  readonly headRevision: number;
  readonly latest: {
    readonly version: number;
    readonly revision: number;
    readonly action: ResearchWorkflowAction;
    readonly outcome: ResearchReviewRound['outcome'];
    readonly startedAt: number;
    readonly templateLabel?: string;
  };
}
export interface ResearchReviewDetails {
  readonly items: readonly ResearchReviewDetail[];
  readonly total: number;
  readonly next?: string;
}
export function measure(
  row: Pick<ResearchReviewDetail, 'rounds' | Exclude<ResearchReviewMetric, 'approved'>>,
  key: ResearchReviewMetric | 'rounds' = 'rounds'
) {
  return key === 'approved' ? row.awaitingPublication + row.published : row[key];
}

const count = (n: number) => n === 0 || positive(n);
const cursor = (value: string) =>
  typeof value === 'string' && /^1\.[1-9]\d{0,15}\.[0-9a-f]{64}$/.test(value) && positive(Number(value.split('.')[1]));
export function detailQuery(input: ResearchReviewDetailQuery, filter: ResearchReviewOverviewFilter) {
  check(
    input &&
      typeof input === 'object' &&
      !Array.isArray(input) &&
      Object.keys(input).every((k) => ['metric', 'period', 'bucket', 'limit', 'after'].includes(k))
  );
  const { period, metric, bucket, limit, after } = input;
  check(period === undefined || period === 'primary' || (period === 'comparison' && filter.compare));
  const range = period === 'comparison' ? filter.compare : filter;
  check(
    (metric === undefined || reviewMeasures.includes(metric)) &&
      (limit === undefined || (positive(limit) && limit <= 50)) &&
      (bucket === undefined || (range?.boundaries && count(bucket) && bucket < range.boundaries.length - 1)) &&
      (after === undefined || cursor(after))
  );
  return Object.freeze({
    ...(period !== undefined && { period }),
    ...(metric !== undefined && { metric }),
    ...(bucket !== undefined && { bucket }),
    ...(limit !== undefined && { limit }),
    ...(after !== undefined && { after }),
  });
}

const actions: Record<ResearchReviewRound['outcome'], readonly ResearchWorkflowAction[]> = {
  active: ['submit', 'approve', 'delegate', 'reassign'],
  withdrawn: ['withdraw'],
  approved: ['approve'],
  published: ['publish'],
  changesRequested: ['requestChanges'],
};
export function validateDocuments(view: ResearchReviewOverview, query?: ResearchReviewDetailQuery) {
  const page = view.details;
  if (!query) {
    check(page === undefined);
    return;
  }
  const { bucket, metric, period, after } = query;
  const other = period === 'comparison';
  const aggregate = other ? view.comparison : view;
  const total = bucket === undefined ? aggregate : (other ? view.comparisonTrend : view.trend)?.[bucket];
  const interval =
    bucket === undefined
      ? other
        ? view.filter.compare
        : view.filter
      : (other ? view.comparisonTrend : view.trend)?.[bucket];
  check(
    page &&
      total &&
      interval &&
      Array.isArray(page.items) &&
      count(page.total) &&
      page.total <= total.reviewedDocuments &&
      (metric ? page.total <= measure(total, metric) : page.total === total.reviewedDocuments)
  );
  const offset = after ? Number(after.split('.')[1]) : 0;
  const end = offset + page.items.length;
  check(
    page.items.length <= (query.limit ?? 20) &&
      end <= page.total &&
      (page.next === undefined
        ? end === page.total
        : cursor(page.next) && page.items.length > 0 && Number(page.next.split('.')[1]) === end && end < page.total)
  );
  const paths = new Set<string>();
  for (const row of page.items as ResearchReviewDetails['items']) {
    check(
      row &&
        text(row.docId, 1024) &&
        !paths.has(row.docId) &&
        count(row.headRevision) &&
        positive(row.rounds) &&
        row.rounds <= total.rounds
    );
    paths.add(row.docId);
    const { latest } = row;
    check(
      latest &&
        positive(latest.version) &&
        count(latest.revision) &&
        latest.revision <= row.headRevision &&
        time(latest.startedAt) &&
        latest.startedAt >= (interval.from ?? 0) &&
        latest.startedAt < (interval.until ?? Infinity) &&
        (latest.templateLabel === undefined || stageLabel(latest.templateLabel)) &&
        Object.hasOwn(actions, latest.outcome) &&
        actions[latest.outcome].includes(latest.action)
    );
    const outcome = latest.outcome === 'approved' ? 'awaitingPublication' : latest.outcome;
    check(
      [
        row.active,
        row.overdue,
        row.withdrawn,
        row.changesRequested,
        row.awaitingPublication,
        row.published,
        row.pendingVotes,
      ].every(count) &&
        row.rounds === row.active + row.withdrawn + row.changesRequested + row.awaitingPublication + row.published &&
        row.active + row.awaitingPublication <= 1 &&
        row.overdue <= row.active &&
        row.pendingVotes >= row.active &&
        row.pendingVotes <= 8 * row.active &&
        row[outcome] > 0 &&
        measure(row, metric) > 0 &&
        (!metric ||
          metric === outcome ||
          (metric === 'approved' && (outcome === 'awaitingPublication' || outcome === 'published')) ||
          (metric === 'overdue' && outcome === 'active'))
    );
  }
}
