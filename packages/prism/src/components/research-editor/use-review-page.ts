'use client';

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReviewChannel } from './review-channel.js';

const idle = () => () => {};
const zero = () => 0;

/** Keep the current page visible during a push refresh, never across a cursor or revision change. */
export function useReviewPage<A extends Pick<ReviewChannel<unknown>, 'subscribe' | 'getVersion'>, Q, P>(
  api: A | undefined,
  query: Q,
  revisionId: string | undefined,
  load: (api: A, query: Q) => Promise<P | null>
) {
  // Closing and reopening even the same revision starts a distinct visit.
  const visit = useMemo(
    () => (api && revisionId ? { api, query, revisionId, load } : undefined),
    [api, query, revisionId, load]
  );
  const channel = visit?.api;
  const version = useSyncExternalStore(
    channel?.subscribe ?? idle,
    channel?.getVersion ?? zero,
    channel?.getVersion ?? zero
  );
  type Visit = NonNullable<typeof visit>;
  type Reads = { visit: Visit; running: number; next?: () => Promise<void> };
  const pending = useRef<Reads | undefined>(undefined);
  const [result, setResult] = useState<{ visit: Visit; version: number; page: P | null }>();
  useEffect(() => {
    if (!visit) {
      pending.current = undefined;
      return undefined;
    }
    if (pending.current?.visit !== visit) pending.current = { visit, running: 0 };
    const reads = pending.current;
    let stale = false;
    const read = async () => {
      if (stale) return;
      reads.running++;
      let page: P | null;
      try {
        page = await visit.load(visit.api, visit.query);
      } catch {
        page = null;
      }
      reads.running--;
      if (!stale && visit.api.getVersion() === version) setResult({ visit, version, page });
      const next = reads.next;
      reads.next = undefined;
      if (next) void next();
    };
    // Let one refresh overtake a stalled read. Further pushes replace the
    // trailing refresh until either slot opens, only within the same visit.
    if (reads.running >= 2) reads.next = read;
    else void read();
    return () => {
      stale = true;
      if (reads.next === read) reads.next = undefined;
    };
  }, [visit, version]);
  const current = result?.visit === visit ? result : undefined;
  return {
    page: current?.page ?? undefined,
    failed: current?.page === null && current.version === version,
    loading: current?.version !== version,
  };
}
