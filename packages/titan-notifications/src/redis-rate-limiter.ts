/**
 * Redis-based Rate Limiter for Notifications
 *
 * Production-ready implementation with:
 * - Burst detection (sliding window)
 * - Multi-tier rate limiting (minute/hour/day)
 * - Per-recipient custom limits
 * - Per-channel limits
 * - Batch operations
 */

import { Injectable, Optional } from '@omnitron-dev/titan/decorators';
import { safeJsonParse } from '@omnitron-dev/titan/utils';
import { assertRedisPipelineResults } from '@omnitron-dev/titan-redis';

import type { Redis } from 'ioredis';
import { deleteRedisCounters } from './redis-counters.js';
import type { IRateLimiter, NotificationType } from './notifications.types.js';

// ============================================================================
// Types
// ============================================================================

export interface RateLimitConfig {
  /** Max requests per minute */
  perMinute?: number;
  /** Max requests per hour */
  perHour?: number;
  /** Max requests per day */
  perDay?: number;
  /** Burst limit (per second) */
  burstLimit?: number;
  /** Burst window in ms (default: 1000) */
  burstWindowMs?: number;
}

export interface RateLimitStatus {
  allowed: boolean;
  remaining: {
    burst?: number;
    minute?: number;
    hour?: number;
    day?: number;
  };
  resetAt: {
    burst?: number;
    minute?: number;
    hour?: number;
    day?: number;
  };
  retryAfter?: number;
}

export interface RedisRateLimiterOptions {
  /** Redis key prefix */
  keyPrefix?: string;
  /** Default rate limits */
  defaultLimits?: RateLimitConfig;
  /** Per-channel limits (override defaults) */
  channelLimits?: Record<string, RateLimitConfig>;
  /** Enable burst detection */
  enableBurstDetection?: boolean;
}

const DEFAULT_LIMITS: RateLimitConfig = {
  perMinute: 60,
  perHour: 500,
  perDay: 5000,
  burstLimit: 10,
  burstWindowMs: 1000,
};

// ============================================================================
// Implementation
// ============================================================================

@Injectable()
export class RedisRateLimiter implements IRateLimiter {
  private readonly keyPrefix: string;
  private readonly defaultLimits: RateLimitConfig;
  private readonly channelLimits: Record<string, RateLimitConfig>;
  private readonly enableBurstDetection: boolean;

  /**
   * Maximum number of entries in memory store.
   * Prevents unbounded memory growth when using in-memory fallback (no Redis).
   */
  private static readonly MAX_MEMORY_STORE_SIZE = 10000;

  // In-memory fallback when Redis is not available (bounded by MAX_MEMORY_STORE_SIZE)
  private readonly memoryStore = new Map<string, { count: number; resetAt: number }>();

  constructor(
    @Optional() private readonly redis?: Redis,
    options?: RedisRateLimiterOptions
  ) {
    this.keyPrefix = options?.keyPrefix ?? 'notifications:ratelimit:';
    this.defaultLimits = { ...DEFAULT_LIMITS, ...options?.defaultLimits };
    this.channelLimits = options?.channelLimits ?? {};
    this.enableBurstDetection = options?.enableBurstDetection ?? true;
  }

  // ============================================================================
  // IRateLimiter Implementation
  // ============================================================================

  async checkLimit(
    recipientId: string,
    channel: string,
    type?: NotificationType
  ): Promise<{ allowed: boolean; retryAfter?: number }> {
    const status = await this.getStatus(recipientId, channel, type);

    return {
      allowed: status.allowed,
      retryAfter: status.retryAfter,
    };
  }

  async recordSent(recipientId: string, channel: string, type?: NotificationType): Promise<void> {
    const key = this.buildKey(recipientId, channel);
    const now = Date.now();

    if (this.redis) {
      await this.recordToRedis(key, now);
    } else {
      // NT-6: record against every configured tier so the in-memory fallback
      // enforces hour/day/burst, not just per-minute.
      const limits = await this.getLimitsFor(recipientId, channel);
      this.recordToMemory(key, now, limits);
    }
  }

