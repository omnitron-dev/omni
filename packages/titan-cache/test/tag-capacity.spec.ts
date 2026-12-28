import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryL2Adapter, MultiTierCache } from '../src/multi-tier-cache.js';

const groups = Array.from({ length: 49 }, (_, i) => 'segment:' + i);
const target = { tags: ['tenant:A'] };
const rows = (size: number, prefix: string) =>
  new Map(Array.from({ length: size }, (_, i) => [prefix + i, 'old'] as const));

let cache: MultiTierCache<string>;
async function fill(strategy: 'through' | 'back', free = 0, ttl = 600) {
  const store = new MemoryL2Adapter();
  cache = new MultiTierCache({
    l1: { maxSize: 32 }, l2: { client: store, prefix: 'unit:' }, syncInterval: 50,
    writeStrategy: strategy, trackL2Tags: true, promotionThreshold: 1,
  });
  await cache.setMany(rows(1000, 'B:'), { tags: groups, ttl });
  await cache.setMany(rows(1000 - free, 'A:'), target);
  await cache.sync();
  expect(cache.getL2TagStats()).toEqual({ limit: 50_000, pairs: 50_000 - free, reserved: 0, l1OnlyWrites: 0 });
  return store;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await cache?.dispose();
  vi.useRealTimers();
});

describe.each(['through', 'back'] as const)('%s tag capacity', strategy => {
  it('keeps the largest group invalidatable after a sweep and preserves unrelated L2 entries', async () => {
    vi.useFakeTimers();
    const store = await fill(strategy);
    await cache.getL2().set('A:1000', 'previous');
    await cache.set('A:1000', 'latest', target);
    expect(await cache.demote('A:1000')).toBe(false);
    expect(await cache.get('A:1000')).toBe('latest');
    expect(await cache.getL2().get('A:1000')).toBeUndefined();
    expect(cache.getWriteBackBufferSize()).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(cache.getL2TagStats()).toMatchObject({ pairs: 50_000, reserved: 0, l1OnlyWrites: 1 });
    await cache.invalidateByTags(target.tags);
    expect(await store.keys('unit:A:*')).toHaveLength(0);
    expect(await store.keys('unit:B:*')).toHaveLength(1000);
    expect(cache.getL2TagStats().pairs).toBe(49_000);
    expect(await cache.getOrSet('A:0', () => 'current', target)).toBe('current');
    expect(await cache.get('A:0')).toBe('current');
  });

  it('uses one remaining pair only once, excludes overflow from sync and honours skipL2', async () => {
    vi.useFakeTimers();
    await fill(strategy, 1);
    await cache.getL2().set('skipped', 'shared');
    await cache.setMany(new Map([['skipped', 'local']]), { ...target, skipL2: true });
    await cache.setMany(new Map([['allowed', 'first'], ['overflow', 'second']]), { tags: ['group', 'group'] });
    await cache.sync();
    expect(await cache.getL2().get('skipped')).toBe('shared');
    expect(await cache.getL2().get('allowed')).toBe('first');
    expect(await cache.getL2().get('overflow')).toBeUndefined();
    expect(await cache.get('overflow')).toBe('second');
    expect(cache.getL2TagStats()).toMatchObject({ pairs: 50_000, reserved: 0, l1OnlyWrites: 1 });
    await cache.invalidateByTags(['group']);
    expect(await cache.get('allowed')).toBeUndefined();
    expect(await cache.get('overflow')).toBeUndefined();
  });
});

it('never publishes pending reservations as committed keys and limits concurrent admissions', async () => {
  const store = await fill('through', 1);
  const put = store.set.bind(store);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(store, 'set').mockImplementationOnce(async (...args) => {
    started.resolve();
    await resume.promise;
    await put(...args);
  });
  const removing = vi.spyOn(store, 'delete');
  const pending = cache.set('first', 'new', { tags: ['pending'] });
  try {
    await started.promise;
    expect(cache.getL2TagStats()).toMatchObject({ pairs: 49_999, reserved: 1 });
    await cache.invalidateByTags(['pending']);
    expect(removing).not.toHaveBeenCalled();
    await cache.set('second', 'local', target);
    expect(await cache.getL2().get('second')).toBeUndefined();
  } finally {
    resume.resolve();
    await pending;
  }
  expect(cache.getL2TagStats()).toMatchObject({ pairs: 50_000, reserved: 0 });
  await cache.invalidateByTags(['pending']);
  expect(await cache.get('first')).toBeUndefined();
});

