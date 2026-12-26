import type { Pool, PoolClient } from 'pg';
import type { TransactionIsolationLevel } from '../database.types.js';

type Finish = 'commit' | 'release-locks';
export interface PostgresClientTransactionOptions<T> {
  isolationLevel?: TransactionIsolationLevel;
  /** Roll back a lock-only check. The callback must not retain its client. */
  finish?: Finish | ((result: T) => Finish);
}

const beginSql: Record<TransactionIsolationLevel, string> = {
  'read committed': 'BEGIN ISOLATION LEVEL READ COMMITTED',
  'read uncommitted': 'BEGIN ISOLATION LEVEL READ UNCOMMITTED',
  'repeatable read': 'BEGIN ISOLATION LEVEL REPEATABLE READ',
  serializable: 'BEGIN ISOLATION LEVEL SERIALIZABLE',
};

/**
 * Borrow a separate PostgreSQL session for native pg operations that must
 * observe committed state independently of an ambient Kysely transaction.
 * Never retry a callback or an unacknowledged COMMIT.
 */
export async function withPostgresClientTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
  options: PostgresClientTransactionOptions<T> = {},
): Promise<T> {
  const { isolationLevel, finish = 'commit' } = options;
  if (isolationLevel !== undefined && !Object.hasOwn(beginSql, isolationLevel)) {
    throw new TypeError('Invalid PostgreSQL isolation level');
  }
  const client = await pool.connect();
  let reusable = false;
  const confirm = async (command: 'BEGIN' | 'COMMIT' | 'ROLLBACK', text: string = command) => {
    const reply = await client.query(text);
    if (reply.command !== command) throw new Error('PostgreSQL did not confirm ' + command);
  };
  try {
    await confirm('BEGIN', isolationLevel === undefined ? 'BEGIN' : beginSql[isolationLevel]);
    let result: T;
    let action: Finish;
    try {
      result = await work(client);
      action = typeof finish === 'function' ? finish(result) : finish;
      if (action !== 'commit' && action !== 'release-locks') throw new TypeError('Invalid transaction finish');
    } catch (error) {
      try {
        await confirm('ROLLBACK');
        reusable = true;
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'PostgreSQL transaction and rollback failed', { cause: rollbackError });
      }
      throw error;
    }
    // PostgreSQL answers COMMIT with ROLLBACK after a swallowed statement error.
    await confirm(action === 'commit' ? 'COMMIT' : 'ROLLBACK');
    reusable = true;
    return result;
  } finally {
    client.release(!reusable);
  }
}
