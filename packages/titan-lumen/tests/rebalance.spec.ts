import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LiveEditService, lumenRebalanceMigration, type LiveReviewRebalance, type LiveReviewerCandidate,
  type LiveReviewerResolver, type LiveReviewStage, type LiveWorkflowOptions, type LumenAuthoringDatabase,
} from '../src/index.js';
import { createAuthoringFixture, hash, openAuthoringDatabase, startReviewScheduler } from './authoring-fixture.js';

const at = Date.UTC(2026, 1, 1), interval = 1_000;
const author = { userId: 'author', roles: ['editor'] };
const scheduler = { userId: 'reviews-bot', roles: ['editor'] };
const expert = (userId: string, field = 'proof'): LiveReviewerCandidate => ({ userId, roles: ['reviewer', field] });
const proof = { id: 'proof', label: 'Proof', roles: ['proof'], dueInMs: 60_000 };
const copy = { id: 'style', label: 'Style', roles: ['style'] };
const source = '# Study';
const base = (docId: string) => ({ docId, baseHash: hash(source), baseRevision: 0 });
const approve = (docId: string, version: number) => ({ ...base(docId), version, operationId: 'approve-' + version, action: 'approve' as const });
const now = (tick: number) => vi.setSystemTime(at + interval * tick);

function policy(stages: LiveReviewStage[] = [proof], config: Partial<LiveReviewRebalance> = {}) {
  const users = [expert('a'), expert('b'), expert('c'), expert('d'), expert('e', 'style'), expert('f', 'style')];
  const roster = vi.fn<LiveReviewerResolver>(({ userIds }) => users.filter(u => !userIds || userIds.includes(u.userId)));
  const identity = vi.fn<LiveReviewRebalance['resolveActor']>(() => scheduler);
  const workflow: LiveWorkflowOptions = {
    authorRoles: ['editor'], reviewerRoles: ['reviewer'], publisherRoles: ['press'], stages,
    resolveReviewers: roster, rebalance: { actorId: scheduler.userId, resolveActor: identity, intervalMs: interval, ...config },
  };
  return { users, roster, workflow, identity };
}

