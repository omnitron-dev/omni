import type { ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MultiBackendClient } from '@omnitron-dev/netron-browser';
import { createPacket, decodePacket, encodePacket, TYPE_CALL, TYPE_TASK, type Packet } from '@omnitron-dev/netron-browser/packet';
import { createNetronClient, MultiBackendProvider, NetronProvider, useBackendQuery, useSubscription, type NetronReactClient } from '../src/index.js';

let client: NetronReactClient;
let socket: WireSocket;

// Only replace the browser socket. The handshake, packet codec, task routing
// and acknowledgements all go through the public client and provider.
class WireSocket extends EventTarget {
  readyState = 0;
  sent: Packet[] = [];
  holdSubscriptions = false;
  reply: unknown = null;

  constructor() {
    super();
    socket = this;
  }

  handshake() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'id', id: 'server' }) }));
  }

  send(data: Uint8Array | string) {
    if (typeof data === 'string') {
      expect(JSON.parse(data).type).toBe('client-id');
      return;
    }
    const packet = decodePacket(data);
    this.sent.push(packet);
    if (this.holdSubscriptions && Array.isArray(packet.data) && packet.data[0] === 'subscribe') return;
    if (packet.getImpulse() === 1) this.receive(createPacket(packet.id, 0, packet.getType(), this.reply));
  }

  receive(packet: Packet) {
    this.dispatchEvent(new MessageEvent('message', { data: new Uint8Array(encodePacket(packet)).buffer }));
  }

  close() {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent('close', { code: 1000 }));
  }
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', WireSocket);
  client = createNetronClient({ url: 'ws://example.test/netron', transport: 'websocket' });
});

