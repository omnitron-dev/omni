import { describe, expect, it, vi } from 'vitest';
import { MigrationRunner } from '@omnitron-dev/titan-database/migration';
import {
  LiveEditService, lumenAuthoringMigration, lumenCollaborationMigration, lumenRevisionHistoryMigration,
  type LiveEditResult, type LiveRevisionRestore, type LumenAuthoringDatabase,
} from '../src/index.js';
import { admin, createAuthoringFixture, hash, openAuthoringDatabase } from './authoring-fixture.js';
import { asUser, createLumenFixture } from './netron-fixture.js';

const docId = 'chapter.md';
const seed = '# Original 🌍\r\nRepeated text';
const first = '# Draft\nFirst';
const second = '# Draft\r\nSecond 🔬';
const privateText = '---\naccess: confidential\n---\n# Restricted draft';
const initial = { revision: 0, hash: hash(seed) };
const replacement = (base: Pick<LiveEditResult, 'revision' | 'hash'>, patch: string) => ({
  docId, mode: 'replace' as const, baseRevision: base.revision, baseHash: base.hash!, patch,
});
const restore = (target: typeof initial, head: Pick<LiveEditResult, 'revision' | 'hash'>, operationId = 'restore-1'): LiveRevisionRestore => ({
  docId, revision: target.revision, hash: target.hash, baseRevision: head.revision, baseHash: head.hash!, operationId,
});

