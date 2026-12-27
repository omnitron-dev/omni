import { expect, it, vi } from 'vitest';
import type { WebSocketClient } from '@omnitron-dev/netron-browser/client/websocket';
import { createNetronResearchTransport } from './live-transport.js';
import { ReviewOverviewFeed } from './review-overview-feed.js';
import { periodFilter, allReviews } from './review-period.js';
import { exportReviewOverview } from './review-export.js';
import { validateOverview, type ResearchReviewOverview as Report } from './review-overview.js';
import type { ResearchWorkflow } from './workflow.js';

const report: Report = {
  observedAt: 9000,
  filter: { from: 0, until: 10000, templateId: 'route' },
  templates: [
    { id: 'route', label: '=bad()' },
    { id: 'secret', label: 'Unrelated' },
  ],
  fixed: true,
  moreTemplates: false,
  documents: 3,
  reviewedDocuments: 1,
  rounds: 1,
  active: 1,
  awaitingPublication: 0,
  published: 0,
  changesRequested: 0,
  withdrawn: 0,
  overdue: 0,
  pendingVotes: 2,
  delegations: 0,
  reassignments: 0,
  onTime: 0,
  deadlines: 0,
  clockSkew: 0,
  averageDecisionMs: null,
  averagePublicationDelayMs: null,
  stages: [{ label: '+"Total", 件', active: 1, overdue: 0, decisions: 0, averageDecisionMs: null }],
};
function setup() {
  const requests: ((page: Report) => void)[] = [];
  const close = vi.fn();
  let signal!: Parameters<ResearchWorkflow['watchOverview']>[0];
  const overview = vi.fn<ResearchWorkflow['overview']>(() => new Promise((resolve) => requests.push(resolve)));
  const feed = new ReviewOverviewFeed({
    watchOverview(listener) {
      signal = listener;
      return { close, reconnect: vi.fn() };
    },
    overview,
    subscribe: () => () => {},
  });
  const release = feed.connect();
  async function reply(value: Partial<Report> = {}) {
    requests.shift()!({ ...report, ...value });
    await Promise.resolve();
  }
  return { signal, feed, close, overview, reply, release };
}

it('reads after acknowledgement and folds invalidations and filter changes into a single trailing snapshot', async () => {
  const { signal, feed, overview, reply, release } = setup();
  signal('overview');
  expect(overview).not.toHaveBeenCalled();
  signal('ready', 'one');
  expect(overview).toHaveBeenCalledWith({}, 'one');
  signal('overview');
  feed.apply(report.filter);
  for (let i = 0; i < 100; i++) signal('overview');
  expect(overview).toHaveBeenCalledOnce();
  await reply();
  expect(feed.snapshot()).toEqual({ status: 'loading' });
  expect(overview).toHaveBeenCalledTimes(2);
  expect(overview).toHaveBeenLastCalledWith(report.filter, 'one');
  await reply();
  expect(feed.snapshot()).toEqual({ status: 'ready', page: report, live: true });
  release();
  signal('overview');
  expect(overview).toHaveBeenCalledTimes(2);
});

it('isolates late reads across reconnects and blocks an export upon access revocation', async () => {
  const { signal, feed, overview, close, reply } = setup();
  signal('ready', 'one');
  signal('disconnected');
  expect(feed.snapshot()).toEqual({ status: 'offline' });
  signal('ready', 'two');
  await reply();
  expect(overview).toHaveBeenCalledTimes(2);
  expect(feed.snapshot().page).toBeUndefined();
  await reply();
  const save = vi.fn();
  feed.export('csv', save);
  expect(overview).toHaveBeenLastCalledWith({}, 'two');
  signal('denied');
  signal('ready', 'three');
  await reply();
  expect(close).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
  expect(feed.snapshot()).toEqual({ status: 'denied' });
});

it('checks the newest data before saving, dropping superseded results and cancelled downloads', async () => {
  const { feed, signal, reply, release } = setup();
  signal('ready', 'one');
  await reply();
  const save = vi.fn();
  feed.export('json', save);
  signal('overview');
  await reply();
  expect(save).not.toHaveBeenCalled();
  await reply({ observedAt: 10001 });
  expect(JSON.parse(save.mock.calls[0][0].body).observedAt).toBe(10001);
  feed.export('csv', save);
  feed.apply({ from: 100 });
  await reply();
  await reply();
  feed.export('json', save);
  release();
  await reply();
  expect(save).toHaveBeenCalledOnce();
});

