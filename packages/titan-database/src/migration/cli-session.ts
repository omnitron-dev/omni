import { MigrationRunner, MigrationLockError as EngineLockError } from '@kysera/migrations';
import {
  Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection,
} from 'kysely';
import { MigrationLockError, type HardenedStatus } from './hardened-runner.js';
import { migrationSqlClient, type MigrationSqlClient } from './postgres.js';

export type MigrationCliResult = {
  readonly status: HardenedStatus;
} & (
  | { readonly command: 'status' | 'verify'; readonly readOnly: true }
  | {
      readonly command: 'up' | 'redo';
      readonly readOnly: false;
      readonly executed: readonly string[];
      readonly skipped: readonly string[];
      readonly rolledBack: readonly string[];
    }
);

/** A borrowed client, valid only until the callback settles. */
export type MigrationCliContext = MigrationCliResult & {
  readonly client: MigrationSqlClient;
  /** Query builders on the very same session. Valid only for the callback. */
  readonly db: Kysely<unknown>;
  readonly advisoryLockKey: bigint;
};

export type MigrationCliHook = (context: MigrationCliContext) => Promise<void>;

/** Online work required after an inclusive migration prefix and before
 * applying any remaining migration in the same up or redo command. */
export interface MigrationCliPrefix {
  readonly through: string;
  readonly run: MigrationCliHook;
}

/** Kysera owns the session and lock for the whole command, including both
 * halves of redo. The command runner uses this connection without relocking. */
export class MigrationCliSession extends MigrationRunner<unknown> {
  async run(readOnly: boolean, execute: (session: Kysely<unknown>) => Promise<void>): Promise<void> {
    try {
      await this.withAdvisoryLock(connection => readOnly
        ? connection.transaction().setIsolationLevel('repeatable read').setAccessMode('read only').execute(execute)
        : execute(connection));
    } catch (error) {
      if (error instanceof EngineLockError) throw new MigrationLockError(error.message, { cause: error });
      throw error;
    }
  }
}

// Do not hand the callback the runner itself. A borrowed builder, connection
// or compiled query must not outlive the hook or take ownership of the lock.
function borrowedDatabase(session: Kysely<unknown>, check: () => void) {
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery) {
      check();
      return session.getExecutor().provideConnection(async target => {
        check();
        return target.executeQuery<R>(query);
      });
    },
    streamQuery() { throw Error('Migration callbacks cannot stream a borrowed session'); },
  };
  const transaction = async () => { throw Error('Titan owns the migration transaction'); };
  return new Kysely<unknown>({ dialect: {
    createAdapter: () => new PostgresAdapter(),
    createQueryCompiler: () => new PostgresQueryCompiler(),
    createIntrospector: db => new PostgresIntrospector(db),
    createDriver: () => ({
      async init() {},
      async acquireConnection() { check(); return connection; },
      async releaseConnection() {},
      async destroy() {},
      beginTransaction: transaction,
      commitTransaction: transaction,
      rollbackTransaction: transaction,
    }),
  } });
}

export async function invokeMigrationHook(
  db: Kysely<unknown>, hook: MigrationCliHook, context: MigrationCliResult & { advisoryLockKey: bigint },
  through?: string,
): Promise<void> {
  const sql = migrationSqlClient(db);
  // A session lock can be dropped by a migration. Trying to take it again
  // would hide that gap, so inspect the bigint form of the existing lock.
  const verifySession = async () => {
    const { rows } = await sql.query(`
      select current_setting('transaction_read_only')::boolean as "readOnly"
      from pg_catalog.pg_locks
      where pid = pg_backend_pid() and locktype = 'advisory' and granted
        and mode = 'ExclusiveLock' and objsubid = 1
        and classid::bigint = (($1::bigint >> 32) & 4294967295)
        and objid::bigint = ($1::bigint & 4294967295)
    `, [context.advisoryLockKey.toString()]);
    if (rows.length !== 1 || rows[0]?.['readOnly'] !== context.readOnly)
      throw Error('The migration session lost its advisory lock or transaction mode');
  };
  let active = true;
  const borrowed = borrowedDatabase(db, () => {
    if (!active) throw Error('Migration callback session has ended');
  });
  const client = migrationSqlClient(borrowed);
  try {
    await verifySession();
    try { await hook({ ...context, client, db: borrowed }); }
    finally { active = false; }
    await verifySession();
  } catch (cause) {
    const state = context.readOnly ? 'read-only inspection failed'
      : (through ? `the prefix through ${through} is applied and its commits remain in place`
        : 'the migration phase finished and its commits remain in place') +
        '. Inspect history and online work before retrying';
    throw new Error(`Post-migration callback failed for ${context.command}: ${state}`, { cause });
  }
}
