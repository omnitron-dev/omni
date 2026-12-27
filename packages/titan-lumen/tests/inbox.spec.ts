import { describe, expect, it, vi } from 'vitest';
import { sql } from '@omnitron-dev/titan-database';
import {
  LiveEditService, lumenInboxMigration, type LiveInboxCursor, type LumenAuthoringDatabase,
} from '../src/index.js';
import { admin, createAuthoringFixture, hash, openAuthoringDatabase } from './authoring-fixture.js';
import { asUser, createLumenFixture } from './netron-fixture.js';

const first = 'drafts/one.md', second = 'other/two.md';
const source = '📘 Example';
const editor = { userId: 'verified-editor', roles: ['staff'] };
const directory = () => [editor];
function post(docId = first, operationId = 'open', text = source, revision = 0) {
  return {
    operationId, docId, action: 'create' as const, body: '@verified-editor, check this.',
    mentions: [{ userId: editor.userId, from: 0, to: 16 }], baseHash: hash(text), baseRevision: revision,
    from: text.length - 7, to: text.length, quote: 'Example',
  };
}

describe('corpus notification center', () => {
  it('shares one read state across documents, both views and a reopened connection, with no sender lookup', async () => {
    const { live, options, filename } = await createAuthoringFixture({ resolveMentionTargets: directory });
    const service = createLumenFixture({ [first]: source, [second]: source }, {}, live);
    const alice = await asUser(service, 'admin'), bob = await asUser(service, 'editor');
    const auth = await asUser(service, 'reader');
    await expect(auth.listLiveInbox({})).rejects.toMatchObject({ code: 403 });
    expect(await bob.listLiveInbox({})).toEqual({ items: [] });
    const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      for (const path of [first, second]) expect(await alice.writeLiveDiscussion(post(path))).toMatchObject({ success: true });
    } finally { time.mockRestore(); }
    expect(await alice.listLiveInbox({})).toEqual({ items: [] });
    const page = await bob.listLiveInbox({ limit: 1 });
    const latest = page.items[0]!.id;
    expect(page).toEqual({ items: [{ id: latest, docId: second, kind: 'mention', author: admin.userId,
      version: 1, threadId: 1, body: post().body, createdAt: expect.any(Number), read: false }], next: latest, boundary: latest });
    expect(latest).not.toContain(second);
    const tail = await bob.listLiveInbox({ before: page.next });
    const previous = tail.items[0]!.id;
    expect(tail.items).toMatchObject([{ docId: first, kind: 'mention', read: false }]);
    expect(tail.next).toBeUndefined();
    expect(previous).not.toBe(latest);
    expect(await alice.markLiveInboxRead({ id: latest })).toEqual({ success: false });
    expect(await alice.markLiveInboxReadThrough({ boundary: latest })).toEqual({ updated: 0 });
    expect(await bob.markLiveInboxRead({ id: previous })).toEqual({ success: true });
    expect(await bob.markLiveInboxRead({ id: previous })).toEqual({ success: true });
    expect(await bob.listLiveNotifications({ docId: first })).toMatchObject({ notifications: [{ id: 1, read: true }] });
    expect(await bob.listLiveNotifications({ docId: second })).toMatchObject({ notifications: [{ id: 1, read: false }] });
    expect(await bob.markLiveNotificationRead({ docId: second, id: 1 })).toEqual({ success: true });
    const { manager } = await openAuthoringDatabase(filename, false);
    const resumed = new LiveEditService(options, manager);
    expect(await resumed.listLiveInbox({ unreadOnly: true }, editor)).toEqual({ items: [] });
    expect((await resumed.listLiveInbox({}, editor)).items).toMatchObject([{ id: latest, read: true }, { id: previous, read: true }]);
    const foreign = new LiveEditService({ ...options, corpusId: 'different' }, manager);
    expect(await foreign.listLiveInbox({}, editor)).toEqual({ items: [] });
    expect(await foreign.markLiveInboxRead({ id: previous }, editor)).toEqual({ success: false });
    for (const injected of [{ limit: 51 }, { before: 1 }, { author: 'admin' }, { unreadOnly: 1 }, { documentHash: hash(first) }])
      await expect(bob.listLiveInbox(injected as LiveInboxCursor)).rejects.toMatchObject({ code: 400 });
    await expect(bob.markLiveInboxReadThrough({ boundary: 'malformed' })).rejects.toMatchObject({ code: 400 });
    await expect(live.markLiveInboxRead(Object.create({ id: latest }), editor)).rejects.toMatchObject({ code: 400 });
  });

  it('only marks accessible messages at or below a fixed boundary, including retries after more deliveries', async () => {
    const { live } = await createAuthoringFixture({ resolveMentionTargets: directory });
    await live.writeLiveDiscussion(post(first), admin, source);
    await live.writeLiveDiscussion(post(second), admin, source);
    const snapshot = await live.listLiveInbox({}, editor);
    const hidden = snapshot.items[1]!.id;
    const secret = '---\naccess: confidential\n---\n' + source;
    await live.applyEdit({ docId: first, mode: 'replace', baseRevision: 0, baseHash: hash(source), patch: secret }, admin);
    await live.writeLiveDiscussion(post(second, 'after-snapshot'), admin);
    const current = await live.listLiveInbox({}, editor);
    expect(current.items.map(i => i.docId)).toEqual([second, second]);
    expect(JSON.stringify(current)).not.toContain(first);
    expect(await live.markLiveInboxRead({ id: hidden }, editor)).toEqual({ success: false });
    const boundary = snapshot.boundary!;
    expect(await live.markLiveInboxReadThrough({ boundary }, editor)).toEqual({ updated: 1 });
    expect(await live.markLiveInboxReadThrough({ boundary }, editor)).toEqual({ updated: 0 });
    const restored = await live.listLiveInbox({}, { ...editor, roles: ['admin'] });
    expect(restored.items).toMatchObject([{ docId: second, read: false }, { docId: second, read: true }, { id: hidden, read: false }]);
    expect((await live.listLiveInbox({ unreadOnly: true }, editor)).items).toMatchObject([{ docId: second, read: false }]);
  });

  it('filters a historical private reply without blocking older public items or writing to the hidden entry', async () => {
    const { live } = await createAuthoringFixture({ resolveMentionTargets: directory });
    await live.writeLiveDiscussion(post(second), admin, source);
    await live.writeLiveDiscussion({ ...post(), body: 'Initial question', mentions: [] }, editor, source);
    const confidential = '---\naccess: confidential\n---\n' + source;
    await live.applyEdit({ docId: first, mode: 'replace', baseRevision: 0, baseHash: hash(source), patch: confidential }, admin);
    await live.writeLiveDiscussion({ docId: first, action: 'reply', id: 1, version: 1, operationId: 'a', body: 'Hidden answer' }, admin);
    await live.applyEdit({ docId: first, mode: 'replace', baseRevision: 1, baseHash: hash(confidential), patch: source }, admin);
    const permitted = { ...editor, roles: ['admin'] };
    const complete = await live.listLiveInbox({}, permitted);
    expect(complete.items).toMatchObject([{ body: 'Hidden answer', kind: 'reply' }, { docId: second }]);
    const page = await live.listLiveInbox({ limit: 1 }, editor);
    expect(page).toEqual({ items: [], next: expect.any(String) });
    expect(await live.listLiveInbox({ before: page.next }, editor)).toMatchObject({ items: [{ docId: second }] });
    expect(await live.markLiveInboxReadThrough({ boundary: complete.boundary! }, editor)).toEqual({ updated: 1 });
    expect((await live.listLiveInbox({}, permitted)).items).toMatchObject([{ read: false }, { read: true }]);
  });

  it('checks the actual read receipt even when a newer reply on the same document is hidden', async () => {
    const { live } = await createAuthoringFixture({ resolveMentionTargets: directory });
    await live.writeLiveDiscussion(post(), admin, source);
    await live.writeLiveDiscussion({ ...post(first, 'question'), body: 'Question', mentions: [] }, editor, source);
    const confidential = '---\naccess: confidential\n---\n' + source;
    await live.applyEdit({ docId: first, mode: 'replace', baseRevision: 0, baseHash: hash(source), patch: confidential }, admin);
    await live.writeLiveDiscussion({ docId: first, action: 'reply', id: 2, version: 1, operationId: 'a', body: 'Secret' }, admin);
    await live.applyEdit({ docId: first, mode: 'replace', baseRevision: 1, baseHash: hash(confidential), patch: source }, admin);
    const page = await live.listLiveInbox({}, editor);
    expect(page.items).toMatchObject([{ kind: 'mention', threadId: 1 }]);
    const notify = vi.fn();
    const stop = live.observeLiveEdits(notify);
    expect(await live.markLiveInboxRead({ id: page.items[0]!.id }, editor)).toEqual({ success: true });
    const elevated = { ...editor, roles: ['admin'] };
    const all = await live.listLiveInbox({ unreadOnly: true }, elevated);
    expect(await live.markLiveInboxRead({ id: all.items[0]!.id }, elevated)).toEqual({ success: true });
    stop();
    expect(notify).toHaveBeenCalledTimes(2);
    expect(await live.canReceiveInboxRead(notify.mock.calls[0]![0].items, editor)).toBe(true);
    expect(await live.canReceiveInboxRead(notify.mock.calls[1]![0].items, editor)).toBe(false);
    expect(await live.canReceiveInboxRead(notify.mock.calls[1]![0].items, elevated)).toBe(true);
  });

  it('preserves existing deliveries, cursor order and read flags when upgrading a populated 006 store', async () => {
    const { live, manager } = await createAuthoringFixture({ resolveMentionTargets: directory });
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    for (let i = 1; i <= 66; i++) await live.writeLiveDiscussion(post(first, 'before-' + i), admin, source);
    await live.markLiveNotificationRead({ docId: first, id: 2 }, editor);
    await lumenInboxMigration.down!(db);
    await db.transaction().execute(tx => lumenInboxMigration.up(tx));
    const old = await live.listLiveInbox({ limit: 50 }, editor);
    expect(old.items.map(i => i.version)).toEqual(Array(50).fill(1));
    expect(old.items).toMatchObject(Array.from({ length: 50 }, (_, i) => ({ threadId: 66 - i })));
    expect((await live.listLiveInbox({ before: old.next }, editor)).items.at(-2)).toMatchObject({ threadId: 2, read: true });
    const initial = await live.markLiveInboxReadThrough({ boundary: old.boundary! }, editor);
    expect(initial).toEqual({ updated: 50, next: expect.any(String) });
    await live.writeLiveDiscussion(post(second, 'newer'), admin, source);
    expect(await live.markLiveInboxReadThrough({ boundary: old.boundary!, before: initial.next }, editor))
      .toEqual({ updated: 15 });
    expect((await live.listLiveInbox({ unreadOnly: true }, editor)).items).toMatchObject([{ docId: second }]);
    const query = await sql<{ detail: string }>`explain query plan select id from lumen_inbox
      where corpus='test-corpus' and recipient=${editor.userId} and document_hash=${hash(first)}
      order by position desc limit 1`.execute(db);
    expect(query.rows.some(r => r.detail.includes('lumen_inbox_document'))).toBe(true);
  });

  it('routes each workflow decision once and hides both historic events and document notices after role loss', async () => {
    const author = { userId: 'author', roles: ['author'] };
    const reviewer = { userId: 'reviewer', roles: ['reviewer'] };
    const publisher = { userId: 'publisher', roles: ['publisher'] };
    const spectator = { userId: 'spectator', roles: ['staff'] };
    const { live, manager } = await createAuthoringFixture({ workflow: {
      authorRoles: ['author'], reviewerRoles: ['reviewer'], publisherRoles: ['publisher'],
      resolveRecipients: () => [author, reviewer, publisher, publisher, spectator],
    } });
    const submit = { action: 'submit' as const, docId: first, version: 0, baseRevision: 0,
      baseHash: hash(source), operationId: 'submit' };
    const receipt = await live.writeLiveWorkflow(submit, author, source);
    expect(receipt).toMatchObject({ success: true });
    expect(await live.writeLiveWorkflow(submit, author)).toEqual(receipt);
    const approve = { ...submit, action: 'approve' as const, version: 1, operationId: 'approve' };
    expect(await live.writeLiveWorkflow(approve, reviewer)).toMatchObject({ success: true });
    const publish = { ...submit, action: 'publish' as const, version: 2, operationId: 'publish' };
    expect(await live.writeLiveWorkflow(publish, publisher)).toMatchObject({ success: true });
    const page = await live.listLiveInbox({}, author);
    expect(page.items).toEqual([
      { kind: 'workflow', docId: first, action: 'publish', version: 3, revision: 0, author: 'publisher',
        id: expect.any(String), createdAt: expect.any(Number), read: false },
      { kind: 'workflow', docId: first, action: 'approve', version: 2, revision: 0, author: 'reviewer',
        id: expect.any(String), createdAt: expect.any(Number), read: false },
    ]);
    expect((await live.listLiveInbox({}, reviewer)).items).toMatchObject([{ action: 'publish' }, { action: 'submit' }]);
    expect((await live.listLiveInbox({}, publisher)).items).toMatchObject([{ action: 'approve' }, { action: 'submit' }]);
    const downgraded = { ...author, roles: ['staff'] };
    await expect(live.listLiveInbox({}, downgraded)).rejects.toMatchObject({ code: 403 });
    await expect(live.markLiveInboxReadThrough({ boundary: page.boundary! }, downgraded)).rejects.toMatchObject({ code: 403 });
    expect(await live.markLiveInboxReadThrough({ boundary: page.boundary! }, author)).toEqual({ updated: 2 });
    expect((await live.listLiveInbox({ unreadOnly: true }, author)).items).toEqual([]);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    await expect(lumenInboxMigration.down!(db)).rejects.toThrow('Cannot discard');
    expect(await db.selectFrom('lumen_inbox').select('id').where('recipient', '=', spectator.userId).execute()).toEqual([]);
  });

  it('rolls back the action, read state and recipient sequence when creating the inbox pointer fails', async () => {
    const { live, manager } = await createAuthoringFixture({ resolveMentionTargets: directory });
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    await sql`create trigger fail_pointer before insert on lumen_inbox begin select raise(abort, 'reject pointer'); end`.execute(db);
    await expect(live.writeLiveDiscussion(post(), admin, source)).rejects.toThrow('reject pointer');
    expect(await db.selectFrom('lumen_notifications').selectAll().execute()).toEqual([]);
    expect(await db.selectFrom('lumen_inbox_heads').selectAll().execute()).toEqual([]);
    expect(await live.getDocument(first)).toBeUndefined();
  });
});
