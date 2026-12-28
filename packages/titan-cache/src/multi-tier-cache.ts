/**
 * Multi-Tier Cache Implementation
 *
 * Provides L1 (in-memory) + L2 (external) caching with automatic promotion/demotion.
 *
 * @module titan/modules/cache
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import type {
  ICache,
  IMultiTierCache,
  ICacheEntry,
  ICacheGetOptions,
  ICacheSetOptions,
  ICacheStats,
  ICacheWarmingStrategy,
  CacheTier,
  IL1CacheOptions,
  IL2CacheOptions,
  ICacheSerializer,
} from './cache.types.js';
import { LRUCache, type LRUCacheOptions } from './lru-cache.js';
import { LFUCache, type LFUCacheOptions } from './lfu-cache.js';
import { L2TagIndex, type TagPublication } from './l2-tag-index.js';
import { joinFlight } from './cache-flight.js';
import { canPromote, TimedPromotion, type Promotion } from './promotion.js';

type BufferedWrite<T> = { readonly value: T; readonly deadline: number; readonly tags?: TagPublication };
type PendingBatch<T> = { entries: Map<string, T> | undefined; tags: readonly string[] | undefined };
type PendingWrite = { key: string; tags: readonly string[] | undefined; active: boolean };

// Keep the closure out of the common uncompressed set path.
function guardedWrite(write: PendingWrite, options?: ICacheSetOptions, current?: () => boolean) {
  return { ...options, get [canPromote]() { return write.active && (!current || current()); } };
}

type TagAdmission = {
  tags: TagPublication;
  reserved: string[];
  local?: Set<string>;
};

// Only a callback in the active flush chain would wait on itself. Other
// callers can request a barrier while the callback awaits I/O.
const flushChain = new AsyncLocalStorage<ReadonlySet<symbol>>();

export interface MultiTierCacheOptions {
  l1?: IL1CacheOptions & { type?: 'lru' | 'lfu' };
  l2?: IL2CacheOptions;
  writeStrategy?: 'through' | 'back';
  /** NOT IMPLEMENTED — nothing reads this; reads are always L1 first. */
  readStrategy?: 'l1-first' | 'parallel';
  autoPromote?: boolean;
  promotionThreshold?: number;
  syncInterval?: number;
  enableStats?: boolean;
  name?: string;
  /** Tag-to-keys mapping for L2 tag invalidation (tags aren't stored in L2 by default) */
  trackL2Tags?: boolean;
  /**
   * Tell the other processes sharing this L2 to drop their L1 copies when
   * this one invalidates. Requires an adapter that implements
   * `publishInvalidation` / `subscribeInvalidation`; without one the flag is
   * inert and `isInvalidationBroadcastActive()` answers `false`.
   */
  broadcastInvalidations?: boolean;
  /** Callback for write-back durability - called when buffer is flushed */
  onWriteBackFlush?: (entries: Map<string, unknown>) => Promise<void>;
  /** Callback for write-back recovery - called on startup to recover unflushed entries */
  onWriteBackRecover?: () => Promise<Map<string, { value: unknown; ttl?: number }>>;
}

export interface IL2CacheAdapter {
  get(key: string): Promise<Buffer | Uint8Array | null>;
  set(key: string, value: Buffer | Uint8Array, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<boolean>;
  exists(key: string): Promise<boolean>;
  keys(pattern: string): Promise<string[]>;
  mget(keys: string[]): Promise<(Buffer | Uint8Array | null)[]>;
  /** Write-back can supply the remaining fractional seconds and the original
   * Unix deadline in ms. Use the deadline to include time spent in transit. */
  mset(entries: Map<string, Buffer | Uint8Array>, ttlSeconds?: number, deadlineMs?: number): Promise<void>;
  expire(key: string, ttlSeconds: number): Promise<void>;
  ttl(key: string): Promise<number>;
  /**
   * Exact synchronous deadline in epoch milliseconds, or 0 for no expiry.
   * Return -1 if absent or if the entry no longer holds the exact object
   * returned by get/mget when the caller supplies it as expected.
   */
  expiresAt?(key: string, expected?: Buffer | Uint8Array): number;
  flush(pattern?: string): Promise<void>;
  /**
   * Optional cleanup hook. Adapters that hold OS resources
   * (Redis connection, file handle, worker thread) MUST implement
   * this to release them; in-memory adapters can omit it. The
   * MultiTierCache invokes it in `dispose()`. Pre-fix this hook
   * didn't exist and Redis-backed L2 adapters leaked their
   * connection on every cache shutdown.
   */
  dispose?(): Promise<void>;

  /**
   * Optional. Broadcast one invalidation to the other processes sharing this
   * L2, so they can drop their own L1 copies.
   *
   * Deleting the shared row is not enough: L1 is per process and nobody told
   * it. `MultiTierCache.set` forwards the caller's `ttl` to L1 as well, so an
   * entry written with a five-minute TTL sits in every other process's L1 for
   * five minutes after the row it mirrors is gone. Measured on a live
   * permission cache — see `a-tag-flush-that-left-the-shared-copy.spec.ts`.
   *
   * Delivery is at most once. A message that does not arrive leaves that
   * process's L1 stale until its TTL, which is why the TTL stays the backstop
   * rather than being raised once this exists.
   */
  publishInvalidation?(message: string): Promise<void>;

  /**
   * Optional. Deliver invalidations published by other processes. Resolves to
   * the function that stops the delivery; `MultiTierCache.dispose()` calls it.
   *
   * An adapter implementing this MUST use a connection of its own: a Redis
   * connection in subscribe mode refuses ordinary commands, so sharing the
   * one the cache reads through would take the cache down.
   */
  subscribeInvalidation?(handler: (message: string) => void): Promise<() => Promise<void>>;
}

const commitMemory = Symbol('commitMemory');

export class MemoryL2Adapter implements IL2CacheAdapter {
  private store: Map<string, { value: Buffer | Uint8Array; expiresAt: number }> = new Map();