it('does not supersede an older L2 entry or publish any batch member when overflow deletion fails', async () => {
  const store = await fill('through', 1);
  vi.spyOn(store, 'delete').mockRejectedValueOnce(Error('unavailable'));
  await expect(cache.setMany(new Map([['A:0', 'replacement'], ['new', 'other']]), { tags: ['one', 'two'] }))
    .rejects.toThrow('unavailable');
  expect(cache.getL2TagStats()).toMatchObject({ pairs: 49_999, reserved: 0, l1OnlyWrites: 0 });
  expect(await cache.get('new')).toBeUndefined();
  expect(await cache.get('A:0')).toBe('old');
  await cache.invalidateByTags(target.tags);
  expect(await cache.get('A:0')).toBeUndefined();
});

it('refuses a negative delete acknowledgement if the previous shared entry still exists', async () => {
  const store = await fill('through');
  vi.spyOn(store, 'delete').mockResolvedValueOnce(false);
  await expect(cache.set('A:0', 'replacement', { tags: ['x', 'y'] })).rejects.toThrow('could not be removed');
  expect(await cache.get('A:0')).toBe('old');
  expect(cache.getL2TagStats().l1OnlyWrites).toBe(0);
});

it('reclaims an expired key only on adapter confirmation, including after a failed probe', async () => {
  vi.useFakeTimers();
  const store = await fill('through', 0, 1);
  await vi.advanceTimersByTimeAsync(1500);
  const exists = store.exists.bind(store);
  vi.spyOn(store, 'exists').mockImplementationOnce(exists).mockRejectedValueOnce(Error('unavailable'));
  await cache.set('first', 'local', target);
  expect(cache.getL2TagStats().pairs).toBe(50_000);
  await cache.set('second', 'local', target);
  expect(cache.getL2TagStats().pairs).toBe(49_951);
  await cache.set('third', 'shared', target);
  expect(await cache.getL2().get('third')).toBe('shared');
});

it.each(['single', 'batch'])('keeps both possible tags after losing the ACK of a %s write', async mode => {
  const store = new MemoryL2Adapter();
  cache = new MultiTierCache({ l2: { client: store }, trackL2Tags: true });
  await cache.set('key', 'old', target);
  const put = store.set.bind(store);
  vi.spyOn(store, 'set').mockImplementationOnce(async (...args) => {
    await put(...args);
    throw Error('lost response');
  });
  const options = { tags: ['updated'] };
  if (mode === 'single') await cache.set('key', 'new', options);
  else await expect(cache.setMany(new Map([['key', 'new']]), options)).rejects.toThrow('lost response');
  expect(cache.getL2TagStats()).toMatchObject({ pairs: 2, reserved: 0 });
  await cache.invalidateByTags(options.tags);
  expect(await cache.get('key')).toBeUndefined();
  expect(cache.getL2TagStats().pairs).toBe(0);
});

it.each(['tagged', 'untagged', 'untagged-batch'])('keeps the second tag after a delayed %s ACK', async mode => {
  const store = new MemoryL2Adapter();
  cache = new MultiTierCache({ l2: { client: store }, trackL2Tags: true });
  const put = store.set.bind(store);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(store, 'set').mockImplementationOnce(async (...args) => {
    await put(...args);
    started.resolve();
    await resume.promise;
  });
  const first = mode === 'untagged-batch'
    ? cache.setMany(new Map([['key', 'old']]))
    : cache.set('key', 'old', mode === 'tagged' ? target : undefined);
  try {
    await started.promise;
    await cache.set('key', 'new', { tags: ['updated'] });
  } finally {
    resume.resolve();
    await first;
  }
  await cache.invalidateByTags(['updated']);
  expect(await cache.get('key')).toBeUndefined();
});

it('retains tags for retry when the shared deletion was refused', async () => {
  const store = new MemoryL2Adapter();
  cache = new MultiTierCache({ l2: { client: store }, trackL2Tags: true });
  await cache.set('key', 'old', target);
  vi.spyOn(store, 'delete').mockResolvedValueOnce(false);
  await cache.invalidateByTags(target.tags);
  expect(cache.getL2TagStats().pairs).toBe(1);
  await cache.invalidateByTags(target.tags);
  expect(await cache.get('key')).toBeUndefined();
  expect(cache.getL2TagStats().pairs).toBe(0);
});

