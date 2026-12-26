# @omnitron-dev/titan-database

Database connections, typed queries and explicit migrations for Titan applications. The module integrates Kysely and Kysera with Titan's dependency injection and lifecycle.

## Capabilities

- Named PostgreSQL, MySQL and SQLite connections.
- Typed query builders, repositories, transactions and optional RLS integration.
- Migration runners with locking and checksum validation.
- Read-only PostgreSQL schema readiness checks using an existing pool.

## Quick start

```sh
pnpm add @omnitron-dev/titan-database
```

```ts
import { TitanDatabaseModule } from '@omnitron-dev/titan-database';

export function database(connection: string) {
  return TitanDatabaseModule.forRoot({
    connection: { dialect: 'postgres', connection },
  });
}
```

Pass a PostgreSQL connection URL from application configuration and add the returned module to your Titan application. Resolve `DATABASE_MANAGER` to obtain the configured connections. Install the driver required by your chosen dialect; native SQLite drivers must match the Node runtime.

## Auditing repository writes

Set `plugins.builtIn.audit.auditTable` to the journal table name. The legacy
`table` option and the `@Audit` decorator use the same name. Conflicting names
fail during initialization. Give the journal a separate table if the application
already has a domain event log. Create it through a migration before opening a
transaction, especially on MySQL where table creation commits pending work.

Kysera audits the mutation methods it wraps on a Kysera repository. Registering
an executor in Titan does not intercept direct Kysely statements, native driver
calls or arbitrary methods on a custom class. For those paths, persist the domain
record in the same transaction and test both commit and rollback.

## Transaction boundaries

Inside `runInTransaction(db, work)`, obtain the executor with `getExecutor(db)` at the point of use. A captured root connection can open a second session that waits for a row locked by the first. A repository resolves the transaction for its own database even inside an unrelated nested call. Pass the database to `getCurrentTransaction(db)` or `isInTransactionContext(db)` for the same scoping. The argument-free forms describe the innermost ambient call.

For a native PostgreSQL operation that must independently observe committed state, pass a physical `pg.Pool` to `withPostgresClientTransaction`. It checks out another client, so size the pool for both sessions. Keep reads and writes on the supplied client. Never call `release`, `BEGIN` or `COMMIT` inside the callback. A lock-only path can explicitly release locks with a rollback.

```ts
import { withPostgresClientTransaction } from '@omnitron-dev/titan-database/transaction';
import type { Pool } from 'pg';

export function checkAccount(pool: Pool, id: string) {
  return withPostgresClientTransaction(pool, async client => {
    const result = await client.query('SELECT id FROM accounts WHERE id = $1 FOR SHARE', [id]);
    return result.rowCount === 1;
  }, { isolationLevel: 'read committed', finish: 'release-locks' });
}
```

The default is to commit. A `finish` callback may choose the outcome from the returned value. A failed rollback preserves both errors and discards the client. A lost commit response leaves the result unknown. Reconcile against a durable operation key before deciding whether to retry. Keep external effects outside the retried transaction or use an outbox.

## Migrations and readiness

Apply migrations explicitly through `@omnitron-dev/titan-database/migration`. Creating the DI module does not create tables or run migrations. Use the runner's own transaction, retry and checksum options; the module's `transactionOptions` and `migrations` configuration groups are currently not applied.

For a file-based SQL migration, export the three values returned by `defineSqlMigration` as named exports. Save this example as `001_create_notes.ts`.

```ts
import { defineSqlMigration } from '@omnitron-dev/titan-database/migration';

export const { up, down, checksum } = defineSqlMigration(
  '001_create_notes',
  'CREATE TABLE notes (id bigint PRIMARY KEY)',
  'DROP TABLE notes',
);
```

`loadMigrationFiles` takes the migration name from the filename. The named `checksum` binds both SQL statements to the recorded migration. Without it, the compatibility runner hashes the JavaScript functions, which can have identical source for different SQL. Preserve the recorded checksum of each applied migration and put subsequent SQL changes in a new file.

`requirePostgresSchema` from `@omnitron-dev/titan-database/readiness` checks a declared schema contract through an existing pool. It reads metadata without applying DDL or taking ownership of that pool. Its result covers the declared requirements, not every possible difference between database schemas.

## Documentation

[Public API](src/index.ts) · [Connection options](src/database.types.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
