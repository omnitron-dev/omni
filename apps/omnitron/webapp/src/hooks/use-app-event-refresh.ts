import { useEffect, useRef } from 'react';
import { useRealtimeStore } from 'src/stores/realtime.store';

/** The first poll already covers the event history. Each new lifecycle event
 * can refresh a visible inventory. Polling handles returning to a hidden tab. */
export function useAppEventRefresh(refresh: (() => Promise<void>) | null) {
  const latest = useRealtimeStore(state => refresh ? state.appEvents[0] : null);
  const seen = useRef(latest);
  useEffect(() => {
    if (seen.current === latest) return;
    seen.current = latest;
    if (latest && document.visibilityState === 'visible') void refresh?.();
  }, [latest, refresh]);
}
