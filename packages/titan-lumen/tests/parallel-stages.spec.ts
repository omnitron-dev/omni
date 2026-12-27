import { describe, expect, it } from 'vitest';
import {
  LiveEditService, type LiveReviewStage, type LiveWorkflowOptions, type LiveWorkflowWrite, type LumenAuthoringDatabase,
} from '../src/index.js';
import { createAuthoringFixture, hash, openAuthoringDatabase } from './authoring-fixture.js';

const author = { userId: 'author', roles: ['editor'] };
const publisher = { userId: 'press', roles: ['publisher'] };
const reviewer = (userId: string) => ({ userId, roles: ['math', 'peer'] });
const alice = reviewer('alice'), bob = reviewer('bob'), cho = reviewer('cho'), dan = reviewer('dan');
const copy = { userId: 'copy', roles: ['peer', 'copy'] };
const manuscript = '# Study', docId = 'study.md', key = { docId };
const base = { docId, baseRevision: 0, baseHash: hash(manuscript) };
const stage = { id: 'math', label: 'Peer review', roles: ['math'], reviewers: 3, quorum: 2,
  dueInMs: 100_000, remindBeforeMs: 1_000 };
const final = { id: 'style', label: 'Copy edit', roles: ['copy'], dueInMs: 200_000 };
const denied = { success: false, conflict: true };
const approve = (version: number, operationId = 'yes') => ({ ...base, version, operationId, action: 'approve' as const });
const stop = (version: number) => ({ ...base, version, operationId: 'stop', action: 'withdraw' as const });
const change = (version: number) => ({ ...base, version, operationId: 'request', action: 'requestChanges' as const, note: 'Revise' });
const swap = (from: string, to: string, version: number, operationId = 'swap') => ({ ...base, version,
  operationId, action: 'reassign' as const, stageId: 'math', previousReviewerId: from, reviewerId: to });
const press = (version: number) => ({ ...base, version, operationId: 'press', action: 'publish' as const });
const assigned = [alice, bob, cho, copy].map(actor => actor.userId);
function rules(users = [alice, bob, cho, dan, copy], list: LiveReviewStage[] = [stage, final]): LiveWorkflowOptions {
  return { authorRoles: ['editor'], reviewerRoles: ['peer'], publisherRoles: ['publisher'], publicRead: true,
    templates: [
      { id: 'brief', label: 'Brief communication', stages: [final] },
      { id: 'research', label: 'Research article', stages: list },
    ],
    resolveReviewers: ({ userIds, templateId, stageId, limit }) => {
      if (stageId === 'math' && templateId !== 'research') throw Error('Missing template');
      return users.filter(user => !userIds || userIds.includes(user.userId)).slice(0, limit);
    },
  };
}
async function send(live: LiveEditService, version = 0, reviewerIds = assigned): Promise<LiveWorkflowWrite> {
  const state = (await live.getLiveWorkflow(key, author, manuscript))!;
  return { ...base, version, action: 'submit', operationId: 'send-' + version,
    templateId: 'research', reviewPolicy: state.templates![1]!.reviewPolicy, reviewerIds };
}

