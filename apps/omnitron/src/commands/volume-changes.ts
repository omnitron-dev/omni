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

function readings(groups: VolumeGroup[]) {
  const ids = new Set<string>();
  const names = new Set<string>();
  return groups.flatMap(group => group.uses.map(use => {
    const id = identity(group, use);
    const { project, stack, service, container, role } = use;
    // A baseline-only name will also be printed on the terminal.
    if (typeof container !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(container) ||
        !['postgres-data', 'postgres-wal', 'minio-data'].includes(role)) throw Error('Invalid volume label');
    const name = JSON.stringify([container, role]);
    if (ids.has(id) || names.has(name)) throw Error('Ambiguous volume reading');
    ids.add(id);
    names.add(name);
    const target = project && stack && service ? JSON.stringify([project, stack, service, role]) : name;
    return { use, target, id: JSON.stringify([target, id]), name: JSON.stringify([target, name]) };
  }));
}

export function volumeChanges(previous: VolumeGroup[], current: VolumeGroup[]) {
  const prior = new Set(readings(previous));
  const next = readings(current);
  type Reading = typeof next[number];
  const matched = new Map<Reading, Reading>();
  function unique(rows: Iterable<Reading>, key: 'id' | 'name' | 'target') {
    const index = new Map<string, Reading | null>();
    for (const row of rows) index.set(row[key], index.has(row[key]) ? null : row);
    return index;
  }
  // Match surviving replicas first, then replacements by name. A renamed
  // replacement is identifiable only for one remaining pair per destination.
  for (const key of ['id', 'name', 'target'] as const) {
    const candidates = unique(prior, key);
    for (const [value, row] of unique(next.filter(entry => !matched.has(entry)), key)) {
      const before = candidates.get(value);
      if (row && before) {
        matched.set(row, before);
        prior.delete(before);
      }
    }
  }
  const changes = next.map(entry => {
    const { use } = entry;
    const { container, role, observedAt, mount } = use;
    const row = { container, role, mount, observedAt };
    const match = matched.get(entry);
    if (!match) return { ...row, comparable: false as const, reason: 'added' as const };
    const before = match.use;
    if (match.id !== entry.id || Date.parse(before.observedAt) >= Date.parse(observedAt)) {
      const reason = match.id !== entry.id ? 'replaced' as const : 'not-newer' as const;
      return { ...row, comparable: false as const, reason, since: before.observedAt, previousContainer: before.container };
    }
    // The filesystem may shrink while the guest allocates exactly zero new bytes.
    const capacityDeltaBytes = use.totalBytes - before.totalBytes;
    const availableDeltaBytes = use.availableBytes - before.availableBytes;
    return { ...row, comparable: true as const, since: before.observedAt, capacityDeltaBytes,
      availableDeltaBytes, usedDeltaBytes: capacityDeltaBytes - availableDeltaBytes };
  });
  return [...changes, ...Array.from(prior, ({ use }) => ({
    container: use.container, role: use.role, mount: use.mount, since: use.observedAt,
    comparable: false as const, reason: 'missing' as const,
  }))];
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
