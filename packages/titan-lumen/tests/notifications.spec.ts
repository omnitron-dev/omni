import { describe, expect, it, vi } from 'vitest';
import { sql } from '@omnitron-dev/titan-database';
import {
  LiveEditService, lumenNotificationMigration, type LiveDiscussionWrite, type LiveEditActor,
  type LiveMentionResolver, type LumenAuthoringDatabase,
} from '../src/index.js';
import { admin, createAuthoringFixture, hash, openAuthoringDatabase, writer } from './authoring-fixture.js';
import { asUser, createLumenFixture } from './netron-fixture.js';

const docId = 'chapter.md';
const seed = 'An article';
const key = { docId, id: 1 };
const root = {
  docId, action: 'create' as const, operationId: 'root', body: 'Question',
  from: 3, to: 10, quote: 'article', baseHash: hash(seed), baseRevision: 0,
};
const editor = { userId: 'verified-editor', roles: ['staff'] };
const staff = { userId: 'staff', roles: ['staff'] };
const recipients = [admin, editor, writer, staff];
const directory: LiveMentionResolver = ({ query, userIds, limit, author }) =>
  recipients.filter(person => person.userId !== author &&
    (userIds ? userIds.includes(person.userId) : person.userId.includes(query))).slice(0, limit);
function message(...users: LiveEditActor[]) {
  let body = '📘';
  const mentions = users.map(({ userId }) => {
    const from = body.length + 1;
    body += ' @' + userId;
    return { userId, from, to: body.length };
  });
  return { body: body + '.', mentions };
}
function reply(version: number, text = 'Answer') {
  return { ...key, version, action: 'reply' as const, operationId: 'reply-' + version, body: text };
}

