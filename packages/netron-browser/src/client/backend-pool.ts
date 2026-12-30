/**
 * Backend Pool - Connection Pool Manager
 *
 * Manages a pool of backend connections with:
 * - Lazy initialization of connections
 * - Connection lifecycle management
 * - Health monitoring per backend
 * - Connection state tracking
 *
 * @module client/backend-pool
 */

import { BackendClient, type BackendClientOptions } from './backend-client.js';
import type { BackendAdmission, BackendConfig, BackendPoolEntry, MultiBackendMetrics } from '../types/multi-backend.js';
import { ConnectionState, type ConnectionMetrics } from '../types/index.js';
import { AuthenticationClient } from '../auth/client.js';
import { watchAuthScope } from '../auth/access-scope.js';
import type { AuthOptions } from '../auth/types.js';
import type { IMiddlewareManager } from '../middleware/types.js';

function createEntry(name: string, config: BackendConfig, draining = config.draining ?? false): BackendPoolEntry {
  return { name, config, connected: false, healthy: true, draining, inFlight: 0 };
}

/**
 * Options for creating a BackendPool
 */
export interface BackendPoolOptions {
  /**
   * Base URL for the API gateway
   */
  baseUrl: string;

  /**
   * Backend configurations keyed by backend name
   */
  backends: Record<string, BackendConfig>;

  /**
   * Shared authentication client
   */
  auth?: AuthenticationClient;

  /**
   * Shared middleware manager
   */
  middleware?: IMiddlewareManager;

  /**
   * Default timeout for all backends
   */
  defaultTimeout?: number;

  /**
   * Default headers for all backends
   */
  defaultHeaders?: Record<string, string>;

  /**
   * Health check interval in milliseconds
   * @default 30000 (30 seconds)
   */
  healthCheckInterval?: number;

  /**
   * Enable automatic health checks
   * @default false
   *
   * Maintains a flag; it does NOT change where calls go. This client has no
   * routing to change — `invoke(backend, …)` takes the backend name from the
   * caller — so an unhealthy backend keeps receiving whatever is addressed to
   * it. The only consumers of the result are `getHealthyBackends()` and
   * `getUnhealthyBackends()`, which the caller must read and act on.
   *
   * Worth stating because the opposite is the natural assumption, and it is
   * the kind of assumption that gets tested during an outage: turning this on
   * buys observability, not failover.
   */
  enableHealthChecks?: boolean;
}

/**
 * Backend Pool implementation
 *
 * Manages multiple backend connections efficiently with lazy initialization
 * and optional health monitoring.
 *
 * @example
 * ```typescript
 * const pool = new BackendPool({
 *   baseUrl: 'https://api.example.com',
 *   backends: {
 *     core: { path: '/core' },
 *     storage: { path: '/storage' },
 *   },
 * });
 *
 * // Lazy initialization - client created on first access
 * const coreBackend = pool.get('core');
 * await coreBackend.connect();
 * ```
 */
export class BackendPool {
  private scopeRevision = 0;
  private readonly scopeListeners = new Set<() => void>();
  private readonly authSubscriptions = new Map<AuthenticationClient, () => void>();
  private readonly resolvedAuth = new Map<string, AuthenticationClient>();

  getQueryScopeRevision(): number { return this.scopeRevision; }

  onQueryScopeChange(listener: () => void): () => void {
    this.scopeListeners.add(listener);
    return () => { this.scopeListeners.delete(listener); };
  }

  private readonly changeScope = () => {
    this.scopeRevision++;
    for (const listener of this.scopeListeners) listener();
  };

  // One subscription even if many services share the same auth client. Keep
  // transport creation lazy when a backend only supplies authentication options.
  private trackAuth(name: string, auth: AuthenticationClient | undefined) {
    if (!auth) return;
    this.resolvedAuth.set(name, auth);
    if (!this.authSubscriptions.has(auth))
      this.authSubscriptions.set(auth, watchAuthScope(auth, this.changeScope));
  }

