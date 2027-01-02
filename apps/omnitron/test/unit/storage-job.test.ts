import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi, type TestContext } from 'vitest';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { StorageAdmission, reservedHostBytes } from '../../src/infrastructure/storage-admission.js';
import { InfrastructureRpcService } from '../../src/services/infrastructure.rpc-service.js';
import type { StorageSnapshot, VolumeUse } from '../../src/shared/dto/storage.js';
import {
  bindStorageJob, openStorageJournal, readStorageHeadroom, storageRecoveryDigest,
  type StorageJobEntry, type StorageJobJournal, type StorageJobKey, type StorageJobPolicy, type StorageJobReceipt,
  type StoragePeak, type StoragePeakHeadroom, type StorageRecoveryPermit,
} from '../../src/shared/storage-batch.js';

const GiB = 1024 ** 3;
const scope = { project: 'demo', stack: 'local', job: 'catalog' };
const owner = 'scheduler/epoch/root-policy';
const id = 'page-1';
const pending = { state: 'reconcile', batch: id };
const key: StorageJobKey = { ...scope, owner, id, revision: 0, version: 'content-principal-and-cursor' };
const destinations = (['postgres-data', 'postgres-wal', 'minio-data'] as const).map((role, i) => ({
  service: i < 2 ? 'db' : 'store', role, containerId: (i < 2 ? 'a' : 'b').repeat(64),
  startedAt: '2026-06-01T12:00:00.000000123Z', mount: '/data', maxBytes: GiB,
}));
const policy: StorageJobPolicy = { ...scope, expectedOwner: owner, destinations, maxScratchBytes: GiB };

function fixture() {
  vi.useFakeTimers({ now: new Date('2026-06-02T12:00:00.000Z') });
  let record: unknown = null;
  const db: ConstructorParameters<typeof StorageAdmission>[0] = {
    kvGetSync: <T>() => structuredClone(record) as T | null,
    kvUpdateSync: <T>(_key: string, update: (current: T | null) => T) => {
      const next = update(structuredClone(record) as T | null);
      record = structuredClone(next);
      return next;
    },
  };
  const model = { owner, available: 24 * GiB, observations: [] as string[], change: (_s: StorageSnapshot) => {} };
  const openAdmission = () => new StorageAdmission(db, async () => {
    const measuredAt = new Date().toISOString();
    const capacity = { totalBytes: 512 * GiB, availableBytes: model.available, observedAt: measuredAt };
    const uses: VolumeUse[] = destinations.map(pin => ({ ...pin, ...scope, container: pin.service, ...capacity }));
    const snapshot: StorageSnapshot = {
      id: randomUUID(), owner: model.owner, measuredAt, expiresAt: new Date(Date.now() + 30_000).toISOString(),
      writeVerified: false, gaps: [], volumes: [{ ...capacity, engine: 'test', device: '100', filesystemId: 'one', uses }],
      host: [{ role: 'vm', device: '1', ...capacity }, { role: 'backing', device: '2', ...capacity },
        { role: 'scratch', device: '1', ...capacity }],
    };
    model.observations.push(snapshot.id);
    model.change(snapshot);
    return snapshot;
  }, () => model.owner);
  const admission = openAdmission();
  const rpc = new InfrastructureRpcService(() => null);
  rpc.setStorageAdmission(admission);
  const settle = vi.spyOn(rpc, 'settleStorage');
  const reserve = vi.spyOn(rpc, 'reserveStorage');
  const submit = vi.spyOn(rpc, 'submitStorage');
  const entry: StorageJobEntry = {
    key: { ...key }, state: 'ready', scratchBytes: 1024,
    volumes: destinations.map(({ maxBytes, ...pin }) => ({ ...pin, bytes: maxBytes })),
  };
  // Simulate a single durable journal shared by two worker bindings. The
  // application, independently of the owner, publishes a terminal receipt.
  const records: { proof?: StorageJobReceipt; rollback?: StorageJobKey; claimed?: boolean } = {};
  const claim = vi.fn(async (expected: StorageJobKey, expiresAt: string) => {
    if (entry.state !== 'ready' || expected.version !== entry.key.version ||
      expected.id !== entry.key.id || expected.revision !== entry.key.revision || Date.now() >= Date.parse(expiresAt)) return false;
    entry.state = 'started';
    return true;
  });
  const execute = vi.fn(async (actual: StorageJobKey, _expiresAt: string) => {
    records.proof = { ...actual, outcome: 'committed' };
  });
  const journal: StorageJobJournal = {
    resolve: async item => item === id ? structuredClone(entry) : undefined,
    claim, execute,
    receipt: async () => records.proof,
    claimSettlement: async () => {
      if (records.claimed) return false;
      records.claimed = true;
      return true;
    },
    confirmRollback: async ack => { records.rollback = { ...ack }; return true; },
    rollbackConfirmation: async () => records.rollback,
  };
  const bind = () => bindStorageJob(rpc, policy, journal);
  return { rpc, model, journal, entry, records, claim, execute, reserve, submit, settle, bind, openAdmission, ...bind(),
    debt: () => reservedHostBytes(db, Date.now()), status: () => admission.status(scope) };
}

afterEach(() => { vi.useRealTimers(); });

const pg = { ...scope, expectedOwner: owner, destinations: destinations.slice(0, 2) };
const unknown = { state: 'unknown', unit: 'byte', writeVerified: false };
const pgPeak = { volumes: [
  { service: 'db', role: 'postgres-data', bytes: 75 },
  { service: 'db', role: 'postgres-wal', bytes: 42 },
], scratchBytes: 8 } as const satisfies StoragePeak;

it.each(['fits', 'data', 'wal', 'vm', 'backing'])(
  'matches the peak to admission at the byte boundary including outstanding holds (%s)', async short => {
    const x = fixture();
    const floor = Math.floor(1024 * GiB / 100) + 2 * GiB + 1;
    const missing = (limit: string) => Number(short === limit);
    x.model.change = sample => {
      const group = sample.volumes[0]!;
      // Data shares the VM group with object storage, WAL does not.
      const data = { totalBytes: 1024 * GiB, availableBytes: floor + 10 + 125 - missing('data') };
      const wal = { availableBytes: 8 * GiB + 10 + 50 - missing('wal') };
      sample.volumes = [
        { ...group, ...data, uses: [group.uses[0]!, group.uses[2]!].map(use => ({ ...use, ...data })) },
        { ...group, ...wal, device: '101', filesystemId: 'two', uses: [{ ...group.uses[1]!, ...wal }] },
      ];
      for (const h of sample.host) h.availableBytes = 8 * GiB + 10 + 125 - missing(h.role);
    };
    const hold = await x.rpc.reserveStorage({ ...scope, job: 'other', expectedOwner: owner,
      revision: 0, batch: 'held', snapshot: (await x.rpc.observeStorage()).id, volumes: [], scratchBytes: 10 });
    expect(hold.state).toBe('reserved');
    const sample = await x.rpc.observeStorage(), reads = x.model.observations.length;
    const status = vi.spyOn(x.rpc, 'storageStatus');
    const view: StoragePeakHeadroom = await readStorageHeadroom(x.rpc, { ...pg, maxScratchBytes: 8 }, sample, pgPeak);
    expect(view).toMatchObject({ state: 'observed', writeVerified: false, fitsPeak: short === 'fits', volumes: [
      { combinedPeak: true, reserveBytes: floor, requiredBytes: 125, heldBytes: 10, deficitBytes: missing('data') },
      { combinedPeak: false, requiredBytes: 50, heldBytes: 10, deficitBytes: missing('wal') },
    ], host: [
      { roles: ['vm', 'scratch'], requiredBytes: 125, heldBytes: 10, deficitBytes: missing('vm') },
      { roles: ['backing'], requiredBytes: 125, heldBytes: 10, deficitBytes: missing('backing') },
    ] });
    expect(status).toHaveBeenCalledExactlyOnceWith({ ...scope, headroom: sample.id });
    expect(x.model.observations).toHaveLength(reads);
    expect(x.reserve).toHaveBeenCalledOnce();
    expect(x.submit).not.toHaveBeenCalled();
    expect(x.settle).not.toHaveBeenCalled();
    const actual = await x.rpc.reserveStorage({ ...scope, expectedOwner: owner, revision: 0, batch: id,
      snapshot: sample.id, volumes: [...pgPeak.volumes], scratchBytes: pgPeak.scratchBytes });
    if (short === 'fits') {
      if (actual.state !== 'reserved') throw Error('Expected a reservation at equality');
      expect((await x.rpc.submitStorage(actual.reservation)).state).toBe('admitted');
    } else {
      const requiredBytes = short === 'wal' ? 50 : 125;
      expect(actual).toMatchObject({ reason: 'insufficient', requiredBytes, availableBytes: requiredBytes - 1 });
    }
  });

it('charges the peak to unselected VM object storage and doubles only the requested PUT', async () => {
  const x = fixture();
  x.model.change = sample => {
    const group = sample.volumes[0]!;
    sample.volumes = [
      { ...group, uses: group.uses.slice(0, 2) },
      { ...group, filesystemId: 'two', uses: [{ ...group.uses[2]!, availableBytes: 8 * GiB - 1 }] },
    ];
  };
  const sample = await x.rpc.observeStorage();
  expect(await readStorageHeadroom(x.rpc, { ...pg, maxScratchBytes: 8 }, sample, pgPeak)).toMatchObject({
    fitsPeak: false, volumes: [{ requiredBytes: 125, deficitBytes: 0 },
      { requiredBytes: 125, destinations: [], combinedPeak: true, marginBytes: -1, deficitBytes: 126 }],
  });
  const put: StoragePeak = { volumes: [...pgPeak.volumes, { role: 'minio-data', service: 'store', bytes: 3 }], scratchBytes: 8 };
  expect(await readStorageHeadroom(x.rpc, policy, sample, put)).toMatchObject({
    fitsPeak: false, volumes: [{ requiredBytes: 125 }, { requiredBytes: 131, deficitBytes: 132 }],
    host: [{ requiredBytes: 131 }, { requiredBytes: 131 }],
  });
  expect(x.reserve).not.toHaveBeenCalled();
});

