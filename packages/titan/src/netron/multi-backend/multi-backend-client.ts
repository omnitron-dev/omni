/**
 * Multi-Backend Client
 *
 * High-level client that manages multiple backend connections with
 * intelligent routing, load balancing, health monitoring, and failover.
 *
 * @module @omnitron-dev/titan/netron/multi-backend
 */

import { EventEmitter } from '@omnitron-dev/eventemitter';
import { retryDelayFloorMs } from '@omnitron-dev/netron-protocol';
import { getCurrentInvocationContext } from '../invocation-context.js';
import { requestDuration } from '../transport/http/request-budget.js';
import { BackendPool } from './backend-pool.js';
import { BackendClient, isAccessRefusal } from './backend-client.js';
import { isBackendCandidate, ServiceRouter } from './service-router.js';
import { TitanError, ErrorCode } from '../../errors/index.js';
import type {
  MultiBackendClientOptions,
  BackendConfig,
  BackendStatus,
  BackendHealth,
  MultiBackendMetrics,
  MultiBackendRequestContext,
  MultiBackendRequestHints,
  ServiceRoute,
  ServiceRouterConfig,
} from './types.js';

export interface BackendCallFailure {
  readonly outcome: 'not-sent' | 'unknown' | 'rejected';
  readonly cancelled: boolean;
  readonly backendId?: string;
}

// Keep dispatch evidence local. Never infer it from remote error.details.
const failures = new WeakMap<Error, BackendCallFailure>();

export function getBackendCallFailure(error: unknown): BackendCallFailure {
  const failure = error instanceof Error ? failures.get(error) : undefined;
  return failure ?? { outcome: 'unknown', cancelled: false };
}

/**
 * Multi-backend client events
 */
export interface MultiBackendClientEvents {
  connect: () => void;
  disconnect: () => void;
  backendConnect: (backendId: string) => void;
  backendDisconnect: (backendId: string, reason?: string) => void;
  backendHealthChange: (backendId: string, health: BackendHealth) => void;
  backendError: (backendId: string, error: Error) => void;
  failover: (from: string, to: string, service: string) => void;
  error: (error: Error) => void;
}

/**
 * Circuit breaker state
 */
interface CircuitBreakerState {
  state: 'closed' | 'open' | 'half-open';
  /**
   * Timestamps of the failures still inside the tracking window, oldest first.
   *
   * This used to be a plain `failures` counter that only a success reset, so
   * `circuitBreaker.window` — declared, documented with a 60s default — did
   * nothing: failures an hour apart counted the same as failures a
   * millisecond apart, and a backend failing once a day would eventually open
   * the circuit. A breaker that cannot forget is not measuring a failure
   * RATE, which is the whole thing it is asked to measure.
   */
  failureTimes: number[];
  lastFailure?: number;
  lastAttempt?: number;
}

/** Default error-tracking window for the circuit breaker (ms). */
const DEFAULT_CIRCUIT_WINDOW_MS = 60_000;

/**
 * Default client options
 */
const DEFAULT_OPTIONS: Required<
  Pick<
    MultiBackendClientOptions,
    | 'defaultTransport'
    | 'timeout'
    | 'healthChecks'
    | 'healthCheckInterval'
    | 'unhealthyThreshold'
    | 'healthyThreshold'
    | 'failover'
    | 'maxFailoverAttempts'
  >
> = {
  defaultTransport: 'http',
  timeout: 30000,
  healthChecks: true,
  healthCheckInterval: 30000,
  unhealthyThreshold: 3,
  healthyThreshold: 2,
  failover: true,
  maxFailoverAttempts: 2,
};

/**
 * Multi-Backend Client
 *
 * Provides a unified interface to multiple backend servers with:
 * - Intelligent service-based routing
 * - Load balancing (round-robin, random, least-connections, weighted)
 * - Health monitoring and automatic failover
 * - Circuit breaker pattern
 * - Connection pooling
 */
