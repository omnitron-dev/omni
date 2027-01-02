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

## Measuring completed queries

Set `slowQueryThresholdMs` on `TitanDatabaseModule.forRoot` or `DatabaseManager`.
The default is 500 ms. A duration exactly at the threshold counts as slow.
Zero counts every completion. Negative and non-finite thresholds are invalid.

```ts
const sample = manager.getMetrics('default');
if (sample.available) {
  const { generation, queryCount, totalQueryTime, errorCount, slowQueryCount,
    slowQueryThresholdMs, healthQueries } = sample;
  // Compare two samples only if both are available and their generations match.
}
```

`getMetrics()` returns a detached snapshot per registered pool without issuing a
query. An unknown name returns `{}`. The top-level counters include successful and
failed application calls through managed Kysely connections. Each driver execution
counts once, including transaction statements. A stream counts once when it ends,
fails or closes early. Its elapsed time includes time spent consuming rows.
`totalQueryTime` sums monotonic milliseconds from driver dispatch through settlement.
Pool wait, raw pool calls and compilation are outside this measurement.
`errorCount` and `slowQueryCount` are overlapping subsets of `queryCount`.
Counters contain no statement text, arguments, results or exception details.

`healthQueries` has the same four counters for startup, periodic, manual and
indicator probes, including `kyseraHealthCheck()`. Concurrent checks sharing
a probe count one execution. A caller timing out ends only its wait. Application
SQL identical to a probe still counts as application work.

`DatabaseHealthIndicator.check().metrics` sums these two groups separately across
the current pools and computes `averageQueryTime` from the application total and
count. Its `available` requires at least one registered pool and all registered
pools to be connected and instrumented. Treat missing or false availability as unavailable.
The opaque aggregate `generation` changes on pool replacement, restart, membership
change or `manager.resetQueryMetrics(name?)`. Omitting the name resets every pool.
Completions already in flight stay with their old counters. Pool statistics have
their own independent `resetPoolMetrics` method.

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

Enabling `retry` on `runInTransaction` allows the whole callback to run again after a serialization conflict. A nested call on the same database uses a savepoint and preserves this retry policy. Use `getExecutor(db)` for reads and writes that belong to the same transaction.

Starting an independent Titan transaction inside `runInTransaction` or Titan's `withTransactionRetry` blocks automatic replay of the enclosing callback. An independent commit can survive the outer rollback. The original error reaches the caller even if a custom retry predicate would accept it. A nested retry loop still controls its own attempts. Await all nested work.

Titan treats an independent Kysely transaction as potentially writing, including one that only ran a query. For a separate lock-only PostgreSQL check, `withPostgresClientTransaction` with `finish: 'release-locks'` permits the enclosing retry once the client confirms rollback. A pending operation or missing commit acknowledgement blocks replay.

Only the exact transaction supplied to the current retry attempt can be passed to `runWithTransaction` without blocking a retry. Sharing an adapter or connection name does not prove that identity. A savepoint in a different, inherited transaction also blocks replay.

Obtaining an executor outside the current retry attempt also blocks replay. This includes an inherited transaction returned by `getCurrentTransaction()` or `getCurrentTransaction(db)`, and a root connection returned by `getExecutor(db)` that could commit independently. The rule applies even if the caller only reads or a repository resolves the executor on its behalf. A missing transaction lookup returns `undefined` without affecting retries. Use `isInTransactionContext(db)` to check for a transaction without obtaining it. Schema and plugin views resolved through the current transaction preserve its retry policy.

This protection covers calls through Titan's `runInTransaction`, `runWithTransaction`, `@AutoTransactional`, `withTransactionRetry`, `withPostgresClientTransaction` and the two executor accessors above. It cannot track handles captured before the attempt, direct access through `getTransactionContext()`, direct driver or Kysera calls, external services or retries by the caller. For effects across databases, put the outgoing operation in the first database's transactional outbox and enforce a stable operation key in the second database.

Kysely can log a successful COMMIT or release the connection after PostgreSQL has made the write durable. Once a callback on the standard Kysely PostgreSQL adapter returns successfully, Titan only considers a direct `pg.DatabaseError` with SQLSTATE `40001` or `40P01` for replay. Even a custom predicate cannot retry an ordinary logging error bearing that code, a wrapped error, or a lost reply. The caller receives the original error and should reconcile a potentially committed operation by its durable key. A different copy of the driver may prevent recognition of a genuine server error and suppress retry.

Titan checks the transaction and its public adapter only after finalization fails. A separate copy of Kysely using the standard PostgreSQL adapter receives the same protection. Keep logging and release callbacks bounded and non-throwing. The public driver interface cannot distinguish a real PostgreSQL error propagated from a separate query in a custom hook from a failure of the transaction itself. Disable automatic retries with such hooks. Custom transaction sources that lack Kysely's transaction interface and other database adapters do not have this PostgreSQL-specific finalization check.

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

### PostgreSQL work after a migration

