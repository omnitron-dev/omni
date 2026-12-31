import { randomUUID } from 'node:crypto';
import { lstat, realpath, statfs } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { ContainerState } from './types.js';
import { readContainerCapacity, type ContainerVolumeReading } from './container-runtime.js';
import type { StorageHostVolume, StorageSnapshot, VolumeGroup } from '../shared/dto/storage.js';

export function minioHeadroom(available: number, total: number) {
  const reserve = Math.floor(total / 100);
  const remaining = available - reserve;
  return { reserve, remaining, largest: Math.floor((remaining - 1) / 2) };
}

export function recordVolumes(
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

/** Operator-managed directories only. Never accept host paths from an RPC caller. */
export async function hostVolume(role: StorageHostVolume['role'], path: string): Promise<StorageHostVolume> {
  if (!isAbsolute(path) || await realpath(path) !== path) throw Error('Invalid storage root');
  const before = await lstat(path);
  if (!before.isDirectory()) throw Error('Expected a storage directory');
  if (process.platform === 'darwin' && path.startsWith('/Volumes/')) {
    const root = await lstat(join('/Volumes', path.split('/')[2]!));
    if (root.dev === (await lstat('/Volumes')).dev || root.dev !== before.dev) throw Error('Storage mount unavailable');
  }
  const observedAt = new Date().toISOString();
  const stats = await statfs(path, { bigint: true });
  const after = await lstat(path);
  if (before.dev !== after.dev || before.ino !== after.ino || await realpath(path) !== path)
    throw Error('Storage root changed');
  const availableBytes = Number(stats.bavail * stats.bsize);
  const totalBytes = Number(stats.blocks * stats.bsize);
  if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(availableBytes) ||
    totalBytes <= 0 || availableBytes < 0 || availableBytes > totalBytes) throw Error('Invalid storage counters');
  return { role, device: String(before.dev), totalBytes, availableBytes, observedAt };
}

export const observationLifetime = 30_000;
export type StorageRoots = Partial<Record<StorageHostVolume['role'], string | undefined>>;

export async function observeStorage(
  inventory: () => Promise<ContainerState[]>, owner: string, paths: StorageRoots, virtual: boolean,
): Promise<StorageSnapshot> {
  const started = Date.now();
  const groups = new Map<string, VolumeGroup>();
  const gaps: string[] = [];
  const host: StorageHostVolume[] = [];
  const containers = await inventory();
  for (const c of containers) {
    try {
      const readings = await readContainerCapacity(c);
      if (!readings) continue;
      if ('skipped' in readings) gaps.push(c.name + ': ' + readings.skipped);
      else recordVolumes(groups, c, readings);
    } catch { gaps.push(c.name + ': could not verify local storage or read filesystem counters'); }
  }
  for (const role of ['vm', 'backing', 'scratch'] as const) {
    const path = paths[role];
    if (!path && (role === 'scratch' || !virtual)) continue;
    try {
      if (!path) throw Error('Missing root');
      host.push(await hostVolume(role, path));
    } catch { gaps.push('Unverified storage mount: ' + role); }
  }
  if (Date.now() - started >= observationLifetime) gaps.push('Storage observation expired during collection');
  return {
    id: randomUUID(), owner, host, volumes: [...groups.values()], gaps, writeVerified: false,
    measuredAt: new Date(started).toISOString(), expiresAt: new Date(started + observationLifetime).toISOString(),
  };
}
