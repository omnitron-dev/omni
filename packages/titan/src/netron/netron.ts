/**
 * Netron - Distributed RPC and Service Communication Framework
 *
 * @stable
 * @since 0.1.0
 */

import { EventEmitter } from '@omnitron-dev/eventemitter';
import {
  CORE_TASK_EMIT,
  CORE_TASK_EXPOSE_SERVICE,
  CORE_TASK_SUBSCRIBE,
  CORE_TASK_UNSUBSCRIBE,
  CORE_TASK_UNEXPOSE_SERVICE,
  CORE_TASK_UNREF_SERVICE,
  CORE_TASK_AUTHENTICATE,
  CORE_TASK_QUERY_INTERFACE,
  CORE_TASK_INVALIDATE_CACHE,
} from '@omnitron-dev/netron-protocol';

import type {
  INetron,
  ILocalPeer,
  IPeer,
  ITransportServerWithServices,
  ServiceMetadataWithContract,
  ServiceContract,
  NetronOptionsExtended,
  RemotePeerSocket,
} from './types.js';
import type { NetronOptions, TransportConfig } from './types.js';
import type { IAuthenticationManager, ILocalPeerInternal } from './interfaces/internal-types.js';
import type { IAuthorizationManager } from './interfaces/core-types.js';
import type { ITokenTransport } from './auth/token-transport.js';
import type { PolicyEngine } from './auth/policy-engine.js';
import type { AuthContext, HttpAuthSecurity } from './auth/types.js';
import { BearerTokenTransport } from './auth/token-transports/bearer.js';
import { LocalPeer } from './local-peer.js';
import { RemotePeer } from './remote-peer.js';
import { HttpRemotePeer } from './transport/http/peer.js';
import { getPeerEventName } from './utils.js';
import { ServiceStub } from './service-stub.js';
import { Task, TaskManager } from './task-manager.js';
import type { ILogger } from '../types/logger.js';
import { Errors, NetronErrors } from '../errors/index.js';
import { InboundGate } from './inbound-gate.js';
import {
  NETRON_EVENT_PEER_CONNECT,
  NETRON_EVENT_PEER_DISCONNECT,
  RECONNECT_BASE_DELAY,
  RECONNECT_MAX_DELAY,
  RECONNECT_JITTER_FACTOR,
} from './constants.js';
import { SpecialEventBuffer } from './special-event-buffer.js';
import { computeBackoff } from '../utils/backoff.js';
import { ConnectionManager, type ConnectionManagerConfig } from './connection-manager.js';
import { isPeerIdentity, parsePeerGreeting, resolveHandshakeTimeout } from './peer-handshake.js';
import { registerStreamReference } from './streams/register-stream-reference.js';

// Import transport layer
import { TransportRegistry } from './transport/transport-registry.js';
import { BinaryTransportAdapter, TransportConnectionFactory } from './transport/transport-adapter.js';
import type {
  ITransport,
  ITransportServer,
  ITransportConnection,
  TransportFactory,
  TransportOptions,
} from './transport/types.js';

// Import core tasks
import { emit } from './core-tasks/emit.js';
import { expose_service } from './core-tasks/expose-service.js';
import { subscribe } from './core-tasks/subscribe.js';
import { unsubscribe } from './core-tasks/unsubscribe.js';
import { unexpose_service } from './core-tasks/unexpose-service.js';
import { unref_service } from './core-tasks/unref-service.js';
import { authenticate } from './core-tasks/authenticate.js';
import { query_interface } from './core-tasks/query-interface.js';
import { invalidate_cache } from './core-tasks/invalidate-cache.js';
import { uuid } from './uuid.js';

/**
 * The main Netron class that manages TCP/Unix/WebSocket connections, services, and peer communication.
 * This class serves as the central hub for creating and managing distributed system components.
 * It extends EventEmitter to provide asynchronous event handling capabilities.
 *
 * @stable
 * @since 0.1.0
 *
 * @example
 * ```typescript
 * // Create a new Netron instance
 * const netron = new Netron(logger, {
 *   id: 'my-netron-instance',
 *   taskTimeout: 10000,
 *   allowServiceEvents: true
 * });
 *
 * // Start a transport server
 * await netron.start({ ws: { port: 8080 } });
 *
 * // Expose a service
 * await netron.expose(new MyService());
 * ```
 */
export class Netron extends EventEmitter implements INetron {
  /**
   * Unique identifier for this Netron instance.
   * Generated automatically using randomUUID() if not provided in options.
   * Used for peer identification and connection management.
   *
   * @type {string}
   * @public
   * @example
   * console.log(netron.id); // '550e8400-e29b-41d4-a716-446655440000'
   */
  public id: string;

  /**
   * UUID alias for interface compatibility
   */
  get uuid(): string {
    return this.id;
  }

  /**
   * Map of transport servers (one per registered transport).
   * Key: transport name (e.g., 'ws', 'http', 'tcp')
   * Value: ITransportServer instance
   *
   * @type {Map<string, ITransportServer>}
   * @public
   * @description Manages multiple transport servers for different protocols
   */
  public transportServers: Map<string, ITransportServer> = new Map();

  /**
   * NET-3: buffers/sequences "special" lifecycle events (extracted from this
   * god object into a focused collaborator). Initialised in the constructor
   * once the logger is available.
   */
  private specialEvents!: SpecialEventBuffer;

  /**
   * The local peer instance representing this Netron instance.
   * Used for exposing local services and handling local operations.
   *
   * @type {LocalPeer}
   * @public
   * @description Represents the local node in the distributed network
   */
  public peer: LocalPeer;

  /**
   * Map of connected remote peers.
   * Key: peer ID, Value: the peer for the selected transport.
   * Used to track and manage all active peer connections.
   *
   * @public
   * @description Registry of all active peer connections in the network
   */
  public peers = new Map<string, RemotePeer | HttpRemotePeer>();

  /**
   * Task manager instance for handling remote task execution.
   * Manages task registration, execution, and timeout handling.
   *
   * @type {TaskManager}
   * @public
   * @description Orchestrates distributed task execution across the network
   */
  public taskManager: TaskManager;

  /**
   * Flag indicating whether the Netron instance has been started.
   * Used to prevent multiple start attempts and ensure proper initialization.
   *
   * @type {boolean}
   * @private
   * @description Prevents multiple initialization attempts and tracks instance state
   */
  private isStarted: boolean = false;

  /**
   * The in-flight `start()`, or null. Present so a concurrent `start()` can be
   * refused and so `stop()` can wait for a startup it overlaps instead of
   * tearing down a half-built instance.
   */
  private startPromise: Promise<void> | null = null;
  /**
   * The in-flight `stop()`, so a second caller joins it instead of running the
   * teardown again.
   *
   * `start()` has been guarded since the comment in `stop()` below was
   * written; the mirror was never added. Two concurrent stops both walked
   * `transportServers` before either reached the `clear()` at the end, so the
   * first close succeeded and the second met `ERR_SERVER_NOT_RUNNING` — logged
   * at level 50, which is an operator chasing a shutdown that worked. Seen
   * five times over eight days on the downstream stand, in storage and main, always
   * as two `Closing unix transport server` lines in the same millisecond from
   * one netron id.
   */
  private stopPromise: Promise<void> | null = null;
  /** Shared teardown for an explicit stop and a failed startup. */
  private cleanupPromise: Promise<void> | null = null;
  private get isStopping(): boolean { return !!(this.stopPromise || this.cleanupPromise); }
  /** Handshakes and reconnect timers belong to this lifecycle, even before a peer is published. */
  private connectionEpoch = 0;
  private readonly pendingConnects = new Set<() => void>();
  private readonly reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** A peer identity owns one socket to an endpoint, shared by its consumers. */
  private readonly outboundConnections = new Map<string, Promise<RemotePeer>>();