describe('named routes with parallel review decisions', () => {
  it('keeps directory grants, stage order and acknowledgements scoped to the chosen template', async () => {
    const { live, manager, options } = await createAuthoringFixture({ workflow: rules() });
    const state = (await live.getLiveWorkflow(key, author, manuscript))!;
    expect(state).toMatchObject({ templateId: 'brief', templateLabel: 'Brief communication',
      stages: [{ reviewerId: null, status: 'pending' }] });
    expect(state.stages![0]).not.toHaveProperty('reviewers');
    expect(state.templates![1]!.stages[0]).toMatchObject({ reviewers: Array(3).fill({ reviewerId: null, status: 'pending' }),
      quorum: 2, dueInMs: 100_000 });
    const input = await send(live);
    const query = { docId, stageId: 'math', templateId: 'research' };
    expect(await live.listLiveReviewers(query, author, manuscript)).toMatchObject({ ...query,
      reviewPolicy: input.reviewPolicy, targets: [alice, bob, cho, dan].map(({ userId }) => ({ userId })) });
    for (const templateId of ['brief', undefined, 'missing']) {
      await expect(live.listLiveReviewers({ ...query, templateId }, author, manuscript)).rejects.toMatchObject({ code: 404 });
      expect(await live.writeLiveWorkflow({ ...input, templateId }, author, manuscript)).toEqual(denied);
    }
    expect(await live.writeLiveWorkflow({ ...input, reviewPolicy: state.reviewPolicy }, author, manuscript)).toEqual(denied);
    expect(await live.writeLiveWorkflow({ ...input, reviewerIds: assigned.slice(0, 3) }, author, manuscript)).toEqual(denied);
    expect(await live.getDocument(docId)).toBeUndefined();
    expect(await live.writeLiveWorkflow(input, author, manuscript)).toMatchObject({ version: 1 });
    expect(await live.writeLiveWorkflow({ ...input, templateId: 'brief' }, author)).toEqual(denied);
    expect((await live.getLiveWorkflow(key, alice))?.templates).toBeUndefined();
    expect(await live.listLiveReviewers(query, author)).toMatchObject({ targets: [{ userId: dan.userId }] });
    const changed = new LiveEditService({ ...options, workflow: rules(undefined, [{ ...stage, quorum: 1 }, final]) }, manager);
    expect(await changed.writeLiveWorkflow(approve(1), alice)).toEqual(denied);
    expect(await changed.writeLiveWorkflow(input, author)).toMatchObject({ version: 1 });
    expect(await changed.writeLiveWorkflow(stop(1), author)).toMatchObject({ status: 'draft' });
    expect((await changed.getLiveWorkflow(key, author))?.templates?.[1]?.reviewPolicy).not.toBe(input.reviewPolicy);
  });

  it('merges independent votes without crossing a quorum and pins idempotency to the submitted base', async () => {
    const users = [alice, bob, cho, dan, copy];
    const { live, options, filename } = await createAuthoringFixture({ workflow: rules(users) });
    const peer = new LiveEditService(options, (await openAuthoringDatabase(filename, false)).manager);
    expect(await live.writeLiveWorkflow(await send(live), author, manuscript)).toMatchObject({ version: 1 });
    for (const actor of [alice, bob, cho]) {
      expect(await peer.getLiveWorkflow(key, actor)).toMatchObject({ capabilities: { approve: true, requestChanges: true } });
      expect((await peer.listLiveInbox({}, actor)).items).toMatchObject([{ stageLabel: stage.label }]);
    }
    const vote = approve(1);
    const results = await Promise.all([live.writeLiveWorkflow(vote, alice), peer.writeLiveWorkflow(vote, bob)]);
    expect(results.map(result => result.success && result.version).sort()).toEqual([2, 3]);
    const later = results[0]!.success && results[0]!.version === 3 ? alice : bob;
    expect(await peer.writeLiveWorkflow(approve(2), later)).toEqual(denied);
    expect(await peer.writeLiveWorkflow(vote, later)).toEqual({ success: true, version: 3, status: 'submitted' });
    expect(await peer.writeLiveWorkflow(vote, cho)).toEqual(denied);
    expect(await peer.writeLiveWorkflow(approve(1, 'stale'), copy)).toEqual(denied);
    const { events } = await live.listLiveWorkflow(key, author);
    expect(events.map(e => e.version)).toEqual([3, 2, 1]);
    const dueAt = events[2]!.createdAt + stage.dueInMs;
    expect(events[1]!.stages![0]).toMatchObject({ version: null, status: 'current', dueAt });
    expect(events[0]).toMatchObject({ templateId: 'research', templateLabel: 'Research article',
      stages: [{ version: 3, status: 'approved', dueAt, remindAt: dueAt - 1000, reviewers: [
        { status: 'approved' }, { status: 'approved' }, { status: 'pending' },
      ] }, { version: null, status: 'current', dueAt: events[0]!.createdAt + final.dueInMs }] });
    for (const actor of [alice, bob, cho]) expect((await peer.listLiveInbox({}, actor)).items[0]).not.toHaveProperty('stageLabel');
    expect((await live.listLiveInbox({}, copy)).items[0]?.stageLabel).toBe(final.label);
    expect(await live.writeLiveWorkflow(approve(3), copy)).toMatchObject({ status: 'approved' });
    users.splice(users.indexOf(bob), 1);
    expect((await peer.getLiveWorkflow(key, publisher))?.capabilities.publish).toBe(false);
    expect(await live.writeLiveWorkflow(press(4), publisher)).toEqual(denied);
    users.push(bob);
    users.splice(users.indexOf(cho), 1);
    expect(await live.writeLiveWorkflow(press(4), publisher)).toMatchObject({ status: 'published' });
    expect(await peer.writeLiveWorkflow(vote, later)).toMatchObject({ version: 3, status: 'submitted' });
    expect((await peer.getPublishedDocument(docId))?.content).toBe(manuscript);
    expect((await peer.listLiveWorkflow({ ...key, limit: 1 }, author)).events[0]?.version).toBe(5);
  });

  it('fences all stale votes after a transfer including a return to the original seat', async () => {
    const { live } = await createAuthoringFixture({ workflow: rules() });
    await live.writeLiveWorkflow(await send(live), author, manuscript);
    const first = (await live.getLiveWorkflow(key, author))!.stages![0]!;
    expect(await live.writeLiveWorkflow(approve(1), alice)).toMatchObject({ version: 2 });
    expect((await live.listLiveInbox({}, alice)).items[0]).not.toHaveProperty('stageLabel');
    for (const member of [bob, cho]) {
      expect((await live.listLiveInbox({}, member)).items).toMatchObject([
        { version: 1, stageLabel: stage.label, dueAt: first.dueAt },
      ]);
    }
    expect(await live.writeLiveWorkflow(approve(2, 'extra'), alice)).toEqual(denied);
    expect(await live.writeLiveWorkflow(swap('alice', 'dan', 2), author)).toEqual(denied);
    expect(await live.writeLiveWorkflow(swap('bob', 'dan', 2), author)).toMatchObject({ version: 3 });
    expect(await live.writeLiveWorkflow(swap('bob', 'dan', 2), author)).toMatchObject({ version: 3 });
    expect((await live.listLiveInbox({}, bob)).items[0]).not.toHaveProperty('stageLabel');
    expect((await live.listLiveInbox({}, dan)).items).toMatchObject([{ version: 3, stageLabel: stage.label }]);
    expect(await live.writeLiveWorkflow(swap('cho', 'dan', 2), author)).toEqual(denied);
    expect(await live.writeLiveWorkflow(swap('dan', 'bob', 3, 'back'), author)).toMatchObject({ version: 4 });
    const back = (await live.listLiveInbox({}, bob)).items;
    expect(back).toMatchObject([{ version: 4, stageLabel: stage.label }, { version: 1 }]);
    expect(back[1]).not.toHaveProperty('stageLabel');
    expect((await live.listLiveInbox({}, dan)).items[0]).not.toHaveProperty('stageLabel');
    expect((await live.listLiveInbox({}, cho)).items).toMatchObject([{ version: 1, stageLabel: stage.label }]);
    expect(await live.writeLiveWorkflow(approve(1), bob)).toEqual(denied);
    expect(await live.writeLiveWorkflow(approve(2), cho)).toEqual(denied);
    expect((await live.getLiveWorkflow(key, bob))!.stages![0]!.dueAt).toBe(first.dueAt);
    expect(await live.writeLiveWorkflow(stop(4), author)).toMatchObject({ version: 5, status: 'draft' });
    expect((await live.listLiveInbox({}, cho)).items[0]).not.toHaveProperty('stageLabel');
    expect((await live.listLiveWorkflow(key, author)).events[0]?.stages?.[0]).toMatchObject({
      status: 'pending', reviewers: [{ status: 'approved' }, { status: 'pending' }, { status: 'pending' }],
    });
  });

  it('keeps an independent reviewer actionable when a peer votes during a directory lookup', async () => {
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const workflow = rules();
    const resolve = workflow.resolveReviewers!;
    workflow.resolveReviewers = async query => {
      if (query.author === bob.userId && query.userIds?.includes(bob.userId)) {
        entered.resolve();
        await resume.promise;
      }
      return resolve(query);
    };
    const { live } = await createAuthoringFixture({ workflow });
    await live.writeLiveWorkflow(await send(live), author, manuscript);
    const reading = live.getLiveWorkflow(key, bob);
    await entered.promise;
    try {
      expect(await live.writeLiveWorkflow(approve(1), alice)).toMatchObject({ version: 2 });
    } finally { resume.resolve(); }
    expect(await reading).toMatchObject({ version: 2, capabilities: { approve: true, requestChanges: true } });
  });

  it('retains the same task and reminder during partial votes without reviving either on a transfer back', async () => {
    const workflow = rules(undefined, [{ ...stage, remindBeforeMs: stage.dueInMs - 1 }]);
    const { live } = await createAuthoringFixture({ workflow });
    await live.writeLiveWorkflow(await send(live, 0, assigned.slice(0, 3)), author, manuscript);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(await live.dispatchReviewReminders()).toBe(3);
    expect(await live.writeLiveWorkflow(approve(1), alice)).toMatchObject({ version: 2, status: 'submitted' });
    const old = (await live.listLiveInbox({}, bob)).items;
    expect(old).toMatchObject([{ version: 1, reminder: true, stageLabel: stage.label }, { version: 1, stageLabel: stage.label }]);
    expect(await live.writeLiveWorkflow(swap('bob', 'dan', 2), author)).toMatchObject({ version: 3 });
    expect(await live.writeLiveWorkflow(swap('dan', 'bob', 3, 'back'), author)).toMatchObject({ version: 4 });
    expect(await live.dispatchReviewReminders()).toBe(0);
    const updated = (await live.listLiveInbox({}, bob)).items;
    expect(updated).toMatchObject([{ version: 4, stageLabel: stage.label }, { id: old[0]!.id }, { id: old[1]!.id }]);
    for (const item of updated.slice(1)) expect(item).not.toHaveProperty('stageLabel');
    expect(await live.writeLiveWorkflow(approve(4), bob)).toMatchObject({ status: 'approved' });
    expect((await live.listLiveInbox({}, cho)).items.every(item => !('stageLabel' in item))).toBe(true);
  });

  it('terminates the round immediately on a request for changes and admits only new votes after resubmission', async () => {
    const { live, manager } = await createAuthoringFixture({ workflow: rules() });
    await live.writeLiveWorkflow(await send(live), author, manuscript);
    expect(await live.writeLiveWorkflow(approve(1), alice)).toMatchObject({ version: 2 });
    expect(await live.writeLiveWorkflow(change(1), bob)).toMatchObject({ version: 3, status: 'changesRequested' });
    expect(await live.writeLiveWorkflow(approve(1), cho)).toEqual(denied);
    expect(await live.getLiveWorkflow(key, author)).toMatchObject({
      capabilities: { submit: true }, stages: [{ status: 'changesRequested', reviewers: [
        { status: 'approved' }, { status: 'changesRequested' }, { status: 'pending' },
      ] }, { status: 'pending' }],
    });
    expect(await live.writeLiveWorkflow(await send(live, 3), author)).toMatchObject({ version: 4 });
    expect(await live.writeLiveWorkflow(approve(2, 'late'), cho)).toEqual(denied);
    expect((await live.getLiveWorkflow(key, alice))!.capabilities.approve).toBe(true);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    await db.updateTable('lumen_workflow_events').set({ stage_record: null }).where('version', '=', 2).execute();
    await expect(live.listLiveWorkflow(key, author)).rejects.toThrow('integrity');
  });

  it('validates group limits, template identity and deadlines at startup', () => {
    const invalid = (rules: LiveWorkflowOptions) => expect(() => new LiveEditService({ corpusId: 'test', workflow: rules })).toThrow();
    for (const item of [{ reviewers: 9 }, { reviewers: 0 }, { quorum: 4 }, { quorum: 0 }, { quorum: 1.5 },
      { dueInMs: 0 }, { dueInMs: 365 * 86_400_000 + 1 }, { remindBeforeMs: 100_000 }, { dueInMs: undefined }])
      invalid(rules(undefined, [{ ...stage, ...item }]));
    invalid(rules(undefined, Array.from({ length: 6 }, (_, i) => ({ ...stage, id: 'group-' + i }))));
    invalid({ ...rules(), templates: [rules().templates![0]!, rules().templates![0]!] });
    invalid({ ...rules(), stages: [final] });
    invalid({ ...rules(), reminderIntervalMs: 999 });
  });
});
