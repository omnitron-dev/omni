/**
 * HTTP Cache Manager (shared)
 *
 * Provides intelligent caching with features like:
 * - Stale-while-revalidate
 * - Tag-based invalidation
 * - Background revalidation
 * - TTL management
 *
 * SHARED-HTTP-CORE: single source of truth for both @omnitron-dev/titan and
 * @omnitron-dev/netron-browser (previously a drifting per-package copy). Logging
 * is environment-neutral via {@link HttpCoreLogger} + a `debug` console fallback.
 */

import { EventEmitter } from '@omnitron-dev/eventemitter';
import { observe, type HttpCoreLogger } from './logger.js';

/**
 * Cache options
 */
export interface CacheOptions {
  /** Maximum age in milliseconds */
  maxAge: number;
  /** Serve stale content while revalidating in milliseconds */
  staleWhileRevalidate?: number;
  /** Cache tags for invalidation */
  tags?: string[];
  /** Whether to cache on error */
  cacheOnError?: boolean;
  /** Custom cache key */
  key?: string;
}

/**
 * Cache entry
 */
interface CacheEntry {
  /** Cached data */
  data: any;
  /** Charged at insertion with a byte limit, otherwise on the first statistics read. */
  sizeBytes: number | undefined;
  /** Timestamp when cached */
  timestamp: number;
  /** Immutable copy of the tags used to update the index. */
  tags?: string[];
  /** Captured independently so an optimistic writer never pins the cached value. */
  marker: { valid: boolean };
  hit: boolean;
}

interface PendingRead {
  options: CacheOptions;
  background: boolean;
  promise: Promise<unknown>;
  marker?: CacheEntry['marker'];
  /** Undefined means at least one participant does not cancel. */
  signals?: Set<AbortSignal>;
}

type SharedFetcher<T> = (canContinue: () => boolean) => Promise<T>;

function hasReaders(read: PendingRead): boolean {
  if (!read.signals) return true;
  for (const signal of read.signals) {
    if (!signal.aborted) return true;
    read.signals.delete(signal);
  }
  return false;
}

function joinRead(read: PendingRead, signal?: AbortSignal): void {
  if (signal) read.signals?.add(signal);
  else read.signals = undefined;
}

type OnEntry = (owns: () => boolean) => void;
type CacheAction =
  | 'HIT'
  | 'STALE'
  | 'WAITING'
  | 'MISS'
  | 'REVALIDATED'
  | 'REVALIDATION FAILED'
  | 'ERROR'
  | 'EVICTED'
  | 'INVALIDATED'
  | 'CLEARED'
  | 'EXPIRED';

function guard(marker: CacheEntry['marker'] | undefined): () => boolean {
  return () => marker?.valid === true;
}

function snapshot(options: CacheOptions): CacheOptions {
  return options.tags ? { ...options, tags: [...new Set(options.tags)].sort() } : { ...options };
}

function samePolicy(a: CacheOptions, b: CacheOptions): boolean {
  return (
    a.maxAge === b.maxAge &&
    (a.staleWhileRevalidate ?? 0) === (b.staleWhileRevalidate ?? 0) &&
    (a.cacheOnError ?? false) === (b.cacheOnError ?? false) &&
    (a.tags?.length ?? 0) === (b.tags?.length ?? 0) &&
    (a.tags?.every((tag, index) => tag === b.tags?.[index]) ?? true)
  );
}

/**
 * Cache statistics
 */
export interface CacheStats {
  /** Total cache entries */
  entries: number;
  /** Total cache hits */
  hits: number;
  /** Total cache misses */
  misses: number;
  /** Hit rate percentage */
  hitRate: number;
  /** Sum of estimated payload bytes, excluding timers, keys, tags and in-flight requests. */
  sizeBytes: number;
  /** Number of active revalidations */
  activeRevalidations: number;
}

/**
 * HTTP Cache Manager implementation
 */
export class HttpCacheManager extends EventEmitter {
  private cache = new Map<string, CacheEntry>();
  private sizeBytes = 0;
  private unmeasured = 0;
  private tags = new Map<string, Set<string>>(); // tag -> cache keys
  private stats = {
    hits: 0,
    misses: 0,
  };
  private revalidationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private pending = new Map<string, PendingRead>();
  private currentScope = Object.freeze({});

  /** Identity for external read coalescing. Clearing the cache ends the scope. */
  get scope(): object {
    return this.currentScope;
  }

  constructor(
    private options: {
      /** Maximum cache entries */
      maxEntries?: number;
      /** Positive limit on estimated bytes of cached values. Oversized responses bypass storage. */
      maxSizeBytes?: number;
      /** Default max age if not specified */
      defaultMaxAge?: number;
      /** Logger instance for debug output */
      logger?: HttpCoreLogger;
      /** Enable debug mode (console fallback when no logger) */
      debug?: boolean;
    } = {}
  ) {
    super();
  }

