import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AsyncResolutionError, Container, Scope, createAsyncToken, createToken } from '../../src/nexus/index.js';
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

  it('bounds a plain promise factory without changing synchronous registration', async () => {
    const sync = createToken<number>('sync');
    container.register(sync, { useFactory: () => 42, timeout });
    expect(container.resolve(sync)).toBe(42);

    const token = createToken<number>('plain');
    const late = Promise.withResolvers<number>();
    const factory = vi.fn().mockImplementationOnce(() => late.promise).mockResolvedValue(2);
    container.register(token, { useFactory: factory, timeout });
    const work = Promise.allSettled([container.resolveAsync(token), container.resolveAsync(token)]);
    await vi.advanceTimersByTimeAsync(timeout);
    late.resolve(1);
    for (const outcome of await work) {
      expect(outcome).toMatchObject({
        status: 'rejected', reason: { cause: { details: { operation: 'async resolution', timeout } } },
      });
      if (outcome.status === 'rejected') expect(outcome.reason).toBeInstanceOf(AsyncResolutionError);
    }
    expect(await container.resolveAsync(token)).toBe(2);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])('keeps the live retry when a timed attempt returns the same object (explicit=%s)', async explicit => {
    const token = createToken<object>('shared');
    const first = Promise.withResolvers<object>();
    const shared = { onInit: vi.fn(), dispose: vi.fn() };
    const factory = vi.fn().mockImplementationOnce(() => first.promise).mockResolvedValue(shared);
    container.register(token, {
      ...(explicit ? { async: true } : {}), useFactory: factory, timeout, retry: { maxAttempts: 2, delay: 5 },
    });
    const work = container.resolveAsync(token);
    await vi.advanceTimersByTimeAsync(timeout + 4);
    expect(factory).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(await work).toBe(shared);
    first.resolve(shared);
    await vi.advanceTimersByTimeAsync(0);
    expect(shared.onInit).toHaveBeenCalledTimes(1);
    expect(shared.dispose).not.toHaveBeenCalled();
    expect(await container.resolveAsync(token)).toBe(shared);
    await container.dispose();
    expect(shared.dispose).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds each plain factory attempt and ignores abandoned outcomes after exhaustion', async () => {
    const token = createToken<object>('exhausted');
    const first = Promise.withResolvers<object>();
    const second = Promise.withResolvers<object>();
    const shared = { onInit: vi.fn(), dispose: vi.fn() };
    const factory = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
      .mockResolvedValue(shared);
    container.register(token, { useFactory: factory, timeout, retry: { maxAttempts: 2, delay: 0 } });
    const work = expect(container.resolveAsync(token)).rejects.toBeInstanceOf(AsyncResolutionError);
    await vi.advanceTimersByTimeAsync(timeout * 2 - 1);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await work;
    expect(vi.getTimerCount()).toBe(0);
    first.reject(Error('late failure'));
    second.resolve(shared);
    await vi.advanceTimersByTimeAsync(0);
    expect(shared.onInit).not.toHaveBeenCalled();
    expect(shared.dispose).not.toHaveBeenCalled();
    expect(await container.resolveAsync(token)).toBe(shared);
    expect(factory).toHaveBeenCalledTimes(3);
    expect(shared.onInit).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('uses one transient dependency per retry attempt (explicit=%s)', async explicit => {
    const token = createToken<number>('retry-dependency');
    const dep = createToken<number>('next');
    let created = 0;
    container.register(dep, { scope: Scope.Transient, useFactory: () => ++created });
    const factory = vi.fn((value: number) => Promise.resolve(value)).mockRejectedValueOnce(Error('retry'));
    container.register(token, {
      ...(explicit ? { async: true } : {}), useFactory: factory, inject: [dep], retry: { maxAttempts: 2, delay: 0 },
    });
    expect(await container.resolveAsync(token)).toBe(2);
    expect(factory.mock.calls).toEqual([[1], [2]]);
    expect(created).toBe(2);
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
