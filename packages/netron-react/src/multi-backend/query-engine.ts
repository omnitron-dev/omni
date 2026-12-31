/**
 * MultiBackendQueryEngine — owns the QueryCache + MutationCache
 * for an app wired via `<MultiBackendProvider>`, presenting the
 * narrow `NetronReactClient` interface that the data-fetching
 * hooks (`useQuery`, `useMutation`, `useInfiniteQuery`,
 * `useBackendQuery`, `useBackendMutation`, …) call into.
 *
 * Why this exists: `<NetronProvider>` ships a full `NetronReact-
 * Client` that bundles connection + cache + auth. `<MultiBackend-
 * Provider>` instead receives a `MultiBackendClient` from
 * `@omnitron-dev/netron-browser` that knows how to invoke services
 * across multiple backends but has no cache of its own. Before
 * this engine landed, mounting `useQuery` underneath `<MultiBackend-
 * Provider>` threw `useNetronClient must be used within a
 * NetronProvider` — the multi-backend hooks were effectively
 * unusable without nesting two providers and double-instantiating
 * the cache.
 *
 * The engine is a focused adapter, not a copy of NetronReactClient:
 *   - Holds the single shared QueryCache + MutationCache for the
 *     app, so every component (single-backend or multi-backend)
 *     reads/writes the same store.
 *   - Provides `getQueryCache()` / `getMutationCache()` /
 *     `invalidateQueries()` / `on('reconnect', …)` — the exact
 *     contract `useQuery` + `useMutation` consume.
 *   - Stays transport-agnostic: connection lifecycle still lives
 *     on the wrapped `IMultiBackendClient`, and reconnect events
 *     are forwarded from there.
 *
 * `MultiBackendProvider` creates one for its current client and provides it
 * in `NetronContext` so downstream hooks read it via the standard
 * `useNetronClient()` path — no special-case branches in the
 * hooks themselves.
 */

import { QueryCache } from '../cache/query-cache.js';
import type { QueryLimits } from '../cache/query-scheduler.js';
import { MutationCache } from '../cache/mutation-cache.js';
import type { EventHandler as SubscriptionHandler, QueryFilters, QueryKey } from '../core/types.js';
import type { IMultiBackendClient, BackendSchema, BackendClient, WebSocketClient } from '@omnitron-dev/netron-browser';
import { SubscriptionManager, type SubscriptionObserver } from '../cache/subscription-manager.js';
import type { NetronReactClient } from '../core/client.js';

export interface MultiBackendQueryEngineConfig extends QueryLimits {
  /** Soft cap on cached entries before LRU eviction kicks in. */
  maxEntries?: number;
  /** Default GC duration for un-observed entries, in ms. */
  defaultCacheTime?: number;
}

/** Minimal event handler signature compatible with
 *  `NetronReactClient.on()` — only `reconnect` is consumed by the
 *  hooks today, but keep the type loose for forward-compat. */
type EngineEvent = 'reconnect';
type EventHandler = () => void;

/**
 * Cache + lifecycle facade behind `<MultiBackendProvider>`. The
 * surface it exposes deliberately mirrors `NetronReactClient` for
 * the subset of methods the data-fetching hooks read, so the
 * hooks themselves can stay client-agnostic.
 */
export class MultiBackendQueryEngine<T extends BackendSchema = BackendSchema> {
  readonly multiClient: IMultiBackendClient<T>;
  private readonly queryCache: QueryCache;
  private readonly mutationCache: MutationCache;
  private readonly listeners = new Map<EngineEvent, Set<EventHandler>>();
  private readonly transportUnsubs: Array<() => void> = [];
  private readonly subscriptions = new Map<WebSocketClient, SubscriptionManager>();
  private readonly waiting = new Set<() => void>();

