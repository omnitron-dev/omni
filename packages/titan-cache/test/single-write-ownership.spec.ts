import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryL2Adapter, MultiTierCache } from '../src/multi-tier-cache.js';

afterEach(() => vi.useRealTimers());

describe.each(['through', 'back'] as const)('%s single write ownership', writeStrategy => {
  it.each(['lru', 'lfu'] as const)('revokes %s single and loader writes while gzip is pending', async type => {
    const cache = new MultiTierCache<string>({
      writeStrategy, trackL2Tags: true, l1: { type, compressionAlgorithm: 'gzip', compressionThreshold: 100 },
    });
    try {
      const old = 'A'.repeat(8192);
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<string>();
      const load = cache.getOrSet('load', () => { entered.resolve(); return gate.promise; }, { tags: ['old'] });
      await entered.promise;
      gate.resolve(old);
      await Promise.resolve();
      const pending = ['single', 'batch', 'removed', 'cleared', 'tagged', 'unrelated']
        .map(key => cache.set(key, old, { tags: [key] }));
      await Promise.all([
        cache.set('load', 'B'),
        cache.set('single', 'B'),
        cache.setMany(new Map([['batch', 'B']])),
        cache.delete('removed'),
        cache.clear(/^cleared$/),
        cache.invalidateByTags(['tagged']),
      ]);
      expect(await load).toBe(old);
      await Promise.all(pending);
      await cache.sync();
      for (const tier of [cache.getL1(), cache.getL2()]) {
        for (const key of ['single', 'load', 'batch']) expect((await tier.get(key))?.slice(0, 1)).toBe('B');
        for (const key of ['removed', 'cleared', 'tagged']) expect((await tier.get(key))?.length).toBeUndefined();
        expect(await tier.get('unrelated')).toBe(old);
      }
      expect(cache.getL2TagStats()).toMatchObject({ pairs: 1, reserved: 0 });
    } finally {
      await cache.dispose();
    }
  });

  it('protects the gap before an uncompressed single has published its tags', async () => {
    const cache = new MultiTierCache<string>({ trackL2Tags: true, writeStrategy });
    try {
      const first = cache.set('tagged', 'A', { tags: ['old'] });
      await cache.invalidateByTags(['old']);
      await first;
      await cache.sync();
      expect(await cache.get('tagged')).toBeUndefined();
      expect(cache.getL2TagStats()).toMatchObject({ pairs: 0, reserved: 0 });
    } finally {
      await cache.dispose();
    }
  });

  it('does not let an older serialization reclaim the same key', async () => {
    let replacement: Promise<void> | undefined;
    const cache: MultiTierCache<string> = new MultiTierCache<string>({
      writeStrategy,
      l2: { serializer: {
        serialize(value) {
          if (value === 'A') replacement = cache.set('key', 'B');
          return Buffer.from(JSON.stringify(value));
        },
        deserialize(bytes) { return JSON.parse(Buffer.from(bytes).toString()); },
      } },
    });
    try {
      await cache.set('key', 'A');
      await cache.sync();
      await replacement;
      await cache.sync();
      expect(await cache.getL1().get('key')).toBe('B');
      expect(await cache.getL2().get('key')).toBe('B');
    } finally {
      await cache.dispose();
    }
  });
});

describe('write-back deadlines', () => {
  it.each([750, 1200])('preserves remaining lifetime across a %i ms hook delay', async elapsed => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 2) });
    const store = new MemoryL2Adapter();
    const start = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const cache = new MultiTierCache<string>({
      l2: { client: store }, writeStrategy: 'back', trackL2Tags: true,
      onWriteBackFlush: async () => { start.resolve(); await release.promise; },
    });
    try {
      await cache.getL2().set('single', 'prior');
      await cache.set('single', 'A', { ttl: 1, tags: ['old'] });
      await cache.setMany(new Map([['batch', 'A']]), { ttl: 1 });
      await cache.set('permanent', 'keep', { ttl: 0 });
      const deadline = Date.now() + 1000;
      const flushing = cache.sync();
      await start.promise;
      vi.advanceTimersByTime(elapsed);
      if (elapsed > 1000) {
        expect(await cache.get('single')).toBeUndefined();
        expect(await cache.has('single')).toBe(false);
        expect(await cache.getEntry('single')).toBeUndefined();
        expect(await cache.getMany(['single'])).toEqual(new Map([['single', undefined]]));
      }
      release.resolve();
      await flushing;
      for (const key of ['single', 'batch']) expect(store.expiresAt(key)).toBe(elapsed < 1000 ? deadline : -1);
      vi.advanceTimersByTime(1000);
      expect(await cache.get('single')).toBeUndefined();
      expect(await cache.get('batch')).toBeUndefined();
      expect(store.expiresAt('permanent')).toBe(0);
      expect(await cache.getL2().get('permanent')).toBe('keep');
      expect(cache.getWriteBackBufferSize()).toBe(0);
    } finally {
      release.resolve();
      await cache.dispose();
    }
  });

  it('separates equal TTLs written at different times and respects the deadline inside a delayed adapter', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 2) });
    const store = new MemoryL2Adapter();
    const cache = new MultiTierCache<string>({ writeStrategy: 'back', l2: { client: store } });
    const write = store.mset.bind(store);
    const send = vi.spyOn(store, 'mset').mockImplementationOnce(async (...args) => {
      vi.advanceTimersByTime(600);
      await write(...args);
    });
    try {
      await cache.set('first', 'A', { ttl: 1 });
      vi.advanceTimersByTime(500);
      await cache.set('second', 'B', { ttl: 1 });
      const deadline = Date.now() + 1000;
      await cache.sync();
      expect(send.mock.calls.map(([, ttl]) => ttl)).toEqual([0.5, 0.4]);
      expect(await cache.getL2().get('first')).toBeUndefined();
      expect(store.expiresAt('second')).toBe(deadline);
    } finally {
      await cache.dispose();
    }
  });

  it('keeps the original deadline on retry and removes the previous shared value', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 2) });
    const store = new MemoryL2Adapter();
    const cache = new MultiTierCache<string>({ writeStrategy: 'back', l2: { client: store }, trackL2Tags: true });
    try {
      await cache.getL2().set('k', 'previous');
      await cache.set('k', 'A', { ttl: 1, tags: ['old'] });
      vi.spyOn(store, 'mset').mockRejectedValueOnce(Error('failed'));
      await expect(cache.sync()).rejects.toThrow('failed');
      vi.advanceTimersByTime(1001);
      vi.spyOn(store, 'delete').mockRejectedValueOnce(Error('unavailable'));
      await expect(cache.sync()).rejects.toThrow('unavailable');
      expect(cache.getWriteBackBufferSize()).toBe(1);
      await cache.sync();
      expect(await cache.get('k')).toBeUndefined();
      expect(cache.getWriteBackBufferSize()).toBe(0);
      expect(cache.getL2TagStats()).toMatchObject({ pairs: 0, reserved: 0 });
    } finally {
      await cache.dispose();
    }
  });
});
