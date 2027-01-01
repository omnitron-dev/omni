import { parseStrict } from '../../data/operations/recovery-observations.js';
import type { StorageSnapshot } from '../shared/dto/storage.js';
import type { StorageJobPolicy } from '../shared/storage-batch.js';
import { checkPolicy, roleOf } from '../shared/storage-job-policy.js';
import { observationLifetime, storageRootRoles } from '../infrastructure/storage-observation.js';
import { readOwnedServiceBytes } from './service-record.js';

const read = (file: string) => readOwnedServiceBytes(file, process.getuid!(), 128 * 1024);

/** One local scheduler policy. No job inputs, ticket, user-selected probe paths or RPC arguments. */
export function readDoctorJob(file: string) {
  try {
    const bytes = read(file);
    const policy = parseStrict(bytes) as StorageJobPolicy;
    checkPolicy(policy);
    const { destinations, maxScratchBytes } = policy;
    // checkPolicy requires every key below. Reject extras as the local journal does,
    // and require the PostgreSQL pair to describe a single container incarnation.
    if (Object.keys(policy).length !== (maxScratchBytes === undefined ? 5 : 6) ||
        destinations.some(pin => Object.keys(pin).length !== 6 ||
          destinations.some(other => other.service === pin.service &&
            (other.containerId !== pin.containerId || other.startedAt !== pin.startedAt)))) throw Error();
    const unchanged = () => {
      try { return bytes.equals(read(file)); } catch { return false; }
    };
    return { policy, unchanged };
  } catch {
    throw Error('Expected a local StorageJobPolicy JSON file owned by this user, up to 128 KiB, without links or group/world writes.');
  }
}

type Issue = { target: number | 'scratch'; reason: 'missing' | 'ambiguous' | 'changed' };
export interface JobCoverage {
  expected: number;
  matched: number;
  complete: boolean;
  issues: Issue[];
  reason?: 'unavailable' | 'stale' | 'incomplete' | 'owner-changed' | 'policy-changed';
}

/** Match the same pins as bindStorageJob. Ordinals are one-based. Never echo the policy or owner snapshot. */
export function jobCoverage(job: ReturnType<typeof readDoctorJob>, snapshot?: StorageSnapshot): JobCoverage {
  const { project, stack, destinations, expectedOwner, maxScratchBytes } = job.policy;
  const expected = destinations.length + Number(maxScratchBytes !== undefined);
  const failed = (reason: NonNullable<JobCoverage['reason']>): JobCoverage =>
    ({ expected, matched: 0, complete: false, issues: [], reason });
  if (!snapshot || !snapshot.id || !snapshot.owner || snapshot.writeVerified !== false ||
      !Array.isArray(snapshot.gaps) || !Array.isArray(snapshot.host) || !Array.isArray(snapshot.volumes))
    return failed('unavailable');
  const unchanged = job.unchanged();
  const now = Date.now();
  const start = Date.parse(snapshot.measuredAt);
  const end = Date.parse(snapshot.expiresAt);
  if (!(start <= now && now < end && end - start <= observationLifetime)) return failed('stale');
  if (snapshot.gaps.length) return failed('incomplete');

  const reading = (row: { observedAt: string; availableBytes: number; totalBytes: number }) =>
    Date.parse(row.observedAt) >= start && Date.parse(row.observedAt) <= now &&
    Number.isSafeInteger(row.totalBytes) && row.totalBytes > 0 &&
    Number.isSafeInteger(row.availableBytes) && row.availableBytes >= 0 && row.availableBytes <= row.totalBytes;
  const roles = new Set(snapshot.host.map(row => row.role));
  if (roles.size !== snapshot.host.length || roles.has('vm') !== roles.has('backing') ||
      snapshot.host.some(row => !storageRootRoles.includes(row.role) || !row.device || !reading(row)) ||
      snapshot.volumes.some(g => !g.device || !g.engine || !g.filesystemId || !g.uses.length || !g.uses.every(reading)))
    return failed('incomplete');

  if (!unchanged) return failed('policy-changed');
  if (snapshot.owner !== expectedOwner) return failed('owner-changed');
  const issues: Issue[] = [];
  const uses = snapshot.volumes.flatMap(group => group.uses);
  for (const [i, pin] of destinations.entries()) {
    const rows = uses.filter(row => row.project === project && row.stack === stack && roleOf(pin, row));
    const use = rows[0];
    if (!use || rows.length > 1) issues.push({ target: i + 1, reason: use ? 'ambiguous' : 'missing' });
    else if (use.containerId !== pin.containerId || use.startedAt !== pin.startedAt || use.mount !== pin.mount)
      issues.push({ target: i + 1, reason: 'changed' });
  }
  if (maxScratchBytes !== undefined && !roles.has('scratch')) issues.push({ target: 'scratch', reason: 'missing' });
  return { expected, matched: expected - issues.length, complete: !issues.length, issues };
}