  /**
   * Map of exposed services.
   * Key: qualified service name (name:version), Value: ServiceStub instance
   * Used to track and manage all available services.
   *
   * @type {Map<string, ServiceStub>}
   * @public
   * @description Registry of all available services in the network
   */
  public services = new Map<string, ServiceStub>();

  /**
   * Configuration options for this Netron instance.
   * Contains settings for timeouts, reconnection, and other behaviors.
   *
   * @type {NetronOptions}
   * @public
   * @description Configuration parameters for the Netron instance
   */
  public options: NetronOptions;

  // /**
  //  * Service discovery instance for managing service registration and discovery.
  //  * Only initialized when discovery is enabled in options.
  //  *
  //  * @type {ServiceDiscovery | undefined}
  //  * @public
  //  * @description Manages service discovery and registration in the distributed network
  //  */
  // public discovery?: ServiceDiscovery;

  public logger: ILogger;

  /**
   * Transport registry for managing different transport types.
   * Multiple transports can be registered and started simultaneously.
   *
   * @type {TransportRegistry}
   * @private
   */
  private transportRegistry: TransportRegistry;

  /**
   * Base logger instance before child logger creation.
   * @private
   */
  private baseLogger!: ILogger;

  // NET-3: transport client-options and server-configs now live on
  // `transportRegistry` (see setOptions/getOptions/setServerConfig/...), not as
  // separate Netron fields — keeps all transport state in one collaborator.

  /**
   * Connection manager for pooling, health monitoring, and reconnection.
   * Provides industrial-grade connection management.
   * @public
   */
  public connectionManager: ConnectionManager;

  /**
   * Authentication manager for user authentication.
   * Optional - only present when authentication is configured via configureAuth().
   * @internal
   */
  public authenticationManager?: IAuthenticationManager;

  /**
   * Authorization manager for method-level access control.
   * Optional - only present when authorization is configured via configureAuth().
   * @internal
   */
  public authorizationManager?: IAuthorizationManager;

  /**
   * Policy engine for evaluating `@Public({ auth: { policies } })` expressions.
   * Optional — when a method declares `policies` but no engine is configured,
   * enforcement FAILS CLOSED (the request is denied) on every transport.
   * Set by the application/auth wiring layer.
   * @internal
   */
  public policyEngine?: PolicyEngine;

  /**
   * Token transport strategy — how the JWT travels between client and
   * server. Default is `BearerTokenTransport` (Authorization header +
   * `?token=` WS fallback), matching pre-T#176 behaviour. Swap via
   * `configureAuth(..., { tokenTransport })` to switch to cookie or
   * composite modes without touching service code.
   *
   * Always non-null after construction; transport servers (HTTP/WS)
   * dereference it directly.
   */
  public tokenTransport: ITokenTransport = new BearerTokenTransport();

  /** HTTP gates configured before transport startup; no after-listen mutation required. */
  public httpAuthSecurity?: HttpAuthSecurity;

  /**
   * Allowed Origin policy for WebSocket upgrades — passed straight to
   * the WS auth handler. `undefined` disables Origin enforcement
   * (default; safe in bearer-only deployments). Cookie / composite
   * deployments SHOULD set this via `configureAuth(..., { allowedOrigins })`.
   * @internal
   */
  public wsAllowedOrigins?: true | string[];

  /**
   * Per-transport implicit auth contexts for OS-gated local transports.
   *
   * A connection arriving on a transport registered here — and which does
   * not carry its own auth context — is assigned the registered context.
   * Intended for transports the operating system already authenticates,
   * e.g. a Unix domain socket created with owner-only (0600) permissions:
   * the connecting peer is provably the same OS user that owns the server,
   * so a remote-style JWT handshake would be redundant.
   *
   * Off by default — `undefined` until {@link setTransportAuthContext} is
   * called, so NO transport is implicitly trusted unless the application
   * opts in. Remote transports (TCP/WS/HTTP) are unaffected and keep
   * requiring a validated token. A connection that DOES carry its own
   * auth context keeps it (the implicit context is a fallback, never an
   * override).
   * @internal
   */
  private transportAuthContexts?: Map<string, AuthContext>;

  /**
   * Per-peer inbound packet rate limiter (T#39). Initialized when
   * `options.inboundRateLimit` is provided. Keyed by `peer.id`.
   *
   * Lifecycle: created in `start()` (so disabled netrons pay zero
   * cost), torn down in `stop()`. Exposed as a public read-only
   * property for tests and observability hooks but mutated only by
   * Netron itself.
   */
  public inboundRateLimiter?: import('./auth/rate-limiter.js').RateLimiter;

  /**
   * The door every inbound invocation passes through. `Application.stop()`
   * drains it first, so nothing new reaches a service while the process is
   * being torn down (`inbound-gate.ts`).
   */
  public readonly inbound = new InboundGate();

  /**
   * Creates a new Netron instance.
   * Initializes the task manager and local peer.
   * Transports must be registered separately before calling start().
   *
   * @constructor
   * @param {ILogger} logger - Logger instance for Netron
   * @param {NetronOptions} [options] - Configuration options for the Netron instance
   * @throws {Error} If required options are missing or invalid
   * @example
   * const netron = new Netron(logger, {
   *   taskTimeout: 10000,
   *   allowServiceEvents: true
   * });
   */
  constructor(logger: ILogger, options: NetronOptions = {}) {
    super();

    this.options = options;
    this.id = options.id ?? uuid();
    if (!isPeerIdentity(this.id)) throw NetronErrors.invalidRequest('Netron id must be a non-empty identity of at most 256 characters without whitespace');

    // Store base logger as private field
    this.baseLogger = logger;

    // Create child logger for Netron with context
    this.logger = logger.child({
      module: 'netron',
      netronId: this.id,
      ...(options.loggerContext || {}),
    });

    this.taskManager = new TaskManager({
      timeout: options?.taskTimeout,
      overwriteStrategy: options?.taskOverwriteStrategy,
    });

    // NET-3: special-event buffering/sequencing lives in its own collaborator.
    this.specialEvents = new SpecialEventBuffer((name, data) => this.emitParallel(name, data), this.logger);

    this.peer = new LocalPeer(this);

    // Initialize empty transport registry
    // Transports must be registered explicitly before calling start()
    this.transportRegistry = new TransportRegistry();

    // Initialize connection manager with configuration from options
    const connectionManagerConfig: ConnectionManagerConfig = {
      maxConnectionsPerPeer: options.maxConnectionsPerPeer,
      maxTotalConnections: options.maxTotalConnections,
      poolSize: options.connectionPoolSize,
      idleTimeout: options.idleConnectionTimeout,
      healthCheckInterval: options.healthCheckInterval,
      maxMissedHeartbeats: options.maxMissedHeartbeats,
      heartbeatTimeout: options.heartbeatTimeout,
      reconnect: options.reconnect,
      enableMetrics: options.enableConnectionMetrics ?? true,
      cleanupInterval: options.connectionCleanupInterval,
    };
    this.connectionManager = new ConnectionManager(this.baseLogger, connectionManagerConfig);
  }

  /**
   * Register a transport factory.
   * Transports must be registered before calling start().
   * @param name - Transport name (e.g., 'http', 'tcp', 'unix', 'ws')
   * @param factory - Factory function that creates transport instances
   */
  registerTransport(name: string, factory: TransportFactory): void {
    this.transportRegistry.register(name, factory);
  }

  /**
   * Register a transport server with specific configuration.
   * This allows starting a transport server with custom options when start() is called.
   * @param name - Transport name (must be registered first)
   * @param config - Transport-specific server configuration
   */
  registerTransportServer(name: string, config: TransportConfig): void {
    const transport = this.transportRegistry.get(name);
    if (!transport) {
      throw Errors.notFound('Transport', name);
    }

    // Store config for use when starting
    this.transportRegistry.setServerConfig(name, config);
  }

