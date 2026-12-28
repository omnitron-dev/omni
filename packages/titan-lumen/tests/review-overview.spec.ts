import { expect, it, vi } from 'vitest';
import { admin, createAuthoringFixture, hash } from './authoring-fixture.js';
import { AccessFilterService, LiveEditService, type LumenAuthoringDatabase } from '../src/index.js';

const peer = { userId: 'colleague', roles: ['peer'] };
const editor = { userId: 'staff-editor', roles: ['staff'] };
const publisher = { userId: 'publisher', roles: ['press'] };
const workflow = { authorRoles: ['admin', 'staff'], reviewerRoles: ['peer'], publisherRoles: ['admin', 'press', 'staff'] };
const source = 'Paper';
const secret = '---\naccess: internal\n---\nReviewer only';

async function namedFixture() {
  const { live, options, manager } = await createAuthoringFixture({ workflow });
  const reviewer = { ...peer, roles: ['peer', 'admin'] };
  async function submit(docId: string, id: string, label: string, initial = source, dueInMs = 3000) {
    const writer = new LiveEditService({ ...options, workflow: {
      ...workflow, resolveReviewers: () => [reviewer],
      templates: [{ id, label, stages: [{ id: 'proof', label: 'Proof', roles: ['peer'], dueInMs }] }],
    } }, manager);
    const base = { docId, baseHash: hash(initial), baseRevision: 0 };
    const { reviewPolicy } = (await writer.getLiveWorkflow({ docId }, editor, initial))!;
    expect(await writer.writeLiveWorkflow({ ...base, version: 0, operationId: 'open', action: 'submit',
      templateId: id, reviewPolicy, reviewerIds: [reviewer.userId] }, editor, initial)).toMatchObject({ success: true });
    return { writer, base };
  }
  return { live, submit };
}

it('aggregates by authorized round and separates wait, quorum and overdue times', async () => {
  const { live } = await createAuthoringFixture({ workflow: {
    ...workflow, stages: [{ id: 'read', label: 'Scientific review', roles: ['peer'], dueInMs: 60_000 }],
    resolveReviewers: () => [peer],
  } });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const docs = ['waiting.md', 'published.md', 'decided.md', 'rework.md'];
    for (const docId of docs) {
      clock.mockReturnValue(1000);
      const base = { docId, baseHash: hash(source), baseRevision: 0 };
      const state = (await live.getLiveWorkflow({ docId }, admin, source))!;
      expect(state.reviewTools?.overview).toBe(true);
      expect(await live.writeLiveWorkflow({ ...base, version: 0, operationId: 'start', action: 'submit',
        reviewPolicy: state.reviewPolicy, reviewerIds: [peer.userId] }, admin, source)).toMatchObject({ success: true });
      if (docId === docs[0]) continue;
      clock.mockReturnValue(docId === docs[3] ? 81000 : 6000);
      expect(await live.writeLiveWorkflow({ ...base, version: 1, operationId: 'answer', note: 'A private note',
        action: docId === docs[3] ? 'requestChanges' : 'approve' }, peer)).toMatchObject({ success: true });
      if (docId !== docs[1]) continue;
      clock.mockReturnValue(8000);
      expect(await live.writeLiveWorkflow({ ...base, version: 2, operationId: 'release', action: 'publish' }, publisher))
        .toMatchObject({ success: true });
    }
    const report = await live.getLiveReviewOverview({}, publisher);
    expect(report).toEqual({
      observedAt: 81000, documents: 4, reviewedDocuments: 4, rounds: 4, overdue: 1, pendingVotes: 1,
      filter: {}, templates: [], fixed: true, moreTemplates: false,
      active: 1, awaitingPublication: 1, published: 1, changesRequested: 1, withdrawn: 0,
      delegations: 0, reassignments: 0, deadlines: 3, onTime: 2, clockSkew: 0,
      averageDecisionMs: 30000, averagePublicationDelayMs: 2000,
      stages: [{ label: 'Scientific review', decisions: 3, averageDecisionMs: 30000, active: 1, overdue: 1 }],
    });
    const filter = { from: 1000, until: 1001, templateId: null };
    const request = { ...filter };
    const pending = live.getLiveReviewOverview(request, publisher);
    request.from = 0;
    expect(await pending).toEqual({ ...report, filter });
    const periods = { boundaries: [0, 1000, 1001, 81000], compare: { from: 999, until: 1001, boundaries: [999, 1001] } };
    const mutable = structuredClone(periods);
    const timeline = live.getLiveReviewOverview(mutable, publisher);
    mutable.boundaries.pop();
    mutable.compare.until = 1000;
    mutable.compare.boundaries[1] = 1000;
    const measurements = { rounds: 4, reviewedDocuments: 4, active: 1, pendingVotes: 1, awaitingPublication: 1,
      changesRequested: 1, published: 1, withdrawn: 0, averageDecisionMs: 30000, averagePublicationDelayMs: 2000,
      overdue: 1, deadlines: 3, onTime: 2, delegations: 0, reassignments: 0, clockSkew: 0 };
    const empty = { rounds: 0, reviewedDocuments: 0, averageDecisionMs: null, averagePublicationDelayMs: null };
    const tracked = await timeline;
    expect(tracked).toMatchObject({ filter: periods, comparison: measurements,
      trend: [{ ...empty, from: 0, until: 1000 }, { ...measurements, from: 1000, until: 1001 },
        { ...empty, from: 1001, until: 81000 }],
    });
    expect(tracked.comparisonTrend).toEqual([{ from: 999, until: 1001, ...measurements }]);
    for (const outside of [{ until: 1000 }, { from: 1001 }]) {
      expect(await live.getLiveReviewOverview(outside, publisher)).toMatchObject({
        filter: outside, documents: 4, rounds: 0, reviewedDocuments: 0, stages: [], averageDecisionMs: null,
        averagePublicationDelayMs: null, fixed: true, deadlines: 0, onTime: 0, pendingVotes: 0,
      });
    }
    expect((await live.getLiveWorkflow({ docId: docs[0]! }, peer))!.reviewTools?.overview).toBeUndefined();
    await expect(live.getLiveReviewOverview({}, peer)).rejects.toMatchObject({ code: 403 });
    await expect(live.getLiveReviewOverview({ roles: ['admin'] } as never, publisher)).rejects.toMatchObject({ code: 400 });
  } finally { clock.mockRestore(); }
});

