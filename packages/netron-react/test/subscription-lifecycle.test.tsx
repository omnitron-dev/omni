import type { ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPacket, decodePacket, encodePacket, TYPE_TASK, type Packet } from '@omnitron-dev/netron-browser/packet';
import { createNetronClient, NetronProvider, useSubscription, type NetronReactClient } from '../src/index.js';

let client: NetronReactClient;
let socket: WireSocket;

// Only replace the browser socket. The handshake, packet codec, task routing
// and acknowledgements all go through the public client and provider.
class WireSocket extends EventTarget {
  readyState = 0;
  sent: Packet[] = [];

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
    if (packet.getImpulse() === 1) this.receive(createPacket(packet.id, 0, TYPE_TASK, null));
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
