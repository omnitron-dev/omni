import { describe, expect, it } from 'vitest';
import { LiveEditService, type LiveEditActor, type LiveWorkflowOptions, type LiveWorkflowWrite,
  type LumenAuthoringDatabase } from '../src/index.js';
import { requestHash, workflowPolicy } from '../src/live/workflow-policy.js';
import { admin, createAuthoringFixture, hash, openAuthoringDatabase } from './authoring-fixture.js';
import { asUser, createLumenFixture } from './netron-fixture.js';

const seed = '# Review', docId = 'review.md', key = { docId };
const base = { ...key, baseRevision: 0, baseHash: hash(seed) };
const author = { userId: 'verified-editor', roles: ['staff', 'peer'] };
const member = (userId: string): LiveEditActor => ({ userId, roles: ['peer'] });
const a = member('alice'), b = member('bob'), c = member('carol'), d = member('dave'), e = member('ellen');
const first = { id: 'proof', label: 'Evidence', roles: ['peer', 'admin'], dueInMs: 60_000,
  remindBeforeMs: 30_000, escalateAfterMs: 50_000 };
const query = { ...key, stageId: first.id, purpose: 'delegate' as const };
const conflict = { success: false, conflict: true };
const success = (version: number) => ({ success: true, version, status: 'submitted' });
const vote = (version: number) => ({ ...base, version, action: 'approve' as const, operationId: 'approve-' + version });
const give = (version: number, recipient: LiveEditActor, stageId = first.id) => ({
  ...base, version, stageId, reviewerId: recipient.userId, action: 'delegate' as const,
  operationId: 'delegate-' + version, note: 'Travel until next month',
});
const transfer = (version: number, recipient: LiveEditActor, previous?: LiveEditActor) => ({
  ...base, version, action: 'reassign' as const, operationId: 'assign-' + version,
  stageId: first.id, reviewerId: recipient.userId, previousReviewerId: previous?.userId,
});

function rules(users = [author, admin, a, b, c, d, e]): LiveWorkflowOptions {
  return { allowDelegation: true, authorRoles: ['staff'], publisherRoles: ['staff'], reviewerRoles: ['peer', 'admin'],
    stages: [first], resolveEscalations: () => [author], publicRead: true,
    resolveReviewers: ({ userIds, limit }) => users.filter(user => !userIds || userIds.includes(user.userId)).slice(0, limit),
  };
}
async function submission(live: LiveEditService, actors: LiveEditActor[], version = 0): Promise<LiveWorkflowWrite> {
  const { reviewPolicy, templateId } = (await live.getLiveWorkflow(key, author, seed))!;
  return { ...base, version, action: 'submit', operationId: 'start-' + version, reviewerIds: actors.map(u => u.userId),
    reviewPolicy, templateId };
}

