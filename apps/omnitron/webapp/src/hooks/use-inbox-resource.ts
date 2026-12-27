import { useEffect, useSyncExternalStore } from 'react';
import { getDaemonWsClient } from 'src/netron/ws-client';
import { usePolledResource } from './use-polled-resource';

const subscribe = (listener: () => void) => getDaemonWsClient().onConnection(listener);
const connected = () => getDaemonWsClient().connected;

/** One authorized snapshot, then coalesced invalidations on the Console's
 * existing Netron socket. Reconnect means catch up, never replay the wire. */
export function useInboxResource<T>(
  source: 'alert' | 'flow',
  reader: string | null,
  shared: boolean,
  fetcher: (previous: NoInfer<T> | null) => Promise<T>,
  scope?: string,
) {
  const resource = usePolledResource<T>(fetcher, {
    enabled: reader !== null,
    intervalMs: null,
    discardSuperseded: shared,
    resourceKey: JSON.stringify([reader, shared, scope]),
  });
  const online = useSyncExternalStore(subscribe, connected, () => false);
  const { refresh } = resource;
  useEffect(() => {
    if (!reader || !shared) return undefined;
    const socket = getDaemonWsClient();
    const stop = socket.on('daemon.inbox_changed', event => {
      if ((event.data as { source?: unknown } | null)?.source === source) void refresh();
    });
    const off = socket.onConnection(live => { if (live) void refresh(); });
    return () => { stop(); off(); };
  }, [reader, source, shared, refresh]);
  return { ...resource, live: online && shared, shared };
}
