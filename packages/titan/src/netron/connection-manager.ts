/**
 * Connection Manager for Netron RPC
 *
 * Industrial-grade connection management with:
 * - Connection pooling with efficient reuse
 * - Health monitoring with heartbeat mechanism
 * - Graceful connection cleanup with no leaks
 * - Exponential backoff with jitter for reconnection
 * - Connection limits per peer
 * - Idle connection timeout
 *
 * @module connection-manager
 * @since 0.5.0
 */

import { EventEmitter } from '@omnitron-dev/eventemitter';
import { computeBackoff } from '../utils/backoff.js';
import { PeriodicProbe } from '../utils/periodic-probe.js';
import type { ILogger } from '../types/logger.js';
import type { ITransportConnection, ConnectionMetrics } from './transport/types.js';
import { Errors } from '../errors/index.js';

/**
 * Connection state machine states
 */
export const ConnectionManagerState = {
  /** Initial state, not started */
  IDLE: 'idle',
  /** Manager is running */
  RUNNING: 'running',
  /** Manager is shutting down */
  STOPPING: 'stopping',
  /** Manager has stopped */
  STOPPED: 'stopped',
} as const;
export type ConnectionManagerState = (typeof ConnectionManagerState)[keyof typeof ConnectionManagerState];

/**
 * Individual connection state with metadata
 */
export const ManagedConnectionState = {
  /** Connection is being established */
  CONNECTING: 'connecting',
  /** Connection is healthy and available */
  HEALTHY: 'healthy',
  /** Connection is unhealthy (missed heartbeats) */
  UNHEALTHY: 'unhealthy',
  /** Connection is being used */
  IN_USE: 'in_use',
  /** Connection is idle */
  IDLE: 'idle',
  /** Connection is being closed */
  CLOSING: 'closing',
  /** Connection is closed */
  CLOSED: 'closed',
} as const;
export type ManagedConnectionState = (typeof ManagedConnectionState)[keyof typeof ManagedConnectionState];

/**
 * Configuration for connection manager
 */
export interface ConnectionManagerConfig {
  /** Maximum connections per peer (default: 10) */
  maxConnectionsPerPeer?: number;

  /** Global maximum connections (default: 100) */
  maxTotalConnections?: number;

  /** Connection pool size per peer for reuse (default: 3) */
  poolSize?: number;

  /** Idle connection timeout in ms (default: 30000) */
  idleTimeout?: number;

  /** Health check interval in ms (default: 15000) */
  healthCheckInterval?: number;

  /** Max missed heartbeats before marking unhealthy (default: 3) */
  maxMissedHeartbeats?: number;

  /** Heartbeat timeout in ms (default: 5000) */
  heartbeatTimeout?: number;

  /** Reconnection config */
  reconnect?: {
    /** Enable reconnection (default: true) */
    enabled?: boolean;
    /** Base delay in ms (default: 1000) */
    baseDelay?: number;
    /** Maximum delay in ms (default: 30000) */
    maxDelay?: number;
    /** Maximum attempts (default: 10, 0 = unlimited) */
    maxAttempts?: number;
    /** Jitter factor 0-1 (default: 0.3) */
    jitterFactor?: number;
  };

  /** Enable connection metrics collection (default: true) */
  enableMetrics?: boolean;

  /** Cleanup interval for expired connections in ms (default: 10000) */
  cleanupInterval?: number;
}

/**
 * Managed connection wrapper with health tracking
 */
export interface ManagedConnection {
  /** Unique connection ID */
  id: string;

  /** Peer ID this connection belongs to */
  peerId: string;

  /** Underlying transport connection */
  connection: ITransportConnection;

  /** Current connection state */
  state: ManagedConnectionState;

  /** Last activity timestamp */
  lastActivity: number;

  /** Last successful heartbeat timestamp */
  lastHeartbeat: number;

  /** Number of missed heartbeats */
  missedHeartbeats: number;

  /** Connection created timestamp */
  createdAt: number;

  /** Number of times this connection has been reused */
  reuseCount: number;

  /** Current checkout holder (for debugging) */
  checkedOutBy?: string;

  /** Reconnection attempts counter */
  reconnectAttempts: number;

  /**
   * Optional factory captured at registration time. When present,
   * `handleConnectionDisconnect` schedules an immediate reconnection
   * attempt instead of waiting for an external trigger — enabling true
   * self-healing for callers that opt in. Without it, the connection
   * is removed and the caller is expected to drive reconnect manually.
   */
  connectionFactory?: () => Promise<ITransportConnection>;
}

/**
 * Connection pool statistics
 */
export interface ConnectionPoolStats {
  /** Total managed connections */
  totalConnections: number;

  /** Active (in-use) connections */
  activeConnections: number;

  /** Idle connections in pool */
  idleConnections: number;

  /** Unhealthy connections */
  unhealthyConnections: number;

  /** Connections per peer */
  connectionsPerPeer: Map<string, number>;

