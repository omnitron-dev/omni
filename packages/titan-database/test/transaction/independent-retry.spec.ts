import { withTransactionRetry as kyseraRetry } from '@kysera/infra';
import {
  DummyDriver, Kysely, MssqlAdapter, MssqlQueryCompiler, MysqlAdapter, MysqlQueryCompiler,
  PostgresAdapter, PostgresDialect, sql, SqliteAdapter, SqliteQueryCompiler,
} from 'kysely';
import { DatabaseError, type Pool } from 'pg';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { withTransactionRetry } from '../../src/index.js';
import {
  getCurrentTransaction, getExecutor, runInTransaction, runWithTransaction, withPostgresClientTransaction,
} from '../../src/exports/transaction.js';

const conflict = () => Object.assign(new DatabaseError('serialization failure', 0, 'error'), { code: '40001' });

// Only the transport is synthetic. Kysely owns the SQL, COMMIT, rollback and
// client release. Rejected commits and commits with a lost reply differ.
function session(fault?: { abort?: Error; lost?: Error; rollback?: Error; beforeRetryBegin?: () => Promise<unknown> }) {
  const counts = { opened: 0, committed: 0, writes: 0, released: 0 };
  const pool = {
    async end() {},
    async connect() {
      let writes = 0;
      let inTransaction = false;
      const first = ++counts.opened === 1;
      if (!first) await fault?.beforeRetryBegin?.();
      return {
        release() { counts.released++; },
        async query(text: string) {
          const command = text.split(' ')[0]!.toUpperCase();
          if (command === 'BEGIN') inTransaction = true;
          else if (command === 'INSERT') {
            if (inTransaction) writes++;
            else counts.writes++;
          } else if (command === 'COMMIT') {
            if (first && fault?.abort) throw fault.abort;
            counts.committed++;
            counts.writes += writes;
            if (first && fault?.lost) throw fault.lost;
          } else if (command === 'ROLLBACK') {
            if (fault?.rollback) throw fault.rollback;
            writes = 0;
          } else if (!['SAVEPOINT', 'RELEASE'].includes(command)) throw Error(text);
          return { command, rows: [], rowCount: 1 };
        },
      };
    },
  } as unknown as Pool;
  const db = new Kysely<unknown>({ dialect: new PostgresDialect({ pool }) });
  return { db, pool, counts };
}

const write = (db: Kysely<unknown>) => sql`insert into audit values (1)`.execute(getExecutor(db));
const policy = { maxAttempts: 2, delayMs: 0 };

