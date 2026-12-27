import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { realpath } from 'node:fs/promises';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { invoke } from '../../../../packages/titan-database/test/migration/cli-fixture.js';
import { privatePostgres } from '../../../../packages/titan-database/test/migration/private-postgres.js';
import { checksum as first } from '../../../../packages/titan-database/test/migration/fixtures/online/235_search.js';
import { checksum as second } from '../../../../packages/titan-database/test/migration/fixtures/online/236_feedback.js';
import { concurrentReplay, ledgerDdl, reserve } from '../fixtures/preserved-ledger.js';
import { qualificationFixture } from '../fixtures/preserved-qualification.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { RecoveryState } from '../../src/daemon/recovery-state.js';
import { runWithAuth } from '../../src/services/auth-context.js';
import { createPostgresDataOwner, type MigrationDataHost } from '../../src/project/preserved-data-owner.js';
import { PostgresMigrationStore } from '../../src/project/preserved-postgres-store.js';
import { PostgresMigrationFence, type PostgresFenceSnapshot } from '../../src/project/preserved-postgres-fence.js';
import { observePostgresMigration } from '../../src/project/preserved-postgres-observation.js';
import { localMigrationDataOwner, serveMigrationDataOwner } from '../../src/project/preserved-owner-transport.js';
import { installMigrationOwner, receiveOwnerCall, remoteMigrationOwner } from '../../src/project/preserved-owner.js';
import { qualifyPreservedMigration } from '../../src/project/preserved-qualification.js';
import { PreservedMigrationJournal } from '../../src/project/preserved-migration-journal.js';
import {
  commandFor, hash, migrationReviewDigest, runPreservedMigration, type MigrationLayout,
  type MigrationObservation, type MigrationRole, type MigrationStep,
} from '../../src/project/preserved-migration.js';

const bin = process.env['TITAN_TEST_PG_BIN'];
const cluster = privatePostgres(bin!);
type Config = Awaited<ReturnType<typeof cluster.start>>;
const writers = ['worker', 'queue'];
const migrator = 'schema_writer';
const expected = [{ name: '235_search', checksum: first! }, { name: '236_feedback', checksum: second! }];
const base = ledgerDdl + `
  create table test_gate(allowed int);
  insert into test_gate values (0);
  create table migrations(name varchar(255) primary key, executed_at timestamp not null default current_timestamp);
  create table migration_checksums(name varchar(255) primary key, checksum text not null, recorded_at timestamp not null default current_timestamp);
  create schema admission authorization postgres;
  grant create on schema public to schema_writer;
  grant select on test_gate to schema_writer;
  grant select, insert, update, delete on migrations, migration_checksums to schema_writer;
  grant select, update on items to worker, queue;
  grant select, insert, update on receipts to worker, queue;
  grant select, insert on holds, ledger to worker, queue;
  grant usage on sequence receipts_id_seq to worker, queue;
`;
const indexes = `select c.relname from pg_index i join pg_class c on c.oid = i.indexrelid
  join pg_am am on am.oid = c.relam where i.indrelid = 'articles'::regclass
  and i.indisready and i.indisvalid and am.amname = 'gin' order by 1`;

async function cli(database: string, gate: PostgresMigrationFence, closed: PostgresFenceSnapshot, key: string, verify = false) {
  expect(closed).toMatchObject({ state: 'closed', inFlight: 0 });
  const phase = verify ? 'verify' : 'up';
  const window = await gate.beginMigration(closed, hash([key, phase, 'begin']));
  expect(window).toMatchObject({ state: 'migrating', epoch: closed.epoch, inFlight: 0 });
  try {
    return await invokeTitan(database, verify);
  } finally {
    const sealed = await gate.drain(await gate.endMigration(window, hash([key, phase, 'end'])), 2000);
    expect(sealed).toMatchObject({ state: 'closed', epoch: closed.epoch, inFlight: 0 });
  }
}

