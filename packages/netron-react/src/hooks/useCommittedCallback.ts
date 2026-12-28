import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';

export const useCommitEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** Let an observer react to a logical key while reading options from the latest committed render. */
export function useCommittedCallback<Args extends unknown[], Result>(callback: (...args: Args) => Result) {
  const current = useRef(callback);
  useCommitEffect(() => { current.current = callback; }, [callback]);
  return useCallback((...args: Args) => current.current(...args), []);
}

/** Old event handlers must not start work on a newly committed client or key. */
export function useActiveObserver(client: { getQueryScopeRevision(): number }, key: string) {
  const revision = client.getQueryScopeRevision();
  const identity = useMemo(() => ({ client, key, revision }), [client, key, revision]);
  const active = useRef<typeof identity | null>(null);
  useCommitEffect(() => {
    active.current = identity;
    return () => { active.current = null; };
  }, [identity]);
  return useCallback(() => active.current === identity && identity.client.getQueryScopeRevision() === identity.revision, [identity]);
}
