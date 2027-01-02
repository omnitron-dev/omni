import { retiringRuntimePids } from './runtime-update-processes.js';
import { RecoveryMutation, RecoveryBusyError, observeRecoveryState } from './recovery-state.js';
import { BackendRecoveryMonitor } from './backend-recovery-monitor.js';
import { checkBackendCandidate, type BackendArtifact } from './backend-candidate.js';
import { fileURLToPath } from 'node:url';
/**
 * OmnitronDaemon — The daemon IS a Titan Application
 *
 * Bootstraps via Application.create(), uses Nexus DI, and registers four
 * Netron transport servers:
 *
 * 1. Unix socket (local) — CLI <-> daemon RPC. High-performance, secure.
 * 2. TCP (remote) — omnitron <-> omnitron fleet communication.
 * 3. HTTP (webapp) — serves Omnitron Console SPA + Netron RPC on port 9800.
 * 4. WebSocket — real-time event push to webapp clients.
 *
 * Architecture completion:
 *   - InfrastructureGate: apps wait for infra before starting
 *   - titan-scheduler: replaces bare setInterval calls
 *   - titan-health: custom health indicators (Docker, apps, memory, event loop)
 *   - Typed events: domain events broadcast via WebSocket
 *   - RBAC: role-based access on all RPC endpoints (admin/operator/viewer)
 *   - Config resolution: secrets + env-aware injection into apps
 */

import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { restartConfigurationDigest } from '../project/runtime-restart.js';
import { directPairConfiguration } from '../shared/dto/runtime-update.js';
import type { RuntimeRestartConfiguration, RuntimeRestartReview, RuntimeRestartPrepareRequest } from '../shared/dto/runtime-update.js';
import type { OperationReceipt } from '../shared/dto/execution-operations.js';
import { Application, ShutdownReason, ShutdownPriority, ApplicationEvent } from '@omnitron-dev/titan';
import { describeError } from '@omnitron-dev/titan/diagnostics';
import { UnixSocketTransport } from '@omnitron-dev/titan/netron/transport/unix';
import { TcpTransport } from '@omnitron-dev/titan/netron/transport/tcp';
import { TransportRequestLimiter } from '@omnitron-dev/titan/netron';
import { HttpTransport } from '@omnitron-dev/titan/netron/transport/http';
import { WebSocketTransport } from '@omnitron-dev/titan/netron/transport/websocket';
import { LOGGER_SERVICE_TOKEN, type ILoggerModule, type ILogger } from '@omnitron-dev/titan/module/logger';
import { SCHEDULER_SERVICE_TOKEN, type SchedulerService } from '@omnitron-dev/titan-scheduler';
import { HEALTH_SERVICE_TOKEN as TITAN_HEALTH_TOKEN, type IHealthService } from '@omnitron-dev/titan-health';
import type { TelemetryRelayService } from '@omnitron-dev/titan-telemetry-relay';

import os from 'node:os';
import { isLoopbackHost, assertSafeNetworkPublication } from './network-publication.js';
export { isLoopbackHost } from './network-publication.js';
import type { IEcosystemConfig, IDaemonConfig } from '../config/types.js';
import { CLI_VERSION, DEFAULT_DAEMON_CONFIG, OMNITRON_HOME } from '../config/defaults.js';
import { createDaemonModule, getDaemonLogStream, getDaemonErrorStream, getDaemonLogCollectorStream } from './daemon.module.js';
import { DaemonRpcService } from './daemon.rpc-service.js';
import { AuthRpcService } from '../services/auth.rpc-service.js';
import { LogsRpcService } from '../services/log-collector.rpc-service.js';
import { EventBroadcasterService } from '../services/event-broadcaster.service.js';
import { EventBroadcasterRpcService } from '../services/event-broadcaster.rpc-service.js';
import { ProjectRpcService } from '../services/project.rpc-service.js';
import type { ProjectService } from '../services/project.service.js';
import { SyncService } from '../services/sync.service.js';
import { SyncRpcService } from '../services/sync.rpc-service.js';
import { SystemInfoService } from '../services/system-info.service.js';
import { SystemInfoRpcService } from '../services/system-info.rpc-service.js';
import { PidManager } from './pid-manager.js';
import { readColdBatch } from '../project/cold-stack-start.js';
import { WebappService } from '../webapp/webapp.service.js';
import { readSavedDaemonConfig } from '../config/saved.js';
import { RuntimeObservationPending } from './runtime-observation.js';
import { prepareDaemonDatabase } from './database-startup.js';
import type { OrchestratorControl as OrchestratorService } from '../orchestrator/execution-contract.js';
import type { WatchedApplication } from '../shared/dto/services.js';
import { InfrastructureService } from '../infrastructure/infrastructure.service.js';
import { resolveInfrastructureDefinition } from '../infrastructure/infrastructure-definition.js';
import type { InfrastructureGate } from '../infrastructure/infrastructure-gate.js';
import { DockerHealthIndicator } from '../monitoring/docker-health.indicator.js';
import { initialHostWithoutDocker } from './initial-docker.js';
import { AppHealthIndicator } from '../monitoring/app-health.indicator.js';
import { EventLoopWatch } from '../monitoring/event-loop-watch.js';
import { EventLoopStallIndicator } from '../monitoring/event-loop-stall.indicator.js';
import { runtimeDiagnostics } from '../monitoring/runtime-diagnostics.js';
import { registerDaemonJobs } from './daemon-scheduler.js';
import { METRICS_SERVICE_TOKEN as TITAN_METRICS_TOKEN, METRICS_STORAGE_TOKEN, type IMetricsService, PostgresMetricsStorage, parseMaxAge } from '@omnitron-dev/titan-metrics';
import type { LogManager } from '../monitoring/log-manager.js';
import type { StateStore } from './state-store.js';
import type { AuthService } from '../services/auth.service.js';
import type { LogCollectorService } from '../services/log-collector.service.js';
import type { FleetService } from '../services/fleet.service.js';
import type { AlertService } from '../services/alert.service.js';
import type { HealthCheckService } from '../services/health-check.service.js';
import type { TraceCollectorService } from '../services/trace-collector.service.js';
import type { BackupService } from '../services/backup.service.js';
import {
  ORCHESTRATOR_TOKEN,
  LOG_MANAGER_TOKEN,
  STATE_STORE_TOKEN,
  OMNITRON_DB_TOKEN,
  AUTH_SERVICE_TOKEN,
  LOG_COLLECTOR_TOKEN,
  FLEET_SERVICE_TOKEN,
  ALERT_SERVICE_TOKEN,
  HEALTH_CHECK_SERVICE_TOKEN,
  DISCOVERY_SERVICE_TOKEN,
  KUBERNETES_SERVICE_TOKEN,
  PIPELINE_SERVICE_TOKEN,
  TRACE_COLLECTOR_TOKEN,
  BACKUP_SERVICE_TOKEN,
  SECRETS_SERVICE_TOKEN,
  AUDIT_SERVICE_TOKEN,
  DAEMON_STATE_STORE_TOKEN,
  TELEMETRY_RELAY_TOKEN,
  DEPLOY_SERVICE_TOKEN,
  INFRASTRUCTURE_GATE_TOKEN,
  PROJECT_SERVICE_TOKEN,
  SYNC_SERVICE_TOKEN,
} from '../shared/tokens.js';
import {
  APP_EVENTS,
  INFRA_EVENTS,
  DAEMON_EVENTS,
  PROJECT_EVENTS,
  STACK_EVENTS,
  NODE_EVENTS,
  type AppStartedEvent,
  type AppCrashedEvent,
  type AppRestartingEvent,
  type InfraReadyEvent,
  type InfraFailedEvent,
  type ProjectAddedEvent,
  type ProjectRemovedEvent,
  type StackStartedEvent,
  type StackStoppedEvent,
  type StackErrorEvent,
} from '../shared/events.js';
import { JWT_SERVICE_TOKEN, type IJWTService } from '@omnitron-dev/titan-auth';
import {
  AuthenticationManager,
  AuthorizationManager,
} from '@omnitron-dev/titan/netron/auth';
import { createAuthContextWrapper } from '../services/auth-context.js';
import { createDaemonTokenValidator, createDaemonPrincipalValidator } from '../services/daemon-authority.js';
import { ROLES } from '../shared/roles.js';
import { expandPath } from '../shared/paths.js';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { connectExecutionOwner } from './execution-launcher.js';
import type { ExecutionClient } from './execution-client.js';
import { backendConfigurationDigest, type BackendHandoffState, type BackendHandoffAdmission } from './backend-handoff-types.js';
import type { BackendHandoffReview } from './backend-recovery-journal.js';
import type { ExecutionSnapshot } from './execution-host.js';
import type { BackendRuntimeStatus } from '../shared/dto/backend.js';
import { BackendRpcService } from './backend.rpc-service.js';
import { startBackendControl } from './backend-control.js';
import { withControlDeadline } from './private-control-client.js';
import { RuntimeBackupWindow, type BackupWindowRequest } from './runtime-backup-window.js';
import { Errors } from '@omnitron-dev/titan/errors';

/**
 * Deadline for a request on the daemon's unix socket.
 *
 * Same value as `CLI_REQUEST_TIMEOUT` in `daemon-client.ts`: one number for
 * one socket, stated by both ends rather than inherited from a default meant
 * for wire requests.
 */
const DAEMON_SOCKET_REQUEST_TIMEOUT = 60_000;


export interface DaemonStartOptions {
  /** Trusted in-process data owner. Never loaded from deployment input or project configuration. */
  migrationOwner?: import('../project/preserved-owner.js').DataOwnerRegistration;
  /** Internal, private checkpoint from a drained controller; never supplied by an application. */
  backendHandoff?: BackendHandoffState;
  /** Enable file watching — restarts apps on source file changes */
  watch?: boolean;
  /** Only watch these apps (default: all enabled apps) */
  watchApps?: string[];
  /** Skip infrastructure provisioning (Docker containers) */
  noInfra?: boolean;
  /** Disable file watching even if explicitly requested */
  noWatch?: boolean;
}

/**
 * Where the daemon listens. The default is loopback; anything the operator
 * writes is passed through literally, `0.0.0.0` included.
 *
 * Exported so the two call sites below and the tests agree on one
 * definition. They previously each carried their own copy of
 * `host !== '0.0.0.0' ? host : '127.0.0.1'`, which is how the two of them
 * plus the config default managed to disagree about what the default was.
 */
export function resolveBindHost(configured: string | undefined): string {
  return configured ?? '127.0.0.1';
}

/**
 * Where a daemon binds its fleet TCP transport.
 *
 * A master follows `daemon.host`, whose default is loopback — the safe answer
 * for the machine an operator is sitting at.
 *
 * A slave cannot use that default, because being reachable is the whole of
 * what a slave is for: the master dials it to check its health and to pull
 * from it. Bound to loopback it is a daemon nobody can see, and the console
 * shows it as offline for ever with no way to tell it from a machine that is
 * genuinely down.
 *
 * It was exactly that, and by a longer route than a wrong default. The
 * generated slave config carried `daemon: { host: '0.0.0.0', … }` — and
 * `IEcosystemConfig`, the schema of the file it was written into, has no
 * `daemon` key; the daemon boots from `~/.omnitron/config.json`, which until
 * now could not carry one either. So the setting was written, ignored, and
 * every provisioned slave would have bound 127.0.0.1.
 *
 * An explicit `host` still wins, for an operator who wants one interface.
 */
export function fleetBindHostFor(dc: { role?: string; host?: string }): string {
  if (dc.role === 'slave') return dc.host ?? '0.0.0.0';
  return resolveBindHost(dc.host);
}

export { effectiveBindHost } from '../config/saved.js';

/**
 * Where a daemon binds the surfaces that exist to serve a console: the Netron
 * HTTP RPC and the WebSocket.
 *
 * A master follows `daemon.host`, like everything else. A slave does not,
 * because on a slave that knob is published for a different reason: a fleet
 * node has to bind its TCP transport somewhere the master can reach, and a
 * generated slave config therefore says `0.0.0.0`. The same value then
 * published two more surfaces — an authentication endpoint and a WebSocket
 * one that has no rate limit available to it — and a slave serves no console,
 * so nothing dials either. They were cost without benefit, on a machine whose
 * whole point is being somewhere else.
 */
export function consoleBindHostFor(dc: { role?: string; host?: string }): string {
  return dc.role === 'slave' ? '127.0.0.1' : resolveBindHost(dc.host);
}

/**
 * Is the daemon still accepting the password its own migration seeded?
 * A failed check cannot authorize external ingress.
 */
async function isSeededAdminPasswordInUse(
  app: Application,
  logger: { warn: (o: object, m: string) => void },
): Promise<boolean> {
  try {
    const auth = await app.container.resolveAsync<AuthService>(AUTH_SERVICE_TOKEN);
    return await auth.isUsingSeededAdminPassword();
  } catch (err) {
    logger.warn(
      { err: (err as Error).message },
      'Could not check whether the seeded admin password is still in use',
    );
    throw err;
  }
}

/**
 * The address other fleet nodes should dial to reach this one.
 *
 * `peer.address` is not decoration: `leader-election.ts` calls `requestVote`
 * and `leaderHeartbeat` against it. A node bound to `0.0.0.0` therefore may
 * not advertise `0.0.0.0` (not routable) — and must not advertise
 * `127.0.0.1` either, which is what it did: every other node in the fleet
 * resolves that to itself, so votes and heartbeats meant for the leader go
 * to the sender's own loopback. A wrong answer of the right shape.
 *
 * When the bind address says nothing about reachability, take the first
 * non-internal IPv4 the host has. Loopback remains the honest answer only
 * when there is genuinely nothing else — a single-host deployment, where
 * no other node can reach this one regardless.
 */
export function advertisedAddress(bindHost: string | undefined): string {
  if (bindHost && bindHost !== '0.0.0.0' && bindHost !== '::') return bindHost;

  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return '127.0.0.1';
}

export class OmnitronDaemon {
  private app: Application | null = null;
  private pidManager: PidManager | null = null;
  /** Port this daemon serves `/netron/invoke` on; advertised to fleet peers. */
  private rpcHttpPort: number | null = null;

  /** Last boot/reload configuration, which may come from a registered project outside CWD. */
  private watchConfig: IEcosystemConfig | null = null;
  private infraService: InfrastructureService | null = null;
  private eventLoopWatch: EventLoopWatch | null = null;
  private eventBroadcaster: EventBroadcasterService | null = null;
  private syncService: SyncService | null = null;
  private nodeManagerService: import('../services/node-manager.service.js').NodeManagerService | null = null;
  private slaveConnector: import('../cluster/slave-connector.js').SlaveConnector | null = null;
  private meshHandle: import('../cluster/mesh.js').MeshHandle | null = null;
  private ownerAdmissionProof?: { key: string; build: Promise<import('../shared/build-stamp.js').BuildStamp> } | undefined;
  private kernelRollouts?: import('../services/kernel-rollout.service.js').KernelRolloutService;
  private nodeManagerRpcService: import('../services/node-manager.rpc-service.js').NodeManagerRpcService | null = null;
  private terminalRpcService: import('../services/terminal.rpc-service.js').TerminalRpcService | null = null;
  private ownerRecovery: import('../owner-recovery/authority.js').OwnerRecoveryAuthority | null = null;
  private fileNode: import('../files/file-node.js').FileNode | null = null;
  private filesRpcService: import('../files/files.rpc-service.js').FilesRpcService | null = null;
  private pipelineService: import('../services/pipeline.service.js').PipelineService | null = null;
  private flowRuntime: import('../flows/flow-runtime.js').FlowRuntime | null = null;
  private backupWindow: RuntimeBackupWindow | null = null;

  /**
   * The live record of release builds this daemon is running.
   *
   * Held on the daemon rather than in the container because it is the state
   * of work in progress: a build that a restart kills leaves a release
   * directory with no manifest, and that — not this — is the durable trace.
   */
  private releaseService: import('../services/release.service.js').ReleaseService | null = null;
  private backupService: BackupService | null = null;
  private projectService: ProjectService | null = null;
  private systemWorkerManager: import('../workers/system-worker-manager.js').SystemWorkerManager | null = null;
  /** Everything the health-monitor worker needs to be spawned again. */
  private healthWorkerSpawn: (() => Promise<void>) | null = null;
  private healthWorkerRestartTimer: NodeJS.Timeout | null = null;
  private healthWorkerRestartAttempts = 0;
  /** The startup budget the worker is given, so a failure can name it. */
  private healthWorkerStartupTimeout = 0;
  /** In-daemon check timer, armed only while the worker is down. */
  private fallbackNodeCheckTimer: NodeJS.Timeout | null = null;
  /** Latched when shutdown begins, before any asynchronous cleanup. */
  private isShuttingDown = false;
  /** app.stop() owns its task pass; only app.shutdown() may be joined here. */
  private shutdownRequested = false;
  private readonly startupAbort = new AbortController();
  private startupWork: Promise<void> | null = null;
  private healthMonitorStartup: Promise<void> | null = null;
  private leaderElection: import('../cluster/leader-election.js').LeaderElection | null = null;
  private clusterDb?: import('kysely').Kysely<unknown>;
  private configSyncService: any = null;
  private metricsServer: import('../observability/index.js').MetricsServer | null = null;
  private metricsBridge: import('../observability/index.js').MetricsBridge | null = null;
  private metricSampling?: ReturnType<typeof registerDaemonJobs>;
  private dc: IDaemonConfig = DEFAULT_DAEMON_CONFIG;
  private webapp: WebappService | null = null;
  private execution: ExecutionClient | null = null;
  private handingOffBackend = false;
  private preparingBackend = false;
  private storageAdmission?: import('../infrastructure/storage-admission.js').StorageAdmission;
  private backendAdmitted = true;
  private stopApplicationsOnExit = false;
  private backendControl: Awaited<ReturnType<typeof startBackendControl>> | null = null;
  private recoveryMonitor: BackendRecoveryMonitor | null = null;
  private consoleStartup: BackendRuntimeStatus['consoleStartup'];
  private runtimeRestartAdmission: { digest: string; request: RuntimeRestartPrepareRequest; ready: Promise<RuntimeRestartConfiguration> } | null = null;
  private rollbackHold: { digest: string; attempt: string; timer: NodeJS.Timeout } | null = null;
  private readSupervision: (() => BackendRuntimeStatus['supervision']) | undefined;
  private get supervision(): BackendRuntimeStatus['supervision'] { return this.readSupervision?.(); }

  /** Daemon config accessor for external use (e.g., DaemonRpcService) */
  get daemonConfig(): IDaemonConfig { return this.dc; }

  async startConsole(options: { force?: boolean; temporary?: boolean }) {
    if (!this.webapp || this.isShuttingDown || this.preparingBackend || this.handingOffBackend)
      throw Error('The serving daemon is unavailable for Console publication');
    const result = await this.webapp.start(options);
    if (this.consoleStartup) this.consoleStartup = { ...this.consoleStartup, state: 'ready', reason: null };
    runtimeDiagnostics.resolve('runtime.console-startup');
    return result;
  }

  private assertBackendReady(): void {
    if (!this.backendAdmitted) throw Errors.unavailable('Omnitron backend', 'The replacement is restoring its checkpoint; retry after readiness');
  }

  private assertStorageReady(): void {
    this.assertBackendReady();
    if (this.isShuttingDown || this.preparingBackend || this.handingOffBackend || this.runtimeRestartAdmission)
      throw Error('Storage owner is draining');
  }

  backendControlAddress(): string {
    if (!this.backendControl) throw new Error(this.backendRuntimeStatus().reason ?? 'Backend control is not ready');
    return this.backendControl.socket;
  }

  backendRuntimeStatus(): BackendRuntimeStatus {
    const owner = this.execution?.state();
    const supervision = this.supervision;
    return {
      mode: this.execution ? 'resident' : 'coupled', handoffSupported: !!this.execution,
      ...(!this.execution ? { reason: 'This daemon owns application forks and threads directly. Installing the resident owner requires one controlled application restart; hot adoption is unavailable.' } : {}),
      ...(owner ?? {}),
      ...(this.recoveryMonitor ? { recovery: this.recoveryMonitor.status() } : {}),
      ...(this.consoleStartup ? { consoleStartup: structuredClone(this.consoleStartup) } : {}),
      ...(supervision ? { supervision } : {}),
      blockers: {
        ...(this.kernelRollouts?.activeCount() ? { kernelRollouts: this.kernelRollouts.activeCount() } : {}),
        terminalSessions: this.terminalRpcService?.activeSessionCount() ?? 0,
        fileTransfers: (this.filesRpcService?.activeTransferCount() ?? 0) + (this.fileNode?.activeOperationCount() ?? 0),
        pipelineRuns: this.pipelineService?.activeRunCount() ?? 0,
        releaseBuilds: this.releaseService?.activeBuildCount ?? 0,
        ...(this.projectService?.activeReleasePreparationCount
          ? { releasePreparations: this.projectService.activeReleasePreparationCount } : {}),
        backupOperations: this.backupService?.activeOperationCount() ?? 0,
      },
    };
  }

