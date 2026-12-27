import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sql } from '@omnitron-dev/titan-database';
import { itemReceipt, validRead } from '../src/live/inbox-receipts.js';
import {
  LiveEditService, lumenEscalationMigration, type LiveEditActor, type LiveReviewStage,
  type LiveWorkflowOptions, type LumenAuthoringDatabase,
} from '../src/index.js';
import { createAuthoringFixture, hash, openAuthoringDatabase, startReviewScheduler } from './authoring-fixture.js';

const at = Date.UTC(2026, 1, 1);
const author = { userId: 'author', roles: ['staff'] };
const publisher = { userId: 'publisher', roles: ['press'] };
const one = { userId: 'one', roles: ['reviewer', 'math'] };
const two = { ...one, userId: 'two' }, three = { ...one, userId: 'three' };
const content = '# Proof 📚';
const base = { docId: 'proof.md', baseHash: hash(content), baseRevision: 0 };
const stage: LiveReviewStage = {
  id: 'proof', label: 'Proof', roles: ['math'], reviewers: 3, quorum: 2, dueInMs: 2_000, escalateAfterMs: 0,
};
const approve = (version: number) => ({ ...base, action: 'approve' as const, operationId: 'approve-' + version, version });
const withdraw = (version: number) => ({ ...base, action: 'withdraw' as const, operationId: 'stop-' + version, version });