  /**
   * Set default options for a transport (used for client connections).
   * These options will be used when calling connect() with this transport.
   * @param name - Transport name (must be registered first)
   * @param options - Default transport options for client connections
   */
  setTransportOptions(name: string, options: TransportOptions): void {
    const transport = this.transportRegistry.get(name);
    if (!transport) {
      throw Errors.notFound('Transport', name);
    }

    this.transportRegistry.setOptions(name, options);
  }

  /**
   * Configure authentication and authorization for this Netron instance.
   * This method sets up the authentication and authorization managers that will be used
   * by transport servers and core-tasks for user authentication and access control.
   *
   * Optionally accepts a {@link ITokenTransport} to control how JWTs are
   * exchanged with clients (Authorization header vs HttpOnly cookie vs
   * composite). When omitted, the existing `tokenTransport` field (default
   * {@link BearerTokenTransport}) is preserved — so the public API remains
   * backwards-compatible with pre-T#176 callsites.
   *
   * @param authenticationManager - The authentication manager instance for user authentication
   * @param authorizationManager - Optional authorization manager for method-level access control
   * @param options - Optional transport-level config (tokenTransport)
   * @example
   * ```typescript
   * // Bearer (default — unchanged behaviour)
   * netron.configureAuth(authManager, authzManager);
   *
   * // Cookie mode
   * netron.configureAuth(authManager, authzManager, {
   *   tokenTransport: new CookieTokenTransport({ accessCookie: { name: 'omni_access' } }),
   * });
   * ```
   */
  configureAuth(
    authenticationManager: IAuthenticationManager,
    authorizationManager?: IAuthorizationManager,
    options?: {
      tokenTransport?: ITokenTransport;
      /**
       * Origin policy for WebSocket upgrades. See
       * {@link WebSocketAuthOptions.allowedOrigins}. Strongly
       * recommended when tokenTransport uses cookies — cookie WS auth
       * is vulnerable to cross-origin upgrade forgery without it.
       */
      allowedOrigins?: true | string[];
      /** Origin and CSRF gates attached before HTTP listen (single and batch invocations). */
      httpSecurity?: HttpAuthSecurity;
    }
  ): void {
    if (options?.httpSecurity !== undefined && this.transportServers.has('http')) {
      throw new Error('HTTP auth security must be configured before the HTTP server starts');
    }
    this.authenticationManager = authenticationManager;
    if (authorizationManager) {
      this.authorizationManager = authorizationManager;
    }
    if (options?.tokenTransport) {
      this.tokenTransport = options.tokenTransport;
    }
    if (options?.httpSecurity !== undefined) {
      this.httpAuthSecurity = options.httpSecurity;
    }
    if (options?.allowedOrigins !== undefined) {
      this.wsAllowedOrigins = options.allowedOrigins;
    }
    this.logger.info(
      { transport: this.tokenTransport.name, originPolicy: this.wsAllowedOrigins === true ? 'same-host' : this.wsAllowedOrigins ? 'whitelist' : 'off' },
      'Authentication and authorization configured',
    );
  }

  /**
   * Register an implicit auth context for connections arriving on a given
   * transport (e.g. `'unix'`). Use ONLY for transports the operating system
   * has already authenticated — most notably an owner-only (0600) Unix domain
   * socket, where every connecting peer is provably the same OS user that owns
   * this server. Such peers are assigned `context` unless they present their
   * own auth context, letting them satisfy `@Public({ auth })` guards without a
   * redundant JWT handshake. Remote transports (TCP/WS/HTTP) MUST NOT be
   * registered here — they keep requiring a validated token.
   *
   * @param transportName - Transport name as registered with {@link registerTransport} (e.g. `'unix'`).
   * @param context - The auth context to assign to otherwise-anonymous peers on that transport.
   */
  setTransportAuthContext(transportName: string, context: AuthContext): void {
    (this.transportAuthContexts ??= new Map()).set(transportName, context);
    this.logger.info({ transport: transportName, roles: context.roles }, 'Implicit auth context registered for transport');
  }

  /**
   * Revoke a single token's cached AuthResult (T#37).
   *
   * Use after the application has decided a specific token must be
   * treated as dead — explicit logout, token-rotation, suspicious-
   * activity sign-out. Without this, a cached `validateToken` result
   * would continue to serve the now-revoked token for up to the cache
   * TTL window after revocation.
   *
   * Returns `true` if a cached entry was actually evicted; `false`
   * when there is no authentication manager configured, the cache is
   * disabled, or the token wasn't in the cache.
   */
  revokeToken(token: string): boolean {
    return this.authenticationManager?.invalidateToken(token) ?? false;
  }

  /**
   * Revoke every cached AuthResult for a user (T#37).
   *
   * Use after a change that should invalidate ALL sessions for the
   * user — password change, role demotion, account suspension. Returns
   * the count of cache entries evicted.
   */
  revokeUserSessions(userId: string): number {
    return this.authenticationManager?.invalidateUser(userId) ?? 0;
  }

  /**
   * Get the local peer instance
   * Required by INetron interface
   */
  getLocalPeer(): ILocalPeer {
    return this.peer as ILocalPeer;
  }

  /**
   * Find a peer by its ID
   * Required by INetron interface
   */
  findPeer(peerId: string): IPeer | undefined {
    if (peerId === this.peer.id) {
      return this.peer as IPeer;
    }
    return this.peers.get(peerId) as IPeer | undefined;
  }

  /**
   * Track task execution
   * Required by INetron interface
   */
  async trackTask(task: any): Promise<any> {
    // Use existing task manager if available
    if (this.taskManager && typeof this.taskManager.runTask === 'function') {
      return this.taskManager.runTask(task);
    }
    return task;
  }

  /**
   * Get peer event name (optional implementation)
   */
  getPeerEventName(peerId: string, event: string): string {
    // Combine peer ID and event name
    return `${getPeerEventName(peerId)}:${event}`;
  }

  /**
   * Override on method to return this
   */
  override on(event: string | symbol, handler: (...args: any[]) => void): this {
    super.on(event, handler);
    return this;
  }

  /**
   * Override off method to return this
   */
  override off(event: string | symbol, handler: (...args: any[]) => void): this {
    super.off(event, handler);
    return this;
  }

  /**
   * Override removeListener method to return this
   */
  override removeListener(event: string | symbol, handler: (...args: any[]) => void): this {
    super.removeListener(event, handler);
    return this;
  }

