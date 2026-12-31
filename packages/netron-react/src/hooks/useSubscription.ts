/**
 * useSubscription - Hook for real-time event subscriptions
 */

import { useState, useCallback, useRef, useContext, useMemo } from 'react';
import { useActiveObserver, useCommitEffect, useCommittedCallback } from './useCommittedCallback.js';
import { useNetronClient, ConnectionContext } from '../core/context.js';
import type { SubscriptionGap, SubscriptionOptions, SubscriptionResult, SubscriptionStatus } from '../core/types.js';

/**
 * useSubscription hook
 *
 * Subscribes to real-time events over WebSocket.
 *
 * @example
 * ```tsx
 * const { data: prices, isConnected } = useSubscription<[PriceUpdate]>({
 *   event: 'prices:update',
 *   filter: ([update]) => update.symbol === 'BTC-USD',
 * });
 * ```
 */
export function useSubscription<TData = unknown>(options: SubscriptionOptions<TData>): SubscriptionResult<TData> {
  const client = useNetronClient();
  const connection = useContext(ConnectionContext);
  // A multi-backend provider can be nested inside an unrelated single provider.
  const singleConnected = 'multiClient' in client ? undefined : connection?.isConnected;
  const { backend, event, filter, transform, buffer, enabled = true, onData, onError, onConnect, onDisconnect, onGap } = options;

  const isCurrent = useActiveObserver(client, JSON.stringify([backend, event]));
  const initial = () => ({
    owner: isCurrent, data: undefined as TData | undefined, history: [] as TData[], error: null as Error | null,
    status: 'idle' as SubscriptionStatus, generation: 0, gap: 0,
  });
  const [view, update] = useState(initial);
  if (view.owner !== isCurrent) update(initial());

  // User callbacks and inline option objects can change on every render. Keep
  // one registration per event, with each registration owning its own timer.
  const subscription = useRef<{ stop(): void; clear(): void } | null>(null);
  const report = useCommittedCallback((err: unknown) => {
    const failure = err instanceof Error ? err : new Error(String(err));
    update(prev => ({ ...prev, error: failure }));
    onError?.(failure);
  });
  const reportGap = useCommittedCallback((reason: SubscriptionGap) => {
    update(prev => ({ ...prev, gap: prev.gap + 1 }));
    onGap?.(reason);
  });
  const publish = useCommittedCallback((value: TData) => {
    update(prev => ({ ...prev, data: value, history: [...prev.history.slice(-99), value] }));
    onData?.(value);
  });
  const prepare = useCommittedCallback((raw: unknown, accept: (data: TData) => void) => {
    const value = transform ? transform(raw) : (raw as TData);
    if (!filter || filter(value)) accept(value);
  });
  const connected = useCommittedCallback(() => onConnect?.());
  const disconnected = useCommittedCallback(() => onDisconnect?.());
  const { size, timeout, strategy } = buffer ?? {};

  const start = useCallback((retry = false) => {
    if (!enabled || singleConnected === false || !isCurrent()) return;
    let active = true;
    let online = false;
    let accepted = false;
    const items: TData[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;

    const clear = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      items.length = 0;
    };
    const flush = () => {
      if (!active || !isCurrent() || !items.length) return;
      const value = strategy === 'latest' ? items[items.length - 1]!
        : strategy === 'first' ? items[0]! : ([...items] as unknown as TData);
      const skipped = strategy !== 'all' && items.length > 1;
      clear();
      try {
        if (skipped) reportGap('buffer');
        if (active && isCurrent()) publish(value);
      } catch (err) {
        report(err);
      }
    };
    const accept = (value: TData) => {
      if (!active || !isCurrent()) return;
      if (size === undefined) {
        publish(value);
        return;
      }
      items.push(value);
      if (items.length >= size) {
        flush();
      } else {
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(flush, timeout);
      }
    };

    update(prev => ({ ...prev, status: 'disconnected', error: null }));
    // A second listener can see a shared ACK synchronously and unsubscribe
    // from its callback before subscribe() returns the teardown function.
    let off: (() => void) | undefined;
    subscription.current = {
      clear,
      stop() {
        active = false;
        clear();
        off?.();
      },
    };
    try {
      off = client.subscribe(event, (raw) => {
        if (!active || !isCurrent()) return;
        try {
          if (!accepted) {
            reportGap('unconfirmed');
            return;
          }
          prepare(raw, accept);
        } catch (err) {
          report(err);
        }
      }, {
        backend, retry,
        onStatus({ status, generation, error }) {
          if (!active || !isCurrent()) return;
          const dropped = online && status === 'disconnected';
          online = status !== 'disconnected';
          accepted = status === 'accepted';
          if (dropped || error) clear();
          update(prev => ({ ...prev, status, generation, error: error ?? null }));
          try {
            if (dropped) {
              reportGap('disconnect');
              disconnected();
            } else if (status === 'accepted') connected();
            else if (status === 'unconfirmed') reportGap('unconfirmed');
          } catch (err) {
            report(err);
          }
          if (error) report(error);
        },
      });
      if (!active) off();
    } catch (err) {
      if (!active) return;
      subscription.current = null;
      active = false;
      clear();
      update(prev => ({ ...prev, status: 'refused' }));
      report(err);
    }
  }, [client, backend, event, enabled, singleConnected, isCurrent, size, timeout, strategy, prepare, publish, report, reportGap, connected, disconnected]);

  useCommitEffect(() => {
    if (!enabled || singleConnected === false) {
      update(prev => ({ ...prev, status: enabled ? 'disconnected' : 'idle' }));
      return undefined;
    }
    start();
    return () => {
      if (!subscription.current) return;
      subscription.current.stop();
      subscription.current = null;
    };
  }, [enabled, singleConnected, start]);

  const unsubscribe = useCallback(() => {
    if (!isCurrent() || !subscription.current) return;
    subscription.current.stop();
    subscription.current = null;
    update(prev => ({ ...prev, status: 'idle' }));
  }, [isCurrent]);

  // An earlier render's action must respect the current enabled and connection state.
  const restart = useCommittedCallback(start);
  const resubscribe = useCallback(() => {
    if (!isCurrent()) return;
    unsubscribe();
    restart(true);
  }, [unsubscribe, restart, isCurrent]);

  const clearHistory = useCallback(() => {
    if (!isCurrent()) return;
    subscription.current?.clear();
    update(prev => ({ ...prev, history: [] }));
  }, [isCurrent]);

  return useMemo(() => {
    const { data, history, status, generation, error, gap } = view;
    return {
      data, history, status, generation, gap, error,
      isConnected: singleConnected ?? (generation > 0 && status !== 'disconnected' && status !== 'idle'),
      isSubscribed: status === 'accepted',
      unsubscribe, resubscribe, clearHistory,
    };
  }, [view, singleConnected, unsubscribe, resubscribe, clearHistory]);
}

export default useSubscription;
