/**
 * ScopingService + ContainerStore (NX-9)
 *
 * Locks in the store-injection contract: the service reads the container's
 * shared caches, lifecycle, and the `createInstance` hook from its injected
 * ContainerStore rather than from positional arguments — only `context` is
 * passed per call.
 */
import { describe, it, expect, vi } from 'vitest';
import { ScopingService } from '../../src/nexus/container/scoping.js';
import type { Registration } from '../../src/nexus/container/types.js';
import { LifecycleManager } from '../../src/nexus/lifecycle.js';
import { createToken } from '../../src/nexus/token.js';
import { Scope } from '../../src/nexus/types.js';

function makeStore(createInstance: (r: Registration) => any) {
  return {
    instances: new Map(),
    scopedInstances: new Map(),
    lifecycleManager: new LifecycleManager(),
    getCacheGeneration: () => 0,
    createInstance,
  };
}

function reg(scope: Scope, name: string): Registration {
  return {
    token: createToken(name),
    provider: { useFactory: () => ({}) } as any,
    options: {},
    scope,
  };
}

describe('ScopingService + ContainerStore (NX-9)', () => {
  it('caches a singleton in store.instances (created once)', () => {
    const create = vi.fn(() => ({ id: 1 }));
    const store = makeStore(create);
    const svc = new ScopingService(store);
    const r = reg(Scope.Singleton, 'Svc');

    const a = svc.resolveWithScope(r, {} as any);
    const b = svc.resolveWithScope(r, {} as any);

    expect(a).toBe(b);
    expect(create).toHaveBeenCalledTimes(1);
    expect(store.instances.get(r.token)).toBe(a);
  });

  it('creates a transient every time, never caching', () => {
    const create = vi.fn(() => ({}));
    const store = makeStore(create);
    const svc = new ScopingService(store);
    const r = reg(Scope.Transient, 'T');

    svc.resolveWithScope(r, {} as any);
    svc.resolveWithScope(r, {} as any);

    expect(create).toHaveBeenCalledTimes(2);
    expect(store.instances.size).toBe(0);
  });

  it('isolates scoped instances per scopeId in store.scopedInstances', () => {
    const create = vi.fn(() => ({}));
    const store = makeStore(create);
    const svc = new ScopingService(store);
    const r = reg(Scope.Scoped, 'S');

    const ctxA = { metadata: { scopeId: 'A' } } as any;
    const ctxB = { metadata: { scopeId: 'B' } } as any;

    const a1 = svc.resolveWithScope(r, ctxA);
    const a2 = svc.resolveWithScope(r, ctxA); // same scope → cached
    const b1 = svc.resolveWithScope(r, ctxB); // other scope → fresh

    expect(a1).toBe(a2);
    expect(b1).not.toBe(a1);
    expect(create).toHaveBeenCalledTimes(2);
    expect(store.scopedInstances.get('A')!.get(r.token)).toBe(a1);
    expect(store.scopedInstances.get('B')!.get(r.token)).toBe(b1);
  });

  it('request scope with no request context falls back to transient', () => {
    const create = vi.fn(() => ({}));
    const store = makeStore(create);
    const svc = new ScopingService(store);
    const r = reg(Scope.Request, 'R');

    svc.resolveWithScope(r, { metadata: {} } as any);
    svc.resolveWithScope(r, { metadata: {} } as any);

    expect(create).toHaveBeenCalledTimes(2);
    expect(store.scopedInstances.size).toBe(0);
  });

  it('uses requestId when scopeId is absent and gives scopeId precedence', () => {
    const create = vi.fn(() => ({}));
    const store = makeStore(create);
    const svc = new ScopingService(store);
    const r = reg(Scope.Request, 'Request');
    const resolve = (requestId: string, scopeId?: string) =>
      svc.resolveWithScope(r, { metadata: { requestId, scopeId } } as any);

    const a = resolve('A');
    const b = resolve('B');
    expect(a).not.toBe(b);
    expect(resolve('A')).toBe(a);
    expect(resolve('B')).toBe(b);
    const scoped = resolve('A', 'shared');
    expect(scoped).not.toBe(a);
    expect(resolve('B', 'shared')).toBe(scoped);
    expect(create).toHaveBeenCalledTimes(3);
    expect(store.scopedInstances.has('default')).toBe(false);
  });
});
