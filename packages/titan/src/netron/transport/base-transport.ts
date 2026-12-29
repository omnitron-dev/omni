/**
 * Base Transport Implementation
 *
 * Provides common functionality for all transport implementations.
 */

import { EventEmitter, type ListenerLike } from '@omnitron-dev/eventemitter';
import { describeError } from '@omnitron-dev/common';
import { performance } from 'node:perf_hooks';
import { generateUuidV7 } from '../../utils/id.js';
import { computeBackoff } from '../../utils/backoff.js';
import {
  ITransport,
  ITransportConnection,
  ITransportServer,
  TransportCapabilities,
  TransportOptions,
  TransportAddress,
  ConnectionState,
  ConnectionMetrics,
  ServerMetrics,
} from './types.js';
import { Packet, encodePacket, decodePacket, TYPE_PING } from '../packet/index.js';
import { NetronErrors, Errors } from '../../errors/index.js';
import type { ILogger } from '../../modules/logger/logger.types.js';

// A decoded packet can be handed off only along the exclusive connection →
// adapter → peer path. Keep the destination on the listener's lifetime, not
// the packet or an event argument that an arbitrary socket could supply.
type PacketDestination = EventEmitter | ((packet: Packet, frame: Buffer | ArrayBuffer) => void);
const destinations = new WeakMap<ListenerLike, PacketDestination>();

/** @internal Associate a normal event listener with its decoded-packet destination. */
export function packetListener<T extends ListenerLike>(listener: T, destination: PacketDestination): T {
  destinations.set(listener, destination);
  return listener;
}

function soleDestination(source: EventEmitter, event: 'packet' | 'message') {
  const listeners = source.listeners(event);
  return listeners.length === 1 ? destinations.get(listeners[0]!) : undefined;
}

/**
 * Base connection class with common functionality
 */
export abstract class BaseConnection extends EventEmitter implements ITransportConnection {
  public readonly id: string = generateUuidV7();
  protected _state: ConnectionState = ConnectionState.DISCONNECTED;
  protected metrics: ConnectionMetrics = {
    bytesSent: 0,
    bytesReceived: 0,
    packetsSent: 0,
    packetsReceived: 0,
    duration: 0,
    rtt: undefined,
  };
  protected connectionStartTime?: number;
  protected reconnectAttempts = 0;
  protected reconnectTimer?: NodeJS.Timeout;
  protected logger?: ILogger;
  protected binaryMode = false;
  protected readonly pendingPings = new Map<
    number,
    { resolve: (rtt: number) => void; reject: (error: Error) => void; startTime: number }
  >();

  constructor(protected options: TransportOptions = {}) {
    super();
  }

  /**
   * Set logger instance for connection operations
   */
  setLogger(logger: ILogger): void {
    this.logger = logger;
  }

  get state(): ConnectionState {
    return this._state;
  }

  protected setState(state: ConnectionState): void {
    if (this._state !== state) {
      this._state = state;
      this.emit('state', state);
    }
  }

  abstract get remoteAddress(): string | undefined;
  abstract get localAddress(): string | undefined;
  abstract send(data: Buffer | ArrayBuffer | Uint8Array): Promise<void>;
  abstract close(code?: number, reason?: string): Promise<void>;

  /**
   * Send a packet with automatic encoding
   */
  async sendPacket(packet: Packet): Promise<void> {
    const encoded = encodePacket(packet);
    await this.send(encoded);
    this.metrics.packetsSent++;
  }