it('withholds all peak figures on invalid, incomplete or unbounded demands and unsafe arithmetic', async () => {
  const x = fixture(), sample = await x.rpc.observeStorage();
  const pins = { ...pg, maxScratchBytes: 8 };
  const [data, wal] = pgPeak.volumes;
  const status = vi.spyOn(x.rpc, 'storageStatus');
  for (const invalid of [
    undefined, null, {}, { volumes: [data, wal] }, { ...pgPeak, scratchBytes: 9 }, { ...pgPeak, owner },
    { ...pgPeak, volumes: [data] }, { ...pgPeak, volumes: [data, data] }, { ...pgPeak, volumes: [data, wal, wal] },
    { ...pgPeak, volumes: [{ ...data, mount: '/foreign' }, wal] },
    { ...pgPeak, volumes: [{ ...data, service: 'other' }, wal] },
    ...[0, -1, 1.5, NaN, Infinity, GiB + 1, Number.MAX_SAFE_INTEGER + 1]
      .map(bytes => ({ ...pgPeak, volumes: [{ ...data, bytes }, wal] })),
  ]) expect(await readStorageHeadroom(x.rpc, pins, sample, invalid as StoragePeak)).toEqual(unknown);
  expect(await readStorageHeadroom(x.rpc, pg, sample, pgPeak)).toEqual(unknown);
  const large = { ...pg, destinations: pg.destinations.map(d => ({ ...d, maxBytes: Number.MAX_SAFE_INTEGER })) };
  expect(await readStorageHeadroom(x.rpc, large, sample, { volumes: [{ ...data, bytes: Number.MAX_SAFE_INTEGER }, wal] }))
    .toEqual(unknown);
  expect(status).not.toHaveBeenCalled();
  expect(x.reserve).not.toHaveBeenCalled();
});

it('rejects a changed hold set, even when submission leaves the peak debt unchanged', async () => {
  const x = fixture(), writer = x.openAdmission();
  const view = (sample: StorageSnapshot) => readStorageHeadroom(x.rpc, { ...pg, maxScratchBytes: 8 }, sample, pgPeak);
  const initial = await x.rpc.observeStorage();
  const reserved = await writer.reserve({ ...scope, job: 'other', expectedOwner: owner,
    revision: 0, batch: 'held', snapshot: (await writer.observe()).id, volumes: [], scratchBytes: 10 });
  if (reserved.state !== 'reserved') throw Error('Expected hold');
  expect(await view(initial)).toEqual(unknown);
  const held = await x.rpc.observeStorage();
  expect(await view(held)).toMatchObject({ state: 'observed', volumes: [{ heldBytes: 10 }] });
  expect((await writer.submit(reserved.reservation)).state).toBe('admitted');
  expect(await view(held)).toEqual(unknown);
  const submitted = await x.rpc.observeStorage();
  expect(await view(submitted)).toMatchObject({ state: 'observed', volumes: [{ heldBytes: 10 }] });
  writer.settle(reserved.reservation, 'committed');
  expect(await view(submitted)).toEqual(unknown);
  vi.advanceTimersByTime(1);
  expect(await view(await x.rpc.observeStorage())).toMatchObject({ state: 'observed', volumes: [{ heldBytes: 0 }] });
  expect(x.reserve).not.toHaveBeenCalled();
  expect(x.submit).not.toHaveBeenCalled();
  expect(x.settle).not.toHaveBeenCalled();
});

it('withholds the peak for an incomplete VM, replaced mount, changed owner or expired sample', async () => {
  const x = fixture(), pins = { ...pg, maxScratchBytes: 8 };
  const view = (sample: StorageSnapshot) => readStorageHeadroom(x.rpc, pins, sample, pgPeak);
  x.model.change = sample => { sample.host = sample.host.filter(h => h.role !== 'backing'); };
  expect(await view(await x.rpc.observeStorage())).toEqual(unknown);
  x.model.change = sample => { sample.volumes[0]!.uses[1]!.mount = '/changed'; };
  expect(await view(await x.rpc.observeStorage())).toEqual(unknown);
  x.model.change = () => {};
  const sample = await x.rpc.observeStorage();
  x.model.owner = 'replacement';
  expect(await view(sample)).toEqual(unknown);
  x.model.owner = owner;
  vi.advanceTimersByTime(30_000);
  expect(await view(sample)).toEqual(unknown);
  expect(x.reserve).not.toHaveBeenCalled();
});

it('reads storage headroom on the control plane without refreshing inventory or disclosing tickets', async () => {
  expect(Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, InfrastructureRpcService.prototype, 'storageStatus'))
    .toEqual({ roles: ['admin', 'operator', 'service_role'] });
  const x = fixture();
  const reserve = async (job: string) => {
    const result = await x.rpc.reserveStorage({ ...scope, job, expectedOwner: owner, revision: 0, batch: 'private',
      snapshot: (await x.rpc.observeStorage()).id,
      volumes: pg.destinations.map(({ service, role }) => ({ service, role, bytes: GiB })) });
    if (result.state !== 'reserved') throw Error('Missing reservation');
    return result.reservation;
  };
  const first = await reserve(scope.job);
  expect((await x.rpc.submitStorage(first)).state).toBe('admitted');
  const second = await reserve('other');
  x.model.available = 6 * GiB;
  expect((await x.rpc.submitStorage(second)).state).toBe('paused_capacity');
  expect(await x.rpc.storageActivity()).toContainEqual(expect.objectContaining({ job: 'other', phase: 'paused_capacity' }));
  for (const delay of [0, 30_001]) {
    vi.advanceTimersByTime(delay);
    const sample = await x.rpc.observeStorage(), before = x.status(), reads = x.model.observations.length;
    vi.advanceTimersByTime(1);
    const result = await readStorageHeadroom(x.rpc, pg, sample);
    const limit = { observedAt: sample.measuredAt, availableBytes: 6 * GiB, reserveBytes: 8 * GiB,
      beforeHoldsBytes: -2 * GiB, heldBytes: 4 * GiB, marginBytes: -6 * GiB };
    expect(result).toEqual({ state: 'observed', unit: 'byte', writeVerified: false, owner, snapshot: sample.id,
      measuredAt: sample.measuredAt, observedAt: sample.measuredAt, expiresAt: sample.expiresAt,
      checkedAt: new Date().toISOString(), minimumMarginBytes: -6 * GiB,
      volumes: [{ ...limit, engine: 'test', device: '100', filesystemId: 'one', combinedPeak: true,
        destinations: pg.destinations.map(({ role, service }) => ({ role, service })) }],
      host: [{ ...limit, device: '1', roles: ['vm', 'scratch'] }, { ...limit, device: '2', roles: ['backing'] }] });
    expect(x.model.observations).toHaveLength(reads);
    expect(x.status()).toEqual(before);
    expect((await x.rpc.storageStatus(scope)).headroom).toBeUndefined();
  }
  expect(x.reserve).toHaveBeenCalledTimes(2);
  expect(x.submit).toHaveBeenCalledTimes(2);
  expect(x.settle).not.toHaveBeenCalled();
});

it('reports distinct PG and WAL headroom and the common VM peak once on each shared limit', async () => {
  const x = fixture();
  x.model.change = sample => {
    const base = sample.volumes[0]!;
    sample.volumes = base.uses.map((use, i) => {
      const availableBytes = [30, 20, 17][i]! * GiB;
      return { ...base, filesystemId: String(i), availableBytes, uses: [{ ...use, availableBytes }] };
    });
    for (const h of sample.host) {
      h.device = '100';
      if (h.role === 'backing') h.availableBytes = 17 * GiB;
    }
  };
  const decision = await x.rpc.reserveStorage({ ...scope, expectedOwner: owner, revision: 0, batch: 'combined',
    snapshot: (await x.rpc.observeStorage()).id, scratchBytes: GiB,
    volumes: destinations.map(({ role, service }, i) => ({ role, service, bytes: (i ? 2 : 1) * GiB })) });
  expect(decision.state).toBe('reserved');
  const sample = await x.rpc.observeStorage();
  const result = await readStorageHeadroom(x.rpc, pg, sample);
  if (result.state !== 'observed') throw Error('Missing distinct limits');
  expect(result.volumes.map(v => [v.filesystemId, v.destinations.map(d => d.role),
    v.combinedPeak, v.heldBytes / GiB, v.marginBytes / GiB])).toEqual([
    ['0', ['postgres-data'], false, 2, 20],
    ['1', ['postgres-wal'], false, 3, 9],
    ['2', [], true, 8, 1],
  ]);
  expect(result.host).toEqual([{ device: '100', roles: ['vm', 'backing', 'scratch'], heldBytes: 8 * GiB,
    observedAt: sample.measuredAt, availableBytes: 17 * GiB, reserveBytes: 8 * GiB, beforeHoldsBytes: 9 * GiB,
    marginBytes: GiB }]);
  expect(result.minimumMarginBytes).toBe(GiB);
});

it('does not infer headroom from an altered, replaced, expired or unsupported observation', async () => {
  const x = fixture();
  const sample = await x.rpc.observeStorage();
  const status = vi.spyOn(x.rpc, 'storageStatus');
  const read = () => readStorageHeadroom(x.rpc, pg, sample);
  expect(await readStorageHeadroom(x.rpc, { ...pg, expectedOwner: 'previous' }, sample)).toEqual(unknown);
  expect(await readStorageHeadroom(x.rpc, { ...pg, destinations: pg.destinations.map(d => ({ ...d, mount: '/other' })) },
    sample)).toEqual(unknown);
  expect(status).not.toHaveBeenCalled();
  const changed = structuredClone(sample);
  changed.volumes[0]!.uses[0]!.availableBytes--;
  expect(await readStorageHeadroom(x.rpc, pg, changed)).toEqual(unknown);
  status.mockResolvedValueOnce({ submitted: false, revision: 0 });
  expect(await read()).toEqual(unknown);
  status.mockRejectedValueOnce(Error('private reason'));
  expect(await read()).toEqual(unknown);
  const raw = await x.rpc.storageStatus({ ...scope, headroom: sample.id });
  raw.headroom!.heldBytes[0] = GiB;
  status.mockResolvedValueOnce(raw);
  expect(await read()).toEqual(unknown);
  x.model.owner = 'replacement';
  expect(await read()).toEqual(unknown);
  x.model.owner = owner;
  const newer = await x.rpc.observeStorage();
  expect(await read()).toEqual(unknown);
  status.mockImplementationOnce(async query => {
    const reply = await InfrastructureRpcService.prototype.storageStatus.call(x.rpc, query);
    vi.advanceTimersByTime(30_000);
    return reply;
  });
  expect(await readStorageHeadroom(x.rpc, pg, newer)).toEqual(unknown);
  expect((await x.rpc.storageStatus({ ...scope, headroom: newer.id })).headroom).toBeUndefined();
  expect(x.reserve).not.toHaveBeenCalled();
  expect(x.model.observations).toHaveLength(2);
});

const localJournal = it.runIf(typeof process.getuid === 'function' &&
  typeof process.getBuiltinModule('node:sqlite')?.DatabaseSync.prototype.enableDefensive === 'function');

