import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import type { StorageBatch, StorageRecoveryPermit, StorageSnapshot, VolumeUse } from '../../src/shared/dto/storage.js';
import { reservedHostBytes, StorageAdmission, storageBudget } from '../../src/infrastructure/storage-admission.js';

import { InfrastructureRpcService } from '../../src/services/infrastructure.rpc-service.js';
import {
  bindStorageJob, readStorageHeadroom, runStorageBatch, storageRecoveryDigest, storageTopology,
} from '../../src/shared/storage-batch.js';
import { volumeChanges } from '../../src/commands/volume-changes.js';

const GiB = 1024 ** 3;
const scope = { project: 'sample', stack: 'dev', job: 'import' };
const page = (snapshot: string): StorageBatch => ({
  ...scope, snapshot, expectedOwner: 'one', revision: 0, batch: 'page-1', scratchBytes: GiB,
  volumes: [
    { service: 'db', role: 'postgres-data', bytes: GiB },
    { service: 'db', role: 'postgres-wal', bytes: GiB },
    { service: 'images', role: 'minio-data', bytes: GiB / 2 },
  ],
});

function fixture(configure?: (snapshot: StorageSnapshot) => void) {
  vi.useFakeTimers({ now: new Date('2026-06-01T12:00:00.000Z') });
  const startedAt = '2026-05-30T17:19:00.000000123Z';
  const params = { owner: 'one', startedAt, room: 12 * GiB };
  const collect = vi.fn(async (): Promise<StorageSnapshot> => {
    const measuredAt = new Date().toISOString();
    const counters = { totalBytes: 512 * GiB, availableBytes: params.room, observedAt: measuredAt };
    const row = (role: VolumeUse['role'], service: string): VolumeUse => ({
      project: scope.project, stack: scope.stack, service, role, ...counters,
      container: service, containerId: (service === 'db' ? 'a' : 'b').repeat(64), startedAt: params.startedAt, mount: '/data',
    });
    const snapshot: StorageSnapshot = {
      id: randomUUID(), owner: params.owner, measuredAt, expiresAt: new Date(Date.now() + 30000).toISOString(),
      writeVerified: false, gaps: [],
      volumes: [{ engine: 'engine', device: '100', filesystemId: 'feed', ...counters, uses: [
        row('postgres-data', 'db'), row('postgres-wal', 'db'), row('minio-data', 'images'),
      ] }],
      host: [
        { role: 'vm', device: '1', ...counters }, { role: 'scratch', device: '1', ...counters },
        { role: 'backing', device: '2', ...counters },
      ],
    };
    configure?.(snapshot);
    return snapshot;
  });
  let record: unknown = null;
  const wrote = vi.fn();
  const db: Pick<DaemonStateStore, 'kvGetSync' | 'kvUpdateSync'> = {
    kvGetSync: <T>() => structuredClone(record) as T | null,
    kvUpdateSync: <T>(_key: string, update: (value: T | null) => T) => {
      const next = update(structuredClone(record) as T | null);
      record = structuredClone(next);
      wrote();
      return next;
    },
  };
  const open = () => new StorageAdmission(db, collect, () => params.owner);
  return { db, open, service: open(), params, collect, wrote, corrupt: (value: unknown) => { record = value; } };
}