  async get(key: string): Promise<Buffer | Uint8Array | null> {
    return this.readEntry(key)?.value ?? null;
  }
  expiresAt(key: string, expected?: Buffer | Uint8Array): number {
    const entry = this.readEntry(key);
    if (!entry || (expected !== undefined && entry.value !== expected)) return -1;
    return entry.expiresAt;
  }
  private readEntry(key: string) {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt > 0 && Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry;
  }
  async set(key: string, value: Buffer | Uint8Array, ttlSeconds?: number): Promise<void> {
    this[commitMemory](key, value, ttlSeconds);
  }
  [commitMemory](key: string, value: Buffer | Uint8Array, ttlSeconds?: number): void {
    this.store.set(key, { value, expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : 0 });
  }
  async delete(key: string): Promise<boolean> {
    return this.store.delete(key);
  }
  async exists(key: string): Promise<boolean> {
    return this.readEntry(key) !== null;
  }
  async keys(pattern: string): Promise<string[]> {
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    const regex = new RegExp(`^${escaped}$`);
    return Array.from(this.store.keys()).filter((k) => regex.test(k));
  }
  async mget(keys: string[]): Promise<(Buffer | Uint8Array | null)[]> {
    if (this.get !== memoryGet) return Promise.all(keys.map((key) => this.get(key)));
    return keys.map((key) => this.readEntry(key)?.value ?? null);
  }
  async mset(entries: Map<string, Buffer | Uint8Array>, ttlSeconds?: number, deadlineMs?: number): Promise<void> {
    // Custom adapters can perform asynchronous work and reject a prefix.
    if (this.set !== memorySet) {
      for (const [key, value] of entries) {
        const ttl = deadlineMs ? (deadlineMs - Date.now()) / 1000 : ttlSeconds;
        if (deadlineMs && ttl !== undefined && ttl <= 0) await this.delete(key);
        else await this.set(key, value, ttl);
      }
      return;
    }
    // Commit an in-memory batch in one turn. Yielding per key lets the tail
    // of an older batch overwrite a newer write or resurrect a deleted key.
    if (deadlineMs && deadlineMs <= Date.now()) {
      for (const key of entries.keys()) this.store.delete(key);
      return;
    }
    const expiresAt = deadlineMs ?? (ttlSeconds ? Date.now() + ttlSeconds * 1000 : 0);
    for (const [key, value] of entries) this.store.set(key, { value, expiresAt });
  }
  async expire(key: string, ttlSeconds: number): Promise<void> {
    const entry = this.store.get(key);
    if (entry) {
      entry.expiresAt = Date.now() + ttlSeconds * 1000;
    }
  }
  async ttl(key: string): Promise<number> {
    const entry = this.store.get(key);
    if (!entry || entry.expiresAt === 0) return -1;
    return Math.max(0, Math.floor((entry.expiresAt - Date.now()) / 1000));
  }
  async flush(pattern?: string): Promise<void> {
    if (!pattern) {
      this.store.clear();
    } else {
      const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      const regex = new RegExp(`^${escaped}$`);
      for (const key of this.store.keys()) {
        if (regex.test(key)) this.store.delete(key);
      }
    }
  }
}

// Keep dispatch through overridden methods, including prototype instrumentation.
const { get: memoryGet, set: memorySet } = MemoryL2Adapter.prototype;

/** ISO 8601 date pattern for JSON reviver */
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function encodeBigInt(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? { __bigint: value.toString() } : value;
}

const defaultSerializer: ICacheSerializer = {
  serialize: (value: unknown) => {
    // Scalar JSON values cannot contain a nested bigint.
    const scalar = typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean';
    return Buffer.from(scalar ? JSON.stringify(value) : JSON.stringify(value, encodeBigInt));
  },
  deserialize: <T>(data: Buffer | Uint8Array) =>
    JSON.parse(Buffer.from(data).toString(), (_key, val) => {
      // Restore BigInt values
      if (val !== null && typeof val === 'object' && '__bigint' in val && typeof val.__bigint === 'string') {
        return BigInt(val.__bigint);
      }
      // Restore Date values from ISO strings
      if (typeof val === 'string' && ISO_DATE_RE.test(val)) {
        return new Date(val);
      }
      return val;
    }) as T,
};

export class MultiTierCache<T = unknown> implements IMultiTierCache<T> {
  private readonly l1Cache: ICache<T>;
  private readonly l2Adapter: IL2CacheAdapter;
  private readonly serializer: ICacheSerializer;
  private readonly writeStrategy: 'through' | 'back';
  private readonly autoPromote: boolean;
  private readonly promotionThreshold: number;
  private readonly enableStats: boolean;
  private readonly name: string;
  private readonly keyPrefix: string;
  private readonly defaultTtl: number;
  private readonly writeBackBuffer = new Map<string, BufferedWrite<T>>();
  private staging?: Set<Promise<void>>;
  private flushing?: { token: symbol; done: Promise<void>; snapshot: Map<string, BufferedWrite<T>> };
  private syncTimer?: NodeJS.Timeout;
  private accessCounts: Map<string, number> = new Map();
  private promotions?: Map<string, Promotion>;
  // Only active mutations are tracked. Readers never wait for an L2 write.
  // A single outstanding key needs no map insertion or tombstone.
  private activeKey?: string | undefined;
  private activeCount = 0;
  // A single batch is already indexed by key. Only overlapping batches need
  // another map to retain O(1) lookup when a later mutation supersedes a key.
  private firstBatch?: PendingBatch<T> | undefined;
  private batches?: Map<string, PendingBatch<T>>;
  private firstWrite?: PendingWrite | undefined;
  private writes?: Map<string, PendingWrite>;
  private readonly compressesL1: boolean;
  private mutations?: Map<string, number>;
  private clearing?: Set<(key: string) => boolean>;
  /**
   * Single-flight registry for `getOrSet` so concurrent callers
   * on the same key collapse to one factory invocation. Lazy —
   * only allocated when getOrSet is first invoked, keeping the
   * memory cost of MultiTierCache instances that never use
   * single-flight at zero.
   */
  private inflight?: Map<string, Promise<T>>;
  private inflightTags?: WeakMap<Promise<T>, readonly string[]>;

  private forgetTaggedLoads(tags: string[]): void {
    if (this.promotions?.size || this.accessCounts.size) {
      for (const tag of tags) {
        for (const key of this.tagLedger.keysFor(tag)) this.revokePromotion(key);
      }
    }
    if (!this.inflightTags || !this.inflight?.size || !tags.length) return;
    const removed = new Set(tags);
    for (const [key, load] of this.inflight) {
      if (this.inflightTags.get(load)?.some(tag => removed.has(tag))) this.inflight.delete(key);
    }
  }
  private l1Stats: ICacheStats;
  private l2Stats: ICacheStats;
  /** Tag-to-keys mapping for L2 (since L2 adapters don't support tags natively) */
  private readonly tagLedger = new L2TagIndex();
  private l1OnlyWrites = 0;
  private overflowing?: Set<string>;
  private checkingExpiry = false;
  private readonly trackL2Tags: boolean;
  /**
   * Identifies THIS cache instance on the invalidation channel, so a message
   * this process published is not applied to the L1 it was published from —
   * the entry is already gone there, and re-dropping it would be the only
   * thing a self-echo could do.
   */
  private readonly originId: string = `${process.pid}:${Math.random().toString(36).slice(2, 10)}`;
  private readonly broadcastInvalidations: boolean;
  /**
   * Resolves once the subscription is established or has failed. Started in
   * the constructor, which cannot await; `dispose()` awaits it so a cache
   * created and destroyed quickly does not leave a connection behind.
   */
  private subscriptionReady?: Promise<void>;
  private unsubscribeInvalidations?: () => Promise<void>;
  private readonly onWriteBackFlush?: (entries: Map<string, unknown>) => Promise<void>;
  private readonly onWriteBackRecover?: () => Promise<Map<string, { value: unknown; ttl?: number }>>;
  private readonly readyPromise: Promise<void>;

  constructor(options: MultiTierCacheOptions = {}) {
    this.writeStrategy = options.writeStrategy ?? 'through';
    this.autoPromote = options.autoPromote ?? true;
    this.promotionThreshold = options.promotionThreshold ?? 3;
    this.enableStats = options.enableStats ?? true;
    this.name = options.name ?? 'multi-tier-cache';
    this.keyPrefix = options.l2?.prefix ?? '';
    this.defaultTtl = options.l1?.ttl ?? 300;

    const l1Options: LRUCacheOptions | LFUCacheOptions = {
      maxSize: options.l1?.maxSize ?? 1000,
      ttl: options.l1?.ttl ?? 300,
      compressionThreshold: options.l1?.compressionThreshold ?? 1024,
      compressionAlgorithm: options.l1?.compressionAlgorithm ?? 'none',
      enableStats: this.enableStats,
      name: this.name + ':l1',
    };

    this.compressesL1 = l1Options.compressionAlgorithm !== 'none';
    if (options.l1?.type === 'lfu') {
      this.l1Cache = new LFUCache<T>(l1Options) as ICache<T>;
    } else {
      this.l1Cache = new LRUCache<T>(l1Options) as ICache<T>;
    }

    if (options.l2?.client && typeof (options.l2.client as IL2CacheAdapter).get === 'function') {
      this.l2Adapter = options.l2.client as IL2CacheAdapter;
    } else {
      this.l2Adapter = new MemoryL2Adapter();
    }

    this.serializer = options.l2?.serializer ?? defaultSerializer;
    this.l1Stats = this.createEmptyStats();
    this.l2Stats = this.createEmptyStats();
    this.trackL2Tags = options.trackL2Tags ?? false;
    this.broadcastInvalidations =
      (options.broadcastInvalidations ?? false) &&
      typeof this.l2Adapter.publishInvalidation === 'function' &&
      typeof this.l2Adapter.subscribeInvalidation === 'function';
    if (this.broadcastInvalidations) {
      this.subscriptionReady = this.startInvalidationSubscription();
    }
    this.onWriteBackFlush = options.onWriteBackFlush;
    this.onWriteBackRecover = options.onWriteBackRecover;

    if (options.syncInterval) {
      this.syncTimer = setInterval(() => {
        if (this.writeStrategy === 'back') {
          // Skip ticks while busy: even joining a stuck flush on every tick
          // would keep attaching listeners for as long as L2 is unavailable.
          if (this.flushing || !this.writeBackBuffer.size) return;
          void this.flushBatch().catch((err) => {
            console.warn(`[${this.name}] Write-back buffer flush failed:`, err);
          });
        } else {
          this.cleanupAccessCounts();
        }
      }, options.syncInterval);
      if (typeof this.syncTimer.unref === 'function') {
        this.syncTimer.unref();
      }
    }

    // Recover write-back buffer on startup if durability callback provided
    if (this.onWriteBackRecover) {
      this.readyPromise = this.recoverWriteBackBuffer().catch((err) => {
        console.warn(`[${this.name}] Write-back buffer recovery failed:`, err);
      });
    } else {
      this.readyPromise = Promise.resolve();
    }
  }