  private forgetAuth(name: string) {
    const auth = this.resolvedAuth.get(name);
    this.resolvedAuth.delete(name);
    if (auth && ![...this.resolvedAuth.values()].includes(auth)) {
      this.authSubscriptions.get(auth)?.();
      this.authSubscriptions.delete(auth);
    }
  }

  private trackConfiguredAuth(name: string, config: BackendConfig) {
    if (!config.auth) this.trackAuth(name, this.auth);
    else if (config.auth instanceof AuthenticationClient) this.trackAuth(name, config.auth);
  }
  private baseUrl: string;
  private backendConfigs: Map<string, BackendConfig>;
  private backendClients: Map<string, BackendClient>;
  private poolEntries: Map<string, BackendPoolEntry>;
  private auth?: AuthenticationClient;
  private middleware?: IMiddlewareManager;
  private defaultTimeout: number;
  private defaultHeaders: Record<string, string>;
  private healthCheckInterval: number;
  private healthCheckTimer?: ReturnType<typeof setInterval>;
  private enableHealthChecks: boolean;

  constructor(options: BackendPoolOptions) {
    this.baseUrl = options.baseUrl.endsWith('/') ? options.baseUrl.slice(0, -1) : options.baseUrl;
    this.backendConfigs = new Map(Object.entries(options.backends));
    this.backendClients = new Map();
    this.poolEntries = new Map();
    this.auth = options.auth;
    this.middleware = options.middleware;
    this.defaultTimeout = options.defaultTimeout || 30000;
    this.defaultHeaders = options.defaultHeaders || {};
    this.healthCheckInterval = options.healthCheckInterval || 30000;
    this.enableHealthChecks = options.enableHealthChecks || false;

    // Initialize pool entries
    for (const [name, config] of this.backendConfigs) {
      this.trackConfiguredAuth(name, config);
      this.poolEntries.set(name, createEntry(name, config));
    }

    // Start health checks if enabled
    if (this.enableHealthChecks) {
      this.startHealthChecks();
    }
  }

  /**
   * Get a backend client by name
   *
   * Creates the client lazily on first access.
   *
   * @param name - Backend name
   * @returns Backend client instance
   * @throws Error if backend not found
   */
  get(name: string): BackendClient {
    // Check if client already exists
    let client = this.backendClients.get(name);
    if (client) {
      return client;
    }

    // Get config
    const config = this.backendConfigs.get(name);
    if (!config) {
      throw new Error(`Backend '${name}' not found in pool`);
    }

    // Resolve per-backend auth (overrides shared auth)
    let backendAuth: AuthenticationClient | undefined;
    if (config.auth) {
      backendAuth =
        config.auth instanceof AuthenticationClient
          ? config.auth
          : new AuthenticationClient(config.auth as AuthOptions);
    }

    this.trackAuth(name, backendAuth || this.auth);
    // Create new client
    const options: BackendClientOptions = {
      name,
      config,
      baseUrl: this.baseUrl,
      auth: backendAuth || this.auth,
      middleware: this.middleware,
      defaultTimeout: this.defaultTimeout,
      defaultHeaders: this.defaultHeaders,
    };

    client = new BackendClient(options, this.poolEntries.get(name)!);
    this.backendClients.set(name, client);

    return client;
  }

  /**
   * Check if a backend exists in the pool
   *
   * @param name - Backend name
   * @returns true if backend exists
   */
  has(name: string): boolean {
    return this.backendConfigs.has(name);
  }

  /** Changes admission without connecting, closing sockets or rewriting routes. */
  setBackendDraining(name: string, draining: boolean): boolean {
    const entry = this.poolEntries.get(name);
    if (!entry) return false;
    entry.draining = draining;
    return true;
  }

  getBackendStatus(name: string): BackendAdmission | undefined {
    const entry = this.poolEntries.get(name);
    return entry && { draining: entry.draining, inFlight: entry.inFlight };
  }

  /**
   * Get all backend names
   *
   * @returns Array of backend names
   */
  getNames(): string[] {
    return Array.from(this.backendConfigs.keys());
  }

