import type { RuntimeReleaseEvidence } from '../config/types.js';

type ReleaseConsumer = NonNullable<Extract<RuntimeReleaseEvidence, { state: 'confirmed' }>['consumer']>;

/** A reused build retains its producer. Only an exact owner receipt identifies the selected release. */
export function validReleaseConsumer(value: unknown, application: string): value is ReleaseConsumer {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'app,manifestSha256,releaseId') return false;
  const { releaseId, manifestSha256, app } = value as Record<string, unknown>;
  return typeof releaseId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(releaseId) && !releaseId.includes('..') &&
    typeof manifestSha256 === 'string' && /^[a-f0-9]{64}$/.test(manifestSha256) && app === application.split('/').at(-1);
}