  /**
   * Returns a promise that resolves when the cache is fully initialized,
   * including write-back buffer recovery from durable storage.
   */
  whenReady(): Promise<void> {
    return this.readyPromise;
  }

  /**
   * Recover write-back buffer from durable storage on startup
   */
  private async recoverWriteBackBuffer(): Promise<void> {
    if (!this.onWriteBackRecover) return;
    try {
      const recovered = await this.onWriteBackRecover();
      for (const [key, { value, ttl }] of recovered) {
        await this.set(key, value as T, { ttl });
      }
    } catch {
      // Recovery failures are non-critical, continue with empty buffer
    }
  }

  private createEmptyStats(): ICacheStats {
    return {
      hits: 0,
      misses: 0,
      hitRate: 0,
      size: 0,
      memoryUsage: 0,
      evictions: 0,
      expirations: 0,
      avgGetLatency: 0,
      avgSetLatency: 0,
      createdAt: new Date(),
      lastAccessAt: new Date(),
    };
  }

  private getL2Key(key: string): string {
    return this.keyPrefix ? this.keyPrefix + key : key;
  }

  async get(key: string, options?: ICacheGetOptions): Promise<T | undefined> {
    const local = await this.readL1(key, options);
    return local === undefined ? this.readL2(key) : local;
  }

  private async readL1(key: string, options?: ICacheGetOptions): Promise<T | undefined> {
    if (options?.skipL1) return undefined;
    const value = await this.l1Cache.get(key, options);
    if (this.enableStats) {
      if (value === undefined) {
        this.l1Stats.misses++;
      } else {
        this.l1Stats.hits++;
        this.l1Stats.lastAccessAt = new Date();
      }
    }
    return value;
  }

  private revokeWrite(key: string): void {
    const write = this.firstWrite?.key === key ? this.firstWrite : this.writes?.get(key);
    if (write) write.active = false;
  }

  private revokeMatchingWrites(matches: (write: PendingWrite) => boolean): void {
    if (this.firstWrite && matches(this.firstWrite)) this.firstWrite.active = false;
    if (this.writes?.size) for (const write of this.writes.values()) if (matches(write)) write.active = false;
  }

  private revokeBatchKey(key: string): void {
    this.firstBatch?.entries?.delete(key);
    this.batches?.get(key)?.entries?.delete(key);
  }

  private beginMutation(key: string, supersedeBatch = true): void {
    // An older batch can still be waiting for L1 or preparing its wire data.
    // Only revoke unsent work. Once sent, its ACK must still be reconciled.
    if (supersedeBatch) {
      this.revokeBatchKey(key);
      this.revokeWrite(key);
    }
    if (this.activeKey === key || (this.activeKey === undefined && !this.mutations?.size)) {
      this.activeKey = key;
      this.activeCount++;
    } else {
      const pending = (this.mutations ??= new Map<string, number>());
      pending.set(key, (pending.get(key) ?? 0) + 1);
    }
    this.revokePromotion(key);
  }

  private finishMutation(key: string): void {
    if (this.activeKey === key) {
      if (--this.activeCount === 0) this.activeKey = undefined;
    } else {
      const pending = this.mutations!;
      const count = pending.get(key)!;
      if (count === 1) pending.delete(key);
      else pending.set(key, count - 1);
    }
    // A getOrSet started between the local change and the remote ACK can
    // finish for its original callers, but no later caller can join it.
    this.inflight?.delete(key);
  }

  private changing(key: string): boolean {
    if (this.activeKey === key || this.mutations?.has(key)) return true;
    if (this.writeStrategy === 'back' && this.writeBackBuffer.has(key)) return true;
    if (this.clearing?.size) {
      for (const matches of this.clearing) if (matches(key)) return true;
    }
    return false;
  }

  private retainPromotion(key: string): Promotion | undefined {
    if (this.changing(key)) return undefined;
    const tokens = (this.promotions ??= new Map<string, Promotion>());
    let token = tokens.get(key);
    if (!token) {
      token = { [canPromote]: true, readers: 0 };
      tokens.set(key, token);
    }
    token.readers++;
    return token;
  }

  private releasePromotion(key: string, token: Promotion): void {
    if (--token.readers === 0 && token[canPromote]) this.promotions!.delete(key);
  }

  private revokePromotion(key: string): void {
    const token = this.promotions?.get(key);
    if (token) {
      token[canPromote] = false;
      this.promotions!.delete(key);
    }
    if (this.accessCounts.size) this.accessCounts.delete(key);
  }

  private revokePromotions(): void {
    if (this.promotions?.size) {
      for (const token of this.promotions.values()) token[canPromote] = false;
      this.promotions.clear();
    }
    this.accessCounts.clear();
  }

  private async readL2(key: string, current?: () => boolean): Promise<T | undefined> {
    if (!this.autoPromote) return this.fetchL2(key);
    const token = this.retainPromotion(key);
    if (!token) return this.fetchL2(key);
    try {
      return await this.fetchL2(key, token, current);
    } finally {
      this.releasePromotion(key, token);
    }
  }

  private async fetchL2(key: string, token?: Promotion, current?: () => boolean): Promise<T | undefined> {
    if (this.expiredBuffered(key)) return undefined;
    let l2Data: Buffer | Uint8Array | null;
    try {
      l2Data = await this.l2Adapter.get(this.getL2Key(key));
    } catch {
      // L2 failure treated as cache miss for production resilience
      if (this.enableStats) this.l2Stats.misses++;
      return undefined;
    }
    if (l2Data === null) {
      if (this.enableStats) {
        this.l2Stats.misses++;
      }
      return undefined;
    }

    if (this.enableStats) {
      this.l2Stats.hits++;
      this.l2Stats.lastAccessAt = new Date();
    }
    const value = this.serializer.deserialize<T>(l2Data);

    if (token?.[canPromote] && (!current || current())) {
      const accessCount = (this.accessCounts.get(key) ?? 0) + 1;
      this.accessCounts.set(key, accessCount);
      if (accessCount >= this.promotionThreshold) {
        this.accessCounts.delete(key);
        await this.copyToL1(key, value, l2Data, token);
      }
      // Amortized cleanup — pre-fix this map could grow without
      // bound when `syncInterval` was 0 (no timer) or when the
      // sync timer was slow relative to read traffic. Running the
      // O(N log N) sort only when size crosses the cap means the
      // steady-state cost is a single size comparison per read.
      if (this.accessCounts.size > MultiTierCache.MAX_ACCESS_COUNTS) {
        this.cleanupAccessCounts();
      }
    }
    return value;
  }

