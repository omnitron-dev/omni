import { describe, expect, it } from 'vitest';
import {
  LiveEditService, lumenStageMigration, type LiveEditActor, type LiveReviewerResolver,
  type LiveWorkflowOptions, type LiveWorkflowWrite, type LumenAuthoringDatabase,
} from '../src/index.js';
import { policyId } from '../src/live/stages.js';
import { requestHash } from '../src/live/workflow-policy.js';
import { admin, createAuthoringFixture, hash, openAuthoringDatabase } from './authoring-fixture.js';
import { asUser, createLumenFixture } from './netron-fixture.js';

const docId = 'article.md', key = { docId }, seed = '# Manuscript 🔬', base = { docId, baseRevision: 0, baseHash: hash(seed) };
const author = { userId: 'verified-editor', roles: ['staff'] };
const math = { userId: 'math', roles: ['reviewer', 'math'] };
const substitute = { ...math, userId: 'substitute' };
const publisher = { userId: 'publisher', roles: ['press'] };
const editor = { userId: 'copy', roles: ['reviewer', 'copy'] };
const conflict = { success: false, conflict: true };
const submitted = (version: number) => ({ success: true, status: 'submitted', version });
const approve = (version: number) => ({ ...base, version, action: 'approve' as const, operationId: 'review-' + version });
const publish = (version: number) => ({ ...base, version, action: 'publish' as const, operationId: 'publish-' + version });
const transfer = (version: number, reviewerId = substitute.userId, stageId = 'proof') => ({
  ...base, stageId, reviewerId, version, action: 'reassign' as const, operationId: 'transfer-' + version,
});
const withdraw = (version: number) => ({ ...base, version, action: 'withdraw' as const, operationId: 'stop-' + version });
const stages = [
  { id: 'proof', label: 'Check the proof', roles: ['math', 'admin'] },
  { id: 'final', label: 'Copy edit', roles: ['copy'] },
];
function policy(users: LiveEditActor[] = [math, editor, substitute, admin]): LiveWorkflowOptions {
  const resolveReviewers: LiveReviewerResolver = ({ userIds, query, limit }) =>
    users.filter(({ userId }) => userIds ? userIds.includes(userId) : userId.includes(query)).slice(0, limit);
  return { authorRoles: ['staff'], reviewerRoles: ['admin', 'reviewer'], publisherRoles: ['press'],
    stages, resolveReviewers, publicRead: true };
}

const submit: LiveWorkflowWrite = { ...base, action: 'submit', version: 0, operationId: 'send',
  reviewerIds: [math.userId, editor.userId], reviewPolicy: policyId(policy()) };

