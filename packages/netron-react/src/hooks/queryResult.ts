import { projectQueryData } from '../cache/utils.js';
import type { QueryCache } from '../cache/query-cache.js';
import type { useNetronClient } from '../core/context.js';
import type { Query, QueryObserverOptions, QueryOptions, QueryRead, QueryResult } from '../core/types.js';

export function queryRead(state?: QueryRead): QueryRead {
  return {
    lastReadRevision: state?.lastReadRevision ?? 0,
    isReadConfirmed: state?.isReadConfirmed ?? false,
  };
}

/** Close the render-to-subscribe gap without projecting every warm entry twice. */
export function subscribeQuery(
  cache: QueryCache,
  { queryKey, enabled, cacheTime }: Pick<QueryOptions, 'queryKey' | 'enabled' | 'cacheTime'>,
  seen: Query<unknown, unknown>['state'] | undefined,
  wasFetching: boolean,
  notify: () => void,
  infinite = false,
): () => void {
  const unsubscribe = cache.subscribe(queryKey, notify, cacheTime, infinite, enabled);
  const current = cache.getQuery(queryKey, infinite)?.state;
  // subscribe already reports a denial synchronously.
  if (!current?.readDenied && (
    (current === undefined) !== (seen === undefined) ||
    !Object.is(current?.data, seen?.data) ||
    current?.dataUpdatedAt !== seen?.dataUpdatedAt ||
    current?.lastReadRevision !== seen?.lastReadRevision ||
    current?.isReadConfirmed !== seen?.isReadConfirmed ||
    current?.error !== seen?.error ||
    current?.errorUpdatedAt !== seen?.errorUpdatedAt ||
    current?.isInvalidated !== seen?.isInvalidated ||
    cache.isFetching(queryKey, infinite) !== wasFetching
  )) notify();
  return unsubscribe;
}

/** Remounting with retained data must not hide a failed background read. */
export function initialQueryValue<T, E>(
  options: QueryObserverOptions<T, E>, state?: Query<T, E>['state'],
): QueryRead & { data: T | undefined; error: E | null } {
  const { initialData, placeholderData } = options;
  const { data, error } = projectQueryData<T, E>(state?.data, options.select);
  let value = data;
  if (!state?.readDenied && state?.data === undefined) {
    const seed = initialData === undefined ? placeholderData : initialData;
    value = typeof seed === 'function' ? (seed as () => T | undefined)() : seed;
  }
  return {
    data: value,
    error: error ?? state?.error ?? null,
    lastReadRevision: state?.lastReadRevision ?? 0,
    isReadConfirmed: state?.isReadConfirmed === true && state.data !== undefined,
  };
}

type Snapshot<T, E> = Omit<QueryResult<T, E>, 'isLoading' | 'isError' | 'isIdle' | 'isSuccess' | 'isRefetching'>;

export function queryResult<T, E>(snapshot: Snapshot<T, E>): QueryResult<T, E> {
  const { status } = snapshot;
  return {
    ...snapshot,
    isReadConfirmed: snapshot.isReadConfirmed && status === 'success' && !snapshot.isPreviousData,
    isLoading: status === 'loading',
    isError: status === 'error',
    isIdle: status === 'idle',
    isSuccess: status === 'success',
    isRefetching: snapshot.isFetching && status !== 'loading',
  };
}

/** A newer write may win between transport resolution and the refetch continuation. */
export function committedQueryResult<T, E>(
  client: ReturnType<typeof useNetronClient>,
  scope: number,
  { queryKey, select }: Pick<QueryOptions<T, E>, 'queryKey' | 'select'>,
  staleTime: number | undefined,
  refetch: QueryResult<T, E>['refetch'],
  remove: () => void,
): QueryResult<T, E> {
  const cache = client.getQueryCache();
  const sameScope = scope === client.getQueryScopeRevision();
  const state = sameScope ? cache.getQuery<T, E>(queryKey)?.state : undefined;
  const selected = projectQueryData<T, E>(state?.data, select);
  return queryResult<T, E>({
    ...queryRead(state),
    data: selected.data,
    error: selected.error ?? state?.error ?? null,
    status: selected.error !== null ? 'error' : state?.status ?? 'idle',
    isFetching: sameScope && cache.isFetching(queryKey),
    isStale: !sameScope || cache.isStale(queryKey, staleTime),
    isPreviousData: false,
    dataUpdatedAt: state?.dataUpdatedAt ?? 0,
    errorUpdatedAt: selected.error !== null ? Date.now() : state?.errorUpdatedAt ?? 0,
    refetch,
    remove,
  });
}
