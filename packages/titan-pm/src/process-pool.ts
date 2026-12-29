/**
 * Process Pool Implementation
 *
 * Comprehensive process pool with advanced load balancing, auto-scaling,
 * monitoring, and all features specified in the PM specification.
 */

import { cpus } from 'node:os';
import path from 'node:path';
import { EventEmitter } from '@omnitron-dev/eventemitter';
import { Errors } from '@omnitron-dev/titan/errors';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import { FailureTracker, computeBackoff, type IFailureDecision } from '@omnitron-dev/titan/utils';
import type { IHealthStatus, IProcessPoolOptions, ServiceProxy, IPoolMetrics, IProcessManager, IProcessMetrics } from './types.js';
import { PoolStrategy } from './types.js';
import { isUnreachableWorker } from './service-proxy.js';
import { Deque } from './utils/index.js';
import { LifecyclePreempted, ProcessLifecycleQueue } from './lifecycle-queue.js';

function assertPoolSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw Errors.badRequest('Pool size must be a non-negative safe integer');
  }
}

// Keep the previous defaults for invalid timer values. In particular Node
// would otherwise turn a delay above 2^31-1 into a one-millisecond loop.
function heartbeatDelay(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 && value <= 2_147_483_647 ? value : fallback;
}

/**
 * Thrown when the pool queue is full. Callers should retry after `retryAfterMs`.
 */
