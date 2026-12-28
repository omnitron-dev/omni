import { describe, expect, it, vi } from 'vitest';
import { MemoryL2Adapter, MultiTierCache } from '../src/index.js';
import * as utils from '../src/cache.utils.js';

// Public reads verify the observable result. Inspect only token lifetime directly.
function promotions(cache: MultiTierCache<string>) {
  return (cache as unknown as { promotions?: Map<string, unknown> }).promotions;
}

it('allocates no promotion registry for L1 hits', async () => {
  const cache = new MultiTierCache<string>();
  try {
    await cache.set('hot', 'value');
    expect(await cache.get('hot')).toBe('value');
    expect((await cache.getMany(['hot'])).get('hot')).toBe('value');
    expect(promotions(cache)).toBeUndefined();
  } finally {
    await cache.dispose();
  }
});

describe.each(['lru', 'lfu'] as const)('%s compression', (type) => {
  it.each(['get', 'getMany'] as const)(
    'revokes a %s promotion during compression without retaining other keys',
    async (method) => {
      const cache = new MultiTierCache<string>({
        l1: { type, compressionAlgorithm: 'gzip', compressionThreshold: 100 },
        promotionThreshold: 1,
      });
      const ready = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const compress = utils.compressValue;
      const old = 'old'.repeat(1024);
      const fast = Array.from({ length: 64 }, (_, i) => 'fast-' + i);
      try {
        await cache.getL2().set('slow', old);
        await cache.getL2().setMany(new Map(fast.map((key) => [key, 'safe'])));
        const sets = vi.spyOn(cache.getL1(), 'set');
        vi.spyOn(utils, 'compressValue').mockImplementationOnce(async (...args) => {
          const compressed = await compress(...args);
          ready.resolve();
          await resume.promise;
          return compressed;
        });
        const read =
          method === 'get' ? cache.get('slow') : cache.getMany(['slow', ...fast]).then((batch) => batch.get('slow'));
        await ready.promise;
        const writing = sets.mock.results[0]?.value;
        expect(Array.from(promotions(cache)!.keys())).toEqual(['slow']);
        if (method === 'getMany') {
          expect(await read).toBe(old);
          expect(await cache.getL1().get(fast[0]!)).toBe('safe');
          await cache.delete('slow');
        } else {
          await cache.set('slow', 'new');
        }
        resume.resolve();
        await writing;
        expect(await read).toBe(old);
        expect(await cache.get('slow')).toBe(method === 'get' ? 'new' : undefined);
        expect(promotions(cache)?.size).toBe(0);
      } finally {
        resume.resolve();
        vi.restoreAllMocks();
        await cache.dispose();
      }
    }
  );
});