export class MultiBackendClient extends EventEmitter {
  private pool: BackendPool;
  private router: ServiceRouter;
  private options: MultiBackendClientOptions & typeof DEFAULT_OPTIONS;
  private circuitBreakers: Map<string, CircuitBreakerState>;
  private totalFailovers = 0;
  private isConnected = false;

  constructor(options: MultiBackendClientOptions) {
    super();

    this.options = {
      ...DEFAULT_OPTIONS,
      ...options,
    };

    // Initialize components
    this.pool = new BackendPool({
      healthChecks: this.options.healthChecks,
      healthCheckInterval: this.options.healthCheckInterval,
      unhealthyThreshold: this.options.unhealthyThreshold,
      healthyThreshold: this.options.healthyThreshold,
    });

    this.router = new ServiceRouter(this.options.router);
    this.circuitBreakers = new Map();

    // Set up pool event handlers
    this.setupPoolEventHandlers();

    // Initialize backends
    this.initializeBackends(options.backends);
  }

  /**
   * Set up event handlers for the backend pool
   */
  private setupPoolEventHandlers(): void {
    // Clear identity-bound state synchronously with removal, before the ID
    // can be registered again and start accepting traffic.
    this.pool.on('backendRemoved', (backendId: string) => {
      this.circuitBreakers.delete(backendId);
      this.router.forgetBackend(backendId);
    });

    this.pool.on('backendConnect', (backendId: string) => {
      this.emit('backendConnect', backendId);
    });

    this.pool.on('backendDisconnect', (backendId: string, reason: string) => {
      this.emit('backendDisconnect', backendId, reason);
    });

    this.pool.on('backendHealthChange', (backendId: string, health: BackendHealth) => {
      this.emit('backendHealthChange', backendId, health);
    });

    this.pool.on('backendError', (backendId: string, error: Error) => {
      this.emit('backendError', backendId, error);
    });
  }

  /**
   * Initialize backends from configuration
   */
  private initializeBackends(configs: BackendConfig[]): void {
    for (const config of configs) {
      // Apply defaults
      const fullConfig: BackendConfig = {
        ...config,
        transport: config.transport ?? this.options.defaultTransport,
        timeout: config.timeout ?? this.options.timeout,
        headers: { ...this.options.headers, ...config.headers },
      };

      this.pool.addBackend(fullConfig);

      // Initialize circuit breaker if enabled
      if (this.options.circuitBreaker?.enabled) {
        this.circuitBreakers.set(config.id, {
          state: 'closed',
          failureTimes: [],
        });
      }
    }
  }

  /**
   * Connect to all backends
   */
  async connect(): Promise<void> {
    if (this.isConnected) return;

    // Claim the state BEFORE awaiting, the way `BackendPool.start()` does one
    // layer down. A flag written after an await guards the second call but not
    // the second caller: a `disconnect()` arriving during the await used to
    // read `isConnected === false`, conclude there was nothing to shut down and
    // resolve — leaving every backend socket and the health-check probe open
    // while its caller had been told the client was closed. Shutdown during
    // startup is the ordinary way to reach that, not an exotic interleaving.
    this.isConnected = true;
    try {
      await this.pool.start();
    } catch (error) {
      this.isConnected = false;
      throw error;
    }

    // Cleared while we were connecting: a disconnect() already ran and this
    // connection is unwanted. Announcing it would tell every listener the
    // opposite of what the caller asked for.
    if (!this.isConnected) return;

    this.emit('connect');
  }

  /**
   * Disconnect from all backends
   */
  async disconnect(): Promise<void> {
    if (!this.isConnected) return;

    this.isConnected = false;
    await this.pool.stop();
    this.emit('disconnect');
  }

