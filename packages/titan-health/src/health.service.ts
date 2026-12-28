/**
 * Health Service
 *
 * Main service for managing health indicators and performing health checks.
 *
 * @module titan/modules/health
 */

import { Injectable } from '@omnitron-dev/titan/decorators';
import type {
  IHealthService,
  IHealthIndicator,
  HealthIndicatorResult,
  HealthCheckResult,
  HealthStatus,
  HealthModuleOptions,
} from './health.types.js';
import { Errors } from '@omnitron-dev/titan/errors';
import type { ILogger } from '@omnitron-dev/titan/module/logger';

/**
 * Default options for the health service
 */
const DEFAULT_OPTIONS: Required<Pick<HealthModuleOptions, 'timeout' | 'enableCaching' | 'cacheTtl'>> = {
  timeout: 5000,
  enableCaching: false,
  cacheTtl: 1000,
};

/**
 * Cache entry structure
 */
interface CheckCache {
  completed?: { result: HealthCheckResult; expiresAt: number };
  report?: Promise<HealthCheckResult>;
  reads: Map<IHealthIndicator, Promise<HealthIndicatorResult>>;
}

/**
 * Health service implementation
 *
 * @example
 * ```typescript
 * const healthService = container.resolve(HealthService);
 *
 * // Register custom indicator
 * healthService.registerIndicator(new DatabaseHealthIndicator());
 *
 * // Run all health checks
 * const result = await healthService.check();
 * console.log(result.status); // 'healthy' | 'degraded' | 'unhealthy'
 *
 * // Check specific indicator
 * const dbHealth = await healthService.checkOne('database');
 *
 * // Simple boolean check
 * if (await healthService.isHealthy()) {
 *   console.log('System is healthy');
 * }
 * ```
 */
@Injectable()
export class HealthService implements IHealthService {
  private indicators: Map<string, IHealthIndicator> = new Map();
  private options: Required<Pick<HealthModuleOptions, 'timeout' | 'enableCaching' | 'cacheTtl'>>;
  private cache: CheckCache | null = null;
  private startTime: number;
  private logger?: ILogger;

  constructor(options: HealthModuleOptions = {}) {
    this.options = {
      timeout: options.timeout ?? DEFAULT_OPTIONS.timeout,
      enableCaching: options.enableCaching ?? DEFAULT_OPTIONS.enableCaching,
      cacheTtl: options.cacheTtl ?? DEFAULT_OPTIONS.cacheTtl,
    };
    this.startTime = Date.now();
  }

  /**
   * Set logger for the health service
   */
  setLogger(logger: ILogger): void {
    this.logger = logger;
  }

  /**
   * Register a health indicator
   */
  registerIndicator(indicator: IHealthIndicator): void {
    if (!indicator.name) {
      throw Errors.badRequest('Health indicator must have a name');
    }
    if (this.indicators.has(indicator.name)) {
      throw Errors.conflict(`Health indicator '${indicator.name}' is already registered`);
    }
    this.indicators.set(indicator.name, indicator);
    // Invalidate cache when indicators change
    this.cache = null;
  }

  /**
   * Unregister a health indicator
   */
  unregisterIndicator(name: string): boolean {
    const result = this.indicators.delete(name);
    if (result) {
      // Invalidate cache when indicators change
      this.cache = null;
    }
    return result;
  }

  // An invalidation detaches the whole generation, including active reads.
  // Existing callers still receive their result, but later callers cannot
  // join an old probe, even if the same indicator is registered again.
  private checkCache(): CheckCache | null {
    if (!this.options.enableCaching || !(this.options.cacheTtl > 0)) return null;
    return this.cache ??= { reads: new Map() };
  }

  /** Run all health checks. */
  async check(): Promise<HealthCheckResult> {
    const cache = this.checkCache();
    if (!cache) return this.collect(null);
    if (cache.completed && Date.now() < cache.completed.expiresAt) return cache.completed.result;
    if (cache.report) return cache.report;

    // Install ownership before invoking user code, which can synchronously
    // register another indicator or invalidate the current snapshot.
    const pending = Promise.withResolvers<HealthCheckResult>();
    cache.report = pending.promise.finally(() => { delete cache.report; });
    pending.resolve(this.collect(cache));
    return cache.report;
  }

  private async collect(cache: CheckCache | null): Promise<HealthCheckResult> {
    const start = Date.now();
    const indicators: Record<string, HealthIndicatorResult> = {};
    const statuses: HealthStatus[] = [];

    // Run all indicator checks in parallel with timeout
    const indicatorEntries = Array.from(this.indicators.entries());
    const results = await Promise.allSettled(
      indicatorEntries.map(async ([name, indicator]) => ({
        name,
        result: await this.readIndicator(indicator, cache),
      }))
    );

    // Process results
    for (const [index, result] of results.entries()) {
      if (result.status === 'fulfilled') {
        const { name, result: indicatorResult } = result.value;
        indicators[name] = indicatorResult;
        statuses.push(indicatorResult.status);
      } else {
        // Find the indicator name from the error context
        const name = indicatorEntries[index]?.[0] || 'unknown';
        indicators[name] = {
          status: 'unhealthy',
          message: result.reason?.message || 'Health check failed',
          error: {
            message: result.reason?.message || 'Unknown error',
          },
          timestamp: new Date(),
        };
        statuses.push('unhealthy');
      }
    }

    // Determine overall status
    const status = this.getWorstStatus(statuses);
    const totalLatency = Date.now() - start;

    const checkResult: HealthCheckResult = {
      status,
      indicators,
      timestamp: new Date(),
      totalLatency,
      uptime: Date.now() - this.startTime,
    };

    if (cache && cache === this.cache) {
      cache.completed = {
        result: checkResult,
        expiresAt: Date.now() + this.options.cacheTtl,
      };
    }

    return checkResult;
  }