  #deliver(packet: Packet, frame: Buffer | ArrayBuffer): void {
    if (packet.getType() === TYPE_PING) {
      this.handlePingPacket(packet);
      return;
    }
    // Any other listener needs the original event order and an independent
    // message representation. In particular a packet observer may mutate it.
    const socket = soleDestination(this, 'packet');
    const peer = socket instanceof EventEmitter ? soleDestination(socket, 'message') : undefined;
    if (typeof peer === 'function') peer(packet, frame);
    else this.emit('packet', packet);
  }

  /**
   * Handle received data and decode packets
   */
  protected handleData(data: Buffer | ArrayBuffer): void {
    this.metrics.bytesReceived += data.byteLength;

    // Fast path: if we're in binary mode, skip text detection heuristic
    if (this.binaryMode) {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
      try {
        const packet = decodePacket(buffer, this.options.maxPacketSize);
        this.metrics.packetsReceived++;

        this.#deliver(packet, buffer);
      } catch (_error: unknown) {
        this.handleInvalidPacket(data);
      }
      return;
    }

    // T#48: handshake phase used a single-byte heuristic to decide
    // "this looks like text" — any first byte in the printable
    // ASCII range (0x20..0x7e, ~37% of the byte space) was treated
    // as text and forwarded to `emit('data', ...)` WITHOUT going
    // through the binary decoder. Packet IDs are 4-byte big-endian
    // unsigned ints, so any binary packet whose ID starts in that
    // range — roughly a third of all valid packets — was
    // misclassified, depriving the connection of its first real
    // packet and never flipping `binaryMode` on.
    //
    // The replacement is a two-step disambiguation:
    //   (a) recognise explicit JSON-style handshake markers (the
    //       handshake messages are JSON objects / arrays) without
    //       attempting to decode them — they would occasionally
    //       look msgpack-decodable by accident otherwise; and
    //   (b) for everything else, TRY to decode as a binary packet
    //       AND additionally verify the type bits are in range —
    //       a real packet's type field is 4 bits and our type IDs
    //       only use 0..7. Garbage that managed to deserialize
    //       still gets rejected by the type-range check, falling
    //       back to the raw-data path.
    let isLikelyText = false;
    if (Buffer.isBuffer(data) && data.length > 0) {
      const firstByte = data[0]!;
      // Only explicit JSON markers count as text. The over-broad
      // printable-ASCII check that misclassified binary packets is
      // gone.
      isLikelyText = firstByte === 0x7b /* '{' */ || firstByte === 0x5b /* '[' */;
    }

    if (isLikelyText) {
      this.emit('data', data);
      return;
    }

    try {
      const packet = decodePacket(data, this.options.maxPacketSize);
      // Additional sanity: reject decodes that produced a packet
      // with an unknown type. Real packets use TYPE 0..TYPE_STREAM_CLOSE
      // (currently 0..7); anything past that came from coincidental
      // decode of non-packet bytes.
      if (packet.getType() > 7) {
        this.emit('data', data);
        return;
      }
      this.metrics.packetsReceived++;

      // After successful binary packet decode, enable binary mode.
      this.binaryMode = true;

      this.#deliver(packet, data);
    } catch (_error: unknown) {
      // Not a valid packet — emit as raw data for handshake messages.
      this.emit('data', data);
    }
  }

  protected handleInvalidPacket(data: Buffer | ArrayBuffer): void {
    this.emit('data', data);
  }

  /**
   * Handle PING packet
   */
  private handlePingPacket(packet: Packet): void {
    // Check if this is a ping request (impulse = 1) or response (impulse = 0)
    if (packet.getImpulse() === 1) {
      // This is a ping request - send pong response
      const pongPacket = new Packet(packet.id);
      pongPacket.setType(TYPE_PING);
      pongPacket.setImpulse(0); // Response
      pongPacket.data = packet.data; // Echo timestamp
      this.sendPacket(pongPacket).catch((err) => {
        this.logger?.error({ err, connectionId: this.id }, 'Failed to send pong');
      });
    } else {
      // This is a pong response - resolve pending ping
      const pending = this.pendingPings.get(packet.id);
      if (pending) {
        this.pendingPings.delete(packet.id);
        if (packet.getError()) {
          pending.reject(packet.data);
          return;
        }
        const rtt = performance.now() - pending.startTime;
        this.metrics.rtt = rtt;
        pending.resolve(rtt);
      }
    }
  }

  /**
   * Reset binary mode flag (for testing or reconnection)
   */
  protected resetBinaryMode(): void {
    this.binaryMode = false;
  }

  /**
   * Handle connection establishment
   */
  protected handleConnect(): void {
    this.connectionStartTime = Date.now();
    this.reconnectAttempts = 0;
    this.setState(ConnectionState.CONNECTED);
    this.emit('connect');
  }

  /**
   * Handle disconnection with optional reconnection
   */
  protected handleDisconnect(reason?: string): void {
    this.setState(ConnectionState.DISCONNECTED);
    // Reset binary mode on disconnect (will re-detect on next connection)
    this.resetBinaryMode();
    this.emit('disconnect', reason);

    if (this.options.reconnect?.enabled && this.reconnectAttempts < (this.options.reconnect.maxAttempts ?? 5)) {
      this.scheduleReconnect();
    }
  }

  /**
   * Schedule reconnection attempt
   */
  protected scheduleReconnect(): void {
    if (this.reconnectTimer) return;

    const baseDelay = this.options.reconnect?.delay ?? 1000;
    const maxDelay = this.options.reconnect?.maxDelay ?? 30000;
    // WIRE-4 / RESILIENCE-UNIFY: exponential backoff with centered ±jitter so a
    // fleet of clients disconnected together (server restart, network blip)
    // doesn't reconnect in lockstep and stampede the server. Delegates to the
    // shared `computeBackoff` primitive (jitterMode 'centered', minMs=base) —
    // same formula as the former inline impl, now a single source of truth.
    const delay = computeBackoff({
      attempt: this.reconnectAttempts,
      baseMs: baseDelay,
      maxMs: maxDelay,
      factor: this.options.reconnect?.factor ?? 2,
      jitter: this.options.reconnect?.jitterFactor ?? 0.3,
      jitterMode: 'centered',
      minMs: baseDelay,
    });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.reconnectAttempts++;
      this.setState(ConnectionState.RECONNECTING);
      this.emit('reconnect', this.reconnectAttempts);
      this.doReconnect().catch((error: unknown) => {
        const attempts = this.reconnectAttempts;
        if (attempts >= (this.options.reconnect?.maxAttempts ?? 5)) {
          // The retry budget is spent. Move to a terminal state BEFORE
          // announcing it: this used to leave `state` at RECONNECTING forever,
          // so anything deciding by polling `connection.state` — the omnitron
          // daemon does — waited for a recovery that was never coming and a
          // supervisor never recreated the peer.
          this.setState(ConnectionState.DISCONNECTED);
          const cause = error instanceof Error ? error : new Error(describeError(error));
          // Carry the cause with the event. It used to be swallowed here, which
          // made "why did reconnection fail" unanswerable from both the logs and
          // the event stream.
          this.logger?.error(
            { err: cause, connectionId: this.id, attempts },
            `Reconnection gave up after ${attempts} attempt(s): ${describeError(error)}`
          );
          this.emit('reconnect_failed', { attempts, error: cause });
        } else {
          this.logger?.debug(
            { err: error, connectionId: this.id, attempts },
            `Reconnection attempt ${attempts} failed: ${describeError(error)}`
          );
          this.handleDisconnect('Reconnection failed');
        }
      });
    }, delay);
  }

  /**
   * Perform reconnection (override in subclasses)
   */
  protected abstract doReconnect(): Promise<void>;

  /**
   * Ping the connection using TYPE_PING packet
   * Returns round-trip time in milliseconds
   */
  async ping(): Promise<number> {
    if (this._state !== ConnectionState.CONNECTED) {
      throw NetronErrors.connectionClosed('connection', 'Connection is not established');
    }

    const pingPacket = new Packet(Packet.nextId());
    pingPacket.setType(TYPE_PING);
    pingPacket.setImpulse(1); // Request
    pingPacket.data = Date.now(); // Timestamp

    return new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingPings.delete(pingPacket.id);
        reject(Errors.timeout('Ping', this.options.requestTimeout ?? 5000));
      }, this.options.requestTimeout ?? 5000);

      this.pendingPings.set(pingPacket.id, {
        resolve: (rtt: number) => {
          clearTimeout(timeout);
          resolve(rtt);
        },
        reject: (error: Error) => {
          clearTimeout(timeout);
          reject(error);
        },
        startTime: performance.now(),
      });

      this.sendPacket(pingPacket).catch((err) => {
        clearTimeout(timeout);
        this.pendingPings.delete(pingPacket.id);
        reject(err);
      });
    });
  }

  /**
   * Get connection metrics
   */
  getMetrics(): ConnectionMetrics {
    return {
      ...this.metrics,
      duration: this.connectionStartTime ? Date.now() - this.connectionStartTime : 0,
    };
  }

  /**
   * Clean up resources
   */
  protected cleanup(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }

    // Reject all pending pings
    for (const [_id, pending] of this.pendingPings.entries()) {
      pending.reject(NetronErrors.connectionClosed('connection', 'Connection closed during ping'));
    }
    this.pendingPings.clear();
  }
}