  /**
   * Invoke a service method. A second attempt requires explicit call-level consent.
   */
  async invoke<T = unknown>(
    service: string,
    method: string,
    args: unknown[] = [],
    options?: {
      context?: MultiBackendRequestContext;
      hints?: MultiBackendRequestHints;
    }
  ): Promise<T> {
    const parent = getCurrentInvocationContext();
    const signal = options?.hints?.signal;
    const cancelled = () => Boolean(parent?.signal?.aborted || signal?.aborted);
    let dispatched: string | undefined;
    let attempts = 0;
    const failure = (error: unknown) => {
      if (error instanceof Error) {
        const rejected = attempts === 1 && isAccessRefusal(error);
        failures.set(error, Object.freeze({
          outcome: dispatched === undefined ? 'not-sent' : rejected ? 'rejected' : 'unknown',
          cancelled: cancelled(),
          backendId: dispatched,
        }));
      }
      return error;
    };
    if (!this.isConnected) {
      throw failure(new TitanError({
        code: ErrorCode.SERVICE_UNAVAILABLE,
        message: 'Multi-backend client is not connected',
      }));
    }

    const deadline = Math.min(
      parent?.deadline ?? Infinity,
      performance.now() + requestDuration(this.options.timeout, options?.hints?.timeout),
    );
    const remaining = () => {
      const timeout = Math.floor(deadline - performance.now());
      if (!(timeout > 0) || cancelled()) {
        throw failure(new TitanError({ code: ErrorCode.REQUEST_TIMEOUT, message: 'Request cancelled or deadline exceeded' }));
      }
      return timeout;
    };

    const available = this.pool.getBackendStatuses().filter(b => this.isCircuitClosed(b.id));
    const selection = this.router.selectBackend(service, available, {
      forcedBackendId: options?.context?.backendId,
      clientRegion: this.options.router?.clientRegion,
    });
    const unavailable = () => new TitanError({
      code: ErrorCode.SERVICE_UNAVAILABLE, message: `No backend available for service ${service}`, details: { service, method },
    });
    const required = options?.hints?.noFailover ? options.context?.backendId : undefined;
    if (!selection || (required !== undefined && selection.backendId !== required)) throw failure(unavailable());

    // Snapshot the selected instances. Reusing a removed backend's ID does
    // not admit its replacement to an operation already in progress.
    const canReplay = this.options.failover && options?.hints?.idempotent === true &&
      !options.hints.noFailover && this.options.maxFailoverAttempts > 0;
    const candidates = [this.pool.getBackend(selection.backendId)];
    if (canReplay) for (const id of selection.alternatives ?? []) candidates.push(this.pool.getBackend(id));
    const admitted = (backend: BackendClient) => this.pool.getBackend(backend.id) === backend &&
      isBackendCandidate(backend) && this.isCircuitClosed(backend.id);

    let previous: string | undefined;
    let lastError: TitanError | undefined;
    for (const backend of candidates) {
      if (!backend || !admitted(backend)) continue;
      if (previous !== undefined) {
        remaining();
        this.emit('failover', previous, backend.id, service);
        // Listeners may drain or replace a destination before dispatch.
        if (!admitted(backend)) continue;
      }
      const timeout = remaining();
      this.router.incrementConnections(backend.id);
      try {
        const result = await backend.invoke<T>(service, method, args, {
          context: options?.context, hints: { ...options?.hints, timeout },
          beforeDispatch: () => {
            // A serializer or asynchronous lookup may have drained the target.
            remaining();
            if (!admitted(backend)) throw unavailable();
            if (attempts > 0) this.totalFailovers++;
            attempts++;
            dispatched = backend.id;
          },
        });
        if (this.pool.getBackend(backend.id) === backend) this.recordSuccess(backend.id);
        return result;
      } catch (error) {
        if (dispatched === backend.id && !cancelled() && !isAccessRefusal(error) && this.pool.getBackend(backend.id) === backend) {
          this.recordFailure(backend.id);
        }
        if (!canReplay || cancelled() || attempts > this.options.maxFailoverAttempts || !(error instanceof TitanError) ||
            !error.isRetryable() || retryDelayFloorMs(error) > 0) throw failure(error);
        previous = backend.id;
        lastError = error;
      } finally {
        if (this.pool.getBackend(backend.id) === backend) this.router.decrementConnections(backend.id);
      }
    }
    throw failure(lastError ?? unavailable());
  }

