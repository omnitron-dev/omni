import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sql, type Kysely } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { TEST_POSTGRES_URL } from '@omnitron-dev/testing/env';
import { readHostStorage, storageDecision, storageSnapshot } from '../../src/monitoring/host-storage.js';
import { AlertService } from '../../src/services/alert.service.js';
import { SlaveStorageService } from '../../src/services/slave-storage.service.js';
import { SyncService, type SyncBatch } from '../../src/services/sync.service.js';
import { SyncRpcService } from '../../src/services/sync.rpc-service.js';
import { projectStorageAlert } from '../../src/services/host-storage-alert.js';
import { registerDaemonJobs } from '../../src/daemon/daemon-scheduler.js';
import { STORAGE_ALERT_RULE, migration as pgSeed } from '../../src/database/migrations/018_host_storage_alert.js';
import * as sqliteSeed from '../../src/database/slave-migrations/002_host_storage_alert.js';
import { Findings, checkHostStorage } from '../../src/commands/doctor.js';
import type { OmnitronDatabase } from '../../src/database/schema.js';
import { databaseOfItsOwn, type OwnDatabase } from './a-database-of-its-own.js';
import { requiresTestPostgres } from './requires-test-postgres.js';

const fixture = vi.hoisted(() => ({ root: '', free: 100 * 1024 ** 3 }));
vi.mock('../../src/monitoring/host-storage.js', async (importActual) => {
  const actual = await importActual<typeof import('../../src/monitoring/host-storage.js')>();
  return {
    ...actual,
    readHostStorage: (root = fixture.root, platform: NodeJS.Platform = 'linux') =>
      actual.readHostStorage(root, platform, join(root, 'proc')),
  };
});
vi.mock('../../src/monitoring/desktop-notifier.js', () => ({ notifyDesktop: vi.fn() }));
vi.mock('../../src/monitoring/host-disk.js', () => ({
  diskAtHome: async () => ({ free: fixture.free, total: 200 * 1024 ** 3 }),
}));

const logger = createNullLogger();
const receipts: Array<{ status: string; eventId: string; value: string }> = [];
const project = {
  listWorkspaceNames: () => ['example'],
  loadProjectConfig: async () => ({
    monitoring: { alertSink: { app: 'api', service: 'Notifications', method: 'record' } },
  }),
};
const healthyApps = {
  list: () => [{ name: 'example/test/api', status: 'online', cpu: 0, memory: 100 }],
  getHandle: () => ({
    status: 'online',
    mode: 'bootstrap',
    supervisor: {
      getChildNames: () => ['sink'],
      getChildProxy: async () => ({
        getExposedServices: async () => [{ name: 'Notifications', methods: ['record'] }],
        callExposedService: async (_s: string, _m: string, args: [(typeof receipts)[number]]) => {
          receipts.push(args[0]);
          return true;
        },
      }),
    },
  }),
};
let dir: string;
let storage: SlaveStorageService;
let db: Kysely<OmnitronDatabase>;
let sync: SyncService;
let alerts: AlertService;
const rule = STORAGE_ALERT_RULE;
let now: number;
const slot = '0000:01:00.0';

