/**
 * 76 659 warnings about one outage, and not one of them said what it was.
 *
 *     this.logger.warn(
 *       { nodeId, entryId: entry.id, category: entry.category,
 *         error: (err as Error).message },
 *       'Failed to ingest sync entry — left unacknowledged for retry');
 *
 * One line per ENTRY, and `.message` is the empty string for the commonest
 * failure there is: the database is unreachable, which arrives as an
 * `AggregateError` whose reasons live in `.errors` and whose own message is
 * `''`.
 *
 * Measured in `~/.omnitron/logs/omnitron.log`: 76 659 records, 98% of
 * everything the daemon logged at warn level or above, all inside one hour on
 * 2026-09-21 (15:00–15:37). Categories: metrics 38 606, logs 38 053. Entry
 * ids from 5574285 to 5575284 — exactly 1000 distinct entries, offered about
 * 77 times each, with `error: ""` in every single record and 94 companion
 * lines saying the batch was partially ingested.
 *
 * The cause was in the NEXT FILE, in three lines, at the same time:
 *
 *     15:14:42  Failed to provision omnitron-pg — Command failed: docker
 *               network create omnitron_default. Cannot connect to the Docker
 *               daemon at unix:///Users/…/.orbstack/run/docker.sock
 *     15:16:45  Failed to provision stack infrastructure (sample/dev) ×2 —
 *               Docker is not available
 *
 * OrbStack was down, so the master's own database never came up, so the
 * transaction behind every entry failed. Three lines name it; 76 659 do not.
 *
 * Report the reason once for an unavailable page. Only a deterministic
 * rejection during a payload write permits isolation and a discard receipt.
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { Kysely, SqliteDialect } from 'kysely';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { MetricsRegistry, PostgresMetricsStorage, SQLiteMetricsStorage } from '@omnitron-dev/titan-metrics';

import type { OmnitronDatabase } from '../../src/database/schema.js';
import { SyncService, type SyncBatch } from '../../src/services/sync.service.js';
import { metricReceiptHash, replicatedMetric } from '../../src/services/replication-reconciliation.js';

/** A connection attempt may report only the errors inside AggregateError. */
const unreachableDatabase = () => new AggregateError([
  new Error('connect ECONNREFUSED ::1:5433'), new Error('connect ECONNREFUSED 127.0.0.1:5433'),
], '');

function makeBatch(count: number): SyncBatch {
  const entries: SyncBatch['entries'] = Array.from({ length: count }, (_, i) => ({
    id: String(i + 1), category: 'logs', payload: { message: String(i) }, createdAt: '2026-09-21T15:00:00Z',
  }));
  return { nodeId: 'edge-1', batchId: 'page-1', entries,
    checksum: createHash('sha256').update(JSON.stringify(entries)).digest('hex') };
}