  /**
   * Check if circuit breaker allows requests
   */
  private isCircuitClosed(backendId: string): boolean {
    if (!this.options.circuitBreaker?.enabled) return true;

    const breaker = this.circuitBreakers.get(backendId);
    if (!breaker) return true;

    if (breaker.state === 'closed') return true;

    if (breaker.state === 'half-open') {
      // Allow one request through
      return true;
    }

    // Circuit is open - check if reset timeout has passed
    const resetTimeout = this.options.circuitBreaker.resetTimeout ?? 30000;
    if (breaker.lastFailure && Date.now() - breaker.lastFailure > resetTimeout) {
      // Transition to half-open
      breaker.state = 'half-open';
      return true;
    }

    return false;
  }

  /**
   * Record successful request for circuit breaker
   */
  private recordSuccess(backendId: string): void {
    if (!this.options.circuitBreaker?.enabled) return;

    const breaker = this.circuitBreakers.get(backendId);
    if (!breaker) return;

    // If we were half-open, close the circuit
    if (breaker.state === 'half-open') {
      breaker.state = 'closed';
      breaker.failureTimes.length = 0;
    }
  }

  /**
   * Record failed request for circuit breaker
   */
  private recordFailure(backendId: string): void {
    if (!this.options.circuitBreaker?.enabled) return;

    const breaker = this.circuitBreakers.get(backendId);
    if (!breaker) return;

    const now = Date.now();
    breaker.failureTimes.push(now);
    breaker.lastFailure = now;

    // Drop failures that have aged out of the window. Without this the count
    // is cumulative and `window` means nothing.
    const window = this.options.circuitBreaker.window ?? DEFAULT_CIRCUIT_WINDOW_MS;
    const cutoff = now - window;
    while (breaker.failureTimes.length > 0 && breaker.failureTimes[0]! <= cutoff) {
      breaker.failureTimes.shift();
    }

    // If we were half-open, re-open the circuit
    if (breaker.state === 'half-open') {
      breaker.state = 'open';
      return;
    }

    // Check if we should open the circuit
    const threshold = this.options.circuitBreaker.threshold ?? 5;
    if (breaker.failureTimes.length >= threshold) {
      breaker.state = 'open';
    }
  }

  /**
   * Create a service proxy for type-safe method calls
   */
  service<T extends object>(serviceName: string): T {
    return new Proxy({} as T, {
      get:
        (_target, prop: string) =>
        async (...args: unknown[]) =>
          this.invoke(serviceName, prop, args),
    });
  }

  /**
   * Add a backend dynamically
   */
  addBackend(config: BackendConfig): void {
    const fullConfig: BackendConfig = {
      ...config,
      transport: config.transport ?? this.options.defaultTransport,
      timeout: config.timeout ?? this.options.timeout,
      headers: { ...this.options.headers, ...config.headers },
    };

    this.pool.addBackend(fullConfig);

    if (this.options.circuitBreaker?.enabled) {
      this.circuitBreakers.set(config.id, {
        state: 'closed',
        failureTimes: [],
      });
    }
  }

  /**
   * Synchronously stop or resume new calls on this client, retaining the
   * connection and health checks. A false result means the ID is unknown.
   * Before removing a drained backend, wait for its status.inFlight to reach 0.
   */
  setBackendDraining(backendId: string, draining: boolean): boolean {
    const backend = this.pool.getBackend(backendId);
    if (!backend) return false;
    backend.updateConfig({ draining });
    return true;
  }

  /**
   * Remove a backend dynamically
   */
  async removeBackend(backendId: string): Promise<boolean> {
    return this.pool.removeBackend(backendId);
  }

  /**
   * Add a service route
   */
  addRoute(route: ServiceRoute): void {
    this.router.addRoute(route);
  }

  /**
   * Remove a service route
   */
  removeRoute(serviceName: string): boolean {
    return this.router.removeRoute(serviceName);
  }

  /**
   * Update router configuration
   */
  updateRouterConfig(config: Partial<ServiceRouterConfig>): void {
    this.router.updateConfig(config);
  }

  /**
   * Get all backend statuses
   */
  getBackendStatuses(): BackendStatus[] {
    return this.pool.getBackendStatuses();
  }

