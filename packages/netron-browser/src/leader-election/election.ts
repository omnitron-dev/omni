import { createWebLocksAdapter } from './web-locks-lock.js';
import { createBroadcastChannelAdapter } from './broadcast-channel.js';
import {
  LeaderElectionUnavailableError,
  type ILeaderChannel,
  type LeaderElectionHandle,
  type LeaderElectionOptions,
  type LeaderRole,
  type LeaderStatus,
} from './types.js';

function adaptersFor(options: LeaderElectionOptions, pulse: string) {
  if (options.channel && options.heartbeatChannel === options.channel) {
    throw new TypeError('Heartbeats require a separate channel');
  }
  let channel: ILeaderChannel | undefined;
  try {
    const lock = options.lock ?? createWebLocksAdapter();
    channel = options.channel ?? createBroadcastChannelAdapter(options.channelName);
    // Never read, wrap or filter application payloads to detect control messages.
    // A custom bus must opt into its own control bus, even in a browser.
    const heartbeat = options.heartbeatChannel ?? (options.channel ? undefined : createBroadcastChannelAdapter(pulse));
    return { lock, channel, heartbeat };
  } catch (error) {
    if (!options.channel) channel?.close();
    const unavailable = error instanceof LeaderElectionUnavailableError ||
      (typeof DOMException !== 'undefined' && error instanceof DOMException &&
        (error.name === 'SecurityError' || error.name === 'NotSupportedError'));
    if (options.fallback === 'single-tab' && unavailable) return undefined;
    throw error;
  }
}

function notify<T>(subscribers: Set<(value: T) => void>, value: T) {
  for (const handler of subscribers) {
    try { handler(value); } catch { /* One subscriber cannot interrupt a handoff. */ }
  }
}

export function createLeaderElection(options: LeaderElectionOptions): LeaderElectionHandle {
  const interval = options.heartbeatIntervalMs ?? 5_000;
  if (!Number.isSafeInteger(interval) || interval <= 0 || interval * 3 > 2_147_483_647) {
    throw new RangeError('heartbeatIntervalMs must allow three intervals within one timer');
  }
  const pulse = JSON.stringify(['netron:leader:v1', options.lockName, options.channelName]);
  const adapters = adaptersFor(options, pulse);
  const channel = adapters?.channel;
  const heartbeat = adapters?.heartbeat;
  const roles = new Set<(role: LeaderRole) => void>();
  const statuses = new Set<(status: LeaderStatus) => void>();
  const messages = new Set<(data: unknown) => void>();
  let role: LeaderRole = 'follower';
  let status: LeaderStatus = 'unknown';
  let disposed = false;
  let paused = false;
  let request: AbortController | undefined;
  let releaseLock: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function subscribe<T>(subscribers: Set<T>, handler: T) {
    if (!disposed) subscribers.add(handler);
    return () => { subscribers.delete(handler); };
  }

  function update(nextRole: LeaderRole, nextStatus: LeaderStatus) {
    const roleChanged = role !== nextRole;
    const statusChanged = status !== nextStatus;
    role = nextRole;
    status = nextStatus;
    if (roleChanged) notify(roles, nextRole);
    if (statusChanged && status === nextStatus) notify(statuses, nextStatus);
  }

  // Exactly one timer per active participant, independent of the number of peers.
  function watch() {
    clearTimeout(timer);
    if (!heartbeat || disposed || paused) return;
    timer = setTimeout(() => {
      if (disposed || paused || role !== 'follower') return;
      update('follower', 'stale');
    }, interval * 3);
  }

  function beat() {
    if (!heartbeat || disposed || paused || role !== 'leader') return;
    timer = setTimeout(beat, interval);
    try { heartbeat.postMessage(pulse); } catch { /* Delivery failure never transfers ownership. */ }
  }

  function receive(data: unknown) {
    if (!disposed && !paused) notify(messages, data);
  }
  const unsubscribe = channel?.onMessage(receive);
  const unwatch = heartbeat?.onMessage(data => {
    if (disposed || paused || role !== 'follower' || data !== pulse) return;
    watch();
    update('follower', 'alive');
  });

  async function acquire() {
    if (disposed || paused || request) return;
    if (!adapters) {
      // Give callers the same opportunity to subscribe as with an async Web Lock.
      await Promise.resolve();
      if (!disposed && !paused) update('leader', 'alive');
      return;
    }
    const current = request = new AbortController();
    try {
      await adapters.lock.acquire(options.lockName, release => new Promise<void>(resolve => {
        if (current.signal.aborted || disposed || paused) {
          release();
          resolve();
          return;
        }
        releaseLock = () => { release(); resolve(); };
        clearTimeout(timer);
        update('leader', 'alive');
        beat();
      }), current.signal);
    } catch {
      // A rejected request is never permission to switch to isolated leadership.
      if (!current.signal.aborted) console.warn('[leader-election] lock acquisition failed; staying follower');
    } finally {
      request = undefined;
      // A resume may have raced the cancellation of a queued lock. Keep only
      // one request outstanding, including for adapters that ignore the signal.
      if (current.signal.aborted) void acquire();
      else if (role === 'leader') {
        releaseLock = undefined;
        update('follower', 'unknown');
        watch();
      }
    }
  }

  function suspend() {
    if (paused) return;
    paused = true;
    clearTimeout(timer);
    request?.abort();
    const release = releaseLock;
    releaseLock = undefined;
    update('follower', 'unknown');
    release?.();
  }

  // Browsers can freeze a document after pagehide, then resume it before pageshow.
  let hidden = false;
  let frozen = false;
  function onLifecycle(event: Event) {
    if (disposed) return;
    if (event.type === 'pagehide' || event.type === 'pageshow') hidden = event.type === 'pagehide';
    else frozen = event.type === 'freeze';
    if (hidden || frozen) suspend();
    else if (paused) {
      paused = false;
      watch();
      void acquire();
    }
  }

  const page = globalThis.window;
  const doc = globalThis.document;
  page?.addEventListener('pagehide', onLifecycle);
  page?.addEventListener('pageshow', onLifecycle);
  doc?.addEventListener('freeze', onLifecycle);
  doc?.addEventListener('resume', onLifecycle);
  watch();
  void acquire();

  return {
    mode: adapters ? 'coordinated' : 'single-tab',
    get role() { return role; },
    get leaderStatus() { return status; },
    onRoleChange: handler => subscribe(roles, handler),
    onLeaderStatusChange: handler => subscribe(statuses, handler),
    onMessage: handler => subscribe(messages, handler),
    broadcast(data) {
      if (disposed || paused) return;
      channel?.postMessage(data);
      queueMicrotask(() => receive(data));
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      page?.removeEventListener('pagehide', onLifecycle);
      page?.removeEventListener('pageshow', onLifecycle);
      doc?.removeEventListener('freeze', onLifecycle);
      doc?.removeEventListener('resume', onLifecycle);
      roles.clear();
      statuses.clear();
      messages.clear();
      suspend();
      for (const cleanup of [unsubscribe, unwatch, () => channel?.close(), () => heartbeat?.close()]) {
        try { cleanup?.(); } catch { /* A closed adapter must not prevent the other cleanup. */ }
      }
    },
  };
}
