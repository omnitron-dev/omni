import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryL2Adapter, type IL2CacheAdapter } from '../src/multi-tier-cache.js';

describe('MemoryL2Adapter.expiresAt', () => {
  const start = 1_700_000_000_123;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(start);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the exact deadline when the remaining TTL rounds down to zero', async () => {
    const store: IL2CacheAdapter = new MemoryL2Adapter();
    const value = Buffer.from('value');
    expect(store.expiresAt?.('key')).toBe(-1);
    await store.set('key', value);
    expect(store.expiresAt?.('key', value)).toBe(0);
    await store.expire('key', 0.125);
    vi.setSystemTime(start + 124);
    expect(await store.ttl('key')).toBe(0);
    expect(store.expiresAt?.('key')).toBe(start + 125);

    // The existing get/exists contract includes the final millisecond.
    vi.setSystemTime(start + 125);
    expect(store.expiresAt?.('key', value)).toBe(start + 125);
    expect(await store.get('key')).toBe(value);
    vi.setSystemTime(start + 126);
    expect(store.expiresAt?.('key')).toBe(-1);
    expect(await store.get('key')).toBeNull();
    expect(await store.keys('*')).toEqual([]);
  });

  it('does not borrow the deadline of an equal but newly written byte object', async () => {
    const store = new MemoryL2Adapter();
    const old = Buffer.from('same');
    const replacement = Buffer.from(old);
    await store.set('key', old, 1);
    const read = await store.get('key');
    await store.set('key', replacement, 2);
    expect(store.expiresAt('key', read!)).toBe(-1);
    expect(store.expiresAt('key')).toBe(start + 2000);
    expect(store.expiresAt('key', replacement)).toBe(start + 2000);
    await store.delete('key');
    expect(store.expiresAt('key', replacement)).toBe(-1);
  });

  it('tracks batched Uint8Array identities across expiry changes, overwrite and flush', async () => {
    const store = new MemoryL2Adapter();
    const bytes = new Uint8Array([42]);
    await store.mset(
      new Map([
        ['a', bytes],
        ['b', bytes],
      ]),
      1.5
    );
    const [a, b] = await store.mget(['a', 'b']);
    expect(a).toBe(bytes);
    expect(b).toBe(bytes);
    vi.setSystemTime(start + 1000);
    await store.expire('a', 0.25);
    expect(store.expiresAt('a', a!)).toBe(start + 1250);
    expect(store.expiresAt('b', b!)).toBe(start + 1500);
    await store.mset(new Map([['b', new Uint8Array(bytes)]]), 0);
    expect(store.expiresAt('b', b!)).toBe(-1);
    expect(store.expiresAt('b')).toBe(0);
    await store.flush();
    expect(store.expiresAt('a')).toBe(-1);
    expect(store.expiresAt('b')).toBe(-1);
  });
});
