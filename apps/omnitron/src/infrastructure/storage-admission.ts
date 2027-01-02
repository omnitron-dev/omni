import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import type {
  StorageActivity, StorageBatch, StorageCommitReceipt, StorageDecision, StorageJobKey, StoragePressure, StorageRecovery, StorageReservation, StorageScope,
  StorageDeclineCompletion, StorageDeclineGuard, StorageDeclineGuardRequest, StorageDeclineRelease,
  StorageRecoveryGuardRequest, StorageRecoveryPermit, StorageRecoveryReceipt,
  StorageSettlement, StorageSnapshot, StorageStatus, StorageStatusRequest, StorageTicket,
} from '../shared/dto/storage.js';
import { storageGrant, storageRecoveryDigest, storageSuccessor, storageTopology as topology, storageUuid } from '../shared/storage-job-policy.js';
import { budgetFor, headroomDigest, insufficientSpace, storagePools, type Budget } from '../shared/storage-headroom.js';
import { observationLifetime } from './storage-observation.js';

interface Hold {
  request: StorageBatch;
  lease: StorageReservation;
  commitSlot?: string;
  debts: Record<string, number>;
  topology: string;
  observation?: string;
  measuredAt: string;
  submitted: boolean;
}
// A pre-attempt pin still fences the namespace. It can never prove that
// a particular scheduler acquired or released the guard.
type StoredGuard = Omit<StorageDeclineGuard, 'attemptId'> & { attemptId?: string };
interface RecoveryGuard {
  kind: 'recovery';
  permit: StorageRecoveryPermit;
  digest: string;
  acquired: number;
  topology: string;
  binding: string;
}
type ReleasedRecovery = RecoveryGuard & { recovery: StorageRecovery; released: number };
interface Job {
  revision: number;
  hold?: Hold;
  guard?: RecoveryGuard | { kind?: never; pin: StoredGuard; binding?: string; acquired: number; previous?: Job['settled'] };
  lastCommitted?: string;
  settled?: { token?: string; batch: string; outcome: StorageSettlement['outcome'];
    recovery?: StorageRecovery; lease?: StorageReservation; declined?: StorageStatus['declined']; release?: StoredRelease };
}
type GuardReceipt = StoredGuard & StorageDeclineCompletion;
type StoredRelease = { pin: GuardReceipt; binding?: string; released: number };
interface Ledger {
  jobs: Record<string, Job>;
  sampledAfter: number;
  minimumEpoch?: number;
  lastGuards?: Record<string, StoredRelease>;
  lastRecoveries?: Record<string, ReleasedRecovery>;
  commits?: { pending: string[]; acknowledged: Record<string, string> };
  commitBinding?: string;
}
type Store = Pick<DaemonStateStore, 'kvGetSync' | 'kvUpdateSync'>;
const key = 'storage.batch.v1';
const valid = (s: string) => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(s);
const digest = (s: string) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const bytes = (n: number) => Number.isSafeInteger(n) && n > 0;
function jobKey({ project, stack, job }: StorageScope) {
  if (![project, stack, job].every(valid)) throw Error('Invalid storage scope');
  return JSON.stringify([project, stack, job]);
}

// Slots are charged when reserving, so a full index never strands a writer
// after the business effect. Retain only commitments, never the supplied key.
const commitLimit = 256;
function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function commitDigest(k: StorageJobKey) {
  const { project, stack, job, owner, id, revision, version } = k;
  if (![project, stack, job, id].every(valid) || typeof owner !== 'string' || !owner || !digest(version) ||
      !Number.isSafeInteger(revision) || revision < 0 || !Number.isSafeInteger(revision + 1) ||
      !isDeepStrictEqual(k, { project, stack, job, owner, id, revision, version }))
    throw Error('Invalid storage commit key');
  return hash(['storage-commit/1', project, stack, job, owner, id, revision, version, 'committed', revision + 1]);
}

function retainedCommit(request: StorageBatch) {
  const { project, stack, job, batch, expectedOwner, revision, jobVersion, withdrawalDigest } = request;
  if (request.retainCommit !== true || request.observedSettlement !== true || !jobVersion ||
      !withdrawalDigest || !digest(withdrawalDigest)) throw Error('Invalid storage commit reservation');
  return commitDigest({ project, stack, job, id: batch, owner: expectedOwner, revision, version: jobVersion });
}

function commitSlots(ledger: Ledger) {
  return (ledger.commits?.pending.length ?? 0) +
    Object.values(ledger.jobs).filter(job => job.hold?.commitSlot).length;
}

function commitBinding(index: NonNullable<Ledger['commits']>) {
  return hash(['storage-commits/1', index.pending, Object.entries(index.acknowledged).sort()]);
}

function validateCommits(ledger: Ledger) {
  if (Object.hasOwn(ledger, 'commits') || Object.hasOwn(ledger, 'commitBinding')) {
    const index = ledger.commits;
    if (!index || !Array.isArray(index.pending) || index.pending.length > commitLimit) throw Error('Invalid storage commit index');
    const pending = new Set(index.pending);
    if (!index.pending.every(digest) || pending.size !== index.pending.length ||
        !index.acknowledged || typeof index.acknowledged !== 'object' || Array.isArray(index.acknowledged) ||
        Object.keys(index.acknowledged).length > 1024 ||
        Object.entries(index.acknowledged).some(([scope, value]) => !digest(scope) || !digest(value) || pending.has(value)) ||
        Object.keys(index).length !== 2 || ledger.commitBinding !== commitBinding(index))
      throw Error('Invalid storage commit index');
  }
  if (commitSlots(ledger) > commitLimit) throw Error('Invalid storage commit capacity');
}
function pause(reason: StoragePressure['reason'], resource: string): StoragePressure {
  return { state: 'paused_capacity', reason, resource };
}

function guardBinding(scope: string, pin: StoredGuard & Partial<StorageDeclineCompletion>, at: number) {
  return createHash('sha256').update(JSON.stringify(['storage-decline-v1', scope, pin.owner, pin.id, pin.revision,
    pin.versionDigest, pin.topology, pin.attemptId, pin.guardId, at, pin.result, pin.receiptDigest])).digest('hex');
}

function guardStatus(pin: StoredGuard): StorageDeclineGuard {
  const { owner, id, revision, versionDigest, attemptId, guardId } = pin;
  if (!attemptId) throw Error('Storage decline guard has no original attempt');
  return { owner, id, revision, versionDigest, topology: pin.topology, attemptId, guardId };
}