describe('review delegation', () => {
  it('infers the acting reviewer over Netron and retains an exact receipt and decision history after publication', async () => {
    const { live, manager, options, filename } = await createAuthoringFixture({ workflow: rules([admin, author, b]) });
    const service = createLumenFixture({ [docId]: seed }, {}, live);
    const writer = await asUser(service, 'editor'), reviewer = await asUser(service, 'admin');
    expect(await writer.writeLiveWorkflow(await submission(live, [admin]))).toEqual(success(1));
    const state = (await reviewer.getLiveWorkflow(key))!;
    expect(state.capabilities).toMatchObject({ delegate: true, reassign: false, approve: true });
    await expect(writer.listLiveReviewers(query)).rejects.toMatchObject({ code: 404 });
    await expect(reviewer.listLiveReviewers({ ...key, stageId: first.id })).rejects.toMatchObject({ code: 404 });
    expect(await reviewer.listLiveReviewers(query)).toMatchObject({ ...query, version: 1, targets: [{ userId: b.userId }] });
    const command = give(1, b);
    for (const note of [undefined, '', ' ', 'a'.repeat(2001)])
      await expect(reviewer.writeLiveWorkflow({ ...command, note })).rejects.toMatchObject({ code: 400 });
    await expect(reviewer.writeLiveWorkflow({ ...command, previousReviewerId: admin.userId })).rejects.toMatchObject({ code: 400 });
    expect(await writer.writeLiveWorkflow(command)).toEqual(conflict);
    expect(await reviewer.writeLiveWorkflow(command)).toEqual(success(2));
    expect(await reviewer.writeLiveWorkflow({ ...command, note: 'Altered' })).toEqual(conflict);
    expect(await reviewer.writeLiveWorkflow(give(1, c))).toEqual(conflict);
    expect(await reviewer.writeLiveWorkflow(give(1, b, 'other'))).toEqual(conflict);
    expect(await reviewer.writeLiveWorkflow(vote(2))).toEqual(conflict);
    const replacement = (await live.getLiveWorkflow(key, b))!;
    expect(replacement.capabilities).toMatchObject({ approve: true, delegate: false });
    expect(replacement.stages![0]).toEqual({ ...state.stages![0], reviewerId: b.userId });
    expect((await live.listLiveInbox({}, b)).items).toMatchObject([{ action: 'delegate', version: 2, stageLabel: first.label }]);
    expect((await live.listLiveInbox({}, admin)).items[0]).not.toHaveProperty('stageLabel');
    expect(await live.writeLiveWorkflow(vote(2), b)).toMatchObject({ status: 'approved' });
    expect(await writer.writeLiveWorkflow({ ...base, version: 3, action: 'publish', operationId: 'publish' }))
      .toMatchObject({ status: 'published' });
    const peer = new LiveEditService(options, (await openAuthoringDatabase(filename, false)).manager);
    expect(await peer.writeLiveWorkflow(command, admin)).toEqual(success(2));
    expect((await peer.getPublishedDocument(docId))?.content).toBe(seed);
    expect((await reviewer.listLiveWorkflow({ ...key, limit: 1, beforeVersion: 3 })).events).toMatchObject([{
      version: 2, note: command.note, action: 'delegate', author: admin.userId, stageId: first.id, reviewerId: b.userId,
    }]);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    const row = await db.selectFrom('lumen_workflow_events').selectAll().where('version', '=', 2).executeTakeFirstOrThrow();
    const tampered = { ...row, author: c.userId };
    await db.updateTable('lumen_workflow_events').set({ author: c.userId, request_hash: requestHash(tampered) })
      .where('version', '=', 2).execute();
    await expect(peer.getPublishedDocument(docId)).rejects.toThrow('Incomplete publication history');
  });

  it('isolates parallel seats, preserves counted votes and forbids chains, current and former assignees', async () => {
    const group = { ...first, reviewers: 3, quorum: 2 };
    const { live } = await createAuthoringFixture({ workflow: {
      ...rules(), stages: undefined, templates: [{ id: 'journal', label: 'Research article', stages: [
        group, { id: 'copy', label: 'Copy', roles: ['peer'] },
      ] }],
    } });
    const start = await submission(live, [a, b, c, e]);
    expect(await live.writeLiveWorkflow(start, author, seed)).toEqual(success(1));
    expect(await live.writeLiveWorkflow(vote(1), a)).toEqual(success(2));
    const route = { ...query, templateId: 'journal' };
    for (const actor of [a, e, d]) await expect(live.listLiveReviewers(route, actor)).rejects.toMatchObject({ code: 404 });
    await expect(live.listLiveReviewers({ ...route, stageId: 'copy' }, b)).rejects.toMatchObject({ code: 404 });
    await expect(live.listLiveReviewers(query, b)).rejects.toMatchObject({ code: 404 });
    expect(await live.writeLiveWorkflow(give(2, d, 'copy'), e)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(give(2, d), a)).toEqual(conflict);
    for (const target of [a, b, c, e, author]) expect(await live.writeLiveWorkflow(give(2, target), b)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(give(2, d), b)).toEqual(success(3));
    expect(await live.writeLiveWorkflow(vote(2), c)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(give(3, admin), d)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(give(3, b), c)).toEqual(conflict);
    expect((await live.listLiveReviewers(route, c)).targets).toEqual([{ userId: admin.userId }]);
    expect(await live.writeLiveWorkflow(transfer(3, b, d), author)).toEqual(success(4));
    expect(await live.writeLiveWorkflow(give(4, admin), b)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(give(4, admin), c)).toEqual(success(5));
    expect((await live.getLiveWorkflow(key, b))!.stages![0]!.reviewers).toMatchObject([
      { reviewerId: a.userId, status: 'approved', version: 2 },
      { reviewerId: b.userId, status: 'current', activeSince: 4 },
      { reviewerId: admin.userId, status: 'current', activeSince: 5 },
    ]);
    expect(await live.writeLiveWorkflow(vote(5), b)).toEqual(success(6));
    expect(await live.writeLiveWorkflow(give(6, d, 'copy'), e)).toEqual(conflict);
    expect(await live.writeLiveWorkflow({ ...base, version: 6, action: 'withdraw', operationId: 'stop' }, author))
      .toMatchObject({ status: 'draft' });
    await live.writeLiveWorkflow(await submission(live, [a, b, c, e], 7), author);
    expect(await live.writeLiveWorkflow(give(8, d), b)).toEqual(success(9));
  });

  it('requires host opt-in and stable directory authorization on both sides of a lookup and write', async () => {
    const users = [a, b, c];
    const policy = rules(users);
    const { live, manager, options } = await createAuthoringFixture({ workflow: { ...policy, allowDelegation: false } });
    const command = give(1, b);
    await live.writeLiveWorkflow(await submission(live, [a]), author, seed);
    expect((await live.getLiveWorkflow(key, a))!.capabilities.delegate).toBeFalsy();
    expect(await live.writeLiveWorkflow(command, a)).toEqual(conflict);
    await expect(live.listLiveReviewers(query, a)).rejects.toMatchObject({ code: 404 });
    for (const request of ['lookup', 'commit']) {
      const paused = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
      const guarded = new LiveEditService({ ...options, workflow: {
        ...policy, resolveReviewers: async input => {
          if (input.purpose === 'delegate') { paused.resolve(); await resume.promise; }
          return policy.resolveReviewers!(input);
        },
      } }, manager);
      const response = request === 'commit' ? guarded.writeLiveWorkflow(command, a) : guarded.listLiveReviewers(query, a);
      await paused.promise;
      users.splice(users.indexOf(a), 1);
      resume.resolve();
      if (request === 'commit') expect(await response).toEqual(conflict);
      else await expect(response).rejects.toMatchObject({ code: 404 });
      expect((await guarded.getLiveWorkflow(key, a))?.capabilities.delegate).toBe(false);
      users.push(a);
    }
    users.splice(users.indexOf(b), 1);
    const enabled = new LiveEditService({ ...options, workflow: policy }, manager);
    expect(await enabled.writeLiveWorkflow(command, a)).toEqual(conflict);
    expect(await enabled.writeLiveWorkflow(command, { ...a, roles: ['staff'] })).toEqual(conflict);
    expect((await live.getLiveWorkflow(key, author))!.version).toBe(1);
  });

  it('validates opt-in configuration and freezes route designer grants', () => {
    const policy = rules();
    expect(() => workflowPolicy({ ...policy, resolveEscalations: undefined })).toThrow('escalation');
    expect(() => workflowPolicy({ ...policy, allowDelegation: 1 as unknown as boolean })).toThrow();
    const roles = ['staff'];
    expect(() => workflowPolicy({ ...policy, routeDesigner: { roles } })).toThrow();
    const named = { ...policy, stages: undefined, templates: [{ id: 'brief', label: 'Brief', stages: [first] }] };
    const configured = workflowPolicy({ ...named, routeDesigner: { roles, scheduling: false } })!;
    roles.push('guest');
    expect(configured.routeDesigner!.roles).toEqual(['staff']);
    expect(Object.isFrozen(configured.routeDesigner!.roles)).toBe(true);
    expect(() => workflowPolicy({ ...named, routeDesigner: { roles: [] } })).toThrow();
    expect(() => workflowPolicy({ ...named, routeDesigner: { roles, scheduling: 1 as unknown as boolean } })).toThrow();
  });
});