  /** Average connection age in ms */
  averageConnectionAge: number;

  /** Average reuse count */
  averageReuseCount: number;

  /** Health check success rate (0-1) */
  healthCheckSuccessRate: number;

  /** Total bytes sent across all connections */
  totalBytesSent: number;

  /** Total bytes received across all connections */
  totalBytesReceived: number;
}

/**
 * Events emitted by ConnectionManager
 */
export interface ConnectionManagerEvents {
  /** Connection added to pool */
  'connection:added': (conn: ManagedConnection) => void;
  /** Connection removed from pool */
  'connection:removed': (conn: ManagedConnection, reason: string) => void;
  /** Connection became unhealthy */
  'connection:unhealthy': (conn: ManagedConnection) => void;
  /** Connection recovered */
  'connection:recovered': (conn: ManagedConnection) => void;
  /** Connection idle timeout */
  'connection:idle': (conn: ManagedConnection) => void;
  /** Reconnection attempt */
  'connection:reconnecting': (peerId: string, attempt: number) => void;
  /** Reconnection succeeded */
  'connection:reconnected': (conn: ManagedConnection) => void;
  /** Reconnection failed */
  'connection:reconnect_failed': (peerId: string, error: Error) => void;
  /** Pool limit reached */
  'pool:limit_reached': (peerId: string, limit: number) => void;
  /** Manager state change */
  'manager:state_change': (oldState: ConnectionManagerState, newState: ConnectionManagerState) => void;
}

/**
 * Required reconnect configuration (all fields required)
 */
interface RequiredReconnectConfig {
  enabled: boolean;
  baseDelay: number;
  maxDelay: number;
  maxAttempts: number;
  jitterFactor: number;
}

/**
 * Fully resolved configuration type
 */
interface ResolvedConnectionManagerConfig {
  maxConnectionsPerPeer: number;
  maxTotalConnections: number;
  poolSize: number;
  idleTimeout: number;
  healthCheckInterval: number;
  maxMissedHeartbeats: number;
  heartbeatTimeout: number;
  reconnect: RequiredReconnectConfig;
  enableMetrics: boolean;
  cleanupInterval: number;
}

/**
 * Default configuration values
 */
const DEFAULT_CONFIG: ResolvedConnectionManagerConfig = {
  maxConnectionsPerPeer: 10,
  maxTotalConnections: 100,
  poolSize: 3,
  idleTimeout: 30000,
  healthCheckInterval: 15000,
  maxMissedHeartbeats: 3,
  heartbeatTimeout: 5000,
  reconnect: {
    enabled: true,
    baseDelay: 1000,
    maxDelay: 30000,
    maxAttempts: 10,
    jitterFactor: 0.3,
  },
  enableMetrics: true,
  cleanupInterval: 10000,
};

/**
 * Industrial-grade Connection Manager
 *
 * Features:
 * - Connection state machine with proper transitions
 * - Connection pooling with LRU eviction
 * - Health monitoring via heartbeat/ping
 * - Exponential backoff with jitter for reconnection
 * - Per-peer connection limits
 * - Idle connection cleanup
 * - Thread-safe operations
 * - Comprehensive metrics
 */
export class ConnectionManager extends EventEmitter {
  private readonly config: ResolvedConnectionManagerConfig;
  private state: ConnectionManagerState = ConnectionManagerState.IDLE;
  private connections: Map<string, ManagedConnection> = new Map();
  private peerConnections: Map<string, Set<string>> = new Map();
  /**
   * Health-check loop. HEARTBEAT-UNIFY: the periodic-sweep scaffolding + the
   * T#50 re-entrancy guard (a slow ping sweep must not pile up overlapping
   * rounds) now live in the shared {@link PeriodicProbe}.
   */
  private healthCheckProbe?: PeriodicProbe;
  private readonly probes = new WeakMap<ManagedConnection, { cancel?: () => void }>();
  private readonly closing = new Map<ManagedConnection, { done: Promise<void>; reconnect: boolean }>();
  private cleanupTimer?: NodeJS.Timeout;
  private reconnectTimers: Map<string, NodeJS.Timeout> = new Map();
  private reconnectAttempts = new Map<string, number>();
  private reconnectGenerations = new Map<string, symbol>();
  private detachHandlers = new Map<string, () => void>();
  private stopPromise?: Promise<void>;
  private logger: ILogger;

  // Metrics tracking
  private totalHealthChecks = 0;
  private successfulHealthChecks = 0;
  private totalBytesSent = 0;
  private totalBytesReceived = 0;