Use `afterMigration` on `runMigrationCli` for work such as `CREATE INDEX CONCURRENTLY` that must run outside the transaction applying a migration. Kysera holds one session advisory lock from the history check through the callback, including both halves of `redo`. The default key is `migrationLockKey(defaultDatabase)`. Every runner for that history must use the same key and a connection that preserves session identity.

```ts
import { runMigrationCli, type MigrationCliHook } from '@omnitron-dev/titan-database/migration';
import { inspectSearchIndex, buildSearchIndex } from './search-index.js';

const afterMigration: MigrationCliHook = async ({ command, client, status, readOnly }) => {
  if (!status.executed.some(row => row.name === '002_search')) return;
  let state = await inspectSearchIndex(client);
  if (!readOnly && state === 'absent') {
    await buildSearchIndex(client);
    state = await inspectSearchIndex(client);
  }
  if (command === 'status') console.log(state);
  else if (state !== 'ready') throw Error('Search index failed verification');
};

await runMigrationCli({
  migrationsDir: new URL('./migrations', import.meta.url),
  envPrefix: 'CATALOG__DATABASE',
  defaultDatabase: 'catalog',
  afterMigration,
});
```

The application supplies the two index helpers. Check the exact table, index definition, readiness and validity in PostgreSQL. An interrupted concurrent build can leave an invalid index with the expected name. Treat mismatches as failures and review repair separately.

- `up` runs the callback once after all migration commits, including when every migration was skipped. A completed `redo` also calls it once. `MigrationCliContext` exposes `executed`, `skipped` and `rolledBack` for these write commands.
- `status` and `verify` read history and invoke the callback in one repeatable-read, read-only transaction. Status can report drift. Verification requires an intact checksummed prefix and can still report pending migrations. Check `status.pending` if the application needs the entire registry applied.
- A failed verification, a failed migration, an empty `redo` and `down` never invoke the callback. The CLI rejects `reset`. Commands using a callback require locking and checksums. Mutating commands refuse unknown checksums, missing files, gaps and drift before changing history.
- Treat the callback as trusted migration code. Await all work on the borrowed `MigrationSqlClient`. Do not issue transaction or session control, release locks, alter migration history or retain the client. It expires when the callback settles.
- A callback failure sets process exit code 1. Committed migrations and any completed online statements remain applied. Inspect physical state before retrying. A new `up` skips committed migrations and runs the callback again, so make it idempotent. The CLI never retries it automatically.

### Online work between committed migrations

Both callbacks receive a borrowed Kysely instance as `context.db` and a parameterized SQL client as `context.client`. They share the locked session and the same read-only snapshot during inspection. Await every query before returning. Do not create a second pool, start a transaction, stream results or save a builder for later use. The CLI owns the connection and rejects queries from expired callbacks.

Use `afterMigrationPrefix` when a later migration depends on an online operation. For example, `002_search` creates the column, the hook builds and verifies its index, and `003_enable_search` may proceed only once that index is ready. The exported `MigrationCliPrefix` type takes the exact registry name without its file extension and a `MigrationCliHook`.

```ts
import { runMigrationCli, type MigrationCliPrefix } from '@omnitron-dev/titan-database/migration';
import { inspectSearchIndex, buildSearchIndex } from './search-index.js';

const indexPhase: MigrationCliPrefix = {
  through: '002_search',
  async run({ client }) {
    if (await inspectSearchIndex(client) === 'absent') await buildSearchIndex(client);
    if (await inspectSearchIndex(client) !== 'ready') throw Error('Search index failed verification');
  },
};

await runMigrationCli({
  migrationsDir: new URL('./migrations', import.meta.url),
  envPrefix: 'CATALOG__DATABASE',
  defaultDatabase: 'catalog',
  afterMigrationPrefix: indexPhase,
  async afterMigration({ client, status }) {
    if (status.executed.some(row => row.name === indexPhase.through) &&
        await inspectSearchIndex(client) !== 'ready') throw Error('Search index unavailable');
  },
});
```

- On `up`, the CLI checks the entire applied history, commits any missing migrations through the named entry and calls `run` outside their transactions under the same session advisory lock. It checks the lock and unchanged history before starting any remaining migrations. The callback sees the full registry status, including pending entries, and the command's progress so far. The final `afterMigration` receives the totals for the whole command.
- `run` executes once per successful passage through this point, including when the named entry or later migrations were already committed and when no migrations are pending. The CLI never rolls back later entries to reconstruct an earlier schema. The hook must verify the actual current objects and support idempotent retries.
- A failed prefix hook stops the command before the remaining migrations and `afterMigration`. Earlier commits remain durable. After inspection, use `up` to retry the hook and continue. An unknown target is rejected before any migration, including the rollback half of `redo`.
- A nonempty `redo` executes this phase on its upward pass. `down`, empty `redo`, `status` and `verify` never execute the prefix hook. Use `afterMigration` for read-only inspection on `status` and `verify`.

## Documentation

[Public API](src/index.ts) · [Connection options](src/database.types.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
