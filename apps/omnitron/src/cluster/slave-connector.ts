/**
 * SlaveConnector — Master↔slave Netron TCP connection manager
 *
 * Runs on the MASTER daemon. Manages persistent TCP connections to all
 * slave daemons in remote/cluster stacks. Handles:
 *
 * - Auto-connect on stack start
 * - Exponential backoff reconnection on disconnect
 * - Heartbeat monitoring (detect slave failures)
 * - Authenticated replication pulls into SyncService
 * - Fleet node status updates
 *
 * Each slave runs its own omnitron daemon on the remote machine.
 * The slave's Netron TCP transport is already registered and listening.
 * We connect to it using RemoteDaemonClient pattern.
 *
 * Connection lifecycle:
 *   connect() → ping() → subscribe events → heartbeat loop
 *   on disconnect → backoff → reconnect()
 *   on stack stop → disconnect() cleanup
 */

import { Netron, NETRON_EVENT_PEER_DISCONNECT } from '@omnitron-dev/titan/netron';
import { TcpTransport } from '@omnitron-dev/titan/netron/transport/tcp';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
// Peer type from netron.connect() — RemotePeer for TCP connections
import type { SyncService } from '../services/sync.service.js';
import type { AlertDrillStart, AlertDrillTicket } from '../shared/dto/alerts.js';
import { BACKEND_ACTIVITY_COUNTERS } from '../shared/dto/backend.js';
import { checkTicket } from '../services/alert-drill.js';
import type { ISyncStatus } from '../shared/dto/project.js';
import { DeliveryWindow } from './delivery-window.js';
import { LONG_REQUEST_TIMEOUT } from '../shared/dto/services.js';
import { commitBoundMetrics, CONTROLLER_PAGE_ROWS, DEFAULT_HEARTBEAT_MS, deliveredIds, nextConfirmedPull, sweepMadeProgress } from '../services/sync-policy.js';
import { receiptGroups } from '../services/replication-evidence.js';
import { assertMeshCredentialEndpoint, directLink, stableNodeUuid, type MeshDialer, type MeshLink } from './mesh-link.js';

// =============================================================================
// Types
// =============================================================================

export interface SlaveNodeConfig {
  host: string;
  port: number;
  /**
   * The MASTER's identifier for this node — the registry's `randomUUID()`.
   *
   * What a slave calls itself is `${hostname}-${port}`, and the columns the
   * master stores replicated rows in are `uuid`. So every ingest failed with
   * `invalid input syntax for type uuid: "sample-cpp-9700"` and every entry
   * was left unacknowledged. This is also the id the node list, the charts
   * and the log filters join on, so it is the right one regardless.
   *
   * Absent for a node that arrived through a stack rather than the registry;
   * see `stableNodeUuid`.
   */
  nodeId?: string | undefined;
  label?: string | undefined;
  /**
   * Stack and project this node belongs to, when it belongs to one.
   *
   * Optional because a node joins the mesh by being REGISTERED, not by
   * hosting a stack. Required here, the only nodes the master ever connected
   * to were the ones a remote stack had just started on — so a machine added
   * through the console, provisioned, and left to collect its own metrics
   * was never dialled, and buffered until told otherwise. Measured on the
   * first such node: 47,407 entries, none replicated, over eleven hours.
   */
  stack?: string | undefined;
  project?: string | undefined;
}

export type SlaveConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface SlaveConnection {
  config: SlaveNodeConfig;
  status: SlaveConnectionStatus;
  netron: Netron | null;
  peer: any;
  lastHeartbeat: number | null;
  lastError: string | null;
  reconnectAttempt: number;
  reconnectTimer: NodeJS.Timeout | null;
  /** How this connection was reached, and what has to be released. */
  link: MeshLink | null;
  /** Set only after this peer accepts the credential; cleared before closing it. */
  authenticated?: boolean;
  credentialRefreshedAt?: number | null;
  lastCredentialError?: string | null;
  credentialRefresh?: { peer: unknown; promise: Promise<void> } | null;
  /**
   * What the node last said about its own replication, or null for a node we
   * have not heard from. Null is the honest answer: the console used to
   * report `syncedSlaves: 0, totalPending: 0` as a literal, and a confident
   * zero about a buffer nobody has asked about reads as «up to date».
   */
  syncStatus: ISyncStatus | null;
  delivery?: DeliveryWindow;
  /** A heartbeat timeout does not cancel an RPC already queued on the worker. */
  statusRead?: { peer: unknown } | null;
  /** The last refusal seen for that read, so it is reported once, not every 15 s. */
  lastSyncStatusError: string | null;
  /** The same, for the pull — a failing pull is a backlog nobody is draining. */
  lastPullError: string | null;
  /**
   * The pull running on this connection, if one is — and the peer it runs
   * on. See `pullSyncData`. Optional so a connection built without it reads
   * as «no pull running», which is what it means.
   */
  pull?: { peer: unknown; startedAt: number; sweepsSkipped: number } | null;
  /** A reconnect drill may fence the next pull on this peer only. */
  drillPeer?: object | null;
  /** Per enrolled connection, independent of the size of each SQL statement. */
  nextPullRows?: number;
  generation?: number;
  removed?: boolean;
  cleanup?: Promise<void> | null;
  reconnectAt?: number | null;
  syncStatusAt?: number | null;
  lastPullAt?: number | null;
  cleanupError?: string | null;
}

// =============================================================================
// SlaveConnector
// =============================================================================

/** The part of a peer this needs: netron's `authenticate` core-task. */
export interface AuthenticatingPeer {
  runTask?: (task: string, payload: unknown) => Promise<{
    success?: boolean; error?: string; context?: { roles?: unknown; metadata?: Record<string, unknown> };
  } | undefined>;
}

/**
 * Present the master's credential, and tell a refusal from a broken line.
 *
 * netron's `authenticate` core-task catches everything a credential can do
 * wrong — an invalid signature, an expired token, a role the node will not
 * grant — and RESOLVES with `{ success: false, error }`. It throws only when
 * the call itself did not complete.
 *
 * This called `link.onRejected` for both, and the difference is not
 * cosmetic: `onRejected` drops the cached signing secret and logs "Node
 * refused the master credential". Measured on a master while it was starting
 * six applications: two of those lines, and the same credential
 * authenticated first try when asked again a minute later —
 * `success: true, roles: [service_role]`. The node had refused nothing; the
 * tunnel had not survived a busy moment. An operator reading that line goes
 * looking at authentication, which is the one thing that was working.
 */