  /**
   * Log debug message (via injected logger, else console when debug enabled)
   */
  private log(action: CacheAction, count?: number): void {
    const { logger, debug } = this.options;
    if (!logger && !debug) return;
    const message = count === undefined ? `[Cache] ${action}` : `[Cache] ${action}: ${count} entries`;
    if (logger) observe(() => logger.debug(message));
    else observe(() => console.log(message));
  }

  /**
   * Get data from cache or fetch
   * @param onEntry Receives a guard for the exact entry served or committed by this read, if any.
   */
  get<T>(
    key: string,
    fetcher: () => Promise<T>,
    options: CacheOptions,
    onEntry?: OnEntry,
    signal?: AbortSignal
  ): Promise<T> {
    return this.getShared(key, () => fetcher(), options, onEntry, signal);
  }

  /** The loader may retry only while its read still owns the key and has interested callers. */
  async getShared<T>(
    key: string,
    fetcher: SharedFetcher<T>,
    options: CacheOptions,
    onEntry?: OnEntry,
    signal?: AbortSignal
  ): Promise<T> {
    signal?.throwIfAborted();
    const entry = this.cache.get(key);
    const now = Date.now();

    // Check if we have a valid cache entry
    if (entry) {
      const age = now - entry.timestamp;

      if (age < options.maxAge) {
        // Fresh cache hit
        this.stats.hits++;
        entry.hit = true;
        onEntry?.(guard(entry.marker));
        this.emit('cache-hit', { key, age });
        this.log('HIT');
        return entry.data;
      }

      if (options.staleWhileRevalidate && age < options.maxAge + options.staleWhileRevalidate) {
        // Serve stale while revalidating
        this.stats.hits++;
        entry.hit = true;
        onEntry?.(guard(entry.marker));
        this.emit('cache-stale', { key, age });
        this.log('STALE');

        // An event listener may already have invalidated or replaced this entry.
        if (entry.marker.valid && !signal?.aborted) {
          const active = this.pending.get(key);
          const policy = snapshot(options);
          if (active && samePolicy(active.options, policy) && hasReaders(active)) {
            joinRead(active, signal);
          } else {
            // An expired foreground reader can still join the original promise.
            void this.startRead(key, fetcher, policy, true, signal).promise.catch(() => {});
          }
        }

        return entry.data;
      }

      entry.hit = false;
    }

    const policy = snapshot(options);
    let pending = this.pending.get(key);
    if (pending && samePolicy(pending.options, policy) && hasReaders(pending)) {
      joinRead(pending, signal);
      this.log('WAITING');
    } else {
      this.stats.misses++;
      pending = this.startRead(key, fetcher, policy, false, signal);
    }

    const data = await pending.promise;
    // Share the committed marker, never re-read the key after an await.
    if (pending.marker && !signal?.aborted) onEntry?.(guard(pending.marker));
    return data as T;
  }

  private startRead<T>(
    key: string,
    fetcher: SharedFetcher<T>,
    options: CacheOptions,
    background: boolean,
    signal?: AbortSignal
  ): PendingRead {
    // Publish before invoking listeners or the fetcher. Both can synchronously
    // re-enter get(), change the entry or invalidate a still-empty key.
    let start!: () => void;
    const promise = new Promise<T>((resolve) => {
      start = () => resolve(this.load(key, fetcher, read));
    });
    const read = { options, background, promise, signals: signal ? new Set([signal]) : undefined };
    this.pending.set(key, read);
    start();
    return read;
  }

  private async load<T>(key: string, fetcher: SharedFetcher<T>, read: PendingRead): Promise<T> {
    const canContinue = () => this.pending.get(key) === read && hasReaders(read);
    try {
      if (!read.background) {
        this.emit('cache-miss', { key });
        this.log('MISS');
      }
      const data = await fetcher(canContinue);
      if (canContinue() && this.store(key, data, read.options, read) && read.background) {
        this.emit('cache-revalidated', { key });
        this.log('REVALIDATED');
      }
      return data;
    } catch (error) {
      if (read.background && canContinue()) {
        this.emit('cache-revalidation-error', { key, error });
        this.log('REVALIDATION FAILED');
      }
      // Every replacement and removal detaches the pending owner, even if
      // an identical key is immediately populated by a different session.
      const stale = canContinue() && read.options.cacheOnError && this.cache.get(key);
      if (stale) {
        this.emit('cache-error-fallback', { key, error });
        this.log('ERROR');
        if (stale.marker.valid && canContinue()) {
          read.marker = stale.marker;
          return stale.data;
        }
      }

      throw error;
    } finally {
      read.signals = undefined;
      if (this.pending.get(key) === read) this.pending.delete(key);
    }
  }

