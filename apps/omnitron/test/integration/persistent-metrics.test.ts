import { TEST_POSTGRES_URL } from '@omnitron-dev/testing/env';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { sql } from 'kysely';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { PostgresMetricsStorage, MetricsService } from '@omnitron-dev/titan-metrics';
import { SyncService, type SyncBatch } from '../../src/services/sync.service.js';
import { CONTROLLER_PAGE_ROWS } from '../../src/services/sync-policy.js';
import { readMetricsWaits } from '../../src/database/metrics-waits.js';
import type { OmnitronDatabase } from '../../src/database/schema.js';
import { migration as vacuumPolicy } from '../../src/database/migrations/019_retention_vacuum.js';
import { requiresTestPostgres } from './requires-test-postgres.js';
import { databaseOfItsOwn, type OwnDatabase } from './a-database-of-its-own.js';

const url = TEST_POSTGRES_URL;
const available = await requiresTestPostgres(url);
let own: OwnDatabase;
const node = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const at = Date.now() - 120_000;
function batch(value: unknown = 12, size = 1): SyncBatch {
  const entries = Array.from({ length: size }, (): SyncBatch['entries'][number] => ({
    id: randomUUID(), category: 'metrics', createdAt: new Date().toISOString(),
    payload: { name: 'cpu_percent', value, timestamp: at, app: 'api', labels: { node: 'spoofed', rack: 'one' } },
  }));
  return { nodeId: node, batchId: randomUUID(), entries, checksum: createHash('sha256').update(JSON.stringify(entries)).digest('hex') };
}
function master(persistent = true) {
  const service = new SyncService(own.db, createNullLogger(), 'master', 'master');
  if (persistent) service.setMetricsStorage(new PostgresMetricsStorage(own.db));
  return service;
}
const count = async (table: 'sync_ingested' | 'metrics_samples') => Number((await sql<{ n: string }>`SELECT count(*) AS n FROM ${sql.table(table)}`.execute(own.db)).rows[0]!.n);

// Cleanup can yield at any page boundary to a background index vacuum.
// Isolate exact page counts on this suite's disposable table only.
async function pauseMetricsAutovacuum() {
  await sql`ALTER TABLE metrics_samples SET (autovacuum_enabled = false)`.execute(own.db);
  onTestFinished(async () => {
    await sql`ALTER TABLE metrics_samples RESET (autovacuum_enabled)`.execute(own.db);
  });
}

// Cancel one local statement without shortening the deadline for subsequent
// writes. Their pacing and the concurrent replica commits use the real budget.
async function cancelLocalFlush(write: () => Promise<void>) {
  await sql`CREATE FUNCTION cancel_local_flush() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected local cancellation' USING ERRCODE = '57014'; END $$`.execute(own.db);
  await sql`CREATE TRIGGER cancel_local_flush BEFORE INSERT ON metrics_samples
    FOR EACH STATEMENT EXECUTE FUNCTION cancel_local_flush()`.execute(own.db);
  try {
    await expect(write()).rejects.toMatchObject({ code: '57014' });
  } finally {
    await sql`DROP TRIGGER cancel_local_flush ON metrics_samples`.execute(own.db);
    await sql`DROP FUNCTION cancel_local_flush()`.execute(own.db);
  }
  expect(await count('metrics_samples')).toBe(0);
}

let inserts = 0;
let onExpiry: ((statement: string) => void) | undefined;
let onInsert: (() => void) | undefined;
beforeAll(async () => {
  if (available.ok) own = await databaseOfItsOwn(url, `omnitron_metric_commit_${process.pid}`, statement => {
    if (/DELETE FROM metrics_samples AS sample/i.test(statement)) onExpiry?.(statement);
    if (/^insert into "metrics_samples"/i.test(statement)) { inserts++; onInsert?.(); }
  });
});
afterAll(async () => { await own?.drop(); });
beforeEach(async () => { if (available.ok) await sql`TRUNCATE metrics_samples, sync_ingested`.execute(own.db); });

