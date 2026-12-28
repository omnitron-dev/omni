import { afterEach, describe, expect, it, vi } from 'vitest';
import { LFUCache } from '../src/lfu-cache.js';
import { LRUCache } from '../src/lru-cache.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each([LRUCache, LFUCache])('$name entry ownership', (Cache) => {
  it.each([0, -1, NaN])('rejects capacity %s before starting a timer', maxSize => {
    expect(() => new Cache({ maxSize })).toThrow(RangeError);
  });

  it('keeps the old metadata with an in-progress compressed read', async () => {
    const cache = new Cache<string>({ compressionAlgorithm: 'gzip', compressionThreshold: 128 });
    try {
      const payload = 'old'.repeat(2048);
      await cache.set('k', payload, { ttl: 100, tags: ['old'] });
      const pending = cache.getEntry('k');
      await cache.set('k', 'new', { ttl: 0, tags: ['new'] });
      expect(await pending).toMatchObject({ value: payload, meta: { compressed: true, tags: ['old'] } });
      expect(await cache.getEntry('k')).toMatchObject({ value: 'new', meta: { expiresAt: 0, tags: ['new'] } });
    } finally {
      await cache.dispose();
    }
  });

  it('keeps live memory accounting when resetting counters', async () => {
    const cache = new Cache<number>();
    try {
      await cache.set('k', 123);
      cache.resetStats();
      expect(cache.getStats().memoryUsage).toBe(8);
      await cache.delete('k');
      expect(cache.getStats().memoryUsage).toBe(0);
    } finally {
      await cache.dispose();
    }
  });

  it('replaces a hot key even when its frequency exceeds capacity', async () => {
    const cache = new Cache<string>({ maxSize: 1 });
    try {
      await cache.set('a', 'old', { ttl: 1 });
      await cache.set('a', 'new', { ttl: 0 });
      expect(await cache.get('a')).toBe('new');
      await cache.set('b', 'other');
      expect(await cache.keys()).toEqual(['b']);
      expect(cache.getStats().evictions).toBe(1);
    } finally {
      await cache.dispose();
    }
  });

  it('preserves list ownership if an eviction listener inserts the same key', async () => {
    const cache = new Cache<number>({
      maxSize: 1,
      onEvict: (_key, _value, reason) => {
        if (reason === 'capacity') void cache.set('b', 2);
      },
    });
    try {
      await cache.set('a', 1);
      await cache.set('b', 3);
      expect(await cache.get('b')).toBe(3);
      expect(cache.getStats()).toMatchObject({ size: 1, memoryUsage: 8 });
    } finally {
      await cache.dispose();
    }
  });

  it('disarms a superseded expiry when a write disables TTL', async () => {
    vi.useFakeTimers();
    const onEvict = vi.fn();
    const cache = new Cache<string>({ ttl: 1, ttlCleanupInterval: 10, onEvict });
    try {
      await cache.set('k', 'old');
      await cache.set('k', 'current', { ttl: 0 });
      vi.advanceTimersByTime(2000);
      expect(await cache.get('k')).toBe('current');
      expect(cache.getStats().expirations).toBe(0);
      expect(onEvict).not.toHaveBeenCalled();
      await cache.set('k', 'short');
      vi.advanceTimersByTime(2000);
      expect(await cache.get('k')).toBeUndefined();
      expect(onEvict).toHaveBeenCalledExactlyOnceWith('k', 'short', 'ttl');
    } finally {
      await cache.dispose();
    }
  });
});

// Deliver pending notifications deterministically, including late notifications
// for a key that has already been written again. No assumptions about GC timing.
function trackFinalizers() {
  const held: unknown[] = [];
  const active = new Set<unknown>();
  let notify!: (value: unknown) => void;
  vi.stubGlobal('FinalizationRegistry', class {
    constructor(callback: typeof notify) { notify = callback; }
    register(_target: object, value: unknown, token: object) {
      held.push(value);
      active.add(token);
    }
    unregister(token: object) { return active.delete(token); }
  });
  return { active, deliver: (index: number) => notify(held[index]) };
}