export class PoolBackpressureError extends Error {
  readonly retryAfterMs: number;
  constructor(queueSize: number, retryAfterMs = 2000) {
    super(`Pool queue is full (${queueSize} pending). Retry after ${retryAfterMs}ms.`);
    this.name = 'PoolBackpressureError';
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Worker information tracking
 */
interface WorkerInfo<T> {
  id: string;
  proxy: ServiceProxy<T>;
  /** Both monitors can await the same RPC, with independent failure streaks. */
  healthProbe?: Promise<IHealthStatus>;
  requests: number;
  totalRequestTime: number;
  lastUsed: number;
  created: number;
  health: 'healthy' | 'unhealthy' | 'degraded';
  currentLoad: number;
  processing: Set<string>;
  /** Retirement fences admission before draining or destroying the proxy. */
  retiring: boolean;
  errors: number;
  restarts: number;
  metrics?: IProcessMetrics;
  /** Memory usage in bytes - tracked for memory-based recycling */
  memoryUsage: number;
  /** Peak memory usage in bytes */
  peakMemoryUsage: number;
  /** Consecutive health check failures for exponential backoff */
  consecutiveFailures: number;
  /** Consecutive heartbeat deadlines missed or RPCs failed. */
  missedHeartbeats: number;
  /** Health backoff must not slide forward on every successful heartbeat. */
  lastHealthyCheck: number;
  /** Weight for weighted selection strategies (0-100) */
  weight: number;
}

/**
 * Queued request tracking
 */
interface QueuedRequest {
  id: string;
  method: string;
  args: any[];
  resolve: (value: any) => void;
  reject: (error: any) => void;
  timestamp: number;
  retries: number;
  timeout?: NodeJS.Timeout;
}

/**
 * Comprehensive Process Pool Implementation
 *
 * Features:
 * - Multiple load balancing strategies
 * - Auto-scaling based on metrics
 * - Health monitoring and self-healing
 * - Request queuing with timeout
 * - Worker recycling and lifecycle management
 * - Detailed metrics and observability
 * - Circuit breaker pattern
 * - Graceful shutdown
 *
 * Note: This class does not implement IProcessPool<T> directly because IProcessPool<T>
 * is a type alias that includes ServiceProxy<T> mapped types, which cannot be implemented
 * by a class. Instead, the ProcessManager wraps this class in a Proxy that provides the
 * full IProcessPool<T> interface with type-safe dynamic method access.
 */
export class ProcessPool<T> {
  private workers = new Map<string, WorkerInfo<T>>();
  private queue = new Deque<QueuedRequest>();
  private isInitialized = false;
  private isShuttingDown = false;
  private readonly pendingSpawns = new Set<Promise<void>>();
  private readonly membership = new ProcessLifecycleQueue();
  /** Keep a completed replacement while the previous worker's exit is unconfirmed. */
  private readonly replacements = new Map<string, string>();
  private destroyPromise: Promise<void> | undefined;
  private isDraining = false;
  private currentRoundRobinIndex = 0;
  private requestIdCounter = 0;
  private workerIndexCounter = 0;

  // Metrics tracking
  private totalRequests = 0;
  private totalErrors = 0;
  private totalResponseTime = 0;
  private successfulRequests = 0;

  // Auto-scaling state
  private autoScaleTimer?: NodeJS.Timeout;
  private lastScaleCheck = Date.now();
  private scaleHistory: Array<{ timestamp: number; action: 'up' | 'down'; from: number; to: number }> = [];

  // Health monitoring
  private healthCheckTimer?: NodeJS.Timeout;
  private recycleTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private readonly maxMissedHeartbeats: number;
  private memoryMonitorTimer?: NodeJS.Timeout;
  private unhealthyWorkers = new Set<string>();
  /**
   * Spam-suppression tracker for the per-worker health-check loop.
   * Pre-fix every failed tick produced a WARN line; in a 100-worker
   * pool with a 10 % failure rate that was ~300 lines/5 min with
   * zero net signal. The tracker compresses repeated failures of
   * the same worker into edge transitions (first/persistent/recovery)
   * while leaving the existing `consecutiveFailures` counter intact
   * for the auto-replacement gate.
   */
  private readonly healthFailures = new FailureTracker();

  // Memory management configuration
  private readonly memoryLimitBytes: number;
  /**
   * Last CPU reading per worker, for turning cumulative CPU seconds into a
   * utilisation percentage. Cleared with the worker.
   */
  private readonly cpuSamples = new Map<string, { seconds: number; at: number }>();
  private readonly memoryWarningThreshold: number; // Percentage (0-1)

  // Queue batch processing configuration
  private readonly queueBatchSize: number = 10;
  private queueProcessingScheduled = false;

  // Circuit breaker state
  private circuitBreaker = {
    isOpen: false,
    failures: 0,
    lastFailTime: 0,
    successAfterOpen: 0,
  };

  // Event emitter for monitoring
  private emitter = new EventEmitter();

  // Pool options
  private poolOptions: IProcessPoolOptions;

  // Healthy workers cache for O(1) selection
  private healthyWorkersCache: WorkerInfo<T>[] = [];
  private healthyWorkersCacheValid = false;

  constructor(
    private readonly manager: IProcessManager,
    private readonly processPathOrClass: string | (new (...args: any[]) => T),
    options: IProcessPoolOptions,
    private readonly logger: ILogger
  ) {
    this.poolOptions = this.normalizeOptions(options);
    const maxMissed = this.poolOptions.heartbeat?.maxMissed ?? 3;
    this.maxMissedHeartbeats = Number.isSafeInteger(maxMissed) && maxMissed > 0 ? maxMissed : 3;
    if (this.poolOptions.size !== undefined && this.poolOptions.size !== 'auto') {
      assertPoolSize(this.poolOptions.size);
    }

    // Parse memory limit (default 512MB per worker)
    this.memoryLimitBytes = this.parseMemoryLimit((options as any).memoryLimit || '512MB');
    this.memoryWarningThreshold = (options as any).memoryWarningThreshold || 0.8;
  }

  /**
   * Parse memory limit string to bytes
   * Supports formats: '512MB', '1GB', '1024' (bytes)
   */
  private parseMemoryLimit(limit: string | number): number {
    if (typeof limit === 'number') return limit;

    const match = limit.match(/^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB)?$/i);
    if (!match) return 512 * 1024 * 1024; // Default 512MB

    const value = parseFloat(match[1]!);
    const unit = (match[2] || 'B').toUpperCase();

    const multipliers: Record<string, number> = {
      B: 1,
      KB: 1024,
      MB: 1024 * 1024,
      GB: 1024 * 1024 * 1024,
    };

    return value * (multipliers[unit] || 1);
  }

  /**
   * Get the process name for logging and identification
   */
  private get processName(): string {
    return typeof this.processPathOrClass === 'string'
      ? path.basename(this.processPathOrClass, '.js')
      : this.processPathOrClass.name;
  }

  /**
   * Normalize and validate pool options
   */
  private normalizeOptions(options: IProcessPoolOptions): IProcessPoolOptions {
    const defaults: IProcessPoolOptions = {
      size: options.size || 'auto',
      strategy: options.strategy || PoolStrategy.ROUND_ROBIN,
      maxQueueSize: options.maxQueueSize ?? 100,
      requestTimeout: options.requestTimeout ?? 30000,
      recycleAfter: options.recycleAfter ?? 10000,
      maxLifetime: options.maxLifetime ?? 3600000,
      warmup: options.warmup ?? false,
      metrics: options.metrics ?? true,
      healthCheck: options.healthCheck ?? {
        enabled: true,
        interval: 30000,
        unhealthyThreshold: 3,
      },
      autoScale: options.autoScale ?? {
        enabled: false,
        min: 1,
        max: 10,
        targetCPU: 70,
        targetMemory: 80,
        scaleUpThreshold: 0.8,
        scaleDownThreshold: 0.3,
        cooldownPeriod: 60000,
      },
      circuitBreaker: options.circuitBreaker ?? {
        enabled: false,
        threshold: 5,
        timeout: 60000,
        halfOpenRequests: 3,
      },
    };

    return { ...defaults, ...options };
  }

  /**
   * Initialize the pool
   */
  async initialize(): Promise<void> {
    return this.membership.enqueue('pool', 'start', () => this.initializeNow());
  }

  private async initializeNow(): Promise<void> {
    if (this.isShuttingDown) throw Errors.conflict('Pool is shutting down');
    if (this.isInitialized) return;

    const size = this.getPoolSize();
    this.logger.info(
      {
        size,
        class: this.processName,
        strategy: this.poolOptions.strategy,
      },
      'Initializing process pool'
    );

    // Spawn initial workers
    const spawnPromises = [];
    for (let i = this.workers.size; i < size; i++) {
      spawnPromises.push(this.spawnWorker());
    }

    await this.settleMembership(spawnPromises, 'initialize');
    if (this.isShuttingDown) throw Errors.conflict('Pool is shutting down');
    if (this.workers.size !== size) {
      throw Errors.conflict(`Pool initialization was not confirmed: requested ${size}, observed ${this.workers.size}`);
    }
    this.isInitialized = true;

    // Setup monitoring and features
    if (this.poolOptions.healthCheck?.enabled) {
      this.setupHealthMonitoring();
    }

    if (this.poolOptions.autoScale?.enabled) {
      this.setupAutoScaling();
    }

    if (this.poolOptions.warmup) {
      await this.warmupPool();
    }

    if (this.poolOptions.recycleAfter || this.poolOptions.maxLifetime) {
      this.setupRecycling();
    }

    // Setup memory monitoring (every 15 seconds)
    this.setupMemoryMonitoring();

    if (this.poolOptions.heartbeat?.enabled !== false) {
      this.setupHeartbeatMonitoring();
    }

    this.emit('pool:initialized', { size, class: this.processName });
  }

  /**
   * Get pool size
   */
  get size(): number {
    return this.workers.size;
  }

  /** Derived from the same lifecycle state that owns spawning and retirement. */
  get membershipChanging(): boolean {
    return this.membership.isBusy('pool') || this.pendingSpawns.size > 0 || this.replacements.size > 0 ||
      this.isShuttingDown || this.isDraining || [...this.workers.values()].some(worker => worker.retiring);
  }

  /**
   * Get active worker count
   */
  get active(): number {
    let activeCount = 0;
    this.workers.forEach((worker) => {
      if (worker.processing.size > 0) activeCount++;
    });
    return activeCount;
  }

  /**
   * Get pending request count
   */
  get pending(): number {
    return this.queue.length;
  }

  /**
   * Get all worker IDs in this pool.
   */
  getWorkerIds(): string[] {
    return Array.from(this.workers.keys());
  }

  /**
   * Get worker handle by ID (for IPC message sending).
   *
   * T#59: route through the manager's PUBLIC `getWorkerHandle()` method
   * instead of reaching into its private `workers` map via `as any`.
   * The pre-T#59 path coupled the pool's lookup to ProcessManager's
   * internal field name — a rename of the private map (or a switch to
   * a different storage shape, e.g. WeakMap) would have silently
   * returned `undefined` here with no compile error.
   */
  getWorkerHandle(workerId: string): { send: (message: unknown) => Promise<void> } | null {
    const worker = this.workers.get(workerId);
    if (!worker) return null;
    const proxy = worker.proxy as any;
    const pmProcessId = proxy?.__processId;
    if (!pmProcessId) return null;
    const handle = (this.manager as { getWorkerHandle?(id: string): unknown }).getWorkerHandle?.(pmProcessId);
    return (handle ?? null) as { send: (message: unknown) => Promise<void> } | null;
  }

  /**
   * Get pool metrics
   */
  get metrics(): IPoolMetrics {
    const avgResponseTime = this.totalRequests > 0 ? this.totalResponseTime / this.totalRequests : 0;

    const errorRate = this.totalRequests > 0 ? this.totalErrors / this.totalRequests : 0;

    // Aggregate worker metrics
    let totalCpu = 0;
    let totalMemory = 0;
    let healthyWorkers = 0;

    // Percentages are averaged only over the workers that reported one, so a
    // worker still awaiting its second CPU sample does not drag the average
    // toward zero and read as an idle pool.
    let totalCpuPercent = 0;
    let cpuPercentSamples = 0;
    let totalMemoryPercent = 0;
    let memoryPercentSamples = 0;

    this.workers.forEach((worker) => {
      if (worker.metrics) {
        totalCpu += worker.metrics.cpu;
        totalMemory += worker.metrics.memory;
        if (typeof worker.metrics.cpuPercent === 'number') {
          totalCpuPercent += worker.metrics.cpuPercent;
          cpuPercentSamples++;
        }
        if (typeof worker.metrics.memoryPercent === 'number') {
          totalMemoryPercent += worker.metrics.memoryPercent;
          memoryPercentSamples++;
        }
      }
      if (worker.health === 'healthy') healthyWorkers++;
    });

    const avgCpu = this.workers.size > 0 ? totalCpu / this.workers.size : 0;
    const avgMemory = this.workers.size > 0 ? totalMemory / this.workers.size : 0;
    const avgCpuPercent = cpuPercentSamples > 0 ? totalCpuPercent / cpuPercentSamples : undefined;
    const avgMemoryPercent = memoryPercentSamples > 0 ? totalMemoryPercent / memoryPercentSamples : undefined;

    return {
      cpu: avgCpu,
      memory: avgMemory,
      ...(avgCpuPercent !== undefined ? { cpuPercent: avgCpuPercent } : {}),
      ...(avgMemoryPercent !== undefined ? { memoryPercent: avgMemoryPercent } : {}),
      queueSize: this.queue.length,
      activeWorkers: this.active,
      totalWorkers: this.workers.size,
      idleWorkers: this.workers.size - this.active,
      healthyWorkers,
      unhealthyWorkers: this.unhealthyWorkers.size,
      totalRequests: this.totalRequests,
      successfulRequests: this.successfulRequests,
      failedRequests: this.totalErrors,
      avgResponseTime,
      errorRate,
      throughput: this.calculateThroughput(),
      saturation: this.calculateSaturation(),
    };
  }

  /**
   * Get circuit breaker state for monitoring and observability
   */
  get circuitBreakerState(): {
    state: 'closed' | 'open' | 'half-open';
    failures: number;
    lastFailTime: number;
    isEnabled: boolean;
  } {
    const isEnabled = this.poolOptions.circuitBreaker?.enabled ?? false;

    let state: 'closed' | 'open' | 'half-open' = 'closed';
    if (this.circuitBreaker.isOpen) {
      state = this.shouldTryHalfOpen() ? 'half-open' : 'open';
    }

    return {
      state,
      failures: this.circuitBreaker.failures,
      lastFailTime: this.circuitBreaker.lastFailTime,
      isEnabled,
    };
  }

  /**
   * Scale the pool to a new size
   */
  async scale(newSize: number): Promise<void> {
    // Zero is a supported low-level pool size; callers such as Omnitron can
    // require a positive minimum for their declared workload.
    assertPoolSize(newSize);
    try { await this.membership.enqueue('pool', 'restart', () => this.scaleNow(newSize)); }
    // Unlike pool:scaled (emitted inside the operation), this notification is
    // after the lifecycle queue has settled. Observers still check the live
    // membershipChanging flag: a queued successor may already be running.
    finally { this.emit('pool:membership-settled'); }
  }

  private async scaleNow(newSize: number): Promise<void> {
    if (this.isShuttingDown) {
      throw Errors.conflict('Cannot scale pool during shutdown');
    }
    if (this.isDraining) throw Errors.conflict('Cannot scale a draining pool');

    const currentSize = this.workers.size;
    if (newSize === currentSize) return;

    this.logger.info(
      {
        currentSize,
        newSize,
        class: this.processName,
      },
      'Scaling process pool'
    );

    if (newSize > currentSize) {
      await this.scaleUp(newSize - currentSize);
    } else {
      await this.scaleDown(currentSize - newSize);
    }
    if (this.isShuttingDown || this.isDraining || this.workers.size !== newSize) {
      throw Errors.conflict(`Pool resize was not confirmed: requested ${newSize}, observed ${this.workers.size}`);
    }

    // History and the success event describe completed membership changes.
    this.scaleHistory.push({
      timestamp: Date.now(),
      action: newSize > currentSize ? 'up' : 'down',
      from: currentSize,
      to: newSize,
    });

    // Cleanup old history entries (keep last 100)
    if (this.scaleHistory.length > 100) {
      this.scaleHistory = this.scaleHistory.slice(-100);
    }

    this.emit('pool:scaled', {
      from: currentSize,
      to: newSize,
      class: this.processName,
    });
  }

  /**
   * Drain the pool (stop accepting new requests)
   */
  async drain(): Promise<void> {
    this.logger.info({ class: this.processName }, 'Draining process pool');
    this.isDraining = true;

    // Clear the queue and cleanup timeouts
    while (this.queue.length > 0) {
      const request = this.queue.shift();
      if (request) {
        // Clear the request timeout to prevent memory leaks
        if (request.timeout) {
          clearTimeout(request.timeout);
        }
        request.reject(Errors.conflict('Pool is draining'));
      }
    }

    // Wait for active requests to complete
    await this.waitForActiveRequests();

    this.emit('pool:drained', { class: this.processName });
  }

  /**
   * Destroy the pool
   */
  destroy(): Promise<void> {
    if (this.destroyPromise) return this.destroyPromise;
    // Fence new admissions immediately; join the running membership operation
    // before taking the final shutdown inventory.
    this.isShuttingDown = true;
    this.destroyPromise = this.membership.enqueue('pool', 'stop', () => this.destroyNow())
      .finally(() => { this.destroyPromise = undefined; });
    return this.destroyPromise;
  }

  private async destroyNow(): Promise<void> {
    this.logger.info({ class: this.processName }, 'Destroying process pool');
    this.isShuttingDown = true;

    // Clear timers
    if (this.autoScaleTimer) {
      clearInterval(this.autoScaleTimer);
      this.autoScaleTimer = undefined;
    }
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
      this.healthCheckTimer = undefined;
    }
    if (this.recycleTimer) {
      clearInterval(this.recycleTimer);
      this.recycleTimer = undefined;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.memoryMonitorTimer) {
      clearInterval(this.memoryMonitorTimer);
      this.memoryMonitorTimer = undefined;
    }
    // T#60: also clear the circuit-breaker half-open timer so it
    // can't fire after the pool is gone. Without this, destroying
    // a pool with an open circuit left a setTimeout pending for
    // the full `circuitBreaker.timeout` (default 60s), keeping the
    // event loop alive and emitting `circuitbreaker:halfopen` on
    // a destroyed pool.
    if (this.circuitBreakerHalfOpenTimer) {
      clearTimeout(this.circuitBreakerHalfOpenTimer);
      this.circuitBreakerHalfOpenTimer = undefined;
    }

    // No admitted spawn may arrive after the shutdown inventory is taken.
    await Promise.allSettled([...this.pendingSpawns]);
    await this.drain();

    // Shutdown all workers
    const shutdownPromises = Array.from(this.workers.values()).map((worker) => this.shutdownWorker(worker.id));

    const stopped = await Promise.allSettled(shutdownPromises);
    const failures = stopped.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length) {
      throw new AggregateError(failures.map(result => result.reason),
        `Pool stop incomplete: ${failures.map(result => String(result.reason)).join('; ')}`);
    }