export async function authenticatePeer(peer: AuthenticatingPeer, link: MeshLink): Promise<void> {
  assertMeshCredentialEndpoint(link.url);
  if (!link.token) throw new Error('Missing mesh service credential');
  const runTask = peer.runTask;
  if (typeof runTask !== 'function') {
    throw new Error(`cannot present a credential over ${link.url} — this transport has no authenticate task`);
  }

  const auth = await runTask.call(peer, 'authenticate', { token: link.token });
  if (!auth?.success) {
    link.onRejected?.(auth?.error);
    throw new Error(`node refused the master's credential: ${auth?.error ?? 'no reason given'}`);
  }
  const context = auth.context;
  if (!Array.isArray(context?.roles) || context.roles.length !== 1 || context.roles[0] !== 'service_role' ||
      context.metadata?.['principalType'] !== 'service') {
    throw new Error('Node did not confirm a service_role principal; verify the registered daemon and its version');
  }
  const expiresAt = context.metadata['expiresAt'];
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    throw new Error('Node did not confirm a finite service credential expiry; verify the registered daemon and its version');
  }
  link.expiresAt = Math.min(link.expiresAt ?? expiresAt, expiresAt);
  if (!Number.isFinite(link.expiresAt) || link.expiresAt <= Date.now()) {
    throw new Error('Node accepted a service credential that is already expired');
  }
}

/** A failed resource must not prevent the next connection from being opened. */
async function bounded<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
      timer.unref();
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

/**
 * Whether an error means the connection is gone rather than the call failed.
 *
 * A remote method that threw is a result; a socket that closed is not. Only
 * the second is worth reconnecting for, and confusing them turns a genuine
 * remote failure into a retry loop against a node that will refuse it again.
 */
export function isConnectionGone(err: unknown): boolean {
  // Netron's own word for it, recognised by what it is. A dropped peer — by
  // the heartbeat below, or by the far side — rejects every call in flight
  // with a `TransportLostError` whose message is only its REASON: «manual
  // disconnect», «peer disconnected», a transport's name. None of those
  // matched the patterns underneath, so the one dead connection this could
  // not see was the one this connector closes itself. Test node, 2026-09-22
  // 21:17:51 UTC: the heartbeat dropped the peer while the deployment was
  // reading its credentials, a read that `retryOnDisconnect` exists for.
  // By name rather than `instanceof`: the class is the same one only while
  // there is one copy of titan loaded.
  if ((err as { name?: unknown } | null)?.name === 'TransportLostError') return true;
  const message = (err as Error)?.message ?? String(err);
  return /socket closed|not connected|ECONNRESET|EPIPE|connection closed|socket is not open|Peer .* disconnected/i.test(
    message,
  );
}

const LIVENESS_ONLY = 'Only OmnitronDaemon.ping is available without a verified service credential. Configure SSH access and daemon authentication for the registered node.';

export class SlaveConnector {
  private readonly connections = new Map<string, SlaveConnection>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  /** Said once per master, not once per node: it is a property of this daemon. */
  private noSyncServiceReported = false;
  private disposed = false;
  private heartbeatRunning = false;
  private readonly cleanupTimeout: number;

  /** Heartbeat interval — how often we ping each slave (ms) */
  private readonly heartbeatInterval: number;
  /** Max reconnect backoff (ms) */
  private readonly maxBackoff: number;
  /**
   * How to reach a node, and what to present when there.
   *
   * Defaults to dialling the daemon port with no credential, which is what
   * this class always did — so a caller that arranges nothing behaves as
   * before, and the decision about firewalls and tokens lives outside a
   * connection manager.
   */
  private readonly dial: MeshDialer;

  constructor(
    private readonly logger: ILogger,
    private readonly syncService: SyncService | null,
    options?: { heartbeatInterval?: number; maxBackoff?: number; dial?: MeshDialer; cleanupTimeout?: number },
  ) {
    this.heartbeatInterval = options?.heartbeatInterval ?? DEFAULT_HEARTBEAT_MS;
    this.maxBackoff = options?.maxBackoff ?? 120_000;
    this.dial = options?.dial ?? directLink;
    this.cleanupTimeout = options?.cleanupTimeout ?? 5_000;
  }

  // ===========================================================================
  // Connection Management
  // ===========================================================================

  /**
   * Add and connect to a slave node.
   */
  async addSlave(config: SlaveNodeConfig): Promise<void> {
    const key = `${config.host}:${config.port}`;

    const previous = this.connections.get(key);
    let replacing: Promise<void> | undefined;
    if (previous) {
      if (!config.nodeId || config.nodeId === previous.config.nodeId) {
        this.logger.debug({ host: config.host, port: config.port }, 'Node already in the mesh');
        return;
      }
      if (previous.config.nodeId) {
        throw new Error(`Conflicting registered node identities for ${key}. Resolve duplicate registrations before joining the mesh.`);
      }
      // A stack can discover this endpoint before the registry does. Revoke
      // that transport before publishing a connection with a different identity.
      replacing = this.removeSlave(config.host, config.port);
      config = { ...previous.config, ...config };
    }

    const conn: SlaveConnection = {
      config,
      status: 'disconnected',
      netron: null,
      peer: null,
      lastHeartbeat: null,
      syncStatus: null,
      lastSyncStatusError: null,
      lastPullError: null,
      pull: null,
      lastError: null,
      reconnectAttempt: 0,
      reconnectTimer: null,
      link: null,
    };

    this.connections.set(key, conn);
    this.logger.info({ host: config.host, port: config.port, stack: config.stack }, 'Slave registered');

    // Publish the replacement before awaiting cleanup, so removal or disposal
    // during a slow close cannot resurrect a revoked registration.
    if (replacing) await replacing;
    if (this.disposed || this.connections.get(key) !== conn) return;
    void this.connectSlave(key, conn);

    // Start heartbeat loop if not running
    if (!this.heartbeatTimer) {
      this.startHeartbeatLoop();
    }
  }

