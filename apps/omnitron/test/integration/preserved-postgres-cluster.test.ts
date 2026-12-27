import { Client, Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { privatePostgres } from '../../../../packages/titan-database/test/migration/private-postgres.js';
import { hash } from '../../src/project/preserved-migration.js';
import { readPostgresMigrationBarrier } from '../../src/project/preserved-migration-runner.js';
import {
  PostgresMigrationFence, type PostgresFenceDatabase, type PostgresFenceOptions, type PostgresFenceSnapshot,
} from '../../src/project/preserved-postgres-fence.js';

const bin = process.env['TITAN_TEST_PG_BIN'];
const fixture = privatePostgres(bin!);
const inventory: PostgresFenceDatabase[] = Array.from({ length: 6 }, (_, index) => ({
  database: 'data_' + index, writers: ['writer_' + index, 'consumer_' + index], migrator: 'upgrader_' + index,
}));
const pools: Pool[] = [];
const clients = new Set<Client>();
let config: Awaited<ReturnType<typeof fixture.start>>;

function fence(index: number, changes: Partial<PostgresFenceOptions> = {}) {
  return new PostgresMigrationFence(pools[index]!, {
    ...inventory[index]!, admin: 'postgres', schema: 'reserved', cluster: inventory,
    assertAuthority: async () => {}, ...changes,
  });
}

async function login(database: string, user: string) {
  const client = new Client({ ...config, database, user });
  clients.add(client);
  await client.connect();
  return client;
}

async function disconnect(client: Client) {
  await client.end();
  clients.delete(client);
}

async function closeAll() {
  const closed: PostgresFenceSnapshot[] = [];
  for (const [i, member] of inventory.entries()) {
    const api = fence(i);
    const start = await api.initialize(hash(['init', i]));
    closed.push(await api.drain(await api.close(start, hash(['close', i])), 2000));
    await expect(login(member.database, member.writers[0]!)).rejects.toMatchObject({ code: '42501' });
  }
  return closed;
}

describe.skipIf(!bin)('exclusive admission across six private PostgreSQL databases', () => {
  beforeAll(async () => {
    config = await fixture.start();
    const provision = await login('postgres', 'postgres');
    try {
      await provision.query('revoke all on database postgres, template1 from public');
      for (const member of inventory) {
        await provision.query('create database ' + member.database);
        for (const writer of member.writers) await provision.query('create role ' + writer + ' login');
        await provision.query('create role ' + member.migrator + ' login connection limit 1');
        pools.push(new Pool({ ...config, database: member.database, max: 1 }));
      }
    } finally { await disconnect(provision); }
  });

  beforeEach(async () => {
    for (const [i, member] of inventory.entries()) {
      const writers = member.writers.join(',');
      await pools[i]!.query(`
        drop schema if exists reserved cascade;
        create schema reserved;
        revoke all on database ${member.database} from public, ${writers}, ${member.migrator};
        grant connect on database ${member.database} to ${writers}`);
    }
  });
  afterEach(async () => {
    for (const client of clients) await disconnect(client);
  });
  afterAll(async () => {
    try { await Promise.all(pools.map(pool => pool.end())); } finally { await fixture.stop(); }
  });

  it('accepts only the enrolled split of global logins and local database identities', async () => {
    expect(fence(0).database).toBe('data_0');
    expect(fence(0).matches('data_0', 'upgrader_0', 'consumer_0')).toBe(true);
    expect(fence(0).matches('data_1', 'upgrader_0', 'consumer_0')).toBe(false);
    expect(fence(0).matches('data_0', 'upgrader_1', 'writer_0')).toBe(false);
    expect(fence(0).matches('data_0', 'upgrader_0', 'writer_5')).toBe(false);
    expect(() => fence(0, { cluster: inventory.slice(1) })).toThrow('inventory');
    expect(() => fence(0, { writers: ['writer_0'] })).toThrow('inventory');
    expect(() => fence(0, { cluster: [...inventory, inventory[1]!] })).toThrow('inventory');
    expect(() => fence(0, {
      cluster: inventory.map((member, i) => i === 5 ? { ...member, migrator: 'writer_0' } : member),
    })).toThrow('Separate');
    await expect(fence(0, { cluster: inventory.slice(0, 5) }).initialize(hash('short'))).rejects.toThrow();
    const closed = await closeAll();
    expect(await fence(0, { cluster: [...inventory].reverse() }).read()).toEqual(closed[0]);
    const swapped = inventory.map((member, i) => i !== 4 && i !== 5 ? member
      : { ...member, writers: inventory[9 - i]!.writers });
    await expect(fence(0, { cluster: swapped }).read()).rejects.toThrow('journal');
    await pools[0]!.query('create database unexpected');
    try { await expect(fence(0).read()).rejects.toThrow('inventory'); }
    finally { await pools[0]!.query('drop database unexpected'); }
  });

  it('counts idle writers only outside transactions in open, retaining every session in the drain', async () => {
    const api = fence(0);
    const start = await api.initialize(hash('start'));
    expect(start.idleSessions).toBeUndefined();
    const worker = await login('data_0', 'writer_0');
    const other = await login('data_0', 'consumer_0');
    await worker.query('select 1');
    await other.query('begin');
    expect(await api.read()).toMatchObject({ state: 'open', inFlight: 2, idleSessions: 1 });
    await other.query('commit');
    expect(await api.read()).toMatchObject({ inFlight: 2, idleSessions: 2 });
    const closed = await api.close(start, hash('close'));
    expect(closed.idleSessions).toBeUndefined();
    expect(closed.inFlight).toBe(2);
    await disconnect(worker);
    await disconnect(other);
    const drained = await api.drain(closed, 2000);
    expect(drained.inFlight).toBe(0);
    // Peer databases are still open. Exercise own CLI accounting after
    // their independent closure.
    for (const i of [1, 2, 3, 4, 5]) {
      const peer = fence(i);
      await peer.close(await peer.initialize(hash(['peer', i])), hash(['peer close', i]));
    }
    const window = await api.beginMigration(drained, hash('migration'));
    await login('data_0', 'upgrader_0');
    const observed = await api.read();
    expect(observed.idleSessions).toBeUndefined();
    expect(observed.inFlight).toBe(1);
    await api.endMigration(window, hash('end'));
  });

  it('lets other declared writers drain independently, but never grants a CLI window while one can write', async () => {
    const peer = await login('data_5', 'writer_5');
    const closed: PostgresFenceSnapshot[] = [];
    for (const i of [0, 1, 2, 3, 4]) {
      const api = fence(i);
      closed.push(await api.close(await api.initialize(hash(['init', i])), hash(['close', i])));
    }
    const api = fence(0);
    const review = closed[0]!;
    await expect(api.beginMigration(review, hash('too early'))).rejects.toThrow('peer database ACL');
    const last = fence(5);
    const draining = await last.close(await last.initialize(hash('init')), hash('close'));
    expect(draining.inFlight).toBe(1);
    await expect(api.beginMigration(review, hash('pending'))).rejects.toThrow('peer session');
    await disconnect(peer);
    await last.drain(draining, 2000);
    expect(await api.read()).toEqual(review);
    const window = await api.beginMigration(review, hash('start'));
    await expect(login('data_5', 'upgrader_0')).rejects.toMatchObject({ code: '42501' });
    await expect(login('data_0', 'upgrader_5')).rejects.toMatchObject({ code: '42501' });
    const migration = await login('data_0', 'upgrader_0');
    await expect(fence(1).open(closed[1]!, hash('denied'))).rejects.toThrow('peer database ACL');
    const end = await api.endMigration(window, hash('end'));
    await expect(fence(1).beginMigration(closed[1]!, hash('too soon'))).rejects.toThrow('peer session');
    await disconnect(migration);
    await api.drain(end, 2000);
    expect((await fence(1).open(closed[1]!, hash('restore'))).state).toBe('open');
    await login('data_1', 'writer_1');
  });

  it('serializes competing CLI windows in different databases, including a fresh instance after restart', async () => {
    const closed = await closeAll();
    const attempts = await Promise.allSettled([0, 5].map(i => fence(i).beginMigration(closed[i]!, hash(['race', i]))));
    expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const winner = attempts[0]!.status === 'fulfilled' ? 0 : 5;
    const loser = 5 - winner;
    const active = await fence(winner).read();
    expect(active).toMatchObject({ state: 'migrating', key: hash(['race', winner]) });
    await expect(login('data_' + loser, 'upgrader_' + loser)).rejects.toMatchObject({ code: '42501' });
    await fence(winner).endMigration(active, hash('finish'));
    expect(await fence(loser).read()).toEqual(closed[loser]);
    for (const [i, member] of inventory.entries()) {
      const start = await fence(i).beginMigration(await fence(i).read(), hash(['verify', i]));
      const cli = await login(member.database, member.migrator);
      await disconnect(cli);
      const end = await fence(i).endMigration(start, hash(['finish', i]));
      expect(end.epoch).toBe(closed[i]!.epoch);
    }
  });

  it('remeasures all six database journals across an exclusive CLI window without changing the closed epoch', async () => {
    const closed = await closeAll();
    const names = inventory.map(d => d.database);
    const group = () => readPostgresMigrationBarrier(names, inventory.map((_, i) => fence(i)).reverse());
    const initial = await group();
    expect(initial).toMatchObject({ state: 'closed', inFlight: 0 });
    const current = fence(5);
    const grant = await current.beginMigration(closed[5]!, hash('temporary'));
    await expect(group()).rejects.toThrow();
    await current.endMigration(grant, hash('final'));
    const final = await group();
    expect(final.epoch).toBe(initial.epoch);
    expect(final.digest).not.toBe(initial.digest);
    for (const name of names.slice(0, 5)) expect(final.members[name]).toEqual(initial.members[name]);
    await current.open(await current.read(), hash('resume'));
    await expect(group()).rejects.toThrow('transitioning');
  });

  it('rejects partial grants, other sessions, unlisted roles and maintenance-database access', async () => {
    const api = fence(0);
    const first = await api.initialize(hash('start'));
    const extra = await login('data_4', 'postgres');
    await expect(api.read()).rejects.toThrow('peer session');
    await disconnect(extra);
    // ALLOW_CONNECTIONS=false does not evict an existing backend.
    await pools[0]!.query('alter database template0 allow_connections true');
    const hidden = await login('template0', 'writer_4');
    await pools[0]!.query('alter database template0 allow_connections false');
    await expect(api.read()).rejects.toThrow('inventory');
    await disconnect(hidden);
    for (const [change, undo] of [
      ['revoke connect on database data_4 from writer_4', 'grant connect on database data_4 to writer_4'],
      ['grant connect on database data_3 to writer_2', 'revoke connect on database data_3 from writer_2'],
      ['grant connect on database data_2 to upgrader_2', 'revoke connect on database data_2 from upgrader_2'],
      ['grant connect on database postgres to writer_4', 'revoke connect on database postgres from writer_4'],
      ['grant connect on database template1 to public', 'revoke connect on database template1 from public'],
      ['grant create on database data_1 to writer_1', 'revoke create on database data_1 from writer_1'],
      ['alter role upgrader_3 connection limit 2', 'alter role upgrader_3 connection limit 1'],
      ['create role additional login', 'drop role additional'],
    ] as const) {
      await pools[0]!.query(change);
      try { await expect(api.close(first, hash(change))).rejects.toThrow(); }
      finally { await pools[0]!.query(undo); }
    }
    expect(await api.read()).toEqual(first);
  });
});
