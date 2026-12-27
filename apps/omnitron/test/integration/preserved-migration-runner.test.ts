import { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { privatePostgres } from '../../../../packages/titan-database/test/migration/private-postgres.js';
import { invoke } from '../../../../packages/titan-database/test/migration/cli-fixture.js';
import { PostgresMigrationFence } from '../../src/project/preserved-postgres-fence.js';
import { hash } from '../../src/project/preserved-migration.js';

const bin = process.env['TITAN_TEST_PG_BIN'];

it.skipIf(!bin)('runs Titan verification, transactional DDL and online work under one migrator login slot', async () => {
  const cluster = privatePostgres(bin!);
  const config = await cluster.start();
  const admin = new Pool({ ...config, max: 1 });
  try {
    await admin.query(`
      create role writer login;
      create role migrator login connection limit 1;
      revoke all on database postgres from public;
      grant connect on database postgres to writer;
      create schema reserved authorization postgres;
      grant usage, create on schema public to migrator;
      alter default privileges for role migrator in schema public grant select on tables to writer`);
    const fence = new PostgresMigrationFence(admin, { database: config.database, schema: 'reserved',
      admin: config.user, migrator: 'migrator', writers: ['writer'], assertAuthority: async () => {} });
    const closed = await fence.close(await fence.initialize(hash('initial')), hash('close'));
    const window = await fence.beginMigration(closed, hash('begin'));
    vi.stubEnv('TITAN_CLI_TEST__HOST', config.host);
    vi.stubEnv('TITAN_CLI_TEST__PORT', String(config.port));
    vi.stubEnv('TITAN_CLI_TEST__USER', 'migrator');
    vi.stubEnv('TITAN_CLI_TEST__DATABASE', config.database);
    vi.stubEnv('TITAN_CLI_TEST__PASSWORD', 'fixture');
    const observed: string[] = [];
    try {
      for (const action of ['--verify', 'up', '--verify', 'up', '--verify']) {
        vi.stubEnv('PGOPTIONS', action === 'up' ? '' : '-c default_transaction_read_only=on');
        const result = await invoke([action], action === 'up' ? {
          afterMigrationPrefix: { through: '001_notes', async run(context) {
            if (context.readOnly) throw Error('Unexpected read-only migration callback');
            const { client, executed } = context;
            const { rows } = await client.query('select current_user as role, pg_backend_pid() = writer as original from notes');
            expect(rows).toEqual([{ role: 'migrator', original: executed.length === 1 }]);
            expect((await fence.read()).inFlight).toBe(1);
            if (executed.length) await client.query('create index concurrently note_writer on notes (writer)');
            observed.push(executed.length ? 'committed' : 'skipped');
          } },
        } : {});
        expect(result.code, result.logs).toBe(0);
        expect((await fence.read()).inFlight).toBe(0);
      }
      expect(observed).toEqual(['committed', 'skipped']);
      const result = await admin.query(`
        select i.indisready and i.indisvalid and i.indislive as ready,
               has_table_privilege('writer','public.notes','select') as readable
        from pg_index i where i.indexrelid='public.note_writer'::regclass`);
      expect(result.rows).toEqual([{ ready: true, readable: true }]);
    } finally {
      const final = await fence.endMigration(window, hash('end'));
      expect(await fence.drain(final, 2000)).toMatchObject({ epoch: closed.epoch, inFlight: 0 });
    }
  } finally {
    vi.unstubAllEnvs();
    try { await admin.end(); } finally { await cluster.stop(); }
  }
});