it('shares the existing Netron connection, renews once and never schedules a refresh while idle', async () => {
  vi.useFakeTimers();
  try {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const ids: string[] = [];
    const invoke = vi.fn(async (_service: string, method: string, [input]: [{ subscriptionId: string }]) => {
      if (method === 'subscribeLiveReviewOverview') ids.push(input.subscriptionId);
      return input;
    });
    const socket = {
      on: (name: string, fn: (...args: unknown[]) => void) => listeners.set(name, fn),
      off: (name: string) => listeners.delete(name),
      connect: async () => {},
      isConnected: () => true,
      invoke,
    } as unknown as WebSocketClient;
    const rpc = createNetronResearchTransport(socket);
    const overview = vi.fn(async () => report);
    const feed = new ReviewOverviewFeed({
      watchOverview: rpc.watchReviewOverview!,
      subscribe: () => () => {},
      overview,
    });
    const release = feed.connect();
    await vi.advanceTimersByTimeAsync(3600000);
    expect(overview).toHaveBeenCalledOnce();
    const push = (type: string, id = ids[0]) =>
      listeners.get('task')?.('lumen:review-overview', { type, subscriptionId: id });
    push('closed');
    push('closed');
    await vi.advanceTimersByTimeAsync(3600000);
    expect(new Set(ids).size).toBe(2);
    push('overview');
    push('denied');
    listeners.get('task')?.('lumen:live-inbox', { type: 'denied', subscriptionId: ids[1] });
    expect(overview).toHaveBeenCalledTimes(2);
    push('overview', ids[1]);
    await vi.advanceTimersByTimeAsync(0);
    expect(overview).toHaveBeenCalledTimes(3);
    release();
    expect(invoke).toHaveBeenLastCalledWith('Lumen', 'unsubscribeLiveReviewOverview', [{ subscriptionId: ids[1] }]);
    expect(listeners.size).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('uses local calendar boundaries and distinguishes missing templates from a template called fixed', () => {
  const range = { ...allReviews, start: '2026-03-08', end: '2026-03-08' };
  expect(periodFilter(range)).toEqual({ from: new Date(2026, 2, 8).getTime(), until: new Date(2026, 2, 9).getTime() });
  expect(periodFilter({ ...allReviews, start: '1970-01-01' })).toEqual({
    from: Math.max(0, new Date(1970, 0, 1).getTime()),
  });
  expect(periodFilter({ ...allReviews, start: '1969-12-31' })).toBeUndefined();
  expect(periodFilter({ ...range, start: '2026-02-29' })).toBeUndefined();
  expect(periodFilter({ ...range, end: '2026-03-07' })).toBeUndefined();
  expect(periodFilter({ ...allReviews, route: '*' })).toEqual({ templateId: null });
  expect(periodFilter({ ...allReviews, route: 'fixed' })).toEqual({ templateId: 'fixed' });
  expect(periodFilter({ ...allReviews, route: '?', id: 'archived:2' })).toEqual({ templateId: 'archived:2' });
  expect(() => validateOverview(report, {})).toThrow();
  expect(() => validateOverview({ ...report, filter: { from: 2, until: 2 } })).toThrow();
  expect(() => validateOverview({ ...report, templates: [] })).toThrow();
});

it('exports only the selected scope with stable JSON keys and spreadsheet-safe CSV cells', () => {
  const withExtras = { ...report, privateField: 'hidden', stages: [{ ...report.stages[0], privateField: 'hidden' }] };
  const csv = exportReviewOverview(withExtras, 'csv').body;
  expect(csv.startsWith('\uFEFF')).toBe(true);
  expect(csv).toContain('"\'=bad()"');
  expect(csv).toContain('"stage","\'+""Total"", 件","active",1\r\n');
  expect(csv).not.toMatch(/Unrelated|secret|hidden/);
  const json = exportReviewOverview(withExtras, 'json').body;
  expect(json).not.toMatch(/Unrelated|secret|hidden/);
  expect(JSON.parse(json)).toMatchObject({
    observedAt: 9000,
    filter: report.filter,
    totals: { pendingVotes: 2 },
    routeLabel: '=bad()',
    stages: report.stages,
  });
});
