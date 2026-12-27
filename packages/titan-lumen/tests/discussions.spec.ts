import { describe, expect, it, vi } from 'vitest';
import { sql } from '@omnitron-dev/titan-database';
import { MigrationRunner } from '@omnitron-dev/titan-database/migration';
import {
  LiveEditService, lumenAuthoringMigration, lumenCollaborationMigration, lumenRevisionHistoryMigration,
  lumenDiscussionMigration, type LiveDiscussionWrite, type LumenAuthoringDatabase,
} from '../src/index.js';
import { admin, createAuthoringFixture, hash, openAuthoringDatabase } from './authoring-fixture.js';
import { asUser, createLumenFixture } from './netron-fixture.js';

const docId = 'chapter.md';
const seed = '🔬\r\nalpha alpha';
const conflict = { success: false, conflict: true };
const ack = (id: number, version = 1) => ({ success: true, id, version });
function selection(source = seed, baseRevision = 0, quote = 'alpha') {
  const from = source.lastIndexOf(quote);
  return { from, to: from + quote.length, quote, baseRevision, baseHash: hash(source) };
}
function open(operationId = 'first') {
  return { ...selection(), action: 'create' as const, docId, operationId, body: 'A question' };
}
const key = { docId, id: 1 };
const reply = { ...key, action: 'reply' as const, version: 1, operationId: 'answer', body: 'An answer' };

