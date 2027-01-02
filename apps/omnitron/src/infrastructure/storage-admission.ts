import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import type {
  StorageActivity, StorageBatch, StorageDecision, StoragePressure, StorageRecovery, StorageReservation, StorageScope,
  StorageDeclineCompletion, StorageDeclineGuard, StorageDeclineGuardRequest, StorageDeclineRelease,
  StorageSettlement, StorageSnapshot, StorageStatus, StorageStatusRequest, StorageTicket,
} from '../shared/dto/storage.js';
import { storageGrant, storageSuccessor, storageTopology as topology, storageUuid } from '../shared/storage-job-policy.js';
import { headroomDigest, storagePools } from '../shared/storage-headroom.js';
import { observationLifetime } from './storage-observation.js';

interface Budget { resource: string; requiredBytes: number; availableBytes: number }
interface Hold {
  request: StorageBatch;
  lease: StorageReservation;
  debts: Record<string, number>;
  topology: string;
  observation?: string;
  measuredAt: string;
  submitted: boolean;
}
// A pre-attempt pin still fences the namespace. It can never prove that
// a particular scheduler acquired or released the guard.
type StoredGuard = Omit<StorageDeclineGuard, 'attemptId'> & { attemptId?: string };
interface Job {
  revision: number;
  hold?: Hold;
  guard?: { pin: StoredGuard; binding?: string; acquired: number; previous?: Job['settled'] };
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
  for (const [id, record] of Object.entries(current.jobs)) {
    const { hold, revision } = record;
    // Older readers must reject an in-progress guard, even for an existing
    // job. Its previous settlement becomes visible again only after release.
    if (Object.hasOwn(record, 'guard')) {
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

/** Sum the work, never the capacities. Keep the most restrictive reserve
 * even when the job writes to another service on the shared device. */
export function storageBudget(snapshot: StorageSnapshot, request: StorageBatch): Map<string, Budget> | StoragePressure {
  const pools = storagePools(snapshot);
  return pools ? budgetFor(snapshot, request, pools) : pause('unknown', 'inventory');
}

function budgetFor(snapshot: StorageSnapshot, request: StorageBatch, pools: NonNullable<ReturnType<typeof storagePools>>) {
  const result = new Map<string, Budget>();
  if (!Array.isArray(request.volumes) || request.volumes.length > 32 ||
    (request.scratchBytes !== undefined && !bytes(request.scratchBytes)) ||
    (!request.volumes.length && !request.scratchBytes)) throw Error('Invalid storage batch');
  let growth = 0;
  const demands = new Map<StorageSnapshot['volumes'][number], number>();
  const seen = new Set<string>();
  for (const { role, service, bytes: count } of request.volumes) {
    const label = service + '/' + role;
    if (!bytes(count) || !valid(service) || !['minio-data', 'postgres-data', 'postgres-wal'].includes(role) ||
        seen.has(label)) throw Error('Invalid storage demand');
    if (role !== 'minio-data') {
      const peer = role === 'postgres-data' ? 'postgres-wal' : 'postgres-data';
      if (!request.volumes.some(v => v.service === service && v.role === peer))
        return pause('unknown', service + '/' + peer);
    }
    seen.add(label);
    const matches = snapshot.volumes.flatMap(group => group.uses.filter(u => u.project === request.project &&
      u.stack === request.stack && u.service === service && u.role === role).map(use => ({ group, use })));
    const entry = matches[0];
    if (matches.length !== 1 || !entry?.use.containerId || !entry.use.startedAt) return pause('unknown', label);
    const cost = role === 'minio-data' ? 2 * count : count;
    demands.set(entry.group, (demands.get(entry.group) ?? 0) + cost);
    growth += cost;
  }
  if (!Number.isSafeInteger(growth + (request.scratchBytes ?? 0))) throw Error('Storage demand exceeds safe integer range');
  const scratch = snapshot.host.find(h => h.role === 'scratch');
  const vm = snapshot.host.find(h => h.role === 'vm');
  const backing = snapshot.host.find(h => h.role === 'backing');
  if (request.scratchBytes && !scratch) return pause('unknown', 'scratch');
  if (!!vm !== !!backing) return pause('unknown', 'backing');
  // Different st_dev values do not prove separate capacity (APFS siblings,
  // sparse images). Charge the combined peak once against each possible pool.
  const scratchBytes = request.scratchBytes ?? 0;
  const peak = growth + scratchBytes;
  for (const [id, pool] of pools) {
    // A write to another guest device can shrink the capacity exposed to MinIO.
    const requiredBytes = 'volume' in pool && !pool.combinedPeak
      ? (demands.get(pool.volume) ?? 0) + scratchBytes : peak;
    if (!requiredBytes) continue;
    result.set(id, { resource: pool.resource, requiredBytes, availableBytes: Math.max(0, pool.marginBytes) });
  }
  return result;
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
    if (Object.values(ledger.jobs).some(job => job.guard || Object.hasOwn(job, 'hold')))
      throw Error('Storage reservations must be settled before owner handoff');
  }

  async observe(): Promise<StorageSnapshot> {
    if (!this.current) this.current = this.collect().then(snapshot => {
      this.latest = snapshot.id;
      this.recent.set(snapshot.id, structuredClone(snapshot));
      for (const [id, sample] of this.recent)
        if (this.recent.size > 16 || Date.parse(sample.expiresAt) <= Date.now()) this.recent.delete(id);
      return snapshot;
    }).finally(() => { this.current = undefined; });
    return this.current;
  }

  private async freshObservation(): Promise<StorageSnapshot> {
    // A running scan may already have sampled our target. Wait for its slot,
    // never its result. Requests waiting together share the next scan, even
    // when they arrive in the same millisecond.
    try { await this.current; } catch { /* The earlier scan reports to its own callers. */ }
    return this.observe();
  }

  /** Never restarts inventory or advances an observation. Only debt totals
   * leave the ledger, in the order of this exact owner-retained sample. */
  private headroom(ledger: Ledger, scope: StorageScope, snapshot: string): StorageStatus['headroom'] {
    const sample = this.recent.get(snapshot);
    if (!sample || this.latest !== snapshot || this.owner(scope) !== sample.owner ||
        (storageGrant(sample.owner)?.epoch ?? 0) < (ledger.minimumEpoch ?? 0) ||
        !sample.host.length || sample.host.some(h => !['vm', 'backing', 'scratch'].includes(h.role)) ||
        sample.host.some(h => h.role === 'vm') !== sample.host.some(h => h.role === 'backing')) return undefined;
    const pools = storagePools(sample);
    if (!pools) return undefined;
    const signature = topology(sample);
    for (const { hold } of Object.values(ledger.jobs)) {
      if (!hold) continue;
      if (hold.topology !== signature || hold.lease.owner !== sample.owner ||
          hold.request.expectedOwner !== sample.owner) return undefined;
      // Never interpret a missing device in an old or damaged debt map as zero.
      const plan = budgetFor(sample, hold.request, pools);
      if (!(plan instanceof Map) || plan.size !== Object.keys(hold.debts).length ||
          [...plan].some(([device, demand]) => hold.debts[device] !== demand.requiredBytes)) return undefined;
    }
    const debts = [...pools.keys()].map(device => heldBytes(ledger, device));
    const now = Date.now();
    if (!fresh(sample, now, Math.max(ledger.sampledAfter, ledger.lastGuards?.[jobKey(scope)]?.released ?? 0)) ||
        Date.parse(sample.expiresAt) - Date.parse(sample.measuredAt) > observationLifetime ||
        sample.host.some(h => Date.parse(h.observedAt) > now) ||
        sample.volumes.some(g => g.uses.some(u => Date.parse(u.observedAt) > now))) return undefined;
    const checkedAt = new Date(now).toISOString();
    return { snapshot, checkedAt, digest: headroomDigest(scope, sample, checkedAt, debts), heldBytes: debts };
  }

  status(scope: StorageStatusRequest): StorageStatus {
    const ledger = readLedger(this.db.kvGetSync<Ledger>(key, { strict: true }));
    const id = jobKey(scope);
    const headroom = scope.headroom === undefined ? undefined : this.headroom(ledger, scope, scope.headroom);
    const query = scope.declineId === undefined ? undefined : declineCheck(ledger, id, scope.declineId);
    const job = ledger.jobs[id], last = query ? query.release : ledger.lastGuards?.[id];
    return {
      ...(headroom && { headroom }),
      ...(job?.guard && { declineGuard: guardStatus(job.guard.pin) }),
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

  activity(): StorageActivity[] {
    const view = new Map(this.denied);
    const ledger = readLedger(this.db.kvGetSync<Ledger>(key, { strict: true }));
    const active: StorageActivity[] = [];
    for (const [id, { hold, lastCommitted, guard }] of Object.entries(ledger.jobs)) {
      if (guard) {
        const [project, stack, job] = JSON.parse(id) as [string, string, string];
        active.push({ project, stack, job, batch: guard.pin.id, phase: 'reconcile',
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
    if (!valid(input.batch) || !valid(input.snapshot) || !Number.isSafeInteger(input.revision) || input.revision < 0 ||
        (input.observedSettlement !== undefined && input.observedSettlement !== true) ||
        (input.jobVersion !== undefined && (!input.observedSettlement || !digest(input.jobVersion))) ||
        (input.withdrawalDigest !== undefined && (!input.jobVersion || !digest(input.withdrawalDigest))) ||
        !Array.isArray(input.volumes) || input.volumes.length > 32) throw Error('Invalid batch identity');
    const { project, stack, job, batch, snapshot, revision, scratchBytes, expectedOwner } = input;
    const request = { project, stack, job, batch, snapshot, revision, expectedOwner, ...(scratchBytes !== undefined && { scratchBytes }),
      ...(input.observedSettlement && { observedSettlement: true as const }),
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
    return this.admit(id, hold.request, [await this.freshObservation()], ticket.token);
  }

  private admit(id: string, request: StorageBatch, samples: StorageSnapshot[], token?: string): StorageDecision {
    const next = samples.at(-1)!;
    const signature = topology(next);
    const { project, stack, job, batch, revision } = request;
    const plans = samples.map(s => storageBudget(s, request));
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
      const now = Date.now();
      if (Object.values(ledger.jobs).some(j => j.hold && j.hold.topology !== signature))
        return deny(pause('changed', 'unsettled inventory'));
      if (samples.some(s => !fresh(s, now, ledger.sampledAfter))) return deny(pause('expired', 'snapshot'));
      if (token) {
        if (!hold || hold.lease.token !== token || hold.submitted || hold.topology !== signature)
          return deny(pause('changed', 'ticket'));
        if (Date.parse(hold.lease.expiresAt) <= now) return deny(pause('expired', 'ticket'));
      } else {
        if (hold) return deny(pause('busy', job));
        if ((prior?.revision ?? 0) !== revision || prior?.lastCommitted === batch || prior?.settled?.declined?.id === batch)
          return deny(pause('changed', job));
        if (!prior && Object.keys(ledger.jobs).length >= 1024) return deny(pause('busy', 'job limit'));
      }
      const debts: Record<string, number> = {};
      for (const plan of plans) {
        if (!(plan instanceof Map)) return deny(plan);
        for (const [device, budget] of plan) {
          const availableBytes = Math.max(0, budget.availableBytes - heldBytes(ledger, device, hold));
          const { requiredBytes, resource } = budget;
          if (availableBytes < requiredBytes)
            return deny({ ...pause('insufficient', resource), availableBytes, requiredBytes });
          debts[device] = requiredBytes;
        }
      }
      const lease = hold?.lease ?? { project, stack, job, batch, revision, token: randomUUID(),
        ...(request.observedSettlement && { observedSettlement: true as const }),
        owner: next.owner, expiresAt: next.expiresAt };
      ledger.jobs[id] = { ...prior, revision, hold: { lease, request, debts, topology: signature,
        ...(request.observedSettlement && { observation: next.id }), measuredAt: next.measuredAt, submitted: !!token } };
      decision = { state: token ? 'admitted' : 'reserved', reservation: lease };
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
      if (!sample || sample.id !== this.latest || sample.owner !== authority || this.owner(intent) !== authority ||
          (storageGrant(authority)?.epoch ?? 0) < (ledger.minimumEpoch ?? 0) ||
          !fresh(sample, now, Math.max(ledger.sampledAfter, prior?.released ?? 0, record?.guard?.acquired ?? 0)) ||
          sample.gaps.length || sample.writeVerified !== false || record?.hold || (record?.revision ?? 0) !== revision ||
          record?.lastCommitted === id || record?.settled?.declined?.id === id) throw invalid();
      const identity = { owner, id, revision, versionDigest, topology: topology({ ...sample, owner }), attemptId };
      if (action === 'acquire') {
        const slots = new Set([...Object.keys(ledger.lastGuards ?? {}), ...Object.keys(ledger.jobs), scope]);
        if (record?.guard || slots.size > 1024 || prior?.pin.id === id ||
            (prior?.pin.result === 'approval-won' && prior.pin.revision === revision) ||
            Object.values(ledger.jobs).some(j => j.guard?.pin.attemptId === attemptId) ||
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
      let authority = hold.lease.owner;
      if (recovery !== undefined) {
        const { project, stack, job: name, revision } = hold.lease;
        const version = hold.request.jobVersion;
        const epoch = recovery && storageSuccessor(authority, recovery.successor);
        if (!epoch || !hold.submitted || !hold.request.observedSettlement || authority !== hold.request.expectedOwner ||
            !version || !digest(version) || outcome !== 'committed' || !digest(recovery.fenceDigest) ||
            !isDeepStrictEqual(recovery, { project, stack, job: name, owner: authority, id: batch, revision,
              version, outcome, successor: recovery.successor, fenceDigest: recovery.fenceDigest }))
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
            Date.parse(sample.measuredAt) < Date.parse(hold.measuredAt) ||
            !fresh(sample, Date.now(), ledger.sampledAfter) ||
            topology({ ...sample, owner: hold.lease.owner }) !== hold.topology ||
            !(storageBudget(sample, hold.request) instanceof Map)) throw Error('Storage settlement changed');
      }
      settled = job.hold.submitted;
      delete job.hold;
      job.revision++;
      job.settled = { token, batch, outcome, ...(recovery && { recovery, lease: hold.lease }) };
      if (outcome === 'committed') job.lastCommitted = batch;
      ledger.sampledAfter = Math.max(Date.now(), ledger.sampledAfter);
      return ledger;
    });
    if (settled && this.denied.get(id)?.batch === batch) this.denied.delete(id);
  }
}
