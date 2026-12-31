/**
 * QueryCache - Manages query state and caching
 */

import type { NetronError } from '@omnitron-dev/netron-browser';
import { isAuthError } from '@omnitron-dev/netron-browser/middleware';
import type { DehydratedState, QueryKey, QueryRead, QueryStatus, QueryFilters, Query } from '../core/types.js';
import { matchQueryFilters, timeUtils } from './utils.js';
import { cacheKeyHash as hashQueryKey, isSensitiveKey, publicCacheHash } from './sensitive-key.js';
import { QueryScheduler, type QueryLimits } from './query-scheduler.js';

/**
 * Query cache configuration
 */
export interface QueryCacheConfig extends QueryLimits {
  /** Maximum number of entries */
  maxEntries?: number;
  /** Default cache time in ms */
  defaultCacheTime?: number;
  /** Enable garbage collection */
  gcEnabled?: boolean;
  /** GC interval in ms */
  gcInterval?: number;
}

/**
 * Internal query state
 */
interface QueryState<TData = unknown, TError = unknown> extends QueryRead {
  queryKey: QueryKey;
  queryHash: string;
  data: TData | undefined;
  error: TError | null;
  status: QueryStatus;
  dataUpdatedAt: number;
  errorUpdatedAt: number;
  readDenied?: boolean;
  isInvalidated: boolean;
  /** NR-13: effective `staleTime` (ms) captured from the fetching/writing
   *  observer, so `matchQueryFilters({ stale })` can compute staleness as
   *  `now > dataUpdatedAt + staleTime` instead of the old always-true
   *  `now > dataUpdatedAt`. `0` ⇒ immediately stale (TanStack default),
   *  `Infinity` ⇒ never stale. Undefined (legacy/SSR entries) ⇒ treated as 0. */
  staleTime?: number;
  fetchStatus: 'idle' | 'fetching' | 'paused';
  gcTimeout?: ReturnType<typeof setTimeout>;
  retainIndefinitely?: boolean;
  pending?: QueryFetch<TData>;
  fetchId?: symbol;
  abortController?: AbortController;
}

/** The same transport request can be observed by several mounted hooks. */
interface QueryFetch<TData> {
  promise: Promise<TData>;
  partial: boolean;
  retained: boolean;
  isCurrent(): boolean;
}

/**
 * Default configuration
 */
const DEFAULT_CONFIG = {
  maxEntries: 1000,
  defaultCacheTime: 5 * 60 * 1000, // 5 minutes
  gcEnabled: true,
  gcInterval: 60 * 1000, // 1 minute
};

/**
 * NR-3b: infinite queries store `InfiniteData<T>` ({pages, pageParams}) — a
 * different shape than a regular query's `T`. A consumer that (mis)uses the
 * SAME queryKey for both an `useInfiniteQuery` and a `useQuery` would otherwise
 * collide in this single map, each reading the other's wrong shape. Infinite
 * entries are stored under a marked variant of the hash so the two coexist.
 *
 * The marker is a NUL byte — it can never appear in a JSON-stringified query
 * hash, so `hash` and `hash + INFINITE_MARKER` are guaranteed distinct and a
 * regular hash is never mistaken for an infinite one. `invalidate()`/`remove()`
 * act on BOTH variants so a consumer can still invalidate their infinite query
 * by its public key.
 */
const INFINITE_MARKER = '\u0000infinite';

// An accepted cache request gets one identity, regardless of observer count,
// clock resolution or reuse of the same key by another client in this runtime.
let nextReadRevision = 0;

/**
 * QueryCache
 *
 * Centralized cache for query data with automatic garbage collection,
 * observer management, and cache invalidation.
 */
export class QueryCache {
  private config: typeof DEFAULT_CONFIG;
  private readonly scheduler: QueryScheduler;
  private scopeRevision = 0;
  private readonly cache = new Map<string, QueryState>();
  private readonly sensitiveVariants = new Map<string, Set<string>>();
  // Removing data must leave mounted subscribers attached to future writes.
  private readonly observers = new Map<string, { listeners: Set<() => void>; readers: number }>();
  private readonly intervals = new Map<string, {
    timer: ReturnType<typeof setInterval>;
    readers: Set<() => boolean>;
  }>();
  private gcTimer?: ReturnType<typeof setTimeout>;

