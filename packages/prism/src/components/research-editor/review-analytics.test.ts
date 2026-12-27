import { expect, it } from 'vitest';
import { reviewMetrics, validateReport, type ResearchReviewRound } from './review-analytics.js';
import { validateOverview, type ResearchReviewOverview } from './review-overview.js';

const base: ResearchReviewRound = {
  first: 1,
  last: 3,
  revision: 1,
  startedAt: 1000,
  decisionAt: 2000,
  publishedAt: 2800,
  outcome: 'published',
  reassignments: 0,
  delegations: 0,
  stages: [
    {
      id: 'proof',
      label: 'Proof',
      openedAt: 1000,
      closedAt: 2000,
      dueAt: 2000,
      outcome: 'approved',
      approvals: 1,
      quorum: 1,
    },
  ],
};
const { publishedAt, ...decided } = base;
const dismissed: ResearchReviewRound = { ...decided, first: 4, last: 6, decisionAt: 3500, outcome: 'withdrawn' };
const skewed: ResearchReviewRound = {
  ...decided,
  first: 7,
  last: 8,
  decisionAt: 900,
  outcome: 'approved',
  clockSkew: true,
  stages: [{ ...base.stages[0]!, closedAt: 900 }],
};
const pending: ResearchReviewRound = {
  first: 9,
  last: 11,
  revision: 2,
  startedAt: 4500,
  outcome: 'active',
  delegations: 1,
  reassignments: 0,
  stages: [{ id: 'panel', label: 'Panel', openedAt: 4500, dueAt: 4750, outcome: 'active', approvals: 1, quorum: 3 }],
};
const report = { docId: 'paper', rounds: [pending, skewed, dismissed, base], observedAt: 5000, more: false };
it('counts independent votes and avoids overdue claims with inconsistent clocks', () => {
  expect(reviewMetrics({ ...report, rounds: [{ ...pending, stages: [] }] })).toMatchObject({
    pendingVotes: 1,
    overdue: false,
  });
  expect(reviewMetrics({ ...report, rounds: [{ ...pending, clockSkew: true }] })).toMatchObject({
    pendingVotes: 2,
    overdue: false,
  });
});
it('verifies summary counts and timing denominators before rendering an overview', () => {
  const view: ResearchReviewOverview = {
    observedAt: 5000,
    filter: {},
    templates: [],
    fixed: true,
    moreTemplates: false,
    documents: 3,
    reviewedDocuments: 2,
    rounds: 2,
    active: 1,
    awaitingPublication: 0,
    published: 1,
    changesRequested: 0,
    withdrawn: 0,
    overdue: 1,
    pendingVotes: 2,
    delegations: 1,
    reassignments: 1,
    onTime: 1,
    deadlines: 1,
    clockSkew: 0,
    averageDecisionMs: 2000,
    averagePublicationDelayMs: 600,
    stages: [{ label: 'Proof', active: 1, overdue: 1, decisions: 1, averageDecisionMs: 2000 }],
  };
  expect(validateOverview(view)).toBe(view);
  for (const changes of [
    { documents: 1 },
    { active: 0 },
    { overdue: 0 },
    { pendingVotes: -1 },
    { onTime: 2 },
    { stages: [...view.stages, ...view.stages] },
    { averageDecisionMs: null },
  ]) {
    expect(() => validateOverview({ ...view, ...changes })).toThrow();
  }
});
it('counts quorum once, separates publication wait, and excludes clock skew and active work from averages', () => {
  expect(publishedAt).toBe(2800);
  expect(reviewMetrics(report)).toEqual({
    rounds: 4,
    decisions: 2,
    approvals: 2,
    changesRequested: 0,
    withdrawn: 1,
    published: 1,
    delegations: 1,
    reassignments: 0,
    averageDecisionMs: 1000,
    averagePublicationDelayMs: 800,
    deadlines: 2,
    onTime: 2,
    pendingVotes: 2,
    overdue: true,
  });
});
it('rejects incomplete and inconsistent pages but retains a withdrawal following approval', () => {
  const flow = { docId: 'paper', version: 11, headRevision: 2 };
  expect(validateReport(report, flow)).toBe(report);
  for (const rounds of [
    [pending, base],
    [pending, { ...skewed, clockSkew: undefined }, dismissed, base],
    [pending, skewed, { ...dismissed, decisionAt: 1200 }, base],
  ]) {
    expect(() => validateReport({ ...report, rounds }, flow)).toThrow();
  }
});
