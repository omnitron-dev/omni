/**
 * useQueries - Hook for executing multiple queries in parallel
 */

import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import type { NetronError } from '@omnitron-dev/netron-browser';
import { useCommittedCallback } from './useCommittedCallback.js';
import { fetchWithRetry } from './fetchWithRetry.js';
import { useNetronClient, useDefaults, useHydration } from '../core/context.js';
import type { QueryOptions, QueryResult } from '../core/types.js';
import { hashQueryKey, projectQueryData } from '../cache/utils.js';

/**
 * Query observer result type (same as QueryResult)
 */
export type QueryObserverResult<TData = unknown, TError = NetronError> = QueryResult<TData, TError>;

/**
 * Options for a single query in useQueries
 */
export type QueriesOptions<TData = unknown, TError = NetronError> = QueryOptions<TData, TError>;

/**
 * Options for useQueries hook
 */
export interface UseQueriesOptions<TResults extends readonly QueryObserverResult[], TCombinedResult = TResults> {
  /** Array of query options to execute in parallel */
  queries: readonly [
    ...{ [K in keyof TResults]: QueriesOptions<TResults[K]['data'], NonNullable<TResults[K]['error']>> },
  ];
  /** Optional function to combine results into a custom shape */
  combine?: (results: TResults) => TCombinedResult;
}

/**
 * Internal state for a single query
 */
interface QueryState<TData, TError> {
  data: TData | undefined;
  error: TError | null;
  status: 'idle' | 'loading' | 'success' | 'error';
  isFetching: boolean;
  dataUpdatedAt: number;
  errorUpdatedAt: number;
}

/**
 * Create initial state for a query
 */
function createInitialState<TData, TError>(
  query: QueriesOptions<TData, TError>,
  cached: TData | undefined,
  cachedError: TError | null = null,
  cachedErrorUpdatedAt = 0,
  cachedDataUpdatedAt?: number,
  readDenied = false,
): QueryState<TData, TError> {
  if (readDenied) {
    return { data: undefined, error: cachedError, status: 'error', isFetching: false,
      dataUpdatedAt: 0, errorUpdatedAt: cachedErrorUpdatedAt };
  }
  // NR-3: the shared cache holds RAW data — project it for this query.
  const selected = projectQueryData<TData, TError>(cached, query.select);
  if (selected.error !== null) {
    return {
      ...selected, status: 'error', isFetching: false,
      dataUpdatedAt: cachedDataUpdatedAt ?? 0, errorUpdatedAt: Date.now(),
    };
  }
  let initialData = selected.data;
  if (initialData === undefined && query.initialData !== undefined) {
    initialData = typeof query.initialData === 'function' ? (query.initialData as () => TData)() : query.initialData;
  }
  if (initialData === undefined && query.placeholderData !== undefined) {
    initialData =
      typeof query.placeholderData === 'function'
        ? (query.placeholderData as () => TData | undefined)()
        : query.placeholderData;
  }

  // Surface a cached error when there's no data to show. This lets a suspense
  // retry settle on the error (and escalate to the boundary) instead of seeing
  // an idle state and re-suspending forever.
  const hasError = initialData === undefined && cachedError != null;

  return {
    data: initialData,
    error: hasError ? cachedError : null,
    status: initialData !== undefined ? 'success' : hasError ? 'error' : 'idle',
    isFetching: false,
    dataUpdatedAt: cachedDataUpdatedAt ?? query.initialDataUpdatedAt ?? 0,
    errorUpdatedAt: hasError ? cachedErrorUpdatedAt : 0,
  };
}

/**
 * useQueries hook
 *
 * Executes multiple queries in parallel with combined state management.
 *
 * @example
 * ```tsx
 * const results = useQueries({
 *   queries: [
 *     { queryKey: ['user', 1], queryFn: () => fetchUser(1) },
 *     { queryKey: ['user', 2], queryFn: () => fetchUser(2) },
 *     { queryKey: ['posts'], queryFn: () => fetchPosts() },
 *   ],
 * });
 *
 * // With combine function
 * const { users, posts } = useQueries({
 *   queries: [
 *     { queryKey: ['users'], queryFn: fetchUsers },
 *     { queryKey: ['posts'], queryFn: fetchPosts },
 *   ],
 *   combine: (results) => ({
 *     users: results[0].data,
 *     posts: results[1].data,
 *   }),
 * });
 * ```
 */
