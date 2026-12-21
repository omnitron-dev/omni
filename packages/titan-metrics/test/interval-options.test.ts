/**
 * The declared flush and cleanup intervals must be the ones used.
 *
 * `IMetricsStorageConfig.flushInterval` ("Flush interval in ms (default: 5000)")
 * and `IMetricsRetentionConfig.cleanupInterval` ("Cleanup interval in ms
 * (default: 3600000 = 1h)") are documented options with documented defaults.
 * `start()` read the module constants directly, so a caller who set either got
 * the default and no sign that their value had been dropped — a deployment
 * asking for a tighter retention sweep silently kept the hourly one.
 *
 * The intervals are observed through the timers the service arms, which is
 * where they are actually applied.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

import { MetricsService } from '../src/metrics.service.js';
import type { IMetricsStorage } from '../src/types.js';

const storage: IMetricsStorage = {
  async write() { /* */ },
  async query() { return []; },
  async cleanup() { /* */ },
  async evictApp() { /* */ },
} as unknown as IMetricsStorage;

/** Intervals armed by `start()`, in arming order. */
function armedIntervals(run: () => void): number[] {
  const delays: number[] = [];
  const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((_fn: unknown, ms?: number) => {
    delays.push(ms ?? 0);
    return { unref() {} } as unknown as NodeJS.Timeout;
  }) as never);
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return delays;
}