  /**
   * Wait until a node is connected, or until the budget runs out.
   *
   * `addSlave` starts the connection and returns — deliberately, because the
   * mesh adds every registered node at startup and must not block on the
   * slowest one. A caller that immediately invokes something on that node
   * therefore raced its own connection:
   *
   *     Could not bring up this node's infrastructure:
   *       Slave 203.0.113.185:9700 not connected
   *
   * measured while deploying a stack to a node the master connected to
   * successfully two seconds later.
   *
   * Polling rather than an event, because the connection may already be
   * established when this is called — a subscriber would then wait for a
   * transition that has already happened, which is the same race wearing a
   * different hat.
   *
   * And a reconnect waiting out its backoff is brought forward: the backoff
   * is for retries nobody is waiting on, and it grows to `maxBackoff`
   * (120 s) — past this wait's own minute. On sample/test (2026-09-25) a
   * deployment right after a `fleet upgrade` restarted the node's daemon
   * waited 60 s here for a connection whose next attempt was 66 s away, and
   * went on without the node's infrastructure.
   */
  async waitUntilConnected(host: string, port: number, timeoutMs = 60_000): Promise<boolean> {
    const key = `${host}:${port}`;
    const deadline = Date.now() + timeoutMs;

    const pending = this.connections.get(key);
    if (pending && !this.disposed && (pending.status === 'disconnected' || pending.status === 'error') && pending.reconnectTimer) {
      clearTimeout(pending.reconnectTimer);
      pending.reconnectTimer = null;
      pending.reconnectAttempt = 0;
      void this.connectSlave(key, pending);
    }

    while (Date.now() < deadline) {
      if (this.disposed) return false;
      const conn = this.connections.get(key);
      if (conn?.status === 'connected') return true;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    return this.connections.get(key)?.status === 'connected';
  }

  /**
   * Remove and disconnect from a slave node.
   */
  async removeSlave(host: string, port: number): Promise<void> {
    const key = `${host}:${port}`;
    const conn = this.connections.get(key);
    if (!conn) return;

    conn.removed = true;
    this.connections.delete(key);
    await this.disconnectSlave(conn);
    this.logger.info({ host, port }, 'Slave removed');
  }

  /**
   * Disconnect all slaves and stop heartbeat loop.
   */
  async dispose(): Promise<void> {
    this.disposed = true;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    const entries = [...this.connections.entries()];
    for (const [, conn] of entries) {
      await this.disconnectSlave(conn);
    }
    this.connections.clear();
  }

  // ===========================================================================
  // Queries
  // ===========================================================================

  /** Read-only projection for the node details page. Queries cannot age out heartbeat samples. */
  deliveryForNode(nodeId: string, status: ISyncStatus, at: number) {
    for (const conn of this.connections.values()) {
      if (conn.config.nodeId === nodeId && conn.status === 'connected' && conn.authenticated && conn.peer &&
          conn.link?.token && (conn.link.expiresAt ?? 0) > Date.now())
        return conn.delivery?.read(status, at).deliveryWindow;
    }
    return undefined;
  }

  getConnections(): Array<{
    host: string;
    port: number;
    stack: string | undefined;
    status: SlaveConnectionStatus;
    lastHeartbeat: number | null;
    lastError: string | null;
    /** How the master reached it — a node on the slow path should say so. */
    via: MeshLink['via'] | null;
    /** False here means `ping` works and no data can be pulled. */
    authenticated: boolean;
    credentialExpiresAt: number | null;
    credentialRefreshedAt: number | null;
    lastCredentialError: string | null;
    /** The node's own replication state, or null if it has not been heard. */
    syncStatus: ISyncStatus | null;
    syncStatusAt: number | null;
    lastSyncStatusError: string | null;
    lastPullError: string | null;
    lastPullAt: number | null;
    reconnectAt: number | null;
    reconnectAttempt: number;
    cleanupError: string | null;
  }> {
    return [...this.connections.values()].map((conn) => ({
      host: conn.config.host,
      port: conn.config.port,
      stack: conn.config.stack,
      status: conn.status,
      lastHeartbeat: conn.lastHeartbeat,
      lastError: conn.lastError,
      via: conn.link?.via ?? null,
      authenticated: conn.status === 'connected' && conn.authenticated === true &&
        Boolean(conn.link?.token && conn.link.expiresAt && conn.link.expiresAt > Date.now()),
      credentialExpiresAt: conn.link?.expiresAt ?? null,
      credentialRefreshedAt: conn.credentialRefreshedAt ?? null,
      lastCredentialError: conn.lastCredentialError ?? null,
      syncStatus: conn.syncStatus,
      syncStatusAt: conn.syncStatusAt ?? null,
      lastSyncStatusError: conn.lastSyncStatusError,
      lastPullError: conn.lastPullError,
      lastPullAt: conn.lastPullAt ?? null,
      reconnectAt: conn.reconnectAt ?? null,
      reconnectAttempt: conn.reconnectAttempt,
      cleanupError: conn.cleanupError ?? null,
    }));
  }

  /**
   * Invoke an RPC method on a specific slave.
   */
  async invokeOnSlave(
    host: string,
    port: number,
    service: string,
    method: string,
    args: unknown[],
    options?: {
      /**
       * Reconnect and try once more when the call dies with a closed socket.
       *
       * `status: 'connected'` is a cached belief, refreshed by the heartbeat.
       * Between a node's daemon exiting and the next heartbeat noticing, the
       * connection object still says connected and the socket is dead — and
       * the only way to find out is to use it.
       *
       * That window is not rare, it is the NORMAL case for the one caller
       * that matters: the deployer restarts a node's daemon, waits for it to
       * answer, and the very next step provisions its infrastructure over a
       * mesh connection established to the process that just exited.
       * Measured three times in a row on the test node — `Slave node
       * provisioned` at 14:01:29, `Socket closed during RPC` in the same
       * second, and a stack that never got its containers.
       *
       * Opt-in per call rather than blanket, because a retry is only safe
       * for an operation that can be applied twice. `provisionStack` is a
       * reconciler and can; a call that transfers or increments cannot, and
       * must keep failing loudly instead.
       */
      retryOnDisconnect?: boolean;
      /** Require authenticated evidence when a public ping informs a release decision. */
      requireCredential?: boolean;
      /** Pin calls about a registry node to that registration across every await and reconnect. */
      expectedNodeId?: string;
    },
  ): Promise<unknown> {
    try {
      return await this.callOnSlave(host, port, service, method, args, options?.requireCredential, options?.expectedNodeId);
    } catch (err) {
      if (!options?.retryOnDisconnect || !isConnectionGone(err)) throw err;

      this.logger.info(
        { host, port, service, method, error: (err as Error).message },
        'The mesh connection was already gone — reconnecting and trying once more',
      );
      const key = `${host}:${port}`;
      const conn = this.connections.get(key);
      if (options.expectedNodeId && conn?.config.nodeId !== options.expectedNodeId)
        throw new Error('Registered mesh identity changed before reconnect', { cause: err });
      if (conn) await this.connectionLost(key, conn, err);
      else await this.addSlave({ host, port });
      if (!(await this.waitUntilConnected(host, port, 60_000))) {
        // The symptom is «did not come back»; the diagnosis is in what
        // dropped it, and without the cause the second failure hides the
        // first.
        throw new Error(`Slave ${host}:${port} did not come back after its connection dropped`, {
          cause: err,
        });
      }
      return await this.callOnSlave(host, port, service, method, args, options?.requireCredential, options?.expectedNodeId);
    }
  }

  /** All messages in an application handshake must reach the same authenticated, pinned Netron peer. */
  pinnedService(host: string, port: number, id: string, managementIdentity: string, service: string) {
    const conn = this.connections.get(host + ':' + port);
    const link = conn?.link;
    if (!conn?.peer || conn.config.nodeId !== id || !conn.authenticated || link?.via !== 'ssh-tunnel' ||
        !managementIdentity || link.managementIdentity !== managementIdentity)
      throw Error('The verified management connection is unavailable');
    const peer = conn.peer;
    return (method: string, payload: unknown, beforeSend?: () => Promise<void>) =>
      this.callOnSlave(host, port, service, method, payload === undefined ? [] : [payload], true, id, peer, async () => {
        if (beforeSend) await beforeSend();
        if (conn.link !== link || link.managementIdentity !== managementIdentity || !conn.authenticated ||
            !link.expiresAt || link.expiresAt <= Date.now())
          throw Error('The verified management connection changed');
      });
  }

  /**
   * A fresh transport is only requested explicitly, on an idle, authenticated node.
   * The source commits the diagnostic pair before the old peer is closed. No sweep
   * on that peer can have drained it. Reconnection uses normal enrolment and auth.
   */
  async alertDrill(host: string, port: number, nodeId: string, reconnect: boolean,
    controller: () => Promise<import('../config/types.js').DaemonStatusDto>): Promise<AlertDrillStart> {
    const key = host + ':' + port;
    const conn = this.connections.get(key);
    if (!conn?.peer || !conn.authenticated || conn.config.nodeId !== nodeId || conn.status !== 'connected' || conn.drillPeer)
      throw Error('An idle authenticated registry connection is required');
    const peer = conn.peer;
    const call = (service: string, method: string) => this.callOnSlave(host, port, service, method, [], true, nodeId, peer);
    const idle = async () => {
      const remote = await call('OmnitronDaemon', 'status') as import('../config/types.js').DaemonStatusDto;
      for (const s of [remote, await controller()]) {
        const x = s?.execution;
        if (!x?.blockers || x.phase !== 'active' ||
          [...BACKEND_ACTIVITY_COUNTERS, 'backupOperations' as const].some(k => x.blockers[k] !== 0)
          || Object.values(x.blockers).some(n => n !== 0))
          throw Error('Controller or node is busy or activity counters are unavailable');
      }
      if (this.connections.get(key) !== conn || conn.config.nodeId !== nodeId || conn.peer !== peer
        || !conn.authenticated || conn.pull?.peer === peer || conn.removed || this.disposed)
        throw Error('The mesh is busy or the enrolled peer changed');
    };
    if (reconnect) conn.drillPeer = peer;
    try {
      if (reconnect) {
        // Let the existing page finish both its commit and acknowledgement. Never
        // preempt an in-flight RPC or wait for an entire telemetry backlog.
        const limit = Date.now() + 15_000;
        while (conn.pull?.peer === peer) {
          if (conn.peer !== peer || this.disposed || Date.now() >= limit)
            throw Error('Could not reach an idle replication boundary for the drill');
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        await idle();
      }
      const ticket = await call('OmnitronSync', 'issueAlertDrill') as AlertDrillTicket;
      checkTicket(ticket);
      if (!reconnect) return { nodeId, ticket, reconnect: null };
      await idle();
      const disconnectedAt = new Date().toISOString();
      await this.connectionLost(key, conn, Error('Operator requested a critical delivery drill'));
      if (conn.cleanupError || !(await this.waitUntilConnected(host, port, 45_000)) || this.connections.get(key) !== conn ||
        conn.config.nodeId !== nodeId || !conn.authenticated || !conn.peer || conn.peer === peer || conn.removed)
        throw Error('Could not verify a new authenticated peer after the delivery drill');
      return { nodeId, ticket, reconnect: { disconnectedAt, connectedAt: new Date().toISOString() } };
    } finally {
      if (conn.drillPeer === peer) conn.drillPeer = null;
    }
  }

  private async callOnSlave(
    host: string, port: number, service: string, method: string, args: unknown[],
    requireCredential = false, expectedNodeId?: string, pinnedPeer?: object, beforeSend?: () => Promise<void>,
  ): Promise<unknown> {
    const key = `${host}:${port}`;
    const conn = this.connections.get(key);
    if (conn?.status !== 'connected' || !conn.peer) {
      throw new Error(`Slave ${key} not connected${conn?.lastError ? `: ${conn.lastError}` : ''}`);
    }
    const peer = conn.peer;
    const checkRegistration = () => {
      if (pinnedPeer && peer !== pinnedPeer) throw Error('The verified management connection changed');
      if (expectedNodeId !== undefined &&
          (conn.config.nodeId !== expectedNodeId || conn.peer !== peer || this.connections.get(key) !== conn))
        throw new Error('Registered mesh identity changed during the request');
    };
    try {
      checkRegistration();
      const publicPing = !requireCredential && service === 'OmnitronDaemon' && method === 'ping' && args.length === 0;
      await this.ensureCredential(conn, peer, publicPing);
      const proxy = await peer.queryInterface(service);
      await this.ensureCredential(conn, peer, publicPing);
      if (beforeSend) await beforeSend();
      checkRegistration();
      const fn = (proxy as any)[method];
      if (typeof fn !== 'function') throw Object.assign(new Error(`Method ${method} not found on service ${service}`),
        { code: 'PEER_METHOD_NOT_FOUND', service, method });
      const result = await fn.call(proxy, ...args);
      checkRegistration();
      return result;
    } catch (error) {
      if (conn.peer === peer && isConnectionGone(error)) void this.connectionLost(key, conn, error);
      throw error;
    }
  }

  /**
   * Broadcast an RPC method to all connected slaves.
   */
  async broadcastToSlaves(service: string, method: string, args: unknown[]): Promise<Map<string, unknown>> {
    const results = new Map<string, unknown>();

    for (const [key, conn] of this.connections) {
      if (conn.status !== 'connected' || !conn.peer) continue;

      try {
        const result = await this.invokeOnSlave(conn.config.host, conn.config.port, service, method, args);
        results.set(key, result);
      } catch (err) {
        this.logger.warn(
          { host: conn.config.host, error: (err as Error).message },
          'Broadcast to slave failed'
        );
        results.set(key, { error: (err as Error).message });
      }
    }

    return results;
  }

  // ===========================================================================
  // Private — Connection Lifecycle
  // ===========================================================================

  private async connectSlave(key: string, conn: SlaveConnection): Promise<void> {
    if (this.disposed || conn.removed || conn.status === 'connected' || conn.status === 'connecting') return;
    conn.status = 'connecting';
    conn.authenticated = false;
    const generation = (conn.generation ?? 0) + 1;
    conn.generation = generation;
    conn.reconnectAt = null;
    const current = () => !this.disposed && !conn.removed && conn.generation === generation;
    let link: MeshLink | null = null;
    let netron: Netron | null = null;
    try {
      if (conn.cleanup) await conn.cleanup;
      if (!current()) return;
      link = await this.dial({ host: conn.config.host, port: conn.config.port, ...(conn.config.nodeId && { nodeId: conn.config.nodeId }) });
      if (!current()) { await this.closeResources(null, link); return; }
      conn.link = link;
      // The previous SSH tunnel can outlive our route to it. Let Netron
      // assign each connection its own peer ID. Enrollment and replication
      // stay bound to the registered node, independently of the transport.
      netron = new Netron(createNullLogger());
      conn.netron = netron;
      netron.registerTransport('tcp', () => new TcpTransport());
      netron.setTransportOptions('tcp', { requestTimeout: LONG_REQUEST_TIMEOUT });
      const ownedNetron = netron;
      netron.on(NETRON_EVENT_PEER_DISCONNECT, () => {
        if (conn.netron !== ownedNetron || conn.status !== 'connected') return;
        void this.connectionLost(key, conn, new Error('RPC transport disconnected'));
      });
      const peer = await netron.connect(link.url, false);
      if (!current()) { await this.closeResources(netron, link); return; }
      const connectedLink = link;
      const pingResult = await bounded<{ version?: string }>((async () => {
        if (connectedLink.token) {
          try { await authenticatePeer(peer as AuthenticatingPeer, connectedLink); }
          catch (error) {
            if (current()) conn.lastCredentialError = error instanceof Error ? error.message : String(error);
            throw error;
          }
        }
        const daemon = await peer.queryInterface<any>('OmnitronDaemon');
        return daemon.ping();
      })(), 10_000, 'RPC authentication or initial heartbeat timed out');
      if (!current()) { await this.closeResources(netron, link); return; }
      conn.peer = peer;
      conn.status = 'connected';
      conn.authenticated = Boolean(connectedLink.token);
      conn.credentialRefreshedAt = conn.authenticated ? Date.now() : null;
      conn.lastCredentialError = conn.authenticated ? null : LIVENESS_ONLY;
      conn.lastHeartbeat = Date.now();
      conn.lastError = null;
      conn.cleanupError = null;
      conn.reconnectAttempt = 0;
      this.logger.info({ host: conn.config.host, port: conn.config.port,
        slaveVersion: pingResult?.version, via: link.via, authenticated: conn.authenticated },
      'Node joined the mesh');
      void this.refreshSyncStatus(conn);
      void this.pullSyncData(key, conn);
    } catch (error) {
      if (current()) await this.connectionLost(key, conn, error);
      else await this.closeResources(netron, link);
    }
  }

  private async connectionLost(key: string, conn: SlaveConnection, error: unknown): Promise<void> {
    if (this.disposed || conn.removed) return;
    conn.lastError = error instanceof Error ? error.message : String(error);
    if (conn.cleanup) await conn.cleanup;
    else await this.disconnectSlave(conn);
    if (this.disposed || conn.removed || conn.status === 'connected' || conn.status === 'connecting') return;
    conn.status = 'error';
    this.scheduleReconnect(key, conn);
  }

  private async closeResources(netron: Netron | null, link: MeshLink | null): Promise<string | null> {
    try {
      // Release both independently: neither a stuck peer nor a half-open SSH
      // socket may prevent closing the other, or scheduling the next attempt.
      const results = await bounded(Promise.allSettled([
        Promise.resolve().then(() => netron?.stop()),
        Promise.resolve().then(() => link?.close?.()),
      ]), this.cleanupTimeout, 'Connection cleanup timed out; retry will use a new connection');
      return results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        .map(r => r.reason instanceof Error ? r.reason.message : String(r.reason)).join('; ') || null;
    } catch (error) { return error instanceof Error ? error.message : String(error); }
  }

  private async disconnectSlave(conn: SlaveConnection): Promise<void> {
    if (conn.reconnectTimer) clearTimeout(conn.reconnectTimer);
    conn.reconnectTimer = null;
    conn.reconnectAt = null;
    if (conn.cleanup) { await conn.cleanup; return; }
    conn.generation = (conn.generation ?? 0) + 1;
    const netron = conn.netron;
    const link = conn.link;
    // Revoke ownership before closing. A late callback belongs to these old
    // resources and cannot disconnect or overwrite the replacement connection.
    conn.netron = null;
    conn.link = null;
    conn.peer = null;
    conn.authenticated = false;
    conn.credentialRefresh = null;
    conn.status = 'disconnected';
    conn.syncStatus = null;
    conn.syncStatusAt = null;
    conn.statusRead = null;
    delete conn.delivery;
    delete conn.nextPullRows;
    conn.lastSyncStatusError = null;
    conn.lastPullError = null;
    const cleanup = this.closeResources(netron, link).then(error => {
      conn.cleanupError = error;
      if (error) this.logger.warn({ host: conn.config.host, port: conn.config.port, error },
        'Mesh resource cleanup failed; reconnect remains enabled');
    });
    conn.cleanup = cleanup;
    try { await cleanup; } finally { if (conn.cleanup === cleanup) conn.cleanup = null; }
  }

  private scheduleReconnect(key: string, conn: SlaveConnection): void {
    if (this.disposed || conn.removed) return;
    if (conn.reconnectTimer) return;

    conn.reconnectAttempt++;
    const delay = Math.min(
      5000 * Math.pow(1.5, conn.reconnectAttempt - 1),
      this.maxBackoff,
    );

    conn.reconnectAt = Date.now() + delay;
    this.logger.warn({ host: conn.config.host, port: conn.config.port, attempt: conn.reconnectAttempt,
      retryInMs: delay, error: conn.lastError, cleanupError: conn.cleanupError ?? null }, 'Mesh disconnected; reconnect scheduled');
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null;
      conn.reconnectAt = null;
      if (!this.disposed) {
        this.connectSlave(key, conn);
      }
    }, delay);

    if (conn.reconnectTimer.unref) conn.reconnectTimer.unref();
  }

