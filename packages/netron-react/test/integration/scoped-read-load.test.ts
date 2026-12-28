// @vitest-environment node
import assert from 'node:assert/strict';
import { createHistogram, performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import { AuthenticationClient } from '@omnitron-dev/netron-browser';
import { it } from 'vitest';
import { NetronReactClient } from '../../src/index.js';

const users = Number(process.env.NETRON_LOAD_USERS ?? 64);
const batch = Number(process.env.NETRON_LOAD_BATCH ?? 128);
const inbox = ['inbox'] as const;
const badge = ['badge'] as const;
const menu = ['menu'] as const;

it('isolates shared reads and bounds work through access changes across synthetic clients', async () => {
  assert(Number.isSafeInteger(users) && users > 0 && users <= 1_000_000);
  assert(Number.isSafeInteger(batch) && batch > 0 && batch <= 1024);
  const durations = createHistogram();
  const totals = { started: 0, joined: 0, rejected: 0, cancelled: 0, retries: 0, scopeChanges: 0 };
  const began = performance.now();
  let active = 0, peak = 0, deliveries = 0, dispatches = 0;
  let heap = process.memoryUsage().heapUsed;

  async function session(id: number) {
    const started = process.hrtime.bigint();
    const userId = String(id);
    const auth = new AuthenticationClient({
      autoRefresh: false, crossTabSync: { enabled: false }, inactivityConfig: { timeout: 0 },
    });
    auth.setToken('fixture-' + id, { userId, roles: ['member'], permissions: ['read'] });
    const client = new NetronReactClient({
      url: 'https://unused.invalid', transport: 'http', auth: { client: auth },
      cache: { maxConcurrent: 2, maxQueued: 1 },
    });
    const cache = client.getQueryCache();
    // Keep keys identical across clients. Read the subject at dispatch, independently
    // of the expected value. The callback models asynchronous local data, without I/O.
    const load = async (signal: AbortSignal) => {
      assert(!signal.aborted);
      dispatches++;
      peak = Math.max(peak, ++active);
      const owner = auth.getContext()?.userId;
      await Promise.resolve();
      active--;
      return owner;
    };
    try {
      const work = [
        cache.getOrCreateFetch(inbox, load), cache.getOrCreateFetch(badge, load),
        cache.getOrCreateFetch(menu, load), cache.getOrCreateFetch(inbox, load),
        cache.getOrCreateFetch(menu, load), cache.getOrCreateFetch(inbox, load),
      ];
      const excess = client.prefetchQuery(['low-priority'], load);
      assert.equal(cache.getStats().size, 3);
      for (const value of await Promise.all(work)) {
        assert.equal(value, userId);
        deliveries++;
      }
      await excess;
      assert.equal(client.getQueryData(inbox), userId);
      assert.equal(client.getQueryState(['low-priority']), undefined);

      // Ten percent change permissions or organization while work is in flight.
      // Simulate an old transport ignoring abort and replying after a fresh read.
      const change = id % 10 === 0;
      if (change) {
        totals.scopeChanges++;
        let finish!: (value: string) => void;
        let previous!: AbortSignal;
        const late = cache.getOrCreateFetch(inbox, signal => new Promise<string>(resolve => {
          previous = signal;
          finish = resolve;
        }));
        const oldBadge = cache.getOrCreateFetch(badge, load);
        const waiting = cache.getOrCreateFetch(menu, load);
        const stale = Promise.allSettled([late, oldBadge, waiting]);
        if (id % 20 === 0) {
          auth.setToken('next-' + id, { userId, roles: ['member'], permissions: [] });
        } else {
          client.resetQueryScope();
        }
        assert(previous.aborted);
        assert.equal(client.getQueryData(inbox), undefined);
        const fresh = await cache.getOrCreateFetch(inbox, async () => 'current-' + userId);
        finish('obsolete');
        for (const result of await stale) {
          assert(result.status === 'rejected' && result.reason.name === 'AbortError');
        }
        assert.equal(fresh, 'current-' + userId);
        assert.equal(client.getQueryData(inbox), fresh);
        assert.equal(client.getQueryData(menu), undefined);
      }
      const stats = cache.getReadStats();
      assert.equal(stats.active + stats.queued, 0);
      assert.equal(stats.peak, 2);
      assert.equal(stats.peakQueued, 1);
      assert.equal(stats.started, change ? 6 : 3);
      assert.equal(stats.joined, 3);
      assert.equal(stats.rejected, 1);
      assert.equal(stats.cancelled, change ? 3 : 0);
      totals.started += stats.started;
      totals.joined += stats.joined;
      totals.rejected += stats.rejected;
      totals.cancelled += stats.cancelled;
      totals.retries += stats.retries;
    } finally {
      client.clear();
      auth.destroy();
    }
    durations.record(process.hrtime.bigint() - started);
  }

  for (let first = 0; first < users; first += batch) {
    const n = Math.min(users - first, batch);
    await Promise.all(Array.from({ length: n }, (_, i) => session(first + i)));
    heap = Math.max(heap, process.memoryUsage().heapUsed);
    // Yield a full turn so WeakRefs from the previous cohort can be collected.
    await setImmediate();
  }
  const elapsedMs = performance.now() - began;
  assert.equal(durations.count, users);
  assert.equal(deliveries, 6 * users);
  assert.equal(dispatches, 3 * users + totals.scopeChanges);
  assert.equal(active, 0);
  assert.equal(peak, 2 * Math.min(batch, users));
  assert.equal(totals.retries, 0);
  if (process.env.NETRON_LOAD_USERS) {
    const perSecond = (count: number) => Math.round(1000 * count / elapsedMs);
    console.log(JSON.stringify({
      users, batch, elapsedMs, usersPerSecond: perSecond(users), startsPerSecond: perSecond(totals.started),
      initialReads: deliveries, initialDispatches: dispatches - totals.scopeChanges, peakInitialDispatches: peak,
      ...totals, sessionMs: { p50: durations.percentile(50) / 1e6, p95: durations.percentile(95) / 1e6,
        p99: durations.percentile(99) / 1e6, max: durations.max / 1e6 },
      sampledHeapMiB: heap / 2 ** 20, processMaxRssMiB: process.resourceUsage().maxRSS / 1024,
    }));
  }
}, 600_000);
