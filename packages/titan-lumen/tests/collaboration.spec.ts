import { describe, expect, it, vi } from 'vitest';
import { sql } from '@omnitron-dev/titan-database';
import { MigrationRunner } from '@omnitron-dev/titan-database/migration';
import {
  AccessFilterService, DEFAULT_MAX_DOCUMENT_BYTES, DEFAULT_MAX_PATCH_BYTES,
  LiveEditService, lumenAuthoringMigration, lumenCollaborationMigration,
  type LiveRangeEdit, type LumenAuthoringDatabase,
} from '../src/index.js';
import { admin, createAuthoringFixture, hash, openAuthoringDatabase, writer } from './authoring-fixture.js';
import { asUser, createLumenFixture } from './netron-fixture.js';

const docId = 'guide.md';
const seed = 'A😀\r\nrepeat repeat';
const cursor = { docId, afterRevision: 0, afterHash: hash(seed) };
function edit(overrides: Partial<LiveRangeEdit> = {}): LiveRangeEdit {
  return {
    docId, mode: 'range', from: 12, to: 18, patch: 'β', operationId: 'session-a:1',
    baseRevision: 0, baseHash: cursor.afterHash, ...overrides,
  };
}
const first = 'A😀\r\nrepeat β';
const second = edit({ from: 1, to: 3, patch: '🌍', baseRevision: 1, baseHash: hash(first), operationId: 'session-b:1' });
const finalText = 'A🌍\r\nrepeat β';

