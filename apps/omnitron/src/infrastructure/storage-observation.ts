import { randomUUID } from 'node:crypto';
import { lstat, realpath, statfs } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { ContainerState } from './types.js';
import { createContainerCapacityReader, type ContainerVolumeReading } from './container-runtime.js';
import type { StorageHostVolume, StorageSnapshot, VolumeGroup } from '../shared/dto/storage.js';

/** Both the scheduler and doctor use one pinned engine per inventory and
 * discard the entire container reading if either generation check fails. */
export function createVolumeObserver(groups: Map<string, VolumeGroup>, skip: (reason: string) => void) {
  const read = createContainerCapacityReader();
  return async (container: ContainerState): Promise<ContainerVolumeReading[]> => {
    const samples = await read(container);
    if (!samples) return [];
    if ('skipped' in samples) {
      skip(container.name + ': ' + samples.skipped);
      return [];
    }
    recordVolumes(groups, container, samples);
    return samples;
  };
}

function recordVolumes(
  groups: Map<string, VolumeGroup>, container: ContainerState, samples: ContainerVolumeReading[]
): void {
  const { name, project, stack, service, containerId, startedAt } = container;
  for (const { engine, device, filesystemId, ...use } of samples) {
    const key = [engine, device, filesystemId].join(':');
    const { availableBytes, totalBytes, observedAt } = use;
    const group: VolumeGroup = groups.get(key) ??
      { engine, device, filesystemId, observedAt, availableBytes, totalBytes, uses: [] };
    group.uses.push({ ...use, container: name, project, stack, service, containerId, startedAt });
    if (observedAt < group.observedAt) group.observedAt = observedAt;
    // A VM may expose several host mounts under one device and filesystem ID.
    // Keep the tightest reading intact. Independent minima fabricate a ratio.
    if (group.totalBytes !== totalBytes) group.capacityVaries = true;
    if (availableBytes < group.availableBytes || (availableBytes === group.availableBytes && totalBytes > group.totalBytes)) {
      group.availableBytes = availableBytes;
      group.totalBytes = totalBytes;
    }
    groups.set(key, group);
  }
}

export const storageRootRoles = ['vm', 'backing', 'scratch'] as const;
export interface StorageRoot { path: string; dev: string; ino: string }
export type StorageRoots = Partial<Record<StorageHostVolume['role'], StorageRoot>>;

/** Operator-managed directories only. Never accept host paths from an RPC caller. */
export async function hostVolume(role: StorageHostVolume['role'], { path, dev, ino }: StorageRoot): Promise<StorageHostVolume> {
  if (!isAbsolute(path) || await realpath(path) !== path) throw Error('Invalid storage root');
  const before = await lstat(path, { bigint: true });
  if (!before.isDirectory() || String(before.dev) !== dev || String(before.ino) !== ino) throw Error('Storage root changed');
  if (process.platform === 'darwin' && path.startsWith('/Volumes/')) {
    const root = await lstat(join('/Volumes', path.split('/')[2]!), { bigint: true });
    if (root.dev === (await lstat('/Volumes', { bigint: true })).dev || root.dev !== before.dev) throw Error('Storage mount unavailable');
  }
  const observedAt = new Date().toISOString();
  const stats = await statfs(path, { bigint: true });
  const after = await lstat(path, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || await realpath(path) !== path)
    throw Error('Storage root changed');
  const availableBytes = Number(stats.bavail * stats.bsize);
  const totalBytes = Number(stats.blocks * stats.bsize);
  if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(availableBytes) ||
    totalBytes <= 0 || availableBytes < 0 || availableBytes > totalBytes) throw Error('Invalid storage counters');
  return { role, device: String(before.dev), totalBytes, availableBytes, observedAt };
}

export const observationLifetime = 30_000;

export async function observeStorage(
  inventory: () => Promise<ContainerState[]>, owner: string, roots: StorageRoots | undefined, virtual: boolean,
): Promise<StorageSnapshot> {
  const started = Date.now();
  const groups = new Map<string, VolumeGroup>();
  const gaps: string[] = [];
  const host: StorageHostVolume[] = [];
  const containers = await inventory();
  const observe = createVolumeObserver(groups, reason => gaps.push(reason));
  for (const c of containers) await observe(c);
  if (!roots) gaps.push('Storage root policy unavailable or changed');
  else {
    for (const role of storageRootRoles) {
      const root = roots[role];
      if (!root && (role === 'scratch' || !virtual)) continue;
      try {
        if (!root) throw Error('Missing root');
        host.push(await hostVolume(role, root));
      } catch { gaps.push('Unverified storage mount: ' + role); }
    }
  }
  if (Date.now() - started >= observationLifetime) gaps.push('Storage observation expired during collection');
  return {
    id: randomUUID(), owner, host, volumes: [...groups.values()], gaps, writeVerified: false,
    measuredAt: new Date(started).toISOString(), expiresAt: new Date(started + observationLifetime).toISOString(),
  };
}