async function invokeTitan(database: string, verify: boolean) {
  vi.stubEnv('TITAN_CLI_TEST__DATABASE', database);
  return invoke(verify ? ['--verify'] : [], {
    defaultDatabase: database,
    migrationsDir: new URL('../../../../packages/titan-database/test/migration/fixtures/online/', import.meta.url),
    afterMigrationPrefix: {
      through: '235_search',
      async run({ client }) {
        expect((await client.query('select current_user as role')).rows).toEqual([{ role: migrator }]);
        const seen = (await client.query(indexes)).rows.map(row => row['relname']);
        for (const column of ['title', 'body', 'summary', 'tags']) {
          if (!seen.includes('articles_' + column))
            await client.query('create index concurrently articles_' + column + ' on articles using gin (' + column + ')');
        }
      },
    },
    async afterMigration({ client }) {
      expect((await client.query('select current_user as role')).rows).toEqual([{ role: migrator }]);
      if ((await client.query(indexes)).rowCount !== 4) throw Error('Missing online indexes');
    },
  });
}

function measure(pool: Pool, database: string, store: PostgresMigrationStore, prior?: MigrationObservation) {
  return observePostgresMigration(pool, {
    database, schema: 'public', role: 'postgres',
    history: { migrations: 'migrations', checksums: 'migration_checksums', expected },
    tables: ['items', 'receipts', 'holds', 'ledger'],
    records: { items: { table: 'items', key: ['id'], columns: ['units'] },
      receipts: { table: 'receipts', key: ['request'], columns: ['id', 'amount'] } },
    ledger: { table: 'ledger', key: ['receipt', 'account'], columns: ['delta'] },
  }, store, prior);
}

