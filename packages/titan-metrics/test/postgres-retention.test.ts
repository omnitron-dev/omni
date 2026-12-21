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
  const vacuum: { phase: string; waitType: string | null; waitEvent: string | null }[] = [];
  let scanMs = 0;
  class Driver extends DummyDriver {
    override async commitTransaction() {
      if (!hold) return;
      hold = false;
      entered.resolve();
      await commit.promise;
    }

    override async acquireConnection() {
      const connection = await super.acquireConnection();
      connection.executeQuery = async <R>(query: CompiledQuery) => {
        statements.push(query.sql);
        if (query.sql.includes('pg_stat_progress_vacuum')) {
          clock += scanMs;
          return { rows: vacuum as R[] };
        }
        if (query.sql.includes('DELETE FROM')) return { rows: [{ n: 0, edge: null }] as R[] };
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
  return { db, storage, service, entered, commit, statements, vacuum,
    timing: (age: number, scan: number) => { clock = age; scanMs = scan; } };
}

afterEach(() => vi.restoreAllMocks());

describe('PostgreSQL retention under replication load', () => {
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