  /**
   * Starts the Netron instance, initializing all registered transport servers and loading tasks.
   * Each registered transport will create its own server with the provided configuration.
   *
   * @method start
   * @async
   * @throws {Error} If Netron is already started
   * @returns {Promise<void>} Resolves when all transports are initialized
   * @example
   * // Register transports first
   * netron.registerTransport('ws', () => new WebSocketTransport());
   * netron.registerTransportServer('ws', { name: 'ws', options: { host: 'localhost', port: 8080 } });
   *
   * netron.registerTransport('http', () => new HttpTransport());
   * netron.registerTransportServer('http', { name: 'http', options: { host: 'localhost', port: 8081 } });
   *
   * // Then start all transports
   * await netron.start();
   * console.log('All transport servers started successfully');
   */
  async start() {
    if (this.isStopping) throw Errors.conflict('Netron is stopping');
    // `isStarted` is only assigned once every transport server has bound, so on
    // its own it does not guard a start that is still in flight: two concurrent
    // calls both passed and both bound the configured servers. The in-flight
    // promise closes that window while keeping the documented contract — a
    // second start is a conflict, not a join.
    if (this.isStarted || this.startPromise || this.transportServers.size > 0) {
      this.logger.warn('Netron instance already started');
      throw Errors.conflict('Netron already started');
    }

    this.startPromise = this.doStart().catch(async error => {
      try { await this.releaseResources(); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Netron startup failed and cleanup was incomplete', { cause: cleanupError }); }
      throw error;
    }).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async doStart() {
    this.logger.info('Starting Netron instance');

    // A started Netron admits calls. Stopping closed the gate, and on the same
    // instance — `Application.restart()` — nothing else would open it.
    this.inbound.reopen();

    // StreamReference is registered eagerly + synchronously at module load by
    // ./streams/register-stream-reference.js (imported above); this idempotent
    // call is belt-and-suspenders so registration can't be tree-shaken away.
    registerStreamReference();

    // Start connection manager for pooling and health monitoring
    this.connectionManager.start();

    // SECURITY (T#39): if the host opted in, instantiate the per-peer
    // inbound rate limiter now so RemotePeer.handlePacket can find it.
    // Lazy-import to keep the limiter out of the startup graph for
    // netrons that don't configure it.
    if (this.options?.inboundRateLimit) {
      const { RateLimiter } = await import('./auth/rate-limiter.js');
      this.inboundRateLimiter = new RateLimiter(this.logger, this.options.inboundRateLimit);
      this.logger.info({ config: this.options.inboundRateLimit }, 'Inbound rate limiter enabled (T#39)');
    }

    // Register core tasks directly
    this.registerCoreTasks();

    // Get configured transport servers
    const serverConfigs = this.transportRegistry.hasServerConfigs() ? this.transportRegistry.getServerConfigs() : undefined;

    if (!serverConfigs || serverConfigs.size === 0) {
      this.logger.info('No transport servers configured, starting in client-only mode');
      this.isStarted = true;
      return;
    }

    // Validate every configured listener before creating any. A missing
    // listener is a failed deployment, not a healthy client-only instance.
    const listeners = [...serverConfigs].map(([transportName, config]) => {
      const transport = this.transportRegistry.get(transportName);
      if (!transport) {
        throw Errors.badRequest(`Configured transport ${transportName} is unavailable`);
      }
      if (!transport.capabilities.server || typeof transport.createServer !== 'function') {
        throw Errors.badRequest(`Configured transport ${transportName} does not support server mode`);
      }
      return { transportName, transport, config };
    });
    // A late factory must settle before rollback, otherwise it can install a
    // listening server after cleanup has already reported completion.
    const results = await Promise.allSettled(listeners.map(({ transportName, transport, config }) =>
      this.startTransportServer(transportName, transport, config)));
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length === 1) throw failures[0]!.reason;
    if (failures.length > 1) throw new AggregateError(failures.map(result => result.reason), 'Netron transport startup failed');

    this.isStarted = true;
    this.logger.info(`Netron instance started with ${this.transportServers.size} transport server(s)`);
  }

  /**
   * Start a single transport server
   * @private
   */
  private async startTransportServer(name: string, transport: ITransport, config: TransportConfig): Promise<void> {
    try {
      const handshakeTimeout = resolveHandshakeTimeout(config.options?.['connectTimeout']);
      this.logger.info({ transport: name, config: config.options }, 'Starting transport server');

      const server = await transport.createServer!({
        ...config.options,
        headers: { 'x-netron-id': this.id },
      } as TransportOptions);

      // Store the server
      this.transportServers.set(name, server);

      // Wire authentication into WebSocket server if auth is configured
      // allowAnonymous defaults to true — WebSocket is typically used for event push,
      // not RPC. Auth is enforced per-invocation via invocationWrapper, not at connection level.
      //
      // tokenTransport propagates from netron-level config so cookie /
      // composite modes apply identically to WS upgrade and HTTP RPC
      // (single source of truth for the deployment).
      if ((transport.name === 'websocket' || name === 'websocket') && this.authenticationManager && (server as any).configureAuth) {
        const { AuthorizationManager } = await import('./auth/authorization-manager.js');
        const authzManager = (this.authorizationManager as any) || new AuthorizationManager(this.logger);
        (server as any).configureAuth({
          authenticationManager: this.authenticationManager,
          authorizationManager: authzManager,
          logger: this.logger,
          allowAnonymous: true,
          tokenTransport: this.tokenTransport,
          ...(this.wsAllowedOrigins !== undefined ? { allowedOrigins: this.wsAllowedOrigins } : {}),
        });
        this.logger.info({ transport: this.tokenTransport.name }, 'WebSocket server auth configured');
      }

      // Cast to extended interface for optional service registration methods
      const serverWithServices = server as ITransportServerWithServices;

      // If this is an HTTP server, set the peer for service invocation
      if (serverWithServices.setPeer) {
        serverWithServices.setPeer(this.peer);
      }

      // Register existing services with the transport server
      if (serverWithServices.registerService) {
        for (const [, stub] of this.services) {
          const meta = stub.definition.meta;

          const contract =
            (meta as ServiceMetadataWithContract).contract ||
            (stub.instance?.constructor as { contract?: ServiceContract })?.contract;
          serverWithServices.registerService(meta.name, stub.definition, contract);
        }
      }

      // Setup connection handling
      server.on('connection', async (connection: ITransportConnection) => {
        // Count unfinished handshakes too. A query parameter is untrusted and
        // must not publish/overwrite a routing identity before the greeting.
        const peerId = uuid();
        if (this.isStopping || !this.connectionManager.acquireConnection(peerId, connection)) {
          await connection.close(1008, 'connection_limit').catch(error => this.logger.debug({ error }, 'Rejected connection cleanup failed'));
          return;
        }

        this.logger.info({ peerId, address: connection.remoteAddress, transport: name }, 'New peer connection');

        // Create RemotePeer with transport adapter for backward compatibility
        const adapter = TransportConnectionFactory.fromConnection(connection);
        adapter.setLogger(this.logger.child({ connectionId: connection.id, transport: name }));
        // `getOptions(name)` is the CLIENT connection-options store; the server
        // config registered by `registerTransportServer` is a different map.
        // On this path — a connection the server ACCEPTED — the server's own
        // option is the one an operator meant, so it wins, with the client
        // store kept as a fallback so nothing relying on today's behaviour
        // changes. Reading only the client store is why a `requestTimeout` set
        // on the server was silently ignored: optional option plus neighbouring
        // store means silence, not an error.
        const transportOpts = this.transportRegistry.getOptions(name) || {};
        const serverRequestTimeout = config.options?.['requestTimeout'] as number | undefined;
        // RemotePeer accepts any socket-like object (WebSocket or TransportAdapter)
        const peer = new RemotePeer(
          adapter as RemotePeerSocket,
          this,
          peerId,
          serverRequestTimeout ?? transportOpts.requestTimeout,
          undefined,
          transport.name,
        );
        connection.setResponseMatcher?.(id => peer.expectsResponse(id));
        // Every socket transport shares RemotePeer's dispatcher, so handing the
        // wrapper to the peer closes WS, TCP and Unix at once. Until this, only
        // the HTTP server read `invocationWrapper`, and an application that
        // establishes its RLS scope there ran WebSocket calls with no scope.
        // From the SERVER config, not `getOptions(name)` — that store holds
        // client connection options, and `invocationWrapper` is set where the
        // server is registered.
        peer.setInvocationWrapper(
          config.options?.['invocationWrapper'] as
            | ((metadata: Map<string, unknown>, fn: () => Promise<unknown>) => Promise<unknown>)
            | undefined,
        );

        // Propagate auth context from transport connection to RemotePeer
        // (WebSocket auth happens at connection time, context stored on connection)
        if ((connection as any).getAuthContext) {
          const authCtx = (connection as any).getAuthContext();
          if (authCtx) {
            peer.setAuthContext(authCtx);
          }
        }

        // OS-gated local transport (e.g. owner-only Unix socket): when the
        // connection carries no auth context of its own, fall back to the
        // implicit context registered for this transport name via
        // setTransportAuthContext(). No-op unless the application opted in,
        // so remote transports (TCP/WS/HTTP) are entirely unaffected.
        if (!peer.isAuthenticated()) {
          const implicit = this.transportAuthContexts?.get(name);
          if (implicit) {
            peer.setAuthContext(implicit);
          }
        }

        // Listen for client ID BEFORE init() to prevent the init message handler
        // from seeing the handshake message and logging "non-binary message" warnings.
        // peer.init() is deferred until after handshake completes.
        const closeHandshake = (reason: string) => {
          clearTimeout(greetingTimer);
          clearTimeout(handshakeTimer);
          peer.handleTransportLost(reason);
          void this.connectionManager.removeConnection(connection.id, reason);
        };
        const handshakeTimer = setTimeout(() => {
          this.logger.warn({ connectionId: connection.id, transport: name }, 'Peer greeting timed out');
          closeHandshake('handshake_timeout');
        }, handshakeTimeout);
        let announced = false;
        adapter.once('message', async (data: Buffer | ArrayBuffer, isBinary?: boolean) => {
          if (adapter.readyState !== BinaryTransportAdapter.OPEN) return;
          try {
            const clientId = parsePeerGreeting(data, 'client-id', isBinary);
            if (clientId === this.id || this.peers.has(clientId)) {
              throw NetronErrors.invalidRequest('Peer identity is already connected');
            }
            if (!this.connectionManager.assignPeer(connection.id, clientId)) {
              throw NetronErrors.invalidRequest('Peer connection limit reached');
            }
            peer.id = clientId;
            this.peers.set(peer.id, peer);
            await peer.init(false, this.options);
            if (adapter.readyState !== BinaryTransportAdapter.OPEN || this.peers.get(peer.id) !== peer) return;
            clearTimeout(handshakeTimer);
            announced = true;
            this.emitSpecial(NETRON_EVENT_PEER_CONNECT, getPeerEventName(peer.id), { peerId: peer.id });
          } catch (error) {
            this.logger.warn({ error, transport: name }, 'Peer greeting refused');
            closeHandshake('invalid_handshake');
          }
        });

        connection.on('disconnect', async () => {
          clearTimeout(greetingTimer);
          clearTimeout(handshakeTimer);
          this.logger.info({ peerId: peer.id, transport: name }, 'Peer disconnected');

          // Guard: only delete from peers map if THIS peer object is still the active one.
          // When a client reconnects with the same ID, the new peer overwrites the old entry
          // in the map. The old connection's delayed disconnect must NOT delete the new peer.
          const current = this.peers.get(peer.id) === peer;
          if (current) {
            this.peers.delete(peer.id);
          }

          // Reject every in-flight RPC on the lost peer with a typed
          // TransportLostError so awaiting callers wake up immediately
          // instead of waiting for the request timeout. HttpRemotePeer
          // doesn't have this method (stateless), hence the optional call.
          (peer as RemotePeer).handleTransportLost?.('peer disconnected');

          // Clean up services exposed by this peer via exposeRemoteService().
          // Without this, services remain as stale entries in netron.services after
          // the owning peer disconnects — causing memory leaks and ghost service calls.
          if (current) {
            await this.cleanupPeerServices(peer);
            if (announced) this.emitSpecial(NETRON_EVENT_PEER_DISCONNECT, getPeerEventName(peer.id), { peerId: peer.id });
          }
        });

        // Send our ID to peer through the adapter (with small delay to ensure client is ready)
        const greetingTimer = setTimeout(() => {
          if (adapter.readyState !== BinaryTransportAdapter.OPEN) return;
          adapter.send(Buffer.from(JSON.stringify({ type: 'id', id: this.id })), (error?: Error) => {
            if (!error) return;
            // A probe may close between the state check and the write. It
            // never became an RPC peer; other write failures remain visible.
            const context = { error, connectionId: connection.id, transport: name, phase: 'handshake' };
            if (adapter.readyState !== BinaryTransportAdapter.OPEN) {
              this.logger.debug(context, 'Peer closed before the server greeting was delivered');
            } else {
              this.logger.error(context, 'Failed to send the server greeting');
            }
            void connection.close().catch(closeError => this.logger.debug({ error: closeError }, 'Handshake cleanup failed'));
          });
        }, 10);
      });

      server.on('error', (error: Error) => {
        this.logger.error({ error, transport: name }, 'Transport server error');
      });

      await server.listen();

      const address = config.options?.host || 'unknown';
      const port = config.options?.port || config.options?.path || 'unknown';
      this.logger.info(`${name} server started at ${address}:${port}`);
    } catch (error) {
      this.logger.error({ error, transport: name }, `Failed to start ${name} server`);
      throw error;
    }
  }

  /**
   * Stops the Netron instance, closing all transport servers and cleaning up resources.
   * Properly shuts down all connections, services, and transport servers.
   *
   * @method stop
   * @async
   * @returns {Promise<void>} Resolves when shutdown is complete
   * @example
   * await netron.stop();
   */
  async stop(): Promise<void> {
    // Joining, not throwing: a caller asking for a stop wants it done, and
    // both of them want to know when it is.
    if (this.stopPromise) return this.stopPromise;

    this.stopPromise = this.doStop().finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }

  private async doStop(): Promise<void> {
    this.logger.debug('Stopping Netron instance');
    this.cancelPendingConnections();

    // Startup owns every pending transport factory until it has settled.
    // Its failure path uses releaseResources directly, so joining it here
    // cannot deadlock with a concurrent stop.
    if (this.startPromise) await this.startPromise.catch(() => undefined);
    await this.releaseResources();
    this.logger.debug('Netron instance stopped');
  }

  private cancelPendingConnections(): void {
    this.connectionEpoch++;
    for (const cancel of this.pendingConnects) cancel();
    this.pendingConnects.clear();
    for (const timer of this.reconnectTimers.values()) clearTimeout(timer);
    this.reconnectTimers.clear();
    this.outboundConnections.clear();
  }

  private releaseResources(): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise;
    this.cleanupPromise = this.doReleaseResources().finally(() => { this.cleanupPromise = null; });
    return this.cleanupPromise;
  }