// Database, CONNECT admission, journals, Titan CLI, network transport and
// elapsed health intervals are real. External lease, artifact approval,
// writer supervisor and payment workload are fixtures.
describe.skipIf(!bin)('isolated data owner through Netron and two independent daemon journals', () => {
  let config: Config, control: Pool;
  const pools = new Set<Pool>();
  const connect = (database: string) => {
    const pool = new Pool({ ...config, database, max: 1 });
    pools.add(pool);
    return pool;
  };
  const storage = () => new PostgresMigrationStore(control, 'reserve', 'control', 'postgres');
  const schemas: MigrationLayout['schemas'] = [];
  const provision = async (pool: Pool, database: string, assertAuthority: () => Promise<void>) => {
    await pool.query(base);
    const gate = new PostgresMigrationFence(pool, { database, schema: 'admission', admin: config.user,
      writers, migrator, assertAuthority });
    await gate.initialize(hash(['initialize', database]));
    return gate;
  };
  beforeAll(async () => {
    config = await cluster.start();
    vi.stubEnv('TITAN_CLI_TEST__HOST', config.host);
    vi.stubEnv('TITAN_CLI_TEST__PORT', String(config.port));
    vi.stubEnv('TITAN_CLI_TEST__USER', migrator);
    const admin = connect('postgres');
    await admin.query('create role worker login; create role queue login; create role schema_writer login connection limit 1');
    for (const db of ['control', 'trial', 'failure', 'partial']) {
      await admin.query('create database ' + db);
      await admin.query('revoke all on database ' + db + ' from public');
      if (db !== 'control') await admin.query('grant connect on database ' + db + ' to worker, queue');
    }
    control = connect('control');
    await control.query('create schema reserve');
    await storage().install();
    // Establish each fingerprint on an independent database.
    const trial = connect('trial');
    const gate = await provision(trial, 'trial', async () => {});
    const closed = await gate.drain(await gate.close(await gate.read(), hash('trial-fence')), 2000);
    const capture = async () => {
      const { history, physical, applied } = await measure(trial, 'trial', storage());
      schemas.push({ history, physical, applied: applied.map(name => 'worker/migrations/' + name + '.ts') });
    };
    await capture();
    const failed = await cli('trial', gate, closed, hash('trial-failure'));
    expect(failed.code, failed.logs).toBe(1);
    expect(failed.logs).toMatch(/division by zero/);
    await capture();
    await trial.query('update test_gate set allowed = 1');
    const success = await cli('trial', gate, await gate.read(), hash('trial-success'));
    expect(success.code, success.logs).toBe(0);
    const checked = await cli('trial', gate, await gate.read(), hash('trial-success'), true);
    expect(checked.code, checked.logs).toBe(0);
    await capture();
    expect(schemas.map(s => s.applied.length)).toEqual([0, 1, 2]);
  }, 45_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    try { await Promise.all([...pools].map(pool => pool.end())); }
    finally { await cluster.stop(); }
  }, 30_000);

  it.each(['failure', 'partial'])('replays a lost result and returns the qualified release on %s', async database => {
    const pool = connect(database);
    const home = await realpath(config.host);
    const original = { ...config, database, user: 'worker' };
    const store = storage();
    let granted = true;
    const assertAuthority = async () => {
      if (!granted) throw Error('Writer lease revoked');
    };
    const gate = await provision(pool, database, assertAuthority);
    if (database === 'failure') await pool.query('update test_gate set allowed = 1');
    const { input, expected: approval } = qualificationFixture();
    approval.addedMigrations = [...schemas.at(-1)!.applied];
    const qualification = await qualifyPreservedMigration(input);
    const layout: MigrationLayout = {
      owner: hash('owner'), inventory: hash('local'), infrastructure: hash('infra'),
      dataIdentity: hash(database), restoreProof: hash('restore'), databases: [database],
      endpoints: [JSON.stringify(['db.local:5432', database])], applications: ['worker'], writers,
      schemas, launches: { incumbent: hash('a'), candidate: hash('b'), recovery: hash('c') },
    };
    const context = { layout, qualification };
    const operationId = randomUUID(), review = migrationReviewDigest(context), request = randomUUID();
    let role: MigrationRole | null = 'incumbent', retries: number[] = [];
    const closedEpochs: string[] = [];
    const verifiedEpochs: string[] = [];
    const openedEpochs = [(await gate.read()).epoch];
    let verification: Readonly<{ epoch: string; digest: string; history: string; physical: string; code: number }> | undefined;
    let transfer: { from: string; to: string } | undefined;
    const verify = async (closed: PostgresFenceSnapshot, key: string) => {
      const snapshot = await measure(pool, database, store);
      expect(snapshot.applied).toEqual(expected.map(m => m.name));
      expect(snapshot.invalidIndexes).toEqual([]);
      const result = await cli(database, gate, closed, key, true);
      expect(result.code, result.logs).toBe(0);
      const { history, physical } = await measure(pool, database, store);
      expect({ history, physical }).toEqual({ history: snapshot.history, physical: snapshot.physical });
      const checked = await gate.read();
      expect(checked).toMatchObject({ state: 'closed', epoch: closed.epoch, revision: closed.revision + 2, inFlight: 0 });
      verification = Object.freeze({ history, physical, epoch: checked.epoch, digest: checked.digest, code: result.code });
      verifiedEpochs.push(closed.epoch);
    };
    const assertNoAdmission = async (user: string) => {
      const client = new Client({ ...original, user });
      try {
        await expect(client.connect()).rejects.toMatchObject({ code: '42501' });
      } finally { await client.end(); }
    };
    const steps: MigrationStep[] = [];
    const host: MigrationDataHost = {
      assertAuthority,
      async observe(previous) {
        const barrier = await gate.read();
        if (barrier.state === 'migrating' || barrier.state !== (role ? 'open' : 'closed'))
          throw Error('Unexpected login window during observation');
        const result = await measure(pool, database, store, previous);
        const { history, physical, records, ledger, retained } = result;
        expect(await gate.read()).toEqual(barrier);
        const bound = barrier.state === 'closed'
          ? verification?.epoch === barrier.epoch && verification.digest === barrier.digest
          : transfer?.to === barrier.digest && transfer.from === verification?.digest;
        const verified = result.applied.length === 0
          ? history === schemas[0]!.history && physical === schemas[0]!.physical
          : bound && verification?.code === 0 &&
            verification.history === history && verification.physical === physical &&
            result.applied.length === 2 && !result.invalidIndexes.length;
        return {
          owner: layout.owner, inventory: layout.inventory, infrastructure: layout.infrastructure,
          dataIdentity: layout.dataIdentity, history, physical, records, ledger, ...(retained && { retained }),
          verification: verified ? 'passed' : 'incomplete',
          barrier: { state: barrier.state, epoch: barrier.epoch, writers: layout.writers, inFlight: barrier.inFlight },
          serving: role && { manifestSha256: qualification[role].manifestSha256, launch: layout.launches[role],
            generations: { worker: 'worker-' + role } },
        };
      },
      async fence(command, before) {
        const admitted = await gate.read();
        expect(admitted.epoch).toBe(before.barrier.epoch);
        steps.push(command.step);
        const closed = await gate.drain(await gate.close(admitted, command.key), 2000);
        const { epoch } = closed;
        closedEpochs.push(epoch);
        verification = undefined;
        transfer = undefined;
        role = null;
        for (const user of writers) {
          await assertNoAdmission(user);
          await expect(reserve({ ...original, user }, randomUUID(), 1)).rejects.toMatchObject({ code: '42501' });
        }
        await assertNoAdmission(migrator);
        if (command.step === 'refence') await verify(closed, command.key);
        return { outcome: 'confirmed', checkpoint: { epoch, restoreProof: layout.restoreProof, point: hash(before) } };
      },
      async migrate(command, before) {
        const closed = await gate.read();
        expect(before.barrier.epoch).toBe(closed.epoch);
        expect(role).toBeNull();
        steps.push(command.step);
        if (command.step === 'complete') {
          expect(before.history).toBe(schemas[1]!.history);
          expect((await pool.query(indexes)).rowCount).toBe(4);
          await pool.query('update test_gate set allowed = 1');
        }
        const result = await cli(database, gate, closed, command.key);
        await assertNoAdmission(migrator);
        if (database === 'partial' && command.step === 'migrate') {
          expect(result.code).toBe(1);
          expect(result.logs).toMatch(/division by zero/);
          return 'refused';
        }
        expect(result.code, result.logs).toBe(0);
        await verify(await gate.read(), command.key);
        return 'confirmed';
      },
      async launch(command, before) {
        expect(role).toBeNull();
        const closed = await gate.read();
        expect(before.barrier.epoch).toBe(closed.epoch);
        steps.push(command.step);
        // Carry the verified schema across this specific ACL handover only.
        expect(verification).toEqual({ epoch: closed.epoch, digest: closed.digest, history: before.history,
          physical: before.physical, code: 0 });
        const opened = await gate.open(closed, command.key);
        expect(opened.revision).toBe(closed.revision + 1);
        openedEpochs.push(opened.epoch);
        transfer = { from: closed.digest, to: opened.digest };
        await assertNoAdmission(migrator);
        role = command.target;
        return 'confirmed';
      },
      async health(command) {
        expect(command.target).toBe(role);
        if (!steps.includes(command.step)) {
          steps.push(command.step);
          if (command.target === 'candidate')
            await expect(reserve(original, request, 30, true)).rejects.toThrow('Lost reply after commit');
          else {
            const queue = new Client({ ...original, user: 'queue' });
            await queue.connect();
            try { retries = await concurrentReplay(queue, original, request); }
            finally { await queue.end(); }
          }
        }
        return { generations: { worker: 'worker-' + command.target },
          unhealthy: command.target === 'candidate' ? ['worker'] : [] };
      },
      async retainedStop() { throw Error('No native supervisor in this fixture'); },
    };
    if (database === 'partial') await expect(reserve(original, request, 30, true)).rejects.toThrow('Lost reply');
    const start = () => serveMigrationDataOwner(home, 'mesh:controller',
      createPostgresDataOwner({ context, host, store: storage(), operationId }));
    const registration = createPostgresDataOwner({ context, host, store, operationId });
    const fence = commandFor(operationId, review, 'fence', review);
    await expect(registration.admit(context, { ...fence, key: hash('invalid') })).rejects.toThrow('approval');
    await expect(registration.driver.layout({ ...qualification, nodeId: 'other' })).rejects.toThrow('approval');
    granted = false;
    await expect(registration.authorize({ kind: 'layout', qualification })).rejects.toThrow('revoked');
    granted = true;
    const publish = vi.fn(async () => {});
    let lost = false;
    const run = async () => {
      const local = (label: string) => new DaemonStateStore(createNullLogger(), join(home, database + label + '.sqlite'));
      const controller = local('controller'), node = local('recipient');
      const binding = installMigrationOwner(node, localMigrationDataOwner(home));
      const owner = remoteMigrationOwner(async call => {
        const result = await runWithAuth({ userId: 'mesh:controller', roles: ['service_role'], permissions: [],
          metadata: { expiresAt: Date.now() + 120_000, principalType: 'service', isServiceRole: true } },
        () => receiveOwnerCall(binding, call));
        if (!lost && call.kind === 'status' && call.command.step === 'migrate' && result) {
          lost = true;
          throw Error('Connection lost after committed owner result');
        }
        return result;
      });
      try {
        return await runPreservedMigration(await qualifyPreservedMigration(input), {
          journal: new PreservedMigrationJournal(controller, new RecoveryState()), owner, publish, guard: async () => {},
        }, { operationId, review });
      } finally { await Promise.all([controller.dispose(), node.dispose()]); }
    };
    let server = await start();
    try {
      await expect(run()).rejects.toThrow('Connection lost after committed owner result');
      await server.close();
      server = await start();
      const result = await run();
      expect(result).toMatchObject({ state: 'returned', step: 'check-recovery', release: 'back' });
      expect(await run()).toEqual(result);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(steps).toEqual(['fence', 'migrate', ...(database === 'partial' ? ['complete'] :
        ['open-candidate', 'check-candidate', 'refence']), 'open-recovery', 'check-recovery']);
      expect(retries).toEqual([1, 1]);
      await expect(reserve(original, request, 31)).rejects.toThrow('Request amount differs');
      expect((await pool.query('select * from holds')).rows).toEqual([{ receipt: 1, amount: 30 }]);
      expect((await pool.query('select * from ledger order by account')).rows).toEqual([
        { receipt: 1, account: 'free', delta: -30 }, { receipt: 1, account: 'held', delta: 30 },
      ]);
      expect((await pool.query('select * from receipts')).rows).toEqual([{ id: 1, request, amount: 30 }]);
      expect((await pool.query(indexes)).rows.map(row => row.relname))
        .toEqual(['articles_body', 'articles_summary', 'articles_tags', 'articles_title']);
      expect(closedEpochs).toHaveLength(database === 'failure' ? 2 : 1);
      expect(verifiedEpochs).toEqual(closedEpochs);
      expect(new Set([...closedEpochs, ...openedEpochs]).size).toBe(closedEpochs.length + openedEpochs.length);
      const final = await host.observe();
      expect(final.verification).toBe('passed');
      expect(verification).toEqual({ code: 0, history: final.history, physical: final.physical,
        epoch: closedEpochs.at(-1), digest: transfer?.from });
      expect(transfer?.to).toBe((await gate.read()).digest);
      expect(final.barrier.epoch).toBe(openedEpochs.at(-1));
    } finally { await server.close(); }
  }, 90_000);
});
