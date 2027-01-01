import { isDeepStrictEqual as same } from 'node:util';
import type { IOmnitronInfraService } from './dto/services.js';
import type { StorageBatch, StoragePressure, StorageReservation, StorageScope, StorageStatus, VolumeUse } from './dto/storage.js';

type Owner = Pick<IOmnitronInfraService, 'storageStatus' | 'observeStorage' | 'reserveStorage' | 'submitStorage' | 'settleStorage'>;
type Outcome = 'committed' | 'rolled-back';
export type StorageBatchResult = StoragePressure | { state: Outcome | 'reconcile'; batch: string };

/** A submitted lease can expire while its outcome is unknown. Check current
 * authority and the original ticket before attaching the proven outcome. */
async function settleSubmitted(owner: Owner, ticket: StorageReservation, outcome: Outcome) {
  if (!ticket.observedSettlement) return owner.settleStorage({ ticket, outcome });
  const { project, stack, job } = ticket;
  const status = await owner.storageStatus({ project, stack, job });
  if (status.submitted !== true || status.revision !== ticket.revision || !same(status.outstanding, ticket))
    throw Error('Storage ticket changed');
  const snapshot = await owner.observeStorage();
  const now = Date.now();
  if (snapshot.owner !== ticket.owner || !snapshot.id || snapshot.gaps.length || snapshot.writeVerified !== false ||
      !(Date.parse(snapshot.measuredAt) <= now && now < Date.parse(snapshot.expiresAt)))
    throw Error('Storage settlement changed');
  return owner.settleStorage({ ticket, outcome, snapshot: snapshot.id });
}

/** The trusted scheduler invokes this before each bounded page. Record the
 * unique batch ID and cursor with the business transaction. Never replay
 * a callback or acknowledge an uncertain effect on the application's behalf. */
export async function runStorageBatch(
  owner: Owner, request: Omit<StorageBatch, 'snapshot'>,
  write: (batch: string, expiresAt: string) => Promise<Outcome | 'unknown'>,
): Promise<StorageBatchResult> {
  const { project, stack, job, batch } = request;
  const status = await owner.storageStatus({ project, stack, job });
  if (status.outstanding) return { state: 'reconcile', batch: status.outstanding.batch };
  if (status.lastCommitted === batch) return { state: 'committed', batch };
  if (status.revision !== request.revision) return { state: 'paused_capacity', reason: 'changed', resource: job };
  const snapshot = await owner.observeStorage();
  const decision = await owner.reserveStorage({ ...request, snapshot: snapshot.id });
  if (decision.state === 'paused_capacity') return decision;
  if (decision.state !== 'reserved') throw Error('Expected a fresh storage reservation');
  const ticket = { ...decision.reservation };
  if (ticket.project !== project || ticket.stack !== stack || ticket.job !== job || ticket.batch !== batch ||
      ticket.revision !== request.revision || ticket.owner !== snapshot.owner ||
      ticket.owner !== request.expectedOwner || !ticket.token || !Number.isFinite(Date.parse(ticket.expiresAt)))
    throw Error('Unexpected storage reservation');
  if (request.observedSettlement && ticket.observedSettlement !== true) {
    // Earlier owners may ignore this field. Never hand them a write.
    await owner.settleStorage({ ticket, outcome: 'cancel-unsubmitted' });
    return { state: 'reconcile', batch };
  }
  const admission = await owner.submitStorage({ ...ticket });
  if (admission.state === 'paused_capacity') {
    // A changed owner, inventory or ticket cannot attest the previous
    // handoff. Keep the original debt until the scheduler reconciles it.
    if (admission.reason !== 'insufficient' && admission.reason !== 'expired')
      return { state: 'reconcile', batch: ticket.batch };
    await owner.settleStorage({ ticket, outcome: 'cancel-unsubmitted' });
    return admission;
  }
  if (admission.state !== 'admitted' || !same({ ...admission.reservation }, ticket))
    throw Error('Unexpected storage admission');
  if (!(Date.now() < Date.parse(ticket.expiresAt))) {
    await settleSubmitted(owner, ticket, 'rolled-back');
    return { state: 'paused_capacity', reason: 'expired', resource: job };
  }
  const outcome = await write(batch, ticket.expiresAt);
  if (outcome !== 'committed' && outcome !== 'rolled-back') return { state: 'reconcile', batch };
  await settleSubmitted(owner, ticket, outcome);
  return { state: outcome, batch };
}

type Destination = Omit<StorageBatch['volumes'][number], 'bytes'> & {
  containerId: string;
  startedAt: string;
  mount: string;
};

export interface StorageJobPolicy extends StorageScope {
  expectedOwner: string;
  destinations: readonly (Destination & { maxBytes: number })[];
  maxScratchBytes?: number;
}