/**
 * Base server class with common functionality
 */
export abstract class BaseServer extends EventEmitter implements ITransportServer {
  public readonly connections = new Map<string, ITransportConnection>();
  protected metrics: ServerMetrics = {
    totalConnections: 0,
    activeConnections: 0,
    totalBytesSent: 0,
    totalBytesReceived: 0,
    uptime: 0,
  };
  protected serverStartTime?: number;
  protected logger?: ILogger;

  constructor(protected options: TransportOptions = {}) {
    super();
  }

  /**
   * Set logger instance for server operations
   */
  setLogger(logger: ILogger): void {
    this.logger = logger;
  }

  abstract get address(): string | undefined;
  abstract get port(): number | undefined;
  abstract listen(): Promise<void>;
  abstract close(): Promise<void>;

  /**
   * Handle new connection
   */
  protected handleConnection(connection: ITransportConnection): void {
    this.connections.set(connection.id, connection);
    this.metrics.totalConnections++;
    this.metrics.activeConnections++;

    // Track metrics
    connection.on('disconnect', () => {
      this.connections.delete(connection.id);
      this.metrics.activeConnections--;
    });

    // Forward connection metrics to server
    const originalSend = connection.send.bind(connection);
    connection.send = async (data: Buffer | ArrayBuffer | Uint8Array) => {
      this.metrics.totalBytesSent += data.byteLength;
      return originalSend(data);
    };

    connection.on('data', (data: Buffer | ArrayBuffer) => {
      this.metrics.totalBytesReceived += data.byteLength;
    });

    this.emit('connection', connection);
  }