  private async doReleaseResources(): Promise<void> {
    this.cancelPendingConnections();
    await this.inbound.drain(0);
    const failures: unknown[] = [];
    const attempt = async (close: () => Promise<void> | void) => {
      try { await close(); } catch (error) { failures.push(error); }
    };

    // Stop connection manager first (handles graceful connection cleanup)
    await attempt(() => this.connectionManager.stop());

    // Close all peer connections
    await Promise.all([...this.peers].map(([id, peer]) => attempt(async () => {
      await peer.close();
      if (this.peers.get(id) === peer) this.peers.delete(id);
    })));

    // Attempt every listener even when another close fails. Keep failures in
    // the registry so a later stop can retry and start cannot hide them.
    await Promise.all([...this.transportServers].map(([transportName, server]) => attempt(async () => {
      this.logger.info(`Closing ${transportName} transport server`);
      await server.close();
      this.transportServers.delete(transportName);
    })));

    // The server CONFIGS stay. They say what this Netron serves, not what is
    // running: clearing them here made the next `start()` bind nothing and
    // come up «client-only», so `Application.restart()` ended with no port
    // listening (ECONNREFUSED, measured on main 2d071f93). A registration
    // under the same name replaces its config, so keeping them is safe.

    // SECURITY (T#39): tear down the inbound rate limiter so its
    // queue processor and cleanup intervals don't keep the event
    // loop alive past stop().
    if (this.inboundRateLimiter) {
      await attempt(() => this.inboundRateLimiter!.destroy());
      this.inboundRateLimiter = undefined;
    }

    this.isStarted = false;
    if (failures.length) throw new AggregateError(failures, 'Failed to release Netron resources');
  }