  set(key: string, value: T, options?: ICacheSetOptions): Promise<void> {
    this.inflight?.delete(key);
    return this.trackWrite(this.store(key, value, options));
  }

  private async store(key: string, value: T, options?: ICacheSetOptions, current?: () => boolean): Promise<void> {
    this.beginMutation(key, false);
    let reserved: TagPublication | undefined;
    let local: Set<string> | undefined;
    const write: PendingWrite = { key, tags: options?.tags, active: true };
    try {
      const ttl = options?.ttl ?? this.defaultTtl;
      const deadline = this.writeStrategy === 'back' && ttl > 0 ? Date.now() + ttl * 1000 : 0;
      const predecessor = this.trackL2Tags && !options?.tags?.length ? this.tagLedger.current(key) : undefined;
      if (this.trackL2Tags && !options?.skipL2) {
        if (this.overflowing?.has(key)) throw Error('L2 tag overflow removal in progress');
        if (options?.tags?.length) {
          const tags = this.tagLedger.snapshot(options.tags, key);
          if (this.tagLedger.reserve(key, tags)) reserved = tags;
          else {
            local = new Set([key]);
            (this.overflowing ??= new Set()).add(key);
            this.checkLocalOnly(local);
          }
        }
      }
      // Only admitted writes can displace an older owner. Compression and
      // capacity checks can yield before either tier receives the value.
      this.revokeWrite(key);
      this.revokeBatchKey(key);
      if (this.firstWrite?.key === key || (!this.firstWrite && !this.writes?.size)) this.firstWrite = write;
      else (this.writes ??= new Map()).set(key, write);
      if (local) {
        await this.prepareLocalOnly(local);
        if (!write.active || (current && !current())) return;
      }
      const guarded = this.compressesL1 ? guardedWrite(write, options, current) : options;
      await this.l1Cache.set(key, value, guarded);
      if (!write.active || options?.skipL2 || (current && !current())) return;
      if (local) {
        this.l1OnlyWrites++;
        return;
      }

      if (this.writeStrategy === 'through') {
        try {
          const bytes = this.serializer.serialize(value);
          if (!write.active) return;
          // Memory commits synchronously. Publish its tags in the same turn,
          // preserving async dispatch for instrumented and custom adapters.
          const shared = this.getL2Key(key);
          if (this.l2Adapter instanceof MemoryL2Adapter && this.l2Adapter.set === memorySet)
            this.l2Adapter[commitMemory](shared, bytes, ttl);
          else await this.l2Adapter.set(shared, bytes, ttl);
        } catch (err) {
          // A missing acknowledgement does not prove which version survived.
          if (reserved) this.tagLedger.publish(key, reserved, true);
          this.l2Stats.evictions++;
          if (process.env['NODE_ENV'] !== 'test') {
            console.warn(`[${this.name}] L2 write failed for key "${key}", L1-leads policy active:`, err);
          }
          return;
        }
      } else {
        this.writeBackBuffer.set(key, { value, deadline, tags: reserved });
      }
      if (reserved) this.tagLedger.publish(key, reserved, this.writeStrategy === 'back');
      else if (this.writeStrategy === 'through') this.tagLedger.forgetIfUnchanged(key, predecessor);
    } finally {
      if (this.firstWrite === write) this.firstWrite = undefined;
      else if (this.writes?.get(key) === write) this.writes.delete(key);
      if (reserved) this.tagLedger.release(key);
      if (local) this.overflowing!.delete(key);
      this.finishMutation(key);
    }
  }

  private reserveTags(keys: Iterable<string>, input: string[], firstKey?: string): TagAdmission {
    const tags = this.tagLedger.snapshot(input, firstKey);
    const admission: TagAdmission = { tags, reserved: [] };
    for (const key of keys) {
      if (this.tagLedger.reserve(key, tags)) {
        admission.reserved.push(key);
      } else {
        (admission.local ??= new Set()).add(key);
        (this.overflowing ??= new Set()).add(key);
      }
    }
    return admission;
  }

  private releaseTags(admission: TagAdmission): void {
    for (const key of admission.reserved) this.tagLedger.release(key);
    if (admission.local) for (const key of admission.local) this.overflowing!.delete(key);
  }

  private checkLocalOnly(keys: Set<string>): void {
    // No speculative eviction. L1-only writes are safe only after removing
    // any preceding shared value for these exact keys.
    for (const key of keys) {
      const pending = this.activeKey === key ? this.activeCount : this.mutations?.get(key);
      if (pending !== 1 || this.writeBackBuffer.has(key))
        throw Error('L2 tag capacity reached during a pending write; finish the write and retry');
    }
  }

  private async prepareLocalOnly(keys: Set<string>): Promise<void> {
    for (const key of keys) {
      await this.deleteShared(this.getL2Key(key));
      this.tagLedger.publish(key);
    }
    // Bound expiry probes even if the adapter stalls. Reuse the capacity on
    // the next request, never reclassify this batch midway through a write.
    if (!this.checkingExpiry) {
      const key = this.tagLedger.candidate();
      if (key === undefined || this.changing(key)) return;
      const current = this.tagLedger.current(key);
      this.checkingExpiry = true;
      try {
        if (!await this.l2Adapter.exists(this.getL2Key(key)) && !await this.l1Cache.has(key)
          && this.tagLedger.current(key) === current && !this.changing(key)) {
          this.revokePromotion(key);
          this.tagLedger.publish(key);
        }
      } catch {
        // An unavailable adapter is not proof of expiration.
      } finally {
        this.checkingExpiry = false;
      }
    }
  }

  private async deleteShared(shared: string): Promise<boolean> {
    const deleted = await this.l2Adapter.delete(shared);
    if (!deleted && this.trackL2Tags && await this.l2Adapter.exists(shared))
      throw Error('The previous shared value could not be removed');
    return deleted;
  }

  /**
   * Atomic fetch-or-compute. Eliminates the has-then-get TOCTOU
   * window described on `ICache.has`. Concurrent callers on the
   * same key are single-flighted: only one factory invocation
   * runs per key, the others await its result. Single-flight
   * survives factory throws — the in-flight promise is cleared
   * on rejection so a subsequent caller gets a fresh attempt
   * instead of an already-rejected cached promise.
   */
  async getOrSet(
    key: string,
    factory: () => Promise<T> | T,
    options?: ICacheSetOptions
  ): Promise<T> {
    // Check L1 per caller (including skipL1), then coalesce the remote
    // read itself. A mutation can detach the flight while L2 is pending.
    const readOptions = options as ICacheGetOptions | undefined;
    const local = await this.readL1(key, readOptions);
    if (local !== undefined) return local;
    // In-flight registry — created lazily to avoid the field
    // overhead on caches that never call getOrSet.
    const inflight = (this.inflight ??= new Map<string, Promise<T>>());
    return joinFlight(inflight, key, async current => {
      const canFill = !this.changing(key);
      if (options?.tags?.length) {
        (this.inflightTags ??= new WeakMap()).set(inflight.get(key)!, options.tags);
      }
      const cached = await this.readL2(key, current);
      if (cached !== undefined) return cached;
      if (!current()) {
        // Prefer a concurrent write over reloading the origin. After a
        // delete we still owe existing waiters a result, but cannot store it.
        const fresh = readOptions?.skipL1 ? await this.readL2(key, current) : await this.readL1(key, readOptions);
        if (fresh !== undefined) return fresh;
      }
      const value = await factory();
      if (canFill && current()) await this.trackWrite(this.store(key, value, options, current));
      return value;
    });
  }

