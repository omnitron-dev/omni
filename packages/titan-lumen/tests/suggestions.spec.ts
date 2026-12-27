import { describe, expect, it, vi } from 'vitest';
import { sql } from '@omnitron-dev/titan-database';
import { MigrationRunner } from '@omnitron-dev/titan-database/migration';
import {
  LiveEditService, lumenAuthoringMigration, lumenCollaborationMigration, lumenRevisionHistoryMigration,
  lumenDiscussionMigration, lumenSuggestionMigration,
  type LiveSuggestionWrite, type LumenAuthoringDatabase, type LiveRangeEdit,
} from '../src/index.js';
import { admin, createAuthoringFixture, hash, openAuthoringDatabase } from './authoring-fixture.js';
import { asUser, createLumenFixture } from './netron-fixture.js';

const docId = 'notes.md', original = '🔬\r\nalpha alpha';
const at = (baseRevision = 0, source = original) => ({ docId, baseRevision, baseHash: hash(source) });
const proposal = { ...at(), operationId: 'submit', action: 'propose' as const, from: 10, to: 15, quote: 'alpha', patch: 'β' };
const decision = { ...at(), operationId: 'approve', action: 'accept' as const, id: 1 };
const conflict = { success: false, conflict: true };
const splice = (from: number, to: number, patch: string, operationId = 'edit'): LiveRangeEdit =>
  ({ ...at(), mode: 'range', from, to, patch, operationId });