function receiver(queries?: { sql: string; parameters: readonly unknown[] }[]) {
  const database = new Database(':memory:');
  database.exec(`
    CREATE TABLE sync_ingested (nodeId TEXT, entryId TEXT, outcome TEXT, PRIMARY KEY(nodeId, entryId));
    CREATE TABLE logs (timestamp TEXT, nodeId TEXT, app TEXT, level TEXT, message TEXT,
      labels TEXT, traceId TEXT, spanId TEXT, metadata TEXT);
  `);
  const db = new Kysely<OmnitronDatabase>({ dialect: new SqliteDialect({ database }),
    log: event => { queries?.push(event.query); } });
  const logger = { ...createNullLogger(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const service = new SyncService(db, logger, 'master-1', 'master');
  return { database, db, logger, service };
}

function metricPage(count: number, mixed = false): SyncBatch {
  const batch = makeBatch(count);
  for (const [i, entry] of batch.entries.entries()) {
    if (mixed) entry.id = `mixed-${entry.id}`;
    if (mixed && i === 0) continue;
    entry.category = 'metrics';
    entry.payload = { name: 'cpu', value: i, labels: { app: 'api' } };
  }
  batch.checksum = createHash('sha256').update(JSON.stringify(batch.entries)).digest('hex');
  return batch;
}

// Run real payload and ledger writes on the same in-memory connection. Only
// the PostgreSQL transaction wrapper and elapsed times are simulated.
async function metricReceiver() {
  const fixture = receiver();
  const { db, service } = fixture;
  const sqlite = new SQLiteMetricsStorage(db);
  await sqlite.initialize();
  const storage = new PostgresMetricsStorage(db);
  const beforeCommit = vi.fn(async () => {});
  const afterCommit = vi.fn(async () => {});
  const record = vi.fn();
  let now = 100;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const transaction = vi.spyOn(storage, 'withReceiptTransaction').mockImplementation(async (connection, operation) => {
    now += 17_000; // waiting for the pool
    await connection.transaction().execute(async trx => {
      await operation(trx);
      await beforeCommit();
      now += 5_000;
    });
    now += 200; // waiting for the commit reply
    await afterCommit();
  });
  const write = vi.spyOn(storage, 'writeInTransaction').mockImplementation(async (trx, samples, sender) => {
    await sqlite.writeInTransaction(trx, samples, sender);
    now += 450;
  });
  service.setMetricsStorage(storage);
  service.setMetricsRegistry({ record });
  return { ...fixture, transaction, write, record, beforeCommit, afterCommit };
}

describe('metric transaction timing', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('applies raw observations to their defined families and binds authenticated node labels', async () => {
    const { db, service } = await metricReceiver();
    try {
      const registry = new MetricsRegistry([1, 5]);
      registry.define({ name: 'duration', type: 'histogram', help: 'Seconds' });
      registry.define({ name: 'calls', type: 'counter', help: 'Calls' });
      service.setMetricsRegistry(registry);
      const observations = [['duration', 2], ['duration', 4], ['calls', 2], ['calls', 3], ['cpu_percent', 42]] as const;
      const entries: SyncBatch['entries'] = observations.map(([name, value], index) => ({
        id: String(index), category: 'metrics', createdAt: '2026-09-14T00:00:00Z',
        payload: { name, value, app: 'payments', labels: { node: 'spoofed', region: 'eu' } },
      }));
      const batch = { nodeId: 'edge-7', batchId: 'observations', entries,
        checksum: createHash('sha256').update(JSON.stringify(entries)).digest('hex') };
      const ids = entries.map(entry => entry.id);
      expect(await service.receiveBatch(batch)).toMatchObject({ committedIds: ids, failedIds: [] });
      // A successful replay must not increment counters or histograms a second time.
      expect(await service.receiveBatch(batch)).toMatchObject({ duplicateIds: ids, failedIds: [] });
      const labels = 'app="payments",node="edge-7",region="eu"';
      const scrape = registry.toPrometheusText();
      expect(scrape).toContain(`duration_bucket{${labels},le="1"} 0`);
      expect(scrape).toContain(`duration_bucket{${labels},le="5"} 2`);
      expect(scrape).toContain(`duration_sum{${labels}} 6`);
      expect(scrape).toContain(`duration_count{${labels}} 2`);
      expect(scrape).toContain(`calls{${labels}} 5`);
      expect(scrape).toContain(`cpu_percent{${labels}} 42`);
      expect(scrape).not.toContain('spoofed');
    } finally { await db.destroy(); }
  });

  it('commits a full source budget with its authenticated node once, without reopening old refusals', async () => {
    const { db, database, service, record, write } = await metricReceiver();
    try {
      const page = metricPage(3);
      const tags = Object.fromEntries(Array.from({ length: 61 }, (_, i) => ['k' + i, 'v']));
      const base = { ...tags, app: 'api', a: 'я'.repeat(2048), z: '' };
      const labels = { ...base, z: 'z'.repeat(8192 - Buffer.byteLength(JSON.stringify(base))) };
      expect(Object.keys(labels)).toHaveLength(64);
      expect(Buffer.byteLength(JSON.stringify(labels))).toBe(8192);
      page.entries[0]!.payload['labels'] = labels;
      page.entries[2]!.payload['labels'] = labels;
      page.checksum = createHash('sha256').update(JSON.stringify(page.entries)).digest('hex');
      database.prepare("INSERT INTO sync_ingested VALUES (?, '3', 'discarded')").run(page.nodeId);
      expect(await service.receiveBatch(page)).toMatchObject({ committedIds: ['1', '2'], discardedIds: ['3'], failedIds: [] });
      expect(await service.receiveBatch(page)).toMatchObject({ duplicateIds: ['1', '2'], discardedIds: ['3'], failedIds: [] });
      expect(write).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledTimes(2);
      expect(labels).not.toHaveProperty('node');
      const sample = replicatedMetric(page.nodeId, page.entries[0]!);
      const full: Record<string, string> = { ...labels, node: page.nodeId };
      const canonical = Object.fromEntries(Object.keys(full).sort().map(key => [key, full[key]]));
      expect(sample.labels).toEqual(full);
      expect(database.prepare('SELECT labels,series FROM metrics_samples WHERE id=?').get(sample.id)).toEqual({
        labels: JSON.stringify(canonical), series: createHash('sha256').update(JSON.stringify(canonical)).digest('hex'),
      });
      expect(metricReceiptHash('epoch', sample)).toBe(createHash('sha256')
        .update(JSON.stringify(['epoch', sample.id, sample.name, sample.value, sample.timestamp, canonical])).digest('hex'));
    } finally { await db.destroy(); }
  });

  it('keeps prior metric proof bytes when the source and receiver disagree on the node', () => {
    const entry = metricPage(1).entries[0]!;
    entry.payload['labels'] = { z: 'eu', '10': 'ten', '2': 'two', node: 'untrusted', app: 'api' };
    const sample = replicatedMetric('edge-7', entry);
    const id = 'replicated:' + createHash('sha256').update(JSON.stringify(['edge-7', '1'])).digest('hex');
    const canonical = { '2': 'two', '10': 'ten', app: 'api', node: 'edge-7', z: 'eu' };
    expect(metricReceiptHash('epoch', sample)).toBe(createHash('sha256')
      .update(JSON.stringify(['epoch', id, 'cpu', 0, Date.parse(entry.createdAt), canonical])).digest('hex'));
  });

  it('rejects oversized source labels even if overwriting their node would make them fit', async () => {
    const { db, service } = await metricReceiver();
    try {
      const page = metricPage(2);
      const labels = { app: 'api', node: 'n'.repeat(4096), a: 'a'.repeat(4096) };
      page.entries[0]!.payload['labels'] = labels;
      page.checksum = createHash('sha256').update(JSON.stringify(page.entries)).digest('hex');
      expect(await service.receiveBatch(page)).toMatchObject({ committedIds: ['2'], discardedIds: ['1'], failedIds: [] });
    } finally { await db.destroy(); }
  });

  it('waits for the commit reply and excludes pool acquisition from a fresh page', async () => {
    const { db, database, service, beforeCommit, record } = await metricReceiver();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    beforeCommit.mockImplementationOnce(async () => { entered(); await gate; });
    try {
      const pending = service.receiveBatch(metricPage(2));
      await expect(Promise.race([waiting.then(() => 'waiting'), pending.then(() => 'ack')])).resolves.toBe('waiting');
      expect(database.inTransaction).toBe(true);
      expect(record).not.toHaveBeenCalled();
      release();
      expect(await pending).toMatchObject({
        committedIds: ['1', '2'], metricTransaction: { statementsMs: 450, finishMs: 5_200 },
      });
      expect(record).toHaveBeenCalledTimes(2);
      expect(database.inTransaction).toBe(false);
    } finally { release(); await db.destroy(); }
  });

  it.each(['commit', 'rollback'])('keeps live metrics consistent with staged writes on %s', async outcome => {
    const { db, database, service, beforeCommit } = await metricReceiver();
    try {
      const registry = new MetricsRegistry();
      service.setMetricsRegistry(registry);
      const page = metricPage(1);
      beforeCommit.mockImplementationOnce(async () => {
        // Both writes have run. Change the caller's payload while the transaction is still open.
        page.entries[0]!.payload['value'] = 999;
        page.entries[0]!.payload['labels'] = { app: 'changed' };
        if (outcome === 'rollback') throw new Error('abort before commit');
      });
      const result = await service.receiveBatch(page);
      expect(beforeCommit).toHaveBeenCalledTimes(1);
      const rows = database.prepare('SELECT app, value FROM metrics_samples').all();
      const receipts = database.prepare('SELECT entryId, outcome FROM sync_ingested').all();
      if (outcome === 'rollback') {
        expect(result).toMatchObject({ committedIds: [], failedIds: ['1'] });
        expect(rows).toEqual([]);
        expect(receipts).toEqual([]);
        expect(registry.snapshot()).toEqual([]);
      } else {
        expect(result).toMatchObject({ committedIds: ['1'], failedIds: [] });
        expect(rows).toEqual([{ app: 'api', value: 0 }]);
        expect(receipts).toEqual([{ entryId: '1', outcome: 'committed' }]);
        expect(registry.snapshot()).toEqual([
          expect.objectContaining({ name: 'cpu', value: 0, labels: { app: 'api', node: 'edge-1' } }),
        ]);
      }
    } finally { await db.destroy(); }
  });

  it('omits timing on a mixed page, a partial replay and a complete replay', async () => {
    const { db, service } = await metricReceiver();
    try {
      const mixed = await service.receiveBatch(metricPage(2, true));
      expect(mixed.committedIds).toEqual(['mixed-1', 'mixed-2']);
      expect(mixed).not.toHaveProperty('metricTransaction');
      expect(await service.receiveBatch(metricPage(2))).toMatchObject({ committedIds: ['1', '2'] });
      const partial = await service.receiveBatch(metricPage(3));
      expect(partial).toMatchObject({ acceptedIds: ['3'], duplicateIds: ['1', '2'] });
      expect(partial).not.toHaveProperty('metricTransaction');
      const replay = await service.receiveBatch(metricPage(3));
      expect(replay.duplicateIds).toEqual(['1', '2', '3']);
      expect(replay).not.toHaveProperty('metricTransaction');
    } finally { await db.destroy(); }
  });

  it('does not combine timings of isolated subpages even if every row ultimately commits', async () => {
    const { db, service, transaction, write } = await metricReceiver();
    try {
      write.mockRejectedValueOnce(Object.assign(Error('payload refusal'), { code: '22023' }));
      const result = await service.receiveBatch(metricPage(2));
      expect(transaction).toHaveBeenCalledTimes(3);
      expect(result).toMatchObject({ committedIds: ['1', '2'], failedIds: [], discardedIds: [] });
      expect(result).not.toHaveProperty('metricTransaction');
    } finally { await db.destroy(); }
  });

  it.each(['cancel', 'commit', 'lost reply'])('never publishes an early receipt or timing on %s', async failure => {
    const { db, database, service, write, afterCommit, record, transaction } = await metricReceiver();
    try {
      if (failure === 'cancel') write.mockRejectedValueOnce(Object.assign(Error('cancelled'), { code: '57014' }));
      if (failure === 'commit') {
        database.exec(`CREATE TABLE parent (id INTEGER PRIMARY KEY);
          CREATE TABLE deferred_check (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
          CREATE TRIGGER reject_commit AFTER INSERT ON metrics_samples BEGIN INSERT INTO deferred_check VALUES (1); END;`);
      }
      if (failure === 'lost reply') afterCommit.mockRejectedValueOnce(Error('commit reply lost'));
      const page = metricPage(2);
      const result = await service.receiveBatch(page);
      expect(result).toMatchObject({ committedIds: [], acceptedIds: [], failedIds: ['1', '2'], discardedIds: [] });
      expect(result).not.toHaveProperty('metricTransaction');
      if (failure === 'cancel') expect(result.cancelled).toBe(true);
      expect(record).not.toHaveBeenCalled();
      expect(transaction).toHaveBeenCalledTimes(1);
      const kept = failure === 'lost reply' ? 2 : 0;
      expect(database.prepare('SELECT count(*) FROM metrics_samples').pluck().get()).toBe(kept);
      expect(database.prepare('SELECT count(*) FROM sync_ingested').pluck().get()).toBe(kept);
      if (kept) {
        const replay = await service.receiveBatch(page);
        expect(replay).toMatchObject({ committedIds: ['1', '2'], duplicateIds: ['1', '2'] });
        expect(replay).not.toHaveProperty('metricTransaction');
      }
    } finally { await db.destroy(); }
  });
});

describe('sync ingestion failures', () => {
  it('uses committed insert results for fresh IDs and looks up only the conflicts', async () => {
    const queries: { sql: string; parameters: readonly unknown[] }[] = [];
    const { database, db, service } = receiver(queries);
    const reads = () => queries.filter(q => /^select .*from "sync_ingested"/i.test(q.sql));
    try {
      const page = makeBatch(1_000);
      expect((await service.receiveBatch(page)).committedIds).toHaveLength(1_000);
      expect(reads()).toHaveLength(0);
      database.exec(`INSERT INTO sync_ingested VALUES ('edge-1','1001','discarded'), ('another','1001','committed')`);
      const more = makeBatch(1_003);
      more.entries = more.entries.slice(999);
      more.checksum = createHash('sha256').update(JSON.stringify(more.entries)).digest('hex');
      const result = await service.receiveBatch(more);
      expect(result.acceptedIds).toEqual(['1002', '1003']);
      expect(result.duplicateIds).toEqual(['1000']);
      expect(result.discardedIds).toEqual(['1001']);
      expect(result.committedIds).toEqual(['1000', '1002', '1003']);
      expect(reads().map(q => q.parameters)).toEqual([['edge-1', '1000', '1001']]);
      expect(database.prepare('SELECT count(*) FROM logs').pluck().get()).toBe(1_002);
    } finally { await db.destroy(); }
  });

  it('keeps a page pending when a conflict no longer has a receipt', async () => {
    const { database, db, service } = receiver();
    try {
      const batch = makeBatch(1);
      await service.receiveBatch(batch);
      database.exec(`CREATE TRIGGER disappear BEFORE INSERT ON sync_ingested BEGIN
        DELETE FROM sync_ingested WHERE nodeId = NEW.nodeId AND entryId = NEW.entryId;
        SELECT RAISE(IGNORE);
      END`);
      await expect(service.receiveBatch(batch)).rejects.toThrow('receipt missing');
    } finally { await db.destroy(); }
  });

  it('leaves a full page pending after one failed connection, then commits each ID once on retry', async () => {
    const { database, db, logger, service } = receiver();
    try {
      const batch = makeBatch(1_000);
      const ids = batch.entries.map(entry => entry.id);
      const first = db.transaction();
      vi.spyOn(first, 'execute').mockRejectedValueOnce(unreachableDatabase());
      const transactions = vi.spyOn(db, 'transaction').mockReturnValueOnce(first);
      const refused = await service.receiveBatch(batch);
      expect(transactions).toHaveBeenCalledTimes(1);
      expect(refused).toMatchObject({ failedIds: ids, acceptedIds: [], committedIds: [], discardedIds: [], duplicateIds: [] });
      expect(database.prepare('SELECT count(*) FROM sync_ingested').pluck().get()).toBe(0);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({
        failed: 1_000, total: 1_000, causes: [expect.stringMatching(/ECONNREFUSED.*×1000/)],
      }), expect.stringMatching(/partially ingested/i));
      expect(logger.debug).not.toHaveBeenCalled();
      expect((await service.receiveBatch(batch)).acceptedIds).toEqual(ids);
      const repeated = await service.receiveBatch(batch);
      expect(repeated.duplicateIds).toEqual(ids);
      expect(new Set(repeated.committedIds)).toEqual(new Set(ids));
      expect(database.prepare('SELECT count(*) FROM logs').pluck().get()).toBe(ids.length);
      expect(logger.warn).toHaveBeenCalledTimes(1);
    } finally {
      await db.destroy();
    }
  });

  it('rolls back the whole page on SQL cancellation without issuing one transaction per entry', async () => {
    const { db, database, service } = receiver();
    try {
      const batch = makeBatch(1_000);
      const ids = batch.entries.map(entry => entry.id);
      database.function('cancel_statement', () => {
        throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      });
      database.exec(`CREATE TRIGGER cancel_page BEFORE INSERT ON logs WHEN NEW.message = '51'
        BEGIN SELECT cancel_statement(); END`);
      const transactions = vi.spyOn(db, 'transaction');
      const refused = await service.receiveBatch(batch);
      expect(transactions).toHaveBeenCalledTimes(1);
      expect(refused).toMatchObject({ failedIds: ids, acceptedIds: [], committedIds: [], discardedIds: [], duplicateIds: [] });
      expect(database.prepare('SELECT count(*) FROM logs').pluck().get()).toBe(0);
      expect(database.prepare('SELECT count(*) FROM sync_ingested').pluck().get()).toBe(0);

      database.exec('DROP TRIGGER cancel_page');
      const replay = await service.receiveBatch(batch);
      expect(new Set(replay.committedIds)).toEqual(new Set(ids));
      expect(database.prepare('SELECT count(*) FROM logs').pluck().get()).toBe(ids.length);
    } finally {
      await db.destroy();
    }
  });

  it.each([
    { size: 4, fault: unreachableDatabase() },
    { size: 4, fault: Object.assign(Error('deadlock'), { code: '40P01' }) },
    { size: 4_000, fault: Object.assign(Error('database unavailable'), { code: '08006' }) },
    { size: 4_000, fault: Object.assign(Error('disk full'), { code: '53100' }) },
    { size: 4, fault: Error('unexpected error: invalid input syntax from a distant service') },
  ])('stops after a transient or unidentified write failure on $size rows %#', async ({ size, fault }) => {
    const { db, database, logger, service } = receiver();
    try {
      database.function('defer_row', () => { throw fault; });
      database.exec(`CREATE TRIGGER refuse BEFORE INSERT ON logs WHEN NEW.message = '1'
        BEGIN SELECT defer_row(); END`);
      const batch = makeBatch(size);
      const ids = batch.entries.map(entry => entry.id);
      const transactions = vi.spyOn(db, 'transaction');
      const answer = await service.receiveBatch(batch);
      expect(transactions).toHaveBeenCalledTimes(1);
      expect(answer).toMatchObject({ failedIds: ids, committedIds: [], discardedIds: [], acceptedIds: [], duplicateIds: [] });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({
        failed: size, causes: [expect.stringContaining('×' + size)],
      }), expect.any(String));
      expect(logger.error).not.toHaveBeenCalled();
      expect(database.prepare('SELECT count(*) FROM sync_ingested').pluck().get()).toBe(0);
      expect(database.prepare('SELECT count(*) FROM logs').pluck().get()).toBe(0);
      database.exec('DROP TRIGGER refuse');
      expect((await service.receiveBatch(batch)).acceptedIds).toEqual(ids);
    } finally { await db.destroy(); }
  });

  it('isolates deterministic payload failures and retains both rejections on replay', async () => {
    const { db, database, logger, service } = receiver();
    try {
      database.function('bad_row', () => { throw Object.assign(Error('invalid row'), { code: '22023' }); });
      database.exec(`CREATE TRIGGER refuse BEFORE INSERT ON logs WHEN NEW.message IN ('1', '3')
        BEGIN SELECT bad_row(); END`);
      const batch = makeBatch(4);
      expect(await service.receiveBatch(batch)).toMatchObject({
        acceptedIds: ['1', '3'], failedIds: [], discardedIds: ['2', '4'], committedIds: ['1', '3'],
      });
      expect(logger.error).toHaveBeenCalledTimes(2);
      expect(logger.warn).not.toHaveBeenCalled();
      database.exec('DROP TRIGGER refuse');
      expect(await service.receiveBatch(batch)).toMatchObject({
        acceptedIds: [], duplicateIds: ['1', '3'], discardedIds: ['2', '4'], committedIds: ['1', '3'],
      });
      expect(database.prepare('SELECT count(*) FROM logs').pluck().get()).toBe(2);
    } finally { await db.destroy(); }
  });

  it('isolates one malformed row in a full page without writing every neighbour separately', async () => {
    const { db, database, service } = receiver();
    try {
      database.exec(`CREATE TRIGGER reject_row BEFORE INSERT ON logs WHEN NEW.message = '1999'
        BEGIN SELECT RAISE(ABORT, 'malformed entry'); END`);
      const transactions = vi.spyOn(db, 'transaction');
      const answer = await service.receiveBatch(makeBatch(4_000));
      expect(answer.discardedIds).toEqual(['2000']);
      expect(answer.committedIds).toHaveLength(3_999);
      expect(transactions.mock.calls.length).toBeLessThanOrEqual(1 + 2 * Math.ceil(Math.log2(4_000)));
      expect(database.prepare('SELECT count(*) FROM logs').pluck().get()).toBe(3_999);
    } finally { await db.destroy(); }
  });

  it('does not split or acknowledge after the commit reply is lost, even if the error resembles a row refusal', async () => {
    const { db, database, service } = receiver();
    try {
      const batch = makeBatch(4), ids = batch.entries.map(entry => entry.id);
      const tx = db.transaction(), execute = tx.execute.bind(tx);
      vi.spyOn(tx, 'execute').mockImplementationOnce(async callback => {
        await execute(callback);
        throw Object.assign(Error('commit result unavailable'), { code: '23514' });
      });
      const transactions = vi.spyOn(db, 'transaction').mockReturnValueOnce(tx);
      expect(await service.receiveBatch(batch)).toMatchObject({
        failedIds: ids, acceptedIds: [], duplicateIds: [], discardedIds: [], committedIds: [],
      });
      expect(transactions).toHaveBeenCalledTimes(1);
      expect(database.prepare('SELECT count(*) FROM logs').pluck().get()).toBe(ids.length);
      expect(await service.receiveBatch(batch)).toMatchObject({ acceptedIds: [], duplicateIds: ids, committedIds: ids });
      expect(database.prepare('SELECT count(*) FROM logs').pluck().get()).toBe(ids.length);
    } finally { await db.destroy(); }
  });

  it('stops isolation on a transient failure and replays already committed subpages by ID', async () => {
    const { db, database, service } = receiver();
    try {
      database.function('fail_row', (message: unknown) => {
        throw Object.assign(Error('refused row'), { code: message === '2' ? '22023' : '40001' });
      });
      database.exec(`CREATE TRIGGER refuse BEFORE INSERT ON logs WHEN NEW.message IN ('2', '3')
        BEGIN SELECT fail_row(NEW.message); END`);
      const batch = makeBatch(4);
      expect(await service.receiveBatch(batch)).toMatchObject({
        failedIds: ['1', '2', '3', '4'], acceptedIds: [], duplicateIds: [], discardedIds: [], committedIds: [],
      });
      expect(database.prepare('SELECT count(*) FROM logs').pluck().get()).toBe(2);
      database.exec('DROP TRIGGER refuse');
      expect(await service.receiveBatch(batch)).toMatchObject({
        acceptedIds: ['4'], duplicateIds: ['1', '2'], discardedIds: ['3'], committedIds: ['1', '2', '4'],
      });
      expect(database.prepare('SELECT count(*) FROM logs').pluck().get()).toBe(3);
    } finally { await db.destroy(); }
  });

  it('records every ID of a clean batch without warnings', async () => {
    const { db, logger, service } = receiver();
    try {
      const batch = makeBatch(4);
      const answer = await service.receiveBatch(batch);
      expect(logger.warn).not.toHaveBeenCalled();
      expect(answer.committedIds).toEqual(batch.entries.map(entry => entry.id));
    } finally {
      await db.destroy();
    }
  });
});
