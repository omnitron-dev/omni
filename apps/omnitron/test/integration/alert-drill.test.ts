import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql, type Kysely } from 'kysely';
import { beforeEach, afterEach, expect, it } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { TEST_POSTGRES_URL } from '@omnitron-dev/testing/env';
import { SlaveStorageService } from '../../src/services/slave-storage.service.js';
import { SyncService } from '../../src/services/sync.service.js';
import { SyncRpcService } from '../../src/services/sync.rpc-service.js';
import { AlertService } from '../../src/services/alert.service.js';
import { CRITICAL_DRILL_VALUE } from '../../src/services/critical-alert.js';
import type { OmnitronDatabase } from '../../src/database/schema.js';
import { databaseOfItsOwn } from './a-database-of-its-own.js';
import { requiresTestPostgres } from './requires-test-postgres.js';

const logger = createNullLogger();
const pg = await requiresTestPostgres(TEST_POSTGRES_URL);
let dir: string;
let storage: SlaveStorageService;
let db: Kysely<OmnitronDatabase>;
let sync: SyncService;
let rpc: SyncRpcService;
const request = { limit: 1000, criticalAlertVersion: 1, storageAlertVersion: 1 };

async function open() {
  storage = new SlaveStorageService(logger, join(dir, 'node.db'));
  db = (await storage.getDb()) as unknown as Kysely<OmnitronDatabase>;
  sync = new SyncService(db, logger, 'worker', 'slave');
  rpc = new SyncRpcService(sync);
}
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'alert-drill-')); await open(); });
afterEach(async () => { await storage.dispose(); await rm(dir, { recursive: true, force: true }); });

it('keeps the exact TEST pair across worker restart, with no local incident and no guessed acknowledgement', async () => {
  const t = await rpc.issueAlertDrill();
  expect((await rpc.drainBuffer({ limit: 10 })).entries).toEqual([]);
  const first = await rpc.drainBuffer(request);
  expect(first.entries.map(e => e.id)).toEqual([t.firing, t.resolved]);
  expect(first.entries.map(e => e.payload)).toMatchObject(['firing','resolved'].map(status =>
    ({ eventId: t.eventId, status, format: 'critical-alert@1', value: CRITICAL_DRILL_VALUE })));
  await storage.dispose();
  await open();
  expect((await rpc.drainBuffer(request)).entries).toEqual(first.entries);
  expect(await db.selectFrom('alert_events').select('id').execute()).toEqual([]);
  expect((await rpc.inspectAlertDrill(t)).map(r => r.outcome)).toEqual([null, null]);
  await expect(rpc.inspectAlertDrill({ ...t, eventId: randomUUID() })).rejects.toThrow('Unrelated');
  await expect(rpc.inspectAlertDrill({ ...t, resolved: t.firing })).rejects.toThrow('ordered');
  await rpc.ackDrained({ ids: [t.firing, t.resolved], receipt: { version: 1, committedIds: [t.firing], discardedIds: [t.resolved] } });
  expect((await rpc.inspectAlertDrill(t)).map(r => r.outcome)).toEqual(['committed', 'discarded']);
});

it('refuses a disabled route and rejects partial enqueue', async () => {
  const off = new SyncService(db, logger, 'worker', 'slave', { categories: ['metrics'] });
  await expect(new SyncRpcService(off).issueAlertDrill()).rejects.toThrow('disabled');
  await sql`CREATE TRIGGER refuse_resolve BEFORE INSERT ON sync_buffer WHEN NEW.payload ->> 'status' = 'resolved'
    BEGIN SELECT raise(ABORT, 'deliberately unavailable'); END`.execute(db);
  await expect(rpc.issueAlertDrill()).rejects.toThrow('deliberately unavailable');
  expect((await rpc.drainBuffer(request)).entries).toEqual([]);
});

it.skipIf(!pg.ok)('verifies two outcomes on both machines and one closed record in real Alerts after a lost acknowledgement', async () => {
  const master = await databaseOfItsOwn(TEST_POSTGRES_URL, 'alert_drill_' + process.pid);
  try {
    const controller = new SyncService(master.db, logger, 'controller', 'master');
    const alerts = new AlertService({ logger } as never, master.db, { list: () => [] } as never);
    const nodeId = randomUUID();
    await sync.bufferBatch(Array.from({ length: 1500 }, (_, n) => ({ category: 'metrics' as const, payload: { n } })));
    const t = await rpc.issueAlertDrill();
    const verify = async (id = nodeId) => controller.verifyAlertDrill(id, t, await rpc.inspectAlertDrill(t));
    expect((await verify()).state).toBe('pending');
    const batch = { ...await rpc.drainBuffer(request), nodeId };
    expect(batch.entries.map(r => r.id)).toEqual([t.firing, t.resolved]);
    expect((await controller.receiveBatch(batch)).committedIds?.sort()).toEqual([t.firing,t.resolved].sort());
    expect((await verify()).state).toBe('pending');
    const replay = await controller.receiveBatch({ ...await rpc.drainBuffer(request), nodeId });
    expect(replay.duplicateIds?.sort()).toEqual([t.firing,t.resolved].sort());
    await rpc.ackDrained({ ids:[t.firing,t.resolved], receipt:{ version:1, committedIds:replay.committedIds!, discardedIds:[] } });
    const proof = await verify();
    expect(proof.state).toBe('confirmed');
    expect((await verify(randomUUID())).state).not.toBe('confirmed');
    const rows = await alerts.getEvents();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ node:nodeId, id:proof.projectionId, status:'resolved', value:CRITICAL_DRILL_VALUE, annotations:{ drill:true },
      sourceRule:{ name:'Disk space below 50 GiB', expression:'host.disk.free < 53687091200' } });
    expect(await alerts.getActiveAlerts()).toEqual([]);
    const source = await rpc.inspectAlertDrill(t);
    source[1]!.outcome = 'discarded';
    expect((await controller.verifyAlertDrill(nodeId,t,source)).state).toBe('failed');
  } finally { await master.drop(); }
});