function readyFixture({ onTestFinished }: TestContext, evidence?: { proofSha256: string; review: string }, original = policy) {
  const x = fixture();
  x.model.owner = original.expectedOwner;
  const dir = mkdtempSync(join(tmpdir(), 'unused-storage-'));
  const file = join(dir, 'job.sqlite'), integrityKey = randomBytes(32);
  const approval = { id, revision: 0, volumes: x.entry.volumes, scratchBytes: 1024, ...(evidence && { evidence }),
    subjectHash: 'a'.repeat(64), sourceHash: 'b'.repeat(64), cursorHash: 'c'.repeat(64), intentHash: 'd'.repeat(64) };
  const open = (create = false) => openStorageJournal({ file, integrityKey, policy: original, create, maxEntries: 1,
    execute: x.execute, readReceipt: async () => x.records.proof });
  const writer = open(true), operator = open();
  const saved = writer.approve(approval);
  onTestFinished(() => { writer.close(); operator.close(); rmSync(dir, { recursive: true, force: true }); });
  const options = { key: saved, approval, authority: x.rpc };
  return { ...x, writer, operator, saved, options, jobs: bindStorageJob(x.rpc, original, writer.journal), open };
}

const evidence = { proofSha256: 'e'.repeat(64), review: 'f'.repeat(64) };
const retained = { ...policy, retainCommit: true as const };

localJournal('reads an unacknowledged settlement after a lost reply, another commit and a new submission', async ({ onTestFinished }) => {
  const x = fixture();
  const dir = mkdtempSync(join(tmpdir(), 'retained-storage-'));
  const file = join(dir, 'job.sqlite'), integrityKey = randomBytes(32);
  const effects = new Map<string, StorageJobReceipt>();
  const execute = vi.fn(async (item: StorageJobKey) => {
    effects.set(item.id, { ...item, outcome: 'committed' });
  });
  const open = (create = false, binding: StorageJobPolicy = retained) => openStorageJournal({
    file, integrityKey, policy: binding, create, maxEntries: 3, execute, readReceipt: async item => effects.get(item.id),
  });
  const writer = open(true);
  onTestFinished(() => { writer.close(); rmSync(dir, { recursive: true, force: true }); });
  const jobs = bindStorageJob(x.rpc, retained, writer.journal);
  const approval = { id, revision: 0, volumes: x.entry.volumes, scratchBytes: 1024, evidence,
    subjectHash: 'a'.repeat(64), sourceHash: 'b'.repeat(64), cursorHash: 'c'.repeat(64), intentHash: 'd'.repeat(64) };
  const saved = writer.approve(approval);
  const receipt = { key: saved, outcome: 'committed' as const, settledRevision: 1 };
  const expected = { ...receipt, ...evidence };
  expect(await writer.readCommitted({ key: saved, approval, authority: x.rpc })).toBeUndefined();
  expect(writer.journal.hasCommitEvidence!(saved)).toBe(true);
  expect(writer.journal.hasCommitEvidence!({ ...saved, version: '0'.repeat(64) })).toBe(false);
  expect(() => bindStorageJob(x.rpc, policy, writer.journal)).toThrow();
  x.settle.mockImplementationOnce(async request => {
    await InfrastructureRpcService.prototype.settleStorage.call(x.rpc, request);
    throw Error('Lost settlement response');
  });
  expect(await jobs.run(id)).toEqual(pending);
  expect(await writer.readCommitted({ key: saved, approval, authority: x.rpc })).toStrictEqual(expected);
  vi.advanceTimersByTime(1);
  const next = writer.approve({ ...approval, id: 'page-2', revision: 1 });
  // Interleave the first receipt read after B's final observation, before
  // delivery to the controller. Refreshing inventory here would strand B.
  const duringSettlement = vi.fn(async () => writer.readCommitted({ key: saved, approval, authority: x.rpc }));
  x.settle.mockImplementationOnce(async request => {
    const count = x.model.observations.length;
    const result = await duringSettlement();
    expect(result).toStrictEqual(expected);
    expect(x.model.observations).toHaveLength(count);
    await InfrastructureRpcService.prototype.settleStorage.call(x.rpc, request);
  });
  expect(await jobs.run(next.id)).toEqual({ state: 'committed', batch: next.id });
  expect(duringSettlement).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1);
  const third = writer.approve({ ...approval, id: 'page-3', revision: 2 });
  x.submit.mockImplementationOnce(async ticket => {
    await InfrastructureRpcService.prototype.submitStorage.call(x.rpc, ticket);
    throw Error('Lost submit response');
  });
  expect(await jobs.run(third.id)).toEqual({ ...pending, batch: third.id });
  const before = x.status();
  expect(before).toMatchObject({ revision: 2, lastCommitted: next.id, submitted: true,
    outstanding: { batch: third.id }, outstandingRetainCommit: true });
  expect(before.commitReceipt).toBeUndefined();
  writer.close();
  expect(() => open(false, policy)).toThrow();
  vi.advanceTimersByTime(60_000);
  const rpc = new InfrastructureRpcService(() => null);
  rpc.setStorageAdmission(x.openAdmission());
  const authority = { storageStatus: vi.fn(rpc.storageStatus.bind(rpc)) };
  const reopened = open();
  try {
    const read = () => reopened.readCommitted({ key: saved, approval, authority });
    const first = await read();
    expect(first).toStrictEqual(expected);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first!.key)).toBe(true);
    expect(await read()).toStrictEqual(expected);
    expect(authority.storageStatus).toHaveBeenCalledTimes(4);
    expect(authority.storageStatus).toHaveBeenCalledWith({ ...scope, commitKey: saved });
    expect(x.status()).toStrictEqual(before);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(x.reserve).toHaveBeenCalledTimes(3);
    expect(x.submit).toHaveBeenCalledTimes(3);
    expect(x.settle).toHaveBeenCalledTimes(2);
    await rpc.acknowledgeStorageCommit(receipt);
    expect(await read()).toBeUndefined();
    expect(x.status()).toStrictEqual(before);
  } finally {
    reopened.close();
  }
});

localJournal('pins both receipt reads to one explicit successor through a later recovery and reservation', async context => {
  const roots = 'a'.repeat(64), executor = randomUUID();
  const grant = (epoch: number, policyHash = roots) => [randomUUID(), executor, epoch, policyHash].join('/');
  const previous = grant(7), successor = grant(8);
  const x = readyFixture(context, evidence, { ...retained, expectedOwner: previous });
  expect(await x.jobs.run(id)).toEqual({ state: 'committed', batch: id });
  vi.advanceTimersByTime(1);
  const batch = 'page-2', version = '1'.repeat(64);
  const held = await x.rpc.reserveStorage({ ...scope, batch, revision: 1, snapshot: (await x.rpc.observeStorage()).id,
    expectedOwner: previous, observedSettlement: true, jobVersion: version, volumes: [], scratchBytes: 1024 });
  if (held.state !== 'reserved') throw Error('Missing second reservation');
  const ticket = held.reservation;
  expect((await x.rpc.submitStorage(ticket)).state).toBe('admitted');
  vi.advanceTimersByTime(60_000);
  x.model.owner = successor;
  const rpc = new InfrastructureRpcService(() => null);
  rpc.setStorageAdmission(x.openAdmission());
  const authority = { storageStatus: vi.fn(rpc.storageStatus.bind(rpc)) };
  const options = { ...x.options, authority, successor };
  const receipt = { key: x.saved, outcome: 'committed' as const, settledRevision: 1, successor };
  const expected = { ...receipt, ...evidence };
  const query = { ...scope, commitKey: x.saved, commitSuccessor: successor };
  const read = () => x.operator.readCommitted(options);
  for (const invalid of [previous, grant(7), grant(8, 'b'.repeat(64)), 'other']) {
    expect(await x.operator.readCommitted({ ...options, successor: invalid })).toBeUndefined();
  }
  expect(authority.storageStatus).not.toHaveBeenCalled();
  expect(await read()).toStrictEqual(expected);
  expect(authority.storageStatus).toHaveBeenNthCalledWith(1, query);
  expect(authority.storageStatus).toHaveBeenNthCalledWith(2, query);
  expect(await x.operator.readCommitted({ ...x.options, authority })).toBeUndefined();
  authority.storageStatus.mockImplementationOnce(async request => {
    const result = await rpc.storageStatus(request);
    x.model.owner = grant(9);
    return result;
  });
  expect(await read()).toBeUndefined();
  x.model.owner = successor;
  const current = await rpc.storageStatus(query);
  for (const changed of [
    { key: x.saved, outcome: 'committed' as const, settledRevision: 1 },
    { ...receipt, successor: grant(9) },
  ]) {
    authority.storageStatus.mockResolvedValueOnce(current).mockResolvedValueOnce({ ...current, commitReceipt: changed });
    expect(await read()).toBeUndefined();
  }
  const recovery = { ...scope, owner: previous, id: batch, revision: 1, version,
    outcome: 'committed' as const, successor, fenceDigest: '7'.repeat(64) };
  await rpc.settleStorage({ ticket, outcome: 'committed', recovery, snapshot: (await rpc.observeStorage()).id });
  expect(x.status().recovered).toStrictEqual(recovery);
  expect(await read()).toStrictEqual(expected);
  const recovered = await rpc.storageStatus(query);
  authority.storageStatus.mockResolvedValueOnce(recovered).mockResolvedValueOnce({
    ...recovered, recovered: { ...recovery, id: 'other' }, lastCommitted: 'other',
  });
  expect(await read()).toBeUndefined();
  vi.advanceTimersByTime(1);
  const third = await rpc.reserveStorage({ ...scope, batch: 'page-3', revision: 2,
    snapshot: (await rpc.observeStorage()).id, expectedOwner: successor, volumes: [], scratchBytes: 1024 });
  expect(third.state).toBe('reserved');
  const before = x.status();
  expect(before.outstanding?.owner).toBe(successor);
  expect(await read()).toStrictEqual(expected);
  await rpc.acknowledgeStorageCommit(receipt);
  expect(await read()).toBeUndefined();
  expect(x.status()).toStrictEqual(before);
  expect(x.execute).toHaveBeenCalledOnce();
});

localJournal('checks the exact retention mode of an unresolved obligation', async context => {
  const x = readyFixture(context, evidence, retained);
  x.execute.mockRejectedValueOnce(Error('Unconfirmed dispatch'));
  expect(await x.jobs.run(id)).toEqual(pending);
  const read = () => x.operator.readObligation(id, x.rpc);
  expect(await read()).toMatchObject({ key: x.saved, policy: retained, submitted: true });
  const legacy = x.status();
  delete legacy.outstandingRetainCommit;
  vi.spyOn(x.rpc, 'storageStatus').mockResolvedValueOnce(legacy);
  expect(await read()).toBeUndefined();
  const sample = await x.rpc.observeStorage();
  delete sample.commitReceipts;
  vi.spyOn(x.rpc, 'observeStorage').mockResolvedValueOnce(sample);
  expect(await read()).toBeUndefined();
  expect(x.settle).not.toHaveBeenCalled();
});

localJournal('requires retained evidence before reservation and a matching journal policy in either direction', async context => {
  const ordinary = readyFixture(context, evidence);
  expect(ordinary.writer.journal.hasCommitEvidence!(ordinary.saved)).toBe(false);
  expect(() => bindStorageJob(ordinary.rpc, retained, ordinary.writer.journal)).toThrow();
  const x = readyFixture(context, undefined, retained);
  expect(x.writer.journal.hasCommitEvidence!(x.saved)).toBe(false);
  expect(await x.jobs.run(id)).toEqual(pending);
  expect(await x.operator.readCommitted(x.options)).toBeUndefined();
  expect(x.reserve).not.toHaveBeenCalled();
  expect(x.execute).not.toHaveBeenCalled();
});

