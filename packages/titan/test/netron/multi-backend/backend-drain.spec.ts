import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '../../../src/errors/index.js';
import {
  createMultiBackendClient, getBackendCallFailure, ServiceRouter,
  type BackendStatus, type MultiBackendRequestHints,
} from '@omnitron-dev/titan/netron';

function status(id: string, draining = false): BackendStatus {
  return {
    id,
    url: `https://${id}.invalid`,
    state: 'connected',
    health: 'healthy',
    draining,
    region: draining ? 'local' : 'remote',
    weight: draining ? 10 : 0,
    activeConnections: 0,
    requestsSent: 0,
    responsesReceived: 0,
    errors: 0,
    services: [],
  };
}

describe('backend admission', () => {
  it('keeps both forced selection and alternatives in the configured default pool', () => {
    const router = new ServiceRouter({ routes: [], defaultBackends: ['a', 'b'] });
    const backends = [status('a', true), status('b'), status('outside')];
    expect(router.selectBackend('Other', backends, { forcedBackendId: 'outside' })).toEqual({
      backendId: 'b', reason: 'default', alternatives: [],
    });
    expect(router.selectBackend('Other', backends, { forcedBackendId: 'b' })).toEqual({
      backendId: 'b', reason: 'forced', alternatives: [],
    });
  });

  it.each(['round-robin', 'random', 'weighted', 'least-connections'] as const)(
    'filters before %s, locality, forced selection and alternatives',
    (strategy) => {
      const router = new ServiceRouter({
        routes: [{ service: 'Test*', backends: ['a', 'b'], fallback: ['c', 'd'], strategy }],
        defaultStrategy: strategy,
        localityAware: true,
      });
      const backends = [status('a', true), status('b'), status('c', true), status('d')];
      const context = { clientRegion: 'local', forcedBackendId: 'a' };
      expect(router.selectBackend('TestOne', backends, context)).toEqual({
        reason: 'route',
        backendId: 'b',
        alternatives: ['d'],
      });
      expect(router.selectBackend('TestOne', backends, { forcedBackendId: 'd' })).toEqual({
        reason: 'forced',
        backendId: 'd',
        alternatives: ['b'],
      });
      expect(router.selectBackend('TestOne', backends.slice(2), context)).toEqual({
        reason: 'fallback',
        backendId: 'd',
        alternatives: [],
      });
      // The ordinary all-zero weight fallback still works among admitted candidates.
      expect(router.selectBackend('Other', backends.slice(0, 2), context)).toEqual({
        reason: 'default',
        backendId: 'b',
        alternatives: [],
      });
      expect(router.selectBackend('Other', [status('a', true)], context)).toBeNull();
    }
  );

  it('does not widen an exhausted route to another service’s default', () => {
    const router = new ServiceRouter({
      routes: [{ service: 'Test', backends: ['a'], fallback: ['b'] }],
      defaultBackends: ['outside'],
    });
    const backends = [status('a', true), status('b', true), status('outside')];
    expect(router.selectBackend('Test', backends, { forcedBackendId: 'outside' })).toBeNull();
  });
});

const unavailable = { code: ErrorCode.SERVICE_UNAVAILABLE };
const reply = (data: string) => Response.json({ id: 'reply', success: true, data });
const failure = () =>
  Response.json(
    { id: 'reply', success: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'receiver unavailable' } },
    { status: 503 }
  );