describe('live discussions', () => {
  it('claims a disk source once, attributes the author on Netron and pages by status and reply ID', async () => {
    const { live } = await createAuthoringFixture();
    const service = createLumenFixture({ [docId]: seed }, {}, live);
    const editor = await asUser(service, 'editor'), owner = await asUser(service, 'admin');
    const notify = vi.fn(), edits = vi.fn();
    live.observeLiveEdits(notify);
    live.on('live-edit', edits);
    expect(await editor.listLiveDiscussions({ docId })).toEqual({
      docId, headRevision: 0, headHash: hash(seed), threads: [], more: false,
    });
    expect(await editor.getLiveDiscussion(key)).toBeNull();
    expect(await live.getDocument(docId)).toBeUndefined();
    expect(await editor.writeLiveDiscussion(open())).toEqual(ack(1));
    expect(await editor.writeLiveDiscussion(open('second'))).toEqual(ack(2));
    expect(await editor.writeLiveDiscussion(open('third'))).toEqual(ack(3));
    expect(await owner.writeLiveDiscussion(reply)).toEqual(ack(1, 2));
    expect(await editor.writeLiveDiscussion({ ...key, action: 'resolve', operationId: 'close', version: 2 })).toEqual(ack(1, 3));
    expect(await editor.writeLiveDiscussion({ ...reply, version: 3 })).toEqual(conflict);
    const closed = await owner.listLiveDiscussions({ docId, status: 'resolved', limit: 1 });
    expect(closed).toMatchObject({ threads: [{
      id: 1, version: 3, author: 'verified-editor', body: 'A question', resolved: true, replyCount: 1,
      createdAt: expect.any(Number), updatedAt: expect.any(Number), from: 10, to: 15, quote: 'alpha',
      anchorRevision: 0, detached: false,
    }], more: false });
    const page = await editor.listLiveDiscussions({ docId, status: 'open', limit: 1 });
    expect(page).toMatchObject({ threads: [{ id: 3 }], more: true });
    expect(await editor.listLiveDiscussions({ docId, status: 'open', beforeId: page.threads[0]!.id }))
      .toMatchObject({ threads: [{ id: 2 }], more: false });
    expect(await editor.writeLiveDiscussion({ ...key, action: 'reopen', operationId: 'again', version: 3 })).toEqual(ack(1, 4));
    expect(await editor.writeLiveDiscussion({ ...reply, version: 4, body: 'Thanks!' })).toEqual(ack(1, 5));
    const one = await owner.getLiveDiscussion({ ...key, limit: 1 });
    expect(one).toMatchObject({ thread: { resolved: false, version: 5, replyCount: 2 },
      replies: [{ id: 2, author: admin.userId, body: 'An answer', createdAt: expect.any(Number) }], more: true });
    expect(await owner.getLiveDiscussion({ ...key, afterId: one!.replies[0]!.id }))
      .toMatchObject({ replies: [{ id: 5, author: 'verified-editor', body: 'Thanks!' }], more: false });
    expect(await owner.getLiveRevision({ docId, revision: 0 })).toMatchObject({ content: seed, author: null });
    expect(await owner.readLiveEdits({ docId, afterRevision: 0, afterHash: hash(seed) })).toEqual({ docId, changes: [], more: false });
    expect(await live.getDocument(docId)).toMatchObject({ revision: 0, content: seed, origin: 'disk' });
    expect(notify.mock.calls.filter(([event]) => event.type === 'discussions')).toHaveLength(7);
    expect(notify.mock.calls.filter(([event]) => event.type === 'notifications')).toHaveLength(2);
    expect(notify).toHaveBeenCalledTimes(9);
    expect(edits).not.toHaveBeenCalled();
  });

  it('tracks the exact occurrence through UTF-16 splices and never searches after overlap or reset', async () => {
    const { live } = await createAuthoringFixture();
    await live.writeLiveDiscussion(open(), admin, seed);
    const anchor = async () => (await live.getLiveDiscussion(key, admin))!.thread;
    let source = seed, revision = 0;
    async function splice(from: number, to: number, patch: string) {
      const change = await live.applyEdit({ mode: 'range', docId, baseRevision: revision,
        baseHash: hash(source), from, to, patch, operationId: 'splice-' + revision }, admin);
      expect(change.success).toBe(true);
      source = change.content!;
      revision = change.revision;
    }
    await splice(10, 10, '🔬');
    expect(await anchor()).toMatchObject({ from: 12, to: 17, anchorRevision: 1, version: 1 });
    await splice(17, 17, '!');
    expect(await anchor()).toMatchObject({ from: 12, to: 17 });
    await splice(0, 4, '');
    expect(await anchor()).toMatchObject({ from: 8, to: 13 });
    await splice(9, 10, 'l'); // same bytes, but the quoted occurrence was touched
    expect(await anchor()).toMatchObject({ from: null, to: null, quote: 'alpha', detached: true, anchorRevision: 0 });
    const reattach = { ...key, action: 'reattach' as const, ...selection(source, revision), operationId: 'attach', version: 1 };
    expect(await live.writeLiveDiscussion({ ...reattach, baseRevision: 0 }, admin)).toEqual(conflict);
    expect(await live.writeLiveDiscussion(reattach, admin)).toEqual(ack(1, 2));
    expect(await anchor()).toMatchObject({ from: 8, to: 13, detached: false, anchorRevision: 4 });
    await splice(10, 10, 'X');
    expect(await anchor()).toMatchObject({ from: null, to: null, detached: true, anchorRevision: 4 });
    await live.writeLiveDiscussion({ ...reattach, ...selection(source, revision), version: 2, operationId: 'second-anchor' }, admin);
    expect(await anchor()).toMatchObject({ from: 0, to: 5, detached: false });
    const reset = await live.applyEdit({ docId, mode: 'append', patch: 'more', baseRevision: revision, baseHash: hash(source) }, admin);
    expect(await anchor()).toMatchObject({ detached: true, quote: 'alpha' });
    await live.writeLiveDiscussion({ ...reattach, ...selection(reset.content!, reset.revision), version: 3, operationId: 'third-anchor' }, admin);
    expect(await anchor()).toMatchObject({ from: 0, to: 5, detached: false });
    expect(await live.restoreLiveRevision({ docId, baseHash: reset.hash!, baseRevision: reset.revision,
      operationId: 'restore', revision: 0, hash: hash(seed) }, admin)).toMatchObject({ success: true });
    expect(await anchor()).toMatchObject({ detached: true, quote: 'alpha', from: null, to: null });
  });

  it('deduplicates requests across connections, chooses one competing writer and isolates corpora', async () => {
    const { live, options, filename } = await createAuthoringFixture();
    const { manager } = await openAuthoringDatabase(filename, false);
    const other = new LiveEditService(options, manager);
    const third = new LiveEditService({ corpusId: 'another' }, manager);
    const notices = vi.fn();
    for (const service of [live, other]) service.observeLiveEdits(notices);
    expect(await Promise.all([live, other].map(api => api.writeLiveDiscussion(open(), admin, seed)))).toEqual([ack(1), ack(1)]);
    expect(await other.writeLiveDiscussion({ ...open(), body: 'Edited request' }, admin)).toEqual(conflict);
    const second = { ...reply, body: 'Second answer', operationId: 'other' };
    const results = await Promise.all([live.writeLiveDiscussion(reply, admin), other.writeLiveDiscussion(second, admin)]);
    expect(results).toContainEqual(ack(1, 2));
    expect(results).toContainEqual(conflict);
    expect(await third.getLiveDiscussion(key, admin, seed)).toBeNull();
    expect(await other.writeLiveDiscussion({ ...key, action: 'resolve', operationId: 'done', version: 2 }, admin)).toEqual(ack(1, 3));
    const reopened = new LiveEditService(options, manager);
    expect(await reopened.writeLiveDiscussion(open(), admin)).toEqual(ack(1));
    expect(await reopened.writeLiveDiscussion(results[0]!.success ? reply : second, admin)).toEqual(ack(1, 2));
    expect((await reopened.getLiveDiscussion(key, admin))!.replies).toHaveLength(1);
    expect(notices).toHaveBeenCalledTimes(3);
  });

  it('checks current, original and intermediate historical document grants, even on receipt replay', async () => {
    const { live } = await createAuthoringFixture();
    const service = createLumenFixture({ [docId]: seed }, {}, live);
    const editor = await asUser(service, 'editor'), owner = await asUser(service, 'admin');
    const restricted = '---\naccess: confidential\n---\n' + seed;
    const denied = { code: 403 };
    const create = open();
    for (const token of [undefined, 'reader']) {
      const caller = await asUser(service, token), code = token ? 403 : 401;
      await expect(caller.writeLiveDiscussion(create)).rejects.toMatchObject({ code });
      await expect(caller.getLiveDiscussion(key)).rejects.toMatchObject({ code });
      await expect(caller.listLiveDiscussions({ docId })).rejects.toMatchObject({ code });
    }
    expect(await owner.writeLiveDiscussion(create)).toEqual(ack(1));
    await owner.saveLiveEdit({ docId, mode: 'replace', baseHash: hash(seed), baseRevision: 0, patch: restricted });
    await expect(editor.writeLiveDiscussion(reply)).rejects.toMatchObject(denied);
    await expect(editor.listLiveDiscussions({ docId })).rejects.toMatchObject(denied);
    const privateRoot = { ...open('restricted'), ...selection(restricted, 1), body: 'Private body' };
    expect(await owner.writeLiveDiscussion(privateRoot)).toEqual(ack(2));
    expect(await owner.writeLiveDiscussion(reply)).toEqual(ack(1, 2));
    await owner.saveLiveEdit({ docId, mode: 'replace', baseHash: hash(restricted), baseRevision: 1, patch: seed });
    const downgraded = { ...admin, roles: ['staff'] };
    const hidden = { code: 404 };
    await expect(live.writeLiveDiscussion(privateRoot, downgraded)).rejects.toMatchObject(hidden);
    await expect(live.writeLiveDiscussion(reply, downgraded)).rejects.toMatchObject(hidden);
    await expect(editor.getLiveDiscussion(key)).rejects.toMatchObject(hidden);
    await expect(editor.listLiveDiscussions({ docId })).rejects.toMatchObject(hidden);
    expect(await editor.getEditableDocument(docId)).toMatchObject({ content: seed, revision: 2 });
    expect(await owner.writeLiveDiscussion({ ...key, id: 2, version: 1, operationId: 'reattach',
      action: 'reattach', ...selection(seed, 2) })).toEqual(ack(2, 2));
    await expect(editor.getLiveDiscussion({ docId, id: 2 })).rejects.toMatchObject(hidden);
    await expect(editor.writeLiveDiscussion({ ...reply, id: 2, version: 2 })).rejects.toMatchObject(hidden);
    expect(await owner.getLiveDiscussion(key)).toMatchObject({ replies: [{ body: 'An answer' }] });
  });

  it('moves an identical quote at offset zero past an inserted duplicate and rejects reattaching a live anchor', async () => {
    const { live } = await createAuthoringFixture();
    const source = 'Private draft', patch = 'Private 😀 ';
    const client = await asUser(createLumenFixture({ [docId]: source }, {}, live), 'editor');
    expect(await client.writeLiveDiscussion({ ...open(), ...selection(source, 0, 'Private') })).toEqual(ack(1));
    const edit = { docId, baseRevision: 0, baseHash: hash(source), operationId: 'duplicate',
      mode: 'range' as const, from: 0, to: 0, patch };
    expect(await client.saveLiveEdit(edit)).toMatchObject({ revision: 1 });
    expect(await client.writeLiveDiscussion({ ...key, version: 1, operationId: 'retarget', action: 'reattach',
      ...selection(patch + source, 1, 'Private'), from: 0, to: 7 })).toEqual(conflict);
    expect(await client.getLiveDiscussion(key)).toMatchObject({ headRevision: 1, thread: {
      anchorRevision: 1, detached: false, from: patch.length, to: patch.length + 7,
    } });
  });

  it('rejects forged identity, malformed cursors, excess text, split boundaries and stale source claims', async () => {
    const { live } = await createAuthoringFixture();
    const editor = await asUser(createLumenFixture({ [docId]: seed }, {}, live), 'editor');
    const bad = { code: 400 };
    for (const extra of [
      { author: 'forged' }, { roles: ['admin'] }, { operationId: '$bad' }, { action: 'unknown' },
      { body: ' ' }, { body: 'x'.repeat(4001) }, { body: '\0' }, { from: -1 }, { to: 10 },
      { quote: '\ud800', from: 0, to: 1 }, { from: 0, to: 4097, quote: 'a'.repeat(4097) },
    ]) await expect(editor.writeLiveDiscussion({ ...open(), ...extra } as LiveDiscussionWrite)).rejects.toMatchObject(bad);
    for (const extra of [{ beforeId: -1 }, { status: 'hidden' }, { limit: 51 }, { docId: '../file.md' }])
      await expect(editor.listLiveDiscussions({ docId, ...extra } as never)).rejects.toMatchObject(bad);
    await expect(editor.getLiveDiscussion({ ...key, afterId: 0.1 })).rejects.toMatchObject(bad);
    for (const extra of [{ from: 3, to: 9, quote: '\nalpha' }, { quote: 'beta!' }, { baseHash: hash('') }, { baseRevision: 1 }])
      expect(await editor.writeLiveDiscussion({ ...open(), ...extra })).toEqual(conflict);
    expect(await live.getDocument(docId)).toBeUndefined();
  });

  it('indexes bounded overlap and shift queries and rolls an entire action back if the receipt cannot commit', async () => {
    const { live, manager } = await createAuthoringFixture();
    const db = await manager.getConnection<LumenAuthoringDatabase>(), notifications = vi.fn();
    live.observeLiveEdits(notifications);
    await sql`create trigger refuse_receipt before insert on lumen_discussion_actions
      begin select raise(abort, 'refuse receipt'); end`.execute(db);
    await expect(live.writeLiveDiscussion(open(), admin, seed)).rejects.toThrow('refuse receipt');
    expect(await live.getDocument(docId)).toBeUndefined();
    expect(await db.selectFrom('lumen_discussions').selectAll().execute()).toEqual([]);
    expect(notifications).not.toHaveBeenCalled();
    await sql`drop trigger refuse_receipt`.execute(db);
    expect(await live.writeLiveDiscussion(open(), admin, seed)).toEqual(ack(1));
    expect(notifications).toHaveBeenCalledTimes(1);
    for (const filter of [
      sql`start_offset > 495904 and start_offset < 500000 and end_offset > 500000`,
      sql`start_offset >= 500000`,
    ]) {
      const plan = await sql<{ detail: string }>`explain query plan update lumen_discussions set start_offset=null
        where corpus='test-corpus' and path=${docId} and start_offset is not null and ${filter}`.execute(db);
      expect(plan.rows.some(row => row.detail.includes('lumen_discussions_anchor'))).toBe(true);
    }
  });

  it('upgrades revision history without changing receipts and detaches after a missing projection', async () => {
    const { manager } = await openAuthoringDatabase(undefined, false);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    const config = { useTransactions: true, advisoryLock: false, enforceChecksums: true };
    const prior = [lumenAuthoringMigration, lumenCollaborationMigration, lumenRevisionHistoryMigration];
    await new MigrationRunner(db, prior, config).up();
    const live = new LiveEditService({ corpusId: 'upgrade' }, manager);
    const edit = { docId, operationId: 'range', mode: 'range' as const, baseHash: hash(seed),
      baseRevision: 0, from: 0, to: 0, patch: 'A' };
    const ack = await live.applyEdit(edit, admin, seed);
    await expect(live.listLiveDiscussions({ docId }, admin)).rejects.toThrow('migration');
    await new MigrationRunner(db, [...prior, lumenDiscussionMigration], config).up();
    expect(await live.applyEdit(edit, admin)).toEqual(ack);
    const create = { ...open(), ...selection(ack.content!, ack.revision) };
    await live.writeLiveDiscussion(create, admin);
    await db.updateTable('lumen_documents').set({ discussion_revision: 0 }).where('path', '=', docId).execute();
    expect((await live.getLiveDiscussion(key, admin))!.thread.detached).toBe(true);
    await live.writeLiveDiscussion({ ...create, operationId: 'new' }, admin);
    expect((await live.listLiveDiscussions({ docId }, admin)).threads.map(t => t.detached)).toEqual([false, true]);
  });
});