  constructor(config?: QueryCacheConfig) {
    this.scheduler = new QueryScheduler(config);
    this.config = {
      maxEntries: config?.maxEntries ?? DEFAULT_CONFIG.maxEntries,
      defaultCacheTime: config?.defaultCacheTime ?? DEFAULT_CONFIG.defaultCacheTime,
      gcEnabled: config?.gcEnabled ?? DEFAULT_CONFIG.gcEnabled,
      gcInterval: config?.gcInterval ?? DEFAULT_CONFIG.gcInterval,
    };
    // NR-2: GC is started LAZILY (on the first cached entry) rather than here,
    // and stops itself once the cache drains — see `ensureGcScheduled`. A cache
    // that never holds an entry (e.g. a multi-backend provider used only for
    // connection state) therefore has NO pending timer, so it can neither trip
    // fake-timer "infinite loop" aborts in tests nor leak a forever-interval.
  }

  /**
   * NR-3b: resolve the internal map key for a query. Regular queries use the
   * bare hash (unchanged); infinite queries use a marked variant so the two
   * never collide under the same public key. Stored as `state.queryHash`, so
   * every internal lookup/notify/delete keyed off it stays consistent.
   */
  private resolveHash(queryKey: QueryKey, isInfinite = false): string {
    const hash = hashQueryKey(queryKey);
    return isInfinite ? hash + INFINITE_MARKER : hash;
  }

  // Index only private entries. Public operations must not scan unrelated
  // resources, and disposing of an entry must also dispose of its index.
  private storeEntry(hash: string, state: QueryState): void {
    this.cache.set(hash, state);
    if (!isSensitiveKey(state.queryKey)) return;
    const base = publicCacheHash(hash);
    const group = this.sensitiveVariants.get(base) ?? new Set<string>();
    group.add(hash);
    this.sensitiveVariants.set(base, group);
  }

  private forgetEntry(hash: string, state: QueryState): void {
    this.cache.delete(hash);
    if (!isSensitiveKey(state.queryKey)) return;
    const base = publicCacheHash(hash);
    const group = this.sensitiveVariants.get(base);
    if (group?.delete(hash) && !group.size) this.sensitiveVariants.delete(base);
  }

  private variants(queryKey: QueryKey): string[] {
    // Page lifecycle actions hold a private key and must not disturb siblings.
    const hash = hashQueryKey(queryKey);
    return isSensitiveKey(queryKey) ? [hash] : this.publicVariants(hash);
  }

  private publicVariants(base: string): string[] {
    return [base, base + INFINITE_MARKER, ...(this.sensitiveVariants.get(base) ?? [])];
  }

  // ============================================================================
  // Core Operations
  // ============================================================================

  /**
   * Get data from cache. Pass `isInfinite` to read the infinite-query variant
   * (see {@link resolveHash}); regular reads are unaffected.
   */
  get<T>(queryKey: QueryKey, isInfinite = false): T | undefined {
    const hash = this.resolveHash(queryKey, isInfinite);
    const state = this.cache.get(hash);
    return state?.data as T | undefined;
  }

  /**
   * Get full query state
   */
  getQuery<T, E = unknown>(queryKey: QueryKey, isInfinite = false): Query<T, E> | undefined {
    const hash = this.resolveHash(queryKey, isInfinite);
    const state = this.cache.get(hash);

    return state && this.snapshot<T, E>(state);
  }

  private snapshot<T = unknown, E = NetronError>(state: QueryState): Query<T, E> {
    return {
      queryKey: state.queryKey,
      queryHash: state.queryHash,
      state: {
        lastReadRevision: state.lastReadRevision,
        isReadConfirmed: state.isReadConfirmed,
        data: state.data as T | undefined,
        error: state.error as E | null,
        status: state.status,
        dataUpdatedAt: state.dataUpdatedAt,
        errorUpdatedAt: state.errorUpdatedAt,
        ...(state.readDenied && { readDenied: true }),
        isInvalidated: state.isInvalidated,
        staleTime: state.staleTime, // NR-13
      },
    };
  }