    this.workers.clear();
    this.isInitialized = false;
    // Destruction is terminal. A late heartbeat/recycle callback must never
    // admit another worker after the acknowledged shutdown inventory.
    this.isDraining = false;

    // Notify subscribers BEFORE we tear down the emitter — they
    // need to see the destroyed event. Wrapped in try/finally so a
    // throwing subscriber cannot leak listeners: pre-fix, a single
    // `pool:destroyed` handler that threw would skip the
    // removeAllListeners() call below, keeping the emitter wired
    // and any captured pool references reachable from the GC root.
    try {
      this.emit('pool:destroyed', { class: this.processName });
    } catch (err) {
      this.logger.warn({ err }, 'pool:destroyed subscriber threw — continuing teardown');
    } finally {
      // Single seam for listener cleanup. Subscribers who passed
      // their own listener references can still call pool.off()
      // for symmetry, but they don't need to — the pool guarantees
      // its emitter is drained at destroy-time.
      this.emitter.removeAllListeners();
    }
  }

  /**
   * Execute a method on a worker from the pool
   *
   * This method is the core of the pool's dynamic method proxying system.
   * When a pool is created via ProcessManager.pool(), it's wrapped in a Proxy
   * that intercepts method calls and forwards them to this execute() method.
   *
   * Example:
   *   const pool = await manager.pool(MyService);
   *   await pool.myMethod(arg1, arg2);  // Proxied to: pool.execute('myMethod', arg1, arg2)
   *
   * The Proxy pattern ensures type safety through ServiceProxy<T> mapped types
   * while avoiding unsafe index signatures. See process-manager.ts line 203.
   */
  async execute(method: string, ...args: any[]): Promise<any> {
    // Check circuit breaker
    if (this.poolOptions.circuitBreaker?.enabled && this.circuitBreaker.isOpen) {
      if (!this.shouldTryHalfOpen()) {
        throw Errors.conflict('Circuit breaker is open');
      }
    }

    // Check if draining
    if (this.isDraining || this.isShuttingDown) {
      throw Errors.conflict('Pool is draining, not accepting new requests');
    }

    // T#59: queue when there are no idle workers — period.
    //
    // The pre-T#59 condition was:
    //   workers.size === 0 || (active >= workers.size && queue.length < maxQueueSize)
    // which meant: when ALL workers were busy AND the queue was FULL,
    // we fell through to `selectWorker()` and routed the request to an
    // already-saturated worker. That swallowed backpressure silently
    // (the worker's local queue grew, latency spiked, and dashboards
    // saw "all workers healthy" because the pool-level metrics never
    // reflected the saturation). The fix: any time there's no idle
    // worker, go through `queueRequest()` which honours the queue cap
    // and raises `PoolBackpressureError` when full. Callers who care
    // (retry mw, ingress shapers) get a typed signal.
    if (this.workers.size === 0 || this.active >= this.workers.size) {
      return this.queueRequest(method, args);
    }

    // Selection and admission share one synchronous turn: retirement cannot
    // destroy the selected proxy between selection and processing.add().
    const worker = this.selectWorker();
    if (!worker) return this.queueRequest(method, args);
    return this.executeOnWorker(worker, method, args);
  }

  /**
   * Note on Dynamic Method Proxying:
   *
   * This class does NOT use an index signature ([key: string]: any) for type safety.
   * Instead, dynamic method proxying is handled by the Proxy wrapper created in
   * ProcessManager.pool() (see process-manager.ts line 203).
   *
   * Design rationale:
   * - The IProcessPool<T> interface extends ServiceProxy<T>, providing typed method access
   * - ServiceProxy<T> uses TypeScript's mapped types to convert all T's methods to async
   * - The Proxy intercepts unknown property access and routes to execute()
   * - This approach maintains full type safety while supporting dynamic method calls
   *
   * Benefits:
   * - Type safety: TypeScript knows which methods exist on T
   * - No index signature pollution: Prevents accidental property access
   * - Backward compatible: Existing tests using pool.method() continue to work
   * - Clear separation: Pool class handles pooling logic, Proxy handles method routing
   */

  /**
   * Private: Get the pool size based on options
   */
  private getPoolSize(): number {
    if (this.poolOptions.size === 'auto') {
      return cpus().length;
    }
    return typeof this.poolOptions.size === 'number' ? this.poolOptions.size : 2;
  }

  /**
   * Private: Spawn a new worker
   */
  private spawnWorker(replaces?: string): Promise<void> {
    if (this.isShuttingDown) return Promise.reject(Errors.conflict('Pool is shutting down'));
    const spawning = this.spawnWorkerNow(replaces).finally(() => this.pendingSpawns.delete(spawning));
    this.pendingSpawns.add(spawning);
    return spawning;
  }

  private async spawnWorkerNow(replaces?: string): Promise<void> {
    try {
      const workerIndex = this.workerIndexCounter++;

      // Build spawn options: base spawnOptions + per-worker factory overrides
      const baseOptions = this.poolOptions.spawnOptions ?? {};
      const factoryOptions = this.poolOptions.spawnOptionsFactory
        ? this.poolOptions.spawnOptionsFactory(workerIndex)
        : {};
      const beforeSpawn = factoryOptions.beforeSpawn ?? baseOptions.beforeSpawn;

      const proxy = await this.manager.spawn(this.processPathOrClass, {
        name: `${this.processName}-pool-${workerIndex}`,
        // The pool's deadline governs the RPC as well as the queue. It used to
        // govern only the queue: `execute()` raced the call against
        // `poolOptions.requestTimeout` while the call itself ran on netron's
        // 5 s default, so a pool declaring 120 s failed at 5. Overridable per
        // worker through `spawnOptions`, hence the position before the spreads.
        ...(this.poolOptions.requestTimeout !== undefined && {
          requestTimeout: this.poolOptions.requestTimeout,
        }),
        ...baseOptions,
        ...factoryOptions,
        // A teardown may begin while parent admission awaits verification.
        // The old worker remains owned until a replacement is actually ready.
        beforeSpawn: async () => {
          await beforeSpawn?.();
          if (this.isShuttingDown || this.isDraining)
            throw Errors.conflict('Pool stopped accepting workers during spawn admission');
        },
        // Merge dependencies from both sources
        dependencies: {
          ...baseOptions.dependencies,
          ...factoryOptions.dependencies,
        },
      });

      const workerId = (proxy as any).__processId;

      const now = Date.now();
      const worker: WorkerInfo<T> = {
        id: workerId,
        proxy,
        requests: 0,
        totalRequestTime: 0,
        lastUsed: now,
        created: now,
        health: 'healthy',
        currentLoad: 0,
        processing: new Set(),
        retiring: false,
        errors: 0,
        restarts: 0,
        memoryUsage: 0,
        peakMemoryUsage: 0,
        consecutiveFailures: 0,
        missedHeartbeats: 0,
        lastHealthyCheck: now,
        weight: 100, // Start with full weight
      };

      this.workers.set(workerId, worker);
      // Register the relationship before notifying listeners: even a failed
      // notification must not cause recovery to spawn the same replacement again.
      if (replaces !== undefined) this.replacements.set(replaces, workerId);
      this.invalidateHealthyWorkersCache(); // New worker added

      this.logger.debug(
        {
          workerId,
          totalWorkers: this.workers.size,
        },
        'Spawned pool worker'
      );

      this.emit('worker:spawned', { workerId, class: this.processName });
      this.resumeQueuedRequests();
    } catch (error) {
      this.logger.error({ err: error instanceof Error ? error : new Error(String(error)) }, 'Failed to spawn worker');
      throw error;
    }
  }

  /**
   * Private: Shutdown a worker
   */
  private async shutdownWorker(workerId: string): Promise<void> {
    const worker = this.workers.get(workerId);
    if (!worker) return;

    // Keep ownership if termination fails, but never admit another request to
    // a proxy whose destruction may already have begun.
    worker.retiring = true;
    this.invalidateHealthyWorkersCache();

    try {
      // Planned recycling and resizing must not kill an admitted call after
      // an unrelated five-second grace period. Use the declared RPC budget;
      // an unconfirmed drain stays owned and can be retried. Explicit pool
      // destruction retains its bounded shutdown/escalation policy.
      if (worker.processing.size > 0) {
        this.logger.debug(
          { workerId, activeRequests: worker.processing.size },
          'Waiting for worker to finish active requests'
        );
        const deadline = Date.now() + (this.poolOptions.requestTimeout || 30_000);
        while (worker.processing.size > 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        if (worker.processing.size > 0) {
          if (!this.isShuttingDown) {
            throw Errors.conflict(`Worker ${workerId} still has ${worker.processing.size} active requests; retirement is incomplete`);
          }
          this.logger.warn(
            { workerId, activeRequests: worker.processing.size },
            'Worker still has active requests after grace period; killing anyway',
          );
        }
      }

      // Kill the worker via PM which properly terminates the OS process.
      // PM.kill() handles: proxy.__destroy() + WorkerHandle.terminate() (SIGTERM/SIGKILL)
      await this.manager.kill(workerId);

      this.workers.delete(workerId);
      this.replacements.delete(workerId);
      this.unhealthyWorkers.delete(workerId);
      this.invalidateHealthyWorkersCache(); // Worker removed

      this.logger.debug({ workerId }, 'Shutdown pool worker');
      this.emit('worker:shutdown', { workerId, class: this.processName });
    } catch (error) {
      this.logger.error({ error, workerId }, 'Error shutting down worker');
      throw error;
    }
  }

  /**
   * Invalidate healthy workers cache
   */
  private invalidateHealthyWorkersCache(): void {
    this.healthyWorkersCacheValid = false;
  }

  /**
   * Get healthy workers with caching for O(1) amortized access
   */
  private getHealthyWorkers(): WorkerInfo<T>[] {
    if (!this.healthyWorkersCacheValid) {
      this.healthyWorkersCache = Array.from(this.workers.values()).filter((w) => w.health === 'healthy' && !w.retiring);
      this.healthyWorkersCacheValid = true;
    }
    return this.healthyWorkersCache;
  }

  /**
   * Private: Select a worker based on the strategy
   */
  private selectWorker(): WorkerInfo<T> | undefined {
    const healthyWorkers = this.getHealthyWorkers().filter(worker => worker.currentLoad === 0);

    if (healthyWorkers.length === 0) return undefined;

    const strategy = this.poolOptions.strategy || PoolStrategy.ROUND_ROBIN;

    switch (strategy) {
      case PoolStrategy.ROUND_ROBIN:
        return this.selectRoundRobin(healthyWorkers);

      case PoolStrategy.LEAST_LOADED:
        return this.selectLeastLoaded(healthyWorkers);

      case PoolStrategy.RANDOM:
        return this.selectRandom(healthyWorkers);

      case PoolStrategy.WEIGHTED:
        return this.selectWeighted(healthyWorkers);

      case PoolStrategy.ADAPTIVE:
        return this.selectAdaptive(healthyWorkers);

      case PoolStrategy.CONSISTENT_HASH:
        return this.selectConsistentHash(healthyWorkers);

      case PoolStrategy.LATENCY:
      case PoolStrategy.LEAST_RESPONSE_TIME:
        return this.selectByLatency(healthyWorkers);

      case PoolStrategy.LEAST_CONNECTIONS:
        return this.selectLeastConnections(healthyWorkers);

      case PoolStrategy.WEIGHTED_ROUND_ROBIN:
        return this.selectWeightedRoundRobin(healthyWorkers);

      case PoolStrategy.IP_HASH:
        // IP_HASH requires request context which we don't have
        // Falls back to consistent hash based on request counter
        return this.selectConsistentHash(healthyWorkers);

      case PoolStrategy.POWER_OF_TWO:
        return this.selectPowerOfTwoChoices(healthyWorkers);

      default:
        return this.selectRoundRobin(healthyWorkers);
    }
  }

  /**
   * Private: Round-robin selection
   */
  private selectRoundRobin(workers: WorkerInfo<T>[]): WorkerInfo<T> {
    if (workers.length === 0) {
      throw Errors.conflict('No workers available');
    }
    const worker = workers[this.currentRoundRobinIndex % workers.length];
    this.currentRoundRobinIndex++;
    return worker!;
  }

  /**
   * Private: Select least loaded worker
   */
  private selectLeastLoaded(workers: WorkerInfo<T>[]): WorkerInfo<T> {
    return workers.reduce((min, worker) => (worker.currentLoad < min.currentLoad ? worker : min));
  }

  /**
   * Private: Random selection
   */
  private selectRandom(workers: WorkerInfo<T>[]): WorkerInfo<T> {
    if (workers.length === 0) {
      throw Errors.conflict('No workers available');
    }
    const index = Math.floor(Math.random() * workers.length);
    return workers[index]!;
  }

  /**
   * Private: Weighted selection based on capacity
   */
  private selectWeighted(workers: WorkerInfo<T>[]): WorkerInfo<T> {
    if (workers.length === 0) {
      throw Errors.conflict('No workers available');
    }

    const weights = workers.map((w) => 1 / (w.currentLoad + 1));
    const totalWeight = weights.reduce((sum, w) => sum + w, 0);

    let random = Math.random() * totalWeight;
    for (let i = 0; i < workers.length; i++) {
      random -= weights[i]!;
      if (random <= 0) {
        return workers[i]!;
      }
    }

    return workers[workers.length - 1]!;
  }

  /**
   * Private: Adaptive selection based on performance metrics
   * Uses single-pass minimum selection: O(n) instead of O(n log n)
   */
  private selectAdaptive(workers: WorkerInfo<T>[]): WorkerInfo<T> {
    if (workers.length === 0) {
      throw Errors.conflict('No workers available');
    }

    let bestWorker = workers[0]!;
    let bestScore = this.computeWorkerScore(bestWorker);

    // Single-pass minimum selection - O(n) instead of O(n log n)
    for (let i = 1; i < workers.length; i++) {
      const worker = workers[i]!;
      const score = this.computeWorkerScore(worker);
      if (score < bestScore) {
        bestScore = score;
        bestWorker = worker;
      }
    }

    return bestWorker;
  }

  /**
   * Compute worker score for adaptive selection
   * Lower score is better
   */
  private computeWorkerScore(worker: WorkerInfo<T>): number {
    const avgResponseTime = worker.requests > 0 ? worker.totalRequestTime / worker.requests : 0;
    const errorRate = worker.requests > 0 ? worker.errors / worker.requests : 0;

    return worker.currentLoad * 0.3 + avgResponseTime * 0.3 + errorRate * 0.2 + worker.processing.size * 0.2;
  }

  /**
   * Private: Consistent hash selection
   */
  private selectConsistentHash(workers: WorkerInfo<T>[]): WorkerInfo<T> {
    if (workers.length === 0) {
      throw Errors.conflict('No workers available');
    }
    // Simple hash based on request counter for now
    const hash = this.requestIdCounter % workers.length;
    return workers[hash]!;
  }

  /**
   * Private: Select by latency
   */
  private selectByLatency(workers: WorkerInfo<T>[]): WorkerInfo<T> {
    // Select worker with lowest average response time
    return workers.reduce((best, worker) => {
      const workerAvg = worker.requests > 0 ? worker.totalRequestTime / worker.requests : 0;
      const bestAvg = best.requests > 0 ? best.totalRequestTime / best.requests : 0;
      return workerAvg < bestAvg ? worker : best;
    });
  }

  /**
   * Private: Select worker with least active connections
   * Uses round-robin as tie-breaker when connections are equal
   */
  private selectLeastConnections(workers: WorkerInfo<T>[]): WorkerInfo<T> {
    if (workers.length === 0) {
      throw Errors.conflict('No workers available');
    }

    // Find minimum connection count
    const minConnections = Math.min(...workers.map((w) => w.processing.size));

    // Get all workers with minimum connections
    const candidates = workers.filter((w) => w.processing.size === minConnections);

    // Use round-robin among candidates to distribute evenly
    const selectedIndex = this.currentRoundRobinIndex % candidates.length;
    this.currentRoundRobinIndex++;

    return candidates[selectedIndex]!;
  }

  /**
   * Private: Weighted round-robin selection
   * Workers with lower load get proportionally more requests
   */
  private selectWeightedRoundRobin(workers: WorkerInfo<T>[]): WorkerInfo<T> {
    if (workers.length === 0) {
      throw Errors.conflict('No workers available');
    }

    // Calculate weights based on inverse of current load
    const weights = workers.map((w) => Math.max(1, 10 - w.currentLoad));
    const totalWeight = weights.reduce((sum, w) => sum + w, 0);

    // Weighted selection based on round-robin position
    let targetWeight = (this.currentRoundRobinIndex % totalWeight) + 1;
    this.currentRoundRobinIndex++;

    for (let i = 0; i < workers.length; i++) {
      targetWeight -= weights[i]!;
      if (targetWeight <= 0) {
        return workers[i]!;
      }
    }

    return workers[workers.length - 1]!;
  }

  /**
   * Power of Two Random Choices (P2C) selection strategy
   *
   * This is one of the most efficient load balancing algorithms, used by
   * NGINX, HAProxy, and Envoy. It provides:
   * - O(1) time complexity (only 2 workers sampled)
   * - Near-optimal load distribution
   * - Avoids herd behavior of pure random selection
   * - Better than round-robin for heterogeneous workloads
   *
   * Algorithm: Pick 2 random workers, select the one with lower load
   * Expected improvement: 20-40% better load distribution than round-robin
   */
  private selectPowerOfTwoChoices(workers: WorkerInfo<T>[]): WorkerInfo<T> {
    if (workers.length === 0) {
      throw Errors.conflict('No workers available');
    }

    if (workers.length === 1) {
      return workers[0]!;
    }

    // Pick two random workers
    const idx1 = Math.floor(Math.random() * workers.length);
    let idx2 = Math.floor(Math.random() * (workers.length - 1));
    if (idx2 >= idx1) idx2++; // Ensure idx2 != idx1

    const worker1 = workers[idx1]!;
    const worker2 = workers[idx2]!;

    // Compute composite score considering load, memory, and weight
    const score1 = this.computeP2CScore(worker1);
    const score2 = this.computeP2CScore(worker2);

    // Select worker with lower score (lower is better)
    return score1 <= score2 ? worker1 : worker2;
  }

  /**
   * Compute P2C score for a worker
   * Lower score = better choice
   * Factors in: current load, memory pressure, error rate, and weight
   */
  private computeP2CScore(worker: WorkerInfo<T>): number {
    // Base score from active connections
    let score = worker.processing.size * 10;

    // Add penalty for high memory usage
    const memoryRatio = worker.memoryUsage / this.memoryLimitBytes;
    if (memoryRatio > 0.8) {
      score += 50; // Heavy penalty for high memory
    } else if (memoryRatio > 0.5) {
      score += 20; // Moderate penalty
    }

    // Add penalty for error rate
    if (worker.requests > 0) {
      const errorRate = worker.errors / worker.requests;
      score += errorRate * 100;
    }

    // Apply weight (lower weight = higher score = less likely to be selected)
    score *= 100 / Math.max(worker.weight, 1);

    return score;
  }

  /**
   * Private: Execute method on specific worker
   */
  private async executeOnWorker(worker: WorkerInfo<T>, method: string, args: any[]): Promise<any> {
    const requestId = `req-${++this.requestIdCounter}`;
    const startTime = Date.now();

    worker.processing.add(requestId);
    worker.currentLoad++;
    this.totalRequests++;

    let timeoutHandle: NodeJS.Timeout | null = null;
    try {
      // Add timeout if configured.
      //
      // T#60: the setTimeout is captured so it can be cleared on
      // race-win. Pre-T#60 the timer leaked — every RPC under a pool
      // with `requestTimeout` configured left a pending timer behind
      // even after the worker responded; under load this kept tens of
      // thousands of timers alive and stalled clean shutdown.
      const timeout = this.poolOptions.requestTimeout;
      let result: any;

      if (timeout) {
        const timeoutPromise = new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => reject(Errors.timeout('Request', timeout)), timeout);
        });
        result = await Promise.race([
          (worker.proxy as any)[method](...args),
          timeoutPromise,
        ]);
      } else {
        result = await (worker.proxy as any)[method](...args);
      }

      // Update metrics
      const responseTime = Date.now() - startTime;
      worker.totalRequestTime += responseTime;
      worker.requests++;
      this.totalResponseTime += responseTime;
      this.successfulRequests++;

      // Circuit breaker success
      if (this.poolOptions.circuitBreaker?.enabled && this.circuitBreaker.isOpen) {
        this.circuitBreaker.successAfterOpen++;
        if (this.circuitBreaker.successAfterOpen >= (this.poolOptions.circuitBreaker.halfOpenRequests || 3)) {
          this.closeCircuitBreaker();
        }
      }

      return result;
    } catch (error) {
      worker.errors++;
      this.totalErrors++;

      // Circuit breaker failure
      if (this.poolOptions.circuitBreaker?.enabled) {
        this.handleCircuitBreakerFailure();
      }

      // Check if worker is unhealthy
      if (worker.errors > (this.poolOptions.healthCheck?.unhealthyThreshold ?? 3)) {
        worker.health = 'unhealthy';
        this.unhealthyWorkers.add(worker.id);
        this.invalidateHealthyWorkersCache(); // Invalidate cache when health changes
        this.emit('worker:unhealthy', { workerId: worker.id });
      }

      throw error;
    } finally {
      // T#60: clear the request-timeout timer on the race-win path.
      if (timeoutHandle) clearTimeout(timeoutHandle);
      worker.processing.delete(requestId);
      // T#60: clamp `currentLoad` at 0 so a double-decrement bug
      // (which would corrupt every load-balancer that reads it)
      // can't produce a negative value.
      worker.currentLoad = Math.max(0, worker.currentLoad - 1);
      worker.lastUsed = Date.now();
      this.resumeQueuedRequests();
    }
  }

  /**
   * Private: Queue a request
   */
  private async queueRequest(method: string, args: any[]): Promise<any> {
    // `maxQueueSize: 0` means "do not queue — reject immediately", which is
    // how a caller asks for fail-fast backpressure. `||` gave them a queue of
    // 100 instead.
    if (this.queue.length >= (this.poolOptions.maxQueueSize ?? 100)) {
      throw new PoolBackpressureError(this.queue.length);
    }

    return new Promise((resolve, reject) => {
      const request: QueuedRequest = {
        id: `req-${++this.requestIdCounter}`,
        method,
        args,
        resolve,
        reject,
        timestamp: Date.now(),
        retries: 0,
      };

      // Add timeout if configured
      if (this.poolOptions.requestTimeout) {
        request.timeout = setTimeout(() => {
          const index = this.queue.indexOf(request);
          if (index !== -1) {
            this.queue.splice(index, 1);
            reject(Errors.timeout('Request in queue', this.poolOptions.requestTimeout!));
          }
        }, this.poolOptions.requestTimeout);
      }

      this.queue.push(request);
      this.emit('request:queued', {
        queueSize: this.queue.length,
        method,
      });

      // Try to process queue.
      //
      // The promise gets a handler. `processQueue` is `async` and carries no
      // try/catch of its own — per-request failures are routed through
      // `.catch(request.reject)`, but a throw in the queue scaffolding itself
      // (worker selection with nothing healthy, for one) rejected the pump.
      // Dropped, that is an unhandled rejection, which ends the process — a
      // pool that dies when it cannot find a worker is worse than one that
      // logs and waits for the next enqueue.
      this.resumeQueuedRequests();
    });
  }

  private resumeQueuedRequests(): void {
    void this.processQueue().catch((err: unknown) => {
      this.logger.error({ err, class: this.processName }, 'Process pool queue processing failed');
    });
  }

  /**
   * Private: Process queued requests with batch processing
   * Uses microtask scheduling to avoid blocking and improve throughput
   * Expected improvement: 15-25% higher throughput under load
   */
  private async processQueue(): Promise<void> {
    if (this.queue.length === 0 || this.isDraining || this.isShuttingDown) return;

    // Avoid multiple concurrent queue processing
    if (this.queueProcessingScheduled) return;
    this.queueProcessingScheduled = true;

    // Use queueMicrotask for efficient scheduling
    queueMicrotask(() => {
      this.queueProcessingScheduled = false;
      this.processQueueBatch();
    });
  }

  /**
   * Process a batch of queued requests
   * Processes up to queueBatchSize requests per batch for better throughput
   */
  private processQueueBatch(): void {
    if (this.queue.length === 0 || this.isDraining || this.isShuttingDown) return;

    // Find available workers with capacity
    const availableWorkers = Array.from(this.workers.values()).filter(
      (w) => w.health === 'healthy' && !w.retiring && w.currentLoad === 0
    );

    if (availableWorkers.length === 0) return;

    // Process batch of requests
    let processed = 0;
    const maxBatch = Math.min(this.queueBatchSize, this.queue.length, availableWorkers.length);

    while (processed < maxBatch && this.queue.length > 0 && availableWorkers.length > 0) {
      const request = this.queue.shift();
      if (!request) break;

      // Clear timeout
      if (request.timeout) {
        clearTimeout(request.timeout);
      }

      // Use P2C for worker selection from available workers for better distribution
      const workerIdx =
        availableWorkers.length === 1
          ? 0
          : this.selectBestFromTwo(availableWorkers, 0, Math.min(1, availableWorkers.length - 1));

      const worker = availableWorkers[workerIdx]!;

      // Reserve the worker in this turn; completion wakes the next batch.
      availableWorkers.splice(workerIdx, 1);

      // Execute request (fire and forget, Promise handles resolution)
      this.executeOnWorker(worker, request.method, request.args).then(request.resolve).catch(request.reject);

      processed++;
    }

    // Schedule next batch if there are more requests — same handler, same
    // reason as the enqueue path above.
    if (this.queue.length > 0) {
      this.resumeQueuedRequests();
    }
  }

  /**
   * Helper for P2C selection from an array
   * Returns the index of the better worker between two indices
   */
  private selectBestFromTwo(workers: WorkerInfo<T>[], idx1: number, idx2: number): number {
    const worker1 = workers[idx1]!;
    const worker2 = workers[idx2]!;

    // Simple comparison based on current load and memory
    const score1 = worker1.currentLoad * 10 + (worker1.memoryUsage / this.memoryLimitBytes) * 5;
    const score2 = worker2.currentLoad * 10 + (worker2.memoryUsage / this.memoryLimitBytes) * 5;

    return score1 <= score2 ? idx1 : idx2;
  }

  /**
   * Translate a `FailureTracker` decision into the appropriate
   * pool-level log line. Co-located with the health-check site so
   * a maintainer reading the loop sees the exact message shape.
   * Suppress decisions emit nothing — the whole point.
   */
  private emitHealthDecision(
    decision: IFailureDecision | null,
    workerId: string,
    error: unknown
  ): void {
    if (!decision) return;
    const payload = {
      workerId,
      consecutiveFailures: decision.count,
      elapsedMs: decision.elapsedMs,
      ...(error !== undefined && { error }),
    };
    switch (decision.level) {
      case 'first':
        this.logger.warn(payload, 'Worker health check started failing');
        break;
      case 'continuing':
        this.logger.debug(payload, 'Worker health check still failing');
        break;
      case 'persistent':
        this.logger.error(
          payload,
          'Worker health check persistent failure — worker will be replaced when threshold is reached'
        );
        break;
      case 'suppress':
        break;
      case 'recovery':
        this.logger.info(payload, 'Worker health check recovered');
        break;
      default: {
        // A level the mapping above does not cover would otherwise be
        // silence — the one outcome indistinguishable from `suppress`.
        const unexpected: never = decision.level;
        this.logger.warn({ ...payload, level: unexpected }, 'Unhandled failure-tracker level');
        break;
      }
    }
  }

  /**
   * Private: Setup health monitoring with exponential backoff.
   * Enhanced with failure tracking and backoff for better resilience.
   *
   * T#59: re-entrancy guard. `setInterval` doesn't await the previous
   * tick — if a health-check round takes longer than `baseInterval`
   * (slow workers, big pool), subsequent ticks pile up in flight,
   * each iterating `this.workers` independently. That created
   * concurrent `replaceWorker` calls for the same unhealthy worker,
   * double-restart counters, and bursts of spawns during outages.
   * The `healthCheckRunning` flag drops overlapping ticks.
   */
  private healthCheckRunning = false;
  private setupHealthMonitoring(): void {
    const baseInterval = this.poolOptions.healthCheck?.interval || 30000;
    const HEALTH_CHECK_CONCURRENCY = 10; // Check up to 10 workers in parallel
    const MAX_BACKOFF_MULTIPLIER = 8; // Max 8x the base interval for unhealthy workers

    this.healthCheckTimer = setInterval(async () => {
      if (this.isShuttingDown || this.isDraining || this.healthCheckRunning) return;
      this.healthCheckRunning = true;
      try {
      let healthChanged = false;
      const workers = Array.from(this.workers.values());
      const now = Date.now();

      // Check health in parallel batches for better performance with large pools
      const checkWorkerHealth = async (worker: WorkerInfo<T>): Promise<boolean> => {
        const previousHealth = worker.health;

        // Apply exponential backoff for workers with consecutive failures
        // Skip checks for recently failed workers to reduce load.
        // Shared computeBackoff() with baseMs=1 produces the same
        // capped 2^n multiplier used here (the result is *applied*
        // to baseInterval below, so we want a multiplier, not a
        // delay). Keeps the same arithmetic, kills the third
        // hand-rolled copy of Math.min(Math.pow(2, n), cap).
        if (worker.consecutiveFailures > 0) {
          const backoffMultiplier = computeBackoff({
            attempt: worker.consecutiveFailures - 1,
            baseMs: 1,
            maxMs: MAX_BACKOFF_MULTIPLIER,
          });
          const nextCheckTime = worker.lastHealthyCheck + baseInterval * backoffMultiplier;
          if (now < nextCheckTime) {
            return false; // Skip this check, worker is in backoff period
          }
        }

        try {
          // Try to get health status
          if ('__getHealth' in worker.proxy) {
            const health = await this.probeHealth(worker);
            if (this.isShuttingDown || this.workers.get(worker.id) !== worker) return false;
            worker.health =
              health.status === 'healthy' ? 'healthy' : health.status === 'degraded' ? 'degraded' : 'unhealthy';

            // Reset consecutive failures on successful health check
            if (worker.health === 'healthy') {
              worker.lastHealthyCheck = now;
              worker.consecutiveFailures = 0;
              // Edge-transition log: only fires the once a streak
              // actually broke. No-op for workers that were never
              // failing (returns null), so the steady-state cost
              // is a Map lookup per tick.
              this.emitHealthDecision(this.healthFailures.recordSuccess(worker.id), worker.id, undefined);
            }
          }

        } catch (error) {
          if (this.isShuttingDown || this.workers.get(worker.id) !== worker) return false;
          // Edge-transition log: WARN on first failure, DEBUG on
          // continuing, ERROR exactly once at the persistent
          // threshold, silence after. The per-worker counter
          // still drives the auto-replace gate below.
          const decision = this.healthFailures.recordFailure(worker.id);
          this.emitHealthDecision(decision, worker.id, error);
          worker.health = 'unhealthy';
          worker.consecutiveFailures++;
        }

        // Metrics are collected separately from the health verdict, and
        // deliberately so.
        //
        // This call used to sit inside the try above, so a failed metrics call
        // marked the worker UNHEALTHY and counted toward auto-replacement: a
        // telemetry hiccup restarted a worker that was answering its health
        // probe perfectly well. Health and telemetry are different questions.
        //
        // There is also no way to feature-detect the method first. The guard
        // that used to stand here, `'__getMetrics' in worker.proxy`, is not a
        // guard at all — `worker.proxy` is a Netron interface proxy, and `in`
        // answers true for every name. It has been passing by luck, because the
        // method happens to exist. Attempting the call and treating failure as
        // "no metrics this tick" is the honest equivalent, and the only one
        // available through a proxy.
        try {
          const raw = (await (worker.proxy as { __getMetrics?: () => Promise<IProcessMetrics> })
            .__getMetrics?.()) as IProcessMetrics | undefined;
          if (raw) {
            worker.metrics = this.withDerivedPercentages(worker.id, raw);
          }
        } catch (error) {
          // Stale metrics are better than a wrong health verdict; the scaling
          // rules already treat an absent percentage as unknown.
          this.logger.debug({ workerId: worker.id, error }, 'Worker metrics unavailable this tick');
        }

        return previousHealth !== worker.health;
      };

      // Process workers in parallel batches
      for (let i = 0; i < workers.length; i += HEALTH_CHECK_CONCURRENCY) {
        const batch = workers.slice(i, i + HEALTH_CHECK_CONCURRENCY);
        const results = await Promise.all(batch.map(checkWorkerHealth));
        if (results.some((changed) => changed)) {
          healthChanged = true;
        }
      }

      // Invalidate cache if any health status changed
      if (healthChanged) {
        this.invalidateHealthyWorkersCache();
        this.resumeQueuedRequests();
      }

      // Replace unhealthy workers with restart policy
      // Only replace workers that have exceeded the unhealthy threshold
      const unhealthyThreshold = this.poolOptions.healthCheck?.unhealthyThreshold ?? 3;
      for (const worker of workers) {
        // Heartbeat already owns recovery at its limit, including when both
        // monitors crossed their thresholds on the same failed RPC.
        if (worker.missedHeartbeats >= this.maxMissedHeartbeats) continue;
        if (worker.health === 'unhealthy' && worker.consecutiveFailures >= unhealthyThreshold && !this.isShuttingDown) {
          this.logger.info(
            {
              workerId: worker.id,
              consecutiveFailures: worker.consecutiveFailures,
              restarts: worker.restarts,
            },
            'Replacing unhealthy worker'
          );
          worker.restarts++;
          await this.replaceWorker(worker.id);
        }
      }
      } catch (error) {
        if (error instanceof LifecyclePreempted) {
          this.logger.debug({ error }, 'Pool health recovery deferred to an explicit lifecycle operation');
        } else {
          this.logger.error({ error }, 'Pool health recovery incomplete; remaining workers are still owned');
        }
      } finally {
        this.healthCheckRunning = false;
      }
    }, baseInterval);
  }

  /**
   * Private: Setup auto-scaling.
   *
   * T#71: re-entrancy guard. `scale()` can take seconds (spawn/destroy
   * workers); `setInterval` doesn't wait. Without this guard, a single
   * overrunning tick would race subsequent ticks and double-scale.
   */
  private autoScaleRunning = false;
  /**
   * T#80 — consecutive failure counter for exponential auto-scale
   * backoff. When `scale()` throws (spawn refuses, dist missing,
   * worker init crashes etc.), pre-T#80 the pool kept retrying
   * every `checkInterval` (10s default) forever — generating
   * thousands of failed spawn attempts per hour, swamping the
   * janitor with orphan churn and burying the actually-actionable
   * first-error log under repetition. Counter resets on any
   * successful scale OR on a tick where no scaling was needed.
   */
  private autoScaleConsecutiveFailures = 0;
  private autoScaleNextRetryAt = 0;
  private setupAutoScaling(): void {
    if (!this.poolOptions.autoScale?.enabled) return;

    const checkInterval = this.poolOptions.autoScale?.checkInterval ?? 10_000;
    /**
     * Max backoff cap on the auto-scale failure path. 5 min keeps
     * the operator's intervention window short (they'll notice the
     * problem) without log-spamming during transient outages.
     */
    const FAILURE_BACKOFF_MAX_MS = 5 * 60_000;

    this.autoScaleTimer = setInterval(async () => {
      if (this.isShuttingDown || this.isDraining) return;
      if (this.autoScaleRunning) return;

      // T#80: skip the tick if we're in a failure-backoff window.
      const now = Date.now();
      if (now < this.autoScaleNextRetryAt) return;

      this.autoScaleRunning = true;

      try {
        // `??`, not `||`: zero is a meaningful setting for every number in
        // this block — "no cooldown", "scale at any utilisation" — and `||`
        // silently replaced it with the default, so those configurations could
        // not take effect at all.
        const cooldownPeriod = this.poolOptions.autoScale?.cooldownPeriod ?? 60000;

        if (now - this.lastScaleCheck < cooldownPeriod) return;

        const metrics = this.metrics;
        const config = this.poolOptions.autoScale!;

        // Check if we need to scale up.
        //
        // `metrics.cpuPercent` and `metrics.memoryPercent` are the only figures
        // comparable to these thresholds. `metrics.cpu` is cumulative CPU
        // SECONDS and `metrics.memory` is BYTES, and comparing those against 70
        // and 80 is what made this pool a ratchet: memory above "80%" was true
        // for any worker holding more than eighty bytes, so every cooldown
        // scaled up until `max`, while scale-down required memory below 40
        // bytes and so could never fire. Observed on a live stand as two pools
        // configured for 2 instances each running 8 apiece, growing one step
        // per 30s cooldown and never shrinking.
        //
        // A percentage that is absent means "not measured yet" — that rule
        // abstains rather than voting. Voting zero would read as idle and
        // trigger scale-down on a pool nobody has measured.
        const queueThreshold = config.queueThreshold ?? 50;
        const targetCpu = config.targetCPU ?? 70;
        const targetMemory = config.targetMemory ?? 80;

        const cpuOverTarget = metrics.cpuPercent !== undefined && metrics.cpuPercent > targetCpu;
        const memoryOverTarget = metrics.memoryPercent !== undefined && metrics.memoryPercent > targetMemory;

        const shouldScaleUp =
          cpuOverTarget ||
          memoryOverTarget ||
          (metrics.saturation ?? 0) > (config.scaleUpThreshold ?? 0.8) ||
          this.queue.length > queueThreshold;

        // Check if we need to scale down (proportional to target thresholds).
        // Same rule, mirrored: an unmeasured resource cannot be called idle, so
        // its absence blocks scale-down rather than permitting it.
        const scaleDownCpu = targetCpu * 0.4; // 40% of target = idle
        const scaleDownMemory = targetMemory * 0.5; // 50% of target = idle
        const cpuIdle = metrics.cpuPercent !== undefined && metrics.cpuPercent < scaleDownCpu;
        const memoryIdle = metrics.memoryPercent !== undefined && metrics.memoryPercent < scaleDownMemory;

        const shouldScaleDown =
          cpuIdle &&
          memoryIdle &&
          (metrics.saturation ?? 0) < (config.scaleDownThreshold ?? 0.3);

        if (shouldScaleUp && this.workers.size < (config.max ?? 10)) {
          // Proportional scaling: scale step based on queue pressure
          const queuePressure = this.queue.length / queueThreshold;
          const scaleStep = Math.max(1, Math.ceil(queuePressure));
          const maxWorkers = config.max ?? 10;
          const newSize = Math.min(this.workers.size + scaleStep, maxWorkers);
          await this.scale(newSize);
          this.lastScaleCheck = now;
          // T#80: success — reset failure counter.
          this.autoScaleConsecutiveFailures = 0;
        } else if (shouldScaleDown && this.workers.size > (config.min ?? 1)) {
          const newSize = Math.max(this.workers.size - 1, config.min ?? 1);
          await this.scale(newSize);
          this.lastScaleCheck = now;
          this.autoScaleConsecutiveFailures = 0;
        } else {
          // No-op tick (within thresholds) — reset failures so a
          // post-recovery period of quiet doesn't keep us in
          // backoff for a future failure.
          this.autoScaleConsecutiveFailures = 0;
        }
      } catch (error) {
        // T#80: exponential backoff on consecutive scaling failures.
        // Counter increments per FAILED call; the timer keeps firing
        // at `checkInterval` but we skip every tick until
        // `autoScaleNextRetryAt` passes.
        this.autoScaleConsecutiveFailures += 1;
        const failures = this.autoScaleConsecutiveFailures;
        const backoffMultiplier = Math.min(2 ** (failures - 1), Math.ceil(FAILURE_BACKOFF_MAX_MS / checkInterval));
        const backoffMs = Math.min(checkInterval * backoffMultiplier, FAILURE_BACKOFF_MAX_MS);
        this.autoScaleNextRetryAt = Date.now() + backoffMs;
        this.logger.error(
          {
            err: error instanceof Error ? error : new Error(String(error)),
            consecutiveFailures: failures,
            nextRetryInMs: backoffMs,
          },
          'Error during auto-scaling check',
        );
      } finally {
        this.autoScaleRunning = false;
      }
    }, checkInterval);
  }

  /**
   * Private: Setup worker recycling
   * Enhanced with memory-based recycling for better resource management.
   *
   * T#59: re-entrancy guard — same rationale as `setupHealthMonitoring`.
   * Recycling can take seconds per worker (spawn → drain → kill); a
   * naive setInterval would queue overlapping ticks during sustained
   * recycle pressure and double-recycle workers.
   */
  private recyclingRunning = false;
  private setupRecycling(): void {
    this.recycleTimer = setInterval(async () => {
      if (this.isShuttingDown) return;
      if (this.recyclingRunning) return;
      this.recyclingRunning = true;

      try {
        const now = Date.now();
        const maxLifetime = this.poolOptions.maxLifetime || 3600000;
        const recycleAfter = this.poolOptions.recycleAfter || 10000;

        for (const worker of this.workers.values()) {
          // Check standard recycling conditions
          const ageBasedRecycle = now - worker.created > maxLifetime;
          const requestBasedRecycle = worker.requests > recycleAfter;

          // Memory-based recycling: recycle if memory exceeds limit
          const memoryBasedRecycle = worker.memoryUsage > this.memoryLimitBytes;

          // Also recycle if memory has been consistently high (over warning threshold)
          const memoryWarningRecycle =
            worker.memoryUsage > this.memoryLimitBytes * this.memoryWarningThreshold &&
            worker.peakMemoryUsage > this.memoryLimitBytes * 0.9;

          const shouldRecycle = ageBasedRecycle || requestBasedRecycle || memoryBasedRecycle || memoryWarningRecycle;

          if (shouldRecycle) {
            const reason = memoryBasedRecycle
              ? 'memory_limit'
              : memoryWarningRecycle
                ? 'memory_warning'
                : requestBasedRecycle
                  ? 'request_count'
                  : 'max_lifetime';

            this.logger.info(
              {
                workerId: worker.id,
                reason,
                memoryUsage: Math.round(worker.memoryUsage / 1024 / 1024),
                requests: worker.requests,
                age: Math.round((now - worker.created) / 1000),
              },
              'Recycling worker'
            );

            await this.replaceWorker(worker.id);
          }
        }
      } catch (error) {
        this.logger.error({ error }, 'Error during worker recycling');
      } finally {
        this.recyclingRunning = false;
      }
    }, 60000); // Check every minute
  }

  /**
   * Private: Setup memory monitoring for workers.
   * Tracks memory usage and triggers recycling when limits are exceeded.
   *
   * T#71: re-entrancy guard — same rationale as the other interval-
   * driven monitors. Memory metrics from `__getMetrics()` can take
   * variable time; without the guard, overlapping ticks would race
   * to write `worker.memoryUsage` / `peakMemoryUsage`.
   */
  private memoryMonitorRunning = false;
  private setupMemoryMonitoring(): void {
    const MEMORY_CHECK_INTERVAL = 15000; // 15 seconds

    this.memoryMonitorTimer = setInterval(async () => {
      if (this.isShuttingDown) return;
      if (this.memoryMonitorRunning) return;
      this.memoryMonitorRunning = true;
      try {

      const workers = Array.from(this.workers.values());

      // Collect memory metrics in parallel for efficiency
      await Promise.all(
        workers.map(async (worker) => {
          try {
            if ('__getMetrics' in worker.proxy) {
              const metrics = await (worker.proxy as any).__getMetrics();
              // Resident set, not heap. `memoryLimit` is documented as "Memory
              // limit per worker ... Workers exceeding this limit will be
              // recycled" — that is the process's footprint on the machine, and
              // `heapUsed` is a fraction of it (66 MB heap against 149 MB
              // resident on one live worker). Recycling on heap meant a worker
              // holding three times its configured limit in real memory was
              // never recycled, and the "using N MB of 512 MB" line reported to
              // operators understated by the same factor. Heap stays available
              // as a fallback for reporters that do not send rss.
              const footprint =
                typeof metrics?.memoryRss === 'number' ? metrics.memoryRss : metrics?.memory;
              if (typeof footprint === 'number') {
                worker.memoryUsage = footprint;
                worker.peakMemoryUsage = Math.max(worker.peakMemoryUsage, footprint);

                // Update weight based on memory pressure (lower weight = less likely to be selected)
                const memoryRatio = footprint / this.memoryLimitBytes;
                if (memoryRatio > 0.9) {
                  worker.weight = 10; // Very low weight when memory is critical
                } else if (memoryRatio > 0.7) {
                  worker.weight = 50; // Reduced weight when memory is high
                } else {
                  worker.weight = 100; // Full weight when memory is healthy
                }
              }
            }
          } catch (error) {
            this.logger.debug({ error, workerId: worker.id }, 'Failed to collect memory metrics');
          }
        })
      );

      // Emit memory status event for monitoring
      const totalMemory = workers.reduce((sum, w) => sum + w.memoryUsage, 0);
      const avgMemory = workers.length > 0 ? totalMemory / workers.length : 0;

      this.emit('pool:memory', {
        totalMemory,
        avgMemory,
        workers: workers.map((w) => ({
          id: w.id,
          memory: w.memoryUsage,
          peak: w.peakMemoryUsage,
        })),
      });
      } finally {
        this.memoryMonitorRunning = false;
      }
    }, MEMORY_CHECK_INTERVAL);
  }

  /**
   * Private: Setup heartbeat monitoring.
   * Detects unresponsive workers faster than health checks.
   *
   * T#71: re-entrancy guard. With many workers or a long timeout,
   * a heartbeat sweep can run longer than the configured interval.
   * Pre-T#71 overlapping ticks raced to
   * write `missedHeartbeats` AND `replaceWorker` for the same
   * unresponsive worker.
   */
  private heartbeatRunning = false;
  private setupHeartbeatMonitoring(): void {
    const interval = heartbeatDelay(this.poolOptions.heartbeat?.interval, 10_000);
    const timeout = heartbeatDelay(this.poolOptions.heartbeat?.timeout, 5_000);

    this.heartbeatTimer = setInterval(async () => {
      if (this.isShuttingDown) return;
      if (this.heartbeatRunning) return;
      this.heartbeatRunning = true;
      try {

      const workers = Array.from(this.workers.values());

      await Promise.all(
        workers.map(async (worker) => {
          let timeoutHandle: NodeJS.Timeout | null = null;
          try {
            // Send heartbeat with timeout (T#71: clear timer on race win).
            const heartbeatPromise = this.probeHealth(worker).then(() => true, () => false);
            const timeoutPromise = new Promise<boolean>((resolve) => {
              timeoutHandle = setTimeout(() => resolve(false), timeout);
            });

            const responded = await Promise.race([heartbeatPromise, timeoutPromise]);
            if (timeoutHandle) { clearTimeout(timeoutHandle); timeoutHandle = null; }
            if (this.isShuttingDown || this.workers.get(worker.id) !== worker) return;

            if (responded) {
              worker.missedHeartbeats = 0;
            } else {
              worker.missedHeartbeats++;

              if (worker.missedHeartbeats >= this.maxMissedHeartbeats) {
                this.logger.warn(
                  {
                    workerId: worker.id,
                    missedHeartbeats: worker.missedHeartbeats,
                  },
                  'Worker unresponsive - marking unhealthy'
                );

                worker.health = 'unhealthy';
                this.unhealthyWorkers.add(worker.id);
                this.invalidateHealthyWorkersCache();
                this.emit('worker:unresponsive', { workerId: worker.id });

                // Trigger replacement if auto-healing is desired
                if (!this.isShuttingDown) {
                  await this.replaceWorker(worker.id);
                }
              }
            }
          } catch (error) {
            this.logger.debug({ error, workerId: worker.id }, 'Heartbeat recovery failed');
          } finally {
            if (timeoutHandle) clearTimeout(timeoutHandle);
          }
        })
      );
      } finally {
        this.heartbeatRunning = false;
      }
    }, interval);
  }

  private probeHealth(worker: WorkerInfo<T>): Promise<IHealthStatus> {
    // A timeout ends this heartbeat's wait, not the underlying RPC. Subsequent
    // ticks keep their own deadlines while the same worker is still answering.
    return worker.healthProbe ??= Promise.resolve().then(async () => {
      const health = await worker.proxy.__getHealth();
      if (isUnreachableWorker(health)) throw new Error('Worker health RPC failed');
      return health;
    }).finally(() => { worker.healthProbe = undefined; });
  }

  /**
   * Private: Replace a worker
   */
  private async replaceWorker(workerId: string): Promise<void> {
    try { await this.membership.enqueue('pool', 'crash-restart', () => this.replaceWorkerNow(workerId)); }
    finally { this.emit('pool:membership-settled'); }
  }

  private async replaceWorkerNow(workerId: string): Promise<void> {
    // A queued replacement may have been made obsolete by a resize or drain.
    if (this.isShuttingDown || this.isDraining || !this.workers.has(workerId)) return;
    for (const [previous, replacement] of this.replacements) {
      if (replacement === workerId && this.workers.has(previous)) {
        throw Errors.conflict(`Cannot replace worker ${workerId}: exit of its previous worker ${previous} is still unconfirmed`);
      }
    }
    this.logger.info({ workerId }, 'Replacing pool worker');

    // Preserve the previous worker until its replacement exists, but do not
    // multiply replacements when termination repeatedly fails. A resize may
    // have removed the replacement; only then is a fresh one needed.
    const replacement = this.replacements.get(workerId);
    if (replacement === undefined || !this.workers.has(replacement)) await this.spawnWorker(workerId);

    // Then shutdown old worker
    await this.shutdownWorker(workerId);

    this.emit('worker:replaced', { workerId });
  }

  /**
   * Private: Warmup the pool
   */
  private async warmupPool(): Promise<void> {
    this.logger.info('Warming up process pool');

    // Execute a simple method on each worker
    const warmupPromises = Array.from(this.workers.values()).map(async (worker) => {
      try {
        if ('__getHealth' in worker.proxy) {
          await this.probeHealth(worker);
        }
      } catch (error) {
        this.logger.debug({ error, workerId: worker.id }, 'Warmup failed');
      }
    });

    await Promise.all(warmupPromises);
  }

  /**
   * Private: Scale up
   */
  private async scaleUp(count: number): Promise<void> {
    const spawnPromises = [];
    for (let i = 0; i < count; i++) {
      spawnPromises.push(this.spawnWorker());
    }
    await this.settleMembership(spawnPromises, 'grow');
  }

  /**
   * Private: Scale down - parallelized for efficiency
   */
  private async scaleDown(count: number): Promise<void> {
    // Select workers to remove (prefer idle ones)
    const sortedWorkers = Array.from(this.workers.values()).sort((a, b) => a.currentLoad - b.currentLoad);

    const toRemove = sortedWorkers.slice(0, count);

    // Parallel shutdown for faster scale-down
    await this.settleMembership(toRemove.map((worker) => this.shutdownWorker(worker.id)), 'shrink');
  }

  private async settleMembership(operations: Promise<void>[], operation: string): Promise<void> {
    // A rejected sibling must not release the queue while other workers are
    // still arriving or exiting. Keep survivors owned and report partial work.
    const results = await Promise.allSettled(operations);
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason),
      `Pool ${operation} incomplete (${this.workers.size} workers remain): ${failures.map(result => String(result.reason)).join('; ')}`);
  }

  /**
   * Private: Wait for active requests
   */
  private async waitForActiveRequests(): Promise<void> {
    const maxWait = 30000; // 30 seconds
    const startTime = Date.now();

    while (this.active > 0 && Date.now() - startTime < maxWait) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    if (this.active > 0) {
      this.logger.warn({ active: this.active }, 'Timed out waiting for active requests');
    }
  }

  /**
   * Private: Calculate throughput
   */
  private calculateThroughput(): number {
    // Requests per second over last minute
    const recentHistory = this.scaleHistory.filter((h) => Date.now() - h.timestamp < 60000);

    if (recentHistory.length === 0) return 0;

    const firstEntry = recentHistory[0];
    if (!firstEntry) return 0;

    const duration = (Date.now() - firstEntry.timestamp) / 1000;
    return duration > 0 ? this.successfulRequests / duration : 0;
  }

  /**
   * Private: Calculate saturation
   */
  /**
   * Turns a worker's raw reading into the percentages the scaling rules need.
   *
   * The raw payload reports cumulative CPU seconds and heap bytes. Those are
   * the right things to report — they are what the process actually knows —
   * but they are not comparable to `targetCPU` and `targetMemory`, which are
   * percentages by name, by default value (70 and 80) and by the company they
   * keep (`scaleUpThreshold` is a 0..1 ratio).
   *
   * CPU becomes a rate here rather than in the worker because a rate needs two
   * samples and an interval, and the pool is what holds both. The first sample
   * for a worker therefore yields no percentage at all — deliberately absent
   * rather than zero, so a rule can decline to vote instead of voting "idle".
   */
  private withDerivedPercentages(workerId: string, raw: IProcessMetrics): IProcessMetrics {
    const now = Date.now();
    const derived: IProcessMetrics = { ...raw };

    if (typeof raw.cpu === 'number') {
      const previous = this.cpuSamples.get(workerId);
      if (previous) {
        const elapsedSeconds = (now - previous.at) / 1000;
        const cpuSeconds = raw.cpu - previous.seconds;
        // A restarted worker resets its counter; a zero interval divides by
        // zero. Either way there is no rate to report for this sample.
        if (elapsedSeconds > 0 && cpuSeconds >= 0) {
          derived.cpuPercent = (cpuSeconds / elapsedSeconds) * 100;
        }
      }
      this.cpuSamples.set(workerId, { seconds: raw.cpu, at: now });
    }

    const footprint = typeof raw.memoryRss === 'number' ? raw.memoryRss : raw.memory;
    if (typeof footprint === 'number' && this.memoryLimitBytes > 0) {
      derived.memoryPercent = (footprint / this.memoryLimitBytes) * 100;
    }

    return derived;
  }

  private calculateSaturation(): number {
    const totalCapacity = this.workers.size * 2; // Assume each worker can handle 2 concurrent
    const currentLoad = this.active + this.queue.length;
    return totalCapacity > 0 ? currentLoad / totalCapacity : 0;
  }

  /**
   * Private: Handle circuit breaker failure
   */
  private handleCircuitBreakerFailure(): void {
    this.circuitBreaker.failures++;
    this.circuitBreaker.lastFailTime = Date.now();

    const threshold = this.poolOptions.circuitBreaker?.threshold || 5;

    if (this.circuitBreaker.failures >= threshold && !this.circuitBreaker.isOpen) {
      this.openCircuitBreaker();
    }
  }

  /**
   * Tracked handle of the pending half-open transition timer.
   * Cleared by `closeCircuitBreaker` (recovery before the deadline)
   * and by `destroy()` (pool shutdown).
   *
   * T#60: pre-T#60 the half-open setTimeout was fired-and-forgotten —
   * it kept the event loop alive for the full `timeout` (default 60s)
   * even after the circuit recovered or the pool was destroyed.
   */
  private circuitBreakerHalfOpenTimer?: NodeJS.Timeout;

  /**
   * Private: Open circuit breaker.
   */
  private openCircuitBreaker(): void {
    this.circuitBreaker.isOpen = true;
    this.circuitBreaker.successAfterOpen = 0;

    this.logger.warn('Circuit breaker opened');
    this.emit('circuitbreaker:open');

    // Schedule half-open attempt; track the handle so it can be
    // cleared on early recovery or pool shutdown.
    if (this.circuitBreakerHalfOpenTimer) {
      clearTimeout(this.circuitBreakerHalfOpenTimer);
    }
    const timeout = this.poolOptions.circuitBreaker?.timeout || 60000;
    this.circuitBreakerHalfOpenTimer = setTimeout(() => {
      this.circuitBreakerHalfOpenTimer = undefined;
      if (this.circuitBreaker.isOpen) {
        this.logger.info('Circuit breaker entering half-open state');
        this.emit('circuitbreaker:halfopen');
      }
    }, timeout);
  }

  /**
   * Private: Close circuit breaker.
   *
   * T#60: clear the half-open timer and reset `lastFailTime`. The
   * pre-T#60 close path left both stale — the timer kept firing,
   * and `shouldTryHalfOpen()` continued to read the old
   * `lastFailTime` for any post-close logic.
   */
  private closeCircuitBreaker(): void {
    this.circuitBreaker.isOpen = false;
    this.circuitBreaker.failures = 0;
    this.circuitBreaker.successAfterOpen = 0;
    this.circuitBreaker.lastFailTime = 0;

    if (this.circuitBreakerHalfOpenTimer) {
      clearTimeout(this.circuitBreakerHalfOpenTimer);
      this.circuitBreakerHalfOpenTimer = undefined;
    }

    this.logger.info('Circuit breaker closed');
    this.emit('circuitbreaker:close');
  }

  /**
   * Private: Check if should try half-open
   */
  private shouldTryHalfOpen(): boolean {
    const timeout = this.poolOptions.circuitBreaker?.timeout || 60000;
    return Date.now() - this.circuitBreaker.lastFailTime > timeout;
  }

  /**
   * Private: Emit event
   */
  private emit(event: string, data?: any): void {
    this.emitter.emit(event, data);
  }

  /**
   * Public: Subscribe to pool events
   */
  on(event: string, listener: (...args: any[]) => void): void {
    this.emitter.on(event, listener);
  }

  /**
   * Public: Unsubscribe from pool events
   */
  off(event: string, listener: (...args: any[]) => void): void {
    this.emitter.off(event, listener);
  }
}