localJournal('does not promote a business commit without a local settlement claim', async context => {
  const x = readyFixture(context, evidence, retained);
  x.execute.mockImplementationOnce(async item => {
    x.records.proof = { ...item, outcome: 'committed' };
    throw Error('Lost business response');
  });
  expect(await x.jobs.run(id)).toEqual(pending);
  expect(await x.writer.journal.receipt(x.saved)).toStrictEqual(x.records.proof);
  const status = vi.spyOn(x.rpc, 'storageStatus');
  expect(await x.operator.readCommitted(x.options)).toBeUndefined();
  expect(status).not.toHaveBeenCalled();
  expect(x.settle).not.toHaveBeenCalled();
});

localJournal('rejects a changed approval, independent effect, owner, recovery or disappearing commit receipt', async context => {
  const x = readyFixture(context, evidence, retained);
  expect(await x.jobs.run(id)).toEqual({ state: 'committed', batch: id });
  const read = () => x.operator.readCommitted(x.options);
  const expected = { key: x.saved, outcome: 'committed' as const, settledRevision: 1 };
  const current = await x.rpc.storageStatus({ ...scope, commitKey: x.saved });
  expect(current.commitReceipt).toStrictEqual(expected);
  const status = vi.spyOn(x.rpc, 'storageStatus');
  for (const mismatch of [
    { key: { ...x.saved, version: '0'.repeat(64) } },
    { approval: { ...x.options.approval, cursorHash: '0'.repeat(64) } },
    { approval: { ...x.options.approval, evidence: { ...evidence, review: '0'.repeat(64) } } },
  ]) expect(await x.operator.readCommitted({ ...x.options, ...mismatch })).toBeUndefined();
  const proof = x.records.proof!;
  delete x.records.proof;
  expect(await read()).toBeUndefined();
  x.records.proof = { ...proof, outcome: 'rolled-back' };
  expect(await read()).toBeUndefined();
  x.records.proof = proof;
  expect(status).not.toHaveBeenCalled();
  for (const changed of [
    { revision: 0 },
    { lastCommitted: 'other' },
    { commitReceipt: { ...expected, settledRevision: 2 } },
    { commitReceipt: { ...expected, key: { ...x.saved, version: '0'.repeat(64) } } },
    { recovered: { ...x.saved, outcome: 'committed' as const, successor: 'other', fenceDigest: '0'.repeat(64) } },
  ]) {
    status.mockResolvedValueOnce({ ...current, ...changed });
    expect(await read()).toBeUndefined();
  }
  status.mockResolvedValueOnce(current).mockResolvedValueOnce(x.status());
  expect(await read()).toBeUndefined();
  status.mockRejectedValueOnce(Error('Unavailable owner'));
  expect(await read()).toBeUndefined();
  status.mockImplementationOnce(async request => {
    const response = await InfrastructureRpcService.prototype.storageStatus.call(x.rpc, request);
    x.model.owner = 'other';
    return response;
  });
  expect(await read()).toBeUndefined();
  x.model.owner = owner;
  status.mockImplementationOnce(async request => {
    x.records.proof = { ...proof, version: '0'.repeat(64) };
    return InfrastructureRpcService.prototype.storageStatus.call(x.rpc, request);
  });
  expect(await read()).toBeUndefined();
  x.records.proof = proof;
  expect(await read()).toStrictEqual({ ...expected, ...evidence });
  expect(x.execute).toHaveBeenCalledOnce();
  expect(x.settle).toHaveBeenCalledOnce();
});

localJournal('a winning approval can still submit and commit before the next guard rotates', async context => {
  const x = readyFixture(context, evidence);
  const original = x.writer.unapprovedKey(x.options.approval);
  const intent = { key: original, attemptId: randomUUID() };
  const sample = async () => (await x.rpc.observeStorage()).id;
  await x.rpc.guardStorageDecline({ ...intent, action: 'acquire', snapshot: await sample() });
  const guard = x.status().declineGuard!;
  vi.advanceTimersByTime(1);
  await x.rpc.guardStorageDecline({ ...intent, action: 'release', snapshot: await sample(),
    guardId: guard.guardId, receiptDigest: 'c'.repeat(64), result: 'approval-won' });
  vi.advanceTimersByTime(1);
  const other = { key: { ...original, id: 'page-2' }, action: 'acquire' as const, attemptId: randomUUID() };
  await expect(x.rpc.guardStorageDecline({ ...other, snapshot: await sample() })).rejects.toThrow();
  expect(await x.jobs.run(id)).toEqual({ state: 'committed', batch: id });
  expect(x.submit).toHaveBeenCalledOnce();
  expect(x.execute).toHaveBeenCalledOnce();
  expect(x.settle).toHaveBeenCalledOnce();
  expect(x.status()).toMatchObject({ lastCommitted: id, revision: 1 });
  vi.advanceTimersByTime(1);
  await x.rpc.guardStorageDecline({ ...other, key: { ...other.key, revision: 1 }, snapshot: await sample() });
  expect(x.status().declineGuard?.id).toBe(other.key.id);
});

for (const lost of ['reserve', 'submit', 'execute'] as const) localJournal(
  `reads the exact obligation after a lost ${lost} reply without issuing or settling work`, async context => {
    const x = readyFixture(context, evidence);
    if (lost === 'reserve') x.reserve.mockImplementationOnce(async request => {
      await InfrastructureRpcService.prototype.reserveStorage.call(x.rpc, request);
      throw Error('Lost reserve reply');
    });
    if (lost === 'submit') x.submit.mockImplementationOnce(async ticket => {
      await InfrastructureRpcService.prototype.submitStorage.call(x.rpc, ticket);
      throw Error('Lost submit reply');
    });
    if (lost === 'execute') x.execute.mockRejectedValueOnce(Error('Lost application reply'));
    expect(await x.jobs.run(id)).toEqual(pending);
    const before = x.status();
    const deadlineMs = Date.parse(before.outstanding!.expiresAt);
    x.writer.close();
    x.operator.close();
    const rpc = new InfrastructureRpcService(() => null);
    rpc.setStorageAdmission(x.openAdmission());
    const reader = { storageStatus: rpc.storageStatus.bind(rpc), observeStorage: rpc.observeStorage.bind(rpc) };
    vi.advanceTimersByTime(60_000); // Expiry never cancels an unresolved obligation.
    const reopened = x.open();
    try {
      const read = (businessId = id) => reopened.readObligation(businessId, reader);
      expect(await read('other')).toBeUndefined();
      const expected = { ...x.entry, key: x.saved, state: lost === 'execute' ? 'started' : 'ready',
        policy, submitted: lost !== 'reserve', ...evidence, deadlineMs };
      const first = await read();
      expect(first).toStrictEqual(expected);
      first!.policy.destinations[0]!.mount = '/untrusted';
      first!.volumes[1]!.bytes = 1;
      expect(await read()).toStrictEqual(expected);
      expect(JSON.stringify(before)).not.toContain(evidence.review);
      expect(JSON.stringify(before)).not.toContain(evidence.proofSha256);
      expect(x.status()).toStrictEqual(before);
      expect(x.reserve).toHaveBeenCalledTimes(1);
      expect(x.submit).toHaveBeenCalledTimes(lost === 'reserve' ? 0 : 1);
      expect(x.execute).toHaveBeenCalledTimes(lost === 'execute' ? 1 : 0);
      expect(x.settle).not.toHaveBeenCalled();
    } finally {
      reopened.close();
    }
  }
);

localJournal('refuses a mixed obligation when the writer claims during observation', async context => {
  const x = readyFixture(context, evidence);
  x.submit.mockImplementationOnce(async ticket => {
    await InfrastructureRpcService.prototype.submitStorage.call(x.rpc, ticket);
    throw Error('Lost submit reply');
  });
  expect(await x.jobs.run(id)).toEqual(pending);
  const hold = x.status();
  vi.spyOn(x.rpc, 'observeStorage').mockImplementationOnce(async () => {
    expect(await x.writer.journal.claim(x.saved, hold.outstanding!.expiresAt)).toBe(true);
    return InfrastructureRpcService.prototype.observeStorage.call(x.rpc);
  });
  expect(await x.operator.readObligation(id, x.rpc)).toBeUndefined();
  expect(await x.operator.readObligation(id, x.rpc)).toMatchObject({ state: 'started', key: x.saved });
  expect(x.status()).toStrictEqual(hold);
  expect(x.execute).not.toHaveBeenCalled();
  expect(x.settle).not.toHaveBeenCalled();
});

localJournal('reads no obligation for legacy approvals, missing holds, or a changed owner, ticket or topology', async context => {
  const legacy = readyFixture(context);
  legacy.execute.mockRejectedValueOnce(Error('Lost reply'));
  expect(await legacy.jobs.run(id)).toEqual(pending);
  expect(await legacy.operator.readObligation(id, legacy.rpc)).toBeUndefined();
  const x = readyFixture(context, evidence);
  const read = () => x.operator.readObligation(id, x.rpc);
  expect(await read()).toBeUndefined();
  x.execute.mockRejectedValueOnce(Error('Lost reply'));
  expect(await x.jobs.run(id)).toEqual(pending);
  const before = x.status(), ticket = before.outstanding!;
  const status = vi.spyOn(x.rpc, 'storageStatus');
  for (const change of [
    { submitted: false }, { revision: 1 }, { outstandingVersionDigest: '0'.repeat(64) },
    { withdrawalDigest: '0'.repeat(64) }, { outstandingTopology: '0'.repeat(64) },
    { outstanding: { ...ticket, owner: 'other' } }, { outstanding: { ...ticket, batch: 'other' } },
    { outstanding: { ...ticket, expiresAt: new Date(Date.now() + 1).toISOString() } },
  ]) {
    status.mockResolvedValueOnce({ ...before, ...change });
    expect(await read()).toBeUndefined();
  }
  status.mockResolvedValueOnce(before).mockResolvedValueOnce({ revision: 1, submitted: false });
  expect(await read()).toBeUndefined();
  for (const i of [0, 1]) {
    x.model.change = snapshot => { snapshot.volumes[0]!.uses[i]!.mount = '/replaced'; };
    expect(await read()).toBeUndefined();
  }
  x.model.change = () => {};
  x.model.owner = 'new-owner';
  expect(await read()).toBeUndefined();
  x.model.owner = owner;
  expect((await read())?.key).toStrictEqual(x.saved);
  expect(x.status()).toStrictEqual(before);
  expect(x.execute).toHaveBeenCalledTimes(1);
  expect(x.settle).not.toHaveBeenCalled();
});