export function useQueries<TResults extends readonly QueryObserverResult[], TCombinedResult = TResults>(
  options: UseQueriesOptions<TResults, TCombinedResult>
): TCombinedResult {
  const { queries, combine } = options;
  const client = useNetronClient();
  const defaults = useDefaults();
  const { isHydrating } = useHydration();

  // Refs for stable callbacks and tracking
  const isMounted = useRef(true);
  const fetchCounts = useRef<number[]>([]);
  // keepPreviousData (per query): which queryKeyHash each index's `data` belongs
  // to. When it lags the current hash (that query's key changed) the carried-over
  // data is "previous" and we flag isPreviousData.
  const dataKeyRefs = useRef(queries.map(query => hashQueryKey(query.queryKey)));
  // suspense (per query): the in-flight cold-load prime promise per index.
  const suspendPromiseRefs = useRef<(Promise<void> | null)[]>([]);

  const queryKeyHashes = useMemo(() => queries.map(query => hashQueryKey(query.queryKey)), [queries]);
  const readInitialState = (index: number) => {
    const query = queries[index]!;
    const cached = client.getQueryCache().getQuery<unknown, NonNullable<TResults[number]['error']>>(query.queryKey)?.state;
    return createInitialState(query, cached?.data, cached?.error ?? null, cached?.errorUpdatedAt, cached?.dataUpdatedAt, cached?.readDenied);
  };
  // A recycled slot may have the same key and client as a removed observer.
  // Retain an identity only for a continuously mounted key at this index.
  const [observed, setObserved] = useState(() => ({
    client, hashes: queryKeyHashes, slots: queryKeyHashes.map(() => Symbol()),
  }));
  const { slots } = observed;
  const [states, setStates] = useState<QueryState<unknown, unknown>[]>(() => queries.map((_, i) => readInitialState(i)));
  if (observed.client !== client || observed.hashes.length !== queryKeyHashes.length ||
      observed.hashes.some((hash, i) => hash !== queryKeyHashes[i])) {
    setObserved({
      client,
      hashes: queryKeyHashes,
      slots: queryKeyHashes.map((hash, index) =>
        client === observed.client && observed.hashes[index] === hash ? slots[index]! : Symbol()),
    });
    setStates(queries.map((query, i) => {
      if (client === observed.client && observed.hashes[i] === queryKeyHashes[i]) return states[i]!;
      const next = readInitialState(i);
      if (client === observed.client && query.keepPreviousData && next.error === null &&
          next.data === undefined && states[i]?.data !== undefined) {
        return { ...next, data: states[i]?.data };
      }
      dataKeyRefs.current[i] = queryKeyHashes[i]!;
      return next;
    }));
  }
  const activeKeys = useRef<{ client: typeof client; keys: (string | null)[] } | null>(null);
  const activation = JSON.stringify(queries.map((query, index) => [queryKeyHashes[index], query.enabled ?? true]));
  const currentQuery = useCommittedCallback((index: number, slot: symbol) =>
    slots[index] === slot ? queries[index] : undefined);

  useEffect(() => {
    isMounted.current = true;
    return () => { isMounted.current = false; };
  }, []);

  // Update a single query's state
  const updateState = useCallback((index: number, update: Partial<QueryState<unknown, unknown>>) => {
    if (!isMounted.current) return;
    setStates((prev) => {
      const next = [...prev];
      const current = next[index];
      if (current) {
        next[index] = { ...current, ...update };
      }
      return next;
    });
  }, []);

  // Fetch function for a single query
  const fetchQuery = useCallback(
    async (index: number): Promise<void> => {
      const query = currentQuery(index, slots[index]!);
      if (!query || !isMounted.current) return;

      fetchCounts.current[index] = (fetchCounts.current[index] ?? 0) + 1;
      const currentFetch = fetchCounts.current[index];
      const queryCache = client.getQueryCache();

      const currentStatus = states[index]?.status ?? 'idle';
      updateState(index, {
        isFetching: true,
        status: currentStatus === 'idle' ? 'loading' : currentStatus,
      });

      // Share the same raw fetch as useQuery, including its write ordering.
      const request = queryCache.observeFetch(
        query.queryKey,
        signal => fetchWithRetry(
          () => query.queryFn({ queryKey: query.queryKey, signal }),
          signal,
          query.retry ?? defaults.retry,
          query.retryDelay,
        ),
        query.staleTime ?? defaults.staleTime,
      );
      const observer = () => isMounted.current && currentFetch === fetchCounts.current[index] && request.isCurrent()
        ? currentQuery(index, slots[index]!)
        : undefined;
      // The cache subscription publishes the result using the latest selector.
      // A callback from an older render must not write its projection over it.
      try {
        const raw = await request.promise;
        const active = observer();
        if (!active) return;
        const { data, error } = projectQueryData(raw, active.select);
        if (error !== null) throw error;
        active.onSuccess?.(data as never);
        active.onSettled?.(data as never, null);
      } catch (err) {
        const active = observer();
        if (!active) return;
        active.onError?.(err as never);
        active.onSettled?.(undefined, err as never);
      }
    },
    [client, defaults.retry, defaults.staleTime, slots, states, updateState, currentQuery]
  );

  // Remove function for a single query
  const createRemove = useCallback(
    (index: number) => () => {
      const query = isMounted.current && currentQuery(index, slots[index]!);
      if (query) client.getQueryCache().remove(query.queryKey);
    },
    [client, currentQuery, slots]
  );

  // Refetch function for a single query - defined after createRemove to avoid circular dependency
  const createRefetch = useCallback(
    (index: number) => async (): Promise<QueryResult<unknown, unknown>> => {
      await fetchQuery(index);
      // NR-6: read the FRESH result from the cache — the source of truth that
      // fetchQuery just wrote. The `states` array captured in this closure is a
      // stale snapshot after the await (the updateState fetchQuery triggered has
      // not been committed yet), so the returned result used to be pre-fetch.
      const query = queries[index];
      const cached = query ? client.getQueryCache().getQuery(query.queryKey) : undefined;
      const s = cached?.state;
      const selected = projectQueryData(s?.data, query?.select);
      const stateStatus = selected.error !== null ? 'error' : s?.status ?? 'idle';
      const stateData = selected.data;
      const stateError = selected.error ?? s?.error ?? null;
      const stateDataUpdatedAt = s?.dataUpdatedAt ?? 0;
      const stateErrorUpdatedAt = selected.error !== null ? Date.now() : s?.errorUpdatedAt ?? 0;
      const cache = client.getQueryCache();
      const fetching = query !== undefined && cache.isFetching(query.queryKey);

      return {
        data: stateData,
        error: stateError,
        status: stateStatus,
        isLoading: stateStatus === 'loading',
        isError: stateStatus === 'error',
        isSuccess: stateStatus === 'success',
        isIdle: stateStatus === 'idle',
        isFetching: fetching,
        isRefetching: fetching && stateStatus !== 'loading',
        isStale: !query || cache.isStale(query.queryKey, query.staleTime ?? defaults.staleTime),
        isPreviousData: false,
        dataUpdatedAt: stateDataUpdatedAt,
        errorUpdatedAt: stateErrorUpdatedAt,
        refetch: createRefetch(index),
        remove: createRemove(index),
      };
    },
    [fetchQuery, queries, client, createRemove, defaults.staleTime]
  );

  // suspense: a render-safe cold-load fetch for a single query. Writes the
  // result (or error) into the shared cache WITHOUT touching component state, so
  // it can run during render (in the throw path). On the post-resolve retry the
  // cache-seeded initial state renders (or escalates the error) normally.
  // Single-attempt — a cold suspense load that fails surfaces to the boundary.
  const primeQuery = useCallback(
    async (index: number): Promise<void> => {
      const query = queries[index];
      if (!query) return;
      const queryCache = client.getQueryCache();
      await queryCache.getOrCreateFetch(
        query.queryKey,
        async signal => query.queryFn({ queryKey: query.queryKey, signal }),
        query.staleTime ?? defaults.staleTime,
      ).catch(() => {
        // The next render reads the committed error and escalates it.
      });
    },
    [queries, client, defaults.staleTime]
  );

  // Initial fetch effect - runs all queries in parallel
  const activateObservers = useCommittedCallback(() => {
    if (isHydrating) { activeKeys.current = null; return; }
    const previous = activeKeys.current;
    const keys = queries.map((query, index) => query.enabled === false ? null : queryKeyHashes[index]!);
    activeKeys.current = { client, keys };

    const fetchPromises: Promise<void>[] = [];

    queries.forEach((query, index) => {
      if (keys[index] === null || (previous?.client === client && previous.keys[index] === keys[index])) return;

      const staleTime = query.staleTime ?? defaults.staleTime;
      const cache = client.getQueryCache();
      const cached = cache.get(query.queryKey);
      const needsFetch = cached === undefined || cache.isStale(query.queryKey, staleTime);

      if (needsFetch) {
        fetchPromises.push(fetchQuery(index));
      } else if (cached !== undefined && states[index]?.data === undefined) {
        // Sync from cache (NR-3: project the raw shared entry for this query).
        const selected = projectQueryData(cached, query.select);
        updateState(index, {
          ...selected,
          status: selected.error !== null ? 'error' : 'success',
        });
        dataKeyRefs.current[index] = queryKeyHashes[index]!;
      }
    });

    // Execute all fetches in parallel
    if (fetchPromises.length > 0) {
      Promise.all(fetchPromises).catch(() => {
        // Errors already handled in individual fetchQuery calls
      });
    }
  });

  // Cache subscriptions for all queries
  const syncObserver = useCommittedCallback((index: number, slot: symbol) => {
    const query = currentQuery(index, slot);
    if (!query) return;
    const hash = queryKeyHashes[index]!;
    const cache = client.getQueryCache();
    const state = cache.getQuery(query.queryKey)?.state;
    if (!state) {
      dataKeyRefs.current[index] = hash;
      updateState(index, {
        data: undefined, error: null, status: 'idle', isFetching: false, dataUpdatedAt: 0, errorUpdatedAt: 0,
      });
      return;
    }
    if (state.status === 'loading' && state.data === undefined) {
      updateState(index, { isFetching: true });
      return;
    }
    if (state.data !== undefined) dataKeyRefs.current[index] = hash;
    const selected = projectQueryData(state.data, query.select);
    updateState(index, {
      data: selected.data,
      status: selected.error !== null ? 'error' : state.status,
      error: selected.error ?? state.error,
      dataUpdatedAt: state.dataUpdatedAt,
      errorUpdatedAt: selected.error !== null ? Date.now() : state.errorUpdatedAt,
      isFetching: cache.isFetching(query.queryKey),
    });
  });
  const subscribeObservers = useCommittedCallback(() => {
    const unsubscribers = queries.map((query, index) => {
      const slot = slots[index]!;
      return client.getQueryCache().subscribe(query.queryKey, () => syncObserver(index, slot), query.cacheTime);
    });
    return () => { unsubscribers.forEach(unsubscribe => unsubscribe()); };
  });
  useEffect(subscribeObservers, [client, activation, subscribeObservers]);
  const previousKeys = states.map((state, index) =>
    state.data !== undefined && dataKeyRefs.current[index] !== queryKeyHashes[index]
      ? dataKeyRefs.current[index] : undefined);
  const previousKeysId = JSON.stringify(previousKeys);
  const watchPrevious = useCommittedCallback(() => {
    const subscriptions = previousKeys.map((hash, index) => {
      if (!hash) return undefined;
      return client.getQueryCache().watchPrevious(hash, () => {
        if (dataKeyRefs.current[index] === hash) updateState(index, { data: undefined, dataUpdatedAt: 0 });
      });
    });
    return () => subscriptions.forEach(stop => stop?.());
  });
  useEffect(watchPrevious, [client, previousKeysId, watchPrevious]);
  useEffect(activateObservers, [client, activation, isHydrating, activateObservers]);

  // Refetch intervals
  useEffect(() => {
    const intervals: ReturnType<typeof setInterval>[] = [];

    queries.forEach((query, index) => {
      const enabled = query.enabled ?? true;
      const refetchInterval = query.refetchInterval;

      if (enabled && refetchInterval && refetchInterval > 0) {
        const intervalId = setInterval(() => {
          // Swallowed here only: `fetchQuery` records the failure as
          // `status: 'error'` on the query state, which is where a consumer
          // reads it. This guards the floating promise, nothing else.
          fetchQuery(index).catch(() => {});
        }, refetchInterval);
        intervals.push(intervalId);
      }
    });

    return () => {
      intervals.forEach((id) => clearInterval(id));
    };
  }, [queries, fetchQuery]);

  // Window focus refetch
  useEffect(() => {
    const handleFocus = () => {
      queries.forEach((query, index) => {
        const enabled = query.enabled ?? true;
        const refetchOnWindowFocus = query.refetchOnWindowFocus ?? defaults.refetchOnWindowFocus;
        const staleTime = query.staleTime ?? defaults.staleTime;
        const isStale = client.getQueryCache().isStale(query.queryKey, staleTime);

        if (enabled && refetchOnWindowFocus && isStale) {
          // Swallowed here only: `fetchQuery` records the failure as
          // `status: 'error'` on the query state, which is where a consumer
          // reads it. This guards the floating promise, nothing else.
          fetchQuery(index).catch(() => {});
        }
      });
    };

    window.addEventListener('focus', handleFocus);
    return () => window.removeEventListener('focus', handleFocus);
  }, [client, queries, defaults.refetchOnWindowFocus, defaults.staleTime, fetchQuery]);

  // Build results array
  const results = useMemo(
    () =>
      states.map((state, index) => {
        const query = queries[index];
        const staleTime = query?.staleTime ?? defaults.staleTime;
        const isStale = !query || client.getQueryCache().isStale(query.queryKey, staleTime);

        const stateStatus = state?.status ?? 'idle';
        const stateIsFetching = state?.isFetching ?? false;

        // keepPreviousData: this index's `data` is "previous" while a key change
        // is in flight (its key-ownership lags the current hash). Gated per query.
        const isPreviousData =
          ((query as { keepPreviousData?: boolean } | undefined)?.keepPreviousData ?? false) &&
          dataKeyRefs.current[index] !== queryKeyHashes[index] &&
          state?.data !== undefined;

        return {
          data: state?.data,
          error: state?.error ?? null,
          status: stateStatus,
          isLoading: stateStatus === 'loading',
          isError: stateStatus === 'error',
          isSuccess: stateStatus === 'success',
          isIdle: stateStatus === 'idle',
          isFetching: stateIsFetching,
          isRefetching: stateIsFetching && stateStatus !== 'loading',
          isStale,
          isPreviousData,
          dataUpdatedAt: state.dataUpdatedAt,
          errorUpdatedAt: state?.errorUpdatedAt ?? 0,
          refetch: createRefetch(index),
          remove: createRemove(index),
        } as QueryObserverResult;
      }) as unknown as TResults,
    [client, states, queries, queryKeyHashes, defaults.staleTime, createRefetch, createRemove]
  );

  // Apply combine function if provided, otherwise return results array
  const combined = useMemo(() => {
    if (combine) {
      return combine(results);
    }
    return results as unknown as TCombinedResult;
  }, [results, combine]);

  // suspense + useErrorBoundary (per query), AFTER all hooks (plain control flow):
  //  - an error from a query that opted into useErrorBoundary (or suspense, which
  //    implies it) → re-throw to the nearest React error boundary;
  //  - a cold suspense query with no data/error yet → prime it and collect its
  //    in-flight promise, then throw the combined promise so a <Suspense>
  //    boundary shows its fallback until ALL such queries resolve.
  const resultList = results as unknown as QueryObserverResult[];
  const pendingSuspense: Promise<void>[] = [];
  for (let i = 0; i < queries.length; i++) {
    const q = queries[i] as
      | { enabled?: boolean; suspense?: boolean; useErrorBoundary?: boolean | ((e: unknown) => boolean) }
      | undefined;
    if (!q) continue;
    const err = resultList[i]?.error;

    if (err != null) {
      const opt = q.useErrorBoundary;
      const escalate = !!q.suspense || (typeof opt === 'function' ? opt(err) : !!opt);
      if (escalate) throw err;
      continue; // errored but not escalated → surface it in the result, don't suspend
    }

    const enabled = q.enabled ?? true;
    if (q.suspense && enabled && !isHydrating && resultList[i]?.data === undefined) {
      if (!suspendPromiseRefs.current[i]) {
        suspendPromiseRefs.current[i] = primeQuery(i).finally(() => {
          suspendPromiseRefs.current[i] = null;
        });
      }
      pendingSuspense.push(suspendPromiseRefs.current[i]!);
    }
  }
  if (pendingSuspense.length > 0) {
    throw Promise.all(pendingSuspense) as unknown as Promise<void>;
  }

  return combined;
}

export default useQueries;
