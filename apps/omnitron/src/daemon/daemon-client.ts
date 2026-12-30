/**
 * DaemonClient — Netron RPC client for CLI and internal use
 *
 * Implements IDaemonService interface directly — all methods are
 * callable on the client itself, no intermediate `.invoke()` or `.daemon()`.
 *
 * For other services (OmnitronProject, OmnitronSystemInfo, etc.),
 * use `client.service<T>(name)` which returns a typed Netron proxy.
 *
 * Usage:
 *   const client = createDaemonClient();
 *
 *   // IDaemonService methods — directly on client
 *   const apps = await client.list();
 *   const status = await client.status();
 *   await client.stopApp({ name: 'main' });
 *
 *   // Other services — via typed proxy
 *   const project = await client.service<IProjectRpcService>('OmnitronProject');
 *   const stacks = await project.listStacks({ project: 'omni' });
 */

import { UnixSocketTransport } from '@omnitron-dev/titan/netron/transport/unix';
import { TcpTransport } from '@omnitron-dev/titan/netron/transport/tcp';
import { RpcConnection, withRpcDeadline } from './rpc-connection.js';
import { getEnv } from '../shared/env-config.js';
import type {
  IDaemonService,
  ProcessInfoDto,
  DaemonStatusDto,
  AggregatedMetricsDto,
  AggregatedHealthDto,
  LogEntryDto,
  AppDiagnosticsDto,
} from '../shared/dto/services.js';
import { DAEMON_SERVICE_ID, DEFAULT_SOCKET_PATH, DEFAULT_DAEMON_CONFIG } from '../config/defaults.js';
import { PidManager } from './pid-manager.js';
import { expandPath } from '../shared/paths.js';

const CLI_REQUEST_TIMEOUT = 60_000;

/**
 * Ceiling for `isReachable()`, independent of the request timeout.
 *
 * A daemon that is going to answer answers a `ping` in milliseconds over a
 * unix socket. Five seconds is generous; what it must never be is "however
 * long this command is willing to wait for its actual work".
 */
const REACHABILITY_TIMEOUT = 5_000;

/**
 * Why a daemon did not answer.
 *
 * Three different situations, three different things for an operator to do,
 * and the CLI reported all of them as "Daemon is not running" — advice that
 * is right for one of them and actively misleading for the other two.
 */
export type DaemonAbsence =
  /** No pid file: nothing has been started. `omnitron up`. */
  | { kind: 'stopped' }
  /** A pid file pointing at a process that no longer exists: it crashed. */
  | { kind: 'stale'; pid: number }
  /** Alive, and did not answer in time. Usually busy; wait or investigate. */
  | { kind: 'silent'; pid: number; waitedMs: number }
  /** The pid file could not be read, so the question stays open. */
  | { kind: 'unknown'; reason: string };

export { LONG_REQUEST_TIMEOUT } from '../shared/dto/services.js';

/**
 * Whether an error is the client giving up rather than the operation failing.
 *
 * The distinction matters more than it looks: the daemon does not cancel
 * anything when the caller stops waiting, so a timeout leaves the operation
 * running with its outcome unknown. Reporting that as a failure is worse
 * than reporting nothing, because an operator acts on it — rolling back
 * something that is in the middle of working.
 */
export function isRequestTimeout(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown };

  // The code is the answer whenever there is one.
  if (e.code === 408 || e.code === 'REQUEST_TIMEOUT') return true;
  if (e.code !== undefined && e.code !== null) return false;

  // Only an error that arrived WITHOUT a code — serialised across a boundary
  // that dropped it — falls back to its wording. Reading the text of a coded
  // error would let a 500 whose message happens to mention a timeout be
  // reported as "we stopped waiting", which is the opposite conclusion: one
  // says the operation may still be running, the other that it failed.
  return typeof e.message === 'string' && e.message.includes('timed out after');
}

// =============================================================================
// DaemonClient — Unix socket (local CLI ↔ daemon)
// =============================================================================

export class DaemonClient implements IDaemonService {
  private readonly connection: RpcConnection;
  private proxy: IDaemonService | null = null;

  constructor(socketPath: string = DEFAULT_SOCKET_PATH, requestTimeout: number = CLI_REQUEST_TIMEOUT, connectTimeout?: number) {
    this.connection = new RpcConnection(`unix://${socketPath}`, netron => {
      netron.registerTransport('unix', () => new UnixSocketTransport());
      netron.setTransportOptions('unix', { requestTimeout, ...(connectTimeout !== undefined && { connectTimeout }) });
    }, connectTimeout === undefined ? {} : { connectTimeout });
  }

  private async ensureConnected(): Promise<void> {
    this.proxy = await this.service<IDaemonService>(DAEMON_SERVICE_ID);
  }

  /** Retain this handle across backend replacements; failed calls are never replayed. */
  async service<T>(serviceName: string): Promise<T> {
    return this.connection.service<T>(serviceName);
  }

  // ---------------------------------------------------------------------------
  // IDaemonService — delegated to Netron proxy
  // ---------------------------------------------------------------------------