  async reset(recipientId: string, channel?: string): Promise<void> {
    if (channel) {
      await this.resetChannel(recipientId, channel);
    } else {
      await this.resetAll(recipientId);
    }
  }

  // ============================================================================
  // Advanced Features
  // ============================================================================

  /**
   * Check limits for multiple recipients in batch
   */
  async checkBatch(
    recipients: Array<{ id: string; channel: string; type?: NotificationType }>
  ): Promise<Map<string, { allowed: boolean; retryAfter?: number }>> {
    const results = new Map<string, { allowed: boolean; retryAfter?: number }>();

    // Parallel checks
    const checks = recipients.map(async (r) => {
      const result = await this.checkLimit(r.id, r.channel, r.type);
      results.set(`${r.id}:${r.channel}`, result);
    });

    await Promise.all(checks);
    return results;
  }

  /**
   * Get detailed rate limit status
   */
  async getStatus(recipientId: string, channel: string, type?: NotificationType): Promise<RateLimitStatus> {
    const limits = await this.getLimitsFor(recipientId, channel);
    const key = this.buildKey(recipientId, channel);
    const now = Date.now();

    let allowed = true;
    let retryAfter: number | undefined;
    const remaining: RateLimitStatus['remaining'] = {};
    const resetAt: RateLimitStatus['resetAt'] = {};

    if (this.redis) {
      const minuteKey = limits.perMinute ? `${key}:minute:${Math.floor(now / 60000)}` : null;
      const hourKey = limits.perHour ? `${key}:hour:${Math.floor(now / 3600000)}` : null;
      const dayKey = limits.perDay ? `${key}:day:${Math.floor(now / 86400000)}` : null;
      const keysToFetch = [minuteKey, hourKey, dayKey].filter((k): k is string => k !== null);
      let counters: unknown = [];

      // Check burst limit (sliding window)
      if (this.enableBurstDetection && limits.burstLimit) {
        const burstKey = `${key}:burst`;
        const windowMs = limits.burstWindowMs ?? 1000;
        const windowStart = now - windowMs;

        const pipeline = this.redis.pipeline();
        pipeline.zremrangebyscore(burstKey, '-inf', windowStart);
        pipeline.zcard(burstKey);
        if (keysToFetch.length) pipeline.mget(...keysToFetch);
        const replies = await pipeline.exec();
        assertRedisPipelineResults(replies, keysToFetch.length ? 3 : 2);
        const count = replies[1]![1];
        const burstCount = typeof count === 'string' && /^\d+$/.test(count) ? Number(count) : count;
        if (typeof burstCount !== 'number' || !Number.isSafeInteger(burstCount) || burstCount < 0)
          throw Error('Invalid Redis burst count');
        if (keysToFetch.length) {
          counters = replies[2]![1];
        }

        remaining.burst = Math.max(0, limits.burstLimit - burstCount);
        resetAt.burst = now + windowMs;

        if (burstCount >= limits.burstLimit) {
          allowed = false;
          retryAfter = Math.min(retryAfter ?? Infinity, windowMs);
        }
      } else if (keysToFetch.length) {
        counters = await this.redis.mget(...keysToFetch);
      }

      if (!Array.isArray(counters) || counters.length !== keysToFetch.length) {
        throw Error('Invalid Redis rate limit counters');
      }
      const counts = Array.from(counters, (value: unknown) => {
        if (value === null) return 0;
        if (typeof value !== 'string' || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
          throw Error('Invalid Redis rate limit counters');
        }
        return Number(value);
      });
      let countIndex = 0;
      const minuteCount = minuteKey ? counts[countIndex++]! : 0;
      const hourCount = hourKey ? counts[countIndex++]! : 0;
      const dayCount = dayKey ? counts[countIndex]! : 0;

      // Check minute limit
      if (limits.perMinute) {
        remaining.minute = Math.max(0, limits.perMinute - minuteCount);
        resetAt.minute = (Math.floor(now / 60000) + 1) * 60000;

        if (minuteCount >= limits.perMinute) {
          allowed = false;
          retryAfter = Math.min(retryAfter ?? Infinity, resetAt.minute - now);
        }
      }

      // Check hour limit
      if (limits.perHour) {
        remaining.hour = Math.max(0, limits.perHour - hourCount);
        resetAt.hour = (Math.floor(now / 3600000) + 1) * 3600000;

        if (hourCount >= limits.perHour) {
          allowed = false;
          retryAfter = Math.min(retryAfter ?? Infinity, resetAt.hour - now);
        }
      }

      // Check day limit
      if (limits.perDay) {
        remaining.day = Math.max(0, limits.perDay - dayCount);
        resetAt.day = (Math.floor(now / 86400000) + 1) * 86400000;

        if (dayCount >= limits.perDay) {
          allowed = false;
          retryAfter = Math.min(retryAfter ?? Infinity, resetAt.day - now);
        }
      }
    } else {
      // NT-6: in-memory fallback now enforces ALL tiers (burst/minute/hour/day),
      // mirroring the Redis path. Previously only per-minute was checked, so a
      // Redis outage silently let the burst/hour/day limits be bypassed — an
      // attacker could send 86400/day while staying under 60/min. Time tiers use
      // boundary-aligned fixed windows (identical to Redis); burst uses a
      // fixed-window approximation of Redis' 1s sliding window (acceptable for a
      // degraded fallback — may permit up to ~2× burst across a window edge).
      for (const { tier, limit, windowMs } of this.memoryTiers(limits)) {
        if (!limit) continue;
        const memKey = `${key}:${tier}:${Math.floor(now / windowMs)}`;
        const entry = this.memoryStore.get(memKey);
        const count = entry && entry.resetAt > now ? entry.count : 0;
        const tierResetAt = (Math.floor(now / windowMs) + 1) * windowMs;

        remaining[tier] = Math.max(0, limit - count);
        resetAt[tier] = tierResetAt;

        if (count >= limit) {
          allowed = false;
          retryAfter = Math.min(retryAfter ?? Infinity, tierResetAt - now);
        }
      }
    }

    return {
      allowed,
      remaining,
      resetAt,
      retryAfter: retryAfter === Infinity ? undefined : retryAfter,
    };
  }