localJournal('refuses a non-withdrawable owner before requesting a signed reservation', async context => {
  const x = readyFixture(context);
  vi.spyOn(x.rpc, 'observeStorage').mockImplementationOnce(async () => {
    const snapshot = await InfrastructureRpcService.prototype.observeStorage.call(x.rpc);
    delete snapshot.readyDecline;
    return snapshot;
  });
  expect(await x.jobs.run(id)).toEqual(pending);
  expect(x.reserve).not.toHaveBeenCalled();
  expect(x.submit).not.toHaveBeenCalled();
  expect(x.execute).not.toHaveBeenCalled();
  expect(x.status()).toEqual({ revision: 0, submitted: false });
});

for (const field of ['jobVersion', 'withdrawalDigest'] as const) localJournal(
  `checks the owner's persisted ${field} before submission`, async context => {
    const x = readyFixture(context);
    x.reserve.mockImplementationOnce(async request => {
      const changed = { ...request, [field]: '0'.repeat(64) };
      return InfrastructureRpcService.prototype.reserveStorage.call(x.rpc, changed);
    });
    expect(await x.jobs.run(id)).toEqual(pending);
    expect(x.submit).not.toHaveBeenCalled();
    expect(x.execute).not.toHaveBeenCalled();
    expect(x.settle).not.toHaveBeenCalled();
    expect((await x.writer.journal.resolve(id))?.state).toBe('ready');
    expect(await x.operator.declineReady(x.options)).toBe(false);
    expect(x.debt()).toBe(4 * GiB + 1024);
    expect(() => x.openAdmission().assertDrained()).toThrow(/handoff/);
  }
);

localJournal('rechecks a submitted version before claim, then permits only a verified withdrawal', async context => {
  const x = readyFixture(context);
  x.submit.mockImplementationOnce(async ticket => {
    const result = await InfrastructureRpcService.prototype.submitStorage.call(x.rpc, ticket);
    vi.spyOn(x.rpc, 'storageStatus').mockResolvedValueOnce({ ...x.status(), outstandingVersionDigest: '0'.repeat(64) });
    return result;
  });
  expect(await x.jobs.run(id)).toEqual(pending);
  expect(x.status().submitted).toBe(true);
  expect(x.execute).not.toHaveBeenCalled();
  expect(x.settle).not.toHaveBeenCalled();
  expect((await x.writer.journal.resolve(id))?.state).toBe('ready');
  expect(await x.operator.declineReady(x.options)).toBe(true);
  expect(x.settle).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: 'declined-ready' }));
  expect(() => x.openAdmission().assertDrained()).not.toThrow();
});

localJournal('does not consume a settlement claim for a different version of the original debt', async context => {
  const x = readyFixture(context);
  x.execute.mockRejectedValueOnce(Error('lost application response'));
  expect(await x.jobs.run(id)).toEqual(pending);
  x.records.proof = { ...x.saved, outcome: 'committed' };
  const status = vi.spyOn(x.rpc, 'storageStatus');
  const hold = x.status(), missingVersion = { ...hold };
  delete missingVersion.outstandingVersionDigest;
  for (const changed of [missingVersion, { ...hold, withdrawalDigest: '0'.repeat(64) },
    { ...hold, outstandingVersionDigest: '0'.repeat(64) }, { ...hold, outstandingTopology: '0'.repeat(64) }]) {
    status.mockResolvedValueOnce(changed);
    expect(await x.jobs.reconcile(id)).toEqual(pending);
    expect(x.settle).not.toHaveBeenCalled();
    expect(() => x.openAdmission().assertDrained()).toThrow(/handoff/);
  }
  expect(await x.jobs.reconcile(id)).toEqual({ batch: id, state: 'committed' });
  expect(x.execute).toHaveBeenCalledOnce();
  expect(x.settle).toHaveBeenCalledOnce();
  expect(() => x.openAdmission().assertDrained()).not.toThrow();
});

localJournal('a withdrawn evidenced approval never yields a claim or a dispatch after reopening', async context => {
  const x = readyFixture(context, evidence);
  expect(x.writer.readClaim(x.saved, x.options.approval)).toBeUndefined();
  expect(await x.operator.declineReady(x.options)).toBe(true);
  const reopened = x.open();
  try {
    expect((await reopened.journal.resolve(id))?.state).toBe('withdrawn');
    expect(reopened.matchesApproval(x.options.approval, x.saved)).toBe(true);
    expect(reopened.readClaim(x.saved, x.options.approval)).toBeUndefined();
    expect(await reopened.journal.claim(x.saved, new Date(Date.now() + 60_000).toISOString())).toBe(false);
    expect(x.execute).not.toHaveBeenCalled();
  } finally {
    reopened.close();
  }
});

for (const phase of ['none', 'reserved', 'submitted']) localJournal(
  `withdraws a ready approval once after a lost response (${phase}), including a lost withdrawal acknowledgement`,
  async context => {
    const x = readyFixture(context);
    if (phase === 'submitted') x.submit.mockImplementationOnce(async ticket => {
      await InfrastructureRpcService.prototype.submitStorage.call(x.rpc, ticket);
      throw Error('Lost submit response');
    });
    else x.reserve.mockImplementationOnce(async request => {
      if (phase === 'reserved') await InfrastructureRpcService.prototype.reserveStorage.call(x.rpc, request);
      throw Error('No response');
    });
    expect(await x.jobs.run(id)).toEqual(pending);
    const old = x.status();
    expect(old.submitted).toBe(phase === 'submitted');
    expect(!!old.outstanding).toBe(phase !== 'none');
    if (old.outstanding) {
      const snapshot = (await x.rpc.observeStorage()).id;
      await expect(InfrastructureRpcService.prototype.settleStorage.call(x.rpc, {
        outcome: 'declined-ready', key: x.saved, proof: '0'.repeat(64), ticket: old.outstanding,
        submitted: old.submitted, snapshot,
      })).rejects.toThrow(/withdrawal/);
    }
    expect(await x.operator.declineReady({ ...x.options, approval: {
      ...x.options.approval, sourceHash: 'e'.repeat(64),
    } })).toBe(false);
    x.model.owner = 'changed';
    expect(await x.operator.declineReady(x.options)).toBe(false);
    x.model.owner = owner;
    x.records.proof = { ...x.saved, outcome: 'committed' };
    expect(await x.operator.declineReady(x.options)).toBe(false);
    delete x.records.proof;
    expect(x.status()).toEqual(old);
    expect((await x.operator.journal.resolve(id))?.state).toBe('ready');
    x.settle.mockImplementationOnce(async data => {
      await InfrastructureRpcService.prototype.settleStorage.call(x.rpc, data);
      throw Error('Lost refusal response');
    });
    await expect(x.operator.declineReady(x.options)).rejects.toThrow('Lost refusal response');
    x.operator.close();
    expect((await x.writer.journal.resolve(id))?.state).toBe('withdrawn');
    const status = await x.rpc.storageStatus({ ...scope, declineId: id });
    vi.spyOn(x.rpc, 'storageStatus').mockResolvedValueOnce({ ...status, declined: {
      ...status.declined!, version: 'e'.repeat(64),
    } });
    expect(await x.writer.declineReady(x.options)).toBe(false);
    expect(await x.writer.declineReady(x.options)).toBe(true);
    expect(x.status()).toMatchObject({ revision: 1, submitted: false, declined: x.saved });
    expect(x.status().outstanding).toBeUndefined();
    expect(await x.writer.journal.claim(x.saved, new Date(Date.now() + 60_000).toISOString())).toBe(false);
    expect(await x.jobs.run(id)).toEqual(pending);
    expect(await x.jobs.reconcile(id)).toEqual(pending);
    vi.advanceTimersByTime(1);
    expect(x.debt()).toBe(0);
    const late = { ...x.reserve.mock.calls[0]![0], snapshot: (await x.rpc.observeStorage()).id };
    expect(await InfrastructureRpcService.prototype.reserveStorage.call(x.rpc, late)).toMatchObject({ reason: 'changed' });
    expect(await InfrastructureRpcService.prototype.reserveStorage.call(x.rpc, { ...late, revision: 1 }))
      .toMatchObject({ reason: 'changed' });
    if (old.outstanding)
      expect(await InfrastructureRpcService.prototype.submitStorage.call(x.rpc, old.outstanding)).toMatchObject({ reason: 'changed' });
    expect(x.settle).toHaveBeenCalledOnce();
    expect(x.execute).not.toHaveBeenCalled();
    expect(() => x.writer.approve(x.options.approval)).toThrow();
  }
);

for (const withdrawn of [false, true]) localJournal(
  `rejects a receipt that appears during the withdrawal observation (already withdrawn: ${withdrawn})`, async context => {
    const x = readyFixture(context);
    x.submit.mockImplementationOnce(async ticket => {
      await InfrastructureRpcService.prototype.submitStorage.call(x.rpc, ticket);
      throw Error('Lost submit response');
    });
    expect(await x.jobs.run(id)).toEqual(pending);
    if (withdrawn) expect(await x.operator.declineReady(x.options)).toBe(true);
    const original = x.status();
    vi.spyOn(x.rpc, 'observeStorage').mockImplementationOnce(async () => {
      const snapshot = await InfrastructureRpcService.prototype.observeStorage.call(x.rpc);
      x.records.proof = { ...x.saved, outcome: 'committed' };
      return snapshot;
    });
    expect(await x.writer.declineReady(x.options)).toBe(false);
    expect(x.status()).toEqual(original);
    expect(x.settle).toHaveBeenCalledTimes(withdrawn ? 1 : 0);
    expect(x.execute).not.toHaveBeenCalled();
    if (!withdrawn) {
      expect((await x.writer.journal.resolve(id))?.state).toBe('ready');
      expect(() => x.openAdmission().assertDrained()).toThrow(/handoff/);
    }
  }
);

localJournal('keeps a withdrawn approval unresolved until the delayed owner acknowledgement arrives', async context => {
  const x = readyFixture(context);
  x.submit.mockImplementationOnce(async ticket => {
    await InfrastructureRpcService.prototype.submitStorage.call(x.rpc, ticket);
    throw Error('Lost submit response');
  });
  expect(await x.jobs.run(id)).toEqual(pending);
  x.settle.mockRejectedValueOnce(Error('Unknown withdrawal'));
  await expect(x.operator.declineReady(x.options)).rejects.toThrow('Unknown withdrawal');
  const observations = x.model.observations.length;
  expect(await x.writer.declineReady(x.options)).toBe(false);
  expect(x.model.observations).toHaveLength(observations);
  expect(await x.writer.journal.claim(x.saved, x.status().outstanding!.expiresAt)).toBe(false);
  expect(x.status().submitted).toBe(true);
  expect(x.debt()).toBe(4 * GiB + 1024);
  const request = x.settle.mock.calls[0]![0];
  await InfrastructureRpcService.prototype.settleStorage.call(x.rpc, request);
  expect(await x.writer.declineReady(x.options)).toBe(true);
  expect(x.settle).toHaveBeenCalledOnce();
  expect(x.execute).not.toHaveBeenCalled();
});

