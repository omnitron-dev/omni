import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import type { NetronError } from '@omnitron-dev/netron-browser';
import { cacheKeyHash, sensitiveKey } from '../cache/sensitive-key.js';
import { useNetronClient } from '../core/context.js';
import type { QueryOptions, QueryResult } from '../core/types.js';
import { useActiveObserver, useCommitEffect, useCommittedCallback } from './useCommittedCallback.js';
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
  // A previous listener can intercept blur. In particular, a parent may take
  // focus while an embedded document is being restored from the back/forward cache.
  const blocked = () => suspendedDocuments.has(document) || hidden() ||
    (requireFocus && ((readers.size > 0 && blurred) || !document.hasFocus()));
  const snapshot = () => (requireFocus || !readers.size) && blocked() ? 0 : generation;

  function close() {
    const closed = generation;
    generation = 0;
    for (const reader of [...readers]) reader(closed);
  }

  function reconcileFocus() {
    // A single reader may have rendered without focus while its siblings
    // still hold completed data. Retire the shared generation before paint.
    // This runs inside a React commit, so it must not call flushSync.
    if (requireFocus && generation && blocked()) close();
  }

  function update() {
    if (blocked()) {
      // A page may freeze before a normal React update can commit.
      if (generation) flushSync(close);
    } else if (!generation) {
      generation = ++nextGeneration;
      for (const reader of [...readers]) reader();
    }
  }

  const focus = () => { blurred = false; update(); };
  const blur = () => { blurred = true; update(); };

  function observe(reader: Listener) {
    if (!readers.size) {
      blurred = false;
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
  return { observe, snapshot, reconcileFocus, current: (page: number) => !!page && page === generation && !blocked() };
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
    lastReadRevision: 0, isReadConfirmed: false,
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
  useCommitEffect(() => {
    if (!page) lifetime.reconcileFocus();
  }, [lifetime, page]);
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