afterEach(() => { vi.useRealTimers(); });
describe('retained storage commits', () => {
  const version = 'e'.repeat(64), withdrawalDigest = 'f'.repeat(64);
  const request = (snapshot: string, revision = 0) => ({
    ...page(snapshot), batch: `page-${revision + 1}`, revision, observedSettlement: true as const,
    retainCommit: true as const, jobVersion: version, withdrawalDigest,
  });
  const receipt = (revision = 0) => ({
    key: { ...scope, id: `page-${revision + 1}`, owner: 'one', revision, version },
    outcome: 'committed' as const, settledRevision: revision + 1,
  });
  const lookup = (service: StorageAdmission, revision = 0) =>
    service.status({ ...scope, commitKey: receipt(revision).key }).commitReceipt;

  async function reserve(service: StorageAdmission, revision = 0) {
    vi.advanceTimersByTime(1);
    const sample = await service.observe();
    const decision = await service.reserve({ ...request(sample.id, revision), expectedOwner: sample.owner });
    if (decision.state !== 'reserved') throw Error('Missing commit reservation');
    return decision.reservation;
  }

  async function commit(service: StorageAdmission, revision = 0) {
    const ticket = await reserve(service, revision);
    if ((await service.submit(ticket)).state !== 'admitted') throw Error('Missing admission');
    service.settle(ticket, 'committed', (await service.observe()).id);
  }

  function grants() {
    const executor = randomUUID(), roots = 'a'.repeat(64);
    const grant = (epoch: number, location = roots, instance: string = randomUUID()) => [instance, executor, epoch, location].join('/');
    const owner = grant(16), successor = grant(17);
    const saved = (revision = 0) => ({ ...receipt(revision), key: { ...receipt(revision).key, owner } });
    return { owner, successor, grant, saved };
  }

  it('confirms a completed settlement across an owner crash only under the explicitly named successor', async () => {
    const { service, open, params, wrote, db, collect } = fixture();
    const { owner, successor, grant, saved } = grants();
    params.owner = owner;
    await commit(service);
    await commit(service, 1);
    const stale = new StorageAdmission(db, collect, () => owner);
    const next = open(), key = saved().key;
    const read = (commitSuccessor: string) => next.status({ ...scope, commitKey: key, commitSuccessor }).commitReceipt;
    wrote.mockClear();
    params.owner = successor;
    expect(next.status({ ...scope, commitKey: key }).commitReceipt).toBeUndefined();
    expect(() => next.acknowledgeCommit(saved())).toThrow();
    expect(read(grant(18))).toBeUndefined();
    expect(next.status({ ...scope, job: 'different', commitKey: key, commitSuccessor: successor }).commitReceipt).toBeUndefined();
    const confirmation = { ...saved(), successor };
    expect(read(successor)).toStrictEqual(confirmation);
    expect(stale.status({ ...scope, commitKey: key }).commitReceipt).toEqual(saved());
    expect(wrote).not.toHaveBeenCalled();
    next.acknowledgeCommit(confirmation);
    expect(db.kvGetSync('storage.batch.v1')).toMatchObject({ minimumEpoch: 17 });
    open().acknowledgeCommit(confirmation);
    expect(read(successor)).toBeUndefined();
    expect(stale.status({ ...scope, commitKey: saved(1).key }).commitReceipt).toBeUndefined();
    expect(() => stale.acknowledgeCommit(saved(1))).toThrow();
    expect(() => next.assertDrained()).toThrow();
    expect(next.status({ ...scope, commitKey: saved(1).key, commitSuccessor: successor }).commitReceipt)
      .toStrictEqual({ ...saved(1), successor });
    next.acknowledgeCommit({ ...saved(1), successor });
    next.assertDrained();
    params.owner = owner;
    vi.advanceTimersByTime(1);
    expect(await stale.reserve({ ...request((await stale.observe()).id, 2), expectedOwner: owner }))
      .toMatchObject({ reason: 'changed', resource: 'owner' });
  });

  it('rejects changed roots, stale grants and a different successor racing the original ACK', async () => {
    const { service, open, params, wrote, db } = fixture();
    const { owner, successor, grant, saved } = grants();
    params.owner = owner;
    await commit(service);
    const next = open(), key = saved().key;
    wrote.mockClear();
    for (const candidate of ['standalone', owner, grant(15), grant(16), grant(17, 'b'.repeat(64)),
      grant(17, 'a'.repeat(64), owner.split('/')[0]!)]) {
      params.owner = candidate;
      expect(next.status({ ...scope, commitKey: key, commitSuccessor: candidate }).commitReceipt).toBeUndefined();
      expect(() => next.acknowledgeCommit({ ...saved(), successor: candidate })).toThrow();
    }
    params.owner = successor;
    const pending = next.status({ ...scope, commitKey: key, commitSuccessor: successor }).commitReceipt!;
    expect(pending).toStrictEqual({ ...saved(), successor });
    params.owner = grant(18);
    expect(() => next.acknowledgeCommit(pending)).toThrow();
    expect(wrote).not.toHaveBeenCalled();
    params.owner = owner;
    service.acknowledgeCommit(saved());
    params.owner = successor;
    expect(() => next.acknowledgeCommit(pending)).toThrow();
    expect(db.kvGetSync('storage.batch.v1')).not.toHaveProperty('minimumEpoch');
    next.assertDrained();
  });

  it('never converts an unsettled ticket into a retained commit for a successor', async () => {
    const { service, params, open } = fixture();
    const { owner, successor, saved } = grants();
    params.owner = owner;
    const ticket = await reserve(service);
    expect((await service.submit(ticket)).state).toBe('admitted');
    params.owner = successor;
    const next = open();
    expect(next.status({ ...scope, commitKey: saved().key, commitSuccessor: successor }).commitReceipt).toBeUndefined();
    expect(() => next.acknowledgeCommit({ ...saved(), successor })).toThrow();
    expect(next.status(scope)).toMatchObject({ outstanding: ticket, revision: 0, submitted: true });
    expect(() => next.assertDrained()).toThrow();
  });

  it('finds A after B replaces lastCommitted and both owner replies are lost, across SQLite reopen', async () => {
    const { collect, params } = fixture();
    const dir = mkdtempSync(join(tmpdir(), 'storage-commit-'));
    let db = new DaemonStateStore(createNullLogger(), join(dir, 'node.db'));
    const open = () => new StorageAdmission(db, collect, () => params.owner);
    const reopen = async () => {
      await db.dispose();
      db = new DaemonStateStore(createNullLogger(), join(dir, 'node.db'));
      return open();
    };
    try {
      await commit(open());
      const peer = await reopen();
      const ticket = await reserve(peer, 1);
      expect(lookup(peer)).toEqual(receipt());
      expect(lookup(peer, 1)).toBeUndefined();
      expect((await peer.submit(ticket)).state).toBe('admitted');
      expect(peer.status(scope).outstandingRetainCommit).toBe(true);
      peer.settle(ticket, 'committed', (await peer.observe()).id);
      const restored = await reopen();
      vi.advanceTimersByTime(60_000);
      expect(restored.status(scope)).toEqual({ submitted: false, revision: 2, lastCommitted: 'page-2' });
      expect(reservedHostBytes(db, Date.now())).toBe(0);
      expect(() => restored.assertDrained()).toThrow();
      expect(lookup(restored)).toEqual(receipt());
      expect(lookup(restored, 1)).toEqual(receipt(1));
      const privateState = db.kvGetSync<{ commits: unknown }>('storage.batch.v1')!;
      const visible = JSON.stringify([privateState.commits, restored.activity(), restored.status(scope)]);
      for (const value of [version, withdrawalDigest, ticket.token, 'page-1']) expect(visible).not.toContain(value);
      const rpc = new InfrastructureRpcService(() => null);
      rpc.setStorageAdmission(restored);
      const gate = vi.fn().mockImplementationOnce(() => { throw Error('fenced'); });
      rpc.setStackOperationGate(gate);
      await expect(rpc.acknowledgeStorageCommit(receipt())).rejects.toThrow('fenced');
      expect(lookup(restored)).toEqual(receipt());
      await rpc.acknowledgeStorageCommit(receipt());
      const next = await reopen();
      next.acknowledgeCommit(receipt()); // Lost ACK reply.
      expect(lookup(next)).toBeUndefined();
      expect(lookup(next, 1)).toEqual(receipt(1));
      expect(() => next.assertDrained()).toThrow();
      next.acknowledgeCommit(receipt(1));
      expect(() => next.acknowledgeCommit(receipt())).toThrow();
      expect(lookup(next, 1)).toBeUndefined();
      next.assertDrained();
    } finally {
      vi.useRealTimers();
      await db.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires the exact current owner, scope, evidence-bound version, revision and receipt shape', async () => {
    const { service, params, wrote } = fixture();
    await commit(service);
    wrote.mockClear();
    const value = receipt();
    for (const patch of [{ id: 'other' }, { owner: 'other' }, { project: 'other' }, { stack: 'other' },
      { job: 'other' }, { version: 'd'.repeat(64) }, { revision: 1 }]) {
      const key = { ...value.key, ...patch };
      expect(service.status({ ...scope, commitKey: key }).commitReceipt).toBeUndefined();
      expect(() => service.acknowledgeCommit({ ...value, key, settledRevision: key.revision + 1 })).toThrow();
    }
    expect(service.status({ ...scope, stack: 'other', commitKey: value.key }).commitReceipt).toBeUndefined();
    for (const patch of [{ settledRevision: 2 }, { evidence: 'unused' }, { key: { ...value.key, proof: version } }])
      expect(() => service.acknowledgeCommit({ ...value, ...patch })).toThrow();
    params.owner = 'next';
    expect(lookup(service)).toBeUndefined();
    expect(() => service.acknowledgeCommit(value)).toThrow();
    params.owner = 'one';
    expect(lookup(service)).toEqual(value);
    expect(wrote).not.toHaveBeenCalled();
  });

  it('requires explicit prerequisites, refuses replay downgrade and rejects damaged retained state', async () => {
    const { service, open, db, corrupt } = fixture();
    const input = request((await service.observe()).id);
    for (const field of ['jobVersion', 'withdrawalDigest', 'observedSettlement', 'retainCommit']) {
      await expect(service.reserve({ ...input, [field]: false })).rejects.toThrow();
    }
    const ticket = await reserve(service);
    const legacy: StorageBatch = { ...input };
    delete legacy.retainCommit;
    expect(await service.reserve(legacy)).toMatchObject({ reason: 'busy' });
    expect(service.status(scope).outstandingRetainCommit).toBe(true);
    const state = db.kvGetSync<{ jobs: Record<string, { hold: { request: StorageBatch } }> }>('storage.batch.v1')!;
    const damaged = structuredClone(state);
    delete Object.values(damaged.jobs)[0]!.hold.request.retainCommit;
    corrupt(damaged);
    await expect(open().submit(ticket)).rejects.toThrow();
    corrupt(state);
    expect((await service.submit(ticket)).state).toBe('admitted');
    service.settle(ticket, 'committed', (await service.observe()).id);
    const ledger = db.kvGetSync<{ commits: { pending: string[] } }>('storage.batch.v1')!;
    ledger.commits.pending.length = 0;
    corrupt(ledger);
    expect(() => open().assertDrained()).toThrow();
    expect(() => open().status(scope)).toThrow();
  });

  it('releases unused slots without creating receipts for cancellation, rollback or legacy writes', async () => {
    const { service } = fixture();
    service.settle(await reserve(service), 'cancel-unsubmitted');
    const ticket = await reserve(service, 1);
    expect((await service.submit(ticket)).state).toBe('admitted');
    service.settle(ticket, 'rolled-back', (await service.observe()).id);
    vi.advanceTimersByTime(1);
    const legacy: StorageBatch = request((await service.observe()).id, 2);
    delete legacy.retainCommit;
    const decision = await service.reserve(legacy);
    if (decision.state !== 'reserved') throw Error('Missing ordinary reservation');
    expect(service.status(scope).outstandingRetainCommit).toBeUndefined();
    expect((await service.submit(decision.reservation)).state).toBe('admitted');
    service.settle(decision.reservation, 'committed', (await service.observe()).id);
    for (const revision of [0, 1, 2]) expect(lookup(service, revision)).toBeUndefined();
    service.assertDrained();
  });

  it('charges the 256th slot before dispatch and never evicts an unacknowledged receipt', async () => {
    const { service, open } = fixture();
    for (let i = 0; i < 255; i++) await commit(service, i);
    const last = await reserve(service, 255);
    const peer = open();
    const competing = async () => peer.reserve({ ...request((await peer.observe()).id), job: 'other' });
    expect(await competing()).toMatchObject({ reason: 'busy', resource: 'commit limit' });
    expect((await service.submit(last)).state).toBe('admitted');
    service.settle(last, 'committed', (await service.observe()).id);
    vi.advanceTimersByTime(1);
    expect(await competing()).toMatchObject({ reason: 'busy', resource: 'commit limit' });
    expect(lookup(peer)).toEqual(receipt());
    expect(lookup(peer, 255)).toEqual(receipt(255));
    const normal = await peer.reserve({ ...page((await peer.observe()).id), job: 'normal' });
    if (normal.state !== 'reserved') throw Error('Ordinary work was blocked');
    peer.settle(normal.reservation, 'cancel-unsubmitted');
    vi.advanceTimersByTime(1);
    peer.acknowledgeCommit(receipt(1));
    expect((await competing()).state).toBe('reserved');
    expect(lookup(service)).toEqual(receipt());
  });
});

describe('shared storage admission', () => {
  it('settles only the original submitted version on identical roots and topology under a newer execution grant', async () => {
    const { db, open, service, params } = fixture();
    const executor = randomUUID(), roots = 'e'.repeat(64);
    const oldOwner = [randomUUID(), executor, 16, roots].join('/');
    const successor = [randomUUID(), executor, 17, roots].join('/');
    params.owner = oldOwner;
    const input = { ...page((await service.observe()).id), expectedOwner: oldOwner, observedSettlement: true as const,
      jobVersion: 'c'.repeat(64) };
    const result = await service.reserve(input);
    if (result.state !== 'reserved') throw Error('Expected reservation');
    const ticket = result.reservation;
    const proof = { ...scope, id: input.batch, revision: 0, version: input.jobVersion, owner: oldOwner,
      outcome: 'committed' as const, successor, fenceDigest: 'a'.repeat(64) };
    const next = open();
    expect(() => next.settle(ticket, 'committed', input.snapshot, proof)).toThrow();
    expect((await service.submit(ticket)).state).toBe('admitted');
    params.owner = successor;
    const early = await next.observe();
    expect(() => next.settle(ticket, 'committed', early.id, proof)).toThrow();
    vi.advanceTimersByTime(31_000);
    for (const changed of [
      oldOwner, [randomUUID(), executor, 15, roots].join('/'), [randomUUID(), executor, 16, roots].join('/'),
      [randomUUID(), executor, 17, 'd'.repeat(64)].join('/'), 'standalone/' + roots,
    ]) {
      params.owner = changed;
      const seen = await next.observe();
      expect(() => next.settle(ticket, 'committed', seen.id, { ...proof, successor: changed })).toThrow();
    }
    params.owner = successor;
    const previousStart = params.startedAt;
    params.startedAt = new Date().toISOString();
    const mismatched = await next.observe();
    expect(() => next.settle(ticket, 'committed', mismatched.id, proof)).toThrow();
    params.startedAt = previousStart;
    const stale = await next.observe();
    const snapshot = await next.observe();
    expect(() => next.settle(ticket, 'committed', stale.id, proof)).toThrow();
    expect(() => next.settle(ticket, 'committed', snapshot.id)).toThrow();
    expect(() => next.settle(ticket, 'rolled-back', snapshot.id, proof)).toThrow();
    expect(() => next.settle({ ...ticket, token: randomUUID() }, 'committed', snapshot.id, proof)).toThrow();
    for (const patch of [
      { owner: successor }, { id: 'other' }, { revision: 1 }, { version: 'b'.repeat(64) },
      { fenceDigest: '' }, { job: 'other' }, { extra: true },
    ]) expect(() => next.settle(ticket, 'committed', snapshot.id, { ...proof, ...patch })).toThrow();
    expect(reservedHostBytes(db, Date.now())).toBe(4 * GiB);
    expect(() => next.assertDrained()).toThrow();
    next.settle(ticket, 'committed', snapshot.id, proof);
    expect(next.status(scope)).toEqual({ submitted: false, revision: 1, lastCommitted: input.batch, recovered: proof });
    next.settle(ticket, 'committed', snapshot.id, proof);
    expect(() => next.settle(ticket, 'committed', snapshot.id, { ...proof, fenceDigest: 'f'.repeat(64) })).toThrow();
    next.assertDrained();
    vi.advanceTimersByTime(1);
    expect(reservedHostBytes(db, Date.now())).toBe(0);
    params.owner = oldOwner;
    expect(() => service.settle(ticket, 'committed', snapshot.id, proof)).toThrow(/fenced/);
    expect(await service.reserve({ ...input, snapshot: (await service.observe()).id, revision: 1, batch: 'page-2' }))
      .toMatchObject({ state: 'paused_capacity', reason: 'changed', resource: 'owner' });
    params.owner = successor;
    expect(await next.reserve({ ...input, expectedOwner: successor, snapshot: (await next.observe()).id, revision: 1,
      batch: 'page-2' })).toMatchObject({ state: 'reserved' });
  });

  it('blocks owner handoff on a persisted hold even when a refusal hides it in activity', async () => {
    const { service, open, params, wrote } = fixture();
    expect(service.assertDrained()).toBeUndefined();
    params.room = 0;
    expect(await service.reserve(page((await service.observe()).id))).toMatchObject({ reason: 'insufficient' });
    expect(service.assertDrained()).toBeUndefined();
    expect(wrote).not.toHaveBeenCalled();

    params.room = 12 * GiB;
    const result = await service.reserve({ ...page((await service.observe()).id), observedSettlement: true });
    if (result.state !== 'reserved') throw Error('Reservation missing');
    params.room = 0;
    expect(await service.submit(result.reservation)).toMatchObject({ reason: 'insufficient' });
    expect(service.activity().map(row => row.phase)).toEqual(['paused_capacity']);
    expect(() => service.assertDrained()).toThrow(/^Storage reservations must be settled before owner handoff$/);
    vi.advanceTimersByTime(30_001);
    const next = open();
    expect(() => next.assertDrained()).toThrow(/reservations/);
    expect(wrote).toHaveBeenCalledOnce();
    next.settle(result.reservation, 'cancel-unsubmitted');
    expect(service.assertDrained()).toBeUndefined();
  });

  it('refuses owner handoff on unreadable storage state without exposing private fields', () => {
    const { db, corrupt, service } = fixture();
    const read = vi.spyOn(db, 'kvGetSync').mockImplementationOnce(() => { throw Error('private detail'); });
    expect(() => service.assertDrained()).toThrow(/^Cannot verify storage reservations before owner handoff$/);
    expect(read).toHaveBeenCalledWith('storage.batch.v1', { strict: true });
    corrupt({ jobs: { broken: { revision: 0, hold: {} } }, sampledAfter: 1 });
    expect(() => service.assertDrained()).toThrow(/^Cannot verify storage reservations before owner handoff$/);
  });

  it('keeps a submitted debt until a separate current observation confirms the same owner and destinations', async () => {
    let missing = false;
    const { db, service, params, collect } = fixture(s => { if (missing) s.gaps.push('inventory'); });
    const input = { ...page((await service.observe()).id), observedSettlement: true as const };
    const result = await service.reserve(input);
    if (result.state !== 'reserved') throw Error('Reservation missing');
    const ticket = result.reservation;
    expect(ticket.observedSettlement).toBe(true);
    const { observedSettlement: _, ...stripped } = ticket;
    expect(await service.submit(stripped)).toMatchObject({ reason: 'changed' });
    expect(await service.submit(ticket)).toEqual({ state: 'admitted', reservation: ticket });
    const submit = await collect.mock.results.at(-1)!.value;
    const confirm = (id?: string) => service.settle(ticket, 'committed', id);
    expect(() => confirm()).toThrow(/settlement/);
    expect(() => confirm(submit.id)).toThrow(/settlement/);
    const old = await service.observe();
    const started = params.startedAt;
    params.startedAt = new Date().toISOString();
    const switched = await service.observe();
    expect(() => confirm(old.id)).toThrow(/settlement/);
    expect(() => confirm(switched.id)).toThrow(/settlement/);
    params.startedAt = started;
    missing = true;
    const incomplete = await service.observe();
    incomplete.gaps.length = 0;
    expect(() => confirm(incomplete.id)).toThrow(/settlement/);
    missing = false;
    const sample = await service.observe();
    params.owner = 'two';
    expect(() => confirm(sample.id)).toThrow(/settlement/);
    params.owner = 'one';
    vi.advanceTimersByTime(60_000);
    expect(() => confirm(sample.id)).toThrow(/settlement/);
    expect(reservedHostBytes(db, Date.now())).toBe(4 * GiB);
    expect(service.status(scope)).toMatchObject({ revision: 0, submitted: true, outstanding: ticket });
    expect(() => service.assertDrained()).toThrow(/reservations/);
    params.room = 0;
    const receipt = await service.observe();
    expect(() => service.settle(stripped, 'rolled-back', receipt.id)).toThrow(/ticket/);
    confirm(receipt.id);
    confirm(receipt.id);
    expect(service.status(scope)).toEqual({ revision: 1, submitted: false, lastCommitted: ticket.batch });
    expect(service.assertDrained()).toBeUndefined();
  });

  it('rejects invalid observation modes and allows cancelling an unused guarded reservation', async () => {
    const { service } = fixture();
    const input = page((await service.observe()).id);
    await expect(service.reserve({ ...input, observedSettlement: false } as unknown as StorageBatch)).rejects.toThrow(/identity/);
    const result = await service.reserve({ ...input, observedSettlement: true });
    if (result.state !== 'reserved') throw Error('Reservation missing');
    service.settle(result.reservation, 'cancel-unsubmitted');
    expect(service.status(scope)).toEqual({ revision: 1, submitted: false });
  });

  it('counts one host peak per job for telemetry until settlement, including expired handoffs', async () => {
    const { db, service, params } = fixture();
    params.room = 24 * GiB;
    const reserve = async (job: string) => {
      const result = await service.reserve({ ...page((await service.observe()).id), job });
      if (result.state !== 'reserved') throw Error('Reservation missing');
      return result.reservation;
    };
    const first = await reserve('first');
    expect((await service.submit(first)).state).toBe('admitted');
    const second = await reserve('second');
    expect(reservedHostBytes(db, Date.now())).toBe(8 * GiB);
    vi.advanceTimersByTime(60_000);
    const startedAt = Date.now();
    expect(reservedHostBytes(db, startedAt)).toBe(8 * GiB);
    service.settle(second, 'cancel-unsubmitted');
    vi.advanceTimersByTime(1);
    expect(reservedHostBytes(db, Date.now())).toBe(4 * GiB);
    service.settle(first, 'committed');
    expect(() => reservedHostBytes(db, startedAt)).toThrow(/settlement/);
    expect(() => reservedHostBytes(db, Date.now())).toThrow(/settlement/);
    vi.advanceTimersByTime(1);
    expect(reservedHostBytes(db, Date.now())).toBe(0);
  });
  it('preserves outstanding work across independent SQLite handles and a lost response', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'storage-ledger-'));
    const db = () => new DaemonStateStore(createNullLogger(), join(dir, 'node.db'));
    const first = db(), second = db();
    try {
      const { collect } = fixture();
      const left = new StorageAdmission(first, collect, () => 'one');
      const right = new StorageAdmission(second, collect, () => 'one');
      const batch = page((await left.observe()).id);
      const next = { ...page((await right.observe()).id), job: 'index' };
      await left.reserve(batch);
      expect(await right.reserve(next)).toMatchObject({ reason: 'insufficient' });
      const { outstanding } = right.status(scope);
      if (!outstanding) throw Error('Lost storage ticket');
      expect(await right.submit(outstanding)).toMatchObject({ state: 'admitted' });
      expect(() => left.assertDrained()).toThrow(/reservations/);
      left.settle(outstanding, 'committed');
      expect(right.assertDrained()).toBeUndefined();
      expect(right.status(scope).lastCommitted).toBe('page-1');
    } finally {
      vi.useRealTimers();
      await first.dispose();
      await second.dispose();
      rmSync(dir, { recursive: true });
    }
  });

  it('charges data, WAL, object growth and scratch to each possible pool once', async () => {
    const snapshot = await fixture().collect();
    const plan = storageBudget(snapshot, page(snapshot.id));
    if (!(plan instanceof Map)) throw Error('Missing inventory');
    expect([...plan.values()].map(b => b.requiredBytes)).toEqual([4 * GiB, 4 * GiB, 4 * GiB]);
  });

  it('keeps passive native headroom equal to the shared PG limit at the admission boundary', async () => {
    const { service, wrote, collect } = fixture(sample => {
      sample.host = sample.host.filter(h => h.role === 'scratch');
      const group = sample.volumes[0]!;
      group.uses.pop();
      group.uses[1]!.totalBytes = 4 * GiB;
      group.uses[1]!.availableBytes = 3 * GiB;
    });
    const sample = await service.observe();
    const authority = new InfrastructureRpcService(() => null);
    authority.setStorageAdmission(service);
    const destinations = sample.volumes[0]!.uses.map(({ role, mount }) => ({ role, mount, service: 'db',
      containerId: 'a'.repeat(64), startedAt: '2026-05-30T17:19:00.000000123Z', maxBytes: 2 * GiB }));
    const policy = { ...scope, expectedOwner: sample.owner, destinations };
    const result = await readStorageHeadroom(authority, policy, sample);
    expect(result).toMatchObject({ state: 'observed', minimumMarginBytes: 2 * GiB,
      volumes: [{ availableBytes: 3 * GiB, reserveBytes: GiB, marginBytes: 2 * GiB, combinedPeak: false }],
      host: [{ roles: ['scratch'], marginBytes: 4 * GiB }] });
    expect(wrote).not.toHaveBeenCalled();
    expect(collect).toHaveBeenCalledOnce();
    const request = page(sample.id);
    request.volumes.pop();
    delete request.scratchBytes;
    request.volumes[1]!.bytes++;
    expect(await service.reserve(request)).toMatchObject({ reason: 'insufficient', availableBytes: 2 * GiB });
    request.volumes[1]!.bytes--;
    expect((await service.reserve(request)).state).toBe('reserved');
    const exact = await service.observe();
    expect(await readStorageHeadroom(authority, policy, exact)).toMatchObject({ state: 'observed', minimumMarginBytes: 0 });
    service.settle(service.status(scope).outstanding!, 'cancel-unsubmitted');
    expect(await readStorageHeadroom(authority, policy, exact)).toMatchObject({ state: 'unknown' });
    vi.advanceTimersByTime(1);
    expect(await readStorageHeadroom(authority, policy, await service.observe())).toMatchObject({ minimumMarginBytes: 2 * GiB });
  });

  it('limits a failed initial debt read to passive headroom and does not reread on internal scans', async () => {
    const { service, db, wrote } = fixture();
    const read = vi.spyOn(db, 'kvGetSync').mockImplementationOnce(() => { throw Error('unavailable'); });
    const sample = await service.observe();
    expect(service.status({ ...scope, headroom: sample.id }).headroom).toBeUndefined();
    expect(wrote).not.toHaveBeenCalled();
    read.mockClear();
    const result = await service.reserve(page(sample.id));
    if (result.state !== 'reserved') throw Error('Missing reservation');
    expect(read).not.toHaveBeenCalled();
    expect((await service.submit(result.reservation)).state).toBe('admitted');
    // One existing ticket lookup, no additional observation read.
    expect(read).toHaveBeenCalledOnce();
    expect(wrote).toHaveBeenCalledTimes(2);
    expect(service.status({ ...scope, headroom: (await service.observe()).id }).headroom?.heldBytes)
      .toEqual([4 * GiB, 4 * GiB, 4 * GiB]);
  });

  it('withholds headroom for an unverified host, incomplete inventory, or mismatched debt', async () => {
    for (const change of [
      (s: StorageSnapshot) => { s.host = []; },
      (s: StorageSnapshot) => { s.host.pop(); },
      (s: StorageSnapshot) => { s.gaps.push('unavailable'); },
      (s: StorageSnapshot) => { s.volumes.push(s.volumes[0]!); },
      (s: StorageSnapshot) => { s.volumes[0]!.uses[0]!.observedAt = new Date(Date.now() + 1).toISOString(); },
    ]) {
      const { service, wrote } = fixture(change);
      expect(service.status({ ...scope, headroom: (await service.observe()).id }).headroom).toBeUndefined();
      expect(wrote).not.toHaveBeenCalled();
    }
    const { service, params, wrote, db, corrupt } = fixture();
    expect((await service.reserve(page((await service.observe()).id))).state).toBe('reserved');
    const started = params.startedAt;
    params.startedAt = '2026-05-31T19:00:00.000Z';
    expect(service.status({ ...scope, headroom: (await service.observe()).id }).headroom).toBeUndefined();
    params.startedAt = started;
    const headroom = (await service.observe()).id;
    expect(service.status({ ...scope, headroom }).headroom?.heldBytes).toEqual([4 * GiB, 4 * GiB, 4 * GiB]);
    const ledger = db.kvGetSync<{ jobs: Record<string, { hold: { debts: Record<string, number> } }> }>('storage.batch.v1')!;
    const debt = Object.values(ledger.jobs)[0]!.hold.debts;
    debt['host/2'] = 1;
    corrupt(ledger);
    expect(service.status({ ...scope, headroom }).headroom).toBeUndefined();
    delete debt['host/2'];
    expect(service.status({ ...scope, headroom }).headroom).toBeUndefined();
    expect(wrote).toHaveBeenCalledOnce();
  });

  it.each(['missing host', 'missing scratch', 'changed during submit', 'extended lease'] as const)(
    'keeps an unverified reservation out of claim (%s)', async damage => {
      let changeDuringScan: (() => void) | undefined;
      const { service, db, corrupt, wrote } = fixture(sample => {
        // Data shares capacity with the object store, WAL has a separate quota.
        const group = sample.volumes[0]!;
        const [wal] = group.uses.splice(1, 1);
        sample.volumes.push({ ...group, uses: [wal!], device: '101', filesystemId: 'wal' });
        sample.host.find(h => h.role === 'backing')!.availableBytes = 8 * GiB + 134;
        changeDuringScan?.();
      });
      const owner = new InfrastructureRpcService(() => null);
      owner.setStorageAdmission(service);
      const peak = { volumes: [
        { service: 'db', role: 'postgres-data', bytes: 75 },
        { service: 'db', role: 'postgres-wal', bytes: 42 },
      ], scratchBytes: 8 } as const;
      const volumes = peak.volumes.map(item => ({ ...item, containerId: 'a'.repeat(64),
        startedAt: '2026-05-30T17:19:00.000000123Z', mount: '/data' }));
      const policy = { ...scope, expectedOwner: 'one', maxScratchBytes: 8,
        destinations: volumes.map(({ bytes, ...pin }) => ({ ...pin, maxBytes: bytes })) };
      const key = { ...scope, owner: 'one', id: 'page-1', revision: 0, version: 'e'.repeat(64) };
      const claim = vi.fn(async () => false), execute = vi.fn(async () => {});
      const worker = bindStorageJob(owner, policy, {
        resolve: async () => ({ key, volumes, scratchBytes: 8, state: 'ready' }),
        claim, execute, receipt: async () => undefined, claimSettlement: async () => false,
        confirmRollback: async () => false, rollbackConfirmation: async () => undefined,
      });
      const ledger = () => db.kvGetSync<{ jobs: Record<string, { hold: {
        request: StorageBatch; debts: Record<string, number>; lease: { expiresAt: string };
      } }> }>('storage.batch.v1')!;
      let damaged: ReturnType<typeof ledger> | undefined;
      const damageHold = () => {
        const current = ledger();
        const hold = Object.values(current.jobs)[0]!.hold;
        if (damage === 'missing host') {
          expect(hold.debts['host/2']).toBe(10);
          delete hold.debts['host/2'];
        } else if (damage === 'extended lease') {
          hold.lease.expiresAt = new Date(Date.parse(hold.lease.expiresAt) + 1000).toISOString();
        } else {
          expect(Object.values(hold.debts).sort((a, b) => a - b)).toEqual([50, 125, 125, 125]);
          delete hold.request.scratchBytes;
          // A concurrent change could leave the persisted request and debts
          // internally consistent but different from the submitter's read.
          if (damage === 'changed during submit') {
            for (const device of Object.keys(hold.debts)) hold.debts[device] = hold.debts[device]! - 8;
          }
        }
        corrupt(current);
        damaged = current;
      };
      const before = await owner.observeStorage();
      expect(await readStorageHeadroom(owner, policy, before, peak)).toMatchObject({ fitsPeak: true });
      if (damage === 'missing host') {
        expect((await service.reserve({ ...page(before.id), job: 'other', volumes: [], scratchBytes: 10 })).state)
          .toBe('reserved');
        damageHold();
        expect(await readStorageHeadroom(owner, policy, await owner.observeStorage(), peak)).toMatchObject({ state: 'unknown' });
      } else {
        vi.spyOn(owner, 'submitStorage').mockImplementationOnce(async ticket => {
          if (damage === 'missing scratch') damageHold();
          else changeDuringScan = damageHold;
          return service.submit(ticket);
        });
      }
      const result = await worker.run(key.id);
      expect(result).toMatchObject(damage === 'missing host'
        ? { state: 'paused_capacity', reason: 'unknown' } : { state: 'reconcile' });
      expect(damaged).toBeDefined();
      expect(ledger()).toEqual(damaged);
      expect(wrote).toHaveBeenCalledOnce();
      expect(claim).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    });

  it.each([null, false, 0, ''])('rejects a damaged hold (%j) even with an earlier settlement', async invalid => {
    const { service, db, corrupt, wrote } = fixture();
    const authority = new InfrastructureRpcService(() => null);
    authority.setStorageAdmission(service);
    const first = await service.reserve(page((await service.observe()).id));
    if (first.state !== 'reserved') throw Error('Missing first reservation');
    expect((await service.submit(first.reservation)).state).toBe('admitted');
    service.settle(first.reservation, 'committed');
    vi.advanceTimersByTime(1);
    const second = { ...page((await service.observe()).id), batch: 'page-2', revision: 1 };
    expect((await service.reserve(second)).state).toBe('reserved');
    const sample = await service.observe();
    const policy = { ...scope, expectedOwner: sample.owner, destinations: [], maxScratchBytes: GiB };
    expect(await readStorageHeadroom(authority, policy, sample)).toMatchObject({ state: 'observed', minimumMarginBytes: 0 });
    const ledger = db.kvGetSync<{ jobs: Record<string, { hold: unknown }> }>('storage.batch.v1')!;
    const row = Object.values(ledger.jobs)[0]!;
    expect(row).toMatchObject({ settled: { batch: 'page-1' }, hold: { lease: { batch: 'page-2' } } });
    row.hold = invalid;
    corrupt(ledger);
    wrote.mockClear();
    expect(await readStorageHeadroom(authority, policy, sample)).toEqual({ state: 'unknown', unit: 'byte', writeVerified: false });
    expect(() => service.assertDrained()).toThrow();
    await expect(service.reserve({ ...second, snapshot: sample.id })).rejects.toThrow(/Invalid storage ledger entry/);
    expect(wrote).not.toHaveBeenCalled();
  });

  async function competingJobs(layout: 'native' | 'image' | 'backing' | 'separate') {
    const { service, params } = fixture(snapshot => {
      if (layout === 'native') snapshot.host = snapshot.host.filter(h => h.role === 'scratch');
      if (layout === 'backing' || layout === 'separate')
        snapshot.host.find(h => h.role === 'scratch')!.device = layout === 'backing' ? '2' : '3';
      const group = snapshot.volumes[0]!;
      for (const row of [group, ...group.uses, ...snapshot.host]) row.totalBytes = 1024 * GiB;
    });
    params.room = 15 * GiB; // host reserve 8 GiB, MinIO margin >12 GiB
    const base = page((await service.observe()).id);
    const scratch = { ...base, job: 'scratch', volumes: [], scratchBytes: 2 * GiB };
    const put = { ...base, job: 'objects', volumes: [base.volumes[2]!] };
    delete put.scratchBytes;
    return { service, params, scratch, put };
  }

  it.each(['native', 'image', 'backing', 'separate'] as const)('protects MinIO from scratch-only debt on %s', async layout => {
    for (const order of ['scratch-first', 'put-first']) {
      const { service, scratch, put } = await competingJobs(layout);
      const jobs = order === 'scratch-first' ? [scratch, put] : [put, scratch];
      const decisions = await Promise.all(jobs.map(job => service.reserve(job)));
      expect(decisions[0]).toMatchObject({ state: 'reserved' });
      expect(decisions[1]).toMatchObject({ state: 'paused_capacity', reason: 'insufficient' });
    }
    const { service, scratch } = await competingJobs(layout);
    expect(await service.reserve({ ...scratch, scratchBytes: 5 * GiB })).toMatchObject({ reason: 'insufficient' });
  });

  it('rechecks shared backing debt before handing off either job when capacity shrinks', async () => {
    const { service, params, scratch, put } = await competingJobs('backing');
    scratch.scratchBytes = 1.5 * GiB;
    const decisions = await Promise.all([service.reserve(scratch), service.reserve(put)]);
    params.room -= GiB;
    for (const result of decisions) {
      if (result.state !== 'reserved') throw Error('Expected both reservations before shrinkage');
      expect(await service.submit(result.reservation)).toMatchObject({ reason: 'insufficient' });
      expect(service.status(result.reservation).submitted).toBe(false);
    }
  });

  it('never treats distinct device numbers as proof of independent host pools', async () => {
    const { service, params } = fixture(snapshot => {
      snapshot.host.find(h => h.role === 'scratch')!.device = '3';
      for (const use of snapshot.volumes[0]!.uses) use.availableBytes = 64 * GiB;
    });
    params.room = 15 * GiB;
    const base = page((await service.observe()).id);
    const scratch = { ...base, volumes: [], scratchBytes: 4 * GiB };
    const db = { ...base, job: 'load', volumes: base.volumes.slice(0, 2).map(v => ({ ...v, bytes: 2 * GiB })) };
    delete db.scratchBytes;
    expect(await service.reserve({ ...db, scratchBytes: scratch.scratchBytes })).toMatchObject({
      reason: 'insufficient', requiredBytes: 8 * GiB, availableBytes: 7 * GiB,
    });
    expect((await service.reserve(scratch)).state).toBe('reserved');
    expect(await service.reserve(db)).toMatchObject({
      reason: 'insufficient', requiredBytes: 4 * GiB, availableBytes: 3 * GiB,
    });
  });

  it('protects object storage on a different guest mount against PG growth on the same VM', async () => {
    const { service } = fixture(snapshot => {
      const pg = snapshot.volumes[0]!;
      const minio = pg.uses.pop()!;
      minio.totalBytes = 1024 * GiB;
      minio.availableBytes = 14 * GiB;
      snapshot.volumes.push({ ...pg, device: '200', filesystemId: 'beef', uses: [minio] });
    });
    const db = page((await service.observe()).id);
    delete db.scratchBytes;
    db.volumes.pop();
    expect(await service.reserve(db)).toMatchObject({
      reason: 'insufficient', resource: 'images/minio-data', requiredBytes: 2 * GiB,
    });
  });

  it('serializes competing admissions under the store lock, with one inventory observation per wave', async () => {
    const { service, collect } = fixture();
    const input = page((await service.observe()).id);
    const results = await Promise.all([service.reserve(input), service.reserve({ ...input, job: 'other' })]);
    expect(collect).toHaveBeenCalledTimes(2);
    expect(results.map(r => r.state)).toEqual(['reserved', 'paused_capacity']);
    expect(results[1]).toMatchObject({ reason: 'insufficient' });
  });

  it.each(['owner', 'startedAt'] as const)('refuses a changed %s after measuring or before submission', async field => {
    const { service, params } = fixture();
    const old = page((await service.observe()).id);
    params[field] += '1';
    expect(await service.reserve(old)).toMatchObject({ reason: 'changed' });
    const decision = await service.reserve({ ...page((await service.observe()).id), expectedOwner: params.owner });
    if (decision.state !== 'reserved') throw Error('Expected capacity');
    params[field] += '2';
    expect(await service.submit(decision.reservation)).toMatchObject({ reason: 'changed' });
    expect(service.status(scope).submitted).toBe(false);
  });

  it('keeps an expired reservation across restart and requires reconciliation and a fresh sample', async () => {
    const { service, open } = fixture();
    const first = await service.reserve(page((await service.observe()).id));
    if (first.state !== 'reserved') throw Error('Expected capacity');
    vi.advanceTimersByTime(30001);
    const restarted = open();
    expect(await restarted.submit(first.reservation)).toMatchObject({ reason: 'expired' });
    const next = page((await restarted.observe()).id);
    expect(await restarted.reserve({ ...next, job: 'other' })).toMatchObject({ reason: 'insufficient' });
    expect(() => restarted.settle(first.reservation, 'committed')).toThrow();
    restarted.settle(first.reservation, 'rolled-back');
    expect(await restarted.reserve({ ...next, revision: 1 })).toMatchObject({ reason: 'expired' });
    expect(restarted.status(scope)).toMatchObject({ revision: 1, submitted: false });
  });

  it('allows one handoff and never advances the application checkpoint from an unconfirmed effect', async () => {
    const { service } = fixture();
    const decision = await service.reserve(page((await service.observe()).id));
    if (decision.state !== 'reserved') throw Error('Expected capacity');
    const ticket = decision.reservation;
    expect((await service.submit(ticket)).state).toBe('admitted');
    expect((await service.submit(ticket)).state).toBe('paused_capacity');
    expect(service.status(scope).lastCommitted).toBeUndefined();
    service.settle(ticket, 'committed');
    service.settle(ticket, 'committed');
    expect(service.status(scope)).toMatchObject({ revision: 1, lastCommitted: ticket.batch });
    vi.advanceTimersByTime(100);
    expect(await service.reserve(page((await service.observe()).id))).toMatchObject({ reason: 'changed' });
  });

  it('does not assume missing volumes are free or ignore a smaller mount quota', async () => {
    const { collect } = fixture();
    const snap = await collect();
    const req = page(snap.id);
    const group = snap.volumes[0]!;
    group.capacityVaries = true;
    group.uses[1]!.totalBytes = 3 * GiB;
    group.uses[1]!.availableBytes = 2 * GiB;
    const budget = storageBudget(snap, req);
    if (!(budget instanceof Map)) throw Error('Missing shared resource');
    // A 2 GiB free reading cannot guarantee the reserve for a 1 GiB
    // part when shared with MinIO. A PG-only device has its own floor.
    expect([...budget.values()][0]).toMatchObject({ resource: 'db/postgres-wal', availableBytes: 0 });
    group.uses.pop();
    expect(storageBudget(snap, req)).toMatchObject({ reason: 'unknown' });
    const db = storageBudget(snap, { ...req, volumes: req.volumes.filter(v => v.role !== 'minio-data') });
    if (!(db instanceof Map)) throw Error('Missing database budget');
    expect([...db.values()][0]).toMatchObject({ resource: 'db/postgres-wal', availableBytes: GiB });
  });
});

