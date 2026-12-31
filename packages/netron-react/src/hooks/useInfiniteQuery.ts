/**
 * useInfiniteQuery - Hook for paginated/infinite scroll data fetching
 */

import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import type { NetronError } from '@omnitron-dev/netron-browser';
import { useActiveObserver, useCommittedCallback } from './useCommittedCallback.js';
import { fetchWithRetry } from './fetchWithRetry.js';
import { queryRead, subscribeQuery } from './queryResult.js';
import { useNetronClient, useDefaults, useHydration } from '../core/context.js';
import type {
  InfiniteData,
  InfiniteQueryOptions,
  InfiniteQueryResult,
} from '../core/types.js';
import { hashQueryKey } from '../cache/utils.js';

// Infinite-query types (InfiniteQueryOptions/Result/Data + the page-param
// context) are the canonical definitions in ../core/types.js — imported above.
// They previously lived here as a duplicate that shadowed the core ones.

/**
 * useInfiniteQuery hook
 *
 * Fetches paginated data with automatic caching and infinite scroll support.
 *
 * @example
 * ```tsx
 * const {
 *   data,
 *   fetchNextPage,
 *   hasNextPage,
 *   isFetchingNextPage,
 * } = useInfiniteQuery({
 *   queryKey: ['posts'],
 *   queryFn: ({ pageParam }) => fetchPosts({ cursor: pageParam }),
 *   getNextPageParam: (lastPage) => lastPage.nextCursor,
 *   initialPageParam: undefined,
 * });
 *
 * // Render pages
 * {data?.pages.map((page) => page.items.map((item) => <Item key={item.id} {...item} />))}
 *
 * // Load more button
 * <button onClick={() => fetchNextPage()} disabled={!hasNextPage || isFetchingNextPage}>
 *   {isFetchingNextPage ? 'Loading...' : 'Load More'}
 * </button>
 * ```
 */
