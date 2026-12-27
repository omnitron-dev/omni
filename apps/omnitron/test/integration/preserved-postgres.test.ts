import { qualificationFixture } from '../fixtures/preserved-qualification.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { privatePostgres } from '../../../../packages/titan-database/test/migration/private-postgres.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { RecoveryState, recoveryState } from '../../src/daemon/recovery-state.js';
import { OperationJournal } from '../../src/execution/operation-journal.js';
import {
  hash, reviewPreservedMigration, runPreservedMigration,
  type MigrationLayout, type MigrationObservation, type MigrationReceipt, type MigrationRole, type MigrationStep,
  type PreservedMigrationOwner,
} from '../../src/project/preserved-migration.js';
import { PreservedMigrationJournal } from '../../src/project/preserved-migration-journal.js';
import { qualifyPreservedMigration } from '../../src/project/preserved-qualification.js';
import { PreservedMigrationRecipient } from '../../src/project/preserved-recipient.js';

const bin = process.env['TITAN_TEST_PG_BIN'];
const cluster = privatePostgres(bin!);
type ClientConfig = Awaited<ReturnType<typeof cluster.start>>;
const ddl = [
  'alter table items add column description text',
  'create index holds_amount_idx on holds(amount)',
];

async function transaction<T>(client: Client, work: () => Promise<T>) {
  await client.query('begin');
  try {
    const result = await work();
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback');
    throw error;
  }
}

// The application owns deduplication. A replay must return the stored receipt,
// including when the client never received the reply from the first writer.
async function reserve(config: ClientConfig, key: string, amount: number, loseReply = false) {
  const client = new Client(config);
  await client.connect();
  try {
    const result = await transaction(client, async () => {
      const { rowCount } = await client.query(
        'insert into receipts (request, amount) values ($1, $2) on conflict (request) do nothing', [key, amount]);
      const { rows: [receipt] } = await client.query<{ id: number; amount: number }>(
        'select id, amount from receipts where request = $1 for update', [key]);
      if (!receipt || receipt.amount !== amount) throw Error('Request amount differs');
      if (rowCount === 1) {
        await client.query('select id from items where id = 1 for update');
        const hold = await client.query(`
          insert into holds select $1, $2::integer from items
          where id = 1 and units >= $2::integer + (select coalesce(sum(amount), 0) from holds)`, [receipt.id, amount]);
        if (hold.rowCount !== 1) throw Error('Insufficient units');
        await client.query(`insert into ledger values ($1, 'free', -$2::int), ($1, 'held', $2)`, [receipt.id, amount]);
      }
      return receipt.id;
    });
    if (loseReply) throw Error('Lost reply after commit');
    return result;
  } finally { await client.end(); }
}