  /** Expensive only for legacy independently supervised owners. Reuse a running
   * verification for concurrent admissions, never a previous admission result. */
  async attestApplicationOwner(expected: import('../shared/dto/backend.js').ApplicationOwnerObservation) {
    const client = this.execution;
    const { owner, epoch } = expected ?? {};
    if (!client || !owner || typeof owner.id !== 'string' || !owner.id || owner.id.length > 128 ||
        !Number.isSafeInteger(owner.pid) || owner.pid < 1 || typeof owner.startedAt !== 'string' ||
        owner.startedAt.length > 64 || !Number.isSafeInteger(epoch) || epoch < 1)
      throw new Error('Invalid resident owner observation for admission');
    const key = JSON.stringify([owner.id, owner.pid, owner.startedAt, epoch]);
    if (this.ownerAdmissionProof) {
      if (this.ownerAdmissionProof.key !== key) throw new Error('Another owner is being checked. Refresh the target before admission.');
      return this.ownerAdmissionProof.build;
    }
    const observe = async () => {
      const snapshot = await client.controlledOwnerSnapshot({ ownerId: owner.id, controllerId: client.controllerId, epoch });
      const status = snapshot.status;
      if (this.execution !== client || this.isShuttingDown || this.handingOffBackend || this.preparingBackend ||
          status.owner.id !== owner.id || status.owner.pid !== owner.pid || status.owner.startedAt !== owner.startedAt)
        throw new Error('Application owner or controller changed during admission');
      return snapshot;
    };
    const verify = async () => {
      const before = await observe();
      if (before.ownerBuild !== undefined) {
        if (!before.ownerBuild || before.ownerBuild.dirty !== false) throw new Error('Execution owner did not report a clean build');
        return before.ownerBuild;
      }
      if (!this.supervision) throw new Error('This legacy owner requires independent OS supervision to attest its framework build');
      const { attestManagedOwnerBuild } = await import('./managed-owner-build.js');
      const build = await attestManagedOwnerBuild(OMNITRON_HOME, owner);
      const after = await observe();
      if (after.ownerBuild !== undefined && (after.ownerBuild?.commit !== build.commit || after.ownerBuild?.dirty !== false))
        throw new Error('Execution owner reported a different build during native verification');
      return build;
    };
    const build = verify();
    this.ownerAdmissionProof = { key, build };
    try { return await build; }
    finally { this.ownerAdmissionProof = undefined; }
  }

  /** Read-only capture through the authenticated private controller endpoint. */
  async resumeRuntimeApplications(request: import('../project/deferred-runtime-apps.js').RuntimeApplicationResumeRequest) {
    const { withKernelFileLock } = await import('@xec-sh/ops/utils/file-lock');
    const { readRuntimeUpdateReceipt } = await import('./runtime-update.js');
    const directory = path.join(OMNITRON_HOME, 'runtime/local-updates');
    return withKernelFileLock(path.join(directory, 'update.lock'), async () => {
      const state = this.backendRuntimeStatus();
      if (!this.app || !this.execution || this.preparingBackend || this.handingOffBackend || this.isShuttingDown ||
          this.runtimeRestartAdmission || state.phase !== 'active' || Object.values(state.blockers).some(count => count > 0))
        throw Error('Application recovery requires a serving controller with idle maintenance');
      const receipt = await readRuntimeUpdateReceipt(directory);
      if (!receipt || receipt.digest !== request.digest || receipt.phase !== 'recovery-required')
        throw Error('The interrupted application update is no longer current');
      const projects = await this.app.container.resolveAsync<ProjectService>(PROJECT_SERVICE_TOKEN);
      const { localRecoveryController } = await import('../project/deferred-runtime-apps.js');
      const controller = localRecoveryController(OMNITRON_HOME, process.execPath, process.pid);
      const run = () => projects.resumeRuntimeApplications(OMNITRON_HOME, receipt, request, controller);
      if (request.review === undefined) return run();
      const { recoveryState } = await import('./recovery-state.js');
      return recoveryState.run('resumeRuntimeApplications', run);
    });
  }

  async captureRuntimeRestart(scopes: Array<{ project: string; stack: string }>): Promise<RuntimeRestartConfiguration> {
    return (await this.observeRuntimeRestart(scopes, false)).configuration;
  }

  async reviewRuntimeRestart(scopes: Array<{ project: string; stack: string }>): Promise<RuntimeRestartReview> {
    return this.observeRuntimeRestart(scopes, true);
  }

  private async observeRuntimeRestart(scopes: Array<{ project: string; stack: string }>, review: boolean): Promise<RuntimeRestartReview> {
    const { value: configuration, backups } = await this.observeRuntimeState(review, async (projects, owner, registryDigest) => ({
      protocol: 1 as const, registryDigest, ownerId: owner.status.owner.id, inventoryDigest: owner.inventoryDigest,
      watchConfig: structuredClone(this.watchConfig!), ...await projects.captureRuntimeRestart(scopes),
    }));
    return { configuration, backups };
  }

  async reviewBackendHandoff(): Promise<BackendHandoffReview> {
    const { value: record, backups } = await this.observeRuntimeState(true, (projects, owner) => {
      const monitor = this.recoveryMonitor, execution = this.execution;
      if (!monitor || !execution) throw Error('Backend snapshot provenance is unavailable');
      let first = true;
      return observeRecoveryState(async () => {
        // A read that caught a periodic sample drain keeps its inFlight count
        // forever. Reobserve the same grant while retaining the original fence.
        const current = first ? owner : await execution.controlledOwnerSnapshot(owner.status.controller);
        first = false;
        if (this.recoveryMonitor !== monitor || this.execution !== execution || current.inventoryDigest !== owner.inventoryDigest)
          throw Error('Effective configuration or application ownership changed during backend handoff review');
        return monitor.snapshotRecord(current, { watchConfig: this.watchConfig!, projects, infrastructure: this.infraService });
      });
    });
    return { record, admission: { backend: { pid: record.previousPid, controller: structuredClone(record.controller) }, backups, configuration: {
      registryDigest: record.registryDigest, sha256: backendConfigurationDigest(record, record.registryDigest),
    } } };
  }

  /** Shared read-only ownership observation. Only explicitly owned backups may
   * remain active; this never publishes a ready certificate or drains work. */
  private async observeRuntimeState<T>(review: boolean,
    capture: (projects: ProjectService, owner: ExecutionSnapshot, registryDigest: string) => T | Promise<T>,
  ): Promise<{ value: T; backups: OperationReceipt[] }> {
    const { recoveryState } = await import('./recovery-state.js');
    const backups = review ? this.backupService?.reviewHandoffOperations() ?? [] : [];
    const activeBackups = this.backupService?.activeOperationCount() ?? 0;
    const reviewToken = () => recoveryState.reviewToken(new Map(activeBackups ? [['Backup or restore in progress', activeBackups]] : []),
      new Set(backups.map(receipt => `execution.operation.${receipt.id}`)));
    const token = review ? reviewToken() : recoveryState.token(), status = this.backendRuntimeStatus();
    if (this.execution && this.app && this.watchConfig && !this.isShuttingDown && !this.preparingBackend && !this.handingOffBackend &&
        status.phase === 'active' && status.recovery?.status === 'pending' && (token === null || !review))
      throw new RuntimeObservationPending('controller', 'Runtime ownership observation is pending', process.pid);
    if (token === null || !this.execution || !this.app || !this.watchConfig || this.isShuttingDown || this.preparingBackend || this.handingOffBackend ||
        (review ? !status.recovery || status.recovery.status === 'unavailable' : status.recovery?.status !== 'ready') ||
        status.phase !== 'active' || Object.entries(status.blockers).some(([name, count]) => count !== 0 && !(review && name === 'backupOperations' && count === activeBackups)))
      throw Error(review ? 'Runtime review requires stable ownership and only known cancellable backups'
        : 'Runtime restart requires a current, idle recovery certificate');
    const before = await this.execution.controlledOwnerSnapshot();
    const projects = await this.app.container.resolveAsync<ProjectService>(PROJECT_SERVICE_TOKEN);
    const registryDigest = projects.recoveryRegistryDigest();
    const value = await capture(projects, before, registryDigest);
    const after = await this.execution.controlledOwnerSnapshot(before.status.controller);
    const changed = [
      ...((review ? reviewToken() !== token : !recoveryState.unchanged(token)) ? ['configuration revision'] : []),
      ...(review && (activeBackups !== (this.backupService?.activeOperationCount() ?? 0) ||
        !isDeepStrictEqual(backups, this.backupService?.reviewHandoffOperations() ?? [])) ? ['backup operations'] : []),
      ...(before.inventoryDigest !== after.inventoryDigest ? ['application inventory'] : []),
      ...(registryDigest !== projects.recoveryRegistryDigest() ? ['project registry'] : []),
    ];
    if (changed.length) throw Error('Effective configuration or application ownership changed during restart review: ' + changed.join(', '));
    return { backups, value };
  }

  /** Apply the reviewed cancellation inside the existing runtime-update transaction. */
  async prepareRuntimeRestart(request: RuntimeRestartPrepareRequest): Promise<RuntimeRestartConfiguration> {
    if (this.rollbackHold) throw Error('Cold rollback admission is held by another transition');
    if (!/^[a-f0-9]{64}$/.test(request.planDigest) || !/^[a-f0-9]{64}$/.test(request.configurationSha256) ||
        !Array.isArray(request.backups) || request.backups.length > 1000)
      throw Error('Invalid runtime restart admission');
    const previous = this.runtimeRestartAdmission;
    if (previous) {
      if (previous.digest !== request.planDigest || !isDeepStrictEqual(previous.request, request))
        throw Error('Runtime restart admission belongs to another reviewed plan');
      await previous.ready;
      const current = await this.captureRuntimeRestart(request.stacks);
      if (restartConfigurationDigest(current) !== request.configurationSha256) throw Error('Runtime restart configuration changed');
      return current;
    }
    const owner = `runtime-update:${request.planDigest}`;
    const prepare = async () => {
      try {
        const reviewed = await this.reviewRuntimeRestart(request.stacks);
        if (restartConfigurationDigest(reviewed.configuration) !== request.configurationSha256)
          throw Error('Runtime restart configuration changed before cancellation');
        await this.backupWindow?.transfer(request.planDigest);
        await this.backupService?.prepareHandoff(request.backups, owner);
        if (!this.recoveryMonitor) throw Error('Recovery certification is unavailable');
        await this.recoveryMonitor.certify();
        const configuration = await this.captureRuntimeRestart(request.stacks);
        if (restartConfigurationDigest(configuration) !== request.configurationSha256)
          throw Error('Runtime restart configuration changed during cancellation');
        return configuration;
      } catch (error) {
        try { if (this.backupService?.ownsHandoff(owner)) await this.backupService.resumeAfterHandoff(owner); }
        catch (recoveryError) {
          throw new AggregateError([error, recoveryError], 'Runtime restart admission failed and backup scheduling could not resume', { cause: recoveryError });
        }
        this.runtimeRestartAdmission = null;
        throw error;
      }
    };
    // A submitted job must settle under its original authority. Read the
    // durable ledger and close admission in the same turn, before work that
    // can transfer a backup window, cancel jobs or suspend applications.
    this.storageAdmission?.assertDrained();
    const ready = Promise.resolve().then(prepare);
    this.runtimeRestartAdmission = { digest: request.planDigest, request: structuredClone(request), ready };
    return ready;
  }

