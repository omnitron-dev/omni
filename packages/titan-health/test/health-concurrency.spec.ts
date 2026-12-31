import { afterEach, describe, expect, it, vi } from 'vitest';
import { HealthRpcService, HealthService, type HealthIndicatorResult } from '../src/index.js';

const caching = { enableCaching: true, cacheTtl: 60_000 };
const healthy = { status: 'healthy' } as const;
const unhealthy = { status: 'unhealthy' } as const;

describe('concurrent health reports', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('preserves measurement time on a cached readiness response', async () => {
    vi.useFakeTimers();
    const service = new HealthService(caching);
    const rpc = HealthRpcService.create(service, caching);
    const check = vi.fn(async () => healthy);
    service.registerIndicator({ name: 'db', check });
    const measured = await service.check();
    vi.advanceTimersByTime(10_000);
    expect(await rpc.ready()).toEqual({ status: 'healthy', timestamp: measured.timestamp.toISOString() });
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('keeps a replacement unhealthy when a previous healthy probe answers last', async () => {
    const service = new HealthService(caching);
    const rpc = HealthRpcService.create(service, caching);
    const slow = Promise.withResolvers<HealthIndicatorResult>();
    const previous = vi.fn(() => slow.promise);
    const replacement = vi.fn(async () => unhealthy);
    service.registerIndicator({ name: 'db', check: previous });
    const wave = Array.from({ length: 100 }, () =>
      Promise.all([rpc.ready(), rpc.check(), rpc.checkIndicator('db')]));
    try {
      expect(previous).toHaveBeenCalledTimes(1);
      service.unregisterIndicator('db');
      service.registerIndicator({ name: 'db', check: replacement });
      expect((await rpc.ready()).status).toBe('unhealthy');
    } finally {
      slow.resolve(healthy);
    }
    for (const [ready, report, single] of await Promise.all(wave)) {
      expect(ready.status).toBe('healthy');
      expect(report.status).toBe('healthy');
      expect(single.result.status).toBe('healthy');
    }
    expect(await service.isReady()).toBe(false);
    expect((await rpc.checkIndicator('db')).result.status).toBe('unhealthy');
    expect(replacement).toHaveBeenCalledTimes(1);
  });

  it.each(['invalidate', 'clear', 'register'])('detaches active reads immediately on %s', async action => {
    const service = new HealthService(caching);
    const first = Promise.withResolvers<HealthIndicatorResult>();
    const second = Promise.withResolvers<HealthIndicatorResult>();
    const check = vi.fn().mockReturnValueOnce(first.promise).mockReturnValue(second.promise);
    const indicator = { name: 'api', check };
    service.registerIndicator(indicator);
    const old = service.check();
    if (action === 'clear') {
      service.clearIndicators();
      service.registerIndicator(indicator);
    } else if (action === 'register') {
      service.registerIndicator({ name: 'disk', check: async () => healthy });
    } else service.invalidateCache();
    const current = service.checkOne('api');
    const report = service.check();
    first.resolve(healthy);
    expect((await old).status).toBe('healthy');
    const late = service.isReady();
    second.resolve(unhealthy);
    expect((await current).status).toBe('unhealthy');
    expect((await report).status).toBe('unhealthy');
    expect(await late).toBe(false);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('shares a deadline without making targeted checks wait for other indicators', async () => {
    vi.useFakeTimers();
    const service = new HealthService({ ...caching, timeout: 50 });
    const abort = vi.fn();
    const slow = Promise.withResolvers<HealthIndicatorResult>();
    service.registerIndicator({ name: 'fast', check: async () => healthy });
    service.registerIndicator({ name: 'slow', check: signal => {
      signal?.addEventListener('abort', abort, { once: true });
      return slow.promise;
    } });
    const all = service.check();
    const single = service.checkOne('slow');
    expect(await service.checkOne('fast')).toEqual(healthy);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(50);
    expect((await single).status).toBe('unhealthy');
    expect((await all).status).toBe('unhealthy');
    expect(abort).toHaveBeenCalledTimes(1);
    slow.resolve(healthy);
    expect(await service.isReady()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retires a synchronous failure without leaking a timer or caching a targeted check', async () => {
    vi.useFakeTimers();
    const service = new HealthService(caching);
    const error = new Error('offline');
    const check = vi.fn().mockImplementationOnce(() => { throw error; }).mockResolvedValue(healthy);
    service.registerIndicator({ name: 'api', check });
    await expect(service.checkOne('api')).rejects.toBe(error);
    expect(vi.getTimerCount()).toBe(0);
    expect(await service.checkOne('api')).toEqual(healthy);
    expect(await service.isHealthy()).toBe(true);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it.each([{ enableCaching: false }, { enableCaching: true, cacheTtl: 0 }])(
    'preserves independent calls when caching is inactive (%j)', async options => {
      const service = new HealthService(options);
      const check = vi.fn(async () => healthy);
      service.registerIndicator({ name: 'api', check });
      await Promise.all([service.check(), service.isReady(), service.checkOne('api')]);
      expect(check).toHaveBeenCalledTimes(3);
    }
  );
});