function releaseStatus({ pin, released }: StoredRelease): StorageDeclineRelease {
  return { lastDeclineGuard: { ...guardStatus(pin), result: pin.result, receiptDigest: pin.receiptDigest },
    declineAfterMs: released };
}

function declineCheck(ledger: Ledger, scope: string, id: string) {
  if (!valid(id)) throw Error('Invalid storage decline ID');
  const last = ledger.lastGuards?.[scope], settled = ledger.jobs[scope]?.settled;
  // A later guard may replace the scope's last receipt before the caller
  // reads its acknowledgement. Keep the exact proof with the last settlement.
  const saved = settled?.batch === id ? settled.release : undefined;
  if (saved && (!saved.pin.attemptId || saved.pin.id !== id || saved.pin.result !== 'approval-won' ||
      saved.pin.revision !== settled?.declined?.revision || saved.pin.owner !== settled?.declined?.owner ||
      !bytes(saved.released) || !digest(saved.pin.receiptDigest) ||
      !validGuard(scope, saved.pin, saved.binding, saved.released) ||
      (last?.pin.id === id && !isDeepStrictEqual(last, saved)))) throw Error('Invalid storage decline receipt');
  const release = saved ?? (last?.pin.id === id ? last : undefined);
  const sampledAfterMs = Math.max(ledger.sampledAfter, last?.released ?? 0, release?.released ?? 0);
  return { release, check: { id, released: release !== undefined, sampledAfterMs } };
}

function validGuard(scope: string, pin: StoredGuard, binding: string | undefined, at: number): boolean {
  if (!pin || !valid(pin.id) || !storageUuid(pin.guardId) || typeof pin.owner !== 'string' || !pin.owner ||
      !Number.isSafeInteger(pin.revision) || pin.revision < 0 || !digest(pin.versionDigest) || !digest(pin.topology)) return false;
  if (!Object.hasOwn(pin, 'attemptId')) return binding === undefined;
  return storageUuid(pin.attemptId) && pin.guardId !== pin.attemptId && binding === guardBinding(scope, pin, at);
}

function recoveryBinding(g: Pick<RecoveryGuard, 'digest' | 'topology' | 'acquired'>, proof?: StorageRecovery, released?: number) {
  return createHash('sha256').update(JSON.stringify(['recovery-guard/1', g.digest, g.topology, g.acquired,
    proof?.fenceDigest, released])).digest('hex');
}

function validRecovery(g: RecoveryGuard, value: StorageRecovery) {
  return digest(value?.fenceDigest) && isDeepStrictEqual(value, { ...g.permit.key, outcome: 'committed',
    successor: g.permit.successor, permitDigest: g.digest, fenceDigest: value.fenceDigest });
}

function validAssignment(scope: string, g: RecoveryGuard) {
  return g?.kind === 'recovery' && digest(g.digest) && g.digest === storageRecoveryDigest(g.permit) &&
    jobKey(g.permit.key) === scope && digest(g.topology) && bytes(g.acquired) &&
    g.acquired >= Date.parse(g.permit.measuredAt) && g.acquired < Date.parse(g.permit.expiresAt);
}

function matchesHold(hold: Hold, permit: StorageRecoveryPermit) {
  const { key: k } = permit;
  return hold.submitted && hold.request.observedSettlement && hold.request.jobVersion === k.version &&
    hold.request.expectedOwner === k.owner && hold.lease.owner === k.owner && hold.lease.batch === k.id &&
    hold.lease.revision === k.revision && Date.parse(permit.measuredAt) > Date.parse(hold.lease.expiresAt);
}

function readLedger(current: Ledger | null): Ledger {
  if (current === null) return { jobs: {}, sampledAfter: 0 };
  if (!current.jobs || typeof current.jobs !== 'object' || Array.isArray(current.jobs) ||
      !Number.isSafeInteger(current.sampledAfter) || current.sampledAfter < 0 ||
      (current.minimumEpoch !== undefined && !bytes(current.minimumEpoch)))
    throw Error('Invalid storage ledger');
  if (current.lastGuards !== undefined && (!current.lastGuards || typeof current.lastGuards !== 'object' ||
      Array.isArray(current.lastGuards) || Object.keys(current.lastGuards).length > 1024 ||
      Object.entries(current.lastGuards).some(([scope, { pin: g, binding, released }]) =>
        !bytes(released) || !validGuard(scope, g, binding, released) || !digest(g.receiptDigest) ||
        (g.result !== 'approval-won' && g.result !== 'declined-unapproved'))))
    throw Error('Invalid storage decline confirmation');
  if (current.lastRecoveries !== undefined && (!current.lastRecoveries || typeof current.lastRecoveries !== 'object' ||
      Array.isArray(current.lastRecoveries) || Object.keys(current.lastRecoveries).length > 1024 ||
      Object.entries(current.lastRecoveries).some(([scope, g]) =>
        !validAssignment(scope, g) || !validRecovery(g, g.recovery) || !bytes(g.released) || g.released <= g.acquired ||
        g.binding !== recoveryBinding(g, g.recovery, g.released) || (current.jobs[scope]?.revision ?? 0) <= g.permit.key.revision)))
    throw Error('Invalid storage recovery release');
  for (const [id, record] of Object.entries(current.jobs)) {
    const { hold, revision } = record;
    if (hold && (Object.hasOwn(hold, 'commitSlot') || Object.hasOwn(hold.request ?? {}, 'retainCommit')) &&
        (hold.lease.owner !== hold.request.expectedOwner ||
          hold.commitSlot !== hash([retainedCommit(hold.request), hold.request.withdrawalDigest, hold.lease.token])))
      throw Error('Invalid storage commit slot');
    // Older readers must reject an in-progress guard, even for an existing
    // job. Its previous settlement becomes visible again only after release.
    if (record.guard?.kind === 'recovery') {
      // Keep the real debt through settlement. Older readers reject this
      // guard before they can issue a competing claim or skip confirmation.
      const g = record.guard;
      const proof = hold ? undefined : record.settled?.recovery;
      if (!validAssignment(id, g) || g.binding !== recoveryBinding(g, proof) ||
          (hold ? !matchesHold(hold, g.permit) || hold.topology !== g.topology :
            !proof || !validRecovery(g, proof) || revision !== g.permit.key.revision + 1 ||
            record.lastCommitted !== g.permit.key.id || record.settled?.outcome !== 'committed'))
        throw Error('Invalid storage recovery guard');
    } else if (Object.hasOwn(record, 'guard')) {
      const g = record.guard;
      if (!g || !validGuard(id, g.pin, g.binding, g.acquired) || g.pin.revision !== revision || !bytes(g.acquired) ||
          Object.hasOwn(g.pin, 'result') || Object.hasOwn(g.pin, 'receiptDigest') ||
          Object.hasOwn(record, 'hold') || Object.hasOwn(record, 'settled') ||
          (revision > 0 && !g.previous)) throw Error('Invalid storage decline guard');
      continue;
    }
    // A new reservation retains the previous settlement. Only deletion of
    // the hold field can indicate that its debt has been released.
    if (!Number.isSafeInteger(revision) || revision < 0 || (!hold && (Object.hasOwn(record, 'hold') || !record.settled)) ||
      (hold && (!valid(hold.lease.token) || jobKey(hold.lease) !== id || jobKey(hold.request) !== id ||
        hold.request.batch !== hold.lease.batch || hold.request.revision !== revision || hold.lease.revision !== revision ||
        hold.request.observedSettlement !== hold.lease.observedSettlement ||
        (hold.request.jobVersion !== undefined && (!hold.request.observedSettlement || !digest(hold.request.jobVersion))) ||
        (hold.request.withdrawalDigest !== undefined && (!hold.request.jobVersion || !digest(hold.request.withdrawalDigest))) ||
        (hold.request.observedSettlement !== undefined && (hold.request.observedSettlement !== true ||
          !hold.observation || !valid(hold.observation) || !Number.isFinite(Date.parse(hold.measuredAt)))) ||
        !Number.isFinite(Date.parse(hold.lease.expiresAt)) || typeof hold.submitted !== 'boolean' ||
        !hold.topology || !Object.keys(hold.debts).length || !Object.values(hold.debts).every(bytes))))
      throw Error('Invalid storage ledger entry');
  }
  validateCommits(current);
  return current;
}

