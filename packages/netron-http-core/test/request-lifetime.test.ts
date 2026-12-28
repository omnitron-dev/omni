import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeHttpError, TitanError } from '@omnitron-dev/netron-protocol';
import { HttpCacheManager, QueryBuilder, RetryManager, type IHttpRequestExecutor } from '../src/index.js';

function deferred() {
  let resolve!: (v: string) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<string>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function read(transport: IHttpRequestExecutor, cache?: HttpCacheManager) {
  return new QueryBuilder(transport, 'Catalog', cache).method('list').input('current');
}

afterEach(() => {
  QueryBuilder.stopAllBackgroundRefetch();
  vi.useRealTimers();
});

describe('fluent request lifetime', () => {
  it('keeps explicit deduplication local to an executor, without sharing result transformations', async () => {
    const first = { invoke: vi.fn(async () => 'a') };
    const second = { invoke: vi.fn(async () => 'b') };
    const rows = await Promise.all([
      read(first).dedupe('same').transform(r => r.toUpperCase()).execute(),
      read(first).dedupe('same').transform(r => r + '!').execute(),
      read(second).dedupe('same').execute(),
    ]);
    expect(rows).toEqual(['A', 'a!', 'b']);
    expect(first.invoke).toHaveBeenCalledTimes(1);
    expect(second.invoke).toHaveBeenCalledTimes(1);
  });

  it('does not join cache misses from independent sessions, even on one transport', async () => {
    vi.useFakeTimers();
    const transport = { invoke: vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2) };
    const a = new HttpCacheManager();
    const b = new HttpCacheManager();
    const rows = await Promise.all([a, b, a].map(cache => read(transport, cache).cache(5000).execute()));
    expect(rows).toEqual([1, 2, 1]);
    expect(transport.invoke).toHaveBeenCalledTimes(2);
  });

  it('lets the second caller reject an invalid response rather than bypassing its validator', async () => {
    const transport = { invoke: vi.fn(async () => 'raw') };
    const first = read(transport).dedupe('x').execute();
    const second = read(transport).dedupe('x').validate(() => false).execute();
    await expect(first).resolves.toBe('raw');
    await expect(second).rejects.toThrow(/validation failed/);
    expect(transport.invoke).toHaveBeenCalledTimes(1);
  });

  it('does not revive an invalidated optimistic entry or clobber a newer value on failure', async () => {
    vi.useFakeTimers();
    for (const fail of [true, false]) {
      const cache = new HttpCacheManager();
      const pending = deferred();
      const q = read({ invoke: () => pending.promise }, cache).cache({ maxAge: 500, key: 'row' }).dedupe('row').optimistic(() => 'draft');
      const action = q.execute();
      expect(cache.getRaw('row')).toBe('draft');
      cache.clear();
      if (fail) {
        cache.set('row', 'new', { maxAge: 500 });
        pending.reject(new Error('lost reply'));
        await expect(action).rejects.toThrow('lost reply');
        expect(cache.getRaw('row')).toBe('new');
      } else {
        pending.resolve('old');
        await action;
        expect(cache.getRaw('row')).toBeUndefined();
      }
    }
  });

  it.each([false, true])('coalesces optimistic writes including the update and settlement, failure=%s', async fail => {
    vi.useFakeTimers();
    const cache = new HttpCacheManager();
    const pending = deferred();
    const transport = { invoke: vi.fn(() => pending.promise) };
    const update = vi.fn(() => 'draft');
    const send = () => read(transport, cache).dedupe('intent').cache(1000).optimistic(update).execute();
    const requests = [send(), send()];
    if (fail) pending.reject(new Error('uncertain'));
    else pending.resolve('committed');
    const results = await Promise.allSettled(requests);
    expect(results.map(r => r.status)).toEqual(Array(2).fill(fail ? 'rejected' : 'fulfilled'));
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('does not hand a stale validator ownership of a newer background job', async () => {
    vi.useFakeTimers();
    const cache = new HttpCacheManager();
    const validation = deferred();
    const opts = { maxAge: 200, key: 'view' };
    const old = { invoke: vi.fn(async () => 'old') };
    const fresh = { invoke: vi.fn(async () => 'fresh') };
    const a = read(old, cache).cache(opts).background(5).validate(async () => !!await validation.promise).execute();
    await vi.advanceTimersByTimeAsync(0);
    cache.clear();
    await read(fresh, cache).cache(opts).background(5).execute();
    validation.resolve('ok');
    await a;
    await vi.advanceTimersByTimeAsync(10);
    expect(old.invoke).toHaveBeenCalledTimes(1);
    expect(fresh.invoke).toHaveBeenCalledTimes(3);
    expect(cache.getRaw('view')).toBe('fresh');
  });

  it('does not let clear or a different service inherit a deduplication key', async () => {
    vi.useFakeTimers();
    const cache = new HttpCacheManager();
    const t = { invoke: vi.fn().mockResolvedValueOnce('a').mockResolvedValueOnce('b')
      .mockResolvedValueOnce('c').mockResolvedValueOnce('d') };
    const a = read(t, cache).dedupe('key').execute();
    cache.clear();
    const b = read(t, cache).dedupe('key').execute();
    const c = read(t, cache).cache(500).dedupe('key').execute();
    const d = new QueryBuilder(t, 'Other', cache).method('list').cache(500).dedupe('key').execute();
    expect(await Promise.all([a, b, c, d])).toEqual(['a', 'b', 'c', 'd']);
    expect(() => read(t).background(2 ** 31)).toThrow(RangeError);
  });

  it('owns background jobs per cache, skips overlapping ticks and ignores late results after stop', async () => {
    vi.useFakeTimers();
    const a = new HttpCacheManager();
    const b = new HttpCacheManager();
    const slow = deferred();
    const one = { invoke: vi.fn().mockResolvedValueOnce('a').mockImplementation(() => slow.promise) };
    const two = { invoke: vi.fn(async () => 'b') };
    const q = read(one, a).cache({ maxAge: 1000, key: 'job' }).background(10);
    await q.execute();
    await read(two, b).cache({ maxAge: 1000, key: 'job' }).background(10).execute();
    expect(QueryBuilder.getActiveBackgroundRefetchCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(40);
    expect(one.invoke).toHaveBeenCalledTimes(2);
    expect(two.invoke).toHaveBeenCalledTimes(5);
    q.cancel();
    expect(QueryBuilder.getActiveBackgroundRefetchCount()).toBe(1);
    b.clear();
    slow.resolve('late');
    await vi.advanceTimersByTimeAsync(30);
    expect(QueryBuilder.getActiveBackgroundRefetchCount()).toBe(0);
    expect(a.getRaw('job')).toBe('a');
    expect(b.getRaw('job')).toBeUndefined();
    expect(two.invoke).toHaveBeenCalledTimes(5);
  });
});

describe('write ownership', () => {
  it.each(['expired', 'oversized', 'evicted', 'invalidated'])('keeps an explicit in-flight intent when the optimistic row is %s', async reason => {
    vi.useFakeTimers();
    const cache = new HttpCacheManager({ maxEntries: 1, maxSizeBytes: 32 });
    const pending = deferred();
    const transport = { invoke: vi.fn(() => pending.promise) };
    const update = vi.fn(() => reason === 'oversized' ? 'A'.repeat(100) : 'draft');
    const send = (key: string) => read(transport, cache).dedupe('intent').cache({ maxAge: 5, key }).optimistic(update).execute();
    const a = send('same');
    if (reason === 'expired') await vi.advanceTimersByTimeAsync(10);
    if (reason === 'evicted') cache.set('other', 'value', { maxAge: 50 });
    if (reason === 'invalidated') cache.delete('same');
    const b = send('same');
    const c = send('elsewhere');
    pending.resolve('ok');
    expect(await Promise.all([a, b, c])).toEqual(['ok', 'ok', 'ok']);
    expect(transport.invoke).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(cache.getRaw('same')).toBeUndefined();
    expect(cache.getRaw('elsewhere')).toBeUndefined();
  });

  it.each([true, false])('does not conflate writes targeting one row, explicit keys=%s', async explicit => {
    vi.useFakeTimers();
    const cache = new HttpCacheManager();
    const transport = { invoke: vi.fn().mockResolvedValueOnce('A').mockResolvedValueOnce('B') };
    const send = (input: string) => {
      const q = read(transport, cache).cache({ maxAge: 500, key: 'same' }).input(input).optimistic(() => input);
      return (explicit ? q.dedupe(input) : q).execute();
    };
    expect(await Promise.all([send('A'), send('B')])).toEqual(['A', 'B']);
    expect(transport.invoke).toHaveBeenCalledTimes(2);
    expect(cache.getRaw('same')).toBe('B');
  });

  it.each(['dedupe', 'cache', 'optimistic'])('stops retries only after the last %s subscriber cancels', async mode => {
    vi.useFakeTimers();
    for (const shared of [false, true]) {
      const cache = new HttpCacheManager();
      const retry = new RetryManager();
      const t = { invoke: vi.fn().mockRejectedValueOnce({ status: 429 }).mockResolvedValue('ok') };
      const create = () => {
        const q = new QueryBuilder(t, 'Catalog', cache, retry).method('save').dedupe('intent');
        if (mode !== 'dedupe') q.cache(100);
        if (mode === 'optimistic') q.optimistic(() => 'draft');
        return q.retry({ attempts: 1, idempotent: true, initialDelay: 2, jitter: 0, onRetry: () => q.cancel() });
      };
      const a = create().execute().catch(err => err.message);
      const b = shared && create().execute();
      await vi.advanceTimersByTimeAsync(20);
      expect(await a).toBe('Query cancelled');
      expect(await b).toBe(shared ? 'ok' : false);
      expect(t.invoke).toHaveBeenCalledTimes(shared ? 2 : 1);
    }
  });

  it('tags cached reads and invalidates related views once the write succeeds', async () => {
    vi.useFakeTimers();
    const cache = new HttpCacheManager();
    const transport = { invoke: vi.fn().mockResolvedValueOnce('first').mockRejectedValueOnce(new Error('fail')).mockResolvedValue('ok') };
    await read(transport, cache).cache({ maxAge: 200, key: 'list', tags: ['catalog'] }).invalidateOn(['products']).execute();
    const save = () => new QueryBuilder(transport, 'Catalog', cache).method('save').invalidateOn(['products']).execute();
    await expect(save()).rejects.toThrow('fail');
    expect(cache.getRaw('list')).toBe('first');
    cache.on('cache-invalidate', () => { throw new Error('observer unavailable'); });
    await expect(save()).resolves.toBe('ok');
    expect(cache.getRaw('list')).toBeUndefined();
    cache.set('catalog', 'old', { maxAge: 200, tags: ['catalog'] });
    await read(transport, cache).cache({ maxAge: 100, key: 'row' }).optimistic(() => 'draft').invalidateOn(['catalog']).execute();
    expect(cache.getRaw('catalog')).toBeUndefined();
    expect(cache.getRaw('row')).toBe('ok');
  });

  it('does not invalidate a newer session after an acknowledged write to the previous one', async () => {
    vi.useFakeTimers();
    const cache = new HttpCacheManager();
    const pending = deferred();
    const saving = read({ invoke: () => pending.promise }, cache).invalidateOn(['catalog']).execute();
    cache.clear();
    cache.set('new', 'latest', { maxAge: 500, tags: ['catalog'] });
    pending.resolve('done');
    expect(await saving).toBe('done');
    expect(cache.getRaw('new')).toBe('latest');
  });

  it('rejects a request to repeat an optimistic write as a periodic refresh before dispatch', async () => {
    vi.useFakeTimers();
    const invoke = vi.fn(async () => 'ok');
    const action = read({ invoke }, new HttpCacheManager()).cache(100).optimistic(() => 'draft').background(10);
    await expect(action.execute()).rejects.toThrow(/optimistic/i);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps a replay bound to its original arguments and ignores a failing metrics observer', async () => {
    vi.useFakeTimers();
    const input = { body: { amount: 1 } };
    const invoke = vi.fn().mockRejectedValueOnce({ status: 503 }).mockResolvedValue('ok');
    const q = new QueryBuilder({ invoke }, 'Catalog', undefined, new RetryManager()).method('save')
      .input(input).retry({ attempts: 1, initialDelay: 2, idempotent: true, jitter: 0 })
      .metrics(() => { throw new Error('collector unavailable'); });
    const result = q.execute().catch(error => error.message);
    input.body.amount = 2;
    await vi.advanceTimersByTimeAsync(10);
    expect(await result).toBe('ok');
    expect(invoke.mock.calls.map(call => call[2][0].body.amount)).toEqual([1, 1]);
  });
});

describe('shared retry policy', () => {
  it('applies the delay limit to the initial retry and refuses an overflowing attempt timeout', async () => {
    vi.useFakeTimers();
    const manager = new RetryManager();
    const fn = vi.fn().mockRejectedValueOnce({ status: 429 }).mockResolvedValue('ok');
    const result = manager.execute(fn, { attempts: 1, idempotent: true, initialDelay: 999, maxDelay: 5, jitter: 0 });
    await vi.advanceTimersByTimeAsync(5);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(await result).toBe('ok');
    const refuse = vi.fn().mockRejectedValue({ status: 429, headers: { 'Retry-After': '1' } });
    await expect(manager.execute(refuse, { attempts: 2, idempotent: true, maxDelay: 0 })).rejects.toMatchObject({ status: 429 });
    await expect(manager.execute(refuse, { attempts: 2, attemptTimeout: 2 ** 31 })).rejects.toThrow(RangeError);
    expect(refuse).toHaveBeenCalledTimes(1);
  });

  it('keeps Retry-After local under concurrency and after exhausted calls', async () => {
    vi.useFakeTimers();
    const manager = new RetryManager();
    const run = (seconds: string) => {
      const fn = vi.fn().mockRejectedValueOnce({ status: 429, headers: { 'Retry-After': seconds } }).mockResolvedValue('ok');
      const promise = manager.execute(fn, { attempts: 1, idempotent: true, initialDelay: 10, jitter: 0 });
      return { promise, fn };
    };
    const a = run('3');
    const b = run('1');
    await vi.advanceTimersByTimeAsync(1000);
    expect([a.fn.mock.calls.length, b.fn.mock.calls.length]).toEqual([1, 2]);
    await vi.advanceTimersByTimeAsync(2000);
    await Promise.all([a.promise, b.promise]);
    await expect(manager.execute(async () => { throw { status: 429, headers: { 'retry-after': '9' } }; },
      { attempts: 0 })).rejects.toMatchObject({ status: 429 });
    const next = vi.fn().mockRejectedValueOnce({ code: 'ECONNREFUSED' }).mockResolvedValue('ok');
    const result = manager.execute(next, { attempts: 1, initialDelay: 10, jitter: 0 });
    await vi.advanceTimersByTimeAsync(10);
    expect(next).toHaveBeenCalledTimes(2);
    await result;
    expect(manager.getStats().avgRetryDelay).toBe(4010 / 3);
  });

  it('clears every attempt timer once the response settles and never repeats an ambiguous write', async () => {
    vi.useFakeTimers();
    const manager = new RetryManager();
    const options = { attempts: 3, attemptTimeout: 30000 };
    await Promise.all(Array.from({ length: 1000 }, () => manager.execute(async () => true, options)));
    const write = vi.fn(async () => { throw { code: 'ECONNRESET' }; });
    await expect(manager.execute(write, options)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(write).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not reissue a cancelled read even when it is idempotent', async () => {
    vi.useFakeTimers();
    const manager = new RetryManager();
    const cancelled = new DOMException('stopped', 'AbortError');
    const fn = vi.fn(async () => { throw cancelled; });
    const result = manager.execute(fn, { attempts: 2, idempotent: true }).catch(error => error);
    await vi.runAllTimersAsync();
    expect(await result).toBe(cancelled);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('retry admission', () => {
  it.each([429, 503])('respects the decoded retry floor on %i with a bounded timer', async status => {
    vi.useFakeTimers();
    const manager = new RetryManager();
    const error = new TitanError(decodeHttpError(status, { details: { retryAfter: 2 } }, { 'Retry-After': '3' }));
    const work = vi.fn().mockRejectedValueOnce(error).mockResolvedValue('ok');
    const reply = manager.execute(work, { attempts: 1, initialDelay: 10, jitter: 0, idempotent: true });
    await vi.advanceTimersByTimeAsync(2999);
    expect(work).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await reply).toBe('ok');
    await expect(manager.execute(async () => { throw error; }, { attempts: 1, maxDelay: 100, idempotent: true })).rejects.toBe(error);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not dispatch a second call during a cancelled backoff', async () => {
    vi.useFakeTimers();
    const t = { invoke: vi.fn().mockRejectedValueOnce({ status: 503 }).mockResolvedValue('ok') };
    const query = new QueryBuilder(t, 'Catalog', undefined, new RetryManager()).method('get')
      .retry({ attempts: 1, idempotent: true, initialDelay: 100, jitter: 0 });
    const answer = query.execute().catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(50);
    query.cancel();
    await vi.advanceTimersByTimeAsync(100);
    expect(await answer).toBe('Query cancelled');
    expect(t.invoke).toHaveBeenCalledTimes(1);
  });
});

describe('circuit breaker recovery', () => {
  it('admits only one half-open probe and ignores a successful late result from an older generation', async () => {
    vi.useFakeTimers();
    const manager = new RetryManager({ circuitBreaker: { threshold: 1, windowTime: 500, cooldownTime: 50, successThreshold: 1 } });
    const old = deferred();
    const stale = manager.execute(() => old.promise, { attempts: 0 });
    manager.tripCircuitBreaker();
    await vi.advanceTimersByTimeAsync(50);
    const test = deferred();
    const probe = manager.execute(() => test.promise, { attempts: 0 });
    old.resolve('old');
    await stale;
    expect(manager.getCircuitBreakerState()).toBe('half-open');
    const extra = vi.fn(async () => 'late');
    await expect(manager.execute(extra, { attempts: 0 })).rejects.toThrow(/Circuit breaker/);
    expect(extra).not.toHaveBeenCalled();
    test.resolve('ok');
    await probe;
    expect(manager.getCircuitBreakerState()).toBe('closed');
  });

  it('does not admit a pending retry after a trip and reset', async () => {
    vi.useFakeTimers();
    const manager = new RetryManager({ circuitBreaker: { threshold: 1, windowTime: 500, cooldownTime: 50 } });
    const error = { status: 502 };
    const read = vi.fn().mockRejectedValueOnce(error).mockResolvedValue('late');
    const result = manager.execute(read, { attempts: 1, idempotent: true, initialDelay: 50, jitter: 0 }).catch(e => e);
    await vi.advanceTimersByTimeAsync(1);
    manager.tripCircuitBreaker();
    manager.resetCircuitBreaker();
    await vi.advanceTimersByTimeAsync(50);
    expect(await result).toBe(error);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
