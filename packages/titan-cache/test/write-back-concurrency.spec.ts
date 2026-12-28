import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryL2Adapter, MultiTierCache } from '../src/index.js';

function pauseFirstBatch() {
  const store = new MemoryL2Adapter();
  const mset = store.mset.bind(store);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const writes = vi.spyOn(store, 'mset').mockImplementationOnce(async (entries, ttl) => {
    started.resolve();
    await release.promise;
    await mset(entries, ttl);
  });
  return { store, writes, started: started.promise, release };
}

describe('MultiTierCache write-back ordering', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('retains replacements and new keys while an earlier mset is pending', async () => {
    vi.useFakeTimers(); // Both replacement writes have the same absolute deadline.
    const { store, writes, started, release } = pauseFirstBatch();
    const cache = new MultiTierCache<string>({ writeStrategy: 'back', l2: { client: store } });
    try {
      await cache.set('a', 'old');
      const flushing = cache.sync();
      await started;
      await cache.set('a', 'new', { ttl: 60 });
      await cache.setMany(new Map([['b', 'another']]), { ttl: 60 });
      release.resolve();
      await flushing;
      expect(cache.getWriteBackBufferSize()).toBe(2);
      await cache.sync();
      expect(writes).toHaveBeenCalledTimes(2);
      expect(await cache.getL2().get('a')).toBe('new');
      expect(await cache.getL2().get('b')).toBe('another');
      expect(cache.getWriteBackBufferSize()).toBe(0);
    } finally {
      release.resolve();
      await cache.dispose();
    }
  });

  it.each(['sync', 'dispose'] as const)(
    'serializes %s behind a periodic flush and includes intervening writes',
    async (action) => {
      vi.useFakeTimers();
      const { store, writes, started, release } = pauseFirstBatch();
      const close = vi.fn();
      const cache = new MultiTierCache<string>({
        writeStrategy: 'back',
        syncInterval: 10,
        l2: { client: Object.assign(store, { dispose: close }) },
      });
      try {
        await cache.set('a', 'old');
        await vi.advanceTimersByTimeAsync(10);
        await started;
        await cache.setMany(
          new Map([
            ['a', 'new'],
            ['b', 'another'],
          ])
        );
        await vi.advanceTimersByTimeAsync(1_000);
        const finished = vi.fn();
        const wait = cache[action]().then(finished);
        await vi.advanceTimersByTimeAsync(1);
        const blocked = {
          writes: writes.mock.calls.length,
          done: finished.mock.calls.length,
          closed: close.mock.calls.length,
        };
        release.resolve();
        await wait;
        expect(blocked).toEqual({ writes: 1, done: 0, closed: 0 });
        expect(writes).toHaveBeenCalledTimes(2);
        expect(close).toHaveBeenCalledTimes(action === 'dispose' ? 1 : 0);
        expect(await cache.getL2().get('a')).toBe('new');
        expect(await cache.getL2().get('b')).toBe('another');
        expect(cache.getWriteBackBufferSize()).toBe(0);
      } finally {
        release.resolve();
        await cache.dispose();
      }
    }
  );

  it.each(['sync', 'dispose'] as const)('includes writes still staging in L1 before %s', async (action) => {
    vi.useFakeTimers();
    const cache = new MultiTierCache<string>({ writeStrategy: 'back' });
    const l1 = cache.getL1();
    const set = l1.set.bind(l1);
    const release = Promise.withResolvers<void>();
    vi.spyOn(l1, 'set').mockImplementation(async (...args) => {
      await release.promise;
      return set(...args);
    });
    const writes = [cache.set('a', 'first'), cache.setMany(new Map([['b', 'second']]))];
    const finished = vi.fn();
    const barrier = cache[action]().then(finished);
    await vi.advanceTimersByTimeAsync(1);
    const done = finished.mock.calls.length;
    release.resolve();
    await Promise.all([...writes, barrier]);
    try {
      expect(done).toBe(0);
      expect(await cache.getL2().get('a')).toBe('first');
      expect(await cache.getL2().get('b')).toBe('second');
      expect(cache.getWriteBackBufferSize()).toBe(0);
    } finally {
      await cache.dispose();
    }
  });

  it('uses the same snapshot for the durability hook and L2, even across multiple TTL groups', async () => {
    vi.useFakeTimers(); // Assert exact seconds without spending real time in the hook.
    const store = new MemoryL2Adapter();
    const writes = vi.spyOn(store, 'mset');
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const hook = vi.fn().mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
    });
    const cache = new MultiTierCache<string>({ writeStrategy: 'back', l2: { client: store }, onWriteBackFlush: hook });
    try {
      await cache.set('a', 'first', { ttl: 20 });
      const flush = cache.sync();
      await started.promise;
      await cache.setMany(new Map([['a', 'second']]), { ttl: 30 });
      await cache.set('b', 'other', { ttl: 40 });
      release.resolve();
      await flush;
      expect(hook.mock.calls[0]?.[0]).toEqual(new Map([['a', 'first']]));
      expect(await cache.getL2().get('a')).toBe('first');
      expect(await cache.getL2().get('b')).toBeUndefined();
      await cache.sync();
      expect(hook.mock.calls[1]?.[0]).toEqual(
        new Map([
          ['a', 'second'],
          ['b', 'other'],
        ])
      );
      expect(writes.mock.calls.map(([, ttl]) => ttl)).toEqual([20, 30, 40]);
    } finally {
      release.resolve();
      await cache.dispose();
    }
  });

  it.each(['sync', 'dispose'] as const)(
    'rejects a recursive %s in the hook without blocking other callers',
    async (action) => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const hook = vi.fn();
      const cache = new MultiTierCache<string>({ writeStrategy: 'back', onWriteBackFlush: hook });
      hook.mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        await cache.set('b', 'from-hook');
        await expect(cache[action]()).rejects.toThrow(/own write-back callback/);
      });
      try {
        await cache.set('a', 'first');
        const sending = cache.sync();
        await started.promise;
        await cache.set('a', 'first');
        const external = cache.sync();
        release.resolve();
        await Promise.all([sending, external]);
        expect(hook).toHaveBeenCalledTimes(2);
        expect(hook.mock.calls[1]?.[0]).toEqual(
          new Map([
            ['a', 'first'],
            ['b', 'from-hook'],
          ])
        );
        expect(await cache.getL2().get('b')).toBe('from-hook');
        expect(cache.getWriteBackBufferSize()).toBe(0);
      } finally {
        release.resolve();
        await cache.dispose();
      }
    }
  );

  it.each(['delete', 'tags', 'clear'])('a replacement cannot restore a snapshot invalidated by %s before dispatch', async action => {
    const { store, writes, started, release } = pauseFirstBatch();
    const cache = new MultiTierCache<string>({ writeStrategy: 'back', l2: { client: store }, trackL2Tags: true });
    try {
      await cache.set('a', 'first', { ttl: 60 });
      await cache.set('b', 'old', { ttl: 90, tags: ['old'] });
      const sending = cache.sync();
      await started;
      if (action === 'delete') await cache.delete('b');
      else if (action === 'tags') await cache.invalidateByTags(['old']);
      else await cache.clear(/^b$/);
      await cache.set('b', 'new', { tags: ['new'] });
      release.resolve();
      await sending;
      expect(writes).toHaveBeenCalledTimes(1);
      expect(await cache.getL2().get('b')).toBeUndefined();
      await cache.sync();
      expect(await cache.getL2().get('b')).toBe('new');
      await cache.invalidateByTags(['new']);
      expect(await cache.get('b')).toBeUndefined();
    } finally {
      release.resolve();
      await cache.dispose();
    }
  });

  it('does not send entries removed before a later TTL group is dispatched', async () => {
    const { store, writes, started, release } = pauseFirstBatch();
    const cache = new MultiTierCache<string>({ writeStrategy: 'back', l2: { client: store } });
    try {
      await cache.set('a', 'first', { ttl: 60 });
      await cache.set('b', 'removed', { ttl: 90 });
      const sending = cache.sync();
      await started;
      await cache.delete('b');
      release.resolve();
      await sending;
      expect(writes).toHaveBeenCalledTimes(1);
      expect(await cache.getL2().get('b')).toBeUndefined();
    } finally {
      release.resolve();
      await cache.dispose();
    }
  });

  it.each(['hook', 'mset'])('keeps pending writes after a failed %s and lets the next sync retry', async (point) => {
    const store = new MemoryL2Adapter();
    const hook = vi.fn();
    const error = new Error('flush failed');
    const fail = vi.fn().mockRejectedValueOnce(error);
    if (point === 'mset') vi.spyOn(store, 'mset').mockImplementationOnce(fail);
    else hook.mockImplementationOnce(fail);
    const cache = new MultiTierCache<string>({ writeStrategy: 'back', l2: { client: store }, onWriteBackFlush: hook });
    try {
      await cache.set('a', 'first');
      const results = await Promise.allSettled([cache.sync(), cache.sync()]);
      expect(results).toEqual(Array(2).fill({ status: 'rejected', reason: error }));
      expect(cache.getWriteBackBufferSize()).toBe(1);
      await cache.set('a', 'new');
      await cache.sync();
      expect(hook).toHaveBeenCalledTimes(2);
      expect(await cache.getL2().get('a')).toBe('new');
      expect(cache.getWriteBackBufferSize()).toBe(0);
    } finally {
      await cache.dispose();
    }
  });
});