localJournal('an atomic claim on another worker wins before withdrawal and keeps an uncertain effect outstanding', async context => {
  const x = readyFixture(context);
  x.submit.mockImplementationOnce(async ticket => {
    await InfrastructureRpcService.prototype.submitStorage.call(x.rpc, ticket);
    throw Error('Lost submit response');
  });
  expect(await x.jobs.run(id)).toEqual(pending);
  const state = x.status();
  vi.spyOn(x.rpc, 'storageStatus').mockImplementationOnce(async request => {
    expect(await x.writer.journal.claim(x.saved, state.outstanding!.expiresAt)).toBe(true);
    return InfrastructureRpcService.prototype.storageStatus.call(x.rpc, request);
  });
  expect(await x.operator.declineReady(x.options)).toBe(false);
  expect(await x.operator.declineReady(x.options)).toBe(false);
  expect(x.status()).toEqual(state);
  expect(x.settle).not.toHaveBeenCalled();
  expect(x.debt()).toBe(4 * GiB + 1024);
});

async function assignedRecoveryFixture(context: TestContext) {
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const executor = randomUUID();
  const grant = (epoch: number) => [randomUUID(), executor, epoch, hash('roots')].join('/');
  const previous = grant(7), successor = grant(8);
  const x = readyFixture(context, evidence, { ...policy, expectedOwner: previous });
  x.execute.mockRejectedValueOnce(Error('Business reply lost'));
  expect(await x.jobs.run(id)).toEqual(pending);
  const { key, approval } = x.options;
  const ticket = x.status().outstanding!;
  expect(x.status()).toMatchObject({ submitted: true, outstandingVersionDigest: hash(key.version) });
  x.writer.close();
  vi.advanceTimersByTime(Date.parse(ticket.expiresAt) - Date.now() + 1);
  x.model.owner = successor;
  x.records.proof = { ...key, outcome: 'committed' };

  const authority = new InfrastructureRpcService(() => null);
  authority.setStorageAdmission(x.openAdmission());
  const settle = vi.spyOn(authority, 'settleStorage');
  const sample = await authority.observeStorage();
  const permit: StorageRecoveryPermit = { key, ...evidence, successor, permitId: randomUUID(),
    sessionDigest: hash('receiver'), effectDigest: hash('business receipt'),
    snapshotId: sample.id, measuredAt: sample.measuredAt, expiresAt: sample.expiresAt };
  const digest = storageRecoveryDigest(permit)!;
  expect(digest).toMatch(/^[a-f0-9]{64}$/);
  expect(await authority.readStorageRecovery(permit)).toBeUndefined();
  vi.advanceTimersByTime(12); // The observation predates acquisition.
  await authority.guardStorageRecovery({ action: 'acquire', permit });
  const assigned = { permit, digest, state: 'assigned' };
  expect(await authority.readStorageRecovery(permit)).toStrictEqual(assigned);
  const fence = { ...key, outcome: 'committed' as const, successor, fenceDigest: hash('writer stopped') };
  const recovery = { ...fence, permitDigest: digest };
  const options = { key, approval, authority, successor, permit, readFence: async () => recovery };
  return { x, ticket, hash, settle, assigned, fence, recovery, options };
}

localJournal('keeps the in-flight recovery observation valid when another reader checks the same assignment', async context => {
  const { x, options, settle, recovery } = await assignedRecoveryFixture(context);
  const { authority, permit } = options;
  const reader = x.open();
  context.onTestFinished(() => reader.close());
  vi.advanceTimersByTime(1);
  settle.mockImplementationOnce(async request => {
    // The first reader has persisted its claim but the owner has not received it yet.
    const observations = x.model.observations.length;
    expect(await reader.recoverCommitted(options)).toBe(false);
    expect(x.model.observations).toHaveLength(observations);
    await InfrastructureRpcService.prototype.settleStorage.call(authority, request);
  });
  expect(await x.operator.recoverCommitted(options)).toBe(true);
  expect(await reader.recoverCommitted(options)).toBe(true);
  expect(await authority.readStorageRecovery(permit)).toMatchObject({ state: 'settled', recovery });
  expect(settle).toHaveBeenCalledOnce();
  expect(x.execute).toHaveBeenCalledOnce();
});

localJournal('keeps the next approval ready until the receiver releases its settled recovery', async context => {
  const { x, options, settle, recovery } = await assignedRecoveryFixture(context);
  const { authority, permit, successor } = options;
  vi.advanceTimersByTime(1);
  expect(await x.operator.recoverCommitted(options)).toBe(true);
  vi.advanceTimersByTime(1);
  const dir = mkdtempSync(join(tmpdir(), 'next-storage-'));
  const next = openStorageJournal({ file: join(dir, 'job.sqlite'), create: true, maxEntries: 1,
    policy: { ...policy, expectedOwner: successor }, integrityKey: randomBytes(32),
    execute: x.execute, readReceipt: async () => undefined });
  context.onTestFinished(() => { next.close(); rmSync(dir, { recursive: true, force: true }); });
  const approval = { ...options.approval, id: 'page-2', revision: 1 };
  const key = next.approve(approval);
  const withdraw = () => next.declineReady({ authority, approval, key });
  expect(await withdraw()).toBe(false);
  expect((await next.journal.resolve(key.id))?.state).toBe('ready');
  expect(settle).toHaveBeenCalledOnce();
  await authority.guardStorageRecovery({ action: 'release', permit, recovery, snapshot: (await authority.observeStorage()).id });
  vi.advanceTimersByTime(1);
  expect(await withdraw()).toBe(true);
  expect((await next.journal.resolve(key.id))?.state).toBe('withdrawn');
  expect(x.status()).toMatchObject({ revision: 2, declined: key });
  expect(settle).toHaveBeenCalledTimes(2);
  expect(x.execute).toHaveBeenCalledOnce();
});

localJournal('recovers one assigned session after a lost settlement reply and holds the next revision until release', async context => {
  const { x, ticket, hash, settle, assigned, fence, recovery, options } = await assignedRecoveryFixture(context);
  const { key, approval, authority, successor, permit } = options;
  const { digest } = assigned;
  // A new sample at the acquisition instant must not consume the one settlement attempt.
  expect(await x.operator.recoverCommitted(options)).toBe(false);
  vi.advanceTimersByTime(1);
  const foreign = { ...permit, sessionDigest: hash('other receiver') };
  expect(await authority.readStorageRecovery(foreign)).toBeUndefined();
  await expect(authority.guardStorageRecovery({ action: 'acquire', permit: foreign })).rejects.toThrow();
  // Even a fence matching an altered permit must not consume the journal's one recovery CAS.
  for (const changed of [foreign, { ...permit, effectDigest: hash('other receipt') },
    { ...permit, proofSha256: evidence.review, review: evidence.proofSha256 }]) {
    const permitDigest = storageRecoveryDigest(changed)!;
    expect(permitDigest).not.toBe(digest);
    const readFence = vi.fn(async () => ({ ...fence, permitDigest }));
    expect(await x.operator.recoverCommitted({ ...options, permit: changed, readFence })).toBe(false);
    if (changed.review !== evidence.review) expect(readFence).not.toHaveBeenCalled();
  }
  expect(await x.operator.recoverCommitted({ key, approval, authority, successor, readFence: async () => fence })).toBe(false);
  expect(await x.operator.recoverCommitted({ ...options, readFence: async () => fence })).toBe(false);
  expect(await authority.readStorageRecovery(permit)).toStrictEqual(assigned);
  expect(x.status().outstanding).toStrictEqual(ticket);
  expect(settle).not.toHaveBeenCalled();

  settle.mockImplementationOnce(async request => {
    await InfrastructureRpcService.prototype.settleStorage.call(authority, request);
    throw Error('Settlement reply lost');
  });
  await expect(x.operator.recoverCommitted(options)).rejects.toThrow('Settlement reply lost');
  const settlementSample = x.model.observations.at(-1)!;
  expect(settle).toHaveBeenCalledExactlyOnceWith({ ticket, outcome: 'committed', recovery, snapshot: settlementSample });
  await expect(authority.guardStorageRecovery({ action: 'release', permit, recovery, snapshot: settlementSample })).rejects.toThrow();
  x.operator.close();
  const reader = x.open();
  context.onTestFinished(() => reader.close());
  const restarted = new InfrastructureRpcService(() => null);
  restarted.setStorageAdmission(x.openAdmission());
  const repeated = vi.spyOn(restarted, 'settleStorage');
  vi.advanceTimersByTime(1);
  const settled = { ...assigned, state: 'settled', recovery };
  expect(await restarted.readStorageRecovery(permit)).toStrictEqual(settled);
  expect(await reader.recoverCommitted({ ...options, authority: restarted })).toBe(true);
  expect(await restarted.storageStatus(scope)).toMatchObject({ lastCommitted: id, revision: 1, submitted: false,
    recovered: recovery, recoveryPermitDigest: digest });
  const next = async () => restarted.reserveStorage({ ...scope, expectedOwner: successor, revision: 1,
    batch: 'page-2', volumes: [], scratchBytes: 1, snapshot: (await restarted.observeStorage()).id });
  expect(await next()).toMatchObject({ state: 'paused_capacity', reason: 'busy' });
  vi.advanceTimersByTime(1);
  await expect(restarted.guardStorageRecovery({ action: 'release', permit: foreign, recovery,
    snapshot: (await restarted.observeStorage()).id })).rejects.toThrow();
  expect(await restarted.readStorageRecovery(permit)).toStrictEqual(settled);
  vi.advanceTimersByTime(1);
  const fresh = await restarted.observeStorage();
  await restarted.guardStorageRecovery({ action: 'release', permit, recovery, snapshot: fresh.id });
  expect(await restarted.readStorageRecovery(permit)).toStrictEqual({ ...settled, state: 'released' });
  vi.advanceTimersByTime(1);
  expect(await next()).toMatchObject({ state: 'reserved' });
  for (const call of [x.reserve, x.submit, x.execute, settle]) expect(call).toHaveBeenCalledOnce();
  expect(x.settle).not.toHaveBeenCalled();
  expect(repeated).not.toHaveBeenCalled();
});