  async startApp(data: { name: string }): Promise<ProcessInfoDto> {
    await this.ensureConnected();
    return this.proxy!.startApp(data);
  }

  async startAll(): Promise<ProcessInfoDto[]> {
    await this.ensureConnected();
    return this.proxy!.startAll();
  }

  async stopApp(data: Parameters<IDaemonService['stopApp']>[0]): ReturnType<IDaemonService['stopApp']> {
    await this.ensureConnected();
    return this.proxy!.stopApp(data);
  }

  async stopAll(data: { force?: boolean }): Promise<{ count: number }> {
    await this.ensureConnected();
    return this.proxy!.stopAll(data);
  }

  async restartApp(data: { name: string }): Promise<ProcessInfoDto> {
    await this.ensureConnected();
    return this.proxy!.restartApp(data);
  }

  async restartAfterChange(data: Parameters<IDaemonService['restartAfterChange']>[0]): ReturnType<IDaemonService['restartAfterChange']> {
    await this.ensureConnected();
    return this.proxy!.restartAfterChange(data);
  }

  async restartAll(): Promise<ProcessInfoDto[]> {
    await this.ensureConnected();
    return this.proxy!.restartAll();
  }

  async reloadApp(data: { name: string }): Promise<ProcessInfoDto> {
    await this.ensureConnected();
    return this.proxy!.reloadApp(data);
  }

  async list(options?: { workspaces?: boolean }): Promise<ProcessInfoDto[]> {
    await this.ensureConnected();
    return this.proxy!.list(options);
  }

  async attestApplicationOwner(data: import('../shared/dto/backend.js').ApplicationOwnerObservation) {
    await this.ensureConnected();
    return this.proxy!.attestApplicationOwner(data);
  }

  async inspectInstalledArtifacts(data: { names: string[] }) {
    await this.ensureConnected();
    return this.proxy!.inspectInstalledArtifacts(data);
  }

  async getApp(data: Parameters<IDaemonService['getApp']>[0]): Promise<ProcessInfoDto> {
    await this.ensureConnected();
    return this.proxy!.getApp(data);
  }

  async status(): Promise<DaemonStatusDto> {
    await this.ensureConnected();
    return this.proxy!.status();
  }

  async getMetrics(data: { name?: string }): Promise<AggregatedMetricsDto> {
    await this.ensureConnected();
    return this.proxy!.getMetrics(data);
  }

  async getHealth(data: { name?: string }): Promise<AggregatedHealthDto> {
    await this.ensureConnected();
    return this.proxy!.getHealth(data);
  }

  async getLogs(data: { name?: string; lines?: number }): Promise<LogEntryDto[]> {
    await this.ensureConnected();
    return this.proxy!.getLogs(data);
  }

  async scale(data: { name: string; instances: number; process?: string }): Promise<ProcessInfoDto> {
    await this.ensureConnected();
    return this.proxy!.scale(data);
  }

  async ping(): Promise<{ uptime: number; version: string; pid: number }> {
    await this.ensureConnected();
    return this.proxy!.ping();
  }

  async shutdown(data: { force?: boolean }): Promise<{ success: boolean }> {
    await this.ensureConnected();
    return this.proxy!.shutdown(data);
  }

  async reloadConfig(): Promise<{ success: boolean }> {
    await this.ensureConnected();
    return this.proxy!.reloadConfig();
  }

  async setMetricsEnabled(data: { name?: string; enabled: boolean }): Promise<{ success: boolean }> {
    await this.ensureConnected();
    return this.proxy!.setMetricsEnabled(data);
  }

  async inspect(data: { name: string }): Promise<AppDiagnosticsDto> {
    await this.ensureConnected();
    return this.proxy!.inspect(data);
  }

  async getDependencyGraph(data: { name: string }): Promise<{
    nodes: Array<{ id: string; label?: string; type?: string }>;
    edges: Array<{ from: string; to: string; type?: 'dependency' | 'parent' }>;
  } | null> {
    await this.ensureConnected();
    return this.proxy!.getDependencyGraph(data);
  }

  async exec(data: { name: string; service: string; method: string; args: unknown[] }): Promise<unknown> {
    await this.ensureConnected();
    return this.proxy!.exec(data);
  }

  async getEnv(data: { name: string }): Promise<Record<string, string>> {
    await this.ensureConnected();
    return this.proxy!.getEnv(data);
  }

  async revealEnv(data: { name: string }): Promise<Record<string, string>> {
    await this.ensureConnected();
    return this.proxy!.revealEnv(data);
  }

  async enableWatch(data: { apps?: string[] }): ReturnType<IDaemonService['enableWatch']> {
    await this.ensureConnected();
    return this.proxy!.enableWatch(data);
  }

  async disableWatch(): Promise<{ success: boolean }> {
    await this.ensureConnected();
    return this.proxy!.disableWatch();
  }

  async getWatchStatus(): ReturnType<IDaemonService['getWatchStatus']> {
    await this.ensureConnected();
    return this.proxy!.getWatchStatus();
  }

