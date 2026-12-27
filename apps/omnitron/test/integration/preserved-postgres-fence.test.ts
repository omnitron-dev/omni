import { createHash } from 'node:crypto';
import { Client, Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { privatePostgres } from '../../../../packages/titan-database/test/migration/private-postgres.js';
import {
  PostgresMigrationFence, type PostgresFenceOptions,
} from '../../src/project/preserved-postgres-fence.js';

const bin = process.env['TITAN_TEST_PG_BIN'];
const cluster = privatePostgres(bin!);
const key = (name: string) => createHash('sha256').update(name).digest('hex');
let config: Awaited<ReturnType<typeof cluster.start>>;
let data: Pool;
const options: PostgresFenceOptions = {
  database: 'isolated_data', schema: 'reserved', admin: 'postgres',
  migrator: 'schema_writer', writers: ['front', 'queue'], assertAuthority: async () => {},
};
const clients = new Set<Client>();
const fence = (changes: Partial<PostgresFenceOptions> = {}) => new PostgresMigrationFence(data, { ...options, ...changes });

async function login(user: string) {
  const client = new Client({ ...config, database: options.database, user });
  clients.add(client);
  await client.connect();
  return client;
}
async function disconnect(client: Client) {
  await client.end();
  clients.delete(client);
}
async function denied(user: string) {
  await expect(login(user)).rejects.toMatchObject({ code: '42501' });
}

// Never take a DSN from the environment. privatePostgres binds a fresh,
// mode-0700 Unix socket without TCP. Every role and database dies with it.
describe.skipIf(!bin)('exclusive PostgreSQL migration admission', () => {
  beforeAll(async () => {
    config = await cluster.start();
    const provisioning = new Client(config);
    await provisioning.connect();
    try {
      await provisioning.query('create database isolated_data');
      await provisioning.query('create role front login; create role queue login; create role schema_writer login connection limit 1');
    } finally { await provisioning.end(); }
    data = new Pool({ ...config, database: options.database, max: 1 });
  });

  beforeEach(async () => {
    await data.query(`
      drop schema if exists reserved cascade;
      create schema reserved authorization postgres;
      revoke all on database isolated_data from public, front, queue, schema_writer;
      grant connect on database isolated_data to front, queue`);
  });
  afterEach(async () => {
    for (const client of clients) await disconnect(client);
  });
  afterAll(async () => {
    try { await data?.end(); } finally { await cluster.stop(); }
  });

  it('revokes all writers, waits without killing admitted sessions and restores only the registered ACL', async () => {
    const api = fence();
    const session = await login('front');
    await session.query('begin');
    const start = await api.initialize(key('initial'));
    expect(start).toMatchObject({ state: 'open', inFlight: 1, revision: 1 });
    await denied('schema_writer');
    const closing = await api.close(start, key('fence'));
    expect(closing).toMatchObject({ state: 'closed', inFlight: 1, revision: 2 });
    expect(closing.epoch).not.toBe(start.epoch);
    await denied('front');
    await denied('queue');
    await expect(api.drain(closing, 0)).rejects.toThrow('held');
    await expect(api.beginMigration(closing, key('blocked'))).rejects.toThrow('drain');
    await expect(api.open(closing, key('blocked'))).rejects.toThrow('drain');
    expect((await session.query('select 1 as ok')).rows).toEqual([{ ok: 1 }]);
    await session.query('commit');
    await disconnect(session);
    const closed = await api.drain(closing, 2000);
    expect(closed.inFlight).toBe(0);
    const next = await api.open(closed, key('release'));
    expect(next.state).toBe('open');
    expect(next.epoch).not.toBe(closed.epoch);
    await login('front');
    await login('queue');
    await denied('schema_writer');
  });

  it('bounds verification and mutation by separate migration windows without an epoch ABA', async () => {
    const api = fence();
    const hold = await api.close(await api.initialize(key('start')), key('close'));
    await denied('schema_writer');
    let closed = hold;
    for (const phase of ['up', 'verify']) {
      const window = await api.beginMigration(closed, key(phase));
      expect(window).toMatchObject({ state: 'migrating', epoch: hold.epoch });
      await denied('front');
      await denied('queue');
      const session = await login('schema_writer');
      expect((await session.query('select current_user as role')).rows).toEqual([{ role: 'schema_writer' }]);
      await expect(session.query('select * from reserved.preserved_writer_fence')).rejects.toMatchObject({ code: '42501' });
      const finishing = await fence().endMigration(window, key(phase + '-end'));
      expect(finishing.inFlight).toBe(1);
      await disconnect(session);
      closed = await api.drain(finishing, 2000);
      await denied('schema_writer');
      expect(closed.epoch).toBe(hold.epoch);
      expect(closed.digest).not.toBe(hold.digest);
      await expect(api.open(hold, key('stale'))).rejects.toThrow('changed');
    }
    await expect(api.beginMigration(closed, key('verify'))).rejects.toThrow('reused');
    await expect(api.open({ ...closed, epoch: key('different') }, key('changed'))).rejects.toThrow('changed');
    expect((await api.open(closed, key('new'))).state).toBe('open');
  });

  it('recovers lost close and open acknowledgements from a fresh instance without reissuing ACL updates', async () => {
    const initial = await fence().initialize(key('start'));
    function uncertain() {
      const assertAuthority = vi.fn<PostgresFenceOptions['assertAuthority']>()
        .mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(Error('readback unavailable'));
      return fence({ assertAuthority });
    }
    await expect(uncertain().close(initial, key('fence'))).rejects.toThrow('readback unavailable');
    await denied('queue');
    const closed = await fence().read();
    expect(closed).toMatchObject({ key: key('fence'), revision: 2, state: 'closed' });
    await expect(fence().close(initial, key('fence'))).rejects.toThrow();
    await expect(uncertain().open(closed, key('launch'))).rejects.toThrow('readback unavailable');
    const open = await fence().read();
    expect(open).toMatchObject({ key: key('launch'), revision: 3, state: 'open' });
    await expect(fence().open(closed, key('launch'))).rejects.toThrow();
    expect(await fence().read()).toEqual(open);
  });

  it('rolls back both ACL and journal when the final authority check fails and admits a single CAS winner', async () => {
    const initial = await fence().initialize(key('start'));
    const assertAuthority = vi.fn<PostgresFenceOptions['assertAuthority']>()
      .mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('lease lost'));
    await expect(fence({ assertAuthority }).close(initial, key('rollback'))).rejects.toThrow('lease lost');
    expect(await fence().read()).toEqual(initial);
    await disconnect(await login('front'));
    const attempts = await Promise.allSettled(['first', 'second'].map(id => fence().close(initial, key(id))));
    expect(attempts.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(await fence().read()).toMatchObject({ state: 'closed', revision: 2 });
    await denied('front');
  });

  it('refuses unknown sessions, PUBLIC, grant options, role memberships, replication, or unexpected logins', async () => {
    await data.query('grant connect on database isolated_data to public');
    await expect(fence().initialize(key('invalid'))).rejects.toThrow('ACL');
    await data.query('revoke connect on database isolated_data from public');
    const initialized = await fence().initialize(key('start'));
    const extra = await login('postgres');
    await expect(fence().close(initialized, key('unknown'))).rejects.toThrow('session');
    await disconnect(extra);
    for (const [change, undo] of [
      ['grant connect on database isolated_data to front with grant option',
        'revoke grant option for connect on database isolated_data from front'],
      ['grant create on database isolated_data to queue', 'revoke create on database isolated_data from queue'],
      ['grant queue to front', 'revoke queue from front'],
      ['alter role schema_writer connection limit -1', 'alter role schema_writer connection limit 1'],
      ['create role unexpected login', 'drop role unexpected'],
      ['create publication extra', 'drop publication extra'],
    ] as const) {
      await data.query(change);
      try { await expect(fence().close(initialized, key(change))).rejects.toThrow(); }
      finally { await data.query(undo); }
    }
    expect(await fence().read()).toEqual(initialized);
  });

  it('refuses identity and journal replacement and an ACL reopened outside the fence', async () => {
    for (const writers of [['front', 'front'], ['postgres'], ['schema_writer'], []])
      expect(() => fence({ writers })).toThrow('Separate');
    const closed = await fence().close(await fence().initialize(key('start')), key('close'));
    await expect(fence({ writers: ['queue'] }).read()).rejects.toThrow();
    await data.query('grant connect on database isolated_data to front');
    await expect(fence().open(closed, key('release'))).rejects.toThrow('ACL');
    await data.query('revoke connect on database isolated_data from front');
    await data.query('update reserved.preserved_writer_fence set digest=repeat(\'a\',64) where revision=1');
    await expect(fence().open(closed, key('release'))).rejects.toThrow('journal');
    await denied('front');
    await denied('queue');
  });

  it('refuses a new login with a familiar name even when all role flags and ACLs still match', async () => {
    const api = fence();
    const closed = await api.close(await api.initialize(key('start')), key('close'));
    await data.query('drop role queue; create role queue login');
    await expect(api.read()).rejects.toThrow('journal');
    await expect(api.open(closed, key('open'))).rejects.toThrow('journal');
    await denied('front');
    await denied('queue');
  });
});
