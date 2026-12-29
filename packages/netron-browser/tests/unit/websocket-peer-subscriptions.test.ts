import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketPeer, type WebSocketPeerOptions } from '../../src/index.js';
import { createPacket, decodePacket, encodePacket, TYPE_CALL, TYPE_GET, TYPE_PING, TYPE_SET, TYPE_TASK, type Packet } from '../../src/packet/index.js';

// Control the order of socket frames without mocking the peer, packet codec
// or remote subscription state machine.
class WireSocket extends EventTarget {
  static readonly OPEN = 1;
  static readonly CONNECTING = 0;
  readyState = WireSocket.CONNECTING;
  readonly greetings: { type: string; id: string }[] = [];
  readonly sent: Packet[] = [];

  constructor() {
    super();
    socket = this;
  }

  open() {
    this.readyState = WireSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }

  greet(binary = true) {
    const text = JSON.stringify({ type: 'id', id: 'test-server' });
    this.dispatchEvent(new MessageEvent('message', { data: binary ? new TextEncoder().encode(text).buffer : text }));
  }

  send(data: string | Uint8Array) {
    if (typeof data === 'string') this.greetings.push(JSON.parse(data));
    else this.sent.push(decodePacket(data));
  }

  receive(packet: Packet) {
    this.dispatchEvent(new MessageEvent('message', { data: new Uint8Array(encodePacket(packet)).buffer }));
  }

  reply(request: Packet, failure?: string) {
    const packet = createPacket(request.id, 0, request.getType(), failure ? { message: failure } : null);
    if (failure) packet.setError(1);
    this.receive(packet);
  }

  close(code = 1000, reason = 'closed') {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent('close', { code, reason }));
  }
}

let socket: WireSocket;
let peer: WebSocketPeer;

function start(options: WebSocketPeerOptions = {}) {
  peer = new WebSocketPeer('ws://example.invalid', { reconnect: false, keepAliveInterval: 0, ...options });
  const connecting = peer.connect();
  socket.open();
  return connecting;
}

async function connect(options?: WebSocketPeerOptions) {
  const connecting = start(options);
  socket.greet();
  await connecting;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', WireSocket);
});

