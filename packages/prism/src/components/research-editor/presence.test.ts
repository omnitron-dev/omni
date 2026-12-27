import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocketClient } from '@omnitron-dev/netron-browser/client/websocket';
import { ResearchCollaboration, type ResearchEditTransport } from './collaboration.js';
import { createNetronResearchTransport, type ResearchSignal } from './live-transport.js';
import type { ResearchLivePeer } from './presence.js';

const docId = 'note.md';
const content = 'Proof 🔬\r\nEnd';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const base = { docId, content, revision: 1, hash: hash(content) };
const peer = { id: 'uuid-1', revision: 1, hash: base.hash, anchor: 5, head: 0 };

function start() {
  let receive!: (peers: readonly ResearchLivePeer[]) => void;
  let signal!: (event: ResearchSignal) => void;
  const select = vi.fn();
  const transport: ResearchEditTransport = {
    watch(_doc, notify, peers) {
      receive = peers!;
      signal = notify;
      return { select, close: vi.fn(), reconnect: vi.fn() };
    },
    getEditableDocument: async () => base,
    readLiveEdits: vi.fn(async () => ({ docId, changes: [], more: false })),
    saveLiveEdit: vi.fn(),
  };
  const session = new ResearchCollaboration({ docId, transport });
  const stop = session.connect(false);
  return { session, receive, signal, select, transport, stop };
}

afterEach(() => vi.useRealTimers());

describe('live document selections', () => {
  it('holds early presence until its verified edition and ignores unsolicited coordinates and duplicate IDs', async () => {
    const { session, receive, signal, transport, stop } = start();
    receive([peer]);
    expect(session.getPeerSelections()).toEqual([]);
    signal('ready');
    await session.synchronize(false);
    expect(session.getPeerSelections()).toEqual([{ id: peer.id, anchor: 5, head: 0 }]);
    const changed = vi.fn();
    const unsubscribe = session.subscribePeerSelections(changed);
    receive([peer]);
    expect(changed).not.toHaveBeenCalled();
    for (const packet of [
      [peer, peer],
      [{ ...peer, anchor: 7 }],
      [{ ...peer, head: 9 }],
      [{ ...peer, head: 9000 }],
      [{ ...peer, revision: 0 }],
      [{ ...peer, hash: hash('else') }],
      [{ ...peer, id: '<tag>' }],
    ]) {
      receive(packet);
      expect(session.getPeerSelections()).toHaveLength(0);
    }
    expect(transport.readLiveEdits).not.toHaveBeenCalled();
    unsubscribe();
    stop();
  });
  it('moves the visible peer through unsent edits without publishing the private coordinates', async () => {
    const { session, receive, signal, select, stop } = start();
    signal('ready');
    await session.synchronize(false);
    receive([peer]);
    expect(session.updateSelection({ anchor: 0, head: 5 }, 'old')).toBe(false);
    expect(session.updateSelection({ anchor: 7, head: 5 }, content)).toBe(false);
    expect(session.updateSelection({ anchor: 5, head: 0 }, content)).toBe(true);
    expect(select).toHaveBeenCalledWith({ revision: 1, hash: base.hash, anchor: 5, head: 0 });
    expect(session.edit({ from: 0, to: 0, patch: 'new ' }, content)).toBe(true);
    expect(session.getPeerSelections()).toMatchObject([{ anchor: 9, head: 4 }]);
    expect(session.edit({ from: 4, to: 4, patch: '!' }, 'new ' + content)).toBe(true);
    expect(session.getPeerSelections()).toMatchObject([{ anchor: 10, head: 5 }]);
    expect(session.updateSelection({ anchor: 0, head: 1 }, 'new !' + content)).toBe(false);
    expect(select).toHaveBeenCalledTimes(1);
    signal('disconnected');
    expect(session.getPeerSelections()).toEqual([]);
    signal('ready');
    await session.synchronize(false);
    expect(session.getPeerSelections()).toEqual([]);
    receive([peer]);
    expect(session.getPeerSelections()).toHaveLength(1);
    signal('denied');
    receive([peer]);
    expect(session.getPeerSelections()).toHaveLength(0);
    expect(session.getSnapshot().source).toBeUndefined();
    stop();
  });
  it('limits pointer bursts to a leading and trailing RPC, cancels on blur and never polls', async () => {
    vi.useFakeTimers();
    const invoke = vi.fn(async (_service: string, method: string, [input]: [{ subscriptionId: string }]) =>
      method === 'subscribeLiveEdits' ? { subscriptionId: input.subscriptionId } : { success: true }
    );
    const socket = {
      on: vi.fn(),
      off: vi.fn(),
      connect: vi.fn(async () => {}),
      isConnected: () => true,
      invoke,
    } as unknown as WebSocketClient;
    const subscription = createNetronResearchTransport(socket).watch!(docId, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    const updates = () =>
      invoke.mock.calls.filter((call) => call[1] === 'updateLiveSelection').map((call) => call[2][0]);
    for (let i = 0; i < 100; i++) subscription.select!({ ...peer, head: i % 5 });
    await vi.advanceTimersByTimeAsync(1);
    expect(updates()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(51);
    expect(updates()).toHaveLength(2);
    expect(updates()[1]).toMatchObject({ selection: { head: 4 } });
    expect(updates()[1]).toEqual({
      subscriptionId: expect.any(String),
      selection: { anchor: 5, head: 4, hash: base.hash, revision: 1 },
    });
    subscription.select!(peer);
    subscription.select!(null);
    await vi.advanceTimersByTimeAsync(60000);
    expect(updates()).toHaveLength(3);
    expect(updates()[2]).toMatchObject({ selection: null });
    subscription.select!(peer);
    subscription.select!({ ...peer, head: 1 });
    subscription.close();
    await vi.advanceTimersByTimeAsync(60000);
    expect(updates()).toHaveLength(4);
  });
});
