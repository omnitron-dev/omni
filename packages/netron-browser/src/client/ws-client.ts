/**
 * WebSocket Transport Client for Netron Browser
 *
 * Provides WebSocket-based RPC communication with the Netron server
 */

import { EventEmitter } from '@omnitron-dev/eventemitter';
import type { ConnectionMetrics, ConnectionState, InvocationOptions } from '../types/index.js';
import type { AuthenticationClient } from '../auth/client.js';
import { calculateBackoff, httpToWsUrl } from '../utils/index.js';
import { abortable, captureSession, InvocationGroup } from './request-lifecycle.js';
import { ConnectionError, TimeoutError } from '../errors/index.js';
import {
  MiddlewarePipeline,
  MiddlewareStage,
  type ClientMiddlewareContext,
  type IMiddlewareManager,
  type MiddlewareFunction,
  type MiddlewareConfig,
} from '../middleware/index.js';
import { Packet, encodePacket, decodePacket, TYPE_CALL, TYPE_TASK } from '../packet/index.js';

/**
 * WebSocket client options
 */
export interface WebSocketClientOptions {
  /**
   * WebSocket URL
   */
  url: string;

  /**
   * WebSocket protocols
   */
  protocols?: string | string[];

  /**
   * Request timeout in milliseconds
   * @default 30000
   */
  timeout?: number;

  /**
   * Enable automatic reconnection
   * @default true
   */
  reconnect?: boolean;

  /**
   * Reconnection interval in milliseconds
   * @default 1000
   */
  reconnectInterval?: number;

  /**
   * Maximum reconnection attempts
   * @default Infinity
   */
  maxReconnectAttempts?: number;

  /**
   * Authentication client for automatic token attachment
   */
  auth?: AuthenticationClient;

  /**
   * Client-side token-transport strategy used to decorate the WS
   * upgrade URL. Bearer mode appends `?token=` (browsers can't set
   * custom headers on upgrade); cookie mode is a no-op (browser
   * carries the cookie automatically on same-origin upgrade). When
   * omitted, the WS URL is used verbatim — matches pre-T#176 behaviour
   * for callers that built the URL themselves.
   */
  authTransport?: import('../auth/client-token-transport.js').IClientTokenTransport;

  /**
   * Middleware pipeline (optional, will create default if not provided)
   */
  middleware?: IMiddlewareManager;

  /**
   * Pre-populated `serviceName -> definitionId` map.
   *
   * Use this when the caller already knows the server's defIds for the
   * services it intends to invoke — for example, ahead-of-time deployments
   * with a fixed service catalog or tests that mint defIds via a shared
   * fixture. Entries here always take precedence over discovery, even
   * when `enableServiceDiscovery` is on.
   */
  serviceDefinitions?: Map<string, string>;

  /**
   * Enable transparent service discovery via the server's `query_interface`
   * core-task.
   *
   * Off by default. When off, `invoke('foo@1.0.0', ...)` sends the bare
   * qualified service name as the wire defId; this only works against
   * peers that match by qualified name. With auto-discovery off,
   * applications either provide an explicit `serviceDefinitions` map or
   * call {@link WebSocketClient.discoverServices} ahead of time.
   * A possible stale definition invalidates its cache entry. Only calls
   * marked `idempotent: true` may rediscover and retry in the same invocation.
   *
   * Why opt-in: probing the catalog of an arbitrary remote endpoint is a
   * deliberate trust decision. Browser clients in particular often want
   * to talk only to a curated set of known services and never query for
   * others — leaving this off makes that the default.
   *
   * @default false
   */
  enableServiceDiscovery?: boolean;
}

/**
 * Task handler function for incoming server-initiated calls/tasks.
 * Receives the arguments sent by the server and optionally returns a result.
 */
export type TaskHandler = (...args: any[]) => any | Promise<any>;

/**
 * Pending request
 */
interface PendingRequest {
  resolve: (value: any) => void;
  reject: (error: unknown) => void;
  timeout?: ReturnType<typeof setTimeout>;
}

/**
 * WebSocket Transport Client implementation
 */
/**
 * How long a connection must stay open before it counts as one.
 *
 * Anything shorter is the shape a proxy makes in front of a backend that
 * is not answering: the upgrade succeeds, the socket closes immediately.
 * Treating that as a success reset the backoff every cycle.
 *
 * Five seconds is comfortably longer than that failure (milliseconds) and
 * comfortably shorter than a real session, so a genuine drop still starts
 * its next backoff from the beginning.
 */
const STABLE_CONNECTION_MS = 5_000;

