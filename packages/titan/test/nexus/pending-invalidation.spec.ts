import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Container, ContainerDisposedError, Scope, createAsyncToken, createToken } from '../../src/nexus/index.js';

function delayed<T>() {
  const started = Promise.withResolvers<void>();
  const result = Promise.withResolvers<T>();
  return { start: () => { started.resolve(); return result.promise; }, started: started.promise, resolve: result.resolve };
}

afterEach(() => { vi.useRealTimers(); });

describe.each([Scope.Singleton, Scope.Scoped, Scope.Request])('pending resolution in %s', scope => {
  it.each(['old-first', 'old-last'])('keeps the replacement after clearCache (%s)', async order => {
    const root = new Container();
    const first = delayed<object>();
    const second = delayed<object>();
    const token = createAsyncToken<object>('version');
    const build = vi.fn().mockImplementationOnce(first.start).mockImplementationOnce(second.start);
    root.register(token, { useFactory: build, async: true, scope });
    const target = scope === Scope.Singleton ? root : root.createScope();
    const a = { id: 'A' };
    const b = { id: 'B' };
    try {
      const old = target.resolveAsync(token);
      await first.started;
      target.clearCache();
      const current = target.resolveAsync(token);
      await second.started;
      if (order === 'old-last') {
        second.resolve(b);
        expect(await current).toBe(b);
      }
      first.resolve(a);
      expect(await old).toBe(a);
      const joined = target.resolveAsync(token);
      second.resolve(b);
      expect(await joined).toBe(b);
      expect(await current).toBe(b);
      expect(await target.resolveAsync(token)).toBe(b);
      expect(build).toHaveBeenCalledTimes(2);
    } finally {
      first.resolve(a);
      second.resolve(b);
      if (target !== root) await target.dispose();
      await root.dispose();
    }
  });
});

it('does not populate the cache after an abandoned batch and a clear', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const c = new Container();
  const pending = delayed<string>();
  const token = createAsyncToken<string>('timed-out');
  c.register(token, { async: true, useFactory: vi.fn().mockImplementationOnce(pending.start).mockResolvedValue('fresh') });
  const batch = expect(c.resolveBatch([token], { timeout: 10 })).rejects.toMatchObject({
    details: { operation: 'batch resolution', timeout: 10 },
  });
  await pending.started;
  await vi.advanceTimersByTimeAsync(10);
  await batch;
  c.clearCache();
  expect(await c.resolveAsync(token)).toBe('fresh');
  pending.resolve('stale');
  await vi.advanceTimersByTimeAsync(0);
  expect(await c.resolveAsync(token)).toBe('fresh');
  await c.dispose();
});

it('keeps a retired instance usable for its original subscriber and disposes it once', async () => {
  const c = new Container();
  const token = createAsyncToken<object>('resource');
  const pending = delayed<void>();
  const a = { onInit: pending.start, onDestroy: vi.fn() };
  const b = { dispose: vi.fn() };
  c.register(token, { async: true, useFactory: vi.fn().mockResolvedValueOnce(a).mockResolvedValue(b) });
  const old = c.resolveAsync(token);
  await pending.started;
  c.clearCache();
  expect(await c.resolveAsync(token)).toBe(b);
  pending.resolve();
  expect(await old).toBe(a);
  expect(a.onDestroy).not.toHaveBeenCalled();
  await c.dispose();
  expect(a.onDestroy).toHaveBeenCalledTimes(1);
  expect(b.dispose).toHaveBeenCalledTimes(1);
});

it.each(['factory', 'init'])('cleans up a late %s after container disposal', async phase => {
  const c = new Container();
  const token = createAsyncToken<object>('late');
  const pending = delayed<void>();
  const resource = {
    onInit: vi.fn(async () => { if (phase === 'init') await pending.start(); }),
    dispose: vi.fn(),
  };
  c.register(token, { async: true, useFactory: async () => {
    if (phase === 'factory') await pending.start();
    return resource;
  } });
  const old = c.resolveAsync(token);
  await pending.started;
  await c.dispose();
  pending.resolve();
  await expect(old).rejects.toBeInstanceOf(ContainerDisposedError);
  expect(resource.onInit).toHaveBeenCalledTimes(phase === 'init' ? 1 : 0);
  expect(resource.dispose).toHaveBeenCalledTimes(1);
  expect(c.getMetadata()).toMatchObject({ cached: 0, scopes: 0 });
});