  // ===========================================================================
  // Private — Heartbeat
  // ===========================================================================

  /** Coalesce renewal across calls and polling. Never replay a business invocation. */
  private async ensureCredential(conn: SlaveConnection, peer: unknown, publicPing = false): Promise<void> {
    if (conn.peer !== peer || conn.status !== 'connected') throw new Error('RPC connection changed before authentication');
    const link = conn.link;
    if (!link?.token || !conn.authenticated) {
      if (publicPing) return;
      throw new Error(LIVENESS_ONLY);
    }
    const pending = conn.credentialRefresh;
    if (pending && pending.peer === peer) { await pending.promise; return; }
    if (link.expiresAt === undefined || !Number.isFinite(link.expiresAt)) throw new Error('Missing service credential expiry');
    if (link.expiresAt - Date.now() > 30_000) return;
    // A non-renewable caller may use its valid token until expiry; it must
    // redial afterwards. Built-in mesh credentials always support renewal.
    if (!link.refreshCredential && link.expiresAt > Date.now()) return;
    const refresh = { peer, promise: undefined! as Promise<void> };
    const current = () => conn.peer === peer && conn.link === link && conn.status === 'connected';
    refresh.promise = bounded((async () => {
      if (!link.refreshCredential) throw new Error('Service credential expired; a new connection is required');
      const credential = await link.refreshCredential();
      if (!current()) throw new Error('RPC connection changed during credential renewal');
      if (!credential.token || !Number.isFinite(credential.expiresAt) || credential.expiresAt <= Date.now()) {
        throw new Error('Credential renewal returned an expired or invalid credential');
      }
      const renewed = { ...link, ...credential };
      await authenticatePeer(peer as AuthenticatingPeer, renewed);
      if (!current()) throw new Error('RPC connection changed during authentication');
      link.token = renewed.token;
      link.expiresAt = renewed.expiresAt;
      conn.credentialRefreshedAt = Date.now();
      conn.lastCredentialError = null;
    })(), 10_000, 'Service credential renewal timed out').catch(async error => {
      if (current()) {
        conn.lastCredentialError = error instanceof Error ? error.message : String(error);
        await this.connectionLost(`${conn.config.host}:${conn.config.port}`, conn, error);
      }
      throw error;
    }).finally(() => {
      if (conn.credentialRefresh === refresh) conn.credentialRefresh = null;
    });
    conn.credentialRefresh = refresh;
    await refresh.promise;
  }

