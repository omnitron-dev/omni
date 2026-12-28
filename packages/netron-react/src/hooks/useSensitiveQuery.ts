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
  /** Also withdraw on window blur, even if the tab is still visible. */
  clearOnWindowBlur?: boolean;
  /** Share one non-secret ID per visit. Rotate it when replacing a still-mounted view. */
  visitKey?: string | number;
};

type Listener = (closedGeneration?: number) => void;
const serverSnapshot = () => 0;
const hidden = () => document.hidden || document.visibilityState === 'hidden';
let nextGeneration = 0;

// The document can outlive every observer and even switch focus policy
// between pagehide and pageshow. Keep only the page phase across those gaps.
// These stable capture listeners hold no client, key, query or reader.
const suspendedDocuments = new WeakSet<Document>();
const suspendDocument = () => { suspendedDocuments.add(document); };
const resumeDocument = () => { suspendedDocuments.delete(document); };

// All readers of the same policy share one listener set. A stricter reader
// must never join a still-visible read that survived losing window focus.
function pageLifetime(requireFocus: boolean) {
  const readers = new Set<Listener>();
  let generation = ++nextGeneration;
  let blurred = false;
  const blocked = () => suspendedDocuments.has(document) || hidden() ||
    (requireFocus && (readers.size ? blurred : !document.hasFocus()));
  const snapshot = () => readers.size === 0 && blocked() ? 0 : generation;

  function update() {
    if (blocked()) {
      if (!generation) return;
      const closed = generation;
      generation = 0;
      // A page may freeze before a normal React update can commit.
      flushSync(() => { for (const reader of [...readers]) reader(closed); });
    } else if (!generation) {
      generation = ++nextGeneration;
      for (const reader of [...readers]) reader();
    }
  }

  const focus = () => { blurred = false; update(); };
  const blur = () => { blurred = true; update(); };

  function observe(reader: Listener) {
    if (!readers.size) {
      blurred = requireFocus && !document.hasFocus();
      generation = blocked() ? 0 : generation || ++nextGeneration;
      // The DOM deduplicates the two document-lifetime listeners by identity.
      window.addEventListener('pagehide', suspendDocument, true);
      window.addEventListener('pageshow', resumeDocument, true);
      window.addEventListener('pagehide', update);
      window.addEventListener('pageshow', update);
      window.addEventListener('focus', focus);
      if (requireFocus) window.addEventListener('blur', blur);
      document.addEventListener('visibilitychange', update);
    }
    readers.add(reader);
    return () => {
      readers.delete(reader);
      if (readers.size) return;
      window.removeEventListener('pagehide', update);
      window.removeEventListener('pageshow', update);
      window.removeEventListener('focus', focus);
      if (requireFocus) window.removeEventListener('blur', blur);
      document.removeEventListener('visibilitychange', update);
    };
  }
  return { observe, snapshot, current: (page: number) => !!page && page === generation && !blocked() };
}

const visiblePage = pageLifetime(false);
const focusedPage = pageLifetime(true);

// Refetch handlers for a single synchronous notification can belong to
// multiple observers with different projections. Retire the old read once,
// then let QueryCache share the replacement without sharing projections.
const refreshing = new WeakMap<object, Set<string>>();
function beginRefresh(cache: object, hash: string) {
  let active = refreshing.get(cache);
  if (!active) {
    active = new Set();
    refreshing.set(cache, active);
  }
  if (active.has(hash)) return false;
  active.add(hash);
  queueMicrotask(() => active.delete(hash));
  return true;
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
  const lifetime = options.clearOnWindowBlur ? focusedPage : visiblePage;
  const { visitKey } = options;
  const withdraw = useCommittedCallback((closed: number) => cache.remove(sensitiveKey(queryKey, closed, visitKey)));
  const subscribe = useCallback((notify: () => void) => lifetime.observe(closed => {
    if (closed) withdraw(closed);
    notify();
  }), [lifetime, withdraw]);
  const page = useSyncExternalStore(subscribe, lifetime.snapshot, serverSnapshot);
  const current = () => enabled && lifetime.current(page) &&
    client.getQueryScopeRevision() === scope && (isSessionActive?.() ?? true);
  const active = current();
  const key = useMemo(() => sensitiveKey(queryKey, active ? page : 0, visitKey), [queryKey, active, page, visitKey]);
  const hash = cacheKeyHash(key);
  const mounted = useActiveObserver(client, hash);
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
    if (beginRefresh(cache, hash)) {
      flushSync(() => cache.remove(key));
      if (!mounted() || !current()) return idle();
    }
    const next = await result.refetch();
    return mounted() && current() ? { ...next, refetch } : idle();
  };
  return { ...result, refetch };
}