/** Each virtual reservation repeats its peak on both host devices. Count it
 * once, including expired tickets whose outcome has not been reconciled. */
export function reservedHostBytes(db: Pick<Store, 'kvGetSync'>, startedAt: number): number {
  const ledger = readLedger(db.kvGetSync<Ledger>(key, { strict: true }));
  if (!(startedAt > ledger.sampledAfter)) throw Error('Host observation predates settlement');
  let total = 0;
  for (const { hold } of Object.values(ledger.jobs)) {
    if (!hold) continue;
    let peak = 0;
    for (const [device, debt] of Object.entries(hold.debts)) {
      if (device.startsWith('host/')) peak = Math.max(peak, debt);
    }
    total += peak;
    if (!peak || !Number.isSafeInteger(total)) throw Error('Unconfirmed host reservation');
  }
  return total;
}

function heldBytes(ledger: Ledger, device: string, except?: Hold) {
  let total = 0;
  for (const { hold } of Object.values(ledger.jobs)) {
    if (hold && hold !== except) total += hold.debts[device] ?? 0;
  }
  if (!Number.isSafeInteger(total)) throw Error('Unconfirmed storage debt');
  return total;
}

// An equal sum is not evidence that the same obligations survived the scan.
// Keep identities and tickets inside the owner, never in a snapshot or response.
function holdBinding(ledger: Ledger) {
  const holds = Object.entries(ledger.jobs).filter(([, job]) => job.hold);
  return createHash('sha256').update(JSON.stringify(holds)).digest('hex');
}

function storagePlan(snapshot: StorageSnapshot, request: StorageBatch) {
  const pools = storagePools(snapshot);
  return { pools, plan: pools ? budgetFor(snapshot, request, pools) : pause('unknown', 'inventory') };
}

/** Sum the work, never the capacities. Keep the most restrictive reserve
 * even when the job writes to another service on the shared device. */
export function storageBudget(snapshot: StorageSnapshot, request: StorageBatch): Map<string, Budget> | StoragePressure {
  return storagePlan(snapshot, request).plan;
}

// Validate every hold, including the one submit will exclude from the sum.
// Otherwise a missing device looks free or a shortened request shrinks its own debt.
function unverifiedHolds(ledger: Ledger, sample: StorageSnapshot, signature: string,
  pools: ReturnType<typeof storagePools>): StoragePressure | undefined {
  for (const { hold } of Object.values(ledger.jobs)) {
    if (!hold) continue;
    if (hold.topology !== signature || hold.lease.owner !== sample.owner ||
        hold.request.expectedOwner !== sample.owner) return pause('changed', 'unsettled inventory');
    if (!pools) return pause('unknown', 'inventory');
    const plan = budgetFor(sample, hold.request, pools);
    if (!(plan instanceof Map) || plan.size !== Object.keys(hold.debts).length ||
        [...plan].some(([device, demand]) => hold.debts[device] !== demand.requiredBytes))
      return pause('unknown', 'ledger');
  }
  return undefined;
}

function fresh(snapshot: StorageSnapshot, now: number, settled: number): boolean {
  const measured = Date.parse(snapshot.measuredAt);
  return measured > settled && measured <= now && now - measured < observationLifetime && now < Date.parse(snapshot.expiresAt);
}

/**
 * One ledger per daemon database. A timeout prevents issuing more work, but
 * cannot confirm completion of an outstanding write. Only settle releases
 * its bytes, and the next observation must start after that acknowledgement.
 */
export class StorageAdmission {
  private current: Promise<StorageSnapshot> | undefined;
  private readonly denied = new Map<string, StorageActivity>();
  private readonly recent = new Map<string, StorageSnapshot>();
  private latest?: string;
  private observedHolds: string | undefined;

  constructor(
    private readonly db: Store,
    private readonly collect: () => Promise<StorageSnapshot>,
    private readonly owner: (scope?: StorageScope) => string,
  ) {}

  /** Call with new admissions fenced. Activity can hide a hold behind a
   * refusal, and expiry alone never proves that a writer has finished. */
  assertDrained(): void {
    let ledger: Ledger;
    try {
      ledger = readLedger(this.db.kvGetSync<Ledger>(key, { strict: true }));
    } catch {
      throw Error('Cannot verify storage reservations before owner handoff');
    }
    if (ledger.commits?.pending.length || Object.values(ledger.jobs).some(job => job.guard || Object.hasOwn(job, 'hold')))
      throw Error('Storage reservations must be settled before owner handoff');
  }