  async has(key: string): Promise<boolean> {
    if (await this.l1Cache.has(key)) return true;
    if (this.expiredBuffered(key)) return false;
    try {
      return await this.l2Adapter.exists(this.getL2Key(key));
    } catch {
      return false; // L2 failure treated as miss
    }
  }
  // Until the buffer is acknowledged, a miss in L1 must not uncover an
  // older L2 value when the replacement's original lifetime has ended.
  private expiredBuffered(key: string): boolean {
    if (this.writeStrategy !== 'back') return false;
    const deadline = this.writeBackBuffer.get(key)?.deadline;
    return !!deadline && deadline <= Date.now();
  }

  private discardBuffered(key: string): void {
    // A later write of this key cannot re-authorize an invalidated snapshot.
    this.flushing?.snapshot.delete(key);
    this.writeBackBuffer.delete(key);
  }

  async delete(key: string): Promise<boolean> {
    this.inflight?.delete(key);
    this.beginMutation(key);
    try {
      this.discardBuffered(key);
      const indexed = this.tagLedger.current(key);
      const l1Del = await this.l1Cache.delete(key);
      let l2Del = false;
      try {
        l2Del = await this.deleteShared(this.getL2Key(key));
        this.tagLedger.forgetIfUnchanged(key, indexed);
      } catch {
        // L2 failure during delete is non-critical
      }
      await this.broadcast({ k: key });
      return l1Del || l2Del;
    } finally {
      this.finishMutation(key);
    }
  }

  private clearMask(pattern?: string | RegExp, sharedOnly = false): (key: string) => boolean {
    if (!pattern) return () => true;
    if (pattern instanceof RegExp) {
      const re = new RegExp(pattern);
      return key => {
        re.lastIndex = 0;
        return re.test(key);
      };
    }
    // L1 accepts a regular expression string, L2 uses a glob.
    const local = new RegExp(pattern);
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    const remote = new RegExp(`^${escaped}$`);
    return key => (!sharedOnly && local.test(key)) || remote.test(key);
  }

  async clear(pattern?: string | RegExp): Promise<void> {
    const matches = this.clearMask(pattern);
    this.revokeMatchingWrites(write => matches(write.key));
    const first = this.firstBatch?.entries;
    if (first) for (const key of first.keys()) if (matches(key)) first.delete(key);
    if (this.batches?.size) {
      for (const [key, owner] of this.batches) if (matches(key)) owner.entries?.delete(key);
    }
    const clearing = (this.clearing ??= new Set());
    clearing.add(matches);
    try {
      // L1 patterns and L2 glob matching can differ. Do not let any pending
      // factory repopulate an entry this clear could remove in either tier.
      // Drop only queued writes already present at the invalidation boundary.
      // A slow flush must not discard a new write or an unrelated tag.
      if (pattern) {
        if (this.inflight?.size) {
          for (const key of this.inflight.keys()) if (matches(key)) this.inflight.delete(key);
        }
        for (const key of this.writeBackBuffer.keys()) if (matches(key)) this.discardBuffered(key);
      } else {
        this.inflight?.clear();
        this.flushing?.snapshot.clear();
        this.writeBackBuffer.clear();
      }
      const cleared = this.trackL2Tags ? this.tagLedger.captureClear(this.clearMask(pattern, true)) : undefined;
      this.revokePromotions();
      await this.l1Cache.clear(pattern);
      try {
        // For RegExp patterns, match L2 keys directly; for strings, use glob pattern
        if (pattern instanceof RegExp) {
          const allKeys = await this.l2Adapter.keys(this.keyPrefix + '*');
          for (const k of allKeys) {
            const shortKey = k.startsWith(this.keyPrefix) ? k.slice(this.keyPrefix.length) : k;
            if (matches(shortKey)) {
              await this.deleteShared(k);
            }
          }
        } else {
          await this.l2Adapter.flush(this.keyPrefix + (pattern ?? '*'));
        }
        cleared?.();
      } catch {
        // L2 failure during clear is non-critical
      }
      // A pattern is not carried: the subscriber clears its whole L1 rather
      // than re-deriving which keys matched. Over-dropping costs a re-read;
      // under-dropping is the defect this exists to close.
      await this.broadcast({ c: true });
    } finally {
      clearing.delete(matches);
      if (this.inflight?.size) {
        for (const key of this.inflight.keys()) if (matches(key)) this.inflight.delete(key);
      }
    }
  }

  async invalidateByTags(tags: string[]): Promise<number> {
    this.forgetTaggedLoads(tags);
    if (tags.length && (this.firstBatch?.entries || this.batches?.size || this.firstWrite || this.writes?.size)) {
      const removed = new Set(tags);
      this.revokeMatchingWrites(write => !!write.tags?.some(tag => removed.has(tag)));
      const owners = new Set(this.batches?.values());
      if (this.firstBatch) owners.add(this.firstBatch);
      for (const owner of owners) {
        if (owner.entries && owner.tags?.some(tag => removed.has(tag))) owner.entries.clear();
      }
    }
    // Fence the entire affected set before the first asynchronous L1 eviction.
    let l2Count = 0;
    const keysToDelete = new Map<string, TagPublication | undefined>();
    if (this.trackL2Tags) {
      for (const tag of tags) {
        for (const key of this.tagLedger.keysFor(tag)) {
          keysToDelete.set(key, this.tagLedger.current(key));
        }
      }
    }

    for (const key of keysToDelete.keys()) {
      this.inflight?.delete(key);
      this.discardBuffered(key);
      this.beginMutation(key);
    }
    try {
      let l1Count = await this.l1Cache.invalidateByTags(tags);
      // A value already promoted out of L2 carries no tags. Evict it by
      // the indexed key as well, before waiting for the remote adapter.
      for (const key of keysToDelete.keys()) {
        if (await this.l1Cache.delete(key)) l1Count++;
      }
      for (const [key, indexed] of keysToDelete) {
        if (this.tagLedger.current(key) !== indexed && !this.writeBackBuffer.has(key)) continue;
        let deleted = false;
        try {
          deleted = await this.deleteShared(this.getL2Key(key));
          this.tagLedger.forgetIfUnchanged(key, indexed);
        } catch {
          // L2 failure during tag invalidation is non-critical
        }
        if (deleted) l2Count++;
      }

      // BOTH, and neither alone is enough.
      //
      // Tags do not survive the trip through L2: the store holds the serialised
      // value and nothing else, so an entry another process PROMOTED out of L2
      // sits in its L1 untagged, and a tag flush there finds nothing. The keys
      // cover those. And the tags cover what that process wrote itself, which
      // does carry them and may not be in this process's index at all — the
      // index only knows what THIS process cached.
      await this.broadcast({ t: tags, k: [...keysToDelete.keys()] });

      return l1Count + l2Count;
    } finally {
      for (const key of keysToDelete.keys()) this.finishMutation(key);
    }
  }

  async getMany(keys: string[]): Promise<Map<string, T | undefined>> {
    const results = new Map<string, T | undefined>();
    if (keys.length === 0) return results;

    // Parallel L1 lookups - 50-70% faster for multi-key operations
    const l1Results = await Promise.all(
      keys.map(async (key) => {
        const value = await this.l1Cache.get(key, { touch: false });
        return [key, value] as const;
      })
    );

    const l2Keys: string[] = [];
    const keyMapping = new Map<string, string>();

    for (const [key, value] of l1Results) {
      if (value !== undefined || this.expiredBuffered(key)) {
        results.set(key, value);
      } else {
        const l2Key = this.getL2Key(key);
        l2Keys.push(l2Key);
        keyMapping.set(l2Key, key);
      }
    }

    if (l2Keys.length > 0) {
      // Never turn an MGET into one TTL round trip per key. Without
      // snapshot metadata the values can still be returned to the caller.
      const tokens: (Promotion | undefined)[] | undefined = this.autoPromote && this.l2Adapter.expiresAt
        ? l2Keys.map((key) => this.retainPromotion(keyMapping.get(key)!))
        : undefined;
      try {
        let l2Results: (Buffer | Uint8Array | null)[];
        try {
          l2Results = await this.l2Adapter.mget(l2Keys);
        } catch {
          for (const key of l2Keys) results.set(keyMapping.get(key)!, undefined);
          return results;
        }
        for (let i = 0; i < l2Keys.length; i++) {
          const key = keyMapping.get(l2Keys[i]!)!;
          const data = l2Results[i];
          if (data == null) {
            results.set(key, undefined);
            continue;
          }
          const value = this.serializer.deserialize<T>(data);
          results.set(key, value);
          const token = tokens?.[i];
          if (tokens && token?.[canPromote]) {
            tokens[i] = undefined;
            void this.promoteBatchEntry(key, value, data, token);
          }
        }
      } finally {
        // Misses, revoked reads and errors have no outstanding L1 write.
        tokens?.forEach((token, i) => {
          if (token) this.releasePromotion(keyMapping.get(l2Keys[i]!)!, token);
        });
      }
    }
    return results;
  }

