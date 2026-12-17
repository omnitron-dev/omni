import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Kysely, SqliteDialect } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MetricsService } from '../src/metrics.service.js';
import { SQLiteMetricsStorage, type MetricsDatabase } from '../src/sql-storage.js';
import type { IMetricsStorage } from '../src/types.js';

describe('SQLite retention alongside the writer', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('commits a bounded oldest page and admits writes between pages with the outbox intact', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'retention-'));
    const sqlite = new Database(join(dir, 'worker.db'));
    sqlite.pragma('journal_mode=WAL');
    sqlite.pragma('synchronous=FULL');
    const statements: string[] = [];
    const db = new Kysely<MetricsDatabase>({
      dialect: new SqliteDialect({ database: sqlite }),
      log(event) { statements.push(event.query.sql); },
    });
    try {
      sqlite.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY)');
      const { sql } = await import('kysely');
      const storage = new SQLiteMetricsStorage(db, {
        afterWrite: async (trx, samples) => {
          await sql`INSERT INTO outbox (id) VALUES ${sql.join(samples.map(s => sql`(${s.id})`))}`.execute(trx);
        },
      });
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const point = (id: string, timestamp: number) => ({ id, name: 'cpu', value: 1, timestamp, labels: { app: 'api' } });
      const total = 1024;
      const maxAge = 60_000;
      const boundary = now - maxAge;
      for (let start = 0; start < total; start += 128) {
        await storage.write(Array.from({ length: 128 }, (_, i) => point(String(total - start - i), boundary - 1 - ((start + i) % 8))));
      }
      await storage.write([point('keep', boundary)]);
      let removed = 0;
      let pages = 0;
      for (;;) {
        const result = await storage.cleanup(maxAge);
        if (!pages) {
          const count = sqlite.prepare('SELECT count(*) AS n FROM metrics_samples WHERE timestamp < ?').get(boundary);
          expect(count).toEqual({ n: total - 64 });
        }
        expect(result).toMatchObject({ batches: 1 });
        if (!result) throw Error('Missing SQLite cleanup receipt');
        expect(result.removed).toBeLessThanOrEqual(256);
        expect(result.removed > 0 || !result.more).toBe(true);
        removed += result.removed;
        if (!pages) {
          expect(result.more).toBe(true);
          const deletion = statements.find(s => /delete from metrics_samples/i.test(s));
          expect(deletion).toBeDefined();
          const plan = sqlite.prepare('EXPLAIN QUERY PLAN ' + deletion!).all(boundary, 64);
          expect(JSON.stringify(plan)).toContain('COVERING INDEX metrics_samples_time');
          expect(JSON.stringify(plan)).not.toContain('SCAN metrics_samples');
        }
        await storage.write([point('write-' + pages++, now)]);
        if (!result.more) break;
        expect(pages).toBeLessThan(total + 1);
      }
      expect(removed).toEqual(total);
      expect(sqlite.prepare('SELECT count(*) AS n FROM metrics_samples').get()).toEqual({ n: pages + 1 });
      expect(sqlite.prepare('SELECT count(*) AS n FROM outbox').get()).toEqual({ n: total + 1 + pages });
      expect(sqlite.pragma('synchronous', { simple: true })).toBe(2);
    } finally {
      await db.destroy();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('lets a blocked write finish, resumes backlog promptly and stops scheduling on shutdown', async () => {
    vi.useFakeTimers();
    const barrier = Promise.withResolvers<void>();
    const cleanup = vi.fn<IMetricsStorage['cleanup']>()
      .mockResolvedValueOnce({ removed: 64, batches: 1, more: true })
      .mockResolvedValue({ removed: 3, batches: 1, more: false });
    const storage = {
      capabilities: { type: 'sqlite', durability: 'persistent' }, cleanup,
      write: () => barrier.promise,
    } as unknown as IMetricsStorage;
    const service = new MetricsService({ appName: 'api', collection: { enabled: false } }, storage);
    service.start();
    service.record({ name: 'cpu', timestamp: Date.now(), value: 1, labels: {} });
    const flush = service.flush();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(cleanup).not.toHaveBeenCalled();
    barrier.resolve();
    await flush;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(service.getStorageStatus()).toMatchObject({ pendingSamples: 0, writtenSamples: 1, droppedSamples: 0,
      lastCleanup: { removed: 3, more: false } });
    await service.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shrinks the next page after a slow delete and grows again after a fast full page', async () => {
    const sqlite = new Database(':memory:');
    let clock = 0;
    let duration = 500;
    const db = new Kysely<MetricsDatabase>({
      dialect: new SqliteDialect({ database: sqlite }),
      log(event) {
        if (/delete from metrics_samples/i.test(event.query.sql)) clock += duration;
      },
    });
    try {
      const storage = new SQLiteMetricsStorage(db);
      await storage.write(Array.from({ length: 200 }, (_, i) => ({
        id: String(i), name: 'cpu', timestamp: 1, value: 0, labels: { app: 'worker' },
      })));
      vi.spyOn(performance, 'now').mockImplementation(() => clock);
      expect(await storage.cleanup(1000)).toEqual({ removed: 64, more: true, batches: 1 });
      duration = 10;
      expect(await storage.cleanup(1000)).toEqual({ removed: 32, more: true, batches: 1 });
      expect(await storage.cleanup(1000)).toEqual({ removed: 64, more: true, batches: 1 });
      expect(await storage.cleanup(1000)).toEqual({ removed: 40, more: false, batches: 1 });
    } finally {
      await db.destroy();
    }
  });
});