describe('Lumen document history', () => {
  it('pages authorized metadata independently of the moving head and reads a selected version over Netron', async () => {
    const { live } = await createAuthoringFixture();
    const service = createLumenFixture({ [docId]: seed }, {}, live);
    const editor = await asUser(service, 'editor'), owner = await asUser(service, 'admin');
    const base = { ...initial, author: null, restoredFrom: null, byteLength: Buffer.byteLength(seed), updatedAt: 0 };
    expect(await editor.listLiveRevisions({ docId })).toEqual({
      docId, headRevision: 0, headHash: initial.hash, revisions: [base], more: false,
    });
    expect(await editor.getLiveRevision({ docId, revision: 0 })).toEqual({ docId, ...base, content: seed });
    expect(await editor.getLiveRevision({ docId, revision: 1 })).toBeNull();
    expect(await editor.getLiveRevision({ docId: 'absent.md', revision: 0 })).toBeNull();
    const one = await editor.saveLiveEdit(replacement(initial, first));
    const two = await owner.saveLiveEdit(replacement(one, second));
    const newest = await editor.listLiveRevisions({ docId, limit: 1 });
    expect(newest).toEqual({
      docId, headRevision: 2, headHash: hash(second), more: true, revisions: [{
        revision: 2, author: admin.userId, updatedAt: expect.any(Number), restoredFrom: null,
        hash: hash(second), byteLength: Buffer.byteLength(second),
      }],
    });
    expect(newest.revisions[0]!.updatedAt).toBeGreaterThan(0);
    const selected = await editor.getLiveRevision({ docId, revision: 1 });
    expect(selected).toMatchObject({ docId, content: first, author: 'verified-editor', hash: hash(first) });
    const ack = await editor.restoreLiveRevision(restore(selected!, two));
    expect(ack).toEqual({ success: true, revision: 3, hash: hash(first), content: first });
    expect(await editor.getLiveRevision({ docId, revision: 3 })).toMatchObject({
      content: first, restoredFrom: 1, author: 'verified-editor',
    });
    const older = await editor.listLiveRevisions({ docId, beforeRevision: newest.revisions[0]!.revision });
    expect(older).toMatchObject({ headRevision: 3, more: false, revisions: [
      { revision: 1, author: 'verified-editor' }, { revision: 0, author: null },
    ] });
    const cursor = { docId, afterRevision: 2, afterHash: hash(second) };
    expect(await editor.readLiveEdits(cursor)).toEqual({ docId, more: false, changes: [{
      revision: 3, from: 0, to: second.length, patch: first, hash: hash(first), operationId: 'restore-1',
    }] });
    expect((await owner.readLiveEdits(cursor)).changes[0]!.operationId).toBeNull();
  });

  it('rejects forged identity, invalid cursors, stale targets and loss of permissions on either side', async () => {
    const { live } = await createAuthoringFixture();
    const service = createLumenFixture({ [docId]: seed }, {}, live);
    const reader = await asUser(service, 'reader'), editor = await asUser(service, 'editor');
    const unauthenticated = await asUser(service);
    const hidden = await live.applyEdit(replacement(initial, privateText), admin, seed);
    const request = restore(initial, hidden);
    for (const caller of [reader, unauthenticated]) {
      const error = { code: caller === reader ? 403 : 401 };
      await expect(caller.listLiveRevisions({ docId })).rejects.toMatchObject(error);
      await expect(caller.getLiveRevision({ docId, revision: 0 })).rejects.toMatchObject(error);
      await expect(caller.restoreLiveRevision(request)).rejects.toMatchObject(error);
    }
    await expect(editor.getLiveRevision({ docId, revision: 0 })).rejects.toMatchObject({ code: 403 });
    await expect(editor.restoreLiveRevision(request)).rejects.toMatchObject({ code: 403 });
    const restored = await live.restoreLiveRevision(request, admin);
    expect(restored.content).toBe(seed);
    expect((await editor.listLiveRevisions({ docId, limit: 1 })).revisions).toHaveLength(1);
    await expect(editor.listLiveRevisions({ docId })).rejects.toMatchObject({ code: 403 });
    await expect(editor.getLiveRevision({ docId, revision: 1 })).rejects.toMatchObject({ code: 403 });
    await expect(editor.restoreLiveRevision(restore({ revision: 1, hash: hash(privateText) }, restored)))
      .rejects.toMatchObject({ code: 403 });
    // A replay must still admit the confidential base that preceded the restore.
    await expect(live.restoreLiveRevision(request, { ...admin, roles: ['staff'] })).rejects.toMatchObject({ code: 403 });
    const bad = { code: 400 };
    for (const input of [{ beforeRevision: 0 }, { limit: 51 }, { limit: 0.5 }, { roles: ['admin'] }, { docId: '../a.md' }])
      await expect(editor.listLiveRevisions({ docId, ...input })).rejects.toMatchObject(bad);
    await expect(editor.getLiveRevision({ docId, revision: -1 })).rejects.toMatchObject(bad);
    for (const input of [{ baseHash: 'bad' }, { revision: 1 }, { patch: 'spoofed' }, { userId: admin.userId }, { operationId: '' }])
      await expect(editor.restoreLiveRevision({ ...request, ...input })).rejects.toMatchObject(bad);
    expect(await editor.restoreLiveRevision({ ...restore(initial, restored), hash: hash('wrong') }))
      .toMatchObject({ success: false, conflict: true });
    expect(await live.getDocumentVersion(docId)).toEqual({ revision: 2, hash: initial.hash });
  });

  it('acknowledges a retry after restart without duplicating notifications or confusing identical source versions', async () => {
    const { live, filename, options } = await createAuthoringFixture();
    const one = await live.applyEdit(replacement(initial, seed), admin, seed);
    const two = await live.applyEdit(replacement(one, second), admin);
    const request = restore(initial, two);
    const changed = vi.fn();
    live.observeLiveEdits(changed);
    const ack = await live.restoreLiveRevision(request, admin);
    expect(ack).toMatchObject({ success: true, revision: 3, hash: initial.hash, content: seed });
    expect(changed).toHaveBeenCalledOnce();
    const latest = await live.applyEdit(replacement(ack, 'A substantially different length'), admin);
    const restarted = new LiveEditService(options, (await openAuthoringDatabase(filename, false)).manager);
    const replay = vi.fn();
    restarted.observeLiveEdits(replay);
    expect(await restarted.restoreLiveRevision(request, admin)).toEqual(ack);
    expect(await restarted.restoreLiveRevision({ ...request, revision: 1 }, admin)).toMatchObject({ success: false });
    expect(await restarted.applyEdit({ docId, mode: 'range', baseRevision: 2, baseHash: hash(second),
      from: 0, to: second.length, operationId: request.operationId, patch: seed }, admin)).toMatchObject({ success: false });
    expect(await restarted.restoreLiveRevision({ ...request, operationId: 'different-op' }, admin))
      .toMatchObject({ conflict: true, success: false, revision: latest.revision });
    expect(await restarted.getDocumentVersion(docId)).toEqual({ revision: latest.revision, hash: latest.hash });
    expect(replay).not.toHaveBeenCalled();
    const other = new LiveEditService({ corpusId: 'outside' }, (await openAuthoringDatabase(filename, false)).manager);
    expect(await other.getLiveRevision({ docId, revision: 3 }, admin)).toBeNull();
    await expect(other.restoreLiveRevision(request, admin)).rejects.toMatchObject({ code: 404 });
  });

  it('restores server-owned content above the patch budget and respects the document limit', async () => {
    const { live, manager, options } = await createAuthoringFixture({ maxPatchBytes: 32 });
    const large = '🌍 '.repeat(60_000);
    const one = await live.applyEdit(replacement({ revision: 0, hash: hash(large) }, first), admin, large);
    const request = restore({ revision: 0, hash: hash(large) }, one);
    const strict = new LiveEditService({ ...options, maxDocumentBytes: 1024 }, manager);
    expect(await strict.restoreLiveRevision(request, admin)).toMatchObject({ success: false });
    expect(await live.restoreLiveRevision(request, admin)).toMatchObject({ revision: 2, success: true, content: large });
    expect(await live.readLiveEdits({ docId, afterRevision: 1, afterHash: hash(first) }, admin))
      .toMatchObject({ changes: [{ from: 0, to: first.length, patch: large }] });
  });

  it('allows exactly one winner between a restore and an ordinary edit on independent connections', async () => {
    const { live, options, filename } = await createAuthoringFixture();
    const peer = new LiveEditService(options, (await openAuthoringDatabase(filename, false)).manager);
    const one = await live.applyEdit(replacement(initial, first), admin, seed);
    const attempts = await Promise.all([
      live.restoreLiveRevision(restore(initial, one), admin),
      peer.applyEdit(replacement(one, second), admin),
    ]);
    expect(attempts.filter(result => result.success)).toHaveLength(1);
    expect(attempts.filter(result => result.conflict)).toHaveLength(1);
    expect((await live.getHistory(docId, admin)).map(row => row.revision)).toEqual([2, 1, 0]);
  });

  it('returns a short metadata page and a usable cursor when the authorized text budget fills', async () => {
    const { live } = await createAuthoringFixture({ maxDocumentBytes: 4 * 1024 * 1024 });
    const large = 'x'.repeat(3 * 1024 * 1024);
    const saved = await live.applyEdit({ docId, patch: 'a', baseRevision: 0, baseHash: hash(large) }, admin, large);
    await live.applyEdit({ docId, patch: 'b', baseRevision: 1, baseHash: saved.hash! }, admin);
    const page = await live.listLiveRevisions({ docId, limit: 10 }, admin);
    expect(page.revisions.map(item => item.revision)).toEqual([2, 1]);
    expect(page.more).toBe(true);
    expect(JSON.stringify(page).length).toBeLessThan(1024);
    const last = await live.listLiveRevisions({ docId, beforeRevision: page.revisions.at(-1)!.revision }, admin);
    expect(last.revisions.map(item => item.revision)).toEqual([0]);
    expect(last.more).toBe(false);
  });

  it('keeps v2 edits readable, rolls back before upgrade and rejects damaged restoration receipts', async () => {
    const { manager } = await openAuthoringDatabase(undefined, false);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    const config = { useTransactions: true, advisoryLock: false, enforceChecksums: true };
    const prior = [lumenAuthoringMigration, lumenCollaborationMigration];
    await new MigrationRunner(db, prior, config).up();
    const live = new LiveEditService({ corpusId: 'upgrade' }, manager);
    const range = { ...replacement(initial, first), mode: 'range' as const,
      from: 0, to: seed.length, operationId: 'existing' };
    const one = await live.applyEdit(range, admin, seed);
    const request = restore(initial, one);
    await expect(live.restoreLiveRevision(request, admin)).rejects.toThrow('restored_from');
    expect(await live.getDocumentVersion(docId)).toEqual({ revision: 1, hash: hash(first) });
    await new MigrationRunner(db, [...prior, lumenRevisionHistoryMigration], config).up();
    expect(await live.applyEdit(range, admin)).toEqual(one);
    expect(await live.restoreLiveRevision(request, admin)).toMatchObject({ success: true });
    const cursor = { docId, afterRevision: 0, afterHash: initial.hash };
    expect((await live.readLiveEdits(cursor, admin)).changes.map(row => row.patch)).toEqual([first, seed]);
    expect((await live.listLiveRevisions({ docId }, admin)).revisions.map(row => row.restoredFrom)).toEqual([0, null, null]);
    await db.updateTable('lumen_document_ranges').set({ restored_from: 1 }).where('revision', '=', 2).execute();
    await expect(live.restoreLiveRevision(request, admin)).rejects.toThrow('integrity');
    await expect(live.readLiveEdits(cursor, admin)).rejects.toThrow('integrity');
    await expect(live.listLiveRevisions({ docId }, admin)).rejects.toThrow('provenance');
  });
});