describe('assigned review stages', () => {
  it('accepts 009 assignments and retains the latest task across the first future transfer after upgrade', async () => {
    const secondEditor = { ...editor, userId: 'replacement' };
    const { live, manager } = await createAuthoringFixture({ workflow: policy([math, substitute, editor, secondEditor]) });
    await live.writeLiveWorkflow(submit, author, seed);
    expect(await live.writeLiveWorkflow(transfer(1), author)).toEqual(submitted(2));
    // Recreate the pre-upgrade wire shape and its original decision hashes.
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    const entries = await db.selectFrom('lumen_workflow_events').selectAll().execute();
    expect(entries).toHaveLength(2);
    for (const row of entries) {
      const original = JSON.parse(row.stage_record!);
      delete original.activeSince;
      const stage_record = JSON.stringify(original);
      await db.updateTable('lumen_workflow_events').where('version', '=', row.version)
        .set({ stage_record, request_hash: requestHash({ ...row, stage_record }) }).execute();
    }
    const before = await live.listLiveInbox({}, substitute);
    expect(before.items).toMatchObject([{ stageLabel: stages[0]!.label, version: 2 }]);
    expect(await live.writeLiveWorkflow(transfer(2, secondEditor.userId, 'final'), author)).toEqual(submitted(3));
    expect((await live.listLiveInbox({}, substitute)).items).toEqual(before.items);
    expect(await live.writeLiveWorkflow(approve(3), substitute)).toEqual(submitted(4));
    expect(await live.writeLiveWorkflow(approve(4), secondEditor)).toMatchObject({ status: 'approved' });
    expect(await live.writeLiveWorkflow(publish(5), publisher)).toMatchObject({ status: 'published' });
    expect(await live.getPublishedDocument(docId)).toMatchObject({ content: seed });
  });

  it('pins the ordered policy before the first claim and replays the original receipt after rotation', async () => {
    const users = [math, editor].map(user => ({ ...user, roles: ['reviewer', 'math', 'copy'] }));
    const rules = policy(users);
    const { live, manager, options } = await createAuthoringFixture({ workflow: rules });
    const original = (await live.getLiveWorkflow(key, author, seed))!;
    expect(original.reviewPolicy).toMatch(/^[\da-f]{64}$/);
    const command = { ...submit, reviewPolicy: original.reviewPolicy };
    const reordered = new LiveEditService({ ...options, workflow: { ...rules, stages: [...stages].reverse() } }, manager);
    const expanded = new LiveEditService({ ...options, workflow: { ...rules, stages: [
      { ...stages[0]!, roles: ['math', 'admin', 'additional'] }, stages[1]!,
    ] } }, manager);
    const next = (await reordered.getLiveWorkflow(key, author, seed))!;
    for (const peer of [reordered, expanded]) {
      const page = await peer.listLiveReviewers({ ...key, stageId: 'proof' }, author, seed);
      expect(page).toMatchObject({ version: 0, headRevision: 0, headHash: original.headHash,
        targets: [{ userId: math.userId }, { userId: editor.userId }] });
      expect(page.reviewPolicy).not.toBe(original.reviewPolicy);
      expect(page.reviewPolicy).toBe((await peer.getLiveWorkflow(key, author, seed))!.reviewPolicy);
      expect(await peer.writeLiveWorkflow(command, author, seed)).toEqual(conflict);
      expect(await peer.getDocument(docId)).toBeUndefined();
    }
    expect(await live.writeLiveWorkflow(command, author, seed)).toEqual(submitted(1));
    expect(await reordered.writeLiveWorkflow(command, author)).toEqual(submitted(1));
    expect(await reordered.writeLiveWorkflow({ ...command, reviewPolicy: next.reviewPolicy }, author)).toEqual(conflict);
    expect(await reordered.getLiveWorkflow(key, author)).toMatchObject({
      reviewPolicy: original.reviewPolicy, capabilities: { reassign: false, withdraw: true },
    });
    expect(await reordered.writeLiveWorkflow(withdraw(1), author)).toMatchObject({ status: 'draft' });
    expect((await reordered.getLiveWorkflow(key, author))!.reviewPolicy).toBe(next.reviewPolicy);
    expect(await reordered.writeLiveWorkflow({ ...command, version: 2, operationId: 'new', reviewPolicy: next.reviewPolicy }, author))
      .toEqual(submitted(3));
    expect(await reordered.writeLiveWorkflow(command, author)).toEqual(submitted(1));
    expect((await reordered.listLiveWorkflow(key, author)).events.map(row => row.version)).toEqual([3, 2, 1]);
  });

  it('rechecks source access if the author withdraws and restricts the text during a directory call', async () => {
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const rules = policy();
    const resolveReviewers: LiveReviewerResolver = async input => {
      if (input.author === math.userId) {
        entered.resolve();
        await resume.promise;
      }
      return rules.resolveReviewers!(input);
    };
    const { live } = await createAuthoringFixture({ workflow: { ...rules, resolveReviewers } });
    expect(await live.writeLiveWorkflow(submit, author, seed)).toEqual(submitted(1));
    const waiting = live.getLiveWorkflow(key, math);
    await entered.promise;
    try {
      expect(await live.writeLiveWorkflow(withdraw(1), author)).toMatchObject({ status: 'draft' });
      expect(await live.applyEdit({ ...base, mode: 'replace', patch: '---\naccess: internal\n---\nPrivate' }, author))
        .toMatchObject({ success: true });
    } finally { resume.resolve(); }
    await expect(waiting).rejects.toMatchObject({ code: 403 });
  });

  it('rejects a damaged intermediate assignment from the publication reader, history and edit guard', async () => {
    const { live, manager } = await createAuthoringFixture({ workflow: policy() });
    expect(await live.writeLiveWorkflow(submit, author, seed)).toEqual(submitted(1));
    await live.writeLiveWorkflow(transfer(1), author);
    await live.writeLiveWorkflow(approve(2), substitute);
    await live.writeLiveWorkflow(approve(3), editor);
    expect(await live.writeLiveWorkflow(publish(4), publisher)).toMatchObject({ status: 'published' });
    expect(await live.getPublishedDocument(docId)).toMatchObject({ content: seed });
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    await db.updateTable('lumen_workflow_events').set({ stage_record: null }).where('version', '=', 2).execute();
    await expect(live.getPublishedDocument(docId)).rejects.toThrow('Incomplete publication history');
    await expect(live.listLiveWorkflow({ docId, limit: 1 }, author)).rejects.toThrow('integrity');
    await expect(live.applyEdit({ ...base, patch: 'bypass' }, author)).rejects.toThrow('integrity');
  });
  it('protects legacy approvals and immutable publications during an explicit schema and policy upgrade', async () => {
    const { stages: _stages, resolveReviewers: _directory, ...legacy } = policy();
    const { live, options, manager } = await createAuthoringFixture({ workflow: legacy });
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    await lumenStageMigration.down!(db);
    const original = { ...submit, reviewerIds: undefined, reviewPolicy: undefined };
    expect(await live.writeLiveWorkflow(original, author, seed)).toEqual(submitted(1));
    expect(await live.writeLiveWorkflow(approve(1), math)).toMatchObject({ status: 'approved' });
    expect(await live.writeLiveWorkflow(publish(2), publisher)).toMatchObject({ status: 'published' });
    const other = { ...original, docId: 'unfinished.md' };
    await live.writeLiveWorkflow(other, author, seed);
    await live.writeLiveWorkflow({ ...approve(1), docId: other.docId }, math);
    await lumenStageMigration.up(db);
    const current = new LiveEditService({ ...options, workflow: policy() }, manager);
    expect(await current.getPublishedDocument(docId)).toMatchObject({ hash: base.baseHash });
    expect(await current.writeLiveWorkflow(approve(1), math)).toMatchObject({ status: 'approved' });
    expect(await current.writeLiveWorkflow({ ...publish(2), docId: other.docId }, publisher)).toEqual(conflict);
    expect(await current.writeLiveWorkflow({ ...withdraw(2), docId: other.docId }, author)).toMatchObject({ status: 'draft' });
    expect(await current.writeLiveWorkflow({ ...submit, docId: other.docId, operationId: 'staged', version: 3 }, author))
      .toEqual(submitted(4));
    expect(await live.writeLiveWorkflow({ ...approve(4), docId: other.docId }, math)).toEqual(conflict);
  });

  it('bounds reassignment work yet keeps the round withdrawable and pagination verifiable', async () => {
    const { live } = await createAuthoringFixture({ workflow: policy() });
    await live.writeLiveWorkflow(submit, author, seed);
    for (let version = 1; version <= 16; version++) {
      const target = version % 2 ? substitute : math;
      expect(await live.writeLiveWorkflow(transfer(version, target.userId), author)).toEqual(submitted(version + 1));
    }
    expect(await live.getLiveWorkflow(key, author)).toMatchObject({ capabilities: { withdraw: true, reassign: false } });
    expect(await live.writeLiveWorkflow(transfer(17), author)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(approve(17), math)).toEqual(submitted(18));
    expect(await live.writeLiveWorkflow(approve(18), editor)).toMatchObject({ status: 'approved' });
    expect(await live.writeLiveWorkflow(withdraw(19), author)).toMatchObject({ status: 'draft' });
    expect((await live.listLiveWorkflow({ ...key, limit: 1 }, author)).events[0]?.action).toBe('withdraw');
  });

  it('requires an independent directory match and full Markdown access at the point of submission', async () => {
    const own = { ...math, roles: [...math.roles, 'staff'] };
    const { live } = await createAuthoringFixture({ workflow: policy([own, editor, substitute]) });
    const claim = { ...base, mode: 'replace' as const, patch: 'Edited' };
    await live.applyEdit(claim, own, seed);
    const next = { ...submit, baseRevision: 1, baseHash: hash(claim.patch) };
    expect(await live.writeLiveWorkflow(next, author)).toEqual(conflict);
    const targets = await live.listLiveReviewers({ ...key, stageId: 'proof' }, author);
    expect(targets.targets).toEqual([{ userId: substitute.userId }]);
    const secret = '---\naccess: internal\n---\nPrivate';
    expect(await live.writeLiveWorkflow({ ...submit, docId: 'internal.md', baseHash: hash(secret) }, author, secret)).toEqual(conflict);
    expect(await live.getDocument('internal.md')).toBeUndefined();
  });
  it('uses verified Netron assignments, delivers only the active task and preserves exact intermediate approvals', async () => {
    const { live, options, filename } = await createAuthoringFixture({ workflow: policy() });
    const peer = new LiveEditService(options, (await openAuthoringDatabase(filename, false)).manager);
    const service = createLumenFixture({ [docId]: seed }, {}, live);
    const alice = await asUser(service, 'editor'), bob = await asUser(service, 'admin');
    const query = { docId, stageId: 'proof', query: 'admin' };
    expect(await alice.listLiveReviewers(query)).toEqual({ ...key, stageId: 'proof', reviewPolicy: submit.reviewPolicy,
      targets: [{ userId: admin.userId }], version: 0, headRevision: 0, headHash: base.baseHash });
    await expect(bob.listLiveReviewers(query)).rejects.toMatchObject({ code: 404 });
    await expect((await asUser(service, 'reader')).listLiveReviewers(query)).rejects.toMatchObject({ code: 403 });
    const send = { ...submit, reviewerIds: [admin.userId, editor.userId] };
    expect(await alice.writeLiveWorkflow(send)).toEqual(submitted(1));
    expect(await peer.writeLiveWorkflow(send, author)).toEqual(submitted(1));
    expect(await peer.writeLiveWorkflow(submit, author)).toEqual(conflict);
    expect((await bob.listLiveInbox({})).items).toMatchObject([{ action: 'submit', stageLabel: stages[0]!.label }]);
    expect((await peer.listLiveInbox({}, editor)).items).toHaveLength(0);
    expect(await peer.writeLiveWorkflow(approve(1), editor)).toEqual(conflict);
    expect(await bob.writeLiveWorkflow(approve(1))).toEqual(submitted(2));
    expect((await bob.listLiveInbox({})).items[0]).not.toHaveProperty('stageLabel');
    expect((await peer.listLiveInbox({}, editor)).items).toMatchObject([{ action: 'approve', stageLabel: stages[1]!.label }]);
    expect(await peer.getLiveWorkflow(key, editor)).toMatchObject({ status: 'submitted', capabilities: { approve: true },
      stages: [{ status: 'approved', version: 2, reviewerId: admin.userId },
        { status: 'current', version: null, reviewerId: editor.userId }] });
    expect(await peer.writeLiveWorkflow(publish(2), publisher)).toEqual(conflict);
    expect(await bob.writeLiveWorkflow(approve(2))).toEqual(conflict);
    expect(await alice.writeLiveWorkflow(transfer(2))).toEqual(conflict);
    expect(await peer.writeLiveWorkflow(approve(2), editor)).toEqual({ success: true, version: 3, status: 'approved' });
    expect(await live.getPublishedDocument(docId)).toBeNull();
    expect(await peer.writeLiveWorkflow(publish(3), publisher)).toMatchObject({ status: 'published' });
    expect(await alice.getPublishedDocument(docId)).toMatchObject({ content: seed });
    expect(await peer.writeLiveWorkflow(approve(1), admin)).toEqual(submitted(2));
    expect((await live.listLiveInbox({}, editor)).items).toHaveLength(1);
    expect((await bob.listLiveWorkflow({ docId, limit: 1 })).events).toMatchObject([{ action: 'publish',
      stages: [{ version: 2, status: 'approved' }, { version: 3, status: 'approved' }] }]);
    expect((await bob.listLiveWorkflow({ docId, beforeVersion: 3, limit: 1 })).events)
      .toMatchObject([{ action: 'approve', stages: [{ status: 'approved' }, { status: 'current' }] }]);
  });

  it('transfers responsibility without moving the text and rechecks all directory grants before publication', async () => {
    const users = [math, substitute, editor];
    const { live } = await createAuthoringFixture({ workflow: policy(users) });
    expect(await live.writeLiveWorkflow(submit, author, seed)).toEqual(submitted(1));
    expect(await live.writeLiveWorkflow(transfer(1), math)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(transfer(1, editor.userId), author)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(transfer(1), author)).toEqual(submitted(2));
    expect(await live.writeLiveWorkflow(transfer(1), author)).toEqual(submitted(2));
    expect(await live.writeLiveWorkflow(transfer(1, 'other'), author)).toEqual(conflict);
    expect((await live.listLiveInbox({}, substitute)).items).toMatchObject([{ action: 'reassign', stageLabel: stages[0]!.label }]);
    expect((await live.listLiveInbox({}, math)).items[0]).not.toHaveProperty('stageLabel');
    expect(await live.writeLiveWorkflow(approve(1), math)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(approve(2), math)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(approve(2), { ...substitute, roles: ['reviewer'] })).toEqual(conflict);
    users.splice(users.indexOf(substitute), 1);
    expect(await live.getLiveWorkflow(key, substitute)).toMatchObject({ capabilities: { approve: false, requestChanges: false } });
    expect(await live.writeLiveWorkflow(approve(2), substitute)).toEqual(conflict);
    users.push(substitute);
    expect(await live.writeLiveWorkflow(approve(2), substitute)).toEqual(submitted(3));
    expect(await live.writeLiveWorkflow(approve(3), editor)).toMatchObject({ status: 'approved' });
    users.pop();
    expect(await live.getLiveWorkflow(key, publisher)).toMatchObject({ capabilities: { publish: false } });
    expect(await live.writeLiveWorkflow(publish(4), publisher)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(withdraw(4), author)).toMatchObject({ status: 'draft', version: 5 });
    expect(await live.getLiveWorkflow(key, author)).toMatchObject({ stages: [
      { status: 'pending', reviewerId: null }, { status: 'pending', reviewerId: null },
    ] });
    expect(await live.getPublishedDocument(docId)).toBeNull();
    expect(await live.getDocument(docId)).toMatchObject({ revision: 0, hash: base.baseHash });
  });

  it('rejects incomplete, repeated, ineligible and self assignments before claiming the original', async () => {
    const self = { ...author, roles: ['reviewer', 'math', 'staff'] };
    const { live } = await createAuthoringFixture({ workflow: policy([math, self, editor]) });
    expect((await live.listLiveReviewers({ ...key, stageId: 'proof' }, self, seed)).targets).toEqual([{ userId: math.userId }]);
    expect(await live.writeLiveWorkflow({ ...submit, reviewerIds: undefined, reviewPolicy: undefined }, self, seed)).toEqual(conflict);
    for (const ids of [[math.userId], ['missing', editor.userId], [self.userId, editor.userId], [editor.userId, math.userId]])
      expect(await live.writeLiveWorkflow({ ...submit, reviewerIds: ids }, self, seed)).toEqual(conflict);
    for (const reviewPolicy of [undefined, 'invalid', 'a'.repeat(63)])
      await expect(live.writeLiveWorkflow({ ...submit, reviewPolicy }, self, seed)).rejects.toMatchObject({ code: 400 });
    for (const command of [{ ...submit, reviewerIds: undefined }, transfer(1), approve(1), withdraw(1), publish(1)])
      await expect(live.writeLiveWorkflow({ ...command, reviewPolicy: submit.reviewPolicy }, self, seed))
        .rejects.toMatchObject({ code: 400 });
    for (const ids of [[], ['a', 'a'], ['bad\n', 'b'], ['a'.repeat(257), 'b']])
      await expect(live.writeLiveWorkflow({ ...submit, reviewerIds: ids }, self, seed)).rejects.toMatchObject({ code: 400 });
    await expect(live.writeLiveWorkflow({ ...submit, stageId: 'final' }, self, seed)).rejects.toMatchObject({ code: 400 });
    await expect(live.listLiveReviewers({ ...key, stageId: 'proof', limit: 51 }, self, seed)).rejects.toMatchObject({ code: 400 });
    expect(await live.getDocument(docId)).toBeUndefined();
    expect(() => new LiveEditService({ corpusId: 'bad', workflow: { ...policy(), resolveReviewers: undefined } })).toThrow();
  });

  it('resets approvals after requested changes, preserves history on policy change and keeps withdrawal available', async () => {
    const { live, manager, options } = await createAuthoringFixture({ workflow: policy() });
    expect(await live.writeLiveWorkflow(submit, author, seed)).toEqual(submitted(1));
    await live.writeLiveWorkflow(approve(1), math);
    const request = { ...approve(2), action: 'requestChanges' as const, note: 'Revise citations' };
    expect(await live.writeLiveWorkflow(request, editor)).toMatchObject({ status: 'changesRequested' });
    expect(await live.writeLiveWorkflow({ ...submit, version: 3, operationId: 'again' }, author)).toEqual(submitted(4));
    expect(await live.getLiveWorkflow(key, math)).toMatchObject({ capabilities: { approve: true },
      stages: [{ status: 'current', version: null }, { status: 'pending', version: null }] });
    const changed = new LiveEditService({ ...options, workflow: { ...policy(), stages: stages.slice(0, 1) } }, manager);
    expect(await changed.getLiveWorkflow(key, math)).toMatchObject({ capabilities: { approve: false } });
    expect(await changed.writeLiveWorkflow(approve(4), math)).toEqual(conflict);
    expect(await changed.writeLiveWorkflow(withdraw(4), author)).toMatchObject({ status: 'draft' });
    expect((await changed.listLiveWorkflow(key, author)).events[2]?.stages).toMatchObject([
      { status: 'approved' }, { status: 'changesRequested' },
    ]);
    expect((await changed.getLiveWorkflow(key, author))!.stages).toHaveLength(1);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    await expect(lumenStageMigration.down!(db)).rejects.toThrow('Cannot discard');
  });
});
