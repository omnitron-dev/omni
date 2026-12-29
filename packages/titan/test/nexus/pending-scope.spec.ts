import 'reflect-metadata';
import { expect, it, vi } from 'vitest';
import { Container, LifecycleEvent, Scope, createToken, type ResolutionContext } from '../../src/nexus/index.js';

it.each([Scope.Scoped, Scope.Request])('shares in-flight %s work only within its scope, including dependencies', async (scope) => {
  const container = new Container();
  const field = scope === Scope.Request ? 'requestId' : 'scopeId';
  let id = 'A';
  container.on(LifecycleEvent.BeforeResolve, ({ context }) => {
    context.metadata = { [field]: id };
  });
  const token = createToken<{ id: string }>('resource');
  const consumer = createToken<{ id: string }>('consumer');
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const create = vi.fn(async (context: ResolutionContext) => {
    started.resolve();
    await release.promise;
    return { id: context.metadata?.[field] as string };
  });
  container.register(token, { useFactory: create, scope, async: true, inject: [{ token: 'CONTEXT', type: 'context' }] });
  container.register(consumer, {
    useFactory: (resource: { id: string }) => resource,
    inject: [token],
    scope: Scope.Transient,
  });

  const a = container.resolveAsync(token);
  await started.promise;
  const sameA = container.resolveAsync(token);
  id = 'B';
  const b = container.resolveAsync(token);
  const viaB = container.resolveAsync(consumer);
  id = 'A';
  const viaA = container.resolveAsync(consumer);
  release.resolve();

  const [first, second] = await Promise.all([a, b]);
  expect(first.id).toBe('A');
  expect(second.id).toBe('B');
  expect(await sameA).toBe(first);
  expect(await viaA).toBe(first);
  expect(await viaB).toBe(second);
  expect(await container.resolveAsync(token)).toBe(first);
  id = 'B';
  expect(await container.resolveAsync(token)).toBe(second);
  expect(create).toHaveBeenCalledTimes(2);
  await container.dispose();
}, 2000);

it('does not cache or coalesce request providers without a request or scope', async () => {
  const container = new Container();
  const token = createToken<object>('request');
  const create = vi.fn(async () => ({}));
  container.register(token, { useFactory: create, async: true, scope: Scope.Request });
  const [a, b] = await Promise.all([container.resolveAsync(token), container.resolveAsync(token)]);
  expect(a).not.toBe(b);
  expect(await container.resolveAsync(token)).not.toBe(a);
  expect(create).toHaveBeenCalledTimes(3);
  expect(container.getMetadata().scopes).toBe(0);
  await container.dispose();
});

it('keeps a replacement joinable when a retired request finishes after clearCache()', async () => {
  const metadata = { requestId: 'A' };
  const container = new Container(undefined, { metadata });
  const token = createToken<object>('replace');
  const old = Promise.withResolvers<object>();
  const current = Promise.withResolvers<object>();
  const create = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  container.register(token, { scope: Scope.Request, useFactory: create, async: true });
  const retired = container.resolveAsync(token);
  container.clearCache();
  const replacement = container.resolveAsync(token);
  old.resolve({ state: 'retired' });
  expect(await retired).toEqual({ state: 'retired' });
  const join = container.resolveAsync(token);
  const fresh = { state: 'current' };
  current.resolve(fresh);
  expect(await replacement).toBe(fresh);
  expect(await join).toBe(fresh);
  expect(await container.resolveAsync(token)).toBe(fresh);
  expect(create).toHaveBeenCalledTimes(2);
  await container.dispose();
});

it('does not move a pending instance when metadata changes, and releases failed work', async () => {
  const metadata = { requestId: 'A' };
  const container = new Container(undefined, { metadata });
  const token = createToken<object>('mutable');
  const first = Promise.withResolvers<object>();
  const create = vi.fn()
    .mockReturnValueOnce(first.promise)
    .mockRejectedValueOnce(new Error('retry'))
    .mockResolvedValueOnce({ id: 'B' });
  container.register(token, { scope: Scope.Request, useFactory: create, async: true });
  const a = container.resolveAsync(token);
  metadata.requestId = 'B';
  first.resolve({ id: 'A' });
  const result = await a;
  await expect(container.resolveAsync(token)).rejects.toThrow('retry');
  expect(await container.resolveAsync(token)).toEqual({ id: 'B' });
  metadata.requestId = 'A';
  expect(await container.resolveAsync(token)).toBe(result);
  expect(create).toHaveBeenCalledTimes(3);
  await container.dispose();
});

it('clears only the child cache when parent and child use the same scope ID', async () => {
  const metadata = { scopeId: 'shared' };
  const parent = new Container(undefined, { metadata });
  const child = parent.createScope({ metadata });
  const token = createToken<object>('same-id');
  parent.register(token, { scope: Scope.Scoped, useFactory: () => ({}) });
  const parentValue = parent.resolve(token);
  const childValue = child.resolve(token);
  expect(parentValue).not.toBe(childValue);
  child.clearCache();
  expect(parent.resolve(token)).toBe(parentValue);
  expect(child.resolve(token)).not.toBe(childValue);
  await child.dispose();
  await parent.dispose();
});

it('invalidates nested lookups when a synchronous provider clears the current resolution tree', async () => {
  const container = new Container();
  const existing = createToken<number>('previous');
  const invalidating = createToken<number>('invalidating');
  const group = createToken<number[]>('group');
  let previous = 0;
  let version = 0;
  container.register(existing, { useFactory: () => ++previous });
  container.register(invalidating, {
    useFactory: () => {
      if (!version) container.clearCache();
      return ++version;
    },
  });
  container.register(group, {
    useFactory: () => [
      container.resolve(existing),
      container.resolve(invalidating),
      container.resolve(existing),
      container.resolve(invalidating),
    ],
  });
  expect(container.resolve(group)).toEqual([1, 1, 2, 2]);
  await container.dispose();
});