it('keeps all-time totals independent of a partial local calendar and splits one document across intervals', async () => {
  const { live } = await createAuthoringFixture({ workflow });
  const hour = 3_600_000, start = Date.UTC(2026, 2, 7, 5);
  const change = start + 24 * hour, end = change + 23 * hour;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  try {
    const base = { docId: 'several.md', baseHash: hash(source), baseRevision: 0 };
    for (const [index, at] of [start - 1, start, start + 1, change, end].entries()) {
      clock.mockReturnValue(at);
      const version = 2 * index;
      expect(await live.writeLiveWorkflow({ ...base, version, operationId: 'open-' + version, action: 'submit' }, editor, source))
        .toMatchObject({ success: true });
      if (at !== end) expect(await live.writeLiveWorkflow({ ...base, version: version + 1, operationId: 'stop-' + version,
        action: 'withdraw' }, editor)).toMatchObject({ success: true });
    }
    const report = await live.getLiveReviewOverview({ boundaries: [start, change, end],
      compare: { from: end, until: end + 1, boundaries: [end, end + 1] } }, publisher);
    expect(report).toMatchObject({
      rounds: 5, reviewedDocuments: 1, withdrawn: 4, active: 1, pendingVotes: 1,
      trend: [{ from: start, until: change, rounds: 2, reviewedDocuments: 1, withdrawn: 2 },
        { from: change, until: end, rounds: 1, reviewedDocuments: 1, active: 0 }],
      comparison: { rounds: 1, reviewedDocuments: 1, pendingVotes: 1, active: 1, withdrawn: 0 },
      comparisonTrend: [{ from: end, until: end + 1, reviewedDocuments: 1, rounds: 1, active: 1 }],
    });
    expect(await live.getLiveReviewOverview({ from: end, until: end + 1,
      compare: { from: start, until: end } }, publisher)).toMatchObject({
      rounds: 1, reviewedDocuments: 1, active: 1, withdrawn: 0,
      comparison: { rounds: 3, reviewedDocuments: 1, withdrawn: 3, active: 0 },
    });
  } finally { clock.mockRestore(); }
});

