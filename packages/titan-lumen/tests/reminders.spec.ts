import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Application } from '@omnitron-dev/titan';
import { DATABASE_MANAGER, sql } from '@omnitron-dev/titan-database';
import { SchedulerModule } from '../../titan-scheduler/src/scheduler.module.js';
import { SchedulerService } from '../../titan-scheduler/src/scheduler.service.js';
import {
  LiveEditService, LumenModule, LumenService, lumenReminderMigration, type LiveEditActor, type LiveReviewStage, type LiveWorkflowOptions,
  type LumenAuthoringDatabase,
} from '../src/index.js';
import { createAuthoringFixture, hash, openAuthoringDatabase, startReviewScheduler } from './authoring-fixture.js';

const at = Date.UTC(2026, 1, 1);
const author = { userId: 'author', roles: ['staff'] };
const one = { userId: 'one', roles: ['reviewer', 'math'] };
const two = { ...one, userId: 'two' }, three = { ...one, userId: 'three' };
const content = '# Proof 📚';
const base = { docId: 'proof.md', baseHash: hash(content), baseRevision: 0 };
const stage: LiveReviewStage = {
  id: 'proof', label: 'Proof', roles: ['math'], dueInMs: 4_000, remindBeforeMs: 2_000,
};
const approve = (version: number) => ({ ...base, action: 'approve' as const, operationId: 'yes-' + version, version });
const transfer = (version: number, userId: string) => ({ ...base, action: 'reassign' as const,
  operationId: 'transfer-' + version, version, stageId: stage.id, reviewerId: userId });
const cancel = (version: number) => ({ ...base, action: 'withdraw' as const, operationId: 'stop-' + version, version });