  async releaseRuntimeRestart(planDigest: string): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(planDigest)) throw Error('Invalid runtime restart plan digest');
    const admission = this.runtimeRestartAdmission;
    if (!admission) return;
    if (admission.digest !== planDigest) throw Error('Runtime restart admission belongs to another plan');
    await admission.ready.catch(() => undefined);
    await this.backupService?.resumeAfterHandoff(`runtime-update:${planDigest}`);
    if (this.runtimeRestartAdmission === admission) this.runtimeRestartAdmission = null;
  }

  maintenanceBackupWindow(): RuntimeBackupWindow {
    if (!this.backupWindow) throw Error('The local backup service is unavailable');
    return this.backupWindow;
  }

  async acquireBackupWindow(request: BackupWindowRequest): Promise<void> {
    const runtimeHost: typeof import('./runtime-update-host.js') = await import('./runtime-update-host.js');
    runtimeHost.assertLocalUpdatePlatform();
    const { readManagedRuntime } = await import('./managed-runtime.js');
    runtimeHost.assertLocalServiceTargets(await readManagedRuntime(OMNITRON_HOME));
    if (this.isShuttingDown || this.preparingBackend || this.handingOffBackend || this.runtimeRestartAdmission)
      throw Error('A controller transition already owns admission');
    await this.maintenanceBackupWindow().acquire(request);
  }

  private async drainControllerWriters(): Promise<void> {
    const gate = this.app!.netron!.inbound;
    const [requests] = await withControlDeadline(Promise.all([gate.drain(30_000), this.flowRuntime?.pauseAndDrain()]), 35_000,
      'Incoming requests or background Flow operations have not drained');
    if (!requests.drained) throw Error(`${requests.left} inbound request(s) have not drained`);
  }

  /** Only the current private update receipt can drain public writers for a native rollback. */
  async holdRuntimeRollback(digest: string, callerPid: number, attempt: string): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(digest) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(attempt) || !Number.isSafeInteger(callerPid) || callerPid < 1 || callerPid === process.pid)
      throw Error('Invalid cold rollback admission');
    const { readRuntimeUpdateReceipt } = await import('./runtime-update.js');
    const { readProcessLifetime, compareProcessLifetimes } = await import('@omnitron-dev/common/process-identity');
    const directory = path.join(OMNITRON_HOME, 'runtime/local-updates');
    const receipt = await readRuntimeUpdateReceipt(directory);
    const live = receipt?.rollbackOwner;
    if (receipt?.phase !== 'stopping-candidate' || receipt.digest !== digest || receipt.plan.instance !== OMNITRON_HOME ||
        !live || live.backendPid !== process.pid || live.backend !== receipt.plan.target.artifact)
      throw Error('No current rollback intent owns this serving controller');
    const caller = readProcessLifetime(callerPid);
    const gate = this.app?.netron?.inbound, execution = this.execution;
    if (caller.state !== 'alive' || !gate || !execution || this.isShuttingDown || this.preparingBackend || this.handingOffBackend || this.runtimeRestartAdmission || this.backupWindow?.active)
      throw Error('The serving controller cannot hold this rollback');
    this.storageAdmission?.assertDrained();
    this.preparingBackend = true;
    let observing = false;
    const timer = setInterval(() => {
      const current = readProcessLifetime(callerPid);
      if (current.state === 'dead' || current.state === 'alive' && compareProcessLifetimes(caller.identity, current.identity) === 'different') {
        this.releaseRuntimeRollback(digest, attempt);
        return;
      }
      if (!observing) {
        observing = true;
        void readRuntimeUpdateReceipt(directory).then(now => {
          if (now?.digest !== digest || now.phase !== 'stopping-candidate') this.releaseRuntimeRollback(digest, attempt);
        }, () => { /* Unreadable authority does not release a live hold. */ }).finally(() => { observing = false; });
      }
    }, 1000);
    timer.unref();
    this.rollbackHold = { digest, attempt, timer };
    try {
      await this.drainControllerWriters();
      const { sourceControllerJournalCheck } = await import('./controller-journal-compatibility.js');
      const plan = receipt.plan;
      const launch = directPairConfiguration(plan) ?? plan.configuration?.sha256;
      for (const id of new Set([plan.before.backend, ...(launch ? [plan.target.artifact] : [])]))
        await sourceControllerJournalCheck(OMNITRON_HOME, id)();
      if (launch) {
        const { readRestartConfiguration } = await import('../project/runtime-restart.js');
        const retained = await readRestartConfiguration(OMNITRON_HOME, launch);
        const projects = await this.app!.container.resolveAsync<ProjectService>(PROJECT_SERVICE_TOKEN);
        if (projects.recoveryRegistryDigest() !== retained.registryDigest) throw Error('Project registration changed since the reviewed rollback');
      }
      const snapshot = await execution.controlledOwnerSnapshot();
      const handles = new Set(plan.stacks.flatMap(stack => stack.apps.map(app => app.handleKey)));
      const latest = await readRuntimeUpdateReceipt(directory);
      if (this.rollbackHold?.attempt !== attempt || latest?.digest !== digest || latest.phase !== 'stopping-candidate' ||
          !isDeepStrictEqual(latest.rollbackOwner, live) || snapshot.status.owner.id !== live.ownerId || snapshot.status.owner.pid !== live.ownerPid ||
          Object.values(this.backendRuntimeStatus().blockers).some(count => count > 0) ||
          snapshot.status.inFlight !== 0 || snapshot.apps.some(app => app.info.status !== 'stopped' && !handles.has(app.info.name)) ||
          snapshot.watchedApps.some(watch => !plan.watches.some(prior => prior.name === watch.name && prior.directory === watch.directory)) ||
          !isDeepStrictEqual(retiringRuntimePids(snapshot, process.pid, live.guardianPid), live.retiredPids) ||
          live.processInventory && (live.processInventory.epoch !== snapshot.status.controller.epoch || live.processInventory.digest !== snapshot.inventoryDigest))
        throw Error('Application ownership changed during cold rollback admission');
    } catch (error) { this.releaseRuntimeRollback(digest, attempt); throw error; }
  }

  releaseRuntimeRollback(digest: string, attempt: string): void {
    if (this.rollbackHold?.digest !== digest || this.rollbackHold.attempt !== attempt) return;
    clearInterval(this.rollbackHold.timer);
    this.rollbackHold = null;
    this.preparingBackend = false;
    if (!this.isShuttingDown) {
      this.app?.netron?.inbound.reopen();
      this.flowRuntime?.resume();
    }
  }

  /** Called after the initiating RPC has returned, so it is not waiting for itself. */
  async prepareBackendHandoff(candidateId: string, backups?: readonly OperationReceipt[], admission?: BackendHandoffAdmission): Promise<BackendHandoffState> {
    if (!this.execution || !this.app?.netron || !this.watchConfig) throw new Error(this.backendRuntimeStatus().reason ?? 'Backend is not ready');
    const configuration = admission?.configuration;
    if (admission) {
      const current = await this.reviewBackendHandoff();
      if (!isDeepStrictEqual(current.admission.configuration, configuration) || !isDeepStrictEqual(current.admission.backend, admission.backend))
        throw Error('Reviewed backend identity or configuration changed before cancellation');
    }
    const { sourceControllerJournalCheck } = await import('./controller-journal-compatibility.js');
    const checkJournals = sourceControllerJournalCheck(OMNITRON_HOME, admission?.targetRuntimeHash);
    await checkJournals();
    if (this.runtimeRestartAdmission || this.backupWindow?.active) throw new Error('Runtime restart admission is held by another transition');
    if (this.handingOffBackend || this.preparingBackend) throw new Error('A backend handoff is already in progress');
    const assertIdle = (allowBackupCancellation = false) => {
      const blockers = this.backendRuntimeStatus().blockers;
      const active = Object.entries(blockers).filter(([name, count]) => count > 0 && !(allowBackupCancellation && name === 'backupOperations'));
      if (active.length) throw new Error(`Finish active work before replacing the backend: ${active.map(([name, count]) => `${name}=${count}`).join(', ')}`);
    };
    assertIdle(true);
    this.storageAdmission?.assertDrained();
    this.preparingBackend = true;
    const monitor = this.recoveryMonitor;
    try {
      await monitor?.close(true);
    } catch (error) {
      // close marks the monitor closed before invalidating its journal. A
      // failed invalidation can leave the old listener attached. Finish that
      // local teardown before attaching a replacement, without issuing work.
      try {
        await monitor?.close(true);
        this.recoveryMonitor = null;
        const replacement = await this.initializeRecoveryMonitor();
        if (!replacement) throw Error('Recovery monitor unavailable', { cause: error });
        this.preparingBackend = false;
        await replacement.start();
      } catch (recoveryError) {
        throw new AggregateError([error, recoveryError], 'Backend handoff failed and recovery monitoring could not resume', { cause: recoveryError });
      }
      throw error;
    }
    this.recoveryMonitor = null;
    const gate = this.app.netron.inbound;
    let projects: ProjectService | undefined;
    try {
      this.metricSampling?.pause();
      await this.backupService?.prepareHandoff(backups);
      projects = await this.app.container.resolveAsync<ProjectService>(PROJECT_SERVICE_TOKEN);
      await this.drainControllerWriters();
      await checkJournals();
      assertIdle();
      const projectState = await projects.prepareHandoff();
      const infrastructure = await this.infraService?.prepareHandoff() ?? null;
      const sampling = this.metricSampling;
      if (sampling) await withControlDeadline(sampling.pauseAndFlush(), 30_000,
        () => `Backend handoff timed out waiting for ${sampling.describeDrain()}. The current backend will remain active.`);
      const prepared = await withControlDeadline(this.execution.prepare(candidateId), 30_000,
        'Execution mutations have not drained; the current backend will remain active');
      if (configuration && projects.recoveryRegistryDigest() !== configuration.registryDigest)
        throw Error('Project registry changed during backend admission');
      return { protocol: 1, ticket: prepared.ticket, projects: projectState, infrastructure,
        executionInventory: prepared.snapshot.inventoryDigest, watchConfig: this.watchConfig };
    } catch (error) {
      await this.execution.abortCandidate(candidateId);
      this.metricSampling?.resume();
      projects?.resumeAfterHandoff();
      await this.backupService?.resumeAfterHandoff();
      this.infraService?.resumeAfterHandoff();
      gate.reopen();
      this.preparingBackend = false;
      this.flowRuntime?.resume();
      await (await this.initializeRecoveryMonitor())?.start();
      throw error;
    }
  }

  async abortBackendHandoff(state: BackendHandoffState): Promise<void> {
    if (!this.execution || !this.app || this.handingOffBackend) throw new Error('The old backend can no longer resume; restore a controller through the resident owner');
    await this.execution.abort(state.ticket);
    this.metricSampling?.resume();
    await this.backupService?.resumeAfterHandoff();
    const projects = await this.app.container.resolveAsync<ProjectService>(PROJECT_SERVICE_TOKEN);
    projects.resumeAfterHandoff();
    this.infraService?.resumeAfterHandoff();
    this.app.netron?.inbound.reopen();
    this.preparingBackend = false;
    this.flowRuntime?.resume();
    await (await this.initializeRecoveryMonitor())?.start();
  }

  async retireBackend(): Promise<void> {
    if (!this.execution || !this.app?.netron?.inbound.isDraining) throw new Error('Backend must be drained with a resident owner before retirement');
    this.handingOffBackend = true;
    await this.app.stop({ timeout: 60_000 });
  }

  /** False means shutdown interrupted boot; callers must not announce readiness. */
  async start(config: IEcosystemConfig, options?: DaemonStartOptions, daemonConfig?: IDaemonConfig): Promise<boolean> {
    if (this.startupWork) throw new Error('Daemon startup was already requested');
    this.startupWork = this.startRuntime(config, options, daemonConfig);
    try {
      await this.startupWork;
      return true;
    } catch (error) {
      if (this.shutdownRequested) {
        // Join Titan's existing shutdown after the raw startup work settles.
        // The first shutdown task waits for that work, never this wrapper.
        await this.app?.shutdown(ShutdownReason.Manual);
      }
      if (this.startupAbort.signal.aborted && error === this.startupAbort.signal.reason) return false;
      throw error;
    }
  }

  private async startRuntime(config: IEcosystemConfig, options?: DaemonStartOptions, daemonConfig?: IDaemonConfig): Promise<void> {
    this.backendAdmitted = !options?.backendHandoff;
    this.dc = daemonConfig ?? DEFAULT_DAEMON_CONFIG;
    this.watchConfig = options?.backendHandoff?.watchConfig ?? config;

    const pidFile = expandPath(this.dc.pidFile);
    this.pidManager = new PidManager(pidFile);

    if (this.pidManager.isRunning()) {
      const existingPid = this.pidManager.getPid();
      throw new Error(`Omnitron daemon already running (PID: ${existingPid})`);
    }

    // Stale file from a previous crash is normal — clean it up so the
    // atomic `O_EXCL` write below succeeds. P1-L: doing this AFTER
    // isRunning() returned false means we only delete known-dead
    // markers; live daemons get the conflict error above.
    this.pidManager.remove();
    this.pidManager.write();

    const coldBatch = options?.backendHandoff ? null : await readColdBatch(OMNITRON_HOME);
    if (coldBatch && !['starting', 'verifying', 'restoring'].includes(coldBatch.phase))
      throw Error('Cold startup is held by local update ' + coldBatch.digest);
    await prepareDaemonDatabase(this.dc.role, {
      noInfra: Boolean(options?.noInfra),
      handoff: Boolean(options?.backendHandoff),
      ...(coldBatch && { retainedDatabase: coldBatch.database }),
    });

    // 1. Create Titan Application (the daemon itself)
    if (this.dc.executionHost?.enabled) {
      const connection = await connectExecutionOwner(config, this.dc, createNullLogger(), options?.backendHandoff?.ticket);
      this.execution = connection.client;
      this.readSupervision = connection.supervision;
      if (coldBatch?.configuration) {
        const { observeColdOwner } = await import('../project/cold-stack-start.js');
        await observeColdOwner(OMNITRON_HOME, coldBatch);
        await this.execution.orchestrator.setConfig(config);
      }
      await this.initializeRecoveryMonitor();
    } else if (options?.backendHandoff) {
      throw new Error('Backend handoff requires the resident execution owner');
    }
    const DaemonModule = createDaemonModule(config, this.dc, this.execution?.orchestrator);

    this.app = await Application.create(DaemonModule, {
      name: 'omnitron',
      version: CLI_VERSION,
    });

    const loggerModule = await this.app.container.resolveAsync<ILoggerModule>(LOGGER_SERVICE_TOKEN);
    const logger = loggerModule.logger;
    const application = this.app;
    this.webapp = new WebappService(logger, { port: this.dc.httpPort ?? 9800, bindHost: async () => {
      const configured = this.dc.consoleBindHost ?? '127.0.0.1';
      if (!isLoopbackHost(configured) && await isSeededAdminPasswordInUse(application, logger)) {
        logger.error({ configured, bound: '127.0.0.1' }, 'Binding the Console to loopback until the seeded admin password is changed');
        return '127.0.0.1';
      }
      return configured;
    } });
    // Install the complete cleanup contract BEFORE Titan installs signal
    // handlers. A stop during boot must own every resource boot can create.
    this.registerShutdownTasks(this.app, logger);

    // P1-M — install our own SIGHUP handler BEFORE Application's
    // default shutdown handlers attach, so `kill -HUP <daemon>`
    // triggers a config reload (the Unix convention for long-running
    // daemons) instead of terminating the supervisor. We don't bind
    // this through the Application's signal manager because that
    // path is wired to `runShutdownTasks()`; we install at the
    // process level and the listener runs first.
    const reloadOnHup = () => {
      if (this.isShuttingDown) return;
      this.reloadConfigOnHup().catch((err) => {
        // The message already carries which steps applied — printing only
        // `.message` was fine for the load failure and misleading for the
        // apply failure, which is the one that leaves work half-done.
         
        console.warn(`[omnitron] SIGHUP config reload failed: ${(err as Error).message}`);
        const cause = (err as Error).cause;
        if (cause) {
           
          console.warn(`[omnitron]   caused by: ${(cause as Error).stack ?? String(cause)}`);
        }
      });
    };
    process.on('SIGHUP', reloadOnHup);
    this.app.registerCleanup(() => { process.off('SIGHUP', reloadOnHup); });

    // 2. Register transports (Unix, TCP, HTTP, WebSocket)
    await this.registerTransports(this.dc);
    this.startupAbort.signal.throwIfAborted();

    // 3. Resolve and expose RPC services via Netron
    await this.exposeRpcServices(config, this.dc, options?.migrationOwner);
    this.startupAbort.signal.throwIfAborted();

    // Reconcile bookkeeping before any new public listener can admit a
    // command. Adoption only reads native container identities; it never
    // deploys an app or applies a new infrastructure declaration.
    if (options?.backendHandoff) {
      const projects = await this.app.container.resolveAsync<ProjectService>(PROJECT_SERVICE_TOKEN);
      await projects.adoptHandoff(options.backendHandoff.projects);
      if (options.backendHandoff.infrastructure) {
        const logging = await this.app.container.resolveAsync<ILoggerModule>(LOGGER_SERVICE_TOKEN);
        this.infraService = await InfrastructureService.adoptHandoff(logging.logger, options.backendHandoff.infrastructure);
      }
      this.startupAbort.signal.throwIfAborted();
    }

    // 4. Start the Titan Application (boots DI, starts Netron, opens transports)
    await this.app.start();
    this.startupAbort.signal.throwIfAborted();

    this.execution?.setLogger(logger);
    if (this.execution) this.backendControl = await startBackendControl(this, this.execution.controllerId, logger);
    this.startupAbort.signal.throwIfAborted();
    runtimeDiagnostics.setLogger(logger);

    // As soon as there is somewhere to say it, so a stall in the boot's own
    // steps — infrastructure, migrations — is seen too. A node whose loop
    // stands still answers nothing, its heartbeat included, and until this
    // nothing on the node could say so. See `monitoring/event-loop-watch.ts`.
    this.eventLoopWatch = new EventLoopWatch(logger);
    this.eventLoopWatch.start();

    // 5. Wire log persistence
    await this.wireLogPersistence();
    this.startupAbort.signal.throwIfAborted();

    // 5.5. Check for crash recovery
    if (!this.execution) await this.checkCrashRecovery(logger);
    this.startupAbort.signal.throwIfAborted();

    // 6. Provision infrastructure (omnitron-pg + app infra from config.infrastructure)
    if (options?.backendHandoff) {
      const gate = await this.app.container.resolveAsync<InfrastructureGate>(INFRASTRUCTURE_GATE_TOKEN);
      gate.markReady(this.infraService?.getState() ?? { services: {}, ready: true });
    } else await this.startInfrastructure(config, options, logger);
    this.startupAbort.signal.throwIfAborted();

    // 7. Register custom health indicators (Docker + apps)
    await this.registerHealthIndicators();
    this.startupAbort.signal.throwIfAborted();

    // 8. File watching (dev mode)
    if (!options?.backendHandoff) await this.configureWatch(options, logger);
    this.startupAbort.signal.throwIfAborted();

    // 8.5. Configure application-owned topology listeners for in-process ownership.
    {
      const orchestrator = await this.app.container.resolveAsync<OrchestratorService>(ORCHESTRATOR_TOKEN);
      orchestrator.setTopologyDirectory(path.join(path.dirname(expandPath(this.dc.socketPath)), 'topology'));

      // 8.6. Wire metrics bridge + start /metrics HTTP endpoint.
      // Bridge subscribes to orchestrator events (restart/crash/escalation),
      // janitor sweeps, and esbuild reset/build hooks. The HTTP server
      // refreshes per-app gauges on each scrape via the bridge before
      // formatting Prometheus text.
      try {
        const { MetricsBridge, MetricsServer } = await import('../observability/index.js');
        const metricsService = await this.app.container.resolveAsync<IMetricsService>(TITAN_METRICS_TOKEN);
        const bridge = new MetricsBridge(metricsService, logger);
        orchestrator.setMetricsBridge(bridge);
        this.metricsBridge = bridge;
        const metricsPort = (this.dc.httpPort ?? 9800) + 3;
        const metricsServer = new MetricsServer({
          port: metricsPort,
          metrics: metricsService,
          bridge,
          logger,
        });
        await metricsServer.start();
        this.metricsServer = metricsServer;
      } catch (err) {
        logger.warn(
          { error: (err as Error).message },
          'metrics endpoint failed to start — /metrics will be unavailable',
        );
      }
    }
    this.startupAbort.signal.throwIfAborted();

    // Warm backend transfers retain the serving Console. Cold startup consumes its own reviewed artifact.
    let managementOnly = false;
    if (!options?.backendHandoff && (coldBatch || readSavedDaemonConfig()?.webapp)) {
      this.consoleStartup = { state: 'pending', required: !!coldBatch, reason: null,
        ...(coldBatch && { review: { digest: coldBatch.digest, direction: coldBatch.direction } }) };
      try {
        await this.webapp.startOnBoot(coldBatch);
        this.startupAbort.signal.throwIfAborted();
        this.consoleStartup = { ...this.consoleStartup, state: 'ready' };
        runtimeDiagnostics.resolve('runtime.console-startup');
      }
      catch (error) {
        // Shutdown owns all resources it has joined; it must not turn into a
        // successful recovery-only startup when publication settles late.
        this.startupAbort.signal.throwIfAborted();
        const reason = describeError(error);
        this.consoleStartup = { ...this.consoleStartup, state: 'unconfirmed', reason };
        runtimeDiagnostics.failure('runtime.console-startup', 'Console startup is unconfirmed', error,
          coldBatch ? 'Inspect runtime update status and health. The reviewed Console was not accepted; application boot is held. Recover the exact update through its serving controller after checking ownership. Do not repeat publication or edit its receipt.'
            : 'Inspect Console ownership and its serving build before requesting another publication. Backend control remains available.');
        if (coldBatch) {
          // A grant already belongs to this controller. Preserve the verified
          // private control/recovery path, rather than leaving an owner which
          // neither the update nor its rollback can safely retire. Unknown
          // publication outcomes must not trigger more launches or retries.
          if (!this.execution || this.supervision?.type !== 'independent' || !this.backendControl || !this.recoveryMonitor) throw error;
          managementOnly = true;
        }
      }
    }
    this.startupAbort.signal.throwIfAborted();

    if (!managementOnly) {
      // 8.9. Fleet monitoring. Started BEFORE managed apps and not awaited.
      //
      // It used to be step 11.5, after `startApps`, `startScheduledTasks` and
      // `startBackgroundServices`. Fleet monitoring is about MACHINES; it has
      // nothing to do with whether this daemon's managed applications start, and
      // gating it behind them means one application that fails its startup
      // leaves the whole fleet unwatched for as long as the supervisor keeps
      // retrying it. Measured on this host: ten minutes after a daemon start,
      // with two applications still cycling through failed starts, not a single
      // node had been checked and nothing had said so.
      //
      // Not awaited, for the same reason in the other direction: spawning the
      // worker has a 30-second startup timeout, and the applications should not
      // wait behind it. The function handles and logs its own failures, and arms
      // the in-daemon fallback checks when the worker cannot run.
      this.healthMonitorStartup = this.startHealthMonitorWorker(logger).catch((err: Error) => {
        // It handles its own failures; this is the last resort, because an
        // unhandled rejection is a crash of the daemon rather than a lost
        // subsystem.
        logger.error({ error: err.message }, 'Health monitor startup threw');
      });

      // 9. Start managed apps (waits for infra gate if apps have `requires`)
      if (!options?.backendHandoff) await this.startApps(config, logger);
      this.startupAbort.signal.throwIfAborted();

      // 10. Start background tasks via titan-scheduler (replaces bare setInterval)
      await this.startScheduledTasks(config, logger);
      this.startupAbort.signal.throwIfAborted();

      // 11. Start remaining background services (telemetry, traces, leader election)
      await this.startBackgroundServices(config, logger);
      this.startupAbort.signal.throwIfAborted();
    }

    // (Fleet monitoring is started at 8.5, above — before managed apps.)

    // 12. Wire event broadcasting (orchestrator events → WebSocket push)
    await this.wireEventBroadcasting(logger);
    this.startupAbort.signal.throwIfAborted();

    await this.execution?.activateObservations();
    this.startupAbort.signal.throwIfAborted();

    if (options?.backendHandoff) {
      const projects = await this.app.container.resolveAsync<ProjectService>(PROJECT_SERVICE_TOKEN);
      this.startupAbort.signal.throwIfAborted();
      projects.resumeAfterHandoff();
      this.infraService?.resumeAfterHandoff();
    }
    await this.recoveryMonitor?.start();
    this.startupAbort.signal.throwIfAborted();
    this.backendAdmitted = true;
    this.metricSampling?.resume();

    logger.info({ socketPath: this.dc.socketPath, port: this.dc.port,
      httpPort: this.dc.httpPort, wsPort: (this.dc.httpPort ?? 9800) + 2,
      host: this.dc.host, pid: process.pid, version: CLI_VERSION, ...(managementOnly && { startup: 'management-only' }) }, 'Omnitron daemon started');

    // 15. Broadcast daemon.started event
    this.eventBroadcaster?.broadcast(DAEMON_EVENTS.STARTED, {
      version: CLI_VERSION,
      pid: process.pid,
    });
  }

  private async initializeRecoveryMonitor(): Promise<BackendRecoveryMonitor | null> {
    if (!this.execution || this.recoveryMonitor) return this.recoveryMonitor;
    const directory = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
    // Source checkouts remain usable. Automatic recovery requires a sealed
    // artifact, whose closure can be verified before another process runs it.
    let artifact: BackendArtifact;
    try { artifact = await checkBackendCandidate(directory); }
    catch (error) {
      runtimeDiagnostics.record({ id: 'execution.recovery-artifact', severity: 'warning',
        title: 'Automatic backend recovery requires a verified runtime', evidence: [error instanceof Error ? error.message : String(error)],
        remedy: 'Build and install a sealed backend runtime before enabling automatic controller recovery.' });
      return null;
    }
    // A verified installation must invalidate its previous certificate before
    // proceeding. A journal failure cannot silently disable this guard.
    const { executionDirectory } = await import('./execution-launcher.js');
    this.recoveryMonitor = new BackendRecoveryMonitor(executionDirectory(this.dc), artifact, this.dc, this.execution, () => {
      if (!this.app || !this.watchConfig || this.preparingBackend || this.handingOffBackend) throw new RecoveryBusyError('Backend ownership is not ready for recovery');
      const blockers = Object.entries(this.backendRuntimeStatus().blockers).filter(([, count]) => count > 0);
      if (blockers.length) throw new RecoveryBusyError(`Active work has no automatic recovery checkpoint: ${blockers.map(([name, count]) => `${name}=${count}`).join(', ')}`);
      return { watchConfig: this.watchConfig, projects: this.app.container.resolve<ProjectService>(PROJECT_SERVICE_TOKEN), infrastructure: this.infraService };
    });
    runtimeDiagnostics.resolve('execution.recovery-artifact');
    return this.recoveryMonitor;
  }

  // ============================================================================
  // Transport Registration
  // ============================================================================

  private async registerTransports(dc: IDaemonConfig): Promise<void> {
    if (!this.app?.netron) return;
    const isSlave = dc.role === 'slave';
    const authService = !isSlave
      ? await this.app.container.resolveAsync<AuthService>(AUTH_SERVICE_TOKEN)
      : null;
    // Slaves admit machine credentials only; they have no human login/session
    // authority. Masters verify policy before registering any network ingress.
    if (authService) {
      await assertSafeNetworkPublication(
        [fleetBindHostFor(dc), consoleBindHostFor(dc)],
        () => authService.isUsingSeededAdminPassword(),
      );
    }

    // Unix socket — local CLI <-> daemon (primary, high-performance)
    this.app.netron.registerTransport('unix', () => new UnixSocketTransport());
    this.app.netron.registerTransportServer('unix', {
      name: 'daemon-local',
      options: {
        path: expandPath(dc.socketPath),
        force: true,
        mode: 0o600, // Owner-only access for security
        // Every other party on this socket states a deadline and this one
        // did not, so `netron.ts:797` — `serverRequestTimeout ??
        // transportOpts.requestTimeout` — found both undefined and built its
        // accepted-connection peers with netron's 5 s default, which is a
        // deadline for a wire request rather than for management-plane work.
        // The reading of the server option was added deliberately («a
        // `requestTimeout` set on the server was silently ignored»); the
        // value was never supplied. Same number as `CLI_REQUEST_TIMEOUT`,
        // which the daemon's own client uses over this same socket.
        requestTimeout: DAEMON_SOCKET_REQUEST_TIMEOUT,
        // The same bridge the HTTP and WebSocket servers below have: it puts
        // the context the guard admitted a call with — here the implicit
        // `omnitron-local` set just after this — where the services read
        // who is calling. This server had none, so for every CLI call the
        // guard saw `omnitron-local` and the services saw nobody: the audit
        // trail recorded `system` for 171 of the master's 178 rows, and an
        // operator's deployment read exactly like the daemon's own boot
        // autostart. No proxy stands in front of a unix socket, so the
        // wrapper trusts no forwarded address — its default.
        invocationWrapper: createAuthContextWrapper({ assertReady: () => this.assertBackendReady() }),
      },
    });

    // Local CLI trust. The Unix socket above is created mode 0600, so any
    // peer that can open it is provably the same OS user that owns this
    // daemon — the OS has already authenticated them. Grant those
    // connections an implicit admin context so the local CLI satisfies the
    // `@Public({ auth: { roles } })` guards on the daemon RPC services
    // without a redundant JWT handshake (the CLI talks over this socket
    // only). Remote transports — TCP (fleet), HTTP/WS (webapp) — are NOT
    // registered here and keep requiring a validated token, so this widens
    // nothing beyond same-user local access that the socket mode already
    // grants.
    this.app.netron.setTransportAuthContext('unix', {
      userId: 'omnitron-local',
      roles: [ROLES.ADMIN],
      permissions: [],
      metadata: { source: 'local-unix-socket' },
    });

    // TCP — remote fleet communication (cross-server). The default is
    // 127.0.0.1 so a single-host deployment never exposes daemon control
    // to the LAN; multi-host fleet operators opt in via `daemon.host`.
    //
    // The default belongs in DEFAULT_DAEMON_CONFIG, not here. It used to be
    // enforced here instead, as `dc.host !== '0.0.0.0' ? dc.host :
    // '127.0.0.1'` over a config default of `'0.0.0.0'` — absence encoded as
    // a value from the domain of valid answers. `0.0.0.0` is not a marker for
    // "unset", it is a bind address with a meaning, and it was the exact
    // value the comment above it told fleet operators to set. Following the
    // documentation produced loopback and no fleet, silently. It also
    // contradicted every neighbouring knob: `consoleBindHost: '0.0.0.0'`
    // publishes, and so does an app's transport host.
    //
    // (The original hazard — pre-fix this defaulted to all-interfaces while
    // the AuthorizationManager below was missing, giving any LAN host an
    // unauthenticated `stopAll({force:true})` — is answered by the default
    // being loopback and by that manager now being wired.)
    const tcpHost = fleetBindHostFor(dc);
    this.app.netron.registerTransport('tcp', () => new TcpTransport());
    this.app.netron.registerTransportServer('tcp', {
      name: 'daemon-fleet',
      options: {
        port: dc.port,
        host: tcpHost,
        // Carry the authenticated mesh identity into service-level guards and audit.
        invocationWrapper: createAuthContextWrapper({ assertReady: () => this.assertBackendReady() }),
      },
    });

    // Auth — JWT validation + session check + role extraction
    const jwtService = await this.app.container.resolveAsync<IJWTService>(JWT_SERVICE_TOKEN);
    const logModule = await this.app.container.resolveAsync<ILoggerModule>(LOGGER_SERVICE_TOKEN);
    const authLogger = logModule.logger.child({ component: 'auth' });

    const authManager = new AuthenticationManager(authLogger, {
      authenticate: async () => {
        throw new Error('Credential authentication not supported. Use JWT Bearer token.');
      },
      validateToken: createDaemonTokenValidator(token => jwtService.verify(token), authService),
      // Signature verification may be cached; live account/session authority may not.
      tokenCache: { enabled: false },
    });
    // Wire the AuthorizationManager so the `@Public({ auth: { roles } })`
    // decorators on DaemonRpcService are actually enforced on the wire.
    // Without an authzManager, `remote-peer.ts:enforceMethodAccess`
    // early-returns and every method is reachable by anyone who can
    // mint a valid JWT, regardless of `roles`. The WS origin policy
    // (`allowedOrigins: true` → same-host) closes the cross-origin
    // upgrade attack against cookie-mode auth.
    const authzManager = new AuthorizationManager(authLogger);
    this.app.netron.configureAuth(authManager, authzManager, {
      allowedOrigins: true,
    });

    // `trustProxy` is shared with the rate limiter deliberately: both answer
    // the same question — is there a proxy in front whose forwarded headers
    // we may believe? Two separate switches would eventually disagree.
    const policy = dc.requestRateLimit ?? dc.httpRateLimit ?? {};
    const authContextWrapper = createAuthContextWrapper({
      trustProxy: policy.trustProxy === true,
      assertReady: () => this.assertBackendReady(),
    });

    // HTTP / WS bind also defaults to 127.0.0.1. The webapp talks to
    // these over the same loopback; nginx fronts the public surface.
    // Operators who proxy in from another host opt in via `daemon.host`
    // (same knob that controls TCP, with the same literal meaning).
    //
    // Except on a slave, where that knob has to be published for a different
    // reason and publishing these with it is pure cost. A fleet node must
    // bind its TCP transport somewhere the master can reach — that is what
    // `daemon.host: '0.0.0.0'` in a generated slave config is for — and the
    // same value then published the Netron HTTP RPC and the WebSocket
    // alongside it. A slave serves no console: the operator uses the
    // master's. So the two surfaces it gained are an authentication endpoint
    // and a WebSocket endpoint it does not need.
    //
    // Rebound rather than warned about, which is the opposite of the choice
    // made for the TCP transport twenty lines up — and for the opposite
    // reason. Rebinding the fleet port would take a cluster down, because
    // being reachable is that port's whole job. Rebinding these costs a slave
    // nothing, because nothing dials them.
    const localHost = consoleBindHostFor(dc);

    // HTTP — Netron RPC API (internal port, nginx proxies from public port)
    // The public `httpPort` (9800) is nginx in front of the console; the
    // daemon's own Netron HTTP listener sits one above it. Remembered here
    // because the fleet registration below must advertise the port peers can
    // actually POST `/netron/invoke` to — not the TCP port, and not the
    // console's.
    const internalHttpPort = (dc.httpPort ?? 9800) + 1;
    this.rpcHttpPort = internalHttpPort;
    this.app.netron.registerTransport('http', () => new HttpTransport());
    const requestLimiter = new TransportRequestLimiter({
      ...policy,
      enabled: policy.enabled ?? true,
      maxRequests: policy.maxRequests ?? 3_000,
      globalMaxRequests: policy.globalMaxRequests ?? 6_000,
    });
    this.app.netron.registerTransportServer('http', {
      name: 'daemon-http',
      options: {
        port: internalHttpPort,
        host: localHost,
        cors: true,
        invocationWrapper: authContextWrapper,
        requestLimiter,
      },
    });

    // WebSocket — real-time event push to webapp clients
    const wsPort = (dc.httpPort ?? 9800) + 2;
    this.app.netron.registerTransport('websocket', () => new WebSocketTransport());
    this.app.netron.registerTransportServer('websocket', {
      name: 'daemon-ws',
      options: {
        port: wsPort,
        host: localHost,
        // Applied per invocation by `remote-peer.ts`, the dispatcher every
        // socket transport shares — so WS calls get the same request context
        // HTTP calls do. Until recently only the HTTP server read this
        // option and this line did nothing.
        invocationWrapper: authContextWrapper,
        requestLimiter,
        maxPayload: dc.wsMaxPayload ?? 8 * 1024 * 1024,
      },
    });
  }

  // ============================================================================
  // RPC Service Exposure
  // ============================================================================

  private async exposeRpcServices(config: IEcosystemConfig, dc: IDaemonConfig, migrationOwner?: DaemonStartOptions['migrationOwner']): Promise<void> {
    if (!this.app?.netron) return;

    const container = this.app.container;

    const isSlave = dc.role === 'slave';

    // Core services (available on both master and slave)
    const orchestrator = await container.resolveAsync<OrchestratorService>(ORCHESTRATOR_TOKEN);
    const titanHealth = await container.resolveAsync<IHealthService>(TITAN_HEALTH_TOKEN);
    const logManager = await container.resolveAsync<LogManager>(LOG_MANAGER_TOKEN);
    const logCollector = await container.resolveAsync<LogCollectorService>(LOG_COLLECTOR_TOKEN);
    const loggerModule = await container.resolveAsync<ILoggerModule>(LOGGER_SERVICE_TOKEN);

    // Table retention. `logging.maxSize` and `maxFiles` bound the rotated
    // files on disk and say nothing about the `logs` table, which had no
    // bound at all — 13 GB on the development host. Off unless configured,
    // and the number comes from the config rather than a default chosen
    // inside the collector, because a wrong default there deletes history.
    logCollector.setRetentionDays(
      config.logging?.databaseRetentionDays ?? 0,
      loggerModule.logger.child({ component: 'log-retention' })
    );

    const projectService = await container.resolveAsync<ProjectService>(PROJECT_SERVICE_TOKEN);
    if (!isSlave) projectService.setPlacementFleet(await container.resolveAsync<FleetService>(FLEET_SERVICE_TOKEN));
    this.projectService = projectService;
    const rpcService = new DaemonRpcService(orchestrator, titanHealth, logManager, config, this,
      () => projectService.assertInfrastructureMutable(), project => projectService.localApplicationScopes(project));
    await this.app.netron.peer.exposeService(rpcService);
    await this.app.netron.peer.exposeService(new BackendRpcService(this));

    // Logs RPC service (works on both master and slave — uses PG or SQLite)
    const logsRpcService = new LogsRpcService(logCollector);
    await this.app.netron.peer.exposeService(logsRpcService);
    // `getLogs` answers an app this daemon does not run from the stored rows —
    // where a node's synced logs are.
    rpcService.setLogStore(logCollector);

    // Metrics RPC service — provided by TitanMetricsModule
    const metricsService = await container.resolveAsync<IMetricsService>(TITAN_METRICS_TOKEN);
    const { OmnitronMetricsRpcService: MetricsRpc } = await import('../services/metrics.rpc-service.js');
    const metricsRpcService = new MetricsRpc(metricsService);
    await this.app.netron.peer.exposeService(metricsRpcService);

    // HealthCheck RPC service (no DB dependency)
    const { HealthCheckRpcService: HealthCheckRpc } = await import('../services/health-check.rpc-service.js');
    const healthCheckService = await container.resolveAsync<HealthCheckService>(HEALTH_CHECK_SERVICE_TOKEN);
    const healthCheckRpcService = new HealthCheckRpc(healthCheckService);
    await this.app.netron.peer.exposeService(healthCheckRpcService);

    // The audit trail. Master-only — its table lives in the omnitron
    // database — and every service that records into it takes it as an
    // optional dependency, so a slave serves the same methods and records
    // nothing rather than refusing them.
    let audit: import('../services/audit.service.js').AuditService | undefined;
    if (!isSlave) {
      try {
        audit = await container.resolveAsync<import('../services/audit.service.js').AuditService>(
          AUDIT_SERVICE_TOKEN,
        );
        // Revealing an app's secrets is recorded (`revealEnv`).
        rpcService.setAudit(audit);
        const { AuditRpcService } = await import('../services/audit.rpc-service.js');
        await this.app.netron.peer.exposeService(new AuditRpcService(audit));
      } catch (err) {
        // A daemon whose database did not come up still runs; it simply
        // records nothing, and says so once rather than at every action.
        loggerModule.logger.warn(
          { error: (err as Error).message },
          'No audit trail on this daemon — actions will not be recorded',
        );
      }
    }

    // Secrets RPC service (file-based, no DB dependency)
    const { SecretsRpcService: SecretsRpc } = await import('../services/secrets.rpc-service.js');
    const secretsService = await container.resolveAsync(SECRETS_SERVICE_TOKEN);
    const secretsRpcService = new SecretsRpc(secretsService, audit);
    await this.app.netron.peer.exposeService(secretsRpcService);

    // Kubernetes RPC service (no DB dependency)
    const { KubernetesRpcService: K8sRpc } = await import('../services/kubernetes.rpc-service.js');
    const kubernetesService = await container.resolveAsync(KUBERNETES_SERVICE_TOKEN);
    const kubernetesRpcService = new K8sRpc(kubernetesService);
    await this.app.netron.peer.exposeService(kubernetesRpcService);

    // Backup RPC service (no DB dependency)
    const { BackupRpcService: BackupRpc } = await import('../services/backup.rpc-service.js');
    const backupService = await container.resolveAsync<BackupService>(BACKUP_SERVICE_TOKEN);
    backupService.configure(this.dc.backups);
    this.backupService = backupService;
    this.backupWindow = new RuntimeBackupWindow(OMNITRON_HOME, backupService);
    const backupRpcService = new BackupRpc(backupService, isSlave ? null : await container.resolveAsync<AuthService>(AUTH_SERVICE_TOKEN));
    // Observe native update admission before exposing manual operations or
    // restoring schedules. A replacement retains an unfinished update's hold.
    await backupService.restoreSchedules().catch((err: unknown) =>
      loggerModule.logger.warn({ err: (err as Error).message }, 'Failed to restore backup schedules'),
    );
    await this.app.netron.peer.exposeService(backupRpcService);

    // Infrastructure RPC service (reports infra state — slave has no infra)
    const { InfrastructureRpcService: InfraRpc } = await import('../services/infrastructure.rpc-service.js');
    const infraRpcService = new InfraRpc(
      () => this.infraService,
      // Only a node hosts a stack's infrastructure on demand. A master
      // provisions its own from its own config at boot, and handing it a
      // second one over RPC would give one machine two reconcilers over one
      // set of containers.
      isSlave
        ? (definition, presetRegistry) => {
            const service = new InfrastructureService(loggerModule.logger.child({ component: 'infra' }), definition, { presetRegistry });
            this.infraService = service;
            return service;
          }
        : undefined,
      // The node's own vault. Generated service credentials are written
      // here and read back on every later provision, which is what makes a
      // generated password usable: a data directory keeps the one it was
      // initialised with.
      // Resolved per call, not captured here: a resolution that fails during
      // startup would otherwise leave credential generation off for the life
      // of this daemon, and the absence reads as "this node needs none".
      isSlave
        ? () => {
            try {
              return container.resolve(SECRETS_SERVICE_TOKEN) as never;
            } catch {
              return undefined;
            }
          }
        : undefined,
      // The logger, because the one thing this service says on its own — that
      // a deployment is running on a default credential — is said at error
      // level and reaches nobody without it.
      loggerModule.logger.child({ component: 'infra' }),
      undefined,
      () => projectService.getInfraManager().listInstances().flatMap(({ infra }) => Object.values(infra.getState().services)),
      isSlave ? projectService.getInfraManager() : undefined,
      isSlave ? (scope, intent) => projectService.preparePlacementProvision(scope, intent) : undefined,
    );
    // Project + Stack management RPC service
    const stateStore = await container.resolveAsync<import('./daemon-state-store.service.js').DaemonStateStore>(DAEMON_STATE_STORE_TOKEN);
    const { clusterDatabaseUrl, clusterEnrollment } = await import('../cluster/enrollment.js');
    const connectionString = dc.cluster?.enabled
      ? clusterDatabaseUrl((await import('../shared/env-config.js')).getEnv().OMNITRON_CLUSTER_DATABASE_URL) : undefined;
    const audience = clusterEnrollment(dc.cluster, stateStore);
    if (audience && connectionString) {
      const { createOmnitronDb } = await import('../database/connection.js');
      const { PostgresLeaseStore } = await import('@omnitron-dev/titan-database/coordination');
      const { StopRecipient } = await import('../cluster/stop-authority.js');
      this.clusterDb = await createOmnitronDb<unknown>({ connectionString, max: 2, connectionTimeoutMillis: 2500, statement_timeout: 5000 });
      const leases = new PostgresLeaseStore(this.clusterDb);
      if (!isSlave) {
        const { LeaderElection } = await import('../cluster/leader-election.js');
        const fleet = await container.resolveAsync<FleetService>(FLEET_SERVICE_TOKEN);
        this.leaderElection = new LeaderElection(audience.nodeId, fleet, loggerModule.logger, leases, {
          clusterId: audience.clusterId,
          ...(dc.cluster?.leaseTtlMs != null && { leaseTtlMs: dc.cluster.leaseTtlMs }),
          ...(dc.cluster?.heartbeatInterval != null && { heartbeatInterval: dc.cluster.heartbeatInterval }),
        });
      }
      projectService.setClusterStop(new StopRecipient(audience, leases, stateStore), this.leaderElection ?? undefined);
    }
    if (migrationOwner && !isSlave) throw Error('A preserved migration owner belongs only on the enrolled execution node');
    if (isSlave) {
      const { installMigrationOwner } = await import('../project/preserved-owner.js');
      const registration = migrationOwner ?? (await import('../project/preserved-owner-transport.js')).localMigrationDataOwner(OMNITRON_HOME);
      projectService.setPreservedMigrationOwner(installMigrationOwner(stateStore, registration));
    }
    const projectRpcService = new ProjectRpcService(projectService, audit, this.backupWindow);
    projectService.setHostedInfrastructure(() => this.infraService ?? undefined, scope => infraRpcService.drainStackProvisioning(scope));
    infraRpcService.setStackOperationGate(scope => projectService.assertInfrastructureMutable(scope),
      (scope, stop, id, inventory, work) => projectService.withStoppedGateway(scope, stop, id, inventory, work));
    const { StorageAdmission } = await import('../infrastructure/storage-admission.js');
    const { observeStorage } = await import('../infrastructure/storage-observation.js');
    const instance = (await import('node:crypto')).randomUUID();
    const storageOwner = (scope?: { project: string; stack: string }) => {
      this.assertStorageReady();
      if (scope) projectService.assertInfrastructureMutable({ project: scope.project, stack: scope.stack });
      if (!this.execution) return instance;
      const current = this.execution.state();
      if (current?.phase !== 'active' || current.connection.status !== 'connected') throw Error('Storage owner unavailable');
      return [instance, current.owner.id, current.epoch].join('/');
    };
    const { storageRootReader } = await import('../config/storage-roots.js');
    const readRoots = storageRootReader();
    const authority = (policy: ReturnType<typeof readRoots>, scope?: { project: string; stack: string }) =>
      storageOwner(scope) + '/' + (policy?.digest ?? 'unavailable');
    this.storageAdmission = new StorageAdmission(stateStore, async () => {
      const policy = readRoots();
      const owner = authority(policy);
      const snapshot = await observeStorage(() => infraRpcService.listContainers(), owner,
        policy?.roots, policy?.mode === 'virtual');
      if (this.execution) await this.execution.controlledOwnerSnapshot();
      if (authority(readRoots()) !== owner) throw Error('Storage authority changed while measuring');
      return snapshot;
    }, scope => scope ? authority(readRoots(), scope) : storageOwner());
    infraRpcService.setStorageAdmission(this.storageAdmission);
    await this.app.netron.peer.exposeService(infraRpcService);
    await this.app.netron.peer.exposeService(projectRpcService);

    // Releases. Master-only, like the builds themselves: a release is built
    // from clean clones of BOTH repositories, and only a master has both.
    if (!isSlave) {
      const { ReleaseService } = await import('../services/release.service.js');
      const { ReleaseRpcService } = await import('../services/release.rpc-service.js');
      this.releaseService = new ReleaseService(loggerModule.logger.child({ component: 'release' }), dc.releaseBuildConcurrency, stateStore,
        readSavedDaemonConfig()?.releaseStore ? async (id, { signal, progress }) => {
          if (!audit) throw Error('Publishing requires audit storage');
          const { configuredReleaseStore, configuredStoreConfig } = await import('../release/configured-store.js');
          const { pushRelease } = await import('../release/artifact-store.js');
          await audit.record({ action: 'release.push.requested', resourceType: 'release', resourceId: id }, true);
          const store = await configuredReleaseStore(configuredStoreConfig(), key => secretsService.get(key), signal);
          const cancel = () => { void store.close().catch(() => {}); };
          signal.addEventListener('abort', cancel, { once: true });
          try {
            signal.throwIfAborted();
            const result = await pushRelease(id, store, { signal, onProgress: (done, total) => progress(done.files, total.files) });
            await audit.record({ action: 'release.push', resourceType: 'release', resourceId: id,
              details: { indexSha256: result.indexSha256, files: result.moved.files, bytes: result.moved.bytes } }, true);
            return { indexSha256: result.indexSha256, location: result.location };
          } finally {
            signal.removeEventListener('abort', cancel);
            await store.close();
          }
        } : undefined);
      await this.releaseService.restore();
      const releaseAuth = await container.resolveAsync<AuthService>(AUTH_SERVICE_TOKEN);
      const { releaseStoreStatus } = await import('../release/configured-store.js');
      await this.app.netron.peer.exposeService(new ReleaseRpcService(this.releaseService, audit, projectService, releaseAuth, releaseStoreStatus));
    }

    // One service owns both the SQLite outbox writer and the replication transport.
    this.syncService = await container.resolveAsync<SyncService>(SYNC_SERVICE_TOKEN);

    // The database is the history read by Console. Exposition is updated only after commit.
    if (!isSlave) {
      const syncMetrics = await container.resolveAsync<IMetricsService>(TITAN_METRICS_TOKEN);
      const storage = await container.resolveAsync(METRICS_STORAGE_TOKEN);
      if (!(storage instanceof PostgresMetricsStorage)) throw new Error('Master replication requires PostgreSQL metrics storage');
      this.syncService.setMetricsStorage(storage, parseMaxAge(config.monitoring.metrics.historyMaxAge ?? '7d'));
      this.syncService.setMetricsRegistry(syncMetrics.getRegistry());
    }

    // The producer the replication pipeline never had.
    //
    // `SyncService` buffers, batches, retries with backoff, evicts when over
    // budget, and the master keeps a dedup ledger for what it has taken —
    // all of it built, and `buffer`/`bufferBatch` had ZERO callers. A slave
    // collected its logs into its own SQLite and replicated none of them,
    // and nothing said so: an empty buffer drains successfully every cycle.
    //
    // Wired only for a slave. `bufferBatch` is a no-op for any other role,
    // so this is belt and braces rather than the guard itself — but a master
    // has no master to ship to, and doing the work would be pure cost.
    if (isSlave) {
      const syncService = this.syncService;
      logCollector.setSyncSink((entries, transaction) => syncService.bufferBatch(
        entries.map(entry => ({ category: 'logs' as const, payload: entry as unknown as Record<string, unknown> })), transaction));
    }
    const syncRpcService = new SyncRpcService(this.syncService);
    await this.app.netron.peer.exposeService(syncRpcService);

    // System info service (real-time OS/hardware metrics)
    const systemInfoService = new SystemInfoService(loggerModule.logger.child({ component: 'sysinfo' }), dc.role);
    const systemInfoRpcService = new SystemInfoRpcService(systemInfoService);
    await this.app.netron.peer.exposeService(systemInfoRpcService);

    // Event Broadcaster RPC service (WebSocket subscriptions)
    this.eventBroadcaster = new EventBroadcasterService(loggerModule.logger);
    const eventBroadcasterRpcService = new EventBroadcasterRpcService(this.eventBroadcaster, this.app.netron,
      createDaemonPrincipalValidator(isSlave ? null : await container.resolveAsync<AuthService>(AUTH_SERVICE_TOKEN)));
    await this.app.netron.peer.exposeService(eventBroadcasterRpcService);

    // Node manager — file-based, no PG (master only — manages infrastructure nodes)
    // Health checks delegated to dedicated system worker (started later after infra is ready)
    if (!isSlave) {
      const { NodeManagerService } = await import('../services/node-manager.service.js');
      const { NodeManagerRpcService } = await import('../services/node-manager.rpc-service.js');
      const daemonStateStore = await container.resolveAsync<import('./daemon-state-store.service.js').DaemonStateStore>(DAEMON_STATE_STORE_TOKEN);
      const nodeManager = new NodeManagerService(
        loggerModule.logger.child({ component: 'nodes' }),
        daemonStateStore,
        secretsService as any,
      );
      this.nodeManagerService = nodeManager;
      const nodeAuth = await container.resolveAsync<AuthService>(AUTH_SERVICE_TOKEN);
      if (audit) {
        const { TerminalRpcService } = await import('../services/terminal.rpc-service.js');
        this.terminalRpcService = new TerminalRpcService(nodeManager, nodeAuth, daemonStateStore, audit, dc.terminal);
        await this.app.netron.peer.exposeService(this.terminalRpcService);
      }
      const nodeManagerRpcService = new NodeManagerRpcService(nodeManager, audit,
        () => systemInfoService.getSnapshot({ fresh: true }), nodeAuth, () => systemInfoService.getDiskSnapshot());
      nodeManagerRpcService.setLocalDaemon(rpcService);
      // The deployer reaches nodes through the same SSH implementation as the
      // health checks — the only one that can present a stored password or a
      // key passphrase.
      {
        const { RemoteDeployer } = await import('../services/remote-deployer.service.js');
        const { ExecutionService } = await import('../execution/execution.service.js');
        const deployLogger = loggerModule.logger.child({ component: 'deploy' });
        const remoteDeployer = new RemoteDeployer(deployLogger, new ExecutionService(deployLogger));
        nodeManagerRpcService.setRemoteDeployer(remoteDeployer);
        const { KernelRolloutService } = await import('../services/kernel-rollout.service.js');
        this.kernelRollouts = new KernelRolloutService(daemonStateStore, nodeManager, remoteDeployer,
          error => deployLogger.error({ error }, 'Kernel rollout journal needs reconciliation'),
          () => {
            if (this.dc.cluster?.enabled) throw new Error('Managed kernel rollout requires a standalone controller. Elected controllers lack a shared cross-node dispatch fence.');
            if (this.isShuttingDown || this.preparingBackend || this.handingOffBackend) throw new Error('Controller handoff or shutdown is in progress');
          }, () => {
            if (!this.execution) return null; // A coupled controller cannot be an independently owned target.
            const local = this.execution.state();
            if (!local?.owner?.id || local.connection.status !== 'connected' || local.phase !== 'active')
              throw new Error('Cannot exclude the initiating controller: its resident owner is unconfirmed');
            return local.owner.id;
          });
        nodeManagerRpcService.setKernelRolloutService(this.kernelRollouts);

        // Upgrading a node from the console: the same build the CLI makes,
        // made here, then the same two calls. Without this the console could
        // see every node and update none of them.
        const { NodeUpgradeService } = await import('../services/node-upgrade.service.js');
        nodeManagerRpcService.setUpgradeService(
          new NodeUpgradeService(
            loggerModule.logger.child({ component: 'node-upgrade' }),
            {
              getNode: (id: string) => nodeManager.getNode(id),
              // The same projection the CLI builds for `fleet upgrade`, made
              // here so the console's plan and the terminal's dry run decide
              // from identical inputs. Two places computing «what is this
              // node running» is how they come to disagree.
              listCandidates: () =>
                nodeManager.listNodes().map((n) => ({
                  nodeId: n.id,
                  name: n.name,
                  currentVersion: n.status?.omnitronVersion ?? null,
                  isLocal: n.isLocal,
                  // SSH, not the daemon port: an upgrade travels over SSH,
                  // and a node whose daemon is unreachable is often exactly
                  // the one worth upgrading.
                  sshReachable: n.status?.sshConnected ?? null,
                  // The machine, for telling two registry names for one box
                  // apart before both get the bundle.
                  address: `${n.host}:${n.sshPort}`,
                })),
            },
            (id: string) => nodeManager.nodeToDeployTarget(id) as never,
            () => remoteDeployer as never,
            audit,
          ),
        );
      }
      this.nodeManagerRpcService = nodeManagerRpcService;

      // The local node's own answers, for the three readers that ask every
      // node about itself. A daemon has no mesh connection to itself, so
      // `askNode` needs a local source for each.
      //
      // On the INSTANCE, after it is assigned, and not on `this.…?.` from
      // wherever each dependency happens to be constructed: `setSyncService`
      // was first written next to `new SyncService(...)`, ninety lines above
      // this assignment and inside the same function, where `?.` swallowed it
      // silently and the local node would have reported "not wired" forever.
      // An optional call is only safe where the object is known to exist.
      nodeManagerRpcService.setSyncService(this.syncService);

      await this.app.netron.peer.exposeService(nodeManagerRpcService);

      // The mesh: every registered node, connected and replicating.
      //
      // `SlaveConnector` maintains the connections and pulls each node's
      // write-ahead buffer on connect and on every heartbeat, and all of it
      // worked — but the only caller of `addSlave` was a remote or cluster
      // stack starting. So the master connected to the nodes something had
      // been deployed onto, and to no others. A node added through the
      // console, provisioned, and collecting its own metrics and logs was
      // never dialled, and buffered locally forever: measured at 47,407
      // undelivered entries over eleven hours on the first such node, which
      // reported healthy the whole time.
      //
      // Built here rather than inside ProjectService because reaching a node
      // needs what only this side has — the registry's SSH credentials, for
      // the token the node's daemon demands and for the tunnel a firewalled
      // daemon port needs. ProjectService adopts the same instance: one per
      // master, or two connectors pull the same buffer and race to ack it.
      try {
        const { SlaveConnector } = await import('../cluster/slave-connector.js');
        const { createMeshDialer, meshRegistration } = await import('../cluster/mesh-link.js');
        const { startMesh } = await import('../cluster/mesh.js');
        const { ExecutionService: Exec } = await import('../execution/execution.service.js');

        const meshLogger = loggerModule.logger.child({ component: 'mesh' });

        const registeredSshTarget = async (host: string, port: number, nodeId?: string) => {
          const node = meshRegistration(nodeManager.listNodes(), { host, port, ...(nodeId !== undefined && { nodeId }) });
          return node ? nodeManager.nodeToSshTarget(node) : null;
        };
        const connector = new SlaveConnector(meshLogger, this.syncService ?? null, {
          dial: createMeshDialer({
            logger: meshLogger,
            execution: new Exec(meshLogger),
            subject: `mesh:${os.hostname()}`,
            sshTargetFor: ({ host, port, nodeId }) => registeredSshTarget(host, port, nodeId),
          }),
        });

        this.slaveConnector = connector;
        projectService.setSlaveConnector(connector);
        // So the console can answer "is this node replicating", which is a
        // different question from "can this master reach it".
        nodeManagerRpcService.setSlaveConnector(connector);

        // A stack names a host; the registry holds the credential for it.
        // Wired here because this is the side that has both — ProjectService
        // reads config files, the node registry keeps its secrets in the
        // daemon's vault.
        projectService.setNodeCredentialResolver(registeredSshTarget);
        projectService.setReleaseRecipientResolver(id => nodeManager.peerReviewTarget(id));
        this.meshHandle = startMesh({ registry: nodeManager, connector, logger: meshLogger });
      } catch (err) {
        // A master with no mesh still supervises its own apps, so this does
        // not stop the daemon — but nothing else reports it, and a silent
        // failure here looks exactly like a fleet that has nothing to say.
        loggerModule.logger.error(
          { error: (err as Error).message },
          'Mesh not started — registered nodes will buffer their data locally and replicate nothing',
        );
      }
    }

    // File protocol uses the existing authenticated Netron mesh on every node.
    const { FileNode } = await import('../files/file-node.js');
    const { configuredFileRoots } = await import('../files/file-config.js');
    const { FileNodeRpcService } = await import('../files/file-node.rpc-service.js');
    const fileState = await container.resolveAsync<import('./daemon-state-store.service.js').DaemonStateStore>(DAEMON_STATE_STORE_TOKEN);
    const { RetainedBindings } = await import('../services/retained-bindings.js');
    const { RetainedBindingsRpcService } = await import('../services/retained-bindings.rpc-service.js');
    await this.app.netron.peer.exposeService(new RetainedBindingsRpcService(new RetainedBindings(
      path.dirname(path.dirname(fileState.dbPath)), fileState, secretsService, async () => {
        const execution = this.execution;
        const check = () => {
          if (!this.backendAdmitted || this.isShuttingDown || this.preparingBackend || this.handingOffBackend || this.execution !== execution)
            throw Error('The daemon is transferring authority');
        };
        check();
        if (execution) await execution.controlledOwnerSnapshot();
        check();
      },
    )));
    const fileNode = this.fileNode = new FileNode(configuredFileRoots(dc.files), fileState);
    await this.app.netron.peer.exposeService(new FileNodeRpcService(fileNode, isSlave ? async (notice, guard) => {
      const execution = this.execution, before = execution?.state();
      if (!execution || !before) return false;
      const grant = { ownerId: before.owner.id, controllerId: execution.controllerId, epoch: before.epoch };
      return projectService.confirmArchiveRetirement(notice, (root, release) => {
        this.assertStorageReady();
        const live = execution.state();
        if (this.backupWindow?.active || this.rollbackHold || this.execution !== execution ||
            live?.phase !== 'active' || live.connection.status !== 'connected' ||
            live.owner.id !== grant.ownerId || live.epoch !== grant.epoch) throw Error('Receiver ownership changed');
        return guard(root, release);
      }, async () => { await execution.controlledOwnerSnapshot(grant); });
    } : undefined));

    // Every node answers the same diagnostic contract. Workers use the durable
    // Sync outbox; absence of the controller's local relay is not a broken RPC.
    const { TelemetryRpcService: TelemetryRpc } = await import('../services/telemetry.rpc-service.js');
    let history: import('../services/telemetry-history.js').TelemetryHistory | undefined;
    if (!isSlave && audit?.available) {
      const { TelemetryHistory } = await import('../services/telemetry-history.js');
      history = new TelemetryHistory(
        await container.resolveAsync(OMNITRON_DB_TOKEN),
        await container.resolveAsync<AuthService>(AUTH_SERVICE_TOKEN),
        audit, os.hostname(),
      );
    }
    const telemetryRpcService = new TelemetryRpc(isSlave ? null
      : await container.resolveAsync<TelemetryRelayService>(TELEMETRY_RELAY_TOKEN), history);
    this.nodeManagerRpcService?.setTelemetryRelay(telemetryRpcService);
    await this.app.netron.peer.exposeService(telemetryRpcService);

    // =====================================================================
    // Master-only RPC services (require PostgreSQL)
    // =====================================================================

    if (!isSlave) {
      // Auth RPC service
      const authService = await container.resolveAsync<AuthService>(AUTH_SERVICE_TOKEN);
      const authRpcService = new AuthRpcService(authService, this.app.netron);
      await this.app.netron.peer.exposeService(authRpcService);
      if (dc.ownerRecovery) {
        try {
          const { OwnerRecoveryAuthority, readRecoveryAuthorityConfig } = await import('../owner-recovery/authority.js');
          const { OwnerRecoveryRpcService } = await import('../owner-recovery/rpc-service.js');
          this.ownerRecovery = new OwnerRecoveryAuthority(readRecoveryAuthorityConfig(dc.ownerRecovery.authorityFile));
          await this.app.netron.peer.exposeService(new OwnerRecoveryRpcService(this.ownerRecovery));
        } catch {
          this.ownerRecovery?.close();
          this.ownerRecovery = null;
          loggerModule.logger.error('Owner recovery unavailable. Verify the commissioned authority, generation and independent continuity store.');
        }
      }
      const { loadHostFlowRegistry } = await import('../flows/component-packs.js');
      const flowRegistry = loadHostFlowRegistry();
      for (const diagnostic of flowRegistry.diagnostics)
        loggerModule.logger.warn({ diagnostic }, 'Operator flow components unavailable');
      let studio: import('../studio/studio.rpc-service.js').StudioRpcService | undefined;
      if (audit) {
        const { AccessRpcService } = await import('../services/access.rpc-service.js');
        const { StudioRpcService } = await import('../studio/studio.rpc-service.js');
        const { StudioLedger } = await import('../studio/ledger.js');
        studio = new StudioRpcService(new StudioLedger(fileState.initSync()), projectService, authService, audit, flowRegistry);
        await this.app.netron.peer.exposeService(studio);
        const accessDb = await container.resolveAsync<import('kysely').Kysely<import('../database/schema.js').OmnitronDatabase>>(OMNITRON_DB_TOKEN);
        await this.app.netron.peer.exposeService(new AccessRpcService(accessDb, authService, audit, this.app.netron));
        const { FilesRpcService } = await import('../files/files.rpc-service.js');
        this.filesRpcService = new FilesRpcService(fileNode, async (nodeId, actor, request) => {
          const node = this.nodeManagerService?.getNode(nodeId);
          if (!node) throw new Error('Unknown file node');
          if (node.isLocal) return fileNode.invoke(actor, request);
          if (!this.slaveConnector) throw new Error('File node is not connected to the mesh');
          return this.slaveConnector.invokeOnSlave(node.host, node.daemonPort, 'OmnitronFileNode', 'invoke', [{ actor, request }]);
        }, authService, audit, fileState, scope => projectService.stackFileRecipient(scope));
        await this.app.netron.peer.exposeService(this.filesRpcService);
      }

      // Alert RPC service
      const { AlertRpcService: AlertRpc } = await import('../services/alert.rpc-service.js');
      const alertService = await container.resolveAsync<AlertService>(ALERT_SERVICE_TOKEN);
      const { InboxReceipts } = await import('../services/inbox-receipts.js');
      const inbox = new InboxReceipts(fileState.initSync(), authService, this.eventBroadcaster);
      alertService.onInboxChange = () => inbox.notify('alert');
      this.syncService.onAlertIngested = alertService.onInboxChange;
      const alertRpcService = new AlertRpc(alertService, inbox);
      await this.app.netron.peer.exposeService(alertRpcService);

      // Fleet management RPC service
      const { FleetRpcService: FleetRpc } = await import('../services/fleet.rpc-service.js');
      const fleetService = await container.resolveAsync<FleetService>(FLEET_SERVICE_TOKEN);
      const fleetRpcService = new FleetRpc(fleetService);
      await this.app.netron.peer.exposeService(fleetRpcService);

      // Discovery RPC service
      const { DiscoveryRpcService: DiscoveryRpc } = await import('../services/discovery.rpc-service.js');
      const discoveryService = await container.resolveAsync(DISCOVERY_SERVICE_TOKEN);
      const discoveryRpcService = new DiscoveryRpc(discoveryService);
      await this.app.netron.peer.exposeService(discoveryRpcService);

      // Pipeline RPC service
      const { PipelineRpcService: PipelineRpc } = await import('../services/pipeline.rpc-service.js');
      const pipelineService = await container.resolveAsync(PIPELINE_SERVICE_TOKEN);
      if (!audit || !this.nodeManagerService) throw new Error('Pipeline execution requires audit and node services');
      pipelineService.configure(this.nodeManagerService, (status, duration) => this.metricsBridge?.recordPipelineRun(status, duration), {
        projects: projectService,
        assertLifecycle: async () => {
          const execution = this.execution;
          const assertLocal = () => {
            if (this.isShuttingDown || this.preparingBackend || this.handingOffBackend || this.execution !== execution)
              throw new Error('Controller handoff or shutdown is in progress');
          };
          assertLocal();
          if (execution) await execution.controlledOwnerSnapshot();
          assertLocal();
        },
      });
      await pipelineService.initialize();
      this.pipelineService = pipelineService;
      projectService.setRecoveryQualificationProvider(pipelineService);
      const pipelineRpcService = new PipelineRpc(pipelineService, authService, audit);
      projectService.setPhysicalRestoreInspector(request => pipelineRpcService.inspectPhysicalRestore(request), async (plan, previous) => {
        const { daemonPrincipal } = await import('../services/daemon-principal.js');
        await daemonPrincipal(authService, 'admin');
        await audit.record({ action: 'release.private-copy.prepare', resourceType: 'rehearsal', resourceId: plan.operationId,
          details: { project: plan.project, stack: plan.stack, review: plan.digest, verifyRunId: plan.verifyRunId } }, true);
        return pipelineService.prepareRehearsalCopy(plan, previous);
      }, async (plan, archive, readOnly, runtime) => {
        const { daemonPrincipal } = await import('../services/daemon-principal.js');
        await daemonPrincipal(authService, 'admin');
        if (!readOnly) await audit.record({ action: 'release.private-migration.rehearse', resourceType: 'rehearsal', resourceId: plan.copy.operationId,
          details: { project: plan.copy.project, stack: plan.copy.stack, app: plan.app, review: plan.digest, verifyRunId: plan.copy.verifyRunId } }, true);
        return pipelineService.rehearsePrivateMigrations(plan, archive, readOnly, runtime);
      });
      await this.app.netron.peer.exposeService(pipelineRpcService);
      if (studio && audit) {
        const { FlowLedger } = await import('../flows/flow-ledger.js');
        const { FlowsRpcService } = await import('../flows/flows.rpc-service.js');
        const { hostFlowRuntime, flowWorkspaceReader } = await import('../flows/host-flow-runtime.js');
        const nodeRegistry = this.nodeManagerService;
        const nodeReader = this.nodeManagerRpcService;
        const mesh = nodeRegistry && nodeReader ? {
          identity: (id: string) => nodeRegistry.meshIdentity(id),
          snapshot: (nodeId: string, scope: 'root' | 'mounts') => nodeReader.readNodeDisks(nodeId, scope),
        } : undefined;
        const scope = flowWorkspaceReader(projectService, mesh);
        const admit = async () => {
          const execution = this.execution;
          const check = () => {
            if (!this.backendAdmitted || this.isShuttingDown || this.preparingBackend || this.handingOffBackend || execution !== this.execution)
              throw Error('The controller is transferring authority');
          };
          check();
          if (execution) await execution.controlledOwnerSnapshot();
          check();
        };
        const runtime = hostFlowRuntime(new FlowLedger(fileState.initSync(), flowRegistry), {
          auth: authService, pipelines: pipelineRpcService, studio, scope, admit, ...(mesh && { mesh }),
          report: error => loggerModule.logger.warn({ error: String(error) }, 'Flow source evaluation failed'),
        });
        runtime.ledger.onNotification = () => inbox.notify('flow');
        await this.app.netron.peer.exposeService(new FlowsRpcService(runtime, authService, audit, scope, admit, studio, inbox));
        const { FlowReviewRpcService, FlowReviewPeerRpcService } = await import('../flows/peer-review.rpc-service.js');
        const reviewHost = { ledger: runtime.ledger, scope, admit };
        await this.app.netron.peer.exposeService(new FlowReviewRpcService(reviewHost, authService, audit, (id) => {
          const connector = this.slaveConnector;
          if (!nodeRegistry || !connector) throw Error('No enrolled mesh available');
          const target = nodeRegistry.peerReviewTarget(id);
          return {
            pin: target.pin,
            open: () => connector.pinnedService(target.host, target.port, id, target.managementIdentity, 'OmnitronFlowReviewPeer'),
          };
        }));
        await this.app.netron.peer.exposeService(new FlowReviewPeerRpcService(reviewHost));
        this.flowRuntime = runtime;
        runtime.listen(this.eventBroadcaster);
      }

      // Trace collector RPC service
      const { TraceRpcService: TraceRpc } = await import('../services/trace-collector.rpc-service.js');
      const traceCollector = await container.resolveAsync<TraceCollectorService>(TRACE_COLLECTOR_TOKEN);
      const traceRpcService = new TraceRpc(traceCollector);
      await this.app.netron.peer.exposeService(traceRpcService);

      // Deploy RPC service
      const { DeployRpcService: DeployRpc } = await import('../services/deploy.rpc-service.js');
      const deployService = await container.resolveAsync(DEPLOY_SERVICE_TOKEN);
      const deployRpcService = new DeployRpc(deployService);
      await this.app.netron.peer.exposeService(deployRpcService);
    }

    const { ClusterRpcService } = await import('../cluster/cluster.rpc-service.js');
    const clusterReader = new ClusterRpcService(this.leaderElection, audience);
    this.nodeManagerRpcService?.setClusterReader(clusterReader);
    await this.app.netron.peer.exposeService(clusterReader);
  }

  // ============================================================================
  // Log Persistence Wiring
  // ============================================================================

  private async wireLogPersistence(): Promise<void> {
    if (!this.app) return;

    const orchestrator = await this.app.container.resolveAsync<OrchestratorService>(ORCHESTRATOR_TOKEN);
    const logManager = await this.app.container.resolveAsync<LogManager>(LOG_MANAGER_TOKEN);
    const logCollector = await this.app.container.resolveAsync<LogCollectorService>(LOG_COLLECTOR_TOKEN);

    if (this.execution) {
      this.execution.setLogCollector(logCollector);
      orchestrator.onAppLog((appName, line, context) => logCollector.ingestPinoLine(appName, line, context));
    } else {
      logCollector.setCaptureStatus('local');
      if (logManager.journal) {
        logCollector.setSourceJournal(logManager.journal);
        logCollector.setSourceStats(() => logManager.journalStats());
      }
      else logManager.onRecord((appName, record) => logCollector.ingestRecord(appName, record));
      orchestrator.onAppLog((appName, line, context) => logManager.appendToFile(appName, line, context));
    }

    // Wire daemon's own logs into LogCollector (buffered since pino starts before DI)
    const collectorStream = getDaemonLogCollectorStream();
    if (collectorStream) {
      collectorStream.setCollector(logCollector);
    }

    logManager.onRotate(async (appName, _file, type) => {
      if (appName !== 'omnitron') return;
      const writer = type === 'error' ? getDaemonErrorStream() : getDaemonLogStream();
      if (!writer) throw new Error('Daemon log writer is unavailable during rotation');
      await writer.reopen();
    });
  }

  // ============================================================================
  // Crash Recovery Check
  // ============================================================================

  private async checkCrashRecovery(logger: import('@omnitron-dev/titan/module/logger').ILogger): Promise<void> {
    if (!this.app) return;

    const stateStore = await this.app.container.resolveAsync<StateStore>(STATE_STORE_TOKEN);
    // First-touch init reads from SQLite (and migrates the legacy
    // JSON snapshot in-place if one exists). Subsequent reads via
    // `load()` are synchronous from the in-memory cache.
    await stateStore.init();
    const previousState = stateStore.load();
    if (previousState) {
      const runningApps = previousState.apps.filter((a) => a.status === 'online' || a.status === 'starting');
      if (runningApps.length > 0) {
        logger.warn(
          {
            previousApps: runningApps.map((a) => ({ name: a.name, pid: a.pid, status: a.status })),
            crashedAt: new Date(previousState.updatedAt).toISOString(),
          },
          'Detected unclean shutdown — previous daemon had running apps'
        );
      }
      stateStore.clear();
    }
  }

  // ============================================================================
  // Infrastructure Provisioning (Phase 1: full pipeline with gate)
  // ============================================================================

  private async startInfrastructure(
    config: IEcosystemConfig,
    options: DaemonStartOptions | undefined,
    logger: import('@omnitron-dev/titan/module/logger').ILogger,
  ): Promise<void> {
    if (!this.app) return;

    const gate = await this.app.container.resolveAsync<InfrastructureGate>(INFRASTRUCTURE_GATE_TOKEN);

    if (options?.noInfra) {
      gate.markFailed('Infrastructure provisioning skipped (--no-infra)');
      return;
    }

    const isSlave = this.dc.role === 'slave';
    const startTime = Date.now();

    // Step 2: Provision app infrastructure (postgres, redis, minio) if declared.
    //
    // Two ownership models share this slot historically:
    //
    //   (a) Top-level apps declared directly in the daemon config — the
    //       daemon owns their infra here, marks the gate ready, and apps
    //       in the top-level `apps: []` proceed.
    //
    //   (b) Project/stack mode — infra is owned by `StackInfrastructureManager`
    //       per `(project, stack)` and provisioned later by
    //       `projectService.startStack`. Running both passes can collide
    //       on the SAME service name with different prefixes (D14): the
    //       daemon path uses prefix `omnitron-` while the stack path
    //       sets `${project}-${stack}-`. With a non-trivial top-level
    //       `infrastructure.services` map the daemon would create a
    //       parallel set of containers that nobody owns and the stack's
    //       provision later races them on ports.
    //
    // Resolution: if any project has enabled stacks, defer infra entirely
    // to stack provision and mark the gate ready immediately. Top-level
    // `infrastructure.services` is informational in this mode (used by
    // stack auto-detection upstream); the daemon does not provision it
    // again here.
    if (this.dc.cluster?.enabled) {
      logger.info('Cluster enrollment defers application infrastructure provisioning to the elected controller');
      gate.markReady({ services: {}, ready: true });
      return;
    }
    const { ProjectRegistry } = await import('../project/registry.js');
    const projects = ProjectRegistry.open().listRegistrations();
    const projectModeActive = projects.some(
      (p) => Array.isArray(p.enabledStacks) && p.enabledStacks.length > 0,
    );

    if (!projectModeActive && await readColdBatch(OMNITRON_HOME)) throw Error('The local update requires verified project-owned infrastructure');
    if (projectModeActive) {
      logger.info(
        { projects: projects.length },
        'project mode active — daemon-level infrastructure deferred to stack provision',
      );
      gate.markReady({ services: {}, ready: true });
      return;
    }

    if (config.infrastructure && !isSlave) {
      try {
        // The control-plane database was prepared before DI. This allocator
        // owns application services only, including when PostgreSQL is external.
        this.infraService = new InfrastructureService(logger, resolveInfrastructureDefinition({ config: config.infrastructure }));
        const infraState = await this.infraService.provision(undefined, 'automatic');

        const provisionTimeMs = Date.now() - startTime;
        gate.markReady(infraState);

        this.eventBroadcaster?.broadcast(INFRA_EVENTS.READY, {
          services: Object.keys(infraState.services),
          provisionTimeMs,
        } satisfies InfraReadyEvent);

        logger.info(
          { services: Object.keys(infraState.services), provisionTimeMs },
          'App infrastructure provisioned and healthy'
        );
      } catch (err) {
        const reason = (err as Error).message;
        gate.markFailed(reason);

        this.eventBroadcaster?.broadcast(INFRA_EVENTS.FAILED, {
          error: reason,
        } satisfies InfraFailedEvent);

        logger.error({ error: reason }, 'Failed to provision app infrastructure');

        // Fail-fast unless explicitly opted out via `--no-infra` (handled
        // earlier by skipping this branch). Re-throw so daemon startup
        // surfaces the actual cause to the operator instead of leaving the
        // daemon "running" with a half-broken state.
        const allowDegraded = (config as { allowDegradedInfra?: boolean }).allowDegradedInfra === true;
        if (!allowDegraded) {
          const throwable = new Error(
            `Daemon infrastructure provisioning failed: ${reason}\n` +
            `Stack apps will not start until this is resolved.\n` +
            `Fix the underlying issue (Docker socket, image pull, port, …) and run 'omnitron up' again.\n` +
            `To deliberately run with no managed infra (external services), pass --no-infra to 'omnitron up'.`
          );
          (throwable as any).code = 'DAEMON_INFRA_PROVISIONING_FAILED';
          (throwable as any).cause = err;
          throw throwable;
        }
        logger.warn('allowDegradedInfra=true — apps with infrastructure requirements may fail to start');
      }
    } else {
      // No infrastructure declared — mark gate as ready with empty state
      gate.markReady({ services: {}, ready: true });
    }
  }

  /**
   * Remove orphan containers that Docker auto-restarted after a system reboot
   * but don't belong to any currently registered project/stack.
   *
   * Containers are identified via the `omnitron.managed=true` label.
   * Internal containers (omnitron-pg, omnitron-nginx) are always kept.
   * Stack containers without `omnitron.stack` label (legacy) that conflict
   * with current stack containers are stopped.
   */
  private async reconcileOrphanContainers(
    logger: ILogger,
    projects: { name: string; enabledStacks?: string[] }[],
    projectService: ProjectService,
  ): Promise<void> {
    const { listManagedContainers, stopContainer, removeContainer } =
      await import('../infrastructure/container-runtime.js');
    const { decideOrphans } = await import('../infrastructure/orphan-containers.js');

    const managed = await listManagedContainers({ orThrow: true });
    if (managed.length === 0) return;

    // Build set of expected container name prefixes from registered projects/stacks
    const expectedPrefixes = new Set<string>();
    const internalNames = new Set(['omnitron-pg', 'omnitron-nginx']);

    // Load each project's config FIRST. `listStacks` reads the loaded-config
    // cache and returns [] for a project whose config has not been read —
    // and this runs before the per-project load loop further down, whose own
    // comment says loading "populates internal cache used by listStacks".
    //
    // So on every boot where projects come from the registry rather than CWD
    // auto-detection — the normal case — `expectedPrefixes` was EMPTY and
    // every managed container looked like an orphan. Measured from this
    // daemon's own log, 2026-09-12 12:46, ten RUNNING containers removed in
    // fourteen seconds: postgres, redis, bitcoin, monero (daemon and wallet),
    // nominatim, tor, tiles, minio, gateway — each logged as "not part of any
    // registered stack" while being part of the registered stack.
    //
    // Named volumes survived (`docker rm -f`, no `-v`), so this cost a cold
    // restart of every service rather than the chain data. That is luck, not
    // design.
    let expectationsComplete = true;
    for (const project of projects) {
      try {
        await projectService.loadProjectConfig(project.name);
      } catch (err) {
        expectationsComplete = false;
        logger.warn(
          { project: project.name, error: (err as Error).message },
          'Could not read this project’s stacks — skipping orphan reconciliation rather than guessing',
        );
        continue;
      }
      const stacks = projectService.listStacks(project.name);
      if (stacks.length === 0) expectationsComplete = false;
      for (const stack of stacks) {
        expectedPrefixes.add(`${project.name}-${stack.name}-`);
      }
    }

    // Whether anything may be removed is one decision with several ways of
    // being wrong, and every way it has been wrong so far was a mistake about
    // what the inputs MEANT. It lives in `decideOrphans`, where it can be
    // pinned in a test rather than discovered on a host.
    const decision = decideOrphans({
      isSlave: this.dc?.role === 'slave',
      managed: managed.map((c) => ({
        name: c.name,
        status: c.status,
        project: c.project,
        stack: c.stack,
        internal: c.labels?.['omnitron.internal'] === 'true',
      })),
      projects: projects.map((p) => p.name),
      expectedPrefixes: [...expectedPrefixes],
      expectationsComplete,
      internalNames: [...internalNames],
    });

    if (decision.action === 'skip') {
      logger.warn(
        { managed: managed.length, expectedPrefixes: expectedPrefixes.size, because: decision.because },
        'Orphan reconciliation skipped',
      );
      return;
    }

    let orphanCount = 0;
    for (const name of decision.containers) {
      const container = managed.find((c) => c.name === name)!;
      logger.info(
        { container: container.name, status: container.status },
        'Removing orphan container (not part of any registered stack)',
      );
      try {
        if (!container.containerId || !/^[a-f0-9]{64}$/.test(container.containerId)) throw new Error('Orphan has no immutable identity');
        if (container.status === 'running') await stopContainer(container.containerId);
        await removeContainer(container.containerId, { graceful: true });
        orphanCount++;
      } catch (err) {
        logger.warn(
          { container: container.name, error: (err as Error).message },
          'Failed to remove orphan container',
        );
      }
    }

    if (orphanCount > 0) {
      logger.info({ removed: orphanCount }, 'Orphan container cleanup complete');
    }
  }

  // ============================================================================
  // Health Indicators (Phase 2: titan-health custom indicators)
  // ============================================================================

  private async registerHealthIndicators(): Promise<void> {
    if (!this.app) return;

    try {
      const titanHealth = await this.app.container.resolveAsync<IHealthService>(TITAN_HEALTH_TOKEN);
      const orchestrator = await this.app.container.resolveAsync<OrchestratorService>(ORCHESTRATOR_TOKEN);

      // Docker containers health indicator
      titanHealth.registerIndicator(runtimeDiagnostics);
      const { LogSinkHealthIndicator } = await import('../monitoring/log-sink-health.indicator.js');
      titanHealth.registerIndicator(new LogSinkHealthIndicator(await this.app.container.resolveAsync<ILoggerModule>(LOGGER_SERVICE_TOKEN)));
      await orchestrator.configureReadiness(this.dc.applicationReadiness ?? {});
      const projects = await this.app.container.resolveAsync<ProjectService>(PROJECT_SERVICE_TOKEN);
      titanHealth.registerIndicator(new DockerHealthIndicator(() => this.infraService, undefined,
        () => projects.getInfrastructureHealthContext(), () => {
          if (this.dc.role !== 'slave' || !this.dc.executionHost?.enabled ||
              !initialHostWithoutDocker(OMNITRON_HOME, this.watchConfig)) return false;
          const owner = this.execution?.state();
          if (owner?.phase !== 'active' || owner.connection.status !== 'connected') return undefined;
          return !orchestrator.list().length && !projects.listWorkspaceNames().length;
        }));

      // Managed apps health indicator
      titanHealth.registerIndicator(new AppHealthIndicator(orchestrator));
      const { MetricsStorageIndicator } = await import('../monitoring/metrics-storage.indicator.js');
      titanHealth.registerIndicator(new MetricsStorageIndicator(await this.app.container.resolveAsync<IMetricsService>(TITAN_METRICS_TOKEN)));

      // How long the loop has stood still, and when — the number the console
      // reads for a node that went quiet.
      if (this.eventLoopWatch) titanHealth.registerIndicator(new EventLoopStallIndicator(this.eventLoopWatch));

      // The console asks every node for its own indicators, and a daemon has
      // no mesh connection to itself — so the local node's answer comes from
      // here. Registered beside the indicators rather than in the wiring
      // above, because this is the object that has just been given them.
      this.nodeManagerRpcService?.setTitanHealth(titanHealth);
    } catch (error) {
      runtimeDiagnostics.failure('runtime.health-registration', 'Health indicators could not be registered', error);
    }
  }

  // ============================================================================
  // File Watching (dev mode)
  // ============================================================================

  private async configureWatch(
    options: DaemonStartOptions | undefined,
    logger: import('@omnitron-dev/titan/module/logger').ILogger,
  ): Promise<void> {
    if (!this.app) return;
    const orchestrator = await this.app.container.resolveAsync<OrchestratorService>(ORCHESTRATOR_TOKEN);
    const enabled = !!options?.watch && !options?.noWatch && !this.dc?.cluster?.enabled;
    if (options?.watch && !options.noWatch && this.dc?.cluster?.enabled) logger.warn('File-triggered restarts require standalone lifecycle authority');
    orchestrator.devMode = enabled;
    await orchestrator.setWatchMode(enabled, options?.watchApps);
  }

  // ============================================================================
  // Start Managed Apps
  // ============================================================================

  /**
   * Start all projects and their enabled stacks.
   *
   * The daemon is a UNIFIED CONTROL PLANE — it manages ALL registered projects
   * and ALL their stacks simultaneously. A single host can run:
   *   - Project A: dev (local), test (remote), prod (cluster)
   *   - Project B: dev (local)
   *   - Project C: dev (local), staging (remote)
   * All at the same time.
   */
  private async startApps(
    _config: IEcosystemConfig,
    logger: import('@omnitron-dev/titan/module/logger').ILogger,
  ): Promise<void> {
    if (!this.app) return;

    const projectService = await this.app.container.resolveAsync<ProjectService>(PROJECT_SERVICE_TOKEN);
    this.startupAbort.signal.throwIfAborted();
    let allProjects = projectService.listProjectRegistrations();

    // Auto-register project from CWD if no projects registered
    if (allProjects.length === 0) {
      try {
        // Use ProjectService's own registry to auto-detect — keeps in-memory state consistent
        projectService.autoDetectProject();
        allProjects = projectService.listProjectRegistrations();
        if (allProjects.length > 0) {
          const p = allProjects[0]!;
          await projectService.loadProjectConfig(p.name);
          logger.info({ project: p.name, path: p.path }, 'Auto-registered project from CWD');
        }
      } catch (err) {
        logger.debug({ error: (err as Error).message }, 'No project auto-detected from CWD');
      }
    }

    if (allProjects.length === 0) {
      logger.info('No projects registered. Use `omnitron project add <name> <path>` or run from a directory with omnitron.config.ts');
      return;
    }

    // Each stack checks its own declared infrastructure through startStack.
    // A missing local Docker daemon must not delay remote attachment or
    // application-only stacks. Failed local provisioning remains visible and
    // the enabled-stacks reconciler retries that stack independently.

    // Reconcile orphan containers: stop/remove any omnitron.managed containers
    // that don't belong to current registered projects/stacks (e.g. leftovers from
    // a previous session or auto-restarted by Docker after a system reboot).
    try {
      if (!this.dc?.cluster?.enabled && !await readColdBatch(OMNITRON_HOME)) await this.reconcileOrphanContainers(logger, allProjects, projectService);
    } catch (err) {
      logger.warn({ error: (err as Error).message }, 'Orphan container reconciliation failed — continuing');
    }

    // Iterate ALL registered projects and start their enabled stacks
    let totalStacks = 0;

    for (const project of allProjects) {
      this.startupAbort.signal.throwIfAborted();
      let enabledStacks: string[];
      try {
        await projectService.loadProjectConfig(project.name);
        // Enumerate declared names only. Opening every remote release here
        // would make a detached archive fatal to otherwise independent stacks.
        const available = new Set(projectService.listStackNames(project.name));
        enabledStacks = (project.enabledStacks ?? []).filter(name => available.has(name));
      } catch (err) {
        logger.warn(
          { project: project.name, error: (err as Error).message },
          'Failed to load project config — skipping'
        );
        continue;
      }

      if (enabledStacks.length === 0) {
        logger.debug({ project: project.name }, 'No enabled stacks — skipping');
        continue;
      }

      logger.info(
        { project: project.name, stacks: enabledStacks },
        'Starting project stacks'
      );

      // Start each enabled stack
      for (const stackName of enabledStacks) {
        this.startupAbort.signal.throwIfAborted();
        try {
          const result = await projectService.startStack(project.name, stackName, { source: 'boot' });
          if (result.type === 'local' && result.status !== 'running') {
            logger.warn({ project: project.name, stack: stackName, status: result.status, notUp: result.notUp }, 'Stack start incomplete during boot');
          } else {
            totalStacks++;
          }
        } catch (err) {
          logger.error(
            { project: project.name, stack: stackName, error: (err as Error).message },
            'Failed to start stack — continuing with remaining'
          );
        }
      }
    }

    logger.info(
      { projects: allProjects.length, stacks: totalStacks },
      'All projects and stacks initialized'
    );

    // Keep converging after boot: retry failed resumes (with backoff) and
    // re-start enabled stacks that later fall over. One-shot boot resume is
    // not enough — see the 2026-07-11 Docker-race incident.
    this.startupAbort.signal.throwIfAborted();
    projectService.startEnabledStacksReconciler();
  }

  // ============================================================================
  // Scheduled Tasks (Phase 2: titan-scheduler replaces bare setInterval)
  // ============================================================================

  private async startScheduledTasks(
    config: IEcosystemConfig,
    logger: import('@omnitron-dev/titan/module/logger').ILogger,
  ): Promise<void> {
    if (!this.app) return;

    const container = this.app.container;

    const isSlave = this.dc.role === 'slave';

    try {
      const scheduler = await container.resolveAsync<SchedulerService>(SCHEDULER_SERVICE_TOKEN);
      const orchestrator = await container.resolveAsync<OrchestratorService>(ORCHESTRATOR_TOKEN);
      const titanMetrics = await container.resolveAsync<IMetricsService>(TITAN_METRICS_TOKEN);
      const logManager = await container.resolveAsync<LogManager>(LOG_MANAGER_TOKEN);

      // Master-only services (require PG)
      const authService = !isSlave ? await container.resolveAsync<AuthService>(AUTH_SERVICE_TOKEN) : null;
      // Both roles: a node evaluates its own alarms on its SQLite (daemon.module.ts).
      const alertService = await container.resolveAsync<AlertService>(ALERT_SERVICE_TOKEN);
      const fleetService = !isSlave ? await container.resolveAsync<FleetService>(FLEET_SERVICE_TOKEN) : null;

      this.metricSampling = registerDaemonJobs(scheduler, {
        logger,
        diagnostics: runtimeDiagnostics,
        orchestrator,
        authService,
        metricsService: titanMetrics,
        metricsInitiallyPaused: !this.backendAdmitted,
        alertService,
        fleetService,
        logManager,
        infraService: this.infraService,
        metricsInterval: config.monitoring.metrics.interval,
        healthCheckInterval: config.monitoring.healthCheck.interval,
      });

      // Start titan-metrics collection + flush
      titanMetrics.start();
      logger.info('Daemon scheduler started with all periodic jobs');
    } catch (err) {
      runtimeDiagnostics.failure('runtime.scheduler-startup', 'Periodic daemon jobs could not be registered', err,
        'Repair the scheduler or its dependencies and restart safely; there is no manual timer fallback.');
    }
  }

  // ============================================================================
  // Background Services (telemetry, traces, fleet, leader election)
  // ============================================================================

  private async startBackgroundServices(
    config: IEcosystemConfig,
    logger: import('@omnitron-dev/titan/module/logger').ILogger,
  ): Promise<void> {
    if (!this.app) return;

    const container = this.app.container;
    const isSlave = this.dc.role === 'slave';

    // Local application telemetry uses the controller's persistent log sink.
    if (!isSlave) {
      try {
        const telemetryRelay = await container.resolveAsync<TelemetryRelayService>(TELEMETRY_RELAY_TOKEN);
        await telemetryRelay.start();
        logger.info({ nodeId: telemetryRelay.nodeId, role: telemetryRelay.role }, 'Telemetry relay started');
      } catch (err) {
        runtimeDiagnostics.failure('runtime.telemetry-startup', 'Telemetry relay failed to start', err);
      }
    }

    // Register self in fleet (master only — requires PG). `registerSelf`, so
    // the service remembers which row is this daemon's: the fleet-heartbeat
    // job beats that row, and had only the literal 'self' before.
    if (!isSlave) {
      try {
        const fleetService = await container.resolveAsync<FleetService>(FLEET_SERVICE_TOKEN);
        await fleetService.registerSelf({
          hostname: os.hostname(),
          address: advertisedAddress(this.dc.host),
          port: this.dc.port,
          role: 'leader',
          metadata: { pid: process.pid, version: CLI_VERSION, httpPort: this.dc.httpPort, rpcPort: this.rpcHttpPort },
        });
      } catch (error) {
        runtimeDiagnostics.failure('runtime.fleet-registration', 'The daemon could not register its fleet identity', error);
      }
    }

    // Start sync service (slave→master data replication)
    // Slaves buffer data locally and wait for master to connect and pull.
    // Master initiates connections to slaves (slaves are always reachable).
    if (this.syncService) {
      this.syncService.start();
      if (this.dc.role === 'slave') {
        logger.info({ role: 'slave' }, 'Sync service started — buffering locally, waiting for master to connect');
      }
    }

    // Start trace collector (master only — requires PG)
    if (!isSlave) {
      try {
        const traceCollector = await container.resolveAsync<TraceCollectorService>(TRACE_COLLECTOR_TOKEN);
        traceCollector.start();
        logger.info('Trace collector started');
      } catch (err) {
        runtimeDiagnostics.failure('runtime.trace-startup', 'Trace collector failed to start', err);
      }
    }

    // Start leader election (cluster mode, master only)
    // LeaderElection instance is already created in exposeRpcServices(); just start it here.
    if (this.leaderElection && !isSlave) {
      try {
        await this.leaderElection.start();
        logger.info({ cluster: true }, 'Leader election started');

        const loggerModule = await container.resolveAsync<ILoggerModule>(LOGGER_SERVICE_TOKEN);
        const { ConfigSyncService } = await import('../cluster/config-sync.js');
        this.configSyncService = new ConfigSyncService(config, loggerModule.logger);
      } catch (err) {
        runtimeDiagnostics.failure('runtime.leader-startup', 'Leader election failed to start', err);
      }
    }
  }

  // ============================================================================
  // Health Monitor System Worker
  // ============================================================================

  /**
   * Start the health-monitor system worker, and keep it started.
   *
   * Three things were wrong with the previous version, and they compounded
   * into one outage:
   *
   *  - It returned SILENTLY when a precondition failed, so a daemon that
   *    never checked a single node looked exactly like one that checked them
   *    all. Each branch now says which precondition it was.
   *  - Nothing watched the worker's process. When it died, the master kept
   *    the proxy, and every fleet check — the console's Refresh, the Check
   *    button, `omnitron node check` — answered
   *    `TitanError: Service with id HealthMonitor@1.0.0 not found`. Observed
   *    live: a fleet frozen at the worker's last report for two days, with
   *    the console rendering it as current.
   *  - The fallback timer existed only inside the catch for a FAILED SPAWN,
   *    so a worker that started and later crashed had no fallback at all.
   *
   * The worker is now respawned with backoff, the proxy is dropped the moment
   * its process ends, and the daemon runs the checks itself in the meantime.
   */
  private async startHealthMonitorWorker(
    logger: import('@omnitron-dev/titan/module/logger').ILogger,
  ): Promise<void> {
    if (this.isShuttingDown || this.dc.role === 'slave') return; // Slaves do not manage a fleet.
    if (!this.app) {
      logger.warn({}, 'Health monitor not started — application is not available');
      return;
    }
    if (!this.nodeManagerService) {
      logger.warn({}, 'Health monitor not started — node manager was not constructed');
      return;
    }

    const nodeManager = this.nodeManagerService;

    try {
      const titanPm = await import('@omnitron-dev/titan-pm');
      const { SystemWorkerManager } = await import('../workers/system-worker-manager.js');
      const nodePath = await import('node:path');
      const { omnitronPgConnectionString } = await import('../database/connection.js');

      // Resolve PM from DI
      const pm = await this.app.container.resolveAsync<any>(titanPm.PM_MANAGER_TOKEN);

      const loggerModule = await this.app.container.resolveAsync<ILoggerModule>(LOGGER_SERVICE_TOKEN);
      if (this.isShuttingDown) return;
      const workerManager = new SystemWorkerManager(pm, loggerModule.logger.child({ component: 'system-workers' }));
      this.systemWorkerManager = workerManager;

      // Get worker process path. The naive heuristic of "tsx in execArgv → .ts"
      // is wrong: the daemon binary itself is loaded with `--import tsx/esm`
      // (so transpilation works for any .ts in the tree), but the *daemon
      // entry* may still be the compiled .js. We must check what physically
      // exists alongside the running daemon, not what's in execArgv.
      const thisDir = nodePath.dirname(fileURLToPath(import.meta.url));
      const workersDir = nodePath.resolve(thisDir, '..', 'workers');
      const tsPath = nodePath.join(workersDir, 'health-monitor-process.ts');
      const jsPath = nodePath.join(workersDir, 'health-monitor-process.js');
      const fsMod = await import('node:fs');
      const workerPath = fsMod.existsSync(jsPath)
        ? jsPath
        : fsMod.existsSync(tsPath)
          ? tsPath
          : jsPath; // fall through to .js — error will be clear if missing

      const spawnOpts: { startupTimeout?: number } = {};
      // What the worker has to do before it can report ready is create a
      // Titan application — a DI container, a module graph and a PG pool.
      // Managed applications get two to five minutes for that; this was
      // thirty seconds, and on a loaded host it expired on every attempt.
      // A deadline shorter than the work turns a healthy subsystem into one
      // that is started and killed for ever, which is what was observed:
      // fifty minutes of restart attempts, none of which could have finished.
      spawnOpts.startupTimeout =
        this.dc.healthMonitor?.startupTimeoutMs
        ?? DEFAULT_DAEMON_CONFIG.healthMonitor?.startupTimeoutMs
        ?? 120_000;
      this.healthWorkerStartupTimeout = spawnOpts.startupTimeout;

      /**
       * The worker's configuration.
       *
       * Read at every spawn, not once: the operator's check settings live in
       * the node manager and change at runtime. The fallbacks come from
       * `DEFAULT_DAEMON_CONFIG` rather than being written out again here —
       * the inline copies said 30 s and 7 days while the declared defaults
       * said 60 s and 90 days, so which numbers a deployment got depended on
       * whether its config file happened to mention `healthMonitor` at all.
       */
      const buildConfig = () => {
        const declared = DEFAULT_DAEMON_CONFIG.healthMonitor ?? {};
        const configured = this.dc.healthMonitor ?? {};
        const operator = nodeManager.getCheckConfig();
        return {
          intervalMs: configured.intervalMs ?? declared.intervalMs ?? 60_000,
          concurrency: operator.concurrency,
          offlineTimeoutMs: configured.offlineTimeoutMs ?? declared.offlineTimeoutMs ?? 90_000,
          pingTimeout: operator.pingTimeout,
          sshTimeout: operator.sshTimeout,
          omnitronCheckTimeout: operator.omnitronCheckTimeout,
          pingEnabled: operator.pingEnabled,
          retentionDays: configured.retentionDays ?? declared.retentionDays ?? 90,
          // Was a hard-coded DSN, password included, in this file — the sixth
          // copy of literals `database/connection.ts` exists to be the only
          // copy of. A daemon pointed elsewhere by OMNITRON_DATABASE_URL wrote
          // its check history to a database nothing else used.
          dbUrl: omnitronPgConnectionString(),
        };
      };

      this.healthWorkerSpawn = async () => {
        const healthConfig = buildConfig();
        const nodesJson = JSON.stringify(await nodeManager.getNodeCheckTargets());
        if (this.isShuttingDown) return;
        const proxy = await workerManager.spawn(
          'health-monitor',
          workerPath,
          { configJson: JSON.stringify(healthConfig), nodesJson },
          spawnOpts,
        );

        // Wire IPC: worker → master status cache updates via PM's public API
        workerManager.onMessage('health-monitor', (msg: any) => {
          if (msg?.type === 'health:status_batch' && Array.isArray(msg.summaries)) {
            nodeManager.updateStatusCacheFromWorker(msg.summaries);
            this.broadcastNodeCheckCompleted(msg.summaries);
          }
        });

        if (this.nodeManagerRpcService) {
          this.nodeManagerRpcService.setHealthWorkerProxy(proxy as any);
        }
        this.healthWorkerRestartAttempts = 0;
        this.stopFallbackNodeChecks();
        logger.info({ intervalMs: healthConfig.intervalMs }, 'Health monitor system worker started');
      };

      // A worker that ends — crash or deliberate stop — must take its proxy
      // with it. `expected` is true only while the daemon is shutting down,
      // which is also when a respawn would be wrong.
      workerManager.onExit('health-monitor', (exit) => {
        this.nodeManagerRpcService?.setHealthWorkerProxy(null);
        if (exit.expected || this.isShuttingDown) return;
        this.startFallbackNodeChecks(logger);
        this.scheduleHealthMonitorRestart(logger);
      });

      // Operator changes to the check settings have to reach the process that
      // performs the checks. They reached a field on the node manager that
      // only the daemon's own fallback path read, so turning ping off in the
      // console turned nothing off.
      nodeManager.on('checkConfig:changed', () => {
        void callWorkerMethod(workerManager, 'updateConfig', JSON.stringify(buildConfig())).catch((err: Error) => {
          logger.warn({ error: err.message }, 'Failed to push check config to health monitor');
        });
      });

      // Wire node CRUD events → sync to worker
      let nodeSyncRevision = 0;
      const syncNodesToWorker = async () => {
        if (!workerManager.get('health-monitor')) return;
        const revision = ++nodeSyncRevision;
        const targets = await nodeManager.getNodeCheckTargets();
        if (revision !== nodeSyncRevision) return;
        await callWorkerMethod(workerManager, 'updateNodes', JSON.stringify(targets)).catch((err: Error) => {
          logger.warn({ error: err.message }, 'Failed to sync node list to health monitor');
        });
      };
      nodeManager.on('node:added', syncNodesToWorker);
      nodeManager.on('node:updated', syncNodesToWorker);
      nodeManager.on('node:ssh-trust-changed', syncNodesToWorker);
      nodeManager.on('node:removed', syncNodesToWorker);

      // A node changing state is the event the console subscribes to. Four of
      // the five NODE_EVENTS channels were declared and never emitted.
      nodeManager.on('node:health', (t: import('../services/node-manager.service.js').NodeHealthTransition) => {
        this.broadcastNodeTransition(t);
      });

      // Wire PG repository for direct history reads (bypasses worker)
      if (this.nodeManagerRpcService) {
        try {
          const db = await this.app!.container.resolveAsync(OMNITRON_DB_TOKEN);
          const { NodeHealthRepository } = await import('../services/node-health.repository.js');
          this.nodeManagerRpcService.setHealthRepository(new NodeHealthRepository(db));
        } catch {
          logger.warn({}, 'Could not wire health repository — PG may not be ready');
        }
      }

      // The console needs these to size its uptime bars against history that
      // actually exists.
      const bootConfig = buildConfig();
      nodeManager.setHistoryConfig({
        uptimeIntervalMs:
          this.dc.healthMonitor?.uptimeIntervalMs
          ?? DEFAULT_DAEMON_CONFIG.healthMonitor?.uptimeIntervalMs
          ?? 86_400_000,
        retentionDays: bootConfig.retentionDays,
      });

      await this.healthWorkerSpawn();
    } catch (err) {
      if (this.isShuttingDown) return;
      logger.warn(
        { error: (err as Error).message },
        'Health monitor worker failed to start — falling back to direct checks'
      );
      this.startFallbackNodeChecks(logger);
      if (this.healthWorkerSpawn) this.scheduleHealthMonitorRestart(logger);
    }
  }

  /**
   * Try the health-monitor worker again, backing off.
   *
   * Capped at a minute: the worker is cheap to start and the fleet view is
   * blind without it, but a worker that cannot start (a missing file, a bad
   * runtime) must not be respawned in a tight loop for the life of the daemon.
   */
  private scheduleHealthMonitorRestart(
    logger: import('@omnitron-dev/titan/module/logger').ILogger,
  ): void {
    if (this.healthWorkerRestartTimer || this.isShuttingDown || !this.healthWorkerSpawn) return;

    const attempt = ++this.healthWorkerRestartAttempts;
    const delay = Math.min(60_000, 2_000 * 2 ** Math.min(attempt - 1, 5));
    logger.warn({ attempt, delayMs: delay }, 'Health monitor worker is down — restarting');

    this.healthWorkerRestartTimer = setTimeout(() => {
      this.healthWorkerRestartTimer = null;
      if (this.isShuttingDown || !this.healthWorkerSpawn) return;
      this.healthMonitorStartup = this.healthWorkerSpawn().catch((err: Error) => {
        if (this.isShuttingDown) return;
        logger.warn(
          { attempt, startupTimeoutMs: this.healthWorkerStartupTimeout, error: err.message },
          'Health monitor worker restart failed',
        );
        this.scheduleHealthMonitorRestart(logger);
      });
    }, delay);
    this.healthWorkerRestartTimer.unref();
  }

  /**
   * Run node checks in the daemon while the worker is unavailable.
   *
   * Idempotent, and stopped as soon as the worker is back — two check loops
   * against the same fleet would double every remote host's load and write
   * two rows per interval.
   */
  private startFallbackNodeChecks(
    logger: import('@omnitron-dev/titan/module/logger').ILogger,
  ): void {
    if (this.fallbackNodeCheckTimer || !this.nodeManagerService) return;
    const declared = DEFAULT_DAEMON_CONFIG.healthMonitor ?? {};
    const intervalMs = this.dc.healthMonitor?.intervalMs ?? declared.intervalMs ?? 60_000;
    logger.warn({ intervalMs }, 'Checking nodes from the daemon until the health monitor returns');
    this.fallbackNodeCheckTimer = setInterval(() => {
      void this.nodeManagerService?.checkAllNodes();
    }, intervalMs);
    this.fallbackNodeCheckTimer.unref();
    void this.nodeManagerService.checkAllNodes();
  }

  private stopFallbackNodeChecks(): void {
    if (!this.fallbackNodeCheckTimer) return;
    clearInterval(this.fallbackNodeCheckTimer);
    this.fallbackNodeCheckTimer = null;
  }

  /** Aggregate counts from a worker batch → one console event. */
  private broadcastNodeCheckCompleted(summaries: Array<{ status?: string }>): void {
    if (!this.eventBroadcaster) return;
    const count = (s: string) => summaries.filter((x) => x.status === s).length;
    this.eventBroadcaster.broadcast(NODE_EVENTS.CHECK_COMPLETED, {
      nodeCount: summaries.length,
      onlineCount: count('online'),
      degradedCount: count('degraded'),
      offlineCount: count('offline'),
    });
  }

  /** One node's health changing → the channel named after the new state. */
  private broadcastNodeTransition(
    transition: import('../services/node-manager.service.js').NodeHealthTransition,
  ): void {
    if (!this.eventBroadcaster) return;
    const payload = {
      nodeId: transition.nodeId,
      status: transition.status,
      ...(transition.previousStatus ? { previousStatus: transition.previousStatus } : {}),
    };
    this.eventBroadcaster.broadcast(NODE_EVENTS.STATUS_UPDATED, payload);
    const channel =
      transition.status === 'online' ? NODE_EVENTS.WENT_ONLINE
        : transition.status === 'offline' ? NODE_EVENTS.WENT_OFFLINE
          : transition.status === 'degraded' ? NODE_EVENTS.WENT_DEGRADED
            : null;
    if (channel) this.eventBroadcaster.broadcast(channel, payload);
  }

  // ============================================================================
  // Event Broadcasting (Phase 3: orchestrator events → WebSocket push)
  // ============================================================================

  private async wireEventBroadcasting(
    logger: import('@omnitron-dev/titan/module/logger').ILogger,
  ): Promise<void> {
    if (!this.app || !this.eventBroadcaster) return;

    const orchestrator = await this.app.container.resolveAsync<OrchestratorService>(ORCHESTRATOR_TOKEN);
    const broadcaster = this.eventBroadcaster;

    // Wire orchestrator events to broadcaster
    orchestrator.on('app:online', (appName: string) => {
      const handle = orchestrator.getHandle(appName);
      broadcaster.broadcast(APP_EVENTS.STARTED, {
        name: appName,
        pid: handle?.pid ?? null,
        mode: handle?.mode ?? 'bootstrap',
        instances: handle?.instanceCount ?? 1,
      } satisfies AppStartedEvent);
    });

    orchestrator.on('app:crash', (appName: string, error: Error) => {
      const handle = orchestrator.getHandle(appName);
      broadcaster.broadcast(APP_EVENTS.CRASHED, {
        name: appName,
        error: error.message,
        restarts: handle?.restarts ?? 0,
        critical: handle?.entry.critical ?? false,
      } satisfies AppCrashedEvent);
    });

    orchestrator.on('app:restart', (appName: string, attempt: number) => {
      broadcaster.broadcast(APP_EVENTS.RESTARTING, {
        name: appName,
        attempt,
      } satisfies AppRestartingEvent);
    });

    // Wire project/stack events
    const projectService = await this.app.container.resolveAsync<ProjectService>(PROJECT_SERVICE_TOKEN);

    projectService.on('project:added', (name: string, projectPath: string) => {
      broadcaster.broadcast(PROJECT_EVENTS.ADDED, {
        name,
        path: projectPath,
      } satisfies ProjectAddedEvent);
    });

    projectService.on('project:removed', (name: string) => {
      broadcaster.broadcast(PROJECT_EVENTS.REMOVED, { name } satisfies ProjectRemovedEvent);
    });

    projectService.on('project:config_reloaded', (name: string) => {
      broadcaster.broadcast(PROJECT_EVENTS.CONFIG_RELOADED, { name });
    });

    projectService.on('stack:started', (project: string, stack: string, type: string, appCount: number, nodeCount: number) => {
      broadcaster.broadcast(STACK_EVENTS.STARTED, {
        project,
        stack,
        type: type as 'local' | 'remote' | 'cluster',
        appCount,
        nodeCount,
      } satisfies StackStartedEvent);
    });

    projectService.on('stack:stopped', (project: string, stack: string, reason: string) => {
      broadcaster.broadcast(STACK_EVENTS.STOPPED, {
        project,
        stack,
        reason: reason as 'manual' | 'error' | 'shutdown',
      } satisfies StackStoppedEvent);
    });

    projectService.on('stack:error', (project: string, stack: string, error: string) => {
      broadcaster.broadcast(STACK_EVENTS.ERROR, {
        project,
        stack,
        error,
      } satisfies StackErrorEvent);
    });

    projectService.on('stack:deploy_progress', (project: string, stack: string, progress: any) => {
      broadcaster.broadcast(STACK_EVENTS.DEPLOY_PROGRESS, {
        project,
        stack,
        ...progress,
      });
    });

    logger.debug('Event broadcasting wired to orchestrator and project service');
  }

  // ============================================================================
  // Watch Mode Control (used by DaemonRpcService)
  // ============================================================================

  @RecoveryMutation()
  async enableWatch(apps?: string[]): Promise<WatchedApplication[]> {
    if (!this.app) throw new Error('Daemon not started');
    const config = this.watchConfig;
    if (!config) throw new Error('Daemon watch configuration is unavailable');

    const orchestrator = await this.app.container.resolveAsync<OrchestratorService>(ORCHESTRATOR_TOKEN);
    orchestrator.devMode = true;
    await orchestrator.setWatchMode(true, apps);
    return orchestrator.getWatchedApps();
  }

  /**
   * Point the file watcher at a reloaded config, if one is running.
   *
   * Public because `DaemonRpcService.reloadConfig` is the other half of the
   * same reload — the RPC and the SIGHUP handler must not diverge on what a
   * reload updates, which is exactly how the watcher came to be left out of
   * both.
   */
  @RecoveryMutation()
  async applyWatchConfig(config: IEcosystemConfig): Promise<void> {
    this.watchConfig = config;
    if (!this.app) return;
    const orchestrator = await this.app.container.resolveAsync<OrchestratorService>(ORCHESTRATOR_TOKEN);
    for (const entry of config.apps) {
      const handle = orchestrator.getHandle(entry.name);
      // A bare name may resolve to a different registered project's app.
      // Only the same entry point may update that handle's watch policy.
      const source = entry.bootstrap ?? entry.script;
      const running = handle?.entry.bootstrap ?? handle?.entry.script;
      if (!handle || !source || !running ||
          path.resolve(entry.cwd ?? process.cwd(), source) !== path.resolve(handle.entry.cwd ?? process.cwd(), running)) continue;
      const next = { ...handle.entry };
      if (entry.watch === undefined) delete next.watch;
      else next.watch = entry.watch;
      await orchestrator.redefineApp(handle.name, next);
    }
  }

  @RecoveryMutation()
  async disableWatch(): Promise<void> {
    if (this.app) {
      const orchestrator = await this.app.container.resolveAsync<OrchestratorService>(ORCHESTRATOR_TOKEN);
      await orchestrator.setWatchMode(false);
    }
  }

  /** Reports the owner's native and esbuild registrations for every project. */
  async getWatchStatus(): Promise<{
    enabled: boolean;
    watching: boolean;
    reason?: string;
    apps: WatchedApplication[];
  }> {
    const orchestrator = this.app
      ? await this.app.container.resolveAsync<OrchestratorService>(ORCHESTRATOR_TOKEN) : null;
    const apps = orchestrator?.getWatchedApps() ?? [];
    return {
      enabled: !!orchestrator?.devMode,
      watching: apps.length > 0,
      ...(apps.length ? {} : { reason: orchestrator?.devMode ? 'no enabled app matches the watch policy' : 'watching is disabled' }),
      apps,
    };
  }

  // ============================================================================
  // Lifecycle
  // ============================================================================

  /**
   * Trigger graceful shutdown via Application's lifecycle system.
   * Called by DaemonRpcService.shutdown() for the `omnitron down` CLI command.
   */
  async stop(): Promise<void> {
    if (!this.app) return;
    this.stopApplicationsOnExit = true;
    await this.app.shutdown(ShutdownReason.Manual);
    // Application doesn't process.exit() for Manual reason — do it explicitly
    process.exit(0);
  }

  /**
   * SIGHUP handler — reload the ecosystem config without taking the
   * daemon down. Follows the Unix convention (`man 7 signal`: "many
   * daemons interpret SIGHUP as a request to reread their configs").
   * Reloads via the same code path the `reloadConfig` RPC uses so
   * orchestrator + RPC service both pick up the new entries.
   */
  @RecoveryMutation()
  private async reloadConfigOnHup(): Promise<void> {
    if (!this.app) return;
    if (this.dc?.cluster?.enabled) throw new Error('Cluster application configuration changes require the elected controller');
    // Loading first, on its own: a malformed file must be rejected before
    // anything is touched, and that failure genuinely means "the daemon is as
    // it was".
    const { loadEcosystemConfig } = await import('../config/loader.js');
    const newConfig = await loadEcosystemConfig();

    // Applying is the other half, and it has no such guarantee — each
    // destination takes the config in turn, so a failure in the middle leaves
    // the daemon split. `applyReloadedConfig` names what applied and what did
    // not, because "reload failed" reads as "nothing changed" and that is the
    // wrong reading exactly when it matters.
    //
    // The handler used to end in `catch (err) { throw err; }`, which did
    // nothing whatever. Removing it is trivial; what it was standing in front
    // of is not.
    const { applyReloadedConfig } = await import('./config-reload.js');
    await applyReloadedConfig(newConfig, [
      {
        name: 'orchestrator',
        apply: async (cfg) => {
          const orchestrator = await this.app!.container.resolveAsync<OrchestratorService>(ORCHESTRATOR_TOKEN);
          await orchestrator.setConfig(cfg);
        },
      },
      {
        name: 'file watcher',
        // The watcher holds its own copy of the app list. Left out, a reload
        // updated who gets restarted but not who is watched: an app added to
        // the config was never watched, and one removed from it kept its
        // watchers and went on triggering restarts.
        apply: (cfg) => this.applyWatchConfig(cfg),
      },
      {
        name: 'RPC snapshot',
        // Exposed under DAEMON_SERVICE_ID; the reloadConfig RPC path mutates
        // `this.config` directly, so we mirror the same write. Unresolvable is
        // not a failure here — the service may not be exposed yet.
        apply: async (cfg) => {
          const { DAEMON_SERVICE_ID } = await import('../config/defaults.js');
          const daemonRpc = await this.app!.container
            .resolveAsync<DaemonRpcService>(DAEMON_SERVICE_ID)
            .catch(() => null);
          if (daemonRpc) {
            (daemonRpc as unknown as { config: typeof cfg }).config = cfg;
          }
        },
      },
    ]);

     
    console.info('[omnitron] SIGHUP — config reloaded');
  }

  /**
   * Register all daemon shutdown tasks with Application's lifecycle system.
   *
   * Application handles SIGTERM/SIGINT/SIGHUP automatically and runs
   * shutdown tasks in priority order before calling app.stop() and process.exit().
   *
   * Priority order (lower = first):
   *   First (0)     — Broadcast stopping event, stop file watcher
   *   VeryHigh (10) — Stop managed apps (orchestrator.stopAll)
   *   High (20)     — Stop background services (scheduler, telemetry, alerts, fleet)
   *   Normal (50)   — Stop system workers, node manager, sync, cluster
   *   Low (80)      — Flush logs to DB, clear state
   *   VeryLow (90)  — Dispose project service, teardown infrastructure
   *   Last (100)    — Remove PID file
   */
  private registerShutdownTasks(app: Application, logger: ILogger): void {
    const container = app.container;
    const cancelStartup = () => {
      this.isShuttingDown = true;
      this.backendAdmitted = false;
      this.startupAbort.abort();
    };
    // Titan remains the only shutdown coordinator. Its first task joins the
    // in-flight startup step before cleanup can dispose resources that step
    // is still creating. The concurrent health worker is owned by the same
    // barrier, even though normal boot does not wait for fleet monitoring.
    app.registerShutdownTask('settle-daemon-startup', async () => {
      cancelStartup();
      await this.startupWork?.catch(() => undefined);
      await this.healthMonitorStartup;
    }, ShutdownPriority.First - 1, true);

    app.registerShutdownTask('close-owner-recovery-authority', async () => {
      this.ownerRecovery?.close();
      this.ownerRecovery = null;
    }, ShutdownPriority.First);

    app.registerShutdownTask('close-recovery-journal', async () => {
      await this.recoveryMonitor?.close(this.stopApplicationsOnExit || this.handingOffBackend);
      this.recoveryMonitor = null;
    }, ShutdownPriority.First);

    // Broadcast DAEMON_EVENTS.STOPPING on shutdown start
    app.on(ApplicationEvent.ShutdownStart, ({ reason, details }: any) => {
      this.shutdownRequested = true;
      cancelStartup();
      this.eventBroadcaster?.broadcast(DAEMON_EVENTS.STOPPING, {
        reason,
        signal: details?.signal,
      });
    });

    // D13: Application now drives shutdown via LifecycleController, which
    // emits per-phase events via ApplicationEvent.LifecyclePhaseEvent.
    // Forward `phase-finish` durations into the metrics bridge so the
    // `lifecycle_shutdown_phase_duration_seconds` histogram and the
    // `lifecycle_shutdown_phase_timeouts_total` counter populate.
    app.on(ApplicationEvent.LifecyclePhaseEvent, (event: any) => {
      const bridge = this.metricsBridge;
      if (!bridge) return;
      const phase = event?.phase;
      const kind = event?.kind;
      const durationMs = typeof event?.durationMs === 'number' ? event.durationMs : 0;
      if (!phase) return;
      try {
        if (kind === 'phase-finish') {
          bridge.recordLifecyclePhase(String(phase), durationMs, 'finish');
        } else if (kind === 'phase-timeout') {
          bridge.recordLifecyclePhase(String(phase), durationMs, 'timeout');
        }
      } catch {
        // Metrics are best-effort; never fail shutdown over telemetry.
      }
    });

    // --- Priority: First (0) — Immediate cleanup ---
    app.registerShutdownTask('quiesce-metric-sampling', async () => {
      try {
        await this.metricSampling?.pauseAndFlush();
      } catch (error) {
        runtimeDiagnostics.failure('metrics.shutdown', 'Metric flush before shutdown failed; buffered samples require a final flush', error);
      }
    }, ShutdownPriority.First);

    app.registerShutdownTask('stop-file-watcher-and-webapp', async () => {
      this.eventLoopWatch?.stop();
      this.eventLoopWatch = null;
      await this.filesRpcService?.dispose();
      this.filesRpcService = null;
      await this.fileNode?.dispose();
      this.fileNode = null;
      await this.flowRuntime?.dispose();
      this.flowRuntime = null;
      await this.pipelineService?.dispose();
      this.pipelineService = null;
      this.terminalRpcService?.dispose();
      this.terminalRpcService = null;
      // Resident watching belongs to the owner and survives backend replacement.
      if (!this.execution && container.has(ORCHESTRATOR_TOKEN)) {
        const orchestrator = await container.resolveAsync<OrchestratorService>(ORCHESTRATOR_TOKEN);
        await orchestrator.setWatchMode(false);
      }
      if (this.eventBroadcaster) {
        this.eventBroadcaster.clear();
        this.eventBroadcaster = null;
      }
      if (this.metricsServer) {
        try {
          await this.metricsServer.stop();
        } catch { /* non-critical */ }
        this.metricsServer = null;
      }
      // Only an explicit instance shutdown owns its configured Console.
      // Backend replacement and instances without a Console must leave it up.
      if (!this.handingOffBackend && (!this.execution || this.stopApplicationsOnExit)) {
        try {
          if (readSavedDaemonConfig()?.webapp) {
            await this.webapp?.stop(true);
          }
        } catch (error) {
          logger.warn({ error }, 'Could not stop this instance’s Console');
        }
      }
    }, ShutdownPriority.First);

    // A release build outlives its daemon otherwise.
    //
    // Every step runs in its own process group, detached, so `pnpm install`
    // and the gate suite carry on after the daemon that started them is
    // gone — holding ports, writing into a release directory nothing will
    // ever finish, and for a quarter of an hour. Stopped first, with the
    // file watcher, because ending them is instant and everything after
    // this is slower.
    app.registerShutdownTask('stop-release-builds', () => {
      // It says what it stopped through its own logger; a shutdown task that
      // resolved the logger module to say one line would be one more thing
      // that can fail while the daemon is going down.
      this.releaseService?.stopAll();
    }, ShutdownPriority.First);

    // --- Priority: VeryHigh (10) — Stop managed apps (fast — 5s per app max) ---
    app.registerShutdownTask('stop-managed-apps', async () => {
      if (this.handingOffBackend || (this.execution && !this.stopApplicationsOnExit)) return;
      const orchestrator = await container.resolveAsync<OrchestratorService>(ORCHESTRATOR_TOKEN);
      await orchestrator.stopAll(true); // force=true for fast shutdown (SIGTERM + 5s → SIGKILL)
    }, ShutdownPriority.VeryHigh);

    // --- Priority: High (20) — Stop background services ---
    app.registerShutdownTask('stop-background-services', async () => {
      if (this.dc.role !== 'slave') {
        try {
          const relay = await container.resolveAsync<TelemetryRelayService>(TELEMETRY_RELAY_TOKEN);
          await relay.stop();
        } catch (error) {
          runtimeDiagnostics.failure('runtime.telemetry-shutdown', 'Final local telemetry delivery was not confirmed', error);
        }

        try {
          const fleet = await container.resolveAsync<FleetService>(FLEET_SERVICE_TOKEN);
          fleet.stopHeartbeatSweep();
        } catch { /* non-critical */ }

        try {
          const tc = await container.resolveAsync<TraceCollectorService>(TRACE_COLLECTOR_TOKEN);
          await tc.stop();
        } catch { /* non-critical */ }
      }

      try {
        const mc = await container.resolveAsync<IMetricsService>(TITAN_METRICS_TOKEN);
        await mc.stop();
      } catch (error) {
        runtimeDiagnostics.failure('metrics.shutdown', 'Final metric flush failed; buffered samples were not confirmed', error);
      }

    }, ShutdownPriority.High);

    // --- Priority: Normal (50) — System workers, node manager, sync, cluster ---
    app.registerShutdownTask('stop-system-services', async () => {
      // The mesh first: stop following the registry, then drop the
      // connections. Each one may hold an SSH tunnel, and a tunnel that
      // outlives its daemon holds a socket and a remote session open with
      // nothing left to notice.
      try {
        this.meshHandle?.stop();
      } catch { /* non-critical */ }
      this.meshHandle = null;

      if (this.slaveConnector) {
        try { await this.slaveConnector.dispose(); } catch { /* non-critical */ }
        this.slaveConnector = null;
      }

      if (this.syncService) {
        try { await this.syncService.stop(); } catch { /* non-critical */ }
        this.syncService = null;
      }

      try {
        if (this.leaderElection) await this.leaderElection.stop();
      } catch { /* non-critical */ }
      if (this.clusterDb) await this.clusterDb.destroy();

      try {
        if (this.configSyncService?.stopPeriodicSync) this.configSyncService.stopPeriodicSync();
      } catch { /* non-critical */ }

      // Before stopping the workers: a worker exiting on the way out must not
      // be read as a crash and rescheduled.
      this.healthWorkerSpawn = null;
      if (this.healthWorkerRestartTimer) {
        clearTimeout(this.healthWorkerRestartTimer);
        this.healthWorkerRestartTimer = null;
      }
      this.stopFallbackNodeChecks();

      if (this.systemWorkerManager) {
        try { await this.systemWorkerManager.stopAll(); } catch { /* non-critical */ }
        this.systemWorkerManager = null;
      }

      if (this.nodeManagerRpcService) {
        this.nodeManagerRpcService.setHealthWorkerProxy(null);
        this.nodeManagerRpcService.setHealthRepository(null);
        this.nodeManagerRpcService = null;
      }
      if (this.nodeManagerService) {
        try { await this.nodeManagerService.dispose(); } catch { /* non-critical */ }
        this.nodeManagerService = null;
      }

      try {
        const bs = await container.resolveAsync<BackupService>(BACKUP_SERVICE_TOKEN);
        bs.dispose();
      } catch { /* non-critical */ }
    }, ShutdownPriority.Normal);

    // --- Priority: Low (80) — Clear state ---
    app.registerShutdownTask('clear-state', async () => {
      try {
        const stateStore = await container.resolveAsync<StateStore>(STATE_STORE_TOKEN);
        if (!this.execution) stateStore.clear();
      } catch { /* non-critical */ }
    }, ShutdownPriority.Low);

    // --- Priority: VeryLow (90) — Project service, infrastructure teardown ---
    app.registerShutdownTask('teardown-infrastructure', async () => {
      try {
        const projectSvc = await container.resolveAsync<ProjectService>(PROJECT_SERVICE_TOKEN);
        await projectSvc.dispose();
      } catch { /* non-critical */ }

      if (this.infraService) {
        // A node's infrastructure outlives its daemon.
        //
        // `teardown()` is `docker rm`, not `docker stop`, and this task runs
        // on every shutdown — so on a node, restarting the daemon would
        // remove the stack's Postgres, Redis and MinIO. `omnitron fleet
        // upgrade` restarts every node's daemon, which would have made a
        // routine upgrade take the test environment down with it.
        //
        // The daemon is the supervisor, not the owner of the data plane's
        // lifetime. Locally it still tears down — `omnitron down` there means
        // "I am done for the day" — and on either, `omnitron infra down` is
        // the command that removes containers on purpose.
        if (this.dc.cluster?.enabled || this.dc.role === 'slave' || this.handingOffBackend || (this.execution && !this.stopApplicationsOnExit)) {
          // Said on the way out, because the absence of a teardown is
          // otherwise indistinguishable from a teardown that failed.
          this.infraService.dispose();
          console.info('[omnitron] leaving this node\'s infrastructure running — the daemon does not own its lifetime');
        } else {
          try { await this.infraService.teardown(); } catch { /* best-effort */ }
        }
        this.infraService = null;
      }
    }, ShutdownPriority.VeryLow);

    app.registerShutdownTask('flush-logs', async () => {
      const logManager = await container.resolveAsync<LogManager>(LOG_MANAGER_TOKEN);
      const logCollector = await container.resolveAsync<LogCollectorService>(LOG_COLLECTOR_TOKEN);
      try {
        await logManager.flush();
        const module = await container.resolveAsync<ILoggerModule>(LOGGER_SERVICE_TOKEN);
        await module.flush();
        getDaemonLogCollectorStream()?.seal();
        await logCollector.dispose();
      } catch (error) {
        runtimeDiagnostics.failure('logs.shutdown', 'Final log delivery remains pending in the local journal', error,
          'The next backend retries the same records; inspect log persistence diagnostics.');
      }
      // The backend stream stays open for later Titan shutdown messages. Its
      // synchronous journal captures those for replay by the next backend.
    }, ShutdownPriority.Last);

    // --- Priority: Last (100) — PID file removal ---
    app.registerShutdownTask('remove-pid', () => {
      this.pidManager?.removeOwned();
    }, ShutdownPriority.Last);
    app.registerShutdownTask('release-execution-controller', async () => {
      if (!this.execution) return;
      if (!this.handingOffBackend && this.stopApplicationsOnExit) await this.execution.shutdownOwner();
      await this.execution.close();
      if (!this.handingOffBackend) await this.backendControl?.stop();
    }, ShutdownPriority.Last);
  }
}


/**
 * Call a method on a system worker's proxy.
 *
 * `ServiceProxy` is typed with an index signature whose values may be an
 * async iterable as well as a function, so a direct `worker.updateConfig(…)`
 * does not type-check. Resolving through one place keeps the cast in one
 * place, and returns without throwing when the worker is not running — the
 * only correct answer for "tell the health monitor" when there is none.
 */
async function callWorkerMethod(
  manager: import('../workers/system-worker-manager.js').SystemWorkerManager,
  method: string,
  ...args: unknown[]
): Promise<unknown> {
  const worker = manager.get<Record<string, unknown>>('health-monitor');
  if (!worker) return undefined;
  const fn = (worker as unknown as Record<string, unknown>)[method];
  if (typeof fn !== 'function') return undefined;
  return (fn as (...a: unknown[]) => unknown).apply(worker, args);
}
