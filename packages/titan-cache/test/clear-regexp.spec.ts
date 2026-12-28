import { describe, expect, it } from 'vitest';
import { LFUCache, LRUCache, MemoryL2Adapter, MultiTierCache } from '../src/index.js';

const matches = ['role:1', 'role:2', 'role:3', 'role:4'];
const keys = [...matches, 'audit:role:5', 'other'];

describe.each(['lru', 'lfu'] as const)('%s clear', (type) => {
  it.each(['g', 'y', 'gy'])('starts each key at zero and preserves the caller cursor (%s)', async (flags) => {
    const cache = type === 'lru' ? new LRUCache<string>() : new LFUCache<string>();
    const pattern = new RegExp('role:', flags);
    pattern.lastIndex = 2;
    try {
      for (const key of keys) await cache.set(key, key);
      await cache.clear(pattern);
      expect(await Promise.all(matches.map((key) => cache.has(key)))).toEqual(matches.map(() => false));
      expect(await cache.has('audit:role:5')).toBe(pattern.sticky);
      expect(await cache.has('other')).toBe(true);
      expect(pattern.lastIndex).toBe(2);
    } finally {
      await cache.dispose();
    }
  });

  it.each(['g', 'y', 'gy'])('clears the same keys from both tiers within one namespace (%s)', async (flags) => {
    const store = new MemoryL2Adapter();
    const cache = new MultiTierCache<string>({ l1: { type }, l2: { client: store, prefix: 'tenant:' } });
    const pattern = new RegExp('role:', flags);
    pattern.lastIndex = 2;
    try {
      await store.set('foreign:role:1', Buffer.from('untouched'));
      for (const key of keys) await cache.set(key, key);
      await cache.clear(pattern);
      expect(await store.keys('foreign:*')).toEqual(['foreign:role:1']);
      const expected = pattern.sticky ? ['audit:role:5', 'other'] : ['other'];
      expect(await store.keys('tenant:*')).toEqual(expected.map((key) => 'tenant:' + key));
      for (const key of keys) {
        expect(await cache.getL1().has(key)).toBe(expected.includes(key));
        expect(await cache.get(key)).toBe(expected.includes(key) ? key : undefined);
      }
      expect(pattern.lastIndex).toBe(2);
    } finally {
      await cache.dispose();
    }
  });
});