async function room(settings: LiveReviewStage = stage) {
  const directory = vi.fn<NonNullable<LiveWorkflowOptions['resolveEscalations']>>(async () => [author]);
  const workflow: LiveWorkflowOptions = {
    authorRoles: ['staff'], reviewerRoles: ['reviewer'], publisherRoles: ['press'], stages: [settings],
    reminderIntervalMs: 1_000, resolveReviewers: ({ userIds = [] }) => [one, two, three].filter(u => userIds.includes(u.userId)),
    resolveEscalations: directory,
  };
  const fixture = await createAuthoringFixture({ workflow });
  const db = await fixture.manager.getConnection<LumenAuthoringDatabase>();
  const { live } = fixture;
  const start = async (version = 0) => {
    const { reviewPolicy } = (await live.getLiveWorkflow({ docId: base.docId }, author, content))!;
    const reviewerIds = [one, two, three].slice(0, settings.reviewers ?? 1).map(u => u.userId);
    const submit = { ...base, version, action: 'submit' as const, operationId: 'start-' + version, reviewerIds, reviewPolicy };
    expect(await live.writeLiveWorkflow(submit, author, content)).toMatchObject({ success: true, status: 'submitted' });
    return submit;
  };
  const alerts = async (actor = author) => (await live.listLiveInbox({}, actor)).items
    .filter(item => item.kind === 'workflow' && item.escalation);
  const fork = async () => new LiveEditService(fixture.options, (await openAuthoringDatabase(fixture.filename, false)).manager);
  return { ...fixture, db, start, directory, alerts, fork };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] }); vi.setSystemTime(at); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Automatic escalation of overdue Lumen reviews', () => {
  it('requires a bounded delay, an active deadline and a server-side directory', () => {
    const setup = (settings: LiveReviewStage, lookup?: LiveWorkflowOptions['resolveEscalations']) =>
      new LiveEditService({ corpusId: 'test', workflow: {
        authorRoles: ['staff'], reviewerRoles: ['reviewer'], publisherRoles: ['press'], stages: [settings],
        resolveReviewers: () => [one, two, three], ...(lookup && { resolveEscalations: lookup }),
      } });
    expect(() => setup(stage)).toThrow(/directory/);
    const lookup = () => [author];
    const { dueInMs: _, ...untimed } = stage;
    expect(() => setup(untimed, lookup)).toThrow(/deadline/);
    for (const delay of [-1, 0.1, NaN, Infinity, 365 * 86_400_000 + 1])
      expect(() => setup({ ...stage, escalateAfterMs: delay }, lookup)).toThrow(/deadline/);
    expect(() => setup({ ...stage, escalateAfterMs: 365 * 86_400_000 }, lookup)).not.toThrow();
  });

  it('schedules without a personal reminder, reflects remaining quorum and never casts a vote', async () => {
    const { options, manager, live, start, directory, alerts } = await room();
    const scheduler = await startReviewScheduler();
    const worker = new LiveEditService(options, manager, undefined, scheduler);
    try {
      await start();
      await worker.onInit();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(directory).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(async () => expect(await alerts()).toMatchObject([{
        version: 1, stageLabel: 'Proof', pendingVotes: 2, dueAt: at + 2_000, read: false,
      }]));
      expect(directory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        submittedBy: author.userId, version: 1, stageId: stage.id, dueAt: at + 2_000,
        docId: base.docId, revision: 0, hash: base.baseHash, limit: 16,
      }));
      const [first] = await alerts();
      expect(await live.getLiveWorkflow({ docId: base.docId }, author)).toMatchObject({ status: 'submitted', version: 1 });
      expect(await live.writeLiveWorkflow(approve(1), one)).toMatchObject({ success: true, status: 'submitted' });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await alerts()).toEqual([{ ...first, pendingVotes: 1 }]);
      expect(directory).toHaveBeenCalledOnce();
      expect(await live.writeLiveWorkflow(approve(2), two)).toMatchObject({ success: true, status: 'approved' });
      const archived = await alerts();
      expect(archived).toMatchObject([{ id: first!.id, escalation: true }]);
      for (const key of ['dueAt', 'pendingVotes', 'stageLabel']) expect(archived[0]).not.toHaveProperty(key);
    } finally { await worker.onDestroy(); await scheduler.onDestroy(); }
  });

  it('deduplicates across instances, masks irrelevant roles and shares private read boundaries', async () => {
    const { live, start, directory, db, alerts, fork } = await room();
    directory.mockResolvedValue([author, one, publisher, author]);
    const command = await start();
    const second = await fork();
    const sent = vi.fn();
    const stop = [live.observeLiveEdits(sent), second.observeLiveEdits(sent)];
    vi.setSystemTime(at + 2_000);
    const runs = await Promise.all([live.dispatchReviewReminders(), second.dispatchReviewReminders()]);
    expect(runs.sort()).toEqual([0, 2]);
    stop.forEach(unsubscribe => unsubscribe());
    expect(sent).toHaveBeenCalledTimes(2);
    for (const actor of [author, publisher]) expect(sent).toHaveBeenCalledWith({
      type: 'notifications', author: hash(actor.userId), document: hash(base.docId), origin: expect.any(String),
    });
    expect(await second.writeLiveWorkflow(command, author)).toMatchObject({ success: true });
    expect(await second.dispatchReviewReminders()).toBe(0);
    expect(await alerts(one)).toEqual([]);
    const [mine] = await alerts();
    const [other] = await alerts(publisher);
    expect(mine!.id).not.toEqual(other!.id);
    const downgraded = { ...author, roles: ['press'] };
    expect(await alerts(downgraded)).toEqual([]);
    expect(await second.markLiveInboxRead({ id: mine!.id }, downgraded)).toEqual({ success: false });
    expect(await second.markLiveInboxRead({ id: mine!.id }, publisher)).toEqual({ success: false });
    expect(await second.markLiveInboxRead({ id: mine!.id }, author)).toEqual({ success: true });
    expect(await alerts()).toEqual([{ ...mine, read: true }]);
    expect(await second.markLiveInboxReadThrough({ boundary: other!.id }, publisher)).toEqual({ updated: 1 });
    expect((await live.listLiveInbox({ unreadOnly: true }, publisher)).items).toEqual([]);
    await expect(lumenEscalationMigration.down!(db)).rejects.toThrow(/Cannot discard/);
  });

  it('blocks a late directory grant after a revocation by another worker', async () => {
    const { live, start, directory, alerts, fork } = await room();
    const second = await fork();
    await start();
    const release = Promise.withResolvers<LiveEditActor[]>(), entered = Promise.withResolvers<void>();
    directory.mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    vi.setSystemTime(at + 2_000);
    const pending = live.dispatchReviewReminders();
    await entered.promise;
    directory.mockResolvedValue([publisher]);
    await second.revokeLiveEdits({ userId: author.userId, docId: base.docId });
    release.resolve([author]);
    expect(await pending).toBe(0);
    expect(await second.dispatchReviewReminders()).toBe(1);
    expect(await alerts()).toEqual([]);
    expect(await alerts(publisher)).toHaveLength(1);
  });

  it('requires full document access both when the worker delivers and when a recipient reads', async () => {
    const staff = { ...author, roles: [...author.roles, 'admin'] };
    const approved = { ...one, roles: [...one.roles, 'admin'] };
    const source = '---\naccess: confidential\n---\n' + content;
    const { live, manager } = await createAuthoringFixture({ workflow: {
      authorRoles: ['staff'], reviewerRoles: ['reviewer'], publisherRoles: ['press'],
      stages: [{ id: stage.id, label: stage.label, roles: stage.roles, dueInMs: 2_000, escalateAfterMs: 0 }],
      resolveReviewers: () => [approved], resolveEscalations: () => [staff, publisher],
    } });
    const { reviewPolicy } = (await live.getLiveWorkflow({ docId: base.docId }, staff, source))!;
    expect(await live.writeLiveWorkflow({ ...base, baseHash: hash(source), version: 0, action: 'submit',
      operationId: 'private-stage', reviewerIds: [approved.userId], reviewPolicy }, staff, source))
      .toMatchObject({ success: true });
    vi.setSystemTime(at + 2_000);
    expect(await live.dispatchReviewReminders()).toBe(1);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    expect(await db.selectFrom('lumen_escalation_deliveries').select('recipient').execute())
      .toEqual([{ recipient: author.userId }]);
    const [delivery] = (await live.listLiveInbox({}, staff)).items;
    expect((await live.listLiveInbox({}, author)).items).toEqual([]);
    expect(await live.markLiveInboxRead({ id: delivery!.id }, author)).toEqual({ success: false });
    expect((await live.listLiveInbox({ unreadOnly: true }, staff)).items).toEqual([delivery]);
  });

  it('keeps separate read receipts for assignment, reminder and escalation on the same workflow version', async () => {
    const { live, start, directory, fork } = await room({
      id: 'proof', label: 'Proof', roles: ['math'], dueInMs: 2_000, remindBeforeMs: 1_000, escalateAfterMs: 0,
    });
    const lead = { ...one, roles: [...one.roles, 'press'] };
    directory.mockResolvedValue([lead]);
    await start();
    vi.setSystemTime(at + 1_000);
    expect(await live.dispatchReviewReminders()).toBe(1);
    vi.setSystemTime(at + 2_000);
    expect(await live.dispatchReviewReminders()).toBe(1);
    const { boundary, items } = await live.listLiveInbox({}, lead);
    expect(items).toMatchObject([{ version: 1, escalation: true }, { version: 1, reminder: true }, { version: 1 }]);
    const receipts = items.map(itemReceipt);
    expect(new Set(receipts.map(i => i.receipt)).size).toBe(3);
    const sent = vi.fn();
    const stop = live.observeLiveEdits(sent);
    expect(await live.markLiveInboxReadThrough({ boundary: boundary! }, lead)).toEqual({ updated: 3 });
    stop();
    expect(sent).toHaveBeenCalledOnce();
    const [batch] = sent.mock.calls[0]!;
    expect(validRead(batch)).toBe(true);
    expect(batch.items).toEqual(expect.arrayContaining(receipts));
    const second = await fork();
    expect(await second.canReceiveInboxRead(receipts.slice(0, 1), lead)).toBe(true);
    expect(await second.canReceiveInboxRead(receipts.slice(0, 1), one)).toBe(false);
  });

  it('refuses ambiguous or over-limit grants and cancels if the final vote wins during lookup', async () => {
    const { live, start, directory, alerts } = await room();
    await start();
    directory.mockResolvedValueOnce([author, { ...author, roles: [] }])
      .mockResolvedValueOnce(Array.from({ length: 17 }, () => author));
    vi.setSystemTime(at + 2_000);
    expect(await live.dispatchReviewReminders()).toBe(0);
    vi.setSystemTime(at + 3_000);
    expect(await live.dispatchReviewReminders()).toBe(0);
    expect(await live.writeLiveWorkflow(approve(1), one)).toMatchObject({ success: true });
    const release = Promise.withResolvers<LiveEditActor[]>(), entered = Promise.withResolvers<void>();
    directory.mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    vi.setSystemTime(at + 4_000);
    const run = live.dispatchReviewReminders();
    await entered.promise;
    expect(await live.writeLiveWorkflow(approve(2), two)).toMatchObject({ success: true, status: 'approved' });
    release.resolve([author]);
    expect(await run).toBe(0);
    expect(await live.dispatchReviewReminders()).toBe(0);
    expect(await alerts()).toEqual([]);
  });

  it('discards stale work on withdrawal and resumes a new round after downtime', async () => {
    const { live, start, directory, alerts, fork } = await room({ ...stage, escalateAfterMs: 1_000 });
    await start();
    vi.setSystemTime(at + 2_999);
    expect(await live.dispatchReviewReminders()).toBe(0);
    expect(directory).not.toHaveBeenCalled();
    const release = Promise.withResolvers<LiveEditActor[]>(), entered = Promise.withResolvers<void>();
    directory.mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    vi.setSystemTime(at + 3_000);
    const pending = live.dispatchReviewReminders();
    await entered.promise;
    expect(await live.writeLiveWorkflow(withdraw(1), author)).toMatchObject({ success: true });
    release.resolve([author]);
    expect(await pending).toBe(0);
    await start(2);
    vi.setSystemTime(at + 30_000);
    const second = await fork();
    expect(await second.dispatchReviewReminders()).toBe(1);
    expect(await alerts()).toMatchObject([{ version: 3, dueAt: at + 5_000, pendingVotes: 2 }]);
    expect(await second.writeLiveWorkflow(withdraw(3), author)).toMatchObject({ success: true });
    await start(4);
    vi.setSystemTime(at + 33_000);
    expect(await live.dispatchReviewReminders()).toBe(1);
    const history = await alerts();
    expect(history).toMatchObject([{ version: 5, pendingVotes: 2 }, { version: 3 }]);
    expect(history[1]).not.toHaveProperty('stageLabel');
  });

  it('keeps personal reminders separate and retries failed roster and transactional writes', async () => {
    const { live, start, directory, db, alerts, fork } = await room({
      id: 'proof', label: 'Proof', roles: ['math'], dueInMs: 2_000, remindBeforeMs: 1_000, escalateAfterMs: 0,
    });
    await start();
    vi.setSystemTime(at + 1_000);
    expect(await live.dispatchReviewReminders()).toBe(1);
    expect((await live.listLiveInbox({}, one)).items[0]).toMatchObject({ reminder: true, stageLabel: 'Proof' });
    vi.setSystemTime(at + 2_000);
    directory.mockRejectedValueOnce(Error('directory unavailable'));
    expect(await live.dispatchReviewReminders()).toBe(0);
    expect(await live.dispatchReviewReminders()).toBe(0);
    expect(directory).toHaveBeenCalledOnce();
    await sql`create trigger fail_escalation before insert on lumen_escalation_deliveries
      begin select raise(abort,'failed'); end`.execute(db);
    vi.setSystemTime(at + 3_000);
    expect(await live.dispatchReviewReminders()).toBe(0);
    expect(await alerts()).toEqual([]);
    expect(directory).toHaveBeenCalledTimes(2);
    await sql`drop trigger fail_escalation`.execute(db);
    vi.setSystemTime(at + 4_000);
    const second = await fork();
    expect(await second.dispatchReviewReminders()).toBe(1);
    expect(await alerts()).toMatchObject([{ pendingVotes: 1, dueAt: at + 2_000, stageLabel: 'Proof' }]);
    expect(await live.dispatchReviewReminders()).toBe(0);
  });
});
