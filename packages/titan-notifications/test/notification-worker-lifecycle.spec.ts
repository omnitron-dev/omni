import type { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationWorkerService } from '../src/worker/notification-worker.js';

function fixture() {
  const read = Promise.withResolvers<[string, [string, string[]][]][] | null>();
  const redis = {
    xgroup: vi.fn(async () => 'OK'),
    xautoclaim: vi.fn(async () => ['0-0', [], []]),
    xreadgroup: vi.fn(() => read.promise),
    xack: vi.fn(),
    xpending: vi.fn(async () => [0, null, null, null]),
    xtrim: vi.fn(async () => 0),
    xinfo: vi.fn(async () => []),
    disconnect: vi.fn(),
    quit: vi.fn(),
  };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const worker = new NotificationWorkerService({} as never, {} as never, {} as never, { logger } as never);
  const start = () => worker.start(redis as unknown as Redis, { autoclaimIntervalMs: 10 });
  return { worker, start, redis, read };
}

describe('NotificationWorkerService lifetime', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('does not arm maintenance or read a stream when stop races group creation', async () => {
    const { worker, start, redis } = fixture();
    const group = Promise.withResolvers<string>();
    redis.xgroup.mockReturnValueOnce(group.promise);
    const starting = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(redis.xgroup).toHaveBeenCalledOnce();
    const stopping = worker.stop();
    const again = worker.stop();
    group.resolve('OK');
    await Promise.all([starting, stopping, again]);
    await vi.advanceTimersByTimeAsync(100);
    expect(redis.xautoclaim).not.toHaveBeenCalled();
    expect(redis.xreadgroup).not.toHaveBeenCalled();
    expect(redis.xpending).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shares a failed start and accepts a retry without taking ownership of Redis', async () => {
    const { worker, start, redis, read } = fixture();
    redis.xgroup.mockRejectedValueOnce(new Error('group creation failed'));
    const results = await Promise.allSettled([start(), start()]);
    expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
    expect(redis.xgroup).toHaveBeenCalledOnce();
    await start();
    expect(redis.xreadgroup).toHaveBeenCalledOnce();
    const stopping = worker.onDestroy();
    read.resolve(null);
    await stopping;
    expect(redis.disconnect).not.toHaveBeenCalled();
    expect(redis.quit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for a single pending claim across ticks and stops before running the janitor', async () => {
    const { worker, start, redis, read } = fixture();
    await start();
    const claim = Promise.withResolvers<Awaited<ReturnType<typeof redis.xautoclaim>>>();
    redis.xautoclaim.mockReturnValueOnce(claim.promise);
    await vi.advanceTimersByTimeAsync(50);
    expect(redis.xautoclaim).toHaveBeenCalledTimes(2); // startup and the first tick
    const done = vi.fn();
    const stopping = Promise.all([worker.stop(), worker.stop()]).then(done);
    read.resolve(null);
    await vi.advanceTimersByTimeAsync(50);
    expect(done).not.toHaveBeenCalled();
    await expect(start()).rejects.toThrow(/stopping/);
    claim.resolve(['0-0', [], []]);
    await stopping;
    expect(redis.xpending).not.toHaveBeenCalled();
    expect(redis.xinfo).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not issue a trim after stop while XPENDING is unresolved', async () => {
    const { worker, start, redis, read } = fixture();
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof redis.xpending>>>();
    redis.xpending.mockReturnValueOnce(pending.promise);
    await start();
    await vi.advanceTimersByTimeAsync(10);
    expect(redis.xpending).toHaveBeenCalledOnce();
    const stopping = worker.stop();
    read.resolve(null);
    pending.resolve([0, null, null, null]);
    await stopping;
    expect(redis.xtrim).not.toHaveBeenCalled();
    expect(redis.xinfo).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not reuse worker state after a shutdown timeout until the previous read exits', async () => {
    const { worker, start, redis, read } = fixture();
    await start();
    const timeout = expect(worker.stop()).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(10_000);
    await timeout;
    await expect(start()).rejects.toThrow(/stopping/);
    read.resolve([['old', [['1-0', []]]]]);
    await vi.advanceTimersByTimeAsync(0);
    expect(redis.xack).not.toHaveBeenCalled();
    const next = fixture();
    await worker.start(next.redis as unknown as Redis);
    expect(redis.xreadgroup).toHaveBeenCalledOnce();
    expect(next.redis.xreadgroup).toHaveBeenCalledOnce();
    const stopping = worker.stop();
    next.read.resolve(null);
    await stopping;
    expect(vi.getTimerCount()).toBe(0);
  });
});
