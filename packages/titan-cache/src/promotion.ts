import type { ICacheSetOptions } from './cache.types.js';

/** A shared, revocable token passed to L1 only for automatic promotions. */
export const canPromote = Symbol('canPromote');

export interface Promotion extends ICacheSetOptions {
  [canPromote]: boolean;
  readers: number;
}

export function revoked(options?: ICacheSetOptions): boolean {
  return !!options && canPromote in options && options[canPromote] === false;
}