// Use the public client, pool and actual HTTP transport. Only the wire is in memory.
async function fixture(ids: string[], hints: MultiBackendRequestHints = { idempotent: true }) {
  const sent: string[] = [];
  const requests: RequestInit[] = [];
  const first = Promise.withResolvers<Response>();
  const entered = Promise.withResolvers<void>();
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    const { hostname, pathname } = new URL(url);
    if (init.method === 'GET' && pathname === '/discover') return Promise.resolve(Response.json({}));
    const id = hostname.split('.')[0]!;
    requests.push(init);
    sent.push(id);
    if (sent.length === 1) {
      entered.resolve();
      return first.promise;
    }
    return Promise.resolve(reply(id));
  });
  const client = createMultiBackendClient({
    backends: ids.map((id) => ({ id, url: `https://${id}.invalid` })),
    healthChecks: false,
    healthyThreshold: 1,
    maxFailoverAttempts: 1,
    circuitBreaker: { enabled: true, threshold: 1 },
  });
  await client.connect();
  const pending = client.invoke('Test', 'read', [], { context: { backendId: 'a' }, hints });
  try {
    await Promise.race([entered.promise, pending]);
  } catch (error) {
    await client.dispose();
    throw error;
  }
  return { client, sent, pending, first, requests };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('call-level replay policy', () => {
  it.each([401, 403])('never retries HTTP %i with a retryable body', async (status) => {
    const { client, pending, first, sent } = await fixture(['a', 'b']);
    try {
      first.resolve(new Response(failure().body, { status }));
      await expect(pending).rejects.toMatchObject({ responseStatus: status });
      expect(await pending.catch(getBackendCallFailure)).toEqual({ backendId: 'a', outcome: 'rejected', cancelled: false });
      expect(client.getBackendStatus('a')?.health).toBe('healthy');
      expect(client.getMetrics().circuitBreakers?.['a']?.state).toBe('closed');
      expect(sent).toEqual(['a']);
    } finally {
      await client.dispose();
    }
  });

  it.each([{}, { idempotent: true, noFailover: true }])('requires explicit replay permission %j', async (hints) => {
    const { client, pending, first, sent } = await fixture(['a', 'b'], hints);
    try {
      first.resolve(failure());
      await expect(pending).rejects.toMatchObject(unavailable);
      expect(sent).toEqual(['a']);
    } finally {
      await client.dispose();
    }
  });

  it('respects Retry-After instead of hopping straight to another node', async () => {
    const { client, pending, first, sent } = await fixture(['a', 'b']);
    try {
      const overload = failure();
      overload.headers.set('Retry-After', '2');
      first.resolve(overload);
      await expect(pending).rejects.toMatchObject(unavailable);
      expect(sent).toEqual(['a']);
    } finally {
      await client.dispose();
    }
  });

  it.each([10, 31])('accounts for %i ms spent selecting another node', async (delay) => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const { client, pending, first, requests } = await fixture(['a', 'b'], { idempotent: true, timeout: 100 });
    try {
      now += 70;
      client.once('failover', () => { now += delay; });
      first.resolve(failure());
      if (delay === 10) await expect(pending).resolves.toBe('b');
      else await expect(pending).rejects.toMatchObject({ code: ErrorCode.REQUEST_TIMEOUT });
      const budgets = requests.map(request => JSON.parse(request.body as string).hints.timeout);
      expect(budgets).toEqual(delay === 10 ? [100, 20] : [100]);
      expect(client.getMetrics().totalFailovers).toBe(budgets.length - 1);
    } finally {
      await client.dispose();
    }
  });

  it('checks the remaining budget after the initial selection and admission after serialization', async () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const send = vi.fn(async () => reply('unexpected'));
    vi.stubGlobal('fetch', send);
    const client = createMultiBackendClient({
      backends: [{ id: 'a', url: 'https://a.invalid' }], healthChecks: false,
    });
    try {
      await client.connect();
      const backend = client.getBackend('a')!;
      const status = backend.getStatus();
      vi.spyOn(backend, 'getStatus').mockImplementationOnce(() => { now += 101; return status; });
      const call = client.invoke('Test', 'read', [], { hints: { timeout: 100 } });
      await expect(call).rejects.toMatchObject({ code: ErrorCode.REQUEST_TIMEOUT });
      expect(await call.catch(getBackendCallFailure)).toMatchObject({ outcome: 'not-sent', cancelled: false });
      const drain = { toJSON() { client.setBackendDraining('a', true); return {}; } };
      const refused = client.invoke('Test', 'write', [drain]);
      await expect(refused).rejects.toMatchObject(unavailable);
      expect(await refused.catch(getBackendCallFailure)).toMatchObject({ outcome: 'not-sent' });
      expect(send).not.toHaveBeenCalled();
    } finally {
      await client.dispose();
    }
  });

  it('preserves uncertainty on cancellation after dispatch and keeps the signal local', async () => {
    const controller = new AbortController();
    const hints = { signal: controller.signal, idempotent: true };
    const { client, pending, first, requests, sent } = await fixture(['a', 'b'], hints);
    try {
      expect(requests[0]?.redirect).toBe('error');
      expect(Object.keys(JSON.parse(requests[0]?.body as string).hints)).toEqual(['timeout']);
      controller.abort();
      expect(requests[0]?.signal?.aborted).toBe(true);
      first.resolve(reply('too late'));
      expect(await pending.catch(getBackendCallFailure)).toEqual({ outcome: 'unknown', backendId: 'a', cancelled: true });
      const another = client.invoke('Test', 'read', [], { hints });
      expect(await another.catch(getBackendCallFailure)).toMatchObject({ outcome: 'not-sent', cancelled: true });
      expect(sent).toEqual(['a']);
      expect(getBackendCallFailure({ details: { outcome: 'not-sent' } }).outcome).toBe('unknown');
    } finally {
      await client.dispose();
    }
  });
});

