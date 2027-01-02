import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { IOmnitronInfraService } from './dto/services.js';
import type {
  StorageBatch, StorageHostVolume, StoragePressure, StorageScope, StorageSnapshot, VolumeGroup, VolumeUse,
} from './dto/storage.js';
import { storageMargin } from './runtime-space.js';
import type { StorageJobPolicy } from './storage-batch.js';
import { checkPolicy, identifier, positive, roleOf } from './storage-job-policy.js';

type Role = StorageHostVolume['role'];
type Limit = { observedAt: string; availableBytes: number; reserveBytes: number;
  beforeHoldsBytes: number; heldBytes: number; marginBytes: number };
type Pool = Omit<Limit, 'heldBytes' | 'beforeHoldsBytes'> & { resource: string; combinedPeak: boolean } &
  ({ volume: VolumeGroup } | { device: string; roles: Role[] });

type Unknown = { state: 'unknown'; unit: 'byte'; writeVerified: false };
type Observed<L extends Limit> = {
  state: 'observed';
  unit: 'byte';
  writeVerified: false;
  snapshot: string;
  owner: string;
  measuredAt: string;
  observedAt: string;
  expiresAt: string;
  checkedAt: string;
  minimumMarginBytes: number;
  volumes: (L & {
    engine: string; device: string; filesystemId: string;
    destinations: { service: string; role: VolumeUse['role'] }[];
    combinedPeak: boolean;
  })[];
  host: (L & { device: string; roles: Role[] })[];
};

export type StorageHeadroom = Unknown | Observed<Limit>;
/** Actual simultaneous growth in bytes. The scheduler supplies only demand, never a route or ticket. */
export interface StoragePeak {
  volumes: readonly StorageBatch['volumes'][number][];
  scratchBytes?: number;
}
type PeakLimit = Limit & { requiredBytes: number; deficitBytes: number };
export type StoragePeakHeadroom = Unknown | (Observed<PeakLimit> & { fitsPeak: boolean });
export interface Budget { resource: string; requiredBytes: number; availableBytes: number }

/** One shared capacity model for admission and the passive scheduler projection. */
export function storagePools(snapshot: StorageSnapshot) {
  const validReading = (v: { totalBytes: number; availableBytes: number; observedAt: string }) =>
    positive(v.totalBytes) && Number.isSafeInteger(v.availableBytes) && v.availableBytes >= 0 &&
    v.availableBytes <= v.totalBytes && Date.parse(v.observedAt) >= Date.parse(snapshot.measuredAt) &&
    Date.parse(v.observedAt) < Date.parse(snapshot.expiresAt);
  if (snapshot.gaps.length || snapshot.writeVerified !== false ||
      snapshot.host.some(v => !v.device || !validReading(v)) ||
      new Set(snapshot.host.map(h => h.role)).size !== snapshot.host.length ||
      snapshot.volumes.some(g => !g.device || !g.engine || !g.filesystemId ||
        !g.uses.length || g.uses.some(u => !validReading(u)))) return undefined;
  const pools = new Map<string, Pool>();
  const vm = snapshot.host.some(h => h.role === 'vm');
  for (const volume of snapshot.volumes) {
    const key = JSON.stringify([volume.engine, volume.device, volume.filesystemId]);
    if (pools.has(key)) return undefined;
    const protectsMinio = volume.uses.some(u => u.role === 'minio-data');
    const { reading, reserveBytes, marginBytes } = storageMargin(volume.uses, protectsMinio)!;
    pools.set(key, { volume, combinedPeak: vm && protectsMinio, observedAt: reading.observedAt, availableBytes: reading.availableBytes,
      resource: (reading.service ?? reading.container) + '/' + reading.role, reserveBytes, marginBytes });
  }
  const host = new Map<string, StorageHostVolume[]>();
  for (const reading of snapshot.host) host.set(reading.device, [...(host.get(reading.device) ?? []), reading]);
  for (const [device, readings] of host) {
    const { reading, reserveBytes, marginBytes } = storageMargin(readings)!;
    pools.set('host/' + device, { device, roles: readings.map(h => h.role), combinedPeak: true,
      resource: reading.role, observedAt: reading.observedAt, availableBytes: reading.availableBytes, reserveBytes, marginBytes });
  }
  return pools;
}