describe.skipIf(!available.ok)('PostgreSQL payload and replication receipt', () => {
  it('drains a queued controller page in one durable transaction with bounded statements', async () => {
    const commits: number[] = [];
    const storage = new PostgresMetricsStorage(own.db, { afterWrite: async (trx, samples) => {
      expect(trx.isTransaction).toBe(true);
      commits.push(samples.length);
    } });
    const service = new MetricsService({ appName: 'test', collection: { enabled: false },
      storage: { type: 'postgres', batchSize: CONTROLLER_PAGE_ROWS } }, storage);
    const size = CONTROLLER_PAGE_ROWS + 7;
    const points = Array.from({ length: size }, (_, i) => ({ id: 'local-' + i, name: 'latency', value: i, timestamp: at, labels: {} }));
    service.recordBatch(points);
    await service.flush();
    expect(commits).toEqual([CONTROLLER_PAGE_ROWS, 7]);
    expect(await count('metrics_samples')).toBe(size);
    expect(service.getStorageStatus()).toMatchObject({ pendingSamples: 0, droppedSamples: 0, writtenSamples: size });
    await service.stop();
  });

  it('paces slow successful statements without shrinking forever or growing on a replay', async () => {
    const commits: number[] = [];
    const storage = new PostgresMetricsStorage(own.db, {
      batchSize: 16, statementTimeoutMs: 10_000, afterWrite: async (trx, samples) => {
        expect(trx.isTransaction).toBe(true);
        commits.push(samples.length);
      },
    });
    // Run real SQL. Add deterministic elapsed time only when the database
    // has executed the insert. Neither the server clock nor its deadline changes.
    const now = performance.now.bind(performance);
    let offset = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + offset);
    async function write(page: number, ms: number, expectedStatements: number, size = 16) {
      inserts = 0;
      onInsert = () => { offset += ms; };
      await storage.write(Array.from({ length: size }, (_, i) => ({
        id: `paced-${page}-${i}`, name: 'latency', value: i, timestamp: at, labels: { app: 'test' },
      })));
      expect(inserts).toBe(expectedStatements);
    }
    try {
      await write(1, 6_000, 1);
      await write(2, 6_000, 2); // fixed overhead cannot ratchet down to individual inserts
      await write(3, 2_000, 2); // doubling would exceed the growth budget
      await write(3, 0, 2); // replay
      await write(4, 0, 1, 7); // underfilled
      await write(5, 0, 2);
      await write(6, 0, 1);
      expect(commits).toEqual([16, 16, 16, 7, 16, 16]);
      expect(await count('metrics_samples')).toBe(87);
    } finally {
      onInsert = undefined;
      clock.mockRestore();
    }
  });

  it('shrinks a cancelled insert on the next write, keeps one transaction and recovers its limit', async () => {
    const batches: number[] = [];
    let rejectOutbox = true;
    const storage = new PostgresMetricsStorage(own.db, {
      batchSize: 500,
      afterWrite: async (trx, points) => {
        expect(trx.isTransaction).toBe(true);
        batches.push(points.length);
        if (rejectOutbox) throw Error('outbox unavailable');
      },
    });
    // The service normally flushes 200 points, below the storage cap of 500.
    const samples = Array.from({ length: 200 }, (_, i) => ({
      id: 'page-' + i, name: 'latency', value: i, timestamp: at, labels: { app: 'test' },
    }));
    await cancelLocalFlush(() => storage.write(samples));
    expect(batches).toEqual([]);
    inserts = 0;
    await expect(storage.write(samples)).rejects.toThrow('outbox unavailable');
    expect(inserts).toBe(2);
    expect(await count('metrics_samples')).toBe(0);
    rejectOutbox = false;
    inserts = 0;
    await storage.write(samples);
    expect(inserts).toBe(2);
    expect(batches).toEqual([200, 200]);
    expect(await count('metrics_samples')).toBe(200);
    inserts = 0;
    await storage.write(samples);
    expect(inserts).toBe(1);
    expect(batches).toEqual([200, 200]);
    expect(await count('metrics_samples')).toBe(200);
  });

  it('keeps the cancelled page bound to its sender when a different replica catches up', async () => {
    const storage = new PostgresMetricsStorage(own.db, { batchSize: 200, statementTimeoutMs: 800 });
    const service = master(false);
    service.setMetricsStorage(storage);
    const stalled = batch(12, 200);
    // Both payloads report the same node label. Only the authenticated batch identifies the sender.
    const other = { ...batch(12, 200), nodeId: randomUUID() };
    await own.db.transaction().execute(async lock => {
      await sql`LOCK TABLE metrics_samples IN SHARE MODE`.execute(lock);
      const result = await service.receiveBatch(stalled);
      expect(result.cancelled).toBe(true);
      expect(result.failedIds).toHaveLength(200);
      expect(result.committedIds).toHaveLength(0);
    });
    expect(await count('sync_ingested')).toBe(0);
    inserts = 0;
    expect((await service.receiveBatch(other)).committedIds).toHaveLength(200);
    const otherStatements = inserts;
    inserts = 0;
    expect((await service.receiveBatch(stalled)).committedIds).toHaveLength(200);
    expect({ otherStatements, retryStatements: inserts }).toEqual({ otherStatements: 1, retryStatements: 2 });
    expect((await service.receiveBatch(stalled)).duplicates).toBe(200);
    expect(await count('metrics_samples')).toBe(400);
    expect(await count('sync_ingested')).toBe(400);
  });

  it('times out a blocked receipt claim before payload insertion and replays the same identities once', async () => {
    const service = master(false);
    service.setMetricsStorage(new PostgresMetricsStorage(own.db, { statementTimeoutMs: 300 }));
    const pending = batch(12, 4);
    await own.db.transaction().execute(async lock => {
      await sql`LOCK TABLE sync_ingested IN SHARE MODE`.execute(lock);
      const result = await service.receiveBatch(pending);
      expect(result.cancelled).toBe(true);
      expect(result.failedIds).toEqual(pending.entries.map(entry => entry.id));
      expect(result.committedIds).toEqual([]);
    });
    expect(await count('metrics_samples')).toBe(0);
    expect(await count('sync_ingested')).toBe(0);
    expect((await service.receiveBatch(pending)).committedIds).toHaveLength(4);
    expect((await service.receiveBatch(pending)).duplicates).toBe(4);
    expect(await count('sync_ingested')).toBe(4);
    expect(await count('metrics_samples')).toBe(4);
  });

  it('keeps a cancelled replica page small across successful local flushes', async () => {
    const storage = new PostgresMetricsStorage(own.db, { batchSize: 200, statementTimeoutMs: 800 });
    const service = master(false);
    service.setMetricsStorage(storage);
    const request = batch(12, 200);
    const { entries } = request;

    await own.db.transaction().execute(async lock => {
      await sql`LOCK TABLE metrics_samples IN SHARE MODE`.execute(lock);
      const result = await service.receiveBatch(request);
      expect(result.cancelled).toBe(true);
      expect(result.failedIds).toHaveLength(entries.length);
      expect(result.committedIds).toEqual([]);
    });
    expect(await count('sync_ingested')).toBe(0);

    // The same storage receives timer-driven local flushes between pulls.
    const local = entries.map((_, i) => ({ name: 'cpu', value: i, labels: {}, timestamp: Date.now() }));
    inserts = 0;
    await storage.write(local);
    const localInserts = inserts;
    inserts = 0;
    const retry = await service.receiveBatch(request);
    expect(retry.committedIds).toHaveLength(entries.length);
    expect({ localInserts, replicaInserts: inserts }).toEqual({ localInserts: 1, replicaInserts: 2 });
    expect(await count('sync_ingested')).toBe(200);
    expect(await count('metrics_samples')).toBe(400);
    expect((await service.receiveBatch(request)).duplicates).toBe(200);
    expect(await count('metrics_samples')).toBe(400);
  });

  it('keeps a cancelled local flush small while full replica pages commit and replay', async () => {
    const storage = new PostgresMetricsStorage(own.db, { batchSize: 200 });
    const service = master(false);
    service.setMetricsStorage(storage);
    const local = Array.from({ length: 200 }, (_, i) => ({ id: 'host-' + i, name: 'cpu', value: i, labels: {}, timestamp: at }));
    await cancelLocalFlush(() => storage.write(local));
    const requests = Array.from({ length: 4 }, (_, i) => batch(i, 1_000));
    const committed = await Promise.all(requests.map(page => service.receiveBatch(page)));
    for (const result of committed) expect(result.committedIds).toHaveLength(1_000);
    inserts = 0;
    await storage.write(local);
    expect(inserts).toBe(2);
    const replay = await Promise.all(requests.map(page => service.receiveBatch(page)));
    for (const result of replay) expect(result.duplicates).toBe(1_000);
    expect(await count('sync_ingested')).toBe(4_000);
    expect(await count('metrics_samples')).toBe(4_200);
  });

  it('limits vacuum thresholds on retention tables and respects a custom table policy', async () => {
    const settings = await sql<{ relname: string; reloptions: string[] }>`
      SELECT relname, reloptions FROM pg_class WHERE oid IN ('metrics_samples'::regclass, 'logs'::regclass, 'sync_ingested'::regclass)
    `.execute(own.db);
    expect(settings.rows).toHaveLength(3);
    const defaults = await sql<{ name: string }>`
      SELECT name FROM pg_settings WHERE name IN ('autovacuum_vacuum_scale_factor','autovacuum_vacuum_insert_scale_factor')
        AND setting::numeric > 0.02
    `.execute(own.db);
    for (const row of settings.rows) {
      for (const { name } of defaults.rows) expect(row.reloptions).toContain(name + '=0.02');
    }
    await own.db.transaction().execute(async tx => {
      await sql`ALTER TABLE metrics_samples SET (autovacuum_vacuum_scale_factor = 0.008)`.execute(tx);
      // A migration must work without assuming the post-migration database schema.
      const migrationTx = tx.$omitTables<keyof OmnitronDatabase>();
      await vacuumPolicy.down!(migrationTx);
      await vacuumPolicy.up(migrationTx);
      const after = await sql<{ reloptions: string[] }>`SELECT reloptions FROM pg_class WHERE oid='metrics_samples'::regclass`.execute(tx);
      expect(after.rows[0]!.reloptions).toContain('autovacuum_vacuum_scale_factor=0.008');
    });
  });

  it('reports a concurrent metrics table lock through bounded aggregate fields', async () => {
    const before = await count('metrics_samples');
    await own.db.transaction().execute(async transaction => {
      await sql`LOCK TABLE metrics_samples IN ROW SHARE MODE`.execute(transaction);
      const { table, waits, vacuum, databaseBytes, relations } = await readMetricsWaits(own.db);
      expect(Number(databaseBytes)).toBeGreaterThan(0);
      expect(relations?.map(row => row.name)).toEqual(['metrics_samples', 'logs', 'sync_ingested']);
      for (const row of relations!) {
        expect(row.dataBytes).toMatch(/^\d+$/);
        expect(row.indexBytes).toMatch(/^\d+$/);
        expect(row.totalBytes).toBe(String(BigInt(row.dataBytes!) + BigInt(row.indexBytes!)));
      }
      expect(Array.isArray(vacuum)).toBe(true);
      for (const worker of vacuum) expect(Object.keys(worker).sort()).toEqual(
        ['indexPasses', 'phase', 'scanned', 'total', 'vacuumed', 'waitEvent', 'waitType']);
      expect(Object.keys(table).sort()).toEqual(['dead', 'deleted', 'inserted', 'live']);
      const holder = waits.find(group => group.holdsMetricsLock && group.state === 'idle in transaction');
      expect(holder?.sessions).toBeGreaterThan(0);
      expect(Object.keys(holder!).sort()).toEqual(['blocked', 'holdsMetricsLock', 'sessions', 'state', 'waitEvent', 'waitType']);
    });
    expect(await count('metrics_samples')).toBe(before);
  });

  it('confirms after commit, preserves source time and identity, and replays a lost acknowledgement once', async () => {
    const request = batch();
    const first = await master().receiveBatch(request);
    expect(first.committedIds).toEqual([request.entries[0]!.id]);
    const replay = await master().receiveBatch(request);
    expect(replay.committedIds).toEqual(first.committedIds);
    expect(replay.duplicateIds).toEqual(first.committedIds);
    expect(await count('sync_ingested')).toBe(1);
    expect(await count('metrics_samples')).toBe(1);
    const history = await new PostgresMetricsStorage(own.db).query({ labels: { node }, from: at - 1, to: at + 1 });
    expect(history).toEqual([{ name: 'cpu_percent', app: 'api', labels: { node, rack: 'one' }, points: [{ timestamp: at, value: 12 }] }]);
    expect(await new PostgresMetricsStorage(own.db).query({ labels: { node: 'spoofed' } })).toEqual([]);
  });

  it('does not acknowledge when COMMIT fails after both inserts; the identical batch succeeds on retry', async () => {
    await sql`CREATE FUNCTION fail_metric_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected commit refusal' USING ERRCODE = '40001'; END $$`.execute(own.db);
    await sql`CREATE CONSTRAINT TRIGGER fail_metric_commit AFTER INSERT ON metrics_samples
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_metric_commit()`.execute(own.db);
    const request = batch();
    try {
      const result = await master().receiveBatch(request);
      expect(result.failedIds).toEqual([request.entries[0]!.id]);
      expect(result.committedIds).toEqual([]);
      expect(await count('metrics_samples')).toBe(0);
      expect(await count('sync_ingested')).toBe(0);
    } finally {
      await sql`DROP TRIGGER fail_metric_commit ON metrics_samples`.execute(own.db);
      await sql`DROP FUNCTION fail_metric_commit()`.execute(own.db);
    }
    expect((await master().receiveBatch(request)).committedIds).toEqual([request.entries[0]!.id]);
  });

  it('keeps metrics pending without a durable destination and never upgrades historical unverified receipts', async () => {
    const request = batch(); const id = request.entries[0]!.id;
    expect((await master(false).receiveBatch(request)).failedIds).toEqual([id]);
    expect(await count('sync_ingested')).toBe(0);
    await own.db.insertInto('sync_ingested').values({ nodeId: node, entryId: id, outcome: 'unverified' }).execute();
    expect((await master().receiveBatch(request)).committedIds).toEqual([]);
    expect(await count('metrics_samples')).toBe(0);
  });

  it('reports malformed samples as explicit rejection rather than a commit', async () => {
    const request = batch('NaN');
    const result = await master().receiveBatch(request);
    expect(result.discardedIds).toEqual([request.entries[0]!.id]);
    expect(result.committedIds).toEqual([]);
    expect(await count('metrics_samples')).toBe(0);
  });

  it('requires a logged table and overrides a session with synchronous_commit=off', async () => {
    const storage = new PostgresMetricsStorage(own.db);
    const sample = { id: 'durable-1', name: 'cpu', timestamp: at, value: 1, labels: {} };
    await own.db.transaction().execute(async trx => {
      await sql`SET LOCAL synchronous_commit = off`.execute(trx);
      await storage.writeInTransaction(trx, [sample]);
      expect((await sql<{ value: string }>`SELECT current_setting('synchronous_commit') AS value`.execute(trx)).rows[0]!.value).toBe('on');
    });
    await sql`ALTER TABLE metrics_samples SET UNLOGGED`.execute(own.db);
    try { await expect(storage.write([{ ...sample, id: 'unsafe-2' }])).rejects.toThrow('logged'); }
    finally { await sql`ALTER TABLE metrics_samples SET LOGGED`.execute(own.db); }
    expect(await count('metrics_samples')).toBe(1);
  });

  it('returns a durable service receipt, detects identity misuse, aggregates in SQL and retains recent history', async () => {
    await pauseMetricsAutovacuum();
    const storage = new PostgresMetricsStorage(own.db);
    const service = new MetricsService({ appName: 'test', collection: { enabled: false }, storage: { type: 'postgres' } }, storage);
    const start = Math.floor(at / 1000) * 1000;
    const samples = Array.from({ length: 30 }, (_, i) => ({ id: `sample-${i}`, name: 'requests_total', timestamp: start + i * 100,
      value: i, labels: { app: 'api', region: 'eu' } }));
    expect(await service.recordDurable(samples)).toMatchObject({ durability: 'persistent', samples: 30 });
    await service.recordDurable(samples);
    expect(await count('metrics_samples')).toBe(30);
    expect((await storage.query({ names: ['requests_total'], interval: '1s', limit: 2 }))[0]!.points.map(p => p.value)).toEqual([19, 29]);
    await expect(storage.write([{ ...samples[0]!, value: 500 }])).rejects.toThrow('identity conflicts');
    await storage.write([{ ...samples[0]!, id: 'expired', timestamp: Date.now() - 2 * 86_400_000 }]);
    await storage.cleanup(86_400_000);
    expect(await count('metrics_samples')).toBe(30);
  });

  it('seeks between expiration pages, includes timestamp ties and revisits skipped history', async () => {
    await pauseMetricsAutovacuum();
    const storage = new PostgresMetricsStorage(own.db);
    const pages: string[] = [];
    const point = (id: string, timestamp: number) => ({ id, timestamp, name: 'n', value: 1, labels: {} });
    const current = Date.now();
    await storage.write([point('locked', 1), point('recent', current)]);
    await sql`INSERT INTO metrics_samples (id, timestamp, app, name, value, labels, series)
      SELECT n::text, 2 + n / 1500, 'api', 'n', 1, '{}', 's' FROM generate_series(1, 3001) n`.execute(own.db);
    onExpiry = text => { pages.push(text); };
    try {
      await own.db.transaction().execute(async lock => {
        await sql`SELECT id FROM metrics_samples WHERE id = 'locked' FOR UPDATE`.execute(lock);
        expect(await storage.cleanup(86_400_000)).toEqual({ removed: 3001, batches: 4, more: true });
        expect(await count('metrics_samples')).toBe(2);
      });
      // Late and previously locked data are both older than the last seek.
      await storage.write([point('backfilled', 1)]);
      expect(await storage.cleanup(86_400_000)).toEqual({ removed: 2, batches: 1, more: false });
      expect(await own.db.selectFrom('metrics_samples').select('id').execute()).toEqual([{ id: 'recent' }]);
      expect(pages.map(text => /"timestamp"\s*>=/.test(text))).toEqual([false, true, true, true, false]);
    } finally { onExpiry = undefined; }
  });

  it.each([
    { phase: 'vacuuming indexes', waitType: null, waitEvent: null, deferred: 'index-vacuum' },
    { phase: 'cleaning up indexes', waitType: null, waitEvent: null, deferred: 'index-vacuum' },
    { phase: 'vacuuming heap', waitType: 'LWLock', waitEvent: 'WALInsert', deferred: 'vacuum-wal' },
  ])('defers a page during $phase and resumes at the committed boundary', async ({ deferred, ...observation }) => {
    // Execute the real catalog query. Control only its result to
    // reproduce a phase change between two transactions on a small test table.
    let busy = true;
    const probes = new WeakSet<object>();
    const db = own.db.withPlugin({
      transformQuery({ node: query, queryId }) {
        if (query.kind === 'RawNode' && query.sqlFragments.join('').includes('pg_catalog.pg_stat_progress_vacuum'))
          probes.add(queryId);
        return query;
      },
      async transformResult({ result, queryId }) {
        if (!probes.has(queryId)) return result;
        return { ...result, rows: busy ? [observation] : [] };
      },
    });
    const storage = new PostgresMetricsStorage(db);
    await sql`INSERT INTO metrics_samples (id, timestamp, app, name, value, labels, series)
      SELECT n::text, n, 'api', 'n', 1, '{}', 's' FROM generate_series(1, 1001) n`.execute(own.db);
    const pages: string[] = [];
    onExpiry = text => { pages.push(text); busy = true; };
    try {
      expect(await storage.cleanup(86_400_000)).toEqual({ removed: 0, batches: 0, more: true, deferred });
      expect(pages).toHaveLength(0);
      busy = false;
      expect(await storage.cleanup(86_400_000)).toEqual({ removed: 1000, batches: 1, more: true, deferred });
      expect(await count('metrics_samples')).toBe(1);
      busy = false;
      expect(await storage.cleanup(86_400_000)).toEqual({ removed: 1, batches: 1, more: false });
      expect(pages.map(text => /"timestamp"\s*>=/.test(text))).toEqual([false, true]);
      expect(await count('metrics_samples')).toBe(0);
    } finally { onExpiry = undefined; }
  });

  it('yields to a pending writer and resumes after commit, including boundary ties', async () => {
    await pauseMetricsAutovacuum();
    const ready = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const storage = new PostgresMetricsStorage(own.db, { afterWrite: async () => {
      ready.resolve();
      await done.promise;
    } });
    await sql`INSERT INTO metrics_samples (id, timestamp, app, name, value, labels, series)
      SELECT n::text, 1 + n / 500, 'api', 'cpu', 1, '{}', 's' FROM generate_series(1, 1501) n`.execute(own.db);
    const write = storage.write([{ id: 'live', name: 'cpu', value: 2, labels: {}, timestamp: Date.now() }]);
    try {
      await Promise.race([ready.promise, write]);
      expect(await storage.cleanup(86_400_000)).toEqual({ removed: 1000, batches: 1, more: true });
    } finally { done.resolve(); await write; }
    await storage.write([{ id: 'late', name: 'cpu', value: 1, labels: {}, timestamp: 1 }]);
    const pages: string[] = [];
    onExpiry = statement => { pages.push(statement); };
    try {
      expect(await storage.cleanup(86_400_000)).toEqual({ removed: 501, batches: 1, more: true });
      expect(await storage.cleanup(86_400_000)).toEqual({ removed: 1, batches: 1, more: false });
      expect(pages.map(text => /"timestamp"\s*>=/.test(text))).toEqual([true, false]);
    } finally { onExpiry = undefined; }
    expect(await own.db.selectFrom('metrics_samples').select('id').execute()).toEqual([{ id: 'live' }]);
  });

  it('keeps the committed bounds across cancellation and honors an extended retention policy', async () => {
    await pauseMetricsAutovacuum();
    const storage = new PostgresMetricsStorage(own.db);
    const day = 86_400_000;
    const now = Date.now();
    await sql`INSERT INTO metrics_samples (id, timestamp, app, name, value, labels, series)
      SELECT n::text, ${now - 2 * day}::bigint + n, 'api', 'cpu', 1, '{}', 's' FROM generate_series(1, 1800) n`.execute(own.db);
    // Cancel the second page at COMMIT, after DELETE returned its edge.
    await sql`CREATE FUNCTION cancel_page() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.id = '1200' THEN RAISE EXCEPTION 'injected cancellation' USING ERRCODE = '57014'; END IF;
        RETURN OLD;
      END $$`.execute(own.db);
    await sql`CREATE CONSTRAINT TRIGGER cancel_page AFTER DELETE ON metrics_samples
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION cancel_page()`.execute(own.db);
    try {
      await expect(storage.cleanup(day)).rejects.toMatchObject({ code: '57014' });
      expect(await count('metrics_samples')).toBe(800);
      const pages: string[] = [];
      onExpiry = statement => { pages.push(statement); };
      await expect(storage.cleanup(day)).rejects.toMatchObject({ code: '57014' });
      expect(pages[0]).toMatch(/"timestamp"\s*>=/);
      expect(pages[0]).toMatch(/order by "timestamp" desc/i);
      expect(await count('metrics_samples')).toBe(300);
      expect(await storage.cleanup(3 * day)).toEqual({ removed: 0, batches: 1, more: false });
      expect(await count('metrics_samples')).toBe(300);
    } finally {
      onExpiry = undefined;
      await sql`DROP TRIGGER cancel_page ON metrics_samples`.execute(own.db);
      await sql`DROP FUNCTION cancel_page()`.execute(own.db);
    }
    expect((await storage.cleanup(day))?.removed).toBe(300);
  });

  it('resumes bounded passes without deleting fresh samples or losing track of locked rows', async () => {
    const storage = new PostgresMetricsStorage(own.db);
    const service = new MetricsService({ appName: 'test', collection: { enabled: false }, retention: { maxAge: '7d' } }, storage);
    await sql`INSERT INTO metrics_samples (id, timestamp, app, name, value, labels, series)
      SELECT n::text, 1, 'api', 'cpu', 1, '{}', 'api-cpu' FROM generate_series(1, 32002) n`.execute(own.db);
    await storage.write([{ id: 'recent', name: 'cpu', timestamp: Date.now(), value: 1, labels: {} }]);
    await own.db.transaction().execute(async lock => {
      // Keep VACUUM out of this exact page-count test while allowing DELETE
      // from other connections. Release only the row lock for the final pass.
      await sql`LOCK TABLE metrics_samples IN SHARE UPDATE EXCLUSIVE MODE`.execute(lock);
      await sql`SAVEPOINT hold_expired_row`.execute(lock);
      await sql`SELECT id FROM metrics_samples WHERE id = '1' FOR UPDATE`.execute(lock);
      await service.cleanup();
      expect(service.getStorageStatus().lastCleanup?.deferred).toBeUndefined();
      expect(service.getStorageStatus()).toMatchObject({ lastCleanup: { removed: 32_000, batches: 32, more: true } });
      expect(await count('metrics_samples')).toBe(3);
      await service.cleanup();
      expect(service.getStorageStatus()).toMatchObject({ lastCleanup: { removed: 1, more: true } });
      expect(await count('metrics_samples')).toBe(2);
      await sql`ROLLBACK TO SAVEPOINT hold_expired_row`.execute(lock);
      await service.cleanup();
      expect(service.getStorageStatus()).toMatchObject({ lastCleanup: { removed: 1, more: false } });
      expect((await sql`SELECT id FROM metrics_samples`.execute(own.db)).rows).toEqual([{ id: 'recent' }]);
    });
  });

  it('bounds retention lock waits and preserves history when cleanup fails', async () => {
    await pauseMetricsAutovacuum();
    const storage = new PostgresMetricsStorage(own.db, { statementTimeoutMs: 100 });
    const service = new MetricsService({ appName: 'test', collection: { enabled: false } }, storage);
    await storage.write([{ id: 'expired-locked', name: 'cpu', timestamp: 1, value: 1, labels: {} }]);
    await own.db.transaction().execute(async lock => {
      await sql`LOCK TABLE metrics_samples IN ACCESS EXCLUSIVE MODE`.execute(lock);
      await expect(service.cleanup()).rejects.toMatchObject({ code: '57014' });
      expect(service.getStorageStatus().cleanupError).toContain('statement timeout');
    });
    expect(await count('metrics_samples')).toBe(1);
    await service.cleanup();
    expect(service.getStorageStatus().cleanupError).toBeNull();
    expect(await count('metrics_samples')).toBe(0);
  });
});