describe('live administrative changes', () => {
  it('honours an initial drain before health has been established', async () => {
    const send = vi.fn(async () => reply('unexpected'));
    vi.stubGlobal('fetch', send);
    const client = createMultiBackendClient({
      backends: [{ id: 'a', url: 'https://a.invalid', draining: true }],
      healthChecks: false,
    });
    try {
      await client.connect();
      expect(client.getBackendStatus('a')).toMatchObject({ health: 'unknown', draining: true, inFlight: 0 });
      await expect(client.invoke('Test', 'read')).rejects.toMatchObject(unavailable);
      expect(send).not.toHaveBeenCalled();
    } finally {
      await client.dispose();
    }
  });

  it('lets an admitted RPC finish, refuses direct and routed calls, then resumes', async () => {
    const { client, sent, pending, first } = await fixture(['a']);
    try {
      const direct = client.getBackend('a')!;
      expect(client.setBackendDraining('missing', true)).toBe(false);
      expect(client.setBackendDraining('a', true)).toBe(true);
      client.resetMetrics();
      await client.healthCheck();
      expect(client.getBackendStatus('a')).toMatchObject({
        health: 'healthy',
        state: 'connected',
        draining: true,
        inFlight: 1,
      });
      expect(client.hasAvailableBackend()).toBe(false);
      expect(client.getHealthyBackends()).toEqual([]);
      await expect(direct.invoke('Test', 'read')).rejects.toMatchObject(unavailable);
      await expect(client.invoke('Test', 'read', [], { context: { backendId: 'a' } })).rejects.toMatchObject(
        unavailable
      );
      await expect(client.service<{ read(): Promise<string> }>('Test').read()).rejects.toMatchObject(unavailable);
      expect(sent).toEqual(['a']);
      expect(client.getMetrics()).toMatchObject({ totalRequests: 0, totalErrors: 0, totalFailovers: 0 });

      first.resolve(reply('done'));
      await expect(pending).resolves.toBe('done');
      expect(client.getBackendStatus('a')).toMatchObject({ draining: true, inFlight: 0 });
      await client.reconnectBackend('a');
      expect(client.getBackendStatus('a')?.draining).toBe(true);
      expect(client.setBackendDraining('a', false)).toBe(true);
      expect(client.hasAvailableBackend()).toBe(true);
      await expect(client.invoke('Test', 'read')).resolves.toBe('a');
      expect(sent).toEqual(['a', 'a']);
    } finally {
      first.resolve(reply('cleanup'));
      await client.dispose();
    }
  });

  it.each(['pending', 'failover event'])('rechecks a retry destination drained during %s', async (phase) => {
    const { client, sent, pending, first } = await fixture(['a', 'b', 'c']);
    try {
      const pause = () => client.setBackendDraining('b', true);
      if (phase === 'pending') pause();
      else client.once('failover', pause);
      first.resolve(failure());
      await expect(pending).resolves.toBe('c');
      expect(sent).toEqual(['a', 'c']);
      expect(client.getBackendStatus('a')?.inFlight).toBe(0);
      expect(client.getBackendStatus('b')).toMatchObject({ draining: true, requestsSent: 0, errors: 0 });
      expect(client.getMetrics()).toMatchObject({ totalFailovers: 1, circuitBreakers: { b: { failures: 0 } } });
    } finally {
      await client.dispose();
    }
  });

  it.each(['a', 'b'])('keeps the replacement of %s out of an earlier RPC and its breaker history', async (id) => {
    const { client, sent, pending, first } = await fixture(['a', 'b', 'c']);
    try {
      client.setBackendDraining(id, true);
      await client.removeBackend(id);
      const connected = Promise.withResolvers<string>();
      client.once('backendConnect', connected.resolve);
      client.addBackend({ id, url: 'https://replacement.invalid' });
      await expect(connected.promise).resolves.toBe(id);

      first.resolve(failure());
      const survivor = id === 'a' ? 'b' : 'c';
      await expect(pending).resolves.toBe(survivor);
      expect(sent).toEqual(['a', survivor]);
      expect(client.getMetrics().circuitBreakers?.[id]).toMatchObject({ state: 'closed', failures: 0 });
      await expect(client.invoke('Test', 'read', [], { context: { backendId: id } })).resolves.toBe('replacement');
    } finally {
      first.resolve(reply('cleanup'));
      await client.dispose();
    }
  });

  it('excludes a receiver as soon as removal starts and retires it just once', async () => {
    const { client, sent, pending, first } = await fixture(['a', 'b', 'c']);
    try {
      const removing = client.removeBackend('b');
      expect(client.getBackendStatus('b')?.draining).toBe(true);
      const results = await Promise.all([removing, client.removeBackend('b')]);
      expect(results.filter(Boolean)).toHaveLength(1);
      first.resolve(failure());
      await expect(pending).resolves.toBe('c');
      expect(sent).toEqual(['a', 'c']);
    } finally {
      first.resolve(reply('cleanup'));
      await client.dispose();
    }
  });

  it('preserves the first error when the last alternative drains in flight', async () => {
    const { client, sent, pending, first } = await fixture(['a', 'b']);
    try {
      client.setBackendDraining('b', true);
      first.resolve(failure());
      await expect(pending).rejects.toMatchObject(unavailable);
      expect(sent).toEqual(['a']);
      expect(client.getMetrics().totalFailovers).toBe(0);
    } finally {
      await client.dispose();
    }
  });
});
