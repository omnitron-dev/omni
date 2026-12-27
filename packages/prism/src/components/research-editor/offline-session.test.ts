import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ResearchCollaboration, type ResearchEditTransport } from './collaboration.js';
import type { ResearchDraft, ResearchDraftStore } from './drafts.js';
import { DraftJournal } from './draft-journal.js';
import type { ResearchSignal } from './live-transport.js';

const docId = 'calculus.md';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const base = { content: 'abc', revision: 0, hash: hash('abc') };
const checkpoint: ResearchDraft = { base, draft: 'aLc', queue: [{ from: 1, to: 2, patch: 'L', operationId: 'local' }] };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function memory(initial?: ResearchDraft) {
  let saved = initial;
  let notify: (() => void) | undefined;
  const store: ResearchDraftStore = {
    scope: { docId, userId: 'author', corpusId: 'notes', slotId: 'tab A' },
    load: async () => saved,
    save: async (value) => {
      saved = structuredClone(value);
    },
    clear: async () => {
      saved = undefined;
    },
    revoke: async () => {
      saved = undefined;
      notify?.();
    },
    onRevoke: (listener) => {
      notify = listener;
      return () => {
        notify = undefined;
      };
    },
    close() {},
  };
  return {
    store,
    get saved() {
      return saved;
    },
  };
}
function service() {
  let signal!: (s: ResearchSignal) => void;
  let event:
    { from: number; to: number; patch: string; hash: string; revision: number; operationId: string | null } | undefined;
  const rpc: ResearchEditTransport = {
    watch: (_doc, onEvent) => {
      signal = onEvent;
      return {
        close() {},
        reconnect() {
          signal('ready');
        },
      };
    },
    getEditableDocument: vi.fn(async () => ({ ...base, docId })),
    readLiveEdits: async (cursor) => ({
      docId,
      changes: event && cursor.afterRevision === 0 ? [event] : [],
      more: false,
    }),
    saveLiveEdit: vi.fn<ResearchEditTransport['saveLiveEdit']>(async (request) => {
      const { from, to, patch, operationId } = request;
      const content = base.content.slice(0, from) + patch + base.content.slice(to);
      event = { from, to, patch, operationId, revision: 1, hash: hash(content) };
      return { success: true, content, hash: hash(content), revision: 1 };
    }),
  };
  return {
    rpc,
    signal: (kind: ResearchSignal) => signal(kind),
    remote: () => {
      event = { from: 1, to: 2, patch: 'R', operationId: null, revision: 1, hash: hash('aRc') };
    },
  };
}