  /**
   * Connect to a specific backend
   *
   * @param name - Backend name
   */
  async connect(name: string): Promise<void> {
    const client = this.get(name);
    await client.connect();

    const entry = this.poolEntries.get(name);
    if (entry && this.backendClients.get(name) === client) {
      entry.connected = true;
      entry.healthy = true;
    }
  }

  /**
   * Connect to all backends
   */
  async connectAll(): Promise<void> {
    const connectPromises = Array.from(this.backendConfigs.keys()).map((name) => this.connect(name));
    await Promise.all(connectPromises);
  }

  /**
   * Disconnect from a specific backend
   *
   * @param name - Backend name
   */
  async disconnect(name: string): Promise<void> {
    const client = this.backendClients.get(name);
    if (client) {
      await client.disconnect();

      const entry = this.poolEntries.get(name);
      if (entry && this.backendClients.get(name) === client) {
        entry.connected = false;
      }
    }
  }

  /**
   * Disconnect from all backends
   */
  async disconnectAll(): Promise<void> {
    const disconnectPromises = Array.from(this.backendClients.keys()).map((name) => this.disconnect(name));
    await Promise.all(disconnectPromises);
  }

  /**
   * Check if a specific backend is connected
   *
   * @param name - Backend name
   * @returns true if connected
   */
  isConnected(name: string): boolean {
    const client = this.backendClients.get(name);
    return client?.isConnected() || false;
  }