describe('automatic replay across independent Titan transactions', () => {
  it.each(['logger', 'bundled', 'abort'])('checks COMMIT on an independent Kysely copy (%s)', async kind => {
    vi.resetModules();
    // Vitest can externalize Kysely. Separate module URLs also force fresh
    // constructor identities in the native ESM cache.
    const entry = import.meta.resolve('kysely');
    const other: Pick<typeof import('kysely'), 'Kysely'> = await import(
      /* @vite-ignore */ new URL('./kysely.js?second-copy', entry).href
    );
    const dialect: Pick<typeof import('kysely'), 'PostgresAdapter'> = await import(
      /* @vite-ignore */ new URL('./dialect/postgres/postgres-adapter.js?second-copy', entry).href
    );
    expect(other.Kysely).not.toBe(Kysely);
    expect(dialect.PostgresAdapter).not.toBe(PostgresAdapter);
    const a = session(kind === 'abort' ? { abort: conflict() } : undefined);
    const error = Object.assign(new Error('logger failed'), { code: '40001' });
    const pg = new PostgresDialect({ pool: a.pool });
    class Bundled extends dialect.PostgresAdapter {}
    pg.createAdapter = () => kind === 'bundled' ? new Bundled() : new dialect.PostgresAdapter();
    const db = new other.Kysely<unknown>({
      dialect: pg,
      log(event) {
        if (kind !== 'abort' && event.level === 'query' && event.query.sql === 'commit' && a.counts.committed === 1) throw error;
      },
    });
    const onRetry = vi.fn();
    const result = withTransactionRetry(db, tx => write(tx), { ...policy, onRetry });
    if (kind === 'abort') {
      await result;
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(a.counts).toEqual({ opened: 2, committed: 1, writes: 1, released: 2 });
      return;
    }
    await expect(result).rejects.toBe(error);
    expect(onRetry).not.toHaveBeenCalled();
    expect(a.counts).toEqual({ opened: 1, committed: 1, writes: 1, released: 1 });
  });

  it.each([
    [MysqlAdapter, MysqlQueryCompiler, { code: 'ER_LOCK_DEADLOCK' }],
    [SqliteAdapter, SqliteQueryCompiler, { code: 'SQLITE_BUSY' }],
    [MssqlAdapter, MssqlQueryCompiler, { number: 1205 }],
  ] as const)('keeps Kysera retry classification for %s', async (Adapter, Compiler, code) => {
    const driver = new DummyDriver();
    const commit = vi.spyOn(driver, 'commitTransaction').mockRejectedValueOnce(Object.assign(Error('retry'), code));
    const db = new Kysely<unknown>({ dialect: {
      createDriver: () => driver,
      createAdapter: () => new Adapter(),
      createQueryCompiler: () => new Compiler(),
      createIntrospector: () => { throw Error('not used'); },
    } });
    await withTransactionRetry(db, async () => undefined, policy);
    expect(commit).toHaveBeenCalledTimes(2);
  });

  it('never probes transaction properties after a successful operation', async () => {
    const read = vi.fn(() => { throw Error('unexpected access'); });
    const transaction = Object.defineProperty({}, 'isTransaction', { get: read });
    const source = { transaction: () => ({ execute: <T>(fn: (tx: object) => Promise<T>) => fn(transaction) }) };
    await expect(withTransactionRetry(source, async () => 1, policy)).resolves.toBe(1);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    Object.assign(new Error('log failed'), { code: '40001' }),
    new Error('wrapped after commit', { cause: conflict() }),
    Object.assign(new Error('reply lost'), { code: 'ECONNRESET' }),
  ])('does not use a custom predicate to replay an uncertain COMMIT: %s', async lost => {
    const a = session({ lost });
    const shouldRetry = vi.fn(() => true);
    await expect(withTransactionRetry(a.db, tx => write(tx), { ...policy, shouldRetry })).rejects.toBe(lost);
    expect(shouldRetry).not.toHaveBeenCalled();
    expect(a.counts).toEqual({ opened: 1, committed: 1, writes: 1, released: 1 });
  });

  it('preserves the public Kysera type and infers the transaction and return types', async () => {
    expectTypeOf(withTransactionRetry).toEqualTypeOf<typeof kyseraRetry>();
    const { db } = session();
    const result = withTransactionRetry(db, async tx => {
      expectTypeOf(tx).toEqualTypeOf<import('kysely').Transaction<unknown>>();
      return 1 as const;
    });
    expectTypeOf(result).toEqualTypeOf<Promise<1>>();
    expect(await result).toBe(1);
  });

  it.each(['direct', 'savepoint', 'native'])('never repeats a committed %s sibling', async kind => {
    const error = conflict();
    const a = session({ abort: error }), b = session();
    const child = () => runInTransaction(b.db, () => write(b.db));
    const perform = vi.fn(async () => {
      await write(a.db);
      if (kind === 'native') {
        await withPostgresClientTransaction(b.pool, async client => client.query('INSERT INTO audit VALUES (1)'));
      } else if (kind === 'savepoint') await runInTransaction(a.db.withSchema('tenant'), child);
      else await child();
    });
    await expect(runInTransaction(a.db, perform, { retry: 2 })).rejects.toBe(error);
    expect(perform).toHaveBeenCalledTimes(1);
    expect(a.counts).toMatchObject({ opened: 1, writes: 0, released: 1 });
    expect(b.counts).toMatchObject({ opened: 1, writes: 1, released: 1 });
  });

  it('keeps retries for a rejected commit after a savepoint on the same connection', async () => {
    const a = session({ abort: conflict() });
    await runInTransaction(a.db, () => runInTransaction(a.db.withSchema('tenant'), () => write(a.db)), { retry: 2 });
    expect(a.counts).toEqual({ opened: 2, committed: 1, writes: 1, released: 2 });
  });

  it.each(['inherited', 'autocommit'])('does not replay SQL sent to an %s executor', async mode => {
    const error = conflict();
    const a = session({ abort: error }), b = session();
    const perform = vi.fn(() => write(b.db));
    const attempt = async () => {
      await expect(runInTransaction(a.db, perform, { retry: 2 })).rejects.toBe(error);
    };
    if (mode === 'inherited') await runInTransaction(b.db, attempt);
    else await attempt();
    expect(perform).toHaveBeenCalledTimes(1);
    expect(a.counts).toEqual({ opened: 1, committed: 0, writes: 0, released: 1 });
    expect(b.counts).toEqual({ opened: 1, committed: mode === 'inherited' ? 1 : 0, writes: 1, released: 1 });
  });

  it.each(['implicit', 'explicit', 'root'])('blocks replay on %s foreign access even without SQL', async mode => {
    const error = conflict(), onRetry = vi.fn();
    const a = session({ abort: error }), b = session(), other = session();
    await runInTransaction(b.db, async () => {
      await expect(withTransactionRetry(a.db, async () => {
        const foreign = mode === 'root' ? getExecutor(other.db)
          : mode === 'implicit' ? getCurrentTransaction() : getCurrentTransaction(b.db);
        expect(foreign).toBeDefined();
      }, { ...policy, onRetry })).rejects.toBe(error);
    });
    expect(onRetry).not.toHaveBeenCalled();
    expect(a.counts.opened).toBe(1);
    expect(other.counts.opened).toBe(0);
  });

  it('keeps retries for local schema and plugin views and missing ambient transactions', async () => {
    const a = session({ abort: conflict() }), b = session();
    const view = a.db.withSchema('tenant').withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => result,
    });
    await runInTransaction(a.db, async () => {
      expect(getCurrentTransaction(b.db)).toBeUndefined();
      expect(getCurrentTransaction()).toBe(getExecutor(a.db));
      expect(getExecutor(view)).not.toBe(getCurrentTransaction());
      await write(view);
    }, { retry: 2 });
    expect(a.counts).toEqual({ opened: 2, committed: 1, writes: 1, released: 2 });
    expect(b.counts.opened).toBe(0);
  });

  it('preserves retries for runWithTransaction bound to the exact current attempt', async () => {
    const a = session({ abort: conflict() });
    await withTransactionRetry(a.db, tx => runWithTransaction(tx, () => write(tx)), policy);
    expect(a.counts).toEqual({ opened: 2, committed: 1, writes: 1, released: 2 });
  });

  it('blocks replay into another open transaction on the same Kysely adapter', async () => {
    const a = session(), error = conflict(), onRetry = vi.fn();
    await a.db.transaction().execute(async foreign => {
      await expect(withTransactionRetry(a.db, async tx => {
        expect(tx.getExecutor().adapter).toBe(foreign.getExecutor().adapter);
        await runWithTransaction(foreign, () => write(foreign));
        throw error;
      }, { ...policy, onRetry })).rejects.toBe(error);
    });
    expect(onRetry).not.toHaveBeenCalled();
    expect(a.counts).toEqual({ opened: 2, committed: 1, writes: 1, released: 2 });
  });

  it('blocks a savepoint in a transaction inherited from outside the retry loop', async () => {
    const error = conflict();
    const a = session({ abort: error }), b = session();
    await b.db.transaction().execute(foreign => runWithTransaction(foreign, async () => {
      await expect(withTransactionRetry(a.db, () => runInTransaction(b.db, () => write(b.db)), policy))
        .rejects.toBe(error);
    }, { database: b.db }));
    expect(a.counts.opened).toBe(1);
    expect(b.counts.writes).toBe(1);
  });

  it('retires the attempt identity before invoking onRetry', async () => {
    const error = conflict();
    const a = session({ abort: error });
    let reuse: (() => Promise<void>) | undefined, child: Promise<void> | undefined;
    await expect(withTransactionRetry(a.db, async tx => {
      reuse = () => runWithTransaction(tx, async () => {});
      await write(tx);
    }, { ...policy, onRetry: () => { child = reuse!(); } })).rejects.toBe(error);
    await child;
    expect(a.counts.opened).toBe(1);
  });

  it('isolates a pending operation from a concurrent request and a sibling rollback', async () => {
    const error = conflict();
    const a = session({ abort: error }), b = session(), peer = session({ abort: conflict() });
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let child: Promise<void> | undefined;
    const attempt = withTransactionRetry(a.db, async () => {
      child = withPostgresClientTransaction(b.pool, async client => {
        await client.query('INSERT INTO audit VALUES (1)');
        entered.resolve();
        await gate.promise;
      });
      await withPostgresClientTransaction(b.pool, async () => undefined, { finish: 'release-locks' });
    }, policy);
    try {
      const result = expect(attempt).rejects.toBe(error);
      await entered.promise;
      await withTransactionRetry(peer.db, tx => write(tx), policy);
      await result;
      expect(a.counts.opened).toBe(1);
      expect(peer.counts).toMatchObject({ opened: 2, writes: 1 });
    } finally {
      gate.resolve();
      await child;
    }
    expect(b.counts.writes).toBe(1);
  });

  it.each(['commit', 'rollback'])('refuses replay when confirmation of %s is missing', async action => {
    const error = conflict(), lost = new Error('reply lost');
    const a = session({ abort: error }), b = session(action === 'commit' ? { lost } : { rollback: lost });
    const shouldRetry = vi.fn(() => true), onRetry = vi.fn();
    await expect(withTransactionRetry(a.db, async () => {
      await expect(withPostgresClientTransaction(b.pool, async client => client.query('INSERT INTO audit VALUES (1)'),
        { finish: action === 'commit' ? 'commit' : 'release-locks' })).rejects.toBe(lost);
    }, { ...policy, shouldRetry, onRetry })).rejects.toBe(error);
    expect(b.counts.writes).toBe(action === 'commit' ? 1 : 0);
    expect(shouldRetry).not.toHaveBeenCalled();
    expect(onRetry).not.toHaveBeenCalled();
  });

  it.each(['static', 'dynamic'])('allows an acknowledged lock-only check with %s finish', async mode => {
    const a = session({ abort: conflict() }), b = session();
    const onRetry = vi.fn();
    await withTransactionRetry(a.db, async tx => {
      await withPostgresClientTransaction(b.pool, async () => true,
        { finish: mode === 'static' ? 'release-locks' : () => 'release-locks' });
      await write(tx);
    }, { ...policy, onRetry });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(b.counts).toMatchObject({ opened: 2, committed: 0, released: 2 });
    expect(a.counts.writes).toBe(1);
  });

  it('allows a retry after a native callback failed and its rollback was acknowledged', async () => {
    const a = session(), b = session();
    const error = conflict(), onRetry = vi.fn();
    let calls = 0;
    await withTransactionRetry(a.db, async tx => {
      await withPostgresClientTransaction(b.pool, async client => {
        await client.query('INSERT INTO audit VALUES (1)');
        if (++calls === 1) throw error;
      });
      await write(tx);
    }, { ...policy, onRetry });
    expect(onRetry).toHaveBeenCalledExactlyOnceWith(1, error);
    expect(a.counts.writes).toBe(1);
    expect(b.counts).toEqual({ opened: 2, committed: 1, writes: 1, released: 2 });
  });

  it('does not clear a committed sibling when a separate lock-only check ends', async () => {
    const error = conflict();
    const a = session({ abort: error }), b = session();
    await expect(withTransactionRetry(a.db, async () => {
      await runInTransaction(b.db, () => write(b.db));
      await withPostgresClientTransaction(b.pool, async () => undefined, { finish: 'release-locks' });
    }, policy)).rejects.toBe(error);
    expect(b.counts.writes).toBe(1);
  });

  it('blocks onRetry when an independent writer starts inside the predicate', async () => {
    const error = conflict();
    const a = session({ abort: error }), b = session();
    const onRetry = vi.fn();
    let child: Promise<unknown> | undefined;
    await expect(withTransactionRetry(a.db, tx => write(tx), {
      ...policy, onRetry,
      shouldRetry() {
        child = runInTransaction(b.db, () => write(b.db));
        return true;
      },
    })).rejects.toBe(error);
    await child;
    expect(onRetry).not.toHaveBeenCalled();
    expect(a.counts.opened).toBe(1);
    expect(b.counts.writes).toBe(1);
  });

  it('preserves the inner retry budget but prevents a custom predicate replaying the parent', async () => {
    const error = conflict();
    const a = session({ abort: error }), b = session({ abort: conflict() });
    const parentRetry = vi.fn(), nestedRetry = vi.fn();
    await expect(withTransactionRetry(a.db,
      () => withTransactionRetry(b.db, tx => write(tx), { ...policy, onRetry: nestedRetry }),
      { ...policy, onRetry: parentRetry, shouldRetry: () => true })).rejects.toBe(error);
    expect(nestedRetry).toHaveBeenCalledTimes(1);
    expect(parentRetry).not.toHaveBeenCalled();
    expect(b.counts).toMatchObject({ opened: 2, writes: 1 });
  });

  it('rechecks independent work started by onRetry before beginning the next attempt', async () => {
    const error = conflict();
    const a = session({ abort: error }), b = session();
    let child: Promise<unknown> | undefined;
    await expect(withTransactionRetry(a.db, tx => write(tx), {
      ...policy,
      onRetry() { child = runInTransaction(b.db, () => write(b.db)); },
    })).rejects.toBe(error);
    await child;
    expect(a.counts.opened).toBe(1);
    expect(b.counts.writes).toBe(1);
  });

  it('does not re-enter user work if another commit landed while acquiring a retry connection', async () => {
    const error = conflict();
    const b = session();
    const a = session({ abort: error, beforeRetryBegin: () => runInTransaction(b.db, () => write(b.db)) });
    const work = vi.fn(write);
    await expect(withTransactionRetry(a.db, work, policy)).rejects.toBe(error);
    expect(work).toHaveBeenCalledTimes(1);
    expect(a.counts).toEqual({ opened: 2, committed: 0, writes: 0, released: 2 });
    expect(b.counts.writes).toBe(1);
  });
});
