import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { privatePostgres } from '../../../../packages/titan-database/test/migration/private-postgres.js';
import { qualificationFixture } from '../fixtures/preserved-qualification.js';
import { qualifyPreservedMigration } from '../../src/project/preserved-qualification.js';
import {
  commandFor, hash, migrationReviewDigest, type MigrationLayout, type MigrationObservation, type MigrationReceipt,
} from '../../src/project/preserved-migration.js';
import { PostgresMigrationStore } from '../../src/project/preserved-postgres-store.js';
import {
  observePostgresMigration, type PostgresMigrationDeclaration, type PostgresMigrationPrefix, type PostgresSnapshotReader,
} from '../../src/project/preserved-postgres-observation.js';

const bin = process.env['TITAN_TEST_PG_BIN'];
const cluster = privatePostgres(bin!);
let data: Pool, owner: Pool;
let config: Awaited<ReturnType<typeof cluster.start>>;
const store = () => new PostgresMigrationStore(owner, 'reserved', 'management', 'postgres');
const history = ['001_notes', '002_index'].map(name => ({ name, checksum: hash(name) }));

async function fixture() {
  const schema = 'app_' + randomUUID().replaceAll('-', '');
  const declaration: PostgresMigrationDeclaration = {
    database: 'postgres', role: 'postgres', schema,
    history: { migrations: 'migrations', checksums: 'migration_checksums', expected: history },
    tables: ['notes', 'journal'],
    records: { items: { table: 'notes', key: ['id'], columns: ['body', 'amount'] },
      receipts: { table: 'journal', key: ['request', 'sequence'], columns: ['sequence'] } },
    ledger: { table: 'journal', key: ['request', 'sequence'], columns: ['receipt', 'amount'] },
  };
  await data.query(`
    create schema ${schema};
    create table ${schema}.migrations(name varchar(255) primary key, executed_at timestamp not null default current_timestamp);
    create table ${schema}.migration_checksums(name varchar(255) primary key, checksum text not null, recorded_at timestamp not null default current_timestamp);
    insert into ${schema}.migrations(name) values ('001_notes');
    insert into ${schema}.migration_checksums(name, checksum) values ('001_notes', '${history[0]!.checksum}');
    create table ${schema}.notes(id uuid primary key, body text not null, amount bigint not null check(amount >= 0));
    create table ${schema}.journal(request uuid, sequence integer, receipt text, amount bigint, primary key(request, sequence));
    insert into ${schema}.notes values ('ffffffff-ffff-4fff-afff-ffffffffffff','private text',9007199254740993);
    insert into ${schema}.journal values ('ffffffff-ffff-4fff-afff-ffffffffffff',1,'private receipt',9007199254740993)`);
  return { schema, declaration, observe: (previous?: PostgresMigrationPrefix) =>
    observePostgresMigration(data, declaration, store(), previous) };
}

async function reservation() {
  const { input } = qualificationFixture();
  const qualification = await qualifyPreservedMigration(input);
  const layout: MigrationLayout = {
    owner: hash('owner'), inventory: hash('inventory'), infrastructure: hash('infrastructure'),
    dataIdentity: hash('retained-data'), databases: ['postgres'], endpoints: [JSON.stringify([hash(config.host), 'postgres'])],
    writers: ['consumer'], applications: ['worker'], restoreProof: hash('restore'),
    launches: { incumbent: hash('A'), candidate: hash('B'), recovery: hash('C') },
    schemas: [0, 1, 2].map(i => ({ applied: qualification.addedMigrations.slice(0, i),
      history: hash('history-' + i), physical: hash('physical-' + i) })),
  };
  const context = { qualification, layout };
  const review = migrationReviewDigest(context);
  const command = commandFor(randomUUID(), review, 'fence', review);
  const before: MigrationObservation = {
    owner: layout.owner, inventory: layout.inventory, infrastructure: layout.infrastructure, dataIdentity: layout.dataIdentity,
    history: layout.schemas[0]!.history, physical: layout.schemas[0]!.physical, verification: 'passed',
    barrier: { state: 'open', writers: layout.writers, inFlight: 0, epoch: hash('before') },
    records: { items: hash('items'), receipts: hash('receipts') }, ledger: hash('ledger'),
    serving: { launch: layout.launches.incumbent, generations: { ...qualification.generations },
      manifestSha256: qualification.incumbent.manifestSha256 },
  };
  const epoch = hash('fenced');
  const retained = { records: before.records, ledger: before.ledger };
  const accepted: MigrationReceipt = { key: command.key, before, outcome: 'confirmed', retained,
    after: { ...before, serving: null, barrier: { ...before.barrier, state: 'closed', epoch } },
    checkpoint: { epoch, point: hash('point'), restoreProof: layout.restoreProof } };
  const refused: MigrationReceipt = { key: command.key, before, after: before, outcome: 'refused', retained };
  return { context, command, before, accepted, refused };
}