  /**
   * Broadcast data to all connections
   */
  async broadcast(data: Buffer | ArrayBuffer): Promise<void> {
    const promises = Array.from(this.connections.values()).map((conn) =>
      conn.send(data).catch((error) => {
        this.logger?.error({ err: error, connectionId: conn.id }, 'Failed to broadcast to connection');
      })
    );
    await Promise.all(promises);
  }

  /**
   * Broadcast packet to all connected clients
   */
  async broadcastPacket(packet: Packet): Promise<void> {
    const promises = Array.from(this.connections.values()).map((conn) =>
      conn.sendPacket(packet).catch((error) => {
        this.logger?.error({ err: error, connectionId: conn.id }, 'Failed to broadcast packet to connection');
      })
    );
    await Promise.all(promises);
  }

  /**
   * Get server metrics
   */
  getMetrics(): ServerMetrics {
    return {
      ...this.metrics,
      uptime: this.serverStartTime ? Date.now() - this.serverStartTime : 0,
    };
  }

  /**
   * Handle server start
   */
  protected handleListening(): void {
    this.serverStartTime = Date.now();
    this.emit('listening');
  }

  /**
   * Handle server close
   */
  protected handleClose(): void {
    this.emit('close');
  }
}

/**
 * Base transport class with common functionality
 */
export abstract class BaseTransport implements ITransport {
  abstract readonly name: string;
  abstract readonly capabilities: TransportCapabilities;
  abstract connect(address: string, options?: TransportOptions): Promise<ITransportConnection>;

  /**
   * Default implementation for server creation (can be overridden)
   */
  createServer?(options?: TransportOptions): Promise<ITransportServer> {
    if (!this.capabilities.server) {
      throw Errors.notImplemented('Server mode for transport ' + this.name);
    }
    throw Errors.notImplemented('createServer for transport ' + this.name);
  }

  /**
   * Parse a connection address into components
   */
  parseAddress(address: string): TransportAddress {
    // Handle various address formats
    // Support both IPv4 and IPv6 addresses
    const urlPattern = /^([a-z]+):\/\/(\[([^\]]+)\]|([^:/]+))(?::(\d+))?(\/.*)?(\?.*)?$/i;
    const unixPattern = /^unix:(.+)$/i;
    const ipcPattern = /^ipc:(.+)$/i;

    // Try URL pattern first
    const urlMatch = address.match(urlPattern);
    if (urlMatch) {
      const [, protocol, , ipv6Host, regularHost, port, path, query] = urlMatch;
      // Keep brackets for IPv6 addresses
      const host = ipv6Host ? `[${ipv6Host}]` : regularHost;
      const params: Record<string, string> = {};

      if (query) {
        const searchParams = new URLSearchParams(query.substring(1));
        searchParams.forEach((value, key) => {
          params[key] = value;
        });
      }

      const parsedPort = port ? parseInt(port, 10) : undefined;
      if (parsedPort !== undefined && (parsedPort < 0 || parsedPort > 65535)) {
        throw Errors.badRequest('Port number out of range: ' + parsedPort, { port: parsedPort });
      }

      return {
        protocol: protocol || 'tcp',
        host,
        port: parsedPort,
        path,
        params,
      };
    }

    // Try Unix socket pattern
    const unixMatch = address.match(unixPattern);
    if (unixMatch) {
      return {
        protocol: 'unix',
        path: unixMatch[1],
      };
    }

    // Try IPC pattern
    const ipcMatch = address.match(ipcPattern);
    if (ipcMatch) {
      return {
        protocol: 'ipc',
        path: ipcMatch[1],
      };
    }

    // Default: assume it's a host:port
    const parts = address.split(':');
    if (parts.length === 2 && parts[0] && parts[1]) {
      return {
        protocol: this.name,
        host: parts[0],
        port: parseInt(parts[1], 10),
      };
    }

    return {
      protocol: this.name,
      host: address,
    };
  }

  /**
   * Check if address is valid for this transport
   */
  isValidAddress(address: string): boolean {
    try {
      const parsed = this.parseAddress(address);
      return (
        parsed.protocol === this.name || (this.name === 'ws' && (parsed.protocol === 'ws' || parsed.protocol === 'wss'))
      );
    } catch {
      return false;
    }
  }
}