async function concurrentReplay(db: Client, config: ClientConfig, key: string) {
  // Hold the original row until *both* retry sessions are waiting. Simply
  // starting two promises can otherwise pass with sequential execution.
  await db.query('begin');
  await db.query('select id from receipts where request = $1 for update', [key]);
  const retries = Promise.allSettled([reserve(config, key, 30), reserve(config, key, 30)]);
  try {
    await vi.waitFor(async () => {
      // The private cluster has only this observer and the two retries.
      const result = await db.query(`
        select count(distinct pid)::int as waiting from pg_locks
        where not granted and locktype in ('tuple', 'transactionid')`);
      expect(result.rows).toEqual([{ waiting: 2 }]);
    }, { interval: 10, timeout: 5000 });
  } finally {
    await db.query('rollback');
    await retries;
  }
  return (await retries).map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

async function fingerprints(db: Client) {
  const history = await db.query('select name, checksum from migrations order by name');
  const columns = await db.query(`
    select table_name, column_name, data_type, is_nullable
    from information_schema.columns where table_schema = 'public' order by table_name, ordinal_position`);
  const indexes = await db.query(`
    select pg_get_indexdef(indexrelid), indisvalid, indisready from pg_index
    where indrelid in (select oid from pg_class where relnamespace = 'public'::regnamespace)
    order by 1`);
  return { history: hash(history.rows), physical: hash([columns.rows, indexes.rows]) };
}

async function protectedData(db: Client, through = 2147483647) {
  const items = await db.query('select id, units from items order by id');
  const receipts = await db.query(`
    select r.id, r.request, r.amount, h.amount as held from receipts r
    left join holds h on h.receipt = r.id where r.id <= $1 order by r.id`, [through]);
  const ledger = await db.query('select * from ledger where receipt <= $1 order by receipt, account', [through]);
  return { records: { items: hash(items.rows), receipts: hash(receipts.rows) }, ledger: hash(ledger.rows) };
}

// Release inspection, launches, writer admission and health are simulated.
// The application data, both journals, DDL, checksums and owner outcomes are real.
async function fixture(db: Client, config: ClientConfig, scenario: 'health' | 'unknown' | 'partial' | 'foreign-index') {
  const { input } = qualificationFixture();
  input.generations = { worker: 'incumbent' };
  const qualification = await qualifyPreservedMigration(input);
  const { addedMigrations } = qualification;
  await db.query(`
    create table migrations(name text primary key, checksum text not null);
    create table items(id integer primary key, units integer not null);
    insert into items values (1, 100);
    create table receipts(id integer generated always as identity primary key,
      request uuid unique not null, amount integer not null check (amount > 0));
    create table holds(receipt integer primary key references receipts, amount integer not null check (amount > 0));
    create table ledger(receipt integer references holds, account text, delta integer not null, primary key(receipt, account));
    create table outcomes(key text primary key, receipt jsonb not null);
  `);
  const apply = async (i: number) => {
    await db.query(ddl[i]!);
    await db.query('insert into migrations values ($1, $2)', [addedMigrations[i], hash(ddl[i])]);
  };
  // Measure every prefix before review, then restore the baseline with a
  // transaction rollback. Real writes below commit one migration at a time.
  const schemas: MigrationLayout['schemas'] = [{ applied: [], ...await fingerprints(db) }];
  await db.query('begin');
  try {
    for (const i of ddl.keys()) {
      await apply(i);
      schemas.push({ applied: addedMigrations.slice(0, i + 1), ...await fingerprints(db) });
    }
  } finally { await db.query('rollback'); }
  const layout: MigrationLayout = {
    infrastructure: hash('infrastructure'),
    owner: hash('owner'), inventory: hash('inventory'), dataIdentity: hash(config.database), restoreProof: hash('restore'),
    databases: [config.database], endpoints: [JSON.stringify([hash(config.host), config.database])],
    writers: ['worker'], applications: ['worker'], schemas,
    launches: { incumbent: hash('A'), candidate: hash('B'), recovery: hash('C') },
  };
  const operationId = randomUUID(), request = randomUUID();
  const issued: MigrationStep[] = [];
  const attempts: Array<[MigrationRole, string]> = [];
  const replayed: number[] = [];
  let serving: MigrationRole | null = 'incumbent', epoch = hash('initial');
  const observe = async (): Promise<MigrationObservation> => {
    const measured = await fingerprints(db);
    const verified = [schemas[0]!, schemas.at(-1)!].some(entry =>
      measured.history === entry.history && measured.physical === entry.physical);
    return {
      owner: layout.owner, infrastructure: layout.infrastructure, inventory: layout.inventory, dataIdentity: layout.dataIdentity,
      ...measured, verification: verified ? 'passed' : 'incomplete', ...await protectedData(db),
      barrier: { state: serving ? 'open' : 'closed', epoch, writers: layout.writers, inFlight: 0 },
      serving: serving && { manifestSha256: qualification[serving].manifestSha256,
        launch: layout.launches[serving], generations: { worker: serving } },
    };
  };
  const driver: PreservedMigrationOwner = {
    async layout() { return layout; },
    observe,
    async issue(_context, { step, key, target }, before) {
      issued.push(step);
      const prefix = (await db.query<{ id: number }>('select coalesce(max(id), 0) as id from receipts')).rows[0]!.id;
      const evidence: Pick<MigrationReceipt, 'checkpoint' | 'samples'> = {};
      let outcome: MigrationReceipt['outcome'] = 'confirmed';
      if (step === 'fence' || step === 'refence') {
        serving = null;
        epoch = hash(key);
        evidence.checkpoint = { epoch, restoreProof: layout.restoreProof, point: hash(before) };
      } else if (step === 'migrate' || step === 'complete') {
        // Resume from a physical, committed prefix. No down migration, no
        // second issuance of B's first transaction, and no implicit repair.
        const start = schemas.findIndex(s => s.history === before.history && s.physical === before.physical);
        if (start < 0) throw Error('Unrecognized migration prefix');
        for (let i = start; i < ddl.length; i++) {
          attempts.push([target, addedMigrations[i]!]);
          if (step === 'migrate' && i === 1 && (scenario === 'partial' || scenario === 'foreign-index')) {
            // The duplicate relation aborts the transaction *after* the index
            // and its history row have been written. Both must roll back.
            await expect(transaction(db, async () => {
              await apply(i);
              await db.query(ddl[i]!);
            })).rejects.toMatchObject({ code: '42P07' });
            if (scenario === 'foreign-index') await db.query('create index holds_amount_idx on holds(receipt)');
            outcome = 'refused';
            break;
          }
          await transaction(db, () => apply(i));
        }
        if (scenario === 'unknown') throw Error('No migration receipt after commit');
      } else if (step === 'open-candidate' || step === 'open-recovery') {
        serving = target;
        epoch = hash(key);
      } else if (step === 'check-candidate' || step === 'check-recovery') {
        if (serving !== target) throw Error('Wrong writer');
        if (target === 'candidate') {
          await expect(reserve(config, request, 30, true)).rejects.toThrow('Lost reply after commit');
          outcome = 'refused';
        } else if (scenario === 'health') {
          replayed.push(...await concurrentReplay(db, config, request));
        }
        evidence.samples = [5000, 10000, 15000].map(at => ({
          at, generations: { worker: target }, unhealthy: target === 'candidate' ? ['worker'] : [],
        }));
      } else throw Error('Unexpected command');
      const receipt: MigrationReceipt = {
        key, before, after: await observe(), retained: await protectedData(db, prefix),
        outcome, ...evidence,
      };
      await db.query('insert into outcomes values ($1, $2)', [key, receipt]);
    },
    async status(_context, { key }) {
      return (await db.query<{ receipt: MigrationReceipt }>('select receipt from outcomes where key = $1', [key]))
        .rows[0]?.receipt;
    },
  };
  const { digest: review } = await reviewPreservedMigration(qualification, driver);
  const publish = vi.fn(async () => {});
  async function run() {
    // Close and reopen both stores between attempts. A new controller must
    // requalify the release pins and honor any unresolved receiver claim.
    const store = (name: string) => new DaemonStateStore(createNullLogger(), join(config.host, config.database + name + '.db'));
    const controller = store('controller'), recipient = store('recipient');
    const journal = new PreservedMigrationJournal(controller, new RecoveryState());
    const owner = new PreservedMigrationRecipient(recipient, driver, async (_context, command) => {
      if (command.operationId !== operationId || command.review !== review) throw Error('Unauthorized operation');
    });
    try {
      const result = await runPreservedMigration(await qualifyPreservedMigration(input), {
        journal, owner, guard: async () => {}, publish,
      }, { operationId, review });
      const snapshot = journal.read(operationId);
      expect(new PreservedMigrationJournal(recipient).read(operationId)).toEqual(snapshot);
      const pending = (db: DaemonStateStore) => new OperationJournal(db, new RecoveryState()).pending().map(row => row.id);
      expect(pending(controller)).toEqual(pending(recipient));
      return { result, events: snapshot!.events, pending: pending(controller) };
    } finally { await Promise.all([controller.dispose(), recipient.dispose()]); }
  }
  return { run, issued, attempts, publish, request, replayed, operationId, observe, schemas };
}

describe.skipIf(!bin)('preserved migration on disposable PostgreSQL 17', () => {
  let postgres: ClientConfig;
  beforeAll(async () => {
    postgres = await cluster.start();
    const admin = new Client(postgres);
    await admin.connect();
    try {
      expect((await admin.query('show listen_addresses')).rows).toEqual([{ listen_addresses: '' }]);
      expect((await admin.query('show server_version_num')).rows[0].server_version_num).toMatch(/^17\d{4}$/);
      await admin.query('create database returned');
      await admin.query('create database uncertain');
      await admin.query('create database interrupted');
      await admin.query('create database unexpected');
    } finally { await admin.end(); }
  }, 60_000);
  afterAll(() => cluster.stop(), 60_000);

  it('keeps exactly one hold and balanced pair after a lost B acknowledgement and concurrent retries on C', async () => {
    const config = { ...postgres, database: 'returned' };
    const db = new Client(config);
    await db.connect();
    try {
      const f = await fixture(db, config, 'health');
      const first = await f.run();
      expect(first.result).toMatchObject({ state: 'returned', step: 'check-recovery', release: 'back' });
      expect(first.pending).toEqual([]);
      expect(first.events).toContainEqual(expect.objectContaining({ kind: 'refused', step: 'check-candidate' }));
      expect(first.events.at(-1)).toMatchObject({ kind: 'finished', step: 'returned' });
      expect(await f.run()).toEqual(first);
      expect(f.publish).toHaveBeenCalledTimes(1);
      expect(f.issued).toEqual(['fence', 'migrate', 'open-candidate', 'check-candidate', 'refence', 'open-recovery', 'check-recovery']);
      expect(f.replayed).toEqual([1, 1]);
      const before = await f.observe();
      expect(before.serving?.generations).toEqual({ worker: 'recovery' });
      expect(before.history).toBe(f.schemas.at(-1)!.history);
      await expect(reserve(config, f.request, 31)).rejects.toThrow('Request amount differs');
      expect(await f.observe()).toEqual(before);
      expect((await db.query('select * from receipts')).rows).toEqual([{ id: 1, request: f.request, amount: 30 }]);
      expect((await db.query('select * from holds')).rows).toEqual([{ receipt: 1, amount: 30 }]);
      expect((await db.query('select * from ledger order by account')).rows).toEqual([
        { receipt: 1, account: 'free', delta: -30 }, { receipt: 1, account: 'held', delta: 30 },
      ]);
    } finally { await db.end(); }
  });

  it('rolls back B’s failed second DDL transaction and finishes only the missing suffix on C', async () => {
    const config = { ...postgres, database: 'interrupted' };
    const db = new Client(config);
    await db.connect();
    try {
      const f = await fixture(db, config, 'partial');
      const id = await reserve(config, f.request, 30);
      const protectedBefore = await protectedData(db);
      const first = await f.run();
      expect(first.result).toMatchObject({ state: 'returned', step: 'check-recovery', release: 'back' });
      expect(first.pending).toEqual([]);
      expect(first.events).toContainEqual(expect.objectContaining({ kind: 'refused', step: 'migrate' }));
      expect(first.events).toContainEqual(expect.objectContaining({ kind: 'confirmed', step: 'complete' }));
      const { history, physical } = f.schemas[1]!;
      const refusals = await db.query("select receipt from outcomes where receipt->>'outcome' = 'refused'");
      expect(refusals.rows).toMatchObject([{ receipt: { after: {
        history, physical, verification: 'incomplete', serving: null, barrier: { state: 'closed' }, ...protectedBefore,
      } } }]);
      expect(await f.run()).toEqual(first);
      expect(f.publish).toHaveBeenCalledTimes(1);
      expect(f.issued).toEqual(['fence', 'migrate', 'complete', 'open-recovery', 'check-recovery']);
      expect(f.attempts).toEqual([
        ['candidate', 'worker/migrations/002.ts'], ['candidate', 'worker/migrations/003.ts'],
        ['recovery', 'worker/migrations/003.ts'],
      ]);
      expect(await f.observe()).toMatchObject({
        history: f.schemas[2]!.history, physical: f.schemas[2]!.physical, verification: 'passed',
        serving: { generations: { worker: 'recovery' } }, barrier: { state: 'open' },
      });
      expect(await reserve(config, f.request, 30)).toBe(id);
      expect(await protectedData(db)).toEqual(protectedBefore);
    } finally { await db.end(); }
  });

  it('refuses completion and both launches when another index occupies the expected name at the first prefix', async () => {
    const config = { ...postgres, database: 'unexpected' };
    const db = new Client(config);
    await db.connect();
    try {
      const f = await fixture(db, config, 'foreign-index');
      try {
        await reserve(config, f.request, 30);
        const protectedBefore = await protectedData(db);
        await expect(f.run()).rejects.toThrow('unrecognized schema, history or physical object state');
        await expect(f.run()).rejects.toThrow('unrecognized schema, history or physical object state');
        expect(f.issued).toEqual(['fence', 'migrate']);
        expect(f.publish).not.toHaveBeenCalled();
        const observed = await f.observe();
        expect(observed).toMatchObject({ history: f.schemas[1]!.history, serving: null,
          barrier: { state: 'closed' }, ...protectedBefore });
        expect(f.schemas.map(schema => schema.physical)).not.toContain(observed.physical);
        const index = await db.query("select pg_get_indexdef('holds_amount_idx'::regclass, 1, false) as key");
        expect(index.rows).toEqual([{ key: 'receipt' }]);
      } finally { recoveryState.release('execution.operation.' + f.operationId); }
    } finally { await db.end(); }
  });

  it('keeps both migration claims after an unconfirmed commit, even with the entire new schema visible', async () => {
    const config = { ...postgres, database: 'uncertain' };
    const db = new Client(config);
    await db.connect();
    try {
      const f = await fixture(db, config, 'unknown');
      try {
        const held = await f.run();
        expect(held.result).toMatchObject({ state: 'held', step: 'migrate' });
        expect(held.events.at(-1)).toMatchObject({ kind: 'issued', step: 'migrate' });
        expect(held.pending).toEqual([f.operationId]);
        expect(await f.run()).toEqual(held);
        expect(f.issued).toEqual(['fence', 'migrate']);
        expect(f.publish).not.toHaveBeenCalled();
        const { history, physical } = f.schemas.at(-1)!;
        expect(await f.observe()).toMatchObject({ history, physical, verification: 'passed',
          serving: null, barrier: { state: 'closed' } });
        expect((await db.query('select * from receipts')).rows).toEqual([]);
      } finally { recoveryState.release('execution.operation.' + f.operationId); }
    } finally { await db.end(); }
  });
});