  /**
   * Establishes a WebSocket connection to a remote peer with robust error handling and automatic reconnection.
   * This method implements a sophisticated connection protocol that includes:
   * - Initial connection establishment with timeout protection
   * - Handshake protocol validation
   * - Automatic reconnection with exponential backoff
   * - Connection state tracking and cleanup
   * - Event emission for connection lifecycle events
   *
   * The reconnection mechanism uses an exponential backoff strategy starting at 1 second,
   * doubling each attempt up to a maximum of 30 seconds. The maximum number of attempts
   * can be configured through the Netron options.
   *
   * @method connect
   * @async
   * @param {string} address - The WebSocket URL of the remote peer to connect to
   * @param {boolean} [reconnect=true] - Enables automatic reconnection on connection loss
   * @returns {Promise<RemotePeer>} A promise that resolves to the established RemotePeer instance
   * @throws {Error} When connection fails, times out, or handshake validation fails
   * @example
   * const peer = await netron.connect('ws://example.com:8080');
   */
  async connect(address: string, reconnect = true): Promise<RemotePeer | HttpRemotePeer> {
    this.logger.debug({ address, reconnect }, 'Connecting to remote peer');
    if (this.isStopping) throw NetronErrors.connectionClosed('netron', 'Netron is stopping');
    const epoch = this.connectionEpoch;

    // Check if this is an HTTP connection
    const isHttp = address.startsWith('http://') || address.startsWith('https://');

    if (isHttp) {
      // Check if we should use the new direct HTTP implementation
      const useDirectHttp =
        (this.options as NetronOptionsExtended)?.useDirectHttp || process.env['NETRON_HTTP_DIRECT'] === 'true' || false;

      // Use optimized HTTP-specific connection flow
      return this.connectHttp(address, useDirectHttp);
    }

    const shared = this.outboundConnections.get(address);
    if (shared) return shared;
    // An explicit caller takes over a scheduled retry. Its connection policy
    // must not compete with a timer belonging to the previous socket.
    const scheduled = this.reconnectTimers.get(address);
    if (scheduled) {
      clearTimeout(scheduled);
      this.reconnectTimers.delete(address);
    }

    // Use existing WebSocket/TCP connection flow for other transports
    const reconnectOptions = this.transportRegistry.getOptions(this.getTransportForAddress(address).name)?.reconnect;
    const baseDelay = reconnectOptions?.delay ?? this.options.reconnect?.baseDelay ?? RECONNECT_BASE_DELAY;
    const maxDelay = reconnectOptions?.maxDelay ?? this.options.reconnect?.maxDelay ?? RECONNECT_MAX_DELAY;
    const jitterFactor = reconnectOptions?.jitterFactor ?? this.options.reconnect?.jitterFactor ?? RECONNECT_JITTER_FACTOR;
    let reconnectAttempts = 0;
    let manuallyDisconnected = false;

    /**
     * Calculate reconnection delay with exponential backoff and centered jitter.
     * Prevents the thundering-herd problem when many clients reconnect at once.
     *
     * RESILIENCE-UNIFY: delegates to the shared `computeBackoff` (the 3rd and last
     * netron reconnect site — base-transport + connection-manager already use it).
     * Provably identical to the previous inline formula: centered jitter
     * `exp + (rand-0.5)*exp*jitterFactor`, clamped to [baseDelay, maxDelay].
     *
     * @param attempt - Current attempt number (0-based)
     * @returns Delay in milliseconds
     */
    const calculateReconnectDelay = (attempt: number): number =>
      computeBackoff({
        attempt,
        baseMs: baseDelay,
        maxMs: maxDelay,
        factor: reconnectOptions?.factor ?? 2,
        jitter: jitterFactor,
        jitterMode: 'centered',
        minMs: baseDelay,
      });

    const connectPeer = (): Promise<RemotePeer> => {
      const existingAttempt = this.outboundConnections.get(address);
      if (existingAttempt) return existingAttempt;
      const pending = new Promise<RemotePeer>((resolve, reject) => {
        // Parse address to determine transport type
        const transport = this.getTransportForAddress(address);
        if (!transport) {
          throw Errors.notFound('Transport', address);
        }

        // Get transport-specific options
        const transportOpts = this.transportRegistry.getOptions(transport.name) || {};
        const connectTimeout = resolveHandshakeTimeout(transportOpts.connectTimeout);

        // The deadline covers everything `connect()` promises: the transport
        // AND the handshake, because a peer is not connected until the server
        // has said who it is.
        //
        // It used to be cleared the moment the TRANSPORT reported connected,
        // which left the wait for the server's `{type:'id'}` frame with no
        // deadline at all. A handshake that never came — lost on the client
        // (see `WebSocketTransport.connect`), or never sent by an endpoint
        // that accepts sockets and does not speak Netron — kept this promise
        // pending forever, and a test waiting on it failed as «Test timed out
        // in 120000ms» — on an authorization spec, with nothing to say why.
        let opened: ITransportConnection | undefined;
        let peer: RemotePeer | undefined;
        let abandoned = false;
        let resolved = false;
        const closeOpened = () => {
          void opened?.close().catch((error: unknown) => {
            this.logger.debug({ error, address }, 'Closing an unfinished connection failed');
          });
        };
        const fail = (error: unknown) => {
          if (abandoned || resolved) return;
          abandoned = true;
          clearTimeout(timeoutId);
          this.pendingConnects.delete(cancel);
          if (peer && this.peers.get(peer.id) === peer) this.peers.delete(peer.id);
          peer?.handleTransportLost('handshake failed');
          reject(error);
          closeOpened();
        };
        const cancel = () => fail(NetronErrors.transportLost(transport.name, peer?.id ?? address, undefined, 'Netron stopped during handshake'));
        const timeoutId = setTimeout(() => {
          this.logger.warn({ address, transportConnected: opened !== undefined }, 'Connection timeout');
          fail(NetronErrors.connectionTimeout(transport.name, address));
        }, connectTimeout);
        this.pendingConnects.add(cancel);

        // Wrap async logic in an IIFE
        (async () => {
          try {
            // Connect using transport with transport-specific options
            const connection = await transport.connect(address, {
              ...transportOpts,
              // Reconnect must repeat the peer handshake. A second raw-socket
              // loop would resurrect a transport that has already lost its RPC owner.
              reconnect: { ...transportOpts.reconnect, enabled: false },
              headers: { ...transportOpts.headers, 'x-netron-id': this.id },
            });
            opened = connection;
            if (abandoned || epoch !== this.connectionEpoch) {
              // The transport came up after the deadline had already answered.
              await connection.close();
              return;
            }
            if (!this.connectionManager.acquireConnection(address, connection)) {
              throw NetronErrors.invalidRequest('Peer connection limit reached');
            }

            // Create RemotePeer with transport adapter
            const adapter = TransportConnectionFactory.fromConnection(connection);
            adapter.setLogger(this.logger.child({ connectionId: connection.id, address }));
            // RemotePeer accepts any socket-like object (WebSocket or TransportAdapter)
            const connectedPeer = new RemotePeer(adapter as RemotePeerSocket, this, address, transportOpts.requestTimeout, undefined, transport.name);
            peer = connectedPeer;
            // Listen before the greeting: disconnect can precede handshake
            // completion, and published peers must settle all pending RPCs
            // before discovery or cleanup awaits anything else.
            connection.once('disconnect', async () => {
              if (this.outboundConnections.get(address) === pending) this.outboundConnections.delete(address);
              if (!resolved) {
                fail(NetronErrors.transportLost(transport.name, connectedPeer.id, undefined, 'Connection closed during handshake'));
                return;
              }
              connectedPeer.handleTransportLost('peer disconnected');
              const current = this.peers.get(connectedPeer.id) === connectedPeer;
              if (current) {
                this.peers.delete(connectedPeer.id);
                await this.cleanupPeerServices(connectedPeer);
                this.emitSpecial(NETRON_EVENT_PEER_DISCONNECT, getPeerEventName(connectedPeer.id), { peerId: connectedPeer.id });
              }
              if (reconnect && current && !this.outboundConnections.has(address)) attemptReconnect();
            });
            connectedPeer.once('manual-disconnect', () => { manuallyDisconnected = true; });

            // Handle first message (handshake)
            adapter.once('message', async (data: Buffer | ArrayBuffer, isBinary?: boolean) => {
              if (abandoned || epoch !== this.connectionEpoch) return;
              try {
                const serverId = parsePeerGreeting(data, 'id', isBinary);
                if (!this.connectionManager.assignPeer(connection.id, serverId)) {
                  throw NetronErrors.invalidRequest('Peer connection limit reached');
                }
                connectedPeer.id = serverId;

                // Send our ID back to the server.
                //
                // Awaited: this runs inside an `async` listener whose
                // try/catch is synchronous and could not see a rejected
                // send. Unawaited, a failed handshake left `peer.init`
                // running against a server that never learned our id, and
                // the rejection went to the process handler instead of the
                // catch twelve lines below that exists for exactly this.
                await connection.send(Buffer.from(JSON.stringify({ type: 'client-id', id: this.id })));

                if (abandoned || epoch !== this.connectionEpoch) return;
                await connectedPeer.init(true, this.options);
                if (abandoned || adapter.readyState !== BinaryTransportAdapter.OPEN || epoch !== this.connectionEpoch) {
                  fail(NetronErrors.transportLost(transport.name, connectedPeer.id, undefined, 'Connection closed during handshake'));
                  return;
                }
                this.peers.set(connectedPeer.id, connectedPeer);
                resolved = true;
                clearTimeout(timeoutId);
                this.pendingConnects.delete(cancel);
                reconnectAttempts = 0;
                this.emitSpecial(NETRON_EVENT_PEER_CONNECT, getPeerEventName(connectedPeer.id), { peerId: connectedPeer.id });
                this.logger.info({ peerId: connectedPeer.id }, 'Peer connection established');
                resolve(connectedPeer);
              } catch (error) {
                if (!abandoned) this.logger.error({ error, address }, 'Handshake failed');
                fail(error);
              }
            });

            connection.on('error', (err: Error) => {
              this.logger.error({ error: err }, 'Connection error');
              if (!resolved) fail(err);
              else connectedPeer.handleTransportLost('connection error');
            });
          } catch (error) {
            fail(error);
          }
        })(); // Execute the async IIFE
      });
      this.outboundConnections.set(address, pending);
      void pending.catch(() => {
        if (this.outboundConnections.get(address) === pending) this.outboundConnections.delete(address);
      });
      return pending;
    };

    /**
     * Implements the reconnection logic with exponential backoff and jitter.
     * This function will attempt to reconnect to the peer with increasing delays
     * between attempts, up to the configured maximum number of attempts.
     *
     * The jitter helps prevent thundering herd problem when many clients
     * try to reconnect simultaneously after a server restart.
     */
    const attemptReconnect = () => {
      if (manuallyDisconnected || epoch !== this.connectionEpoch ||
          this.outboundConnections.has(address) || this.reconnectTimers.has(address) ||
          !(reconnectOptions?.enabled ?? this.options.reconnect?.enabled ?? true)) return;
      // Get reconnection options from transport
      const transport = this.getTransportForAddress(address);
      const transportOpts = this.transportRegistry.getOptions(transport.name) || {};
      const maxAttempts = transportOpts.reconnect?.maxAttempts ?? this.options.reconnect?.maxAttempts;

      if (maxAttempts && reconnectAttempts >= maxAttempts) {
        this.logger.error(
          { address, attempts: reconnectAttempts, maxAttempts },
          'Reconnect attempts exceeded. Giving up.'
        );
        return;
      }

      // Use the improved delay calculation with jitter
      const delay = calculateReconnectDelay(reconnectAttempts);
      this.logger.info(
        { address, delay, attempt: reconnectAttempts + 1, maxAttempts: maxAttempts ?? 'unlimited' },
        'Scheduling reconnection with backoff'
      );

      const timer = setTimeout(async () => {
        if (this.reconnectTimers.get(address) !== timer) return;
        this.reconnectTimers.delete(address);
        if (manuallyDisconnected || epoch !== this.connectionEpoch) return;
        reconnectAttempts++;
        try {
          await connectPeer();
          this.logger.info({ address, attempts: reconnectAttempts }, 'Successfully reconnected');
        } catch (error) {
          this.logger.warn(
            { address, error, attempt: reconnectAttempts, maxAttempts: maxAttempts ?? 'unlimited' },
            'Reconnect attempt failed'
          );
          attemptReconnect();
        }
      }, delay);
      this.reconnectTimers.set(address, timer);
    };

    return connectPeer();
  }

