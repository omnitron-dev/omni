import 'reflect-metadata';
import type { Database as Sqlite } from 'better-sqlite3';
import { sql, type Kysely } from 'kysely';
import { Client, Pool, types } from 'pg';
import { expect, it, vi } from 'vitest';
import { withRLSContextAsync } from '@kysera/rls';
import { Container, Scope } from '@omnitron-dev/titan/nexus';
import { Application } from '@omnitron-dev/titan/application';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DatabaseManager } from '../src/database.manager.js';
import { DatabaseHealthIndicator } from '../src/database.health.js';
import { getRepositoryToken, DATABASE_MANAGER, getDatabaseConnectionToken } from '../src/database.constants.js';
import { Filter, Policy, Repository } from '../src/database.decorators.js';
import { TitanDatabaseModule } from '../src/database.module.js';

const connection = { dialect: 'sqlite', connection: ':memory:' } as const;
const manager = () => new DatabaseManager({ connection, healthCheck: false }, createNullLogger());

it('releases earlier pools when another database cannot start', async () => {
  const db = new DatabaseManager({
    connection, healthCheck: false,
    connections: { broken: { ...connection, connection: '/nonexistent/missing-directory/data.sqlite' } },
  }, createNullLogger());
  let first: Sqlite | undefined;
  const original = db['createKyselyInstance'].bind(db);
  db['createKyselyInstance'] = async (...args) => {
    const result = await original(...args);
    first ??= result.pool as Sqlite;
    return result;
  };
  try {
    await expect(db.init()).rejects.toThrow();
    expect(first?.open).toBe(false);
    expect(db.getConnectionNames()).toEqual([]);
    expect(db.getCircuitBreaker()).toBeUndefined();
  } finally { await db.closeAll(); }
});

it('disposes a failed health probe exactly once before another attempt can replace it', async () => {
  const db = manager();
  const cleanup = vi.fn();
  const original = db['createKyselyInstance'].bind(db);
  db['createKyselyInstance'] = async (...args) => {
    const result = await original(...args);
    const destroy = result.instance.destroy.bind(result.instance);
    result.instance.destroy = async () => { cleanup(); await destroy(); };
    return result;
  };
  const probe = db['validateConnectionHealth'].bind(db);
  db['validateConnectionHealth'] = async (...args) => {
    await probe(...args);
    db['validateConnectionHealth'] = probe;
    return { healthy: false, error: Object.assign(new Error('fatal'), { code: '28P01' }) };
  };
  try {
    await expect(db.init()).rejects.toThrow();
    expect(cleanup).toHaveBeenCalledOnce();
    await db.init();
    await db.closeAll();
    expect(cleanup).toHaveBeenCalledTimes(2);
  } finally { await db.closeAll(); }
});

it.each(['opening', 'reconnecting'])('keeps a late %s from republishing a closed pool', async state => {
  const db = manager();
  if (state === 'reconnecting') await db.init();
  const started = Promise.withResolvers<void>(), done = Promise.withResolvers<void>();
  const probe = db['validateConnectionHealth'].bind(db);
  let late: Kysely<unknown> | undefined;
  db['validateConnectionHealth'] = async (...args) => {
    db['validateConnectionHealth'] = probe;
    late = args[0];
    const result = await probe(...args);
    started.resolve();
    await done.promise;
    return result;
  };
  const opening = state === 'opening' ? db.init() : db['reconnect']('default');
  try {
    await started.promise;
    await db.closeAll();
    done.resolve();
    await expect(opening).rejects.toThrow();
    expect(db.getConnectionNames()).toEqual([]);
    await expect(sql`select 1`.execute(late!)).rejects.toThrow(/destroyed/i);
    await db.init();
    expect(db.isConnected()).toBe(true);
  } finally { done.resolve(); await db.closeAll(); }
});

