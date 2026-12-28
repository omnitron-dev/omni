import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import {
  getExecutor, runInTransaction, TransactionAwareRepository, withPostgresClientTransaction, withTransactionRetry,
} from '../../src/index.js';
import { privatePostgres } from '../migration/private-postgres.js';

const bin = process.env['TITAN_TEST_PG_BIN'];

// Deliberately ignore TEST_DATABASE_URL. This suite creates a private temporary
// cluster with no TCP listener. Single-client pools own distinct sessions.
describe.skipIf(!bin)('independent transaction retry boundary', () => {
  const cluster = privatePostgres(bin!);
  type Ledger = { mutations: { note: string; reject_at_commit: boolean } };
  class LedgerRepository extends TransactionAwareRepository<Ledger, 'mutations'> {}
  let first: Kysely<Ledger>;
  let second: Kysely<Ledger>;
  let native: Pool;
  let observedDatabase: Kysely<unknown>;
  const failure = Object.assign(new Error('audit sink failed'), { code: '40001' });
  let observed = 0;

  beforeAll(async () => {
    const config = { ...await cluster.start(), max: 1, connectionTimeoutMillis: 2000 };
    first = new Kysely({ dialect: new PostgresDialect({ pool: new Pool(config) }) });
    native = new Pool(config);
    second = new Kysely({ dialect: new PostgresDialect({ pool: native }) });
    observedDatabase = new Kysely({
      dialect: new PostgresDialect({ pool: new Pool(config) }),
      log(event) {
        if (event.level === 'query' && event.query.sql === 'commit' && ++observed === 1) throw failure;
      },
    });
    await sql`CREATE TABLE mutations (note text NOT NULL, reject_at_commit boolean NOT NULL)`.execute(first);
    await sql`CREATE FUNCTION reject_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'synthetic conflict at COMMIT' USING ERRCODE = '40001';
      END;
    $$`.execute(first);
    await sql`CREATE CONSTRAINT TRIGGER defer_conflict AFTER INSERT ON mutations
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.reject_at_commit)
      EXECUTE FUNCTION reject_write()`.execute(first);
  });

  afterAll(async () => {
    try { await Promise.all([first?.destroy(), second?.destroy(), observedDatabase?.destroy()]); }
    finally { await cluster.stop(); }
  });

  async function rows(label: string) {
    return (await sql<{ note: string }>`SELECT note FROM mutations WHERE note = ${label}`.execute(first)).rows;
  }

  it.each(['inherited', 'autocommit'])('does not replay a repository write through an %s connection', async mode => {
    const note = 'repository-' + mode;
    const other = new LedgerRepository(second, 'mutations');
    let attempts = 0;
    const run = async () => {
      await expect(runInTransaction(first, async () => {
        await other.create({ note, reject_at_commit: false });
        await sql`INSERT INTO mutations VALUES (${'parent-' + note}, ${++attempts === 1})`.execute(getExecutor(first));
      }, { retry: 2 })).rejects.toMatchObject({ code: '40001' });
    };
    // Catch the failure before leaving the inherited transaction so its
    // independent effect commits and remains observable from the first pool.
    if (mode === 'inherited') await runInTransaction(second, run);
    else await run();
    expect(await rows(note)).toHaveLength(1);
    expect(await rows('parent-' + note)).toHaveLength(0);
    expect(attempts).toBe(1);
  });

  it('retries a repository mutation through a local schema view', async () => {
    const note = 'repository-local';
    const own = new LedgerRepository(first.withSchema('public'), 'mutations');
    let attempts = 0;
    await runInTransaction(first, async () => {
      await own.create({ note, reject_at_commit: ++attempts === 1 });
    }, { retry: 2 });
    expect(attempts).toBe(2);
    expect(await rows(note)).toHaveLength(1);
  });

  it.each(['kysely', 'savepoint', 'native'] as const)('does not replay a committed %s sibling', async kind => {
    let calls = 0;
    const independent = async () => runInTransaction(second, async () => {
      await sql`INSERT INTO mutations VALUES (${kind}, false)`.execute(getExecutor(second));
    });
    await expect(runInTransaction(first, async () => {
      calls++;
      if (kind === 'native') {
        await withPostgresClientTransaction(native, async client => {
          await client.query('INSERT INTO mutations VALUES ($1, false)', [kind]);
        });
      } else if (kind === 'savepoint') {
        await runInTransaction(first.withSchema('public'), independent);
      } else await independent();
      await sql`INSERT INTO mutations VALUES (${'parent-' + kind}, ${calls === 1})`.execute(getExecutor(first));
    }, { retry: 2 })).rejects.toMatchObject({ code: '40001' });
    expect(calls).toBe(1);
    expect(await rows(kind)).toHaveLength(1);
    expect(await rows('parent-' + kind)).toHaveLength(0);
  });

  it('vetoes a custom policy only in the enclosing retry scope', async () => {
    let outer = 0, inner = 0, retries = 0;
    await expect(withTransactionRetry(first, async tx => {
      outer++;
      await withTransactionRetry(second, async other => {
        inner++;
        await sql`INSERT INTO mutations VALUES ('nested', ${inner === 1})`.execute(other);
      }, { maxAttempts: 2, delayMs: 0 });
      await sql`INSERT INTO mutations VALUES ('direct', ${outer === 1})`.execute(tx);
    }, { maxAttempts: 2, delayMs: 0, shouldRetry: () => true, onRetry: () => { retries++; } }))
      .rejects.toMatchObject({ code: '40001' });
    expect([outer, inner, retries]).toEqual([1, 2, 0]);
    expect(await rows('nested')).toHaveLength(1);
    expect(await rows('direct')).toHaveLength(0);
  });

  it('does not mistake a logging error after COMMIT for a server serialization failure', async () => {
    await expect(runInTransaction(observedDatabase, async () => {
      await sql`INSERT INTO mutations VALUES ('observed', false)`.execute(getExecutor(observedDatabase));
    }, { retry: 2 })).rejects.toBe(failure);
    expect(observed).toBe(1);
    expect(await rows('observed')).toHaveLength(1);
  });

  it('still retries a server 40001 at COMMIT for one database with a savepoint', async () => {
    let calls = 0;
    await runInTransaction(first, async () => {
      calls++;
      await runInTransaction(first.withSchema('public'), async () => {
        await sql`INSERT INTO mutations VALUES ('safe', ${calls === 1})`.execute(getExecutor(first));
      });
    }, { retry: 2 });
    expect(calls).toBe(2);
    expect(await rows('safe')).toHaveLength(1);
  });
});