  async observe(): Promise<StorageSnapshot> {
    return this.scan(true);
  }

  private scan(pinHolds: boolean) {
    if (!this.current) {
      // Only explicit observations can back a passive projection. A failure
      // here must not change admission or prevent an ordinary inventory read.
      let binding: string | undefined;
      if (pinHolds) {
        try { binding = holdBinding(readLedger(this.db.kvGetSync<Ledger>(key, { strict: true }))); }
        catch { /* No verified baseline for headroom. */ }
      }
      this.current = this.collect().then(snapshot => {
        this.latest = snapshot.id;
        this.observedHolds = binding;
        this.recent.set(snapshot.id, structuredClone(snapshot));
        for (const [id, sample] of this.recent)
          if (this.recent.size > 16 || Date.parse(sample.expiresAt) <= Date.now()) this.recent.delete(id);
        return snapshot;
      }).finally(() => { this.current = undefined; });
    }
    return this.current;
  }

  private async freshObservation(): Promise<StorageSnapshot> {
    // A running scan may already have sampled our target. Wait for its slot,
    // never its result. Requests waiting together share the next scan, even
    // when they arrive in the same millisecond.
    try { await this.current; } catch { /* The earlier scan reports to its own callers. */ }
    return this.scan(false);
  }

  /** Never restarts inventory or advances an observation. Only debt totals
   * leave the ledger, in the order of this exact owner-retained sample. */
  private headroom(ledger: Ledger, scope: StorageScope, snapshot: string): StorageStatus['headroom'] {
    const sample = this.recent.get(snapshot);
    if (!sample || this.latest !== snapshot || this.owner(scope) !== sample.owner || this.observedHolds !== holdBinding(ledger) ||
        (storageGrant(sample.owner)?.epoch ?? 0) < (ledger.minimumEpoch ?? 0) ||
        !sample.host.length || sample.host.some(h => !['vm', 'backing', 'scratch'].includes(h.role)) ||
        sample.host.some(h => h.role === 'vm') !== sample.host.some(h => h.role === 'backing')) return undefined;
    const pools = storagePools(sample);
    if (!pools || unverifiedHolds(ledger, sample, topology(sample), pools)) return undefined;
    const debts = [...pools.keys()].map(device => heldBytes(ledger, device));
    const now = Date.now();
    if (!fresh(sample, now, Math.max(ledger.sampledAfter, ledger.lastGuards?.[jobKey(scope)]?.released ?? 0)) ||
        Date.parse(sample.expiresAt) - Date.parse(sample.measuredAt) > observationLifetime ||
        sample.host.some(h => Date.parse(h.observedAt) > now) ||
        sample.volumes.some(g => g.uses.some(u => Date.parse(u.observedAt) > now))) return undefined;
    const checkedAt = new Date(now).toISOString();
    return { snapshot, checkedAt, digest: headroomDigest(scope, sample, checkedAt, debts), heldBytes: debts };
  }

  // The settlement stays bound to the original owner. A successor may
  // confirm that historical fact, never take over an outstanding ticket here.
  private commitEpoch(ledger: Ledger, intent: StorageJobKey, successor?: string) {
    const record = ledger.jobs[jobKey(intent)];
    if (!record || record.revision <= intent.revision || !record.lastCommitted ||
        (record.revision === intent.revision + 1 && record.lastCommitted !== intent.id)) return undefined;
    const epoch = successor === undefined ? storageGrant(intent.owner)?.epoch ?? 0 : storageSuccessor(intent.owner, successor);
    if (epoch === undefined || epoch < (ledger.minimumEpoch ?? 0) || this.owner(intent) !== (successor ?? intent.owner))
      return undefined;
    return epoch;
  }

  status(scope: StorageStatusRequest): StorageStatus {
    const ledger = readLedger(this.db.kvGetSync<Ledger>(key, { strict: true }));
    const id = jobKey(scope);
    const headroom = scope.headroom === undefined ? undefined : this.headroom(ledger, scope, scope.headroom);
    // Older journals require a positive check before withdrawing a ready
    // row. Withhold it until the previous receiver explicitly releases.
    const query = scope.declineId === undefined || ledger.jobs[id]?.guard?.kind === 'recovery'
      ? undefined : declineCheck(ledger, id, scope.declineId);
    const job = ledger.jobs[id], last = query ? query.release : ledger.lastGuards?.[id];
    const { commitKey: intent, commitSuccessor: successor } = scope;
    const committed = intent && jobKey(intent) === id && ledger.commits?.pending.includes(commitDigest(intent)) &&
      this.commitEpoch(ledger, intent, successor) !== undefined;
    return {
      ...(committed && intent && { commitReceipt: { key: { ...intent }, outcome: 'committed' as const,
        settledRevision: intent.revision + 1, ...(successor !== undefined && { successor }) } }),
      ...(job?.hold?.commitSlot && { outstandingRetainCommit: true as const }),
      ...(headroom && { headroom }),
      ...(job?.guard?.kind === 'recovery' ? { recoveryPermitDigest: job.guard.digest, recoveryAcquiredMs: job.guard.acquired } :
        job?.guard && { declineGuard: guardStatus(job.guard.pin) }),
      ...(last?.pin.attemptId && releaseStatus(last)),
      ...(query && { declineCheck: query.check }),
      revision: job?.revision ?? 0, submitted: job?.hold?.submitted ?? false,
      ...(job?.lastCommitted && { lastCommitted: job.lastCommitted }),
      ...(job?.hold && { outstanding: job.hold.lease }),
      ...(job?.hold?.request.jobVersion && {
        outstandingVersionDigest: createHash('sha256').update(job.hold.request.jobVersion).digest('hex'),
        outstandingTopology: job.hold.topology,
      }),
      ...(!job?.hold && job?.settled?.recovery && { recovered: job.settled.recovery }),
      ...(job?.hold?.request.withdrawalDigest && { withdrawalDigest: job.hold.request.withdrawalDigest }),
      ...(!job?.hold && job?.settled?.declined && { declined: job.settled.declined }),
    };
  }

