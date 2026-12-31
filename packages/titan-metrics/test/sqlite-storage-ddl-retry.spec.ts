import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { Kysely, SqliteDialect } from 'kysely';
import { MetricsService } from '../src/metrics.service.js';
import { prepareMetricSample, SQLiteMetricsStorage, type MetricsDatabase } from '../src/sql-storage.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });
const sample = { id: 'sample-1', name: 'cpu', value: 1, timestamp: Date.now(), labels: { app: 'api' } };
function connection() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'titan-metrics-'));
  cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  const raw = new Database(path.join(directory, 'metrics.sqlite'));
  raw.pragma('journal_mode=WAL'); raw.pragma('synchronous=FULL');
  const db = new Kysely<MetricsDatabase>({ dialect: new SqliteDialect({ database: raw }) });
  cleanup.push(() => db.destroy());
  return { db, raw };
}

describe('SQLite persistence refuses incomplete setup', () => {
  it('rejects the failed DDL, retries setup, and returns only after the row is queryable', async () => {
    const { db, raw } = connection();
    const storage = new SQLiteMetricsStorage(db);
    raw.pragma('query_only=ON');
    await expect(storage.write([sample])).rejects.toThrow(/readonly/i);
    raw.pragma('query_only=OFF');
    await storage.write([sample]);
    expect(storage.capabilities.durability).toBe('persistent');
    expect(await new SQLiteMetricsStorage(db).query({ names: ['cpu'] })).toMatchObject([{ points: [{ value: 1 }] }]);
    await storage.write([sample]);
    expect(raw.prepare('SELECT count(*) AS n FROM metrics_samples').get()).toEqual({ n: 1 });
    await expect(storage.write([{ ...sample, value: 2 }])).rejects.toThrow('identity conflicts');
  });

  it('refuses relaxed disk durability, including a later connection reconfiguration', async () => {
    const { db, raw } = connection();
    const storage = new SQLiteMetricsStorage(db);
    raw.pragma('synchronous=NORMAL');
    await expect(storage.write([sample])).rejects.toThrow('synchronous=FULL');
    raw.pragma('synchronous=FULL');
    await storage.write([sample]);
    raw.pragma('synchronous=OFF');
    await expect(storage.write([{ ...sample, id: 'sample-2' }])).rejects.toThrow('synchronous=FULL');
  });

  it.each(['OFF', 'MEMORY'])('refuses %s journaling before setup and after a committed write', async mode => {
    const { db, raw } = connection();
    // The driver's defensive default refuses OFF; exercise callers that relax it.
    raw.unsafeMode(true);
    const storage = new SQLiteMetricsStorage(db);
    raw.pragma(`journal_mode=${mode}`);
    expect(raw.pragma('journal_mode', { simple: true })).toBe(mode.toLowerCase());
    await expect(storage.write([sample])).rejects.toThrow('OFF/MEMORY');
    raw.pragma('journal_mode=WAL');
    await storage.write([sample]);
    raw.pragma(`journal_mode=${mode}`);
    await expect(storage.write([{ ...sample, id: 'sample-2' }])).rejects.toThrow('OFF/MEMORY');
    expect(raw.prepare('SELECT count(*) AS n FROM metrics_samples').get()).toEqual({ n: 1 });
  });

  it.each(['DELETE', 'TRUNCATE', 'PERSIST'])('requires EXTRA for the %s rollback journal', async mode => {
    const { db, raw } = connection();
    raw.pragma(`journal_mode=${mode}`);
    const storage = new SQLiteMetricsStorage(db);
    await expect(storage.write([sample])).rejects.toThrow('synchronous=EXTRA');
    raw.pragma('synchronous=EXTRA');
    await storage.write([sample]);
    expect(storage.capabilities.durability).toBe('persistent');
    raw.pragma('synchronous=FULL');
    await expect(storage.write([{ ...sample, id: 'sample-2' }])).rejects.toThrow('synchronous=EXTRA');
    expect(raw.prepare('SELECT count(*) AS n FROM metrics_samples').get()).toEqual({ n: 1 });
  });
});