  /**
   * Get a specific backend status
   */
  getBackendStatus(backendId: string): BackendStatus | undefined {
    return this.pool.getBackendStatus(backendId);
  }

  /**
   * Get client metrics
   */
  getMetrics(): MultiBackendMetrics {
    const backends = this.pool.getBackendStatuses();

    const totalRequests = backends.reduce((sum, b) => sum + b.requestsSent, 0);
    const totalErrors = backends.reduce((sum, b) => sum + b.errors, 0);

    const latencies = backends.filter((b) => b.avgLatency !== undefined).map((b) => b.avgLatency!);
    const avgLatency = latencies.length > 0 ? latencies.reduce((sum, l) => sum + l, 0) / latencies.length : undefined;

    const circuitBreakerStates: Record<
      string,
      { state: 'closed' | 'open' | 'half-open'; failures: number; lastFailure?: number }
    > = {};
    if (this.options.circuitBreaker?.enabled) {
      for (const [id, breaker] of this.circuitBreakers) {
        circuitBreakerStates[id] = {
          // Failures still inside the tracking window — the number the
          // threshold is actually compared against.
          state: breaker.state,
          failures: breaker.failureTimes.length,
          lastFailure: breaker.lastFailure,
        };
      }
    }

    return {
      totalRequests,
      totalErrors,
      totalFailovers: this.totalFailovers,
      avgLatency,
      backends,
      circuitBreakers: this.options.circuitBreaker?.enabled ? circuitBreakerStates : undefined,
    };
  }

  /**
   * Get backend by ID
   */
  getBackend(backendId: string): BackendClient | undefined {
    return this.pool.getBackend(backendId);
  }

  /**
   * Get all backends
   */
  getAllBackends(): BackendClient[] {
    return this.pool.getAllBackends();
  }

  /**
   * Get healthy backends
   */
  getHealthyBackends(): BackendClient[] {
    return this.pool.getHealthyBackends().filter(b => b.isConnected() && this.isCircuitClosed(b.id));
  }

  /**
   * Force health check on all backends
   */
  async healthCheck(): Promise<Map<string, boolean>> {
    return this.pool.runHealthChecks();
  }

  /**
   * Force reconnect a backend
   */
  async reconnectBackend(backendId: string): Promise<void> {
    await this.pool.reconnectBackend(backendId);

    // Reset circuit breaker
    const breaker = this.circuitBreakers.get(backendId);
    if (breaker) {
      breaker.state = 'closed';
      breaker.failureTimes.length = 0;
    }
  }

  /**
   * Force reconnect all backends
   */
  async reconnectAll(): Promise<void> {
    await this.pool.reconnectAll();

    // Reset all circuit breakers
    for (const breaker of this.circuitBreakers.values()) {
      breaker.state = 'closed';
      breaker.failureTimes.length = 0;
    }
  }

  /**
   * Reset all metrics
   */
  resetMetrics(): void {
    this.pool.resetAllMetrics();
    this.totalFailovers = 0;
  }

  /**
   * Get pool statistics
   */
  getPoolStatistics(): {
    total: number;
    connected: number;
    healthy: number;
    unhealthy: number;
    degraded: number;
    unknown: number;
  } {
    return this.pool.getStatistics();
  }

  /**
   * Check if client is connected
   */
  isClientConnected(): boolean {
    return this.isConnected;
  }

  /**
   * Check if any backend is available
   */
  hasAvailableBackend(): boolean {
    return this.isConnected && this.pool.getAllBackends().some(b => isBackendCandidate(b) && this.isCircuitClosed(b.id));
  }

  /**
   * Cleanup resources
   */
  async dispose(): Promise<void> {
    await this.disconnect();
    await this.pool.dispose();
    this.circuitBreakers.clear();
    this.removeAllListeners();
  }
}

/**
 * Create a multi-backend client instance
 */
export function createMultiBackendClient(options: MultiBackendClientOptions): MultiBackendClient {
  return new MultiBackendClient(options);
}
