import { sql, type Kysely } from 'kysely';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrationLockKey, type MigrationCliHook } from '../../src/exports/migration.js';
import { invoke } from './cli-fixture.js';
import { privatePostgres } from './private-postgres.js';

const bin = process.env['TITAN_TEST_PG_BIN'];

// Only an explicitly supplied PostgreSQL distribution can enable this test.
// Do not use TEST_DATABASE_URL or connect to an existing service.
describe.skipIf(!bin)('CLI session on a disposable Unix-only PostgreSQL cluster', () => {
  const cluster = privatePostgres(bin!);
  let observer: Client;
  let connection: Awaited<ReturnType<typeof cluster.start>>;
  const key = migrationLockKey('postgres').toString();
  const available = async () => (await observer.query('select pg_try_advisory_lock($1::bigint) as free', [key])).rows[0].free;
  const unlock = async () => observer.query('select pg_advisory_unlock($1::bigint)', [key]);

  beforeAll(async () => {
    const config = await cluster.start();
    connection = config;
    vi.stubEnv('TITAN_CLI_TEST__HOST', config.host);
    vi.stubEnv('TITAN_CLI_TEST__PORT', String(config.port));
    vi.stubEnv('TITAN_CLI_TEST__USER', config.user);
    vi.stubEnv('TITAN_CLI_TEST__DATABASE', config.database);
    observer = new Client(config);
    await observer.connect();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    try { await observer?.end(); }
    finally { await cluster.stop(); }
  });

  it('commits before online DDL and keeps the original session locked through failure, retry and redo', async () => {
    const writes: string[][] = [];
    const afterMigration: MigrationCliHook = async context => {
      if (context.readOnly) throw Error('unexpected inspection');
      expect(await available()).toBe(false);
      const { rows } = await context.client.query('select writer = pg_backend_pid() as same from notes');
      expect(rows).toEqual([{ same: true }]);
      expect((await observer.query('select name from migrations')).rows).toEqual([{ name: '001_notes' }]);
      writes.push([...context.executed]);
      if (writes.length === 1) throw Error('interrupted after commit');
      await context.client.query('create index concurrently notes_writer on notes (writer)');
    };
    const first = await invoke([], { afterMigration });
    expect(first.code, first.logs).toBe(1);
    expect(first.logs).toContain('interrupted after commit');
    expect(await available()).toBe(true);
    await unlock();
    // The original table survives pool destruction. Its writer is the
    // previous session, so only inspect its committed data on this retry.
    const retry = await invoke([], { afterMigration: async context => {
      if (context.readOnly) throw Error('unexpected inspection');
      expect(context.skipped).toEqual(['001_notes']);
      expect(await available()).toBe(false);
      writes.push([...context.executed]);
      await context.client.query('create index concurrently notes_writer on notes (writer)');
    } });
    expect(retry.code, retry.logs).toBe(0);
    const redo = await invoke(['redo'], { afterMigration });
    expect(redo.code, redo.logs).toBe(0);
    expect(writes).toEqual([['001_notes'], [], ['001_notes']]);
    expect((await observer.query("select indisvalid from pg_index where indexrelid='notes_writer'::regclass")).rows)
      .toEqual([{ indisvalid: true }]);
  });

  it.each(['status', 'verify'])('PostgreSQL refuses persistent writes in %s callbacks', async command => {
    const result = await invoke([command], { afterMigration: async ({ client }) => {
      expect(await available()).toBe(false);
      await client.query('create table forbidden(id integer)');
    } });
    expect(result.code, result.logs).toBe(1);
    expect(result.logs).toMatch(/read-only transaction/i);
    expect((await observer.query("select to_regclass('forbidden') as name")).rows).toEqual([{ name: null }]);
    expect(await available()).toBe(true);
    await unlock();
  });

  it('shares the exact locked session with builders, even for read-only inspection, and expires borrowed handles', async () => {
    let escaped: Kysely<unknown> | undefined;
    const result = await invoke(['status'], { afterMigration: async ({ client, db }) => {
      const pid = (await client.query('select pg_backend_pid() as pid')).rows[0]?.['pid'];
      const query = sql`select pg_backend_pid() as pid, current_setting('transaction_read_only') as mode`;
      expect((await query.execute(db)).rows).toEqual([{ pid, mode: 'on' }]);
      await expect(db.transaction().execute(async () => {})).rejects.toThrow(/owns the migration transaction/);
      escaped = db.withSchema('public');
    } });
    expect(result.code, result.logs).toBe(0);
    await expect(sql`select 1`.execute(escaped!)).rejects.toThrow(/session has ended/);
  });

  it('finishes four online indexes after 235 even when 236 aborts, then resumes without rebuilding them', async () => {
    await observer.query('create database prefix_fixture');
    const other = new Client({ ...connection, database: 'prefix_fixture' });
    await other.connect();
    vi.stubEnv('TITAN_CLI_TEST__DATABASE', 'prefix_fixture');
    try {
      await other.query('create table test_gate(allowed integer)');
      await other.query('insert into test_gate values(0)');
      const held = migrationLockKey('prefix_fixture').toString();
      const indexes = async () => (await other.query(`
        select c.oid, c.relfilenode, c.relname, i.indisvalid, i.indisready, am.amname
        from pg_index i join pg_class c on c.oid=i.indexrelid join pg_am am on am.oid=c.relam
        where i.indrelid='articles'::regclass order by c.relname`)).rows;
      const history = async () => (await other.query('select name from migrations order by name')).rows.map(r => r.name);
      const progress: string[][] = [];
      const prefix: MigrationCliHook = async ctx => {
        if (ctx.readOnly) throw Error('unexpected write in a read-only command');
        expect((await other.query('select pg_try_advisory_lock($1::bigint) as free', [held])).rows[0].free).toBe(false);
        expect((await history())[0]).toBe('235_search');
        progress.push([...ctx.executed]);
        if (progress.length === 1) {
          expect((await ctx.client.query('select pg_backend_pid() = writer as same from articles')).rows).toEqual([{ same: true }]);
          expect(ctx.status.pending).toEqual(['236_feedback']);
        }
        for (const field of ['title', 'body', 'summary', 'tags']) {
          const existing = await indexes();
          if (!existing.some(r => r.relname === 'articles_' + field))
            await sql`create index concurrently ${sql.id('articles_' + field)} on articles using gin (${sql.id(field)})`.execute(ctx.db);
          if (progress.length === 1 && field === 'body') throw Error('interrupted midway through online work');
        }
      };
      const final = vi.fn<MigrationCliHook>(async ctx => {
        const current = await indexes();
        if (current.length !== 4 || current.some(r => r.amname !== 'gin' || !r.indisvalid || !r.indisready))
          throw Error('Incomplete physical state');
        if (!ctx.readOnly) expect(ctx.status.pending).toEqual([]);
      });
      const run = (...args: string[]) => invoke(args, {
        defaultDatabase: 'prefix_fixture', migrationsDir: new URL('./fixtures/online/', import.meta.url),
        afterMigrationPrefix: { through: '235_search', run: prefix }, afterMigration: final,
      });
      const first = await run();
      expect(first.code, first.logs).toBe(1);
      expect(first.logs).toContain('interrupted midway');
      const partial = await indexes();
      expect(partial).toHaveLength(2);
      expect(await history()).toEqual(['235_search']);
      const failed = await run();
      expect(failed.code, failed.logs).toBe(1);
      expect(failed.logs).toMatch(/division by zero/);
      expect(final).not.toHaveBeenCalled();
      const complete = await indexes();
      expect(complete).toHaveLength(4);
      expect(complete).toEqual(expect.arrayContaining(partial));
      expect(await history()).toEqual(['235_search']);
      expect((await other.query("select to_regclass('feedback') as rel")).rows[0].rel).toBeNull();
      const verified = await run('--verify');
      expect(verified.code, verified.logs).toBe(0);
      expect(final).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: true,
        status: expect.objectContaining({ pending: ['236_feedback'] }) }));
      await other.query('update test_gate set allowed=1');
      for (const args of [[], [], ['redo']]) {
        const result = await run(...args);
        expect(result.code, result.logs).toBe(0);
        expect(await indexes()).toEqual(complete);
        expect(await history()).toEqual(['235_search', '236_feedback']);
      }
      expect(progress).toEqual([['235_search'], [], [], [], []]);
      expect(final).toHaveBeenCalledTimes(4);
      expect((await other.query('select marker from feedback')).rows).toEqual([{ marker: 1 }]);
    } finally {
      vi.stubEnv('TITAN_CLI_TEST__DATABASE', connection.database);
      await other.end();
    }
  });

  it('refuses a competing writer before migration or hook admission', async () => {
    const afterMigration = vi.fn();
    expect(await available()).toBe(true);
    try {
      const result = await invoke([], { afterMigration, lockTimeoutMs: 5 });
      expect(result.code, result.logs).toBe(2);
      expect(afterMigration).not.toHaveBeenCalled();
    } finally { await unlock(); }
  });
});
