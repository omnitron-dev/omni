/**
 * Leader-election primitive tests (T#64).
 *
 * Happy-dom doesn't ship `navigator.locks` or `BroadcastChannel`,
 * so every test injects in-process stubs through the same option
 * surface real callers would use for SSR / Node. The stubs mirror
 * browser semantics precisely:
 *
 *   - `FakeLockRegistry` is a per-name FIFO queue. Only one holder
 *     at a time; releasers pop the next waiter; `release()` is
 *     idempotent.
 *   - `FakeChannelRegistry` is a per-name pub/sub. Posts deliver
 *     to every OTHER subscriber synchronously (matches
 *     BroadcastChannel — sender doesn't receive its own message).
 *
 * Each test that needs failover constructs MULTIPLE election
 * handles backed by the same registries — simulating multiple
 * tabs of the same origin sharing the same lock/channel name.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  createLeaderElection,
  LeaderElectionUnavailableError,
  type ILeaderChannel,
  type ILeaderLock,
} from '../../src/leader-election/index.js';

// ---------------------------------------------------------------------------
// Stubs — mirror real browser semantics.
// ---------------------------------------------------------------------------

class FakeLockRegistry {
  private readonly held = new Map<string, () => void>();
  private readonly waiters = new Map<string, Array<() => void>>();

  /** Adapter factory bound to this registry. */
  adapter(): ILeaderLock {
    return {
      acquire: (name, onAcquired) =>
        new Promise<void>((resolve) => {
          const grant = () =>
            void (async () => {
              const innerPromise = new Promise<void>((resolveInner) => {
                const release = () => {
                  if (this.held.get(name) !== release) return; // idempotent
                  this.held.delete(name);
                  const next = this.waiters.get(name)?.shift();
                  if (next) queueMicrotask(next);
                  resolveInner();
                };
                this.held.set(name, release);
                const ret = onAcquired(release);
                if (ret && typeof (ret as Promise<void>).then === 'function') {
                  (ret as Promise<void>).then(release, release);
                }
              });
              await innerPromise;
              resolve();
            })();

          if (!this.held.has(name)) {
            queueMicrotask(grant);
          } else {
            const list = this.waiters.get(name) ?? [];
            list.push(grant);
            this.waiters.set(name, list);
          }
        }),
    };
  }
}

class FakeChannelRegistry {
  private readonly subs = new Map<string, Set<(data: unknown) => void>>();

