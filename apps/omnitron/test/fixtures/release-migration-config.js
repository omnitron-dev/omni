import { CompiledQuery, Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { createMigrationHistory, defineMigrationConfig } from '@omnitron-dev/omnitron/migration';

const host = process.env.OMNITRON_TEST_RELEASE_SOCKET;
const database = process.env.QA_RELEASE_DATABASE;
const system = process.env.QA_RELEASE_SYSTEM;
if (!host?.startsWith('/') || !['qa_release', 'postgres'].includes(database) || !/^\d+$/.test(system ?? ''))
  throw Error('Missing private release fixture');

async function trace(db, step, count) {
  const { rows: [session] } = await sql`select pg_backend_pid() as pid, current_setting('transaction_read_only') = 'on' as readonly`.execute(db);
  console.log('fixture ' + JSON.stringify({ step, count, ...session }));
}

async function connect() {
  // Retire every released connection. Only a truly pinned session can
  // produce the same backend PID for both verifications and the write.
  const pool = new Pool({ host, port: 55488, user: 'qa_migration', database, ssl: false, maxUses: 1,
    connectionTimeoutMillis: 5000, options: database === 'postgres' ? '-c default_transaction_read_only=on' : '' });
  const db = new Kysely({ dialect: new PostgresDialect({ pool, async onCreateConnection(connection) {
    const { rows: [identity] } = await connection.executeQuery(CompiledQuery.raw(`
      select current_database() as db, system_identifier::text as cluster,
        current_user = 'qa_migration' and inet_server_addr() is null and inet_client_addr() is null
        and current_setting('listen_addresses') = '' and current_setting('port') = '55488' as local_only
      from pg_catalog.pg_control_system()`));
    if (!identity.local_only || identity.db !== database || identity.cluster !== system) throw Error('Unexpected PostgreSQL fixture');
    console.log('fixture ' + JSON.stringify({ step: 'connected' }));
  } }) });
  return { db, close: async () => { await db.destroy(); console.log('fixture ' + JSON.stringify({ step: 'closed' })); } };
}

export function configuration(other) {
  const tableName = other ? 'qa_second_history' : 'qa_release_history';
  const history = createMigrationHistory({ tableName, checksumColumn: 'checksum', orderColumn: 'execution_order' });
  return defineMigrationConfig({
    name: tableName, connect,
    options: {
      transactionMode: other ? 'batch' : 'migration',
      history: {
        ...history,
        async read(db) {
          const rows = await history.read(db);
          await trace(db, 'read', rows.length);
          return rows;
        },
        async setup(db) {
          await trace(db, 'setup');
          await history.setup(db);
        },
      },
    },
    migrations: [{
      name: '001_probe', checksum: other ? 'second-v1' : 'fixture-v1',
      async up(db) {
        await trace(db, 'up');
        const table = sql.table(other ? 'public.qa_second_probe' : 'public.qa_release_probe');
        await sql`create table ${table} (pid integer not null)`.execute(db);
        await sql`insert into ${table} select pg_backend_pid()`.execute(db);
      },
    }],
  });
}

export default configuration(false);
