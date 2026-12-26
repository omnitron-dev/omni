'use client';

import { useEffect, useSyncExternalStore } from 'react';

/** Only the application's trusted, uncached status reader can clear a hold. */
export interface UpdateObservation<T> {
  kind: 'current' | 'scheduled' | 'holding' | 'available';
  data: T;
  /** Deadline for another observation on the browser clock, never a predicted transition. */
  checkAt?: number;
}

export interface UpdateSnapshot<T> {
  kind: UpdateObservation<T>['kind'] | 'unconfirmed' | 'load-error';
  data: T | null;
  loadFailed: boolean;
}

export interface UpdateMonitorOptions<T> {
  read: (signal: AbortSignal, previous: UpdateSnapshot<T>) => Promise<UpdateObservation<T> | null>;
  intervalMs?: number;
  heldIntervalMs?: number;
  timeoutMs?: number;
}

function delay(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new RangeError('Expected a positive update interval in milliseconds');
  }
  return value;
}

/**
 * One monitor per application. A failed read is inconclusive. A version change
 * offers a reload, leaving browser navigation and any unsaved work to the user.
 * No application request or mutation is replayed by this observer.
 */
export function createUpdateMonitor<T>({ read, intervalMs = 60_000, heldIntervalMs = 5_000, timeoutMs = 5_000 }: UpdateMonitorOptions<T>) {
  const idle = delay(intervalMs);
  const held = delay(heldIntervalMs);
  const timeout = delay(timeoutMs);
  const initial: UpdateSnapshot<T> = { kind: 'current', data: null, loadFailed: false };
  let state = initial;
  const listeners = new Set<() => void>();
  let users = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: { controller: AbortController; promise: Promise<void> } | undefined;
  let due = 0;

  const publish = (next: UpdateSnapshot<T>) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const blocked = () => state.kind === 'holding' || state.kind === 'unconfirmed';
  const visible = () => users > 0 && !document.hidden && navigator.onLine !== false;

  function cancel() {
    clearTimeout(timer);
    const previous = active;
    active = undefined;
    previous?.controller.abort();
  }

  function schedule() {
    clearTimeout(timer);
    if (!visible() || active) return;
    const remaining = due - Date.now();
    if (remaining <= 0) void refresh();
    else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
  }

  function refresh(): Promise<void> {
    if (active) return active.promise;
    due = 0;
    if (!visible()) return Promise.resolve();
    clearTimeout(timer);
    const controller = new AbortController();
    const { signal } = controller;
    // Defer the read until the subscription survives a StrictMode remount.
    const promise = Promise.resolve().then(async () => {
      if (signal.aborted) return;
      const deadline = setTimeout(() => controller.abort(), timeout);
      const expired = new Promise<null>((resolve) => {
        signal.addEventListener('abort', () => resolve(null), { once: true });
      });
      let result: UpdateObservation<T> | null;
      try {
        result = await Promise.race([read(signal, state), expired]);
      } catch {
        result = null;
      } finally {
        clearTimeout(deadline);
      }
      if (active?.controller !== controller) return;
      if (result && !signal.aborted) {
        const kind = result.kind === 'current' && state.loadFailed ? 'load-error' : result.kind;
        publish({ kind, data: result.data, loadFailed: state.loadFailed });
      } else if (state.kind === 'holding') {
        publish({ ...state, kind: 'unconfirmed' });
      }
      if (active?.controller !== controller) return;
      active = undefined;
      const now = Date.now();
      due = now + (blocked() ? held : idle);
      if (result?.checkAt !== undefined && Number.isFinite(result.checkAt)) {
        due = Math.min(due, Math.max(now + 1000, result.checkAt));
      }
      schedule();
    });
    active = { controller, promise };
    return promise;
  }

  function onVisibility() {
    if (visible()) void refresh();
    else {
      cancel();
      if (state.kind === 'holding' && navigator.onLine === false) publish({ ...state, kind: 'unconfirmed' });
    }
  }

  function onLoadError() {
    if (!state.loadFailed) {
      publish({ ...state, loadFailed: true, kind: state.kind === 'current' ? 'load-error' : state.kind });
    }
    void refresh();
  }

  function start() {
    if (++users === 1) {
      window.addEventListener('online', onVisibility);
      window.addEventListener('offline', onVisibility);
      window.addEventListener('vite:preloadError', onLoadError);
      document.addEventListener('visibilitychange', onVisibility);
      void refresh();
    }
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      if (--users) return;
      cancel();
      window.removeEventListener('online', onVisibility);
      window.removeEventListener('offline', onVisibility);
      window.removeEventListener('vite:preloadError', onLoadError);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }

  return {
    start,
    refresh,
    /** A trusted refusal supersedes even a nearly complete recovery probe. */
    hold(data: T) {
      const first = !blocked();
      cancel();
      publish({ kind: 'holding', data, loadFailed: state.loadFailed });
      due = first ? 0 : Math.min(due || Infinity, Date.now() + held);
      schedule();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => state,
    getServerSnapshot: () => initial,
  };
}

export type UpdateMonitor<T> = ReturnType<typeof createUpdateMonitor<T>>;

export function useUpdateMonitor<T>(monitor: UpdateMonitor<T>): UpdateSnapshot<T> {
  useEffect(() => monitor.start(), [monitor]);
  return useSyncExternalStore(monitor.subscribe, monitor.getSnapshot, monitor.getServerSnapshot);
}
