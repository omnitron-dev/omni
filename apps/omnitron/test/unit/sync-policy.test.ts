/**
 * Slave→master replication: the guarantees the service header states.
 *
 * `sync.service.ts` opens with five numbered guarantees. Four were not
 * implemented, and each failure is silent by construction — replication that
 * drops data still reports success, because the thing that would notice is
 * the thing that is missing. These pin the decisions that make them true.
 */

import { describe, it, expect } from 'vitest';

import {
  commitBoundMetrics,
  deliveredIds,
  nextConfirmedPull,
  sweepMadeProgress,
  planEviction,
  type IngestOutcome,
} from '../../src/services/sync-policy.js';

describe('source-limited replication', () => {
  const metrics = Array.from({ length: 1_000 }, () => ({ category: 'metrics' }));
  it('isolates transaction completion from slow setup, writes, and unmeasured work', () => {
    const fast = { statementsMs: 500, finishMs: 5_000 };
    expect(commitBoundMetrics(metrics, 5_500, fast)).toBe(true);
    expect(commitBoundMetrics(metrics.concat(metrics), 5_500, fast)).toBe(true);
    expect(commitBoundMetrics(metrics, 5_500, undefined)).toBe(false);
    expect(commitBoundMetrics(metrics, 5_500, { ...fast, finishMs: 3_999 })).toBe(false);
    expect(commitBoundMetrics(metrics, 10_001, fast)).toBe(false);
    expect(commitBoundMetrics(metrics, 8_000, { ...fast, statementsMs: 3_000 })).toBe(false);
    expect(commitBoundMetrics(metrics, 5_500, fast, 6_000)).toBe(false);
    expect(commitBoundMetrics(metrics, 100, fast)).toBe(false);
    expect(commitBoundMetrics(metrics.slice(1), 5_500, fast)).toBe(false);
    expect(commitBoundMetrics(metrics.map(m => ({ ...m, value: 'x'.repeat(2100) })), 5_500, fast)).toBe(false);
    for (const category of ['alerts', 'logs', 'unknown']) {
      expect(commitBoundMetrics([{ category }, ...metrics.slice(1)], 5_500, fast)).toBe(false);
    }
  });
  it('keeps a proven page when two slow sides briefly trade places', () => {
    const page = metrics.concat(metrics);
    expect(nextConfirmedPull(2_000, page, 20_000, 21_000, true)).toBe(2_000);
    expect(nextConfirmedPull(2_000, page, 4_000, 12_000, true)).toBe(1_000);
    expect(nextConfirmedPull(2_000, page.map(row => ({ ...row, payload: 'x'.repeat(5_000) })), 20_000, 21_000, true)).toBe(1_000);
  });
  it('recovers reduced limits only on a full, confirmed data page', () => {
    const page = metrics.slice(0, 500);
    expect(nextConfirmedPull(500, page, 500, 100, false)).toBe(500);
    expect(nextConfirmedPull(500, page.slice(1), 500, 100, true)).toBe(500);
    expect(nextConfirmedPull(500, [{ category: 'alerts' }, ...page.slice(1)], 500, 100, true)).toBe(500);
    expect(nextConfirmedPull(500, page, 500, 100, true)).toBe(625);
  });
  it('holds a reduced page while ingestion outlasts the heartbeat and grows again after recovery', () => {
    const page = metrics.slice(0, 500);
    expect(nextConfirmedPull(500, page, 1_000, 15_000, true)).toBe(500);
    expect(nextConfirmedPull(500, page, 1_000, 14_999, true)).toBe(625);
    expect(nextConfirmedPull(500, page, 1_000, 7_001, true, 7_000)).toBe(500);
    expect(nextConfirmedPull(500, page, 8_000, 7_001, true, 7_000)).toBe(625);
    expect(nextConfirmedPull(500, page, 1_000, 3_000, true, 7_000)).toBe(625);
  });
  it('grows only when the source bounds throughput and proves release', () => {
    expect(nextConfirmedPull(1_000, metrics, 3_999, 200, true)).toBe(1_000);
    expect(nextConfirmedPull(1_000, metrics, 4_000, 200, true)).toBe(2_000);
    expect(nextConfirmedPull(1_000, metrics, 9_000, 10_000, true)).toBe(1_000);
    expect(nextConfirmedPull(1_000, metrics, 9_000, 200, false)).toBe(1_000);
    expect(nextConfirmedPull(2_000, metrics.concat(metrics), 200, 50, true)).toBe(1_000);
  });
  it('respects priority traffic, the row cap and the predicted byte budget', () => {
    expect(nextConfirmedPull(1_000, [{ category: 'alerts' }, ...metrics.slice(1)], 5_000, 0, true)).toBe(1_000);
    expect(nextConfirmedPull(4_000, metrics.concat(metrics, metrics, metrics), 5_000, 0, true)).toBe(4_000);
    const bulky = metrics.map(row => ({ ...row, payload: 'x'.repeat(4_194) }));
    expect(nextConfirmedPull(1_000, bulky, 5_000, 0, true)).toBe(1_000);
  });
});

const outcome = (o: Partial<IngestOutcome>): IngestOutcome => ({
  accepted: [],
  duplicates: [],
  failed: [],
  discarded: [],
  ...o,
});