class BusStore extends MemoryL2Adapter {
  readonly listeners = new Set<(msg: string) => void>();
  async publishInvalidation(msg: string) {
    for (const listener of this.listeners) listener(msg);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  async subscribeInvalidation(listener: (msg: string) => void) {
    this.listeners.add(listener);
    return async () => {
      this.listeners.delete(listener);
    };
  }
}

describe.each(['get', 'getMany'] as const)('%s', (method) => {
  it.each([
    'control',
    'disabled-delete',
    'set',
    'setMany',
    'delete',
    'clear',
    'tag',
    'remote-delete',
    'remote-tag',
    'remote-clear',
  ])('delayed L2 snapshot across %s', async (mutation) => {
    const store = new BusStore();
    const enabled = mutation !== 'disabled-delete';
    const make = () =>
      new MultiTierCache<string>({
        name: 'sample',
        l2: { client: store, prefix: 'test:' },
        trackL2Tags: true,
        broadcastInvalidations: true,
        autoPromote: enabled,
      });
    const owner = make();
    const reader = mutation.startsWith('remote-') ? make() : owner;
    const ready = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    try {
      await owner.set('key', 'old', { tags: ['role'] });
      await owner.set('other', 'safe');
      // Force a cold L1 without removing the owner's L2 tag mapping.
      await reader.getL1().clear();
      expect(await reader.getL1().has('key')).toBe(false);
      expect(await reader.getL2().get('key')).toBe('old');
      const count = method === 'get' ? 3 : 1; // real default promotionThreshold
      let snapshots = 0;
      async function pause<T>(call: Promise<T>) {
        const snapshot = await call;
        if (++snapshots === count) ready.resolve();
        await go.promise;
        return snapshot;
      }
      const get = store.get.bind(store);
      const mget = store.mget.bind(store);
      if (method === 'get') {
        const calls = vi.spyOn(store, 'get');
        for (let i = 0; i < count; i++) calls.mockImplementationOnce((key) => pause(get(key)));
      } else vi.spyOn(store, 'mget').mockImplementationOnce((keys) => pause(mget(keys)));

      const pending = Promise.all(
        Array.from({ length: count }, () =>
          method === 'get' ? reader.get('key') : reader.getMany(['key', 'other']).then((batch) => batch.get('key'))
        )
      );
      await ready.promise;
      switch (mutation) {
        case 'control':
          break;
        case 'set':
          await owner.set('key', 'new');
          break;
        case 'setMany':
          await owner.setMany(new Map([['key', 'new']]));
          break;
        case 'delete':
        case 'disabled-delete':
        case 'remote-delete':
          await owner.delete('key');
          break;
        case 'clear':
        case 'remote-clear':
          await owner.clear();
          break;
        case 'tag':
        case 'remote-tag':
          await owner.invalidateByTags(['role']);
          break;
        default:
          throw new Error('Unexpected mutation');
      }
      const expected = mutation === 'control' ? 'old' : ['set', 'setMany'].includes(mutation) ? 'new' : null;
      const beforeRelease = (await reader.getL1().get('key')) ?? null;
      expect(beforeRelease).toBe(expected === 'new' ? 'new' : null);
      expect((await reader.getL2().get('key')) ?? null).toBe(expected);
      go.resolve();
      const returned = await pending;
      expect(returned).toEqual(Array(count).fill('old'));
      const l1 = (await reader.getL1().get('key')) ?? null;
      const l2 = (await reader.getL2().get('key')) ?? null;
      const next = (await reader.get('key')) ?? null;
      const unrelated = (await reader.getL1().get('other')) ?? null;
      expect(l2).toBe(expected);
      expect(l1).toBe(expected);
      expect(next).toBe(expected);
      if (method === 'getMany') expect(unrelated).toBe(enabled && !mutation.endsWith('clear') ? 'safe' : null);
      expect(promotions(reader)?.size ?? 0).toBe(0);
    } finally {
      go.resolve();
      vi.restoreAllMocks();
      if (owner !== reader) await reader.dispose();
      await owner.dispose();
    }
  });
});

it('does not let a revoked reader release a later promotion for the same key', async () => {
  const store = new MemoryL2Adapter();
  const cache = new MultiTierCache<string>({ l2: { client: store }, promotionThreshold: 1 });
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const reentered = Promise.withResolvers<void>();
  const get = store.get.bind(store);
  vi.spyOn(store, 'get')
    .mockImplementationOnce(async (key) => {
      const value = await get(key);
      entered.resolve();
      await first.promise;
      return value;
    })
    .mockImplementationOnce(async (key) => {
      const value = await get(key);
      reentered.resolve();
      await second.promise;
      return value;
    });
  try {
    await cache.getL2().set('key', 'old');
    const stale = cache.get('key');
    await entered.promise;
    await cache.delete('key');
    await cache.getL2().set('key', 'new');
    const recent = cache.get('key');
    await reentered.promise;
    first.resolve();
    expect(await stale).toBe('old');
    expect(promotions(cache)?.size).toBe(1);
    await cache.delete('key');
    second.resolve();
    expect(await recent).toBe('new');
    expect(await cache.getL1().get('key')).toBeUndefined();
    expect(promotions(cache)?.size).toBe(0);
  } finally {
    first.resolve();
    second.resolve();
    vi.restoreAllMocks();
    await cache.dispose();
  }
});

it('releases tokens on L2 errors and duplicate batch misses', async () => {
  const store = new MemoryL2Adapter();
  const cache = new MultiTierCache<string>({ l2: { client: store } });
  try {
    vi.spyOn(store, 'get').mockRejectedValueOnce(new Error('get failed'));
    vi.spyOn(store, 'mget').mockRejectedValueOnce(new Error('mget failed'));
    expect(await cache.get('key')).toBeUndefined();
    expect(promotions(cache)?.size).toBe(0);
    await cache.getMany(['a', 'a', 'b']);
    expect(promotions(cache)?.size).toBe(0);
    await cache.getMany(['a', 'a', 'b']);
    expect(promotions(cache)?.size).toBe(0);
  } finally {
    vi.restoreAllMocks();
    await cache.dispose();
  }
});
