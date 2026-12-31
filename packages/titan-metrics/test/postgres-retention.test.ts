import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../src/metrics.service.js';
import { PostgresMetricsStorage, type MetricsDatabase } from '../src/sql-storage.js';

// Exercise receipt transaction boundaries and the actual PostgreSQL queries
// without requiring a running server or wall-clock sleeps.
function fixture(hold = true) {
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const commit = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const statements: string[] = [];
  const pages: CompiledQuery[] = [];
  const delays: number[] = [];
  const plan = { fullPage: false, timeoutAfterPage: '' };
  const vacuum: { phase: string; waitType: string | null; waitEvent: string | null }[] = [];
  let scanMs = 0;
  class Driver extends DummyDriver {
    private commits = 0;

    override async commitTransaction() {
      if (++this.commits === 2 && plan.timeoutAfterPage === 'COMMIT') {
        plan.timeoutAfterPage = '';
        throw Object.assign(new Error('commit cancelled'), { code: '57014' });
      }
      if (!hold) return;
      hold = false;
      entered.resolve();
      await commit.promise;
    }

    override async acquireConnection() {
      clock += delays.shift() ?? 0;
      const connection = await super.acquireConnection();
      connection.executeQuery = async <R>(query: CompiledQuery) => {
        statements.push(query.sql);
        if (pages.length && plan.timeoutAfterPage && query.sql.includes(plan.timeoutAfterPage)) {
          plan.timeoutAfterPage = '';
          throw Object.assign(new Error('statement timeout'), { code: '57014' });
        }
        if (query.sql.includes('pg_stat_progress_vacuum')) {
          clock += scanMs;
          return { rows: vacuum as R[] };
        }
        if (query.sql.includes('DELETE FROM')) {
          pages.push(query);
          if (plan.timeoutAfterPage === 'COMMIT' && pages.length === 2) {
            return { rows: [{ n: 800, edge: '2034' }] as R[] };
          }
          return { rows: [plan.fullPage && pages.length === 1 ? { n: 1000, edge: '1234' } : { n: 0, edge: null }] as R[] };
        }
        return { rows: [] };
      };
      return connection;
    }
  }
  const db = new Kysely<MetricsDatabase>({ dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new Driver(),
    createIntrospector: database => new PostgresIntrospector(database),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } });
  const storage = new PostgresMetricsStorage(db, { statementTimeoutMs: 1_000 });
  const service = new MetricsService({ appName: 'test', collection: { enabled: false } }, storage);
  return { db, storage, service, entered, commit, statements, vacuum, delays, pages, plan,
    timing: (age: number, scan: number) => { clock = age; scanMs = scan; } };
}

afterEach(() => vi.restoreAllMocks());

