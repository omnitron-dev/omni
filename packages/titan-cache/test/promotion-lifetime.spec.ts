import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryL2Adapter, MultiTierCache } from '../src/index.js';

function fixture(adapter = new MemoryL2Adapter()) {
  const cache = new MultiTierCache<string>({
    l1: { maxSize: 1, ttl: 300 },
    l2: { client: adapter, prefix: 'test:' },
    promotionThreshold: 1,
  });
  return { adapter, cache };
}

type Method = 'get' | 'getMany' | 'promote';

function read(cache: MultiTierCache<string>, method: Method) {
  if (method === 'getMany') return cache.getMany(['k']).then((results) => results.get('k'));
  return cache[method]('k');
}

// Pause the reply, not the read. The pending call already holds the bytes
// that were current before an invalidation or a newer remote write.
function holdSnapshot(adapter: MemoryL2Adapter, method: Method) {
  const captured = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  async function hold<T>(value: T) {
    captured.resolve();
    await resume.promise;
    return value;
  }
  if (method === 'getMany') {
    const mget = adapter.mget.bind(adapter);
    vi.spyOn(adapter, 'mget').mockImplementationOnce(async (keys) => hold(await mget(keys)));
  } else {
    const get = adapter.get.bind(adapter);
    vi.spyOn(adapter, 'get').mockImplementationOnce(async (key) => hold(await get(key)));
  }
  return { captured: captured.promise, resume: resume.resolve };
}

describe('promotion lifetime', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('revokes a manual promotion when delete completes after the L2 snapshot', async () => {
    const { adapter, cache } = fixture();
    const { captured, resume } = holdSnapshot(adapter, 'promote');
    try {
      await cache.set('k', 'old');
      await cache.set('other', 'current');
      expect(await cache.getL1().get('k')).toBeUndefined();
      const pending = cache.promote('k');
      await captured;
      expect(await cache.delete('k')).toBe(true);
      resume();
      const promoted = await pending;
      expect(await cache.getL2().get('k')).toBeUndefined();
      expect(await cache.getL1().get('k')).toBeUndefined();
      expect(await cache.getL1().get('other')).toBe('current');
      expect(promoted).toBe(false);
    } finally {
      resume();
      await cache.dispose();
    }
  });

  it.each(['get', 'getMany', 'promote'] as const)('preserves the exact remaining L2 lifetime through %s', async (method) => {
    const { adapter, cache } = fixture();
    try {
      const expiresAt = Date.now() + 1000;
      await cache.set('k', 'temporary', { ttl: 1 });
      await cache.set('other', 'current');
      expect(await cache.getL1().get('k')).toBeUndefined();
      await vi.advanceTimersByTimeAsync(750);
      // A live value with <1 second remaining is returned by L2. Its
      // whole-second TTL is zero, not permission to restart the L1 default.
      expect(await adapter.ttl('test:k')).toBe(0);
      expect(await read(cache, method)).toBe(method === 'promote' ? true : 'temporary');
      await vi.advanceTimersByTimeAsync(0);
      expect(await cache.getL1().getEntry('k')).toMatchObject({ value: 'temporary', meta: { expiresAt } });
      await vi.advanceTimersByTimeAsync(251);
      expect(await cache.getL2().get('k')).toBeUndefined();
      expect(await cache.getL1().get('k')).toBeUndefined();
      expect(await cache.get('k')).toBeUndefined();
    } finally {
      await cache.dispose();
    }
  });

  it.each(['get', 'getMany', 'promote'] as const)('does not promote replaced bytes after a delayed %s', async (method) => {
    const { adapter, cache } = fixture();
    const { cache: writer } = fixture(adapter);
    const { captured, resume } = holdSnapshot(adapter, method);
    try {
      await writer.set('k', 'old', { ttl: 1 });
      const pending = read(cache, method);
      await captured;
      await writer.set('k', 'new', { ttl: 60 });
      resume();
      const result = await pending;
      // An existing read may return its original snapshot. It must never
      // cache that snapshot using the replacement's longer deadline.
      if (method === 'promote') expect(result).toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(await cache.getL1().get('k')).toBeUndefined();
      expect(await cache.get('k')).toBe('new');
      expect(await cache.getL1().get('k')).toBe('new');
    } finally {
      resume();
      await writer.dispose();
      await cache.dispose();
    }
  });

  describe('L2 with only whole-second TTL', () => {
    function remote() {
      const adapter = new MemoryL2Adapter();
      Object.defineProperty(adapter, 'expiresAt', { value: undefined });
      return fixture(adapter);
    }

    it.each([0, -2, 'unavailable'] as const)('returns the value without promotion for TTL %s', async (answer) => {
      const { adapter, cache } = remote();
      try {
        await cache.getL2().set('k', 'value');
        const ttl = vi.spyOn(adapter, 'ttl');
        if (answer === 'unavailable') ttl.mockRejectedValue(new Error('TTL unavailable'));
        else ttl.mockResolvedValue(answer);
        expect(await cache.get('k')).toBe('value');
        expect(await cache.getL1().get('k')).toBeUndefined();
        expect(await cache.promote('k')).toBe(false);
        expect(await cache.getL1().get('k')).toBeUndefined();
        expect(ttl).toHaveBeenCalledWith('test:k');
      } finally {
        await cache.dispose();
      }
    });

    it('subtracts the time spent waiting for a positive TTL reply', async () => {
      const { adapter, cache } = remote();
      try {
        await cache.getL2().set('k', 'value', { ttl: 2 });
        const expiresAt = Date.now() + 2000;
        vi.spyOn(adapter, 'ttl').mockImplementationOnce(async () => {
          await vi.advanceTimersByTimeAsync(750);
          return 2;
        });
        expect(await cache.get('k')).toBe('value');
        expect(await cache.getL1().getEntry('k')).toMatchObject({ value: 'value', meta: { expiresAt } });
      } finally {
        await cache.dispose();
      }
    });

    it('keeps a batch to a single mget without a remote TTL probe per hit', async () => {
      const { adapter, cache } = remote();
      try {
        await cache.getL2().setMany(new Map([['a', 'first'], ['b', 'second']]), { ttl: 2 });
        const mget = vi.spyOn(adapter, 'mget');
        const ttl = vi.spyOn(adapter, 'ttl');
        const values = await cache.getMany(['a', 'missing', 'b']);
        expect([...values]).toEqual([['a', 'first'], ['missing', undefined], ['b', 'second']]);
        await vi.advanceTimersByTimeAsync(0);
        expect(mget).toHaveBeenCalledExactlyOnceWith(['test:a', 'test:missing', 'test:b']);
        expect(ttl).not.toHaveBeenCalled();
        expect(await cache.getL1().size()).toBe(0);
      } finally {
        await cache.dispose();
      }
    });
  });
});