  /** Only after durable application confirmation. Repeating the last ACK
   * cannot remove a neighbour or authorize another settlement. */
  acknowledgeCommit(receipt: StorageCommitReceipt): void {
    const { key: intent, successor } = receipt;
    const proof = commitDigest(intent);
    const scope = hash(jobKey(intent));
    const invalid = () => Error('Storage commit confirmation changed');
    if (!isDeepStrictEqual(receipt, { key: intent, outcome: 'committed', settledRevision: intent.revision + 1,
      ...(successor !== undefined && { successor }) })) throw invalid();
    this.db.kvUpdateSync<Ledger>(key, current => {
      const ledger = readLedger(current), index = ledger.commits;
      const epoch = this.commitEpoch(ledger, intent, successor);
      if (!index || epoch === undefined) throw invalid();
      const acknowledgement = successor === undefined ? proof : hash(['storage-commit-ack/1', proof, successor]);
      const position = index.pending.indexOf(proof);
      if (position < 0) {
        if (index.acknowledged[scope] !== acknowledgement) throw invalid();
        return ledger;
      }
      index.pending.splice(position, 1);
      index.acknowledged[scope] = acknowledgement;
      if (successor !== undefined) ledger.minimumEpoch = epoch;
      ledger.commitBinding = commitBinding(index);
      return ledger;
    });
  }

  /** Passive lookup after a lost response. Never substitutes a newer session. */
  readRecovery(permit: StorageRecoveryPermit): StorageRecoveryReceipt | undefined {
    const permitDigest = storageRecoveryDigest(permit);
    if (!permitDigest) return undefined;
    const ledger = readLedger(this.db.kvGetSync<Ledger>(key, { strict: true }));
    const scope = jobKey(permit.key);
    const job = ledger.jobs[scope], g = job?.guard;
    if (job && g?.kind === 'recovery' && g.digest === permitDigest && isDeepStrictEqual(g.permit, permit)) {
      const result = { permit: g.permit, digest: permitDigest };
      return job.hold ? { ...result, state: 'assigned' } :
        { ...result, state: 'settled', recovery: job.settled!.recovery! };
    }
    const last = ledger.lastRecoveries?.[scope];
    if (last?.digest === permitDigest && isDeepStrictEqual(last.permit, permit))
      return { permit: last.permit, digest: permitDigest, state: 'released', recovery: last.recovery };
    return undefined;
  }

  /** Pin one receiver before it fences the predecessor. Expiring the
   * sample never gives another session permission to act. */
  guardRecovery(input: StorageRecoveryGuardRequest): void {
    const { action, permit } = input;
    const permitDigest = storageRecoveryDigest(permit);
    const invalid = () => Error('Storage recovery assignment changed');
    if (!permitDigest || !isDeepStrictEqual(input, action === 'acquire' ? { action, permit } :
        action === 'release' ? { action, permit, snapshot: input.snapshot, recovery: input.recovery } : null)) throw invalid();
    const scope = jobKey(permit.key);
    const epoch = storageSuccessor(permit.key.owner, permit.successor)!;
    this.db.kvUpdateSync<Ledger>(key, current => {
      const ledger = readLedger(current);
      const job = ledger.jobs[scope], now = Date.now();
      const sample = this.recent.get(action === 'acquire' ? permit.snapshotId : input.snapshot);
      if (!job || !sample || this.latest !== sample.id || sample.owner !== permit.successor ||
          this.owner(permit.key) !== permit.successor || epoch < (ledger.minimumEpoch ?? 0) ||
          sample.gaps.length || sample.writeVerified !== false || !fresh(sample, now, ledger.sampledAfter) ||
          Date.parse(sample.expiresAt) - Date.parse(sample.measuredAt) > observationLifetime) throw invalid();
      const signature = topology({ ...sample, owner: permit.key.owner });
      if (action === 'acquire') {
        const hold = job.hold;
        if (job.guard || !hold || !matchesHold(hold, permit) || sample.id === hold.observation ||
            permit.measuredAt !== sample.measuredAt || permit.expiresAt !== sample.expiresAt ||
            signature !== hold.topology || !(storageBudget(sample, hold.request) instanceof Map) ||
            Object.values(ledger.jobs).some(j => j.guard?.kind === 'recovery' && j.guard.permit.permitId === permit.permitId) ||
            Object.values(ledger.lastRecoveries ?? {}).some(g => g.permit.permitId === permit.permitId)) throw invalid();
        const pin = { digest: permitDigest, acquired: now, topology: signature };
        job.guard = { kind: 'recovery', permit, ...pin, binding: recoveryBinding(pin) };
        ledger.minimumEpoch = epoch;
      } else {
        const g = job.guard, { recovery } = input;
        if (g?.kind !== 'recovery' || g.digest !== permitDigest || !isDeepStrictEqual(g.permit, permit) ||
            g.topology !== signature || job.hold || !validRecovery(g, recovery) ||
            !isDeepStrictEqual(job.settled?.recovery, recovery) || !storagePools(sample)) throw invalid();
        (ledger.lastRecoveries ??= {})[scope] = { ...g, recovery, released: now, binding: recoveryBinding(g, recovery, now) };
        delete job.guard;
        ledger.sampledAfter = now;
      }
      return ledger;
    });
  }

  activity(): StorageActivity[] {
    const view = new Map(this.denied);
    const ledger = readLedger(this.db.kvGetSync<Ledger>(key, { strict: true }));
    const active: StorageActivity[] = [];
    for (const [id, { hold, lastCommitted, guard }] of Object.entries(ledger.jobs)) {
      if (guard) {
        const [project, stack, job] = JSON.parse(id) as [string, string, string];
        active.push({ project, stack, job, batch: guard.kind === 'recovery' ? guard.permit.key.id : guard.pin.id, phase: 'reconcile',
          measuredAt: new Date(guard.acquired).toISOString(), ...(lastCommitted && { lastCommitted }) });
        view.delete(id);
        continue;
      }
      const refusal = view.get(id);
      if (refusal && lastCommitted) view.set(id, { ...refusal, lastCommitted });
      if (!hold) continue;
      const { project, stack, job, batch, expiresAt } = hold.lease;
      const phase = Date.parse(expiresAt) <= Date.now() ? 'reconcile' : hold.submitted ? 'submitted' : 'reserved';
      // A retry cannot turn an outstanding write into a paused one. A different
      // batch keeps its own refusal, including the time of that measurement.
      if (refusal?.batch === batch) {
        if (phase === 'reserved' && refusal.pressure?.reason !== 'busy') continue;
        view.delete(id);
      }
      active.push({ project, stack, job, batch, measuredAt: hold.measuredAt, phase,
        ...(lastCommitted && { lastCommitted }) });
    }
    return [...active, ...view.values()];
  }

