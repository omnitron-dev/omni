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

  it('advances deferred PostgreSQL retention once when the queue drains', async () => {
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
    await vi.advanceTimersByTimeAsync(500);
    service.record({ name: 'cpu', value: 2, timestamp: Date.now(), labels: {} });
    await service.flush();
    await vi.advanceTimersByTimeAsync(499);
    expect(cleanup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await service.stop();
  });

  it('rechecks a refilled queue on early wakeup and cancels the next wakeup on stop', async () => {
    vi.useFakeTimers();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const write = vi.fn<IMetricsStorage['write']>().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const cleanup = vi.fn<IMetricsStorage['cleanup']>();
    const service = new MetricsService({ appName: 'test', collection: { enabled: false }, storage: { type: 'postgres', batchSize: 1 } },
      { ...storage, capabilities: { type: 'postgres', durability: 'persistent' }, cleanup, write });
    service.start();
    service.record({ name: 'cpu', value: 1, timestamp: Date.now(), labels: {} });
    await vi.advanceTimersByTimeAsync(30_000);
    first.resolve();
    await service.flush();
    service.record({ name: 'cpu', value: 2, timestamp: Date.now(), labels: {} });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(cleanup).not.toHaveBeenCalled();
    second.resolve();
    await service.flush();
    await vi.advanceTimersByTimeAsync(999);
    await service.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(cleanup).not.toHaveBeenCalled();
  });

  const full = { removed: 1_000, batches: 1, more: true };
  it('tracks an overdue sweep from the first blocked timer until the entire range is clear', async () => {
    vi.useFakeTimers();
    const commit = Promise.withResolvers<void>();
    const cleanup = vi.fn<IMetricsStorage['cleanup']>().mockResolvedValueOnce(full)
      .mockResolvedValue({ removed: 10, batches: 1, more: false });
    const service = new MetricsService({
      appName: 'test', collection: { enabled: false }, retention: { cleanupInterval: 5_000 },
      storage: { type: 'postgres', batchSize: 1 },
    }, { ...storage, capabilities: { type: 'postgres', durability: 'persistent' }, write: () => commit.promise, cleanup });
    service.start();
    service.record({ name: 'cpu', value: 1, timestamp: Date.now(), labels: {} });
    const due = new Date(Date.now() + 5_000).toISOString();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(service.getStorageStatus().overdueSweepDueAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(service.getStorageStatus().overdueSweepDueAt).toBe(due);
    expect(cleanup).not.toHaveBeenCalled();
    commit.resolve();
    await service.flush();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(service.getStorageStatus()).toMatchObject({ overdueSweepDueAt: due, lastCleanup: full });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(service.getStorageStatus().overdueSweepDueAt).toBeUndefined();
    expect(service.getStorageStatus().lastCleanup?.more).toBe(false);
    await service.stop();
  });

  it('keeps the original retry deadline for a continuously busy writer and cancels on stop', async () => {
    vi.useFakeTimers();
    const cleanup = vi.fn<IMetricsStorage['cleanup']>().mockResolvedValue({
      removed: 0, batches: 0, more: true, deferred: 'slow-write',
    });
    const service = new MetricsService({ appName: 'test', collection: { enabled: false } },
      { ...storage, capabilities: { type: 'postgres', durability: 'persistent' }, writing: true, cleanup });
    service.start();
    for (const delay of [30_000, 30_000, 60_000, 120_000]) {
      const count = cleanup.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(cleanup).toHaveBeenCalledTimes(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(cleanup).toHaveBeenCalledTimes(count + 1);
    }
    await service.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['slow-write', 'index-vacuum'] as const)('keeps normal pacing after a page yields to %s', async deferred => {
    vi.useFakeTimers();
    let writing = true;
    const cleanup = vi.fn<IMetricsStorage['cleanup']>().mockResolvedValue({ ...full, deferred });
    const service = new MetricsService({ appName: 'test', collection: { enabled: false } }, {
      ...storage, capabilities: { type: 'postgres', durability: 'persistent' }, get writing() { return writing; }, cleanup,
    });
    service.start();
    await vi.advanceTimersByTimeAsync(30_000);
    writing = false;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(cleanup).toHaveBeenCalledTimes(2);
    await service.stop();
  });

  const deferrals = ['index-vacuum', 'vacuum-wal', 'slow-write', 'time-budget'] as const;
  it.each([
    { result: full, commitMs: 10, delay: 1_000 },
    { result: { ...full, removed: 4_000, batches: 4 }, commitMs: 10, delay: 4_000 },
    { result: { ...full, removed: 32_000, batches: 32 }, commitMs: 10, delay: 30_000 },
    { result: { ...full, removed: 2_000, batches: 2 }, commitMs: 2_499, delay: 4_998 },
    { result: full, commitMs: 2_500, delay: 30_000 },
    { result: { ...full, removed: 1_999, batches: 2 }, commitMs: 10, delay: 30_000 },
    { result: { ...full, removed: 0, batches: 0 }, commitMs: 10, delay: 30_000 },
    { result: { ...full, more: false }, commitMs: 10, delay: 3_600_000 },
    ...deferrals.map(deferred => ({ result: { ...full, deferred }, commitMs: 10, delay: 30_000 })),
  ])('paces PostgreSQL cleanup after $result and a $commitMs ms commit', async ({ result, commitMs, delay }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    const cleanup = vi.fn<IMetricsStorage['cleanup']>().mockImplementationOnce(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, commitMs));
      return result;
    }).mockResolvedValue({ removed: 0, batches: 1, more: false });
    const service = new MetricsService({ appName: 'test', collection: { enabled: false } },
      { ...storage, capabilities: { type: 'postgres', durability: 'persistent' }, cleanup });
    service.start();
    await vi.advanceTimersByTimeAsync(30_000 + commitMs + delay - 1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(cleanup).toHaveBeenCalledTimes(2);
    await service.stop();
  });

  it.each([{ type: 'postgres', delay: 600 }, { type: 'sqlite', delay: 250 }] as const)('keeps the shorter $type backlog interval', async ({ type, delay }) => {
    vi.useFakeTimers();
    const cleanup = vi.fn<IMetricsStorage['cleanup']>().mockResolvedValue(full);
    const service = new MetricsService({ appName: 'test', collection: { enabled: false }, retention: { cleanupInterval: 600 } },
      { ...storage, capabilities: { type, durability: 'persistent' }, cleanup });
    service.start();
    await vi.advanceTimersByTimeAsync(600 + delay - 1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(cleanup).toHaveBeenCalledTimes(2);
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

  it.each(deferrals)('backs off during %s and keeps the prior error until a real page succeeds', async deferred => {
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