  /**
   * Set cache entry
   */
  set(key: string, data: any, options: CacheOptions, onEntry?: OnEntry): void {
    this.store(key, data, options, undefined, onEntry);
  }

  private store(key: string, data: any, options: CacheOptions, read?: PendingRead, onEntry?: OnEntry): boolean {
    const byteLimit = this.options.maxSizeBytes || Infinity;
    const countLimit = this.options.maxEntries || Infinity;
    // In the common uncapped case, even a large result needs no traversal
    // until somebody actually asks for payload statistics.
    const sizeBytes = byteLimit === Infinity ? undefined : this.estimateSize(data, byteLimit);
    if (read && (this.pending.get(key) !== read || !hasReaders(read))) return false;
    // An oversized replacement supersedes the previous value but must never
    // discard unrelated entries trying to fit an uncacheable response.
    this.delete(key);
    if (sizeBytes !== undefined && sizeBytes > byteLimit) return false;

    // Map iteration follows insertion order, including replacements above.
    // Finish all bookkeeping before exposing eviction events to listeners.
    let evicted: string[] | undefined;
    if (this.cache.size >= countLimit || (sizeBytes !== undefined && this.sizeBytes + sizeBytes > byteLimit)) {
      evicted = [];
      for (const oldest of this.cache.keys()) {
        if (this.cache.size < countLimit && this.sizeBytes + (sizeBytes ?? 0) <= byteLimit) break;
        this.delete(oldest);
        evicted.push(oldest);
      }
    }

    // Create cache entry
    const entry: CacheEntry = {
      data,
      sizeBytes,
      timestamp: Date.now(),
      tags: options.tags?.slice(),
      marker: { valid: true },
      hit: read?.background ?? false,
    };

    // Store in cache
    this.cache.set(key, entry);
    if (sizeBytes === undefined) this.unmeasured++;
    else this.sizeBytes += sizeBytes;

    // Update tags index
    if (entry.tags) {
      for (const tag of entry.tags) {
        if (!this.tags.has(tag)) {
          this.tags.set(tag, new Set());
        }
        this.tags.get(tag)!.add(key);
      }
    }

    // Set TTL timer for automatic cleanup
    // If cacheOnError is enabled, keep stale data longer for error fallback
    const ttl = options.cacheOnError
      ? Math.max(options.maxAge * 10, 60000) // Keep for 10x maxAge or 60s minimum
      : options.maxAge + (options.staleWhileRevalidate || 0);
    this.setTTLTimer(key, ttl);

    if (read) read.marker = entry.marker;
    onEntry?.(guard(entry.marker));
    if (evicted) {
      for (const oldest of evicted) {
        this.emit('cache-evicted', { key: oldest });
        this.log('EVICTED');
      }
    }
    if (!entry.marker.valid) return false;
    this.emit('cache-set', { key, options });
    return entry.marker.valid;
  }

  /**
   * Invalidate cache entries
   */
  invalidate(pattern: string | RegExp | string[]): void {
    const keysToInvalidate = new Set<string>();

    if (Array.isArray(pattern)) {
      // Invalidate by tags
      for (const tag of pattern) {
        const keys = this.tags.get(tag);
        if (keys) {
          keys.forEach((key) => keysToInvalidate.add(key));
        }
      }
      // Cold misses have no indexed entry yet. A refresh can also be
      // installing new tags that differ from the current entry's tags.
      const tags = new Set(pattern);
      for (const [key, read] of this.pending) {
        if (read.options.tags?.some((tag) => tags.has(tag))) keysToInvalidate.add(key);
      }
    } else if (pattern instanceof RegExp) {
      const expression = new RegExp(pattern.source, pattern.flags);
      for (const map of [this.cache, this.pending]) {
        for (const key of map.keys()) {
          expression.lastIndex = 0;
          if (expression.test(key)) keysToInvalidate.add(key);
        }
      }
    } else if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      for (const map of [this.cache, this.pending]) {
        for (const key of map.keys()) {
          if (key.startsWith(prefix)) keysToInvalidate.add(key);
        }
      }
    } else {
      keysToInvalidate.add(pattern);
    }

    // Remove invalidated entries
    for (const key of keysToInvalidate) {
      this.delete(key);
    }

