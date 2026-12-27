import { expect, it, vi } from 'vitest';
import { admin, createAuthoringFixture, hash } from './authoring-fixture.js';
import { LiveEditService, type LumenAuthoringDatabase } from '../src/index.js';

const peer = { userId: 'colleague', roles: ['peer'] };
const editor = { userId: 'staff-editor', roles: ['staff'] };
const publisher = { userId: 'publisher', roles: ['press'] };
const workflow = { authorRoles: ['admin', 'staff'], reviewerRoles: ['peer'], publisherRoles: ['admin', 'press', 'staff'] };
const source = 'Paper';
const secret = '---\naccess: internal\n---\nReviewer only';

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
      active: 1, awaitingPublication: 1, published: 1, changesRequested: 1, withdrawn: 0,
      delegations: 0, reassignments: 0, deadlines: 3, onTime: 2, clockSkew: 0,
      averageDecisionMs: 30000, averagePublicationDelayMs: 2000,
      stages: [{ label: 'Scientific review', decisions: 3, averageDecisionMs: 30000, active: 1, overdue: 1 }],
    });
    expect((await live.getLiveWorkflow({ docId: docs[0]! }, peer))!.reviewTools?.overview).toBeUndefined();
    await expect(live.getLiveReviewOverview({}, peer)).rejects.toMatchObject({ code: 403 });
    await expect(live.getLiveReviewOverview({ roles: ['admin'] } as never, publisher)).rejects.toMatchObject({ code: 400 });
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
  expect(await live.getLiveReviewOverview({}, publisher)).toMatchObject({
    documents: count, reviewedDocuments: count, active: 1, pendingVotes: 1, withdrawn: 128, rounds: 129,
  });
}, 20_000);