/** Version also binds the principal, authorized input, cursor, destinations and peak estimates. */
export interface StorageJobKey extends StorageScope {
  owner: string;
  id: string;
  version: string;
  revision: number;
}
export interface StorageJobEntry {
  key: StorageJobKey;
  state: 'ready' | 'started';
  volumes: readonly (Destination & { bytes: number })[];
  scratchBytes?: number;
}
export interface StorageJobReceipt extends StorageJobKey { outcome: Outcome }

/** Private to the trusted scheduler. Each claim must be a durable, atomic
 * compare-and-set, including across workers and restarts. Never recycle IDs. */
export interface StorageJobJournal {
  resolve(id: string): Promise<StorageJobEntry | undefined>;
  /** Accept the immutable key once, ready -> started, only before expiry. */
  claim(key: Readonly<StorageJobKey>, expiresAt: string): Promise<boolean>;
  /** Recheck the deadline before the effect. Never retry an uncertain write. */
  execute(key: Readonly<StorageJobKey>, expiresAt: string): Promise<void>;
  /** Read authoritative application evidence, never infer it from a transport reply. */
  receipt(key: Readonly<StorageJobKey>): Promise<StorageJobReceipt | undefined>;
  /** Claim the exact terminal receipt once before sending the settlement. */
  claimSettlement(receipt: Readonly<StorageJobReceipt>): Promise<boolean>;
  confirmRollback(key: Readonly<StorageJobKey>): Promise<boolean>;
  rollbackConfirmation(id: string): Promise<StorageJobKey | undefined>;
}

const identifier = (value: string) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
const roleOf = (a: Destination, b: Pick<VolumeUse, 'service' | 'role'>) => a.service === b.service && a.role === b.role;
const matches = (a: Destination, b: Pick<VolumeUse, 'containerId' | 'startedAt' | 'mount'>) =>
  a.containerId === b.containerId && a.startedAt === b.startedAt && a.mount === b.mount;

function checkPolicy(policy: StorageJobPolicy) {
  const { project, stack, job, expectedOwner, destinations, maxScratchBytes } = policy;
  if (![project, stack, job].every(identifier) || typeof expectedOwner !== 'string' || !expectedOwner ||
      (maxScratchBytes !== undefined && !positive(maxScratchBytes)) || (!destinations.length && !maxScratchBytes) ||
      destinations.length > 32 || destinations.some(pin =>
        !identifier(pin.service) || !['postgres-data', 'postgres-wal', 'minio-data'].includes(pin.role) ||
        !/^[a-f0-9]{64}$/.test(pin.containerId) || !Number.isFinite(Date.parse(pin.startedAt)) ||
        !pin.mount.startsWith('/') || !positive(pin.maxBytes) || destinations.filter(d => roleOf(pin, d)).length !== 1 ||
        (pin.role !== 'minio-data' && !destinations.some(d => d.service === pin.service &&
          d.role === (pin.role === 'postgres-data' ? 'postgres-wal' : 'postgres-data'))))) {
    throw Error('Unverified storage job policy');
  }
}

function submitted(status: StorageStatus, key: StorageJobKey): status is StorageStatus & { outstanding: StorageReservation } {
  const ticket = status.outstanding;
  if (ticket?.observedSettlement !== true || status.submitted !== true || status.revision !== key.revision ||
      status.lastCommitted === key.id || !identifier(ticket.token)) return false;
  const { project, stack, job, owner, revision, id: batch } = key;
  const { expiresAt, token } = ticket;
  // Expiry prevents new work. An expired submitted lease still represents debt.
  return Number.isFinite(Date.parse(expiresAt)) &&
    same(ticket, { project, stack, job, owner, revision, batch, expiresAt, token, observedSettlement: true });
}

/** Bind a private, pre-authorized job. Neither operation accepts a caller's
 * callback, estimate, ticket, route or outcome. Reconciliation cannot dispatch. */