  /**
   * Set custom rate limits for a specific recipient
   */
  async setCustomLimits(recipientId: string, limits: RateLimitConfig): Promise<void> {
    const key = `${this.keyPrefix}config:${recipientId}`;

    if (this.redis) {
      await this.redis.set(key, JSON.stringify(limits), 'EX', 86400 * 30); // 30 days
    }
  }

  /**
   * Get custom rate limits for a recipient
   */
  async getCustomLimits(recipientId: string): Promise<RateLimitConfig | null> {
    if (!this.redis) return null;

    const key = `${this.keyPrefix}config:${recipientId}`;
    const data = await this.redis.get(key);

    return data ? safeJsonParse<RateLimitConfig>(data) : null;
  }

  /**
   * Remove custom limits for a recipient
   */
  async removeCustomLimits(recipientId: string): Promise<void> {
    if (this.redis) {
      const key = `${this.keyPrefix}config:${recipientId}`;
      await this.redis.del(key);
    }
  }

  // ============================================================================
  // Private Methods
  // ============================================================================

  private async getLimitsFor(recipientId: string, channel: string): Promise<RateLimitConfig> {
    // Check for custom limits first
    const customLimits = await this.getCustomLimits(recipientId);
    if (customLimits) {
      return { ...this.defaultLimits, ...customLimits };
    }

    // Check for channel-specific limits
    if (this.channelLimits[channel]) {
      return { ...this.defaultLimits, ...this.channelLimits[channel] };
    }

    return this.defaultLimits;
  }

  private buildKey(recipientId: string, channel: string): string {
    return `${this.keyPrefix}${recipientId}:${channel}`;
  }