describe('suggestions in durable authoring', () => {
  it('attributes submissions to Netron, lists one revision, and commits an accepted range with the reviewer', async () => {
    const { live } = await createAuthoringFixture();
    const service = createLumenFixture({ [docId]: original }, {}, live);
    const alice = await asUser(service, 'editor'), bob = await asUser(service, 'admin');
    const empty = await alice.listLiveSuggestions({ docId });
    expect(empty).toEqual({ docId, headRevision: 0, headHash: hash(original), more: false, suggestions: [] });
    const notice = vi.fn(), edited = vi.fn();
    live.observeLiveEdits(notice);
    live.on('live-edit', edited);
    expect(await alice.writeLiveSuggestion(proposal)).toEqual({
      success: true, status: 'open', id: 1, revision: 0, hash: hash(original),
    });
    expect(edited).not.toHaveBeenCalled();
    expect(await live.getDocument(docId)).toMatchObject({ revision: 0, content: original, origin: 'disk' });
    expect(await bob.listLiveSuggestions({ docId, status: 'open' })).toMatchObject({ suggestions: [{
      id: 1, author: 'verified-editor', createdAt: expect.any(Number), from: 10, to: 15,
      quote: 'alpha', patch: 'β', anchorRevision: 0, status: 'open', reviewer: null, reviewedAt: null, acceptedRevision: null,
    }] });
    const result = await bob.writeLiveSuggestion(decision);
    const content = '🔬\r\nalpha β';
    expect(result).toEqual({ success: true, status: 'accepted', id: 1, revision: 1, hash: hash(content) });
    expect(await alice.getLiveRevision({ docId, revision: 1 })).toMatchObject({ content, author: admin.userId });
    const cursor = { docId, afterRevision: 0, afterHash: hash(original) };
    expect((await alice.readLiveEdits(cursor)).changes).toEqual([{
      revision: 1, hash: hash(content), from: 10, to: 15, patch: 'β', operationId: null,
    }]);
    expect((await bob.readLiveEdits(cursor)).changes[0]!.operationId).toBe('approve');
    expect(await alice.listLiveSuggestions({ docId, status: 'accepted' })).toMatchObject({ headRevision: 1, suggestions: [{
      author: 'verified-editor', status: 'accepted', reviewer: admin.userId, reviewedAt: expect.any(Number),
      acceptedRevision: 1, from: null, to: null,
    }] });
    expect(edited).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ docId, revision: 1, mode: 'range', author: admin.userId }));
    expect(notice.mock.calls.map(([signal]) => signal.type)).toEqual(['suggestions', 'changed', 'suggestions']);
    for (const [signal] of notice.mock.calls) expect(signal).toEqual({
      type: expect.any(String), document: hash(docId), origin: expect.any(String),
    });
  });

  it('replays after lost ACK and later edits, never through a different method, body, action or operation owner', async () => {
    const { live, options, filename } = await createAuthoringFixture();
    const proposed = await live.writeLiveSuggestion(proposal, admin, original);
    const same = splice(10, 15, 'β', proposal.operationId);
    expect(await live.applyEdit(same, admin)).toMatchObject(conflict);
    expect(await live.writeLiveSuggestion({ ...decision, operationId: proposal.operationId }, admin)).toEqual(conflict);
    const saved = await live.writeLiveSuggestion(decision, admin);
    expect(saved.success).toBe(true);
    const content = '🔬\r\nalpha β';
    await live.applyEdit({ ...splice(0, 0, '🚀', 'later'), ...at(1, content) }, admin);
    const restarted = new LiveEditService(options, (await openAuthoringDatabase(filename, false)).manager);
    const notify = vi.fn(); restarted.observeLiveEdits(notify);
    expect(await restarted.writeLiveSuggestion({ ...decision }, admin)).toEqual(saved);
    expect(await restarted.writeLiveSuggestion(proposal, admin)).toEqual(proposed);
    for (const extra of [{ id: 2 }, { action: 'reject' as const }, { baseHash: hash('') }, { baseRevision: 1 }])
      expect(await restarted.writeLiveSuggestion({ ...decision, ...extra }, admin)).toEqual(conflict);
    expect(await restarted.writeLiveSuggestion({ ...proposal, patch: 'forged' }, admin)).toEqual(conflict);
    expect(await restarted.writeLiveSuggestion(decision, { ...admin, userId: 'other' })).toEqual(conflict);
    expect(await restarted.applyEdit({ ...same, operationId: 'approve' }, admin)).toMatchObject(conflict);
    expect(await restarted.applyEdit({ ...same, ...at(2, '🚀' + content), operationId: 'approve' }, admin)).toMatchObject(conflict);
    expect(await restarted.writeLiveSuggestion({ ...proposal, ...at(2, '🚀' + content),
      operationId: 'later', from: 6, to: 11 }, admin)).toEqual(conflict);
    expect(await restarted.getDocument(docId)).toMatchObject({ revision: 2, content: '🚀' + content });
    expect(notify).not.toHaveBeenCalled();
  });

  it('moves independent edits, detaches overlapping replacements and coincident insertions, and rejects detached proposals', async () => {
    const { live } = await createAuthoringFixture();
    const add = { ...proposal, operationId: 'gap', from: 10, to: 10, quote: '', patch: 'alpha 😀 ' };
    for (const input of [proposal, add, { ...add, operationId: 'same-gap', patch: 'X' },
      { ...proposal, operationId: 'delete', patch: '' }]) {
      expect(await live.writeLiveSuggestion(input, admin, original)).toMatchObject({ success: true });
    }
    const page = await live.listLiveSuggestions({ docId, limit: 2 }, admin);
    expect(page).toMatchObject({ suggestions: [{ id: 4 }, { id: 3 }], more: true });
    expect((await live.listLiveSuggestions({ docId, beforeId: page.suggestions[1]!.id }, admin)).suggestions.map(s => s.id)).toEqual([2, 1]);
    expect(await live.writeLiveSuggestion({ ...decision, id: 2 }, admin)).toMatchObject({ success: true, revision: 1 });
    const first = original.slice(0, 10) + add.patch + 'alpha';
    expect(await live.listLiveSuggestions({ docId, status: 'open' }, admin)).toMatchObject({ suggestions: [
      { id: 4, from: 19, to: 24, anchorRevision: 1 }, { id: 1, from: 19, to: 24 },
    ] });
    expect(await live.writeLiveSuggestion({ ...decision, id: 4, operationId: 'old' }, admin)).toEqual(conflict);
    expect(await live.writeLiveSuggestion({ ...decision, ...at(1, first), id: 4, operationId: 'remove' }, admin))
      .toMatchObject({ success: true, revision: 2 });
    const last = first.slice(0, 19);
    expect(await live.getDocument(docId)).toMatchObject({ content: last });
    const current = at(2, last);
    const stale = { ...decision, ...current, operationId: 'detached' };
    expect(await live.writeLiveSuggestion(stale, admin)).toEqual(conflict);
    expect(await live.listLiveSuggestions({ docId, status: 'detached' }, admin)).toMatchObject({ suggestions: [
      { id: 3, from: null, to: null }, { id: 1, from: null, to: null },
    ] });
    const reject = { ...stale, action: 'reject' as const };
    const dismissed = { status: 'rejected', id: 1, success: true, revision: 2, hash: hash(last) };
    expect(await live.writeLiveSuggestion(reject, admin)).toEqual(dismissed);
    expect(await live.writeLiveSuggestion(reject, admin)).toEqual(dismissed);
    expect((await live.listLiveSuggestions({ docId, status: 'rejected' }, admin)).suggestions).toMatchObject([{ id: 1 }]);
  });

  it('keeps suggestion state, discussions, text, range and notifications atomic when the decision receipt fails', async () => {
    const { live, manager } = await createAuthoringFixture();
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    await live.writeLiveSuggestion(proposal, admin, original);
    await live.writeLiveDiscussion({ ...at(), action: 'create', body: 'Note', operationId: 'note', from: 10, to: 15, quote: 'alpha' }, admin);
    const notify = vi.fn(); live.observeLiveEdits(notify);
    await sql`create trigger fail_decision before insert on lumen_suggestion_actions
      begin select raise(abort, 'decision refused'); end`.execute(db);
    await expect(live.writeLiveSuggestion(decision, admin)).rejects.toThrow('decision refused');
    expect(await live.getDocument(docId)).toMatchObject({ revision: 0, content: original });
    expect(await db.selectFrom('lumen_document_ranges').selectAll().execute()).toEqual([]);
    expect((await live.listLiveSuggestions({ docId }, admin)).suggestions[0]).toMatchObject({ status: 'open', from: 10 });
    const key = { docId, id: 1 };
    expect((await live.getLiveDiscussion(key, admin))?.thread.detached).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    await sql`drop trigger fail_decision`.execute(db);
    expect(await live.writeLiveSuggestion(decision, admin)).toMatchObject({ success: true });
    expect((await live.getLiveDiscussion(key, admin))?.thread.detached).toBe(true);
    await db.updateTable('lumen_document_ranges').set({ start_offset: 4 }).where('revision', '=', 1).execute();
    await expect(live.writeLiveSuggestion(decision, admin)).rejects.toThrow(/accepted range disagree/);
    expect(await live.getDocumentVersion(docId)).toEqual({ revision: 1, hash: hash('🔬\r\nalpha β') });
  });

  it('distinguishes a withdrawn grant from hidden history or a proposal adding a restricted section', async () => {
    const { live } = await createAuthoringFixture();
    const service = createLumenFixture({ [docId]: original }, {}, live);
    const owner = await asUser(service, 'admin'), editor = await asUser(service, 'editor');
    for (const token of [undefined, 'reader']) {
      const api = await asUser(service, token), code = token ? 403 : 401;
      await expect(api.listLiveSuggestions({ docId })).rejects.toMatchObject({ code });
      await expect(api.writeLiveSuggestion(proposal)).rejects.toMatchObject({ code });
    }
    const restricted = { ...proposal, from: 0, to: 0, quote: '', patch: '---\naccess: confidential\n---\n' };
    await expect(editor.writeLiveSuggestion(restricted)).rejects.toMatchObject({ code: 404 });
    expect(await owner.writeLiveSuggestion(restricted)).toMatchObject({ success: true });
    await expect(editor.listLiveSuggestions({ docId })).rejects.toMatchObject({ code: 404 });
    await expect(editor.writeLiveSuggestion(decision)).rejects.toMatchObject({ code: 404 });
    expect(await owner.writeLiveSuggestion(decision)).toMatchObject({ success: true });
    await expect(editor.listLiveSuggestions({ docId })).rejects.toMatchObject({ code: 403 });
    const secret = restricted.patch + original;
    const hide = { ...proposal, ...at(1, secret), from: secret.length - 5, to: secret.length, operationId: 'secret' };
    expect(await owner.writeLiveSuggestion(hide)).toMatchObject({ success: true });
    expect(await owner.restoreLiveRevision({ ...at(1, secret), operationId: 'restore', revision: 0, hash: hash(original) }))
      .toMatchObject({ success: true });
    await expect(editor.listLiveSuggestions({ docId, status: 'detached' })).rejects.toMatchObject({ code: 404 });
    await expect(live.writeLiveSuggestion(decision, { ...admin, roles: ['staff'] })).rejects.toMatchObject({ code: 404 });
    expect((await editor.getEditableDocument(docId))?.content).toBe(original);
    expect((await owner.listLiveSuggestions({ docId, status: 'detached' })).suggestions).toMatchObject([{ id: 2 }]);
  });

  it('admits no split, forged fields, oversized edits, stale hash or out-of-bounds cursor', async () => {
    const { live } = await createAuthoringFixture({ maxPatchBytes: 4, maxDocumentBytes: 24 });
    const api = await asUser(createLumenFixture({ [docId]: original }, {}, live), 'editor');
    for (const extra of [
      { author: 'forged' }, { reviewer: 'other' }, { operationId: 'wrong token' }, { action: 'fake' },
      { from: 2, to: 1 }, { patch: 'alpha' }, { patch: '\0' }, { patch: '\ud800' },
      { from: 2, to: 2, quote: '', patch: '' }, { from: 1.5 }, { quote: 'x'.repeat(4097), from: 0, to: 4097 },
      { patch: 'x'.repeat(4097) }, { patch: '🔬x' }, { id: 1 }, { baseHash: 'wrong' },
    ]) await expect(api.writeLiveSuggestion({ ...proposal, ...extra } as LiveSuggestionWrite)).rejects.toMatchObject({ code: 400 });
    for (const extra of [
      { from: 1, to: 1, quote: '' }, { from: 3, to: 3, quote: '' }, { from: 50, to: 50, quote: '' },
      { quote: 'stale' }, { baseHash: hash('stale') }, { baseRevision: 1 },
    ]) expect(await api.writeLiveSuggestion({ ...proposal, ...extra })).toEqual(conflict);
    for (const patch of [{ status: 'pending' }, { limit: 51 }, { beforeId: -1 }, { author: 'operator' }, { docId: '../other.md' }])
      await expect(api.listLiveSuggestions({ docId, ...patch } as never)).rejects.toMatchObject({ code: 400 });
    const joined = 'a\rX\nb';
    expect(await live.writeLiveSuggestion({ ...proposal, ...at(0, joined), from: 2, to: 3, quote: 'X', patch: '' }, admin, joined))
      .toEqual(conflict);
    expect(await live.getDocument(docId)).toBeUndefined();
  });

  it('allows one reviewer to decide across connections and cannot apply a stale proposal after a reset', async () => {
    const { live, options, filename } = await createAuthoringFixture();
    const { manager } = await openAuthoringDatabase(filename, false);
    const other = new LiveEditService(options, manager);
    await live.writeLiveSuggestion(proposal, admin, original);
    const duplicate = { ...decision, action: 'reject' as const, operationId: 'refuse' };
    const outcomes = await Promise.all([live.writeLiveSuggestion(decision, admin), other.writeLiveSuggestion(duplicate, admin)]);
    expect(outcomes.filter(result => result.success)).toHaveLength(1);
    expect(outcomes).toContainEqual(conflict);
    expect(await other.writeLiveSuggestion(outcomes[0]!.success ? decision : duplicate, admin))
      .toEqual(outcomes.find(result => result.success));
    const source = (await live.getDocument(docId))!;
    expect(source.revision).toBe(outcomes[0]!.success ? 1 : 0);
    const current = at(source.revision, source.content);
    const opened = await live.writeLiveSuggestion({ ...proposal, ...current, from: 4, to: 9, operationId: 'next' }, admin);
    expect(opened).toMatchObject({ success: true, id: 2 });
    const reset = await other.applyEdit({ ...current, mode: 'append', patch: 'Another paragraph' }, admin);
    expect(await live.writeLiveSuggestion({ ...decision, ...at(reset.revision, reset.content!), id: 2, operationId: 'after' }, admin))
      .toEqual(conflict);
    expect((await live.listLiveSuggestions({ docId, status: 'detached' }, admin)).suggestions)
      .toMatchObject([{ id: 2, quote: 'alpha', from: null, to: null }]);
    const separate = new LiveEditService({ ...options, corpusId: 'other' }, manager);
    expect((await separate.listLiveSuggestions({ docId }, admin, original)).suggestions).toEqual([]);
  });

  it('upgrades 004 without rewriting a legacy range and fails closed when a legacy writer skips projection', async () => {
    const { manager } = await openAuthoringDatabase(undefined, false);
    const db = await manager.getConnection<LumenAuthoringDatabase>();
    const migrations = [lumenAuthoringMigration, lumenCollaborationMigration, lumenRevisionHistoryMigration, lumenDiscussionMigration];
    const config = { useTransactions: true, advisoryLock: false, enforceChecksums: true };
    await new MigrationRunner(db, migrations, config).up();
    const live = new LiveEditService({ corpusId: 'upgrade' }, manager);
    const edit = splice(15, 15, '!');
    const initial = await live.applyEdit(edit, admin, original);
    await expect(live.listLiveSuggestions({ docId }, admin)).rejects.toThrow(/migration/);
    await new MigrationRunner(db, [...migrations, lumenSuggestionMigration], config).up();
    expect(await live.applyEdit(edit, admin)).toEqual(initial);
    const base = at(1, original + '!');
    expect(await live.writeLiveSuggestion({ ...proposal, ...base }, admin)).toMatchObject({ success: true });
    await db.updateTable('lumen_documents').set({ suggestion_revision: 0 }).where('path', '=', docId).execute();
    expect((await live.listLiveSuggestions({ docId, status: 'open' }, admin)).suggestions).toEqual([]);
    expect((await live.listLiveSuggestions({ docId, status: 'detached' }, admin)).suggestions).toMatchObject([{ id: 1 }]);
    expect(await live.writeLiveSuggestion({ ...decision, ...base }, admin)).toEqual(conflict);
    expect(await live.writeLiveSuggestion({ ...decision, ...base, action: 'reject' }, admin)).toMatchObject({ status: 'rejected' });
    await expect(lumenSuggestionMigration.down!(db)).rejects.toThrow(/submitted suggestions/);
  });
});