  /**
   * Run a single health check by name.
   *
   * T#71: consult the cache when caching is enabled. Pre-T#71
   * `checkOne()` always invoked the indicator — even immediately after
   * a `check()` had populated the cache — producing inconsistent views
   * between callers that polled the overall status and callers that
   * polled a specific indicator. If the cached result contains an entry
   * for `name`, return it; otherwise fall through to a fresh check.
   */
  async checkOne(name: string): Promise<HealthIndicatorResult> {
    const indicator = this.indicators.get(name);
    if (!indicator) {
      throw Errors.notFound('Health indicator', name);
    }

    const cache = this.checkCache();
    if (cache?.completed && Date.now() < cache.completed.expiresAt) {
      const cached = cache.completed.result.indicators[name];
      if (cached) return cached;
    }

    return this.readIndicator(indicator, cache);
  }

  // A targeted check may share its indicator with a report without waiting
  // for unrelated indicators. It never populates the completed report cache.
  private readIndicator(indicator: IHealthIndicator, cache: CheckCache | null): Promise<HealthIndicatorResult> {
    if (!cache) return this.runWithTimeout(indicator);
    const current = cache.reads.get(indicator);
    if (current) return current;
    const pending = Promise.withResolvers<HealthIndicatorResult>();
    const read = pending.promise.finally(() => { cache.reads.delete(indicator); });
    cache.reads.set(indicator, read);
    pending.resolve(this.runWithTimeout(indicator));
    return read;
  }

  /**
   * Check if overall system is healthy
   */
  async isHealthy(): Promise<boolean> {
    const result = await this.check();
    return result.status === 'healthy';
  }

  /**
   * Check if overall system is ready (for Kubernetes readiness probes)
   * Ready means the system can accept traffic (healthy or degraded)
   */
  async isReady(): Promise<boolean> {
    const result = await this.check();
    return result.status !== 'unhealthy';
  }

  /**
   * Check if system is alive (for Kubernetes liveness probes)
   * Alive is a simpler check - just that the process is responsive
   */
  async isAlive(): Promise<boolean> {
    // Basic liveness check - if we can respond, we're alive
    return true;
  }

  /**
   * Get list of registered indicator names
   */
  getIndicators(): string[] {
    return Array.from(this.indicators.keys());
  }

  /**
   * Get a registered indicator by name
   */
  getIndicator(name: string): IHealthIndicator | undefined {
    return this.indicators.get(name);
  }

  /**
   * Check if an indicator is registered
   */
  hasIndicator(name: string): boolean {
    return this.indicators.has(name);
  }

  /**
   * Get the number of registered indicators
   */
  getIndicatorCount(): number {
    return this.indicators.size;
  }

  /**
   * Clear all registered indicators
   */
  clearIndicators(): void {
    this.indicators.clear();
    this.cache = null;
  }

  /**
   * Invalidate the health check cache
   */
  invalidateCache(): void {
    this.cache = null;
  }

  /**
   * Get the service uptime in milliseconds
   */
  getUptime(): number {
    return Date.now() - this.startTime;
  }

  /**
   * Run indicator with timeout.
   *
   * T#71: `clearTimeout` runs whether the timer fires first (timeout
   * path) or the indicator settles first (then/catch path). The
   * pre-T#71 version cleared it only inside the then/catch branches —
   * if the timer won the race, it had no way to cancel itself, leaving
   * a redundant resolve() call in flight against an already-settled
   * promise (no harm — but tracking it explicitly so a future
   * promise-state assertion in tests can rely on a single resolve).
   */
  private async runWithTimeout(indicator: IHealthIndicator): Promise<HealthIndicatorResult> {
    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      let settled = false;
      const finish = (result: HealthIndicatorResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        finish({
          status: 'unhealthy',
          message: `Health check timed out after ${this.options.timeout}ms`,
          timestamp: new Date(),
        });
        // Keep the timeout result even when cancellation rejects the read.
        controller.abort();
      }, this.options.timeout);

      let read: Promise<HealthIndicatorResult>;
      try {
        read = indicator.check(controller.signal);
      } catch (error) {
        // Keep the existing exception semantics for a synchronous throw.
        clearTimeout(timer);
        reject(error);
        return;
      }
      read
        .then((result) => finish(result))
        .catch((error) => {
          finish({
            status: 'unhealthy',
            message: error?.message || 'Health check failed',
            error: {
              message: error?.message || 'Unknown error',
              code: error?.code,
            },
            timestamp: new Date(),
          });
        });
    });
  }

  /**
   * Get the worst status from multiple statuses
   */
  private getWorstStatus(statuses: HealthStatus[]): HealthStatus {
    if (statuses.length === 0) return 'healthy';

    const severity = {
      healthy: 0,
      degraded: 1,
      unhealthy: 2,
    };

    return statuses.reduce(
      (worst, current) => (severity[current] > severity[worst] ? current : worst),
      'healthy' as HealthStatus
    );
  }
}
