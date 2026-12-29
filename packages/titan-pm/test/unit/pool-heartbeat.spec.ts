import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import { ProcessPool } from '../../src/process-pool.js';
import { ServiceProxyHandler } from '../../src/service-proxy.js';
import type { IProcessManager, IProcessPoolOptions } from '../../src/types.js';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as ILogger;
const unhealthy = { status: 'unhealthy', checks: [{ name: 'connectivity', status: 'fail', message: 'offline' }] };
let pool: ProcessPool<unknown>;

async function fixture(options: IProcessPoolOptions, health: () => Promise<unknown>) {
  const read = vi.fn(health);
  const netron = {
    call: async (_service: string, method: string) => method === '__getProcessHealth' ? read() : undefined,
  };
  let next = 0;
  const spawn = async () => new ServiceProxyHandler(`worker-${++next}`, netron as never, 'worker', logger).createProxy();
  const manager = { spawn: vi.fn(spawn), kill: vi.fn(async () => true) };
  pool = new ProcessPool(manager as unknown as IProcessManager, './worker.js', {
    size: 1, healthCheck: { enabled: false }, recycleAfter: 0, maxLifetime: 0, ...options,
  }, logger);
  await pool.initialize();
  return { read, kill: manager.kill, proxy: await manager.spawn.mock.results[0]!.value };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  try { await pool?.destroy(); } finally { vi.useRealTimers(); }
});

describe('pool heartbeat over the service proxy', () => {
  it('disables heartbeat independently of the health timer', async () => {
    const { read } = await fixture({
      heartbeat: { enabled: false }, healthCheck: { enabled: true, interval: 12_000 },
    }, async () => unhealthy);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(pool.metrics.healthyWorkers).toBe(0);
  });

  it('defaults to ten seconds and treats a worker reporting connectivity failure as reachable', async () => {
    const { read, kill } = await fixture({}, async () => unhealthy);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_001);
    expect(read).toHaveBeenCalledTimes(3);
    expect(kill).not.toHaveBeenCalled();
  });

  it('keeps the public unhealthy result but detects three lost calls', async () => {
    const { read, kill, proxy } = await fixture({}, async () => { throw new Error('offline'); });
    await expect(proxy.__getHealth()).resolves.toEqual({ ...unhealthy, timestamp: expect.any(Number) });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(4);
    expect(kill).toHaveBeenCalledExactlyOnceWith('worker-1');
  });

  it('preserves the default delays when given out-of-range timers', async () => {
    const pending = Promise.withResolvers<unknown>();
    const { read, kill } = await fixture({
      heartbeat: { interval: 2 ** 31, timeout: -1 },
    }, () => pending.promise);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(kill).toHaveBeenCalledExactlyOnceWith('worker-1');
    pending.resolve(unhealthy);
  });

  it('ignores a third missed heartbeat settled after shutdown', async () => {
    const pending = Promise.withResolvers<unknown>();
    const { read, kill } = await fixture({ heartbeat: { interval: 100, timeout: 20 } }, () => pending.promise);
    const unresponsive = vi.fn();
    pool.on('worker:unresponsive', unresponsive);
    await vi.advanceTimersByTimeAsync(300);
    await pool.destroy();
    pending.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(200);
    expect(read).toHaveBeenCalledTimes(1);
    expect(unresponsive).not.toHaveBeenCalled();
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('honours both heartbeat deadlines without issuing duplicate calls on a stalled request', async () => {
    const pending = Promise.withResolvers<unknown>();
    const { read, kill } = await fixture({ heartbeat: { interval: 100, timeout: 20 } }, () => pending.promise);
    await vi.advanceTimersByTimeAsync(99);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(220);
    expect(read).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(kill).toHaveBeenCalledExactlyOnceWith('worker-1');
    pending.resolve(unhealthy);
    await vi.advanceTimersByTimeAsync(0);
    expect(pool.getWorkerIds()).toEqual(['worker-2']);
  });

  it('shares only in-flight work across health, heartbeat and an outside observer', async () => {
    const pending = Promise.withResolvers<unknown>();
    const { read, kill, proxy } = await fixture({
      healthCheck: { enabled: true, interval: 10_000, unhealthyThreshold: 2 },
    }, () => pending.promise);
    await vi.advanceTimersByTimeAsync(10_000);
    const observed = proxy.__getHealth();
    expect(read).toHaveBeenCalledTimes(1);
    pending.reject(new Error('offline'));
    await expect(observed).resolves.toMatchObject(unhealthy);
    await vi.advanceTimersByTimeAsync(0);
    expect(pool.metrics.healthyWorkers).toBe(0);
    expect(kill).not.toHaveBeenCalled();
    read.mockResolvedValue({ status: 'healthy' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pool.metrics.healthyWorkers).toBe(1);
  });
});
