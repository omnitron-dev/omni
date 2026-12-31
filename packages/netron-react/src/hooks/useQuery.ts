/**
 * useQuery - Primary hook for data fetching
 */

import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import type { NetronError } from '@omnitron-dev/netron-browser';
import { useActiveObserver, useCommittedCallback } from './useCommittedCallback.js';
import { fetchWithRetry } from './fetchWithRetry.js';
import { committedQueryResult, initialQueryValue, queryRead, queryResult, subscribeQuery } from './queryResult.js';
import { useNetronClient, useDefaults, useHydration } from '../core/context.js';
import type { QueryObserverOptions, QueryOptions, QueryResult } from '../core/types.js';
import { projectQueryData, timeUtils, replaceEqualDeep } from '../cache/utils.js';
import { cacheKeyHash, isSensitiveKey } from '../cache/sensitive-key.js';

/** @internal Shared by useQuery and useQueries so a busy slot cannot restart a sibling's timer. */
export function useQueryIntervals(
  client: ReturnType<typeof useNetronClient>,
  identity: string,
  queries: readonly Pick<QueryOptions, 'queryKey' | 'enabled' | 'refetchInterval' | 'refetchIntervalInBackground'>[],
  fetchQuery: (index: number) => Promise<void>,
) {
  const delays = queries.map(({ enabled, refetchInterval: ms }) =>
    // Invalid and overflowing delays can otherwise turn into immediate timers.
    enabled !== false && typeof ms === 'number' && ms >= 1 && ms <= 2_147_483_647 ? Math.trunc(ms) : 0);
  const cadence = delays.join(',');
  const active = useActiveObserver(client, identity);
  const poll = useCommittedCallback((index: number, delay: number) => {
    const query = queries[index];
    if (!query || delays[index] !== delay) return false;
    if (query.refetchIntervalInBackground !== true && typeof document !== 'undefined' &&
        (document.hidden || document.visibilityState === 'hidden')) return false;
    fetchQuery(index).catch(() => {}); // The observer already records the error.
    return true;
  });
  const schedule = useCommittedCallback(() => {
    if (!active()) return undefined;
    const unsubscribe: Array<() => void> = [];
    delays.forEach((delay, index) => {
      if (delay) unsubscribe.push(client.getQueryCache().subscribeInterval(
        queries[index]!.queryKey, delay, () => active() && poll(index, delay),
      ));
    });
    return () => unsubscribe.forEach(stop => stop());
  });
  useEffect(schedule, [active, cadence, schedule]);
}

/**
 * useQuery hook
 *
 * Fetches data with automatic caching, refetching, and error handling.
 *
 * @example
 * ```tsx
 * const { data, isLoading, error } = useQuery({
 *   queryKey: ['user', userId],
 *   queryFn: () => userService.getUser(userId),
 *   staleTime: 5 * 60 * 1000,
 * });
 * ```
 */