it.runIf(typeof process.getuid === 'function' &&
  typeof process.getBuiltinModule('node:sqlite')?.DatabaseSync.prototype.enableDefensive === 'function')(
  'recovers only a fenced commit after owner loss, with one durable recovery across readers and a lost acknowledgement',
  async ({ onTestFinished }) => {
    const x = fixture();
    const dir = mkdtempSync(join(tmpdir(), 'storage-owner-'));
    const file = join(dir, 'job.sqlite');
    const integrityKey = randomBytes(32);
    const hash = (s: string) => createHash('sha256').update(s).digest('hex');
    const executor = randomUUID();
    const previous = [randomUUID(), executor, 7, hash('roots')].join('/');
    const successor = [randomUUID(), executor, 8, hash('roots')].join('/');
    const original = { ...policy, expectedOwner: previous };
    const approval = { id, revision: 0, volumes: x.entry.volumes, scratchBytes: 1024,
      subjectHash: hash('owner'), sourceHash: hash('input'), cursorHash: hash('cursor'), intentHash: hash('intent') };
    const execute = vi.fn(async () => { throw Error('Business reply lost'); });
    const open = (create = false) => openStorageJournal({ file, create, integrityKey, policy: original, maxEntries: 1,
      execute, readReceipt: async () => x.records.proof });
    const store = open(true);
    const handles = [store];
    onTestFinished(() => { handles.forEach(h => h.close()); rmSync(dir, { recursive: true, force: true }); });
    const saved = store.approve(approval);
    x.model.owner = previous;
    expect(await bindStorageJob(x.rpc, original, store.journal).run(id)).toEqual(pending);
    const ticket = x.status().outstanding!;
    expect(x.status().outstandingVersionDigest).toBe(hash(saved.version));
    store.close();
    const a = open(), b = open();
    handles.push(a, b);
    x.model.owner = successor;
    const authority = new InfrastructureRpcService(() => null);
    authority.setStorageAdmission(x.openAdmission());
    const settle = vi.spyOn(authority, 'settleStorage');
    const reserve = vi.spyOn(authority, 'reserveStorage'), submit = vi.spyOn(authority, 'submitStorage');
    const fence = { ...saved, outcome: 'committed' as const, successor, fenceDigest: hash('writer stopped') };
    const recovery = { authority, approval, key: saved, successor, readFence: async () => fence };
    expect(await a.recoverCommitted(recovery)).toBe(false);
    x.records.proof = { ...saved, outcome: 'committed' };
    expect(await a.recoverCommitted(recovery)).toBe(false); // unexpired reservation
    vi.advanceTimersByTime(60_000);
    expect(await a.recoverCommitted({ ...recovery, approval: { ...approval, intentHash: hash('other') } })).toBe(false);
    expect(await a.recoverCommitted({ ...recovery, readFence: async () => undefined })).toBe(false);
    expect(await a.recoverCommitted({ ...recovery, readFence: async () => ({ ...fence, version: hash('other') }) })).toBe(false);
    expect(await a.recoverCommitted({ ...recovery, successor: previous })).toBe(false);
    x.model.change = sample => { sample.host[1]!.device = 'changed-backing'; };
    expect(await a.recoverCommitted(recovery)).toBe(false);
    x.model.change = () => {};
    expect(await bindStorageJob(authority, original, a.journal).reconcile(id)).toEqual(pending);
    // The old process might have claimed its acknowledgement before dying.
    expect(await a.journal.claimSettlement(x.records.proof)).toBe(true);
    expect(await b.journal.claimSettlement(x.records.proof)).toBe(false);
    let reads = 0;
    expect(await a.recoverCommitted({ ...recovery,
      readFence: async () => ++reads === 1 ? fence : undefined })).toBe(false);
    expect(x.debt()).toBe(4 * GiB + 1024);
    expect(x.status().outstanding).toEqual(ticket);
    expect(settle).not.toHaveBeenCalled();
    // A late observer can read the committed result, never issue another effect.
    settle.mockImplementationOnce(async data => {
      await InfrastructureRpcService.prototype.settleStorage.call(authority, data);
      throw Error('Settlement reply lost');
    });
    const attempts = await Promise.allSettled([a.recoverCommitted(recovery), b.recoverCommitted(recovery)]);
    expect(attempts.filter(r => r.status === 'rejected')).toHaveLength(1);
    a.close();
    b.close();
    const restored = open();
    handles.push(restored);
    const status = vi.spyOn(authority, 'storageStatus');
    for (const field of ['outstandingVersionDigest', 'outstandingTopology', 'withdrawalDigest']) {
      status.mockResolvedValueOnce({ ...x.status(), [field]: hash('orphaned hold') });
      expect(await restored.recoverCommitted(recovery)).toBe(false);
    }
    expect(await restored.recoverCommitted(recovery)).toBe(true);
    expect(await restored.recoverCommitted({ ...recovery,
      readFence: async () => ({ ...fence, fenceDigest: hash('other') }) })).toBe(false);
    expect(x.status()).toEqual({ revision: 1, submitted: false, lastCommitted: id, recovered: fence });
    vi.advanceTimersByTime(1);
    expect(x.debt()).toBe(0);
    for (const call of [x.reserve, x.submit, execute, settle]) expect(call).toHaveBeenCalledOnce();
    for (const call of [x.settle, reserve, submit]) expect(call).not.toHaveBeenCalled();
  }
);

it.runIf(typeof process.getuid === 'function' &&
  typeof process.getBuiltinModule('node:sqlite')?.DatabaseSync.prototype.enableDefensive === 'function')(
  'reopens the local journal after dispatch and reconciles only with the original owner and evidence',
  async ({ onTestFinished }) => {
    const x = fixture();
    const dir = mkdtempSync(join(tmpdir(), 'storage-job-'));
    const file = join(dir, 'job.sqlite');
    const integrityKey = randomBytes(32);
    const digest = (input: string) => createHash('sha256').update(input).digest('hex');
    const approval = {
      id, revision: 0, subjectHash: digest('user'), sourceHash: digest('body'), cursorHash: digest('start'),
      intentHash: digest('write-page'), volumes: x.entry.volumes, scratchBytes: 1024,
    };
    const execute = vi.fn(async () => { throw Error('Lost response'); });
    let revokeOnRead = 0;
    const open = (create: boolean) => openStorageJournal({
      file, integrityKey, policy, create, maxEntries: 1, execute,
      readReceipt: async () => {
        if (revokeOnRead > 0 && --revokeOnRead === 0) throw Error('Session revoked');
        return x.records.proof;
      },
    });
    let store = open(true);
    onTestFinished(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    const original = store.approve(approval);
    const job = bindStorageJob(x.rpc, policy, store.journal);
    x.model.owner = 'replacement';
    expect(await job.run(id)).toEqual(pending);
    expect(x.reserve).not.toHaveBeenCalled();
    x.model.owner = owner;
    expect(await job.run(id)).toEqual(pending);
    expect(execute).toHaveBeenCalledOnce();
    store.close();
    vi.advanceTimersByTime(60_000);
    store = open(false);
    expect(store.matchesApproval(approval, original)).toBe(true);
    expect(store.capacity().remaining).toBe(0);
    const recovered = bindStorageJob(x.rpc, policy, store.journal);
    expect(await recovered.run(id)).toEqual(pending);
    expect(await recovered.reconcile(id)).toEqual(pending);
    x.records.proof = { ...original, outcome: 'committed' };
    x.model.owner = 'replacement';
    expect(await recovered.reconcile(id)).toEqual(pending);
    x.model.owner = owner;
    // Revocation on the final read must leave the same ID recoverable
    // across restart, without another submission or a second execution.
    revokeOnRead = 3;
    expect(await recovered.reconcile(id)).toEqual(pending);
    expect(revokeOnRead).toBe(0);
    expect(x.settle).not.toHaveBeenCalled();
    store.close();
    store = open(false);
    const authorized = bindStorageJob(x.rpc, policy, store.journal);
    expect(x.debt()).toBe(4 * GiB + 1024);
    expect(await authorized.reconcile(id)).toEqual({ state: 'committed', batch: id });
    vi.advanceTimersByTime(1);
    expect(x.debt()).toBe(0);
    expect(await authorized.reconcile(id)).toEqual({ state: 'committed', batch: id });
    for (const call of [execute, x.reserve, x.submit, x.settle]) expect(call).toHaveBeenCalledOnce();
  }
);

it('executes a bounded page once through the owner and verifies the original ID on replay', async () => {
  const x = fixture();
  const done = { state: 'committed', batch: id };
  expect(await x.reconcile(id)).toEqual(pending);
  expect(x.reserve).not.toHaveBeenCalled();
  expect(await x.run(id)).toEqual(done);
  expect(x.settle.mock.calls[0]![0].snapshot).toBe(x.model.observations[3]);
  expect(x.execute).toHaveBeenCalledWith(key, new Date(Date.now() + 30_000).toISOString());
  expect(await x.bind().run(id)).toEqual(done);
  expect(await x.reconcile(id)).toEqual(done);
  for (const call of [x.reserve, x.submit, x.claim, x.execute, x.settle]) expect(call).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1);
  expect(x.debt()).toBe(0);
  x.model.owner = 'another';
  expect(await x.run(id)).toEqual(pending);
});

it.each(['committed', 'rolled-back'] as const)('confirms %s after a lost reply and expiry without reissuing the job', async outcome => {
  const x = fixture(), next = x.bind();
  x.execute.mockRejectedValueOnce(Error('Application response lost'));
  expect(await x.run(id)).toEqual(pending);
  vi.advanceTimersByTime(60_000);
  expect(await next.run(id)).toEqual(pending);
  expect(await next.reconcile(id)).toEqual(pending);
  expect(x.debt()).toBe(4 * GiB + 1024);
  x.records.proof = { ...key, outcome };
  expect(await next.run(id)).toEqual(pending);
  expect(x.settle).not.toHaveBeenCalled();
  const done = { state: outcome, batch: id };
  expect(await next.reconcile(id)).toEqual(done);
  expect(x.settle.mock.calls[0]![0].snapshot).toBe(x.model.observations.at(-1));
  expect(await x.run(id)).toEqual(done);
  expect(await x.reconcile(id)).toEqual(done);
  for (const call of [x.reserve, x.submit, x.claim, x.execute, x.settle]) expect(call).toHaveBeenCalledOnce();
  if (outcome === 'rolled-back') {
    delete x.records.rollback;
    expect(await x.reconcile(id)).toEqual(pending);
    expect(await x.run(id)).toEqual(pending);
  }
});

it.each(['committed', 'rolled-back'] as const)('does not replay %s when settlement acknowledgement is lost', async outcome => {
  const x = fixture();
  x.execute.mockImplementationOnce(async () => { x.records.proof = { ...key, outcome }; });
  x.settle.mockImplementationOnce(async data => {
    await InfrastructureRpcService.prototype.settleStorage.call(x.rpc, data);
    throw Error('Lost response');
  });
  expect(await x.run(id)).toEqual(pending);
  expect(x.status().submitted).toBe(false);
  expect(await x.bind().reconcile(id)).toEqual(outcome === 'committed' ? { state: outcome, batch: id } : pending);
  expect(x.settle).toHaveBeenCalledOnce();
  expect(x.execute).toHaveBeenCalledOnce();
});

