/**
 * Rate limiting strategies supported by the module.
 *
 * - `sliding-window`: Smoothly tracks requests over a rolling time window
 * - `fixed-window`: Resets count at fixed intervals (simpler, less precise)
 * - `token-bucket`: Allows bursts with gradual token refill
 *
 * @public
 */
export type RateLimitStrategy = 'sliding-window' | 'fixed-window' | 'token-bucket';

/** @public */
export interface ISlidingWindowResult {
  allowed: boolean;
  count: number;
  /** Oldest score on denial. Null means unavailable, absent requests a separate lookup. */
  oldest?: number | null;
}

/**
 * Pluggable storage interface for rate limit data.
 *
 * Implementations can use Redis, in-memory storage, or any other backend
 * that supports counters and sorted sets.
 *
 * @public
 */
export interface IRateLimitStorage {
  /**
   * Increment a counter and return the new value.
   *
   * @param key - Storage key
   * @param ttl - Time-to-live in milliseconds (optional)
   * @returns New counter value
   */
  increment(key: string, ttl?: number): Promise<number>;

  /**
   * Atomically check a counter against a limit and consume one slot IF under it.
   *
   * This is the race-free primitive for fixed-window / counter rate limiting:
   * the separate `get()` (check) + `increment()` (consume) sequence has a
   * TOCTOU window where N concurrent callers all read `count < limit` and all
   * then increment, admitting far more than `limit` requests. Implementations
   * MUST perform the read-compare-increment as a single atomic step (Redis: a
   * Lua `EVAL`; in-memory: synchronously, with no `await` between read and
   * write). The counter is incremented ONLY when the request is allowed.
   *
   * @param key - Storage key
   * @param limit - Maximum allowed count in the window
   * @param ttl - Time-to-live in milliseconds, applied when the counter is first created
   * @returns `allowed` (whether this request was within the limit) and the resulting `count`
   */
  checkAndConsume(key: string, limit: number, ttl?: number): Promise<{ allowed: boolean; count: number }>;

  /**
   * Get the current value of a counter.
   *
   * @param key - Storage key
   * @returns Counter value or null if not found
   */
  get(key: string): Promise<number | null>;

  /**
   * Set a counter to a specific value.
   *
   * @param key - Storage key
   * @param value - Counter value
   * @param ttl - Time-to-live in milliseconds (optional)
   */
  set(key: string, value: number, ttl?: number): Promise<void>;

  /**
   * Delete a key from storage.
   *
   * @param key - Storage key
   */
  delete(key: string): Promise<void>;

  /**
   * Add a member to a sorted set with a score (used for sliding window).
   *
   * @param key - Storage key
   * @param score - Timestamp or numeric score
   * @param member - Unique member identifier
   * @param ttl - Time-to-live in milliseconds (optional)
   */
  addToSortedSet(key: string, score: number, member: string, ttl?: number): Promise<void>;

  /**
   * Remove members from a sorted set within a score range.
   *
   * @param key - Storage key
   * @param min - Minimum score (inclusive)
   * @param max - Maximum score (inclusive)
   */
  removeFromSortedSetByScore(key: string, min: number, max: number): Promise<void>;

  /**
   * Count the number of members in a sorted set.
   *
   * @param key - Storage key
   * @returns Number of members
   */
  countSortedSet(key: string): Promise<number>;

  /**
   * Score of the OLDEST entry in a sorted set, or null when it is empty.
   *
   * A sliding window's caller wants to know when the window frees a slot, and
   * that is when the oldest entry ages out — not one full window from now.
   * Without this the only honest answer available was the window LENGTH, and
   * `retryAfter` therefore told every denied caller to wait the maximum: on a
   * 15-minute sign-in budget, "try again in 900 seconds" when twenty remained.
   *
   * @param key - Sorted set key
   * @returns The lowest score present, or null for an empty/absent set
   */
  oldestScoreInSortedSet(key: string): Promise<number | null>;

  /** Atomically prune scores <= windowStart and inspect the budget without adding a member or refreshing TTL. */
  peekSlidingWindow?(key: string, limit: number, windowStart: number): Promise<ISlidingWindowResult>;

