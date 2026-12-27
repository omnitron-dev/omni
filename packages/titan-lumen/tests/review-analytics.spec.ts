import { expect, it, vi } from 'vitest';
import type { LiveEditActor, LiveWorkflowWrite, LumenAuthoringDatabase } from '../src/index.js';
import { createAuthoringFixture, hash } from './authoring-fixture.js';

const docId = 'review.md',
  key = { docId };
const source = 'Some text for review';
const author = { userId: 'private-editor', roles: ['editor'] };
const peer = (userId: string) => ({ userId, roles: ['peer'] });
const one = peer('scientist-one'),
  two = peer('scientist-two'),
  three = peer('scientist-three'),
  copy = peer('proofreader');
async function fixture() {
  const { live, manager } = await createAuthoringFixture({
    workflow: {
      authorRoles: ['editor'],
      reviewerRoles: ['peer'],
      publisherRoles: ['editor'],
      allowDelegation: true,
      resolveReviewers: ({ userIds }) => [one, two, three, copy].filter((a) => !userIds || userIds.includes(a.userId)),
      templates: [
        {
          id: 'journal',
          label: 'Journal',
          stages: [
            { id: 'peer', label: 'Review', roles: ['peer'], reviewers: 2, dueInMs: 30000 },
            { id: 'edit', label: 'Proofreading', roles: ['peer'], dueInMs: 10000 },
          ],
          branch: {
            when: { metric: 'sourceLength', atLeast: 1 },
            otherwise: [{ id: 'short', label: 'Short', roles: ['peer'] }],
          },
        },
      ],
    },
  });
  const flow = (await live.getLiveWorkflow(key, author, source))!;
  let version = 0;
  async function write(
    action: LiveWorkflowWrite['action'],
    actor: LiveEditActor = author,
    extra: Partial<LiveWorkflowWrite> = {}
  ) {
    const result = await live.writeLiveWorkflow(
      {
        ...key,
        action,
        operationId: 'action-' + version,
        version,
        baseRevision: flow.headRevision,
        baseHash: flow.headHash,
        note: 'private-note',
        ...(action === 'submit' && {
          templateId: 'journal',
          reviewPolicy: flow.reviewPolicy,
          reviewerIds: [one.userId, two.userId, copy.userId],
        }),
        ...extra,
      },
      actor,
      source
    );
    expect(result).toMatchObject({ success: true, version: ++version });
  }
  return { live, manager, write };
}

it('measures stage boundaries once despite delegation, parallel votes and the wait to publish', async () => {
  const { live, write } = await fixture();
  await write('submit');
  await write('delegate', one, { stageId: 'peer', reviewerId: three.userId });
  await write('approve', two);
  const pending = await live.getLiveReviewAnalytics(key, author);
  expect(pending.rounds).toMatchObject([
    { first: 1, last: 3, outcome: 'active', delegations: 1, stages: [{ outcome: 'active', approvals: 1, quorum: 2 }] },
  ]);
  await write('approve', three);
  await write('approve', copy);
  await write('publish');
  const report = await live.getLiveReviewAnalytics(key, author);
  const [published, final, second, , , start] = (await live.listLiveWorkflow(key, author)).events;
  expect(report.rounds).toEqual([
    {
      first: 1,
      last: 6,
      revision: 0,
      startedAt: start!.createdAt,
      decisionAt: final!.createdAt,
      publishedAt: published!.createdAt,
      branch: { when: { metric: 'sourceLength', atLeast: 1 }, actual: source.length, selected: 'primary' },
      templateLabel: 'Journal',
      outcome: 'published',
      delegations: 1,
      reassignments: 0,
      stages: [
        {
          id: 'peer',
          label: 'Review',
          approvals: 2,
          quorum: 2,
          outcome: 'approved',
          openedAt: start!.createdAt,
          dueAt: start!.createdAt + 30000,
          closedAt: second!.createdAt,
        },
        {
          id: 'edit',
          label: 'Proofreading',
          approvals: 1,
          quorum: 1,
          outcome: 'approved',
          openedAt: second!.createdAt,
          dueAt: second!.createdAt + 10000,
          closedAt: final!.createdAt,
        },
      ],
    },
  ]);
  expect(JSON.stringify(report)).not.toMatch(/private-|scientist-|proofreader|userId|note|hash/);
  await expect(live.getLiveReviewAnalytics(key, { userId: 'reader', roles: ['reader'] })).rejects.toThrow();
});