  private async recordToRedis(key: string, now: number): Promise<void> {
    // Guard: This method should only be called when Redis is available
    if (!this.redis) {
      throw new Error('recordToRedis called without Redis client');
    }
    const pipeline = this.redis.pipeline();

    // Record burst (sliding window)
    if (this.enableBurstDetection) {
      const burstKey = `${key}:burst`;
      pipeline.zadd(burstKey, now, `${now}-${Math.random()}`);
      pipeline.expire(burstKey, 2); // 2 second TTL
    }

    // Record minute
    const minuteKey = `${key}:minute:${Math.floor(now / 60000)}`;
    pipeline.incr(minuteKey);
    pipeline.expire(minuteKey, 120); // 2 minutes TTL

    // Record hour
    const hourKey = `${key}:hour:${Math.floor(now / 3600000)}`;
    pipeline.incr(hourKey);
    pipeline.expire(hourKey, 7200); // 2 hours TTL

    // Record day
    const dayKey = `${key}:day:${Math.floor(now / 86400000)}`;
    pipeline.incr(dayKey);
    pipeline.expire(dayKey, 172800); // 2 days TTL

    assertRedisPipelineResults(await pipeline.exec(), this.enableBurstDetection ? 8 : 6);
  }

  /**
   * NT-6: the tier table shared by the in-memory fallback's check (getStatus)
   * and record paths so both enforce burst/minute/hour/day consistently. A tier
   * with an undefined limit (or burst when detection is disabled) is skipped.
   */
  private memoryTiers(
    limits: RateLimitConfig
  ): Array<{ tier: 'burst' | 'minute' | 'hour' | 'day'; limit: number | undefined; windowMs: number }> {
    return [
      { tier: 'burst', limit: this.enableBurstDetection ? limits.burstLimit : undefined, windowMs: limits.burstWindowMs ?? 1000 },
      { tier: 'minute', limit: limits.perMinute, windowMs: 60000 },
      { tier: 'hour', limit: limits.perHour, windowMs: 3600000 },
      { tier: 'day', limit: limits.perDay, windowMs: 86400000 },
    ];
  }

  private recordToMemory(key: string, now: number, limits: RateLimitConfig): void {
    // NT-6: increment every configured tier's window counter (was minute-only),
    // so the fallback's getStatus can actually enforce hour/day/burst limits.
    for (const { tier, limit, windowMs } of this.memoryTiers(limits)) {
      if (!limit) continue;
      const memKey = `${key}:${tier}:${Math.floor(now / windowMs)}`;
      const resetAt = (Math.floor(now / windowMs) + 1) * windowMs;
      const entry = this.memoryStore.get(memKey);

      if (entry && entry.resetAt > now) {
        entry.count++;
      } else {
        this.memoryStore.set(memKey, { count: 1, resetAt });
      }
    }

    // Cleanup old entries when approaching size limit
    if (this.memoryStore.size > RedisRateLimiter.MAX_MEMORY_STORE_SIZE) {
      this.cleanupMemoryStore(now);
    }
  }

  /**
   * Remove expired entries and apply FIFO eviction if still over limit.
   * Ensures memory store stays bounded even under high load.
   */
  private cleanupMemoryStore(now: number): void {
    // First, remove expired entries
    for (const [key, entry] of this.memoryStore.entries()) {
      if (entry.resetAt < now) {
        this.memoryStore.delete(key);
      }
    }

    // If still over limit after expiration cleanup, apply FIFO eviction
    while (this.memoryStore.size > RedisRateLimiter.MAX_MEMORY_STORE_SIZE) {
      const firstKey = this.memoryStore.keys().next().value;
      if (firstKey) {
        this.memoryStore.delete(firstKey);
      } else {
        break;
      }
    }
  }

  private async resetChannel(recipientId: string, channel: string): Promise<void> {
    const key = this.buildKey(recipientId, channel);

    if (this.redis) {
      await deleteRedisCounters(this.redis, `${key}:`);
    } else {
      for (const k of this.memoryStore.keys()) {
        if (k.startsWith(key)) {
          this.memoryStore.delete(k);
        }
      }
    }
  }

  private async resetAll(recipientId: string): Promise<void> {
    const prefix = `${this.keyPrefix}${recipientId}:`;
    if (this.redis) {
      await deleteRedisCounters(this.redis, prefix);
    } else {
      for (const k of this.memoryStore.keys()) {
        if (k.startsWith(prefix)) {
          this.memoryStore.delete(k);
        }
      }
    }
  }
}