  constructor(logger: ILogger, config: ConnectionManagerConfig = {}) {
    super();
    this.logger = logger.child({ module: 'connection-manager' });

    // An omitted optional field and an explicitly undefined one mean the same
    // thing. Netron forwards its optional settings as object properties.
    const defined = <T extends object>(value: T) => Object.fromEntries(
      Object.entries(value).filter(([, entry]) => entry !== undefined),
    );
    this.config = {
      ...DEFAULT_CONFIG,
      ...defined(config),
      reconnect: {
        ...DEFAULT_CONFIG.reconnect,
        ...defined(config.reconnect ?? {}),
      },
    };
    for (const key of ['maxConnectionsPerPeer', 'maxTotalConnections', 'poolSize', 'idleTimeout'] as const) {
      if (!Number.isSafeInteger(this.config[key]) || this.config[key] < 0) {
        throw Errors.validation([{ field: key, message: 'Must be a non-negative safe integer' }]);
      }
    }
    for (const key of ['healthCheckInterval', 'maxMissedHeartbeats', 'heartbeatTimeout', 'cleanupInterval'] as const) {
      if (!Number.isSafeInteger(this.config[key]) || this.config[key] <= 0) {
        throw Errors.validation([{ field: key, message: 'Must be a positive safe integer' }]);
      }
    }
  }

  /**
   * Start the connection manager
   */
  start(): void {
    if (this.state !== ConnectionManagerState.IDLE && this.state !== ConnectionManagerState.STOPPED) {
      this.logger.warn({ currentState: this.state }, 'Connection manager already running');
      return;
    }

    const oldState = this.state;
    this.state = ConnectionManagerState.RUNNING;
    this.emit('manager:state_change', oldState, this.state);

    // Start health check loop. T#50: a slow health sweep (many connections,
    // each with a 30-second ping timeout) could outlast the interval and pile
    // up overlapping in-flight rounds — each independently mutating
    // `connection.state` and competing to call `closeConnection` for the same
    // dead peer. The probe's re-entrancy guard drops overlapping ticks.
    this.healthCheckProbe = new PeriodicProbe({
      intervalMs: this.config.healthCheckInterval,
      task: () => this.performHealthChecks(),
      onError: (err) => this.logger.error({ err }, 'Health check cycle failed'),
      preventOverlap: true,
    });
    this.healthCheckProbe.start();

    // Start cleanup timer
    this.cleanupTimer = setInterval(() => {
      this.cleanupIdleConnections();
    }, this.config.cleanupInterval);

    // debug, not info: one connect/disconnect cycle emitted ~10 info lines,
    // and on a host running a handful of services netron's own plumbing
    // accounted for 83.9% of every line in the log table — 93,273 of
    // "Initializing remote peer" alone in a day. None of it reports a change
    // an operator acts on; it reports that the transport is working. info is
    // for what changes the state of the system, and a log nobody reads is a
    // log that costs disk to say nothing.
    this.logger.debug({ config: this.config }, 'Connection manager started');
  }