it('rejects malformed counters, missing WAL demand and malformed persisted reservations', async () => {
  const { service, collect, corrupt } = fixture();
  const snap = await collect();
  const request = page(snap.id);
  expect(storageBudget(snap, { ...request, volumes: [request.volumes[0]!] }))
    .toMatchObject({ state: 'paused_capacity', resource: 'db/postgres-wal' });
  snap.host[0]!.availableBytes = NaN;
  expect(storageBudget(snap, request)).toMatchObject({ reason: 'unknown' });
  snap.host = [];
  snap.volumes[0]!.uses[0]!.totalBytes = -1;
  expect(storageBudget(snap, request)).toMatchObject({ reason: 'unknown' });
  corrupt({ jobs: { broken: { revision: 0, hold: null } }, sampledAfter: 1 });
  await expect(service.reserve(page((await service.observe()).id))).rejects.toThrow(/ledger/);
});

it('keeps the live batch and a later refusal distinct for the same job', async () => {
  const { service } = fixture();
  const request = page((await service.observe()).id);
  const first = await service.reserve(request);
  if (first.state !== 'reserved') throw Error('Expected a reservation');
  expect(await service.submit(first.reservation)).toMatchObject({ state: 'admitted' });
  const sent = service.activity()[0]!;
  expect(sent).toMatchObject({ batch: request.batch, phase: 'submitted' });
  vi.advanceTimersByTime(1500);
  expect(await service.reserve(request)).toMatchObject({ reason: 'busy' });
  expect(service.activity()).toEqual([sent]);
  const denied = await service.reserve({ ...request, batch: 'page-2' });
  expect(denied).toMatchObject({ reason: 'busy' });
  const activity = service.activity();
  expect(activity[0]).toEqual(sent);
  expect(activity[1]).toMatchObject({
    batch: 'page-2', measuredAt: new Date().toISOString(), phase: 'paused_capacity', pressure: denied,
  });
  vi.advanceTimersByTime(30000);
  expect(service.activity()).toEqual([{ ...sent, phase: 'reconcile' }, activity[1]]);
  service.settle(first.reservation, 'committed');
  expect(service.activity()).toEqual([{ ...activity[1], lastCommitted: request.batch }]);
});