it('rejects a stopped lifetime after restart and skips further initialization', async () => {
  const c = new Container();
  const pending = delayed<void>();
  const token = createAsyncToken<object>('restart');
  const old = { onInit: pending.start, initialize: vi.fn(), dispose: vi.fn() };
  const next = { onInit: vi.fn(), dispose: vi.fn() };
  c.register(token, { async: true, useFactory: vi.fn().mockResolvedValueOnce(old).mockResolvedValue(next) });
  const previous = c.resolveAsync(token);
  await pending.started;
  await c.destroyInstances();
  await c.initialize();
  expect(await c.resolveAsync(token)).toBe(next);
  pending.resolve();
  await expect(previous).rejects.toBeInstanceOf(ContainerDisposedError);
  expect(old.initialize).not.toHaveBeenCalled();
  expect(old.dispose).toHaveBeenCalledTimes(1);
  expect(next.dispose).not.toHaveBeenCalled();
  expect(await c.resolveAsync(token)).toBe(next);
  await c.dispose();
  expect(next.dispose).toHaveBeenCalledTimes(1);
  expect(old.dispose).toHaveBeenCalledTimes(1);
});

it('preserves the original failed initialization and cleans its late resource after disposal', async () => {
  const c = new Container();
  const token = createAsyncToken<object>('failed-init');
  const pending = delayed<void>();
  const resource = {
    onInit: async () => {
      await pending.start();
      throw Error('init failed');
    },
    onDestroy: vi.fn(),
  };
  c.register(token, { async: true, useFactory: async () => resource });
  const old = c.resolveAsync(token);
  await pending.started;
  await c.dispose();
  pending.resolve();
  await expect(old).rejects.toThrow('init failed');
  expect(resource.onDestroy).toHaveBeenCalledTimes(1);
});

it('keeps a second child independent while a request scope is cleared', async () => {
  const root = new Container();
  const a = root.createScope();
  const b = root.createScope();
  const pending = delayed<object>();
  const token = createAsyncToken<object>('scoped');
  const one = { dispose: vi.fn() };
  const two = { dispose: vi.fn() };
  const three = { dispose: vi.fn() };
  root.register(token, {
    scope: Scope.Request,
    async: true,
    useFactory: vi.fn().mockImplementationOnce(pending.start).mockResolvedValueOnce(two).mockResolvedValue(three),
  });
  const old = a.resolveAsync(token);
  await pending.started;
  expect(await b.resolveAsync(token)).toBe(two);
  a.clearCache();
  expect(await a.resolveAsync(token)).toBe(three);
  pending.resolve(one);
  expect(await old).toBe(one);
  expect(await b.resolveAsync(token)).toBe(two);
  expect(await a.resolveAsync(token)).toBe(three);
  await a.dispose();
  expect(one.dispose).toHaveBeenCalledTimes(1);
  expect(three.dispose).toHaveBeenCalledTimes(1);
  expect(two.dispose).not.toHaveBeenCalled();
  await b.dispose();
  expect(two.dispose).toHaveBeenCalledTimes(1);
  await root.dispose();
});

it('tracks an ordinary function returning a late promise without an explicit async flag', async () => {
  const c = new Container();
  const pending = delayed<object>();
  const token = createToken<object>('ordinary');
  const a = { dispose: vi.fn() };
  c.register(token, { useFactory: () => pending.start() });
  const old = c.resolveAsync(token);
  await pending.started;
  await c.dispose();
  pending.resolve(a);
  await expect(old).rejects.toBeInstanceOf(ContainerDisposedError);
  expect(a.dispose).toHaveBeenCalledTimes(1);
});

it.each(['factory', 'init'])('does not dispose an object reclaimed by a restart during late %s', async phase => {
  const c = new Container();
  const token = createAsyncToken<object>('reused');
  const previous = delayed<void>();
  const next = delayed<void>();
  let first = true;
  const shared = {
    onInit: () => first ? previous.start() : next.start(),
    dispose: vi.fn(),
  };
  c.register(token, { async: true, useFactory: async () => {
    if (first && phase === 'factory') await previous.start();
    return shared;
  } });
  const old = c.resolveAsync(token);
  await previous.started;
  await c.destroyInstances();
  await c.initialize();
  first = false;
  const fresh = c.resolveAsync(token);
  await next.started;
  previous.resolve();
  await expect(old).rejects.toBeInstanceOf(ContainerDisposedError);
  expect(shared.dispose).not.toHaveBeenCalled();
  next.resolve();
  expect(await fresh).toBe(shared);
  expect(await c.resolveAsync(token)).toBe(shared);
  await c.dispose();
  expect(shared.dispose).toHaveBeenCalledTimes(1);
});