  private async copyToL1(key: string, value: T, bytes: Uint8Array, token: Promotion): Promise<boolean> {
    if (!token[canPromote]) return false;
    const shared = this.getL2Key(key);
    let deadline: number;
    try {
      if (this.l2Adapter.expiresAt) {
        deadline = this.l2Adapter.expiresAt(shared, bytes);
      } else {
        // A remote TTL is relative to the read, not to arrival of its reply.
        const requested = Date.now();
        const ttl = await this.l2Adapter.ttl(shared);
        if (ttl === -1) deadline = 0;
        else if (ttl > 0) deadline = requested + ttl * 1000;
        else return false;
      }
    } catch {
      // Reading the data succeeded but we cannot justify caching it.
      return false;
    }
    if (!token[canPromote] || !Number.isFinite(deadline) || (deadline !== 0 && deadline <= Date.now())) return false;
    const write = deadline ? new TimedPromotion(token, deadline, this.defaultTtl) : token;
    await this.l1Cache.set(key, value, write);
    return write[canPromote];
  }

  private async promoteBatchEntry(key: string, value: T, bytes: Uint8Array, token: Promotion): Promise<void> {
    try {
      await this.copyToL1(key, value, bytes, token);
    } catch {
      // A failed promotion cannot change the L2 value already returned.
    } finally {
      // One slow compression must not retain the rest of the batch.
      this.releasePromotion(key, token);
    }
  }

  setMany(entries: Map<string, T>, options?: ICacheSetOptions): Promise<void> {
    return this.trackWrite(this.storeMany(entries, options));
  }

  private async storeMany(entries: Map<string, T>, options?: ICacheSetOptions): Promise<void> {
    // The caller may reuse its map before the adapter responds.
    const batch = new Map(entries);
    const keys = Array.from(batch.keys());
    let pending: Map<string, PendingBatch<T>> | undefined;
    if (options?.tags) options = { ...options, tags: options.tags.slice() };
    const owner: PendingBatch<T> = { entries: batch, tags: options?.tags };
    let admission: TagAdmission | undefined;
    let previous: Map<string, TagPublication> | undefined;
    for (const key of keys) {
      this.inflight?.delete(key);
      this.beginMutation(key, false);
      if (this.trackL2Tags && this.writeStrategy === 'through' && !options?.skipL2 && !options?.tags?.length) {
        const known = this.tagLedger.current(key);
        if (known) (previous ??= new Map()).set(key, known);
      }
    }
    try {
      const ttl = options?.ttl ?? this.defaultTtl;
      const deadline = this.writeStrategy === 'back' && ttl > 0 ? Date.now() + ttl * 1000 : 0;
      if (this.trackL2Tags && !options?.skipL2) {
        if (this.overflowing?.size) {
          for (const key of batch.keys()) if (this.overflowing.has(key)) throw Error('L2 tag overflow removal in progress');
        }
        if (options?.tags?.length) admission = this.reserveTags(keys, options.tags, keys[0]);
        if (admission?.local) this.checkLocalOnly(admission.local);
      }
      // Do not revoke admitted work when a conflicting replacement is
      // refused at capacity. Install ownership before the first await.
      if (this.firstWrite || this.writes?.size) for (const key of keys) this.revokeWrite(key);
      if (!this.firstBatch?.entries && !this.batches?.size) {
        this.firstBatch = owner;
      } else {
        pending = (this.batches ??= new Map<string, PendingBatch<T>>());
        for (const key of keys) {
          this.revokeBatchKey(key);
          pending.set(key, owner);
        }
      }
      if (admission?.local) await this.prepareLocalOnly(admission.local);
      if (this.compressesL1) {
        // Compression can yield independently for each key. Reuse the L1
        // commit guard without allocating per-key options on the common path.
        await Promise.all(Array.from(batch, ([key, value]) => {
          const guarded = {
            ...options,
            get [canPromote]() { return owner.entries?.has(key) === true; },
          };
          return this.l1Cache.set(key, value, guarded);
        }));
      } else {
        await this.l1Cache.setMany(batch, options);
      }
      if (options?.skipL2) return;
      if (admission?.local) {
        for (const key of admission.local) if (batch.has(key)) this.l1OnlyWrites++;
      }
      if (this.writeStrategy === 'through') {
        const l2Entries = new Map<string, Buffer | Uint8Array>();
        for (const [key, value] of batch) {
          if (!admission?.local?.has(key)) l2Entries.set(this.getL2Key(key), this.serializer.serialize(value));
        }
        // A user serializer can itself issue a newer write while encoding.
        if (batch.size !== keys.length) {
          for (const key of keys) if (!batch.has(key)) l2Entries.delete(this.getL2Key(key));
        }
        owner.entries = undefined;
        try {
          if (l2Entries.size) await this.l2Adapter.mset(l2Entries, ttl);
        } catch (error) {
          // An adapter can acknowledge only a prefix of a batch.
          if (admission) {
            for (const key of admission.reserved) {
              if (batch.has(key)) this.tagLedger.publish(key, admission.tags, true);
            }
          }
          throw error;
        }
      } else {
        for (const [key, value] of batch) {
          if (!admission?.local?.has(key)) this.writeBackBuffer.set(key, { value, deadline, tags: admission?.tags });
        }
      }
      if (admission) {
        for (const key of admission.reserved) {
          if (batch.has(key)) this.tagLedger.publish(key, admission.tags, this.writeStrategy === 'back');
        }
      } else if (previous) {
        for (const [key, prior] of previous) if (batch.has(key)) this.tagLedger.forgetIfUnchanged(key, prior);
      }
    } finally {
      // Promise.all may reject while a sibling is still compressing.
      owner.entries = undefined;
      if (admission) this.releaseTags(admission);
      if (this.firstBatch === owner) this.firstBatch = undefined;
      for (const key of keys) {
        if (pending?.get(key) === owner) pending.delete(key);
        this.finishMutation(key);
      }
    }
  }

  getStats(): ICacheStats {
    const l1 = this.l1Cache.getStats();
    return {
      hits: l1.hits + this.l2Stats.hits,
      misses: l1.misses + this.l2Stats.misses,
      hitRate:
        (l1.hits + this.l2Stats.hits) / Math.max(1, l1.hits + l1.misses + this.l2Stats.hits + this.l2Stats.misses),
      size: l1.size,
      memoryUsage: l1.memoryUsage,
      evictions: l1.evictions + this.l2Stats.evictions,
      expirations: l1.expirations + this.l2Stats.expirations,
      avgGetLatency: (l1.avgGetLatency + this.l2Stats.avgGetLatency) / 2,
      avgSetLatency: (l1.avgSetLatency + this.l2Stats.avgSetLatency) / 2,
      createdAt: l1.createdAt,
      lastAccessAt: new Date(Math.max(l1.lastAccessAt.getTime(), this.l2Stats.lastAccessAt.getTime())),
      l1,
      l2: this.l2Stats,
    };
  }