it('charges unsettled writes against a smaller shared capacity reported after the MinIO reading', async () => {
  let shrink = false;
  const { service } = fixture(snapshot => {
    for (const host of snapshot.host) host.availableBytes = 32 * GiB;
    const group = snapshot.volumes[0]!;
    group.totalBytes = 1024 * GiB;
    group.availableBytes = 24 * GiB;
    if (shrink) group.capacityVaries = true;
    else delete group.capacityVaries;
    group.uses.reverse(); // MinIO, WAL, then PostgreSQL on the same device.
    for (const use of group.uses) {
      const drop = shrink && use.role !== 'minio-data' ? 7 * GiB : 0;
      use.totalBytes = group.totalBytes - drop;
      use.availableBytes = group.availableBytes - drop;
    }
  });
  const owner = new InfrastructureRpcService(() => null);
  owner.setStorageAdmission(service);
  const first = page((await service.observe()).id);
  const previous = await service.reserve(first);
  if (previous.state !== 'reserved') throw Error('Expected a reservation');
  expect(await service.submit(previous.reservation)).toMatchObject({ state: 'admitted' });
  vi.advanceTimersByTime(31000);
  const write = vi.fn(async () => 'committed' as const);
  expect(await runStorageBatch(owner, first, write)).toEqual({ state: 'reconcile', batch: first.batch });
  const next = await service.reserve({ ...page((await service.observe()).id), job: 'another' });
  if (next.state !== 'reserved') throw Error('Expected a second reservation');
  shrink = true;
  expect(await service.submit(next.reservation)).toMatchObject({
    state: 'paused_capacity', reason: 'insufficient', requiredBytes: 4 * GiB,
    availableBytes: 17 * GiB - (Math.floor(1017 * GiB / 100) + 2 * GiB + 1) - 4 * GiB,
  });
  expect(write).not.toHaveBeenCalled();
  expect(service.status(scope).submitted).toBe(true);
});