it.each(['before', 'after'])('retains cleanup when the restart fails %s the retired initialization settles', async order => {
  const c = new Container();
  const token = createAsyncToken<object>('failed-restart');
  const previous = delayed<void>();
  const next = delayed<void>();
  const shared = {
    onInit: vi.fn().mockImplementationOnce(previous.start).mockImplementationOnce(async () => {
      await next.start();
      throw Error('restart failed');
    }),
    dispose: vi.fn(),
  };
  c.register(token, { async: true, useFactory: async () => shared });
  const old = c.resolveAsync(token);
  await previous.started;
  await c.destroyInstances();
  await c.initialize();
  const fresh = c.resolveAsync(token);
  await next.started;
  if (order === 'after') {
    previous.resolve();
    await expect(old).rejects.toBeInstanceOf(ContainerDisposedError);
    expect(shared.dispose).not.toHaveBeenCalled();
  }
  next.resolve();
  await expect(fresh).rejects.toThrow('restart failed');
  if (order === 'before') {
    previous.resolve();
    await expect(old).rejects.toBeInstanceOf(ContainerDisposedError);
  }
  expect(c.getMetadata().cached).toBe(0);
  await c.dispose();
  expect(shared.dispose).toHaveBeenCalledTimes(1);
});

it.each(['dispose', 'retry'])('handles a retired factory returning after a failed restart and %s', async order => {
  const c = new Container();
  const token = createAsyncToken<object>('reclaimed');
  const original = delayed<object>();
  const shared = {
    onInit: vi.fn().mockRejectedValueOnce(Error('restart failed')).mockResolvedValue(undefined),
    dispose: vi.fn(),
  };
  c.register(token, { async: true, useFactory: vi.fn().mockImplementationOnce(original.start).mockResolvedValue(shared) });
  const old = c.resolveAsync(token);
  await original.started;
  await c.destroyInstances();
  await c.initialize();
  await expect(c.resolveAsync(token)).rejects.toThrow('restart failed');
  if (order === 'dispose') await c.dispose();
  else expect(await c.resolveAsync(token)).toBe(shared);
  original.resolve(shared);
  await expect(old).rejects.toBeInstanceOf(ContainerDisposedError);
  if (order === 'retry') {
    expect(shared.dispose).not.toHaveBeenCalled();
    await c.dispose();
  }
  expect(shared.dispose).toHaveBeenCalledTimes(1);
});

it('preserves a value instance and its original hook contract across a clear', async () => {
  const c = new Container();
  const token = createToken<object>('value');
  const shared = { onInit: vi.fn(), dispose: vi.fn() };
  c.register(token, { useValue: shared });
  expect(await c.resolveAsync(token)).toBe(shared);
  expect(shared.onInit).toHaveBeenCalledTimes(1);
  c.clearCache();
  await c.initialize();
  expect(c.resolve(token)).toBe(shared);
  expect(shared.onInit).toHaveBeenCalledTimes(1);
  await c.dispose();
  expect(shared.dispose).toHaveBeenCalledTimes(1);
});

it('leaves the parent singleton in flight when only its child is cleared', async () => {
  const root = new Container();
  const child = root.createScope();
  const token = createAsyncToken<object>('parent');
  const pending = delayed<object>();
  const build = vi.fn(pending.start);
  const shared = { dispose: vi.fn() };
  root.register(token, { scope: Scope.Singleton, async: true, useFactory: build });
  const before = child.resolveAsync(token);
  await pending.started;
  child.clearCache();
  const after = child.resolveAsync(token);
  pending.resolve(shared);
  expect(await before).toBe(shared);
  expect(await after).toBe(shared);
  expect(await root.resolveAsync(token)).toBe(shared);
  expect(build).toHaveBeenCalledTimes(1);
  await child.dispose();
  expect(shared.dispose).not.toHaveBeenCalled();
  await root.dispose();
  expect(shared.dispose).toHaveBeenCalledTimes(1);
});