describe('collaborative editing by exact source ranges', () => {
  it('resumes after the editor cursor through native Netron with per-author receipts', async () => {
    const { live, options } = await createAuthoringFixture();
    const service = createLumenFixture({ [docId]: seed }, { liveEdit: options }, live);
    const alice = await asUser(service, 'admin'), bob = await asUser(service, 'editor');
    const reader = await asUser(service, 'reader');
    await expect(service.readLiveEdits(cursor)).rejects.toMatchObject({ code: 401 });
    await expect(reader.readLiveEdits(cursor)).rejects.toMatchObject({ code: 403 });
    expect(await alice.readLiveEdits(cursor)).toEqual({ docId, changes: [], more: false });
    expect(await alice.readLiveEdits({ ...cursor, afterHash: hash('changed') })).toMatchObject({ reset: true });
    expect(await alice.saveLiveEdit(edit())).toEqual({ success: true, revision: 1, hash: hash(first), content: first });
    expect(await bob.saveLiveEdit(second)).toEqual({ success: true, revision: 2, hash: hash(finalText), content: finalText });
    const page = await bob.readLiveEdits({ ...cursor, limit: 1 });
    expect(page).toEqual({ docId, changes: [
      { revision: 1, hash: hash(first), from: 12, to: 18, patch: 'β', operationId: null },
    ], more: true });
    const { revision, hash: afterHash } = page.changes[0]!;
    expect(await bob.readLiveEdits({ docId, afterRevision: revision, afterHash })).toEqual({
      docId, changes: [{ revision: 2, hash: hash(finalText), from: 1, to: 3, patch: '🌍', operationId: second.operationId }],
      more: false,
    });
    expect(await alice.readLiveEdits(cursor)).toMatchObject({ changes: [{ operationId: edit().operationId }, { operationId: null }] });
    expect(await bob.readLiveEdits({ docId, afterRevision: 2, afterHash: hash(finalText) })).toEqual({ docId, changes: [], more: false });
    expect(await bob.getEditableDocument(docId)).toMatchObject({
      revision: 2, content: finalText,
      limits: { maxPatchBytes: DEFAULT_MAX_PATCH_BYTES, maxDocumentBytes: DEFAULT_MAX_DOCUMENT_BYTES },
    });
  });

  it('advertises the effective UTF-8 budgets on disk and persisted snapshots and enforces both', async () => {
    const limits = { maxPatchBytes: 4, maxDocumentBytes: 8 };
    const { live, options } = await createAuthoringFixture(limits);
    const service = createLumenFixture({ [docId]: '🌍' }, { liveEdit: { ...options, maxPatchBytes: 99 } }, live);
    const editor = await asUser(service, 'editor');
    expect((await editor.getEditableDocument(docId))?.limits).toEqual(limits);
    const atEnd = edit({ baseHash: hash('🌍'), from: 2, to: 2, patch: '😀' });
    await expect(editor.saveLiveEdit(atEnd)).resolves.toMatchObject({ success: true, revision: 1, content: '🌍😀' });
    expect((await editor.getEditableDocument(docId))?.limits).toEqual(limits);
    const change = edit({ baseHash: hash('🌍😀'), baseRevision: 1, from: 4, to: 4, operationId: 'session-a:2' });
    await expect(editor.saveLiveEdit({ ...change, patch: '😀x' })).resolves
      .toEqual({ success: false, revision: 1, error: 'Patch exceeds 4 bytes' });
    await expect(editor.saveLiveEdit({ ...change, patch: 'β' })).resolves
      .toEqual({ success: false, revision: 1, error: 'Document exceeds 8 bytes' });
    expect(await live.getDocument(docId)).toMatchObject({ revision: 1, content: '🌍😀' });
  });

  it('checks bytes before resolving a seed or projecting oversized sources and targets', async () => {
    const { manager, options } = await createAuthoringFixture({ maxPatchBytes: 3, maxDocumentBytes: 3 });
    const access = new AccessFilterService();
    const project = vi.spyOn(access, 'canReadEntireDocument');
    const live = new LiveEditService(options, manager, access);
    const load = vi.fn(async () => '🌍');
    const change = edit({ from: 0, to: 0, baseHash: hash('🌍') });
    expect(await live.applyEdit({ ...change, patch: '😀' }, admin, load)).toMatchObject({ success: false });
    expect(load).not.toHaveBeenCalled();
    expect(await live.applyEdit(change, admin, load)).toEqual({
      success: false, revision: 0, error: 'Source document exceeds 3 bytes',
    });
    expect(project).not.toHaveBeenCalled();
    expect(await live.applyEdit({ ...change, baseHash: hash('γ') }, admin, 'γ'))
      .toEqual({ success: false, revision: 0, error: 'Document exceeds 3 bytes' });
    expect(project.mock.calls.map(([text]) => text)).toEqual(['γ']);
    expect(await live.getDocument(docId)).toBeUndefined();
  });

  it('gives a concurrent durable edit precedence over an in-flight disk read', async () => {
    const { live } = await createAuthoringFixture();
    const load = vi.fn(async () => {
      expect(await live.applyEdit(edit(), admin, seed)).toMatchObject({ success: true, revision: 1 });
      return seed;
    });
    expect(await live.applyEdit(edit({ patch: 'later' }), writer, load))
      .toMatchObject({ success: false, conflict: true, revision: 1 });
    expect(await live.applyEdit(edit(), admin, load)).toMatchObject({ success: true, revision: 1, content: first });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('rejects every splice that would put a result boundary inside CRLF', async () => {
    const { live } = await createAuthoringFixture();
    const source = 'a\rX\nb';
    const splice = edit({ from: 2, to: 3, baseHash: hash(source) });
    const notify = vi.fn();
    live.on('live-edit', notify);
    for (const patch of ['', '\nx', 'x\r']) {
      expect(await live.applyEdit({ ...splice, patch }, admin, source))
        .toMatchObject({ success: false, error: expect.stringContaining('CRLF') });
    }
    expect(notify).not.toHaveBeenCalled();
    expect(await live.getDocument(docId)).toBeUndefined();
    const whole = { ...splice, to: 4, patch: '\r\n' };
    const ack = await live.applyEdit(whole, admin, source);
    expect(ack).toMatchObject({ success: true, revision: 1, content: 'a\r\r\nb' });
    expect(await live.applyEdit(whole, admin)).toEqual(ack);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(await live.readLiveEdits({ ...cursor, afterHash: hash(source) }, admin))
      .toMatchObject({ changes: [{ from: 2, to: 4, patch: '\r\n' }] });
  });

  it('replays the same ACK after restart and a later edit without republishing or overwriting', async () => {
    const { live, options, manager, filename } = await createAuthoringFixture();
    const event = vi.fn();
    live.on('live-edit', event);
    const accepted = await live.applyEdit(edit(), admin, seed);
    await live.applyEdit(second, writer);
    expect(event).toHaveBeenCalledTimes(2);
    expect(event.mock.calls[0]![0]).toMatchObject({ from: 12, to: 18, mode: 'range' });
    await manager.closeAll();
    const reopened = new LiveEditService(options, (await openAuthoringDatabase(filename)).manager);
    const duplicate = vi.fn();
    reopened.on('live-edit', duplicate);
    expect(await reopened.applyEdit(edit(), admin)).toEqual(accepted);
    const reused = await reopened.applyEdit(edit({ patch: 'changed' }), admin);
    expect(reused).toMatchObject({ success: false, error: expect.stringContaining('Operation ID') });
    expect(reused).not.toHaveProperty('content');
    expect(await reopened.applyEdit(edit({ ...second, operationId: edit().operationId, baseRevision: 2, baseHash: hash(finalText) }), admin))
      .toMatchObject({ success: false, error: expect.stringContaining('Operation ID') });
    expect(await reopened.applyEdit(edit(), writer)).toMatchObject({ success: false, conflict: true, revision: 2 });
    expect(duplicate).not.toHaveBeenCalled();
    expect(await reopened.getDocument(docId)).toMatchObject({ revision: 2, content: finalText });
    expect(await reopened.getHistory(docId, admin)).toHaveLength(3);
  });

  it('serializes identical submissions on independent connections into one commit and event', async () => {
    const { live, filename, options } = await createAuthoringFixture();
    const other = new LiveEditService(options, (await openAuthoringDatabase(filename)).manager);
    const events = vi.fn();
    live.on('live-edit', events);
    other.on('live-edit', events);
    const acks = await Promise.all([live, other].map(instance => instance.applyEdit(edit(), admin, seed)));
    expect(acks[0]).toMatchObject({ success: true, revision: 1 });
    expect(acks[1]).toEqual(acks[0]);
    const results = await Promise.all([live, other].map((instance, i) =>
      instance.applyEdit({ ...second, operationId: 'competing:' + i }, admin)));
    expect(results.filter(result => result.success)).toHaveLength(1);
    expect(results.filter(result => result.conflict)).toHaveLength(1);
    expect(events).toHaveBeenCalledTimes(2);
  });

  it('rejects invalid offsets, split surrogate pairs, split CRLF and over-budget patches', async () => {
    const { live } = await createAuthoringFixture({ maxPatchBytes: 2 });
    for (const change of [
      { from: -1 }, { from: 1.1 }, { from: 12, to: 11 }, { to: 19 }, { from: 2 }, { from: 0, to: 2 },
      { from: 4 }, { from: 1, to: 4 }, { patch: '\udfff' }, { patch: '\0' }, { patch: '🌍' },
      { operationId: '' }, { operationId: 'bad id' }, { operationId: 'a'.repeat(129) },
    ]) {
      expect(await live.applyEdit(edit(change), admin, seed)).toMatchObject({ success: false });
    }
    for (const invalid of [{ author: 'fake' }, { startLine: 1 }, { mode: 'replace' }, { from: '1' }])
      expect(live.validatePayload({ ...edit(), ...invalid }).valid).toBe(false);
    expect(await live.getDocument(docId)).toBeUndefined();
    for (const invalid of [
      { limit: 0 }, { limit: 101 }, { afterRevision: -1 }, { afterHash: 'wrong' }, { docId: '../guide.md' }, { roles: ['admin'] },
    ]) await expect(live.readLiveEdits({ ...cursor, ...invalid }, admin)).rejects.toMatchObject({ code: 400 });
  });

  it('records an explicit no-op once and resets instead of inferring the range of a legacy edit', async () => {
    const { live } = await createAuthoringFixture();
    const noop = edit({ patch: 'repeat' });
    const ack = await live.applyEdit(noop, admin, seed);
    expect(ack).toMatchObject({ success: true, revision: 1, content: seed });
    expect(await live.applyEdit(noop, admin)).toEqual(ack);
    expect(await live.readLiveEdits(cursor, admin)).toMatchObject({ changes: [{ from: 12, to: 18, patch: 'repeat' }] });
    expect(await live.applyEdit({ docId, patch: 'legacy', baseHash: hash(seed), baseRevision: 1 }, admin))
      .toMatchObject({ success: true, revision: 2 });
    for (const request of [cursor, { ...cursor, afterRevision: 3 }, { ...cursor, afterHash: hash('other') }])
      expect(await live.readLiveEdits(request, admin)).toEqual({ docId, reset: true, changes: [], more: false });
  });

  it('keeps embedded blank lines and an explicit reset when a line editor changes the document', async () => {
    const { live } = await createAuthoringFixture();
    await live.applyEdit(edit(), admin, seed);
    const change = { docId, mode: 'line-range' as const, baseRevision: 1, baseHash: hash(first),
      startLine: 2, endLine: 2, patch: 'first\n\nlast\n' };
    expect(await live.applyEdit(change, admin)).toMatchObject({ revision: 2, content: 'A😀\r\nfirst\n\nlast\n' });
    expect(await live.readLiveEdits({ docId, afterRevision: 1, afterHash: hash(first) }, admin))
      .toEqual({ docId, reset: true, changes: [], more: false });
  });

  it('checks access at every poll, replay and write, including a now restricted intermediate version', async () => {
    const { live, options } = await createAuthoringFixture();
    const service = createLumenFixture({ [docId]: seed }, { liveEdit: options }, live);
    const editor = await asUser(service, 'editor');
    const privateSource = '---\naccess: confidential\n---\nPrivate';
    const hidden = edit({ from: 0, patch: privateSource });
    await expect(editor.saveLiveEdit(hidden)).rejects.toMatchObject({ code: 403 });
    expect(await live.applyEdit(hidden, admin, seed)).toMatchObject({ success: true });
    const demoted = { ...admin, roles: ['staff'] };
    await expect(editor.readLiveEdits(cursor)).rejects.toMatchObject({ code: 403 });
    await expect(live.readLiveEdits({ docId, afterRevision: 1, afterHash: hash(privateSource) }, demoted))
      .rejects.toMatchObject({ code: 403 });
    await expect(live.applyEdit(hidden, demoted)).rejects.toMatchObject({ code: 403 });
    const restore = edit({ ...second, from: 0, to: privateSource.length, patch: seed, baseHash: hash(privateSource) });
    expect(await live.applyEdit(restore, admin)).toMatchObject({ success: true });
    await expect(editor.readLiveEdits(cursor)).rejects.toMatchObject({ code: 403 });
    await expect(live.applyEdit(hidden, demoted)).rejects.toMatchObject({ code: 403 });
    await expect(live.applyEdit(restore, demoted)).rejects.toMatchObject({ code: 403 });
    expect(await editor.getEditableDocument(docId)).toMatchObject({ revision: 2, content: seed });
  });

  it('upgrades the original schema explicitly and preserves the exact history boundary', async () => {
    const { manager } = await openAuthoringDatabase(undefined, false);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    const config = { useTransactions: true, advisoryLock: false, enforceChecksums: true };
    await new MigrationRunner(db, [lumenAuthoringMigration], config).up();
    const live = new LiveEditService({ corpusId: 'upgraded' }, manager);
    const legacy = { docId, patch: first, mode: 'replace' as const, baseHash: hash(seed), baseRevision: 0 };
    expect(await live.applyEdit(legacy, admin, seed)).toMatchObject({ success: true, revision: 1 });
    await expect(live.applyEdit(second, admin)).rejects.toThrow('lumen_document_ranges');
    await new MigrationRunner(db, [lumenAuthoringMigration, lumenCollaborationMigration], config).up();
    expect(await live.applyEdit(second, admin)).toMatchObject({ success: true, revision: 2 });
    expect(await live.readLiveEdits(cursor, admin)).toMatchObject({ reset: true, changes: [] });
    expect(await live.readLiveEdits({ docId, afterRevision: 1, afterHash: hash(first) }, admin))
      .toMatchObject({ changes: [{ revision: 2, patch: '🌍' }] });
  });

  it('rolls back the whole change if its receipt cannot persist and rejects corrupt coordinates', async () => {
    const { live, manager } = await createAuthoringFixture();
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    const events = vi.fn();
    live.on('live-edit', events);
    await sql.raw("CREATE TRIGGER reject_range BEFORE INSERT ON lumen_document_ranges BEGIN SELECT RAISE(ABORT, 'range denied'); END").execute(db);
    await expect(live.applyEdit(edit(), admin, seed)).rejects.toThrow('range denied');
    expect(await live.getDocument(docId)).toBeUndefined();
    expect(await live.getHistory(docId, admin)).toEqual([]);
    expect(events).not.toHaveBeenCalled();
    await sql.raw('DROP TRIGGER reject_range').execute(db);
    await live.applyEdit(edit(), admin, seed);
    await db.updateTable('lumen_document_ranges').set({ start_offset: 5 }).where('path', '=', docId).execute();
    await expect(live.readLiveEdits(cursor, admin)).rejects.toThrow('integrity');
    await expect(live.applyEdit(edit(), admin)).rejects.toThrow('integrity');
  });
});