it('rejects oversized scoped labels before they can block later samples or change replay identity', async () => {
  const db = new Kysely<MetricsDatabase>({ dialect: new SqliteDialect({ database: new Database(':memory:') }) });
  cleanup.push(() => db.destroy());
  const storage = new SQLiteMetricsStorage(db);
  const errors: Error[] = [];
  const service = new MetricsService({ appName: 'test', collection: { enabled: false }, onError: error => errors.push(error) }, storage);
  const tags = Object.fromEntries(Array.from({ length: 63 }, (_, i) => ['k' + i, 'v']));
  const full = { ...sample, id: 'full', labels: { ...tags, app: 'api' } };
  const extra = { ...sample, id: 'extra', labels: { ...tags, extra: 'value' } };
  const a = 'я'.repeat(2048);
  const z = 'z'.repeat(8192 - Buffer.byteLength(JSON.stringify({ a, app: '__daemon__', z: '' })));
  const exact = { ...sample, id: 'exact', labels: { z, a } };
  const over = { ...sample, id: 'over', labels: { z: z + 'z', a, app: '' } };
  const labels = JSON.stringify({ a, app: '__daemon__', z });
  expect(Buffer.byteLength(labels)).toBe(8192);
  expect(Buffer.byteLength(JSON.stringify(over.labels))).toBeLessThan(8192);
  expect(prepareMetricSample(prepareMetricSample(exact))).toEqual({ ...exact, labels: JSON.parse(labels) });

  expect(prepareMetricSample({ ...sample, labels: tags }).labels).toEqual({ ...tags, app: '__daemon__' });
  expect(prepareMetricSample({ ...sample, labels: { ...tags, app: '' } }).labels).toEqual({ ...tags, app: '__daemon__' });
  service.recordBatch([extra, full, over, exact]);
  expect(service.getStorageStatus()).toMatchObject({ pendingSamples: 2, droppedSamples: 2 });
  await service.flush();
  expect(errors).toHaveLength(2);
  expect(service.getStorageStatus()).toMatchObject({ pendingSamples: 0, droppedSamples: 2, writtenSamples: 2, failedWrites: 0 });
  service.record(sample);
  await service.flush();
  expect(service.getStorageStatus()).toMatchObject({ pendingSamples: 0, writtenSamples: 3 });
  expect(exact.labels).not.toHaveProperty('app');
  expect(over.labels.app).toBe('');

  await expect(storage.write([extra])).rejects.toThrow('64 label keys');
  await expect(db.transaction().execute(trx => storage.writeInTransaction(trx, [over]))).rejects.toThrow('8192 UTF-8 bytes');
  expect(() => prepareMetricSample({ ...sample, labels: { ...tags, app: 'api', extra: 'я' } })).toThrow('64 label keys');
  expect(() => prepareMetricSample({ ...sample, labels: { app: false as never } })).toThrow('string labels');
  await db.transaction().execute(trx => storage.writeInTransaction(trx, [{ ...exact, labels: { a, z } }]));
  const rows = await db.selectFrom('metrics_samples').selectAll().execute();
  expect(rows).toHaveLength(3);
  expect(JSON.parse(rows.find(row => row.id === full.id)!.labels)).toEqual(full.labels);
  expect(rows.find(row => row.id === exact.id)).toMatchObject({
    app: '__daemon__', labels, series: createHash('sha256').update(labels).digest('hex'),
  });
});

it('limits the extra label to the authenticated transaction sender and keeps source limits intact', async () => {
  const db = new Kysely<MetricsDatabase>({ dialect: new SqliteDialect({ database: new Database(':memory:') }) });
  cleanup.push(() => db.destroy());
  const storage = new SQLiteMetricsStorage(db);
  await storage.initialize();
  const tags = Object.fromEntries(Array.from({ length: 63 }, (_, i) => ['k' + i, 'v']));
  const labels = { ...tags, app: 'api', node: 'edge' };
  const point = { ...sample, labels };
  const write = (input: Record<string, string>, sender?: string) => db.transaction().execute(
    trx => storage.writeInTransaction(trx, [{ ...sample, labels: input }], sender));
  expect(() => prepareMetricSample(point)).toThrow('Invalid metric sample');
  await expect(storage.write([point])).rejects.toThrow('Invalid metric sample');
  await expect(write(labels)).rejects.toThrow('Invalid metric sample');
  await expect(write(labels, 'other')).rejects.toThrow('Invalid metric sample');
  const longNode = 'n'.repeat(129);
  await expect(write({ ...labels, node: longNode }, longNode)).rejects.toThrow('Invalid metric sample');
  await expect(write({ ...labels, extra: 'x' }, 'edge')).rejects.toThrow('Invalid metric sample');
  await expect(write({ app: 'api', node: 'edge', a: 'x'.repeat(4096), b: 'y'.repeat(4096) }, 'edge'))
    .rejects.toThrow('Invalid metric sample');
  await write(labels, 'edge');
  await write(labels, 'edge');
  const rows = await db.selectFrom('metrics_samples').selectAll().execute();
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0]!.labels)).toEqual(labels);
});