  /**
   * Check if all backends are connected
   *
   * @returns true if all backends are connected
   */
  allConnected(): boolean {
    for (const name of this.backendConfigs.keys()) {
      if (!this.isConnected(name)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Get metrics for a specific backend
   *
   * @param name - Backend name
   * @returns Connection metrics
   */
  getMetrics(name: string): ConnectionMetrics {
    const client = this.backendClients.get(name);
    if (client) {
      return client.getMetrics();
    }

    const config = this.backendConfigs.get(name);
    return {
      id: name,
      url: config ? `${this.baseUrl}${config.path}` : this.baseUrl,
      state: ConnectionState.DISCONNECTED,
      transport: config?.transport || 'http',
      requestsSent: 0,
      responsesReceived: 0,
      errors: 0,
    };
  }

  /**
   * Get aggregated metrics for all backends
   *
   * @returns Aggregated multi-backend metrics
   */
  getAggregatedMetrics(): MultiBackendMetrics {
    const backends: Record<string, ConnectionMetrics> = {};
    let totalRequestsSent = 0;
    let totalResponsesReceived = 0;
    let totalErrors = 0;
    let totalLatency = 0;
    let latencyCount = 0;

    for (const name of this.backendConfigs.keys()) {
      const metrics = this.getMetrics(name);
      backends[name] = metrics;
      totalRequestsSent += metrics.requestsSent;
      totalResponsesReceived += metrics.responsesReceived;
      totalErrors += metrics.errors;

      if (metrics.avgLatency !== undefined) {
        totalLatency += metrics.avgLatency;
        latencyCount++;
      }
    }

    return {
      backends,
      totalRequestsSent,
      totalResponsesReceived,
      totalErrors,
      avgLatency: latencyCount > 0 ? totalLatency / latencyCount : 0,
    };
  }

  /**
   * Snapshot pool entry state so observers cannot alter admission or counts.
   *
   * @param name - Backend name
   * @returns Pool entry or undefined
   */
  getPoolEntry(name: string): BackendPoolEntry | undefined {
    const entry = this.poolEntries.get(name);
    return entry && { ...entry };
  }

  /**
   * Get all pool entries
   *
   * @returns Array of pool entries
   */
  getAllPoolEntries(): BackendPoolEntry[] {
    return Array.from(this.poolEntries.values(), (entry) => ({ ...entry }));
  }

  /**
   * Perform health check on a specific backend
   *
   * @param name - Backend name
   * @returns true if healthy
   */
  async checkHealth(name: string): Promise<boolean> {
    const entry = this.poolEntries.get(name);
    if (!entry) {
      return false;
    }

    try {
      const client = this.backendClients.get(name);
      if (!client) {
        entry.healthy = false;
        entry.lastHealthCheck = Date.now();
        return false;
      }

      // Check connection status
      const isConnected = client.isConnected();
      entry.healthy = isConnected;
      entry.lastHealthCheck = Date.now();

      return isConnected;
    } catch {
      entry.healthy = false;
      entry.lastHealthCheck = Date.now();
      return false;
    }
  }

  /**
   * Perform health check on all backends
   *
   * @returns Map of backend names to health status
   */
  async checkAllHealth(): Promise<Map<string, boolean>> {
    const results = new Map<string, boolean>();

    const healthChecks = Array.from(this.backendConfigs.keys()).map(async (name) => {
      const healthy = await this.checkHealth(name);
      results.set(name, healthy);
    });

    await Promise.all(healthChecks);
    return results;
  }

  /**
   * Get healthy backends accepting new RPCs
   *
   * @returns Array of healthy backend names
   */
  getHealthyBackends(): string[] {
    return Array.from(this.poolEntries.values())
      .filter((entry) => entry.healthy && !entry.draining)
      .map((entry) => entry.name);
  }

  /**
   * Get list of unhealthy backends
   *
   * @returns Array of unhealthy backend names
   */
  getUnhealthyBackends(): string[] {
    return Array.from(this.poolEntries.values())
      .filter((entry) => !entry.healthy)
      .map((entry) => entry.name);
  }

  /**
   * Start periodic health checks
   */
  startHealthChecks(): void {
    if (this.healthCheckTimer) {
      return;
    }

    this.healthCheckTimer = setInterval(async () => {
      await this.checkAllHealth();
    }, this.healthCheckInterval);
  }

  /**
   * Stop periodic health checks
   */
  stopHealthChecks(): void {
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
      this.healthCheckTimer = undefined;
    }
  }

  /**
   * Add a new backend to the pool
   *
   * @param name - Backend name
   * @param config - Backend configuration
   */
  addBackend(name: string, config: BackendConfig): void {
    if (this.backendConfigs.has(name)) {
      throw new Error(`Backend '${name}' already exists in pool`);
    }

    this.backendConfigs.set(name, config);
    this.trackConfiguredAuth(name, config);
    this.poolEntries.set(name, createEntry(name, config));
  }

  // Pin old proxies to the retired entry. Never reopen it when a replacement
  // with the same name is resumed, even if transport teardown is still pending.
  private retire(name: string): BackendClient | undefined {
    this.setBackendDraining(name, true);
    const client = this.backendClients.get(name);
    this.backendClients.delete(name);
    this.forgetAuth(name);
    return client;
  }

  /**
   * Remove a backend from the pool
   *
   * @param name - Backend name
   */
  async removeBackend(name: string): Promise<void> {
    const client = this.retire(name);
    this.backendConfigs.delete(name);
    this.poolEntries.delete(name);
    const closing = client?.destroy();
    this.changeScope();
    await closing;
  }

  /**
   * Update backend configuration
   *
   * @param name - Backend name
   * @param config - New configuration
   */
  async updateBackend(name: string, config: BackendConfig): Promise<void> {
    const previous = this.poolEntries.get(name);
    if (!previous) {
      throw new Error(`Backend '${name}' not found in pool`);
    }

    const entry = createEntry(name, config, config.draining ?? previous.draining);
    const client = this.retire(name);
    this.backendConfigs.set(name, config);
    this.trackConfiguredAuth(name, config);
    this.poolEntries.set(name, entry);
    const closing = client?.destroy();
    this.changeScope();
    await closing;
  }

  /**
   * Destroy all backends and release resources
   */
  async destroy(): Promise<void> {
    for (const unsubscribe of this.authSubscriptions.values()) unsubscribe();
    this.authSubscriptions.clear();
    this.resolvedAuth.clear();
    this.scopeListeners.clear();
    // Stop health checks
    this.stopHealthChecks();

    for (const entry of this.poolEntries.values()) entry.draining = true;
    const clients = Array.from(this.backendClients.values());
    this.backendClients.clear();
    this.backendConfigs.clear();
    this.poolEntries.clear();
    await Promise.all(clients.map((client) => client.destroy()));
  }
}