afterEach(async () => {
  cleanup();
  await client.disconnect();
  client.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function wrapper({ children }: { children: ReactNode }) {
  return <NetronProvider client={client}>{children}</NetronProvider>;
}

it('waits for the selected backend ACK, shares a refusal and retries only on request', async () => {
  const pool = new MultiBackendClient({
    baseUrl: 'https://example.test',
    backends: { index: { path: '/index', transport: 'http' }, feed: { path: '/events', transport: 'websocket' } },
  });
  const onConnect = vi.fn(), onError = vi.fn(), onData = vi.fn();
  const view = renderHook(() => ({
    first: useSubscription({ backend: 'feed', event: 'ticks', onConnect, onError, onData }),
    second: useSubscription({ backend: 'feed', event: 'ticks' }),
    http: useSubscription({ backend: 'index', event: 'ticks' }),
    missing: useSubscription({ event: 'ticks' }),
  }), {
    wrapper: ({ children }) => <MultiBackendProvider client={pool} autoConnect={false}>{children}</MultiBackendProvider>,
    reactStrictMode: true,
  });
  try {
    const connecting = pool.connect('feed');
    await vi.dynamicImportSettled();
    socket.holdSubscriptions = true;
    await act(async () => { socket.handshake(); await connecting; });
    const { result } = view;
    expect(socket.sent.map(p => p.data)).toEqual([['subscribe', 'ticks']]);
    expect(result.current.first).toMatchObject({ status: 'pending', isSubscribed: false, isConnected: true });
    expect(result.current.http).toMatchObject({ status: 'refused', isSubscribed: false });
    expect(result.current.missing).toMatchObject({ status: 'refused', isSubscribed: false });
    expect(onConnect).not.toHaveBeenCalled();
    const refused = createPacket(socket.sent[0]!.id, 0, TYPE_TASK, { message: 'event not available' });
    refused.setError(1);
    await act(async () => socket.receive(refused));
    for (const item of [result.current.first, result.current.second]) {
      expect(item).toMatchObject({ status: 'refused', isSubscribed: false, isConnected: true });
      expect(item.error).toBeInstanceOf(Error);
    }
    expect(onError).toHaveBeenCalledTimes(1);
    act(() => socket.receive(createPacket(401, 1, TYPE_TASK, ['emit', 'ticks', 42])));
    expect(onData).not.toHaveBeenCalled();
    act(() => result.current.second.resubscribe());
    expect(result.current.first.status).toBe('pending');
    const retry = socket.sent.at(-1)!;
    expect(retry.data).toEqual(['subscribe', 'ticks']);
    await act(async () => socket.receive(createPacket(retry.id, 0, TYPE_TASK, { success: true })));
    expect(result.current.first).toMatchObject({ status: 'accepted', isSubscribed: true, error: null });
    expect(result.current.second.isSubscribed).toBe(true);
    expect(onConnect).toHaveBeenCalledTimes(1);
    act(() => result.current.first.unsubscribe());
    expect(socket.sent.at(-1)).toBe(retry);
    view.unmount();
    expect(socket.sent.at(-1)!.data).toEqual(['unsubscribe', 'ticks']);
  } finally {
    view.unmount();
    await pool.destroy();
  }
});

it('signals a gap, sheds the buffered tail and waits for a new generation ACK on reconnect', async () => {
  const pool = new MultiBackendClient({
    baseUrl: 'https://example.test', backends: { feed: { path: '/events', transport: 'websocket' } },
  });
  const connecting = pool.connect('feed');
  await vi.dynamicImportSettled();
  const first = socket;
  first.handshake();
  await connecting;
  const onGap = vi.fn(), onData = vi.fn(), onDisconnect = vi.fn();
  const view = renderHook(() => useSubscription({
    backend: 'feed', event: 'ticks', onGap, onDisconnect, onData,
    buffer: { size: 2, timeout: 10, strategy: 'all' },
  }), { wrapper: ({ children }) => <MultiBackendProvider client={pool} autoConnect={false}>{children}</MultiBackendProvider> });
  try {
    await act(async () => {});
    const { result } = view;
    const original = result.current.generation;
    expect(result.current).toMatchObject({ isSubscribed: true, status: 'accepted', gap: 0 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => {
      first.receive(createPacket(401, 1, TYPE_TASK, ['emit', 'ticks', 1]));
      first.close();
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(onData).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({ status: 'disconnected', isSubscribed: false, isConnected: false, gap: 1 });
    expect(onGap.mock.calls).toEqual([['disconnect']]);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    expect(socket).not.toBe(first);
    socket.holdSubscriptions = true;
    await act(async () => socket.handshake());
    expect(socket.sent.map(p => p.data)).toEqual([['subscribe', 'ticks']]);
    expect(result.current).toMatchObject({ status: 'pending', isConnected: true, isSubscribed: false });
    expect(result.current.generation).toBeGreaterThan(original);
    const ack = createPacket(socket.sent[0]!.id, 0, TYPE_TASK, null);
    await act(async () => first.receive(ack));
    expect(result.current.isSubscribed).toBe(false);
    await act(async () => socket.receive(ack));
    expect(result.current).toMatchObject({ status: 'accepted', isSubscribed: true, gap: 1 });
    act(() => {
      socket.receive(createPacket(402, 1, TYPE_TASK, ['emit', 'ticks', 2]));
      socket.receive(createPacket(403, 1, TYPE_TASK, ['emit', 'ticks', 3]));
    });
    expect(result.current.history).toEqual([[[2], [3]]]);
  } finally {
    view.unmount();
    await pool.destroy();
  }
});

it('drops pre-ACK events, distinguishes negative and malformed answers and reports lossy batches', async () => {
  const connecting = client.connect();
  socket.handshake();
  await connecting;
  socket.holdSubscriptions = true;
  const onGap = vi.fn();
  const view = renderHook(() => useSubscription({
    event: 'ticks', buffer: { size: 2, timeout: 100, strategy: 'latest' }, onGap,
  }), { wrapper });
  const { result } = view;
  const emit = (value: number) => act(() => socket.receive(createPacket(100 + value, 1, TYPE_TASK, ['emit', 'ticks', value])));
  const reply = (value: unknown) => {
    const request = socket.sent.at(-1)!;
    return act(async () => socket.receive(createPacket(request.id, 0, TYPE_TASK, value)));
  };
  const pending = socket.sent.at(-1)!;
  emit(1);
  expect(result.current.history).toEqual([]);
  await act(async () => socket.receive(createPacket(pending.id, 0, TYPE_TASK, { success: false })));
  expect(result.current).toMatchObject({ status: 'refused', isSubscribed: false });
  act(() => result.current.resubscribe());
  await reply({ invalid: true });
  expect(result.current).toMatchObject({ status: 'unconfirmed', isSubscribed: false });
  act(() => result.current.resubscribe());
  await reply(null);
  expect(result.current).toMatchObject({ status: 'accepted', isSubscribed: true, error: null });
  emit(2);
  emit(3);
  expect(result.current.history).toEqual([[3]]);
  expect(onGap.mock.calls).toEqual([['unconfirmed'], ['unconfirmed'], ['buffer']]);
  expect(result.current.gap).toBe(3);
});

it('leaves a lost acknowledgement unconfirmed and never promotes a reply past its deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const connecting = client.connect();
  socket.handshake();
  await connecting;
  socket.holdSubscriptions = true;
  const onConnect = vi.fn();
  const { result } = renderHook(() => useSubscription({ event: 'ticks', onConnect }), { wrapper });
  const pending = socket.sent[0]!;
  await act(async () => { await vi.advanceTimersByTimeAsync(31_000); });
  expect(result.current).toMatchObject({ status: 'unconfirmed', isConnected: true, isSubscribed: false, gap: 1 });
  await act(async () => socket.receive(createPacket(pending.id, 0, TYPE_TASK, null)));
  expect(result.current.status).toBe('unconfirmed');
  expect(onConnect).not.toHaveBeenCalled();
  expect(socket.sent).toHaveLength(1);
});

it('isolates identical event names, history and late replies when the backend changes', async () => {
  const pool = new MultiBackendClient({
    baseUrl: 'https://example.test',
    backends: { first: { path: '/one', transport: 'websocket' }, next: { path: '/two', transport: 'websocket' } },
  });
  const connect = async (backend: string) => {
    const ready = pool.connect(backend);
    await vi.dynamicImportSettled();
    socket.handshake();
    await ready;
    return socket;
  };
  const first = await connect('first'), next = await connect('next');
  const view = renderHook(({ backend }) => useSubscription({ backend, event: 'ticks' }), {
    wrapper: ({ children }) => <MultiBackendProvider client={pool} autoConnect={false}>{children}</MultiBackendProvider>,
    initialProps: { backend: 'first' },
  });
  try {
    await act(async () => {});
    act(() => first.receive(createPacket(401, 1, TYPE_TASK, ['emit', 'ticks', 'previous'])));
    expect(view.result.current.data).toEqual(['previous']);
    expect(next.sent).toEqual([]);
    first.holdSubscriptions = next.holdSubscriptions = true;
    act(() => view.result.current.resubscribe());
    const stale = first.sent.at(-1)!;
    view.rerender({ backend: 'next' });
    expect(first.sent.at(-1)!.data).toEqual(['unsubscribe', 'ticks']);
    await act(async () => first.receive(createPacket(stale.id, 0, TYPE_TASK, null)));
    expect(view.result.current).toMatchObject({ status: 'pending', history: [], data: undefined, gap: 0 });
    await act(async () => next.receive(createPacket(next.sent[0]!.id, 0, TYPE_TASK, null)));
    act(() => {
      first.receive(createPacket(402, 1, TYPE_TASK, ['emit', 'ticks', 'obsolete']));
      next.receive(createPacket(403, 1, TYPE_TASK, ['emit', 'ticks', 'current']));
    });
    expect(view.result.current.history).toEqual([['current']]);
  } finally {
    view.unmount();
    await pool.destroy();
  }
});

it('NB-8 refetches only stale opted-in queries after the backend completes its reconnect handshake', async () => {
  const pool = new MultiBackendClient({
    baseUrl: 'https://example.test',
    backends: { catalog: { path: '/ws', transport: 'websocket' } },
  });
  const connecting = pool.connect('catalog');
  await vi.dynamicImportSettled();
  const first = socket;
  first.reply = 'before';
  first.handshake();
  await connecting;

  const useRecord = (key: string, staleTime: number, refetchOnReconnect: boolean) =>
    useBackendQuery<string>('catalog', {
      service: 'Catalog', method: 'read', args: [key], queryKey: [key],
      staleTime, refetchOnReconnect, retry: false,
    }).data;
  const view = renderHook(() => ({
    stale: useRecord('stale', 0, true),
    fresh: useRecord('fresh', Infinity, true),
    optedOut: useRecord('opted-out', 0, false),
  }), {
    wrapper: ({ children }) => <MultiBackendProvider client={pool} autoConnect={false}>{children}</MultiBackendProvider>,
  });
  try {
    await act(async () => {});
    expect(view.result.current).toEqual({ stale: 'before', fresh: 'before', optedOut: 'before' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => {
      first.close();
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(socket).not.toBe(first);
    expect(socket.sent).toHaveLength(0);
    socket.reply = 'after';
    await act(async () => socket.handshake());
    expect(socket.sent.map(packet => [packet.getType(), packet.data])).toEqual([[TYPE_CALL, ['Catalog', 'read', 'stale']]]);
    expect(view.result.current).toEqual({ stale: 'after', fresh: 'before', optedOut: 'before' });
  } finally {
    view.unmount();
    await pool.destroy();
  }
});

it('subscribes after the first handshake, receives emit arguments and acknowledges exactly once in StrictMode', async () => {
  const onData = vi.fn();
  const { result, unmount } = renderHook(() => useSubscription({
    event: 'ticks',
    onData: data => onData(data),
  }), { wrapper, reactStrictMode: true });
  await act(async () => socket.handshake());
  expect(result.current.isSubscribed).toBe(true);
  expect(socket.sent).toHaveLength(1);
  expect(socket.sent[0]!.getType()).toBe(TYPE_TASK);
  expect(socket.sent[0]!.getImpulse()).toBe(1);
  expect(socket.sent[0]!.data).toEqual(['subscribe', 'ticks']);

  act(() => socket.receive(createPacket(401, 1, TYPE_TASK, ['emit', 'ticks', 5, { unit: 's' }])));
  expect(result.current.history).toEqual([[5, { unit: 's' }]]);
  expect(onData).toHaveBeenCalledTimes(1);
  expect(socket.sent).toHaveLength(2);
  expect(socket.sent[1]!.id).toBe(401);
  expect(socket.sent[1]!.getImpulse()).toBe(0);

  unmount();
  expect(socket.sent).toHaveLength(3);
  expect(socket.sent[2]!.getType()).toBe(TYPE_TASK);
  expect(socket.sent[2]!.data).toEqual(['unsubscribe', 'ticks']);
});

it('drops deferred notifications on unsubscribe, key change, disable, disconnect and unmount', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const connecting = client.connect();
  socket.handshake();
  await connecting;
  const onData = vi.fn();
  const { result, rerender, unmount } = renderHook(({ event, enabled }) => useSubscription({
    event, enabled, onData,
    buffer: { size: 2, timeout: 50, strategy: 'all' },
  }), { wrapper, reactStrictMode: true, initialProps: { event: 'ticks', enabled: true } });
  const emit = (event: string, value: number) => act(() => {
    socket.receive(createPacket(500 + value, 1, TYPE_TASK, ['emit', event, value]));
  });
  const advance = () => act(() => { vi.advanceTimersByTime(50); });

  emit('ticks', 1);
  act(() => result.current.unsubscribe());
  advance();
  expect(result.current.isSubscribed).toBe(false);
  expect(result.current.history).toEqual([]);
  act(() => result.current.resubscribe());
  emit('ticks', 2);
  rerender({ event: 'updates', enabled: true });
  emit('updates', 3);
  const restart = result.current.resubscribe;
  rerender({ event: 'updates', enabled: false });
  act(() => restart());
  expect(result.current.isSubscribed).toBe(false);
  advance();
  expect(onData).not.toHaveBeenCalled();

  rerender({ event: 'updates', enabled: true });
  await act(async () => {});
  expect(result.current.isSubscribed).toBe(true);
  emit('updates', 4);
  advance();
  expect(result.current.history).toEqual([[[4]]]);
  emit('updates', 5);
  act(() => socket.close());
  advance();
  expect(result.current.isSubscribed).toBe(false);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
    socket.handshake();
  });
  expect(result.current.isSubscribed).toBe(true);
  expect(socket.sent.map(packet => packet.data)).toEqual([['subscribe', 'updates']]);
  emit('updates', 6);
  unmount();
  advance();
  expect(onData).toHaveBeenCalledTimes(1);
});
