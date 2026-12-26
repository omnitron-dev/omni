import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Kysely, SqliteDialect, sql } from 'kysely';
import Database from 'better-sqlite3';
import { createExecutorSync } from '@kysera/executor';
import { TransactionAwareRepository } from '../../src/repository/transaction-aware.repository.js';
import { getCurrentTransaction, getExecutor, getTransactionContext, runInTransaction } from '../../src/transaction/transaction.context.js';

class Records extends TransactionAwareRepository<unknown, 'records'> {
  constructor(db: Kysely<unknown>) { super(db, 'records'); }
  scope() { return { active: this.inTransaction, transaction: this.transaction, executor: this.executor }; }
}

describe('ambient transaction connection boundaries', () => {
  let first: Kysely<unknown>;
  let second: Kysely<unknown>;
  const makeDb = () => new Kysely<unknown>({ dialect: new SqliteDialect({ database: new Database(':memory:') }) });
  beforeEach(async () => {
    first = makeDb(); second = makeDb();
    for (const db of [first, second]) await sql`create table records (value text)`.execute(db);
  });
  afterEach(async () => { await first.destroy(); await second.destroy(); });
  const rows = async (db: Kysely<unknown>) => (await sql<{ value: string }>`select value from records`.execute(db)).rows.map(row => row.value);

  it('reports the transaction owned by each repository even under an unrelated nested call', async () => {
    const a = new Records(first);
    const b = new Records(second);
    await runInTransaction(first, async () => {
      const outer = getCurrentTransaction();
      expect(a.scope().transaction).toBe(outer);
      expect(b.scope()).toEqual({ active: false, transaction: undefined, executor: second });
      await runInTransaction(second, async () => {
        expect(a.scope().transaction).toBe(outer);
        expect(b.scope().transaction).toBe(getCurrentTransaction());
        expect(getCurrentTransaction()).not.toBe(outer);
      });
    });
    expect(a.scope().active).toBe(false);
  });

  it('retains the schema, native transforms and Kysera interceptors without leaving the transaction', async () => {
    await sql`attach database ':memory:' as tenant`.execute(first);
    await sql`create table tenant.records (value text)`.execute(first);
    const db = first.withTables<{ records: { value: string } }>();
    let native = 0;
    let intercepts = 0;
    const scoped = createExecutorSync(db, [{
      name: 'counter', version: '1.0.0',
      interceptQuery(qb) { intercepts++; return qb; },
    }]).withSchema('tenant').withPlugin({
      transformQuery({ node }) { native++; return node; },
      async transformResult({ result }) { return result; },
    });
    await expect(runInTransaction(db, async () => {
      const bound = getExecutor(scoped);
      expect(bound).toBe(getExecutor(scoped));
      await bound.insertInto('records').values({ value: 'temporary' }).execute();
      expect(intercepts).toBe(1);
      expect(native).toBe(1);
      expect(await rows(getExecutor(first))).toEqual([]);
      expect(await bound.selectFrom('records').selectAll().execute()).toEqual([{ value: 'temporary' }]);
      throw new Error('undo tenant insert');
    })).rejects.toThrow('undo tenant insert');
    expect(await scoped.selectFrom('records').selectAll().execute()).toEqual([]);
  });

  it('keeps independent databases separate and restores their enclosing contexts', async () => {
    await expect(runInTransaction(first, async () => {
      const outer = getExecutor(first);
      expect(getExecutor(second)).toBe(second);
      await sql`insert into records values ('first')`.execute(getExecutor(first));
      await runInTransaction(second, async () => {
        expect(getExecutor(first)).toBe(outer);
        expect(getExecutor(second)).not.toBe(second);
        await sql`insert into records values ('second')`.execute(getExecutor(second));
      }, { connectionName: 'audit' });
      expect(getExecutor(first)).toBe(outer);
      throw new Error('rollback first only');
    })).rejects.toThrow('rollback first only');
    expect(await rows(first)).toEqual([]);
    expect(await rows(second)).toEqual(['second']);
    expect(getTransactionContext()).toBeUndefined();
  });

  it('rejects SQLite per-transaction isolation before the callback', async () => {
    let entered = false;
    await expect(runInTransaction(first, async () => { entered = true; }, { isolationLevel: 'read committed' }))
      .rejects.toThrow('SQLite does not support selecting isolation');
    expect(entered).toBe(false);
  });

  it('uses a savepoint for the same database, including a schema/plugin view', async () => {
    await runInTransaction(first, async () => {
      await sql`insert into records values ('retained')`.execute(getExecutor(first));
      await expect(runInTransaction(first.withSchema('main'), async () => {
        expect(getTransactionContext()?.depth).toBe(2);
        await sql`insert into records values ('discarded')`.execute(getExecutor(first));
        throw new Error('nested failure');
      })).rejects.toThrow('nested failure');
      expect(getTransactionContext()?.depth).toBe(1);
      await sql`insert into records values ('continued')`.execute(getExecutor(first));
    });
    expect(await rows(first)).toEqual(['retained', 'continued']);
  });
});
