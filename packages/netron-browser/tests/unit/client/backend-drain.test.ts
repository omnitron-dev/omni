// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMultiBackendClient, MultiBackendClient } from '../../../src/client/multi-backend-client.js';
import { WebSocketClient } from '../../../src/client/ws-client.js';
import { MiddlewareStage } from '../../../src/middleware/types.js';

type Probe = { read(): Promise<string> };
type Services = { core: { Probe: Probe }; other: { Probe: Probe } };
const baseUrl = 'https://example.invalid';
const backends = { core: { path: '/core' }, other: { path: '/other' } };
const paused = { code: 503, details: { draining: true } };
const send = vi.fn(async (url: string, init: RequestInit) => {
  const { id } = JSON.parse(String(init.body));
  return Response.json({ id, success: true, data: new URL(url).pathname });
});

beforeEach(() => {
  send.mockReset();
  vi.stubGlobal('fetch', send);
  vi.stubGlobal('WebSocket', vi.fn());
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('blocks direct, mapped, default and cached proxies without rerouting to a different service', async () => {
  const client = createMultiBackendClient<Services>({
    baseUrl,
    backends,
    defaultBackend: 'core',
    routing: { services: { Mapped: 'core' }, patterns: [{ pattern: 'Prefix', backend: 'core' }] },
  });
  const route = client.service<Probe>('core.Probe');
  const typed = client.core.Probe;
  const backend = client.backend('core');
  const existing = backend.service<Probe>('Probe');
  expect(client.setBackendDraining('missing', true)).toBe(false);
  expect(client.getBackendStatus('missing')).toBeUndefined();
  expect(client.setBackendDraining('core', true)).toBe(true);
  const snapshot = client.getBackendStatus('core')!;
  expect(snapshot).toEqual({ draining: true, inFlight: 0 });
  snapshot.draining = false;
  for (const call of [
    () => client.invoke('core', 'Probe', 'read'),
    () => backend.invoke('Probe', 'read'),
    () => existing.read(),
    () => typed.read(),
    () => route.read(),
    () => client.core.Probe.read(),
    () => client.service<Probe>('Mapped').read(),
    () => client.service<Probe>('PrefixProbe').read(),
    () => client.service<Probe>('Unmapped').read(),
  ])
    await expect(call()).rejects.toMatchObject(paused);
  expect(send).not.toHaveBeenCalled();
  await expect(client.other.Probe.read()).resolves.toBe('/other/netron/invoke');
  expect(client.setBackendDraining('core', false)).toBe(true);
  await expect(route.read()).resolves.toBe('/core/netron/invoke');
  expect(send).toHaveBeenCalledTimes(2);
  await client.destroy();
});

it('keeps admission separate from lazy initialization, health and the default route', async () => {
  const client = new MultiBackendClient({
    baseUrl,
    backends: { ...backends, core: { path: '/core', draining: true } },
    defaultBackend: 'other',
  });
  client.getPool().getPoolEntry('core')!.draining = false;
  client.getPool().getAllPoolEntries()[0]!.inFlight = 1;
  expect(client.getBackendStatus('core')).toEqual({ draining: true, inFlight: 0 });
  expect(client.getRouter().isBackendAvailable('core')).toBe(false);
  expect(client.getRouter().resolve('core.Probe')).toBe('core');
  await expect(client.service<Probe>('core.Probe').read()).rejects.toMatchObject(paused);
  expect(client.getPool().get('core').getClient()).toBeNull();
  await client.connect();
  expect((await client.getHealth()).get('core')).toBe(true);
  expect(client.getHealthyBackends()).toEqual(['other']);
  expect(client.getUnhealthyBackends()).toEqual([]);
  await expect(client.invoke('core', 'Probe', 'read')).rejects.toMatchObject(paused);
  client.setBackendDraining('other', true);
  expect(client.getHealthyBackends()).toEqual([]);
  await expect(client.service<Probe>('Probe').read()).rejects.toMatchObject(paused);
  expect(send).not.toHaveBeenCalled();
  client.setBackendDraining('core', false);
  expect(client.getRouter().isBackendAvailable('core')).toBe(true);
  expect(client.getHealthyBackends()).toEqual(['core']);
  await client.destroy();
});

it('counts calls before lazy transport initialization and lets them settle during a drain', async () => {
  const client = new MultiBackendClient({ baseUrl, backends });
  const sibling = new MultiBackendClient({ baseUrl, backends });
  const first = client.invoke('core', 'Probe', 'read');
  const second = client.backend('core').service<Probe>('Probe').read();
  client.setBackendDraining('core', true);
  expect(client.getBackendStatus('core')).toEqual({ draining: true, inFlight: 2 });
  expect(sibling.getBackendStatus('core')).toEqual({ draining: false, inFlight: 0 });
  await expect(client.invoke('core', 'Probe', 'read')).rejects.toMatchObject(paused);
  await expect(Promise.all([first, second])).resolves.toEqual(['/core/netron/invoke', '/core/netron/invoke']);
  expect(send).toHaveBeenCalledTimes(2);
  expect(client.getBackendStatus('core')).toEqual({ draining: true, inFlight: 0 });
  await client.destroy();
  await sibling.destroy();
});

it('never reopens retained proxies on update, removal, name reuse or destruction', async () => {
  const client = new MultiBackendClient({ baseUrl, backends });
  const pool = client.getPool();
  const first = client.service<Probe>('core.Probe');
  await client.connect('core');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(pool.get('core').getClient()!, 'disconnect').mockReturnValueOnce(gate);
  client.setBackendDraining('core', true);
  const update = pool.updateBackend('core', { path: '/replacement' });
  const second = client.service<Probe>('core.Probe');
  await expect(second.read()).rejects.toMatchObject(paused);
  client.setBackendDraining('core', false);
  await expect(first.read()).rejects.toMatchObject(paused);
  release();
  await update;
  await expect(second.read()).resolves.toBe('/replacement/netron/invoke');
  await pool.removeBackend('core');
  pool.addBackend('core', backends.core);
  await expect(second.read()).rejects.toMatchObject(paused);
  const third = client.service<Probe>('core.Probe');
  await client.destroy();
  await expect(third.read()).rejects.toMatchObject(paused);
  expect(send).toHaveBeenCalledTimes(1);
});

it('checks admission again after HTTP retry backoff and preserves the network error', async () => {
  const client = new MultiBackendClient({
    baseUrl,
    backends: { core: { path: '/core', http: { retry: true } } },
  });
  await client.connect();
  vi.useFakeTimers();
  send.mockRejectedValueOnce(new TypeError('offline'));
  const pending = client.invoke('core', 'Probe', 'read', [], { idempotent: true });
  const failed = expect(pending).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  await vi.advanceTimersByTimeAsync(50);
  expect(send).toHaveBeenCalledTimes(1);
  client.setBackendDraining('core', true);
  await vi.advanceTimersByTimeAsync(1000);
  await failed;
  expect(send).toHaveBeenCalledTimes(1);
  expect(client.getBackendStatus('core')?.inFlight).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  await client.destroy();
});

it('preserves a 401 and skips a middleware-requested replay when admission closes', async () => {
  const client = new MultiBackendClient({ baseUrl, backends });
  send.mockResolvedValueOnce(Response.json({ error: true, code: 401, message: 'unauthorized' }, { status: 401 }));
  client.use(
    async (ctx) => {
      ctx.metadata.set('auth:retry', true);
      client.setBackendDraining('core', true);
    },
    {},
    MiddlewareStage.ERROR
  );
  await expect(client.invoke('core', 'Probe', 'read')).rejects.toMatchObject({ code: 401, status: 401 });
  expect(client.getBackendStatus('core')).toEqual({ draining: true, inFlight: 0 });
  expect(send).toHaveBeenCalledTimes(1);
  await client.destroy();
});

it('applies admission to pooled WebSocket calls without opening a real connection', async () => {
  const dispatch = vi.spyOn(WebSocketClient.prototype, 'invoke').mockResolvedValue('done');
  const client = new MultiBackendClient({
    baseUrl,
    backends: { events: { path: '/events', transport: 'websocket' } },
  });
  const proxy = client.service<Probe>('events.Probe');
  client.setBackendDraining('events', true);
  await expect(proxy.read()).rejects.toMatchObject(paused);
  expect(dispatch).not.toHaveBeenCalled();
  client.setBackendDraining('events', false);
  await expect(proxy.read()).resolves.toBe('done');
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(WebSocket).not.toHaveBeenCalled();
  await client.destroy();
});
