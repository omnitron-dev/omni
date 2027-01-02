import { afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DatabaseManager } from '../src/database.manager.js';
import { DatabaseHealthIndicator } from '../src/database.health.js';

// Keep Kysely, its adapters, query compilers and connection reuse. Substitute
// only the network transports, so no database server or socket is required.
const query = vi.hoisted(() => vi.fn(async () => ({ rows: [] })));
vi.mock('pg', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    Client: class extends EventEmitter {},
    Pool: class extends EventEmitter {
      private client = { query, release() {} };
      async connect() { return this.client; }
      async end() {}
    },
  };
});
vi.mock('mysql2', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    createPool() {
      const client = {
        query(_sql: string, _params: unknown[], done: (error: null, rows: unknown[]) => void) { done(null, []); },
        release() {},
      };
      return Object.assign(new EventEmitter(), {
        getConnection(done: (error: null, client: unknown) => void) { done(null, client); },
        end(done: () => void) { done(); },
      });
    },
  };
});

const connection = { dialect: 'postgres', connection: 'unused' } as const;
const empty = { queryCount: 0, slowQueryCount: 0, totalQueryTime: 0, errorCount: 0 };
const logger = createNullLogger();

describe('completed Kysely queries', () => {
  let manager: DatabaseManager;

  afterEach(async () => {
    vi.restoreAllMocks();
    query.mockReset();
    await manager?.closeAll();
  });

  it('counts successes and failures once at the exact threshold, with no query material', async () => {
    manager = new DatabaseManager({ connection, healthCheck: false, slowQueryThresholdMs: 12.5 }, logger);
    await manager.init();
    const db = await manager.getConnection();
    let clock = 10;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const first = manager.getMetrics('default');
    expect(first).toMatchObject({ ...empty, available: true, slowQueryThresholdMs: 12.5, healthQueries: { queryCount: 1 } });
    const failure = new Error('private driver detail');
    query.mockImplementationOnce(async () => { clock += 12.25; return { rows: [] }; })
      .mockImplementationOnce(async () => { clock += 12.5; throw failure; });
    await sql`SELECT 1 AS health_check`.execute(db);
    await expect(sql`SELECT ${'private parameter'} AS private_column`.execute(db)).rejects.toBe(failure);
    const result = manager.getMetrics('default');
    expect(result).toEqual({
      available: true, generation: first.generation, slowQueryThresholdMs: 12.5,
      queryCount: 2, slowQueryCount: 1, errorCount: 1, totalQueryTime: 24.75, healthQueries: first.healthQueries,
    });
    expect(first).toMatchObject(empty);
    if (!result.available) throw Error('Expected a live snapshot');
    result.queryCount = 100;
    result.healthQueries.queryCount = 100;
    expect(manager.getMetrics('default')).toMatchObject({ queryCount: 2, healthQueries: { queryCount: 1 } });
  });

  it('distinguishes a shared failing probe from identical simultaneous user SQL and Kysera probes', async () => {
    manager = new DatabaseManager({ connection, healthCheck: false }, logger);
    await manager.init();
    const db = await manager.getConnection();
    const health = new DatabaseHealthIndicator(manager);
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<never>();
    query.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
    const probe = manager.checkConnectionHealth();
    await started.promise;
    const second = health.checkConnection('default');
    await sql`SELECT 1 AS health_check`.execute(db);
    expect(manager.getMetrics('default')).toMatchObject({ queryCount: 1, healthQueries: { queryCount: 1 } });
    pending.reject(new Error('probe failed'));
    expect(await probe).toMatchObject({ healthy: false });
    expect(await second).toMatchObject({ status: 'error' });
    expect(manager.getMetrics('default')).toMatchObject({
      slowQueryThresholdMs: 500, queryCount: 1, errorCount: 0, healthQueries: { queryCount: 2, errorCount: 1 },
    });
    await health.kyseraHealthCheck();
    expect(manager.getMetrics('default')).toMatchObject({ queryCount: 1, healthQueries: { queryCount: 3 } });
  });

  it('sums weighted timings, slow queries and errors across pools separately from probes', async () => {
    manager = new DatabaseManager({ connection, connections: { replica: connection }, healthCheck: false, slowQueryThresholdMs: 0 }, logger);
    const health = new DatabaseHealthIndicator(manager);
    expect((await health.check()).metrics).toMatchObject({ available: false, connectionCount: 0 });
    await manager.init();
    const db = await manager.getConnection();
    const replica = await manager.getConnection('replica');
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    query.mockImplementationOnce(async () => { clock += 2; return { rows: [] }; })
      .mockImplementationOnce(async () => { clock += 3; return { rows: [] }; })
      .mockImplementationOnce(async () => { clock += 7; throw new Error('failure'); });
    await sql`select 1`.execute(db);
    await sql`select 2`.execute(db);
    await expect(sql`select 3`.execute(replica)).rejects.toThrow('failure');
    const summary = (await health.check()).metrics!;
    expect(summary).toMatchObject({
      available: true, connectionCount: 2, slowQueryThresholdMs: 0, queryCount: 3, totalQueryTime: 12,
      averageQueryTime: 4, slowQueryCount: 3, errorCount: 1, healthQueries: { queryCount: 4, slowQueryCount: 4 },
    });
    expect((await health.check()).metrics?.generation).toBe(summary.generation);
    const before = manager.getMetrics();
    manager.resetQueryMetrics('replica');
    expect(manager.getMetrics('default')).toEqual(before['default']);
    expect(manager.getMetrics('replica')).toMatchObject({ ...empty, healthQueries: empty });
    expect((await health.check()).metrics?.generation).not.toBe(summary.generation);
    expect((await health.check()).metrics).toMatchObject({ queryCount: 2, slowQueryCount: 2, totalQueryTime: 5, averageQueryTime: 2.5 });
  });

  it('drops a prior health completion during reset and counts a failed stream exactly once', async () => {
    manager = new DatabaseManager({ connection, healthCheck: false }, logger);
    await manager.init();
    const db = await manager.getConnection<{ items: { id: number } }>();
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<{ rows: [] }>();
    query.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
    const check = manager.checkConnectionHealth();
    await started.promise;
    manager.resetQueryMetrics();
    pending.resolve({ rows: [] });
    await expect(check).resolves.toMatchObject({ healthy: true });
    await expect(db.selectFrom('items').selectAll().stream().next()).rejects.toThrow(/cursor/);
    expect(manager.getMetrics('default')).toMatchObject({ queryCount: 1, errorCount: 1, healthQueries: empty });
  });

  it.each(['reset', 'restart'] as const)('does not charge a late rejection to the new generation after %s', async operation => {
    manager = new DatabaseManager({ connection, healthCheck: false }, logger);
    await manager.init();
    const first = manager.getMetrics('default');
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<never>();
    query.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
    const old = sql`select 1`.execute(await manager.getConnection());
    await started.promise;
    expect(manager.getMetrics('default')).toMatchObject(empty);
    if (operation === 'reset') manager.resetQueryMetrics();
    else {
      await manager.closeAll();
      await manager.init();
    }
    await sql`select 2`.execute(await manager.getConnection());
    const current = manager.getMetrics('default');
    expect(current.generation).not.toBe(first.generation);
    expect(current).toMatchObject({ queryCount: 1, errorCount: 0, healthQueries: { queryCount: operation === 'reset' ? 0 : 1 } });
    pending.reject(new Error('late failure'));
    await expect(old).rejects.toThrow('late failure');
    expect(manager.getMetrics('default')).toEqual(current);
  });

  it('counts real in-memory SQLite transactions and each stream once, including early return', async () => {
    manager = new DatabaseManager({ connection: { dialect: 'sqlite', connection: ':memory:' }, healthCheck: false }, logger);
    await manager.init();
    const db = await manager.getConnection<{ items: { id: number } }>();
    await sql`create table items (id integer)`.execute(db);
    await db.transaction().execute(async trx => { await sql`insert into items values (1), (2)`.execute(trx); });
    expect(manager.getMetrics('default')).toMatchObject({ queryCount: 4 });
    const stream = db.selectFrom('items').selectAll().stream();
    expect((await stream.next()).done).toBe(false);
    expect(manager.getMetrics('default')).toMatchObject({ queryCount: 4 });
    await stream.return?.();
    expect(manager.getMetrics('default')).toMatchObject({ queryCount: 5, errorCount: 0 });
    await expect(sql`select * from absent_table`.execute(db)).rejects.toThrow();
    expect(manager.getMetrics('default')).toMatchObject({ queryCount: 6, errorCount: 1, healthQueries: { queryCount: 1 } });
  });

  it('counts once per dispatch on a reused MySQL connection and rotates on reconnect', async () => {
    manager = new DatabaseManager({
      connection: { dialect: 'mysql', connection: { database: 'unused' } }, healthCheck: false,
    }, logger);
    await manager.init();
    const db = await manager.getConnection();
    await sql`select 1`.execute(db);
    await sql`select 2`.execute(db);
    const before = manager.getMetrics('default');
    expect(before).toMatchObject({ available: true, queryCount: 2, healthQueries: { queryCount: 1 } });
    await manager['reconnect']('default');
    const after = manager.getMetrics('default');
    expect(after.generation).not.toBe(before.generation);
    expect(after).toMatchObject({ ...empty, available: true, healthQueries: { queryCount: 1 } });
  });

  it.each([-1, NaN, Infinity])('rejects invalid threshold %s before opening a pool', slowQueryThresholdMs => {
    expect(() => new DatabaseManager({ slowQueryThresholdMs }, logger)).toThrow(/slowQueryThresholdMs/);
  });
});