  private record(request: StorageBatch, result: StorageDecision, measuredAt: string): StorageDecision {
    const id = jobKey(request);
    this.denied.delete(id);
    if (result.state === 'paused_capacity') {
      if (this.denied.size >= 1024) this.denied.delete(this.denied.keys().next().value!);
      const { project, stack, job, batch } = request;
      this.denied.set(id, { project, stack, job, batch, phase: result.state, pressure: result, measuredAt });
    }
    return result;
  }

  async reserve(input: StorageBatch): Promise<StorageDecision> {
    const id = jobKey(input);
    if (input.retainCommit !== undefined) retainedCommit(input);
    if (!valid(input.batch) || !valid(input.snapshot) || !Number.isSafeInteger(input.revision) || input.revision < 0 ||
        (input.observedSettlement !== undefined && input.observedSettlement !== true) ||
        (input.jobVersion !== undefined && (!input.observedSettlement || !digest(input.jobVersion))) ||
        (input.withdrawalDigest !== undefined && (!input.jobVersion || !digest(input.withdrawalDigest))) ||
        !Array.isArray(input.volumes) || input.volumes.length > 32) throw Error('Invalid batch identity');
    const { project, stack, job, batch, snapshot, revision, scratchBytes, expectedOwner } = input;
    const request = { project, stack, job, batch, snapshot, revision, expectedOwner, ...(scratchBytes !== undefined && { scratchBytes }),
      ...(input.observedSettlement && { observedSettlement: true as const }),
      ...(input.retainCommit && { retainCommit: true as const }),
      ...(input.jobVersion && { jobVersion: input.jobVersion }),
      ...(input.withdrawalDigest && { withdrawalDigest: input.withdrawalDigest }),
      volumes: input.volumes.map(volume => ({ role: volume.role, service: volume.service, bytes: volume.bytes })) };
    const prior = this.recent.get(snapshot);
    if (!prior || !fresh(prior, Date.now(), 0))
      return this.record(request, pause('expired', 'snapshot'), prior?.measuredAt ?? new Date().toISOString());
    if (!expectedOwner || expectedOwner !== prior.owner)
      return this.record(request, pause('changed', 'owner'), prior.measuredAt);
    const next = await this.freshObservation();
    if (next.id === prior.id || topology(prior) !== topology(next))
      return this.record(request, pause('changed', 'inventory'), next.measuredAt);
    return this.admit(id, request, [prior, next]);
  }

  async submit(ticket: StorageTicket): Promise<StorageDecision> {
    const id = jobKey(ticket);
    const hold = readLedger(this.db.kvGetSync<Ledger>(key, { strict: true })).jobs[id]?.hold;
    if (!hold || hold.lease.token !== ticket.token || hold.lease.batch !== ticket.batch ||
        (hold.request.observedSettlement && !isDeepStrictEqual(hold.lease, ticket))) return pause('changed', 'ticket');
    return this.admit(id, hold.request, [await this.freshObservation()], hold);
  }

  private admit(id: string, request: StorageBatch, samples: StorageSnapshot[], expected?: Hold): StorageDecision {
    const next = samples.at(-1)!;
    const signature = topology(next);
    const { project, stack, job, batch, revision } = request;
    const plans = samples.map(s => storagePlan(s, request));
    let decision: StorageDecision = pause('unknown', 'ledger');
    // Abort the SQLite transaction on refusal. Rewriting a full ledger on
    // every poll would create WAL traffic precisely when space is scarce.
    const declined = new Error('Storage reservation declined');
    const deny = (why: StoragePressure): never => { decision = why; throw declined; };
    const update = (current: Ledger | null): Ledger => {
      if (request.expectedOwner !== next.owner || this.owner(request) !== next.owner) return deny(pause('changed', 'owner'));
      const ledger = readLedger(current);
      if ((storageGrant(next.owner)?.epoch ?? 0) < (ledger.minimumEpoch ?? 0)) return deny(pause('changed', 'owner'));
      const prior = ledger.jobs[id];
      if (prior?.guard) return deny(pause('busy', job));
      const closed = ledger.lastGuards?.[id];
      if (closed && ((closed.pin.result === 'declined-unapproved' && closed.pin.id === batch) ||
          samples.some(s => Date.parse(s.measuredAt) <= closed.released))) return deny(pause('changed', job));
      const hold = prior?.hold;
      const invalid = unverifiedHolds(ledger, next, signature, plans.at(-1)!.pools);
      if (invalid) return deny(invalid);
      const now = Date.now();
      if (samples.some(s => !fresh(s, now, ledger.sampledAfter))) return deny(pause('expired', 'snapshot'));
      if (expected) {
        // The new scan ran outside the transaction. Never dispatch a different
        // request or lease, even if it still has the same token and valid debts.
        if (!hold || hold.submitted || !isDeepStrictEqual(hold, expected))
          return deny(pause('changed', 'ticket'));
        if (Date.parse(hold.lease.expiresAt) <= now) return deny(pause('expired', 'ticket'));
      } else {
        if (hold) return deny(pause('busy', job));
        if (request.retainCommit && commitSlots(ledger) >= commitLimit) return deny(pause('busy', 'commit limit'));
        if ((prior?.revision ?? 0) !== revision || prior?.lastCommitted === batch || prior?.settled?.declined?.id === batch)
          return deny(pause('changed', job));
        if (!prior && Object.keys(ledger.jobs).length >= 1024) return deny(pause('busy', 'job limit'));
      }
      const debts: Record<string, number> = {};
      for (const { plan } of plans) {
        if (!(plan instanceof Map)) return deny(plan);
        for (const [device, budget] of plan) {
          const pressure = insufficientSpace(budget, heldBytes(ledger, device, hold));
          if (pressure) return deny(pressure);
          debts[device] = budget.requiredBytes;
        }
      }
      const lease = hold?.lease ?? { project, stack, job, batch, revision, token: randomUUID(),
        ...(request.observedSettlement && { observedSettlement: true as const }),
        owner: next.owner, expiresAt: next.expiresAt };
      ledger.jobs[id] = { ...prior, revision, hold: { lease, request, debts, topology: signature,
        ...(request.retainCommit && { commitSlot: hash([retainedCommit(request), request.withdrawalDigest, lease.token]) }),
        ...(request.observedSettlement && { observation: next.id }), measuredAt: next.measuredAt, submitted: !!expected } };
      decision = { state: expected ? 'admitted' : 'reserved', reservation: lease };
      return ledger;
    };
    try { this.db.kvUpdateSync<Ledger>(key, update); }
    catch (error) { if (error !== declined) throw error; }
    return this.record(request, decision, next.measuredAt);
  }