  /** Adapter factory bound to this registry, scoped to one channel name. */
  adapter(channelName: string): ILeaderChannel {
    const ownListeners = new Set<(data: unknown) => void>();
    return {
      postMessage: (data) => {
        // Mirror BroadcastChannel: deliver to OTHER subscribers,
        // not self.
        const all = this.subs.get(channelName);
        if (!all) return;
        for (const listener of all) {
          if (ownListeners.has(listener)) continue;
          try {
            listener(data);
          } catch {
            /* isolated */
          }
        }
      },
      onMessage: (handler) => {
        const wrapped = (data: unknown) => handler(data);
        ownListeners.add(wrapped);
        const set = this.subs.get(channelName) ?? new Set();
        set.add(wrapped);
        this.subs.set(channelName, set);
        return () => {
          ownListeners.delete(wrapped);
          this.subs.get(channelName)?.delete(wrapped);
        };
      },
      close: () => {
        const all = this.subs.get(channelName);
        if (!all) return;
        for (const listener of ownListeners) all.delete(listener);
        ownListeners.clear();
      },
    };
  }
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('leader availability and handoff', () => {
  const names = { lockName: 'resource', channelName: 'events' };

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('opts into local delivery without attaching to any channel when Web Locks are missing', async () => {
    vi.stubGlobal('navigator', {});
    const channel = { postMessage: vi.fn(), onMessage: vi.fn(), close: vi.fn() };
    const local = createLeaderElection({ ...names, channel, fallback: 'single-tab' });
    const roles = vi.fn();
    const inbox = vi.fn();
    local.onRoleChange(roles);
    local.onMessage(inbox);
    local.broadcast('local');
    await tick();
    expect(local.mode).toBe('single-tab');
    expect(local.role).toBe('leader');
    expect(roles).toHaveBeenCalledExactlyOnceWith('leader');
    expect(inbox).toHaveBeenCalledExactlyOnceWith('local');
    local.broadcast('cancelled');
    await local.dispose();
    expect(inbox).toHaveBeenCalledTimes(1);
    for (const action of Object.values(channel)) expect(action).not.toHaveBeenCalled();
  });

  it('never requests a shared lock when BroadcastChannel is missing', async () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const lock = { acquire: vi.fn() };
    expect(() => createLeaderElection({ ...names, lock })).toThrow(LeaderElectionUnavailableError);
    const local = createLeaderElection({ ...names, lock, fallback: 'single-tab' });
    await tick();
    expect(local.mode).toBe('single-tab');
    expect(local.role).toBe('leader');
    expect(lock.acquire).not.toHaveBeenCalled();
    await local.dispose();
  });

  it('leaves a blocked browser API as an error unless local fallback is requested', async () => {
    vi.stubGlobal('navigator', { get locks() { throw new DOMException('blocked', 'SecurityError'); } });
    expect(() => createLeaderElection(names)).toThrow('blocked');
    const local = createLeaderElection({ ...names, fallback: 'single-tab' });
    expect(local.mode).toBe('single-tab');
    await local.dispose();
    expect(local.role).toBe('follower');
  });

  it('opens separate browser channels and waits for both resume and pageshow before rejoining', async () => {
    const channels = new Map<string, { postMessage: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }>();
    vi.stubGlobal('BroadcastChannel', class extends EventTarget {
      postMessage = vi.fn();
      close = vi.fn();
      constructor(name: string) {
        super();
        channels.set(name, this);
      }
    });
    const request = vi.fn((_name: string, _options: LockOptions, grant: () => Promise<void>) =>
      Promise.resolve().then(grant)
    );
    vi.stubGlobal('navigator', { locks: { request } });
    const tab = createLeaderElection(names);
    await tick();
    expect(channels.size).toBe(2);
    const data = channels.get(names.channelName)!;
    const control = [...channels.values()].find(channel => channel !== data)!;
    expect(data.postMessage).not.toHaveBeenCalled();
    expect(control.postMessage).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('pagehide'));
    document.dispatchEvent(new Event('freeze'));
    document.dispatchEvent(new Event('resume'));
    await tick();
    expect(tab.role).toBe('follower');
    expect(request).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('pageshow'));
    await tick();
    expect(tab.role).toBe('leader');
    expect(request).toHaveBeenCalledTimes(2);
    await tab.dispose();
    expect(data.close).toHaveBeenCalledTimes(1);
    expect(control.close).toHaveBeenCalledTimes(1);
  });

  it('reports silence and recovery without taking the lock or inspecting application messages', async () => {
    vi.useFakeTimers();
    const locks = new FakeLockRegistry();
    const channels = new FakeChannelRegistry();
    const pulses = channels.adapter('control');
    const post = vi.spyOn(pulses, 'postMessage');
    const options = { ...names, heartbeatIntervalMs: 100, lock: locks.adapter() };
    const leader = createLeaderElection({ ...options, channel: channels.adapter('events'), heartbeatChannel: pulses });
    await vi.advanceTimersByTimeAsync(0);
    const follower = createLeaderElection({
      ...options, channel: channels.adapter('events'), heartbeatChannel: channels.adapter('control'),
    });
    const inbox = vi.fn();
    const changes: string[] = [];
    follower.onMessage(inbox);
    follower.onLeaderStatusChange(state => changes.push(state));
    expect(follower.leaderStatus).toBe('unknown');
    await vi.advanceTimersByTimeAsync(100);
    expect(follower.leaderStatus).toBe('alive');
    expect(inbox).not.toHaveBeenCalled();

    const payload = post.mock.calls[0]![0];
    post.mockImplementation(() => {});
    await vi.advanceTimersByTimeAsync(200);
    leader.broadcast(payload);
    expect(inbox).toHaveBeenCalledExactlyOnceWith(payload);
    await vi.advanceTimersByTimeAsync(500);
    expect(follower.leaderStatus).toBe('stale');
    expect(follower.role).toBe('follower');
    expect(leader.role).toBe('leader');
    post.mockRestore();
    await vi.advanceTimersByTimeAsync(100);
    expect(changes).toEqual(['alive', 'stale', 'alive']);
    expect(follower.role).toBe('follower');
    await leader.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(follower.role).toBe('leader');
    await follower.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([['document', 'freeze', 'resume'], ['window', 'pagehide', 'pageshow']])(
    'hands off on %s %s and rejoins the queue on %s',
    async (target, pause, resume) => {
      const page = new EventTarget();
      const removed = vi.spyOn(page, 'removeEventListener');
      const lock = new FakeLockRegistry().adapter();
      const channels = new FakeChannelRegistry();
      const tab = () => createLeaderElection({ ...names, lock, channel: channels.adapter('events') });
      vi.stubGlobal(target, page);
      const first = tab();
      vi.unstubAllGlobals();
      await tick();
      const next = tab();
      await tick();
      const changes: string[] = [];
      first.onRoleChange(role => changes.push(role));
      page.dispatchEvent(new Event(pause));
      expect(first.role).toBe('follower');
      await tick();
      expect(next.role).toBe('leader');
      page.dispatchEvent(new Event(resume));
      page.dispatchEvent(new Event(resume));
      await tick();
      expect(first.role).toBe('follower');
      await next.dispose();
      await tick();
      expect(changes).toEqual(['follower', 'leader']);
      await first.dispose();
      expect(removed.mock.calls.map(args => args[0])).toEqual([pause, resume]);
    }
  );

  it('withdraws queued native Web Locks and ignores a late grant after disposal', async () => {
    const calls: { signal: AbortSignal; grant: () => Promise<void> }[] = [];
    const request = vi.fn((_name: string, { signal }: { signal: AbortSignal }, grant: () => Promise<void>) =>
      new Promise<void>((_, reject) => {
        calls.push({ signal, grant });
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })
    );
    vi.stubGlobal('navigator', { locks: { request } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tab = createLeaderElection({ ...names, channel: new FakeChannelRegistry().adapter('events') });
    const changes = vi.fn();
    tab.onRoleChange(changes);
    document.dispatchEvent(new Event('freeze'));
    document.dispatchEvent(new Event('resume'));
    await tick();
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(calls).toHaveLength(2);
    await tab.dispose();
    expect(calls[1]!.signal.aborted).toBe(true);
    await calls[1]!.grant();
    document.dispatchEvent(new Event('resume'));
    expect(request).toHaveBeenCalledTimes(2);
    expect(changes).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps coordinated mode after a lock request rejects even with fallback enabled', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tab = createLeaderElection({
      ...names, lock: { acquire: async () => { throw new Error('denied'); } },
      channel: new FakeChannelRegistry().adapter('events'), fallback: 'single-tab',
    });
    await tick();
    expect(tab.mode).toBe('coordinated');
    expect(tab.role).toBe('follower');
    await tab.dispose();
  });

  it('rejects invalid timer bounds and a shared control/data adapter', () => {
    for (const heartbeatIntervalMs of [0, -1, 0.1, Infinity, 2 ** 30]) {
      expect(() => createLeaderElection({ ...names, heartbeatIntervalMs })).toThrow(RangeError);
    }
    const channel = new FakeChannelRegistry().adapter('events');
    expect(() => createLeaderElection({ ...names, channel, heartbeatChannel: channel })).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------

describe('createLeaderElection', () => {
  it('the only participant becomes leader', async () => {
    const lockReg = new FakeLockRegistry();
    const chanReg = new FakeChannelRegistry();
    const tab = createLeaderElection({
      lockName: 'res',
      channelName: 'res:bus',
      lock: lockReg.adapter(),
      channel: chanReg.adapter('res:bus'),
    });
    expect(tab.role).toBe('follower');
    await tick();
    await tick();
    expect(tab.role).toBe('leader');
    await tab.dispose();
  });

  it('second tab stays follower while the first holds leadership', async () => {
    const lockReg = new FakeLockRegistry();
    const chanReg = new FakeChannelRegistry();
    const a = createLeaderElection({
      lockName: 'res',
      channelName: 'res:bus',
      lock: lockReg.adapter(),
      channel: chanReg.adapter('res:bus'),
    });
    await tick();
    const b = createLeaderElection({
      lockName: 'res',
      channelName: 'res:bus',
      lock: lockReg.adapter(),
      channel: chanReg.adapter('res:bus'),
    });
    await tick();
    await tick();
    expect(a.role).toBe('leader');
    expect(b.role).toBe('follower');
    await a.dispose();
    await b.dispose();
  });

  it('leader dispose promotes the follower', async () => {
    const lockReg = new FakeLockRegistry();
    const chanReg = new FakeChannelRegistry();
    const a = createLeaderElection({
      lockName: 'res',
      channelName: 'res:bus',
      lock: lockReg.adapter(),
      channel: chanReg.adapter('res:bus'),
    });
    await tick();
    const b = createLeaderElection({
      lockName: 'res',
      channelName: 'res:bus',
      lock: lockReg.adapter(),
      channel: chanReg.adapter('res:bus'),
    });
    await tick();
    await tick();
    expect(a.role).toBe('leader');
    expect(b.role).toBe('follower');

    const transitions: string[] = [];
    b.onRoleChange((role) => transitions.push(role));

    await a.dispose();
    await tick();
    await tick();
    expect(b.role).toBe('leader');
    expect(transitions).toEqual(['leader']);
    await b.dispose();
  });

  it('broadcast from a follower is delivered to the leader AND echoed locally', async () => {
    const lockReg = new FakeLockRegistry();
    const chanReg = new FakeChannelRegistry();
    const leader = createLeaderElection({
      lockName: 'res',
      channelName: 'res:bus',
      lock: lockReg.adapter(),
      channel: chanReg.adapter('res:bus'),
    });
    await tick();
    const follower = createLeaderElection({
      lockName: 'res',
      channelName: 'res:bus',
      lock: lockReg.adapter(),
      channel: chanReg.adapter('res:bus'),
    });
    await tick();
    await tick();
    expect(leader.role).toBe('leader');
    expect(follower.role).toBe('follower');

    const leaderInbox: unknown[] = [];
    const followerInbox: unknown[] = [];
    leader.onMessage((d) => leaderInbox.push(d));
    follower.onMessage((d) => followerInbox.push(d));

    follower.broadcast({ kind: 'send', text: 'hello' });
    await tick();
    expect(leaderInbox).toEqual([{ kind: 'send', text: 'hello' }]);
    expect(followerInbox).toEqual([{ kind: 'send', text: 'hello' }]);
    await leader.dispose();
    await follower.dispose();
  });

  it('broadcast from the leader is delivered to followers AND echoed locally', async () => {
    const lockReg = new FakeLockRegistry();
    const chanReg = new FakeChannelRegistry();
    const leader = createLeaderElection({
      lockName: 'res',
      channelName: 'res:bus',
      lock: lockReg.adapter(),
      channel: chanReg.adapter('res:bus'),
    });
    await tick();
    const follower = createLeaderElection({
      lockName: 'res',
      channelName: 'res:bus',
      lock: lockReg.adapter(),
      channel: chanReg.adapter('res:bus'),
    });
    await tick();
    await tick();

    const leaderInbox: unknown[] = [];
    const followerInbox: unknown[] = [];
    leader.onMessage((d) => leaderInbox.push(d));
    follower.onMessage((d) => followerInbox.push(d));

    leader.broadcast({ kind: 'delta', n: 7 });
    await tick();
    expect(leaderInbox).toEqual([{ kind: 'delta', n: 7 }]);
    expect(followerInbox).toEqual([{ kind: 'delta', n: 7 }]);
    await leader.dispose();
    await follower.dispose();
  });

  it('dispose is idempotent', async () => {
    const lockReg = new FakeLockRegistry();
    const chanReg = new FakeChannelRegistry();
    const tab = createLeaderElection({
      lockName: 'res',
      channelName: 'res:bus',
      lock: lockReg.adapter(),
      channel: chanReg.adapter('res:bus'),
    });
    await tick();
    await tick();
    await Promise.all([tab.dispose(), tab.dispose(), tab.dispose()]);
    // After dispose, broadcasts are dropped silently.
    const inbox: unknown[] = [];
    tab.onMessage((d) => inbox.push(d));
    tab.broadcast({ ignored: true });
    await tick();
    expect(inbox).toEqual([]);
  });

  it('broadcasts after dispose are dropped', async () => {
    const lockReg = new FakeLockRegistry();
    const chanReg = new FakeChannelRegistry();
    const leader = createLeaderElection({
      lockName: 'res',
      channelName: 'res:bus',
      lock: lockReg.adapter(),
      channel: chanReg.adapter('res:bus'),
    });
    await tick();
    const follower = createLeaderElection({
      lockName: 'res',
      channelName: 'res:bus',
      lock: lockReg.adapter(),
      channel: chanReg.adapter('res:bus'),
    });
    await tick();
    await tick();

    const followerInbox: unknown[] = [];
    follower.onMessage((d) => followerInbox.push(d));

    await leader.dispose();
    leader.broadcast({ stale: true });
    await tick();
    expect(followerInbox).toEqual([]);
    await follower.dispose();
  });

  it('promotion chain: leader → follower-A promotes → dispose A → follower-B promotes', async () => {
    const lockReg = new FakeLockRegistry();
    const chanReg = new FakeChannelRegistry();
    const a = createLeaderElection({
      lockName: 'res',
      channelName: 'res:bus',
      lock: lockReg.adapter(),
      channel: chanReg.adapter('res:bus'),
    });
    await tick();
    const b = createLeaderElection({
      lockName: 'res',
      channelName: 'res:bus',
      lock: lockReg.adapter(),
      channel: chanReg.adapter('res:bus'),
    });
    await tick();
    const c = createLeaderElection({
      lockName: 'res',
      channelName: 'res:bus',
      lock: lockReg.adapter(),
      channel: chanReg.adapter('res:bus'),
    });
    await tick();
    await tick();
    expect(a.role).toBe('leader');
    expect(b.role).toBe('follower');
    expect(c.role).toBe('follower');

    await a.dispose();
    await tick();
    await tick();
    expect(b.role).toBe('leader');
    expect(c.role).toBe('follower');

    await b.dispose();
    await tick();
    await tick();
    expect(c.role).toBe('leader');

    await c.dispose();
  });

  it('throws LeaderElectionUnavailableError if no Web Locks and no override (default path)', () => {
    // happy-dom doesn't ship navigator.locks, so the default
    // factory path throws on construction.
    expect(() =>
      createLeaderElection({
        lockName: 'res',
        channelName: 'res:bus',
        // Inject channel only — lock falls back to native and
        // throws because happy-dom doesn't have navigator.locks.
        channel: new FakeChannelRegistry().adapter('res:bus'),
      }),
    ).toThrow(LeaderElectionUnavailableError);
  });
});
