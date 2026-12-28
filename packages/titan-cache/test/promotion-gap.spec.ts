import { describe, it, expect, vi } from 'vitest';
import { MemoryL2Adapter, MultiTierCache } from '../src/index.js';

describe.each(['get', 'getMany', 'getOrSet'] as const)('%s during mutation', (method) => {
  it.each(['delete', 'tag', 'clear', 'glob', 'regexp', 'set', 'setMany', 'set-hit', 'disabled-delete'])(
    '%s',
    async (action) => {
      const key = 'role:1';
      const isWrite = action.startsWith('set');
      const store = new MemoryL2Adapter();
      const cache = new MultiTierCache<string>({
        l1: { maxSize: 1 },
        l2: { client: store, prefix: 'scope:' },
        trackL2Tags: true,
        autoPromote: action !== 'disabled-delete',
      });
      const ready = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const beforeCommit = async () => {
        ready.resolve();
        await resume.promise;
      };
      try {
        await cache.set(key, 'old', { tags: ['editor'] });
        const del = store.delete.bind(store),
          clear = store.flush.bind(store);
        const set = store.set.bind(store),
          batch = store.mset.bind(store);
        vi.spyOn(store, 'delete').mockImplementationOnce(async (k) => {
          await beforeCommit();
          return del(k);
        });
        vi.spyOn(store, 'flush').mockImplementationOnce(async (p) => {
          await beforeCommit();
          await clear(p);
        });
        if (action === 'setMany') {
          vi.spyOn(store, 'mset').mockImplementationOnce(async (...args) => {
            await beforeCommit();
            await batch(...args);
          });
        } else {
          vi.spyOn(store, 'set').mockImplementationOnce(async (...args) => {
            await beforeCommit();
            await set(...args);
          });
        }
        const mutate = () => {
          switch (action) {
            case 'delete':
            case 'disabled-delete':
              return cache.delete(key);
            case 'tag':
              return cache.invalidateByTags(['editor']);
            case 'clear':
              return cache.clear();
            case 'glob':
              return cache.clear('role:*');
            case 'regexp':
              return cache.clear(/^role:/);
            case 'set':
            case 'set-hit':
              return cache.set(key, 'new');
            case 'setMany':
              return cache.setMany(new Map([[key, 'new']]));
            default:
              throw new Error('unexpected action');
          }
        };
        const pending = mutate();
        await ready.promise;
        if (isWrite && action !== 'set-hit') await cache.set('other', 'unrelated', { skipL2: true });
        const before = (await cache.getL1().get(key)) ?? null;
        expect(before).toBe(action === 'set-hit' ? 'new' : null);
        expect(await cache.getL2().get(key)).toBe('old');
        const factory = vi.fn(() => 'unexpected');
        const values = [];
        for (let i = 0; i < (method === 'getMany' ? 1 : 3); i++) {
          values.push(
            method === 'get'
              ? await cache.get(key)
              : method === 'getMany'
                ? (await cache.getMany([key])).get(key)
                : await cache.getOrSet(key, factory)
          );
        }
        expect(factory).not.toHaveBeenCalled();
        expect(values.every((v) => v === (action === 'set-hit' ? 'new' : 'old'))).toBe(true);
        expect((await cache.getL1().get(key)) ?? null).toBe(before);
        resume.resolve();
        await pending;
        const l2 = (await cache.getL2().get(key)) ?? null;
        const next = (await cache.get(key)) ?? null;
        const expected = isWrite ? 'new' : null;
        expect(l2).toBe(expected);
        expect(next).toBe(expected);
      } finally {
        resume.resolve();
        vi.restoreAllMocks();
        await cache.dispose();
      }
    }
  );
});

