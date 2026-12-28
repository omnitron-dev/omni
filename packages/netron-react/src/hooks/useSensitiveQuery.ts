import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import type { NetronError } from '@omnitron-dev/netron-browser';
import { cacheKeyHash, sensitiveKey } from '../cache/sensitive-key.js';
import { useNetronClient } from '../core/context.js';
import type { QueryOptions, QueryResult } from '../core/types.js';
import { useActiveObserver, useCommittedCallback } from './useCommittedCallback.js';
import { useQuery } from './useQuery.js';

export type SensitiveQueryOptions<TData = unknown, TError = NetronError> = Pick<QueryOptions<TData, TError>,
  'queryKey' | 'queryFn' | 'enabled' | 'staleTime' | 'select' | 'onSuccess' | 'onError' | 'onSettled'
> & {
  /** Synchronous guard for the current session. Update cacheScope when the principal or grants change. */
  isSessionActive?: () => boolean;
};

type Listener = (closedGeneration?: number) => void;
const readers = new Set<Listener>();
let generation = 1;
const serverSnapshot = () => 0;
const hidden = () => document.hidden || document.visibilityState === 'hidden';
const snapshot = () => readers.size === 0 && hidden() ? 0 : generation;

function closePage() {
  if (!generation) return;
  const closed = generation;
  generation = 0;
  // A page may be frozen before a normal React update can commit.
  flushSync(() => { for (const reader of [...readers]) reader(closed); });
}

let nextGeneration = 1;
function openPage() {
  if (generation || hidden()) return;
  generation = ++nextGeneration;
  for (const reader of [...readers]) reader();
}

function visibilityChanged() {
  if (hidden()) closePage();
  else openPage();
}

function observePage(reader: Listener) {
  if (!readers.size) {
    generation = hidden() ? 0 : nextGeneration;
    window.addEventListener('pagehide', closePage);
    window.addEventListener('pageshow', openPage);
    window.addEventListener('focus', openPage);
    document.addEventListener('visibilitychange', visibilityChanged);
  }
  readers.add(reader);
  return () => {
    readers.delete(reader);
    if (readers.size) return;
    window.removeEventListener('pagehide', closePage);
    window.removeEventListener('pageshow', openPage);
    window.removeEventListener('focus', openPage);
    document.removeEventListener('visibilitychange', visibilityChanged);
  };
}

function idle<TData, TError>(): QueryResult<TData, TError> {
  const empty: QueryResult<TData, TError> = {
    status: 'idle', data: undefined, error: null, dataUpdatedAt: 0, errorUpdatedAt: 0,
    isIdle: true, isStale: true, isFetching: false, isLoading: false, isError: false,
    isSuccess: false, isRefetching: false, isPreviousData: false,
    refetch: async () => empty, remove: () => {},
  };
  return empty;
}

/** Share an access-scoped read only for the current visible lifetime of the page. */
export function useSensitiveQuery<TData = unknown, TError = NetronError>(
  options: SensitiveQueryOptions<TData, TError>,
): QueryResult<TData, TError> {
  const { queryKey, queryFn, enabled = true, isSessionActive, staleTime, select, onSuccess, onError, onSettled } = options;
  const client = useNetronClient();
  const cache = client.getQueryCache();
  const scope = client.getQueryScopeRevision();
  const withdraw = useCommittedCallback((closed: number) => cache.remove(sensitiveKey(queryKey, closed)));
  const subscribe = useCallback((notify: () => void) => observePage(closed => {
    if (closed) withdraw(closed);
    notify();
  }), [withdraw]);
  const page = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  const current = () => enabled && !!page && page === generation && !hidden() &&
    client.getQueryScopeRevision() === scope && (isSessionActive?.() ?? true);
  const active = current();
  const key = useMemo(() => sensitiveKey(queryKey, active ? page : 0), [queryKey, active, page]);
  const mounted = useActiveObserver(client, cacheKeyHash(key));
  const result = useQuery<TData, TError>({
    queryKey: key, enabled: active, staleTime, select, retry: false,
    refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      const checkSession = () => {
        signal.throwIfAborted();
        if (current()) return;
        cache.remove(key);
        throw new DOMException('Sensitive read expired', 'AbortError');
      };
      checkSession();
      const data = await queryFn({ queryKey, signal });
      checkSession();
      return data;
    },
    onSuccess: data => { if (current()) onSuccess?.(data); },
    onError: error => { if (current()) onError?.(error); },
    onSettled: (data, error) => { if (current()) onSettled?.(data, error); },
  });
  if (!active) return idle();
  const refetch = async (): Promise<QueryResult<TData, TError>> => {
    if (!mounted() || !current()) return idle();
    const next = await result.refetch();
    return mounted() && current() ? { ...next, refetch } : idle();
  };
  return { ...result, refetch };
}
