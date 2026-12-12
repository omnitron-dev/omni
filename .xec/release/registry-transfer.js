// Bootstrap and isolated release checkouts must apply the same transfer policy.
// This lock was verified against Verdaccio byte for byte before the cutover.
// A new lock or expiry immediately restores pnpm's usual age policy.
import { createHash } from 'node:crypto';

const reviewed = 'e00a722cf81f8fa2cfcf8adde8850e449f6f5d505d0deb6456b756a5a8c4f10f';
const expires = Date.parse('2026-12-13T15:40:00Z');

export function transferEnvironment(lock, now = Date.now()) {
  if (now >= expires || createHash('sha256').update(lock).digest('hex') !== reviewed) return {};
  const records = /^  '?((?:@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)'?:\n    resolution: \{integrity: sha512-[A-Za-z0-9+/]{86}==\}$/gm;
  const versions = Array.from(lock.matchAll(records), ([, id]) => id);
  if (new Set(versions).size !== 1526) throw Error('Incomplete transfer inventory');
  return { PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE: JSON.stringify(versions) };
}
