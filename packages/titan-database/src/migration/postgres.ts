import { createHash } from 'node:crypto';
import { CompiledQuery, Kysely, PostgresDialect, type PostgresPool } from 'kysely';
import type { Migration } from '@kysera/migrations';

/** Minimal SQL interface for portable migration definitions using parameterized SQL. */
export interface MigrationSqlClient {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string, values?: readonly unknown[],
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

/** Borrow an existing pool; destroying this Kysely view never closes the owner's pool. */
export function createPostgresMigrationDatabase(pool: PostgresPool): Kysely<unknown> {
  return new Kysely({ dialect: new PostgresDialect({ pool: {
    options: pool.options,
    connect: () => pool.connect(),
    end: async () => {},
  } }) });
}

/** Queries stay on the runner's pinned connection/transaction. */
export function migrationSqlClient<DB>(db: Kysely<DB>): MigrationSqlClient {
  return {
    async query<R extends Record<string, unknown>>(text: string, values: readonly unknown[] = []) {
      const result = await db.executeQuery<R>(CompiledQuery.raw(text, [...values]));
      return { rows: result.rows, rowCount: result.numAffectedRows === undefined ? result.rows.length : Number(result.numAffectedRows) };
    },
  };
}

/** A raw SQL migration can be applied on a connection with any current schema. */
export interface SqlMigration extends Migration {
  up: <DB>(db: Kysely<DB>) => Promise<void>;
  down?: <DB>(db: Kysely<DB>) => Promise<void>;
}

/** Content-based integrity for SQL definitions, independent of transpilation or closures. */
export function defineSqlMigration(name: string, up: string, down?: string): SqlMigration {
  // The runner owns the transaction. SQL migrations need no application schema.
  const statement = (text: string) => async <DB>(db: Kysely<DB>): Promise<void> => {
    await migrationSqlClient(db).query(text);
  };
  return {
    name,
    checksum: createHash('sha256').update(JSON.stringify([up, down ?? null])).digest('hex'),
    up: statement(up),
    ...(down === undefined ? {} : { down: statement(down) }),
  };
}