  constructor(multiClient: IMultiBackendClient<T>, config: MultiBackendQueryEngineConfig = {},
    private readonly onScopeReset?: () => void) {
    this.multiClient = multiClient;
    this.queryCache = new QueryCache({
      maxConcurrent: config.maxConcurrent,
      maxQueued: config.maxQueued,
      maxEntries: config.maxEntries ?? 1000,
      defaultCacheTime: config.defaultCacheTime ?? 5 * 60 * 1000,
    });
    this.mutationCache = new MutationCache();
  }

  // --------------------------------------------------------------------
  // Cache accessors — required by useQuery / useMutation
  // --------------------------------------------------------------------

  getQueryCache(): QueryCache {
    return this.queryCache;
  }

  /** Use the selected pool transport. A lazy backend owns its first connection. */
  subscribe<TData>(event: string, handler: SubscriptionHandler<TData>, observer: SubscriptionObserver = {}): () => void {
    const { backend } = observer;
    if (!backend) throw Error('Select a WebSocket backend for this subscription');
    const selected = this.multiClient.backend(backend) as Partial<Pick<BackendClient, 'getTransportType' | 'getClient' | 'on'>>;
    if (selected.getTransportType?.() !== 'websocket' || !selected.getClient || !selected.on)
      throw Error('A WebSocket backend is required for subscriptions');
    const attach = (socket: WebSocketClient) => {
      let manager = this.subscriptions.get(socket);
      if (!manager) {
        manager = new SubscriptionManager(socket);
        this.subscriptions.set(socket, manager);
      }
      return manager.subscribe(event, handler, observer);
    };
    const initialSocket = selected.getClient();
    if (initialSocket && 'runTask' in initialSocket) return attach(initialSocket);
    // No socket has been created yet. After its first handshake the manager
    // alone handles disconnects, retries and the shared event registration.
    let stop: (() => void) | undefined;
    const cancel = selected.on('connect', () => {
      const socket = selected.getClient?.();
      if (!socket || !('runTask' in socket) || !this.waiting.delete(cancel)) return;
      cancel();
      stop = attach(socket);
    });
    this.waiting.add(cancel);
    return () => {
      if (this.waiting.delete(cancel)) cancel();
      stop?.();
    };
  }

  prefetchQuery<TData>(queryKey: QueryKey, fetcher: (signal: AbortSignal) => Promise<TData>,
    options?: { staleTime?: number }): Promise<void> {
    return this.queryCache.prefetch(queryKey, fetcher, options?.staleTime);
  }

  getQueryScopeRevision(): number {
    return this.queryCache.getScopeRevision();
  }

  resetQueryScope(): void {
    this.queryCache.resetScope();
    this.mutationCache.clear();
    this.onScopeReset?.();
  }

  getMutationCache(): MutationCache {
    return this.mutationCache;
  }

  /**
   * Keep cached data visible but mark it stale. The next enabled mount or
   * explicit refetch reads a fresh value, even with an infinite stale time.
   */
  async invalidateQueries(filters?: QueryFilters): Promise<void> {
    this.queryCache.invalidateAll(filters);
  }

  /** Remove matching results and detach their requests while keeping mounted observers. */
  removeQueries(filters?: QueryFilters): void {
    this.queryCache.removeAll(filters);
  }

  /** Clear this provider's query and mutation caches without touching the transport. */
  clear(): void {
    this.queryCache.clear();
    this.mutationCache.clear();
  }

  /**
   * Read data directly out of the cache. Returns `undefined` for
   * unknown keys. Mirrors TanStack's `queryClient.getQueryData()` —
   * useful for optimistic-update flows where the caller wants a
   * snapshot before applying an in-flight mutation.
   */
  getQueryData<TData>(queryKey: import('../core/types.js').QueryKey): TData | undefined {
    return this.queryCache.get<TData>(queryKey);
  }

