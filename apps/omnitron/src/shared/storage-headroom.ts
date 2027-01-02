import { createHash } from 'node:crypto';
import type { IOmnitronInfraService } from './dto/services.js';
import type { StorageHostVolume, StorageScope, StorageSnapshot, VolumeGroup, VolumeUse } from './dto/storage.js';
import { storageMargin } from './runtime-space.js';
import type { StorageJobPolicy } from './storage-batch.js';
import { checkPolicy, identifier, positive, roleOf } from './storage-job-policy.js';

type Role = StorageHostVolume['role'];
type Limit = { observedAt: string; availableBytes: number; reserveBytes: number;
  beforeHoldsBytes: number; heldBytes: number; marginBytes: number };
type Pool = Omit<Limit, 'heldBytes' | 'beforeHoldsBytes'> & { resource: string; combinedPeak: boolean } &
  ({ volume: VolumeGroup } | { device: string; roles: Role[] });

export type StorageHeadroom = { state: 'unknown'; unit: 'byte'; writeVerified: false } | {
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
  volumes: (Limit & {
    engine: string; device: string; filesystemId: string;
    destinations: { service: string; role: VolumeUse['role'] }[];
    combinedPeak: boolean;
  })[];
  host: (Limit & { device: string; roles: Role[] })[];
};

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

/** Trusted scheduler only. Never renew a measurement or issue an admission request here. */
export async function readStorageHeadroom(
  authority: Pick<IOmnitronInfraService, 'storageStatus'>, policy: StorageJobPolicy, observation: StorageSnapshot,
): Promise<StorageHeadroom> {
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
    const { headroom } = await authority.storageStatus({ ...scope, headroom: snapshot });
    if (!headroom || headroom.snapshot !== snapshot || !Array.isArray(headroom.heldBytes) ||
        headroom.heldBytes.length !== pools.size ||
        headroom.digest !== headroomDigest(scope, sample, headroom.checkedAt, headroom.heldBytes)) return unknown;
    const { checkedAt } = headroom;
    const checked = Date.parse(checkedAt), finished = Date.now();
    if (!(start <= checked && checked <= finished && finished < end)) return unknown;
    const result: StorageHeadroom = { state: 'observed', unit: 'byte', writeVerified: false, owner, snapshot,
      measuredAt, observedAt: checkedAt, expiresAt, checkedAt, minimumMarginBytes: Number.MAX_SAFE_INTEGER, volumes: [], host: [] };
    let i = 0;
    for (const pool of pools.values()) {
      const heldBytes = headroom.heldBytes[i++];
      if (heldBytes === undefined || !Number.isSafeInteger(heldBytes) || heldBytes < 0 ||
          !Number.isSafeInteger(pool.marginBytes - heldBytes)) return unknown;
      const limit = { observedAt: pool.observedAt, availableBytes: pool.availableBytes, reserveBytes: pool.reserveBytes,
        beforeHoldsBytes: pool.marginBytes, heldBytes, marginBytes: pool.marginBytes - heldBytes };
      if ('volume' in pool) {
        const pins = assigned.get(pool.volume);
        if (!pins && !pool.combinedPeak && !pinned.maxScratchBytes) continue;
        const { engine, device, filesystemId } = pool.volume;
        result.volumes.push({ ...limit, engine, device, filesystemId, combinedPeak: pool.combinedPeak,
          destinations: (pins ?? []).map(({ service, role }) => ({ service, role })) });
      } else result.host.push({ ...limit, device: pool.device, roles: pool.roles });
      result.minimumMarginBytes = Math.min(result.minimumMarginBytes, limit.marginBytes);
      if (Date.parse(limit.observedAt) < Date.parse(result.observedAt)) result.observedAt = limit.observedAt;
    }
    return result;
  } catch {
    return unknown;
  }
}
