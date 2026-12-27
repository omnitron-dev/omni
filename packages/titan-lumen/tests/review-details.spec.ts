import { expect, it, vi } from 'vitest';
import { AccessFilterService, LiveEditService, type LiveReviewDetailsRequest, type LiveWorkflowAction } from '../src/index.js';
import { admin, createAuthoringFixture, hash } from './authoring-fixture.js';
import { asUser, createLumenFixture } from './netron-fixture.js';

const author = { userId: 'author', roles: ['admin'] };
const reviewer = { userId: 'reviewer', roles: ['peer'] };
const workflow = { authorRoles: ['admin'], reviewerRoles: ['peer'], publisherRoles: ['staff', 'admin'] };
const text = 'Unexported Markdown';
const restricted = '---\naccess: internal\n---\n\nPrivate draft';

async function write(live: LiveEditService, docId: string, actions: LiveWorkflowAction[], start = 0, seed = text) {
  for (const [index, action] of actions.entries()) {
    const version = start + index;
    const actor = action === 'approve' || action === 'requestChanges' ? reviewer : author;
    expect(await live.writeLiveWorkflow({
      docId, baseHash: hash(seed), baseRevision: 0, version, action, operationId: 'op-' + version, note: 'Private message',
    }, actor, seed)).toMatchObject({ success: true });
  }
}

it('selects documents by metric while linking to the last matching action and retaining all round counts', async () => {
  const { live } = await createAuthoringFixture({ workflow });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
  try {
    await write(live, 'paper.md', ['submit', 'withdraw', 'submit', 'requestChanges']);
    clock.mockReturnValue(200);
    await write(live, 'paper.md', ['submit', 'approve', 'publish'], 4);
    await write(live, 'approved.md', ['submit', 'approve']);
    clock.mockReturnValue(300);
    await write(live, 'waiting.md', ['submit']);
    const list = async (metric?: LiveReviewDetailsRequest['metric']) =>
      (await live.getLiveReviewOverview({ details: { metric } }, admin)).details!;
    expect(await list('withdrawn')).toEqual({ total: 1, items: [{
      docId: 'paper.md', headRevision: 0, rounds: 3, active: 0, pendingVotes: 0, overdue: 0,
      withdrawn: 1, changesRequested: 1, published: 1, awaitingPublication: 0,
      latest: { revision: 0, startedAt: 100, version: 2, action: 'withdraw', outcome: 'withdrawn' },
    }] });
    expect(await list('changesRequested')).toMatchObject({ total: 1, items: [{ latest: { version: 4, action: 'requestChanges' } }] });
    expect(await list('approved')).toMatchObject({ total: 2, items: [
      { docId: 'approved.md', latest: { action: 'approve', outcome: 'approved' } },
      { docId: 'paper.md', latest: { version: 7, action: 'publish' } },
    ] });
    expect(await list('published')).toMatchObject({ total: 1, items: [{ docId: 'paper.md', rounds: 3 }] });
    expect(await list('awaitingPublication')).toMatchObject({ total: 1, items: [{ docId: 'approved.md' }] });
    expect(await list('active')).toMatchObject({ total: 1, items: [{ docId: 'waiting.md', pendingVotes: 1 }] });
    expect(await list('overdue')).toEqual({ total: 0, items: [] });
    const all = await list();
    expect(all.total).toBe(3);
    expect(JSON.stringify(all)).not.toMatch(/Unexported|Private message|author|reviewer|operationId|hash/);
  } finally { clock.mockRestore(); }
});