async function setup(stages?: LiveReviewStage[], config?: Partial<LiveReviewRebalance>) {
  const configData = policy(stages, config);
  const fixture = await createAuthoringFixture({ workflow: configData.workflow });
  const { live, manager, options, filename } = fixture;
  const db = await manager.getConnection<LumenAuthoringDatabase>();
  const peer = async () => new LiveEditService(options, (await openAuthoringDatabase(filename, false)).manager);
  const start = async (docId = 'a.md', reviewerIds = ['a']) => {
    const { reviewPolicy } = (await live.getLiveWorkflow({ docId }, author, source))!;
    expect(await live.writeLiveWorkflow({ ...base(docId), action: 'submit', operationId: 'create',
      version: 0, reviewPolicy, reviewerIds }, author, source)).toMatchObject({ success: true });
  };
  const state = async (docId = 'a.md') => (await live.getLiveWorkflow({ docId }, author))!;
  const counts = () => db.selectFrom('lumen_reviewer_load').select(['reviewer', 'outstanding', 'active'])
    .orderBy('reviewer').execute();
  return { ...configData, ...fixture, db, start, state, peer, counts };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] }); now(0); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Automatic review rebalancing', () => {
  it('is opt-in, bounds the work and requires an authenticated reassignment identity', async () => {
    const { workflow } = policy();
    const rebalance = workflow.rebalance!;
    delete workflow.rebalance;
    const service = new LiveEditService({ corpusId: 'disabled', workflow });
    await service.onInit();
    expect(await service.rebalanceReviews()).toBe(0);
    for (const invalid of [{ actorId: '' }, { resolveActor: undefined }, { intervalMs: 999 }, { intervalMs: 3_600_001 },
      { batchSize: 17 }, { batchSize: 0 }, { minLoadGap: 1 }, { minLoadGap: 2.5 }, { extra: true }])
      expect(() => new LiveEditService({ corpusId: 'invalid', workflow: { ...workflow,
        rebalance: { ...rebalance, ...invalid } as LiveReviewRebalance } })).toThrow(/rebalanc/);
    await expect(new LiveEditService({ corpusId: 'needs-scheduler', workflow: { ...workflow, rebalance } }).onInit())
      .rejects.toThrow(/Scheduler/);
  });

  it('runs through a real Titan scheduler, emits the ordinary private delivery and preserves the due date', async () => {
    const { live, options, manager, start, users, state } = await setup();
    await start();
    users[0]!.available = false;
    const timer = await startReviewScheduler();
    const register = vi.spyOn(timer, 'addInterval'), remove = vi.spyOn(timer, 'deleteJob');
    const worker = new LiveEditService(options, manager, undefined, timer);
    const sent = vi.fn(), stop = worker.observeLiveEdits(sent);
    try {
      await worker.onInit();
      await worker.onInit();
      expect(register).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(999);
      expect((await state()).version).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(async () => expect(await state()).toMatchObject({ version: 2, status: 'submitted',
        stages: [{ reviewerId: 'b', dueAt: at + 60_000 }] }));
      const history = await live.listLiveWorkflow({ docId: 'a.md' }, author);
      expect(history.events).toMatchObject([{ action: 'reassign', author: scheduler.userId, note: expect.stringContaining('unavailable') },
        { action: 'submit', author: author.userId }]);
      expect(sent).toHaveBeenCalledWith({ type: 'workflow', document: hash('a.md'), origin: expect.any(String) });
      expect(sent).toHaveBeenCalledWith({ type: 'notifications', document: hash('a.md'), author: hash('b'), origin: expect.any(String) });
      expect((await live.listLiveInbox({}, users[1]!)).items).toMatchObject([{ version: 2, dueAt: at + 60_000, stageLabel: 'Proof' }]);
      expect((await live.listLiveInbox({}, users[0]!)).items[0]).not.toHaveProperty('stageLabel');
      await worker.onDestroy();
      expect(remove).toHaveBeenCalledOnce();
      users[1]!.available = false;
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await state()).version).toBe(2);
    } finally { stop(); await worker.onDestroy(); await timer.onDestroy(); }
  });

  it('moves only enough tasks to balance the actual load, with no duplicate or bounce on another instance', async () => {
    const { live, start, state, peer, counts, users } = await setup();
    users.splice(2);
    const other = await peer();
    for (const path of ['a.md', 'b.md', 'c.md', 'd.md']) await start(path);
    now(1);
    const workers = await Promise.all([live.rebalanceReviews(), other.rebalanceReviews()]);
    expect(workers[0]! + workers[1]!).toBe(2);
    expect(await counts()).toEqual([{ reviewer: 'a', outstanding: 2, active: 2 }, { reviewer: 'b', outstanding: 2, active: 2 }]);
    now(2);
    expect(await other.rebalanceReviews()).toBe(0);
    const moved = (await Promise.all(['a.md', 'b.md', 'c.md', 'd.md'].map(state))).filter(s => s.version === 2);
    expect(moved).toHaveLength(2);
    users[1]!.available = false;
    now(3);
    expect(await live.rebalanceReviews()).toBe(0);
    expect((await state(moved[0]!.docId)).version).toBe(2);
  });

  it('leaves decisions intact, replaces unavailable future seats first and cancels on quorum and withdrawal', async () => {
    const { live, start, state, users, counts } = await setup([{ ...proof, reviewers: 3, quorum: 2 }, copy]);
    await start('a.md', ['a', 'b', 'c', 'e']);
    expect(await live.writeLiveWorkflow(approve('a.md', 1), users[0]!)).toMatchObject({ success: true });
    users[0]!.available = false;
    users[1]!.maxOpenReviews = 0;
    users[4]!.available = false;
    now(1);
    expect(await live.rebalanceReviews()).toBe(1);
    expect((await state()).stages).toMatchObject([
      { reviewers: [{ reviewerId: 'a', status: 'approved' }, { reviewerId: 'b' }, { reviewerId: 'c' }], dueAt: at + 60_000 },
      { status: 'pending', reviewerId: 'f' },
    ]);
    now(2);
    expect(await live.rebalanceReviews()).toBe(1);
    expect((await state()).stages![0]!.reviewers![1]!.reviewerId).toBe('d');
    expect((await live.listLiveWorkflow({ docId: 'a.md' }, author)).events[0]!.note).toContain('capacity');
    expect(await live.writeLiveWorkflow(approve('a.md', 4), users[2]!)).toMatchObject({ success: true });
    expect(await counts()).toEqual([{ reviewer: 'f', outstanding: 1, active: 1 }]);
    expect(await live.writeLiveWorkflow({ ...base('a.md'), version: 5, action: 'withdraw', operationId: 'withdraw' }, author))
      .toMatchObject({ success: true });
    now(3);
    expect(await live.rebalanceReviews()).toBe(0);
    expect(await counts()).toEqual([]);
  });

  it('rejects a forged account, a lost author role and a stale revocation even on another host', async () => {
    const { live, start, users, state, peer, identity, roster } = await setup();
    await start();
    users[0]!.available = false;
    const impersonation = { ...base('a.md'), version: 1, stageId: proof.id, reviewerId: 'b',
      action: 'reassign' as const, operationId: 'spoof' };
    expect(await live.writeLiveWorkflow(impersonation, scheduler)).toEqual({ success: false, conflict: true });
    const other = await peer();
    for (const [i, actor] of [author, { ...scheduler, roles: ['reviewer'] }, null].entries()) {
      identity.mockResolvedValueOnce(actor);
      now(i + 1);
      expect(await live.rebalanceReviews()).toBe(0);
    }
    identity.mockResolvedValueOnce(scheduler).mockResolvedValueOnce(null);
    now(4);
    expect(await live.rebalanceReviews()).toBe(0);
    const release = Promise.withResolvers<LiveReviewerCandidate[]>(), entered = Promise.withResolvers<void>();
    roster.mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    now(5);
    const pending = live.rebalanceReviews();
    await entered.promise;
    await other.revokeLiveEdits({ userId: scheduler.userId, docId: 'a.md' });
    release.resolve([users[0]!]);
    expect(await pending).toBe(0);
    expect((await state()).version).toBe(1);
  });

  it('skips failed lookups, caps the batch and retries a failed document after its peers', async () => {
    const { live, users, identity, start, state } = await setup(undefined, { batchSize: 2 });
    for (const path of ['a.md', 'b.md', 'c.md']) await start(path);
    users[0]!.available = false;
    identity.mockRejectedValueOnce(Error('directory unavailable'));
    now(1);
    expect(await live.rebalanceReviews()).toBe(1);
    expect((await state('a.md')).version).toBe(1);
    expect((await state('b.md')).version).toBe(2);
    expect((await state('c.md')).version).toBe(1);
    expect(await live.rebalanceReviews()).toBe(1);
    now(2);
    expect(await live.rebalanceReviews()).toBe(1);
    expect((await state('a.md')).version).toBe(2);
  });

  it('rolls back a transfer when a concurrent decision on another document closes the workload gap', async () => {
    const { live, users, start, state, peer, counts, identity } = await setup(undefined, { batchSize: 1 });
    const other = await peer();
    await start('a.md');
    await start('b.md');
    const wait = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
    identity.mockResolvedValueOnce(scheduler).mockImplementationOnce(async () => {
      ready.resolve(); await wait.promise; return scheduler;
    });
    now(1);
    const pending = live.rebalanceReviews();
    await ready.promise;
    expect(await other.writeLiveWorkflow(approve('b.md', 1), users[0]!)).toMatchObject({ success: true });
    wait.resolve();
    expect(await pending).toBe(0);
    expect(await counts()).toEqual([{ reviewer: 'a', outstanding: 1, active: 1 }]);
    expect(await state()).toMatchObject({ version: 1, stages: [{ reviewerId: 'a' }] });
    expect((await other.listLiveInbox({}, users[1]!)).items).toHaveLength(0);
  });

  it('does not displace a recovered reviewer and tolerates a late directory after shutdown', async () => {
    const { live, roster, users, state, start, peer } = await setup();
    await start();
    users[0]!.available = false;
    // Actor and ID must be exact. A wrong identity is never a revocation.
    roster.mockResolvedValueOnce([users[1]!]);
    now(1);
    expect(await live.rebalanceReviews()).toBe(0);
    roster.mockResolvedValueOnce([users[0]!]).mockResolvedValueOnce(users).mockResolvedValueOnce([users[1]!])
      .mockResolvedValueOnce([{ ...users[0]!, available: true }]);
    now(2);
    expect(await live.rebalanceReviews()).toBe(0);
    now(3);
    const entered = Promise.withResolvers<void>(), late = Promise.withResolvers<LiveReviewerCandidate[]>();
    roster.mockImplementationOnce(() => { entered.resolve(); return late.promise; });
    const pending = live.rebalanceReviews();
    await entered.promise;
    await live.onDestroy();
    expect(await pending).toBe(0);
    late.resolve([users[0]!]);
    expect((await state()).version).toBe(1);
    const next = await peer();
    expect(await next.rebalanceReviews()).toBe(1);
  });

  it('confirms replacement eligibility again after a pending workflow recipient lookup', async () => {
    const { workflow, users } = policy();
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    workflow.resolveRecipients = async ({ action }) => {
      if (action === 'reassign') { entered.resolve(); await finish.promise; }
      return [];
    };
    const { live } = await createAuthoringFixture({ workflow });
    const docId = 'a.md';
    const { reviewPolicy } = (await live.getLiveWorkflow({ docId }, author, source))!;
    expect(await live.writeLiveWorkflow({ ...base(docId), version: 0, action: 'submit', operationId: 'start',
      reviewerIds: ['a'], reviewPolicy }, author, source)).toMatchObject({ success: true });
    users[0]!.available = false;
    now(1);
    const pending = live.rebalanceReviews();
    await entered.promise;
    users[1]!.available = false;
    finish.resolve();
    expect(await pending).toBe(0);
    expect(await live.getLiveWorkflow({ docId }, author)).toMatchObject({ version: 1 });
    now(2);
    expect(await live.rebalanceReviews()).toBe(1);
    expect(await live.getLiveWorkflow({ docId }, author)).toMatchObject({ version: 2, stages: [{ reviewerId: 'c' }] });
  });

  it('checks article access for the scheduler and replacements and excludes contributors', async () => {
    const { live, users, identity } = await setup();
    const editor = { ...author, roles: ['editor', 'admin'] };
    users[0]!.roles = ['reviewer', 'proof', 'admin'];
    users[1]!.roles = ['reviewer', 'proof', 'editor', 'admin'];
    users[3]!.roles = ['reviewer', 'proof', 'admin'];
    const docId = 'secret.md', patch = '---\naccess: confidential\n---\n# Section';
    expect(await live.applyEdit({ ...base(docId), mode: 'replace', patch }, users[1]!, source)).toMatchObject({ success: true });
    const { reviewPolicy } = (await live.getLiveWorkflow({ docId }, editor))!;
    expect(await live.writeLiveWorkflow({ docId, reviewPolicy, baseHash: hash(patch), baseRevision: 1,
      action: 'submit', operationId: 'secret', reviewerIds: ['a'], version: 0 }, editor)).toMatchObject({ success: true });
    users[0]!.available = false;
    now(1);
    expect(await live.rebalanceReviews()).toBe(0);
    identity.mockResolvedValue({ ...scheduler, roles: ['admin', 'editor'] });
    now(2);
    expect(await live.rebalanceReviews()).toBe(1);
    expect(await live.getLiveWorkflow({ docId }, editor)).toMatchObject({ stages: [{ reviewerId: 'd' }] });
  });

  it('rebuilds only submitted rounds on migration and recovers an expired claim after a restart', async () => {
    const { live, db, users, start, state, peer } = await setup();
    await start('a.md');
    await start('b.md');
    expect(await live.writeLiveWorkflow(approve('b.md', 1), users[0]!)).toMatchObject({ success: true });
    users[0]!.available = false;
    await db.transaction().execute(async tx => {
      await lumenRebalanceMigration.down!(tx);
      await lumenRebalanceMigration.up(tx);
    });
    expect(await db.selectFrom('lumen_review_rebalance').select('path').execute()).toEqual([{ path: 'a.md' }]);
    await db.updateTable('lumen_review_rebalance').set({ lease: 'interrupted', ready_at: at + 22_000 }).execute();
    const worker = await peer();
    expect(await worker.rebalanceReviews()).toBe(0);
    now(22);
    expect(await worker.rebalanceReviews()).toBe(1);
    expect((await state()).version).toBe(2);
  });
});
