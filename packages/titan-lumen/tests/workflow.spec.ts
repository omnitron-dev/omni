import { describe, expect, it, vi } from 'vitest';
import { sql } from '@omnitron-dev/titan-database';
import { AccessFilterService, LiveEditService, lumenWorkflowMigration, type LiveWorkflowAction, type LumenAuthoringDatabase } from '../src/index.js';
import { admin, createAuthoringFixture, hash, openAuthoringDatabase } from './authoring-fixture.js';
import { asUser, createLumenFixture, mcpFor } from './netron-fixture.js';

const docId = 'proof.md', seed = '# Previous proof\n\nTheorem 🔬';
const key = { docId };
const author = { userId: 'verified-editor', roles: ['staff'] };
const reviewer = { userId: 'independent', roles: ['reviewer'] };
const publisher = { userId: 'publisher', roles: ['publisher'] };
const workflow = { authorRoles: ['staff'], reviewerRoles: ['admin', 'reviewer'], publisherRoles: ['admin', 'publisher'] };
const head = (baseRevision = 0, text = seed) => ({ docId, baseRevision, baseHash: hash(text) });
const change = (action: LiveWorkflowAction, version: number, revision = 0, text = seed) =>
  ({ ...head(revision, text), version, action, operationId: action + '-' + version });
const conflict = { success: false, conflict: true };
const blocked = { ...conflict, workflowBlocked: true };
const proposal = { ...head(), operationId: 'comment', action: 'propose' as const,
  from: 2, to: 10, quote: 'Previous', patch: 'Another' };