async function write(path: string, text: string) {
  const file = join(fixture.root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text + '\n');
}
async function array(n: number, repaired = false) {
  const base = `block/md${n}/md/`;
  const members = {
    'dev-nvme0n1p1/state': 'in_sync,writemostly',
    [`dev-${repaired ? 'nvme7' : 'nvme1'}n1p1/state`]: repaired ? 'in_sync' : 'faulty',
  };
  await Promise.all(
    Object.entries({
      level: 'raid1',
      degraded: repaired ? '0' : '1',
      raid_disks: '2',
      array_state: 'clean',
      sync_action: 'idle',
      uuid: `79212bc4-d995-472e-bf37-feda807f100${n}`,
      ...members,
    }).map(([p, v]) => write(base + p, v))
  );
  if (repaired) await rm(join(fixture.root, base, 'dev-nvme1n1p1'), { recursive: true, force: true });
}
async function nvme(n: number, state: string, sectors: string, address = slot) {
  const base = `class/nvme/nvme${n}`;
  await Promise.all([
    write(base + '/state', state),
    write(base + '/address', address),
    write(base + '/transport', 'pcie'),
    write(`block/nvme${n}n1/size`, sectors),
    write(`block/nvme${n}n1/nsid`, '1'),
    mkdir(join(fixture.root, base, `nvme${n}n1`), { recursive: true }),
  ]);
}
async function node() {
  storage = new SlaveStorageService(logger, join(dir, 'node.db'));
  db = (await storage.getDb()) as unknown as Kysely<OmnitronDatabase>;
  sync = new SyncService(db, logger, 'node-reported-name', 'slave');
  alerts = new AlertService({ logger } as never, db, healthyApps as never, project as never, sync);
}
beforeEach(async () => {
  fixture.free = 100 * 1024 ** 3;
  dir = await mkdtemp(join(tmpdir(), 'host-storage-'));
  fixture.root = join(dir, 'sys');
  await Promise.all(['block', 'class/nvme'].map((p) => mkdir(join(fixture.root, p), { recursive: true })));
  receipts.length = 0;
  now = Date.now();
  await node();
});
afterEach(async () => {
  await storage.dispose();
  await rm(dir, { recursive: true, force: true });
});

async function rollbackPreserves(
  db: Kysely<OmnitronDatabase>,
  seed: { up(db: Kysely<unknown>): Promise<unknown>; down(db: Kysely<unknown>): Promise<unknown> }
) {
  const before = await db.selectFrom('alert_events').selectAll().orderBy('id').execute();
  const untyped = db as unknown as Kysely<unknown>;
  await seed.down(untyped);
  await seed.up(untyped);
  expect(await db.selectFrom('alert_events').selectAll().orderBy('id').execute()).toEqual(before);
}

