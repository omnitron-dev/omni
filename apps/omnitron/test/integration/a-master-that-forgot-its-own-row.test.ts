import { TEST_POSTGRES_URL } from '@omnitron-dev/testing/env';
/**
 * A master that forgot its own row.
 *
 * The daemon registers itself in `nodes` at start (`registerNode`) and
 * dropped the id it got back; its heartbeat then had nothing to name and sent
 * the literal `'self'`, which a uuid column refuses. The row kept the
 * `lastHeartbeat` of the moment it was created — on the master, 2026-09-22,
 * 18:06:06 UTC, hours old while the daemon ran. See the job's side in
 * `test/daemon/a-heartbeat-for-a-row-called-self.spec.ts`.
 *
 * Against a real Postgres: the row, the uuid and the count of rows an UPDATE
 * reached are the database's answers, not a stand-in's.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { sql, type Kysely } from 'kysely';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';

import { FleetService } from '../../src/services/fleet.service.js';
import { FleetRpcService } from '../../src/services/fleet.rpc-service.js';
import type { OmnitronDatabase } from '../../src/database/schema.js';
import { requiresTestPostgres } from './requires-test-postgres.js';
import { databaseOfItsOwn, type OwnDatabase } from './a-database-of-its-own.js';

const TEST_PG_URL = TEST_POSTGRES_URL;
const testPg = await requiresTestPostgres(TEST_PG_URL);

let own: OwnDatabase | undefined;
let db: Kysely<OmnitronDatabase>;

beforeAll(async () => {
  if (!testPg.ok) return;
  own = await databaseOfItsOwn(TEST_PG_URL, `omnitron_fleet_self_${process.pid}`);
  db = own.db;
});

afterAll(async () => {
  await own?.drop();
});

beforeEach(async () => {
  if (!testPg.ok) return;
  await sql`TRUNCATE nodes CASCADE`.execute(db);
});

const fleet = () => new FleetService(db, { logger: createNullLogger() } as never, undefined);

const self = {
  hostname: 'build-workstation1.example',
  address: '127.0.0.1',
  port: 9700,
  role: 'leader' as const,
  metadata: { pid: 47939 },
};

describe.skipIf(!testPg.ok)('a master that forgot its own row', () => {
  it('knows which row is its own once it has registered itself', async () => {
    const svc = fleet();
    expect(svc.selfNodeId, 'nothing configured, nothing registered').toBeUndefined();

    const node = await svc.registerSelf(self);

    expect(svc.selfNodeId).toBe(node.id);
    expect(node.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('moves that row forward on every heartbeat', async () => {
    const svc = fleet();
    const node = await svc.registerSelf(self);
    await sql`UPDATE nodes SET "lastHeartbeat" = now() - interval '6 hours', status = 'offline'`.execute(db);

    const reached = await svc.heartbeat(svc.selfNodeId!);

    expect(reached).toBe(1);
    const row = await db.selectFrom('nodes').select(['lastHeartbeat', 'status']).where('id', '=', node.id).executeTakeFirstOrThrow();
    expect(Date.now() - new Date(row.lastHeartbeat as unknown as string).getTime()).toBeLessThan(60_000);
    expect(row.status).toBe('online');
  });

  it('answers a heartbeat for a row that is not there with nothing reached, not with success', async () => {
    expect(await fleet().heartbeat('ab30cd03-0000-4000-8000-000000000003')).toBe(0);
  });

  it('keeps a configured id over the one it registered', async () => {
    const svc = new FleetService(db, { logger: createNullLogger() } as never, 'configured-node');
    await svc.registerSelf(self);
    expect(svc.selfNodeId).toBe('configured-node');
  });
});

describe.skipIf(!testPg.ok)('Fleet placement holds', () => {
  it('keeps one registration under contention, including re-registration racing with a drain', async () => {
    const a = fleet(), b = fleet();
    const [first, peer] = await Promise.all([a.registerSelf(self), b.registerSelf(self)]);
    expect(first.id).toBe(peer.id);
    await Promise.all([a.drainNode(first.id), b.registerSelf({ ...self, hostname: 'renamed.example' })]);
    expect(await fleet().listNodes()).toEqual([expect.objectContaining({
      id: first.id, hostname: 'renamed.example', status: 'draining', address: self.address, port: self.port,
    })]);
    await expect(b.removeNode(first.id)).rejects.toThrow(/draining/i);
    expect((await b.registerNode(self)).status).toBe('draining');
  });

  it('updates liveness during a hold and rejects a delayed resume from the previous cycle', async () => {
    const svc = fleet();
    const { id: nodeId } = await svc.registerSelf(self);
    const rpc = new FleetRpcService(svc);
    const { drainRevision } = await rpc.drainNode({ nodeId });
    expect(await svc.heartbeat(nodeId)).toBe(1);
    expect(await rpc.drainNode({ nodeId })).toEqual({ success: true, drainRevision });
    expect(await rpc.getNode({ nodeId })).toMatchObject({ status: 'draining', heartbeatFresh: true, drainRevision });
    expect(await rpc.getSummary()).toMatchObject({ totalNodes: 1, drainingNodes: 1, onlineNodes: 0, offlineNodes: 0 });
    await expect(rpc.resumeNode({ nodeId, drainRevision })).resolves.toEqual({ success: true });
    expect(await svc.getNode(nodeId)).toMatchObject({ status: 'online', drainRevision: null });
    const next = await svc.drainNode(nodeId);
    expect(next).not.toBe(drainRevision);
    await expect(rpc.resumeNode({ nodeId, drainRevision })).rejects.toThrow(/revision/);
    expect(await fleet().getNode(nodeId)).toMatchObject({ status: 'draining', drainRevision: next });
    await svc.resumeNode(nodeId, next);
    await expect(svc.resumeNode(nodeId, next)).rejects.toThrow(/revision/);
    await svc.removeNode(nodeId);
    await expect(svc.drainNode(nodeId)).rejects.toThrow();
  });

  it('sweeps stale online members independently and requires a real heartbeat to resume', async () => {
    const svc = fleet();
    const held = await svc.registerSelf(self);
    const other = await svc.registerNode({ ...self, port: self.port + 1 });
    await svc.drainNode(held.id);
    await sql`UPDATE nodes SET "lastHeartbeat" = clock_timestamp() - interval '1 hour'`.execute(db);
    expect(await svc.sweepHeartbeats()).toBe(1);
    expect((await svc.getNode(other.id))?.status).toBe('offline');
    const member = await fleet().registerSelf(self);
    expect(member).toMatchObject({ id: held.id, status: 'draining', heartbeatFresh: false });
    const revision = member.drainRevision!;
    await expect(svc.resumeNode(held.id, revision)).rejects.toThrow(/heartbeat/);
    await sql`UPDATE nodes SET "lastHeartbeat" = null WHERE id = ${held.id}`.execute(db);
    await expect(svc.resumeNode(held.id, revision)).rejects.toThrow(/heartbeat/);
    await sql`UPDATE nodes SET "lastHeartbeat" = clock_timestamp() + interval '1 hour' WHERE id = ${held.id}`.execute(db);
    await expect(svc.resumeNode(held.id, revision)).rejects.toThrow(/heartbeat/);
    await svc.heartbeat(held.id);
    await svc.resumeNode(held.id, revision);
    expect((await svc.getNode(held.id))?.status).toBe('online');
  });

  it('removes only a reviewed hold for an unreachable member and leaves its heartbeat offline', async () => {
    const svc = fleet();
    const { id } = await svc.registerNode(self);
    const first = await svc.drainNode(id);
    await expect(svc.releaseOfflineNode(id, first)).rejects.toThrow(/heartbeat/);
    await sql`UPDATE nodes SET "lastHeartbeat" = clock_timestamp() + interval '1 hour'`.execute(db);
    await expect(svc.releaseOfflineNode(id, first)).rejects.toThrow(/heartbeat/);
    await sql`UPDATE nodes SET "lastHeartbeat" = clock_timestamp() - interval '1 hour'`.execute(db);
    const old = await svc.registerNode(self);
    expect(old.drainRevision).not.toBe(first);
    await expect(svc.releaseOfflineNode(id, first)).rejects.toThrow(/revision/);
    await svc.releaseOfflineNode(id, old.drainRevision!);
    expect(await svc.getNode(id)).toMatchObject({
      status: 'offline', heartbeatFresh: false, lastHeartbeat: old.lastHeartbeat, drainRevision: null,
    });
    await svc.removeNode(id);
    expect(await svc.getNode(id)).toBeNull();
  });

  it('refuses to pick an arbitrary row when an older registry has duplicate endpoints', async () => {
    const svc = fleet();
    const held = await svc.registerSelf(self);
    await svc.drainNode(held.id);
    await sql`INSERT INTO nodes (hostname, address, port) VALUES (${self.hostname}, ${self.address}, ${self.port})`.execute(db);
    await expect(svc.registerNode(self)).rejects.toThrow(/Multiple Fleet/);
    expect((await svc.getNode(held.id))?.status).toBe('draining');
  });
});