  /**
   * Write a value into the cache, marking the entry as `success`
   * with a fresh `dataUpdatedAt`. Notifies every observer of the
   * key. Mirrors TanStack's `queryClient.setQueryData()` — useful
   * for optimistic updates and for post-mutation cache priming.
   *
   * Accepts either a direct value or an updater `(prev) => next`
   * to match TanStack's ergonomics for in-place patches.
   */
  setQueryData<TData>(
    queryKey: import('../core/types.js').QueryKey,
    updater: TData | ((prev: TData | undefined) => TData),
  ): void {
    const prev = this.queryCache.get<TData>(queryKey);
    const data = typeof updater === 'function'
      ? (updater as (prev: TData | undefined) => TData)(prev)
      : updater;
    this.queryCache.set(queryKey, data);
  }

  /**
   * Cancel any in-flight fetches that match the given filter.
   * Mirrors TanStack's `queryClient.cancelQueries()` — typical use
   * is to pre-empt a refetch that's about to overwrite an
   * optimistic write.
   */
  async cancelQueries(filters?: QueryFilters): Promise<void> {
    this.queryCache.cancelAll(filters);
  }

  // --------------------------------------------------------------------
  // Lifecycle events — required by useQuery (`refetchOnReconnect`)
  // --------------------------------------------------------------------

  /**
   * Subscribe to engine-level lifecycle events. The hook layer
   * only listens for `'reconnect'` today; when any backend in the
   * multi-backend pool fires its own reconnect event, we
   * re-broadcast here so every cached query can revalidate.
   */
  on(event: EngineEvent, handler: EventHandler): () => void {
    const first = this.listeners.size === 0;
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler);
    if (first) this.wireTransportEvents();
    return () => this.off(event, handler);
  }

  off(event: EngineEvent, handler: EventHandler): void {
    const handlers = this.listeners.get(event);
    if (handlers?.delete(handler) && handlers.size === 0) {
      this.listeners.delete(event);
      if (!this.listeners.size) this.unwireTransportEvents();
    }
  }

  emit(event: EngineEvent): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn();
      } catch {
        /* listener exceptions don't propagate */
      }
    }
  }

  /**
   * Bridge transport-level reconnect events from every backend in
   * the pool to a single engine-level signal. The hook layer
   * stays oblivious to which backend reconnected; from its
   * perspective "any reconnect" is enough to revalidate stale
   * queries.
   *
   * `IMultiBackendClient.on('reconnect', …)` aggregates per-
   * backend WS reconnects (HTTP-only backends are silently
   * skipped — they have no reconnect semantic). If the client
   * implementation predates the event API we degrade gracefully:
   * the engine still works, just without auto-reconnect refetch.
   */
  private wireTransportEvents(): void {
    const candidate = this.multiClient as unknown as {
      on?: (event: 'reconnect' | 'disconnect', handler: (backend: string) => void) => (() => void) | void;
    };
    if (typeof candidate.on !== 'function') return;
    const unsub = candidate.on('reconnect', () => this.emit('reconnect'));
    if (typeof unsub === 'function') {
      this.transportUnsubs.push(unsub);
    }
  }

  /**
   * Tear down everything we created — cache, mutation store,
   * listeners. Called by `MultiBackendProvider` on unmount.
   */
  destroy(): void {
    for (const cancel of this.waiting) cancel();
    this.waiting.clear();
    for (const manager of this.subscriptions.values()) manager.cleanup();
    this.subscriptions.clear();
    this.queryCache.destroy();
    this.mutationCache.clear();
    this.listeners.clear();
    this.unwireTransportEvents();
  }

  private unwireTransportEvents(): void {
    for (const unsub of this.transportUnsubs) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
    this.transportUnsubs.length = 0;
  }
}

/**
 * Cast helper — `NetronContext` is typed against
 * `NetronReactClient`, but the engine implements the same narrow
 * contract the hooks read. We cast at the provider boundary so
 * downstream `useNetronClient()` returns a useable value without
 * loosening the public type.
 */
export function asNetronReactClient(
  engine: MultiBackendQueryEngine<BackendSchema>,
): NetronReactClient {
  return engine as unknown as NetronReactClient;
}