it('does not write on refusal or expose a ticket in viewer activity', async () => {
  const { service, params, wrote } = fixture();
  params.room = 3 * GiB;
  const denied = await service.reserve(page((await service.observe()).id));
  expect(denied).toMatchObject({ reason: 'insufficient', availableBytes: 0 });
  expect(service.activity()).toMatchObject([{ phase: 'paused_capacity', pressure: denied }]);
  expect(wrote).not.toHaveBeenCalled();
  params.room = 12 * GiB;
  const decision = await service.reserve(page((await service.observe()).id));
  if (decision.state !== 'reserved') throw Error('Expected capacity');
  expect(service.activity()).toMatchObject([{ phase: 'reserved' }]);
  expect(JSON.stringify(service.activity())).not.toContain(decision.reservation.token);
  vi.advanceTimersByTime(30001);
  expect(service.activity()).toMatchObject([{ phase: 'reconcile' }]);
  service.settle(decision.reservation, 'rolled-back');
  expect(service.activity()).toEqual([]);
});

it('does not strand previous debt under a different device or owner', async () => {
  const { service, params } = fixture();
  await service.reserve(page((await service.observe()).id));
  params.owner = 'another';
  params.room = 128 * GiB;
  const other = { ...page((await service.observe()).id), job: 'other', expectedOwner: params.owner };
  expect(await service.reserve(other)).toMatchObject({ reason: 'changed', resource: 'unsettled inventory' });
});

it('distinguishes capacity shrinkage from net writes with a separate WAL quota', async () => {
  const { collect } = fixture();
  const prev = await collect();
  vi.advanceTimersByTime(1000);
  const next = await collect();
  const group = next.volumes[0]!;
  group.uses[0]!.availableBytes -= 6 * GiB;
  group.uses[0]!.totalBytes -= 5 * GiB;
  group.uses[1]!.availableBytes -= 16;
  group.uses[2]!.startedAt = '2026-06-01T12:00:00.000000001Z';
  expect(volumeChanges(prev.volumes, next.volumes)).toMatchObject([
    { comparable: true, usedDeltaBytes: GiB, capacityDeltaBytes: -5 * GiB, availableDeltaBytes: -6 * GiB },
    { comparable: true, usedDeltaBytes: 16, capacityDeltaBytes: 0 },
    { comparable: false },
  ]);
  expect(volumeChanges(prev.volumes, prev.volumes).every(v => !v.comparable)).toBe(true);
  expect(() => volumeChanges([...prev.volumes, ...prev.volumes], next.volumes)).toThrow(/Ambiguous/);
});

it.each(['shrink before reserve', 'shrink at handoff', 'missing VM at handoff'] as const)(
  'continues from the last committed page after %s through the storage RPC',
  async change => {
    let blocked = false;
    const { service } = fixture(snapshot => {
      if (!blocked) return;
      if (change === 'missing VM at handoff') {
        snapshot.host = snapshot.host.filter(h => h.role !== 'vm');
        snapshot.gaps.push('Unverified storage mount: vm');
        return;
      }
      // Only capacity changes. Used bytes, device, container IDs and start times stay put.
      const vm = snapshot.host.find(h => h.role === 'vm')!;
      vm.totalBytes -= 3 * GiB;
      vm.availableBytes -= 3 * GiB;
    });
    const owner = new InfrastructureRpcService(() => null);
    owner.setStorageAdmission(service);
    const write = vi.fn(async (_batch: string) => 'committed' as const);
    const first = page('not-used');
    expect(await runStorageBatch(owner, first, write)).toEqual({ state: 'committed', batch: first.batch });
    const checkpoint = await owner.storageStatus(scope);
    expect(checkpoint).toEqual({ revision: 1, submitted: false, lastCommitted: first.batch });
    vi.advanceTimersByTime(1);

    const second = { ...first, batch: 'page-2', revision: checkpoint.revision };
    if (change === 'shrink before reserve') blocked = true;
    else owner.setStackOperationGate(vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => {
      blocked = true;
    }));
    const result = await runStorageBatch(owner, second, write);
    const paused = await owner.storageStatus(scope);
    expect(paused).toMatchObject({ lastCommitted: first.batch, submitted: false });
    if (change === 'missing VM at handoff') {
      const reconcile = { state: 'reconcile', batch: second.batch };
      expect(result).toEqual(reconcile);
      expect(await runStorageBatch(owner, second, write)).toEqual(reconcile);
      if (!paused.outstanding) throw Error('Missing unsubmitted ticket');
      await owner.settleStorage({ ticket: paused.outstanding, outcome: 'cancel-unsubmitted' });
    } else {
      expect(result).toMatchObject({
        state: 'paused_capacity', reason: 'insufficient', resource: 'vm', requiredBytes: 4 * GiB,
      });
      expect(paused.outstanding).toBeUndefined();
      expect(await owner.storageActivity()).toMatchObject([{
        phase: 'paused_capacity', batch: second.batch, lastCommitted: first.batch, pressure: result,
      }]);
    }
    expect(await runStorageBatch(owner, first, write)).toEqual({ state: 'committed', batch: first.batch });
    expect(write.mock.calls.map(([batch]) => batch)).toEqual([first.batch]);

    blocked = false;
    vi.advanceTimersByTime(1);
    const cursor = await owner.storageStatus(scope);
    expect(cursor).toEqual({
      lastCommitted: first.batch, submitted: false, revision: change === 'shrink before reserve' ? 1 : 2,
    });
    const resume = { ...second, revision: cursor.revision };
    const committed = { state: 'committed', batch: second.batch };
    expect(await runStorageBatch(owner, resume, write)).toEqual(committed);
    expect(await runStorageBatch(owner, resume, write)).toEqual(committed);
    expect(await owner.storageStatus(scope)).toEqual({
      lastCommitted: second.batch, submitted: false, revision: cursor.revision + 1,
    });
    expect(await owner.storageActivity()).toEqual([]);
    expect(write.mock.calls.map(([batch]) => batch)).toEqual([first.batch, second.batch]);
  },
);

it.each([
  { first: 'vm', scratch: 9, limiting: 'scratch' },
  { first: 'scratch', scratch: 9, limiting: 'scratch' },
  { first: 'vm', scratch: 10, limiting: 'vm' },
  { first: 'scratch', scratch: 10, limiting: 'scratch' },
])('reports $limiting with $first first and $scratch GiB of scratch on the VM device', async ({ first, scratch, limiting }) => {
  const { service } = fixture(snapshot => {
    snapshot.host.find(h => h.role === 'vm')!.availableBytes = 10 * GiB;
    snapshot.host.find(h => h.role === 'scratch')!.availableBytes = scratch * GiB;
    if (first === 'scratch') snapshot.host.reverse();
  });
  const owner = new InfrastructureRpcService(() => null);
  owner.setStorageAdmission(service);
  const write = vi.fn(async () => 'committed' as const);
  expect(await runStorageBatch(owner, page('not-used'), write)).toEqual({
    state: 'paused_capacity', reason: 'insufficient', resource: limiting,
    availableBytes: (scratch - 8) * GiB, requiredBytes: 4 * GiB,
  });
  expect(write).not.toHaveBeenCalled();
});

it('requires a new destination check after changing storage policy between pages', async () => {
  const { service, params } = fixture();
  const owner = new InfrastructureRpcService(() => null);
  owner.setStorageAdmission(service);
  const write = vi.fn(async () => 'committed' as const);
  const first = page('not-used');
  expect(await runStorageBatch(owner, first, write)).toMatchObject({ state: 'committed' });
  vi.advanceTimersByTime(1);
  params.owner = 'one/other-roots';
  const next = { ...first, batch: 'page-2', revision: 1 };
  expect(await runStorageBatch(owner, next, write)).toEqual({
    state: 'paused_capacity', reason: 'changed', resource: 'owner',
  });
  expect(write).toHaveBeenCalledTimes(1);
  expect(await owner.storageStatus(scope)).toMatchObject({ revision: 1, lastCommitted: first.batch });
  const verified = { ...next, expectedOwner: (await owner.observeStorage()).owner };
  expect(await runStorageBatch(owner, verified, write)).toMatchObject({ state: 'committed' });
  expect(write).toHaveBeenCalledTimes(2);
});

it('reconciles uncertain effects without replaying the business transaction', async () => {
  const { service } = fixture();
  const owner = new InfrastructureRpcService(() => null);
  owner.setStorageAdmission(service);
  const write = vi.fn(async () => 'unknown' as const);
  const request = page('not-used');
  const unknown = { state: 'reconcile', batch: request.batch };
  expect(await runStorageBatch(owner, request, write)).toEqual(unknown);
  expect(await runStorageBatch(owner, request, write)).toEqual(unknown);
  const retained = (await owner.storageStatus(scope)).outstanding;
  if (!retained) throw Error('Expected an outstanding ticket');
  await owner.settleStorage({ ticket: retained, outcome: 'committed' });
  expect(await runStorageBatch(owner, request, write)).toEqual({ state: 'committed', batch: request.batch });
  expect(write).toHaveBeenCalledTimes(1);
});

it('reports a retained ticket immediately when the inventory changes at handoff', async () => {
  const { service, params } = fixture();
  const owner = new InfrastructureRpcService(() => null);
  owner.setStorageAdmission(service);
  const gate = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => {
    params.startedAt = '2026-06-01T11:59:59.000Z';
  });
  owner.setStackOperationGate(gate);
  const write = vi.fn(async () => 'committed' as const);
  const request = page('not-used');
  const reconcile = { state: 'reconcile', batch: request.batch };
  expect(await runStorageBatch(owner, request, write)).toEqual(reconcile);
  expect(await runStorageBatch(owner, request, write)).toEqual(reconcile);
  expect(gate).toHaveBeenCalledTimes(2);
  expect(write).not.toHaveBeenCalled();
  const status = await owner.storageStatus(scope);
  expect(status.submitted).toBe(false);
  if (!status.outstanding) throw Error('Missing reservation');
  expect(JSON.stringify(await owner.storageActivity())).not.toContain(status.outstanding.token);
  await owner.settleStorage({ ticket: status.outstanding, outcome: 'cancel-unsubmitted' });
  expect((await owner.storageStatus(scope)).outstanding).toBeUndefined();
});

it('never releases an admitted transaction on a stale cancellation', async () => {
  const { service } = fixture();
  const result = await service.reserve(page((await service.observe()).id));
  if (result.state !== 'reserved') throw Error('Missing reservation');
  await service.submit(result.reservation);
  vi.advanceTimersByTime(31000);
  expect(() => service.settle(result.reservation, 'cancel-unsubmitted')).toThrow(/changed/);
  expect(service.status(scope).submitted).toBe(true);
});

it('charges scratch to a potentially shared native filesystem', async () => {
  const { collect } = fixture();
  const sample = await collect();
  sample.host = sample.host.filter(h => h.role === 'scratch');
  const budgets = storageBudget(sample, { ...page(sample.id), scratchBytes: 2 * GiB });
  if (!(budgets instanceof Map)) throw Error('Missing resources');
  for (const budget of budgets.values()) {
    expect(budget.requiredBytes).toBe(5 * GiB);
    expect(budget.availableBytes).toBe(4 * GiB);
  }
});

it('retains the MinIO guard when a later PG reading on the same capacity is lower', async () => {
  const { collect } = fixture();
  const snapshot = await collect();
  for (const use of snapshot.volumes[0]!.uses) {
    use.totalBytes = 1024 * GiB;
    use.availableBytes = use.role === 'minio-data' ? 16 * GiB : 10 * GiB;
  }
  const plan = storageBudget(snapshot, page(snapshot.id));
  if (!(plan instanceof Map)) throw Error('Missing inventory');
  expect([...plan.values()][0]!.availableBytes).toBe(0);
});

