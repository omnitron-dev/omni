/**
 * useSubscription - Hook for real-time event subscriptions
 */

import { useState, useCallback, useRef, useMemo } from 'react';
import { useActiveObserver, useCommitEffect, useCommittedCallback } from './useCommittedCallback.js';
import { useNetronClient, useNetronConnection } from '../core/context.js';
import type { SubscriptionOptions, SubscriptionResult } from '../core/types.js';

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
  const connection = useNetronConnection();

  const { event, filter, transform, buffer, enabled = true, onData, onError, onConnect, onDisconnect } = options;

  // State
  const [data, setData] = useState<TData | undefined>(undefined);
  const [history, setHistory] = useState<TData[]>([]);
  const [isSubscribed, setIsSubscribed] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  // User callbacks and inline option objects can change on every render. Keep
  // one registration per event, with each registration owning its own timer.
  const subscription = useRef<{ stop(): void; clear(): void } | null>(null);
  const isCurrent = useActiveObserver(client, event);
  const report = useCommittedCallback((err: unknown) => {
    const failure = err instanceof Error ? err : new Error(String(err));
    setError(failure);
    onError?.(failure);
  });
  const publish = useCommittedCallback((value: TData) => {
    setData(value);
    setHistory((prev) => [...prev.slice(-99), value]);
    onData?.(value);
  });
  const prepare = useCommittedCallback((raw: unknown, accept: (data: TData) => void) => {
    const value = transform ? transform(raw) : (raw as TData);
    if (!filter || filter(value)) accept(value);
  });
  const connected = useCommittedCallback(() => onConnect?.());
  const disconnected = useCommittedCallback(() => onDisconnect?.());
  const { size, timeout, strategy } = buffer ?? {};

  const start = useCallback(() => {
    if (!enabled || !connection.isConnected || !isCurrent()) return;
    let active = true;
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
      clear();
      try {
        publish(value);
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

    try {
      const off = client.subscribe(event, (raw) => {
        if (!active || !isCurrent()) return;
        try {
          prepare(raw, accept);
        } catch (err) {
          report(err);
        }
      });
      subscription.current = {
        clear,
        stop() {
          active = false;
          clear();
          off();
        },
      };
      setIsSubscribed(true);
      setError(null);
    } catch (err) {
      active = false;
      clear();
      setIsSubscribed(false);
      report(err);
    }
  }, [client, event, enabled, connection.isConnected, isCurrent, size, timeout, strategy, prepare, publish, report]);

  useCommitEffect(() => {
    if (!enabled || !connection.isConnected) {
      setIsSubscribed(false);
      return undefined;
    }
    start();
    if (subscription.current) {
      try {
        connected();
      } catch (err) {
        report(err);
      }
    }
    return () => {
      if (!subscription.current) return;
      subscription.current.stop();
      subscription.current = null;
      disconnected();
    };
  }, [enabled, connection.isConnected, start, connected, disconnected, report]);

  const unsubscribe = useCallback(() => {
    if (!isCurrent() || !subscription.current) return;
    subscription.current.stop();
    subscription.current = null;
    setIsSubscribed(false);
  }, [isCurrent]);

  // An earlier render's action must respect the current enabled and connection state.
  const restart = useCommittedCallback(start);
  const resubscribe = useCallback(() => {
    if (!isCurrent()) return;
    unsubscribe();
    restart();
  }, [unsubscribe, restart, isCurrent]);

  const clearHistory = useCallback(() => {
    if (!isCurrent()) return;
    subscription.current?.clear();
    setHistory([]);
  }, [isCurrent]);

  // Return result
  return useMemo(
    () => ({
      data,
      history,
      isConnected: connection.isConnected,
      isSubscribed,
      error,
      unsubscribe,
      resubscribe,
      clearHistory,
    }),
    [data, history, connection.isConnected, isSubscribed, error, unsubscribe, resubscribe, clearHistory]
  );
}

export default useSubscription;