  /**
   * Set data in cache
   */
  set<T>(queryKey: QueryKey, data: T, staleTime?: number, isInfinite = false): void {
    const hash = this.resolveHash(queryKey, isInfinite);
    const existing = this.cache.get(hash);

    const state: QueryState<T> = {
      queryKey,
      queryHash: hash,
      data,
      lastReadRevision: existing?.lastReadRevision ?? 0,
      isReadConfirmed: false,
      error: null,
      status: 'success',
      dataUpdatedAt: timeUtils.now(),
      errorUpdatedAt: existing?.errorUpdatedAt ?? 0,
      isInvalidated: false,
      // NR-13: remember the writer's staleTime (fall back to any previously
      // known value) so the stale-filter can evaluate freshness correctly.
      staleTime: staleTime ?? existing?.staleTime,
      fetchStatus: 'idle',
    };

    this.storeEntry(hash, state as QueryState);
    if (existing?.gcTimeout) clearTimeout(existing.gcTimeout);
    existing?.abortController?.abort();
    this.notifyObservers(hash);
    this.enforceMaxEntries();
    this.ensureGcScheduled(); // NR-2: lazy-start periodic GC now that an entry exists
  }

  /**
   * Set error in cache
   */
  setError<E>(queryKey: QueryKey, error: E): void {
    if (isAuthError(error)) {
      this.denyRead(queryKey, error);
      return;
    }
    const hash = hashQueryKey(queryKey);
    const existing = this.cache.get(hash);

    const state: QueryState = {
      queryKey,
      queryHash: hash,
      data: isSensitiveKey(queryKey) ? undefined : existing?.data,
      lastReadRevision: existing?.lastReadRevision ?? 0,
      isReadConfirmed: false,
      readDenied: existing?.readDenied,
      error,
      status: 'error',
      dataUpdatedAt: isSensitiveKey(queryKey) ? 0 : existing?.dataUpdatedAt ?? 0,
      errorUpdatedAt: timeUtils.now(),
      isInvalidated: !!existing?.readDenied,
      fetchStatus: 'idle',
    };

    this.storeEntry(hash, state);
    if (existing?.gcTimeout) clearTimeout(existing.gcTimeout);
    existing?.abortController?.abort();
    this.notifyObservers(hash);
    this.ensureGcScheduled(); // NR-2: lazy-start periodic GC now that an entry exists
  }

  /** A denial applies to the public resource key. Revoke ownership of all
   * its active variants before any observer or abort callback
   * can run. Only the request delivering this error keeps its callbacks. */
  private denyRead(queryKey: QueryKey, error: unknown, source?: QueryState): void {
    const resource = isSensitiveKey(queryKey) ? [...queryKey] : queryKey;
    const base = source ? publicCacheHash(source.queryHash.split(INFINITE_MARKER)[0]!) : hashQueryKey(resource);
    const cancelled: AbortController[] = [];
    const affected: string[] = [];
    const errorUpdatedAt = timeUtils.now();
    for (const hash of this.publicVariants(base)) {
      const previous = this.cache.get(hash);
      const ownFailure = source && previous === source;
      if (previous?.abortController && !ownFailure) cancelled.push(previous.abortController);
      // A disabled observer may display seed data without any cache entry.
      // Publish the refusal for both shapes and preserve the object captured
      // by any pending GC timer for an unmounted observer.
      const denied: QueryState = {
        lastReadRevision: previous?.lastReadRevision ?? 0, isReadConfirmed: false,
        queryKey: previous?.queryKey ?? resource, queryHash: hash, data: undefined, dataUpdatedAt: 0, error, errorUpdatedAt,
        isInvalidated: true, status: 'error', fetchStatus: 'idle',
        readDenied: true, pending: undefined, abortController: undefined,
        fetchId: ownFailure ? source.fetchId : undefined,
      };
      if (previous) Object.assign(previous, denied);
      else this.storeEntry(hash, denied);
      affected.push(hash);
    }
    for (const controller of cancelled) controller.abort(error);
    for (const hash of affected) this.notifyObservers(hash);
    this.enforceMaxEntries(source?.queryHash ?? base);
    this.ensureGcScheduled();
  }

  /** Update query state. */
  update(queryKey: QueryKey, updater: Partial<Omit<QueryState, keyof QueryRead>>): void {
    if (isAuthError(updater.error)) {
      this.denyRead(queryKey, updater.error);
      return;
    }
    const hash = hashQueryKey(queryKey);
    const existing = this.cache.get(hash);

    if (existing && !existing.readDenied) {
      Object.assign(existing, updater, { lastReadRevision: existing.lastReadRevision, isReadConfirmed: false });
      if (isSensitiveKey(queryKey) && updater.error != null) {
        existing.data = undefined;
        existing.dataUpdatedAt = 0;
      }
      this.notifyObservers(hash);
    }
  }