describe('exclusive recovery of a submitted storage job', () => {
  const roots = 'e'.repeat(64);
  const grant = (epoch: number) => [randomUUID(), randomUUID(), epoch, roots].join('/');

  async function submitted(service: StorageAdmission, params: { owner: string }) {
    const owner = grant(16), successor = grant(17);
    params.owner = owner;
    const key = { ...scope, owner, revision: 0, id: 'page-1', version: 'c'.repeat(64) };
    const reserved = await service.reserve({ ...page((await service.observe()).id), expectedOwner: owner,
      observedSettlement: true, jobVersion: key.version });
    if (reserved.state !== 'reserved') throw Error('Missing reservation');
    const ticket = reserved.reservation;
    expect((await service.submit(ticket)).state).toBe('admitted');
    params.owner = successor;
    vi.advanceTimersByTime(Date.parse(ticket.expiresAt) - Date.now());
    const assignment = (sample: StorageSnapshot): StorageRecoveryPermit => ({
      key, successor, permitId: randomUUID(), snapshotId: sample.id, measuredAt: sample.measuredAt, expiresAt: sample.expiresAt,
      proofSha256: '1'.repeat(64), review: '2'.repeat(64), effectDigest: '3'.repeat(64), sessionDigest: '4'.repeat(64),
    });
    const proof = { ...key, outcome: 'committed' as const, successor, fenceDigest: '5'.repeat(64) };
    return { key, successor, ticket, assignment, proof };
  }

  it('binds one exact permit to the submitted version, fresh successor observation and recipient session', async () => {
    const { service, params, open, wrote } = fixture();
    const { key, ticket, assignment, proof } = await submitted(service, params);
    const boundary = assignment(await service.observe());
    vi.advanceTimersByTime(1);
    const acquire = (permit: StorageRecoveryPermit) => service.guardRecovery({ action: 'acquire', permit });
    expect(() => acquire(boundary)).toThrow();
    const original = params.startedAt;
    params.startedAt = new Date().toISOString();
    const moved = assignment(await service.observe());
    expect(() => acquire(moved)).toThrow();
    params.startedAt = original;
    const stale = assignment(await service.observe());
    const permit = assignment(await service.observe());
    expect(() => acquire(stale)).toThrow();
    for (const patch of [
      { permitId: 'invalid' }, { sessionDigest: '' }, { review: 'x'.repeat(64) }, { effectDigest: '' }, { proofSha256: '' },
      { measuredAt: boundary.measuredAt }, { expiresAt: boundary.expiresAt }, { successor: grant(18) },
      { key: { ...key, id: 'other' } }, { key: { ...key, version: 'a'.repeat(64) } }, { key: { ...key, revision: 1 } },
    ]) expect(() => acquire({ ...permit, ...patch })).toThrow();
    expect(wrote).toHaveBeenCalledTimes(2);
    expect(service.readRecovery(permit)).toBeUndefined();
    const permitDigest = storageRecoveryDigest(permit)!;
    expect(permitDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(() => service.settle(ticket, 'committed', permit.snapshotId, { ...proof, permitDigest })).toThrow();
    acquire(permit);
    const receipt = service.readRecovery(permit)!;
    expect(receipt).toEqual({ permit, digest: permitDigest, state: 'assigned' });
    expect(service.status(scope).recoveryPermitDigest).toBe(receipt.digest);
    for (const patch of [
      { permitId: randomUUID() }, { sessionDigest: 'd'.repeat(64) }, { successor: grant(18) }, { snapshotId: randomUUID() },
      { proofSha256: 'd'.repeat(64) }, { review: 'd'.repeat(64) }, { effectDigest: 'd'.repeat(64) },
      { key: { ...key, version: 'd'.repeat(64) } },
    ]) {
      const other = { ...permit, ...patch };
      expect(storageRecoveryDigest(other)).not.toBe(receipt.digest);
      expect(service.readRecovery(other)).toBeUndefined();
    }
    const recovery = { ...proof, permitDigest: receipt.digest };
    expect(() => service.settle(ticket, 'committed', permit.snapshotId, recovery)).toThrow();
    vi.advanceTimersByTime(1);
    const fresh = await service.observe();
    expect(() => service.settle(ticket, 'committed', fresh.id, proof)).toThrow();
    expect(() => service.settle(ticket, 'committed', fresh.id, { ...proof, permitDigest: 'f'.repeat(64) })).toThrow();
    expect(() => service.guardRecovery({ action: 'release', permit, recovery, snapshot: fresh.id })).toThrow();
    params.owner = grant(18);
    const changed = assignment(await service.observe());
    expect(() => acquire({ ...changed, successor: params.owner })).toThrow();
    expect(() => service.settle(ticket, 'committed', changed.snapshotId, { ...recovery, successor: params.owner })).toThrow();
    expect(open().status(scope).outstanding).toEqual(ticket);
    expect(wrote).toHaveBeenCalledTimes(3);
  });

  it('retains one assignment and the exact release through lost replies, SQLite reopen and a later reservation', async () => {
    const { params, collect } = fixture();
    const dir = mkdtempSync(join(tmpdir(), 'storage-recovery-'));
    const stores = new Set<DaemonStateStore>();
    const open = () => {
      const db = new DaemonStateStore(createNullLogger(), join(dir, 'node.db'));
      stores.add(db);
      return new StorageAdmission(db, collect, () => params.owner);
    };
    const close = async () => {
      for (const db of stores) await db.dispose();
      stores.clear();
    };
    try {
      const first = open(), peer = open();
      const { ticket, assignment, proof, successor } = await submitted(first, params);
      vi.advanceTimersByTime(1);
      const permit = assignment(await first.observe());
      const rival = { ...assignment(await peer.observe()), sessionDigest: 'f'.repeat(64) };
      first.guardRecovery({ action: 'acquire', permit });
      await close(); // The scheduler did not receive the assignment reply.
      const restored = open();
      const assigned = restored.readRecovery(permit)!;
      expect(assigned.state).toBe('assigned');
      expect(restored.readRecovery(rival)).toBeUndefined();
      expect(() => restored.assertDrained()).toThrow();
      vi.advanceTimersByTime(1);
      const other = open();
      const competing = { ...assignment(await other.observe()), sessionDigest: rival.sessionDigest };
      expect(() => other.guardRecovery({ action: 'acquire', permit: competing })).toThrow();
      const recovery = { ...proof, permitDigest: assigned.digest };
      restored.settle(ticket, 'committed', (await restored.observe()).id, recovery);
      await close(); // A lost settlement response is resolved by reading only.
      const settled = open();
      expect(settled.readRecovery(permit)).toEqual({ ...assigned, state: 'settled', recovery });
      expect(settled.status(scope)).toMatchObject({ revision: 1, recovered: recovery, recoveryPermitDigest: assigned.digest });
      expect(() => settled.assertDrained()).toThrow();
      vi.advanceTimersByTime(31_000);
      const next = async (service: StorageAdmission) => service.reserve({
        ...page((await service.observe()).id), expectedOwner: successor, revision: 1, batch: 'page-2',
      });
      expect(await next(settled)).toMatchObject({ state: 'paused_capacity', reason: 'busy' });
      const finish = { action: 'release' as const, permit, recovery, snapshot: (await settled.observe()).id };
      expect(() => settled.guardRecovery({ ...finish, recovery: { ...recovery, fenceDigest: 'b'.repeat(64) } })).toThrow();
      expect(() => settled.guardRecovery({ ...finish, permit: { ...permit, sessionDigest: rival.sessionDigest } })).toThrow();
      expect(() => settled.assertDrained()).toThrow();
      settled.guardRecovery(finish);
      await close(); // Resolve a lost release response after the acquisition observation has expired.
      const final = open();
      const released = { ...assigned, state: 'released', recovery };
      expect(final.readRecovery(permit)).toEqual(released);
      expect(final.status(scope).recoveryPermitDigest).toBeUndefined();
      final.assertDrained();
      vi.advanceTimersByTime(1);
      expect((await next(final)).state).toBe('reserved');
      expect(final.readRecovery(permit)).toEqual(released);
      expect(final.readRecovery(rival)).toBeUndefined();
    } finally {
      vi.useRealTimers();
      await close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gates both control-plane mutations, keeps readback passive and excludes private evidence from activity', async () => {
    const { service, params, wrote } = fixture();
    const { ticket, assignment, proof } = await submitted(service, params);
    const rpc = new InfrastructureRpcService(() => null);
    rpc.setStorageAdmission(service);
    const gate = vi.fn();
    rpc.setStackOperationGate(gate);
    vi.advanceTimersByTime(1);
    const permit = assignment(await rpc.observeStorage());
    const acquire = { action: 'acquire' as const, permit };
    const deny = () => { throw Error('fenced'); };
    gate.mockImplementationOnce(deny);
    await expect(rpc.guardStorageRecovery(acquire)).rejects.toThrow('fenced');
    expect(await rpc.readStorageRecovery(permit)).toBeUndefined();
    await rpc.guardStorageRecovery(acquire);
    const assigned = (await rpc.readStorageRecovery(permit))!;
    expect(assigned.state).toBe('assigned');
    expect(wrote).toHaveBeenCalledTimes(3);
    const activity = JSON.stringify(await rpc.storageActivity());
    for (const pin of [permit.permitId, permit.sessionDigest, permit.proofSha256, permit.review, permit.effectDigest, assigned.digest])
      expect(activity).not.toContain(pin);
    vi.advanceTimersByTime(1);
    const recovery = { ...proof, permitDigest: assigned.digest };
    await rpc.settleStorage({ ticket, outcome: 'committed', snapshot: (await rpc.observeStorage()).id, recovery });
    vi.advanceTimersByTime(1);
    const release = { action: 'release' as const, permit, recovery, snapshot: (await rpc.observeStorage()).id };
    gate.mockImplementationOnce(deny);
    await expect(rpc.guardStorageRecovery(release)).rejects.toThrow('fenced');
    expect((await rpc.readStorageRecovery(permit))?.state).toBe('settled');
    await rpc.guardStorageRecovery(release);
    expect((await rpc.readStorageRecovery(permit))?.state).toBe('released');
    expect(wrote).toHaveBeenCalledTimes(5);
    expect(gate).toHaveBeenCalledTimes(5);
    for (const args of gate.mock.calls) expect(args).toEqual([{ project: scope.project, stack: scope.stack }]);
  });
});

describe('storage decline guards', () => {
  it('publishes the same topology identity across observations, independent of usage and order', async () => {
    const { service, params } = fixture();
    const first = await service.observe();
    const expected = storageTopology(first);
    params.room -= GiB;
    vi.advanceTimersByTime(1);
    const next = await service.observe();
    next.host.reverse();
    next.volumes[0]!.uses.reverse();
    expect(next.id).not.toEqual(first.id);
    expect(storageTopology(next)).toBe(expected);
    expect(storageTopology({ ...next, owner: 'replacement' })).not.toBe(expected);
    const changed = structuredClone(next);
    changed.volumes[0]!.uses[0]!.mount = '/other';
    expect(storageTopology(changed)).not.toBe(expected);
    next.volumes[0]!.uses[0]!.startedAt = '2026-05-31T17:19:00.000000123Z';
    expect(storageTopology(next)).not.toBe(expected);
  });

  const key = { ...scope, id: 'page-1', revision: 0, owner: 'one', version: 'a'.repeat(64) };
  const receiptDigest = 'b'.repeat(64);
  const originalAttempt = randomUUID();
  const acquire = (snapshot: string, attemptId: string = originalAttempt) => ({ action: 'acquire' as const, key, snapshot, attemptId });
  const release = (snapshot: string, guardId: string, attemptId: string = originalAttempt) => ({
    action: 'release' as const, key, snapshot, attemptId, guardId, result: 'declined-unapproved' as const, receiptDigest,
  });

  it.each(['declined-unapproved', 'approval-won'] as const)(
    'recovers both lost replies across SQLite restarts and fences racing reservations (%s)', async result => {
      const dir = mkdtempSync(join(tmpdir(), 'storage-decline-'));
      const { collect } = fixture();
      const handles = new Set<DaemonStateStore>();
      const open = () => {
        const store = new DaemonStateStore(createNullLogger(), join(dir, 'node.db'));
        handles.add(store);
        return new StorageAdmission(store, collect, () => 'one');
      };
      async function close() {
        for (const store of handles) {
          await store.dispose();
          handles.delete(store);
        }
      }
      try {
        const left = open(), right = open();
        const sample = await left.observe();
        const pending = right.reserve({ ...page((await right.observe()).id), jobVersion: key.version, observedSettlement: true });
        left.guardDecline(acquire(sample.id));
        expect(await pending).toMatchObject({ state: 'paused_capacity', reason: 'busy' });
        const pin = right.status(scope).declineGuard;
        if (!pin) throw Error('Missing decline guard');
        expect(pin).toEqual({ id: key.id, owner: key.owner, revision: 0, attemptId: originalAttempt, guardId: expect.any(String),
          topology: storageTopology(sample), versionDigest: createHash('sha256').update(key.version).digest('hex') });
        expect(pin.guardId).not.toBe(originalAttempt);
        expect(right.activity()).toEqual([{ ...scope, batch: key.id, phase: 'reconcile', measuredAt: sample.measuredAt }]);
        await close();
        vi.advanceTimersByTime(31_000);
        const recovered = open(), peer = open();
        expect(recovered.status(scope)).toEqual({ revision: 0, submitted: false, declineGuard: pin });
        expect(() => recovered.assertDrained()).toThrow();
        const snapshot = (await recovered.observe()).id;
        expect(() => recovered.guardDecline(acquire(snapshot))).toThrow();
        const otherAttempt = randomUUID();
        expect(() => recovered.guardDecline(acquire(snapshot, otherAttempt))).toThrow();
        expect(() => recovered.guardDecline(release(snapshot, pin.guardId, otherAttempt))).toThrow();
        expect(recovered.status(scope).declineGuard).toEqual(pin);
        expect(() => recovered.guardDecline({ ...acquire(snapshot), key: { ...key, id: 'page-2' } })).toThrow();
        expect(() => recovered.declineReady({ outcome: 'declined-ready', key, snapshot, submitted: false,
          proof: 'c'.repeat(64) })).toThrow();
        expect(await peer.reserve({ ...page((await peer.observe()).id), batch: 'page-2' }))
          .toMatchObject({ state: 'paused_capacity', reason: 'busy' });
        const unrelated = await peer.reserve({ ...page((await peer.observe()).id), job: 'index' });
        if (unrelated.state !== 'reserved') throw Error('Unrelated job blocked');
        peer.settle(unrelated.reservation, 'cancel-unsubmitted');
        vi.advanceTimersByTime(1);
        const finish = { ...release((await recovered.observe()).id, pin.guardId), result };
        const late = peer.reserve(page((await peer.observe()).id));
        recovered.guardDecline(finish);
        expect(await late).toMatchObject({ state: 'paused_capacity', reason: 'changed' });
        await close();
        const restored = open();
        expect(restored.status(scope)).toEqual({ revision: 0, submitted: false, declineAfterMs: Date.now(),
          lastDeclineGuard: { ...pin, result, receiptDigest } });
        expect(restored.assertDrained()).toBeUndefined();
        vi.advanceTimersByTime(1);
        const fresh = (await restored.observe()).id;
        expect(() => restored.guardDecline(acquire(fresh))).toThrow();
        expect(() => restored.guardDecline(acquire(fresh, otherAttempt))).toThrow();
        expect(() => restored.guardDecline({ ...acquire(fresh), key: { ...key, id: 'page-2' } })).toThrow();
        expect(() => restored.guardDecline({ ...finish, snapshot: fresh })).toThrow();
        expect(restored.status(scope).lastDeclineGuard?.attemptId).toBe(originalAttempt);
        const next = await restored.reserve(page(fresh));
        expect(next).toMatchObject(result === 'approval-won' ? { state: 'reserved' } : { state: 'paused_capacity', reason: 'changed' });
      } finally {
        vi.useRealTimers();
        await close();
        rmSync(dir, { recursive: true });
      }
    });

  it('requires the original UUIDv4 on both operations and refuses reuse across retained scopes', async () => {
    const { service, wrote } = fixture();
    const start = acquire((await service.observe()).id);
    const invalid = ['', '0'.repeat(64), '00000000-0000-0000-0000-000000000000',
      'd830b620-ad72-4994-4a3a-f43296ed2020', 'D830B620-AD72-4994-8A3A-F43296ED2020'];
    const missingStart = { ...start };
    Reflect.deleteProperty(missingStart, 'attemptId');
    expect(() => service.guardDecline(missingStart)).toThrow();
    for (const attemptId of invalid) expect(() => service.guardDecline({ ...start, attemptId })).toThrow();
    expect(wrote).not.toHaveBeenCalled();
    service.guardDecline(start);
    const pin = service.status(scope).declineGuard!;
    vi.advanceTimersByTime(1);
    const finish = release((await service.observe()).id, pin.guardId);
    const missingFinish = { ...finish };
    Reflect.deleteProperty(missingFinish, 'attemptId');
    expect(() => service.guardDecline(missingFinish)).toThrow();
    for (const attemptId of [...invalid, pin.guardId]) expect(() => service.guardDecline({ ...finish, attemptId })).toThrow();
    const other = { ...acquire(finish.snapshot), key: { ...key, job: 'index' } };
    expect(() => service.guardDecline(other)).toThrow();
    expect(wrote).toHaveBeenCalledTimes(1);
    service.guardDecline(finish);
    vi.advanceTimersByTime(1);
    const retry = { ...other, snapshot: (await service.observe()).id };
    expect(() => service.guardDecline(retry)).toThrow();
    service.guardDecline({ ...retry, attemptId: randomUUID() });
    expect(wrote).toHaveBeenCalledTimes(3);
  });

  it('rejects a changed decision, timestamp or independent receipt on reopening', async () => {
    const { db, service, open, corrupt } = fixture();
    service.guardDecline(acquire((await service.observe()).id));
    const { guardId } = service.status(scope).declineGuard!;
    vi.advanceTimersByTime(1);
    service.guardDecline(release((await service.observe()).id, guardId));
    type Receipt = { released: number; pin: { result: string; receiptDigest: string } };
    const ledger = db.kvGetSync<{ lastGuards: Record<string, Receipt> }>('storage.batch.v1')!;
    const id = JSON.stringify([scope.project, scope.stack, scope.job]);
    const row = ledger.lastGuards[id]!;
    for (const changed of [
      { ...row, released: row.released + 1 },
      { ...row, pin: { ...row.pin, result: 'approval-won' } },
      { ...row, pin: { ...row.pin, receiptDigest: '0'.repeat(64) } },
    ]) {
      corrupt({ ...ledger, lastGuards: { [id]: changed } });
      expect(() => open().status(scope)).toThrow(/decline confirmation/);
    }
  });

  it.each(['active', 'completed'])('retains the %s fence without inventing a legacy attempt', async phase => {
    const { db, service, open, corrupt, wrote } = fixture();
    service.guardDecline(acquire((await service.observe()).id));
    const { guardId } = service.status(scope).declineGuard!;
    vi.advanceTimersByTime(1);
    if (phase === 'completed') service.guardDecline(release((await service.observe()).id, guardId));
    type Row = { pin: { attemptId?: string }; binding?: string };
    const ledger = db.kvGetSync<{ jobs: Record<string, { guard: Row }>; lastGuards: Record<string, Row> }>('storage.batch.v1')!;
    const id = JSON.stringify([scope.project, scope.stack, scope.job]);
    const row = phase === 'active' ? ledger.jobs[id]!.guard : ledger.lastGuards[id]!;
    // A different well-formed UUID or a partial pin must not turn into a fresh receipt.
    row.pin.attemptId = randomUUID();
    corrupt(ledger);
    expect(() => open().status(scope)).toThrow();
    delete row.pin.attemptId;
    corrupt(ledger);
    expect(() => open().status(scope)).toThrow();
    delete row.binding;
    corrupt(ledger);
    vi.advanceTimersByTime(1);
    const reopened = open(), snapshot = (await reopened.observe()).id;
    expect(() => reopened.guardDecline(release(snapshot, guardId))).toThrow();
    expect(() => reopened.guardDecline(acquire(snapshot, randomUUID()))).toThrow();
    expect(await reopened.reserve(page(snapshot))).toMatchObject({ state: 'paused_capacity',
      reason: phase === 'active' ? 'busy' : 'changed' });
    if (phase === 'active') {
      expect(() => reopened.status(scope)).toThrow(/no original attempt/);
      expect(() => reopened.assertDrained()).toThrow();
      expect(reopened.activity()).toMatchObject([{ phase: 'reconcile' }]);
    } else {
      expect(reopened.status(scope)).toEqual({ revision: 0, submitted: false });
      const legacy = reopened.status({ ...scope, declineId: key.id });
      expect(legacy.declineCheck).toMatchObject({ id: key.id, released: true });
      expect(legacy.lastDeclineGuard).toBeUndefined();
      expect(() => reopened.declineReady({ outcome: 'declined-ready', key: { ...key, version: 'f'.repeat(64) },
        snapshot, proof: 'c'.repeat(64), submitted: false })).toThrow();
      reopened.assertDrained();
    }
    expect(reopened.status({ ...scope, job: 'index' })).toEqual({ revision: 0, submitted: false });
    expect(wrote).toHaveBeenCalledTimes(phase === 'active' ? 1 : 2);
  });

  it('rejects misplaced release fields before an ordinary ready withdrawal consumes the revision', async () => {
    const { service, wrote } = fixture();
    const rpc = new InfrastructureRpcService(() => null);
    rpc.setStorageAdmission(service);
    const request = { outcome: 'declined-ready' as const, key, submitted: false, proof: 'c'.repeat(64),
      snapshot: (await rpc.observeStorage()).id };
    for (const fields of [
      { declineAfterMs: Date.now() }, { lastDeclineGuard: {} }, { declineId: key.id },
      { releases: {} }, { guardId: randomUUID() },
    ]) {
      const malformed = { ...request, ...fields };
      await expect(rpc.settleStorage(malformed)).rejects.toThrow(/withdrawal/);
    }
    expect(wrote).not.toHaveBeenCalled();
    await rpc.settleStorage(request);
    expect(wrote).toHaveBeenCalledTimes(1);
    expect(service.status(scope)).toMatchObject({ revision: 1, declined: key });
  });

  it.each(['declined-unapproved', 'approval-won'] as const)(
    'fences late ready withdrawals, then allows a fresh one only for a winning approval (%s)', async result => {
      const { service, open } = fixture();
      const peer = open();
      service.guardDecline(acquire((await service.observe()).id));
      const { guardId } = service.status(scope).declineGuard!;
      vi.advanceTimersByTime(1);
      const approvedKey = { ...key, version: 'f'.repeat(64) };
      const withdrawal = { outcome: 'declined-ready' as const, key: approvedKey, snapshot: (await peer.observe()).id,
        submitted: false, proof: 'c'.repeat(64) };
      service.guardDecline({ ...release((await service.observe()).id, guardId), result });
      expect(() => peer.declineReady(withdrawal)).toThrow();
      vi.advanceTimersByTime(1);
      const unbound = { ...withdrawal, snapshot: (await peer.observe()).id };
      const { lastDeclineGuard, declineAfterMs } = service.status(scope);
      if (!lastDeclineGuard || !declineAfterMs) throw Error('Missing release');
      const ack = { lastDeclineGuard, declineAfterMs };
      const fresh = { ...unbound, release: ack };
      expect(() => peer.declineReady(unbound)).toThrow();
      const ambiguous = { ...fresh, declineAfterMs: declineAfterMs - 1 };
      expect(() => peer.declineReady(ambiguous)).toThrow();
      for (const changed of [
        { ...ack, guardId },
        { ...ack, lastDeclineGuard: { ...lastDeclineGuard, declineAfterMs } },
        { ...ack, declineAfterMs: declineAfterMs - 1 },
        { ...ack, lastDeclineGuard: { ...lastDeclineGuard, attemptId: randomUUID() } },
        { ...ack, lastDeclineGuard: { ...lastDeclineGuard, receiptDigest: 'c'.repeat(64) } },
        { ...ack, lastDeclineGuard: { ...lastDeclineGuard, guardId: randomUUID() } },
      ]) expect(() => peer.declineReady({ ...fresh, release: changed })).toThrow();
      expect(() => peer.declineReady({ ...fresh, key })).toThrow();
      expect(service.status(scope)).toMatchObject({ revision: 0, lastDeclineGuard: { result, guardId } });
      if (result === 'approval-won') {
        const other = { ...key, id: 'page-2' };
        expect(() => peer.guardDecline({ ...acquire(fresh.snapshot, randomUUID()), key: other })).toThrow();
        peer.declineReady(fresh);
        expect(service.status(scope)).toMatchObject({ revision: 1, declined: approvedKey });
        // A new revision may rotate the scope's last guard without losing the older acknowledgement.
        vi.advanceTimersByTime(1);
        const second = { ...other, revision: 1 };
        const attempt = randomUUID();
        peer.guardDecline({ ...acquire((await peer.observe()).id, attempt), key: second });
        vi.advanceTimersByTime(1);
        const nextGuard = peer.status(scope).declineGuard!;
        peer.guardDecline({ ...release((await peer.observe()).id, nextGuard.guardId, attempt), key: second });
        expect(service.status(scope).lastDeclineGuard?.id).toBe(second.id);
        expect(open().status({ ...scope, declineId: key.id })).toMatchObject({ ...ack, declined: approvedKey,
          declineCheck: { id: key.id, released: true, sampledAfterMs: Date.now() } });
      } else {
        expect(() => peer.declineReady(fresh)).toThrow();
        expect(service.status(scope)).toMatchObject({ revision: 0, lastDeclineGuard: { result, guardId } });
      }
    });

  it('preserves a winning reservation through expiry and restores its settlement on release', async () => {
    const { service, open } = fixture();
    const peer = open();
    const held = await service.reserve(page((await service.observe()).id));
    if (held.state !== 'reserved') throw Error('Missing reservation');
    const demand = acquire((await peer.observe()).id);
    expect(() => peer.guardDecline(demand)).toThrow();
    expect(await service.submit(held.reservation)).toMatchObject({ state: 'admitted' });
    vi.advanceTimersByTime(31_000);
    const snapshot = (await peer.observe()).id;
    expect(() => peer.guardDecline(acquire(snapshot))).toThrow();
    expect(peer.status(scope)).toMatchObject({ submitted: true, outstanding: held.reservation });
    service.settle(held.reservation, 'committed');
    vi.advanceTimersByTime(1);
    const request = acquire((await peer.observe()).id);
    expect(() => peer.guardDecline({ ...request, key: { ...key, id: 'page-2' } })).toThrow();
    expect(() => peer.guardDecline({ ...request, key: { ...key, revision: 1 } })).toThrow();
    const next = { ...key, revision: 1, id: 'page-2' };
    peer.guardDecline({ ...request, key: next });
    vi.advanceTimersByTime(1);
    const close = { ...release((await service.observe()).id, service.status(scope).declineGuard!.guardId), key: next };
    service.guardDecline(close);
    service.settle(held.reservation, 'committed');
    expect(peer.status(scope)).toMatchObject({ revision: 1, submitted: false, lastCommitted: key.id,
      lastDeclineGuard: { guardId: close.guardId, id: next.id, revision: 1, result: close.result, receiptDigest } });
  });

  it('rejects stale evidence and altered decisions without mutating a newer pin at the same revision', async () => {
    let incomplete = true;
    const { service, wrote, params } = fixture(sample => { if (incomplete) sample.gaps.push('missing'); });
    const gap = acquire((await service.observe()).id);
    expect(() => service.guardDecline(gap)).toThrow();
    incomplete = false;
    const old = acquire((await service.observe()).id);
    const request = acquire((await service.observe()).id);
    expect(() => service.guardDecline(old)).toThrow();
    for (const change of [{ version: 'a' }, { owner: 'other' }, { revision: -1 }, { job: '' }, { id: '' }, { extra: true }]) {
      expect(() => service.guardDecline({ ...request, key: { ...key, ...change } })).toThrow();
    }
    expect(wrote).not.toHaveBeenCalled();
    service.guardDecline(request);
    const pin = service.status(scope).declineGuard!;
    const early = release((await service.observe()).id, pin.guardId);
    expect(() => service.guardDecline(early)).toThrow();
    vi.advanceTimersByTime(1);
    const obsolete = release((await service.observe()).id, pin.guardId);
    const close = release((await service.observe()).id, pin.guardId);
    expect(() => service.guardDecline(obsolete)).toThrow();
    for (const change of [{ version: 'f'.repeat(64) }, { owner: 'other' }, { revision: 1 }, { id: 'page-2' }, { job: 'other' }]) {
      expect(() => service.guardDecline({ ...close, key: { ...key, ...change } })).toThrow();
    }
    expect(() => service.guardDecline({ ...close, guardId: randomUUID() })).toThrow();
    expect(() => service.guardDecline({ ...close, receiptDigest: 'bad' })).toThrow();
    expect(() => service.guardDecline({ ...close, result: 'unknown' as typeof close.result })).toThrow();
    params.owner = 'other';
    expect(() => service.guardDecline(close)).toThrow();
    params.owner = key.owner;
    vi.advanceTimersByTime(31_000);
    expect(() => service.guardDecline(close)).toThrow();
    expect(wrote).toHaveBeenCalledTimes(1);
    const finished = { ...close, snapshot: (await service.observe()).id };
    service.guardDecline(finished);
    vi.advanceTimersByTime(1);
    const nextKey = { ...key, id: 'page-2' };
    const nextAttempt = randomUUID();
    service.guardDecline({ ...acquire((await service.observe()).id, nextAttempt), key: nextKey });
    vi.advanceTimersByTime(1);
    const snapshot = (await service.observe()).id;
    expect(() => service.guardDecline({ ...finished, snapshot })).toThrow();
    expect(() => service.guardDecline({ ...finished, snapshot, key: nextKey })).toThrow();
    const nextPin = service.status(scope).declineGuard!;
    expect(nextPin.guardId).not.toBe(pin.guardId);
    expect(nextPin.attemptId).toBe(nextAttempt);
    expect(service.status(scope).lastDeclineGuard?.attemptId).toBe(originalAttempt);
    expect(service.status(scope).lastDeclineGuard?.guardId).toBe(pin.guardId);
    expect(() => service.guardDecline({ ...release(snapshot, nextPin.guardId), key: nextKey })).toThrow();
    service.guardDecline({ ...release(snapshot, nextPin.guardId, nextAttempt), key: nextKey });
    expect(service.status(scope).lastDeclineGuard?.guardId).toBe(nextPin.guardId);
    expect(wrote).toHaveBeenCalledTimes(4);
  });

  it('allows only a fenced successor on the original topology and keeps the epoch floor across reopen', async () => {
    const { service, open, params } = fixture();
    const roots = 'e'.repeat(64), executor = randomUUID(), instance = randomUUID();
    const original = [instance, executor, 16, roots].join('/');
    const successor = [randomUUID(), executor, 17, roots].join('/');
    const intent = { ...key, owner: original };
    params.owner = original;
    service.guardDecline({ ...acquire((await service.observe()).id), key: intent });
    const pin = service.status(scope).declineGuard!;
    vi.advanceTimersByTime(1);
    const next = open();
    const close = async (authority: string) => {
      params.owner = authority;
      return { ...release((await next.observe()).id, pin.guardId), key: intent };
    };
    const recovery = { successor, fenceDigest: 'f'.repeat(64) };
    for (const authority of [
      [randomUUID(), executor, 16, roots].join('/'), [instance, executor, 17, roots].join('/'),
      [randomUUID(), executor, 17, 'd'.repeat(64)].join('/'), 'standalone',
    ]) {
      const input = await close(authority);
      expect(() => next.guardDecline({ ...input, recovery: { ...recovery, successor: authority } })).toThrow();
    }
    const startedAt = params.startedAt;
    params.startedAt = new Date().toISOString();
    const moved = await close(successor);
    expect(() => next.guardDecline({ ...moved, recovery })).toThrow();
    params.startedAt = startedAt;
    const finish = await close(successor);
    expect(() => next.guardDecline(finish)).toThrow();
    expect(() => next.guardDecline({ ...finish, recovery, attemptId: randomUUID() })).toThrow();
    expect(() => next.guardDecline({ ...finish, recovery: { ...recovery, fenceDigest: '' } })).toThrow();
    expect(next.status(scope).declineGuard).toEqual(pin);
    next.guardDecline({ ...finish, recovery });
    expect(next.status(scope).lastDeclineGuard).toEqual({ ...pin, result: finish.result, receiptDigest });
    vi.advanceTimersByTime(1);
    const restored = open();
    params.owner = original;
    const attempt = acquire((await restored.observe()).id);
    const other = { ...intent, id: 'page-2' };
    expect(() => restored.guardDecline({ ...attempt, key: other })).toThrow();
    expect(await restored.reserve({ ...page(attempt.snapshot), batch: other.id, expectedOwner: original }))
      .toMatchObject({ state: 'paused_capacity', reason: 'changed', resource: 'owner' });
    params.owner = successor;
    restored.guardDecline({ ...acquire((await restored.observe()).id, randomUUID()), key: { ...other, owner: successor } });
    expect(restored.status(scope).declineGuard?.owner).toBe(successor);
  });

  it('checks the stack gate before both RPC mutations and keeps proofs out of viewer activity', async () => {
    const { service } = fixture();
    const rpc = new InfrastructureRpcService(() => null);
    rpc.setStorageAdmission(service);
    const gate = vi.fn().mockImplementationOnce(() => { throw Error('fenced'); });
    rpc.setStackOperationGate(gate);
    const request = acquire((await rpc.observeStorage()).id);
    await expect(rpc.guardStorageDecline(request)).rejects.toThrow('fenced');
    expect(service.status(scope).declineGuard).toBeUndefined();
    await rpc.guardStorageDecline(request);
    const pin = service.status(scope).declineGuard!;
    expect(JSON.stringify(await rpc.storageActivity())).not.toContain(pin.guardId);
    expect(JSON.stringify(await rpc.storageActivity())).not.toContain(pin.attemptId);
    vi.advanceTimersByTime(1);
    const finish = release((await rpc.observeStorage()).id, pin.guardId);
    gate.mockImplementationOnce(() => { throw Error('fenced'); });
    await expect(rpc.guardStorageDecline(finish)).rejects.toThrow('fenced');
    expect(service.status(scope).declineGuard).toEqual(pin);
    await rpc.guardStorageDecline(finish);
    expect(await rpc.storageActivity()).toEqual([]);
    expect(gate).toHaveBeenCalledTimes(4);
    for (const args of gate.mock.calls) expect(args).toEqual([{ project: key.project, stack: key.stack }]);
  });
});

describe('storage admission observation waves', () => {
  it.each(['changed', 'insufficient'] as const)('remeasures once for concurrent reserve and submit after a viewer sampled the target (%s)', async reason => {
    const { service, params, collect } = fixture();
    params.room = 24 * GiB;
    const request = page((await service.observe()).id);
    const first = await service.reserve(request);
    if (first.state !== 'reserved') throw Error('Expected reservation');

    // The viewer sampled the target but is still waiting for another device.
    // Keep the clock frozen: requests in one millisecond must still be ordered.
    let resume!: () => void;
    const barrier = new Promise<void>(resolve => { resume = resolve; });
    const stale = await collect();
    collect.mockClear().mockImplementationOnce(async () => {
      await barrier;
      return stale;
    });
    const viewer = service.observe();
    expect(collect).toHaveBeenCalledTimes(1);
    if (reason === 'changed') params.startedAt = '2026-06-01T11:59:59.000Z';
    else params.room = 9 * GiB;
    const other = { ...request, job: 'other' };
    const decisions = Promise.all([service.submit(first.reservation), service.reserve(other)]);
    resume();
    expect(await viewer).toBe(stale);
    for (const result of await decisions) expect(result).toMatchObject({ state: 'paused_capacity', reason });
    expect(collect).toHaveBeenCalledTimes(2);
    expect(service.status(scope)).toMatchObject({ submitted: false, outstanding: first.reservation });
    expect(service.status(other).outstanding).toBeUndefined();
  });

  it('keeps failures with their own wave and does not submit when the new scan fails', async () => {
    const { service, collect } = fixture();
    const request = page((await service.observe()).id);
    collect.mockRejectedValueOnce(Error('viewer failed'));
    const viewer = service.observe();
    const pending = service.reserve(request);
    await expect(viewer).rejects.toThrow('viewer failed');
    const result = await pending;
    if (result.state !== 'reserved') throw Error('Expected a fresh reservation');
    collect.mockRejectedValueOnce(Error('handoff failed'));
    await expect(service.submit(result.reservation)).rejects.toThrow('handoff failed');
    expect(service.status(scope)).toMatchObject({ submitted: false, outstanding: result.reservation });
    expect(collect).toHaveBeenCalledTimes(4);
  });
});