  /**
   * Connect to an HTTP server (optimized for stateless connections)
   * This method bypasses the WebSocket handshake and creates a stateless HTTP peer.
   *
   * @param address The HTTP/HTTPS URL to connect to
   * @param useDirectHttp Whether to use the new direct HTTP implementation (default: true)
   * @returns HttpRemotePeer configured for stateless operation
   */
  private async connectHttp(address: string, useDirectHttp = true): Promise<HttpRemotePeer> {
    this.logger.info({ address }, `Connecting to HTTP server (v1.0 native mode)`);
    const epoch = this.connectionEpoch;
    let connection: ITransportConnection | undefined;
    let peer: HttpRemotePeer | undefined;

    try {
      // Get HTTP transport
      const transport = this.getTransportForAddress(address);
      if (!transport) {
        throw Errors.notFound('HTTP transport', address);
      }

      // Get transport-specific options
      const transportOpts = this.transportRegistry.getOptions(transport.name) || {};

      // Connect using HTTP transport
      connection = await transport.connect(address, {
        ...transportOpts,
        useDirectHttp: true,
        headers: { ...transportOpts.headers, 'x-netron-id': this.id },
      } as TransportOptions);
      if (epoch !== this.connectionEpoch) throw NetronErrors.connectionClosed('http', 'Netron stopped during connection');

      // Create HTTP direct peer (v1.0)
      const connectedPeer = new HttpRemotePeer(connection, this, address, transportOpts);
      peer = connectedPeer;
      if (!this.connectionManager.acquireConnection(peer.id, connection)) {
        throw NetronErrors.invalidRequest('Peer connection limit reached');
      }
      const onDisconnect = () => {
        if (this.peers.get(connectedPeer.id) !== connectedPeer) return;
        this.peers.delete(connectedPeer.id);
        this.emitSpecial(NETRON_EVENT_PEER_DISCONNECT, getPeerEventName(connectedPeer.id), { peerId: connectedPeer.id });
      };
      connection.once('disconnect', onDisconnect);

      // Register only after initialization finishes in the same epoch.
      await peer.init(true, transportOpts);
      if (epoch !== this.connectionEpoch) throw NetronErrors.connectionClosed('http', 'Netron stopped during initialization');
      this.peers.set(peer.id, peer);

      // Emit connection event
      this.emitSpecial(NETRON_EVENT_PEER_CONNECT, getPeerEventName(peer.id), { peerId: peer.id });
      this.logger.info({ peerId: peer.id, address }, 'HTTP peer connected (v1.0 stateless)');

      return peer;
    } catch (error) {
      if (peer && this.peers.get(peer.id) === peer) this.peers.delete(peer.id);
      if (connection) {
        if (this.connectionManager.getConnection(connection.id)) await this.connectionManager.removeConnection(connection.id, 'connection_failed');
        else await connection.close().catch(closeError => this.logger.debug({ error: closeError }, 'HTTP connection cleanup failed'));
      }
      this.logger.error({ error, address }, 'Failed to connect to HTTP server');
      throw error;
    }
  }

  /**
   * Gracefully disconnects a remote peer from the Netron network.
   * This method performs a clean disconnection by:
   * 1. Finding the peer in the active peers map
   * 2. Initiating the disconnect sequence
   * 3. Removing the peer from the active peers registry
   * 4. Emitting a disconnect event to notify other components
   *
   * @param {string} peerId - The unique identifier of the peer to disconnect
   * @returns {void}
   * @throws {Error} If the peer cannot be found or if the disconnect process fails
   * @example
   * netron.disconnect('peer-123');
   */
  async disconnect(peerId: string) {
    const peer = this.peers.get(peerId);
    if (peer) {
      // Delete peer from map BEFORE calling disconnect() so the connection handler's
      // guard check (this.peers.get(peer.id) === peer) fails and doesn't emit a
      // duplicate PEER_DISCONNECT event.
      this.peers.delete(peerId);
      // NET-9: await the async close — fire-and-forget raced the connection
      // teardown against cleanup + the disconnect event below, and dropped any
      // rejection as an unhandled promise.
      await peer.close();
      if (!(peer instanceof HttpRemotePeer)) await this.cleanupPeerServices(peer);
      this.emitSpecial(NETRON_EVENT_PEER_DISCONNECT, getPeerEventName(peerId), { peerId });
    }
  }