    this.log('INVALIDATED', keysToInvalidate.size);
    this.emit('cache-invalidate', { keys: Array.from(keysToInvalidate) });
  }

  /**
   * Delete a specific cache entry
   */
  delete(key: string): boolean {
    if (this.pending.size) this.pending.delete(key);
    const entry = this.cache.get(key);
    if (!entry) return false;

    // Remove from cache
    entry.marker.valid = false;
    this.cache.delete(key);
    if (entry.sizeBytes === undefined) this.unmeasured--;
    else this.sizeBytes -= entry.sizeBytes;

    // Remove from tags index
    if (entry.tags) {
      for (const tag of entry.tags) {
        const keys = this.tags.get(tag);
        if (keys) {
          keys.delete(key);
          if (keys.size === 0) {
            this.tags.delete(tag);
          }
        }
      }
    }

    // Clear TTL timer
    const timer = this.revalidationTimers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.revalidationTimers.delete(key);
    }

    return true;
  }

  /**
   * Clear all cache
   */
  clear(): void {
    this.currentScope = Object.freeze({});
    // Clear all TTL timers
    for (const timer of this.revalidationTimers.values()) {
      clearTimeout(timer);
    }

    this.pending.clear();
    for (const entry of this.cache.values()) entry.marker.valid = false;
    this.cache.clear();
    this.sizeBytes = 0;
    this.unmeasured = 0;
    this.tags.clear();
    this.revalidationTimers.clear();

    this.emit('cache-clear');
    this.log('CLEARED');
  }

  /**
   * Check if key was a cache hit
   */
  isCacheHit(key: string): boolean {
    return this.cache.get(key)?.hit ?? false;
  }

  /** A guard for delayed writes. Never becomes valid again after a replacement or deletion. */
  captureEntry(key: string): () => boolean {
    return guard(this.cache.get(key)?.marker);
  }

  /**
   * Get raw cached data without fetching
   * Returns undefined if not cached or expired
   */
  getRaw(key: string): any | undefined {
    const entry = this.cache.get(key);
    return entry ? entry.data : undefined;
  }

  /**
   * Get cache statistics
   */
  getStats(): CacheStats {
    const entries = this.cache.size;
    const hits = this.stats.hits;
    const misses = this.stats.misses;
    const hitRate = hits + misses > 0 ? (hits / (hits + misses)) * 100 : 0;

    if (this.unmeasured) {
      for (const entry of this.cache.values()) {
        if (entry.sizeBytes !== undefined) continue;
        const bytes = this.estimateSize(entry.data, Infinity);
        if (!entry.marker.valid) continue;
        entry.sizeBytes = bytes;
        this.sizeBytes += bytes;
        this.unmeasured--;
      }
    }

    // Count active revalidations
    let activeRevalidations = 0;
    for (const read of this.pending.values()) {
      if (read.background) {
        activeRevalidations++;
      }
    }

    return {
      entries,
      hits,
      misses,
      hitRate,
      sizeBytes: this.sizeBytes,
      activeRevalidations,
    };
  }

  /** Estimate one response without recursion, user getters or repeated graph visits. */
  private estimateSize(data: unknown, limit: number): number {
    const seen = new WeakSet<object>();
    const pending: object[] = [];
    let bytes = 0;
    const charge = (value: unknown) => {
      if (value === null || value === undefined || typeof value === 'boolean') bytes += 4;
      else if (typeof value === 'string') bytes += value.length * 2;
      else if (typeof value === 'number') bytes += 8;
      else if (typeof value !== 'object') bytes += 16;
      else if (!seen.has(value)) {
        seen.add(value);
        pending.push(value);
      }
    };
    charge(data);
    while (pending.length && bytes <= limit) {
      const value = pending.pop()!;
      if (ArrayBuffer.isView(value)) {
        // Even a small view can retain the whole backing buffer.
        charge(value.buffer);
      } else if (
        value instanceof ArrayBuffer ||
        (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
      ) {
        bytes += value.byteLength;
      } else if (typeof Blob !== 'undefined' && value instanceof Blob) {
        bytes += value.size;
      } else if (value instanceof Map) {
        bytes += 16;
        for (const [key, item] of value) {
          charge(key);
          charge(item);
          if (bytes > limit) break;
        }
      } else if (value instanceof Set) {
        bytes += 16;
        for (const item of value) {
          charge(item);
          if (bytes > limit) break;
        }
      } else {
        bytes += 16;
        const array = Array.isArray(value);
        for (const key of Object.keys(value)) {
          if (!array) bytes += key.length * 2;
          const property = Object.getOwnPropertyDescriptor(value, key);
          if (property && 'value' in property) charge(property.value);
          else bytes += 16;
          if (bytes > limit) break;
        }
      }
    }
    return Math.max(1, bytes);
  }

  /**
   * Set TTL timer for automatic cleanup
   */
  private setTTLTimer(key: string, ttl: number): void {
    const timer = setTimeout(() => {
      if (this.revalidationTimers.get(key) !== timer) return;
      this.delete(key);
      this.emit('cache-expired', { key });
      this.log('EXPIRED');
    }, ttl);

    this.revalidationTimers.set(key, timer);
  }
}
