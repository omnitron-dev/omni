import { ErrorCode, TitanError, type ServiceDescriptor as TypedServiceDescriptor } from '@omnitron-dev/netron-protocol';
/**
 * Backend Client - Single Backend Wrapper
 *
 * Provides a unified interface for accessing a single backend,
 * wrapping either HttpClient or WebSocketClient.
 *
 * @module client/backend-client
 */

import type { HttpClient } from './http-client.js';
import type { WebSocketClient } from './ws-client.js';
import type {
  TransportType,
  IBackendClient,
  InvokeOptions,
  TypedServiceProxy,
  BackendConfig,
  BackendAdmission,
} from '../types/multi-backend.js';
import { ConnectionState, type ConnectionMetrics } from '../types/index.js';
import type { AuthenticationClient } from '../auth/client.js';
import type { IMiddlewareManager } from '../middleware/types.js';
import { abortable } from './request-lifecycle.js';
import { EventEmitter } from '@omnitron-dev/eventemitter';

/**
 * Transport-level lifecycle events forwarded from the underlying WebSocketClient
 * so consumers (e.g. the multi-backend client's reconnect→refetch bridge) can
 * subscribe via `BackendClient.on(...)`. HTTP backends emit none of these.
 */
const BACKEND_TRANSPORT_EVENTS = ['connect', 'disconnect', 'reconnect', 'reconnecting', 'reconnect-failed'] as const;

/**
 * Options for creating a BackendClient
 */
export interface BackendClientOptions {
  /**
   * Backend name
   */
  name: string;

  /**
   * Backend configuration
   */
  config: BackendConfig;

  /**
   * Base URL for the API gateway
   */
  baseUrl: string;

  /**
   * Shared authentication client
   */
  auth?: AuthenticationClient;

  /**
   * Shared middleware manager
   */
  middleware?: IMiddlewareManager;

  /**
   * Default timeout from shared options
   */
  defaultTimeout?: number;

  /**
   * Default headers from shared options
   */
  defaultHeaders?: Record<string, string>;
}

/**
 * Backend Client implementation
 *
 * Wraps a single transport client (HTTP or WebSocket) and provides
 * a unified interface for service access and method invocation.
 *
 * @example
 * ```typescript
 * const backendClient = new BackendClient({
 *   name: 'core',
 *   config: { path: '/core', transport: 'http' },
 *   baseUrl: 'https://api.example.com',
 * });
 *
 * await backendClient.connect();
 *
 * const users = backendClient.service<UserService>('users');
 * const user = await users.getById('123');
 * ```
 */
export class BackendClient implements IBackendClient {
  private name: string;
  private config: BackendConfig;
  private baseUrl: string;
  private fullUrl: string;
  private transportType: TransportType;
  private client: HttpClient | WebSocketClient | null = null;
  private auth?: AuthenticationClient;
  private middleware?: IMiddlewareManager;
  private defaultTimeout: number;
  private defaultHeaders: Record<string, string>;
  private connected = false;
  private generation = 0;
  /** Own emitter that re-emits the underlying transport's lifecycle events (NB-8). */
  private readonly events = new EventEmitter();

  constructor(options: BackendClientOptions, private readonly admission?: BackendAdmission) {
    this.name = options.name;
    this.config = options.config;
    this.baseUrl = options.baseUrl.endsWith('/') ? options.baseUrl.slice(0, -1) : options.baseUrl;
    this.fullUrl = `${this.baseUrl}${options.config.path}`;
    this.transportType = options.config.transport || 'http';
    this.auth = options.auth;
    this.middleware = options.middleware;
    this.defaultTimeout = options.config.timeout || options.defaultTimeout || 30000;
    this.defaultHeaders = {
      ...options.defaultHeaders,
      ...options.config.headers,
    };
  }

  private assertCurrent(generation: number): void {
    if (generation !== this.generation) throw new DOMException('Backend disconnected', 'AbortError');
  }

  private async initializeClient(generation: number, signal?: AbortSignal): Promise<HttpClient | WebSocketClient> {
    if (this.client) {
      return this.client;
    }

    // Load only the selected transport. Another first call may have already
    // created this backend's client while the module was loading.
    if (this.transportType === 'websocket') {
      const { WebSocketClient } = await import('./ws-client.js');
      signal?.throwIfAborted();
      this.assertCurrent(generation);
      if (this.client) return this.client;
      const authTransport = this.auth?.getTransport();
      this.client = new WebSocketClient({
        url: this.fullUrl,
        protocols: this.config.websocket?.protocols,
        timeout: this.defaultTimeout,
        reconnect: this.config.websocket?.reconnect,
        reconnectInterval: this.config.websocket?.reconnectInterval,
        maxReconnectAttempts: this.config.websocket?.maxReconnectAttempts,
        auth: this.auth,
        ...(authTransport ? { authTransport } : {}),
        middleware: this.middleware,
      });
      // NB-8: bridge the WS transport's reconnect/disconnect lifecycle so
      // consumers can subscribe via BackendClient.on(...).
      this.forwardTransportEvents(this.client);
    } else {
      const { HttpClient } = await import('./http-client.js');
      signal?.throwIfAborted();
      this.assertCurrent(generation);
      if (this.client) return this.client;
      this.client = new HttpClient({
        url: this.fullUrl,
        timeout: this.defaultTimeout,
        headers: this.defaultHeaders,
        redirect: this.config.http?.redirect,
        retry: this.config.http?.retry,
        maxRetries: this.config.http?.maxRetries,
        auth: this.auth,
        middleware: this.middleware,
      }, this.admission);
    }

    return this.client;
  }