export function useQuery<TData = unknown, TError = NetronError>(
  options: QueryObserverOptions<TData, TError>
): QueryResult<TData, TError> {
  const client = useNetronClient();
  const scope = client.getQueryScopeRevision();
  const defaults = useDefaults();
  const { isHydrating } = useHydration();

  // Merge with defaults
  const {
    queryKey,
    queryFn,
    staleTime = defaults.staleTime,
    cacheTime = defaults.cacheTime,
    enabled = true,
    refetchOnWindowFocus = defaults.refetchOnWindowFocus,
    refetchOnReconnect = defaults.refetchOnReconnect,
    retry = defaults.retry,
    retryDelay,
    onSuccess,
    onError,
    onSettled,
    select,
    initialDataUpdatedAt,
    suspense = false,
    // Aliased off the use-prefixed option name: a local named `useErrorBoundary`
    // makes the eslint react-hooks plugin treat the call below as a hook call.
    useErrorBoundary: errorBoundary = false,
    keepPreviousData = false,
  } = options;

  // Project a raw cache result for this observer using its latest committed selector.
  const projectData = useCommittedCallback((raw: TData | undefined) =>
    projectQueryData<TData, TError>(raw, select));

  // Note: per-query `cacheTime` is wired through the subscribe
  // call below as a per-observer hint (see QueryCache.subscribe).

  // State — initialised from the shared QueryCache so a remount
  // inside the `staleTime` window hydrates synchronously
  // (`data` + `dataUpdatedAt` + `status='success'`) without firing
  // a refetch. Before this, `dataUpdatedAt` started at 0 on every
  // mount and `isStale` always evaluated true → tab-switch remounts
  // round-tripped to the network even when the cache was warm.
  // During a replacement render the previous view is still subscribed.
  // A new private observer may project shared data only after subscription,
  // once React has run the previous view's cleanup.
  const cachedQueryOnInit = isSensitiveKey(queryKey)
    ? undefined
    : client.getQueryCache().getQuery<TData, TError>(queryKey);
  const readInitialData = () => initialQueryValue(options, cachedQueryOnInit?.state);
  const [{ data, error, lastReadRevision, isReadConfirmed }, setValue] = useState(readInitialData);
  const [status, setStatus] = useState<'idle' | 'loading' | 'success' | 'error'>(() =>
    error !== null ? 'error' : data !== undefined ? 'success' : 'idle');
  const [isFetching, setIsFetching] = useState(() => client.getQueryCache().isFetching(queryKey));
  const [invalidated, setInvalidated] = useState(cachedQueryOnInit?.state.isInvalidated ?? false);
  const [dataUpdatedAt, setDataUpdatedAt] = useState(
    cachedQueryOnInit?.state.dataUpdatedAt ?? initialDataUpdatedAt ?? 0,
  );
  const [errorUpdatedAt, setErrorUpdatedAt] = useState(
    cachedQueryOnInit?.state.errorUpdatedAt ?? 0,
  );

  // The value and the key that owns its revocation must always move together.
  const previousDataRef = useRef<{ key: string; data: TData; dataUpdatedAt: number } | undefined>(undefined);

  // Refs for stable callbacks
  const queryKeyHash = useMemo(() => cacheKeyHash(queryKey), [queryKey]);
  const isActive = useActiveObserver(client, queryKeyHash);
  const fetchCount = useRef(0);
  // NR-5: mirror `status` into a ref so `fetchData` can read the latest value
  // (for the idle→loading guard) WITHOUT listing `status` as a dependency.
  // Depending on `status` rebuilt `fetchData` on every transition
  // (idle→loading→success), which churned `refetch` and every effect/subscription
  // keyed off `fetchData` — listener thrash + an unstable refetch identity.
  const statusRef = useRef(status);
  statusRef.current = status;

  const [observed, setObserved] = useState({ client, key: queryKeyHash });
  if (observed.client !== client || observed.key !== queryKeyHash) {
    const seed = readInitialData();
    const cached = cachedQueryOnInit?.state;
    setObserved({ client, key: queryKeyHash });
    setValue(seed);
    setStatus(seed.error !== null ? 'error' : seed.data !== undefined ? 'success' : 'idle');
    setIsFetching(client.getQueryCache().isFetching(queryKey));
    setInvalidated(cached?.isInvalidated ?? false);
    setDataUpdatedAt(cached?.dataUpdatedAt ?? initialDataUpdatedAt ?? 0);
    setErrorUpdatedAt(cached?.errorUpdatedAt ?? 0);
    if (observed.client !== client || seed.error !== null) previousDataRef.current = undefined;
  }
  useEffect(() => () => { fetchCount.current++; }, [client, queryKeyHash]);

  const isStale = invalidated || staleTime === 0 || timeUtils.isExpired(dataUpdatedAt, staleTime);

  const executeFetch = useMemo(() => queryFn && ((signal: AbortSignal, onBackoff?: () => void) =>
    fetchWithRetry(() => queryFn({ queryKey, signal }), signal, retry, retryDelay, client.getQueryCache().recordRetry, onBackoff)
  ), [queryKey, queryFn, retry, retryDelay, client]);
  const currentReader = useCommittedCallback(() => executeFetch);

  // The transport may resolve or reject after a write, invalidation, or key
  // change. Only the observer of the current cache request owns its callbacks.
  const fetchData = useCallback(async (explicit = false): Promise<void> => {
    const reader = currentReader();
    if (!isActive() || !reader) return;
    const currentFetch = ++fetchCount.current;
    const cache = client.getQueryCache();
    setIsFetching(true);
    if (statusRef.current === 'idle') setStatus('loading');

    const request = cache.observeFetch(queryKey, reader, staleTime);
    if (explicit) request.retained = true;
    const isCurrent = () => isActive() && currentFetch === fetchCount.current && request.isCurrent();
    try {
      const raw = await request.promise;
      if (!isCurrent()) return;
      const result = projectData(raw);
      if (result.error !== null) throw result.error;
      onSuccess?.(result.data as TData);
      onSettled?.(result.data, null);
    } catch (err) {
      if (!isCurrent()) return;
      const typedError = err as TError;
      onError?.(typedError);
      onSettled?.(undefined, typedError);
    } finally {
      if (isActive() && currentFetch === fetchCount.current) {
        setIsFetching(cache.isFetching(queryKey));
      }
    }
  }, [isActive, queryKey, currentReader, onSuccess, onError, onSettled, client, projectData, staleTime]);

  // Remove function
  const remove = useCallback(() => {
    if (isActive()) client.getQueryCache().remove(queryKey);
  }, [isActive, client, queryKey]);

  const refetch = useCallback(async (): Promise<QueryResult<TData, TError>> => {
    await fetchData(true);
    return committedQueryResult<TData, TError>(client, scope, { queryKey, select }, staleTime, refetch, remove);
  }, [client, fetchData, queryKey, remove, select, staleTime, scope]);

  // Initial fetch effect
  const activateObserver = useCommittedCallback(() => {
    if (!enabled || isHydrating) return;

    // Check if we need to fetch
    const cache = client.getQueryCache();
    const cached = cache.get<TData>(queryKey);
    const needsFetch = cached === undefined || cache.isStale(queryKey, staleTime);

    if (needsFetch) {
      fetchData().catch(() => {
        // Error already handled in fetchData
      });
    }
  });

  // Cache notifications are the sole source of committed network results.
  const subscribeObserver = useCommittedCallback(() => {
    const cache = client.getQueryCache();
    return subscribeQuery(
      cache,
      { queryKey, enabled, cacheTime },
      cachedQueryOnInit?.state,
      isFetching,
      () => {
        if (!isActive()) return;
        const query = cache.getQuery<TData, TError>(queryKey);
        if (!query) {
          previousDataRef.current = undefined;
          setValue({ data: undefined, error: null, ...queryRead() });
          setIsFetching(false);
          setInvalidated(false);
          setStatus('idle');
          setDataUpdatedAt(0);
          setErrorUpdatedAt(0);
          return;
        }
        const s = query.state;
        if (s.readDenied) previousDataRef.current = undefined;
        if (s.status === 'loading' && s.data === undefined) {
          setValue(prev => prev.lastReadRevision ? { data: undefined, error: null, ...queryRead(s) } : prev);
          // A private refresh cleared every observer, including those that
          // did not start the replacement request.
          if (isSensitiveKey(queryKey)) setStatus('loading');
          // Retain placeholder or previous-key data until this read settles.
          setIsFetching(true);
          return;
        }
        const selected = projectData(s.data);
        const nextError = selected.error ?? s.error;
        // Retain the existing projection when the visible data is unchanged.
        setValue(prev => {
          const nextData = replaceEqualDeep(prev.data, selected.data);
          return Object.is(nextData, prev.data) && nextError === prev.error &&
            prev.lastReadRevision === s.lastReadRevision && prev.isReadConfirmed === s.isReadConfirmed
            ? prev : { data: nextData, error: nextError, ...queryRead(s) };
        });
        setInvalidated(s.isInvalidated);
        setIsFetching(cache.isFetching(queryKey));
        setStatus(selected.error !== null ? 'error' : s.status);
        setDataUpdatedAt(s.dataUpdatedAt);
        setErrorUpdatedAt(selected.error !== null ? Date.now() : s.errorUpdatedAt);
      },
    );
  });
  useEffect(subscribeObserver, [client, queryKeyHash, cacheTime, enabled, subscribeObserver]);
  // Subscribe first so a synchronous write inside queryFn is also observed.
  useEffect(activateObserver, [client, queryKeyHash, enabled, isHydrating, activateObserver]);

  useQueryIntervals(client, queryKeyHash, [options], () => fetchData());

  // Window focus refetch
  useEffect(() => {
    if (!enabled || !refetchOnWindowFocus) return undefined;

    const handleFocus = () => {
      if (client.getQueryCache().isStale(queryKey, staleTime)) {
        // Swallowed here only: `fetchData` records the failure as
        // `status: 'error'` on the query state, which is where a consumer
        // reads it. This guards the floating promise, nothing else.
        fetchData().catch(() => {});
      }
    };

    window.addEventListener('focus', handleFocus);
    return () => window.removeEventListener('focus', handleFocus);
  }, [enabled, refetchOnWindowFocus, client, queryKey, staleTime, fetchData]);

  // Refetch on reconnect
  useEffect(() => {
    if (!enabled || !refetchOnReconnect) return undefined;

    // Subscribe to client reconnect events
    const unsubscribe = client.on('reconnect', () => {
      // Refetch if data is stale after reconnection
      if (client.getQueryCache().isStale(queryKey, staleTime)) {
        // Swallowed here only: `fetchData` records the failure as
        // `status: 'error'` on the query state, which is where a consumer
        // reads it. This guards the floating promise, nothing else.
        fetchData().catch(() => {});
      }
    });

    return unsubscribe;
  }, [enabled, refetchOnReconnect, client, queryKey, staleTime, fetchData]);

  // keepPreviousData: keep the snapshot current with the latest success so a
  // future queryKey change can carry it over.
  useEffect(() => {
    if (status === 'error') previousDataRef.current = undefined;
    if (status === 'success') {
      previousDataRef.current = data === undefined ? undefined : { key: queryKeyHash, data, dataUpdatedAt };
    }
  }, [queryKeyHash, data, status, dataUpdatedAt]);

  // ── Result + suspense/error-boundary escalation ──────────────────
  // keepPreviousData: while the new key has no data yet, display the carried-
  // over snapshot (status 'success', isPreviousData true) instead of blanking.
  const previous = keepPreviousData && error === null && data === undefined &&
    previousDataRef.current?.key !== queryKeyHash ? previousDataRef.current : undefined;
  const showingPrevious = previous !== undefined;
  const carriedFrom = previous?.key;
  useEffect(() => {
    if (!carriedFrom) return undefined;
    return client.getQueryCache().watchPrevious(carriedFrom, () => {
      if (previousDataRef.current?.key !== carriedFrom) return;
      previousDataRef.current = undefined;
      setValue(current => ({ ...current }));
    });
  }, [client, carriedFrom]);
  const displayData = showingPrevious ? previous.data : data;
  const displayStatus: typeof status = showingPrevious ? 'success' : status;
  const displayDataUpdatedAt = showingPrevious ? previous.dataUpdatedAt : dataUpdatedAt;
  const displayIsStale = showingPrevious
    ? staleTime !== Infinity && timeUtils.isExpired(previous.dataUpdatedAt, staleTime)
    : isStale;

  const result = useMemo<QueryResult<TData, TError>>(
    () => queryResult<TData, TError>({
      lastReadRevision,
      isReadConfirmed,
      data: displayData,
      error,
      status: displayStatus,
      isFetching,
      isStale: displayIsStale,
      isPreviousData: showingPrevious,
      dataUpdatedAt: displayDataUpdatedAt,
      errorUpdatedAt,
      refetch,
      remove,
    }),
    [
      lastReadRevision,
      isReadConfirmed,
      displayData,
      error,
      displayStatus,
      isFetching,
      displayIsStale,
      showingPrevious,
      displayDataUpdatedAt,
      errorUpdatedAt,
      refetch,
      remove,
    ]
  );

  // Render-phase escalation — AFTER all hooks (incl. the useMemo above), so this
  // is plain control flow, not conditional hooks. Both paths are gated on their
  // options (default off → `result` returned unchanged, behaviour identical).
  //
  // suspense: throw the in-flight fetch (starting one if the effect hasn't run
  // yet) so a <Suspense> boundary shows its fallback until data resolves.
  if (suspense && error === null && displayData === undefined && enabled && executeFetch && !isHydrating) {
    const cache = client.getQueryCache();
    throw (
      cache.getInFlightPromise<TData>(queryKey) ??
      cache.getOrCreateFetch<TData>(queryKey, executeFetch, staleTime)
    );
  }
  // useErrorBoundary (and suspense) escalate a query error to the nearest React
  // error boundary by re-throwing it during render.
  if (error !== null) {
    const escalate =
      suspense || (typeof errorBoundary === 'function' ? errorBoundary(error) : !!errorBoundary);
    if (escalate) throw error;
  }

  return result;
}

export default useQuery;