/**
 * RFC 6455 «Service Restart». The server sends it when it is going down on
 * purpose and coming back — a deployment, a supervised restart — as opposed
 * to 1001 «Going Away», which a BROWSER also sends when the page navigates.
 */
const CLOSE_SERVICE_RESTART = 1012;

/**
 * How long to wait after a 1012 before the first retry, as a jittered window
 * `[floor, ceiling]`.
 *
 * The ordinary backoff must not apply here, and the numbers say why. It is a
 * full-jitter draw from `[1000, min(1000·2^(attempt−1), 30000)]`, and a
 * restart that takes minutes — six apps came back in 3 min 20 s on this
 * platform's own stand — walks the client to the sixth attempt, where the
 * draw reaches thirty seconds. The socket then stays shut for up to half a
 * minute AFTER the server is answering. The user sees a dead chat long past
 * the outage.
 *
 * A JITTERED window, not a fixed delay: every client of a restarted server
 * was disconnected within the same millisecond, and a fixed retry would
 * bring all of them back in the same one — onto an application that has just
 * finished starting. Two seconds of spread is cheap for the client and the
 * difference between a queue and a spike for the server.
 *
 * ONE attempt, then the ordinary backoff resumes: a server that says
 * «restarting» and does not come back must not be hammered, and nothing here
 * can tell the two apart except by trying once.
 */
const RESTART_RETRY_MS: readonly [number, number] = [1_000, 3_000];

