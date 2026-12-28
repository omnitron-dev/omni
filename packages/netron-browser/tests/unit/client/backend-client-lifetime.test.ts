import { afterEach, expect, it, vi } from 'vitest';
import { BackendClient } from '../../../src/client/backend-client.js';
import { MultiBackendClient } from '../../../src/client/multi-backend-client.js';
import { WebSocketClient } from '../../../src/client/ws-client.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function backend() {
  return new BackendClient({ name: 'core', baseUrl: 'https://example.invalid', config: { path: '/core' } });
}

it.each(['disconnect', 'destroy'] as const)(
  '%s invalidates an initializing transport before dispatch',
  async (stop) => {
    const fetch = vi.fn().mockRejectedValue(new Error('Unexpected fetch'));
    vi.stubGlobal('fetch', fetch);
    const client = backend();
    const connected = client.connect();
    const invoked = client.invoke('items', 'list');
    const done = Promise.allSettled([connected, invoked]);
    await client[stop]();
    expect(await done).toMatchObject([
      { status: 'rejected', reason: { name: 'AbortError' } },
      { status: 'rejected', reason: { name: 'AbortError' } },
    ]);
    expect(fetch).not.toHaveBeenCalled();
    expect(client.isConnected()).toBe(false);
    expect(client.getClient()).toBeNull();
    await client.connect();
    expect(client.isConnected()).toBe(true);
    await client.destroy();
  }
);

it.each(['disconnect', 'destroy'] as const)('a slow %s cannot clear a newer explicit connection', async (stop) => {
  const client = backend();
  await client.connect();
  const previous = client.getClient()!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(previous, 'disconnect').mockReturnValueOnce(gate);
  const stopping = client[stop]();
  const restarting = client.connect();
  await restarting;
  const current = client.getClient();
  release();
  await stopping;
  expect(client.getClient()).toBe(current);
  expect(client.isConnected()).toBe(true);
  await client.destroy();
});

it('does not open a socket after its backend pool has already been destroyed', async () => {
  const socket = vi.fn();
  vi.stubGlobal('WebSocket', socket);
  const client = new MultiBackendClient({
    baseUrl: 'https://example.invalid',
    backends: { core: { path: '/core', transport: 'websocket' } },
  });
  const pending = client.connect();
  await client.destroy();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(socket).not.toHaveBeenCalled();
});

class DelayedSocket extends EventTarget {
  static latest: DelayedSocket;
  readyState = 0;
  send = vi.fn();
  constructor() {
    super();
    DelayedSocket.latest = this;
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  id(id: string) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'id', id }) }));
  }
  close() {
    this.readyState = 2;
  }
  finishClose() {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent('close', { code: 1000 }));
  }
}

it('retired socket callbacks cannot settle the next connection or reset its state', async () => {
  vi.stubGlobal('WebSocket', DelayedSocket);
  const client = new WebSocketClient({ url: 'ws://example.invalid', timeout: 500, reconnect: false });
  const first = client.connect();
  const old = DelayedSocket.latest;
  old.open();
  const rejected = expect(first).rejects.toThrow();
  await client.disconnect();
  const next = client.connect();
  const current = DelayedSocket.latest;
  current.open();
  old.id('stale');
  old.finishClose();
  await rejected;
  expect(current.send).not.toHaveBeenCalled();
  expect(client.serverId).toBeNull();
  current.id('live');
  await next;
  expect(current.send).toHaveBeenCalledTimes(1);
  expect(client.serverId).toBe('live');
  expect(client.getState()).toBe('connected');
  await client.disconnect();
  current.finishClose();
});