  /**
   * Clean up services that were exposed by a disconnected peer via exposeRemoteService().
   * Iterates the services map and unexposes any service whose definition is owned by the peer.
   */
  private async cleanupPeerServices(peer: RemotePeer): Promise<void> {
    const localPeer = this.peer as ILocalPeerInternal;
    const servicesToCleanup: string[] = [];

    for (const [name, stub] of this.services) {
      if (stub.definition?.peerId === peer.id) {
        servicesToCleanup.push(name);
      }
    }

    if (servicesToCleanup.length === 0) return;

    this.logger.info(
      { peerId: peer.id, services: servicesToCleanup },
      'Cleaning up services from disconnected peer'
    );

    for (const name of servicesToCleanup) {
      try {
        await localPeer.unexposeRemoteService(peer, name);
      } catch {
        // Service may already be gone — safe to ignore
      }
    }
  }

  /**
   * Retrieves a list of all service names currently registered in the Netron network.
   * This method provides a snapshot of all available services at the time of invocation.
   * The returned array is a shallow copy to prevent external modifications to the internal service registry.
   *
   * @returns {string[]} An array containing the qualified names of all registered services
   * @example
   * const services = netron.getServiceNames();
   * console.log('Available services:', services);
   */
  getServiceNames() {
    return [...this.services.keys()];
  }

  /**
   * Returns metadata for all exposed services, including name, version, and method names.
   * Public API for service introspection — avoids accessing ServiceStub internals.
   */
  getServiceMetadata(): Array<{ name: string; version?: string; methods: string[] }> {
    const result: Array<{ name: string; version?: string; methods: string[] }> = [];
    for (const [, stub] of this.services) {
      const meta = stub.definition?.meta;
      if (!meta) continue;
      const methods: string[] = meta.methods instanceof Map
        ? Array.from(meta.methods.keys())
        : Object.keys(meta.methods ?? {});
      result.push({ name: meta.name, version: meta.version, methods });
    }
    return result;
  }

  /**
   * Registers a new task with the Netron task manager.
   * This method allows for the addition of custom tasks that can be executed
   * across the network. The task function should be designed to be serializable
   * and should handle its own error cases appropriately.
   *
   * @param {Task} fn - The task function to be registered
   * @returns {string} The unique identifier assigned to the newly registered task
   * @throws {Error} If the task registration fails or if the task function is invalid
   * @example
   * const taskId = netron.addTask(async (data) => {
   *   // Task implementation
   *   return processedData;
   * });
   */
  addTask(fn: Task) {
    return this.taskManager.addTask(fn);
  }

  /**
   * Executes a task on a specified remote peer.
   * This method handles the orchestration of remote task execution, including:
   * - Task serialization and transmission
   * - Result collection and deserialization
   * - Error handling and propagation
   *
   * @param {RemotePeer} peer - The remote peer instance where the task should be executed
   * @param {string} name - The name of the task to execute
   * @param {...any} args - Variable number of arguments to be passed to the task
   * @returns {Promise<any>} A promise that resolves with the task execution result
   * @throws {Error} If the task execution fails or if the peer is unavailable
   * @example
   * const result = await netron.runTask(peer, 'processData', data);
   */
  async runTask(peer: RemotePeer, name: string, ...args: any[]) {
    return await this.taskManager.runTask(name, peer, ...args);
  }

  /**
   * Registers core Netron tasks that handle essential functionality.
   * This includes service discovery, event handling, and stream management.
   *
   * @private
   */
  private registerCoreTasks(): void {
    this.logger.debug('Registering core tasks');

    // Keep the wire identity stable when minification changes function names.
    this.taskManager.addTask(emit as Task, CORE_TASK_EMIT);
    this.taskManager.addTask(expose_service as Task, CORE_TASK_EXPOSE_SERVICE);
    this.taskManager.addTask(subscribe as Task, CORE_TASK_SUBSCRIBE);
    this.taskManager.addTask(unsubscribe as Task, CORE_TASK_UNSUBSCRIBE);
    this.taskManager.addTask(unexpose_service as Task, CORE_TASK_UNEXPOSE_SERVICE);
    this.taskManager.addTask(unref_service as Task, CORE_TASK_UNREF_SERVICE);
    this.taskManager.addTask(authenticate as Task, CORE_TASK_AUTHENTICATE);
    this.taskManager.addTask(query_interface as Task, CORE_TASK_QUERY_INTERFACE);
    this.taskManager.addTask(invalidate_cache as Task, CORE_TASK_INVALIDATE_CACHE);

    this.logger.debug('Core tasks registered successfully');
  }

  /**
   * Helper method to get the appropriate transport for a given address.
   * @private
   * @param {string} address - The address to connect to
   * @returns {ITransport} The transport instance
   * @throws {Error} If no transport is found for the protocol
   */
  private getTransportForAddress(address: string): ITransport {
    // Parse protocol from address
    const protocolMatch = address.match(/^(\w+):\/\//);
    if (!protocolMatch) {
      throw Errors.badRequest(
        `Invalid address format: ${address}. Must include protocol (e.g., ws://, http://, tcp://)`,
        { address }
      );
    }

    const protocol = protocolMatch[1]!; // Protocol is guaranteed to exist if regex matches
    const transport = this.transportRegistry.getByProtocol(protocol);

    if (!transport) {
      throw Errors.notFound('Transport', protocol);
    }

    return transport;
  }

  /**
   * Removes special events associated with a specific ID from the event queue.
   * This method is used to clean up event queues when they are no longer needed
   * or when the associated operation has been completed or cancelled.
   *
   * @param {string} id - The unique identifier of the events to be removed
   * @returns {void}
   * @example
   * netron.deleteSpecialEvents('operation-123');
   */
  deleteSpecialEvents(id: string) {
    this.specialEvents.delete(id);
  }

  /**
   * Emits a special lifecycle event with guaranteed sequential, FIFO processing
   * per id, a 5s per-event timeout, graceful error handling, and a bounded
   * queue (DoS guard). NET-3: the buffering/sequencing logic now lives in
   * {@link SpecialEventBuffer}; this thin wrapper preserves the public API.
   *
   * @param {string} event - The name of the event to emit
   * @param {string} id - The unique identifier for this event sequence
   * @param {any} data - The data payload to be emitted with the event
   * @returns {Promise<void>} resolves when this id's queue has fully drained
   */
  async emitSpecial(event: string, id: string, data: any): Promise<void> {
    return this.specialEvents.emitSpecial(event, id, data);
  }

  /**
   * Creates and initializes a new Netron instance.
   * This factory method provides a convenient way to create and start a Netron
   * instance in a single operation. It handles the complete initialization
   * sequence, including:
   * - Instance creation with provided options
   * - Network initialization
   * - Service registration
   * - Event system setup
   *
   * @param {NetronOptions} [options] - Optional configuration parameters for the Netron instance
   * @returns {Promise<Netron>} A promise that resolves with the initialized Netron instance
   * @throws {Error} If initialization fails or if required resources are unavailable
   */
  /**
   * Creates and starts a new Netron instance.
   * This is a convenience method for standalone usage outside of DI container.
   *
   * @param options - Configuration options
   * @param logger - Logger instance (required for standalone usage)
   * @returns Promise<Netron> - Started Netron instance
   */
  static async create(logger: ILogger, options?: NetronOptions) {
    // Create Netron with provided logger
    const netron = new Netron(logger, options || {});
    await netron.start();
    return netron;
  }
}