export class WebSocketClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private readonly calls = new InvocationGroup();
  private wsUrl: string;
  private protocols?: string | string[];
  private timeout: number;
  private reconnectEnabled: boolean;
  private reconnectInterval: number;
  private maxReconnectAttempts: number;
  private reconnectAttempts = 0;
  private reconnectTimeout?: number;
  /**
   * What the LAST close said. Rewritten by every close event, so it always
   * describes the disconnection the pending retry is answering — never an
   * older one.
   */
  private restartAnnounced = false;
  private isManualDisconnect = false;
  private auth?: AuthenticationClient;
  private authTransport?: import('../auth/client-token-transport.js').IClientTokenTransport;
  private middleware: IMiddlewareManager;
  private serviceDefinitions?: Map<string, string>;
  private enableServiceDiscovery: boolean;
  /**
   * Cache of `serviceName -> definitionId` populated from the server's
   * `query_interface` core-task. Cleared on every (re)connect since defIds
   * are rebuilt on the server side.
   */
  private discoveredDefinitions = new Map<string, string>();
  /**
   * Prefetches and automatic lookups share one in-flight `query_interface`
   * per service on this connection, until the discovery cache is cleared.
   */
  private pendingDiscoveries = new Map<string, Promise<string>>();
  private state: ConnectionState = 'disconnected' as ConnectionState;
  private pendingRequests = new Map<string, PendingRequest>();
  private connectedAt?: number;
  private disconnectedAt?: number;
  private taskHandlers = new Map<string, TaskHandler>();
  private handshakeComplete = false;

  /**
   * Settles the promise of a `connect()` that is waiting for the Netron
   * handshake. Set for the window between "socket opened" and "server knows
   * who we are"; `handleMessage` calls it when the handshake lands.
   */
  private connectSettle?: (error?: Error) => void;

  /**
   * The in-flight `connect()`, so a second caller awaits the first rather
   * than returning into the same window it is there to close.
   */
  private connecting?: Promise<void>;
  /** Server's Netron instance ID, received during handshake */
  public serverId: string | null = null;
  private clientId: string;
  private metrics = {
    requestsSent: 0,
    responsesReceived: 0,
    errors: 0,
    latencies: [] as number[],
  };

  constructor(options: WebSocketClientOptions) {
    super();

    // Convert HTTP URL to WebSocket URL if needed
    this.wsUrl = options.url.startsWith('http') ? httpToWsUrl(options.url) : options.url;

    this.protocols = options.protocols;
    this.timeout = options.timeout ?? 30000;
    this.reconnectEnabled = options.reconnect ?? true;
    this.reconnectInterval = options.reconnectInterval ?? 1000;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? Infinity;
    this.auth = options.auth;
    this.authTransport = options.authTransport;
    this.middleware = options.middleware || new MiddlewarePipeline();
    this.serviceDefinitions = options.serviceDefinitions;
    this.enableServiceDiscovery = options.enableServiceDiscovery === true;
    this.clientId = crypto.randomUUID?.() || `browser-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  /**
   * Connect to WebSocket server
   */
  async connect(): Promise<void> {
    // Guard against concurrent connect calls (e.g. visibility + online + auto-reconnect racing).
    // Returning bare `undefined` here made the second caller believe the
    // connection was ready while the first was still mid-handshake — the same
    // window this method now exists to close. Await the one in flight.
    if (this.ws && (this.connecting || this.handshakeComplete) && this.ws.readyState <= 1) {
      if (this.connecting) await this.connecting;
      return;
    }

    // Cancel any pending reconnect timer — this connect() supersedes it
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = undefined;
    }

    // A CLOSING socket can be superseded before its close event arrives.
    if (this.ws) this.rejectConnectionWork();
    const connecting = new Promise<void>((resolve, reject) => {
      try {
        this.isManualDisconnect = false;
        this.handshakeComplete = false;
        this.connectedAt = undefined;
        this.serverId = null;
        // defIds are minted per-server-process. Always start a fresh
        // discovery cache for each (re)connection so a server restart
        // can't leave stale ids in the map.
        this.discoveredDefinitions.clear();
        this.pendingDiscoveries.clear();
        this.state = 'connecting' as ConnectionState;

        // Generate a fresh client ID for each connection attempt.
        // This prevents a race condition where a reconnecting peer reuses the
        // same ID: the server's new peer entry gets overwritten by the old
        // connection's delayed disconnect handler, silently dropping all
        // room subscriptions and breaking event delivery.
        this.clientId = crypto.randomUUID?.() || `browser-${Date.now()}-${Math.random().toString(36).slice(2)}`;

        // Create WebSocket connection (detect environment)
        const WebSocketImpl =
          typeof WebSocket !== 'undefined'
            ? WebSocket
            : typeof globalThis !== 'undefined' && (globalThis as any).WebSocket
              ? (globalThis as any).WebSocket
              : null;

        if (!WebSocketImpl) {
          throw new Error('WebSocket is not available in this environment');
        }

        // T#176 — let the configured client-token-transport decorate
        // the upgrade URL. Bearer mode appends `?token=` because
        // browsers can't set custom headers on a WebSocket handshake.
        // Cookie mode is a no-op (the cookie jar carries the JWT on
        // same-origin upgrade automatically). Token is read from the
        // AuthenticationClient at upgrade time so reconnects pick up
        // the latest token automatically.
        let effectiveUrl = this.wsUrl;
        if (this.authTransport) {
          const token = this.auth?.getToken?.() ?? null;
          effectiveUrl = this.authTransport.prepareWebSocketUrl(this.wsUrl, token);
        }
        this.ws = new WebSocketImpl(effectiveUrl, this.protocols);
        this.ws!.binaryType = 'arraybuffer';

        const ws = this.ws!; // Capture ws in local variable to avoid null checks

        let isResolved = false;
        const settle = (error?: Error) => {
          if (isResolved) return;
          isResolved = true;
          clearTimeout(handshakeTimer);
          if (this.connectSettle === settle) this.connectSettle = undefined;
          if (error) reject(error);
          else resolve();
        };
        // Bounded, because a server that never sends its id frame would
        // otherwise leave this promise pending for the life of the tab.
        // Created before `settle` is published: nothing can call it until
        // `connectSettle` is set below, so the timer always exists by then.
        const handshakeTimer = setTimeout(() => {
          settle(new ConnectionError(`Netron handshake did not complete within ${this.timeout}ms`));
          if (this.ws === ws) ws.close();
        }, this.timeout);
        this.connectSettle = settle;

        // Handle connection open
        ws.addEventListener('open', () => {
          if (this.ws !== ws) return;
          this.connectedAt = Date.now();
          // The attempt counter is NOT reset here. A socket that opens is
          // not yet a connection that works: a gateway in front of a dead
          // backend completes the upgrade and drops the socket at once, and
          // resetting on `open` turned every such cycle back into "attempt
          // 1, delay 1000ms". Measured in the portal while messaging was
          // restarting: 328 opens and 328 reconnects, alternating, every one
          // reported as attempt 1 — a browser tab hammering a down service
          // once a second for as long as it stayed down, with a comment two
          // files up promising "1s → 2s → 4s → 8s → 16s → 30s cap".
          //
          // The reset now happens on CLOSE, and only for a session that
          // lasted (see STABLE_CONNECTION_MS). `getReconnectAttempts()`
          // still answers 0 while connected, which is its documented
          // contract.
          // NOT resolved here. The comment above says it for the reconnect
          // counter — "a socket that opens is not yet a connection that
          // works" — and it is just as true of this promise. Netron's
          // handshake is a SEPARATE exchange after the upgrade: the server
          // sends `{type:'id'}` and only once we answer `{type:'client-id'}`
          // does it know which peer this socket belongs to. A request sent in
          // that window reaches a server with nowhere to send the reply, and
          // the caller waits out its full timeout for an answer that is not
          // coming.
          //
          // It was reachable by doing the obvious thing: `await connect()`
          // then `invoke(...)`. The only integration suite that passed was
          // the one whose author had written
          // `await new Promise((r) => setTimeout(r, 100))` after connect,
          // commented "wait for the connection to stabilize" — a sleep
          // standing in for the event that actually says so. Five suites did
          // the obvious thing instead and timed out.
        });

        // Handle incoming messages
        ws.addEventListener('message', (event: MessageEvent) => {
          if (this.ws !== ws) return;
          if (isResolved && !this.handshakeComplete) return;
          const ready = this.handshakeComplete;
          this.handleMessage(event.data);
          if (!ready && this.handshakeComplete && this.ws === ws) {
            this.state = 'connected' as ConnectionState;
            this.emit('connect');
          }
        });

        // Handle errors
        ws.addEventListener('error', (_event) => {
          if (this.ws !== ws) return;
          const error = new ConnectionError('WebSocket error');
          this.state = 'failed' as ConnectionState;
          settle(error);
          this.emit('error', error);
        });

        // Handle close
        ws.addEventListener('close', (event: CloseEvent) => {
          if (this.ws !== ws) return;
          this.ws = null;
          this.disconnectedAt = Date.now();
          this.rejectConnectionWork();

          // The server said it is restarting. That is the one close code
          // that carries information about what happens NEXT — every other
          // one describes what just happened — and it is what makes a short
          // retry safe: this endpoint is coming back, so waiting out an
          // exponential delay only keeps the socket shut after it returns.
          //
          // Read here rather than in `attemptReconnect`, because this is the
          // only place the code exists; `CloseEvent` does not survive the
          // call.
          this.restartAnnounced = event.code === CLOSE_SERVICE_RESTART;

          // A session that lasted is evidence the far side works, so the
          // next failure starts the backoff from the beginning. One that
          // died immediately is evidence of nothing and leaves the counter
          // where it was, so the delay keeps growing.
          if (this.connectedAt !== undefined && Date.now() - this.connectedAt >= STABLE_CONNECTION_MS) {
            this.reconnectAttempts = 0;
          }

          // Attempt reconnection if enabled and not manually disconnected
          if (this.reconnectEnabled && !this.isManualDisconnect) {
            // Set state to reconnecting BEFORE emitting disconnect
            // so listeners know reconnection will follow
            this.state = 'reconnecting' as ConnectionState;
            this.emit('disconnect', event.reason);
            if (!this.ws && !this.isManualDisconnect) this.attemptReconnect();
          } else {
            this.state = 'disconnected' as ConnectionState;
            this.emit('disconnect', event.reason);
          }
        });
      } catch (error) {
        this.state = 'failed' as ConnectionState;
        reject(error instanceof Error ? error : new ConnectionError(String(error)));
      }
    });

    this.connecting = connecting;
    try {
      await connecting;
    } finally {
      if (this.connecting === connecting) this.connecting = undefined;
    }
  }

  private rejectConnectionWork(): void {
    this.calls.cancel(new ConnectionError('Connection closed'));
    this.connectSettle?.(new ConnectionError('Connection closed before the Netron handshake completed'));
    for (const pending of this.pendingRequests.values()) {
      pending.reject(new ConnectionError('Connection closed'));
      clearTimeout(pending.timeout);
    }
    this.pendingRequests.clear();
  }

  /**
   * Handle incoming message
   */
  private handleMessage(data: ArrayBuffer | string): void {
    try {
      // Handle Netron handshake protocol
      // Server sends { type: 'id', id } as the first frame. It may arrive as
      // a text frame (string) OR a binary frame (ArrayBuffer) depending on
      // how the server serializes it (Buffer.from(JSON.stringify(...)) → binary).
      if (!this.handshakeComplete) {
        let text: string | null = null;
        if (typeof data === 'string') {
          text = data;
        } else if (data instanceof ArrayBuffer && data.byteLength < 512) {
          // Small binary frame during handshake — likely JSON, not MessagePack
          text = new TextDecoder().decode(data);
        }

        if (text) {
          try {
            const msg = JSON.parse(text) as { type: string; id: string };
            if (msg.type === 'id') {
              // Server sent its ID — respond with client ID
              this.serverId = msg.id;
              this.ws?.send(JSON.stringify({ type: 'client-id', id: this.clientId }));
              this.handshakeComplete = true;
              // THIS is when the connection can carry a request, so this is
              // when `connect()` resolves.
              this.connectSettle?.();
              return;
            }
          } catch {
            // Not JSON — fall through to packet decoding
          }
        }
      }

      // Decode MessagePack packet
      const socket = this.ws;
      if (!socket || !this.handshakeComplete) return;
      const packet = decodePacket(data instanceof ArrayBuffer ? data : new TextEncoder().encode(data));

      this.emit('packet', packet);
      if (this.ws !== socket) return;

      const isRequest = packet.getImpulse() === 1;
      const isResponse = packet.getImpulse() === 0;
      const isError = packet.getError() === 1;

      // Handle response packets (to our outgoing requests)
      if (isResponse || (isError && !isRequest)) {
        const pending = this.pendingRequests.get(String(packet.id));
        if (pending) {
          clearTimeout(pending.timeout);
          this.pendingRequests.delete(String(packet.id));
          this.metrics.responsesReceived++;

          if (isError) {
            this.metrics.errors++;
            pending.reject(packet.data);
          } else {
            pending.resolve(packet.data);
          }
        }
        return;
      }

      // Handle incoming server-initiated calls/tasks (impulse=1)
      if (isRequest) {
        const packetType = packet.getType();
        if (packetType === TYPE_TASK || packetType === TYPE_CALL) {
          void this.handleIncomingTask(packet, socket);
        }
      }
    } catch (error) {
      this.emit('error', error);
    }
  }

  /**
   * Handle an incoming task/call from the server.
   * Extracts the task name and arguments, invokes the registered handler,
   * and sends back a response packet.
   */
  private async handleIncomingTask(packet: Packet, socket: WebSocket): Promise<void> {
    const data = Array.isArray(packet.data) ? packet.data : [packet.data];
    const [taskName, ...args] = data;

    const handler = this.taskHandlers.get(taskName);

    if (handler) {
      try {
        const result = await handler(...args);
        if (this.ws === socket) this.sendResponse(packet.id, result ?? null, false);
      } catch (error: any) {
        if (this.ws === socket) this.sendResponse(packet.id, { message: error?.message ?? 'Task handler error' }, true);
      }
    } else {
      // Emit for generic handling; send empty ack so server doesn't hang
      this.emit('task', taskName, ...args);
      if (this.ws === socket) this.sendResponse(packet.id, null, false);
    }
  }

  /**
   * Send a response packet for an incoming request
   */
  private sendResponse(packetId: number, data: any, isError: boolean): void {
    try {
      const response = new Packet(packetId);
      response.setImpulse(0);
      response.setType(TYPE_CALL);
      if (isError) response.setError(1);
      response.data = data;
      this.sendPacket(response);
    } catch {
      // Best-effort: if WS disconnected, silently skip
    }
  }

  /**
   * Invoke a service method
   */
  async invoke(service: string, method: string, args: any[], options?: InvocationOptions): Promise<any> {
    options?.signal?.throwIfAborted();
    if (!this.isConnected()) throw new ConnectionError('WebSocket is not connected');
    const ctx: ClientMiddlewareContext = {
      service, method, args,
      request: {
        headers: {},
        timeout: options?.timeout ?? options?.hints?.timeout ?? this.timeout,
        metadata: options?.context,
      },
      timing: { start: performance.now(), middlewareTimes: new Map() },
      metadata: new Map(), transport: 'websocket',
    };
    const sessionCurrent = captureSession(ctx, this.auth, this.middleware);
    const idempotent = options?.idempotent === true;
    const scope = this.calls.begin(ctx.request?.timeout ?? this.timeout,
      limit => new TimeoutError(`Request timeout after ${limit}ms`), options?.signal);
    let prepared = false;
    try {
      await abortable(() => this.middleware.execute(ctx, MiddlewareStage.PRE_REQUEST), scope.signal);
      scope.check(ctx.request?.timeout);
      if (ctx.skipRemaining) return ctx.response?.data;
      prepared = true;
      // Discovery is shared by concurrent callers. A cancelled caller stops
      // waiting but cannot cancel another caller's lookup or send its own call.
      let defId = await abortable(() => this.resolveDefinitionId(service), scope.signal);
      const sendCall = (id: string) => {
        scope.check();
        if (!sessionCurrent()) throw new DOMException('Session changed', 'AbortError');
        const packet = new Packet(Packet.nextId());
        packet.setType(TYPE_CALL);
        packet.setImpulse(1);
        packet.data = [id, method, ...args];
        return this.sendInvocation(packet, scope.signal);
      };
      let data: unknown;
      try {
        data = await sendCall(defId);
      } catch (error) {
        scope.signal.throwIfAborted();
        const staleDefinition = this.enableServiceDiscovery &&
          this.discoveredDefinitions.get(service) === defId &&
          isLikelyDefinitionNotFoundError(error) && !this.serviceDefinitions?.has(service);
        if (!staleDefinition) throw error;
        this.discoveredDefinitions.delete(service);
        // The failure can also come from application code after a side effect.
        if (!idempotent) throw error;
        defId = await abortable(() => this.resolveDefinitionId(service), scope.signal);
        data = await sendCall(defId);
      }
      ctx.response = { data, headers: {}, metadata: {} };
      await abortable(() => this.middleware.execute(ctx, MiddlewareStage.POST_RESPONSE), scope.signal);
      return ctx.response.data;
    } catch (error) {
      scope.signal.throwIfAborted();
      if (!prepared) throw error;
      ctx.error = error as Error;
      try { await abortable(() => this.middleware.execute(ctx, MiddlewareStage.ERROR), scope.signal); } catch { /* preserve call error */ }
      scope.signal.throwIfAborted();
      throw error;
    } finally {
      scope.dispose();
    }
  }

  /** Register before sending; every terminal path releases this invocation's ownership. */
  private sendInvocation(packet: Packet, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const id = String(packet.id);
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
        this.pendingRequests.delete(id);
      };
      const onAbort = () => { cleanup(); this.metrics.errors++; reject(signal.reason); };
      this.pendingRequests.set(id, {
        resolve: value => { cleanup(); resolve(value); },
        reject: error => { cleanup(); reject(error); },
      });
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        this.sendPacket(packet);
        this.metrics.requestsSent++;
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  /**
   * Send a packet through WebSocket
   */
  private sendPacket(packet: Packet): void {
    if (!this.ws || this.ws.readyState !== 1) {
      // OPEN state
      throw new ConnectionError('WebSocket is not connected');
    }

    // Encode packet to MessagePack binary format
    const encoded = encodePacket(packet);
    // SmartBuffer allocates a plain ArrayBuffer, but since TS 5.7 `Uint8Array`
    // is generic over `ArrayBufferLike`, which includes `SharedArrayBuffer` —
    // a backing store `WebSocket.send()` refuses. Narrow rather than copy: this
    // is the hot send path.
    this.ws.send(encoded as Uint8Array<ArrayBuffer>);
  }

  /**
   * Invoke a Netron core-task on the connected server.
   *
   * Core-tasks are out-of-band RPCs that operate on the server's Netron
   * instance itself (service catalog, authentication, cache invalidation,
   * pub/sub subscription, etc.) — they don't target any user-defined
   * service. The server dispatches by task name through its
   * {@link import('@omnitron-dev/titan/netron').TaskManager TaskManager}.
   *
   * Used internally for transparent service discovery, but exposed because
   * the same primitive is genuinely useful for client code (`authenticate`,
   * `invalidate_cache`, `subscribe`).
   *
   * @param name - Registered task name on the server.
   * @param args - Positional arguments forwarded to the task handler.
   * @returns The decoded task result.
   */
  async runTask<T = unknown>(name: string, ...args: any[]): Promise<T> {
    if (!this.isConnected()) {
      throw new ConnectionError('WebSocket is not connected');
    }
    const packetId = Packet.nextId();
    const packet = new Packet(packetId);
    packet.setType(TYPE_TASK);
    packet.setImpulse(1); // request
    packet.data = [name, ...args];

    return new Promise<T>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.pendingRequests.delete(String(packetId));
        reject(new TimeoutError(`runTask('${name}') timed out after ${this.timeout}ms`));
      }, this.timeout);

      this.pendingRequests.set(String(packetId), {
        resolve: resolve as (v: any) => void,
        reject,
        timeout: timeoutId,
      });

      try {
        this.sendPacket(packet);
        this.metrics.requestsSent++;
      } catch (err) {
        clearTimeout(timeoutId);
        this.pendingRequests.delete(String(packetId));
        reject(err as Error);
      }
    });
  }

  /**
   * Look up the wire-level definition id for a service.
   *
   * Resolution order (the first hit wins):
   *   1. Caller-supplied `serviceDefinitions` map — always authoritative.
   *   2. Local discovery cache populated from previous lookups.
   *   3. The server's `query_interface` core-task, *only* when
   *      `enableServiceDiscovery` is on. Concurrent lookups for the same
   *      service share one in-flight promise so the round-trip happens
   *      once per (service, connection) pair.
   *
   * When discovery is off and the service is not in the explicit map, we
   * fall back to passing the bare qualified name as the defId — that is
   * the no-discovery path and matches peers that route by service name.
   */
  private resolveDefinitionId(service: string): Promise<string> {
    const explicit = this.serviceDefinitions?.get(service);
    if (explicit) return Promise.resolve(explicit);

    const cached = this.discoveredDefinitions.get(service);
    if (cached) return Promise.resolve(cached);

    if (!this.enableServiceDiscovery) return Promise.resolve(service);

    return this.lookupDefinition(service);
  }

  private lookupDefinition(service: string): Promise<string> {
    const inFlight = this.pendingDiscoveries.get(service);
    if (inFlight) return inFlight;

    const promise = this.runTask<{ id?: string } | null>('query_interface', service)
      .then((def) => {
        // A reconnect or an explicit clear retires both the cached IDs and
        // the lookups that could repopulate them. Never dispatch via a retired ID.
        if (this.pendingDiscoveries.get(service) !== promise) {
          throw new ConnectionError(`Discovery for '${service}' was invalidated`);
        }
        if (!def || typeof def.id !== 'string') {
          throw new ConnectionError(
            `query_interface('${service}') returned an unexpected payload — server did not yield a definition id.`
          );
        }
        this.discoveredDefinitions.set(service, def.id);
        return def.id;
      })
      .finally(() => {
        if (this.pendingDiscoveries.get(service) === promise) this.pendingDiscoveries.delete(service);
      });

    this.pendingDiscoveries.set(service, promise);
    return promise;
  }

  /**
   * Eagerly resolve and cache one or more services via `query_interface`.
   *
   * Useful when discovery is enabled but the caller wants the round-trip
   * to happen up front (e.g. during app boot) rather than lazily on the
   * first `invoke()`. Also usable when `enableServiceDiscovery` is off —
   * in that case this is the explicit way to populate the discovery
   * cache without making auto-probing the default.
   *
   * @returns A map of every service that was resolved.
   */
  async discoverServices(serviceNames: string[]): Promise<Map<string, string>> {
    const resolved = new Map<string, string>();
    await Promise.all(
      [...new Set(serviceNames)].map(async (name) => {
        if (this.serviceDefinitions?.has(name)) {
          resolved.set(name, this.serviceDefinitions.get(name)!);
          return;
        }
        const cached = this.discoveredDefinitions.get(name);
        if (cached) {
          resolved.set(name, cached);
          return;
        }
        resolved.set(name, await this.lookupDefinition(name));
      })
    );
    return resolved;
  }

  /**
   * Drop every cached `serviceName -> defId` entry so the next `invoke()`
   * for each service re-issues a `query_interface` round-trip.
   * Pending lookups reject a late success with ConnectionError. Calls
   * already dispatched to a service are unaffected.
   *
   * Useful when the server has been restarted out-of-band, or when the
   * application knows that exposed services have changed shape (and the
   * old defIds therefore no longer point at the same code).
   */
  clearDiscoveryCache(): void {
    this.discoveredDefinitions.clear();
    this.pendingDiscoveries.clear();
  }

  /**
   * Register a handler for incoming server-initiated tasks.
   * When the server calls `peer.runTask(name, ...args)`, the handler is invoked
   * with the arguments. The handler's return value (or void) is sent back as the response.
   *
   * @param name - Task name to handle
   * @param handler - Function to execute when the task is received
   */
  onTask(name: string, handler: TaskHandler): this {
    this.taskHandlers.set(name, handler);
    return this;
  }

  /**
   * Remove a registered task handler.
   *
   * @param name - Task name to unregister
   */
  offTask(name: string): this {
    this.taskHandlers.delete(name);
    return this;
  }

  /**
   * Disconnect from WebSocket server
   */
  async disconnect(): Promise<void> {
    this.isManualDisconnect = true;

    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = undefined;
    }

    // Retire the socket before close(), which can invoke handlers immediately
    // or after another connect has installed a replacement.
    const ws = this.ws;
    this.ws = null;
    this.state = 'disconnected' as ConnectionState;
    this.disconnectedAt = Date.now();
    if (ws) {
      this.rejectConnectionWork();
      if (ws.readyState === 0 || ws.readyState === 1) ws.close(1000, 'Manual disconnect');
      this.emit('disconnect', 'Manual disconnect');
    }
  }

  /**
   * Check if connected
   */
  isConnected(): boolean {
    return this.handshakeComplete && this.ws !== null && this.ws.readyState === 1; // OPEN state
  }

  /**
   * Get connection state
   */
  getState(): ConnectionState {
    return this.state;
  }

  /**
   * Attempt to reconnect to the server
   */
  private attemptReconnect(): void {
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.state = 'failed' as ConnectionState;
      this.emit('reconnect-failed');
      return;
    }

    this.state = 'reconnecting' as ConnectionState;
    this.reconnectAttempts++;

    // A restart the server announced gets a short, jittered retry; anything
    // else gets the ordinary backoff.
    //
    // «ONE retry» is not enforced here and does not need to be: the flag is
    // rewritten by EVERY close, and the retry that finds the server still
    // down dies with 1006, which sets it false. A line clearing it here
    // looked prudent and held nothing — a plant that removed it left all six
    // cases green, which is the only honest reason to take a line out.
    const announced = this.restartAnnounced;
    const [floor, ceiling] = RESTART_RETRY_MS;
    const delay = announced
      ? floor + Math.floor(Math.random() * (ceiling - floor))
      : calculateBackoff(this.reconnectAttempts, this.reconnectInterval);

    // `announced` on the event too: a caller that renders «reconnecting…»
    // can say «the server is restarting» instead, and a test can see which
    // schedule was used without measuring the clock.
    this.emit('reconnecting', {
      attempt: this.reconnectAttempts,
      delay,
      maxAttempts: this.maxReconnectAttempts,
      announced,
    });

    if (this.isManualDisconnect || this.ws) return;
    this.reconnectTimeout = setTimeout(async () => {
      try {
        await this.connect();
        this.emit('reconnect', { attempt: this.reconnectAttempts });
      } catch (_error) {
        // Will trigger another reconnect attempt via close event
      }
    }, delay) as unknown as number;
  }

  /**
   * Get current reconnection attempt count (0 = not reconnecting).
   *
   * The internal counter now survives a connection that opened and died,
   * so that a flapping endpoint actually backs off. This accessor keeps
   * answering 0 while a connection is up, which is what its callers read
   * it for and what this docblock has always promised.
   */
  getReconnectAttempts(): number {
    return this.ws?.readyState === 1 ? 0 : this.reconnectAttempts;
  }

  /**
   * Update the WebSocket URL (e.g. for token refresh before reconnection).
   * Takes effect on the next connection attempt.
   */
  setUrl(url: string): void {
    this.wsUrl = url.startsWith('http') ? httpToWsUrl(url) : url;
  }

  /**
   * Get connection metrics
   */
  getMetrics(): ConnectionMetrics {
    const avgLatency =
      this.metrics.latencies.length > 0
        ? this.metrics.latencies.reduce((a, b) => a + b, 0) / this.metrics.latencies.length
        : undefined;

    return {
      id: 'ws-client',
      url: this.wsUrl,
      state: this.state,
      transport: 'websocket',
      connectedAt: this.connectedAt,
      disconnectedAt: this.disconnectedAt,
      requestsSent: this.metrics.requestsSent,
      responsesReceived: this.metrics.responsesReceived,
      errors: this.metrics.errors,
      avgLatency,
    };
  }

  /**
   * Get middleware manager
   */
  getMiddleware(): IMiddlewareManager {
    return this.middleware;
  }

  /**
   * Use middleware
   */
  use(middleware: MiddlewareFunction, config?: Partial<MiddlewareConfig>, stage?: MiddlewareStage): this {
    this.middleware.use(middleware, config, stage);
    return this;
  }
}

/**
 * Heuristic: did this error come from the server failing to find the
 * definition id we sent? Used to decide whether to evict our discovery
 * cache entry and retry once.
 *
 * The server reports such failures through several shapes depending on the
 * codepath (Errors.notFound builds a TitanError, the bare RPC layer can
 * also send a plain string). We look for the canonical payload first,
 * then fall back to substring matching. This only invalidates discovery.
 * Replaying the call also requires an explicit idempotency assertion.
 */
function isLikelyDefinitionNotFoundError(err: unknown): boolean {
  if (!err) return false;
  const code = (err as any).code;
  const message = ((err as any).message ?? String(err)) as string;
  if (typeof code === 'string') {
    if (code === 'NOT_FOUND' || code === 'DEFINITION_NOT_FOUND') return true;
  }
  if (typeof message === 'string' && message.length > 0) {
    return /Definition.*not\s*found/i.test(message) || /Service.*not\s*found/i.test(message);
  }
  return false;
}