async function room(stages: LiveReviewStage[] = [stage]) {
  const users = new Map([one, two, three].map(user => [user.userId, user]));
  const resolve = vi.fn(async (ids: readonly string[]) => ids.map(id => users.get(id)).filter(Boolean) as LiveEditActor[]);
  const workflow: LiveWorkflowOptions = {
    authorRoles: ['staff'], reviewerRoles: ['reviewer'], publisherRoles: ['press'], stages,
    reminderIntervalMs: 1_000, resolveReviewers: ({ userIds = [] }) => resolve(userIds),
  };
  const fixture = await createAuthoringFixture({ workflow });
  const db = await fixture.manager.getConnection<LumenAuthoringDatabase>();
  const { live } = fixture;
  const reviewerIds = [one, two, three].slice(0, stages.reduce((count, s) => count + (s.reviewers ?? 1), 0)).map(u => u.userId);
  const start = async (version = 0) => {
    const { reviewPolicy } = (await live.getLiveWorkflow({ docId: base.docId }, author, content))!;
    const submit = { ...base, version, action: 'submit' as const, operationId: 'start-' + version, reviewerIds, reviewPolicy };
    expect(await live.writeLiveWorkflow(submit, author, content)).toMatchObject({ success: true, status: 'submitted' });
    return submit;
  };
  const reminders = async (actor = one) => (await live.listLiveInbox({}, actor)).items
    .filter(i => i.kind === 'workflow' && i.reminder);
  return { ...fixture, db, start, users, resolve, reminders };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] }); vi.setSystemTime(at); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Scheduled personal Lumen review reminders', () => {
  it('owns exactly one SchedulerModule interval through the actual Titan lifecycle', async () => {
    const { manager, options, start, reminders } = await room();
    await start();
    const register = vi.spyOn(SchedulerService.prototype, 'addInterval');
    const remove = vi.spyOn(SchedulerService.prototype, 'deleteJob');
    const app = await Application.create({ name: 'ReviewWorker', disableCoreModules: true,
      modules: [SchedulerModule.forRoot({ enabled: true }), LumenModule.forRoot({ liveEdit: options })],
      providers: [[DATABASE_MANAGER, { useValue: manager }]],
    });
    try {
      await app.start();
      expect(register).toHaveBeenCalledOnce();
      const service = await app.resolveAsync(LiveEditService);
      expect(app.resolve(LumenService).getLiveEditService()).toBe(service);
      expect(register).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(async () => expect(await reminders()).toHaveLength(1));
    } finally { await app.stop(); }
    expect(remove).toHaveBeenCalledExactlyOnceWith(register.mock.calls[0]![0]);
  });

  it('refuses a timed provider when its scheduler cannot be resolved', async () => {
    const { manager, options } = await room();
    async function boot() {
      const app = await Application.create({ name: 'MissingReviewScheduler', disableCoreModules: true,
        modules: [LumenModule.forRoot({ liveEdit: options })], providers: [[DATABASE_MANAGER, { useValue: manager }]],
      });
      try { await app.start(); }
      finally { await app.stop(); }
    }
    await expect(boot()).rejects.toThrow(/Scheduler/);
  });

  it('uses one Titan job, checks offline deadlines on startup, and leaves no timers after disposal', async () => {
    const { options, manager, live, start, reminders } = await room();
    await expect(live.onInit()).rejects.toThrow(/Scheduler/);
    const scheduler = await startReviewScheduler();
    const worker = new LiveEditService(options, manager, undefined, scheduler);
    const register = vi.spyOn(scheduler, 'addInterval');
    try {
      await start();
      await worker.onInit();
      await worker.onInit();
      expect(register).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(await reminders()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(async () => expect(await reminders()).toMatchObject([{
        stageLabel: 'Proof', dueAt: at + 4_000, createdAt: at + 2_000, version: 1, read: false,
      }]));
      await worker.onDestroy();
      expect(scheduler.getJob(register.mock.calls[0]![0])).toBeUndefined();
      await live.writeLiveWorkflow(cancel(1), author);
      const reopenedAt = Date.now();
      await start(2);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(await reminders()).toHaveLength(1);
      const resumed = new LiveEditService(options, manager, undefined, scheduler);
      try {
        await resumed.onInit();
        expect(await reminders()).toMatchObject([{ version: 3, dueAt: reopenedAt + 4_000 }, { version: 1 }]);
      } finally { await resumed.onDestroy(); }
    } finally { await worker.onDestroy(); await scheduler.onDestroy(); }
  });

  it('atomically appends one distinct durable inbox item across racing workers and a lost workflow reply', async () => {
    const { live, db, start, options, filename, reminders } = await room();
    const command = await start();
    const original = (await live.listLiveInbox({}, one)).items[0]!;
    expect(original).toMatchObject({ stageLabel: 'Proof', dueAt: at + 4_000 });
    const second = new LiveEditService(options, (await openAuthoringDatabase(filename, false)).manager);
    const sent = vi.fn();
    const stop = [live.observeLiveEdits(sent), second.observeLiveEdits(sent)];
    vi.setSystemTime(at + 2_000);
    const runs = await Promise.all([live.dispatchReviewReminders(), second.dispatchReviewReminders()]);
    expect(runs.sort()).toEqual([0, 1]);
    expect(await live.writeLiveWorkflow(command, author)).toMatchObject({ success: true });
    expect(await second.dispatchReviewReminders()).toBe(0);
    stop.forEach(unsubscribe => unsubscribe());
    expect(sent.mock.calls).toEqual([[{ type: 'notifications', author: hash(one.userId), document: hash(base.docId), origin: expect.any(String) }]]);
    const reminder = (await reminders())[0]!;
    expect(reminder.id).not.toBe(original.id);
    expect((await live.listLiveInbox({ before: reminder.id }, one)).items).toEqual([original]);
    expect(await live.markLiveInboxReadThrough({ boundary: original.id }, one)).toEqual({ updated: 1 });
    expect((await second.listLiveInbox({ unreadOnly: true }, one)).items).toEqual([reminder]);
    expect(await second.markLiveInboxRead({ id: reminder.id }, two)).toEqual({ success: false });
    expect(await second.markLiveInboxReadThrough({ boundary: reminder.id }, one)).toEqual({ updated: 1 });
    expect((await live.listLiveInbox({ unreadOnly: true }, one)).items).toEqual([]);
    await expect(lumenReminderMigration.down!(db)).rejects.toThrow(/Cannot discard/);
  });

  it('keeps only the outstanding seats, cancels on quorum and starts a fresh deadline for the next stage', async () => {
    const { live, start, reminders } = await room([{ ...stage, reviewers: 2, quorum: 2 }, { ...stage, id: 'final', label: 'Finish' }]);
    await start();
    vi.setSystemTime(at + 1_000);
    expect(await live.writeLiveWorkflow(approve(1), one)).toMatchObject({ success: true });
    vi.setSystemTime(at + 2_000);
    expect(await live.dispatchReviewReminders()).toBe(1);
    expect(await reminders(one)).toEqual([]);
    expect(await reminders(two)).toMatchObject([{ dueAt: at + 4_000 }]);
    expect(await live.writeLiveWorkflow(approve(2), two)).toMatchObject({ success: true });
    expect((await reminders(two))[0]).not.toHaveProperty('stageLabel');
    vi.setSystemTime(at + 3_999);
    expect(await live.dispatchReviewReminders()).toBe(0);
    vi.setSystemTime(at + 4_000);
    expect(await live.dispatchReviewReminders()).toBe(1);
    expect(await reminders(three)).toMatchObject([{ stageLabel: 'Finish', dueAt: at + 6_000 }]);
  });

  it('keeps a sole reviewer’s read assignment and reminder when the author transfers a future seat', async () => {
    const { live, start } = await room([stage, { ...stage, id: 'final', label: 'Finish' }]);
    await start();
    vi.setSystemTime(at + 2_000);
    expect(await live.dispatchReviewReminders()).toBe(1);
    const prior = await live.listLiveInbox({}, one);
    expect(await live.markLiveInboxReadThrough({ boundary: prior.boundary! }, one)).toEqual({ updated: 2 });
    const swap = { ...transfer(1, three.userId), stageId: 'final' };
    expect(await live.writeLiveWorkflow(swap, author)).toMatchObject({ success: true });
    expect((await live.listLiveInbox({}, one)).items).toEqual(prior.items.map(item => ({ ...item, read: true })));
    expect(await live.dispatchReviewReminders()).toBe(0);
    expect((await live.listLiveInbox({}, three)).items).toHaveLength(0);
    expect(await live.writeLiveWorkflow(approve(2), one)).toMatchObject({ success: true });
    expect((await live.listLiveInbox({}, three)).items).toMatchObject([{ stageLabel: 'Finish', version: 3 }]);
  });

  it('retains the original assignment, reminder, deadline and read state until the group reaches quorum', async () => {
    const { live, start } = await room([{ ...stage, reviewers: 3, quorum: 2 }]);
    await start();
    vi.setSystemTime(at + 2_000);
    expect(await live.dispatchReviewReminders()).toBe(3);
    const prior = await live.listLiveInbox({}, three);
    expect(prior.items).toMatchObject([
      { version: 1, reminder: true, stageLabel: 'Proof', dueAt: at + 4_000 },
      { version: 1, stageLabel: 'Proof', dueAt: at + 4_000 },
    ]);
    expect(await live.markLiveInboxReadThrough({ boundary: prior.boundary! }, three)).toEqual({ updated: 2 });
    expect(await live.writeLiveWorkflow(approve(1), one)).toMatchObject({ success: true, status: 'submitted' });
    expect(await live.dispatchReviewReminders()).toBe(0);
    expect((await live.listLiveInbox({}, three)).items).toEqual(prior.items.map(item => ({ ...item, read: true })));
    expect(await live.writeLiveWorkflow(approve(2), two)).toMatchObject({ success: true, status: 'approved' });
    for (const entry of (await live.listLiveInbox({}, three)).items) {
      expect(entry).not.toHaveProperty('stageLabel');
      expect(entry).not.toHaveProperty('dueAt');
    }
  });

  it('fences a transfer during directory lookup and does not send again after transfer back', async () => {
    const { live, start, resolve, reminders } = await room();
    await start();
    vi.setSystemTime(at + 2_000);
    const release = Promise.withResolvers<LiveEditActor[]>(), entered = Promise.withResolvers<void>();
    resolve.mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    const run = live.dispatchReviewReminders();
    await entered.promise;
    expect(await live.writeLiveWorkflow(transfer(1, two.userId), author)).toMatchObject({ success: true });
    release.resolve([one]);
    expect(await run).toBe(0);
    expect(await live.dispatchReviewReminders()).toBe(1);
    expect(await reminders(one)).toEqual([]);
    expect(await reminders(two)).toHaveLength(1);
    expect(await live.writeLiveWorkflow(transfer(2, one.userId), author)).toMatchObject({ success: true });
    expect(await live.writeLiveWorkflow(transfer(3, two.userId), author)).toMatchObject({ success: true });
    expect(await live.dispatchReviewReminders()).toBe(0);
    expect(await reminders(two)).toHaveLength(1);
    expect((await reminders(two))[0]).not.toHaveProperty('stageLabel');
    expect((await live.listLiveInbox({}, two)).items[0]).toMatchObject({ version: 4, stageLabel: 'Proof' });
  });

  it('respects a document revocation on another instance even when its directory returned a late grant', async () => {
    const { live, start, resolve, options, filename, reminders } = await room();
    await start();
    const second = new LiveEditService(options, (await openAuthoringDatabase(filename, false)).manager);
    const release = Promise.withResolvers<LiveEditActor[]>(), entered = Promise.withResolvers<void>();
    resolve.mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    vi.setSystemTime(at + 2_000);
    const pending = live.dispatchReviewReminders();
    await entered.promise;
    await second.revokeLiveEdits({ userId: one.userId, docId: base.docId });
    release.resolve([one]);
    expect(await pending).toBe(0);
    expect(await second.dispatchReviewReminders()).toBe(0);
    expect(await reminders()).toEqual([]);
  });

  it('stops waiting on a directory during shutdown and leaves its task to another process', async () => {
    const { live, start, resolve, options, manager, reminders } = await room();
    await start();
    const release = Promise.withResolvers<LiveEditActor[]>(), entered = Promise.withResolvers<void>();
    resolve.mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    vi.setSystemTime(at + 2_000);
    const pending = live.dispatchReviewReminders();
    await entered.promise;
    await live.onDestroy();
    release.resolve([one]);
    expect(await pending).toBe(0);
    expect(await reminders()).toEqual([]);
    const second = new LiveEditService(options, manager);
    expect(await second.dispatchReviewReminders()).toBe(1);
  });

  it.each(['withdraw', 'approve', 'changes', 'revoked', 'role'] as const)('fires no reminder after %s', async reason => {
    const { live, start, users, reminders } = await room();
    await start();
    if (reason === 'withdraw') await live.writeLiveWorkflow(cancel(1), author);
    if (reason === 'approve') await live.writeLiveWorkflow(approve(1), one);
    if (reason === 'changes') await live.writeLiveWorkflow({ ...approve(1), action: 'requestChanges', note: 'Revise' }, one);
    if (reason === 'revoked') users.delete(one.userId);
    if (reason === 'role') users.set(one.userId, { ...one, roles: ['reviewer'] });
    vi.setSystemTime(at + 9_000);
    expect(await live.dispatchReviewReminders()).toBe(0);
    expect(await reminders()).toEqual([]);
  });

  it('retries a directory outage and rolls back a failed delivery without consuming the task or a position', async () => {
    const { live, start, db, resolve, reminders } = await room();
    await start();
    vi.setSystemTime(at + 2_000);
    resolve.mockRejectedValueOnce(Error('Unavailable'));
    expect(await live.dispatchReviewReminders()).toBe(0);
    await sql`create trigger reject_reminder before insert on lumen_reminder_deliveries begin select raise(abort, 'failed'); end`.execute(db);
    vi.setSystemTime(at + 3_000);
    expect(await live.dispatchReviewReminders()).toBe(0);
    expect(await db.selectFrom('lumen_inbox_heads').select('position').execute()).toEqual([{ position: 1 }]);
    await sql`drop trigger reject_reminder`.execute(db);
    vi.setSystemTime(at + 4_000);
    expect(await live.dispatchReviewReminders()).toBe(1);
    expect(await reminders()).toHaveLength(1);
  });
});
