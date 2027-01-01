import type { StorageJobPolicy } from './storage-batch.js';
import type { VolumeUse } from './dto/storage.js';

export const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);
export const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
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