it('pages whole rounds across repeated submissions of one revision and rejects an interior cursor', async () => {
  const { live, write } = await fixture();
  for (let n = 0; n < 11; n++) {
    await write('submit');
    if (n === 0) await write('requestChanges', one);
    else await write('withdraw');
  }
  const report = await live.getLiveReviewAnalytics(key, author);
  expect(report.rounds).toHaveLength(10);
  expect(report.more).toBe(true);
  expect(
    report.rounds.every(
      (r) => r.outcome === 'withdrawn' && r.stages.length === 1 && r.stages[0]!.outcome === 'withdrawn'
    )
  ).toBe(true);
  const beforeVersion = report.rounds.at(-1)!.first;
  expect(beforeVersion).toBe(3);
  expect(await live.getLiveReviewAnalytics({ ...key, beforeVersion }, author)).toMatchObject({
    rounds: [{ first: 1, last: 2, outcome: 'changesRequested', stages: [{ outcome: 'changesRequested' }] }],
    more: false,
  });
  await expect(live.getLiveReviewAnalytics({ ...key, beforeVersion: 2 }, author)).rejects.toMatchObject({ code: 400 });
});

it('retains a completed stage when the approved revision is withdrawn and flags a backwards clock', async () => {
  const { live, write } = await fixture();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
  try {
    await write('submit');
    clock.mockReturnValue(9_900);
    await write('approve', one);
    await write('approve', two);
    clock.mockReturnValue(12_000);
    await write('approve', copy);
    clock.mockReturnValue(15_000);
    await write('withdraw');
    expect((await live.getLiveReviewAnalytics(key, author)).rounds).toMatchObject([
      {
        clockSkew: true,
        outcome: 'withdrawn',
        decisionAt: 15_000,
        stages: [
          { outcome: 'approved', closedAt: 9_900 },
          { outcome: 'approved', closedAt: 12_000 },
        ],
      },
    ]);
  } finally {
    clock.mockRestore();
  }
});

it('authorizes exactly the displayed rounds without leaking the hidden revision on the next page', async () => {
  const secret = '---\naccess: internal\n---\nRestricted';
  const owner = { userId: 'editor', roles: ['staff'] };
  const { live } = await createAuthoringFixture({
    workflow: {
      authorRoles: ['staff'],
      reviewerRoles: ['peer'],
      publisherRoles: ['staff'],
    },
  });
  let version = 0;
  const round = async (baseRevision: number, content: string) => {
    for (const action of ['submit', 'withdraw'] as const) {
      const result = await live.writeLiveWorkflow(
        { docId, baseRevision, baseHash: hash(content), action, version, operationId: 'op-' + version },
        owner,
        content
      );
      expect(result).toMatchObject({ success: true, version: ++version });
    }
  };
  await round(0, secret);
  expect(
    await live.applyEdit({ docId, baseRevision: 0, baseHash: hash(secret), mode: 'replace', patch: source }, owner)
  ).toMatchObject({ success: true });
  for (let i = 0; i < 10; i++) await round(1, source);
  const first = await live.getLiveReviewAnalytics(key, one);
  expect(first.rounds).toHaveLength(10);
  expect(first.more).toBe(true);
  await expect(
    live.getLiveReviewAnalytics({ ...key, beforeVersion: first.rounds.at(-1)!.first }, one)
  ).rejects.toMatchObject({ code: 404 });
  expect((await live.getLiveReviewAnalytics({ ...key, beforeVersion: 3 }, owner)).rounds).toHaveLength(1);
});

it('refuses to measure unverified events and rejects extra filters', async () => {
  const { live, write, manager } = await fixture();
  expect((await live.getLiveReviewAnalytics(key, author, source)).rounds).toEqual([]);
  await write('submit');
  await expect(live.getLiveReviewAnalytics({ ...key, ...{ limit: 1 } }, author)).rejects.toMatchObject({ code: 400 });
  const db = await manager.getConnection<LumenAuthoringDatabase>();
  await db.updateTable('lumen_workflow_events').set({ note: 'changed' }).where('path', '=', docId).execute();
  await expect(live.getLiveReviewAnalytics(key, author)).rejects.toThrow(/integrity/);
});