it('keeps debt when settlement does not reach the owner, even on another worker', async () => {
  const x = fixture();
  x.settle.mockRejectedValueOnce(Error('Lost request'));
  expect(await x.run(id)).toEqual(pending);
  expect(await x.bind().reconcile(id)).toEqual(pending);
  expect(x.status().submitted).toBe(true);
  expect(x.settle).toHaveBeenCalledOnce();
  expect(x.execute).toHaveBeenCalledOnce();
});

it('does not infer rollback from the next revision when the confirmation was not retained', async () => {
  const x = fixture();
  x.execute.mockImplementationOnce(async () => { x.records.proof = { ...key, outcome: 'rolled-back' }; });
  x.journal.confirmRollback = async () => true;
  expect(await x.run(id)).toEqual(pending);
  expect(x.status().revision).toBe(1);
  expect(await x.bind().reconcile(id)).toEqual(pending);
  expect(x.execute).toHaveBeenCalledOnce();
  expect(x.settle).toHaveBeenCalledOnce();
});

it('serializes competing deliveries and independent settlement readers through the journal', async () => {
  const x = fixture(), other = x.bind();
  x.execute.mockRejectedValueOnce(Error('No reply'));
  await Promise.all([x.run(id), other.run(id)]);
  expect(x.claim).toHaveBeenCalledOnce();
  expect(x.execute).toHaveBeenCalledOnce();
  expect(x.status().submitted).toBe(true);
  x.records.proof = { ...key, outcome: 'committed' };
  await Promise.all([x.reconcile(id), other.reconcile(id)]);
  expect(x.settle).toHaveBeenCalledOnce();
  expect(await other.run(id)).toEqual({ state: 'committed', batch: id });
  expect(x.execute).toHaveBeenCalledOnce();
});

it('takes its final observation after a slower settlement claim and another reader', async () => {
  const x = fixture();
  const claim = x.journal.claimSettlement;
  x.journal.claimSettlement = async receipt => {
    vi.advanceTimersByTime(31_000);
    await x.rpc.observeStorage();
    return claim(receipt);
  };
  expect(await x.run(id)).toEqual({ state: 'committed', batch: id });
  expect(x.settle.mock.calls[0]![0].snapshot).toBe(x.model.observations[4]);
  expect(x.execute).toHaveBeenCalledOnce();
});

it.each(['missing flag', 'pressure', 'expiry before submit', 'expiry after submit'] as const)(
  'retains the withdrawable revision until an explicit decline on %s', async reason => {
    const x = fixture();
    const proof = 'c'.repeat(64);
    const withdrawalDigest = createHash('sha256').update(proof).digest('hex');
    x.entry.key.version = 'a'.repeat(64);
    x.journal.withdrawalDigest = () => withdrawalDigest;
    if (reason === 'missing flag') x.reserve.mockImplementationOnce(async request => {
      const decision = await InfrastructureRpcService.prototype.reserveStorage.call(x.rpc, request);
      if (decision.state === 'reserved') delete decision.reservation.observedSettlement;
      return decision;
    });
    x.submit.mockImplementationOnce(async ticket => {
      if (reason === 'pressure') x.model.available = 0;
      if (reason === 'expiry before submit') vi.advanceTimersByTime(30_001);
      const decision = await InfrastructureRpcService.prototype.submitStorage.call(x.rpc, ticket);
      if (reason === 'expiry after submit') vi.advanceTimersByTime(30_001);
      return decision;
    });
    expect(await x.run(id)).toEqual(pending);
    expect(x.entry.state).toBe('ready');
    expect(x.claim).not.toHaveBeenCalled();
    expect(x.execute).not.toHaveBeenCalled();
    expect(x.settle).not.toHaveBeenCalled();
    const state = x.status();
    expect(state).toMatchObject({ revision: 0, submitted: reason === 'expiry after submit', withdrawalDigest });
    expect(() => x.openAdmission().assertDrained()).toThrow(/handoff/);
    // Model the winning journal CAS and use the real owner to confirm the original key.
    x.entry.state = 'withdrawn';
    const snapshot = await x.rpc.observeStorage();
    await x.rpc.settleStorage({ outcome: 'declined-ready', key: x.entry.key, proof,
      snapshot: snapshot.id, submitted: state.submitted, ticket: state.outstanding! });
    expect(x.status()).toMatchObject({ revision: 1, submitted: false, declined: { ...x.entry.key, withdrawalDigest } });
    expect(() => x.openAdmission().assertDrained()).not.toThrow();
  }
);

it('stops before execution if capacity shrinks at handoff', async () => {
  const x = fixture();
  x.model.change = s => { if (x.model.observations.length === 3) s.host[0]!.availableBytes = 0; };
  expect(await x.run(id)).toMatchObject({ state: 'paused_capacity', reason: 'insufficient' });
  expect(x.claim).not.toHaveBeenCalled();
  expect(x.execute).not.toHaveBeenCalled();
  expect(x.status().outstanding).toBeUndefined();
  expect(x.entry.state).toBe('ready');
});

it('cancels a legacy reservation that ignored the settlement requirement before submission', async () => {
  const x = fixture();
  x.reserve.mockImplementationOnce(async request => {
    expect(request.observedSettlement).toBe(true);
    const legacy = { ...request };
    delete legacy.observedSettlement;
    return InfrastructureRpcService.prototype.reserveStorage.call(x.rpc, legacy);
  });
  expect(await x.run(id)).toEqual(pending);
  expect(x.submit).not.toHaveBeenCalled();
  expect(x.execute).not.toHaveBeenCalled();
  expect(x.settle.mock.calls[0]![0].outcome).toBe('cancel-unsubmitted');
  expect(x.status().outstanding).toBeUndefined();
});

it('never hands off work if the admission loses the protected settlement flag', async () => {
  const x = fixture();
  x.submit.mockImplementationOnce(async ticket => {
    const decision = await InfrastructureRpcService.prototype.submitStorage.call(x.rpc, ticket);
    if (decision.state === 'admitted') delete decision.reservation.observedSettlement;
    return decision;
  });
  expect(await x.run(id)).toEqual(pending);
  expect(x.claim).not.toHaveBeenCalled();
  expect(x.status().submitted).toBe(true);
  expect(x.settle).not.toHaveBeenCalled();
});

it('rechecks an expired handoff against a fresh observation before pre-execution rollback', async () => {
  const x = fixture();
  x.submit.mockImplementationOnce(async ticket => {
    const decision = await InfrastructureRpcService.prototype.submitStorage.call(x.rpc, ticket);
    vi.advanceTimersByTime(30_001);
    return decision;
  });
  expect(await x.run(id)).toMatchObject({ state: 'paused_capacity', reason: 'expired' });
  expect(x.settle.mock.calls[0]![0]).toMatchObject({ outcome: 'rolled-back', snapshot: x.model.observations[3] });
  expect(x.status().outstanding).toBeUndefined();
  expect(x.claim).not.toHaveBeenCalled();
  expect(x.execute).not.toHaveBeenCalled();
});

it('never settles an unprotected debt or a ticket that changed between status reads', async () => {
  const x = fixture();
  x.execute.mockRejectedValueOnce(Error('No reply'));
  expect(await x.run(id)).toEqual(pending);
  x.records.proof = { ...key, outcome: 'committed' };
  const status = vi.spyOn(x.rpc, 'storageStatus');
  const legacy = x.status();
  delete legacy.outstanding!.observedSettlement;
  status.mockResolvedValueOnce(legacy);
  expect(await x.reconcile(id)).toEqual(pending);
  const changed = x.status();
  changed.outstanding!.token = randomUUID();
  status.mockResolvedValueOnce(x.status()).mockResolvedValueOnce(changed);
  expect(await x.reconcile(id)).toEqual(pending);
  expect(x.settle).not.toHaveBeenCalled();
  expect(x.execute).toHaveBeenCalledOnce();
  expect(x.status().submitted).toBe(true);
});

it('accepts one ID only, rejects unverified policy, volume, source or scratch before admission', async () => {
  const x = fixture();
  await expect(x.run({ ...key } as unknown as string)).rejects.toThrow(/business ID/);
  expect(await x.run('another')).toEqual({ state: 'reconcile', batch: 'another' });
  expect(() => bindStorageJob(x.rpc, { ...policy, destinations: destinations.slice(1) }, x.journal)).toThrow(/policy/);
  const original = structuredClone(x.entry);
  for (const change of [
    () => { x.entry.volumes[0]!.bytes++; }, () => { x.entry.scratchBytes = 0; },
    () => { x.entry.volumes[1]!.mount = '/other'; }, () => { x.entry.key.owner = 'another'; },
    () => { x.entry.key.id = 'other'; }, () => { x.entry.key.version = ''; },
  ]) {
    Object.assign(x.entry, structuredClone(original));
    change();
    expect(await x.run(id)).toEqual(pending);
  }
  expect(x.reserve).not.toHaveBeenCalled();
  expect(x.execute).not.toHaveBeenCalled();
});

it('keeps the issued lease when the claim loses the race or its deadline', async () => {
  const x = fixture();
  x.claim.mockImplementationOnce(async () => {
    x.entry.state = 'started';
    vi.advanceTimersByTime(30_000);
    return true;
  });
  expect(await x.run(id)).toEqual(pending);
  expect(await x.run(id)).toEqual(pending);
  expect(x.execute).not.toHaveBeenCalled();
  expect(x.status().submitted).toBe(true);
});

it('does not execute if the journal version changes between admission and claim', async () => {
  const x = fixture();
  x.submit.mockImplementationOnce(async ticket => {
    const result = await InfrastructureRpcService.prototype.submitStorage.call(x.rpc, ticket);
    x.entry.key.version = 'replacement';
    return result;
  });
  expect(await x.run(id)).toEqual(pending);
  expect(x.claim).toHaveBeenCalledOnce();
  expect(x.execute).not.toHaveBeenCalled();
  expect(x.status().submitted).toBe(true);
});

it('never accepts partial or foreign evidence and preserves debt across owner and destination changes', async () => {
  const x = fixture();
  x.execute.mockResolvedValueOnce();
  expect(await x.run(id)).toEqual(pending);
  for (const field of ['project', 'stack', 'job', 'owner', 'id', 'version', 'revision'] as const) {
    x.records.proof = { ...key, outcome: 'committed', [field]: field === 'revision' ? 1 : 'other' };
    expect(await x.reconcile(id)).toEqual(pending);
  }
  x.records.proof = { ...key, outcome: 'committed' };
  x.model.owner = 'foreign';
  expect(await x.reconcile(id)).toEqual(pending);
  x.model.owner = owner;
  x.model.change = s => { s.volumes[0]!.uses[0]!.startedAt = new Date().toISOString(); };
  expect(await x.reconcile(id)).toEqual(pending);
  x.model.change = () => {};
  x.journal.claimSettlement = async () => { x.entry.key.revision++; return true; };
  expect(await x.reconcile(id)).toEqual(pending);
  expect(x.status().submitted).toBe(true);
  expect(x.settle).not.toHaveBeenCalled();
  expect(x.execute).toHaveBeenCalledOnce();
});
