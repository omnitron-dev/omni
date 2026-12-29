import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { privatePostgres } from '../../../../packages/titan-database/test/migration/private-postgres.js';
import { validateReleaseLedgers } from '../../src/project/release-ledger.js';
import type { ReleaseMigrationLedger } from '../../src/shared/dto/project.js';

// Only accept the binaries. The test always creates its own cluster and never
// connects to a caller-provided socket, database URL or TCP endpoint.
const bin = process.env['TITAN_TEST_PG_BIN'];
const root = resolve(import.meta.dirname, '../..');
const worker = join(root, 'src/services/release-migration-worker.ts');
const port = 55488, user = 'qa_migration', database = 'qa_release';
const program = 'test/fixtures/release-migration-config.js';
const other = 'test/fixtures/release-migration-other.js';
interface Trace { step: string; pid?: number; readonly?: boolean; count?: number }

function privateSocket(directory: string) {
  if (!isAbsolute(directory) || !process.getuid) throw Error('An explicit private Unix socket directory is required');
  const stat = lstatSync(directory), endpoint = lstatSync(join(directory, '.s.PGSQL.' + port));
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700 ||
      !endpoint.isSocket() || endpoint.uid !== stat.uid) throw Error('Expected an owned 0700 PostgreSQL socket directory');
  return realpathSync(directory);
}

async function empty(db: Client) {
  const result = await db.query("select count(*)::int as n from pg_catalog.pg_class where relnamespace = 'public'::regnamespace");
  expect(result.rows).toEqual([{ n: 0 }]);
}

async function inspect(client: Client, host: string, target: string, version: string,
  databases = ['postgres', database]): Promise<string> {
  const { rows: [identity] } = await client.query(`
    select system_identifier::text as system, current_setting('unix_socket_directories') as socket,
      current_database() = $1 and current_user = 'qa_migration'
      and inet_server_addr() is null and inet_client_addr() is null
      and current_setting('server_version_num') = $2 and current_setting('port') = '55488'
      and current_setting('listen_addresses') = '' and current_setting('transaction_read_only') = 'on'
      and extract(epoch from now()) - (system_identifier >> 32) between 0 and 7200
      and (select array_agg(datname::text order by datname) from pg_catalog.pg_database where not datistemplate)
        = $3::text[] as isolated
    from pg_catalog.pg_control_system()`, [target, version, databases]);
  if (identity?.isolated !== true || realpathSync(identity.socket) !== host || !/^\d+$/.test(identity.system))
    throw Error('Use a newly initialized, private QA release cluster');
  await empty(client);
  return identity.system;
}

function invoke(host: string, system: string, ledger: ReleaseMigrationLedger,
  options: { verifyOnly?: boolean; wrongDatabase?: boolean; wrongProgram?: boolean; fail?: boolean } = {}) {
  expect(privateSocket(host)).toBe(host);
  const confirmation = randomUUID();
  const url = 'postgresql:///' + database + '?' + new URLSearchParams({ host, port: String(port), user });
  const parsed = new Client({ connectionString: url });
  expect([parsed.host, parsed.port, parsed.user, parsed.database]).toEqual([host, port, user, database]);
  const script = join(root, options.wrongProgram ? other : ledger.program);
  const result = spawnSync(process.execPath, ['--import', 'tsx', worker, script], {
    cwd: root, timeout: 15_000, encoding: 'utf8', maxBuffer: 64 * 1024,
    env: { DATABASE_URL: url, TSX_DISABLE_CACHE: '1', OMNITRON_TEST_RELEASE_SOCKET: host,
      QA_RELEASE_SYSTEM: system, QA_RELEASE_DATABASE: options.wrongDatabase ? 'postgres' : database },
    input: JSON.stringify({ ledger, verifyOnly: options.verifyOnly ?? false, confirmation }),
  });
  if (result.error) throw result.error;
  const lines = result.stdout.trimEnd().split('\n');
  expect(result.status, result.stderr).toBe(options.fail ? 1 : 0);
  if (options.fail) {
    expect(result.stderr).toContain('Release migration binding, ledger check or execution failed');
    expect(result.stdout).not.toContain('verified ' + confirmation);
  } else {
    expect(lines.at(-1)).toBe('verified ' + confirmation);
  }
  const events: Trace[] = lines.filter(line => line.startsWith('fixture ')).map(line => JSON.parse(line.slice(8)));
  if (options.wrongProgram) expect(events).toEqual([]);
  else {
    expect(events.filter(e => e.step === 'connected')).toHaveLength(1);
    expect(events.at(-1)?.step).toBe('closed');
  }
  return events.filter(event => event.pid !== undefined);
}