  private startHeartbeatLoop(): void {
    this.heartbeatTimer = setInterval(() => {
      this.heartbeatSweep().catch((err) => {
        this.logger.warn({ error: (err as Error).message }, 'Heartbeat sweep error');
      });
    }, this.heartbeatInterval);
    this.heartbeatTimer.unref();
  }

  private async heartbeatSweep(): Promise<void> {
    if (this.heartbeatRunning || this.disposed) return;
    this.heartbeatRunning = true;
    try {
      await Promise.all([...this.connections].map(async ([key, conn]) => {
        if (conn.status !== 'connected' || !conn.peer) return;
        const peer = conn.peer;
        try {
          await bounded((async () => {
            await this.ensureCredential(conn, peer, true);
            const daemon = await peer.queryInterface('OmnitronDaemon');
            await daemon.ping();
          })(), 10_000, 'Heartbeat timeout');
          if (conn.peer !== peer || conn.status !== 'connected') return;
          conn.lastHeartbeat = Date.now();
          void this.refreshSyncStatus(conn);
          void this.pullSyncData(key, conn);
        } catch (error) {
          if (conn.peer === peer) await this.connectionLost(key, conn, error);
        }
      }));
    } finally { this.heartbeatRunning = false; }
  }

  /**
   * Ask the node what its own replication is doing, and remember the answer.
   *
   * `OmnitronSync.getSyncStatus` has answered this since it was written, and
   * the only caller was the node's own page. The stack view reported
   * `syncedSlaves: 0, totalPending: 0` as literals and `syncStatus: null` per
   * node — a «Sync» column that could never show anything — while the figure
   * it could not show was 47,407 entries buffered on one node, none
   * delivered, over eleven hours.
   *
   * It rides the heartbeat because the heartbeat already reaches every node
   * every 15 s, so the view costs one extra call per node per sweep and
   * nothing at all at read time.
   */
  private async refreshSyncStatus(conn: SlaveConnection): Promise<void> {
    if (conn.status !== 'connected' || !conn.peer) return;

    const peer = conn.peer;
    if (conn.statusRead?.peer === peer) return;
    const read = { peer, startedAt: Date.now() };
    conn.statusRead = read;
    try {
      await bounded((async () => {
        try {
          await this.ensureCredential(conn, peer);
          const syncProxy = await peer.queryInterface('OmnitronSync');
          const status = await syncProxy.getSyncStatus() as ISyncStatus | undefined;
          if (conn.peer !== peer || conn.status !== 'connected' || conn.statusRead !== read) return;
          await this.ensureCredential(conn, peer);
          if (conn.peer !== peer || conn.status !== 'connected' || conn.statusRead !== read) return;
          // Late answers stay useful, but transport latency must count towards
          // their age. Never make a delayed observation look new.
          conn.syncStatus = status ? (conn.delivery ??= new DeliveryWindow()).read(status, read.startedAt, true) : null;
          conn.syncStatusAt = read.startedAt;
          conn.lastSyncStatusError = null;
        } finally {
          if (conn.statusRead === read) conn.statusRead = null;
        }
      })(), 10_000, 'Replication status read timed out');
    } catch (err) {
      if (conn.peer !== peer || conn.status !== 'connected') return;
      conn.syncStatusAt = null;
      if (isConnectionGone(err)) void this.connectionLost(`${conn.config.host}:${conn.config.port}`, conn, err);
      // A node that cannot answer is a node we do not know about, not a node
      // with an empty buffer. The heartbeat above is what decides whether it
      // is still connected; this only decides what we claim to know.
      conn.syncStatus = null;

      // Said ONCE at warn, then quietly. This was `debug` alone, and the
      // daemon logs at `info` — so when the node refused the read with
      // `Missing required role`, the whole effect was a blank «Sync» column
      // and not one line anywhere saying why. A control-plane read that a
      // node refuses is worth a sentence; the same sentence every 15 s for
      // a node that will never answer is not.
      const message = (err as Error).message;
      if (conn.lastSyncStatusError !== message) {
        conn.lastSyncStatusError = message;
        this.logger.warn(
          { host: conn.config.host, port: conn.config.port, error: message },
          'Sync status unavailable — the node did not answer getSyncStatus'
        );
      } else {
        this.logger.debug(
          { host: conn.config.host, error: message },
          'Sync status still unavailable'
        );
      }
    }
  }