describe('offline recovery and push delivery', () => {
  it('keeps unapplied TeX private after losing the ACK of the last queued document edit', async () => {
    const slot = memory(),
      { rpc } = service();
    const open = () => new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    const session = open();
    await session.synchronize();
    session.edit({ from: 1, to: 2, patch: 'L' }, 'abc');
    expect(
      session.openFormulaDraft({ source: 'aLc', from: 3, to: 3, initial: '', editing: false, display: true })
    ).toBe(true);
    const target = session.getFormulaDraft()!.target;
    session.updateFormulaDraft(target, '\\frac{1');
    const publish = rpc.saveLiveEdit;
    rpc.saveLiveEdit = vi.fn(async (request) => {
      await publish(request);
      throw Error('lost ACK');
    });
    await session.synchronize();
    await session.flushDraft();
    expect(slot.saved?.sent).toBeTruthy();
    const reopened = open();
    await reopened.synchronize();
    expect(await reopened.flushDraft()).toBe('saved');
    expect(rpc.saveLiveEdit).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(rpc.saveLiveEdit).mock.calls)).not.toContain('frac');
    expect(slot.saved).toMatchObject({ queue: [], draft: 'aLc', formula: { value: '\\frac{1' } });
    expect(reopened.updateFormulaDraft(target, 'stale')).toBe(false);
    const current = reopened.getFormulaDraft()!.target;
    expect(reopened.updateFormulaDraft(current)).toBe(true);
    expect(reopened.updateFormulaDraft(current, 'too late')).toBe(false);
    expect(await reopened.flushDraft()).toBe('empty');
    expect(slot.saved).toBeUndefined();
  });

  it('allows copying but never relinks an insertion after a reset to identical text', async () => {
    const slot = memory(),
      { rpc } = service();
    const open = () => new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    const session = open();
    await session.synchronize();
    expect(
      session.openFormulaDraft({ source: 'abc', from: 1, to: 2, initial: 'b', editing: false, display: false })
    ).toBe(true);
    const target = session.getFormulaDraft()!.target;
    session.updateFormulaDraft(target, 'q^{2}');
    await session.flushDraft();
    rpc.readLiveEdits = async () => ({ docId, changes: [], more: false, reset: true });
    rpc.getEditableDocument = async () => ({ ...base, docId, revision: 4 });
    const reopened = open();
    await reopened.synchronize();
    expect(await reopened.flushDraft()).toBe('saved');
    expect(slot.saved?.formula?.range).toBeNull();
    expect(reopened.getFormulaDraft()).toMatchObject({ value: 'q^{2}', stale: true });
    const detached = reopened.getFormulaDraft()!.target;
    expect(reopened.edit({ from: 1, to: 2, patch: 'x' }, 'abc', detached)).toBe(false);
    expect(reopened.updateFormulaDraft(detached, 'restore')).toBe(false);
    expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
    reopened.revoke();
    expect(reopened.getFormulaDraft()).toBeUndefined();
    expect(reopened.updateFormulaDraft(detached, 'late')).toBe(false);
    await reopened.flushDraft();
    expect(slot.saved).toBeUndefined();
  });

  it('enforces the queue budget before applying input and still allows a contiguous typing run', async () => {
    const queue = Array.from({ length: 4096 }, (_, i) => ({
      from: 0,
      to: 0,
      patch: 'x',
      operationId: String(i),
    }));
    const draft = 'x'.repeat(queue.length) + base.content;
    const slot = memory({ base, draft, queue });
    const { rpc } = service();
    const session = new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    await session.synchronize(false);
    expect(session.edit({ from: 0, to: 0, patch: 'y' }, draft)).toBe(false);
    expect(session.getSnapshot()).toMatchObject({ source: draft, inputError: 'draftLimit', pending: 4096 });
    expect(session.edit({ from: 1, to: 1, patch: 'y' }, draft)).toBe(true);
    await session.flushDraft();
    expect(slot.saved?.queue.at(-1)?.patch).toBe('xy');
    expect(session.getSnapshot()).toMatchObject({ inputError: undefined, pending: 4096, storage: 'saved' });
  });

  it('sends a durable operation even while newer edits are waiting on a slow device', async () => {
    const slot = memory(checkpoint);
    const { rpc } = service();
    const first = deferred(),
      second = deferred();
    const session = new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    const save = slot.store.save;
    const writes = (slot.store.save = vi
      .fn(save)
      .mockImplementationOnce(async (value) => {
        await first.promise;
        await save(value);
      })
      .mockImplementationOnce(async (value) => {
        await second.promise;
        await save(value);
      }));
    const commit = rpc.saveLiveEdit;
    rpc.saveLiveEdit = vi.fn(async (request) => {
      await commit(request);
      throw new Error('connection lost');
    });
    const flight = session.synchronize();
    await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(1));
    expect(session.edit({ from: 3, to: 3, patch: '!' }, 'aLc')).toBe(true);
    first.resolve();
    try {
      await vi.waitFor(() => expect(rpc.saveLiveEdit).toHaveBeenCalledTimes(1));
      expect(slot.saved?.sent).toBe('local');
    } finally {
      second.resolve();
      await flight;
      await session.flushDraft();
    }
    expect(slot.saved?.draft).toBe('aLc!');
  });

  it('opens an authorized local draft while a socket handshake is stalled without reading the server', async () => {
    const slot = memory(checkpoint);
    const { rpc, signal } = service();
    const load = (slot.store.load = vi.fn(slot.store.load));
    const session = new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    const stop = session.connect();
    await vi.waitFor(() =>
      expect(session.getSnapshot()).toMatchObject({
        status: 'offline',
        connection: 'connecting',
        source: 'aLc',
        readOnly: false,
      })
    );
    expect(rpc.getEditableDocument).not.toHaveBeenCalled();
    expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
    signal('ready');
    await session.synchronize();
    expect(load).toHaveBeenCalledTimes(1);
    expect(rpc.saveLiveEdit).toHaveBeenCalledTimes(1);
    await session.flushDraft();
    stop();
  });

  it('does not submit manual drafts on a push or reconnect, but honors an explicit offline Sync', async () => {
    const slot = memory(checkpoint);
    const { rpc, signal } = service();
    const session = new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    const stop = session.connect(false);
    signal('ready');
    await session.synchronize(false);
    signal('changed');
    await session.synchronize(false);
    signal('disconnected');
    signal('ready');
    await session.synchronize(false);
    expect(session.getSnapshot()).toMatchObject({ status: 'ready', pending: 1 });
    expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
    signal('disconnected');
    session.refresh();
    await session.synchronize(false);
    await session.flushDraft();
    expect(rpc.saveLiveEdit).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot()).toMatchObject({ revision: 1, pending: 0, storage: 'empty' });
    stop();
  });

  it('retries removing an acknowledged draft without submitting it a second time', async () => {
    const slot = memory(checkpoint);
    const { rpc } = service();
    const clear = slot.store.clear;
    slot.store.clear = async () => {
      throw Error('storage unavailable');
    };
    const session = new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    await session.synchronize();
    await session.flushDraft();
    expect(session.getSnapshot()).toMatchObject({ revision: 1, pending: 0, storage: 'error' });
    expect(slot.saved?.sent).toBe('local');
    slot.store.clear = clear;
    await session.synchronize();
    await session.flushDraft();
    expect(slot.saved).toBeUndefined();
    expect(session.getSnapshot()).toMatchObject({ revision: 1, pending: 0, storage: 'empty' });
    expect(rpc.saveLiveEdit).toHaveBeenCalledTimes(1);
  });

  it('reports a failed purge without restoring the text of the revoked document', async () => {
    const slot = memory(checkpoint);
    const { rpc } = service();
    const session = new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    await session.synchronize(false);
    slot.store.revoke = async () => {
      throw Error('storage unavailable');
    };
    session.revoke();
    expect(session.getSnapshot()).toMatchObject({ status: 'denied', source: undefined });
    await session.flushDraft();
    expect(session.getSnapshot()).toMatchObject({ status: 'denied', source: undefined, storage: 'error' });
  });

  it('restores an offline queue on cold open and uploads only after the subscription is ready', async () => {
    const slot = memory(checkpoint);
    const { rpc, signal } = service();
    const session = new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    const stop = session.connect();
    signal('disconnected');
    await session.synchronize();
    expect(session.getSnapshot()).toMatchObject({ source: 'aLc', pending: 1, status: 'offline', storage: 'saved' });
    expect(rpc.getEditableDocument).not.toHaveBeenCalled();
    expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
    signal('ready');
    await session.synchronize();
    await session.flushDraft();
    expect(session.getSnapshot()).toMatchObject({ source: 'aLc', revision: 1, pending: 0, storage: 'empty' });
    expect(slot.saved).toBeUndefined();
    expect(rpc.saveLiveEdit).toHaveBeenCalledTimes(1);
    stop();
  });

  it('persists the outstanding ID before sending and recovers a lost ACK after reload without duplicating it', async () => {
    const slot = memory(),
      { rpc } = service();
    const session = new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    await session.synchronize();
    session.edit({ from: 1, to: 2, patch: 'L' }, 'abc');
    const commit = rpc.saveLiveEdit;
    const ackLost = vi.fn<ResearchEditTransport['saveLiveEdit']>(async (req) => {
      if (slot.saved?.sent !== req.operationId) throw Error('not yet durable');
      await commit(req);
      throw Error('lost reply');
    });
    rpc.saveLiveEdit = ackLost;
    await session.synchronize();
    expect(slot.saved?.sent).toBeTruthy();
    expect(session.getSnapshot().status).toBe('offline');
    const reopened = new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    await reopened.synchronize();
    await reopened.flushDraft();
    expect(ackLost).toHaveBeenCalledTimes(1);
    expect(reopened.getSnapshot()).toMatchObject({ status: 'ready', revision: 1, pending: 0, source: 'aLc' });
    expect(slot.saved).toBeUndefined();
  });

  it('does not send the original operation on reconnect when another writer changed the same range', async () => {
    const slot = memory(checkpoint),
      { rpc, remote } = service();
    remote();
    const session = new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    await session.synchronize();
    expect(session.getSnapshot()).toMatchObject({ status: 'conflict', source: 'aLc', remote: 'aRc' });
    session.updateMerge('unfinished');
    await session.flushDraft();
    expect(slot.saved).toMatchObject({ draft: 'aLc', merged: 'unfinished', review: 'conflict' });
    const opened = new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    await opened.synchronize();
    expect(opened.getSnapshot()).toMatchObject({
      status: 'conflict',
      merged: 'unfinished',
      source: 'aLc',
      remote: 'aRc',
    });
    expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
    opened.revoke();
    expect(opened.getSnapshot()).toMatchObject({ source: undefined, merged: undefined, status: 'denied' });
    await opened.flushDraft();
    expect(slot.saved).toBeUndefined();
  });

  it('coalesces changes during an outstanding read and never loses its final wakeup', async () => {
    const { rpc, signal, remote } = service(),
      gate = deferred();
    const session = new ResearchCollaboration({ docId, transport: rpc });
    const stop = session.connect();
    signal('ready');
    await session.synchronize();
    const original = rpc.readLiveEdits;
    const reads = vi.fn(original).mockImplementationOnce(async (cursor) => {
      const empty = await original(cursor);
      await gate.promise;
      return empty;
    });
    rpc.readLiveEdits = reads;
    signal('changed');
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
    remote();
    signal('changed');
    signal('changed');
    gate.resolve();
    await vi.waitFor(() => expect(session.getSnapshot().source).toBe('aRc'));
    expect(reads).toHaveBeenCalledTimes(2);
    stop();
  });

  it('preserves the prior durable snapshot and blocks sending on a storage failure until a successful retry', async () => {
    const slot = memory(),
      { rpc } = service();
    const session = new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    await session.synchronize();
    session.edit({ from: 1, to: 2, patch: 'L' }, 'abc');
    await session.flushDraft();
    const save = slot.store.save;
    slot.store.save = async () => {
      throw Error('full');
    };
    await session.synchronize();
    expect(session.getSnapshot()).toMatchObject({ storage: 'error', pending: 1, source: 'aLc' });
    expect(slot.saved?.sent).toBeUndefined();
    expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
    slot.store.save = save;
    await session.synchronize();
    await session.flushDraft();
    expect(rpc.saveLiveEdit).toHaveBeenCalledTimes(1);
    expect(slot.saved).toBeUndefined();
  });

  it('fences a late draft load and a late save when permissions change', async () => {
    const slot = memory(checkpoint),
      { rpc } = service(),
      gate = deferred();
    slot.store.load = async () => {
      await gate.promise;
      return checkpoint;
    };
    const session = new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    const flight = session.synchronize();
    await Promise.resolve();
    session.revoke();
    gate.resolve();
    await flight;
    await session.flushDraft();
    expect(session.getSnapshot()).toMatchObject({ source: undefined, status: 'denied' });
    expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
    expect(slot.saved).toBeUndefined();
  });

  it('keeps corrupt or mismatched local changes out of the transport', async () => {
    const { rpc } = service();
    const slot = memory({ ...checkpoint, draft: 'wrong' });
    const session = new ResearchCollaboration({ docId, transport: rpc, draftStore: slot.store });
    await session.synchronize();
    expect(session.getSnapshot()).toMatchObject({ status: 'invalid', source: undefined });
    expect(rpc.saveLiveEdit).not.toHaveBeenCalled();
    expect(() => new ResearchCollaboration({ docId: 'other.md', transport: rpc, draftStore: slot.store })).toThrow();
  });

  it('does not lose a second clear while the intervening save is still pending', async () => {
    const slot = memory(),
      first = deferred(),
      second = deferred();
    const log = new DraftJournal(
      slot.store,
      () => {},
      () => {}
    );
    log.write(checkpoint);
    await log.flush();
    const write = slot.store.save;
    slot.store.save = vi.fn(async (draft) => {
      await second.promise;
      await write(draft);
    });
    slot.store.clear = vi.fn(slot.store.clear).mockImplementationOnce(async () => {
      await first.promise;
    });
    log.write();
    await vi.waitFor(() => expect(slot.store.clear).toHaveBeenCalled());
    log.write(checkpoint);
    first.resolve();
    await vi.waitFor(() => expect(slot.store.save).toHaveBeenCalled());
    log.write();
    second.resolve();
    await log.flush();
    expect(slot.saved).toBeUndefined();
    expect(log.status).toBe('empty');
  });
});