it('excludes reversed clocks from durations and deadline comparisons in each matching period and bucket', async () => {
  const { live } = await createAuthoringFixture({ workflow: { ...workflow,
    stages: [{ id: 'read', label: 'Read', roles: ['peer'], dueInMs: 500 }], resolveReviewers: () => [peer] } });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(2000);
  try {
    const base = { docId: 'skew.md', baseHash: hash(source), baseRevision: 0 };
    const { reviewPolicy } = (await live.getLiveWorkflow({ docId: base.docId }, editor, source))!;
    expect(await live.writeLiveWorkflow({ ...base, version: 0, action: 'submit', operationId: 'open',
      reviewPolicy, reviewerIds: [peer.userId] }, editor, source)).toMatchObject({ success: true });
    clock.mockReturnValue(1999);
    expect(await live.writeLiveWorkflow({ ...base, version: 1, action: 'approve', operationId: 'confirm' }, peer))
      .toMatchObject({ success: true });
    const result = await live.getLiveReviewOverview({ boundaries: [2000, 2001],
      compare: { from: 2000, until: 2001, boundaries: [2000, 2001] } }, publisher);
    for (const point of [result, result.trend![0], result.comparison, result.comparisonTrend![0]]) {
      expect(point).toMatchObject({ awaitingPublication: 1, clockSkew: 1, deadlines: 0, onTime: 0,
        averageDecisionMs: null, averagePublicationDelayMs: null });
    }
  } finally { clock.mockRestore(); }
});

it('validates bounded date series independently, including missing edges and calendar overflows', async () => {
  const { live } = await createAuthoringFixture({ workflow });
  const boundaries = Array.from({ length: 367 }, (_, i) => i);
  expect((await live.getLiveReviewOverview({ boundaries }, publisher)).trend).toHaveLength(366);
  const bad = [null, [], [1], '1,2', [0, 0], [2, 1], [1, 2.5], [1, NaN], Array(3),
    [0, 8640000000000001], [...boundaries, 367]];
  for (const request of [
    ...bad.map(times => ({ boundaries: times })), { from: 1, boundaries: [0, 1] }, { until: 5, boundaries: [4, 6] },
    ...[null, [], {}, { from: 1 }, { until: 1 }, { from: 1, until: 1 }, { from: -1, until: 1 },
      { from: 0, until: 1, templateId: 'other' }, { from: 1, until: 4, boundaries: [0, 1] },
      { from: 0, until: 4, boundaries: [0, 4, 3] }].map(compare => ({ compare })),
  ]) {
    await expect(live.getLiveReviewOverview(request as never, publisher)).rejects.toMatchObject({ code: 400 });
  }
});

it('validates both period bounds and route identifiers without accepting caller identity or arbitrary keys', async () => {
  const { live } = await createAuthoringFixture({ workflow });
  for (const request of [null, [], new Date(), { docId: 'a.md' }, { signal: {} }, { from: 1, until: 1 }, { from: 2, until: 1 },
    { until: 8640000000000001 }, { from: -1 }, { from: NaN }, { until: 1.5 }, { until: '100' },
    { templateId: false }, { templateId: '@bad' }, { templateId: 'x'.repeat(129) }, { templateId: '' }]) {
    await expect(live.getLiveReviewOverview(request as never, publisher)).rejects.toMatchObject({ code: 400 });
  }
});

it.each(['shutdown', 'view'])('stops historical projections on %s without serving a partial report', async kind => {
  const { live, submit } = await namedFixture();
  for (const path of ['first.md', 'second.md']) {
    const { writer, base } = await submit(path, 'history', 'Review');
    expect(await writer.writeLiveWorkflow({ ...base, version: 1, operationId: 'close', action: 'withdraw' }, editor))
      .toMatchObject({ success: true });
    expect(await writer.applyEdit({ ...base, mode: 'replace', patch: 'New' }, editor)).toMatchObject({ success: true });
  }
  const host = new AccessFilterService(), controller = new AbortController();
  const visible = vi.fn(), deadline = vi.fn();
  let historical = 0;
  vi.spyOn(host, 'canReadEntireDocument').mockImplementation(content => {
    if (content === source) {
      historical++;
      if (kind === 'shutdown') void live.onDestroy();
      else controller.abort();
    }
    return true;
  });
  await expect(live.getLiveReviewOverview({}, publisher, host, visible, deadline, controller.signal))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(historical).toBe(1);
  expect(visible).not.toHaveBeenCalled();
  expect(deadline).not.toHaveBeenCalled();
  if (kind === 'view') expect(await live.getLiveReviewOverview({}, publisher)).toMatchObject({ documents: 2, withdrawn: 2 });
});

