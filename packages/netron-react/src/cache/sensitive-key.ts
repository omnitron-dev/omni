import type { QueryKey } from '../core/types.js';
import { hashQueryKey } from './utils.js';

// Keep the caller's public key unchanged. The private namespace cannot be
// produced by serialising a query key, even one containing a literal NUL.
const generations = new WeakMap<QueryKey, number>();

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
  return generation === undefined ? hash : `\0sensitive:${generation}:${hash}`;
}