describe('PostgreSQL retention under replication load', () => {
  it.each([
    [10_000, 0, 0, 0], [9_500, 500, 0, 1], [10_000, 0, 1, 1],
  ])('checks the budget after %i ms in the pool and %i ms reading vacuum with %i committed pages', async (wait, scan, batches, probes) => {
    const { db, storage, delays, timing, statements, pages, plan } = fixture(false);
    try {
      if (batches) { plan.fullPage = true; delays.push(0); }
      delays.push(wait);
      timing(0, scan);
      const result = await storage.cleanup(1_000);
      expect(statements.filter(text => text.includes('pg_stat_progress_vacuum'))).toHaveLength(probes);
      expect(pages).toHaveLength(batches);
      expect(result).toEqual({ deferred: 'time-budget', more: true, removed: batches * 1000, batches });
      if (batches) {
        await storage.cleanup(1_000);
        const cutoff = pages[0]!.parameters[0];
        expect(pages[1]!.parameters).toEqual([cutoff, '1234', 1000, cutoff]);
      }
    } finally { await db.destroy(); }
  });

  it('allows a page just inside the budget but skips a late backlog probe', async () => {
    const { db, storage, delays, timing, statements, pages } = fixture(false);
    try {
      delays.push(9_500, 1);
      timing(0, 499);
      expect(await storage.cleanup(1_000)).toEqual({ batches: 1, removed: 0, more: true });
      expect(pages).toHaveLength(1);
      expect(statements.some(sql => sql.includes('select "timestamp" from "metrics_samples"'))).toBe(false);
      expect(await storage.cleanup(1_000)).toEqual({ batches: 1, removed: 0, more: false });
    } finally { await db.destroy(); }
  });

  it.each([
    ['pg_stat_progress_vacuum', 'ASC', 1000, true],
    ['DELETE FROM', 'DESC', 500, true],
    ['COMMIT', 'DESC', 500, true],
    ['select "timestamp" from "metrics_samples"', 'ASC', 1000, false],
  ] as const)('resizes and reverses only on cancellation of a deletion transaction (57014 on %s)', async (sql, direction, limit, resume) => {
    const { db, storage, pages, plan } = fixture(false);
    try {
      const wall = vi.spyOn(Date, 'now').mockReturnValue(10_000);
      plan.fullPage = true;
      plan.timeoutAfterPage = sql;
      await expect(storage.cleanup(1_000)).rejects.toMatchObject({ code: '57014' });
      if (sql === 'COMMIT') expect(pages).toHaveLength(2);
      wall.mockReturnValue(11_000);
      await storage.cleanup(1_000);
      const next = pages.at(-1)!;
      expect(next.sql).toContain(`ORDER BY "timestamp" ${direction} LIMIT`);
      const cutoff = resume ? 9_000 : 10_000;
      expect(next.parameters).toEqual(resume ? [cutoff, '1234', limit, cutoff] : [cutoff, limit, cutoff]);
    } finally { await db.destroy(); }
  });

  it('keeps the page size and direction when COMMIT is cancelled after deferring the DELETE', async () => {
    const { db, storage, delays, pages, plan } = fixture(false);
    try {
      vi.spyOn(Date, 'now').mockReturnValue(10_000);
      plan.fullPage = true;
      plan.timeoutAfterPage = 'COMMIT';
      delays.push(0, 10_000);
      await expect(storage.cleanup(1_000)).rejects.toMatchObject({ code: '57014' });
      expect(pages).toHaveLength(1);
      await storage.cleanup(1_000);
      expect(pages[1]!.sql).toContain('ORDER BY "timestamp" ASC LIMIT');
      expect(pages[1]!.parameters).toEqual([9_000, '1234', 1000, 9_000]);
    } finally { await db.destroy(); }
  });

  it.each([
    ['IO', 'WalWrite'], ['IO', 'WalSync'], ['LWLock', 'WALInsert'], ['LWLock', 'WALWrite'],
  ])('yields to a heap vacuum waiting on %s/%s and resumes as soon as that wait ends', async (waitType, waitEvent) => {
    const { db, storage, statements, vacuum } = fixture(false);
    try {
      vacuum.push({ phase: 'vacuuming heap', waitType, waitEvent });
      expect(await storage.cleanup(1_000)).toEqual({ deferred: 'vacuum-wal', more: true, removed: 0, batches: 0 });
      expect(statements.some(text => text.includes('DELETE FROM'))).toBe(false);
      vacuum[0] = { phase: 'vacuuming heap', waitType: 'IO', waitEvent: 'DataFileRead' };
      expect(await storage.cleanup(1_000)).toEqual({ removed: 0, batches: 1, more: false });
      expect(statements.filter(text => text.includes('DELETE FROM'))).toHaveLength(1);
    } finally {
      await db.destroy();
    }
  });

  it.each([
    ['vacuuming heap', null, null], ['vacuuming heap', 'IO', 'WALInsert'],
    ['scanning heap', 'IO', 'WalSync'], ['vacuuming heap', 'Lock', 'WALWrite'],
  ])('requires the phase and both wait fields to match (%s, %s, %s)', async (phase, waitType, waitEvent) => {
    const { db, storage, vacuum } = fixture(false);
    try {
      vacuum.push({ phase: phase!, waitType, waitEvent });
      expect(await storage.cleanup(1_000)).toEqual({ removed: 0, batches: 1, more: false });
    } finally {
      await db.destroy();
    }
  });

  it.each([[500, 0], [499, 1]])('defers before deletion for an outstanding commit at %i ms plus %i ms of observation', async (age, scan) => {
    const { db, storage, service, entered, commit, statements, timing } = fixture();
    const receipt = storage.withReceiptTransaction(db, async () => {});
    await entered.promise;
    try {
      expect(service.getStorageStatus()).toMatchObject({ writing: true, pendingSamples: 0 });
      const before = statements.length;
      timing(age, scan);
      expect(await storage.cleanup(1_000)).toEqual({ deferred: 'slow-write', more: true, removed: 0, batches: 0 });
      if (!scan) expect(statements).toHaveLength(before);
      expect(statements.some(text => text.includes('DELETE FROM'))).toBe(false);
    } finally {
      commit.resolve();
      await receipt;
    }
    expect(service.getStorageStatus().writing).toBe(false);
    expect(await storage.cleanup(1_000)).toEqual({ more: false, removed: 0, batches: 1 });
    expect(statements.filter(text => text.includes('DELETE FROM'))).toHaveLength(1);
    await db.destroy();
  });

  it('uses the quiet interval after a slow replica commit without querying while waiting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const { db, storage, service, entered, commit, timing, statements, pages } = fixture();
    const receipt = storage.withReceiptTransaction(db, async () => {});
    try {
      await entered.promise;
      const before = statements.length;
      timing(600, 0);
      service.start();
      await vi.advanceTimersByTimeAsync(32_000);
      expect(service.getStorageStatus().lastCleanup).toMatchObject({ deferred: 'slow-write', batches: 0 });
      expect(statements).toHaveLength(before);
      commit.resolve();
      await receipt;
      await vi.advanceTimersByTimeAsync(999);
      expect(pages).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(pages).toHaveLength(1);
      expect(service.getStorageStatus().lastCleanup?.more).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(pages).toHaveLength(1);
    } finally {
      commit.resolve();
      await receipt;
      await service.stop();
      await db.destroy();
      vi.useRealTimers();
    }
  });

  it('continues from the committed edge between replication receipts without a 30 second pause', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const { db, storage, service, entered, commit, plan, pages } = fixture();
    const receipt = storage.withReceiptTransaction(db, async () => {});
    try {
      await entered.promise;
      plan.fullPage = true;
      service.start();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(service.getStorageStatus()).toMatchObject({ writing: true, lastCleanup: { removed: 1_000, batches: 1, more: true } });
      commit.resolve();
      await receipt;
      await vi.advanceTimersByTimeAsync(999);
      expect(pages).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      const cutoff = pages[0]!.parameters[0];
      expect(pages[1]!.parameters).toEqual([cutoff, '1234', 1_000, cutoff]);
      expect(service.getStorageStatus().lastCleanup?.more).toBe(false);
    } finally {
      commit.resolve();
      await receipt;
      await service.stop();
      await db.destroy();
      vi.useRealTimers();
    }
  });

  it('permits one page during a fast write and clears only the writer that finished', async () => {
    const { db, storage, service, entered, commit, timing } = fixture();
    const receipt = storage.withReceiptTransaction(db, async () => {});
    await entered.promise;
    try {
      await expect(storage.withReceiptTransaction(db, async () => { throw Error('rollback'); })).rejects.toThrow('rollback');
      expect(service.getStorageStatus().writing).toBe(true);
      timing(499, 0);
      expect(await storage.cleanup(1_000)).toEqual({ more: true, removed: 0, batches: 1 });
      timing(500, 0);
      expect(await storage.cleanup(1_000)).toMatchObject({ deferred: 'slow-write' });
    } finally {
      commit.resolve();
      await receipt;
    }
    expect(service.getStorageStatus().writing).toBe(false);
    await db.destroy();
  });
});