it('distinguishes a retired route named fixed from an independent round and hides inaccessible historical choices', async () => {
  const { live, submit } = await namedFixture();
  for (const [id, initial, updated] of [['history', secret, source], ['current', source, secret]] as const) {
    const { writer, base } = await submit(id + '.md', id, 'Private ' + id, initial);
    expect(await writer.writeLiveWorkflow({ ...base, version: 1, operationId: 'close', action: 'withdraw' }, editor))
      .toMatchObject({ success: true });
    expect(await writer.applyEdit({ ...base, mode: 'replace', patch: updated }, editor)).toMatchObject({ success: true });
  }
  await submit('old.md', 'fixed', 'Former route');
  expect(await live.writeLiveWorkflow({ docId: 'other.md', baseRevision: 0, baseHash: hash(source),
    version: 0, operationId: 'open', action: 'submit' }, editor, source)).toMatchObject({ success: true });
  const view = await live.getLiveReviewOverview({}, publisher);
  expect(view).toMatchObject({ documents: 3, reviewedDocuments: 2, rounds: 2, pendingVotes: 2, fixed: true,
    templates: [{ id: 'fixed', label: 'Former route' }], moreTemplates: false });
  expect((await live.getLiveReviewOverview({}, editor)).templates.map(t => t.id)).toEqual(['current', 'fixed', 'history']);
  expect(await live.getLiveReviewOverview({ templateId: 'fixed' }, publisher)).toMatchObject({
    rounds: 1, stages: [{ label: 'Proof' }], fixed: true,
  });
  expect(await live.getLiveReviewOverview({ templateId: null }, publisher)).toMatchObject({
    rounds: 1, stages: [], fixed: true, templates: view.templates,
  });
  for (const templateId of ['current', 'history', 'unknown']) {
    expect(await live.getLiveReviewOverview({ templateId }, publisher)).toMatchObject({
      filter: { templateId }, templates: view.templates, fixed: true, rounds: 0, reviewedDocuments: 0, documents: 3,
    });
    const until = Date.now() + 60_000;
    const hidden = await live.getLiveReviewOverview({ templateId, boundaries: [0, until],
      compare: { from: 0, until, boundaries: [0, until] } }, publisher);
    expect(hidden).toMatchObject({ rounds: 0, reviewedDocuments: 0, templates: view.templates,
      comparison: { rounds: 0, reviewedDocuments: 0 }, trend: [{ rounds: 0 }], comparisonTrend: [{ rounds: 0 }] });
  }
});

it('reports one nearest matching deadline while retaining all visible heads for change detection', async () => {
  const { live, submit } = await namedFixture();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    await submit('early.md', 'excluded', 'Early', source, 1000);
    await submit('late.md', 'active', 'Selected', source, 5000);
    await submit('next.md', 'active', 'Selected', source, 3000);
    await submit('internal.md', 'active', 'Secret', secret, 1500);
    const visible = vi.fn(), deadline = vi.fn();
    const report = () => live.getLiveReviewOverview({ templateId: 'active' }, publisher, undefined, visible, deadline);
    expect(await report()).toMatchObject({ active: 2, overdue: 0 });
    expect(visible).toHaveBeenCalledTimes(3);
    for (const path of ['early.md', 'late.md', 'next.md']) expect(visible).toHaveBeenCalledWith(hash(path), path, 0, 1);
    const compareDeadline = vi.fn();
    const older = () => live.getLiveReviewOverview({ templateId: 'active', from: 1001,
      compare: { from: 0, until: 1001, boundaries: [0, 1001] } }, publisher, undefined, undefined, compareDeadline);
    expect(await older()).toMatchObject({ active: 0, stages: [], comparison: { active: 2, overdue: 0 } });
    expect(compareDeadline).toHaveBeenCalledExactlyOnceWith(4000);
    clock.mockReturnValue(4000);
    expect(await report()).toMatchObject({ overdue: 0 });
    clock.mockReturnValue(4001);
    expect(await report()).toMatchObject({ overdue: 1 });
    expect(await older()).toMatchObject({ overdue: 0, comparison: { overdue: 1 }, comparisonTrend: [{ overdue: 1 }] });
    expect(compareDeadline).toHaveBeenLastCalledWith(6000);
    clock.mockReturnValue(6001);
    expect(await report()).toMatchObject({ overdue: 2 });
    expect(deadline.mock.calls).toEqual([[4000], [4000], [6000]]);
  } finally { clock.mockRestore(); }
});

it('bounds the visible catalogue, keeps the latest label per id and includes the selected tail route', async () => {
  const { live, submit } = await namedFixture();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    for (let i = 0; i < 50; i++) {
      const id = 'route-' + String(i).padStart(2, '0');
      await submit(id + '.md', id, id);
    }
    await submit('private.md', 'private', 'Private', secret);
    expect((await live.getLiveReviewOverview({}, publisher)).moreTemplates).toBe(false);
    await submit('tail.md', 'tail', 'Retired');
    clock.mockReturnValue(2000);
    await submit('new.md', 'route-00', 'New label');
    const all = await live.getLiveReviewOverview({}, publisher);
    expect(all.templates).toHaveLength(50);
    expect(all.moreTemplates).toBe(true);
    expect(all.templates[0]).toEqual({ id: 'route-00', label: 'New label' });
    expect(all.templates.at(-1)?.id).toBe('route-49');
    const selection = await live.getLiveReviewOverview({ templateId: 'tail' }, publisher);
    expect(selection).toMatchObject({ moreTemplates: true, fixed: false, rounds: 1, documents: 52 });
    expect(selection.templates).toHaveLength(50);
    expect(selection.templates.at(-1)).toEqual({ id: 'tail', label: 'Retired' });
  } finally { clock.mockRestore(); }
});