  /**
   * Connect to the backend
   */
  async connect(): Promise<void> {
    const generation = this.generation;
    const client = await this.initializeClient(generation);
    this.assertCurrent(generation);
    await client.connect();
    this.assertCurrent(generation);
    this.connected = true;
  }

  /**
   * Subscribe to a transport-level event (`reconnect` / `disconnect` / `connect`
   * / `reconnecting` / `reconnect-failed`). Returns an unsubscribe function.
   *
   * NB-8: previously BackendClient exposed no event surface, so the multi-backend
   * client's `wireTransportEvents` found nothing to attach (`typeof on !==
   * 'function'`) and React's refetchOnReconnect never fired. HTTP backends emit
   * none of these (no reconnect to forward), so the handler simply never runs.
   */
  on(event: string, handler: (...args: any[]) => void): () => void {
    this.events.on(event, handler);
    return () => {
      this.events.off(event, handler);
    };
  }

  /**
   * Re-emit the underlying WebSocket transport's lifecycle events on this
   * client's own emitter so `on(...)` subscribers receive them.
   */
  private forwardTransportEvents(client: WebSocketClient): void {
    // Defensive: only wire forwarding when the underlying transport client is an
    // event emitter. Some transport variants (and test doubles) don't expose
    // `on(...)`; a missing emitter must degrade gracefully, not crash connect().
    if (typeof (client as { on?: unknown }).on !== 'function') return;
    for (const event of BACKEND_TRANSPORT_EVENTS) {
      client.on(event, (...args: any[]) => this.events.emit(event, ...args));
    }
  }

  /**
   * Disconnect from the backend
   */
  disconnect(): Promise<void> {
    return this.stop(false);
  }

  private async stop(destroy: boolean): Promise<void> {
    // Invalidate pending imports even when there is no client yet. Publish
    // all state before yielding so a new connect owns its own lifetime.
    this.generation++;
    this.connected = false;
    const client = this.client;
    if (destroy) this.client = null;
    if (client) await client.disconnect();
  }

  /**
   * Get a typed service proxy for this backend
   *
   * @param serviceName - Name of the service
   * @returns Typed service proxy for method invocation
   */
  service<S>(service: string | TypedServiceDescriptor<S>): TypedServiceProxy<S> {
    const serviceName = typeof service === 'string' ? service : service.qualifiedName;
    return new Proxy({} as TypedServiceProxy<S>, {
      get: (_target, prop: string | symbol) => {
        if (typeof prop === 'symbol') {
          return undefined;
        }

        // Return an async function for method calls
        return async (...args: any[]) => await this.invoke(serviceName, prop, args);
      },
    });
  }

  /**
   * Invoke a service method on this backend
   *
   * @param service - Service name
   * @param method - Method name
   * @param args - Method arguments
   * @param options - Invoke options
   * @returns Promise resolving to method result
   */
  async invoke<R = any>(service: string, method: string, args: any[] = [], options?: InvokeOptions): Promise<R> {
    options?.signal?.throwIfAborted();
    // All named routes, including proxies obtained before a drain, enter here.
    // Count admission before the first await, even on the lazy transport path.
    const admission = this.admission;
    if (admission?.draining) {
      throw new TitanError({
        code: ErrorCode.SERVICE_UNAVAILABLE,
        message: 'Backend is draining',
        details: { draining: true },
      });
    }
    if (admission) admission.inFlight++;
    try {
      const generation = this.generation;
      const client = await abortable(() => this.initializeClient(generation, options?.signal), options?.signal);
      options?.signal?.throwIfAborted();
      this.assertCurrent(generation);
      return await client.invoke(service, method, args, options);
    } finally {
      if (admission) admission.inFlight--;
    }
  }

  /**
   * Get metrics for this backend
   */
  getMetrics(): ConnectionMetrics {
    if (!this.client) {
      // Return default metrics if not connected
      return {
        id: `${this.name}-not-connected`,
        url: this.fullUrl,
        state: ConnectionState.DISCONNECTED,
        transport: this.transportType,
        requestsSent: 0,
        responsesReceived: 0,
        errors: 0,
      };
    }

    const metrics = this.client.getMetrics();
    return {
      ...metrics,
      id: this.name,
    };
  }

  /**
   * Check if this backend is connected
   */
  isConnected(): boolean {
    if (!this.client) {
      return false;
    }

    if ('isConnected' in this.client && typeof this.client.isConnected === 'function') {
      return this.client.isConnected();
    }

    return this.connected;
  }

  /**
   * Get the path prefix for this backend
   */
  getPath(): string {
    return this.config.path;
  }

  /**
   * Get the transport type for this backend
   */
  getTransportType(): TransportType {
    return this.transportType;
  }

  /**
   * Get the backend name
   */
  getName(): string {
    return this.name;
  }

  /**
   * Get the full URL for this backend
   */
  getFullUrl(): string {
    return this.fullUrl;
  }

  /**
   * Get the underlying transport client
   */
  getClient(): HttpClient | WebSocketClient | null {
    return this.client;
  }

  /**
   * Destroy the backend client and release resources
   */
  destroy(): Promise<void> {
    return this.stop(true);
  }
}