it('does not release a later queued tag during an earlier multi-key invalidation', async () => {
  const store = new MemoryL2Adapter();
  cache = new MultiTierCache({ l2: { client: store }, writeStrategy: 'back', trackL2Tags: true });
  await cache.setMany(new Map([['a', 'old'], ['b', 'old']]), target);
  await cache.sync();
  const remove = store.delete.bind(store);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(store, 'delete').mockImplementationOnce(async key => {
    started.resolve();
    await resume.promise;
    return remove(key);
  });
  const deleting = cache.invalidateByTags(target.tags);
  try {
    await started.promise;
    await cache.set('b', 'current', { tags: ['current'] });
  } finally {
    resume.resolve();
    await deleting;
  }
  await cache.sync();
  expect(await cache.getL2().get('b')).toBe('current');
  await cache.invalidateByTags(['current']);
  expect(await cache.get('b')).toBeUndefined();
});

describe.each(['through', 'back'] as const)('%s repeated tag sets', strategy => {
  it('keeps other keys indexed when any member changes groups or leaves', async () => {
    const store = new MemoryL2Adapter();
    cache = new MultiTierCache({ l2: { client: store }, trackL2Tags: true, writeStrategy: strategy });
    const labels = ['shared', 'initial'];
    await cache.setMany(rows(5, 'k'), { tags: labels });
    await cache.sync();
    // The caller may reuse the same array with different values.
    labels[1] = 'moved';
    await cache.set('k1', 'second', { tags: labels });
    await cache.setMany(new Map([['k2', 'second'], ['k3', 'second']]), { tags: [...labels] });
    await cache.sync();
    expect(cache.getL2TagStats()).toMatchObject({ pairs: 10, reserved: 0 });
    await cache.delete('k0');
    await cache.invalidateByTags(['initial']);
    expect((await store.keys('*')).sort()).toEqual(['k1', 'k2', 'k3']);
    expect(cache.getL2TagStats()).toMatchObject({ pairs: 6, reserved: 0 });
    await cache.set('k2', 'third', { tags: ['other', 'other'] });
    await cache.sync();
    expect(cache.getL2TagStats()).toMatchObject({ pairs: 5, reserved: 0 });
    await cache.clear('k1');
    await cache.invalidateByTags(['shared', 'moved']);
    expect(await store.keys('*')).toEqual(['k2']);
    expect(await cache.getL2().get('k2')).toBe('third');
    await cache.invalidateByTags(['other']);
    expect(await store.keys('*')).toHaveLength(0);
    expect(cache.getL2TagStats()).toMatchObject({ pairs: 0, reserved: 0 });
  });

  it('charges every successful write at the limit including shared sets', async () => {
    const store = await fill(strategy);
    await cache.set('A:0', 'same', { tags: [...target.tags] });
    await cache.setMany(new Map([['A:1', 'same'], ['A:2', 'same']]), target);
    await cache.sync();
    expect(cache.getL2TagStats()).toMatchObject({ pairs: 50_000, reserved: 0, l1OnlyWrites: 0 });
    await cache.set('extra', 'local', target);
    expect(await cache.getL2().get('extra')).toBeUndefined();
    await cache.delete('A:3');
    await cache.set('extra', 'shared', target);
    await cache.sync();
    expect(await cache.getL2().get('extra')).toBe('shared');
    expect(cache.getL2TagStats()).toMatchObject({ pairs: 50_000, reserved: 0, l1OnlyWrites: 1 });
    await cache.invalidateByTags(target.tags);
    expect(await store.keys('unit:A:*')).toHaveLength(0);
    expect(await store.keys('unit:B:*')).toHaveLength(1000);
    expect(cache.getL2TagStats()).toMatchObject({ pairs: 49_000, reserved: 0 });
  });
});