it('uses half-open chart buckets independently in the main and comparison periods', async () => {
  const { live } = await createAuthoringFixture({ workflow });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
  try {
    await write(live, 'same.md', ['submit', 'withdraw']);
    clock.mockReturnValue(200);
    await write(live, 'same.md', ['submit', 'withdraw'], 2);
    clock.mockReturnValue(300);
    await write(live, 'current.md', ['submit']);
    const filter = { from: 300, until: 500, boundaries: [300, 400, 500],
      compare: { from: 100, until: 300, boundaries: [100, 200, 300] }, templateId: null };
    const snapshot = await live.getLiveReviewOverview(filter, admin);
    expect(snapshot.details).toBeUndefined();
    for (const period of ['primary', 'comparison'] as const) {
      const buckets = (period === 'primary' ? snapshot.trend : snapshot.comparisonTrend)!;
      for (const [bucket, stats] of buckets.entries()) {
        const { observedAt, details, ...summary } = await live.getLiveReviewOverview({ ...filter, details: { period, bucket } }, admin);
        expect({ ...summary, observedAt }).toEqual(snapshot);
        expect(details?.total).toBe(stats.reviewedDocuments);
        expect(details?.items.reduce((n, item) => n + item.rounds, 0)).toBe(stats.rounds);
        if (period === 'comparison') expect(details?.items[0]).toMatchObject({
          docId: 'same.md', rounds: 1, latest: { version: bucket === 0 ? 2 : 4, startedAt: stats.from },
        });
      }
    }
    expect((await live.getLiveReviewOverview({ ...filter, details: { period: 'comparison' } }, admin)).details)
      .toMatchObject({ total: 1, items: [{ rounds: 2, latest: { version: 4 } }] });
    expect((await live.getLiveReviewOverview({ ...filter, templateId: 'named', details: { period: 'comparison' } }, admin))
      .details).toEqual({ total: 0, items: [] });
  } finally { clock.mockRestore(); }
});

it('uses the quorum and the original deadline on a partly approved named route', async () => {
  const reviewers = [reviewer, { userId: 'another', roles: ['peer'] }];
  const { live } = await createAuthoringFixture({ workflow: { ...workflow,
    resolveReviewers: ({ userIds, limit }) => reviewers.filter(r => !userIds || userIds.includes(r.userId)).slice(0, limit),
    templates: [{ id: 'proof', label: 'Research', stages: [
      { id: 'proof', label: 'Proof', roles: ['peer'], dueInMs: 1000, reviewers: 2, quorum: 2 },
    ] }],
  } });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const base = { docId: 'proof.md', baseHash: hash(text), baseRevision: 0 };
    const state = await live.getLiveWorkflow({ docId: base.docId }, author, text);
    expect(await live.writeLiveWorkflow({ ...base, action: 'submit', templateId: 'proof', version: 0, operationId: 'begin',
      reviewPolicy: state!.reviewPolicy, reviewerIds: reviewers.map(r => r.userId) }, author, text)).toMatchObject({ success: true });
    expect(await live.writeLiveWorkflow({ ...base, action: 'approve', version: 1, operationId: 'one' }, reviewer))
      .toMatchObject({ success: true });
    const query = { templateId: 'proof', details: { metric: 'overdue' as const } };
    clock.mockReturnValue(2000);
    expect((await live.getLiveReviewOverview(query, admin)).details?.total).toBe(0);
    clock.mockReturnValue(2001);
    expect(await live.getLiveReviewOverview(query, admin)).toMatchObject({
      overdue: 1, pendingVotes: 1, details: { total: 1, items: [{ overdue: 1, pendingVotes: 1,
        latest: { version: 2, action: 'approve', outcome: 'active', templateLabel: 'Research' } }] },
    });
  } finally { clock.mockRestore(); }
});

it('pages only visible documents through Netron and excludes hidden historical sources before counting', async () => {
  const { live, options, manager } = await createAuthoringFixture({ workflow });
  const accessFilter = { grants: { staff: [] } };
  const service = await asUser(createLumenFixture({}, { accessFilter }, live), 'editor');
  const strict = await asUser(createLumenFixture({}, {}, new LiveEditService(options, manager,
    new AccessFilterService(accessFilter))), 'editor');
  for (const [docId, seed, patch] of [
    ['00.md', restricted, text], ['01.md', text, restricted], ['a.md', text, 'visible'], ['b.md', text, 'visible'],
  ] as const) {
    await write(live, docId, ['submit', 'withdraw'], 0, seed);
    expect(await live.applyEdit({ docId, baseHash: hash(seed), baseRevision: 0, patch, mode: 'replace' }, author))
      .toMatchObject({ success: true });
  }
  const first = await service.getLiveReviewOverview({ details: { limit: 1 } });
  expect(first.details).toMatchObject({ total: 2, items: [{ docId: 'a.md', headRevision: 1, latest: { revision: 0 } }] });
  const after = first.details!.next!;
  expect(after).toMatch(/^1\.1\.[0-9a-f]{64}$/);
  expect((await strict.getLiveReviewOverview({ details: { limit: 1 } })).details).toEqual(first.details);
  await write(live, 'new-secret.md', ['submit'], 0, restricted);
  expect(await live.applyEdit({ docId: 'b.md', baseHash: hash('visible'), baseRevision: 1, patch: 'autosave', mode: 'replace' },
    author)).toMatchObject({ success: true });
  expect((await service.getLiveReviewOverview({ details: { after } })).details)
    .toMatchObject({ items: [{ docId: 'b.md', headRevision: 2 }] });
  expect(await live.applyEdit({ docId: 'b.md', baseHash: hash('autosave'), baseRevision: 2, patch: restricted, mode: 'replace' },
    author)).toMatchObject({ success: true });
  await expect(service.getLiveReviewOverview({ details: { after } })).rejects.toMatchObject({ code: 409 });
  expect((await service.getLiveReviewOverview({ details: {} })).details?.total).toBe(1);
  await expect(live.getLiveReviewOverview({ details: {} }, reviewer)).rejects.toMatchObject({ code: 403 });
});