describe('reviewed document publication', () => {
  it('requires verified readers by default and honors stricter host grants on every view', async () => {
    const { live } = await createAuthoringFixture({ workflow });
    const service = createLumenFixture({}, {}, live);
    const strict = createLumenFixture({}, { accessFilter: { grants: { staff: [] } } }, live);
    const anonymous = await asUser(service), staff = await asUser(service, 'staff');
    const restricted = await asUser(strict, 'staff');
    for (const text of [seed, '---\naccess: internal\n---\n\nStaff dossier']) {
      const file = text === seed ? docId : 'staff.md';
      const action = (kind: LiveWorkflowAction, version: number) => ({ ...change(kind, version, 0, text), docId: file });
      expect(await live.writeLiveWorkflow(action('submit', 0), author, text)).toMatchObject({ success: true });
      expect(await live.writeLiveWorkflow(action('approve', 1), admin)).toMatchObject({ success: true });
      expect(await live.writeLiveWorkflow(action('publish', 2), admin)).toMatchObject({ success: true });
      expect(await anonymous.getPublishedDocument(file)).toBeNull();
      expect(await anonymous.getDocument(file)).toBeNull();
      expect(await staff.getPublishedDocument(file)).toMatchObject({ content: text });
      expect(await staff.getDocument(file)).toBe(text);
    }
    expect(await restricted.getPublishedDocument('staff.md')).toBeNull();
    expect(await restricted.getDocument('staff.md')).toBeNull();
    expect(await restricted.search('dossier')).toEqual([]);
    expect(await restricted.search('proof')).toMatchObject([{ path: docId }]);
    expect((await (await mcpFor(strict)).readResource('lumen://corpus/staff.md', 'staff')).content).toBeUndefined();
    expect((await staff.search('dossier'))[0]?.path).toBe('staff.md');
  });

  it('intersects host and authoring access on current and historical report sources', async () => {
    const { live, manager, options } = await createAuthoringFixture({ workflow: { ...workflow, publisherRoles: ['staff'] } });
    const accessFilter = { grants: { staff: [] } };
    const ordinary = await asUser(createLumenFixture({}, {}, live), 'editor');
    const strictHost = await asUser(createLumenFixture({}, { accessFilter }, live), 'editor');
    const strictStore = new LiveEditService(options, manager, new AccessFilterService(accessFilter));
    const strictAuthoring = await asUser(createLumenFixture({}, {}, strictStore), 'editor');
    const hidden = '---\naccess: internal\n---\n\nInternal report';
    for (const [file, initial, updated] of [
      ['historical.md', hidden, seed], ['current.md', seed, hidden], ['visible.md', seed, 'New draft'],
    ] as const) {
      for (const [version, action] of (['submit', 'withdraw'] as const).entries()) {
        const request = { ...change(action, version, 0, initial), docId: file };
        expect(await live.writeLiveWorkflow(request, author, initial)).toMatchObject({ success: true });
      }
      expect(await live.applyEdit({ ...head(0, initial), docId: file, mode: 'replace', patch: updated }, author))
        .toMatchObject({ success: true });
    }
    expect(await ordinary.getLiveReviewOverview({})).toMatchObject({ documents: 3, reviewedDocuments: 3, withdrawn: 3 });
    for (const restricted of [strictHost, strictAuthoring]) {
      expect(await restricted.getLiveReviewOverview({})).toMatchObject({ documents: 2, reviewedDocuments: 1, withdrawn: 1 });
      expect(await restricted.getLiveReviewAnalytics({ docId: 'visible.md' })).toMatchObject({ rounds: [{ outcome: 'withdrawn' }] });
      await expect(restricted.getLiveReviewAnalytics({ docId: 'current.md' })).rejects.toMatchObject({ code: 403 });
      await expect(restricted.getLiveReviewAnalytics({ docId: 'historical.md' })).rejects.toMatchObject({ code: 404 });
    }
    expect(await ordinary.getLiveReviewAnalytics({ docId: 'historical.md' })).toMatchObject({ rounds: [{ outcome: 'withdrawn' }] });
  });

  it('refuses an altered decision, a broken approval chain, and a downgrade that discards the ledger', async () => {
    const { live, manager } = await createAuthoringFixture({ workflow });
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    await live.writeLiveWorkflow(change('submit', 0), author, seed);
    await live.writeLiveWorkflow(change('approve', 1), reviewer);
    await live.writeLiveWorkflow(change('publish', 2), publisher);
    expect(await live.getPublishedDocument(docId, author)).toMatchObject({ hash: hash(seed) });
    await expect(lumenWorkflowMigration.down!(db)).rejects.toThrow('Cannot discard');
    await db.updateTable('lumen_workflow_events').set({ hash: hash('wrong') }).where('version', '=', 2).execute();
    await expect(live.getPublishedDocument(docId, author)).rejects.toThrow('Incomplete publication history');
    await expect(live.listLiveWorkflow({ docId, limit: 1 }, author)).rejects.toThrow('integrity');
    await expect(live.getLiveWorkflow(key, author)).rejects.toThrow('integrity');
    await db.deleteFrom('lumen_workflow_events').where('version', '=', 2).execute();
    await expect(live.readCorpus({}, author)).rejects.toThrow('Incomplete publication history');
    await expect(live.writeLiveWorkflow(change('publish', 2), publisher)).rejects.toThrow('integrity');
  });

  it('excludes explicitly restored contributions without excluding unrelated former authors forever', async () => {
    const { live } = await createAuthoringFixture({ workflow });
    const origin = { userId: 'source', roles: ['staff', 'reviewer'] };
    const old = { userId: 'unrelated', roles: ['staff', 'reviewer'] };
    expect(await live.writeLiveSuggestion(proposal, reviewer, seed)).toMatchObject({ success: true });
    expect(await live.writeLiveSuggestion({ ...head(), action: 'accept', operationId: 'accepted', id: 1 }, origin))
      .toMatchObject({ success: true, revision: 1 });
    const changed = seed.replace('Previous', 'Another');
    await live.applyEdit({ ...head(1, changed), mode: 'replace', patch: 'older' }, old);
    await live.applyEdit({ ...head(2, 'older'), mode: 'replace', patch: 'different' }, author);
    await live.writeLiveWorkflow(change('submit', 0, 3, 'different'), author);
    await live.writeLiveWorkflow(change('approve', 1, 3, 'different'), admin);
    await live.writeLiveWorkflow(change('publish', 2, 3, 'different'), publisher);
    const restore = await live.restoreLiveRevision({ ...head(3, 'different'), revision: 1,
      hash: hash(changed), operationId: 'restore' }, author);
    expect(restore).toMatchObject({ success: true, revision: 4 });
    await live.writeLiveWorkflow(change('submit', 3, 4, changed), author);
    for (const contributor of [origin, reviewer]) {
      expect(await live.getLiveWorkflow(key, contributor)).toMatchObject({ capabilities: { approve: false } });
      expect(await live.writeLiveWorkflow(change('approve', 4, 4, changed), contributor)).toEqual(conflict);
    }
    expect(await live.getLiveWorkflow(key, old)).toMatchObject({ capabilities: { approve: true } });
    expect(await live.writeLiveWorkflow(change('approve', 4, 4, changed), old)).toMatchObject({ status: 'approved' });
  });

  it('rejects malformed policies, forged identity and invalid cursors without claiming a disk seed', async () => {
    const { live } = await createAuthoringFixture({ workflow });
    for (const malformed of [{ authorRoles: [] }, { publicRead: 'yes' }, { reviewerRoles: ['anonymous'] }]) {
      expect(() => new LiveEditService({ corpusId: 'a', workflow: { ...workflow, ...malformed } as typeof workflow })).toThrow();
    }
    const submit = change('submit', 0);
    for (const extra of [{ note: ' ' }, { author: 'other' }, { operationId: ' ' }, { action: 'constructor' },
      { baseHash: 'bad' }, { version: -1 }, { baseRevision: 0.1 }])
      await expect(live.writeLiveWorkflow({ ...submit, ...extra } as typeof submit, author, seed)).rejects.toMatchObject({ code: 400 });
    await expect(live.listLiveWorkflow({ docId, beforeVersion: 0 }, author, seed)).rejects.toMatchObject({ code: 400 });
    await expect(live.listLiveWorkflow({ docId, limit: 51 }, author, seed)).rejects.toMatchObject({ code: 400 });
    expect(await live.getDocument(docId)).toBeUndefined();
  });
  it('gates native requests, anonymous search, MCP and corpus reads on the last approved snapshot only', async () => {
    const { live } = await createAuthoringFixture({ workflow: { ...workflow, publicRead: true } });
    const service = createLumenFixture({ [docId]: seed, 'private.md': 'Unpublished notes' }, {}, live);
    const editor = await asUser(service, 'editor'), approver = await asUser(service, 'admin');
    const anonymous = await asUser(service);
    const mcp = await mcpFor(service);
    for (const token of [undefined, 'reader']) {
      const client = await asUser(service, token), code = token ? 403 : 401;
      await expect(client.getLiveWorkflow(key)).rejects.toMatchObject({ code });
      await expect(client.listLiveWorkflow(key)).rejects.toMatchObject({ code });
      await expect(client.writeLiveWorkflow(change('submit', 0))).rejects.toMatchObject({ code });
    }
    expect(await editor.getLiveWorkflow(key)).toMatchObject({ version: 0, status: 'draft',
      capabilities: { edit: true, submit: true, approve: false, comment: true } });
    expect(await anonymous.search('Unpublished')).toEqual([]);
    expect(await editor.getDocument(docId)).toBeNull();
    expect(await approver.saveLiveEdit({ ...head(), patch: 'forged' })).toMatchObject(blocked);
    expect(await live.getDocument(docId)).toBeUndefined();
    expect(await editor.writeLiveWorkflow(change('submit', 0))).toEqual({ success: true, version: 1, status: 'submitted' });
    expect(await approver.getLiveWorkflow(key)).toMatchObject({ status: 'submitted', submittedBy: author.userId,
      capabilities: { edit: false, approve: true, requestChanges: true, publish: false } });
    expect(await approver.writeLiveWorkflow(change('approve', 1))).toMatchObject({ success: true, version: 2 });
    expect(await anonymous.getPublishedDocument(docId)).toBeNull();
    expect(await editor.writeLiveWorkflow(change('publish', 2))).toEqual(conflict);
    expect(await approver.writeLiveWorkflow(change('publish', 2))).toEqual({ success: true, version: 3, status: 'published' });
    expect(await anonymous.getPublishedDocument(docId)).toEqual({ docId, revision: 0, hash: hash(seed), content: seed,
      publishedAt: expect.any(Number) });
    expect(await editor.saveLiveEdit({ ...head(), patch: 'Next draft', mode: 'replace' })).toMatchObject({ success: true, revision: 1 });
    expect(await editor.getLiveWorkflow(key)).toMatchObject({ status: 'draft', version: 3, publishedRevision: 0,
      submittedBy: null, reviewedBy: null, headRevision: 1, headHash: hash('Next draft') });
    expect(await editor.getEditableDocument(docId)).toMatchObject({ content: 'Next draft' });
    expect(await anonymous.getDocument('proof')).toBe(seed);
    expect(await editor.getDocument(docId)).toBe(seed);
    expect(await anonymous.search('Next')).toEqual([]);
    expect(await anonymous.search('Previous')).toMatchObject([{ path: docId }]);
    expect(await live.readCorpus()).toMatchObject([{ content: seed }]);
    expect((await mcp.readResource('lumen://corpus/proof.md')).content).toBe(seed);
    expect(await editor.listLiveWorkflow({ ...key, limit: 2 })).toMatchObject({
      more: true, events: [{ version: 3, author: admin.userId }, { version: 2, action: 'approve' }],
    });
    expect(await editor.listLiveWorkflow({ ...key, beforeVersion: 2 })).toMatchObject({
      more: false, events: [{ version: 1, action: 'submit', author: author.userId, note: null }],
    });
  });

  it('blocks every text path, accepted suggestions, stale publish and stale withdrawal under the same locked version', async () => {
    const { live } = await createAuthoringFixture({ workflow });
    const edit = { ...head(), mode: 'range' as const, from: 0, to: 0, operationId: 'add', patch: 'A' };
    const written = await live.applyEdit(edit, author, seed);
    expect(written.success).toBe(true);
    const text = 'A' + seed, current = head(1, text);
    const decide = { ...current, action: 'accept' as const, id: 1, operationId: 'accepted' };
    expect(await live.writeLiveSuggestion({ ...proposal, ...current, from: 3, to: 11 }, reviewer)).toMatchObject({ id: 1 });
    expect(await live.writeLiveSuggestion(decide, reviewer)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(change('submit', 0), author)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(change('submit', 0, 1, text), author)).toMatchObject({ status: 'submitted' });
    expect(await live.writeLiveWorkflow(change('approve', 1, 1, text), admin)).toMatchObject({ status: 'approved' });
    expect(await live.applyEdit(edit, author)).toEqual(written);
    expect(await live.applyEdit({ ...current, patch: 'bad' }, author)).toMatchObject(blocked);
    expect(await live.applyEdit({ ...current, patch: 'bad', mode: 'line-range', startLine: 1, endLine: 1 }, author)).toMatchObject(blocked);
    expect(await live.applyEdit({ ...current, patch: 'bad', mode: 'replace' }, author)).toMatchObject(blocked);
    expect(await live.applyEdit({ ...edit, ...current, operationId: 'new' }, author)).toMatchObject(blocked);
    expect(await live.restoreLiveRevision({ ...current, revision: 0, hash: hash(seed), operationId: 'restore' }, author)).toMatchObject(blocked);
    expect(await live.writeLiveSuggestion(decide, author)).toEqual(conflict);
    expect(await live.writeLiveSuggestion({ ...decide, action: 'reject' }, author)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(change('withdraw', 1, 1, text), author)).toEqual(conflict);
    expect(await live.writeLiveWorkflow(change('withdraw', 2, 1, text), author)).toMatchObject({ status: 'draft', version: 3 });
    expect(await live.writeLiveWorkflow(change('publish', 2, 1, text), publisher)).toEqual(conflict);
    expect(await live.writeLiveSuggestion(decide, author)).toMatchObject({ success: true, revision: 2 });
    expect(await live.getPublishedDocument(docId, author)).toBeNull();
    expect(await live.applyEdit({ ...head(2, text.replace('Previous', 'Another')), patch: 'forged' },
      { ...author, roles: reviewer.roles })).toMatchObject(blocked);
  });

  it('requires independent review of every author and accepted contributor, permits requests for changes and resubmission', async () => {
    const { live } = await createAuthoringFixture({ workflow });
    const joint = [...author.roles, ...reviewer.roles];
    const alice = { ...author, roles: joint }, bob = { userId: 'bob', roles: joint };
    expect(await live.writeLiveSuggestion(proposal, reviewer, seed)).toMatchObject({ success: true });
    const text = seed.replace('Previous', 'Another');
    expect(await live.writeLiveSuggestion({ ...head(), operationId: 'accept', action: 'accept', id: 1 }, alice))
      .toMatchObject({ success: true, hash: hash(text) });
    expect(await live.writeLiveWorkflow(change('submit', 0, 1, text), bob)).toMatchObject({ status: 'submitted' });
    for (const actor of [alice, bob, reviewer]) {
      expect(await live.getLiveWorkflow(key, actor)).toMatchObject({ capabilities: { approve: false, requestChanges: false } });
      expect(await live.writeLiveWorkflow(change('approve', 1, 1, text), actor)).toEqual(conflict);
    }
    const request = change('requestChanges', 1, 1, text);
    for (const note of ['', ' ', 'x'.repeat(2001), '\ud800', '\0'])
      await expect(live.writeLiveWorkflow({ ...request, note }, admin)).rejects.toMatchObject({ code: 400 });
    expect(await live.writeLiveWorkflow({ ...request, note: 'Check definitions' }, admin)).toMatchObject({ status: 'changesRequested' });
    expect(await live.getLiveWorkflow(key, bob)).toMatchObject({ capabilities: { edit: true, submit: true } });
    expect(await live.writeLiveWorkflow(change('submit', 2, 1, text), alice)).toMatchObject({ status: 'submitted', version: 3 });
    expect(await live.getLiveWorkflow(key, admin)).toMatchObject({ reviewedBy: null, submittedBy: alice.userId });
    expect(await live.getLiveWorkflow(key, publisher)).toMatchObject({ capabilities: { comment: false, suggest: false } });
    expect(await live.writeLiveDiscussion({ ...head(1, text), action: 'create', operationId: 'attempt', from: 0,
      to: 1, quote: '#', body: 'test' }, publisher)).toEqual(conflict);
  });

  it('replays across connections without leaking review notes or producing duplicate dispatches and restores after rollback', async () => {
    const directory = vi.fn(() => [author, reviewer, reviewer, { userId: 'outsider', roles: ['staff-only'] }]);
    const { live, options, manager, filename } = await createAuthoringFixture({ workflow: { ...workflow, resolveRecipients: directory } });
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    const independent = new LiveEditService(options, (await openAuthoringDatabase(filename, false)).manager);
    const request = { ...change('submit', 0), note: 'Private review note' };
    const observed = vi.fn();
    live.observeLiveEdits(observed);
    await sql.raw("CREATE TRIGGER stop_delivery BEFORE INSERT ON lumen_inbox BEGIN SELECT RAISE(ABORT, 'delivery refused'); END").execute(db);
    await expect(live.writeLiveWorkflow(request, author, seed)).rejects.toThrow('delivery refused');
    expect(await live.getDocument(docId)).toBeUndefined();
    expect(observed).not.toHaveBeenCalled();
    await sql.raw('DROP TRIGGER stop_delivery').execute(db);
    const receipt = await live.writeLiveWorkflow(request, author, seed);
    expect(receipt).toEqual({ success: true, version: 1, status: 'submitted' });
    expect(directory).toHaveBeenLastCalledWith({ author: author.userId, docId, action: 'submit', revision: 0,
      corpusId: options.corpusId, hash: hash(seed), version: 1, limit: 64 });
    expect(observed.mock.calls.map(([s]) => s)).toEqual([
      { type: 'workflow', origin: expect.any(String), document: hash(docId) },
      { type: 'notifications', origin: expect.any(String), document: hash(docId), author: hash(reviewer.userId) },
    ]);
    expect(await independent.writeLiveWorkflow(request, author)).toEqual(receipt);
    expect(await independent.writeLiveWorkflow({ ...request, note: 'changed' }, author)).toEqual(conflict);
    expect(directory).toHaveBeenCalledTimes(2);
    const inbox = await independent.listLiveInbox({}, reviewer);
    expect(inbox.items).toMatchObject([{ kind: 'workflow', action: 'submit', revision: 0, read: false }]);
    expect(JSON.stringify(inbox)).not.toContain(request.note);
    await expect(independent.writeLiveWorkflow(request, { ...author, roles: [] })).rejects.toMatchObject({ code: 403 });
    const other = new LiveEditService({ ...options, corpusId: 'other' }, manager);
    expect(await other.getPublishedDocument(docId, admin)).toBeNull();
    expect(await other.getLiveWorkflow(key, author, seed)).toMatchObject({ version: 0 });
  });
});