  // ===========================================================================
  // Private — Sync Data Pull (master pulls from slave)
  // ===========================================================================

  /**
   * Pull buffered sync data from a slave.
   * Called on initial connect and periodically during heartbeat.
   * Drains slave's WAL buffer and ingests into master's SyncService.
   *
   * ONE pull per connection at a time. Both callers fire and forget, and the
   * heartbeat calls this every 15 s whether or not the last sweep's pull has
   * finished. While a node's backlog is small a pull takes well under a
   * second and that never mattered. When one outlasted a heartbeat — the
   * master's machine busy, its database slow — the next sweep started a
   * second pull over the SAME entries, since the node releases nothing until
   * it is acknowledged; every entry was then ingested once per pull, the
   * pulls contended over each entry's claim and advanced in lockstep, and
   * each sweep added one more. Measured in this master's log, 2026-09-22:
   * nine pulls finishing within 122 ms of each other, eight of them the same
   * 7 918 entries, after `receiveBatch`'s limit of 60 batches a minute per
   * node — written against a flooding slave — had refused the master itself.
   * A backlog that the master drains at 800–1 100 entries a second when idle
   * grew instead.
   *
   * The turn belongs to the PEER, not to the connection. A call to a node
   * may wait out the lifecycle timeout — ten minutes — and a pull stuck on a
   * peer that has died would otherwise hold the reconnected one off for that
   * long: the guard would become the outage. A reconnect replaces the peer,
   * and a pull on the new one may start while the old one is still stuck.
   */
  private async pullSyncData(_key: string, conn: SlaveConnection): Promise<void> {
    // Said once, at warn. Without a sync service this master CANNOT replicate
    // anything from anywhere, and the old bare `return` made that
    // indistinguishable from a node with an empty buffer: the «Sync» column
    // reports a backlog climbing while nothing anywhere says the puller is
    // not wired. Measured on the stand — 33 614 → 34 189 pending over 40 s
    // with not one line about it.
    if (!this.syncService) {
      conn.lastPullError = 'Replication is unavailable: this master has no sync service';
      if (!this.noSyncServiceReported) {
        this.noSyncServiceReported = true;
        this.logger.warn(
          { host: conn.config.host, port: conn.config.port },
          'No sync service on this master — nothing will be pulled from any node',
        );
      }
      return;
    }
    if (conn.status !== 'connected' || !conn.peer) return;

    // Never let the old transport claim a test row between admission and disconnect.
    if (conn.drillPeer === conn.peer) return;
    const running = conn.pull;
    if (running && running.peer === conn.peer) {
      // Debug per sweep; the pull reports how many it outlasted when it ends.
      running.sweepsSkipped++;
      this.logger.debug(
        { host: conn.config.host, runningMs: Date.now() - running.startedAt, sweepsSkipped: running.sweepsSkipped },
        'Sync pull still running — not starting another over the same entries',
      );
      return;
    }
    const peer = conn.peer;
    const pull = { peer, startedAt: Date.now(), sweepsSkipped: 0 };
    conn.pull = pull;

    try {
      await this.ensureCredential(conn, peer);
      const syncProxy = await peer.queryInterface('OmnitronSync');
      let offered = 0;
      let totalPulled = 0;
      const timing = { readMs: 0, ingestMs: 0, ackMs: 0, pages: 0, largestPage: 0,
        freshMetricPages: 0, metricStatementsMs: 0, metricFinishMs: 0 };
      let commitBoundPages = 0;
      const seen = new Set<string>();

      // The master labels the data with the id IT knows this node by.
      //
      // `batch.nodeId` is the slave's own `${hostname}-${port}`, and the
      // columns it lands in are `uuid`. Trusting a remote machine's name for
      // itself is also how two nodes that pick the same hostname become one
      // series; the master dialled this connection and knows what it dialled.
      const nodeId = conn.config.nodeId ?? stableNodeUuid(conn.config.host, conn.config.port);

      // Pull in batches until slave buffer is empty
      while (conn.peer === peer && conn.status === 'connected' && conn.drillPeer !== peer) {
        await this.ensureCredential(conn, peer);
        const baseline = conn.nextPullRows ?? CONTROLLER_PAGE_ROWS;
        // The extra allowance belongs to this sweep only. It cannot outlive
        // a lost reply, a reconnect, SQL backoff or an empty outbox.
        const targetRows = commitBoundPages >= 2 && baseline === CONTROLLER_PAGE_ROWS ? 2 * baseline : baseline;
        const limit = Math.min(targetRows, 10_000 - offered);
        const readStarted = performance.now();
        const drained = await syncProxy.drainBuffer({ limit, storageAlertVersion: 1, criticalAlertVersion: 1 });
        const readMs = Math.round(performance.now() - readStarted);
        timing.readMs += readMs;
        await this.ensureCredential(conn, peer);
        if (conn.peer !== peer || conn.status !== 'connected') return;
        if (!drained || !drained.entries || drained.entries.length === 0) break;
        const batch = { ...drained, nodeId };

        // Ingest into master, then release on the slave — in that order.
        const ids: string[] = batch.entries.map((entry: { id: string }) => entry.id);
        const pending = new Set(ids);
        if (ids.length > limit || pending.size !== ids.length) throw new Error('Invalid replication page size or repeated IDs');
        offered += ids.length;
        if (!sweepMadeProgress(seen, ids)) {
          throw new Error(`Replication stalled: ${ids.length} oldest entries remain pending after ingestion; inspect master sync errors`);
        }
        for (const id of ids) seen.add(id);

        // `drainBuffer` used to mark entries synced before returning them,
        // so anything that went wrong from here on lost the data on both
        // sides while this loop logged the failure at debug level.
        const ingestStarted = performance.now();
        const result = await this.syncService.receiveBatch(batch);
        const ingestMs = Math.round(performance.now() - ingestStarted);
        timing.ingestMs += ingestMs;
        if (conn.peer !== peer || conn.status !== 'connected') return;
        if (result.cancelled) {
          // A successful SQL prefix rolled back too. Do not re-drain that same
          // page, acknowledge anything, or override cancellation in this sweep.
          conn.nextPullRows = Math.max(1, Math.floor(ids.length / 2));
          throw new Error(`Replication stalled: PostgreSQL cancelled a page of ${ids.length} (57014). Next pull limit: ${conn.nextPullRows}`);
        }
        const outcome = {
          accepted: result.acceptedIds ?? [], duplicates: result.duplicateIds ?? [],
          discarded: result.discardedIds ?? [], failed: result.failedIds ?? [],
        };
        const delivered = deliveredIds(outcome);
        if (!delivered.length) throw new Error(`Replication stalled: no durable outcome for ${ids.length} entries`);
        // Validate against this page before sending any IDs to the source.
        for (const id of [...delivered, ...outcome.failed]) {
          if (!pending.delete(id)) throw new Error('Conflicting replication outcome or unknown entry ID');
        }
        if (pending.size) throw new Error('Incomplete replication outcome');
        const receipt = result.receiptVersion === 1 ? {
          version: 1 as const, committedIds: result.committedIds ?? [], discardedIds: outcome.discarded,
        } : undefined;
        const groups = receiptGroups(delivered, receipt);
        await this.ensureCredential(conn, peer);
        if (conn.peer !== peer || conn.status !== 'connected') return;
        const ackStarted = performance.now();
        const ack = await syncProxy.ackDrained({ ids: delivered, ...(receipt && { receipt }) });
        if (conn.peer !== peer || conn.status !== 'connected') return;
        if (ack?.released !== delivered.length) throw new Error('Replication stalled: source did not confirm the entire release');
        const ackMs = Math.round(performance.now() - ackStarted);
        timing.ackMs += ackMs;
        timing.pages++;
        timing.largestPage = Math.max(timing.largestPage, ids.length);
        totalPulled += ack.released;
        conn.lastPullAt = Date.now();
        if (outcome.failed.length) throw new Error(`Replication stalled: ${outcome.failed.length} entries still pending`);
        const transaction = result.metricTransaction;
        if (transaction) {
          timing.freshMetricPages++;
          timing.metricStatementsMs += Math.round(transaction.statementsMs);
          timing.metricFinishMs += Math.round(transaction.finishMs);
        }
        const fresh = groups.committed.length === limit && outcome.accepted.length === limit;
        commitBoundPages = limit === targetRows && ids.length === limit && fresh &&
          commitBoundMetrics(batch.entries, ingestMs, transaction, this.heartbeatInterval) ? commitBoundPages + 1 : 0;
        // A replay can recover the baseline, but cannot demonstrate extra
        // throughput. Only a fresh, fully committed page can do that.
        if (targetRows === baseline && limit === targetRows && ids.length === limit) {
          conn.nextPullRows = nextConfirmedPull(limit, batch.entries, readMs + ackMs, ingestMs,
            groups.committed.length === limit && (limit < CONTROLLER_PAGE_ROWS || outcome.accepted.length === limit),
            this.heartbeatInterval);
        }
        conn.lastPullError = null;
        if (offered >= 10_000) break;
      }

      if (conn.peer !== peer || conn.status !== 'connected') return;
      conn.lastPullError = null;

      if (totalPulled > 0) {
        // How long it took, and how many heartbeats it outlasted: a pull that
        // skips sweeps is a master ingesting slower than it is asked to.
        this.logger.info(
          {
            host: conn.config.host,
            port: conn.config.port,
            entries: totalPulled,
            ...timing,
            ms: Date.now() - pull.startedAt,
            sweepsSkipped: pull.sweepsSkipped,
          },
          'Sync data pulled from slave'
        );
      }
    } catch (err) {
      if (conn.peer !== peer || conn.status !== 'connected') return;
      // A lost ack or oversized transport response must not pin the peer at
      // an expanded request size. Preserve any stricter SQL backoff.
      if ((conn.nextPullRows ?? 0) > CONTROLLER_PAGE_ROWS) conn.nextPullRows = CONTROLLER_PAGE_ROWS;
      if (isConnectionGone(err)) void this.connectionLost(`${conn.config.host}:${conn.config.port}`, conn, err);
      // Same rule as the status read beside it: once at warn, quietly after,
      // cleared on success. A pull that keeps failing is a backlog that keeps
      // growing, and the column showing the backlog cannot say why.
      const message = (err as Error).message;
      if (conn.lastPullError !== message) {
        conn.lastPullError = message;
        this.logger.warn(
          { host: conn.config.host, port: conn.config.port, error: message },
          'Sync pull failed — the node\'s buffer will keep growing until it succeeds',
        );
      } else {
        this.logger.debug(
          { host: conn.config.host, error: message },
          'Sync pull still failing'
        );
      }
    } finally {
      // Only our own turn: after a reconnect the field may already hold the
      // pull on the new peer.
      if (conn.pull === pull) conn.pull = null;
    }
  }
}
