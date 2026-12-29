import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { Client } from 'pg';
import { sql, type Kysely } from 'kysely';
import { prepareMigrationConfiguration } from '../migration/configuration.js';
import type { MigrationConfig } from '../migration/index.js';
import { assertReleaseLedger, validateReleaseLedgers } from '../project/release-ledger.js';

/** A fresh session on the retained endpoint must be visible to the actual
 * application connection. Matching names on two servers are insufficient. */
async function assertDatabase(db: Kysely<unknown>, url: string, database: string) {
  const name = 'migration-' + randomUUID();
  const probe = new Client({ connectionString: url, application_name: name, connectionTimeoutMillis: 10_000 });
  try {
    await probe.connect();
    const { rows } = await probe.query<{ pid: number }>('select pg_backend_pid() as pid');
    const check = await sql<{ matches: boolean }>`select exists(
      select 1 from pg_catalog.pg_stat_activity where pid = ${rows[0]!.pid}
      and application_name = ${name} and usename = current_user
      and datname = current_database() and datname = ${database}
    ) as matches`.execute(db);
    if (check.rows[0]?.matches !== true) throw Error('Application connection differs from the reviewed database');
  } finally { await probe.end(); }
}

async function run() {
  const file = process.argv[2], url = process.env['DATABASE_URL'];
  if (!file || !url) throw Error('Missing migration binding');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 513 * 1024) throw Error('Migration input exceeds the limit');
    chunks.push(chunk);
  }
  const { ledger, verifyOnly, confirmation } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const [expected] = validateReleaseLedgers([ledger]);
  if (!expected || !file.endsWith('/' + expected.program) || typeof verifyOnly !== 'boolean' ||
      typeof confirmation !== 'string' || !/^[a-f0-9-]{36}$/.test(confirmation))
    throw Error('Incomplete migration input');
  const entry = pathToFileURL(file);
  const api: typeof import('../migration/index.js') =
    await import(pathToFileURL(createRequire(entry).resolve('@omnitron-dev/omnitron/migration')).href);
  const config: MigrationConfig = (await import(entry.href)).default;
  const prepared = await prepareMigrationConfiguration(config);
  const connection = await prepared.connect();
  try {
    await connection.db.connection().execute(async db => {
      await assertDatabase(db, url, expected.database);
      // Pin verify/up/verify to this session. The public API closes borrowed
      // handles after each operation, the outer finally closes the actual pool.
      const on = (session: Kysely<unknown>) => ({ ...prepared, connect: async () => ({ db: session, close: async () => {} }) });
      const verify = (phase: 'before' | 'after') => db.transaction().setAccessMode('read only').execute(async tx => {
        // Only inspection already owns a read-only transaction. Batch mode
        // must still own its own write transaction on up.
        const result = await api.executeMigrationOperation({
          ...on(tx), options: { ...prepared.options, transactionMode: 'migration' },
        }, { action: 'verify' });
        const definitions = prepared.migrations.map(({ name, checksum }) => ({ name, checksum }));
        assertReleaseLedger(expected, { ...result, definitions }, phase);
      });
      await verify('before');
      if (verifyOnly) return;
      if (expected.pending.length) {
        const { operation, result } = await api.executeMigrationOperation(on(db), { action: 'up' });
        if (operation !== 'up' || !result || result.dryRun !== false || !Array.isArray(result.failed) ||
            result.failed.length || !Array.isArray(result.executed) || result.executed.length !== expected.pending.length ||
            expected.pending.some(({ name }, index) => name !== result.executed[index]))
          throw Error('The engine did not apply exactly the approved migrations');
      }
      await verify('after');
    });
  } finally { await connection.close(); }
  console.log('verified ' + confirmation);
}

// A config may exit early. Only a final confirmation authorizes success.
run().catch(() => {
  console.error('Release migration binding, ledger check or execution failed');
  process.exitCode = 1;
});