  /** The controller serializes handoff and admission with a trusted scheduler's
   * local refusal transaction. There is no ticket to submit or expire. */
  guardDecline(input: StorageDeclineGuardRequest): void {
    const { action, key: intent, snapshot, attemptId } = input;
    const scope = jobKey(intent);
    const { project, stack, job, owner, revision, version, id } = intent;
    const invalid = () => Error('Storage decline guard changed');
    if (!valid(snapshot) || !storageUuid(attemptId) || !valid(id) || !digest(version) || typeof owner !== 'string' || !owner ||
        !Number.isSafeInteger(revision) || revision < 0 ||
        !isDeepStrictEqual(intent, { project, stack, job, owner, revision, version, id })) throw invalid();
    const common = { action, key: intent, snapshot, attemptId };
    const recovery = action === 'release' ? input.recovery : undefined;
    const epoch = recovery && storageSuccessor(owner, recovery.successor);
    if (action === 'acquire') {
      if (!isDeepStrictEqual(input, common)) throw invalid();
    } else if (action === 'release') {
      const { guardId, result, receiptDigest } = input;
      if (!storageUuid(guardId) || guardId === attemptId || !digest(receiptDigest) ||
          (result !== 'approval-won' && result !== 'declined-unapproved') ||
          (recovery && (!epoch || !digest(recovery.fenceDigest))) ||
          !isDeepStrictEqual(input, { ...common, guardId, result, receiptDigest,
            ...(recovery && { recovery: { successor: recovery.successor, fenceDigest: recovery.fenceDigest } }) })) throw invalid();
    } else throw invalid();
    const versionDigest = createHash('sha256').update(version).digest('hex');
    const authority = recovery?.successor ?? owner;
    this.db.kvUpdateSync<Ledger>(key, current => {
      const ledger = readLedger(current);
      const record = ledger.jobs[scope], prior = ledger.lastGuards?.[scope];
      const sample = this.recent.get(snapshot);
      const now = Date.now();
      if (record?.guard?.kind === 'recovery' || !sample || sample.id !== this.latest || sample.owner !== authority || this.owner(intent) !== authority ||
          (storageGrant(authority)?.epoch ?? 0) < (ledger.minimumEpoch ?? 0) ||
          !fresh(sample, now, Math.max(ledger.sampledAfter, prior?.released ?? 0, record?.guard?.acquired ?? 0)) ||
          sample.gaps.length || sample.writeVerified !== false || record?.hold || (record?.revision ?? 0) !== revision ||
          record?.lastCommitted === id || record?.settled?.declined?.id === id) throw invalid();
      const identity = { owner, id, revision, versionDigest, topology: topology({ ...sample, owner }), attemptId };
      if (action === 'acquire') {
        const slots = new Set([...Object.keys(ledger.lastGuards ?? {}), ...Object.keys(ledger.jobs), scope]);
        if (record?.guard || slots.size > 1024 || prior?.pin.id === id ||
            (prior?.pin.result === 'approval-won' && prior.pin.revision === revision) ||
            Object.values(ledger.jobs).some(j => j.guard?.kind !== 'recovery' && j.guard?.pin.attemptId === attemptId) ||
            Object.values(ledger.lastGuards ?? {}).some(last => last.pin.attemptId === attemptId)) throw invalid();
        const pin = { ...identity, guardId: randomUUID() };
        if (pin.guardId === attemptId) throw invalid();
        ledger.jobs[scope] = { revision, ...(record?.lastCommitted && { lastCommitted: record.lastCommitted }),
          guard: { pin, binding: guardBinding(scope, pin, now), acquired: now,
            ...(record?.settled && { previous: record.settled }) } };
      } else {
        const { guardId, result, receiptDigest } = input;
        if (!record?.guard?.binding || !isDeepStrictEqual(record.guard.pin, { ...identity, guardId })) throw invalid();
        if (epoch) ledger.minimumEpoch = epoch;
        const pin = { ...record.guard.pin, result, receiptDigest };
        (ledger.lastGuards ??= {})[scope] = { pin, binding: guardBinding(scope, pin, now), released: now };
        if (record.guard.previous) {
          record.settled = record.guard.previous;
          delete record.guard;
        } else delete ledger.jobs[scope];
      }
      return ledger;
    });
  }

  /** A durable ready -> withdrawn CAS precludes claim, even for an accepted
   * submission. Consume the exact revision also when a late reserve is in flight. */
  declineReady(input: Extract<StorageSettlement, { outcome: 'declined-ready' }>): void {
    const { key: intent, ticket, snapshot, submitted, proof, release } = input;
    const scope = jobKey(intent);
    const { project, stack, job, owner, revision, version, id } = intent;
    if (!valid(id) || !digest(version) || !digest(proof) || typeof owner !== 'string' || !owner ||
        !Number.isSafeInteger(revision) || revision < 0 || !Number.isSafeInteger(revision + 1) ||
        !isDeepStrictEqual(intent, { project, stack, job, owner, id, revision, version }) ||
        !isDeepStrictEqual(input, { outcome: 'declined-ready', key: intent, proof, snapshot, submitted,
          ...(ticket && { ticket }), ...(release && { release }) }))
      throw Error('Invalid withdrawal');
    const withdrawalDigest = createHash('sha256').update(proof).digest('hex');
    this.db.kvUpdateSync<Ledger>(key, current => {
      const ledger = readLedger(current);
      const record = ledger.jobs[scope], hold = record?.hold;
      const sample = this.recent.get(snapshot);
      const { release: last, check } = declineCheck(ledger, scope, id);
      if (record?.guard || !sample || sample.id !== this.latest || sample.owner !== owner || this.owner(intent) !== owner ||
          (storageGrant(owner)?.epoch ?? 0) < (ledger.minimumEpoch ?? 0) ||
          !fresh(sample, Date.now(), check.sampledAfterMs) ||
          sample.gaps.length || sample.writeVerified !== false ||
          (!record && Object.keys(ledger.jobs).length >= 1024) || (record?.revision ?? 0) !== revision ||
          record?.lastCommitted === id || record?.settled?.declined?.id === id ||
          !isDeepStrictEqual(hold?.lease, ticket) || (hold?.submitted ?? false) !== submitted)
        throw Error('Storage withdrawal changed');
      // The trusted journal verifies the winning approval. The controller
      // can independently exclude the refusal key, even without a ticket.
      if (check.released !== (release !== undefined) ||
          (last && (!last.pin.attemptId || !isDeepStrictEqual(release, releaseStatus(last)) ||
            last.pin.result !== 'approval-won' || last.pin.owner !== owner ||
            last.pin.revision !== revision || last.pin.topology !== topology(sample) ||
            last.pin.versionDigest === createHash('sha256').update(version).digest('hex'))))
        throw Error('Storage withdrawal changed');
      if (hold && (hold.lease.owner !== owner || hold.lease.batch !== id || !hold.lease.observedSettlement ||
          hold.request.expectedOwner !== owner || hold.request.jobVersion !== version ||
          hold.request.withdrawalDigest !== withdrawalDigest || hold.observation === snapshot ||
          Date.parse(sample.measuredAt) < Date.parse(hold.measuredAt) || topology(sample) !== hold.topology ||
          !(storageBudget(sample, hold.request) instanceof Map))) throw Error('Storage withdrawal changed');
      ledger.jobs[scope] = { revision: revision + 1, ...(record?.lastCommitted && { lastCommitted: record.lastCommitted }),
        settled: { batch: id, outcome: 'declined-ready', declined: { ...intent, withdrawalDigest },
          ...(last && { release: last }) } };
      ledger.sampledAfter = Math.max(Date.now(), ledger.sampledAfter);
      return ledger;
    });
    if (this.denied.get(scope)?.batch === id) this.denied.delete(scope);
  }

