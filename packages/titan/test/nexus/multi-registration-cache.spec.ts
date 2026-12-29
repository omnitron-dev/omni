import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { Container, Scope, createMultiToken, createToken } from '../../src/nexus/index.js';

describe('Multi-provider cache identity', () => {
  it('keeps explicit multi values caller-owned across cache invalidation', async () => {
    const container = new Container();
    const token = createToken<{ dispose(): void }>('borrowed');
    const value = { dispose: vi.fn() };
    container.register(token, { useValue: value }, { multi: true });
    expect(container.resolveAll(token)[0]).toBe(value);
    container.clearCache();
    expect(container.resolveMany(token)[0]).toBe(value);
    await container.dispose();
    expect(value.dispose).not.toHaveBeenCalled();
  });

  it('does not republish a singleton when its factory clears the cache synchronously', async () => {
    const container = new Container();
    const token = createMultiToken<object>('reentrant');
    const create = vi.fn().mockImplementationOnce(() => {
      container.clearCache();
      return { version: 'old' };
    }).mockReturnValue({ version: 'new' });
    container.register(token, { useFactory: create });
    expect(container.resolveMany(token)).toEqual([{ version: 'old' }]);
    expect(container.resolveAll(token)).toEqual([{ version: 'new' }]);
    expect(container.resolveMany(token)).toEqual([{ version: 'new' }]);
    expect(create).toHaveBeenCalledTimes(2);
    await container.dispose();
  });

  it('returns each value in registration order without requiring a second multi flag', async () => {
    const container = new Container();
    const token = createMultiToken<number>('numbers');
    container.register(token, { useValue: 0 });
    container.register(token, { useValue: 2 });
    expect(container.resolveAll(token)).toEqual([0, 2]);
    container.register(token, { useValue: 3 });
    expect(container.resolveMany(token)).toEqual([0, 2, 3]);
    expect(container.resolveAll(token)).toEqual([0, 2, 3]);
    container.clearCache();
    expect(container.resolveAll(token)).toEqual([0, 2, 3]);
    await container.dispose();
  });

  it.each([true, false])('reuses only the matching singleton factory until invalidation (explicit multi %s)', async (explicit) => {
    const container = new Container();
    type Item = { name: string; dispose(): void };
    const token = explicit ? createToken<Item>('items') : createMultiToken<Item>('items');
    const options = { multi: explicit };
    const dispose = vi.fn();
    const a = vi.fn(() => ({ name: 'a', dispose }));
    const b = vi.fn(() => ({ name: 'b', dispose }));
    container.register(token, { useFactory: a }, options);
    container.register(token, { useFactory: b }, options);

    const first = container.resolveAll(token);
    expect(first.map((item) => item.name)).toEqual(['a', 'b']);
    expect(container.resolve(token)).toBe(first[0]);
    expect(await container.resolveAsync(token)).toBe(first[0]);
    const repeat = container.resolveMany(token);
    expect(repeat[0]).toBe(first[0]);
    expect(repeat[1]).toBe(first[1]);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);

    container.clearCache();
    const primary = await container.resolveAsync(token);
    const fresh = container.resolveAll(token);
    expect(fresh[0]).toBe(primary);
    expect(fresh[0]).not.toBe(first[0]);
    expect(fresh[1]).not.toBe(first[1]);
    expect(a).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenCalledTimes(2);
    await container.dispose();
    expect(dispose).toHaveBeenCalledTimes(4);
  });

  it.each([Scope.Scoped, Scope.Request])('keeps inherited %s providers separate in each child', async (scope) => {
    const container = new Container();
    const token = createMultiToken<{ name: string }>('scoped');
    container.register(token, { useFactory: () => ({ name: 'a' }), scope });
    container.register(token, { useFactory: () => ({ name: 'b' }), scope });
    const child = container.createScope();
    const sibling = container.createScope();
    const first = child.resolveAll(token);
    expect(first.map((item) => item.name)).toEqual(['a', 'b']);
    expect(child.resolve(token)).toBe(first[0]);
    expect(await child.resolveAsync(token)).toBe(first[0]);
    expect(child.resolveMany(token)[1]).toBe(first[1]);
    const other = sibling.resolveAll(token);
    expect(other[0]).not.toBe(first[0]);
    expect(other[1]).not.toBe(first[1]);
    child.clearCache();
    const fresh = child.resolveAll(token);
    expect(fresh[0]).not.toBe(first[0]);
    expect(fresh[1]).not.toBe(first[1]);
    expect(sibling.resolveAll(token)[1]).toBe(other[1]);

    child.register(token, { useFactory: () => ({ name: 'local' }), scope });
    expect(child.resolveMany(token).map((item) => item.name)).toEqual(['local']);
    expect(child.resolveAll(token).map((item) => item.name)).toEqual(['local', 'a', 'b']);
    expect(child.resolveAll(token)[1]).toBe(fresh[0]);
    await child.dispose();
    await sibling.dispose();
    await container.dispose();
  });

  it('keeps the first singleton when extending a single registration and recreates transients', async () => {
    const container = new Container();
    const token = createToken<object>('extended');
    const factory = vi.fn(() => ({}));
    container.register(token, { useFactory: factory });
    const first = container.resolve(token);
    container.register(token, { useFactory: factory }, { multi: true });
    container.register(token, { useFactory: factory, scope: Scope.Transient }, { multi: true });
    const all = container.resolveAll(token);
    const repeat = container.resolveMany(token);
    expect(all[0]).toBe(first);
    expect(all[1]).not.toBe(first);
    expect(repeat[1]).toBe(all[1]);
    expect(repeat[2]).not.toBe(all[2]);
    expect(factory).toHaveBeenCalledTimes(4);
    await container.dispose();
  });

  it('shares inherited singletons while the child owns its own scoped resource', async () => {
    const container = new Container();
    const token = createMultiToken<{ dispose(): void }>('mixed');
    const singleton = vi.fn();
    const scoped = vi.fn();
    container.register(token, { useFactory: () => ({ dispose: singleton }) });
    container.register(token, { useFactory: () => ({ dispose: scoped }), scope: Scope.Scoped });
    const child = container.createScope();
    const resources = child.resolveMany(token);
    expect(resources[0]).toBe(container.resolve(token));
    expect(child.resolveAll(token)[1]).toBe(resources[1]);
    await child.dispose();
    expect(scoped).toHaveBeenCalledTimes(1);
    expect(singleton).not.toHaveBeenCalled();
    await container.dispose();
    expect(singleton).toHaveBeenCalledTimes(1);
    expect(scoped).toHaveBeenCalledTimes(1);
  });

  it('does not let a successful sibling mask a failed factory', async () => {
    const container = new Container();
    const token = createMultiToken<number>('partial');
    container.register(token, { useFactory: () => 1 });
    container.register(token, {
      useFactory: () => {
        throw new Error('unavailable');
      },
    });
    container.register(token, { useFactory: () => 3 });
    expect(container.resolveAll(token)).toEqual([1, 3]);
    expect(() => container.resolveMany(token)).toThrow();
    await container.dispose();
  });
});