  /**
   * Check if data is stale
   */
  isStale(queryKey: QueryKey, staleTime?: number, isInfinite = false): boolean {
    const hash = this.resolveHash(queryKey, isInfinite);
    const state = this.cache.get(hash);

    if (!state) return true;
    if (state.isInvalidated) return true;
    if (staleTime === Infinity) return false;
    if (staleTime === 0) return true;

    const effectiveStaleTime = staleTime ?? 0;
    return timeUtils.isExpired(state.dataUpdatedAt, effectiveStaleTime);
  }

  /**
   * Invalidate query
   */
  invalidate(queryKey: QueryKey): void {
    this.withdraw(this.variants(queryKey), 'invalidate');
  }

  /** Apply filters once per matching variant, even when both share a public key. */
  invalidateAll(filters?: QueryFilters): number {
    const queries = this.findAll(filters);
    this.withdraw(queries.map(query => query.queryHash), 'invalidate');
    return queries.length;
  }

  // Release ownership before aborting. A new observer can start a fresh read
  // immediately even when the previous transport ignores cancellation.
  private detachFetch(state: QueryState): AbortController | undefined {
    const controller = state.abortController;
    state.pending = undefined;
    state.fetchId = undefined;
    state.abortController = undefined;
    state.fetchStatus = 'idle';
    if (state.status === 'loading') state.status = 'idle';
    return controller;
  }

  /** A prefetch has no observer waiting for an overload error. Avoid creating
   * thousands of transient entries or evicting useful data on a full queue. */
  async prefetch<T>(queryKey: QueryKey, fetcher: (signal: AbortSignal) => Promise<T>, staleTime?: number): Promise<void> {
    const existing = this.cache.get(hashQueryKey(queryKey));
    if (existing?.data !== undefined && !this.isStale(queryKey, staleTime)) return;
    if (!existing?.pending && this.scheduler.rejectIfFull()) return;
    try {
      await this.getOrCreateFetch(queryKey, fetcher, staleTime);
    } catch {
      // Admitted reads publish errors through the query state.
    }
  }

  /**
   * Remove query from cache
   */
  remove(queryKey: QueryKey): void {
    this.withdraw(this.variants(queryKey), 'remove');
  }

  removeAll(filters?: QueryFilters): void {
    this.withdraw(this.findAll(filters).map(query => query.queryHash), 'remove');
  }

  private withdraw(hashes: string[], action: 'remove' | 'invalidate' | 'cancel'): void {
    // Abort listeners can immediately read the same key again. Detach every
    // old variant first so the replacement cannot join or be cancelled by it.
    const cancelled: AbortController[] = [];
    const affected: string[] = [];
    for (const hash of hashes) {
      const state = this.cache.get(hash);
      if (!state || (action === 'cancel' && !state.abortController)) continue;
      if (action === 'remove') {
        this.forgetEntry(hash, state);
        if (state.gcTimeout) clearTimeout(state.gcTimeout);
      } else if (action === 'invalidate') {
        state.isInvalidated = true;
        state.isReadConfirmed = false;
      }
      const controller = this.detachFetch(state);
      if (controller) cancelled.push(controller);
      affected.push(hash);
    }
    for (const controller of cancelled) controller.abort();
    for (const hash of affected) this.notifyObservers(hash);
  }

  /** A scope change also invalidates results held by old imperative callers. */
  getScopeRevision(): number {
    return this.scopeRevision;
  }

  resetScope(): void {
    this.scopeRevision++;
    for (const { timer, readers } of this.intervals.values()) {
      clearInterval(timer);
      readers.clear();
    }
    this.intervals.clear();
    this.clear();
  }

  /** Clear data and pending requests. Mounted observers can receive later writes. */
  clear(): void {
    if (this.gcTimer !== undefined) {
      clearTimeout(this.gcTimer);
      this.gcTimer = undefined;
    }
    this.withdraw([...this.cache.keys()], 'remove');
  }

  // ============================================================================
  // Query Filtering
  // ============================================================================

  /**
   * Find all queries matching filters
   */
  findAll(filters?: QueryFilters): Query[] {
    const results: Query[] = [];

    for (const state of this.cache.values()) {
      if (filters?.fetching !== undefined && filters.fetching !== (state.fetchStatus === 'fetching')) continue;
      const query = this.snapshot(state);

      if (matchQueryFilters(query, filters)) {
        results.push(query);
      }
    }

    return results;
  }