it('binds the cursor to the principal, selected list and query, and changes it after a review decision', async () => {
  const { live, manager, options } = await createAuthoringFixture({ workflow });
  for (const path of ['a.md', 'b.md', 'c.md']) await write(live, path, ['submit']);
  const request = { details: { limit: 1 } };
  const reading = live.getLiveReviewOverview(request, admin);
  request.details.limit = 3;
  const first = (await reading).details!;
  expect(first.items).toHaveLength(1);
  const after = first.next!;
  const again = new LiveEditService(options, manager);
  expect((await again.getLiveReviewOverview({ details: { after } }, admin)).details?.items.map(r => r.docId))
    .toEqual(['b.md', 'c.md']);
  const next = { details: { after } };
  await expect(live.getLiveReviewOverview(next, author)).rejects.toMatchObject({ code: 409 });
  for (const stale of [{ details: { after, metric: 'active' as const } }, { from: 0, details: { after } },
    { details: { after: after.replace('1.1.', '1.2.') } }])
    await expect(live.getLiveReviewOverview(stale, admin)).rejects.toMatchObject({ code: 409 });
  await write(live, 'c.md', ['withdraw'], 1);
  await expect(live.getLiveReviewOverview(next, admin)).rejects.toMatchObject({ code: 409 });
});

it('carries a single document across the SQL event page and a cursor across the document batch', async () => {
  const { live } = await createAuthoringFixture({ workflow });
  const paths = Array.from({ length: 65 }, (_, index) => String(index).padStart(2, '0') + '.md');
  for (let round = 0; round < 64; round++) await write(live, paths[0]!, ['submit', 'withdraw'], round * 2);
  await write(live, paths[0]!, ['submit'], 128);
  for (const path of paths.slice(1)) await write(live, path, ['submit']);
  const first = (await live.getLiveReviewOverview({ details: {} }, admin)).details!;
  expect(first.total).toBe(65);
  expect(first.items).toHaveLength(20);
  expect(first.items[0]).toMatchObject({ docId: paths[0], rounds: 65, active: 1, withdrawn: 64, latest: { version: 129 } });
  const last = (await live.getLiveReviewOverview({ details: { limit: 50, after: first.next } }, admin)).details!;
  expect([...first.items, ...last.items].map(row => row.docId)).toEqual(paths);
  expect(last.next).toBeUndefined();
});

it('rejects invalid intervals, unrecognized keys and malformed cursors before storage access', async () => {
  const live = new LiveEditService({ corpusId: 'details', workflow });
  for (const details of [null, 1, [], new Date(), Object.create({ metric: 'active' }), { author: 'other' },
    { period: 'comparison' }, { period: false }, { bucket: 0 }, { bucket: -1 }, { metric: 'toString' }, { metric: null },
    { limit: 0 }, { limit: 1.1 }, { limit: '2' }, { limit: 51 }, { after: 0 }, { after: '' }, { after: 'a.md' },
    { after: '1.0.' + 'a'.repeat(64) }, { after: '1.9007199254740992.' + '0'.repeat(64) }])
    await expect(live.getLiveReviewOverview({ details: details as never }, admin)).rejects.toMatchObject({ code: 400 });
  for (const bucket of [1, 0.5, -1])
    await expect(live.getLiveReviewOverview({ boundaries: [0, 1], details: { bucket } }, admin))
      .rejects.toMatchObject({ code: 400 });
});
