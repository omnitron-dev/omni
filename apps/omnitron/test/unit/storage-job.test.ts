import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { StorageAdmission, reservedHostBytes } from '../../src/infrastructure/storage-admission.js';
import { InfrastructureRpcService } from '../../src/services/infrastructure.rpc-service.js';
import type { StorageSnapshot, VolumeUse } from '../../src/shared/dto/storage.js';
import {
  bindStorageJob, openStorageJournal, type StorageJobEntry, type StorageJobJournal, type StorageJobKey,
  type StorageJobPolicy, type StorageJobReceipt,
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
  const admission = new StorageAdmission(db, async () => {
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
  return { rpc, model, journal, entry, records, claim, execute, reserve, submit, settle, bind, ...bind(),
    debt: () => reservedHostBytes(db, Date.now()), status: () => admission.status(scope) };
}

afterEach(() => { vi.useRealTimers(); });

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