  /**
   * Cancel all queries matching filters
   */
  cancelAll(filters?: QueryFilters): void {
    this.withdraw(this.findAll(filters).map(query => query.queryHash), 'cancel');
  }

  // ============================================================================
  // Observer Management
  // ============================================================================

  /** Subscribe independently of the cached data, including before SSR hydration. */
  subscribe(queryKey: QueryKey, observer: () => void, cacheTime?: number, isInfinite = false, enabled = true): () => void {
    const hash = this.resolveHash(queryKey, isInfinite);
    const unsubscribe = this.subscribeHash(hash, observer, cacheTime, enabled);
    // A parent layout effect may revoke access between render and subscribe.
    if (this.cache.get(hash)?.readDenied) observer();
    return unsubscribe;
  }

  /** @internal One clock per key and cadence. A fast read can finish between two observers' timer callbacks. */
  subscribeInterval(queryKey: QueryKey, delay: number, tryRead: () => boolean): () => void {
    const hash = this.resolveHash(queryKey);
    const key = `${delay}:${hash}`;
    let group = this.intervals.get(key);
    if (!group) {
      const readers = new Set<() => boolean>();
      const timer = setInterval(() => {
        // Includes queued work and the wait between retries.
        if (this.cache.get(hash)?.fetchStatus === 'fetching') return;
        for (const read of readers) {
          if (read()) break;
        }
      }, delay);
      group = { timer, readers };
      this.intervals.set(key, group);
    }
    group.readers.add(tryRead);
    return () => {
      if (!group.readers.delete(tryRead) || group.readers.size) return;
      clearInterval(group.timer);
      this.intervals.delete(key);
    };
  }

  /** @internal Observe the source only while a hook carries its previous data. */
  watchPrevious(base: string, clear: () => void, isInfinite = false): () => void {
    const hash = isInfinite ? base + INFINITE_MARKER : base;
    const unsubscribe = this.subscribeHash(hash, () => {
      const state = this.cache.get(hash);
      if (!state || state.readDenied) clear();
    });
    if (this.cache.get(hash)?.readDenied) clear();
    return unsubscribe;
  }

  private subscribeHash(hash: string, observer: () => void, cacheTime?: number, enabled = false): () => void {
    const group = this.observers.get(hash) ?? { listeners: new Set<() => void>(), readers: 0 };
    const notify = () => observer();
    group.listeners.add(notify);
    if (enabled) group.readers++;
    this.observers.set(hash, group);

    const state = this.cache.get(hash);
    if (state) {
      state.retainIndefinitely = false;
      if (state.gcTimeout) clearTimeout(state.gcTimeout);
      state.gcTimeout = undefined;
    }

    return () => {
      if (!group.listeners.delete(notify) || this.observers.get(hash) !== group) return;
      if (enabled) group.readers--;
      if (!group.listeners.size) {
        this.observers.delete(hash);
        this.scheduleGC(hash, cacheTime);
      }
      // Disabled subscribers still observe writes but don't own background
      // work. Allow StrictMode and sibling readers to re-subscribe first.
      if (!enabled || group.readers) return;
      const pending = this.cache.get(hash)?.pending;
      if (pending) queueMicrotask(() => {
        const current = this.cache.get(hash);
        if (current?.pending === pending && !pending.retained && !this.observers.get(hash)?.readers) {
          this.detachFetch(current)?.abort();
          this.notifyObservers(hash);
        }
      });
    };
  }

  /**
   * Notify all observers of a query
   */
  private notifyObservers(hash: string): void {
    this.observers.get(hash)?.listeners.forEach((observer) => {
      try {
        observer();
      } catch (error) {
        console.error('Error in query observer:', error);
      }
    });
  }

  // ============================================================================
  // Fetch State Management
  // ============================================================================

  /**
   * Start fetching
   */
  startFetch(queryKey: QueryKey): AbortController {
    const hash = hashQueryKey(queryKey);
    const state = this.cache.get(hash);

    // Abort any existing fetch
    state?.abortController?.abort();

    const controller = new AbortController();

    if (state) {
      state.pending = undefined;
      state.fetchId = undefined;
      state.fetchStatus = 'fetching';
      state.abortController = controller;
      if (state.status === 'idle') {
        state.status = 'loading';
      }
      this.notifyObservers(hash);
    }

    return controller;
  }