describe('deliveredIds — guarantee 1, zero data loss', () => {
  it('releases what the master accepted', () => {
    expect(deliveredIds(outcome({ accepted: ['a', 'b'] }))).toEqual(['a', 'b']);
  });

  it('releases a duplicate: the master has it', () => {
    // A retry after a lost acknowledgement. Holding it forever would be the
    // mirror-image bug — a buffer that never drains.
    expect(deliveredIds(outcome({ duplicates: ['a'] }))).toEqual(['a']);
  });

  it('releases what the master will never accept, and says so elsewhere', () => {
    // Distinct from a rejection worth retrying. A malformed uuid or a
    // foreign key the master does not have answers identically every time,
    // so holding the entry parks it at the head of the buffer with
    // everything behind it. Each one is logged at ERROR before release.
    expect(deliveredIds(outcome({ discarded: ['x'] }))).toEqual(['x']);
  });

  it('never releases what the master rejected', () => {
    // The regression itself. The push path marked every entry synced after
    // `receiveBatch` returned, and `receiveBatch` swallows per-entry
    // failures into a warning — so forty rejected entries out of a hundred
    // were marked delivered and evicted a day later.
    const result = deliveredIds(outcome({ accepted: ['a'], duplicates: ['b'], failed: ['c', 'd'] }));

    expect(result).toEqual(['a', 'b']);
    expect(result).not.toContain('c');
    expect(result).not.toContain('d');
  });

  it('releases nothing when the whole batch failed', () => {
    expect(deliveredIds(outcome({ failed: ['a', 'b', 'c'] }))).toEqual([]);
  });
});

describe('sweepMadeProgress — a rejected entry must not loop', () => {
  it('continues while a page contains something new', () => {
    expect(sweepMadeProgress(new Set(['a']), ['a', 'b'])).toBe(true);
  });

  it('stops when a page repeats what was already seen', () => {
    // Entries the master rejects stay pending, so the next fetch returns
    // them. Once delivery stopped lying, this became reachable: without it
    // one permanently unacceptable entry spins the sweep forever.
    expect(sweepMadeProgress(new Set(['a', 'b']), ['a', 'b'])).toBe(false);
  });

  it('treats an empty page as no progress', () => {
    expect(sweepMadeProgress(new Set(['a']), [])).toBe(false);
  });

  it('makes progress on the first page, when nothing has been seen', () => {
    expect(sweepMadeProgress(new Set(), ['a'])).toBe(true);
  });
});

describe('planEviction — guarantee 5, bounded buffer', () => {
  const MB = 1024 * 1024;

  it('does nothing while the table is inside its budget', () => {
    const plan = planEviction({ totalBytes: 10 * MB, maxBytes: 500 * MB, totalRows: 1000, syncedRows: 900 });

    expect(plan.overflowRows).toBe(0);
    expect(plan.discardsUndelivered).toBe(false);
    // A property rather than `toBe(SYNCED_RETENTION_MS)`, which is built from
    // the same constant and therefore holds for any value — a window of one
    // millisecond included, which would discard rows the master has taken but
    // the slave may still need to re-send.
    expect(plan.syncedOlderThanMs).toBeGreaterThanOrEqual(60 * 60 * 1000);
    expect(plan.syncedOlderThanMs).toBeLessThanOrEqual(7 * 24 * 60 * 60 * 1000);
  });

  it('drops enough rows to get back under budget', () => {
    // 1000 rows filling 1000 MB against a 500 MB budget: 1 MB per row, and
    // the target is 90% of budget, so 550 rows have to go.
    const plan = planEviction({ totalBytes: 1000 * MB, maxBytes: 500 * MB, totalRows: 1000, syncedRows: 1000 });

    expect(plan.overflowRows).toBe(550);
    expect(plan.discardsUndelivered).toBe(false);
  });

  it('aims below the budget, not at it', () => {
    // Evicting exactly to the line means evicting again next cycle.
    const plan = planEviction({ totalBytes: 501 * MB, maxBytes: 500 * MB, totalRows: 501, syncedRows: 501 });
    expect(plan.overflowRows).toBeGreaterThan(1);
  });

  it('says when it is about to discard undelivered data', () => {
    // The distinction that has to reach a log line: dropping delivered
    // entries costs debugging history, dropping undelivered ones costs data.
    const plan = planEviction({ totalBytes: 1000 * MB, maxBytes: 500 * MB, totalRows: 1000, syncedRows: 100 });

    expect(plan.overflowRows).toBe(550);
    expect(plan.discardsUndelivered).toBe(true);
  });

  it('never plans to drop more rows than exist', () => {
    const plan = planEviction({ totalBytes: 10_000 * MB, maxBytes: 1 * MB, totalRows: 10, syncedRows: 0 });
    expect(plan.overflowRows).toBeLessThanOrEqual(10);
  });

  it('does nothing when it cannot compute a row size', () => {
    // An empty table reporting a size, or a nonsense budget. Guessing here
    // would delete rows on the strength of a division by zero.
    for (const params of [
      { totalBytes: 100 * MB, maxBytes: 1 * MB, totalRows: 0, syncedRows: 0 },
      { totalBytes: 100 * MB, maxBytes: 0, totalRows: 10, syncedRows: 0 },
      { totalBytes: 0, maxBytes: 1 * MB, totalRows: 10, syncedRows: 0 },
    ]) {
      expect(planEviction(params).overflowRows, JSON.stringify(params)).toBe(0);
    }
  });

  it('always reports the routine retention window', () => {
    // The synced-row pass runs every cycle regardless of budget; it is not
    // conditional on the overflow branch.
    const plan = planEviction({ totalBytes: 1, maxBytes: 1000, totalRows: 1, syncedRows: 1 });
    expect(plan.syncedOlderThanMs).toBeGreaterThanOrEqual(60 * 60 * 1000);
    expect(plan.syncedOlderThanMs).toBeLessThanOrEqual(7 * 24 * 60 * 60 * 1000);
  });
});
