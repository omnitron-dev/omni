import { describe, expect, it, vi } from 'vitest';
import { QueryCache, QueryCapacityError } from '../../src/cache/index.js';
import { fetchWithRetry } from '../../src/hooks/fetchWithRetry.js';

function deferred() {
  let finish!: (value: string) => void;
  const promise = new Promise<string>(resolve => { finish = resolve; });
  return { promise, finish };
}

describe('query admission per client', () => {
  it('coalesces 10,000 simultaneous reads of 100 records before admission and stays within eight active reads', async () => {
    const cache = new QueryCache({ maxConcurrent: 8, maxQueued: 92, gcEnabled: false });
    const dispatch: number[] = [];
    let active = 0, peak = 0;
    const work = Array.from({ length: 10_000 }, (_, i) => {
      const id = i % 100;
      return cache.getOrCreateFetch(['private-view', { id }], async () => {
        dispatch.push(id);
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        return String(id);
      });
    });
    expect(dispatch).toHaveLength(8);
    expect(cache.getReadStats()).toMatchObject({ active: 8, queued: 92, joined: 9_900 });
    expect((await Promise.all(work)).every((value, i) => value === String(i % 100))).toBe(true);
    expect(peak).toBe(8);
    expect(dispatch).toEqual(Array.from({ length: 100 }, (_, i) => i));
    expect(cache.getReadStats()).toEqual({ active: 0, queued: 0, peak: 8, peakQueued: 92, started: 100,
      joined: 9_900, rejected: 0, cancelled: 0, retries: 0 });
    expect(JSON.stringify(cache.getReadStats())).not.toContain('private-view');
  });

  it('admits a join on a full queue and never dispatches a rejected or cancelled waiting read', async () => {
    const cache = new QueryCache({ maxConcurrent: 1, maxQueued: 1, gcEnabled: false });
    const first = deferred();
    const active = cache.getOrCreateFetch(['first'], () => first.promise);
    const skip = vi.fn(async () => 'must not run');
    const wait = cache.getOrCreateFetch(['waiting'], skip);
    expect(cache.getOrCreateFetch(['waiting'], skip)).toBe(wait);
    await expect(cache.getOrCreateFetch(['excess'], skip)).rejects.toBeInstanceOf(QueryCapacityError);
    cache.cancelAll({ queryKey: ['waiting'] });
    await expect(wait).rejects.toMatchObject({ name: 'AbortError' });
    const next = cache.getOrCreateFetch(['available'], async () => 'next');
    cache.cancelAll({ queryKey: ['first'] });
    expect(cache.getReadStats()).toMatchObject({ active: 1, queued: 1, rejected: 1, cancelled: 2 });
    first.finish('late');
    await Promise.allSettled([active]);
    await expect(next).resolves.toBe('next');
    expect(skip).not.toHaveBeenCalled();
    expect(cache.get(['first'])).toBeUndefined();
  });

  it('does not leak queued work across a clear, even when an active transport ignores abort', async () => {
    const cache = new QueryCache({ maxConcurrent: 1, gcEnabled: false });
    const first = deferred();
    const read = cache.getOrCreateFetch(['one'], () => first.promise);
    const run = vi.fn(async () => 'old');
    const waiting = cache.getOrCreateFetch(['queued'], run);
    const end = Promise.allSettled([read, waiting]);
    cache.clear();
    first.finish('old');
    await end;
    expect(run).not.toHaveBeenCalled();
    expect(cache.getReadStats()).toMatchObject({ active: 0, queued: 0, cancelled: 2 });
    expect(cache.getStats().size).toBe(0);
  });

  it('keeps a queued prefetch reachable by a scope reset after its observer lifetime expires', async () => {
    vi.useFakeTimers();
    const cache = new QueryCache({ maxConcurrent: 1, defaultCacheTime: 0 });
    try {
      const first = deferred();
      const running = cache.getOrCreateFetch(['first'], () => first.promise);
      const off = cache.subscribe(['next'], () => {}, 0);
      const load = vi.fn(async () => 'stale');
      const waiting = cache.getOrCreateFetch(['next'], load);
      const done = Promise.allSettled([running, waiting]);
      off();
      await vi.advanceTimersByTimeAsync(1);
      expect(cache.getInFlightPromise(['next'])).toBe(waiting);
      cache.resetScope();
      first.finish('old');
      expect(await done).toMatchObject([
        { status: 'rejected', reason: { name: 'AbortError' } },
        { status: 'rejected', reason: { name: 'AbortError' } },
      ]);
      expect(load).not.toHaveBeenCalled();
      expect(cache.getReadStats()).toMatchObject({ queued: 0, active: 0 });
    } finally {
      cache.destroy();
      vi.useRealTimers();
    }
  });

  it('retains shared, explicit and StrictMode reads, cancels an abandoned background read', async () => {
    const cache = new QueryCache({ gcEnabled: false });
    const key = ['shared'];
    const a = cache.subscribe(key, () => {});
    const b = cache.subscribe(key, () => {});
    const first = deferred();
    const read = cache.observeFetch(key, () => first.promise);
    a();
    await Promise.resolve();
    expect(read.isCurrent()).toBe(true);
    b();
    const unsubscribe = cache.subscribe(key, () => {});
    await Promise.resolve();
    expect(read.isCurrent()).toBe(true);
    unsubscribe();
    await Promise.resolve();
    expect(read.isCurrent()).toBe(false);
    first.finish('late');
    await Promise.allSettled([read.promise]);
    expect(cache.get(key)).toBeUndefined();
    const off = cache.subscribe(key, () => {});
    const again = cache.observeFetch(key, async () => 'fresh');
    expect(cache.getOrCreateFetch(key, async () => 'unused')).toBe(again.promise);
    off();
    await again.promise;
    expect(cache.get(key)).toBe('fresh');
  });

  it('counts actual retries once per shared request and releases capacity on synchronous errors', async () => {
    const cache = new QueryCache({ maxConcurrent: 1, maxQueued: 0, gcEnabled: false });
    await expect(cache.getOrCreateFetch(['sync'], () => { throw Error('sync'); })).rejects.toThrow('sync');
    let calls = 0;
    const read = () => cache.getOrCreateFetch(['retry'], signal => fetchWithRetry(async () => {
      if (++calls === 1) throw Error('offline');
      return 'ok';
    }, signal, 2, 0, cache.recordRetry));
    expect(await Promise.all([read(), read()])).toEqual(['ok', 'ok']);
    expect(cache.getReadStats()).toMatchObject({ active: 0, joined: 1, retries: 1, started: 2 });
  });

  it('registers the request before invoking a fetcher which synchronously observes the same key', async () => {
    const cache = new QueryCache({ gcEnabled: false });
    const skip = vi.fn(async () => 'duplicate');
    let nested!: Promise<string>;
    const outer = cache.getOrCreateFetch(['item'], async () => {
      nested = cache.getOrCreateFetch(['item'], skip);
      return 'once';
    });
    expect(nested).toBe(outer);
    await expect(nested).resolves.toBe('once');
    expect(skip).not.toHaveBeenCalled();
  });

  it.each([0, -1, NaN, 0.5, Infinity])('rejects invalid concurrency %s', maxConcurrent => {
    expect(() => new QueryCache({ maxConcurrent })).toThrow(RangeError);
  });
  it.each([-1, NaN, 0.5, Infinity])('rejects invalid queue limit %s', maxQueued => {
    expect(() => new QueryCache({ maxQueued })).toThrow(RangeError);
  });
});