  /**
   * End fetching
   */
  endFetch(queryKey: QueryKey): void {
    const hash = hashQueryKey(queryKey);
    const state = this.cache.get(hash);

    if (state) {
      state.fetchStatus = 'idle';
      state.pending = undefined;
      state.fetchId = undefined;
      state.abortController = undefined;
      this.notifyObservers(hash);
    }
  }

  /**
   * Check if query is currently fetching
   */
  isFetching(queryKey: QueryKey, isInfinite = false): boolean {
    const hash = this.resolveHash(queryKey, isInfinite);
    const state = this.cache.get(hash);
    return state?.fetchStatus === 'fetching';
  }

  /**
   * Get or create a fetch promise for deduplication
   *
   * If there's an in-flight promise for this queryKey, return it.
   * Otherwise, create a new promise from fetchFn and store it.
   * The promise reference is cleaned up when settled.
   */
  getOrCreateFetch<T>(
    queryKey: QueryKey,
    fetchFn: (signal: AbortSignal) => Promise<T>,
    staleTime?: number,
    isInfinite = false
  ): Promise<T> {
    // Suspense and imperative prefetch can own work before any effect subscribes.
    const read = this.observeFetch(queryKey, fetchFn, staleTime, isInfinite ? 'infinite' : 'query');
    read.retained = true;
    return read.promise;
  }

  /**
   * @internal A hook may publish callbacks only while the cache still owns
   * this request. A timestamp cannot distinguish writes in the same tick.
   */
  observeFetch<T>(
    queryKey: QueryKey,
    fetchFn: (signal: AbortSignal, onBackoff: () => void) => Promise<T>,
    staleTime?: number,
    kind: 'query' | 'infinite' | 'page' = 'query'
  ): QueryFetch<T> {
    const hash = this.resolveHash(queryKey, kind !== 'query');
    let state = this.cache.get(hash);
    if (state?.pending) {
      // A page append cannot satisfy a refresh of the whole retained window.
      if (kind !== 'infinite' || !state.pending.partial) {
        this.scheduler.join();
        return state.pending as QueryFetch<T>;
      }
      this.detachFetch(state)?.abort();
    }

    // Create state if it doesn't exist
    if (!state) {
      state = {
        queryKey,
        queryHash: hash,
        data: undefined,
        error: null,
        status: 'loading',
        lastReadRevision: 0,
        isReadConfirmed: false,
        dataUpdatedAt: 0,
        errorUpdatedAt: 0,
        isInvalidated: false,
        fetchStatus: 'fetching',
      };
      this.storeEntry(hash, state);
    } else {
      // Update existing state to fetching
      state.fetchStatus = 'fetching';
      if (state.status === 'idle') {
        state.status = 'loading';
      }
    }

    if (state.gcTimeout) {
      clearTimeout(state.gcTimeout);
      state.gcTimeout = undefined;
    }
    // Create abort controller for this fetch
    state.abortController?.abort();
    const controller = new AbortController();
    state.abortController = controller;

    const fetchId = Symbol();
    const scope = this.scopeRevision;
    state.fetchId = fetchId;
    const isCurrent = () => this.cache.get(hash)?.fetchId === fetchId;
    // An automatic retry can hang. Withdraw confirmation on the first failure
    // without publishing a terminal error or changing the retry budget.
    const onBackoff = () => {
      const current = this.cache.get(hash);
      if (current?.fetchId !== fetchId || !current.pending || !current.isReadConfirmed) return;
      current.isReadConfirmed = false;
      this.notifyObservers(hash);
    };
    // Publish ownership before synchronous dispatch, including reentrant observers.
    let dispatch!: () => void;
    const promise = new Promise<T>((resolve, reject) => {
      dispatch = () => {
        this.scheduler.run(controller.signal, () => fetchFn(controller.signal, onBackoff)).then(resolve, reject);
      };
    })
      .then((data) => {
        if (scope !== this.scopeRevision) throw new DOMException('Query scope changed', 'AbortError');
        if (controller.signal.aborted && isAuthError(controller.signal.reason)) throw controller.signal.reason;
        // Only update if this is still the current fetch (not aborted/replaced)
        const currentState = this.cache.get(hash);
        if (currentState?.fetchId === fetchId) {
          currentState.data = data;
          currentState.readDenied = false;
          currentState.error = null;
          currentState.status = 'success';
          currentState.lastReadRevision = ++nextReadRevision;
          // A page append cannot confirm the retained window on its own.
          if (kind !== 'page') currentState.isReadConfirmed = true;
          currentState.dataUpdatedAt = timeUtils.now();
          // Extending an invalidated page window does not refresh earlier pages.
          if (kind !== 'page') currentState.isInvalidated = false;
          if (staleTime !== undefined) currentState.staleTime = staleTime; // NR-13
          this.finishFetch(currentState);
        }
        return data;
      })
      .catch((error) => {
        // Only update if this is still the current fetch
        const currentState = this.cache.get(hash);
        if (currentState?.fetchId === fetchId) {
          if (isAuthError(error)) this.denyRead(queryKey, error, currentState);
          else {
            if (isSensitiveKey(currentState.queryKey)) {
              currentState.data = undefined;
              currentState.dataUpdatedAt = 0;
            }
            currentState.error = error;
            currentState.isReadConfirmed = false;
            currentState.status = 'error';
            currentState.errorUpdatedAt = timeUtils.now();
            this.finishFetch(currentState);
          }
        }
        throw error;
      });

    const request = { promise, isCurrent, partial: kind === 'page', retained: false };
    state.pending = request;
    dispatch();
    if (isCurrent()) {
      this.notifyObservers(hash);
    }
    return request;
  }