  /** Caller first reconciles uncertain commits by batch ID. A repeated
   * acknowledgement cannot release a newer reservation. */
  settle(ticket: StorageTicket, outcome: 'committed' | 'rolled-back' | 'cancel-unsubmitted', snapshot?: string,
    recovery?: StorageRecovery): void {
    const id = jobKey(ticket);
    const { token, batch } = ticket;
    if (!valid(token) || !valid(batch) || !['committed', 'rolled-back', 'cancel-unsubmitted'].includes(outcome)) throw Error('Invalid result');
    let settled = false;
    this.db.kvUpdateSync<Ledger>(key, current => {
      this.owner();
      const ledger = readLedger(current);
      const job = ledger?.jobs[id];
      if (!ledger || !job) throw Error('Unknown storage ticket');
      if (ledger.minimumEpoch && (storageGrant(this.owner(ticket))?.epoch ?? 0) < ledger.minimumEpoch)
        throw Error('Storage owner fenced');
      if (job.settled?.token === token && job.settled.batch === batch && job.settled.outcome === outcome) {
        if (!isDeepStrictEqual(job.settled.recovery, recovery) || (recovery &&
            (!isDeepStrictEqual(job.settled.lease, ticket) || this.owner(ticket) !== recovery.successor)))
          throw Error('Storage recovery changed');
        return ledger;
      }
      if (job.hold?.lease.token !== token || job.hold.lease.batch !== batch ||
        (outcome === 'committed' && !job.hold.submitted) ||
        (outcome === 'cancel-unsubmitted' && job.hold.submitted)) throw Error('Storage ticket changed');
      const hold = job.hold;
      if (hold.request.observedSettlement && !isDeepStrictEqual(hold.lease, ticket)) throw Error('Storage ticket changed');
      const guard = job.guard;
      if (guard && (guard.kind !== 'recovery' || !recovery || !validRecovery(guard, recovery)))
        throw Error('Storage recovery assignment changed');
      let authority = hold.lease.owner;
      if (recovery !== undefined) {
        const { project, stack, job: name, revision } = hold.lease;
        const version = hold.request.jobVersion;
        const epoch = recovery && storageSuccessor(authority, recovery.successor);
        if (!epoch || !hold.submitted || !hold.request.observedSettlement || authority !== hold.request.expectedOwner ||
            !version || !digest(version) || outcome !== 'committed' || !digest(recovery.fenceDigest) ||
            !isDeepStrictEqual(recovery, { project, stack, job: name, owner: authority, id: batch, revision,
              version, outcome, successor: recovery.successor, fenceDigest: recovery.fenceDigest,
              ...(guard && { permitDigest: guard.digest }) }))
          throw Error('Storage recovery changed');
        authority = recovery.successor;
        // Persist the execution grant floor with the receipt. An old handle
        // racing a fresh reservation must lose even after the debt is gone.
        ledger.minimumEpoch = epoch;
      }
      if ((hold.request.observedSettlement && hold.submitted) || snapshot !== undefined) {
        // The original authorization can expire during reconciliation. Verify
        // identity and inventory again, without demanding room for a second write.
        const sample = snapshot && this.recent.get(snapshot);
        if (!sample || snapshot !== this.latest || snapshot === hold.observation ||
            sample.owner !== authority || this.owner(hold.request) !== sample.owner ||
            (recovery && Date.parse(sample.measuredAt) <= Date.parse(hold.lease.expiresAt)) ||
            (guard && (sample.id === guard.permit.snapshotId || Date.parse(sample.measuredAt) <= guard.acquired)) ||
            Date.parse(sample.measuredAt) < Date.parse(hold.measuredAt) ||
            !fresh(sample, Date.now(), ledger.sampledAfter) ||
            topology({ ...sample, owner: hold.lease.owner }) !== hold.topology ||
            !(storageBudget(sample, hold.request) instanceof Map)) throw Error('Storage settlement changed');
      }
      settled = job.hold.submitted;
      if (hold.commitSlot && outcome === 'committed' && !recovery) {
        const proof = retainedCommit(hold.request);
        const index: NonNullable<Ledger['commits']> = ledger.commits ??= { pending: [], acknowledged: {} };
        if (index.pending.includes(proof) || index.pending.length >= commitLimit) throw Error('Storage commit index changed');
        index.pending.push(proof);
        ledger.commitBinding = commitBinding(index);
      }
      delete job.hold;
      job.revision++;
      job.settled = { token, batch, outcome, ...(recovery && { recovery, lease: hold.lease }) };
      if (guard) guard.binding = recoveryBinding(guard, recovery);
      if (outcome === 'committed') job.lastCommitted = batch;
      ledger.sampledAfter = Math.max(Date.now(), ledger.sampledAfter);
      return ledger;
    });
    if (settled && this.denied.get(id)?.batch === batch) this.denied.delete(id);
  }
}