describe('active L2 mutation boundaries', () => {
  function fixture() {
    const store = new MemoryL2Adapter();
    const cache = new MultiTierCache<string>({
      l2: { client: store },
      promotionThreshold: 1,
      trackL2Tags: true,
    });
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const remove = store.delete.bind(store);
    vi.spyOn(store, 'delete').mockImplementationOnce(async (key) => {
      ready.resolve();
      await resume.promise;
      return remove(key);
    });
    return { cache, store, ready, resume };
  }

  it.each(['before', 'after'])('isolates a factory finishing %s ACK', async (when) => {
    const { cache, ready, resume } = fixture();
    const loading = Promise.withResolvers<void>();
    const result = Promise.withResolvers<string>();
    try {
      const mutation = cache.delete('user');
      await ready.promise;
      const early = cache.getOrSet('user', () => {
        loading.resolve();
        return result.promise;
      });
      await loading.promise;
      if (when === 'before') {
        result.resolve('old');
        expect(await early).toBe('old');
        expect(await cache.getL1().get('user')).toBeUndefined();
        expect(await cache.getL2().get('user')).toBeUndefined();
      }
      resume.resolve();
      await mutation;
      const late = cache.getOrSet('user', () => 'new');
      await new Promise<void>((resolve) => setImmediate(resolve));
      result.resolve('old');
      expect(await early).toBe('old');
      expect(await late).toBe('new');
      expect(await cache.getL1().get('user')).toBe('new');
      expect(await cache.getL2().get('user')).toBe('new');
    } finally {
      resume.resolve();
      result.resolve('old');
      vi.restoreAllMocks();
      await cache.dispose();
    }
  });

  it('keeps other promotions available while two changes to one key overlap', async () => {
    const { cache, ready, resume } = fixture();
    try {
      const pending = cache.delete('key');
      await ready.promise;
      await cache.set('key', 'intermediate');
      await cache.getL1().delete('key');
      await cache.getL2().set('other', 'safe');
      const results = await cache.getMany(['key', 'other']);
      expect(results.get('key')).toBe('intermediate');
      expect(await cache.getL1().get('key')).toBeUndefined();
      expect(await cache.getL1().get('other')).toBe('safe');
      resume.resolve();
      await pending;
      expect(await cache.get('key')).toBeUndefined();
      await cache.getL2().set('key', 'fresh');
      await cache.get('key');
      expect(await cache.getL1().get('key')).toBe('fresh');
    } finally {
      resume.resolve();
      vi.restoreAllMocks();
      await cache.dispose();
    }
  });

  it('releases the key on a failed L2 delete under existing best-effort semantics', async () => {
    const { cache, ready, resume } = fixture();
    try {
      await cache.set('key', 'old');
      const pending = cache.delete('key');
      await ready.promise;
      resume.reject(new Error('offline'));
      await pending;
      expect(await cache.get('key')).toBe('old');
      expect(await cache.getL1().get('key')).toBe('old');
    } finally {
      resume.resolve();
      vi.restoreAllMocks();
      await cache.dispose();
    }
  });

  it('drops a locally promoted untagged value before deleting the indexed L2 row', async () => {
    const { cache, ready, resume } = fixture();
    try {
      await cache.set('key', 'old', { tags: ['group'] });
      await cache.getL1().delete('key');
      await cache.get('key');
      expect(await cache.getL1().get('key')).toBe('old');
      const pending = cache.invalidateByTags(['group']);
      await ready.promise;
      expect(await cache.getL1().get('key')).toBeUndefined();
      expect(await cache.get('key')).toBe('old');
      resume.resolve();
      expect(await pending).toBe(2);
      expect(await cache.get('key')).toBeUndefined();
    } finally {
      resume.resolve();
      vi.restoreAllMocks();
      await cache.dispose();
    }
  });

  it('keeps unrelated keys available and promotable during a pattern clear', async () => {
    const { cache, store, ready, resume } = fixture();
    try {
      const flush = store.flush.bind(store);
      vi.spyOn(store, 'flush').mockImplementationOnce(async (pattern) => {
        ready.resolve();
        await resume.promise;
        await flush(pattern);
      });
      await cache.getL2().set('other', 'safe');
      await cache.getL2().set('user:1', 'old');
      const pending = cache.clear('user:*');
      await ready.promise;
      expect(await cache.get('user:1')).toBe('old');
      expect(await cache.get('other')).toBe('safe');
      expect(await cache.getL1().get('user:1')).toBeUndefined();
      expect(await cache.getL1().get('other')).toBe('safe');
      resume.resolve();
      await pending;
      expect(await cache.get('user:1')).toBeUndefined();
    } finally {
      resume.resolve();
      vi.restoreAllMocks();
      await cache.dispose();
    }
  });

  it('preserves unrelated queued writes, their tags and writes made during a clear', async () => {
    const store = new MemoryL2Adapter();
    const cache = new MultiTierCache<string>({
      l2: { client: store },
      writeStrategy: 'back',
      syncInterval: 0,
      trackL2Tags: true,
    });
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    try {
      const flush = store.flush.bind(store);
      vi.spyOn(store, 'flush').mockImplementationOnce(async (pattern) => {
        ready.resolve();
        await resume.promise;
        await flush(pattern);
      });
      await cache.set('other', 'safe', { tags: ['team'] });
      await cache.set('user:1', 'old');
      await cache.set('user:2', 'old');
      const pending = cache.clear('user:*');
      await ready.promise;
      await cache.set('user:2', 'new');
      resume.resolve();
      await pending;
      await cache.sync();
      expect(await cache.getL2().get('user:1')).toBeUndefined();
      expect(await cache.getL2().get('user:2')).toBe('new');
      expect(await cache.getL2().get('other')).toBe('safe');
      await cache.invalidateByTags(['team']);
      expect(await cache.get('other')).toBeUndefined();
    } finally {
      resume.resolve();
      vi.restoreAllMocks();
      await cache.dispose();
    }
  });

  it('never promotes a preceding L2 value while a newer buffered write awaits ACK', async () => {
    const cache = new MultiTierCache<string>({ writeStrategy: 'back', syncInterval: 0, promotionThreshold: 1 });
    try {
      await cache.getL2().set('user', 'old');
      await cache.set('user', 'new');
      await cache.getL1().delete('user');
      await cache.get('user');
      expect(await cache.getL1().get('user')).toBeUndefined();
      await cache.sync();
      expect(await cache.get('user')).toBe('new');
      expect(await cache.getL1().get('user')).toBe('new');
    } finally {
      await cache.dispose();
    }
  });
});