  /**
   * RL-3b: atomic sliding-window check + consume. Prunes entries older than
   * `windowStart`, counts the survivors, and — only if under `limit` — adds
   * `(score, member)` with `ttl`, all as ONE atomic step (Redis Lua / synchronous
   * in memory). This is the race-free primitive for sliding-window limiting: the
   * separate prune + count + add sequence has a TOCTOU window where N concurrent
   * callers all observe `count < limit` and all add, overshooting to `limit+N-1`.
   *
   * @param key - Storage key
   * @param limit - Maximum allowed entries in the window
   * @param windowStart - Scores <= this are pruned as expired
   * @param score - Score (timestamp) for the new entry
   * @param member - Unique member id for the new entry
   * @param ttl - Time-to-live in milliseconds for the set
   * @returns `allowed` (whether this request was admitted) and the resulting `count`
   */
  checkAndConsumeSlidingWindow(
    key: string,
    limit: number,
    windowStart: number,
    score: number,
    member: string,
    ttl?: number
  ): Promise<ISlidingWindowResult>;

  /**
   * RL-3c: atomic token-bucket refill + check + consume.
   *
   * Reads the bucket state (tokens, lastRefill), refills by `elapsed/windowMs *
   * refillRate` capped at `capacity`, consumes `cost` if available, and writes
   * the new state — ALL atomically (Redis Lua / synchronous memory). This is the
   * race-free primitive for token-bucket limiting: the separate get + get +
   * compute + set + set sequence has a TOCTOU window AND, on Redis, lost the
   * FRACTIONAL token balance to integer truncation (RL-2 under-admit). Token
   * balances are kept as floats so sub-token refill accrues exactly.
   *
   * @param key - Storage key (the bucket state is namespaced under it)
   * @param capacity - Bucket capacity (max tokens)
   * @param refillRate - Tokens refilled per `windowMs`
   * @param windowMs - Refill window in milliseconds
   * @param now - Current timestamp (ms) — passed in for deterministic testing
   * @param cost - Tokens this request consumes (usually 1)
   * @param ttl - Idle TTL in milliseconds for the bucket state
   * @returns `allowed` (whether `cost` tokens were available) and the resulting `tokens` balance
   */
  checkAndConsumeTokenBucket(
    key: string,
    capacity: number,
    refillRate: number,
    windowMs: number,
    now: number,
    cost: number,
    ttl?: number
  ): Promise<{ allowed: boolean; tokens: number }>;

  /**
   * Get the time-to-live of a key in milliseconds.
   *
   * @param key - Storage key
   * @returns TTL in milliseconds or null if key doesn't exist or has no expiry
   */
  ttl(key: string): Promise<number | null>;

  /**
   * Cleanup resources when shutting down.
   */
  destroy?(): void;
}

/**
 * Result from a rate limit check.
 *
 * @public
 */
export interface IRateLimitResult {
  /**
   * Whether the request is allowed (within rate limit).
   */
  allowed: boolean;

  /**
   * Number of requests remaining in the current window.
   */
  remaining: number;

  /**
   * Maximum number of requests allowed.
   */
  limit: number;

  /**
   * Unix timestamp (ms) when the rate limit window resets.
   */
  resetAt: number;

  /**
   * Seconds to wait before retrying (only set when allowed=false).
   */
  retryAfter?: number;

  /** Earliest estimated admission time in epoch milliseconds. */
  retryAt?: number;

  /**
   * Name of the tier that was applied (if using multi-tier limits).
   */
  tier?: string;
}

/**
 * Configuration for a rate limit tier.
 *
 * Tiers allow different rate limits for different user classes
 * (e.g., free, premium, enterprise).
 *
 * @public
 */
export interface IRateLimitTier {
  /**
   * Unique name for the tier.
   */
  name: string;

  /**
   * Maximum number of requests allowed in the window.
   */
  limit: number;

  /**
   * Extra burst allowance beyond the base limit.
   */
  burst?: number;

  /**
   * Queue priority (higher = processed first).
   */
  priority?: number;

  /**
   * Custom window duration in milliseconds for this tier.
   */
  windowMs?: number;
}

/**
 * Options for a single rate limit check.
 *
 * @public
 */
export interface IRateLimitCheckOptions {
  /** Keep a shared, untiered budget separate from individual subjects with the same key. */
  scope?: 'global';
  /**
   * Unique identifier for what is being rate limited
   * (e.g., user ID, IP address, API key).
   */
  key: string;

  /**
   * Override the default request limit for this check.
   */
  limit?: number;