describe('weak LRU entries', () => {
  it('retains only live registrations if an eviction listener throws', async () => {
    const registry = trackFinalizers();
    let fail = true;
    const cache = new LRUCache<object>({
      maxSize: 2,
      useWeakRef: true,
      onEvict: (key, _value, reason) => {
        if (fail && (key === 'b' || reason === 'capacity')) throw new Error('listener');
      },
    });
    try {
      await cache.set('a', {});
      await cache.set('b', {});
      await expect(cache.clear()).rejects.toThrow('listener');
      expect(registry.active.size).toBe(2);
      await expect(cache.set('c', {})).rejects.toThrow('listener');
      expect(registry.active.size).toBe(1);
    } finally {
      fail = false;
      await cache.dispose();
    }
    expect(registry.active.size).toBe(0);
  });

  it('recognizes a collected object even before the registry callback', async () => {
    const registry = trackFinalizers();
    let collected = false;
    vi.stubGlobal('WeakRef', class {
      constructor(private readonly target: object) {}
      deref() { return collected ? undefined : this.target; }
    });
    const cache = new LRUCache<unknown>({ useWeakRef: true });
    try {
      await cache.setMany(new Map([['read', {}], ['inspect', {}], ['presence', {}]]));
      expect(await cache.has('presence')).toBe(true);
      collected = true;
      expect(await cache.get('read')).toBeUndefined();
      expect(await cache.getEntry('inspect')).toBeUndefined();
      expect(await cache.has('presence')).toBe(false);
      expect(registry.active.size).toBe(0);
      expect(cache.getStats()).toMatchObject({ size: 0, evictions: 3, memoryUsage: 0, misses: 1 });
    } finally {
      await cache.dispose();
    }
  });

  it('preserves compressed reads while the caller holds the object', async () => {
    const cache = new LRUCache<unknown>({ useWeakRef: true, compressionAlgorithm: 'gzip', compressionThreshold: 16 });
    const value = { payload: 'cache'.repeat(1000) };
    try {
      await cache.set('a', value);
      expect(await cache.get('a')).toEqual(value);
      expect(await cache.getEntry('a')).toMatchObject({ value, meta: { compressed: true } });
    } finally {
      await cache.dispose();
    }
  });

  it('ignores retired notifications and detaches the right node on collection', async () => {
    const registry = trackFinalizers();
    const cache = new LRUCache<unknown>({ useWeakRef: true, maxSize: 2 });
    const current = { value: 'current' };
    try {
      await cache.set('a', { value: 'old' });
      await cache.set('a', current);
      registry.deliver(0);
      expect(await cache.get('a')).toBe(current);
      expect((await cache.getEntry('a'))?.value).toBe(current);
      expect(cache.getStats().evictions).toBe(0);
      registry.deliver(1);
      expect(cache.getStats()).toMatchObject({ size: 0, evictions: 1, memoryUsage: 0 });
      expect(await cache.has('a')).toBe(false);
      await cache.set('a', 13);
      registry.deliver(1);
      expect(await cache.get('a')).toBe(13);
      await cache.set('b', true);
      await cache.set('c', false);
      expect(await cache.keys()).toEqual(['b', 'c']);
    } finally {
      await cache.dispose();
    }
  });

  it('releases registrations on replacement, deletion, eviction, expiry and clear', async () => {
    vi.useFakeTimers();
    const registry = trackFinalizers();
    const cache = new LRUCache<unknown>({ useWeakRef: true, maxSize: 1, ttlCleanupInterval: 10 });
    try {
      await cache.set('a', {});
      expect(registry.active.size).toBe(1);
      await cache.set('a', 'plain');
      expect(registry.active.size).toBe(0);
      await cache.set('a', {});
      await cache.delete('a');
      expect(registry.active.size).toBe(0);
      await cache.set('a', {});
      await cache.set('b', {}, { ttl: 1 });
      expect(registry.active.size).toBe(1);
      vi.advanceTimersByTime(2000);
      expect(registry.active.size).toBe(0);
      await cache.set('a', {});
      await cache.clear();
      expect(registry.active.size).toBe(0);
      await cache.set('a', {});
      registry.deliver(4);
      expect(await cache.has('a')).toBe(true);
    } finally {
      await cache.dispose();
    }
    expect(registry.active.size).toBe(0);
  });
});
