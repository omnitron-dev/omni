import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { runStorageBatch, storageTopology } from '../../src/shared/storage-batch.js';
import type { StorageBatch, StorageReservation, StorageSnapshot, StorageStatus } from '../../src/shared/dto/storage.js';

const scope = { project: 'sample', stack: 'local', job: 'index' };
const batch = 'first';
const request = {
  ...scope, batch, revision: 0, expectedOwner: 'worker', volumes: [], scratchBytes: 10,
  jobVersion: 'a'.repeat(64), withdrawalDigest: 'b'.repeat(64), observedSettlement: true, retainCommit: true,
} satisfies Omit<StorageBatch, 'snapshot'>;
const pending = { state: 'reconcile', batch };

function fixture() {
  const expiresAt = new Date(Date.now() + 30_000).toISOString();
  const sample: StorageSnapshot = {
    id: 'scan', owner: request.expectedOwner, measuredAt: new Date().toISOString(), expiresAt,
    writeVerified: false, gaps: [], host: [], volumes: [], readyDecline: true, commitReceipts: true,
  };
  const reservation: StorageReservation = {
    ...scope, observedSettlement: true, owner: sample.owner, batch, revision: 0, token: 'ticket', expiresAt,
  };
  const idle = { revision: 0, submitted: false };
  const states: StorageStatus[] = [idle, ...[false, true, true].map(submitted => ({
    revision: 0, submitted, outstanding: reservation, outstandingTopology: storageTopology(sample),
    outstandingVersionDigest: createHash('sha256').update(request.jobVersion).digest('hex'),
    withdrawalDigest: request.withdrawalDigest, outstandingRetainCommit: true as const,
  }))];
  const owner = {
    storageStatus: vi.fn(async () => states.shift()!),
    observeStorage: vi.fn(async () => ({ ...sample })),
    reserveStorage: vi.fn(async () => ({ state: 'reserved' as const, reservation })),
    submitStorage: vi.fn(async () => ({ state: 'admitted' as const, reservation })),
    settleStorage: vi.fn(async () => {}),
  };
  const effect = vi.fn(async () => 'committed' as const);
  return { owner, states, sample, effect, run: (input: Omit<StorageBatch, 'snapshot'> = request) =>
    runStorageBatch(owner, input, effect) };
}

it('requires a version, withdrawal commitment and an owner supporting retained receipts before reservation', async () => {
  const x = fixture();
  for (const field of ['jobVersion', 'withdrawalDigest', 'observedSettlement'] as const) {
    const input: Omit<StorageBatch, 'snapshot'> = { ...request };
    delete input[field];
    expect(await x.run(input)).toEqual(pending);
  }
  expect(await x.run({ ...request, withdrawalDigest: 'bad' })).toEqual(pending);
  expect(x.owner.storageStatus).not.toHaveBeenCalled();
  delete x.sample.commitReceipts;
  expect(await x.run()).toEqual(pending);
  expect(x.owner.reserveStorage).not.toHaveBeenCalled();
  expect(x.effect).not.toHaveBeenCalled();
});

it('does not substitute the latest business ID for a versioned settlement', async () => {
  const x = fixture();
  x.states[0] = { revision: 1, lastCommitted: batch, submitted: false };
  expect(await x.run()).toEqual(pending);
  expect(x.owner.observeStorage).not.toHaveBeenCalled();
});

it.each([1, 2, 3])('fails closed if receipt retention is missing at status check %i', async phase => {
  const x = fixture();
  delete x.states[phase]!.outstandingRetainCommit;
  if (phase === 3) await expect(x.run()).rejects.toThrow('Storage ticket changed');
  else expect(await x.run()).toEqual(pending);
  expect(x.owner.submitStorage).toHaveBeenCalledTimes(phase > 1 ? 1 : 0);
  expect(x.effect).toHaveBeenCalledTimes(phase === 3 ? 1 : 0);
  expect(x.owner.settleStorage).not.toHaveBeenCalled();
});

it('does not hand a submitted commit to an owner that lost retention support', async () => {
  const x = fixture();
  x.effect.mockImplementationOnce(async () => {
    delete x.sample.commitReceipts;
    return 'committed' as const;
  });
  await expect(x.run()).rejects.toThrow('Storage settlement changed');
  expect(x.effect).toHaveBeenCalledOnce();
  expect(x.owner.settleStorage).not.toHaveBeenCalled();
});