it.each(['single', 'batch'])('does not forget a %s replacement with identical tags on a late delete ACK', async mode => {
  const store = new MemoryL2Adapter();
  cache = new MultiTierCache({ l2: { client: store }, trackL2Tags: true });
  await cache.set('key', 'old', target);
  const remove = store.delete.bind(store);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(store, 'delete').mockImplementationOnce(async key => {
    const result = await remove(key);
    started.resolve();
    await resume.promise;
    return result;
  });
  const pending = cache.delete('key');
  try {
    await started.promise;
    if (mode === 'single') await cache.set('key', 'new', target);
    else await cache.setMany(new Map([['key', 'new']]), { tags: [...target.tags] });
  } finally {
    resume.resolve();
    await pending;
  }
  expect(cache.getL2TagStats()).toMatchObject({ pairs: 1, reserved: 0 });
  expect(await cache.getL2().get('key')).toBe('new');
  await cache.invalidateByTags(target.tags);
  expect(await cache.getL2().get('key')).toBeUndefined();
  expect(cache.getL2TagStats()).toMatchObject({ pairs: 0, reserved: 0 });
});

it('reserves only the distinct overlapping tags until a batch ACK and preserves both on failure', async () => {
  const store = new MemoryL2Adapter();
  cache = new MultiTierCache({ l2: { client: store }, trackL2Tags: true });
  const batch = rows(4, 'key');
  await cache.setMany(batch, { tags: ['a', 'b', 'c'] });
  const next = { tags: ['a', 'b', 'd'] };
  await cache.set('key0', 'first', next);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(store, 'mset').mockImplementationOnce(async () => {
    started.resolve();
    await resume.promise;
    throw Error('lost response');
  });
  const failing = cache.setMany(batch, next);
  try {
    await started.promise;
    expect(cache.getL2TagStats()).toMatchObject({ pairs: 12, reserved: 3 });
  } finally {
    resume.resolve();
    await expect(failing).rejects.toThrow('lost response');
  }
  expect(cache.getL2TagStats()).toMatchObject({ pairs: 15, reserved: 0 });
  await cache.invalidateByTags(['c']);
  expect(await store.keys('*')).toEqual(['key0']);
  expect(cache.getL2TagStats()).toMatchObject({ pairs: 3, reserved: 0 });
  await cache.invalidateByTags(['d']);
  expect(await store.keys('*')).toHaveLength(0);
});

it('keeps independent ownership when the first mutation finishes with another key still in flight', async () => {
  const store = new MemoryL2Adapter();
  cache = new MultiTierCache({ l2: { client: store }, trackL2Tags: true });
  const starts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
  const resumes = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
  const put = store.set.bind(store);
  const set = vi.spyOn(store, 'set');
  for (const pos of [0, 1] as const) {
    set.mockImplementationOnce(async (...args) => {
      await put(...args);
      starts[pos].resolve();
      await resumes[pos].promise;
    });
  }
  const first = cache.set('one', 'queued', target);
  const second = cache.set('two', 'queued', target);
  try {
    await Promise.all(starts.map(p => p.promise));
    resumes[0].resolve();
    await first;
    await cache.set('two', 'fresh', target);
    expect(await cache.demote('two')).toBe(false);
    expect(await cache.demote('one')).toBe(true);
  } finally {
    for (const resume of resumes) resume.resolve();
    await Promise.all([first, second]);
  }
  expect(await cache.demote('two')).toBe(true);
  await cache.invalidateByTags(target.tags);
  expect(await store.keys('*')).toHaveLength(0);
  expect(cache.getL2TagStats()).toMatchObject({ pairs: 0, reserved: 0 });
});

it('keeps the same L2 wire format for scalars and nested values including bigint', async () => {
  const store = new MemoryL2Adapter();
  const values = new MultiTierCache({ l2: { client: store } });
  const data = new Map<string, unknown>([
    ['number', 2.75], ['special', Infinity], ['boolean', false], ['string', 'line\n"quote"'],
    ['bigint', 9n], ['nested', { order: 3n, status: [true, 'text'] }],
  ]);
  try {
    await values.setMany(data);
    for (const [key, value] of data) {
      const original = JSON.stringify(value, (_, item) => typeof item === 'bigint' ? { __bigint: String(item) } : item);
      expect((await store.get(key))?.toString()).toBe(original);
      expect(await values.getL2().get(key)).toEqual(key === 'special' ? null : value);
    }
  } finally {
    await values.dispose();
  }
});