  /**
   * Stop the connection manager gracefully
   */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    // A synchronous disconnect listener may call stop again during doStop.
    const stopped = Promise.withResolvers<void>();
    this.stopPromise = stopped.promise.finally(() => { this.stopPromise = undefined; });
    stopped.resolve(this.doStop());
    return this.stopPromise;
  }

  private async doStop(): Promise<void> {

    const oldState = this.state;
    this.state = ConnectionManagerState.STOPPING;
    this.emit('manager:state_change', oldState, this.state);

    this.logger.debug('Stopping connection manager');

    // Clear timers
    this.healthCheckProbe?.stop();
    this.healthCheckProbe = undefined;

    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }

    // Clear reconnect timers
    for (const [_peerId, timer] of this.reconnectTimers) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();
    this.reconnectGenerations.clear();
    this.reconnectAttempts.clear();

    // A transport can emit disconnect and leave the pool before close resolves.
    const closePromises = new Set(Array.from(this.closing.values(), close => close.done));
    for (const managed of this.connections.values()) {
      closePromises.add(this.closeConnection(managed, 'manager_shutdown'));
    }

    await Promise.allSettled(closePromises);

    this.connections.clear();
    this.peerConnections.clear();

    this.state = ConnectionManagerState.STOPPED;
    this.emit('manager:state_change', ConnectionManagerState.STOPPING, this.state);

    this.logger.debug('Connection manager stopped');
  }

  /**
   * Add a new connection to the pool
   *
   * @param peerId - Peer identifier
   * @param connection - Transport connection
   * @param connectionFactory - Optional factory used for self-healing.
   *   When provided, an unexpected disconnect immediately schedules a
   *   reconnect attempt (with exponential backoff) instead of leaving
   *   the peer disconnected until the caller intervenes.
   * @returns Managed connection or null if limit reached
   */
  addConnection(
    peerId: string,
    connection: ITransportConnection,
    connectionFactory?: () => Promise<ITransportConnection>
  ): ManagedConnection | null {
    if (this.state === ConnectionManagerState.STOPPING) return null;
    // Duplicate transport IDs must never overwrite another live connection.
    const existing = this.connections.get(connection.id);
    if (existing) return existing.connection === connection && existing.peerId === peerId &&
      existing.state !== ManagedConnectionState.CLOSING ? existing : null;
    // Check global limit
    if (this.connections.size >= this.config.maxTotalConnections) {
      this.logger.warn(
        { totalConnections: this.connections.size, limit: this.config.maxTotalConnections },
        'Global connection limit reached'
      );
      this.emit('pool:limit_reached', 'global', this.config.maxTotalConnections);
      return null;
    }

    // Check per-peer limit
    const peerConns = this.peerConnections.get(peerId);
    if (peerConns && peerConns.size >= this.config.maxConnectionsPerPeer) {
      this.logger.warn(
        { peerId, connections: peerConns.size, limit: this.config.maxConnectionsPerPeer },
        'Per-peer connection limit reached'
      );
      this.emit('pool:limit_reached', peerId, this.config.maxConnectionsPerPeer);
      return null;
    }

    const now = Date.now();
    const managed: ManagedConnection = {
      id: connection.id,
      peerId,
      connection,
      state: ManagedConnectionState.HEALTHY,
      lastActivity: now,
      lastHeartbeat: now,
      missedHeartbeats: 0,
      createdAt: now,
      reuseCount: 0,
      reconnectAttempts: 0,
      connectionFactory,
    };

    // Store connection
    this.connections.set(managed.id, managed);

    // Track per-peer
    if (!this.peerConnections.has(peerId)) {
      this.peerConnections.set(peerId, new Set());
    }
    this.peerConnections.get(peerId)!.add(managed.id);

    // Setup connection event handlers
    this.setupConnectionHandlers(managed);

    this.emit('connection:added', managed);
    this.logger.debug({ connectionId: managed.id, peerId }, 'Connection added to pool');

    return managed;
  }

  /**
   * Lease a persistent RPC connection for its entire lifetime. Netron and its
   * transport own the handshake, liveness and reconnect; the manager owns
   * admission, accounting and disposal. A leased connection is never an idle
   * spare and cannot be reclaimed by pool cleanup or checked out twice.
   */
  acquireConnection(peerId: string, connection: ITransportConnection): ManagedConnection | null {
    const managed = this.addConnection(peerId, connection);
    if (!managed || this.connections.get(managed.id) !== managed || managed.state === ManagedConnectionState.CLOSING) return null;
    this.cancelProbe(managed);
    managed.state = ManagedConnectionState.IN_USE;
    managed.checkedOutBy = 'netron';
    return managed;
  }

  /** Bind an admitted socket to its handshake identity without releasing its slot. */
  assignPeer(connectionId: string, peerId: string): boolean {
    const managed = this.connections.get(connectionId);
    if (!managed || managed.state === ManagedConnectionState.CLOSING) return false;
    if (managed.peerId === peerId) return true;
    const target = this.peerConnections.get(peerId);
    if ((target?.size ?? 0) >= this.config.maxConnectionsPerPeer) {
      this.emit('pool:limit_reached', peerId, this.config.maxConnectionsPerPeer);
      return false;
    }
    const previous = this.peerConnections.get(managed.peerId);
    previous?.delete(connectionId);
    if (previous?.size === 0) this.peerConnections.delete(managed.peerId);
    if (!target) this.peerConnections.set(peerId, new Set([connectionId]));
    else target.add(connectionId);
    managed.peerId = peerId;
    return true;
  }

  /**
   * Get an available connection for a peer from the pool
   *
   * @param peerId - Peer identifier
   * @param checkoutId - Optional identifier for debugging who checked out
   * @returns Managed connection or null if none available
   */
  checkout(peerId: string, checkoutId?: string): ManagedConnection | null {
    if (this.state === ConnectionManagerState.STOPPING) return null;
    const peerConns = this.peerConnections.get(peerId);
    if (!peerConns || peerConns.size === 0) {
      return null;
    }

    // Find a healthy, idle connection
    for (const connId of peerConns) {
      const managed = this.connections.get(connId);
      if (
        managed &&
        (managed.state === ManagedConnectionState.HEALTHY || managed.state === ManagedConnectionState.IDLE)
      ) {
        this.cancelProbe(managed);
        managed.state = ManagedConnectionState.IN_USE;
        managed.lastActivity = Date.now();
        managed.reuseCount++;
        managed.checkedOutBy = checkoutId;

        this.logger.debug({ connectionId: managed.id, peerId, checkoutId }, 'Connection checked out');
        return managed;
      }
    }

    return null;
  }

  /**
   * Return a connection to the pool
   *
   * @param connectionId - Connection ID to return
   */
  checkin(connectionId: string): void {
    const managed = this.connections.get(connectionId);
    if (!managed) {
      this.logger.warn({ connectionId }, 'Attempted to check in unknown connection');
      return;
    }

    if (managed.state === ManagedConnectionState.CLOSING || managed.state === ManagedConnectionState.CLOSED) {
      this.logger.debug({ connectionId }, 'Connection already closing/closed, not returning to pool');
      return;
    }

    managed.state = managed.missedHeartbeats > 0 ? ManagedConnectionState.UNHEALTHY : ManagedConnectionState.IDLE;
    managed.lastActivity = Date.now();
    managed.checkedOutBy = undefined;

    this.logger.debug(
      { connectionId: managed.id, peerId: managed.peerId, state: managed.state },
      'Connection checked in'
    );
  }

  /**
   * Remove a connection from the pool
   *
   * @param connectionId - Connection ID to remove
   * @param reason - Reason for removal
   */
  async removeConnection(connectionId: string, reason: string): Promise<void> {
    const managed = this.connections.get(connectionId);
    if (!managed) {
      return;
    }

    await this.closeConnection(managed, reason);
  }

  /**
   * Get all connections for a peer
   */
  getConnectionsForPeer(peerId: string): ManagedConnection[] {
    const peerConns = this.peerConnections.get(peerId);
    if (!peerConns) {
      return [];
    }

    const result: ManagedConnection[] = [];
    for (const connId of peerConns) {
      const managed = this.connections.get(connId);
      if (managed) {
        result.push(managed);
      }
    }
    return result;
  }

  /**
   * Get a specific connection by ID
   */
  getConnection(connectionId: string): ManagedConnection | undefined {
    return this.connections.get(connectionId);
  }

  /**
   * Check if a peer has available connections
   */
  hasAvailableConnection(peerId: string): boolean {
    const peerConns = this.peerConnections.get(peerId);
    if (!peerConns) {
      return false;
    }

    for (const connId of peerConns) {
      const managed = this.connections.get(connId);
      if (
        managed &&
        (managed.state === ManagedConnectionState.HEALTHY || managed.state === ManagedConnectionState.IDLE)
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Get pool statistics
   */
  getStats(): ConnectionPoolStats {
    let activeCount = 0;
    let idleCount = 0;
    let unhealthyCount = 0;
    let totalAge = 0;
    let totalReuse = 0;
    let bytesSent = this.totalBytesSent;
    let bytesReceived = this.totalBytesReceived;
    const now = Date.now();

    const connectionsPerPeer = new Map<string, number>();

    for (const [_id, managed] of this.connections) {
      // Count by state
      switch (managed.state) {
        case ManagedConnectionState.IN_USE:
          activeCount++;
          break;
        case ManagedConnectionState.IDLE:
        case ManagedConnectionState.HEALTHY:
          idleCount++;
          break;
        case ManagedConnectionState.UNHEALTHY:
          unhealthyCount++;
          break;
        default:
          // CONNECTING, CLOSING, CLOSED states are not counted as active/idle
          break;
      }

      // Aggregate metrics
      totalAge += now - managed.createdAt;
      totalReuse += managed.reuseCount;
      const metrics = this.readMetrics(managed);
      bytesSent += metrics?.bytesSent ?? 0;
      bytesReceived += metrics?.bytesReceived ?? 0;

      // Per-peer count
      const peerCount = connectionsPerPeer.get(managed.peerId) ?? 0;
      connectionsPerPeer.set(managed.peerId, peerCount + 1);
    }

    const totalConnections = this.connections.size;

    return {
      totalConnections,
      activeConnections: activeCount,
      idleConnections: idleCount,
      unhealthyConnections: unhealthyCount,
      connectionsPerPeer,
      averageConnectionAge: totalConnections > 0 ? totalAge / totalConnections : 0,
      averageReuseCount: totalConnections > 0 ? totalReuse / totalConnections : 0,
      healthCheckSuccessRate: this.totalHealthChecks > 0 ? this.successfulHealthChecks / this.totalHealthChecks : 1,
      totalBytesSent: bytesSent,
      totalBytesReceived: bytesReceived,
    };
  }

  /**
   * Get current manager state
   */
  getState(): ConnectionManagerState {
    return this.state;
  }

  /**
   * Force health check on all connections
   */
  async forceHealthCheck(): Promise<void> {
    await this.performHealthChecks();
  }

  /**
   * Calculate reconnection delay with exponential backoff and jitter
   *
   * @param attempt - Current attempt number (0-based)
   * @returns Delay in milliseconds
   */
  calculateReconnectDelay(attempt: number): number {
    // RESILIENCE-UNIFY: exponential backoff (factor 2) with centered ±jitter to
    // spread reconnection attempts and avoid a thundering herd. Delegates to the
    // shared `computeBackoff` primitive (same formula as the former inline impl)
    // so titan has one backoff source of truth.
    return computeBackoff({
      attempt,
      baseMs: this.config.reconnect.baseDelay,
      maxMs: this.config.reconnect.maxDelay,
      factor: 2,
      jitter: this.config.reconnect.jitterFactor,
      jitterMode: 'centered',
      minMs: this.config.reconnect.baseDelay,
    });
  }

  /**
   * Schedule reconnection for a peer
   *
   * @param peerId - Peer to reconnect
   * @param connectionFactory - Factory function to create new connection
   */
  scheduleReconnect(peerId: string, connectionFactory: () => Promise<ITransportConnection>): void {
    if (!this.config.reconnect.enabled || this.state !== ConnectionManagerState.RUNNING) {
      return;
    }

    // Cancel any existing reconnect timer for this peer
    const existingTimer = this.reconnectTimers.get(peerId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    // Find the highest attempt count for this peer
    let maxAttempts = this.reconnectAttempts.get(peerId) ?? 0;
    const peerConns = this.peerConnections.get(peerId);
    if (peerConns) {
      for (const connId of peerConns) {
        const managed = this.connections.get(connId);
        if (managed) {
          maxAttempts = Math.max(maxAttempts, managed.reconnectAttempts);
        }
      }
    }

    // Check if we've exceeded max attempts
    const configMaxAttempts = this.config.reconnect.maxAttempts;
    if (configMaxAttempts > 0 && maxAttempts >= configMaxAttempts) {
      this.reconnectGenerations.delete(peerId);
      this.logger.error(
        { peerId, attempts: maxAttempts, maxAttempts: configMaxAttempts },
        'Reconnection attempts exhausted'
      );
      this.emit('connection:reconnect_failed', peerId, Errors.timeout('Reconnection', configMaxAttempts));
      return;
    }

    const delay = this.calculateReconnectDelay(maxAttempts);
    this.logger.info({ peerId, attempt: maxAttempts + 1, delay }, 'Scheduling reconnection');

    this.emit('connection:reconnecting', peerId, maxAttempts + 1);

    const generation = Symbol(peerId);
    this.reconnectGenerations.set(peerId, generation);
    const current = () => this.state === ConnectionManagerState.RUNNING && this.reconnectGenerations.get(peerId) === generation;
    const timer = setTimeout(async () => {
      this.reconnectTimers.delete(peerId);
      if (!current()) return;
      this.reconnectAttempts.set(peerId, maxAttempts + 1);

      try {
        const newConnection = await connectionFactory();
        if (!current()) {
          await newConnection.close(1000, 'reconnect_cancelled');
          return;
        }
        // Pass the factory through so the *new* connection also self-heals
        // on its next disconnect — without this, auto-recovery only worked
        // once and then degraded to manual reconnect.
        const managed = this.addConnection(peerId, newConnection, connectionFactory);

        if (managed) {
          this.reconnectAttempts.delete(peerId);
          this.reconnectGenerations.delete(peerId);
          this.emit('connection:reconnected', managed);
          this.logger.info({ peerId, connectionId: managed.id }, 'Reconnection successful');
        } else {
          await newConnection.close(1000, 'connection_limit');
          if (current()) this.scheduleReconnect(peerId, connectionFactory);
        }
      } catch (error) {
        if (!current()) return;
        this.logger.warn({ peerId, error, attempt: maxAttempts + 1 }, 'Reconnection attempt failed');

        // Schedule next attempt
        this.scheduleReconnect(peerId, connectionFactory);
      }
    }, delay);

    this.reconnectTimers.set(peerId, timer);
  }

  /**
   * Cancel pending reconnection for a peer
   */
  cancelReconnect(peerId: string): void {
    for (const [managed, close] of this.closing) {
      if (managed.peerId === peerId) close.reconnect = false;
    }
    this.reconnectGenerations.delete(peerId);
    this.reconnectAttempts.delete(peerId);
    const timer = this.reconnectTimers.get(peerId);
    if (timer) {
      clearTimeout(timer);
      this.reconnectTimers.delete(peerId);
      this.logger.debug({ peerId }, 'Reconnection cancelled');
    }
  }

  // --- Private Methods ---

  /**
   * Setup event handlers for a managed connection
   */
  private setupConnectionHandlers(managed: ManagedConnection): void {
    const { connection } = managed;

    // Track disconnect
    const onDisconnect = (reason?: string) => {
      this.handleConnectionDisconnect(managed, reason);
    };

    // Track errors
    const onError = (error: Error) => {
      if (this.connections.get(managed.id) !== managed || managed.state === ManagedConnectionState.CLOSING) return;
      this.cancelProbe(managed);
      if (managed.state !== ManagedConnectionState.IN_USE) managed.state = ManagedConnectionState.UNHEALTHY;
      this.logger.error({ connectionId: managed.id, error }, 'Connection error');
      this.notifyHealth('connection:unhealthy', managed);
    };

    // Track data for metrics
    const onData = (data: Buffer | ArrayBuffer) => {
      if (this.config.enableMetrics && !connection.getMetrics) this.totalBytesReceived += data.byteLength;
      managed.lastActivity = Date.now();
    };
    connection.on('disconnect', onDisconnect);
    connection.on('error', onError);
    connection.on('data', onData);
    this.detachHandlers.set(managed.id, () => {
      connection.off('disconnect', onDisconnect);
      connection.off('error', onError);
      connection.off('data', onData);
    });
  }

  /**
   * Handle connection disconnect.
   *
   * When the connection was registered with a `connectionFactory`,
   * reconnection is kicked off *immediately* (not deferred to the next
   * health-check tick). The factory's exponential-backoff scheduler
   * still spreads attempts over time — we just stop adding the gap
   * between "transport vanished" and "we noticed and started healing".
   *
   * Connections registered without a factory keep the existing
   * pull-based behavior: removed and emitted, caller drives recovery.
   */
  private handleConnectionDisconnect(managed: ManagedConnection, reason?: string): void {
    if (this.connections.get(managed.id) !== managed) return;
    const close = this.closing.get(managed);
    this.logger.info({ connectionId: managed.id, peerId: managed.peerId, reason }, 'Connection disconnected');
    this.forgetConnection(managed, reason ?? 'disconnected');

    // Self-heal: if the connection was registered with a factory and
    // reconnection is enabled, kick off the recovery loop now.
    if ((!close || close.reconnect) && managed.connectionFactory && this.config.reconnect.enabled) {
      this.scheduleReconnect(managed.peerId, managed.connectionFactory);
    }
  }

  // Keep synchronous listener exceptions outside ping accounting and self-healing.
  private notifyHealth(
    event: 'connection:unhealthy' | 'connection:recovered' | 'connection:idle',
    managed: ManagedConnection,
  ): void {
    try {
      this.emit(event, managed);
    } catch (error) {
      this.logger.warn({ connectionId: managed.id, event, error }, 'Connection listener failed');
    }
  }

  /**
   * Perform health checks on all connections
   */
  private async performHealthChecks(): Promise<void> {
    const now = Date.now();
    const healthCheckPromises: Promise<void>[] = [];

    for (const [_id, managed] of this.connections) {
      // Skip connections that are closing or in use
      if (
        managed.state === ManagedConnectionState.CLOSING ||
        managed.state === ManagedConnectionState.CLOSED ||
        managed.state === ManagedConnectionState.IN_USE
      ) {
        continue;
      }

      healthCheckPromises.push(this.checkConnectionHealth(managed, now));
    }

    await Promise.allSettled(healthCheckPromises);
  }

  private cancelProbe(managed: ManagedConnection): void {
    const probe = this.probes.get(managed);
    this.probes.delete(managed);
    probe?.cancel?.();
  }

  /** Check health of a single connection. */
  private async checkConnectionHealth(managed: ManagedConnection, now: number): Promise<void> {
    // A checkout can start and finish during one ping. A forced health check
    // can also overtake the timer. Only the newest idle probe may act.
    this.cancelProbe(managed);
    const deadline = Promise.withResolvers<undefined>();
    const timer = setTimeout(() => deadline.reject(new Error('Heartbeat timeout')), this.config.heartbeatTimeout);
    const probe: { cancel?: () => void } = {
      cancel() { clearTimeout(timer); deadline.resolve(undefined); },
    };
    this.probes.set(managed, probe);
    const current = () => this.connections.get(managed.id) === managed &&
      this.probes.get(managed) === probe &&
      managed.state !== ManagedConnectionState.IN_USE &&
      managed.state !== ManagedConnectionState.CLOSING &&
      managed.state !== ManagedConnectionState.CLOSED;

    let result: { ok: true; rtt: number } | { ok: false; error: unknown };
    try {
      const rtt = await Promise.race([managed.connection.ping(), deadline.promise]);
      if (rtt === undefined) return;
      result = { ok: true, rtt };
    } catch (error) {
      result = { ok: false, error };
    } finally {
      clearTimeout(timer);
      delete probe.cancel;
    }

    if (!current()) return;
    this.totalHealthChecks++;
    if (result.ok) {
      // Successful heartbeat
      managed.lastHeartbeat = now;
      managed.missedHeartbeats = 0;
      this.successfulHealthChecks++;

      // Recover if was unhealthy
      if (managed.state === ManagedConnectionState.UNHEALTHY) {
        managed.state = ManagedConnectionState.HEALTHY;
        this.notifyHealth('connection:recovered', managed);
        this.logger.info({ connectionId: managed.id, rtt: result.rtt }, 'Connection recovered');
      }
    } else {
      // Failed heartbeat
      managed.missedHeartbeats++;
      this.logger.warn(
        { connectionId: managed.id, missedHeartbeats: managed.missedHeartbeats, error: result.error },
        'Heartbeat failed'
      );

      if (current() && managed.missedHeartbeats >= this.config.maxMissedHeartbeats) {
        managed.state = ManagedConnectionState.UNHEALTHY;
        this.notifyHealth('connection:unhealthy', managed);
        this.logger.error(
          { connectionId: managed.id, missedHeartbeats: managed.missedHeartbeats },
          'Connection marked unhealthy'
        );

        // Self-heal: a connection that missed enough heartbeats to be
        // unhealthy is effectively dead. If a factory was registered,
        // tear down the dead connection so handleConnectionDisconnect
        // schedules a fresh reconnect — instead of leaving the peer
        // marooned in UNHEALTHY state forever.
        if (managed.connectionFactory && this.config.reconnect.enabled && current()) {
          this.closeConnection(managed, 'heartbeat_timeout', true).catch((closeErr) => {
            this.logger.debug(
              { connectionId: managed.id, error: closeErr },
              'Error closing unhealthy connection'
            );
          });
        }
      }
    }
  }

  /**
   * Cleanup idle connections that have exceeded timeout
   */
  private cleanupIdleConnections(): void {
    const now = Date.now();
    const toRemove: ManagedConnection[] = [];
    const remaining = new Map(Array.from(this.peerConnections, ([peer, connections]) => [peer, connections.size]));

    for (const [id, managed] of this.connections) {
      // Only cleanup idle connections
      if (managed.state !== ManagedConnectionState.IDLE && managed.state !== ManagedConnectionState.HEALTHY) {
        continue;
      }

      // Check if idle timeout exceeded
      const idleTime = now - managed.lastActivity;
      if (idleTime > this.config.idleTimeout) {
        // Keep at least poolSize connections per peer
        const count = remaining.get(managed.peerId) ?? 0;
        if (count > this.config.poolSize) {
          toRemove.push(managed);
          remaining.set(managed.peerId, count - 1);
          this.logger.debug(
            { connectionId: id, peerId: managed.peerId, idleTime },
            'Marking connection for idle cleanup'
          );
        }
      }
    }

    // Idle listeners may synchronously check out, return or replace a candidate.
    const stillIdle = (managed: ManagedConnection) => this.connections.get(managed.id) === managed &&
      (managed.state === ManagedConnectionState.IDLE || managed.state === ManagedConnectionState.HEALTHY) &&
      now - managed.lastActivity > this.config.idleTimeout &&
      (this.peerConnections.get(managed.peerId)?.size ?? 0) > this.config.poolSize;
    let removedCount = 0;
    for (const managed of toRemove) {
      if (!stillIdle(managed)) continue;
      this.notifyHealth('connection:idle', managed);
      if (!stillIdle(managed)) continue;
      removedCount++;
      this.closeConnection(managed, 'idle_timeout').catch((err) => {
        this.logger.error({ connectionId: managed.id, err }, 'Error during idle cleanup');
      });
    }

    if (removedCount > 0) {
      this.logger.info({ removedCount }, 'Idle connections cleaned up');
    }
  }

  /** Publish ownership before close can synchronously emit disconnect. */
  private closeConnection(managed: ManagedConnection, reason: string, reconnect = false): Promise<void> {
    const pending = this.closing.get(managed);
    if (pending) {
      if (!reconnect) pending.reconnect = false;
      return pending.done;
    }
    if (this.connections.get(managed.id) !== managed) return Promise.resolve();

    const completion = Promise.withResolvers<void>();
    const done = completion.promise.finally(() => { this.closing.delete(managed); });
    this.closing.set(managed, { done, reconnect });
    managed.state = ManagedConnectionState.CLOSING;
    this.cancelProbe(managed);
    completion.resolve(this.finishClose(managed, reason, reconnect));
    return done;
  }

  private async finishClose(managed: ManagedConnection, reason: string, reconnect: boolean): Promise<void> {
    try {
      if (reconnect) await managed.connection.close();
      else await managed.connection.close(1000, reason);
    } catch (error) {
      this.logger.warn({ connectionId: managed.id, error }, 'Error closing connection');
      // A failed health-driven close without a disconnect is not proof that
      // the transport is gone. Leave it unavailable until the next probe.
      if (this.closing.get(managed)?.reconnect && this.connections.get(managed.id) === managed) {
        managed.state = ManagedConnectionState.UNHEALTHY;
        return;
      }
    }
    // A transport may resolve without emitting disconnect, or emit it later.
    // The identity check makes both paths dispose and reconnect at most once.
    this.handleConnectionDisconnect(managed, reason);
    this.logger.debug({ connectionId: managed.id, reason }, 'Connection closed');
  }

  private forgetConnection(managed: ManagedConnection, reason: string): void {
    if (this.connections.get(managed.id) !== managed) return;
    this.cancelProbe(managed);
    this.detachHandlers.get(managed.id)?.();
    this.detachHandlers.delete(managed.id);
    const metrics = this.readMetrics(managed);
    this.totalBytesSent += metrics?.bytesSent ?? 0;
    this.totalBytesReceived += metrics?.bytesReceived ?? 0;
    managed.state = ManagedConnectionState.CLOSED;
    this.connections.delete(managed.id);
    const peers = this.peerConnections.get(managed.peerId);
    peers?.delete(managed.id);
    if (peers?.size === 0) this.peerConnections.delete(managed.peerId);
    this.emit('connection:removed', managed, reason);
  }

  private readMetrics(managed: ManagedConnection): ConnectionMetrics | undefined {
    if (!this.config.enableMetrics) return undefined;
    try { return managed.connection.getMetrics?.(); }
    catch (error) {
      this.logger.debug({ error, connectionId: managed.id }, 'Transport metrics unavailable');
      return undefined;
    }
  }
}
