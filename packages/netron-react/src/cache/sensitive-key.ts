import type { QueryKey } from '../core/types.js';
import { hashQueryKey } from './utils.js';

// Keep the caller's public key unchanged. The private namespace cannot be
// produced by serialising a query key, even one containing a literal NUL.
const generations = new WeakMap<QueryKey, number>();
const prefix = '\0sensitive:';

export function sensitiveKey(key: QueryKey, generation: number): QueryKey {
  const scoped = [...key];
  generations.set(scoped, generation);
  return scoped;
}

export function isSensitiveKey(key: QueryKey): boolean {
  return generations.has(key);
}

export function cacheKeyHash(key: QueryKey): string {
  const generation = generations.get(key);
  const hash = hashQueryKey(key);
  return generation === undefined ? hash : `${prefix}${generation}:${hash}`;
}

/** Recover the resource captured at dispatch without serializing mutable arguments again. */
export function publicCacheHash(hash: string): string {
  return hash.startsWith(prefix) ? hash.slice(hash.indexOf(':', prefix.length) + 1) : hash;
}
