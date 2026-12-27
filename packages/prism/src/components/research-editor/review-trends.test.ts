import { expect, it, vi } from 'vitest';
import {
  validateOverview,
  overviewRequest,
  type ResearchReviewTotals,
  type ResearchReviewOverview,
  type ResearchReviewOverviewFilter,
} from './review-overview.js';
import { allReviews, previousPeriod, recentDays, chartFilter, periodFilter } from './review-period.js';
import { ReviewOverviewFeed } from './review-overview-feed.js';
import { exportReviewOverview } from './review-export.js';
import type { ResearchWorkflow } from './workflow.js';

const start = (year: number, month: number, day: number) => new Date(year, month - 1, day).getTime();
const totals: ResearchReviewTotals = {
  reviewedDocuments: 1,
  rounds: 1,
  active: 0,
  published: 1,
  awaitingPublication: 0,
  changesRequested: 0,
  withdrawn: 0,
  overdue: 0,
  pendingVotes: 0,
  delegations: 0,
  reassignments: 0,
  onTime: 0,
  deadlines: 0,
  clockSkew: 0,
  averageDecisionMs: 20,
  averagePublicationDelayMs: 30,
};
const filter: ResearchReviewOverviewFilter = {
  from: 500,
  until: 1000,
  boundaries: [500, 1000],
  compare: { from: 0, until: 500, boundaries: [0, 500] },
};
const report: ResearchReviewOverview = {
  ...totals,
  documents: 2,
  filter,
  observedAt: 1200,
  stages: [],
  templates: [],
  fixed: true,
  moreTemplates: false,
  comparison: { ...totals },
  trend: [{ ...totals, from: 500, until: 1000 }],
  comparisonTrend: [{ ...totals, from: 0, until: 500 }],
};
const details = {
  total: 1,
  items: [
    {
      docId: 'private.md',
      headRevision: 12,
      rounds: 1,
      active: 0,
      overdue: 0,
      published: 1,
      pendingVotes: 0,
      awaitingPublication: 0,
      changesRequested: 0,
      withdrawn: 0,
      latest: { version: 5, revision: 10, startedAt: 25, outcome: 'published', action: 'publish' },
    },
  ],
} as const;
it('compares inclusive calendar days across month, year, leap day and daylight-saving changes', () => {
  const now = new Date(2024, 2, 10, 15);
  const last = previousPeriod(allReviews, now);
  expect(last).toMatchObject({
    start: '2024-03-04',
    end: '2024-03-10',
    compareStart: '2024-02-26',
    compareEnd: '2024-03-03',
  });
  const query = chartFilter(periodFilter(last)!, now);
  expect(query.boundaries).toEqual(Array.from({ length: 8 }, (_, i) => start(2024, 3, 4 + i)));
  expect(query.compare?.boundaries).toEqual(Array.from({ length: 8 }, (_, i) => start(2024, 2, 26 + i)));
  expect(previousPeriod(recentDays(allReviews, 7, new Date(2026, 0, 7)))).toMatchObject({
    compareStart: '2025-12-25',
    compareEnd: '2025-12-31',
  });
  expect(periodFilter({ ...last, compareEnd: '2023-12-01' })).toBeUndefined();
  expect(periodFilter({ ...last, compareStart: '' })).toBeUndefined();
  expect(periodFilter({ ...last, end: '' })).toBeUndefined();
});
it('covers a selected range exactly with shared chart slots, retaining partial dates as partial filters', () => {
  const now = new Date(2026, 3, 20, 13);
  const recent = chartFilter({}, now);
  expect(recent.from).toBeUndefined();
  expect(recent.until).toBeUndefined();
  expect(recent.boundaries?.[0]).toBe(start(2026, 4, 7));
  expect(recent.boundaries?.at(-1)).toBe(start(2026, 4, 21));
  const from = start(2026, 1, 1),
    until = start(2026, 4, 10);
  for (const days of [1, 2, 5, 11, 59]) {
    const compare = { from, until: start(2026, 1, 1 + days) };
    const f = chartFilter({ from, until, compare }, now);
    expect(f.boundaries?.length).toBe(f.compare?.boundaries?.length);
    expect(f.boundaries?.length).toBeLessThanOrEqual(8);
    expect(f.boundaries?.[0]).toBe(from);
    expect(f.boundaries?.at(-1)).toBe(until);
    expect(f.compare?.boundaries?.at(-1)).toBe(compare.until);
    expect(overviewRequest(f)).toEqual(f);
  }
});
it('captures nested request inputs before asynchronous calls and rejects ambiguous ranges and cursors', () => {
  const boundaries = [0, 500];
  const req = overviewRequest({ ...filter, compare: { ...filter.compare!, boundaries } });
  boundaries.pop();
  expect(req.compare?.boundaries).toEqual([0, 500]);
  for (const change of [
    { compare: { from: 0, until: 0 } },
    { compare: { from: 0, until: 500, boundaries: [0, 510] } },
    { boundaries: [500, 500] },
    { boundaries: [499, 600] },
    { boundaries: Array.from({ length: 368 }, (_, n) => n + 500) },
    { details: { after: 'private.md' } },
    { details: { bucket: 1 } },
    { details: { metric: 'everything' } },
    { details: { limit: 51 } },
  ])
    expect(() => overviewRequest({ ...filter, ...change } as typeof filter)).toThrow();
});
it('reconciles comparable cohorts, filters document outcomes, never exporting a private row or a cursor', () => {
  const request = { ...filter, details: { period: 'comparison', bucket: 0, metric: 'approved' } } as const;
  const item = { ...report, details };
  expect(validateOverview(item, request)).toBe(item);
  expect(() => validateOverview(item, { ...request, details: { period: 'primary' } })).toThrow();
  expect(() => validateOverview(item, { ...request, details: { period: 'comparison', metric: 'overdue' } })).toThrow();
  expect(() => validateOverview({ ...item, details: { ...details, total: 0 } }, request)).toThrow();
  expect(() => validateOverview({ ...report, comparison: undefined }, filter)).toThrow();
  expect(() =>
    validateOverview({ ...report, comparisonTrend: [{ ...report.comparisonTrend![0], from: 1 }] }, filter)
  ).toThrow();
  expect(() =>
    validateOverview({ ...report, trend: [{ ...report.trend![0], rounds: 2, published: 2 }] }, filter)
  ).toThrow();
  const csv = exportReviewOverview(item, 'csv').body;
  const json = exportReviewOverview(item, 'json').body;
  expect(JSON.parse(json)).toMatchObject({
    filter,
    comparison: totals,
    comparisonTrend: report.comparisonTrend,
    trend: report.trend,
  });
  expect(csv).toContain('"comparisonTrend[0]",,"published",1');
  expect(csv).toContain('"comparison",,"submittedUntilExclusive","1970-01-01T00:00:00.500Z"');
  expect(json + csv).not.toMatch(/private\.md|headRevision|latest|details/);
});
it('advances a rolling chart on the next event but pins an open drill-down across midnight', async () => {
  let today = new Date(2026, 0, 1, 23);
  let signal!: Parameters<ResearchWorkflow['watchOverview']>[0];
  const overview = vi.fn<ResearchWorkflow['overview']>().mockResolvedValue(report);
  const feed = new ReviewOverviewFeed(
    {
      overview,
      subscribe: () => () => {},
      watchOverview: (listener) => {
        signal = listener;
        return { close: vi.fn(), reconnect: vi.fn() };
      },
    },
    {},
    (value) => chartFilter(value, today)
  );
  const release = feed.connect();
  signal('ready', 'one');
  await vi.waitFor(() => expect(feed.snapshot().status).toBe('ready'));
  const until = () => overview.mock.calls.at(-1)?.[0]?.boundaries?.at(-1);
  expect(until()).toBe(start(2026, 1, 2));
  today = new Date(2026, 0, 2, 1);
  signal('overview');
  await vi.waitFor(() => expect(feed.snapshot().status).toBe('ready'));
  expect(until()).toBe(start(2026, 1, 3));
  feed.inspect({ period: 'primary', bucket: 0 });
  await vi.waitFor(() => expect(feed.snapshot().status).toBe('ready'));
  today = new Date(2026, 0, 3, 6);
  signal('overview');
  await vi.waitFor(() => expect(feed.snapshot().status).toBe('ready'));
  expect(until()).toBe(start(2026, 1, 3));
  release();
});
it('drops stale pagination once on conflict and clears the list on a denial', async () => {
  const overview = vi.fn<ResearchWorkflow['overview']>();
  const next = '1.1.' + 'a'.repeat(64);
  const page = { ...report, details: { ...details, total: 2, next } };
  overview
    .mockResolvedValueOnce(report)
    .mockResolvedValueOnce(page)
    .mockRejectedValueOnce({ details: { code: 409 } })
    .mockResolvedValueOnce(page)
    .mockRejectedValueOnce({ code: 403 });
  const close = vi.fn();
  const feed = new ReviewOverviewFeed(
    {
      overview,
      subscribe: () => () => {},
      watchOverview: (signal) => {
        signal('ready', 'subscription');
        return { close, reconnect: vi.fn() };
      },
    },
    filter
  );
  const release = feed.connect();
  await vi.waitFor(() => expect(feed.snapshot().status).toBe('ready'));
  feed.inspect({ period: 'comparison', limit: 1 });
  await vi.waitFor(() => expect(feed.snapshot().page?.details?.next).toBe(next));
  feed.navigate(true);
  await vi.waitFor(() => expect(feed.snapshot().status).toBe('ready'));
  expect(overview).toHaveBeenCalledTimes(4);
  expect(overview.mock.calls[2][0]?.details?.after).toBe(next);
  expect(overview.mock.calls[3][0]?.details?.after).toBeUndefined();
  expect(feed.snapshot().scope?.after).toBeUndefined();
  feed.navigate(true);
  await vi.waitFor(() => expect(feed.snapshot().status).toBe('denied'));
  expect(feed.snapshot().page).toBeUndefined();
  expect(overview).toHaveBeenCalledTimes(5);
  expect(close).toHaveBeenCalledOnce();
  release();
});