it('requires access to the current document and each reviewed source, even when they differ', async () => {
  const { live, manager } = await createAuthoringFixture({ workflow });
  for (const [docId, initial, updated] of [
    ['past.md', secret, source], ['hidden.md', source, secret], ['open.md', source, 'New draft'],
  ] as const) {
    const base = { docId, baseHash: hash(initial), baseRevision: 0 };
    for (const [version, action] of (['submit', 'withdraw'] as const).entries()) {
      expect(await live.writeLiveWorkflow({ ...base, version, operationId: action, action }, editor, initial))
        .toMatchObject({ success: true });
    }
    expect(await live.applyEdit({ ...base, mode: 'replace', patch: updated }, editor)).toMatchObject({ success: true });
  }
  expect(await live.getLiveReviewOverview({}, publisher)).toMatchObject({ documents: 2, reviewedDocuments: 1, rounds: 1 });
  expect(await live.getLiveReviewOverview({}, editor)).toMatchObject({ documents: 3, reviewedDocuments: 3, rounds: 3 });
  const other = new LiveEditService({ corpusId: 'other', workflow }, manager);
  expect(await other.getLiveReviewOverview({}, editor)).toMatchObject({ documents: 0, rounds: 0, averageDecisionMs: null });
  const db = await manager.getConnection<LumenAuthoringDatabase>();
  await db.updateTable('lumen_workflow_events').set({ note: 'changed' }).where('path', '=', 'open.md').where('version', '=', 1).execute();
  await expect(live.getLiveReviewOverview({}, editor)).rejects.toThrow(/integrity/);
  await expect(live.getLiveReviewOverview({ until: 1, templateId: 'none' }, editor)).rejects.toThrow(/integrity/);
});

it('rejects a missing terminal decision after the document advances', async () => {
  const { live, manager } = await createAuthoringFixture({workflow});
  const base = { docId:'unfinished.md', baseRevision:0, baseHash:hash(source) };
  for(const [version, action] of (['submit','withdraw'] as const).entries())
    expect(await live.writeLiveWorkflow({...base, version, action, operationId:action},admin,source)).toMatchObject({success:true});
  expect(await live.applyEdit({...base,mode:'replace',patch:'updated'},admin)).toMatchObject({success:true});
  const db = await manager.getConnection<LumenAuthoringDatabase>();
  await db.deleteFrom('lumen_workflow_events').where('version','=',2).execute();
  await expect(live.getLiveReviewOverview({},publisher)).rejects.toThrow(/disagree/);
  await expect(live.getLiveReviewAnalytics({docId:base.docId},publisher)).rejects.toThrow(/disagree/);
});

it('carries a split round across event pages and advances past a full document batch', async () => {
  const { live } = await createAuthoringFixture({ workflow });
  const count = 65;
  for (let i = 0; i < count; i++) {
    const base = { docId: 'doc-' + i + '.md', baseRevision: 0, baseHash: hash(source) };
    const actions = i === 0 ? ['submit'] as const : ['submit','withdraw','submit','withdraw'] as const;
    for (const [version, action] of actions.entries()) {
      expect(await live.writeLiveWorkflow({ ...base, version, operationId: 'review-' + version, action }, admin, source))
        .toMatchObject({ success: true });
    }
  }
  const host = new AccessFilterService(), grant = vi.spyOn(host, 'canReadEntireDocument');
  const until = Date.now() + 60_000;
  expect(await live.getLiveReviewOverview({ templateId: null, from: 0, boundaries: [0, until],
    compare: { from: 0, until, boundaries: [0, until] }, details: { period: 'comparison', bucket: 0 } },
    publisher, host)).toMatchObject({
    documents: count, reviewedDocuments: count, active: 1, pendingVotes: 1, withdrawn: 128, rounds: 129,
    trend: [{ rounds: 129, reviewedDocuments: count }], comparison: { reviewedDocuments: count },
    comparisonTrend: [{ rounds: 129, reviewedDocuments: count }], details: { total: count },
  });
  expect(grant).toHaveBeenCalledTimes(count);
}, 20_000);