afterEach(async () => {
  try {
    await peer.close();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

describe('WebSocketPeer on the Netron wire', () => {
  it('uses positional GET, SET and CALL frames without flattening array arguments', async () => {
    await connect();
    const get = peer.get('service', 'name');
    const set = peer.set('service', 'name', 'updated');
    const call = peer.call('service', 'merge', [[1, 2], 3]);
    const replies = ['before', null, 6];
    socket.sent.forEach((request, i) => socket.receive(createPacket(request.id, 0, request.getType(), replies[i])));
    expect(await Promise.all([get, set, call])).toEqual(['before', undefined, 6]);
    expect(socket.sent.map(p => [p.getImpulse(), p.getType(), p.data])).toEqual([
      [1, TYPE_GET, ['service', 'name']],
      [1, TYPE_SET, ['service', 'name', 'updated']],
      [1, TYPE_CALL, ['service', 'merge', [1, 2], 3]],
    ]);
  });

  it('discovers a definition, invalidates it locally and on Titan, then requests a fresh definition', async () => {
    await connect();
    const name = 'Sample@1.0.0';
    const query = peer.queryInterface(name);
    const first = socket.sent[0]!;
    const meta = { name: 'Sample', version: '1.0.0', methods: {}, properties: {} };
    socket.receive(createPacket(first.id, 0, TYPE_TASK, { id: 'old', peerId: 'server', meta }));
    const original = await query;
    expect(first.data).toEqual(['query_interface', name]);
    const info = vi.spyOn(peer.logger, 'info');
    const invalidating = peer.invalidateCache('Sample*', true);
    const request = socket.sent[1]!;
    socket.receive(createPacket(request.id, 0, TYPE_TASK, 2));
    expect(await invalidating).toBe(1);
    expect(request.data).toEqual(['invalidate_cache', 'Sample*']);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('Server invalidated 2 cache entries'));
    const refresh = peer.queryInterface(name);
    expect(socket.sent).toHaveLength(3);
    const second = socket.sent[2]!;
    socket.receive(createPacket(second.id, 0, TYPE_TASK, { id: 'new', peerId: 'server', meta }));
    expect(await refresh).not.toBe(original);
  });

  it('omits the pattern when invalidating all entries and preserves the local result on a remote error', async () => {
    await connect();
    await expect(peer.invalidateCache()).resolves.toBe(0);
    expect(socket.sent).toHaveLength(0);
    const invalidating = peer.invalidateCache(undefined, true);
    const request = socket.sent[0]!;
    socket.reply(request, 'unavailable');
    expect(await invalidating).toBe(0);
    expect(request.data).toEqual(['invalidate_cache']);
  });

  it('waits for the greeting on every socket and uses a fresh identity after reconnect', async () => {
    const first = start();
    expect(peer.isConnected).toBe(false);
    expect(socket.greetings).toEqual([]);
    socket.greet();
    await first;
    const [greeting] = socket.greetings;
    expect(greeting).toMatchObject({ type: 'client-id', id: expect.any(String) });
    socket.close();
    const next = peer.connect();
    socket.open();
    expect(peer.isConnected).toBe(false);
    socket.greet(false);
    await next;
    expect(socket.greetings[0]!.id).not.toBe(greeting!.id);
  });

  it('keeps the connection deadline active if the upgraded socket never sends an id', async () => {
    const failed = expect(start({ connectTimeout: 20 })).rejects.toThrow(/timeout/i);
    await vi.advanceTimersByTimeAsync(20);
    await failed;
    expect(socket.readyState).toBe(3);
    expect(peer.isConnected).toBe(false);
  });

  it('acknowledges early emits immediately and delivers them in order only to handlers already waiting', async () => {
    await connect();
    const first = vi.fn();
    const second = vi.fn();
    const one = peer.subscribe('ticks', first);
    const request = socket.sent[0]!;
    expect(request.getType()).toBe(TYPE_TASK);
    expect(request.getImpulse()).toBe(1);
    expect(request.data).toEqual(['subscribe', 'ticks']);
    // Incoming task IDs may coincide with our outgoing subscription ID.
    socket.receive(createPacket(request.id, 1, TYPE_TASK, ['emit', 'ticks', 1, 'a']));
    const two = peer.subscribe('ticks', second);
    socket.receive(createPacket(302, 1, TYPE_TASK, ['emit', 'ticks', 2, 'b']));
    expect(socket.sent.map(p => [p.id, p.getImpulse(), p.getError()])).toEqual([
      [request.id, 1, 0], [request.id, 0, 0], [302, 0, 0],
    ]);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    socket.reply(request);
    await Promise.all([one, two]);
    expect(first.mock.calls).toEqual([[1, 'a'], [2, 'b']]);
    expect(second.mock.calls).toEqual([[2, 'b']]);

    await peer.unsubscribe('ticks', first);
    socket.receive(createPacket(303, 1, TYPE_TASK, ['emit', 'ticks', 3]));
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenLastCalledWith(3);
    const off = peer.unsubscribe('ticks', second);
    expect(socket.sent.filter(p => p.getImpulse() === 1).map(p => p.data)).toEqual([
      ['subscribe', 'ticks'], ['unsubscribe', 'ticks'],
    ]);
    socket.reply(socket.sent.at(-1)!);
    await off;
  });

  it('rejects concurrent callers on refusal, discards early data and allows a fresh subscription', async () => {
    await connect();
    const callback = vi.fn();
    const one = peer.subscribe('ticks', callback);
    const two = peer.subscribe('ticks', vi.fn());
    socket.receive(createPacket(301, 1, TYPE_TASK, ['emit', 'ticks', 'discard']));
    socket.reply(socket.sent[0]!, 'refused');
    await Promise.all([expect(one).rejects.toThrow('refused'), expect(two).rejects.toThrow('refused')]);
    const next = peer.subscribe('ticks', callback);
    expect(socket.sent[2]!.data).toEqual(['subscribe', 'ticks']);
    socket.reply(socket.sent[2]!);
    await next;
    socket.receive(createPacket(302, 1, TYPE_TASK, ['emit', 'ticks', 'current']));
    expect(callback.mock.calls).toEqual([['current']]);
  });

  it('withdraws the last listener during registration and releases the accepted subscription once', async () => {
    await connect();
    const callback = vi.fn();
    const one = peer.subscribe('ticks', callback);
    socket.receive(createPacket(301, 1, TYPE_TASK, ['emit', 'ticks', 1]));
    const off = peer.unsubscribe('ticks', callback);
    socket.reply(socket.sent[0]!);
    await one;
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent[2]!.data).toEqual(['unsubscribe', 'ticks']);
    socket.reply(socket.sent[2]!);
    await off;
    expect(callback).not.toHaveBeenCalled();
  });

  it('retires pending and active listeners when a socket drops, including late frames from that socket', async () => {
    await connect();
    const old = socket;
    const callback = vi.fn();
    const active = peer.subscribe('active', callback);
    old.reply(old.sent[0]!);
    await active;
    const pending = peer.subscribe('ticks', callback);
    old.receive(createPacket(301, 1, TYPE_TASK, ['emit', 'ticks', 1]));
    old.close();
    await expect(pending).rejects.toThrow();
    const connecting = peer.connect();
    socket.open();
    socket.greet();
    await connecting;
    const current = vi.fn();
    const next = peer.subscribe('ticks', current);
    old.reply(old.sent[1]!);
    old.receive(createPacket(302, 1, TYPE_TASK, ['emit', 'ticks', 2]));
    socket.reply(socket.sent[0]!);
    await next;
    socket.receive(createPacket(303, 1, TYPE_TASK, ['emit', 'active', 3]));
    socket.receive(createPacket(304, 1, TYPE_TASK, ['emit', 'ticks', 4]));
    expect(callback).not.toHaveBeenCalled();
    expect(current.mock.calls).toEqual([[4]]);
  });

  it('retires subscriptions when a closing socket is replaced before its close event', async () => {
    await connect();
    const previous = socket;
    const callback = vi.fn();
    const first = peer.subscribe('ready', callback);
    previous.reply(previous.sent[0]!);
    await first;
    previous.readyState = 2;
    const next = peer.connect();
    await vi.advanceTimersByTimeAsync(0);
    socket.open();
    socket.greet();
    await next;
    previous.close();
    const joined = peer.subscribe('ready', callback);
    expect(socket.sent[0]!.data).toEqual(['subscribe', 'ready']);
    socket.reply(socket.sent[0]!);
    await joined;
  });

  it('returns a correlated error for an accepted handler failure without losing the socket', async () => {
    await connect();
    const active = peer.subscribe('ticks', () => { throw new Error('handler failed'); });
    socket.reply(socket.sent[0]!);
    await active;
    socket.receive(createPacket(440, 1, TYPE_TASK, ['emit', 'ticks', 1]));
    expect(socket.sent[1]!.id).toBe(440);
    expect(socket.sent[1]!.getImpulse()).toBe(0);
    expect(socket.sent[1]!.getError()).toBe(1);
    expect(peer.isConnected).toBe(true);
  });

  it('accepts a matching heartbeat pong and keeps a manual ping independent of the next deadline', async () => {
    await connect({ keepAliveInterval: 100, keepAliveTimeout: 30 });
    await vi.advanceTimersByTimeAsync(100);
    const heartbeat = socket.sent[0]!;
    expect(heartbeat.getType()).toBe(TYPE_PING);
    socket.reply(heartbeat);
    await vi.advanceTimersByTimeAsync(100);
    expect(peer.isConnected).toBe(true);
    const outstanding = socket.sent[1]!;
    const ping = peer.ping();
    socket.reply(socket.sent[2]!);
    await ping;
    socket.reply(heartbeat); // duplicate from the previous interval
    socket.receive(createPacket(outstanding.id, 0, TYPE_TASK, null));
    await vi.advanceTimersByTimeAsync(30);
    expect(peer.isConnected).toBe(false);
  });
});