describe('private live discussion notifications', () => {
  it('binds authors and recipients to verified Netron sessions and only emits opaque private invalidations', async () => {
    const resolver = vi.fn(directory);
    const { live } = await createAuthoringFixture({ resolveMentionTargets: resolver });
    const service = createLumenFixture({ [docId]: seed }, {}, live);
    const owner = await asUser(service, 'admin'), peer = await asUser(service, 'editor');
    for (const token of [undefined, 'reader']) {
      const caller = await asUser(service, token), code = token ? 403 : 401;
      await expect(caller.listLiveMentionTargets({ docId })).rejects.toMatchObject({ code });
      await expect(caller.listLiveNotifications({ docId })).rejects.toMatchObject({ code });
      await expect(caller.markLiveNotificationRead(key)).rejects.toMatchObject({ code });
    }
    expect(resolver).not.toHaveBeenCalled();
    const targets = await owner.listLiveMentionTargets({ docId, query: 'verified', limit: 1 });
    expect(targets).toEqual({ docId, headRevision: 0, headHash: root.baseHash, targets: [{ userId: editor.userId }], more: true });
    expect(resolver).toHaveBeenCalledWith({ corpusId: 'test-corpus', docId, query: 'verified', limit: 2, author: admin.userId });
    const notify = vi.fn();
    live.observeLiveEdits(notify);
    const create = { ...root, ...message(editor, editor) };
    expect(await owner.writeLiveDiscussion(create)).toEqual({ success: true, id: 1, version: 1 });
    expect(await peer.getLiveDiscussion(key)).toMatchObject({ thread: { mentions: create.mentions } });
    expect(await owner.listLiveNotifications({ docId })).toMatchObject({ notifications: [] });
    const entry = { id: 1, threadId: 1, version: 1, kind: 'mention', author: admin.userId, body: create.body,
      read: false, createdAt: expect.any(Number) };
    expect(await peer.listLiveNotifications({ docId })).toEqual({ docId, headRevision: 0, headHash: root.baseHash,
      notifications: [entry], more: false });
    expect(await owner.markLiveNotificationRead(key)).toEqual({ success: false });
    const spoofed = { ...key, recipient: editor.userId };
    await expect(owner.markLiveNotificationRead(spoofed)).rejects.toMatchObject({ code: 400 });
    const unread = { docId, unreadOnly: true };
    expect(await peer.listLiveNotifications(unread)).toMatchObject({ notifications: [entry] });
    expect(await peer.markLiveNotificationRead(key)).toEqual({ success: true });
    expect(await peer.markLiveNotificationRead(key)).toEqual({ success: true });
    expect(await peer.listLiveNotifications(unread)).toMatchObject({ notifications: [] });
    expect(await peer.listLiveNotifications({ docId })).toMatchObject({ notifications: [{ ...entry, read: true }] });
    const event = { origin: expect.any(String), type: 'notifications', document: hash(docId), author: hash(editor.userId) };
    expect(notify.mock.calls.filter(([e]) => e.type === 'notifications')).toEqual([[event]]);
    expect(notify.mock.calls.filter(([e]) => e.type === 'inbox-read')).toEqual([[{
      type: 'inbox-read', origin: event.origin, author: event.author,
      items: [{ discussion: true, document: hash(docId), receipt: hash(JSON.stringify([docId, 1, 1])) }],
    }]]);
  });

  it('keeps one receipt and one private entry across racing connections, lost ACK and a directory outage', async () => {
    const resolver = vi.fn(directory);
    const { live, options, filename } = await createAuthoringFixture({ resolveMentionTargets: resolver });
    const { manager } = await openAuthoringDatabase(filename, false);
    const other = new LiveEditService(options, manager);
    const third = new LiveEditService({ ...options, corpusId: 'other' }, manager);
    const create = { ...root, ...message(editor) };
    const notify = vi.fn();
    live.observeLiveEdits(notify);
    other.observeLiveEdits(notify);
    const ack = { success: true, id: 1, version: 1 };
    expect(await Promise.all([live, other].map(api => api.writeLiveDiscussion(create, admin, seed)))).toEqual([ack, ack]);
    const restarted = new LiveEditService(options, manager);
    resolver.mockImplementation(() => { throw new Error('sensitive roster details'); });
    const { from, to, userId } = create.mentions[0]!;
    expect(await restarted.writeLiveDiscussion({ ...create, mentions: [{ to, from, userId }] }, admin)).toEqual(ack);
    expect(await other.writeLiveDiscussion({ ...create, mentions: [] }, admin)).toEqual({ success: false, conflict: true });
    expect(await restarted.listLiveNotifications({ docId }, editor)).toMatchObject({ notifications: [{ id: 1 }] });
    expect(await third.listLiveNotifications({ docId }, editor, seed)).toMatchObject({ notifications: [] });
    expect(await third.markLiveNotificationRead(key, editor, seed)).toEqual({ success: false });
    expect(await live.listLiveNotifications({ docId: 'other.md' }, editor, seed)).toMatchObject({ notifications: [] });
    expect(notify.mock.calls.filter(([e]) => e.type === 'notifications')).toHaveLength(1);
    await expect(live.writeLiveDiscussion({ ...create, operationId: 'fresh' }, admin)).rejects.toThrow('Document directory unavailable');
    expect(await live.listLiveDiscussions({ docId }, admin)).toMatchObject({ threads: [{ id: 1 }] });
  });

  it('notifies the root and previous reply authors, prefers explicit mentions and pages independently of thread IDs', async () => {
    const { live } = await createAuthoringFixture({ resolveMentionTargets: directory });
    await live.writeLiveDiscussion({ ...root, ...message(staff) }, admin, seed);
    await live.writeLiveDiscussion(reply(1), editor);
    await live.writeLiveDiscussion(reply(2), editor);
    await live.writeLiveDiscussion(reply(3), admin);
    const explicit = { ...reply(4), ...message(admin, editor, admin) };
    await live.writeLiveDiscussion(explicit, writer);
    await live.writeLiveDiscussion(reply(5), editor);
    expect(await live.getLiveDiscussion({ ...key, afterId: 4, limit: 1 }, editor)).toMatchObject({
      replies: [{ id: 5, mentions: explicit.mentions }], more: true,
    });
    const first = await live.listLiveNotifications({ docId, limit: 2 }, admin);
    expect(first).toMatchObject({ more: true, notifications: [
      { id: 4, version: 6, kind: 'reply' }, { id: 3, version: 5, kind: 'mention' },
    ] });
    await live.markLiveNotificationRead({ docId, id: 2 }, admin);
    expect(await live.listLiveNotifications({ docId, unreadOnly: true, beforeId: 3 }, admin))
      .toMatchObject({ more: false, notifications: [{ id: 1, version: 2, kind: 'reply' }] });
    expect(await live.listLiveNotifications({ docId }, editor)).toMatchObject({ notifications: [
      { id: 2, version: 5, kind: 'mention', read: false }, { id: 1, version: 4, kind: 'reply' },
    ] });
    expect(await live.listLiveNotifications({ docId }, writer)).toMatchObject({ notifications: [{ id: 1, version: 6 }] });
    expect(await live.listLiveNotifications({ docId }, staff)).toMatchObject({ notifications: [{ id: 1, version: 1 }] });
  });

  it('continues participant delivery past the batch boundary and keeps distinct inbox counters', async () => {
    const { live, manager } = await createAuthoringFixture({ resolveMentionTargets: directory });
    await live.writeLiveDiscussion({ ...root, ...message(editor) }, admin, seed);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    const participants = [editor, ...Array.from({ length: 65 }, (_, i) => ({ userId: 'peer-' + i, roles: ['staff'] }))];
    // Seed a discussion imported from before notification delivery existed.
    await db.insertInto('lumen_discussion_actions').values(participants.map(({ userId }, index) => ({
      corpus: 'test-corpus', path: docId, author: userId, operation_id: 'prior', request_hash: hash(userId),
      thread_id: 1, version: index + 2, reply: 'Prior reply', revision: 0, anchor_revision: 0, created_at: Date.now(),
    }))).execute();
    await db.updateTable('lumen_discussions').set({ version: participants.length + 1, reply_count: participants.length })
      .where('id', '=', 1).execute();
    const notify = vi.fn();
    live.observeLiveEdits(notify);
    expect(await live.writeLiveDiscussion(reply(participants.length + 1), writer)).toEqual({
      success: true, id: 1, version: participants.length + 2,
    });
    const addresses = notify.mock.calls.filter(([e]) => e.type === 'notifications').map(([e]) => e.author);
    expect(addresses.sort()).toEqual([admin, ...participants].map(p => hash(p.userId)).sort());
    expect(await live.listLiveNotifications({ docId }, editor)).toMatchObject({ notifications: [{ id: 2 }, { id: 1 }] });
    expect(await live.listLiveNotifications({ docId }, participants.at(-1)!)).toMatchObject({ notifications: [{ id: 1 }] });
  });

  it('never infers mentions, sends to an unknown account, accepts invalid offsets or allows caller-supplied identity', async () => {
    const { live } = await createAuthoringFixture();
    const details = message(editor);
    expect(await live.listLiveMentionTargets({ docId }, admin, seed)).toMatchObject({ targets: [], more: false });
    await expect(live.writeLiveDiscussion({ ...root, ...details }, admin, seed)).rejects.toMatchObject({ code: 400 });
    expect(await live.getDocument(docId)).toBeUndefined();
    await live.writeLiveDiscussion({ ...root, body: details.body }, admin, seed);
    expect(await live.listLiveNotifications({ docId }, editor)).toMatchObject({ notifications: [] });
    const { live: checked } = await createAuthoringFixture({ resolveMentionTargets: directory });
    const range = details.mentions[0]!;
    const bad = { code: 400 };
    for (const input of [
      { ...root, ...message(admin) }, { ...root, ...message({ ...admin, userId: 'outsider' }) },
      { ...root, ...message(...Array(17).fill(editor)) }, { ...root, ...details, mentions: [range, range] },
      { ...root, ...details, mentions: [{ ...range, roles: ['admin'] }] },
      { ...root, ...details, mentions: [{ ...range, from: 2 }] },
      { ...root, ...details, mentions: [{ ...range, to: -1 }] },
      { ...root, ...details, body: details.body + 'com' },
      { ...root, ...details, body: 'abc' + details.body.slice(3) },
      { ...root, ...details, mentions: null }, { ...root, ...details, author: 'admin' },
      { ...key, action: 'resolve', version: 1, operationId: 'resolve', mentions: [] },
    ]) await expect(checked.writeLiveDiscussion(input as LiveDiscussionWrite, admin, seed)).rejects.toMatchObject(bad);
    for (const extra of [{ beforeId: 0 }, { limit: 51 }, { unreadOnly: 1 }, { userId: 'other' }])
      await expect(checked.listLiveNotifications({ docId, ...extra } as { docId: string }, admin, seed)).rejects.toMatchObject(bad);
    await expect(checked.listLiveMentionTargets({ docId, query: '\0' }, admin, seed)).rejects.toMatchObject(bad);
    expect(await checked.getDocument(docId)).toBeUndefined();
  });

  it('checks the current document and original discussion before addressing, listing or marking an alert', async () => {
    const resolver = vi.fn(directory);
    const { live } = await createAuthoringFixture({ resolveMentionTargets: resolver });
    const restricted = '---\naccess: confidential\n---\n' + seed;
    const privateRoot = { ...root, from: restricted.length - 7, to: restricted.length, baseHash: hash(restricted) };
    const other = { userId: 'other', roles: ['admin'] };
    await live.writeLiveDiscussion({ ...privateRoot, ...message(admin) }, other, restricted);
    resolver.mockClear();
    await expect(live.listLiveMentionTargets({ docId }, editor)).rejects.toMatchObject({ code: 403 });
    expect(resolver).not.toHaveBeenCalled();
    expect(await live.listLiveMentionTargets({ docId }, other)).toMatchObject({ targets: [{ userId: admin.userId }] });
    await expect(live.writeLiveDiscussion({ ...reply(1), ...message(editor) }, admin)).rejects.toMatchObject({ code: 400 });
    const downgraded = { ...admin, roles: ['staff'] };
    await expect(live.listLiveNotifications({ docId }, downgraded)).rejects.toMatchObject({ code: 403 });
    await expect(live.markLiveNotificationRead(key, downgraded)).rejects.toMatchObject({ code: 403 });
    await live.applyEdit({ docId, mode: 'replace', baseHash: hash(restricted), baseRevision: 0, patch: seed }, admin);
    await expect(live.writeLiveDiscussion({ ...reply(1), ...message(editor) }, admin)).rejects.toMatchObject({ code: 400 });
    await expect(live.listLiveNotifications({ docId }, downgraded)).rejects.toMatchObject({ code: 404 });
    await expect(live.markLiveNotificationRead(key, downgraded)).rejects.toMatchObject({ code: 404 });
    await expect(live.writeLiveDiscussion(reply(1), editor)).rejects.toMatchObject({ code: 404 });
    expect(await live.listLiveNotifications({ docId }, admin)).toMatchObject({ notifications: [{ read: false }] });
    expect(await live.getLiveDiscussion(key, admin)).toMatchObject({ thread: { version: 1 } });
  });

  it('rolls back file claims and action receipts on delivery failure, then rejects destructive rollback', async () => {
    const { live, manager } = await createAuthoringFixture({ resolveMentionTargets: directory });
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    await sql`create trigger fail_delivery before insert on lumen_notifications begin select raise(abort, 'no delivery'); end`.execute(db);
    const event = vi.fn();
    live.observeLiveEdits(event);
    const create = { ...root, ...message(editor) };
    await expect(live.writeLiveDiscussion(create, admin, seed)).rejects.toThrow('no delivery');
    expect(event).not.toHaveBeenCalled();
    expect(await live.getDocument(docId)).toBeUndefined();
    expect(await db.selectFrom('lumen_discussion_actions').selectAll().execute()).toHaveLength(0);
    await sql`drop trigger fail_delivery`.execute(db);
    expect(await live.writeLiveDiscussion(create, admin, seed)).toMatchObject({ success: true });
    await expect(lumenNotificationMigration.down!(db)).rejects.toThrow('Cannot discard');
    const plan = await sql<{ detail: string }>`explain query plan select id from lumen_notifications
      where corpus='test-corpus' and path=${docId} and recipient=${editor.userId} and seen=0 and id < 5
      order by id desc limit 2`.execute(db);
    expect(plan.rows.some(row => row.detail.includes('lumen_notifications_seen'))).toBe(true);
  });
});