  /**
   * Override the default window duration in milliseconds.
   */
  windowMs?: number;

  /**
   * Name of the tier to use (if using multi-tier limits).
   */
  tier?: string;

  /**
   * If false, check the limit without consuming a token.
   * Useful for preview/status checks.
   *
   * @defaultValue true
   */
  consume?: boolean;

  /** Cancel a queued request before another attempt is sent to storage. */
  signal?: AbortSignal;
}

/**
 * Core rate limiting service interface.
 *
 * @public
 */
export interface IRateLimitService {
  /**
   * Check if a request is within the rate limit.
   *
   * @param options - Check options
   * @returns Rate limit result
   */
  check(options: IRateLimitCheckOptions): Promise<IRateLimitResult>;

  /**
   * Consume a token from the rate limit bucket.
   *
   * Convenience wrapper around `check()` with `consume: true`.
   *
   * @param key - Rate limit key
   * @param options - Optional overrides
   * @returns Rate limit result
   */
  consume(key: string, options?: Partial<IRateLimitCheckOptions>): Promise<IRateLimitResult>;

  /**
   * Enforce a rate limit, throwing an error if exceeded.
   *
   * @param key - Rate limit key
   * @param options - Optional overrides
   * @throws {RateLimitExceededError} When rate limit is exceeded
   */
  enforce(key: string, options?: Partial<IRateLimitCheckOptions>): Promise<void>;

  /**
   * Get the current status without consuming a token.
   *
   * @param key - Rate limit key
   * @param options - Optional overrides
   * @returns Rate limit result with `consume: false`
   */
  getStatus(key: string, options?: Partial<IRateLimitCheckOptions>): Promise<IRateLimitResult>;

  /**
   * Reset the rate limit for a specific key.
   *
   * @param key - Rate limit key to reset
   * @param tier - Optional tier for the key
   */
  reset(key: string, tier?: string): Promise<void>;

  /**
   * Get usage statistics for the rate limiter.
   *
   * @returns Statistics object
   */
  getStats(): IRateLimitStats;

  /**
   * Cleanup resources and stop the service.
   */
  destroy(): void;
}

/**
 * Usage statistics for the rate limiter.
 *
 * @public
 */
export interface IRateLimitStats {
  /**
   * Total number of rate limit checks performed.
   */
  totalChecks: number;

  /**
   * Total number of allowed requests.
   */
  totalAllowed: number;

  /**
   * Total number of denied requests.
   */
  totalDenied: number;

  /**
   * Number of currently active rate limit keys.
   */
  activeKeys: number;

  /**
   * Per-tier statistics (if using multi-tier limits).
   */
  byTier?: Map<string, { checks: number; allowed: number; denied: number }>;
}

/**
 * Configuration options for the rate limit module.
 *
 * @public
 */
export interface IRateLimitModuleOptions {
  /**
   * Enable or disable rate limiting globally.
   *
   * @defaultValue true
   */
  enabled?: boolean;

  /**
   * Rate limiting strategy to use.
   *
   * @defaultValue 'sliding-window'
   */
  strategy?: RateLimitStrategy;

  /**
   * Prefix for all rate limit keys in storage.
   *
   * @defaultValue 'ratelimit'
   */
  keyPrefix?: string;

  /**
   * Default maximum number of requests allowed.
   *
   * @defaultValue 100
   */
  defaultLimit?: number;

  /**
   * Default window duration in milliseconds.
   *
   * @defaultValue 60000 (1 minute)
   */
  defaultWindowMs?: number;

  /**
   * Additional burst allowance beyond the base limit.
   */
  burstLimit?: number;

  /**
   * Rate at which tokens are refilled (token-bucket strategy only).
   *
   * @remarks
   * Expressed as tokens per second.
   */
  tokenRefillRate?: number;

  /**
   * Default tier configuration (if using multi-tier limits).
   */
  defaultTier?: IRateLimitTier;

  /**
   * Named tier configurations for different user classes.
   *
   * Pass a FUNCTION when the limits come from something that can change
   * while the process runs — an admin settings row, a feature flag, a config
   * service. Module options are captured once at construction, so a plain
   * object freezes whatever the values were at boot; the function is called
   * on each check, so an operator who tightens a limit sees it take effect.
   *
   * The call is on the hot path: return an already-built object rather than
   * doing work per request.
   */
  tiers?: Record<string, IRateLimitTier> | (() => Record<string, IRateLimitTier> | undefined);

