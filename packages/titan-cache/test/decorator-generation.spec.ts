import { describe, expect, it, vi } from 'vitest';
import { Cacheable, CacheInvalidate, CachePut, CacheService } from '../src/index.js';

function scenario() {
  const start = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const service = new CacheService();
  class Reader {
    cacheService = service;
    value = 'A';
    loads = 0;

    @Cacheable({ keyGenerator: () => 'k', tags: ['posts'] })
    async read() {
      this.loads++;
      const snapshot = this.value;
      start.resolve();
      await release.promise;
      return snapshot;
    }

    @Cacheable({ keyGenerator: () => 'k', tags: () => ['posts'] })
    async other() {
      return this.value;
    }
  }

  class Writer {
    cacheService = service;
    @CachePut({ key: 'k', ttl: 5 }) async put() { return 'B'; }
    @CachePut({ key: 'unrelated' }) async other() { return 'other'; }
    @CacheInvalidate({ keyGenerator: () => ['k'] }) async remove() {}
    @CacheInvalidate({ keyPattern: '^k$' }) async pattern() {}
    @CacheInvalidate({ tags: ['posts'] }) async tags() {}
    @CacheInvalidate({ allEntries: true }) async clear() {}
  }
  return { service, cache: service.getCache(), reader: new Reader(), writer: new Writer(), start, release };
}

describe('decorated cache generations', () => {
  it('tracks both methods independently and leaves a newer flight installed after an old completion', async () => {
    const started = Promise.withResolvers<void>();
    const old = Promise.withResolvers<void>();
    const next = Promise.withResolvers<void>();
    const current = Promise.withResolvers<void>();
    const service = new CacheService();
    class Shared {
      cacheService = service;
      count = 0;
      @Cacheable({ keyGenerator: () => 'k', tags: () => ['posts'] })
      async one() {
        if (++this.count === 1) {
          started.resolve();
          await old.promise;
          return 'old';
        }
        current.resolve();
        await next.promise;
        return 'current';
      }
      @Cacheable({ keyGenerator: () => 'k', tags: ['posts'] })
      async two() { await old.promise; return 'old-2'; }
      @CacheInvalidate({ tags: ['posts'] }) async refresh() {}
    }
    const shared = new Shared();
    try {
      const previous = [shared.one(), shared.two()];
      await started.promise;
      await shared.refresh();
      const first = shared.one();
      await current.promise;
      old.resolve();
      expect(await Promise.all(previous)).toEqual(['old', 'old-2']);
      expect(await service.getCache().get('k')).toBeUndefined();
      const second = shared.one();
      await new Promise<void>(resolve => setImmediate(resolve));
      next.resolve();
      expect(await Promise.all([first, second])).toEqual(['current', 'current']);
      expect(shared.count).toBe(2);
    } finally {
      old.resolve();
      next.resolve();
      await service.dispose();
    }
  });

  it.each(['put', 'remove', 'pattern', 'tags', 'clear'] as const)(
    'keeps the old snapshot private to existing callers after %s',
    async action => {
      const { service, reader, writer, start, release } = scenario();
      try {
        const old = reader.read();
        await start.promise;
        reader.value = 'B';
        await writer[action]();
        const next = reader.read();
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(reader.loads).toBe(action === 'put' ? 1 : 2);
        release.resolve();
        expect(await old).toBe('A');
        expect(await next).toBe('B');
        expect(await reader.read()).toBe('B');
      } finally {
        release.resolve();
        await service.dispose();
      }
    }
  );

  it.each(['put', 'remove', 'tags'] as const)('orders a dispatched cache.set before %s without blocking other keys', async action => {
    const { service, cache, reader, writer } = scenario();
    const write = cache.set.bind(cache);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(cache, 'set').mockImplementationOnce(async (...args) => {
      started.resolve();
      await release.promise;
      return write(...args);
    });
    try {
      const old = reader.other();
      await started.promise;
      const update = writer[action]();
      if (action !== 'tags') expect(await writer.other()).toBe('other');
      release.resolve();
      await Promise.all([old, update]);
      expect(await cache.get('k')).toBe(action === 'put' ? 'B' : undefined);
      if (action === 'put') {
        const entry = await cache.getEntry('k');
        expect(entry!.meta.expiresAt - entry!.meta.createdAt).toBe(5_000);
      }
    } finally {
      release.resolve();
      await service.dispose();
    }
  });

  it('does not let a failed publication poison a pending replacement', async () => {
    const { service, cache, reader, writer } = scenario();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    vi.spyOn(cache, 'set').mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      throw new Error('old write failed');
    });
    try {
      const previous = reader.other();
      await started.promise;
      const update = writer.put();
      release.resolve();
      await expect(previous).rejects.toThrow('old write failed');
      await update;
      expect(await reader.read()).toBe('B');
    } finally {
      release.resolve();
      await service.dispose();
    }
  });
});