export function bindStorageJob(owner: Owner, policy: StorageJobPolicy, journal: StorageJobJournal) {
  const pinned = structuredClone(policy);
  checkPolicy(pinned);
  const { project, stack, job, expectedOwner, destinations } = pinned;
  const scope = Object.freeze({ project, stack, job });

  async function observe() {
    const snapshot = await owner.observeStorage();
    const now = Date.now();
    if (snapshot.owner !== expectedOwner || !snapshot.id || snapshot.gaps.length || snapshot.writeVerified !== false ||
        !(Date.parse(snapshot.measuredAt) <= now && now < Date.parse(snapshot.expiresAt))) {
      throw Error('Storage owner or observation unavailable');
    }
    const uses = snapshot.volumes.flatMap(v => v.uses);
    for (const pin of destinations) {
      const found = uses.filter(u => u.project === project && u.stack === stack && roleOf(pin, u));
      if (found.length !== 1 || !matches(pin, found[0]!)) throw Error('Storage destination changed');
    }
    return snapshot;
  }

  async function evidence(entry: StorageJobEntry) {
    const { key } = entry;
    const proof = structuredClone(await journal.receipt(key));
    if (!proof || (proof.outcome !== 'committed' && proof.outcome !== 'rolled-back') ||
        !same(proof, { ...key, outcome: proof.outcome }) ||
        !same(await journal.resolve(key.id), { ...entry, state: 'started' })) return undefined;
    return Object.freeze({ ...key, outcome: proof.outcome });
  }

  const client: Owner = {
    storageStatus: q => owner.storageStatus(q),
    observeStorage: observe,
    reserveStorage: q => owner.reserveStorage(q),
    submitStorage: ticket => owner.submitStorage(ticket),
    settleStorage: data => owner.settleStorage(data),
  };

  // Complete durable journal I/O before acquiring the final owner snapshot.
  // Another job's observation could otherwise supersede it during a slow claim.
  async function claimOutcome(entry: StorageJobEntry, proof: StorageJobReceipt) {
    return await journal.claimSettlement(proof) === true && same(await evidence(entry), proof);
  }

  async function completed(entry: StorageJobEntry, proof: StorageJobReceipt, current: StorageStatus) {
    const { key } = entry;
    if (current.revision !== key.revision + 1 || current.outstanding !== undefined || current.submitted !== false ||
        (current.lastCommitted !== undefined && !identifier(current.lastCommitted)) ||
        (current.lastCommitted === key.id) !== (proof.outcome === 'committed') ||
        (proof.outcome === 'rolled-back' && !same(await journal.rollbackConfirmation(key.id), key))) return false;
    await observe();
    return true;
  }

  async function handle(id: string, repair: boolean): Promise<StorageBatchResult> {
    if (!identifier(id)) throw Error('Expected one business ID');
    const pending = { state: 'reconcile', batch: id } as const;
    try {
      const entry = structuredClone(await journal.resolve(id));
      if (!entry) return pending;
      const key = Object.freeze(entry.key);
      const { revision, version } = key;
      if (!identifier(version) || !Number.isSafeInteger(revision) || revision < 0 || !Number.isSafeInteger(revision + 1) ||
          !same(key, { ...scope, owner: expectedOwner, id, version, revision }) ||
          entry.volumes.length !== destinations.length ||
          (pinned.maxScratchBytes === undefined ? entry.scratchBytes !== undefined :
            entry.scratchBytes === undefined || !positive(entry.scratchBytes) || entry.scratchBytes > pinned.maxScratchBytes)) return pending;
      const volumes = destinations.map(pin => {
        const volume = entry.volumes.find(v => roleOf(pin, v));
        if (!volume || !matches(pin, volume) || !positive(volume.bytes) || volume.bytes > pin.maxBytes)
          throw Error('Storage peak or destination changed');
        return { service: pin.service, role: pin.role, bytes: volume.bytes };
      });

      let proof: StorageJobReceipt | undefined;
      if (entry.state === 'started') {
        proof = await evidence(entry);
        if (!proof) return pending;
        const status = await owner.storageStatus(scope);
        if (!status.outstanding)
          return await completed(entry, proof, status) ? { state: proof.outcome, batch: id } : pending;
        if (!repair || !submitted(status, key)) return pending;
        // Check the binding before consuming the only settlement attempt on recovery.
        await observe();
        if (!await claimOutcome(entry, proof)) return pending;
        await settleSubmitted(client, status.outstanding, proof.outcome);
      } else {
        if (repair || entry.state !== 'ready') return pending;
        const result = await runStorageBatch(client, {
          ...scope, batch: id, revision, expectedOwner, volumes, observedSettlement: true,
          ...(entry.scratchBytes !== undefined && { scratchBytes: entry.scratchBytes }),
        }, async (batch, expiresAt) => {
          if (batch !== id || await journal.claim(key, expiresAt) !== true ||
              !same(await journal.resolve(id), { ...entry, state: 'started' }) || !(Date.now() < Date.parse(expiresAt))) return 'unknown';
          await journal.execute(key, expiresAt);
          proof = await evidence(entry);
          return proof && await claimOutcome(entry, proof) ? proof.outcome : 'unknown';
        });
        if (result.state === 'paused_capacity') return result;
        if (!proof || result.batch !== id || result.state !== proof.outcome) return pending;
      }
      if (proof.outcome === 'rolled-back' && (await journal.confirmRollback(key) !== true ||
          !same(await journal.rollbackConfirmation(id), key))) return pending;
      return { state: proof.outcome, batch: id };
    } catch {
      // No exception is evidence about an external effect. Keep tickets private.
      return pending;
    }
  }
  return { run: (id: string) => handle(id, false), reconcile: (id: string) => handle(id, true) };
}
