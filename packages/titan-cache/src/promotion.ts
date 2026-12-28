import type { ICacheSetOptions } from './cache.types.js';

/** Readers of one generation share cancellation, never an expiry date. */
export const canPromote = Symbol('canPromote');

export interface Promotion extends ICacheSetOptions {
  [canPromote]: boolean;
  readers: number;
}

/** A finite L2 deadline travels with the value, including across compression. */
export class TimedPromotion implements ICacheSetOptions {
  constructor(
    private readonly token: Promotion,
    readonly deadline: number,
    readonly ttl: number
  ) {}

  get [canPromote](): boolean {
    return this.token[canPromote] && Date.now() < this.deadline;
  }
}

export function writeExpiry(now: number, defaultTtl: number, options?: ICacheSetOptions): number {
  const ttl = options?.ttl ?? defaultTtl;
  const expiry = ttl > 0 ? now + ttl * 1000 : 0;
  if (options instanceof TimedPromotion && (!expiry || options.deadline < expiry)) return options.deadline;
  return expiry;
}

export function revoked(options?: ICacheSetOptions): boolean {
  return !!options && canPromote in options && options[canPromote] === false;
}
