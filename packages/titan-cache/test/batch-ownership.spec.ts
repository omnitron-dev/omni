import { describe, expect, it, vi } from 'vitest';
import { MultiTierCache } from '../src/index.js';

describe.each(['through', 'back'] as const)('%s batch before dispatch', (writeStrategy) => {
  it.each(['set', 'delete', 'clear', 'pattern', 'tags', 'setMany'])(
    'yields only affected keys to %s',
    async (action) => {
      const cache = new MultiTierCache<string>({ writeStrategy, trackL2Tags: true, l2: { prefix: 'scope:' } });
      const next = { tags: ['new'] };
      try {
        const older = cache.setMany(
          new Map([
            ['item', 'old'],
            ['other', 'keep'],
          ]),
          { tags: ['old'] }
        );
        const newer =
          action === 'set'
            ? cache.set('item', 'current', next)
            : action === 'setMany'
              ? cache.setMany(new Map([['item', 'current']]), next)
              : action === 'delete'
                ? cache.delete('item')
                : action === 'clear'
                  ? cache.clear()
                  : action === 'pattern'
                    ? cache.clear(/^item$/)
                    : cache.invalidateByTags(['old']);
        await Promise.all([older, newer]);
        await cache.sync();
        const current = action === 'set' || action === 'setMany';
        const keep = action !== 'clear' && action !== 'tags';
        for (const tier of [cache.getL1(), cache.getL2()]) {
          expect(await tier.get('item')).toBe(current ? 'current' : undefined);
          expect(await tier.get('other')).toBe(keep ? 'keep' : undefined);
        }
        expect(cache.getL2TagStats()).toMatchObject({ reserved: 0, pairs: Number(keep) + Number(current) });
        await cache.invalidateByTags(['old']);
        expect(await cache.get('item')).toBe(current ? 'current' : undefined);
        await cache.invalidateByTags(['new']);
        expect(await cache.get('item')).toBeUndefined();
      } finally {
        await cache.dispose();
      }
    }
  );

  it('indexes only overlapping batches and retires each owner independently', async () => {
    const cache = new MultiTierCache<string>({
      writeStrategy,
      trackL2Tags: true,
      l1: { compressionAlgorithm: 'gzip', compressionThreshold: 32 },
    });
    type Owner = { entries?: Map<string, string> };
    const owners = cache as unknown as { firstBatch?: Owner; batches?: Map<string, Owner> };
    const first = 'first'.repeat(100);
    const second = 'second'.repeat(100);
    const third = 'third'.repeat(100);
    try {
      const one = cache.setMany(
        new Map([
          ['a', first],
          ['win', first],
          ['cancel-one', first],
        ]),
        { tags: ['one'] }
      );
      expect(owners.firstBatch?.entries?.has('win')).toBe(true);
      expect(owners.batches).toBeUndefined();
      const two = cache.setMany(
        new Map([
          ['b', second],
          ['win', second],
          ['cancel-two', second],
        ]),
        { tags: ['two'] }
      );
      const three = cache.setMany(
        new Map([
          ['d', third],
          ['win', third],
        ]),
        { tags: ['three'] }
      );
      expect(owners.batches?.get('win')?.entries?.get('win')).toBe(third);
      await Promise.all([one, two, three, cache.clear(/^cancel-/), cache.invalidateByTags(['two'])]);
      await cache.sync();
      expect(owners.firstBatch).toBeUndefined();
      expect(owners.batches?.size).toBe(0);
      expect(cache.getL2TagStats()).toMatchObject({ pairs: 3, reserved: 0 });
      for (const tier of [cache.getL1(), cache.getL2()]) {
        expect(await tier.get('a')).toBe(first);
        expect(await tier.get('b')).toBeUndefined();
        expect(await tier.get('d')).toBe(third);
        expect(await tier.get('win')).toBe(third);
        expect(await tier.get('cancel-one')).toBeUndefined();
        expect(await tier.get('cancel-two')).toBeUndefined();
      }
    } finally {
      await cache.dispose();
    }
  });

  it.each(['lru', 'lfu'] as const)('also cancels compressed %s entries still entering L1', async (type) => {
    const cache = new MultiTierCache<string>({
      writeStrategy,
      l1: { type, compressionAlgorithm: 'gzip', compressionThreshold: 100 },
    });
    try {
      const old = 'stale'.repeat(1000);
      const pending = cache.setMany(
        new Map([
          ['a', old],
          ['b', old],
          ['c', old],
        ])
      );
      await Promise.all([pending, cache.set('a', 'new'), cache.delete('b')]);
      await cache.sync();
      for (const tier of [cache.getL1(), cache.getL2()]) {
        expect((await tier.get('a'))?.length).toBe(3);
        expect((await tier.get('b'))?.length).toBeUndefined();
        expect(await tier.get('c')).toBe(old);
      }
    } finally {
      await cache.dispose();
    }
  });

  it.each(['single', 'batch'])('a refused %s overflow does not revoke an admitted batch', async (mode) => {
    const cache = new MultiTierCache<string>({ writeStrategy, trackL2Tags: true });
    try {
      const tags = Array.from({ length: 50_000 }, (_, i) => 'tag:' + i);
      const original = cache.setMany(new Map([['a', 'first']]), { tags });
      const options = { tags: ['replacement'] };
      const denied =
        mode === 'single' ? cache.set('a', 'denied', options) : cache.setMany(new Map([['a', 'denied']]), options);
      await expect(denied).rejects.toThrow('pending write');
      await original;
      await cache.sync();
      expect(await cache.getL2().get('a')).toBe('first');
      expect(cache.getL2TagStats()).toMatchObject({ reserved: 0, pairs: 50_000 });
    } finally {
      await cache.dispose();
    }
  });

  it('retires unfinished compression when a sibling rejects the batch', async () => {
    const cache = new MultiTierCache<unknown>({
      writeStrategy,
      l1: { compressionAlgorithm: 'gzip', compressionThreshold: 100 },
    });
    const writes = vi.spyOn(cache.getL1(), 'set');
    try {
      const old = 'stale'.repeat(1000);
      const broken = {
        old,
        toJSON() {
          throw Error('cannot encode');
        },
      };
      await expect(
        cache.setMany(
          new Map<string, unknown>([
            ['slow', old],
            ['failed', broken],
          ])
        )
      ).rejects.toThrow('cannot encode');
      await cache.delete('slow');
      // Wait for the actual gzip operation, independently of Promise.all's rejection.
      await writes.mock.results[0]!.value;
      expect(await cache.get('slow')).toBeUndefined();
    } finally {
      writes.mockRestore();
      await cache.dispose();
    }
  });
});