describe.skipIf(!bin)('preserved migration PostgreSQL owner on two disposable databases', () => {
  beforeAll(async () => {
    config = await cluster.start();
    data = new Pool({ ...config, max: 3 });
    await data.query('create database management');
    await data.query('create table effects(id uuid not null)');
    owner = new Pool({ ...config, database: 'management', max: 3 });
    await owner.query('create schema reserved');
    await store().install();
  });
  afterAll(async () => {
    try { await Promise.all([owner?.end(), data?.end()]); }
    finally { await cluster.stop(); }
  });

  it('reads an exact checksummed prefix, protects UUID membership across restarts and never stores row values', async () => {
    const { schema, observe } = await fixture();
    const first = await observe();
    expect(first.applied).toEqual(['001_notes']);
    expect(first.retained).toBeUndefined();
    await data.query(`
      insert into ${schema}.notes select md5(i::text)::uuid, 'extra', i from generate_series(1, 1100) i;
      insert into ${schema}.journal values ('00000000-0000-4000-8000-000000000000',1,'second',12)`);
    const second = await observe(first.prefix);
    expect(second.retained).toEqual(first.prefix);
    expect(second.ledger).not.toEqual(first.ledger);
    expect(second.records).not.toEqual(first.records);
    expect((await observe(second)).retained).toEqual(second.prefix);
    const evidence = await owner.query('select body from reserved.preserved_migration_pages union all select body from reserved.preserved_migration_prefixes');
    expect(JSON.stringify(evidence.rows)).not.toMatch(/private text|private receipt|ffffffff-ffff|9007199254740993/);
    await data.query(`update ${schema}.journal set amount = amount - 1 where amount = 9007199254740993`);
    await expect(observe(first)).rejects.toThrow('records changed');
    await data.query(`delete from ${schema}.notes where body = 'private text'`);
    await expect(observe(second)).rejects.toThrow('records changed');
  });

  it('detects missing, extra, substituted and out-of-order history in either Titan journal', async () => {
    const { schema, observe } = await fixture();
    const initial = await observe();
    await data.query(`insert into ${schema}.migrations(name) values ('002_index')`);
    await expect(observe()).rejects.toThrow('checksummed prefix');
    await data.query(`insert into ${schema}.migration_checksums(name, checksum) values ('002_index', 'wrong')`);
    await expect(observe()).rejects.toThrow('checksummed prefix');
    await data.query(`update ${schema}.migration_checksums set checksum = $1 where name = '002_index'`, [history[1]!.checksum]);
    const final = await observe();
    expect(final.applied).toEqual(history.map(row => row.name));
    expect(final.history).not.toBe(initial.history);
    await data.query(`delete from ${schema}.migrations where name = '001_notes'`);
    await expect(observe()).rejects.toThrow('checksummed prefix');
    await data.query(`delete from ${schema}.migration_checksums where name = '001_notes'`);
    await expect(observe()).rejects.toThrow('checksummed prefix');
  });

  it('distinguishes an INVALID concurrent index, its repaired counterpart and changed table semantics', async () => {
    const { schema, observe } = await fixture();
    await data.query(`insert into ${schema}.notes values (gen_random_uuid(),'duplicate',9007199254740993)`);
    const initial = await observe();
    const create = `create unique index concurrently notes_amount on ${schema}.notes(amount)`;
    await expect(data.query(create)).rejects.toMatchObject({ code: '23505' });
    const invalid = await observe();
    expect(invalid.invalidIndexes).toEqual(['notes_amount']);
    await data.query(`drop index concurrently ${schema}.notes_amount`);
    await data.query(`delete from ${schema}.notes where body = 'duplicate'`);
    await data.query(create);
    const ready = await observe();
    expect(ready.invalidIndexes).toEqual([]);
    await data.query(`alter table ${schema}.notes alter column body set default 'automatic'`);
    const changed = await observe();
    await data.query(`create table ${schema}.other(id int)`);
    const extra = await observe();
    expect(new Set([initial, invalid, ready, changed, extra].map(s => s.physical)).size).toBe(5);
  });

  it('covers auxiliary schema definitions without binding mutable sequence values', async () => {
    const { schema, observe } = await fixture();
    await data.query(`
      create sequence ${schema}.ticket;
      create type ${schema}.kind as enum ('one');
      create domain ${schema}.quantity as int check (value > 0);
      create function ${schema}.bound() returns int language sql as 'select 1';
      create view ${schema}.visible as select id from ${schema}.notes`);
    const first = await observe();
    await data.query(`select nextval('${schema}.ticket')`);
    expect((await observe()).physical).toBe(first.physical);
    const measured = new Set([first.physical]);
    for (const change of [
      `alter sequence ${schema}.ticket increment by 2`,
      `alter type ${schema}.kind add value 'two'`,
      `alter domain ${schema}.quantity set not null`,
      `create or replace function ${schema}.bound() returns int language sql as 'select 2'`,
      `create or replace view ${schema}.visible as select id from ${schema}.notes where amount > 0`,
    ]) {
      await data.query(change);
      measured.add((await observe()).physical);
    }
    expect(measured.size).toBe(6);
  });

  it('rejects a substituted database, role, schema, non-unique key and replacement projection', async () => {
    const { declaration, observe } = await fixture();
    const prior = await observe();
    for (const change of [{ database: 'management' }, { role: 'other' }, { schema: 'pg_catalog' }, { schema: 'absent' }])
      await expect(observePostgresMigration(data, { ...declaration, ...change }, store())).rejects.toThrow();
    const records = { ...declaration.records };
    await expect(observePostgresMigration(data, { ...declaration, records: {
      ...records, items: { ...records['items']!, key: ['body'] },
    } }, store())).rejects.toThrow('unique key');
    await expect(observePostgresMigration(data, { ...declaration, records: {
      ...records, items: { ...records['items']!, columns: ['body'] },
    } }, store(), prior)).rejects.toThrow('declaration changed');
    const wrong = new PostgresMigrationStore(data, 'reserved', 'management', 'postgres');
    await expect(observePostgresMigration(data, declaration, wrong)).rejects.toThrow('separate management');
  });

  it('uses a single application snapshot while the management store captures membership', async () => {
    const { schema, declaration, observe } = await fixture();
    const prior = await observe(), storage = store();
    const measure = storage.measure.bind(storage);
    vi.spyOn(storage, 'measure').mockImplementationOnce(async (...args) => {
      await data.query(`update ${schema}.journal set amount = amount + 1`);
      return measure(...args);
    });
    const current = await observePostgresMigration(data, declaration, storage, prior);
    expect(current.prefix).toEqual(prior.prefix);
    await expect(observe(prior)).rejects.toThrow('records changed');
  });

  it('pins the optional reader to that same read-only snapshot and expires its access afterwards', async () => {
    const { schema, declaration, observe } = await fixture();
    const initial = await observe();
    let leaked: PostgresSnapshotReader | undefined;
    const result = await observePostgresMigration(data, declaration, store(), initial, async (reader, applied) => {
      leaked = reader;
      expect(Object.isFrozen(applied)).toBe(true);
      expect(applied).toEqual(['001_notes']);
      expect('release' in reader).toBe(false);
      await data.query(`insert into ${schema}.notes values (gen_random_uuid(), 'concurrent', 8)`);
      const evidence = await reader.query<{ count: number; mode: string }>(`
        with included as (select id from ${schema}.notes where amount >= $1)
        select count(*)::int as count, current_setting('transaction_read_only') as mode from included`, [1]);
      return evidence.rows[0]!;
    });
    expect(result.extra).toEqual({ count: 1, mode: 'on' });
    expect(result.prefix).toEqual(initial.prefix);
    expect((await observe(initial)).prefix).not.toEqual(initial.prefix);
    await expect(leaked!.query('select 1')).rejects.toThrow('snapshot read');
  });

  it('refuses transaction control, changes of read settings and swallowed inspection errors', async () => {
    const { schema, declaration, observe } = await fixture();
    const initial = await observe();
    for (const statement of [
      'commit', 'rollback', 'select 1; commit', "select set_config('row_security', 'on', true)",
      `with removed as (delete from ${schema}.notes returning id) select id from removed`,
    ]) {
      await expect(observePostgresMigration(data, declaration, store(), initial, async reader => {
        await reader.query(statement).catch(() => undefined);
        return 'ignored failure';
      })).rejects.toThrow();
    }
    expect((await observe(initial)).prefix).toEqual(initial.prefix);
  });

  it('rejects busy writers before inserting a reservation in the owner journal', async () => {
    const { context, command, before, accepted } = await reservation();
    const busy = { ...before, barrier: { ...before.barrier, inFlight: 2, idleSessions: 1 } };
    let calls = 0;
    const effect = async () => { calls++; return accepted; };
    await expect(store().issue(context, command, busy, effect)).rejects.toThrow('active writers');
    expect(calls).toBe(0);
    expect(await store().status(context, command)).toBeUndefined();
    await store().issue(context, command, before, effect);
    expect(calls).toBe(1);
  });

  it('reserves a single command before either competing driver can perform its effect', async () => {
    const { context, command, before, accepted } = await reservation();
    const effect = vi.fn(async () => {
      await data.query('insert into effects values ($1)', [command.operationId]);
      return accepted;
    });
    const calls = await Promise.allSettled([store(), store()].map(s => s.issue(context, command, before, effect)));
    expect(calls.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(effect).toHaveBeenCalledOnce();
    expect((await data.query('select from effects where id = $1', [command.operationId])).rowCount).toBe(1);
    expect(await store().status(context, command)).toEqual(accepted);
    const next = commandFor(command.operationId, command.review, 'migrate', hash(accepted));
    await expect(store().issue(context, { ...next, previous: hash('altered') }, accepted.after, effect)).rejects.toThrow('review');
    await expect(store().issue(context, next, before, effect)).rejects.toThrow('fenced state');
    const rejected = { ...accepted, key: next.key, before: accepted.after, outcome: 'refused' as const };
    await store().issue(context, next, accepted.after, async () => rejected);
    expect(await store().status(context, next)).toEqual(rejected);
    expect(await store().status(context, command)).toEqual(accepted);
    await store().reconcile(context, command, accepted);
    expect(effect).toHaveBeenCalledOnce();
  });

  it('holds an uncertain effect across a pool restart and reconciles only its authenticated precondition', async () => {
    const { context, command, before, accepted, refused } = await reservation();
    await expect(store().reconcile(context, command, accepted)).rejects.toThrow('No matching');
    const effect = vi.fn(async () => {
      await data.query('insert into effects values ($1)', [command.operationId]);
      throw Error('lost after commit');
    });
    await expect(store().issue(context, command, before, effect)).rejects.toThrow('lost after commit');
    const restarted = new Pool({ ...config, database: 'management', max: 2 });
    try {
      const fresh = new PostgresMigrationStore(restarted, 'reserved', 'management', 'postgres');
      expect(await fresh.status(context, command)).toBeUndefined();
      await expect(fresh.issue(context, command, before, effect)).rejects.toThrow('already issued');
      await expect(fresh.reconcile(context, command, { ...accepted, before: accepted.after })).rejects.toThrow('No matching');
      await expect(fresh.reconcile(context, command, { ...accepted, after: before })).rejects.toThrow();
      expect(await fresh.status(context, command)).toBeUndefined();
      await fresh.reconcile(context, command, accepted);
      await fresh.reconcile(context, command, structuredClone(accepted));
      await expect(fresh.reconcile(context, command, refused)).rejects.toThrow('Conflicting');
      expect(await fresh.status(context, command)).toEqual(accepted);
      expect(effect).toHaveBeenCalledOnce();
      expect((await data.query('select from effects where id = $1', [command.operationId])).rowCount).toBe(1);
    } finally { await restarted.end(); }
  });

  it('permits concurrent reconciliation of exactly the original outcome while issue is still returning', async () => {
    const { context, command, before, accepted, refused } = await reservation();
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<MigrationReceipt>();
    const issue = store().issue(context, command, before, async () => { started.resolve(); return finish.promise; });
    await Promise.race([started.promise, issue]);
    const competing = store().reconcile(context, command, accepted);
    finish.resolve(accepted);
    await Promise.all([issue, competing]);
    expect(await store().status(context, command)).toEqual(accepted);
    await expect(store().reconcile(context, command, refused)).rejects.toThrow('Conflicting');
  });

  it('retains an unresolved health precondition across owner restarts without reopening mutable commands', async () => {
    const { context, command, accepted } = await reservation();
    const { operationId, review } = command;
    await store().issue(context, command, accepted.before, async () => accepted);
    await expect(store().resumeHealth(context, command)).rejects.toThrow('read-only health');
    const migrate = commandFor(operationId, review, 'migrate', hash(accepted));
    const refused: MigrationReceipt = { key: migrate.key, outcome: 'refused', before: accepted.after,
      after: accepted.after, retained: accepted.retained };
    await store().issue(context, migrate, refused.before, async () => refused);
    const launch = commandFor(operationId, review, 'open-incumbent', hash(refused));
    const generations = { worker: 'worker-restarted' };
    const launched: MigrationReceipt = { key: launch.key, outcome: 'confirmed', before: refused.after,
      after: { ...accepted.before, serving: { ...accepted.before.serving!, generations } }, retained: refused.retained };
    await store().issue(context, launch, launched.before, async () => launched);
    const check = commandFor(operationId, review, 'check-incumbent', hash(launched));
    const before = { ...launched.after, ledger: hash('extended ledger'), retained: launched.retained };
    const uncertain = vi.fn(async () => { throw Error('inconclusive'); });
    expect(await store().resumeHealth(context, check)).toBeUndefined();
    await expect(store().issue(context, check, before, uncertain)).rejects.toThrow('inconclusive');
    await expect(store().resumeHealth(context, commandFor(operationId, review, check.step, hash('wrong'))))
      .rejects.toThrow('health request changed');
    // The first status must expose the inconclusive window, not immediately take six more readings.
    expect(await store().resumeHealth(context, check)).toBeUndefined();
    expect(await store().status(context, check)).toBeUndefined();
    expect(await store().resumeHealth(context, check)).toEqual(before);
    await expect(store().issue(context, check, before, uncertain)).rejects.toThrow('already issued');
    expect(uncertain).toHaveBeenCalledOnce();
    const receipt: MigrationReceipt = { key: check.key, outcome: 'confirmed', before,
      after: { ...launched.after, ledger: before.ledger }, retained: { records: before.records, ledger: before.ledger },
      samples: [5000, 10000, 15000].map(at => ({ at, generations, unhealthy: [] })) };
    await expect(store().reconcile(context, check, { ...receipt, before: launched.after })).rejects.toThrow('No matching');
    await store().reconcile(context, check, receipt);
    expect(await store().resumeHealth(context, check)).toBeUndefined();
    expect(await store().status(context, check)).toEqual(receipt);
  });

  it('rejects a different management session and refuses corrupted durable evidence', async () => {
    const { context, command, before, accepted } = await reservation();
    const effect = vi.fn(async () => accepted);
    for (const wrong of [
      new PostgresMigrationStore(owner, 'reserved', 'postgres', 'postgres'),
      new PostgresMigrationStore(owner, 'reserved', 'management', 'other'),
      new PostgresMigrationStore(owner, 'public', 'management', 'postgres'),
    ]) await expect(wrong.issue(context, command, before, effect)).rejects.toThrow('PostgreSQL migration');
    expect(effect).not.toHaveBeenCalled();
    await store().issue(context, command, before, effect);
    await owner.query("update reserved.preserved_migration_operations set body = '{}' where id = $1", [command.operationId]);
    await expect(store().status(context, command)).rejects.toThrow('Invalid PostgreSQL migration journal');
    await expect(store().issue(context, command, before, effect)).rejects.toThrow('Invalid PostgreSQL migration journal');
    expect(effect).toHaveBeenCalledOnce();
  });

  it('refuses corrupted prefix membership even when application rows are unchanged', async () => {
    const { schema, observe } = await fixture();
    await data.query(`insert into ${schema}.notes values (gen_random_uuid(), 'unique membership', 7)`);
    const first = await observe();
    await owner.query(`update reserved.preserved_migration_pages set body = repeat('a', 64)
      where id = (select body::jsonb->'blocks'->>0 from reserved.preserved_migration_prefixes where id = $1)`,
    [first.records['items']]);
    await expect(observe(first)).rejects.toThrow('Corrupt PostgreSQL prefix page');
  });
});