  private finishFetch(state: QueryState): void {
    const hash = state.queryHash;
    state.fetchStatus = 'idle';
    state.pending = undefined;
    state.abortController = undefined;
    this.notifyObservers(hash);
    // Keep the just-settled entry for the Suspense retry. Evicting it before
    // React can subscribe would cause another cold read on every render.
    this.enforceMaxEntries(hash);
    if (!this.observers.has(hash)) this.ensureGcScheduled();
  }

  /**
   * Get the in-flight promise for a query, if any
   */
  getInFlightPromise<T>(queryKey: QueryKey): Promise<T> | undefined {
    const hash = hashQueryKey(queryKey);
    const state = this.cache.get(hash);
    return state?.pending?.promise as Promise<T> | undefined;
  }

  // ============================================================================
  // Garbage Collection
  // ============================================================================

  /** Keep a detached entry for at least the last observer's requested lifetime. */
  private scheduleGC(hash: string, cacheTime?: number): void {
    const state = this.cache.get(hash);
    if (!state || this.observers.has(hash)) return;
    // A completed private result expires immediately with its last reader.
    // Only an in-flight request needs a grace period for StrictMode replay.
    if (isSensitiveKey(state.queryKey)) {
      if (!state.pending) {
        this.withdraw([hash], 'remove');
        return;
      }
      queueMicrotask(() => {
        if (!this.observers.has(hash) && this.cache.get(hash) === state) this.withdraw([hash], 'remove');
      });
      return;
    }
    if (!this.config.gcEnabled) return;
    if (state.gcTimeout) clearTimeout(state.gcTimeout);
    const delay = Math.max(this.config.defaultCacheTime, cacheTime ?? 0);
    // Browsers and Node clamp infinite timeouts to a short delay.
    if (delay === Infinity) {
      state.retainIndefinitely = true;
      return;
    }
    // An explicit refetch can outlive all observers. Keep it reachable by
    // cancel/clear even if its entire cache lifetime elapses in the queue.
    const expire = () => {
      if (state.gcTimeout !== timer || this.observers.has(hash) || this.cache.get(hash) !== state) return;
      if (state.pending) {
        void state.pending.promise.then(expire, expire);
        return;
      }
      this.forgetEntry(hash, state);
    };
    const timer = setTimeout(expire, delay);
    state.gcTimeout = timer;
  }

  /**
   * NR-2: schedule the next garbage-collection pass IF one is warranted — GC is
   * enabled, the cache is non-empty, and no pass is already scheduled. Each pass
   * re-arms itself only while entries remain, so an empty cache settles to ZERO
   * pending timers (no recurring `setInterval` that runs forever and trips
   * fake-timer "infinite loop" aborts). Idempotent — safe to call after every
   * cache insert.
   */
  private ensureGcScheduled(): void {
    if (!this.config.gcEnabled) return;
    if (this.gcTimer !== undefined) return;
    if (this.config.defaultCacheTime === Infinity || this.cache.size === 0) return;

    this.gcTimer = setTimeout(() => {
      this.gcTimer = undefined;
      this.runGarbageCollection();
      // Observed entries get their own GC timer at unsubscribe.
      for (const [hash, state] of this.cache) {
        if (!this.observers.has(hash) && !state.retainIndefinitely && !state.gcTimeout && !state.pending) {
          this.ensureGcScheduled();
          break;
        }
      }
    }, this.config.gcInterval);
  }

