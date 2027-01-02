import { createHash } from 'node:crypto';
import type { StorageJobPolicy } from './storage-batch.js';
import type { StorageSnapshot, VolumeUse } from './dto/storage.js';

/** Same inventory encoding in the recovery preflight and owner transaction. */
export function storageTopology(snapshot: StorageSnapshot) {
  const identities = [
    snapshot.owner,
    ...snapshot.host.map(h => JSON.stringify([h.role, h.device])),
    ...snapshot.volumes.flatMap(g => g.uses.map(u => JSON.stringify([g.engine, g.device, g.filesystemId,
      u.project, u.stack, u.service, u.role, u.containerId, u.startedAt, u.mount]))),
  ];
  return createHash('sha256').update(JSON.stringify(identities.sort())).digest('hex');
}

export const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);
export const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
export const storageUuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

// Only a controlled execution owner has a durable, monotonically increasing
// grant. A standalone daemon UUID or a different root policy is insufficient.
export function storageGrant(authority: string) {
  if (typeof authority !== 'string') return undefined;
  const [instance, executor, generation, roots, ...extra] = authority.split('/');
  const epoch = Number(generation);
  if (!storageUuid(instance) || !storageUuid(executor) ||
      !positive(epoch) || String(epoch) !== generation || !roots || !/^[a-f0-9]{64}$/.test(roots) || extra.length)
    return undefined;
  return { instance, epoch, roots };
}

/** Return the observed successor epoch on the same roots. The receiver must still fence the previous writer. */
export function storageSuccessor(previous: string, successor: string) {
  const before = storageGrant(previous), after = storageGrant(successor);
  return before && after && before.instance !== after.instance && before.roots === after.roots &&
    after.epoch > before.epoch ? after.epoch : undefined;
}
export const roleOf = (a: Pick<VolumeUse, 'service' | 'role'>, b: Pick<VolumeUse, 'service' | 'role'>) =>
  a.service === b.service && a.role === b.role;

export function checkPolicy(policy: StorageJobPolicy) {
  const { project, stack, job, expectedOwner, destinations, maxScratchBytes } = policy;
  if (
    ![project, stack, job].every(identifier) ||
    typeof expectedOwner !== 'string' ||
    !expectedOwner ||
    (maxScratchBytes !== undefined && !positive(maxScratchBytes)) ||
    !Array.isArray(destinations) ||
    (!destinations.length && !maxScratchBytes) ||
    destinations.length > 32 ||
    destinations.some(
      (pin) =>
        !identifier(pin.service) ||
        !['postgres-data', 'postgres-wal', 'minio-data'].includes(pin.role) ||
        typeof pin.containerId !== 'string' ||
        !/^[a-f0-9]{64}$/.test(pin.containerId) ||
        typeof pin.startedAt !== 'string' ||
        !Number.isFinite(Date.parse(pin.startedAt)) ||
        typeof pin.mount !== 'string' ||
        !pin.mount.startsWith('/') ||
        !positive(pin.maxBytes) ||
        destinations.filter((d) => roleOf(pin, d)).length !== 1 ||
        (pin.role !== 'minio-data' &&
          !destinations.some(
            (d) =>
              d.service === pin.service && d.role === (pin.role === 'postgres-data' ? 'postgres-wal' : 'postgres-data')
          ))
    )
  ) {
    throw Error('Unverified storage job policy');
  }
}