it('preserves connection policy across reconnects and closes the driver even if plugin teardown fails', async () => {
  const db = manager();
  const onInit = vi.fn(), onDestroy = vi.fn();
  try {
    await db.init();
    await db.setConnectionPlugins('default', [{ name: 'tenant', version: '1.0.0', onInit, onDestroy }]);
    const live = db.getConnectionRef();
    await db['reconnect']('default');
    expect(onInit).toHaveBeenCalledTimes(2);
    expect(onDestroy).toHaveBeenCalledOnce();
    expect(db.isExecutor(live)).toBe(true);
    expect(db.getConnectionPlugins().map(plugin => plugin.name)).toEqual(['tenant']);
    const pool = db.getPool() as Sqlite;
    onDestroy.mockRejectedValueOnce(new Error('cleanup failed'));
    await expect(db.close()).rejects.toThrow();
    expect(pool.open).toBe(false);
  } finally { await db.closeAll(); }
});

it('shares manager probes with health consumers and cannot report success after shutdown', async () => {
  const db = manager();
  await db.init();
  const health = new DatabaseHealthIndicator(db);
  const handle = await db.getConnection();
  const execute = vi.spyOn(handle.getExecutor(), 'executeQuery');
  try {
    await Promise.all([health.check(), health.check(), db.checkConnectionHealth()]);
    expect(execute).toHaveBeenCalledOnce();
    await db.closeAll();
    expect(await health.isHealthy()).toBe(false);
  } finally { execute.mockRestore(); await db.closeAll(); }
});

it('scopes PostgreSQL int8 conversion to clients acquired from each pool', async () => {
  const db = manager();
  const original = types.getTypeParser(20);
  const pools: Pool[] = [];
  try {
    for (const coerceBigint of [true, false]) {
      const { pool } = await db['createKyselyInstance']({
        dialect: 'postgres', connection: 'postgres://localhost/test', coerceBigint,
      });
      if (!(pool instanceof Pool)) throw Error('Postgres pool expected');
      pools.push(pool);
      const client = new Client();
      pool.emit('connect', client);
      const parse = client.getTypeParser(20);
      expect(parse('17')).toBe(coerceBigint ? 17 : '17');
      expect(parse('9007199254740993')).toBe(coerceBigint ? 9007199254740993n : '9007199254740993');
      expect(types.getTypeParser(20)).toBe(original);
    }
  } finally {
    types.setTypeParser(20, original);
    await Promise.all(pools.map(pool => pool.end()));
  }
});

interface Notes { notes: { tenant: string } }

@Repository('notes')
@Policy()
class NotesRepository {
  constructor(private db: Kysely<unknown>) {}

  @Filter()
  filter(ctx: { auth: { tenantId: string } }) {
    return { tenant: ctx.auth.tenantId };
  }

  async list() {
    return (this.db as Kysely<Notes>).selectFrom('notes').selectAll().execute();
  }
}

it('resolves one repository by either token, applying decorator RLS after each physical reconnect', async () => {
  const app = await Application.create({
    imports: [
      TitanDatabaseModule.forRoot({ connection, healthCheck: false, connections: { other: connection } }),
      TitanDatabaseModule.forFeature([NotesRepository]),
    ],
    disableGracefulShutdown: true,
  } as never);
  try {
    await app.start();
    const db = await app.resolveAsync<DatabaseManager>(DATABASE_MANAGER as never);
    const repo = await app.resolveAsync<NotesRepository>(NotesRepository as never);
    const alias = await app.resolveAsync<NotesRepository>(getRepositoryToken(NotesRepository) as never);
    expect(Object.is(alias, repo)).toBe(true);
    for (let generation = 0; generation < 2; generation++) {
      if (generation) await db['reconnect']('default');
      const raw = await db.getConnection();
      await sql`create table notes (tenant text)`.execute(raw);
      await sql`insert into notes values ('a'), ('b')`.execute(raw);
      await expect(repo.list()).rejects.toThrow();
      const rows = await withRLSContextAsync({ auth: { userId: 'reader', roles: [], tenantId: 'b' } },
        async () => alias.list());
      expect(rows).toEqual([{ tenant: 'b' }]);
    }
    const named = await app.resolveAsync<Kysely<unknown>>(getDatabaseConnectionToken('other') as never);
    expect(named.getExecutor()).toBe((await db.getConnection('other')).getExecutor());
  } finally { await app.stop(); }
});

