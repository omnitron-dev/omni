/**
 * HttpCacheManager (SHARED-HTTP-CORE) — core behaviour.
 *
 * Verifies the shared cache manager that both titan and netron-browser now
 * consume: fresh hit, miss-then-fetch, stale-while-revalidate, tag/pattern
 * invalidation, LRU eviction, TTL expiry, and the neutral logger hook.
 */
import { describe, it, expect, vi } from 'vitest';
import { HttpCacheManager } from '../src/cache-manager.js';

describe('HttpCacheManager (shared)', () => {
  it('returns a fresh cache hit without re-fetching', async () => {
    const cm = new HttpCacheManager();
    const fetcher = vi.fn(async () => 'v1');

    expect(await cm.get('k', fetcher, { maxAge: 1000 })).toBe('v1'); // miss → fetch
    expect(await cm.get('k', fetcher, { maxAge: 1000 })).toBe('v1'); // hit
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cm.isCacheHit('k')).toBe(true);
    expect(cm.getStats()).toMatchObject({ hits: 1, misses: 1 });
  });

  it('serves stale-while-revalidate and refreshes in the background', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const cm = new HttpCacheManager();
      let n = 0;
      const fetcher = vi.fn(async () => `v${++n}`);

      expect(await cm.get('k', fetcher, { maxAge: 100, staleWhileRevalidate: 1000 })).toBe('v1');

      // Past maxAge but within SWR window: returns stale v1, triggers background refresh.
      vi.setSystemTime(1_000_000 + 200);
      expect(await cm.get('k', fetcher, { maxAge: 100, staleWhileRevalidate: 1000 })).toBe('v1');
      expect(fetcher).toHaveBeenCalledTimes(2); // revalidation fetch fired synchronously

      // Flush the revalidation promise microtasks WITHOUT firing the long TTL
      // timer (advancing by 0 leaves the entry in place, just lets set(v2) run).
      await vi.advanceTimersByTimeAsync(0);

      // Next read serves the refreshed value.
      expect(await cm.get('k', fetcher, { maxAge: 100, staleWhileRevalidate: 1000 })).toBe('v2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates by tag and by prefix pattern', async () => {
    const cm = new HttpCacheManager();
    await cm.get('users/1', async () => 'a', { maxAge: 1000, tags: ['users'] });
    await cm.get('users/2', async () => 'b', { maxAge: 1000, tags: ['users'] });
    await cm.get('posts/1', async () => 'c', { maxAge: 1000, tags: ['posts'] });

    cm.invalidate(['users']); // tag
    expect(cm.getRaw('users/1')).toBeUndefined();
    expect(cm.getRaw('users/2')).toBeUndefined();
    expect(cm.getRaw('posts/1')).toBe('c');

    cm.invalidate('posts/*'); // prefix
    expect(cm.getRaw('posts/1')).toBeUndefined();
  });

  it('evicts the oldest entry at maxEntries capacity', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const cm = new HttpCacheManager({ maxEntries: 2 });
      await cm.get('a', async () => 1, { maxAge: 10_000 });
      vi.setSystemTime(1_000_001);
      await cm.get('b', async () => 2, { maxAge: 10_000 });
      vi.setSystemTime(1_000_002);
      await cm.get('c', async () => 3, { maxAge: 10_000 }); // evicts 'a' (oldest)

      expect(cm.getRaw('a')).toBeUndefined();
      expect(cm.getRaw('b')).toBe(2);
      expect(cm.getRaw('c')).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('routes debug output through an injected neutral logger', async () => {
    const debug = vi.fn();
    // `warn` is part of HttpCoreLogger, so the stand-in carries it: a mock
    // poorer than the type it satisfies fails wherever the missing member is
    // called, which is never where the mock was written.
    const cm = new HttpCacheManager({ logger: { debug, warn: vi.fn() } });
    await cm.get('k', async () => 'v', { maxAge: 1000 });
    expect(debug).toHaveBeenCalledWith('[Cache] MISS');
  });

  it.each(['throw', 'reject'])('isolates a logger that can %s from cache and loader results', async (mode) => {
    const debug = vi.fn(() => {
      const failure = new Error('logger unavailable');
      if (mode === 'throw') throw failure;
      return Promise.reject(failure);
    });
    const cm = new HttpCacheManager({ logger: { debug, warn: vi.fn() } });
    const fetcher = vi.fn(async () => 'answer');
    const policy = { maxAge: 10_000 };
    expect(await cm.get('k', fetcher, policy)).toBe('answer');
    expect(await cm.get('k', fetcher, policy)).toBe('answer');
    expect(fetcher).toHaveBeenCalledOnce();
    cm.invalidate('k');
    expect(cm.getRaw('k')).toBeUndefined();
    const original = new Error('upstream unavailable');
    await expect(
      cm.get(
        'k',
        async () => {
          throw original;
        },
        policy
      )
    ).rejects.toBe(original);
    cm.clear();
    expect(debug).toHaveBeenCalledTimes(5);
  });

  it('commits all invalidations before reporting the public event', () => {
    const cm = new HttpCacheManager();
    const options = { maxAge: 10_000, tags: ['list'] };
    cm.set('first', 1, options);
    cm.set('second', 2, options);
    const listener = vi.fn(() => {
      throw new Error('listener failed');
    });
    cm.once('cache-invalidate', listener);
    expect(() => cm.invalidate(['list'])).toThrow('listener failed');
    expect(listener).toHaveBeenCalledWith({ keys: ['first', 'second'] });
    expect(cm.getStats().entries).toBe(0);
  });

  it.each(['logger', 'console'])('logs actions and counts only via %s', async (sink) => {
    vi.useFakeTimers();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const logger = { debug: vi.fn(), warn: vi.fn() };
    const cm = new HttpCacheManager({ debug: true, logger: sink === 'logger' ? logger : undefined, maxEntries: 1 });
    try {
      const key = 'Read.get:{"input":"private-key"}';
      const options = { maxAge: 20, tags: ['private-tag'] };
      const fetch = async () => 'private-response';
      const fail = async () => {
        throw new Error('private-error');
      };
      await Promise.all([cm.get(key, fetch, options), cm.get(key, fetch, options)]);
      await cm.get(key, fetch, options);
      const stale = { ...options, maxAge: 0, staleWhileRevalidate: 10 };
      await cm.get(key, fetch, stale);
      await vi.advanceTimersByTimeAsync(0);
      await cm.get(key, fail, { ...stale, cacheOnError: true });
      await vi.advanceTimersByTimeAsync(0);
      cm.set('private-other', 'value', options);
      cm.invalidate(options.tags);
      cm.set(key, 'value', options);
      vi.advanceTimersByTime(20);
      cm.clear();

      const output = sink === 'logger' ? logger.debug : consoleLog;
      expect(output.mock.calls).toEqual([
        ['[Cache] MISS'],
        ['[Cache] WAITING'],
        ['[Cache] HIT'],
        ['[Cache] STALE'],
        ['[Cache] REVALIDATED'],
        ['[Cache] STALE'],
        ['[Cache] REVALIDATION FAILED'],
        ['[Cache] ERROR'],
        ['[Cache] EVICTED'],
        ['[Cache] INVALIDATED: 1 entries'],
        ['[Cache] EXPIRED'],
        ['[Cache] CLEARED'],
      ]);
      if (sink === 'logger') expect(consoleLog).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      consoleLog.mockRestore();
      vi.useRealTimers();
    }
  });
});

function delayedRead() {
  let resolve!: (value: string) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<string>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { resolve, reject, fetch: vi.fn(() => promise) };
}

describe('HttpCacheManager read ownership', () => {
  const key = 'users/1';
  const policy = { maxAge: 1000, tags: ['users', 'profile'] };

  it('provides distinct read scopes across managers and clear, even when empty', () => {
    const cm = new HttpCacheManager();
    const initial = cm.scope;
    expect(initial).not.toBe(new HttpCacheManager().scope);
    expect(cm.scope).toBe(initial);
    cm.clear();
    expect(cm.scope).not.toBe(initial);
  });

  it.each([
    ['clear', (cm: HttpCacheManager) => cm.clear()],
    ['delete', (cm: HttpCacheManager) => cm.delete(key)],
    ['exact', (cm: HttpCacheManager) => cm.invalidate(key)],
    ['prefix', (cm: HttpCacheManager) => cm.invalidate('users/*')],
    ['regexp', (cm: HttpCacheManager) => cm.invalidate(/^users/g)],
    ['tag', (cm: HttpCacheManager) => cm.invalidate(['profile'])],
  ] as const)('separates an in-flight cold miss from reads after %s', async (_, invalidate) => {
    const cm = new HttpCacheManager();
    const previous = delayedRead();
    const next = delayedRead();
    const detached = vi.fn();
    const first = cm.get(key, previous.fetch, policy, detached);
    invalidate(cm);
    const guards: (() => boolean)[] = [];
    const second = cm.get(key, next.fetch, policy, (owns) => guards.push(owns));
    expect(next.fetch).toHaveBeenCalledTimes(1);
    previous.resolve('previous');
    expect(await first).toBe('previous');
    expect(detached).not.toHaveBeenCalled();
    expect(cm.getRaw(key)).toBeUndefined();

    const same = { ...policy, tags: ['profile', 'users', 'users'] };
    const joined = cm.get(key, next.fetch, same, (owns) => guards.push(owns));
    next.resolve('next');
    expect(await Promise.all([second, joined])).toEqual(['next', 'next']);
    expect(next.fetch).toHaveBeenCalledTimes(1);
    expect(guards.map((owns) => owns())).toEqual([true, true]);
    cm.set(key, 'replacement', policy);
    expect(guards.map((owns) => owns())).toEqual([false, false]);
  });

  it.each([{ maxAge: 50 }, { tags: ['other'] }, { cacheOnError: true }, { staleWhileRevalidate: 80 }])(
    'starts an independent miss for a different policy %j and ignores the late writer',
    async (change) => {
      const cm = new HttpCacheManager();
      const slow = delayedRead();
      const previous = cm.get(key, slow.fetch, policy);
      const fresh = vi.fn(async () => 'fresh');
      const next = cm.get(key, fresh, { ...policy, ...change });
      expect(fresh).toHaveBeenCalledOnce();
      expect(await next).toBe('fresh');
      slow.resolve('old');
      await previous;
      expect(cm.getRaw(key)).toBe('fresh');
      cm.clear();
    }
  );

  it('shares synchronous reentrant misses and releases a failed loader', async () => {
    const cm = new HttpCacheManager();
    let joined: Promise<string> | undefined;
    const next = vi.fn(async () => 'next');
    const broken = cm.get(
      key,
      () => {
        joined = cm.get(key, next, policy);
        throw new Error('unavailable');
      },
      policy
    );
    expect(next).not.toHaveBeenCalled();
    expect((await Promise.allSettled([broken, joined])).map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(await cm.get(key, next, policy)).toBe('next');
  });

  it('matches all stored and pending keys without mutating a stateful expression', async () => {
    const cm = new HttpCacheManager();
    cm.set(key, 1, policy);
    cm.set('users/2', 2, policy);
    const read = cm.get('users/3', async () => 3, policy);
    const pattern = /^users/g;
    pattern.lastIndex = 3;
    cm.invalidate(pattern);
    await read;
    expect(pattern.lastIndex).toBe(3);
    expect(cm.getStats().entries).toBe(0);
  });

  it('detaches old tags and last-hit state, retaining only the tags at dispatch', async () => {
    const cm = new HttpCacheManager();
    cm.set(key, 1, policy);
    await cm.get(key, async () => 1, policy);
    expect(cm.isCacheHit(key)).toBe(true);
    const tags = ['new'];
    cm.set(key, 2, { maxAge: 1000, tags });
    tags[0] = 'mutated';
    cm.invalidate(['profile', 'mutated']);
    expect(cm.getRaw(key)).toBe(2);
    expect(cm.isCacheHit(key)).toBe(false);
    cm.invalidate(['new']);
    expect(cm.getRaw(key)).toBeUndefined();

    const pending = cm.get(key, async () => 3, { maxAge: 1000, tags });
    tags[0] = 'later';
    cm.invalidate(['mutated']);
    await pending;
    expect(cm.getRaw(key)).toBeUndefined();
  });

  it.each(['clear', 'set', 'evict', 'invalidate'])(
    'does not resurrect stale data after %s during SWR',
    async (action) => {
      const cm = new HttpCacheManager({ maxEntries: 1 });
      const slow = delayedRead();
      const updated = vi.fn();
      cm.on('cache-revalidated', updated);
      cm.set(key, 'old', policy);
      const options = { maxAge: 0, staleWhileRevalidate: 1000, tags: ['refresh'] };
      expect(await cm.get(key, slow.fetch, options)).toBe('old');
      expect(await cm.get(key, slow.fetch, options)).toBe('old');
      expect(slow.fetch).toHaveBeenCalledOnce();
      expect(cm.getStats().activeRevalidations).toBe(1);
      if (action === 'clear') cm.clear();
      if (action === 'evict') cm.set('other', 2, policy);
      if (action === 'set') cm.set(key, 'new', policy);
      if (action === 'invalidate') cm.invalidate(['refresh']);
      expect(cm.getStats().activeRevalidations).toBe(0);
      slow.resolve('stale');
      await Promise.resolve();
      expect(updated).not.toHaveBeenCalled();
      expect(cm.getRaw(key)).toBe(action === 'set' ? 'new' : undefined);
      if (action === 'evict') expect(cm.getRaw('other')).toBe(2);
    }
  );

  it('never falls back across a session boundary, with or without a prior value', async () => {
    const cm = new HttpCacheManager();
    const options = { maxAge: 0, cacheOnError: true };
    for (const retained of [false, true]) {
      if (retained) cm.set(key, 'stale', options);
      const slow = delayedRead();
      const request = cm.get(key, slow.fetch, options);
      cm.clear();
      cm.set(key, 'private', policy);
      slow.reject(new Error('offline'));
      await expect(request).rejects.toThrow('offline');
      expect(cm.getRaw(key)).toBe('private');
    }

    const fallback = cm.get(
      key,
      async () => {
        throw new Error('offline');
      },
      options
    );
    expect(await fallback).toBe('private');
  });

  it('rejects a waiter on a failed invalidated background refresh', async () => {
    vi.useFakeTimers();
    try {
      const cm = new HttpCacheManager();
      const slow = delayedRead();
      const options = { maxAge: 0, staleWhileRevalidate: 50, cacheOnError: true };
      cm.set(key, 'old', options);
      expect(await cm.get(key, slow.fetch, options)).toBe('old');
      vi.advanceTimersByTime(51);
      const waiter = cm.get(key, slow.fetch, options);
      expect(slow.fetch).toHaveBeenCalledOnce();
      cm.invalidate(key);
      slow.reject(new Error('offline'));
      await expect(waiter).rejects.toThrow('offline');
    } finally {
      vi.useRealTimers();
    }
  });

  it('binds get, set and joined reads to the actual value before listeners can replace it', async () => {
    const cm = new HttpCacheManager();
    const guards: (() => boolean)[] = [];
    const capture = (owns: () => boolean) => guards.push(owns);
    const replace = () => cm.set(key, 'replacement', policy);
    cm.once('cache-set', replace);
    cm.set(key, 'first', policy, capture);
    cm.once('cache-hit', replace);
    await cm.get(key, async () => 'unused', policy, capture);
    cm.clear();
    cm.once('cache-set', replace);
    const first = cm.get(key, async () => 'first', policy, capture);
    const second = cm.get(key, async () => 'second', policy, capture);
    expect(await Promise.all([first, second])).toEqual(['first', 'first']);
    expect(guards.map((owns) => owns())).toEqual([false, false, false, false]);
    expect(cm.captureEntry(key)()).toBe(true);
  });

  it('never reuses guards for absent, expired, evicted or cleared entries', async () => {
    vi.useFakeTimers();
    try {
      const cm = new HttpCacheManager({ maxEntries: 1 });
      const empty = cm.captureEntry(key);
      cm.set(key, 1, policy);
      const first = cm.captureEntry(key);
      expect(empty()).toBe(false);
      expect(first()).toBe(true);
      await cm.get(key, async () => 1, policy);
      vi.advanceTimersByTime(1000);
      expect(cm.isCacheHit(key)).toBe(false);
      cm.set('', 2, policy);
      const evicted = cm.captureEntry('');
      cm.set(key, 3, policy);
      const cleared = cm.captureEntry(key);
      cm.clear();
      cm.set(key, 1, policy);
      expect([first(), evicted(), cleared()]).toEqual([false, false, false]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('HttpCacheManager shared cancellation', () => {
  const options = { maxAge: 1000 };

  it('allows another attempt while at least one participant remains', async () => {
    const cm = new HttpCacheManager();
    const leader = new AbortController();
    const peer = new AbortController();
    const read = delayedRead();
    let canContinue!: () => boolean;
    const initiate = (check: () => boolean) => {
      canContinue = check;
      return read.fetch();
    };
    const owns = vi.fn();
    const first = cm.getShared('key', initiate, options, owns, leader.signal);
    const second = cm.getShared('key', initiate, options, undefined, peer.signal);
    expect(read.fetch).toHaveBeenCalledOnce();
    leader.abort();
    expect(canContinue()).toBe(true);
    read.resolve('answer');
    expect(await Promise.all([first, second])).toEqual(['answer', 'answer']);
    expect(owns).not.toHaveBeenCalled();
    expect(cm.getRaw('key')).toBe('answer');
    expect(canContinue()).toBe(false);
  });

  it('never joins a cancelled read even if its transport continues', async () => {
    const cm = new HttpCacheManager();
    const a = new AbortController();
    const b = new AbortController();
    const read = delayedRead();
    let canContinue!: () => boolean;
    const first = cm.getShared(
      'key',
      (check) => {
        canContinue = check;
        return read.fetch();
      },
      options,
      undefined,
      a.signal
    );
    const second = cm.get('key', read.fetch, options, undefined, b.signal);
    b.abort();
    expect(canContinue()).toBe(true);
    a.abort();
    expect(canContinue()).toBe(false);
    const fresh = vi.fn(async () => 'fresh');
    const next = cm.get('key', fresh, options);
    expect(fresh).toHaveBeenCalledWith();
    await next;
    read.resolve('late');
    await Promise.all([first, second]);
    expect(cm.getRaw('key')).toBe('fresh');
  });

  it('honours an unconditional join until invalidated', async () => {
    const cm = new HttpCacheManager();
    const controller = new AbortController();
    const read = delayedRead();
    let canContinue!: () => boolean;
    const first = cm.getShared(
      'k',
      (check) => {
        canContinue = check;
        return read.fetch();
      },
      options,
      undefined,
      controller.signal
    );
    const joined = cm.get('k', read.fetch, options);
    controller.abort();
    expect(canContinue()).toBe(true);
    cm.invalidate('k');
    expect(canContinue()).toBe(false);
    read.resolve('discard');
    await Promise.all([first, joined]);
    expect(cm.getRaw('k')).toBeUndefined();
  });

  it('does not commit SWR once all stale readers cancel', async () => {
    const cm = new HttpCacheManager();
    const stale = { maxAge: 0, staleWhileRevalidate: 1000 };
    const a = new AbortController();
    const b = new AbortController();
    const read = delayedRead();
    let canContinue!: () => boolean;
    cm.set('k', 'original', stale);
    const first = cm.getShared(
      'k',
      (check) => {
        canContinue = check;
        return read.fetch();
      },
      stale,
      undefined,
      a.signal
    );
    const second = cm.get('k', read.fetch, stale, undefined, b.signal);
    expect(await Promise.all([first, second])).toEqual(['original', 'original']);
    expect(read.fetch).toHaveBeenCalledOnce();
    a.abort();
    expect(canContinue()).toBe(true);
    b.abort();
    expect(canContinue()).toBe(false);
    read.resolve('late');
    await Promise.resolve();
    expect(cm.getRaw('k')).toBe('original');
    expect(cm.getStats().activeRevalidations).toBe(0);
  });

  it('rejects already cancelled work and suppresses error fallback when nobody remains', async () => {
    const cm = new HttpCacheManager();
    const read = delayedRead();
    const controller = new AbortController();
    const policy = { maxAge: 0, cacheOnError: true };
    cm.set('k', 'fallback', policy);
    const request = cm.get('k', read.fetch, policy, undefined, controller.signal);
    controller.abort();
    read.reject(new Error('offline'));
    await expect(request).rejects.toThrow('offline');
    await expect(cm.get('k', read.fetch, policy, undefined, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(read.fetch).toHaveBeenCalledOnce();
    cm.clear();
  });
});

describe('HttpCacheManager payload accounting', () => {
  const options = { maxAge: 1000 };

  it('skips uncapped payload traversal until stats are requested, then measures only new entries', () => {
    const cm = new HttpCacheManager();
    const ownKeys = vi.fn(Reflect.ownKeys);
    const value = new Proxy({ x: true }, { ownKeys });
    cm.set('a', value, options);
    cm.set('dropped', value, options);
    cm.delete('dropped');
    expect(ownKeys).not.toHaveBeenCalled();
    expect(cm.getStats().sizeBytes).toBe(22);
    cm.set('b', 'ab', options);
    expect(cm.getStats().sizeBytes).toBe(26);
    cm.delete('a');
    expect(cm.getStats().sizeBytes).toBe(4);
    cm.set('unread', value, options);
    cm.clear();
    expect(cm.getStats().sizeBytes).toBe(0);
    expect(ownKeys).toHaveBeenCalledOnce();
  });

  it('accounts for the incoming value and evicts as many oldest writes as needed', () => {
    const cm = new HttpCacheManager({ maxSizeBytes: 12, maxEntries: 3 });
    const evicted: string[] = [];
    cm.on('cache-evicted', ({ key }: { key: string }) => {
      evicted.push(key);
    });
    cm.set('', 'aa', options);
    cm.set('b', 'bb', options);
    cm.set('c', 'cc', options);
    expect(cm.getStats()).toMatchObject({ sizeBytes: 12, entries: 3 });
    cm.set('d', 'dddd', options);
    expect(evicted).toEqual(['', 'b']);
    expect(cm.getStats()).toMatchObject({ sizeBytes: 12, entries: 2 });
    expect(cm.getRaw('c')).toBe('cc');
    cm.clear();
    expect(cm.getStats().sizeBytes).toBe(0);
  });

  it('deducts a replaced entry before eviction and resets its write order', () => {
    const cm = new HttpCacheManager({ maxSizeBytes: 12 });
    cm.set('a', 'aa', options);
    cm.set('b', 'bbbb', options);
    cm.set('a', 'a', options);
    expect(cm.getStats()).toMatchObject({ sizeBytes: 10, entries: 2 });
    cm.set('c', 'cc', options);
    expect(cm.getRaw('b')).toBeUndefined();
    expect(cm.getStats()).toMatchObject({ sizeBytes: 6, entries: 2 });
    cm.set('a', 'aaaaa', options);
    expect(cm.getRaw('c')).toBeUndefined();
    expect(cm.getStats()).toMatchObject({ sizeBytes: 10, entries: 1 });
  });

  it('delivers an oversized fetch without caching or removing unrelated entries', async () => {
    const cm = new HttpCacheManager({ maxSizeBytes: 8 });
    cm.set('a', 'ok', options);
    cm.set('b', 'ok', options);
    const old = cm.captureEntry('a');
    const committed = vi.fn();
    const fetch = vi.fn(async () => 'large');
    expect(await cm.get('a', fetch, { maxAge: 0 }, committed)).toBe('large');
    expect(old()).toBe(false);
    expect(committed).not.toHaveBeenCalled();
    expect(cm.getRaw('a')).toBeUndefined();
    expect(cm.getRaw('b')).toBe('ok');
    expect(cm.getStats()).toMatchObject({ sizeBytes: 4, entries: 1 });
    expect(await cm.get('a', fetch, options)).toBe('large');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not remeasure resident payloads on read, eviction or expiry', () => {
    vi.useFakeTimers();
    try {
      const cm = new HttpCacheManager({ maxSizeBytes: 40 });
      const ownKeys = vi.fn(Reflect.ownKeys);
      const mutable = { value: 'a' };
      cm.set('a', new Proxy(mutable, { ownKeys }), options);
      mutable.value = 'long'.repeat(20);
      cm.set('b', true, { ...options, tags: ['remove'] });
      expect(cm.getStats().sizeBytes).toBe(32);
      cm.invalidate(['remove']);
      expect(cm.getStats().sizeBytes).toBe(28);
      vi.advanceTimersByTime(1000);
      expect(cm.getStats().sizeBytes).toBe(0);
      expect(ownKeys).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts shared references and backing stores once without recursion or property reads', () => {
    const cm = new HttpCacheManager();
    const buffer = new ArrayBuffer(128);
    const getter = vi.fn(() => 'ignore');
    const record = Object.defineProperty({}, 'x', { enumerable: true, get: getter });
    const list: unknown[] = [record, record, new Uint8Array(buffer, 0, 1), new DataView(buffer, 8, 1)];
    list.push(list);
    cm.set('binary', list, options);
    // Array (16), object (16), field name (2), accessor (16), backing store (128).
    expect(cm.getStats().sizeBytes).toBe(178);
    expect(getter).not.toHaveBeenCalled();
    cm.delete('binary');
    cm.set('empty', '', options);
    expect(cm.getStats().sizeBytes).toBe(1);
  });

  it('does not let a refresh outlive its size eviction or a synchronous eviction listener', async () => {
    const cm = new HttpCacheManager({ maxSizeBytes: 8 });
    const late = delayedRead();
    cm.set('a', 'aa', options);
    await cm.get('a', late.fetch, { maxAge: 0, staleWhileRevalidate: 1000 });
    cm.set('b', 'bbbb', options);
    late.resolve('late');
    await Promise.resolve();
    expect(cm.getRaw('b')).toBe('bbbb');
    expect(cm.getStats()).toMatchObject({ sizeBytes: 8, entries: 1, activeRevalidations: 0 });
    cm.once('cache-evicted', () => cm.clear());
    const guards: (() => boolean)[] = [];
    await cm.get(
      'c',
      async () => 'c',
      options,
      (owns) => guards.push(owns)
    );
    expect(guards.map((owns) => owns())).toEqual([false]);
    expect(cm.getStats()).toMatchObject({ sizeBytes: 0, entries: 0 });
  });
});
