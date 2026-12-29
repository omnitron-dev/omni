/**
 * Browser-native lock adapter via `navigator.locks.request()`.
 *
 * The Web Locks API guarantees:
 *   - exclusive locks across tabs/workers of the same origin
 *   - automatic release on context teardown (tab close, frame
 *     unload, worker termination) — no zombie-leader risk
 *   - FIFO queueing of waiters
 *
 * The contract `ILeaderLock.acquire` expects: invoke `onAcquired`
 * when the lock is granted, and keep the lock held until
 * `onAcquired`'s returned promise resolves. The Locks API uses
 * exactly the same pattern, so this adapter is a thin wrapper.
 */

import type { ILeaderLock } from './types.js';
import { LeaderElectionUnavailableError } from './types.js';

/**
 * Build a Web-Locks-backed lock adapter. Throws on construction
 * (not on first `acquire`) if `navigator.locks` is unavailable —
 * caught at `createLeaderElection` time so the caller sees the
 * problem during setup instead of when the first lock attempt
 * silently no-ops.
 */
export function createWebLocksAdapter(): ILeaderLock {
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request !== 'function') {
    throw new LeaderElectionUnavailableError('navigator.locks');
  }
  return {
    async acquire(name, onAcquired, signal) {
      // Abort withdraws a waiter. Once granted, the callback promise controls release.
      await locks.request(name, { signal }, () => new Promise<void>((release, reject) => {
        onAcquired(release).then(release, reject);
      }));
    },
  };
}
