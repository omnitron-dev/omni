'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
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
  const version = useSyncExternalStore(api?.subscribe ?? idle, api?.getVersion ?? zero, api?.getVersion ?? zero);
  const [result, setResult] = useState<{ api: A; query: Q; revisionId: string; version: number; page: P | null }>();
  useEffect(() => {
    if (!api || !revisionId) return undefined;
    let stale = false;
    const receive = (page: P | null) => {
      if (!stale) setResult({ api, query, revisionId, version, page });
    };
    void load(api, query).then(receive, () => receive(null));
    return () => {
      stale = true;
    };
  }, [api, load, version, query, revisionId]);
  const current =
    result && result.api === api && result.query === query && result.revisionId === revisionId ? result : undefined;
  return {
    page: current?.page ?? undefined,
    failed: current?.page === null && current.version === version,
    loading: current?.version !== version,
  };
}
