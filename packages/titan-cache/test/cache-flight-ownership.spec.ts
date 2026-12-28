import 'reflect-metadata';
import { expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { CacheAdapter, Cacheable, CacheService, MemoryL2Adapter, MultiTierCache, Singleflight } from '../src/index.js';

it('does not join the same decorated key across independent caches', async () => {
  class Reader {
    constructor(readonly cacheService: CacheService, readonly scope: string) {}
    calls = 0;

    @Cacheable()
    async read(id: string) {
      this.calls++;
      return this.scope + id;
    }
  }
  const a = new Reader(new CacheService(), 'a');
  const b = new Reader(new CacheService(), 'b');
  try {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).read('1')));
    expect([a.calls, b.calls]).toEqual([1, 1]);
    expect(results).toEqual(Array.from({ length: 20 }, (_, i) => i % 2 ? 'a1' : 'b1'));
  } finally { await Promise.all([a.cacheService.dispose(), b.cacheService.dispose()]); }
});

it('does not let a cleared flight release the next owner', async () => {
  const flights = new Singleflight<number>();
  const old = Promise.withResolvers<number>(), next = Promise.withResolvers<number>();
  const first = flights.do('key', () => old.promise);
  flights.clear();
  const second = flights.do('key', () => next.promise);
  old.resolve(1);
  expect(await first).toBe(1);
  const extra = vi.fn(async () => 3);
  const third = flights.do('key', extra);
  next.resolve(2);
  expect(await Promise.all([second, third])).toEqual([2, 2]);
  expect(extra).not.toHaveBeenCalled();
  expect(flights.size).toBe(0);
});

it('retries a multi-tier miss after a synchronous factory error', async () => {
  const cache = new MultiTierCache<string>();
  try {
    await expect(cache.getOrSet('key', () => { throw Error('failed'); })).rejects.toThrow('failed');
    expect(await cache.getOrSet('key', () => 'ok')).toBe('ok');
  } finally { await cache.dispose(); }
});

function delayedL2() {
  const store = new MemoryL2Adapter();
  const cache = new MultiTierCache<string>({ l2: { client: store }, promotionThreshold: 1 });
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const get = store.get.bind(store);
  const reads = vi.spyOn(store, 'get').mockImplementation(async key => {
    const snapshot = await get(key);
    started.resolve();
    await release.promise;
    return snapshot;
  });
  return { cache, started: started.promise, release: release.resolve, reads };
}

it('shares the L2 request as well as the factory on 100 concurrent cold reads', async () => {
  const { cache, started, release, reads } = delayedL2();
  const factory = vi.fn(() => 'fresh');
  try {
    const requests = Array.from({ length: 100 }, () => cache.getOrSet('hot', factory));
    await started;
    release();
    expect(await Promise.all(requests)).toEqual(Array(100).fill('fresh'));
    expect({ reads: reads.mock.calls.length, loads: factory.mock.calls.length }).toEqual({ reads: 1, loads: 1 });
  } finally { await cache.dispose(); }
});

it.each(['hit', 'miss'])('does not replace a newer write when an L2 %s arrives late', async result => {
  const { cache, started, release } = delayedL2();
  const factory = vi.fn(() => 'stale factory');
  try {
    if (result === 'hit') await cache.getL2().set('key', 'old');
    const pending = cache.getOrSet('key', factory);
    await started;
    await cache.set('key', 'new');
    release();
    expect(await pending).toBe(result === 'hit' ? 'old' : 'new');
    expect(await cache.getL1().get('key')).toBe('new');
    expect(await cache.getL2().get('key')).toBe('new');
    expect(factory).not.toHaveBeenCalled();
  } finally { await cache.dispose(); }
});

it('does not repopulate either tier when deletion overtakes an L2 miss', async () => {
  const { cache, started, release } = delayedL2();
  try {
    const pending = cache.getOrSet('key', () => 'old');
    await started;
    await cache.delete('key');
    release();
    expect(await pending).toBe('old');
    expect(await cache.getL1().get('key')).toBeUndefined();
    expect(await cache.getL2().get('key')).toBeUndefined();
    expect(await cache.getOrSet('key', () => 'new')).toBe('new');
  } finally { await cache.dispose(); }
});

it('keeps a fast L1 hit separate from an explicit L2 lookup', async () => {
  const { cache, started, release } = delayedL2();
  const factory = vi.fn(() => 'unexpected');
  try {
    await cache.set('key', 'shared');
    await cache.set('key', 'local', { skipL2: true });
    const options = { skipL1: true, ttl: 10 };
    const pending = cache.getOrSet('key', factory, options);
    await started;
    const local = cache.getOrSet('key', factory);
    release();
    expect(await Promise.all([pending, local])).toEqual(['shared', 'local']);
    expect(factory).not.toHaveBeenCalled();
  } finally { await cache.dispose(); }
});

it.each(['set', 'delete', 'pattern'])('fences a late cache-aside fill after %s on another adapter', async mutation => {
  const service = new CacheService();
  const adapter = () => new CacheAdapter(service, { namespace: 'users' }, createNullLogger());
  const reader = adapter(), writer = adapter();
  const started = Promise.withResolvers<void>(), result = Promise.withResolvers<string>();
  try {
    const first = reader.getOrSet('user:1', async () => { started.resolve(); return result.promise; }, 30);
    await started.promise;
    if (mutation === 'set') await writer.set('user:1', 'new');
    if (mutation === 'delete') await writer.del('user:1');
    if (mutation === 'pattern') await writer.invalidatePattern('user:*');
    const later = reader.getOrSet('user:1', async () => 'new', 30);
    result.resolve('old');
    expect(await first).toBe('old');
    expect(await later).toBe('new');
    expect(await reader.get('user:1')).toBe('new');
    expect(reader.getInflightCount()).toBe(0);
  } finally { await service.dispose(); }
});
