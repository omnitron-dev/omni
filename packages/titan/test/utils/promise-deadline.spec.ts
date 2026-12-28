import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AsyncResolutionError, Container, createAsyncToken, createToken } from '../../src/nexus/index.js';
import { CircuitBreaker, withTimeout } from '../../src/utils/index.js';

describe('ownership of operation deadlines', () => {
  const timeout = 30_000;
  let container: Container;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    container = new Container();
  });

  afterEach(async () => {
    try {
      await container.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases timers on success and rejection without cancelling a concurrent breaker call', async () => {
    const breaker = new CircuitBreaker({ requestTimeout: timeout, failureThreshold: 101 });
    const pending = Promise.withResolvers<number>();
    const slow = breaker.execute(() => pending.promise);
    const error = new Error('operation failed');
    const results = await Promise.allSettled(Array.from({ length: 100 }, (_, i) => breaker.execute(async () => {
      if (i % 2) throw error;
      return i;
    })));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(50);
    expect(results[1]).toMatchObject({ status: 'rejected', reason: error });
    expect(vi.getTimerCount()).toBe(1);
    pending.resolve(42);
    await expect(slow).resolves.toBe(42);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears each object entry independently and preserves partial results at the deadline', async () => {
    const fast = createToken<number>('fast');
    const slow = createAsyncToken<number>('slow');
    const missing = createToken<number>('missing');
    const pending = Promise.withResolvers<number>();
    container.register(fast, { useValue: 1 });
    container.register(slow, { async: true, useFactory: () => pending.promise });
    const batch = container.resolveBatch({ fast, slow, missing }, { timeout });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(timeout);
    await expect(batch).resolves.toStrictEqual({ fast: 1, slow: undefined, missing: undefined });
    pending.resolve(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([true, false])('settles array batches without leaving timers (failFast=%s)', async failFast => {
    const fast = createToken<number>('ready');
    const missing = createToken<number>('missing');
    container.register(fast, { useValue: 1 });
    await expect(container.resolveBatch([fast], { failFast })).resolves.toEqual([1]);
    await expect(container.resolveBatch([missing], { failFast })).rejects.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases every timed factory attempt before the retry delay', async () => {
    const token = createAsyncToken<number>('retry');
    const factory = vi.fn().mockRejectedValueOnce(new Error('retry')).mockResolvedValueOnce(2);
    container.register(token, { async: true, useFactory: factory, timeout, retry: { maxAttempts: 2, delay: 10 } });
    const work = container.resolveAsync(token);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(10);
    await expect(work).resolves.toBe(2);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the distinct timeout errors and observes late rejections', async () => {
    const pending = Promise.withResolvers<number>();
    const token = createAsyncToken<number>('late');
    const factory = createAsyncToken<number>('late-factory');
    container.register(token, { async: true, useFactory: () => pending.promise });
    container.register(factory, { async: true, useFactory: () => pending.promise, timeout });
    const breaker = new CircuitBreaker({ requestTimeout: timeout });
    const checks = [
      expect(container.resolveBatch([token], { timeout })).rejects.toMatchObject({
        details: { operation: 'batch resolution', timeout },
      }),
      expect(container.resolveAsync(factory)).rejects.toBeInstanceOf(AsyncResolutionError),
      expect(breaker.execute(() => pending.promise)).rejects.toMatchObject({
        name: 'Error', message: `Operation timed out after ${timeout}ms`,
      }),
      expect(withTimeout(pending.promise, { timeout, errorMessage: 'expired' })).rejects.toMatchObject({
        name: 'TimeoutError', message: 'expired',
      }),
    ];
    await vi.advanceTimersByTimeAsync(timeout);
    await Promise.all(checks);
    pending.reject(new Error('late'));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
