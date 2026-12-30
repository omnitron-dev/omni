import Database from 'better-sqlite3';
import { Kysely, SqliteDialect, SqliteQueryCompiler } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import type { OmnitronDatabase } from '../../src/database/schema.js';
import { FleetService } from '../../src/services/fleet.service.js';

// Run the actual UPDATE predicates and RETURNING clauses against in-memory
// rows. Only the PostgreSQL clock and timestamp syntax need adaptation to
// SQLite's integer milliseconds. Registration locks are covered in integration.
class MillisecondCompiler extends SqliteQueryCompiler {
  override compileQuery(...args: Parameters<SqliteQueryCompiler['compileQuery']>) {
    const query = super.compileQuery(...args);
    return {
      ...query,
      sql: query.sql.replaceAll('::double precision', '').replaceAll("interval '1 millisecond'", '1'),
      parameters: query.parameters.map((value) => (value instanceof Date ? value.getTime() : value)),
    };
  }
}

class MemoryDialect extends SqliteDialect {
  override createQueryCompiler() {
    return new MillisecondCompiler();
  }
}

let db: Kysely<OmnitronDatabase>;
let fleet: FleetService;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const database = new Database(':memory:');
  database.function('clock_timestamp', () => Date.now());
  database.function('greatest', (a, b) => Math.max(Number(a), Number(b)));
  database.function('date_trunc', (_unit, value) => Math.floor(Number(value)));
  database.exec(`
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY, status TEXT, lastHeartbeat INTEGER, updatedAt INTEGER,
      createdAt INTEGER, address TEXT, port INTEGER
    );
    INSERT INTO nodes VALUES
      ('a','online',clock_timestamp(),clock_timestamp(),clock_timestamp(),'member.example',9700),
      ('b','online',clock_timestamp(),clock_timestamp(),clock_timestamp(),'member.example',9701);
  `);
  db = new Kysely<OmnitronDatabase>({ dialect: new MemoryDialect({ database }) });
  fleet = new FleetService(db, { logger: createNullLogger() } as never);
});

afterEach(async () => {
  vi.useRealTimers();
  await db.destroy();
});

it('survives a heartbeat and sweep while an adjacent member goes offline', async () => {
  const revision = await fleet.drainNode('a');
  expect(await fleet.listDrainingEndpoints()).toEqual([{ address: 'member.example', port: 9700 }]);
  vi.setSystemTime(Date.now() + 31_000);
  expect(await fleet.sweepHeartbeats()).toBe(1);
  expect(await fleet.getNode('b')).toMatchObject({ status: 'offline' });
  await expect(fleet.resumeNode('a', revision)).rejects.toThrow(/heartbeat/);
  await expect(fleet.removeNode('a')).rejects.toThrow(/draining/);
  expect(await fleet.heartbeat('a')).toBe(1);
  expect(await fleet.getNode('a')).toMatchObject({
    status: 'draining',
    drainRevision: revision,
    heartbeatFresh: true,
    address: 'member.example',
    port: 9700,
  });
  await expect(fleet.releaseOfflineNode('a', revision)).rejects.toThrow(/heartbeat/);
  await fleet.resumeNode('a', revision);
  expect(await fleet.listDrainingEndpoints()).toEqual([]);
  expect(await fleet.getNode('a')).toMatchObject({ status: 'online', drainRevision: null });
});

it('rejects a replay even when the new drain starts in the same millisecond', async () => {
  const first = await fleet.drainNode('a');
  expect(await fleet.drainNode('a')).toBe(first);
  await fleet.resumeNode('a', first);
  const next = await fleet.drainNode('a');
  expect(next).not.toBe(first);
  await expect(fleet.resumeNode('a', first)).rejects.toThrow(/revision/);
  expect(await fleet.getNode('a')).toMatchObject({ status: 'draining', drainRevision: next });
});

it('permits separate offline removal after expiry without fabricating a heartbeat', async () => {
  const revision = await fleet.drainNode('a');
  const before = await fleet.getNode('a');
  vi.setSystemTime(Date.now() + 30_000);
  await expect(fleet.releaseOfflineNode('a', revision)).rejects.toThrow(/heartbeat/);
  vi.setSystemTime(Date.now() + 1);
  await fleet.releaseOfflineNode('a', revision);
  expect(await fleet.getNode('a')).toMatchObject({ status: 'offline', lastHeartbeat: before?.lastHeartbeat });
  await fleet.removeNode('a');
  expect(await fleet.heartbeat('a')).toBe(0);
});