  /** Wait for the configured storage backend to admit a consuming request. Status reads return immediately. */
  queueEnabled?: boolean;

  /** Maximum pending requests per service instance. Excess requests receive the observed denial. Default 1000. */
  maxQueueSize?: number;

  /** Maximum wait to dispatch another acquisition. An operation sent to storage uses its own timeout. Default 5000 ms. */
  queueTimeoutMs?: number;

  /**
   * Storage backend type.
   *
   * @defaultValue 'memory' (auto-detects Redis if available)
   */
  storageType?: 'memory' | 'redis';

  /**
   * Register the module globally (available to all modules).
   *
   * @defaultValue false
   */
  isGlobal?: boolean;
}

/**
 * Async configuration for the rate limit module.
 *
 * Allows dynamic configuration via factory functions.
 *
 * @public
 */
export interface IRateLimitModuleAsyncOptions {
  /**
   * Modules to import for dependency injection.
   */
  imports?: any[];

  /**
   * Factory function to create module options.
   */
  useFactory?: (...args: any[]) => Promise<IRateLimitModuleOptions> | IRateLimitModuleOptions;

  /**
   * Tokens to inject into the factory function.
   */
  inject?: any[];

  /**
   * Register the module globally (available to all modules).
   *
   * @defaultValue false
   */
  isGlobal?: boolean;
}

/**
 * Options for the @RateLimit() decorator.
 *
 * @public
 */
export interface IRateLimitDecoratorOptions {
  /**
   * Override the default request limit.
   */
  limit?: number;

  /**
   * Override the default window duration in milliseconds.
   */
  windowMs?: number;

  /**
   * Name of the tier to use.
   */
  tier?: string;

  /**
   * Custom function to generate the rate limit key from method arguments.
   *
   * @param args - Method arguments
   * @returns Rate limit key
   */
  keyGenerator?: (...args: unknown[]) => string;

  /**
   * Include the method name in the auto-generated key.
   *
   * @defaultValue true
   */
  includeMethodName?: boolean;

  /**
   * Continue execution if the rate limit check fails (e.g., storage unavailable).
   *
   * @defaultValue false
   */
  skipOnError?: boolean;
}

/**
 * Context interface for classes using the @RateLimit() decorator.
 *
 * The decorator looks for `__rateLimitService__` or injects it at runtime.
 *
 * @public
 */
export interface IRateLimitContext {
  /**
   * Injected rate limit service instance.
   */
  __rateLimitService__?: IRateLimitService;

  /**
   * Optional logger for debugging rate limit operations.
   */
  logger?: { debug: (...args: any[]) => void; warn: (...args: any[]) => void };

  /**
   * Alternative logger location (e.g., from LoggerModule).
   */
  loggerModule?: { logger?: { debug: (...args: any[]) => void; warn: (...args: any[]) => void } };
}

/**
 * HTTP-specific rate limiting options for Netron integration.
 *
 * Extends base options with HTTP-aware features.
 *
 * @public
 */
export interface IRateLimitHttpOptions extends IRateLimitModuleOptions {
  /**
   * Trust proxy headers (X-Forwarded-For, X-Real-IP) for IP extraction.
   *
   * @defaultValue false
   */
  trustProxy?: boolean;

  /**
   * IP addresses or CIDR ranges to exempt from rate limiting.
   */
  whitelist?: string[];

  /**
   * Global maximum requests per second for the entire server.
   *
   * NOT IMPLEMENTED — read by nothing. Limits are enforced per key only, so
   * there is no server-wide ceiling regardless of what is set here.
   */
  globalMaxRequests?: number;

  /**
   * Custom function to generate the rate limit key from an HTTP request.
   *
   * @param request - HTTP request object
   * @returns Rate limit key
   */
  keyGenerator?: (request: Request) => string;

  /**
   * Custom error message when rate limit is exceeded.
   *
   * @defaultValue 'Too many requests, please try again later.'
   */
  message?: string;

  /**
   * Only count requests that succeed (2xx status codes).
   *
   * @defaultValue false
   */
  skipSuccessfulRequests?: boolean;

  /**
   * Only count requests that fail (4xx/5xx status codes).
   *
   * @defaultValue false
   */
  skipFailedRequests?: boolean;
}
