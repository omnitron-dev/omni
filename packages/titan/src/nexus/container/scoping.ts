/**
 * Scope management for Nexus DI Container
 *
 * Handles singleton, transient, scoped, and request-scoped instance management.
 *
 * @internal
 * @since 0.1.0
 */

import { Scope, ResolutionContext } from '../types.js';
import type { Registration } from './types.js';
import type { ContainerStore } from './store.js';
import { LifecycleEvent } from '../lifecycle.js';

/**
 * ScopingService handles scope management and instance caching.
 *
 * NX-9: everything the service needs — the instance caches, the lifecycle
 * manager, and the `createInstance` hook back into the container — is supplied
 * once via the injected {@link ContainerStore} instead of being threaded through
 * every method as positional arguments. Only `context` (per-resolution) is
 * passed per call.
 */
export class ScopingService {
  constructor(
    private readonly store: Pick<
      ContainerStore,
      'instances' | 'scopedInstances' | 'lifecycleManager' | 'createInstance' | 'getCacheGeneration'
    >
  ) {}

  /** Shared by sync resolution, async work in progress and completed instances. */
  static scopeId(scope: Scope, context: ResolutionContext): string | undefined {
    if (scope === Scope.Scoped) return context.metadata?.['scopeId'] || 'default';
    if (scope === Scope.Request) return context.metadata?.['scopeId'] || context.metadata?.['requestId'] || undefined;
    return undefined;
  }

  /**
   * Resolve with scope management
   */
  resolveWithScope<T>(registration: Registration, context: ResolutionContext): T {
    if (registration.scope === Scope.Singleton) return this.resolveSingleton(registration);
    const scopeId = ScopingService.scopeId(registration.scope, context);
    // Transients and requests outside a request context have no cache.
    if (scopeId === undefined) return this.store.createInstance(registration);
    return this.resolveScoped(registration, scopeId);
  }

  /**
   * Resolve singleton
   */
  private resolveSingleton<T>(registration: Registration): T {
    const { instances, lifecycleManager } = this.store;

    // Explicit multi values have historically stayed caller-owned. Putting
    // them into instances would also make the container dispose them.
    if (registration.options?.multi && 'useValue' in registration.provider) {
      return (registration.provider as any).useValue;
    }

    // Check if instance already exists in registration
    if (registration.instance !== undefined) {
      // Emit cache hit for singleton reuse
      lifecycleManager.emitSync(LifecycleEvent.CacheHit, {
        token: registration.token,
      });
      return registration.instance;
    }

    const key = registration.cacheKey ?? registration.token;
    if (instances.has(key)) {
      lifecycleManager.emitSync(LifecycleEvent.CacheHit, { token: registration.token });
      return instances.get(key);
    }

    const generation = this.store.getCacheGeneration();
    const instance = this.store.createInstance(registration);
    if (generation !== this.store.getCacheGeneration()) return instance;
    registration.instance = instance;
    instances.set(key, instance);
    return instance;
  }

  /**
   * Resolve scoped
   */
  private resolveScoped<T>(registration: Registration, scopeId: string): T {
    const { scopedInstances } = this.store;

    // Each scope maintains its own instances - don't share with parent
    if (!scopedInstances.has(scopeId)) {
      scopedInstances.set(scopeId, new Map());
    }

    const scopeCache = scopedInstances.get(scopeId)!;
    const key = registration.cacheKey ?? registration.token;
    if (scopeCache.has(key)) {
      return scopeCache.get(key);
    }

    const instance = this.store.createInstance(registration);
    scopeCache.set(key, instance);

    return instance;
  }
}
