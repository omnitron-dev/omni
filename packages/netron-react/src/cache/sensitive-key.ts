import type { QueryKey } from '../core/types.js';
import { hashQueryKey } from './utils.js';

// Keep the caller's public key unchanged. The private namespace cannot be
// produced by serialising a query key, even one containing a literal NUL.
const namespaces = new WeakMap<QueryKey, string>();
const prefix = '\0sensitive:';

export function sensitiveKey(key: QueryKey, generation: number, visitKey?: string | number): QueryKey {
  const scoped = [...key];
  // JSON escapes NUL in a visit, keeping the resource separator unambiguous.
  const visit = typeof visitKey === 'string' ? JSON.stringify(visitKey) : String(visitKey ?? '');
  namespaces.set(scoped, `${prefix}${generation}:${visit}\0`);
  return scoped;
}

export function isSensitiveKey(key: QueryKey): boolean {
  return namespaces.has(key);
}

export function cacheKeyHash(key: QueryKey): string {
  const namespace = namespaces.get(key);
  const hash = hashQueryKey(key);
  return namespace === undefined ? hash : namespace + hash;
}

/** Recover the resource captured at dispatch without serializing mutable arguments again. */
export function publicCacheHash(hash: string): string {
  return hash.startsWith(prefix) ? hash.slice(hash.indexOf('\0', prefix.length) + 1) : hash;
}