describe('MetricsService interval options', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('defers scheduled PostgreSQL retention while a full batch is waiting for storage', async () => {
    vi.useFakeTimers();
    const write = vi.fn<IMetricsStorage['write']>().mockRejectedValue(new Error('database busy'));
    const cleanup = vi.fn<IMetricsStorage['cleanup']>().mockResolvedValue({ removed: 0, batches: 1, more: false });
    const service = new MetricsService({ appName: 'test', collection: { enabled: false }, storage: { type: 'postgres', batchSize: 1 } },
      { ...storage, capabilities: { type: 'postgres', durability: 'persistent' }, cleanup, write });
    service.start();
    service.record({ name: 'cpu', value: 1, timestamp: Date.now(), labels: {} });
    await vi.advanceTimersByTimeAsync(30_001);
    expect(service.getStorageStatus().pendingSamples).toBe(1);
    expect(cleanup).not.toHaveBeenCalled();
    write.mockResolvedValue(undefined);
    await service.flush();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await service.stop();
  });

  it('paces repeated PostgreSQL cancellations and resets the retry after a committed page', async () => {
    vi.useFakeTimers();
    const timeout = Object.assign(new Error('cancelled'), { code: '57014' });
    const cleanup = vi.fn<IMetricsStorage['cleanup']>()
      .mockRejectedValueOnce(timeout).mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce({ removed: 400, batches: 1, more: true })
      .mockResolvedValue({ removed: 0, batches: 1, more: false });
    const service = new MetricsService({ appName: 'test', collection: { enabled: false } },
      { ...storage, capabilities: { type: 'postgres', durability: 'persistent' }, cleanup });
    service.start();
    await vi.advanceTimersByTimeAsync(119_999);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(service.getStorageStatus().cleanupError).toContain('cancelled');
    await vi.advanceTimersByTimeAsync(1);
    expect(cleanup).toHaveBeenCalledTimes(3);
    expect(service.getStorageStatus().cleanupError).toBeNull();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cleanup).toHaveBeenCalledTimes(4);
    await service.stop();
  });

  it.each(['index-vacuum', 'vacuum-wal', 'slow-write', 'time-budget'] as const)('backs off during %s and keeps the prior error until a real page succeeds', async deferred => {
    vi.useFakeTimers();
    const cleanup = vi.fn<IMetricsStorage['cleanup']>()
      .mockRejectedValueOnce(new Error('retention failed'))
      .mockResolvedValue({ removed: 0, batches: 0, more: true, deferred });
    const service = new MetricsService({ appName: 'test', collection: { enabled: false } },
      { ...storage, capabilities: { type: 'postgres', durability: 'persistent' }, cleanup });
    service.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(service.getStorageStatus()).toMatchObject({
      cleanupError: expect.stringContaining('retention failed'),
      lastCleanup: { removed: 0, batches: 0, more: true, deferred },
    });
    for (const delay of [30_000, 60_000, 120_000, 240_000, 300_000]) {
      const calls = cleanup.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(cleanup).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(cleanup).toHaveBeenCalledTimes(calls + 1);
    }
    cleanup.mockResolvedValue({ removed: 1, batches: 1, more: true });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(service.getStorageStatus().cleanupError).toBeNull();
    expect(service.getStorageStatus().lastCleanup?.deferred).toBeUndefined();
    const before = cleanup.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cleanup).toHaveBeenCalledTimes(before + 1);
    await service.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts PostgreSQL maintenance early and retries errors and backlog until drained', async () => {
    vi.useFakeTimers();
    const cleanup = vi.fn<IMetricsStorage['cleanup']>()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ removed: 500, batches: 1, more: true })
      .mockResolvedValue({ removed: 1, batches: 1, more: false });
    const service = new MetricsService({ appName: 'test', collection: { enabled: false }, retention: { maxAge: '7d' } },
      { ...storage, capabilities: { type: 'postgres', durability: 'persistent' }, cleanup });
    service.start();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(cleanup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(service.getStorageStatus().cleanupError).toContain('timeout');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(service.getStorageStatus()).toMatchObject({ cleanupError: null, lastCleanup: { removed: 500, more: true, maxAgeMs: 604_800_000 } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cleanup).toHaveBeenLastCalledWith(604_800_000);
    expect(service.getStorageStatus().lastCleanup?.more).toBe(false);
    await vi.advanceTimersByTimeAsync(3_599_999);
    expect(cleanup).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(cleanup).toHaveBeenCalledTimes(4);
    await service.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('honours shorter intervals and cannot rearm during shutdown', async () => {
    vi.useFakeTimers();
    const pending = Promise.withResolvers<{ removed: number; batches: number; more: boolean }>();
    const cleanup = vi.fn(() => pending.promise);
    const service = new MetricsService({ appName: 'test', collection: { enabled: false }, retention: { cleanupInterval: 20 } },
      { ...storage, capabilities: { type: 'postgres', durability: 'persistent' }, cleanup });
    service.start();
    await vi.advanceTimersByTimeAsync(200);
    expect(cleanup).toHaveBeenCalledTimes(1);
    const stopped = service.stop();
    pending.resolve({ removed: 50, batches: 1, more: true });
    await stopped;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('joins overlapping retention passes and drains them before releasing storage', async () => {
    let finish!: () => void;
    const cleanup = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    const service = new MetricsService({ appName: 'test', collection: { enabled: false } }, { ...storage, cleanup });
    const first = service.cleanup();
    const concurrent = service.cleanup();
    let stopped = false;
    const stop = service.stop().then(() => { stopped = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    try {
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(stopped).toBe(false);
    } finally {
      finish();
    }
    await Promise.all([first, concurrent, stop]);
    cleanup.mockImplementationOnce(async () => { throw new Error('storage failed'); });
    await expect(service.cleanup()).rejects.toThrow('storage failed');
    cleanup.mockResolvedValueOnce(undefined);
    await service.cleanup();
    expect(cleanup).toHaveBeenCalledTimes(3);
  });

  it('uses the documented defaults when nothing is configured', () => {
    const service = new MetricsService(
      { appName: 'test', collection: { enabled: false }, storage: { type: 'memory' } },
      storage
    );

    const delays = armedIntervals(() => void service.start());

    expect(delays).toContain(5_000); // flush
    expect(delays).toContain(3_600_000); // cleanup
  });

  it('uses a configured flush interval', () => {
    const service = new MetricsService(
      { appName: 'test', collection: { enabled: false }, storage: { type: 'memory', flushInterval: 250 } },
      storage
    );

    const delays = armedIntervals(() => void service.start());

    expect(delays).toContain(250);
    expect(delays).not.toContain(5_000);
  });

  it('uses a configured cleanup interval', () => {
    const service = new MetricsService(
      {
        appName: 'test',
        collection: { enabled: false },
        storage: { type: 'memory' },
        retention: { cleanupInterval: 60_000 },
      },
      storage
    );

    const delays = armedIntervals(() => void service.start());

    expect(delays).toContain(60_000);
    expect(delays).not.toContain(3_600_000);
  });
});