export function useInfiniteQuery<TData = unknown, TError = NetronError, TPageParam = unknown>(
  options: InfiniteQueryOptions<TData, TError, TPageParam>
): InfiniteQueryResult<TData, TError> {
  const client = useNetronClient();
  const defaults = useDefaults();
  const { isHydrating } = useHydration();

  // Destructure options with defaults
  const {
    queryKey,
    queryFn,
    getNextPageParam,
    getPreviousPageParam,
    initialPageParam,
    maxPages,
    staleTime = defaults.staleTime,
    cacheTime = defaults.cacheTime,
    enabled = true,
    retry = defaults.retry,
    onSuccess,
    onError,
    // Aliased off the use-prefixed option name so the eslint react-hooks plugin
    // doesn't treat the call below as a hook call (rules-of-hooks false positive).
    useErrorBoundary: errorBoundary = false,
    suspense = false,
    keepPreviousData = false,
  } = options;

  // State — initialised from the shared QueryCache so a remount
  // inside the `staleTime` window hydrates synchronously
  // (cached pages and status='success') without
  // refetching. See useQuery for the full rationale.
  const cachedQueryOnInit = client.getQueryCache().getQuery<InfiniteData<TData>, TError>(queryKey, true);
  const [read, setRead] = useState(() => queryRead(cachedQueryOnInit?.state));

  const [data, setData] = useState<InfiniteData<TData> | undefined>(
    cachedQueryOnInit?.state.data,
  );

  const [error, setError] = useState<TError | null>(
    cachedQueryOnInit?.state.error ?? null,
  );
  const [status, setStatus] = useState<'idle' | 'loading' | 'success' | 'error'>(() => {
    if (cachedQueryOnInit?.state.status === 'error') return 'error';
    if (data !== undefined) return 'success';
    return 'idle';
  });
  const [isFetching, setIsFetching] = useState(() => client.getQueryCache().isFetching(queryKey, true));
  const [isFetchingNextPage, setIsFetchingNextPage] = useState(false);
  const [isFetchingPreviousPage, setIsFetchingPreviousPage] = useState(false);

  // Refs for stable callbacks and preventing race conditions
  const queryKeyHash = useMemo(() => hashQueryKey(queryKey), [queryKey]);
  const isActive = useActiveObserver(client, queryKeyHash);
  const fetchCount = useRef(0);
  // keepPreviousData: which queryKeyHash the current `data` belongs to. When it
  // lags `queryKeyHash` (a key change is in flight) the carried-over pages are
  // "previous data": we keep rendering them and flag isPreviousData. Also lets
  // the initial-fetch effect distinguish "no data" from "data for the old key"
  // so a changed key actually refetches. Initialised to the mount key (any
  // initial `data` came from that key's cache entry).
  const dataKeyRef = useRef(queryKeyHash);

  const [observed, setObserved] = useState({ client, key: queryKeyHash });
  if (observed.client !== client || observed.key !== queryKeyHash) {
    const cached = cachedQueryOnInit?.state;
    const previous = keepPreviousData && observed.client === client && !cached?.readDenied ? data : undefined;
    setObserved({ client, key: queryKeyHash });
    setData(cached?.data ?? previous);
    setRead(queryRead(cached));
    setError(cached?.error ?? null);
    setStatus(cached?.status === 'error' ? 'error' : cached?.data !== undefined ? 'success' : 'idle');
    setIsFetching(client.getQueryCache().isFetching(queryKey, true));
    setIsFetchingNextPage(false);
    setIsFetchingPreviousPage(false);
    if (cached?.data !== undefined || previous === undefined) dataKeyRef.current = queryKeyHash;
  }
  useEffect(() => () => { fetchCount.current++; }, [client, queryKeyHash]);

  // Calculate hasNextPage and hasPreviousPage
  const hasNextPage = useMemo(() => {
    if (!data || data.pages.length === 0) return false;
    const lastPage = data.pages[data.pages.length - 1]!;
    return getNextPageParam(lastPage, data.pages) !== undefined;
  }, [data, getNextPageParam]);

  const hasPreviousPage = useMemo(() => {
    if (!data || data.pages.length === 0 || !getPreviousPageParam) return false;
    const firstPage = data.pages[0]!;
    return getPreviousPageParam(firstPage, data.pages) !== undefined;
  }, [data, getPreviousPageParam]);

  // Use only the pages for this key. A previous key may still be visible
  // through keepPreviousData while its replacement is loading.
  const fetchPages = useCallback(async (direction: 'refresh' | 'next' | 'previous'): Promise<void> => {
    if (!isActive()) return;
    const cache = client.getQueryCache();
    const cached = cache.get<InfiniteData<TData>>(queryKey, true);
    let params = cached?.pageParams.length ? cached.pageParams : [initialPageParam];
    if (direction !== 'refresh') {
      if (!cached?.pages.length || cache.isFetching(queryKey, true)) return;
      const pages = cached.pages;
      const cursor = direction === 'next'
        ? getNextPageParam(pages[pages.length - 1]!, pages)
        : getPreviousPageParam?.(pages[0]!, pages);
      if (cursor === undefined) return;
      params = [cursor];
    }

    const currentFetch = ++fetchCount.current;
    setIsFetching(true);
    setIsFetchingNextPage(direction === 'next');
    setIsFetchingPreviousPage(direction === 'previous');
    if (status === 'idle') setStatus('loading');

    const request = cache.observeFetch(queryKey, async (signal, onBackoff) => {
      // Refresh the whole retained window in order and commit once, so a
      // failed or superseded page never leaves a mix of old and new pages.
      const pages: TData[] = [];
      for (const param of params) {
        const pageParam = param as TPageParam;
        pages.push(await fetchWithRetry(
          () => queryFn({ queryKey, pageParam, signal }), signal, retry, undefined, cache.recordRetry, onBackoff,
        ));
      }
      if (!cached || direction === 'refresh') return { pages, pageParams: params };

      const append = direction === 'next';
      const allPages = append ? [...cached.pages, ...pages] : [...pages, ...cached.pages];
      const pageParams = append ? [...cached.pageParams, ...params] : [...params, ...cached.pageParams];
      if (!maxPages || allPages.length <= maxPages) return { pages: allPages, pageParams };
      return {
        pages: append ? allPages.slice(-maxPages) : allPages.slice(0, maxPages),
        pageParams: append ? pageParams.slice(-maxPages) : pageParams.slice(0, maxPages),
      };
    }, staleTime, direction === 'refresh' ? 'infinite' : 'page');
    const isCurrent = () => isActive() && currentFetch === fetchCount.current && request.isCurrent();
    try {
      const result = await request.promise;
      if (!isCurrent()) return;
      onSuccess?.(result);
    } catch (err) {
      if (!isCurrent()) return;
      onError?.(err as TError);
    } finally {
      if (isActive() && currentFetch === fetchCount.current) {
        setIsFetching(cache.isFetching(queryKey, true));
        setIsFetchingNextPage(false);
        setIsFetchingPreviousPage(false);
      }
    }
  }, [
    isActive, client, queryKey, queryFn, retry, initialPageParam, getNextPageParam,
    getPreviousPageParam, staleTime, maxPages, onSuccess, onError, status,
  ]);

  const fetchNextPage = useCallback(() => fetchPages('next'), [fetchPages]);
  const fetchPreviousPage = useCallback(() => fetchPages('previous'), [fetchPages]);
  const refetch = useCallback(() => fetchPages('refresh'), [fetchPages]);

  // Check freshness only when this observer activates. A re-render or a failed
  // refresh must not trigger an unbounded loop, even with staleTime zero.
  const activateObserver = useCommittedCallback(() => {
    if (!enabled || isHydrating) return;
    const cache = client.getQueryCache();
    const cached = cache.get<InfiniteData<TData>>(queryKey, true);
    if (!cached?.pages.length || cache.isStale(queryKey, staleTime, true)) {
      void refetch();
    }
  });

  // Cache subscription — keep local mirror in lockstep with the
  // shared store on every mutation (write/error/invalidate/evict)
  // and forward the per-observer cacheTime hint for GC.
  const subscribeObserver = useCommittedCallback(() => {
    const cache = client.getQueryCache();
    return subscribeQuery(
      cache,
      { queryKey, enabled, cacheTime },
      cachedQueryOnInit?.state,
      isFetching,
      () => {
        if (!isActive()) return;
        const query = cache.getQuery<InfiniteData<TData>, TError>(queryKey, true);
        setRead(queryRead(query?.state));
        if (!query) {
          dataKeyRef.current = queryKeyHash;
          setData(undefined);
          setError(null);
          setStatus('idle');
          setIsFetching(false);
          setIsFetchingNextPage(false);
          setIsFetchingPreviousPage(false);
          return;
        }
        const s = query.state;
        if (s.status === 'loading' && s.data === undefined) {
          // Retain placeholder or previous-key data until this read settles.
          setIsFetching(true);
          return;
        }
        setData(s.data);
        setError(s.error);
        setStatus(s.status === 'loading' ? (s.data !== undefined ? 'success' : 'loading') : s.status);
        const fetching = cache.isFetching(queryKey, true);
        setIsFetching(fetching);
        if (!fetching) {
          setIsFetchingNextPage(false);
          setIsFetchingPreviousPage(false);
        }
        if (s.data !== undefined) dataKeyRef.current = queryKeyHash; // mirror belongs to current key
      },
      true, // NR-3b: subscribe to the infinite-query variant
    );
  });
  useEffect(subscribeObserver, [client, queryKeyHash, cacheTime, enabled, subscribeObserver]);
  // Subscribe first so a synchronous write inside queryFn is also observed.
  useEffect(activateObserver, [client, queryKeyHash, enabled, isHydrating, activateObserver]);

  // keepPreviousData: while a key change is in flight the carried-over pages
  // (still in `data`) belong to the PREVIOUS key. Surface that via isPreviousData;
  // gated on the option (default off → always false).
  const isPreviousData =
    keepPreviousData && dataKeyRef.current !== queryKeyHash && data !== undefined;
  const carriedFrom = isPreviousData ? dataKeyRef.current : undefined;
  useEffect(() => {
    if (!carriedFrom) return undefined;
    return client.getQueryCache().watchPrevious(carriedFrom, () => {
      if (dataKeyRef.current === carriedFrom) setData(undefined);
    }, true);
  }, [client, carriedFrom]);

  // Return result
  const result = useMemo(
    () => ({
      lastReadRevision: read.lastReadRevision,
      isReadConfirmed: read.isReadConfirmed && status === 'success' && !isPreviousData,
      data,
      error,
      status,
      isLoading: status === 'loading',
      isFetching,
      isFetchingNextPage,
      isFetchingPreviousPage,
      isError: status === 'error',
      isSuccess: status === 'success',
      isPreviousData,
      hasNextPage,
      hasPreviousPage,
      fetchNextPage,
      fetchPreviousPage,
      refetch,
    }),
    [
      read,
      data,
      error,
      status,
      isFetching,
      isFetchingNextPage,
      isFetchingPreviousPage,
      isPreviousData,
      hasNextPage,
      hasPreviousPage,
      fetchNextPage,
      fetchPreviousPage,
      refetch,
    ]
  );

  // suspense: on the initial cold load (no pages yet) throw the in-flight prime
  // so a <Suspense> boundary shows its fallback. The prime fetches page 1 into
  // the shared cache; when it resolves React re-renders and the cache-seeded
  // initial state satisfies this hook without a throw. AFTER all hooks; gated on
  // the option (default off). keepPreviousData keeps `data` defined across a key
  // change, so this only fires for a genuine cold load, never a key swap.
  if (suspense && error === null && data === undefined && enabled && !isHydrating) {
    throw client.getQueryCache().getOrCreateFetch(queryKey, async signal => {
      const page = await fetchWithRetry(
        () => queryFn({ queryKey, pageParam: initialPageParam, signal }), signal, retry, undefined, client.getQueryCache().recordRetry,
      );
      return { pages: [page], pageParams: [initialPageParam] };
    }, staleTime, true);
  }

  // useErrorBoundary: re-throw a query error (boolean or predicate) to the
  // nearest React error boundary during render. AFTER all hooks; gated on the
  // option (default off → `result` returned unchanged).
  if (error !== null) {
    const escalate =
      typeof errorBoundary === 'function' ? errorBoundary(error) : !!errorBoundary;
    if (escalate) throw error;
  }

  return result;
}

export default useInfiniteQuery;