  /**
   * Run garbage collection
   */
  private runGarbageCollection(): void {
    for (const [hash, state] of this.cache.entries()) {
      // Skip if has observers
      if (this.observers.has(hash) || state.pending || state.gcTimeout || state.retainIndefinitely) continue;

      // Remove if cache time expired
      const lastUpdate = Math.max(state.dataUpdatedAt, state.errorUpdatedAt);
      if (timeUtils.isExpired(lastUpdate, this.config.defaultCacheTime)) {
        this.forgetEntry(hash, state);
      }
    }
  }

  /**
   * Enforce maximum entries limit
   */
  private enforceMaxEntries(protectedHash?: string): void {
    if (this.cache.size <= this.config.maxEntries) return;

    // Find oldest entries without observers
    const entries = Array.from(this.cache.entries())
      .filter(([hash, state]) => hash !== protectedHash && !this.observers.has(hash) && !state.pending)
      .sort((a, b) => {
        const aTime = Math.max(a[1].dataUpdatedAt, a[1].errorUpdatedAt);
        const bTime = Math.max(b[1].dataUpdatedAt, b[1].errorUpdatedAt);
        return aTime - bTime;
      });

    // Remove oldest entries until under limit
    const toRemove = this.cache.size - this.config.maxEntries;
    for (let i = 0; i < toRemove && i < entries.length; i++) {
      const [hash, state] = entries[i]!;
      if (state.gcTimeout) clearTimeout(state.gcTimeout);
      this.forgetEntry(hash, state);
    }
  }

  // ============================================================================
  // SSR Support
  // ============================================================================

  /**
   * Dehydrate cache for SSR
   */
  dehydrate(): DehydratedState['queries'] {
    return Array.from(this.cache.values())
      .filter((state) => state.status === 'success' && !isSensitiveKey(state.queryKey))
      .map((state) => ({
        queryKey: state.queryKey,
        queryHash: state.queryHash,
        state: {
          data: state.data,
          error: state.error as NetronError | null,
          status: state.status,
          dataUpdatedAt: state.dataUpdatedAt,
          errorUpdatedAt: state.errorUpdatedAt,
          isInvalidated: state.isInvalidated,
        },
      }));
  }

  /**
   * Hydrate cache from SSR
   */
  hydrate(queries: DehydratedState['queries']): void {
    for (const { queryKey, queryHash, state } of queries) {
      if (state.status !== 'success' || state.error != null || state.readDenied) continue;
      // Never overwrite a client-side result or a pending request.
      if (this.cache.has(queryHash)) continue;

      this.cache.set(queryHash, {
        queryKey,
        queryHash,
        lastReadRevision: 0,
        isReadConfirmed: false,
        data: state.data,
        error: state.error,
        status: state.status,
        dataUpdatedAt: state.dataUpdatedAt,
        errorUpdatedAt: state.errorUpdatedAt,
        isInvalidated: state.isInvalidated,
        fetchStatus: 'idle',
      });
      this.notifyObservers(queryHash);
    }
    this.ensureGcScheduled(); // NR-2: lazy-start periodic GC for hydrated (SSR) entries
  }

  // ============================================================================
  // Cleanup
  // ============================================================================

  /**
   * Destroy the cache
   */
  destroy(): void {
    this.observers.clear();
    this.resetScope();
  }

  /** @internal Counts attempts at the time a retry is actually dispatched. */
  readonly recordRetry = () => { this.scheduler.onRetry(); };

  /** Aggregate read counters for this cache. No request contents are collected. */
  getReadStats() {
    return this.scheduler.stats();
  }

  /** Get cache statistics. */
  getStats(): {
    size: number;
    maxEntries: number;
    observerCount: number;
    fetchingCount: number;
  } {
    let observerCount = 0;
    let fetchingCount = 0;

    for (const group of this.observers.values()) observerCount += group.listeners.size;
    for (const state of this.cache.values()) {
      if (state.fetchStatus === 'fetching') fetchingCount++;
    }

    return {
      size: this.cache.size,
      maxEntries: this.config.maxEntries,
      observerCount,
      fetchingCount,
    };
  }
}