it('closes the physical driver on standalone Nexus disposal', async () => {
  const container = new Container();
  const db = manager();
  container.register(DatabaseManager, { useFactory: async () => {
    await db.init();
    return db;
  }, scope: Scope.Singleton });
  try {
    const resolved = await container.resolveAsync(DatabaseManager);
    const pool = resolved.getPool() as Sqlite;
    expect(pool.open).toBe(true);
    await container.dispose();
    expect(pool.open).toBe(false);
  } finally { await db.closeAll(); }
});

it('reports the real mysql2 idle and waiting queues from pool counters', () => {
  const health = new DatabaseHealthIndicator(manager());
  expect(health['getPoolStatistics']({
    _allConnections: { length: 7 }, _freeConnections: { length: 2 }, _connectionQueue: { length: 3 },
  })).toEqual({ total: 7, idle: 2, active: 5, waiting: 3 });
});

it('binds a pre-init reference to live policy without running uninitialized hooks', async () => {
  const db = manager();
  const ref = db.getExecutorRef();
  const pending = { name: 'other', version: '1.0.0', onInit: vi.fn() };
  const unsafe = db.getExecutorRef('default', [pending]);
  try {
    await expect(Promise.resolve(ref)).resolves.toBe(ref);
    expect(() => ref.getExecutor()).toThrow();
    await db.init();
    const initial = { name: 'required', version: '1.0.0', onInit: vi.fn() };
    await db.setConnectionPlugins('default', [initial]);
    expect(ref.__plugins).toEqual([initial]);
    expect(() => unsafe.getExecutor()).toThrow(/getRepositoryExecutorRef/);
    expect(pending.onInit).not.toHaveBeenCalled();
    await db.setConnectionPlugins('default', [initial, pending]);
    expect(ref.__plugins).toEqual([pending, initial]);
    expect(unsafe.__plugins).toEqual([pending, initial]);
    expect(pending.onInit).toHaveBeenCalledOnce();
  } finally { await db.closeAll(); }
});

it('switches connection policy once, retaining shared hooks and releasing only removed plugins', async () => {
  const db = manager();
  const plugin = (name: string) => ({ name, version: '1.0.0', onInit: vi.fn(), onDestroy: vi.fn() });
  const shared = plugin('shared'), first = plugin('filter'), second = { ...plugin('filter'), dependencies: ['shared'] };
  try {
    await db.init();
    const ref = db.getConnectionRef();
    await db.setConnectionPlugins('default', [shared, first]);
    const live = await db.setConnectionPlugins('default', [second, shared]);
    expect(shared.onInit).toHaveBeenCalledOnce();
    expect(first.onDestroy).toHaveBeenCalledOnce();
    expect(shared.onDestroy).not.toHaveBeenCalled();
    expect(second.onInit).toHaveBeenCalledOnce();
    expect(await db.setConnectionPlugins('default', [shared, second])).toBe(live);
    await expect(db.setConnectionPlugins('default', [shared, {
      name: 'invalid', version: '1', onInit() { throw Error('invalid'); },
    }])).rejects.toThrow(/invalid/);
    expect(await db.getConnection()).toBe(live);
    expect(db.isExecutor(ref)).toBe(true);
    expect(shared.onDestroy).not.toHaveBeenCalled();
  } finally { await db.closeAll(); }
  for (const item of [shared, first, second]) expect(item.onDestroy).toHaveBeenCalledOnce();
});

it('does not attach a pending chain after close or accept a concurrent replacement', async () => {
  const db = manager();
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const onDestroy = vi.fn();
  try {
    await db.init();
    const pending = db.setConnectionPlugins('default', [{
      name: 'pending', version: '1', onDestroy,
      async onInit() { started.resolve(); await finish.promise; },
    }]);
    await started.promise;
    await expect(db.setConnectionPlugins('default', [])).rejects.toThrow(/progress/);
    await db.closeAll();
    finish.resolve();
    await expect(pending).rejects.toThrow(/unavailable/);
    expect(onDestroy).toHaveBeenCalledOnce();
    expect(db.getConnectionNames()).toEqual([]);
  } finally { finish.resolve(); await db.closeAll(); }
});