/** Calculate simultaneous demand once per pool, identically for inspection, admission and retained debt. */
export function budgetFor(snapshot: StorageSnapshot, request: StorageScope & StoragePeak, pools: Map<string, Pool>) {
  const missing = (resource: string): StoragePressure => ({ state: 'paused_capacity', reason: 'unknown', resource });
  const result = new Map<string, Budget>();
  if (!Array.isArray(request.volumes) || request.volumes.length > 32 ||
    (request.scratchBytes !== undefined && !positive(request.scratchBytes)) ||
    (!request.volumes.length && !request.scratchBytes)) throw Error('Invalid storage batch');
  let growth = 0;
  const demands = new Map<StorageSnapshot['volumes'][number], number>();
  const seen = new Set<string>();
  for (const { role, service, bytes: count } of request.volumes) {
    const label = service + '/' + role;
    if (!positive(count) || !identifier(service) || !['minio-data', 'postgres-data', 'postgres-wal'].includes(role) ||
        seen.has(label)) throw Error('Invalid storage demand');
    if (role !== 'minio-data') {
      const peer = role === 'postgres-data' ? 'postgres-wal' : 'postgres-data';
      if (!request.volumes.some(v => v.service === service && v.role === peer))
        return missing(service + '/' + peer);
    }
    seen.add(label);
    const matches = snapshot.volumes.flatMap(group => group.uses.filter(u => u.project === request.project &&
      u.stack === request.stack && u.service === service && u.role === role).map(use => ({ group, use })));
    const entry = matches[0];
    if (matches.length !== 1 || !entry?.use.containerId || !entry.use.startedAt) return missing(label);
    const cost = role === 'minio-data' ? 2 * count : count;
    demands.set(entry.group, (demands.get(entry.group) ?? 0) + cost);
    growth += cost;
  }
  if (!Number.isSafeInteger(growth + (request.scratchBytes ?? 0))) throw Error('Storage demand exceeds safe integer range');
  const scratch = snapshot.host.find(h => h.role === 'scratch');
  const vm = snapshot.host.find(h => h.role === 'vm');
  const backing = snapshot.host.find(h => h.role === 'backing');
  if (request.scratchBytes && !scratch) return missing('scratch');
  if (!!vm !== !!backing) return missing('backing');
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

export function insufficientSpace(budget: Budget, heldBytes: number): StoragePressure | undefined {
  const { resource, requiredBytes } = budget;
  const availableBytes = Math.max(0, budget.availableBytes - heldBytes);
  if (availableBytes < requiredBytes)
    return { state: 'paused_capacity', reason: 'insufficient', resource, requiredBytes, availableBytes };
  return undefined;
}

/** Topology alone omits the readings and their order. Bind all inputs used by the projection. */
export function headroomDigest({ project, stack, job }: StorageScope, s: StorageSnapshot,
  checkedAt: string, heldBytes: number[]) {
  const counters = (r: Pick<StorageHostVolume, 'observedAt' | 'availableBytes' | 'totalBytes'>) =>
    [r.observedAt, r.totalBytes, r.availableBytes];
  return createHash('sha256').update(JSON.stringify([
    'storage-headroom/1', project, stack, job, checkedAt, heldBytes,
    s.id, s.owner, s.measuredAt, s.expiresAt, s.writeVerified, s.gaps,
    s.host.map(h => [h.role, h.device, ...counters(h)]),
    s.volumes.map(g => [g.engine, g.device, g.filesystemId, g.capacityVaries, ...counters(g),
      g.uses.map(u => [u.project, u.stack, u.service, u.role, u.container, u.containerId, u.startedAt, u.mount, ...counters(u)])]),
  ])).digest('hex');
}

function matchesPolicy({ volumes, scratchBytes, ...extra }: StoragePeak, policy: StorageJobPolicy) {
  if (Object.keys(extra).length || !Array.isArray(volumes) || volumes.length !== policy.destinations.length ||
      (policy.maxScratchBytes === undefined ? scratchBytes !== undefined :
        scratchBytes === undefined || !positive(scratchBytes) || scratchBytes > policy.maxScratchBytes)) return false;
  return policy.destinations.every(pin => {
    const item = volumes.find(v => roleOf(v, pin));
    return item && positive(item.bytes) && item.bytes <= pin.maxBytes &&
      isDeepStrictEqual(item, { service: pin.service, role: pin.role, bytes: item.bytes });
  });
}

type Reader = Pick<IOmnitronInfraService, 'storageStatus'>;

/** Trusted scheduler only. Never renew a measurement or issue an admission request here. */
export function readStorageHeadroom(
  authority: Reader, policy: StorageJobPolicy, observation: StorageSnapshot,
): Promise<StorageHeadroom>;
/** Compare a complete, bounded peak against the same limits used at reservation. */
export function readStorageHeadroom(
  authority: Reader, policy: StorageJobPolicy, observation: StorageSnapshot, peak: StoragePeak,
): Promise<StoragePeakHeadroom>;
export async function readStorageHeadroom(
  authority: Reader, policy: StorageJobPolicy, observation: StorageSnapshot, ...args: [] | [StoragePeak]
): Promise<StorageHeadroom | StoragePeakHeadroom> {
  const unknown = { state: 'unknown', unit: 'byte', writeVerified: false } as const;
  try {
    const pinned = structuredClone(policy), sample = structuredClone(observation);
    checkPolicy(pinned);
    const { project, stack, job, destinations, expectedOwner } = pinned;
    const scope = { project, stack, job };
    const { owner, measuredAt, expiresAt, id: snapshot } = sample;
    const start = Date.parse(measuredAt), end = Date.parse(expiresAt);
    const now = Date.now();
    if (!identifier(snapshot) || owner !== expectedOwner || !(start <= now && now < end)) return unknown;
    const pools = storagePools(sample);
    if (!pools || !sample.host.length || (pinned.maxScratchBytes && !sample.host.some(h => h.role === 'scratch')))
      return unknown;
    const assigned = new Map<VolumeGroup, typeof destinations[number][]>();
    for (const pin of destinations) {
      const found = sample.volumes.flatMap(g => g.uses.filter(u => u.project === project && u.stack === stack &&
        roleOf(pin, u)).map(u => ({ g, u })));
      const one = found[0];
      if (found.length !== 1 || !one || pin.containerId !== one.u.containerId ||
          pin.startedAt !== one.u.startedAt || pin.mount !== one.u.mount ||
          destinations.some(p => p.service === pin.service &&
            (p.containerId !== pin.containerId || p.startedAt !== pin.startedAt))) return unknown;
      assigned.set(one.g, [...(assigned.get(one.g) ?? []), pin]);
    }
    let plan: Map<string, Budget> | undefined;
    if (args.length) {
      const peak = structuredClone(args[0]);
      if (args.length !== 1 || !matchesPolicy(peak, pinned)) return unknown;
      const demand = budgetFor(sample, { ...peak, ...scope }, pools);
      if (!(demand instanceof Map)) return unknown;
      plan = demand;
    }
    const { headroom } = await authority.storageStatus({ ...scope, headroom: snapshot });
    if (!headroom || headroom.snapshot !== snapshot || !Array.isArray(headroom.heldBytes) ||
        headroom.heldBytes.length !== pools.size ||
        headroom.digest !== headroomDigest(scope, sample, headroom.checkedAt, headroom.heldBytes)) return unknown;
    const { checkedAt } = headroom;
    const checked = Date.parse(checkedAt), finished = Date.now();
    if (!(start <= checked && checked <= finished && finished < end)) return unknown;
    const projectLimits = <L extends Limit>(describe: (id: string, limit: Limit) => L): Observed<L> | undefined => {
      const result: Observed<L> = { state: 'observed', unit: 'byte', writeVerified: false, owner, snapshot,
        measuredAt, observedAt: checkedAt, expiresAt, checkedAt, minimumMarginBytes: Number.MAX_SAFE_INTEGER, volumes: [], host: [] };
      let i = 0;
      for (const [id, pool] of pools) {
        const heldBytes = headroom.heldBytes[i++];
        if (heldBytes === undefined || !Number.isSafeInteger(heldBytes) || heldBytes < 0 ||
            !Number.isSafeInteger(pool.marginBytes - heldBytes)) return undefined;
        if ('volume' in pool && !assigned.has(pool.volume) && !pool.combinedPeak && !pinned.maxScratchBytes) continue;
        const limit = describe(id, { observedAt: pool.observedAt, availableBytes: pool.availableBytes, reserveBytes: pool.reserveBytes,
          beforeHoldsBytes: pool.marginBytes, heldBytes, marginBytes: pool.marginBytes - heldBytes });
        if ('volume' in pool) {
          const pins = assigned.get(pool.volume);
          const { engine, device, filesystemId } = pool.volume;
          result.volumes.push({ ...limit, engine, device, filesystemId, combinedPeak: pool.combinedPeak,
            destinations: (pins ?? []).map(({ service, role }) => ({ service, role })) });
        } else result.host.push({ ...limit, device: pool.device, roles: pool.roles });
        result.minimumMarginBytes = Math.min(result.minimumMarginBytes, limit.marginBytes);
        if (Date.parse(limit.observedAt) < Date.parse(result.observedAt)) result.observedAt = limit.observedAt;
      }
      return result;
    };
    if (!plan) return projectLimits((_id, limit) => limit) ?? unknown;
    let fitsPeak = true;
    const view = projectLimits((id, limit) => {
      const budget = plan.get(id);
      if (!budget) throw Error('Missing storage demand');
      const deficitBytes = Math.max(0, budget.requiredBytes - limit.marginBytes);
      if (!Number.isSafeInteger(deficitBytes)) throw Error('Storage deficit exceeds safe integer range');
      if (insufficientSpace(budget, limit.heldBytes)) fitsPeak = false;
      return { ...limit, requiredBytes: budget.requiredBytes, deficitBytes };
    });
    if (!view || plan.size !== view.volumes.length + view.host.length) return unknown;
    return { ...view, fitsPeak };
  } catch {
    return unknown;
  }
}