it('reads independent kernel observations, reports source gaps and keeps private identity out of snapshots', async () => {
  await Promise.all([array(0), array(1), array(2), nvme(1, 'dead', '0')]);
  const storage = storageSnapshot(await readHostStorage());
  expect(storage.status).toBe('degraded');
  expect(storage.resources.map((r) => [r.name, r.health])).toEqual(
    ['md0', 'md1', 'md2', 'nvme1', 'nvme1n1'].map((n) => [n, 'degraded'])
  );
  expect(storage.resources[0]!.detail).toMatch(
    /degraded=1.*in_sync=1\/2.*nvme0n1p1=in_sync,writemostly.*nvme1n1p1=faulty/
  );
  expect(JSON.stringify(storage)).not.toMatch(/0000:01:00|79212bc4|privateKey|mirrors|\/sys\//);
  const findings = new Findings();
  await checkHostStorage(findings);
  expect(findings.all()).toMatchObject([
    {
      id: 'disk.hardware',
      severity: 'error',
      evidence: expect.arrayContaining([expect.stringContaining('nvme1 state=dead')]),
    },
  ]);
  await rm(join(fixture.root, 'block/md1/md/degraded'));
  expect((await readHostStorage()).resources.find((resource) => resource.name === 'md1')).toMatchObject({
    health: 'degraded',
    detail: expect.stringContaining('degraded=?'),
  });
  await rm(join(fixture.root, 'class'), { recursive: true });
  expect(await readHostStorage()).toMatchObject({
    status: 'degraded',
    issues: ['NVMe controller inventory unavailable'],
  });
  await rm(join(fixture.root, 'block'), { recursive: true });
  expect((await readHostStorage()).status).toBe('unknown');
  expect((await readHostStorage(fixture.root, 'darwin')).status).toBe('unsupported');
});

it('distinguishes every controller state, an empty inventory and an unreadable or missing reading', async () => {
  expect((await readHostStorage()).status).toBe('not-applicable');
  await rm(join(fixture.root, 'class/nvme'), { recursive: true });
  expect((await readHostStorage()).status).toBe('not-applicable');
  await write('class/nvme', 'obstructed inventory');
  expect((await readHostStorage()).status).toBe('unknown');
  await rm(join(fixture.root, 'class/nvme'));
  for (const state of [
    'new',
    'connecting',
    'resetting',
    'deleting',
    'deleting (no IO)',
    'unrecognized',
    'dead',
    'live',
  ]) {
    await nvme(3, state, '100');
    const [controller] = (await readHostStorage()).resources;
    expect(controller?.health).toBe(state === 'dead' ? 'degraded' : state === 'live' ? 'healthy' : 'unknown');
  }
  await write('block/nvme3n1/size', '');
  expect((await readHostStorage()).status).toBe('unknown');
});

it('does not accept an unrelated object reusing an unidentifiable kernel name', async () => {
  await write('class/nvme/nvme2/state', 'dead');
  const previous = storageDecision(await readHostStorage(), []);
  await rm(join(fixture.root, 'class/nvme/nvme2'), { recursive: true });
  await write('class/nvme/nvme2/state', 'live');
  const next = storageDecision(await readHostStorage(), previous.subjects);
  expect(next.firing).toBe(true);
  expect(next.value).toContain('restoration unconfirmed');
});

it('recognizes a standalone controller and namespace restored under new Linux names at the same PCI slot', async () => {
  await nvme(1, 'dead', '0');
  const initial = storageDecision(await readHostStorage(), []);
  await rm(join(fixture.root, 'class/nvme/nvme1'), { recursive: true });
  await rm(join(fixture.root, 'block/nvme1n1'), { recursive: true });
  await nvme(7, 'live', '200', '0000:07:00.0');
  expect(storageDecision(await readHostStorage(), initial.subjects).firing).toBe(true);
  await nvme(8, 'live', '200');
  const recovery = storageDecision(await readHostStorage(), initial.subjects);
  expect(recovery.firing).toBe(false);
  expect(recovery.restored).toEqual(['nvme8 state=live', 'nvme8n1 sectors=200']);
});

it('records an existing incident on the first evaluation and coalesces updates across restart, loss and verified replacement', async () => {
  await Promise.all([array(0), array(1), array(2)]);
  await db
    .updateTable('alert_rules')
    .set({ annotations: JSON.stringify({ summary: rule.summary, node: 'operator label' }) })
    .where('id', '=', rule.id)
    .execute();
  let initial: Promise<void> | undefined;
  registerDaemonJobs(
    {
      addInterval(name: string, _ms: number, run: () => Promise<void>, options?: { immediate?: boolean }) {
        if (name === 'alert-evaluation' && options?.immediate) initial = run();
      },
    } as never,
    {
      logger,
      orchestrator: healthyApps as never,
      authService: null,
      fleetService: null,
      infraService: null,
      alertService: alerts,
      logManager: {} as never,
      metricsService: {} as never,
      metricsInterval: 60_000,
      healthCheckInterval: 60_000,
    }
  );
  expect(initial).toBeDefined();
  await initial;
  now = Date.now();
  await Promise.all([alerts.evaluate(now + 1), alerts.evaluate(now + 1)]);
  expect(receipts.map((r) => r.status)).toEqual(['firing']);
  const event = (await alerts.getEvents())[0]!;
  expect(event.value).toContain('md2');
  await rollbackPreserves(db, sqliteSeed);
  await storage.dispose();
  await node();
  await nvme(1, 'dead', '0');
  await alerts.evaluate(now + 10);
  expect((await alerts.getEvents())[0]).toMatchObject({
    id: event.id,
    status: 'firing',
    value: expect.stringContaining('nvme1 state=dead'),
  });
  expect((await sync.drainBuffer()).entries).toHaveLength(2);
  await alerts.evaluate(now + 11);
  expect((await sync.drainBuffer()).entries).toHaveLength(2);
  await rename(fixture.root, fixture.root + '-held');
  await alerts.evaluate(now + 12);
  expect((await alerts.getEvents())[0]).toMatchObject({
    id: event.id,
    status: 'firing',
    value: expect.stringContaining('last fault: state=dead'),
  });
  await rename(fixture.root + '-held', fixture.root);
  await Promise.all([
    rm(join(fixture.root, 'class/nvme/nvme1'), { recursive: true }),
    rm(join(fixture.root, 'block/nvme1n1'), { recursive: true }),
  ]);
  // Different PCI slot and kernel number; complete mirror membership must prove the substitution.
  await Promise.all([nvme(7, 'live', '200', '0000:07:00.0'), array(0, true), array(1, true), array(2, true)]);
  await write('block/md2/md/raid_disks', '1');
  await alerts.evaluate(now + 13);
  expect((await alerts.getEvents())[0]!.status).toBe('firing');
  await write('block/md2/md/raid_disks', '2');
  await write('block/md2/md/sync_action', 'recover');
  await alerts.evaluate(now + 14);
  expect((await alerts.getEvents())[0]!.status).toBe('firing');
  await write('block/md2/md/sync_action', 'idle');
  await rename(join(fixture.root, 'block/md2'), join(fixture.root, 'block/md9'));
  await alerts.evaluate(now + 2 * 86_400_000);
  await alerts.evaluate(now + 2 * 86_400_000 + 1);
  expect(await alerts.getEvents()).toMatchObject([
    { id: event.id, status: 'resolved', value: expect.stringContaining('mirrors fully synchronized') },
  ]);
  expect(receipts.map((r) => [r.eventId, r.status])).toEqual([
    [event.id, 'firing'],
    [event.id, 'resolved'],
  ]);
  await rollbackPreserves(db, sqliteSeed);
});

const pg = await requiresTestPostgres(TEST_POSTGRES_URL);
async function diskOnly() {
  await db.updateTable('alert_rules').set({ enabled: false }).where('expression', 'not like', 'host.disk.free%').execute();
  fixture.free = 12 * 1024 ** 3;
  alerts = new AlertService({ logger } as never, db, healthyApps as never, undefined, sync);
  await alerts.evaluate(now);
}

it('retains a sustained disk incident offline, without a project sink or a compatible receiver', async () => {
  await diskOnly();
  const rpc = new SyncRpcService(sync);
  await alerts.evaluate(now + 59999);
  expect((await sync.drainBuffer()).entries).toEqual([]);
  await alerts.evaluate(now + 60000);
  await alerts.evaluate(now + 61000);
  expect((await rpc.drainBuffer({ storageAlertVersion: 1 })).entries).toEqual([]);
  const capable = { limit: 10, criticalAlertVersion: 1 };
  const pending = (await rpc.drainBuffer(capable)).entries;
  expect(pending.map(e => e.payload['status'])).toEqual(['firing']);
  expect((await rpc.drainBuffer(capable)).entries).toEqual(pending);
  expect(await db.selectFrom('alert_events').select('deliveredAt').execute()).toEqual([{ deliveredAt: null }]);
  await storage.dispose();
  await node();
  fixture.free = 90 * 1024 ** 3;
  await alerts.evaluate(now + 62000);
  const replay = (await new SyncRpcService(sync).drainBuffer(capable)).entries;
  expect(replay.map(e => e.payload['status'])).toEqual(['firing', 'resolved']);
  expect(replay[1]!.payload['eventId']).toBe(replay[0]!.payload['eventId']);
  expect(replay[0]!.payload).not.toHaveProperty('annotations');
  const ids = replay.map(e => e.id);
  await expect(sync.ackDrained(ids)).rejects.toThrow('Missing replication receipt');
  await expect(sync.ackDrained(ids, { version: 1, committedIds: ids, discardedIds: [ids[1]!] }))
    .rejects.toThrow('Conflicting replication receipt');
  expect((await sync.drainBuffer()).entries).toEqual(replay);
  const receipt = { version: 1 as const, committedIds: ids, discardedIds: [] };
  expect(await sync.ackDrained(ids, receipt)).toEqual({ released: 2 });
  expect(await sync.ackDrained(ids, receipt)).toEqual({ released: 0 });
  expect((await new SyncRpcService(sync).drainBuffer({ storageAlertVersion: 1 })).entries).toEqual([]);
});

it('exports an existing open incident once after enabling alerts, never its local annotations', async () => {
  const nodeSync = sync;
  sync = new SyncService(db, logger, 'node', 'slave', { categories: ['metrics'] });
  await diskOnly();
  await alerts.evaluate(now + 60000);
  const first = await db.selectFrom('alert_events').selectAll().executeTakeFirstOrThrow();
  expect((await nodeSync.drainBuffer()).entries).toEqual([]);
  alerts = new AlertService({ logger } as never, db, healthyApps as never, undefined, nodeSync);
  await alerts.evaluate(now + 61000);
  await alerts.evaluate(now + 62000);
  const { entries } = await nodeSync.drainBuffer();
  expect(entries).toHaveLength(1);
  expect(entries[0]!.payload).toMatchObject({ eventId: first.id, status: 'firing', format: 'critical-alert@1' });
  expect(entries[0]!.payload).not.toHaveProperty('annotations');
  expect(await alerts.getEvents()).toHaveLength(1);
});

it('mirrors the other three critical defaults without using an application sink', async () => {
  await db.updateTable('alert_rules').set({ enabled: false }).where('id', '=', rule.id).execute();
  let failed = true;
  const apps = { list: () => ['crashed', 'errored'].map(status => ({
    name: 'app-' + status, status: failed ? status : 'online', cpu: 0, memory: 0,
  })) };
  const infra = { getState: () => ({ services: {
    cache: { status: 'running', health: failed ? 'unhealthy' : 'healthy' },
  } }) };
  const stacks = { getInfraManager: () => ({ listInstances: () => [{ infra }] }) };
  alerts = new AlertService({ logger } as never, db, apps as never, stacks as never, sync);
  await alerts.evaluate(now);
  expect((await sync.drainBuffer()).entries.map(e => e.payload['rule'])).toEqual(['App crashed']);
  await alerts.evaluate(now + 60000);
  failed = false;
  await alerts.evaluate(now + 61000);
  const { entries } = await sync.drainBuffer();
  expect(entries).toHaveLength(6);
  for (const name of ['App crashed', 'App erroring', 'Container unhealthy']) {
    expect(entries.filter(e => e.payload['rule'] === name).map(e => e.payload['status'])).toEqual(['firing', 'resolved']);
  }
});

it('rolls the disk incident back when enqueue fails and retries on the next reading', async () => {
  await diskOnly();
  await sql`CREATE TRIGGER reject_disk BEFORE INSERT ON sync_buffer WHEN NEW.category = 'alerts'
    BEGIN SELECT raise(ABORT, 'offline write failed'); END`.execute(db);
  await expect(alerts.evaluate(now + 60000)).rejects.toThrow('offline write failed');
  expect(await alerts.getEvents()).toEqual([]);
  await sql`DROP TRIGGER reject_disk`.execute(db);
  await alerts.evaluate(now + 61000);
  expect((await sync.drainBuffer()).entries).toHaveLength(1);
});

it('offers negotiated incidents in a short separate page ahead of telemetry, then advances FIFO after the receipt', async () => {
  await sync.bufferBatch(Array.from({ length: 2100 }, (_, n) => ({ category: 'metrics' as const, payload: { n } })));
  await diskOnly();
  await alerts.evaluate(now + 60_000);
  await storage.dispose();
  await node();
  const rpc = new SyncRpcService(sync);
  const request = { limit: 1000, storageAlertVersion: 1, criticalAlertVersion: 1 };
  const plan = await sql<{ detail: string }>`
    EXPLAIN QUERY PLAN SELECT category, payload, createdAt, cast(id AS text) AS id FROM sync_buffer
    WHERE syncedAt IS NULL AND category = 'alerts' AND payload ->> 'format' IN (${'critical-alert@1'}, ${'host-storage@1'})
    ORDER BY createdAt, sync_buffer.id LIMIT 16
  `.execute(db);
  expect(plan.rows.map(row => row.detail).join(';')).toContain('idx_sync_pending_alerts');
  expect(plan.rows.map(row => row.detail).join(';')).not.toMatch(/TEMP B-TREE/);
  const fifo = await rpc.drainBuffer({ limit: 1, storageAlertVersion: 1 });
  expect(fifo.entries.map(e => e.payload['n'])).toEqual([0]);
  const first = await rpc.drainBuffer(request);
  expect(first.entries.map(e => e.category).slice(0, 4)).toEqual(['alerts']);
  expect(first.entries[0]!.payload['status']).toBe('firing');
  expect((await rpc.drainBuffer(request)).entries).toEqual(first.entries);
  const ids = first.entries.map(e => e.id);
  await expect(sync.ackDrained(ids)).rejects.toThrow(/receipt/);
  expect((await rpc.drainBuffer(request)).entries).toEqual(first.entries);
  await sync.ackDrained(ids, { version: 1, committedIds: ids, discardedIds: [] });
  fixture.free = 100 * 1024 ** 3;
  await alerts.evaluate(now + 70_000);
  const next = await rpc.drainBuffer(request);
  expect(next.entries).toHaveLength(1000);
  expect(next.entries.map(e => e.payload['n'])).toEqual(Array.from({ length: 1000 }, (_, i) => i));
  const committedIds = next.entries.map(e => e.id);
  await sync.ackDrained(committedIds, { version: 1, committedIds, discardedIds: [] });
  const end = await rpc.drainBuffer({ ...request, limit: 1 });
  expect(end.entries.map(e => e.payload['status'])).toEqual(['resolved']);
  const evidence = await sql<{ committedRows: number; evictedRows: number }>`SELECT committedRows, evictedRows FROM sync_replication_state`.execute(db);
  expect(evidence.rows).toEqual([{ committedRows: 1001, evictedRows: 0 }]);
});

it('keeps critical events local when the node excludes alerts from replication', async () => {
  sync = new SyncService(db, logger, 'node', 'slave', { categories: ['metrics'] });
  await diskOnly();
  await alerts.evaluate(now + 60000);
  expect(await alerts.getEvents()).toHaveLength(1);
  expect((await sync.drainBuffer()).entries).toEqual([]);
});

it('commits the firing transition and outbox together, then retries without duplicate delivery', async () => {
  await nvme(1, 'dead', '0');
  await sql`CREATE TRIGGER refuse_alert BEFORE INSERT ON sync_buffer WHEN NEW.category = 'alerts'
    BEGIN SELECT raise(ABORT, 'outbox unavailable'); END`.execute(db);
  await expect(alerts.evaluate(now)).rejects.toThrow('outbox unavailable');
  expect(await alerts.getEvents()).toEqual([]);
  expect(receipts).toEqual([]);
  await sql`DROP TRIGGER refuse_alert`.execute(db);
  await alerts.evaluate(now + 1);
  expect(receipts).toHaveLength(1);
  expect((await sync.drainBuffer()).entries).toHaveLength(1);
});
describe.skipIf(!pg.ok)('receipt-backed mesh storage alerts', () => {
  let master: OwnDatabase;
  beforeAll(async () => {
    master = await databaseOfItsOwn(TEST_POSTGRES_URL, `storage_alert_${process.pid}`);
  });
  afterAll(async () => {
    await master?.drop();
  });
  it('commits out-of-order revisions once per enrolled source, with independent local notifications', async () => {
    const target = new SyncService(master.db, logger, 'controller', 'master');
    const masterAlerts = new AlertService({ logger } as never, master.db, healthyApps as never, project as never);
    // Exercise the pre-018 shape. Historical annotation.node was written by both the receiver and rule authors.
    const untyped = master.db as unknown as Kysely<unknown>;
    await pgSeed.down!(untyped);
    await sql`ALTER TABLE alert_events DROP COLUMN "originNode", DROP COLUMN "legacyOrigin"`.execute(master.db);
    const legacyRule = await master.db
      .selectFrom('alert_rules')
      .select('id')
      .where('name', '=', 'App crashed')
      .executeTakeFirstOrThrow();
    const legacy = await master.db
      .insertInto('alert_events')
      .values({
        ruleId: legacyRule.id,
        status: 'firing',
        annotations: JSON.stringify({ node: 'historic-label' }),
        firedAt: new Date(now),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await pgSeed.up(untyped);
    await masterAlerts.evaluate(now);
    expect(await masterAlerts.getActiveAlerts()).toMatchObject([
      { id: legacy.id, node: null, reportedNode: 'historic-label' },
    ]);
    expect(receipts).toEqual([]);
    await master.db.deleteFrom('alert_events').where('id', '=', legacy.id).execute();
    const rpc = new SyncRpcService(sync);
    await nvme(1, 'dead', '0');
    // PostgreSQL normalizes jsonb key order. Identical readings across processes still refer to one unchanged revision.
    await masterAlerts.evaluate(now);
    await masterAlerts.evaluate(now + 1);
    const local = await masterAlerts.getEvents();
    expect(local).toMatchObject([{ status: 'firing', annotations: { storageRevision: 1 } }]);
    expect(local[0]!.annotations).not.toHaveProperty('storage');
    await master.db.deleteFrom('alert_events').where('id', '=', local[0]!.id).execute();
    receipts.length = 0;
    await alerts.evaluate(now);
    await write('class/nvme/nvme1/state', 'live');
    await alerts.evaluate(now + 1);
    await nvme(1, 'live', '200');
    await alerts.evaluate(now + 2);
    expect((await rpc.drainBuffer({ limit: 10 })).entries).toEqual([]);
    const batch = await rpc.drainBuffer({ limit: 10, storageAlertVersion: 1 });
    const [first, update, end] = batch.entries;
    expect(batch.entries.map((e) => e.payload['revision'])).toEqual([1, 2, 3]);
    expect(JSON.stringify(batch.entries)).not.toMatch(/"key"|"subjects"|"mirrors"|0000:01:00/);
    const a = randomUUID(),
      b = randomUUID();
    // A retained local DB that also holds a projection must keep both origins and all lifecycle receipts through rollback.
    await db.transaction().execute((trx) => projectStorageAlert(trx, a, first!.payload));
    await rollbackPreserves(db, sqliteSeed);
    await db.transaction().execute((trx) => projectStorageAlert(trx, a, end!.payload));
    await rollbackPreserves(db, sqliteSeed);
    const receive = (nodeId: string, ...entries: SyncBatch['entries']) =>
      target.receiveBatch({
        ...batch,
        nodeId,
        entries,
        checksum: createHash('sha256').update(JSON.stringify(entries)).digest('hex'),
      });
    await receive(a, update!);
    await receive(a, first!);
    await receive(b, { ...first!, payload: { ...first!.payload, node: a, originNode: a } });
    expect((await masterAlerts.getActiveAlerts()).map((x) => x.node).sort()).toEqual([a, b].sort());
    const called = receipts.length;
    // The master's healthy local snapshot must neither settle a replica nor deliver its notifications.
    await masterAlerts.evaluate(now + 3);
    expect(await masterAlerts.getActiveAlerts()).toHaveLength(2);
    expect(receipts).toHaveLength(called);
    await rollbackPreserves(master.db, { up: pgSeed.up, down: pgSeed.down! });
    const applied = await receive(a, end!);
    expect(applied.committedIds).toEqual([end!.id]);
    await receive(a, { ...first!, id: 'replayed-firing' });
    expect((await receive(a, end!)).duplicateIds).toEqual([end!.id]);
    expect((await masterAlerts.getActiveAlerts()).map((x) => x.node)).toEqual([b]);
    expect((await masterAlerts.getEvents()).map((e) => e.status).sort()).toEqual(['firing', 'resolved']);
    await rollbackPreserves(master.db, { up: pgSeed.up, down: pgSeed.down! });
    const ids = batch.entries.map((e) => e.id);
    const receipt = await receive(a, ...batch.entries);
    expect(receipt.committedIds).toEqual(expect.arrayContaining(ids));
    await sync.ackDrained(ids, { version: 1, committedIds: receipt.committedIds!, discardedIds: [] });
    expect((await sync.drainBuffer()).entries).toEqual([]);
    expect(
      (await sql<{ count: number }>`SELECT count(*)::int AS count FROM alert_events`.execute(master.db)).rows[0]?.count
    ).toBe(2);
  });
  it('keeps a changed local disk policy independent of the remote incident and its drill', async () => {
    const target = new SyncService(master.db, logger, 'controller', 'master');
    const service = new AlertService({ logger } as never, master.db, healthyApps as never);
    const policy = (await service.getRules()).find(r => r.name === 'Disk space below 50 GiB')!;
    const local = await service.updateRule(policy.id, { name: 'Local disk', expression: 'host.disk.free < 20000000000' });
    await diskOnly();
    await alerts.evaluate(now + 60000);
    const origin = randomUUID();
    const batch = await sync.drainBuffer();
    const incident = batch.entries[0]!;
    const drill = 'TEST: Omnitron critical delivery drill';
    const receive = async (entries: SyncBatch['entries']) => target.receiveBatch({
      ...batch, entries, nodeId: origin, checksum: createHash('sha256').update(JSON.stringify(entries)).digest('hex'),
    });
    const result = await receive([
      { ...incident, payload: { ...incident.payload, drill: true, annotations: { drill: true } } },
      { ...incident, id: '2', payload: { ...incident.payload, eventId: randomUUID(), value: drill } },
    ]);
    expect(result.committedIds?.sort()).toEqual([incident.id, '2'].sort());
    const active = (await service.getActiveAlerts()).filter(event => event.node === origin);
    expect(active).toHaveLength(2);
    expect(active.map(event => event.message)).toEqual(expect.arrayContaining([expect.stringContaining('50 GiB'), drill]));
    const marker = active.find(event => event.message === drill)!;
    const events = (await service.getEvents()).filter(event => active.some(a => a.id === event.id));
    expect(events.find(event => event.id === marker.id)?.annotations).toMatchObject({ node: origin, drill: true, summary: drill });
    expect(events.find(event => event.id !== marker.id)?.annotations).not.toHaveProperty('drill');
    expect(await service.getRules()).toContainEqual(local);
    expect((await service.getRules()).some(r => r.id === marker.ruleId)).toBe(false);
    await expect(service.updateRule(marker.ruleId, { enabled: true })).rejects.toThrow(/replicated/i);
    await expect(service.deleteRule(marker.ruleId)).rejects.toThrow(/replicated/i);
    expect(await master.db.selectFrom('alert_rules').select(['expression', 'enabled']).where('id', '=', marker.ruleId)
      .executeTakeFirst()).toEqual({ expression: 'host.disk.free < 53687091200', enabled: false });
  });

  it('uses the enrolled origin for critical incidents and retires only a committed batch', async () => {
    await diskOnly();
    await alerts.evaluate(now + 60000);
    fixture.free = 100 * 1024 ** 3;
    await alerts.evaluate(now + 62000);
    const batch = await sync.drainBuffer();
    expect(batch.entries).toHaveLength(2);
    const [start, end] = batch.entries;
    const controller = new SyncService(master.db, logger, 'controller', 'master');
    const a = randomUUID(), b = randomUUID();
    const receive = (nodeId: string, ...entries: SyncBatch['entries']) => controller.receiveBatch({
      ...batch, nodeId, entries, checksum: createHash('sha256').update(JSON.stringify(entries)).digest('hex'),
    });
    const view = () => master.db.selectFrom('alert_events').select(['originNode', 'status', 'deliveredAt'])
      .where('originNode', 'in', [a, b]).execute();
    await receive(a, end!);
    await receive(a, start!);
    await receive(b, { ...start!, payload: { ...start!.payload, node: a, originNode: a } });
    expect(await view()).toEqual(expect.arrayContaining([
      { originNode: a, status: 'resolved', deliveredAt: null },
      { originNode: b, status: 'firing', deliveredAt: null },
    ]));
    const result = await receive(a, ...batch.entries);
    const ids = batch.entries.map(e => e.id);
    expect(result.committedIds).toEqual(expect.arrayContaining(ids));
    expect((await sync.drainBuffer()).entries).toHaveLength(2);
    await sync.ackDrained(ids, { version: 1, committedIds: result.committedIds!, discardedIds: [] });
    expect((await sync.drainBuffer()).entries).toHaveLength(0);
    expect((await new SyncRpcService(sync).drainBuffer({ storageAlertVersion: 1 })).entries).toHaveLength(0);
    expect(await view()).toHaveLength(2);
  });
});
