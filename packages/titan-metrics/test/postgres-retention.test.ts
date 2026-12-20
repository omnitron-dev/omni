import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../src/metrics.service.js';
import { PostgresMetricsStorage, type MetricsDatabase } from '../src/sql-storage.js';

// Exercise receipt transaction boundaries and the actual PostgreSQL queries
// without requiring a running server or wall-clock sleeps.
function fixture() {
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const commit = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const statements: string[] = [];
  let hold = true;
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
          return { rows: [{ busy: false }] as R[] };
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
  return { db, storage, service, entered, commit, statements,
    timing: (age: number, scan: number) => { clock = age; scanMs = scan; } };
}

afterEach(() => vi.restoreAllMocks());

describe('PostgreSQL retention under replication load', () => {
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
