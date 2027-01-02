import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { StorageAdmission } from '../../src/infrastructure/storage-admission.js';
import { InfrastructureRpcService } from '../../src/services/infrastructure.rpc-service.js';
import {
  bindStorageJob, openStorageJournal, type StorageApproval, type StorageDeclineGuard,
  type StorageJobReceipt, type StorageUnapprovedDecline,
} from '../../src/shared/storage-batch.js';

export const scope = { project: 'example', stack: 'test', job: 'index' };
export interface Attempt {
  directory: string;
  previous: string;
  secret: string;
  approval: StorageApproval;
  attemptId: string;
  phase: 'commit' | 'decline';
}
type Decision = StorageJobReceipt | { guard: StorageDeclineGuard; refusal: StorageUnapprovedDecline };
export interface Receiver {
  writer: string;
  writes: number;
  decision?: Decision;
}

export function ownerStore(directory: string, owner: string) {
  const ledger = new DaemonStateStore(createNullLogger(), join(directory, 'admission.db'));
  const receiver = new DaemonStateStore(createNullLogger(), join(directory, 'receiver.db'));
  const admission = new StorageAdmission(ledger, async () => {
    const measuredAt = new Date().toISOString();
    return { owner, id: randomUUID(), measuredAt, expiresAt: new Date(Date.now() + 30_000).toISOString(),
      gaps: [], writeVerified: false, volumes: [], host: [{ role: 'scratch', device: 'disk',
        totalBytes: 2 ** 40, availableBytes: 2 ** 36, observedAt: measuredAt }] };
  }, () => owner);
  const rpc = new InfrastructureRpcService(() => null);
  rpc.setStorageAdmission(admission);
  return { ledger, receiver, admission, rpc,
    async close() { await ledger.dispose(); await receiver.dispose(); } };
}

export function originalJournal({ directory, previous, secret }: Attempt) {
  return { file: join(directory, 'work.sqlite'), integrityKey: Buffer.from(secret, 'hex'),
    policy: { ...scope, expectedOwner: previous, maxScratchBytes: 1024, destinations: [] } };
}

async function runPreviousOwner(attempt: Attempt): Promise<never> {
  const { directory, previous, approval, attemptId, phase } = attempt;
  const { receiver, rpc } = ownerStore(directory, previous);
  const journal = originalJournal(attempt);
  // A separate, synthetic application store. Every effect and every change of
  // writer competes for the same durable SQLite transaction, even across PIDs.
  const commit = (decision: Decision) => receiver.kvUpdateSync<Receiver>('work', current => {
    if (current?.writer !== previous) throw Error('Previous writer excluded');
    return { writer: previous, writes: current.writes + 1, decision };
  });
  async function loseResponse(decision: Decision): Promise<never> {
    commit(decision);
    const resume = once(process, 'message');
    process.send!('committed');
    await resume;
    // The old process is still alive, with the very same open connection.
    // A delayed mutation must fail independently of the dispatch marker.
    assert.throws(() => commit(decision), /Previous writer excluded/);
    process.exit(81); // no result to the scheduler, no graceful close
  }
  const store = openStorageJournal({ ...journal, create: true, readReceipt: async () => undefined,
    execute: key => loseResponse({ ...key, outcome: 'committed' }) });
  if (phase === 'commit') {
    store.approve(approval);
    await bindStorageJob(rpc, journal.policy, store.journal).run(approval.id);
    throw Error('Expected process loss during dispatch');
  }
  const key = store.unapprovedKey(approval);
  await rpc.guardStorageDecline({ action: 'acquire', key, attemptId, snapshot: (await rpc.observeStorage()).id });
  const guard = (await rpc.storageStatus(scope)).declineGuard;
  const refusal = store.declineUnapproved(approval);
  assert(guard && refusal);
  return loseResponse({ guard, refusal });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [request] = await once(process, 'message');
  await runPreviousOwner(request);
}