  resetStats(): void {
    this.l1Cache.resetStats();
    this.l2Stats = this.createEmptyStats();
  }

  async getEntry(key: string): Promise<ICacheEntry<T> | undefined> {
    const l1Entry = await this.l1Cache.getEntry(key);
    if (l1Entry) return l1Entry;
    if (this.expiredBuffered(key)) return undefined;
    try {
      const l2Data = await this.l2Adapter.get(this.getL2Key(key));
      if (l2Data === null) return undefined;
      const value = this.serializer.deserialize<T>(l2Data);
      const ttl = await this.l2Adapter.ttl(this.getL2Key(key));
      return {
        key,
        value,
        meta: {
          createdAt: Date.now(),
          lastAccessAt: Date.now(),
          expiresAt: ttl > 0 ? Date.now() + ttl * 1000 : 0,
          accessCount: 0,
          size: l2Data.length,
          compressed: false,
        },
      };
    } catch {
      return undefined; // L2 failure treated as miss
    }
  }

  async keys(pattern?: string | RegExp): Promise<string[]> {
    const l1Keys = await this.l1Cache.keys(pattern);
    const patternStr = pattern instanceof RegExp ? pattern.source : (pattern ?? '*');
    const l2Keys = await this.l2Adapter.keys(this.keyPrefix + patternStr);
    const allKeys = new Set([...l1Keys, ...l2Keys.map((k) => (this.keyPrefix ? k.slice(this.keyPrefix.length) : k))]);
    return Array.from(allKeys);
  }

  async size(): Promise<number> {
    return this.l1Cache.size();
  }
  async warm(strategies?: ICacheWarmingStrategy[]): Promise<void> {
    await this.l1Cache.warm(strategies);
  }
  partition(name: string): ICache<T> {
    return this.l1Cache.partition(name);
  }

  async dispose(): Promise<void> {
    this.assertOutsideFlush();
    this.inflight?.clear();
    this.revokePromotions();
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      // Defensive: drop the timer ref so a double-dispose doesn't
      // try to clear an already-cleared handle (no-op but tidy).
      this.syncTimer = undefined;
    }
    await this.flushWriteBackBuffer();
    // Release L2 resources BEFORE L1 — readers that race the
    // shutdown may still hit L1 after L2 closes, which is safe;
    // the inverse (L1 closed, L2 still open) would leave a window
    // where a get() falls through to a live L2 with no L1 to
    // populate, costing a network round-trip for nothing.
    // Before the adapter closes: the unsubscribe runs through it.
    if (this.subscriptionReady) {
      await this.subscriptionReady;
      if (this.unsubscribeInvalidations) {
        try {
          await this.unsubscribeInvalidations();
        } catch {
          // Already gone, or the connection died first.
        }
        this.unsubscribeInvalidations = undefined;
      }
    }
    if (this.l2Adapter.dispose) {
      await this.l2Adapter.dispose();
    }
    await this.l1Cache.dispose();
  }

  getL1(): ICache<T> {
    return this.l1Cache;
  }

  getL2(): ICache<T> {
    const adapter = this.l2Adapter;
    const serializer = this.serializer;
    const keyPrefix = this.keyPrefix;
    return {
      get: async (key) => {
        const data = await adapter.get(keyPrefix + key);
        return data ? serializer.deserialize<T>(data) : undefined;
      },
      set: async (key, value, options) => {
        await adapter.set(keyPrefix + key, serializer.serialize(value), options?.ttl);
      },
      has: async (key) => adapter.exists(keyPrefix + key),
      delete: async (key) => adapter.delete(keyPrefix + key),
      clear: async (pattern) => {
        const p = pattern instanceof RegExp ? pattern.source : (pattern ?? '*');
        await adapter.flush(keyPrefix + p);
      },
      invalidateByTags: async () => 0,
      getMany: async (keys) => {
        const prefixedKeys = keys.map((k) => keyPrefix + k);
        const results = await adapter.mget(prefixedKeys);
        const map = new Map<string, T | undefined>();
        for (let i = 0; i < keys.length; i++) {
          const data = results[i];
          map.set(keys[i]!, data ? serializer.deserialize<T>(data) : undefined);
        }
        return map;
      },
      setMany: async (entries, options) => {
        const prefixedEntries = new Map<string, Buffer | Uint8Array>();
        for (const [key, value] of entries) {
          prefixedEntries.set(keyPrefix + key, serializer.serialize(value));
        }
        await adapter.mset(prefixedEntries, options?.ttl);
      },
      getStats: () => this.l2Stats,
      resetStats: () => {
        this.l2Stats = this.createEmptyStats();
      },
      getEntry: async () => undefined,
      keys: async (pattern) => {
        const p = pattern instanceof RegExp ? pattern.source : (pattern ?? '*');
        const keys = await adapter.keys(keyPrefix + p);
        return keys.map((k) => k.slice(keyPrefix.length));
      },
      size: async () => (await adapter.keys(keyPrefix + '*')).length,
      warm: async () => {},
      partition: () => this.getL2(),
      dispose: async () => {},
    };
  }

  async promote(key: string): Promise<boolean> {
    const token = this.retainPromotion(key);
    if (!token) return false;
    try {
      const data = await this.l2Adapter.get(this.getL2Key(key));
      if (data === null || !token[canPromote]) return false;
      return await this.copyToL1(key, this.serializer.deserialize<T>(data), data, token);
    } finally {
      this.releasePromotion(key, token);
    }
  }

  async demote(key: string): Promise<boolean> {
    const l1Entry = await this.l1Cache.getEntry(key);
    if (!l1Entry) return false;
    const serialized = this.serializer.serialize(l1Entry.value);
    const ttl = l1Entry.meta.expiresAt > 0 ? Math.ceil((l1Entry.meta.expiresAt - Date.now()) / 1000) : this.defaultTtl;
    if (this.trackL2Tags && this.changing(key)) return false;
    const admission = this.trackL2Tags && l1Entry.meta.tags?.length
      ? this.reserveTags([key], l1Entry.meta.tags) : undefined;
    this.beginMutation(key);
    try {
      if (admission?.local) return false;
      try {
        await this.l2Adapter.set(this.getL2Key(key), serialized, ttl);
      } catch (error) {
        if (admission) this.tagLedger.publish(key, admission.tags, true);
        throw error;
      }
      if (admission) this.tagLedger.publish(key, admission.tags);
      await this.l1Cache.delete(key);
      return true;
    } finally {
      if (admission) this.releaseTags(admission);
      this.finishMutation(key);
    }
  }

  async sync(): Promise<void> {
    this.assertOutsideFlush();
    await this.flushWriteBackBuffer();
  }
  getTierStats(tier: CacheTier): ICacheStats {
    return tier === 'l1' ? this.l1Cache.getStats() : this.l2Stats;
  }

  private trackWrite(operation: Promise<void>): Promise<void> {
    if (this.writeStrategy !== 'back') return operation;
    const staging = (this.staging ??= new Set());
    staging.add(operation);
    return operation.finally(() => {
      staging.delete(operation);
    });
  }

  private assertOutsideFlush(): void {
    if (this.flushing && flushChain.getStore()?.has(this.flushing.token)) {
      throw new Error('Cannot sync or dispose a cache from its own write-back callback');
    }
  }

  private async flushWriteBackBuffer(): Promise<void> {
    // L1 compression may still be in progress. Wait only for writes already
    // started, then join the active batch and flush any intervening entries.
    if (this.staging?.size) await Promise.all([this.flushing?.done, ...this.staging]);
    if (this.flushing) await this.flushing.done;
    if (this.writeBackBuffer.size) await this.flushBatch();
  }

