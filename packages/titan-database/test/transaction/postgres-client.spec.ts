import { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { withPostgresClientTransaction } from '../../src/exports/transaction.js';

function session(query: (sql: string) => string) {
  const release = vi.fn();
  const commands: string[] = [];
  const client = {
    release,
    query: async (sql: string) => {
      commands.push(sql);
      return { command: query(sql) };
    },
  };
  return { pool: { connect: async () => client } as unknown as Pool, release, commands };
}

describe('independent PostgreSQL clients', () => {
  it('rejects an unconfirmed BEGIN before invoking the operation', async () => {
    const { pool, commands, release } = session(() => 'UNKNOWN');
    const work = vi.fn(async () => 1);
    await expect(withPostgresClientTransaction(pool, work)).rejects.toThrow('did not confirm BEGIN');
    expect(work).not.toHaveBeenCalled();
    expect(commands).toEqual(['BEGIN']);
    expect(release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('discards the session on a mismatched rollback reply after a callback error', async () => {
    const failure = new Error('work');
    const { pool, commands, release } = session(sql => sql === 'ROLLBACK' ? 'UNKNOWN' : sql);
    await expect(withPostgresClientTransaction(pool, async () => { throw failure; }))
      .rejects.toMatchObject({ errors: [failure, { message: 'PostgreSQL did not confirm ROLLBACK' }] });
    expect(commands).toEqual(['BEGIN', 'ROLLBACK']);
    expect(release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('returns the original error and recycles only after a confirmed rollback', async () => {
    const { pool, commands, release } = session(sql => sql);
    const failure = new Error('work');
    await expect(withPostgresClientTransaction(pool, async () => { throw failure; })).rejects.toBe(failure);
    expect(commands).toEqual(['BEGIN', 'ROLLBACK']);
    expect(release).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('preserves both errors and discards a session whose rollback failed', async () => {
    const first = new Error('operation');
    const second = new Error('rollback');
    const { pool, commands, release } = session(sql => {
      if (sql === 'ROLLBACK') throw second;
      return sql;
    });
    await expect(withPostgresClientTransaction(pool, async () => { throw first; }))
      .rejects.toMatchObject({ errors: [first, second] });
    expect(commands).toEqual(['BEGIN', 'ROLLBACK']);
    expect(release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it.each(['BEGIN', 'COMMIT', 'ROLLBACK'])('does not replay a lost %s', async lost => {
    const { pool, commands, release } = session(sql => {
      if (sql === lost) throw new Error('lost response');
      return sql;
    });
    const work = vi.fn(async () => 1);
    await expect(withPostgresClientTransaction(pool, work, {
      finish: lost === 'ROLLBACK' ? 'release-locks' : 'commit',
    })).rejects.toThrow('lost response');
    expect(work).toHaveBeenCalledTimes(lost === 'BEGIN' ? 0 : 1);
    expect(commands).toEqual(lost === 'BEGIN' ? ['BEGIN'] : ['BEGIN', lost]);
    expect(release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('cannot return success for a rolled-back commit', async () => {
    const { pool, release } = session(sql => sql === 'COMMIT' ? 'ROLLBACK' : sql);
    await expect(withPostgresClientTransaction(pool, async () => true)).rejects.toThrow('did not confirm COMMIT');
    expect(release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it.skipIf(!process.env.TEST_DATABASE_URL)('uses a separate backend and releases locks without committing', async () => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2, connectionTimeoutMillis: 3000 });
    try {
      await withPostgresClientTransaction(pool, async outer => {
        const id = (await outer.query('SELECT pg_backend_pid() AS id')).rows[0].id;
        const result = await withPostgresClientTransaction(pool, async inner => {
          const state = (await inner.query("SELECT pg_backend_pid() AS id, current_setting('transaction_isolation') AS level")).rows[0];
          expect(state.level).toBe('read committed');
          expect(state.id).not.toBe(id);
          await inner.query('CREATE TEMP TABLE titan_lock_only (id int)');
          return { changed: false };
        }, { isolationLevel: 'read committed', finish: row => row.changed ? 'commit' : 'release-locks' });
        expect(result.changed).toBe(false);
        expect((await pool.query("SELECT to_regclass('pg_temp.titan_lock_only') AS name")).rows[0].name).toBeNull();
      });
      await expect(withPostgresClientTransaction(pool, async client => {
        await client.query('SELECT 1 / 0').catch(() => undefined);
      })).rejects.toThrow('did not confirm COMMIT');
    } finally {
      await pool.end();
    }
  });
});