describe.skipIf(!bin)('release migration worker', () => {
  const cluster = privatePostgres(bin!);
  let host: string, version: string, system: string;
  beforeAll(async () => {
    if (!bin || !isAbsolute(bin)) throw Error('Expected the private PostgreSQL 17 binary directory');
    const release = execFileSync(join(bin, 'postgres'), ['--version'], { encoding: 'utf8' });
    const minor = /^postgres \(PostgreSQL\) 17\.(\d{1,4})\b/.exec(release)?.[1];
    if (!minor) throw Error('Expected PostgreSQL 17');
    version = '17' + minor.padStart(4, '0');
    host = privateSocket((await cluster.start({ port, user })).host);
    // Creating a database copies the template on disk. Keep this separate
    // from the short read-only probes and the worker execution deadline.
    const setup = new Client({ host, port, user, database: 'postgres', ssl: false, connectionTimeoutMillis: 5000,
      options: '-c default_transaction_read_only=on -c statement_timeout=30000' });
    try {
      await setup.connect();
      system = await inspect(setup, host, 'postgres', version, ['postgres']);
      await setup.query('set default_transaction_read_only = off');
      await setup.query('create database qa_release');
    } finally { await setup.end(); }
  }, 60_000);
  afterAll(() => cluster.stop());

  it('pins verification, migration and confirmation to a private PostgreSQL session and the approved program',
    () => verifyPrograms(host, version, system), 60_000);
});

async function verifyPrograms(host: string, version: string, system: string) {
  const client = (name: string) => new Client({ host, port, user, database: name, ssl: false, connectionTimeoutMillis: 5000,
    options: '-c default_transaction_read_only=on -c statement_timeout=5000' });
  const target = client(database), control = client('postgres');
  try {
    await control.connect();
    await target.connect();
    expect(await inspect(target, host, database, version)).toBe(system);
    expect(await inspect(control, host, 'postgres', version)).toBe(system);
    const first = { app: 'api', service: 'postgres', database, program,
      executed: [], pending: [{ name: '001_probe', checksum: 'fixture-v1' }] };
    const second = { ...first, program: other, pending: [{ name: '001_probe', checksum: 'second-v1' }] };
    const read = (count: number) => ({ step: 'read', readonly: true, count });
    expect(invoke(host, system, first, { verifyOnly: true })).toMatchObject([read(0)]);
    expect(invoke(host, system, first, { wrongDatabase: true, fail: true })).toEqual([]);
    expect(invoke(host, system, first, { wrongProgram: true, fail: true })).toEqual([]);
    expect(invoke(host, system, { ...first, pending: second.pending }, { fail: true })).toMatchObject([read(0)]);
    await empty(target);
    await empty(control);

    const apply = (ledger: ReleaseMigrationLedger) => {
      const events = invoke(host, system, ledger);
      expect(events.filter(e => e.readonly)).toMatchObject([read(0), read(1)]);
      expect(events[0]).toMatchObject(read(0));
      expect(events.at(-1)).toMatchObject(read(1));
      expect(events.filter(e => e.step === 'up')).toMatchObject([{ readonly: false }]);
      expect(new Set(events.map(e => e.pid)).size).toBe(1);
      return events[0]!.pid!;
    };
    const pid = apply(first);
    const settled = { ...first, executed: first.pending, pending: [] };
    expect(invoke(host, system, first, { fail: true })).toMatchObject([read(1)]);
    const pair = validateReleaseLedgers([settled, second]);
    expect(invoke(host, system, pair[0]!)).toMatchObject([read(1), read(1)]);
    const otherPid = apply(pair[1]!);
    expect(invoke(host, system, settled, { verifyOnly: true })).toMatchObject([read(1)]);
    expect(invoke(host, system, { ...second, executed: second.pending, pending: [] })).toMatchObject([read(1), read(1)]);
    const result = await target.query(`
      select pid, name, checksum from public.qa_release_probe cross join public.qa_release_history
      union all select pid, name, checksum from public.qa_second_probe cross join public.qa_second_history`);
    expect(result.rows).toEqual([
      { pid, ...first.pending[0] }, { pid: otherPid, ...second.pending[0] },
    ]);
    await empty(control);
  } finally {
    await Promise.all([target.end(), control.end()]);
  }
}