  private flushBatch(): Promise<void> {
    if (this.flushing) return this.flushing.done;
    const snapshot = new Map(this.writeBackBuffer);
    const token = Symbol();
    const chain = new Set(flushChain.getStore()).add(token);
    // Publish ownership before invoking the durability hook or L2 adapter.
    const done = Promise.resolve()
      .then(() => flushChain.run(chain, () => this.writeSnapshot(snapshot)))
      .finally(() => {
        this.flushing = undefined;
      });
    this.flushing = { token, done, snapshot };
    return done;
  }

  private async writeSnapshot(snapshot: ReadonlyMap<string, BufferedWrite<T>>): Promise<void> {
    if (this.onWriteBackFlush) {
      const rawEntries = new Map<string, unknown>();
      for (const [key, { value }] of snapshot) rawEntries.set(key, value);
      await this.onWriteBackFlush(rawEntries);
    }

    // Keep a single deadline batch in its existing snapshot. Only mixed
    // lifetimes need a second key index.
    const groups = new Map<number, string[] | undefined>();
    let first: number | undefined;
    for (const [key, { deadline }] of snapshot) {
      if (first === undefined) {
        first = deadline;
        groups.set(first, undefined);
      }
      if (first === deadline) continue;
      const group = groups.get(deadline);
      if (group) group.push(key);
      else groups.set(deadline, [key]);
    }
    let expired: Set<number> | undefined;
    for (const [deadline, keys] of groups) {
      const entries = new Map<string, Buffer | Uint8Array>();
      if (!deadline || deadline > Date.now()) {
        const before = snapshot.size;
        if (!keys) {
          for (const [key, item] of snapshot) {
            if (item.deadline === deadline) entries.set(this.getL2Key(key), this.serializer.serialize(item.value));
          }
        } else {
          for (const key of keys) {
            const item = snapshot.get(key);
            if (item) entries.set(this.getL2Key(key), this.serializer.serialize(item.value));
          }
        }
        // User serialization can invalidate even an earlier key in this group.
        if (snapshot.size !== before) {
          for (const key of entries.keys()) if (!snapshot.has(key.slice(this.keyPrefix.length))) entries.delete(key);
        }
      }
      const ttl = deadline ? (deadline - Date.now()) / 1000 : 0;
      if (deadline && ttl <= 0) {
        // A zero TTL would make the stale write immortal. Remove the older
        // shared copy instead, preserving retries if deletion fails.
        (expired ??= new Set()).add(deadline);
        for (const key of keys ?? snapshot.keys()) {
          if (snapshot.get(key)?.deadline === deadline) await this.deleteShared(this.getL2Key(key));
        }
      } else if (entries.size) {
        await this.l2Adapter.mset(entries, ttl, deadline);
      }
    }

    // A failed batch remains retryable. A replacement, even with identical
    // value and TTL, belongs to a later batch and needs its own acknowledgement.
    for (const [key, entry] of snapshot) {
      if (this.writeBackBuffer.get(key) === entry) {
        this.writeBackBuffer.delete(key);
        if (this.trackL2Tags) this.tagLedger.publish(key, expired?.has(entry.deadline) ? undefined : entry.tags);
        this.inflight?.delete(key);
      }
    }

    // Issue 4: Clean up accessCounts for promoted keys during periodic sync
    this.cleanupAccessCounts();
  }

  /** Max entries in accessCounts map before eviction */
  private static readonly MAX_ACCESS_COUNTS = 10_000;

  /**
   * Clean up accessCounts map to prevent unbounded growth.
   * Removes entries that have been promoted and enforces a max size limit.
   */
  private cleanupAccessCounts(): void {
    if (this.accessCounts.size <= MultiTierCache.MAX_ACCESS_COUNTS) return;

    // Evict entries with lowest counts first (least likely to be promoted soon)
    const entries = Array.from(this.accessCounts.entries()).sort((a, b) => a[1] - b[1]);
    const toRemove = entries.length - MultiTierCache.MAX_ACCESS_COUNTS;
    for (let i = 0; i < toRemove; i++) {
      this.accessCounts.delete(entries[i]![0]);
    }
  }

  /** Counts unique live pairs, charged reservations and capacity fallbacks. */
  getL2TagStats() {
    return { ...this.tagLedger.stats, l1OnlyWrites: this.l1OnlyWrites };
  }

  /**
   * What travels on the channel. Deliberately small and self-describing:
   * `o` names the publisher, `n` the cache (several caches can share one L2
   * prefix and must not drop each other's keys), and exactly one of `k`
   * (a key), `t` (tags) or `c` (a clear) says what to forget.
   */
  private async broadcast(payload: { k?: string | string[]; t?: string[]; c?: true }): Promise<void> {
    if (!this.broadcastInvalidations || !this.l2Adapter.publishInvalidation) return;
    try {
      await this.l2Adapter.publishInvalidation(
        JSON.stringify({ o: this.originId, n: this.name, ...payload }),
      );
    } catch {
      // A broadcast that does not go out leaves the other L1s stale until
      // their TTL — the same place they were before this existed. It must
      // never fail the invalidation that the caller asked for.
    }
  }

  private async startInvalidationSubscription(): Promise<void> {
    try {
      this.unsubscribeInvalidations = await this.l2Adapter.subscribeInvalidation!((message) => {
        void this.applyRemoteInvalidation(message);
      });
    } catch {
      // Redis unreachable at construction. The cache still works; the TTL is
      // the bound on a stale L1, as it was before.
    }
  }

  /**
   * L1 ONLY. The publisher already removed the shared row; deleting it a
   * second time from every subscriber would turn one invalidation into N
   * round trips against the store that is already correct.
   */
  private async applyRemoteInvalidation(message: string): Promise<void> {
    let payload: { o?: unknown; n?: unknown; k?: unknown; t?: unknown; c?: unknown };
    try {
      payload = JSON.parse(message) as typeof payload;
    } catch {
      return; // Not ours to interpret.
    }
    if (typeof payload !== 'object' || payload === null) return;
    if (payload.o === this.originId) return; // Our own echo.
    if (payload.n !== this.name) return; // Another cache on the same channel.

    try {
      if (payload.c === true) {
        this.inflight?.clear();
        this.revokePromotions();
        await this.l1Cache.clear();
        return;
      }
      // Keys first: they are the half that reaches a promoted, untagged entry.
      const keys = typeof payload.k === 'string' ? [payload.k] : payload.k;
      const tags = Array.isArray(payload.t) && payload.t.every((x) => typeof x === 'string') ? payload.t : undefined;
      if (tags) this.forgetTaggedLoads(tags);
      if (Array.isArray(keys)) {
        for (const key of keys) {
          if (typeof key !== 'string') continue;
          this.inflight?.delete(key);
          this.revokePromotion(key);
        }
        for (const key of keys) {
          if (typeof key !== 'string') continue;
          await this.l1Cache.delete(key);
          // A delayed notification cannot prove the current L2 value is gone.
        }
      }
      if (tags) {
        await this.l1Cache.invalidateByTags(tags);
      }
    } catch {
      // A malformed or unapplicable message must not take down the listener.
    }
  }

  /**
   * Whether an invalidation here reaches the other processes' L1.
   *
   * `false` when the flag was not asked for AND when it was asked for but the
   * adapter cannot carry it — a caller depending on the guarantee can tell
   * the two apart from the adapter it passed, and must not read the flag it
   * set as proof the guarantee holds.
   */
  isInvalidationBroadcastActive(): boolean {
    return this.broadcastInvalidations;
  }

  /**
   * Get write-back buffer size (for monitoring)
   */
  getWriteBackBufferSize(): number {
    return this.writeBackBuffer.size;
  }

  /**
   * Check if L2 tag tracking is enabled
   */
  isL2TagTrackingEnabled(): boolean {
    return this.trackL2Tags;
  }
}