  async inspectSourceWatch(data: { name: string }): ReturnType<IDaemonService['inspectSourceWatch']> {
    await this.ensureConnected();
    return this.proxy!.inspectSourceWatch(data);
  }

  async suspendSourceWatch(data: Parameters<IDaemonService['suspendSourceWatch']>[0]): ReturnType<IDaemonService['suspendSourceWatch']> {
    await this.ensureConnected();
    return this.proxy!.suspendSourceWatch(data);
  }

  async resumeSourceWatch(data: Parameters<IDaemonService['resumeSourceWatch']>[0]): ReturnType<IDaemonService['resumeSourceWatch']> {
    await this.ensureConnected();
    return this.proxy!.resumeSourceWatch(data);
  }

  // ---------------------------------------------------------------------------
  // Connection management
  // ---------------------------------------------------------------------------

  /** Delegate to the diagnostic probe so callers can also distinguish a stopped daemon from a silent one. */
  async isReachable(): Promise<boolean> {
    return (await this.whyUnreachable()) === null;
  }

  /**
   * Why the daemon did not answer — or `null` when it did.
   *
   * `isReachable()` answers a three-state question with a boolean and throws
   * the interesting state away. Twenty-five commands then printed "Daemon is
   * not running", which is one of three things this can mean and the only one
   * that tells the operator to start it. The other two are a daemon that IS
   * running and has not answered in five seconds — during a stack boot, say,
   * where the right advice is to wait — and a pid file left behind by a
   * daemon that crashed, where the right advice is to clean it up.
   *
   * `status.ts` has drawn this distinction all along, in its own copy, for
   * itself. This puts it where the question is asked so every caller gets it.
   */
  async whyUnreachable(): Promise<DaemonAbsence | null> {
    try {
      await withRpcDeadline(this.ping(), REACHABILITY_TIMEOUT, 'daemon did not answer');
      return null;
    } catch (err) {
      return this.diagnoseAbsence(err as Error);
    }
  }

  /**
   * Read the pid file to tell a stopped daemon from a silent one.
   *
   * Deliberately not a second reachability probe: the socket has already had
   * its five seconds. This asks the operating system a different question —
   * does the process exist — whose answer the socket cannot give.
   */
  private diagnoseAbsence(err: Error): DaemonAbsence {
    try {
      const pid = new PidManager(this.resolvePidFile()).readPid();
      if (pid === null) return { kind: 'stopped' };
      if (!PidManager.isProcessAlive(pid)) return { kind: 'stale', pid };
      return { kind: 'silent', pid, waitedMs: REACHABILITY_TIMEOUT };
    } catch {
      // The pid file is unreadable. That is not evidence either way, and
      // saying "not running" here would be the same guess in new clothes.
      return { kind: 'unknown', reason: err.message };
    }
  }

  /**
   * Where this daemon's pid file lives.
   *
   * Its own method so the diagnosis above can be exercised against a pid file
   * a test controls. Inlined, the only way to reach `diagnoseAbsence` was to
   * have a real daemon in a real state — which is to say, not at all.
   */
  protected resolvePidFile(): string {
    return expandPath(DEFAULT_DAEMON_CONFIG.pidFile);
  }

  async disconnect(): Promise<void> {
    await this.connection.disconnect();
  }
}

// =============================================================================
// RemoteDaemonClient — TCP (cross-server fleet communication)
// =============================================================================

export class RemoteDaemonClient {
  private readonly connection: RpcConnection;

  constructor(host: string, port: number, requestTimeout?: number) {
    this.connection = new RpcConnection(`tcp://${host}:${port}`, netron => {
      netron.registerTransport('tcp', () => new TcpTransport());
      if (requestTimeout !== undefined) netron.setTransportOptions('tcp', { requestTimeout });
    });
  }

  async service<T>(serviceName: string): Promise<T> {
    return this.connection.service<T>(serviceName);
  }

  async ping(): Promise<{ uptime: number; version: string; pid: number }> {
    const daemon = await this.service<IDaemonService>(DAEMON_SERVICE_ID);
    return daemon.ping();
  }

  /** Probe the remote daemon independently of the timeout for application operations. */
  async isReachable(): Promise<boolean> {
    try {
      await withRpcDeadline(this.ping(), REACHABILITY_TIMEOUT, 'daemon did not answer');
      return true;
    } catch {
      return false;
    }
  }

  async disconnect(): Promise<void> {
    await this.connection.disconnect();
  }
}

// =============================================================================
// Factory functions
// =============================================================================

export function createDaemonClient(socketPath?: string, requestTimeout?: number, connectTimeout?: number): DaemonClient {
  return new DaemonClient(socketPath ?? getEnv().OMNITRON_SOCKET ?? DEFAULT_SOCKET_PATH, requestTimeout, connectTimeout);
}

export function createRemoteDaemonClient(host: string, port: number, requestTimeout?: number): RemoteDaemonClient {
  return new RemoteDaemonClient(host, port, requestTimeout);
}
