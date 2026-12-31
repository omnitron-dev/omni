import { readFileSync, lstatSync } from 'node:fs';
import type { VolumeGroup, VolumeUse } from '../shared/dto/storage.js';

/** Only compare the same effective mount on the same container incarnation.
 * A group summary can change representatives. It cannot supply a baseline. */
function identity(group: VolumeGroup, use: VolumeUse): string {
  const fields = [group.engine, group.device, group.filesystemId, use.containerId, use.startedAt, use.mount, use.role];
  if (fields.some(value => typeof value !== 'string' || !value) || !Number.isFinite(Date.parse(use.observedAt)) ||
      !Number.isSafeInteger(use.totalBytes) || !Number.isSafeInteger(use.availableBytes) ||
      use.totalBytes <= 0 || use.availableBytes < 0 || use.availableBytes > use.totalBytes)
    throw Error('Invalid volume reading');
  return JSON.stringify(fields);
}

export function volumeChanges(previous: VolumeGroup[], current: VolumeGroup[]) {
  const index = new Map<string, VolumeUse>();
  for (const group of previous) {
    for (const use of group.uses) {
      const key = identity(group, use);
      if (index.has(key)) throw Error('Ambiguous volume baseline');
      index.set(key, use);
    }
  }
  return current.flatMap(group => group.uses.map(use => {
    const key = identity(group, use);
    const before = index.get(key);
    const { container, role, observedAt, mount } = use;
    const row = { container, role, mount, observedAt };
    if (!before || Date.parse(before.observedAt) >= Date.parse(observedAt)) return { ...row, comparable: false as const };
    // The filesystem may shrink while the guest allocates exactly zero new bytes.
    const capacityDeltaBytes = use.totalBytes - before.totalBytes;
    const availableDeltaBytes = use.availableBytes - before.availableBytes;
    return { ...row, comparable: true as const, since: before.observedAt, capacityDeltaBytes,
      availableDeltaBytes, usedDeltaBytes: capacityDeltaBytes - availableDeltaBytes };
  }));
}

/** Local CLI input only. The previous result has no authority over the next job. */
export function compareVolumeReport(file: string, current: VolumeGroup[]) {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 8 * 1024 ** 2) throw Error();
    const input = JSON.parse(readFileSync(file, 'utf8'));
    const report = input?.data ?? input;
    if (report.complete !== true || !Array.isArray(report.volumeCapacity)) throw Error();
    return volumeChanges(report.volumeCapacity, current);
  } catch {
    throw Error('Expected a complete local doctor --volumes-only JSON report (up to 8 MiB)');
  }
}
