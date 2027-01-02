export * from './telemetry-reset.js';
export * from './flow-peer-review.js';
export type { StackDiagnosis, StackDiagnosisCheck } from './stack-diagnosis.js';
export * from './flows.js';
export type * from './flow-runtime.js';
export type { InstalledReleaseInspection, InstalledArtifactObservation, InstalledReleaseCandidate } from './installed-release.js';
import type { TopologyScope, TopologySpec, TopologyDraft, TopologyPlan, TopologyInventory, TopologyWorkspace } from './topology.js';
export type { TopologyScope, TopologySpec, TopologyDraft, TopologyPlan, TopologyInventory, TopologyWorkspace, TopologyChange, TopologyIssue } from './topology.js';
import type { CheckReleaseRequest, CheckoutGatewayRequest, CheckoutGatewayReport, PlanRecoveryQualificationRequest, ProjectTopology, ReviewedReleaseRequest } from './project.js';
export type { CheckoutGatewayRequest, CheckoutGatewayReport } from './project.js';
export type { FirstWriteInspection, InspectFirstWrite, PrepareRehearsalRequest, PrepareRehearsalResult } from './first-write.js';
export type { MigrationRehearsalResult, RehearseMigrationsRequest } from './first-write.js';
export { FIRST_WRITE_PHYSICAL_TIMEOUT_MS } from './first-write.js';
export type { ProjectStarterNeeds, ProjectStarterManifest, ProjectCreationReview } from './project.js';
export { defaultProjectStarterNeeds, isProjectStarterNeeds, projectStarterOptions } from './project.js';
export type { DeploymentRecoveryInput, PreparedArtifactVolume, ReleaseAdmission, InstalledStackResumeResult, ConfigurationImport, ProjectConfigurationInfo, RuntimeStackScope, ProjectDependency, ProjectTopology, TopologyMetadataRefresh, StackStopReview } from './project.js';
export type { StorageActivity, StorageBatch, StorageDecision, StoragePressure, StorageReservation, StorageScope,
  StorageSnapshot, StorageStatus, StorageTicket } from './storage.js';
import type { LogIngestionStats } from './logs.js';
/**
 * Omnitron Daemon RPC Service Interfaces
 *
 * Defines the contract between CLI client and daemon server.
 */

import type {
  ProcessInfoDto,
  DaemonStatusDto,
  AggregatedMetricsDto,
  AggregatedHealthDto,
  LogEntryDto,
  AppDiagnosticsDto,
} from '../../config/types.js';

export type {
  ProcessInfoDto,
  DaemonStatusDto,
  AggregatedMetricsDto,
  AggregatedHealthDto,
  LogEntryDto,
  AppDiagnosticsDto,
};
export type { AppStatus, SubProcessInfoDto } from '../../config/types.js';
export type { BackendRuntimeStatus, IOmnitronBackendService } from './backend.js';
export { runtimeRoleVersions } from './backend.js';
export type { IOmnitronAccessService, ConsoleAccess, ConsoleCapability, ConsoleAccount, ConsoleRole } from './access.js';
export { consolePasswordError } from './auth.js';
export type { IOmnitronOwnerRecoveryService, OwnerRecoveryReview, OwnerPairingProof } from './owner-recovery.js';

/** Stack lifecycle operations can need several minutes for cold processes to report ready. */
export const LONG_REQUEST_TIMEOUT = 10 * 60_000;

/** Source binding observed by the process owner, not inferred from a project file. */
export interface WatchedApplication {
  name: string;
  directory: string;
  generation: string;
  definitionRevision: number;
}

export type SourceChangeRequest = Pick<WatchedApplication, 'name' | 'generation' | 'definitionRevision'>;

/** An owner-lifetime receipt for the one physical registration observed before suspension. */
export interface SourceWatchReceipt {
  id: string;
  source: WatchedApplication;
  mechanism: 'filesystem' | 'esbuild';
  phase: 'suspending' | 'suspended' | 'resuming' | 'resumed' | 'unconfirmed';
  suspendedAt?: string;
  resumedAt?: string;
}

/** Owner-local sequence numbers. Registration identity stays independent of edits. */
export interface SourceWatchBuild {
  state: 'pending' | 'stable' | 'failed';
  attempt: number;
  accepted: number;
}

export interface SourceWatchIssue {
  reason: 'syntax' | 'import' | 'compile' | 'definition' | 'publication' | 'changed';
  /** Relative source label only. No diagnostics, source text or host paths. */
  file?: string;
  line?: number;
}

interface SourceWatchEvent {
  at: number;
  generation: string;
  definitionRevision: number;
  attempt: number;
}

/** The latest source failure and the first subsequent owner acceptance. */
export interface SourceWatchIncident {
  failed: SourceWatchEvent & SourceWatchIssue;
  recovered?: SourceWatchEvent;
}

/** Read-only owner observation. Does not carry control receipts or authorization to act. */
export type SourceWatchReading = { observedAt: number; definitionRevision: number; incident?: SourceWatchIncident } &
  (SourceWatchBuild | { state: 'disabled' | 'suspended' | 'unavailable' });

export interface SourceWatchObservation {
  name: string;
  online: boolean;
  registration: WatchedApplication | null;
  build?: SourceWatchBuild;
  receipt: SourceWatchReceipt | null;
  sameBinding: boolean;
}

export type SuspendSourceWatch = SourceChangeRequest & { id: string; previousReceipt: string | null };
export type ResumeSourceWatch = { name: string; id: string };

/** Exact result of the admitted owner operation, independent of later observations. */
export interface SourceRefreshReceipt {
  process: ProcessInfoDto;
  source: WatchedApplication;
}

/** These transport failures cannot attest whether an in-flight mutation took effect. */
export function isLostRpcAcknowledgement(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { name, code, message, status } = error as { name?: string; code?: unknown; message?: string; status?: number };
  return name === 'TransportLostError' || code === 'ECONNRESET' || code === 'EPIPE' ||
    code === 'NETWORK_ERROR' || code === 'INVALID_RESPONSE' || (code === 'HTTP_ERROR' && status === 502) ||
    (code === 503 && message === 'Socket closed during RPC');
}

// ============================================================================
// Daemon Service Interface
// ============================================================================

export interface IDaemonService {
  attestApplicationOwner(data: import('./backend.js').ApplicationOwnerObservation): Promise<import('../build-stamp.js').BuildStamp>;
  inspectInstalledArtifacts(data: { names: string[] }): Promise<import('./installed-release.js').InstalledArtifactObservation[]>;
  // --- Process Management ---
  startApp(data: { name: string }): Promise<ProcessInfoDto>;
  startAll(): Promise<ProcessInfoDto[]>;
  stopApp(data: { name: string; force?: boolean; timeout?: number }): Promise<{ success: boolean; error?: string }>;
  stopAll(data: { force?: boolean }): Promise<{ count: number }>;
  restartApp(data: { name: string }): Promise<ProcessInfoDto>;
  /** Automatic source refresh; refuses a changed source binding or revoked watch policy. */
  restartAfterChange(data: SourceChangeRequest): Promise<SourceRefreshReceipt>;
  restartAll(): Promise<ProcessInfoDto[]>;
  reloadApp(data: { name: string }): Promise<ProcessInfoDto>;

  // --- Information ---
  list(options?: { workspaces?: boolean }): Promise<ProcessInfoDto[]>;
  getApp(data: { name: string; exact?: boolean } | { project: string; stack: string; app: string }): Promise<ProcessInfoDto>;
  status(): Promise<DaemonStatusDto>;

  // --- Monitoring ---
  getMetrics(data: { name?: string }): Promise<AggregatedMetricsDto>;
  getHealth(data: { name?: string }): Promise<AggregatedHealthDto>;
  getLogs(data: { name?: string; lines?: number }): Promise<LogEntryDto[]>;

  // --- Scaling ---
  scale(data: { name: string; instances: number; process?: string }): Promise<ProcessInfoDto>;

  // --- Lifecycle ---
  ping(): Promise<{ uptime: number; version: string; pid: number }>;
  shutdown(data: { force?: boolean }): Promise<{ success: boolean }>;
  reloadConfig(): Promise<{ success: boolean }>;
  setMetricsEnabled(data: { name?: string; enabled: boolean }): Promise<{ success: boolean }>;

  // --- Diagnostics ---
  inspect(data: { name: string }): Promise<AppDiagnosticsDto>;
  /**
   * Live DI dependency graph for the app — used by
   * `omnitron inspect <app> --graph`. Returns null if the app
   * isn't running or doesn't expose `getDependencyGraph` (legacy
   * bootstrap workers).
   */
  getDependencyGraph(data: { name: string }): Promise<{
    nodes: Array<{ id: string; label?: string; type?: string }>;
    edges: Array<{ from: string; to: string; type?: 'dependency' | 'parent' }>;
  } | null>;
  exec(data: { name: string; service: string; method: string; args: unknown[] }): Promise<unknown>;
  /** Secrets replaced — see `redactEnv`. */
  getEnv(data: { name: string }): Promise<Record<string, string>>;
  /** Clear values: admin only, audited as `app.env.reveal`. */
  revealEnv(data: { name: string }): Promise<Record<string, string>>;

  // --- Watch Mode ---
  enableWatch(data: { apps?: string[] }): Promise<{ watching: WatchedApplication[] }>;
  disableWatch(): Promise<{ success: boolean }>;
  getWatchStatus(): Promise<{ enabled: boolean; watching: boolean; reason?: string; apps: WatchedApplication[] }>;
  inspectSourceWatch(data: { name: string }): Promise<SourceWatchObservation>;
  suspendSourceWatch(data: SuspendSourceWatch): Promise<SourceWatchReceipt>;
  resumeSourceWatch(data: ResumeSourceWatch): Promise<SourceWatchReceipt>;
}

// ============================================================================
// Auth Service Interface (OmnitronAuth)
// ============================================================================

import type { OmnitronSignInResult, OmnitronAuthUser, OmnitronActiveSession } from './auth.js';
import type { AlertRule, AlertRuleTarget, AlertEvent, AlertSummary, ActiveAlert, CreateAlertRuleInput, UpdateAlertRuleInput } from './alerts.js';
import type { DeployResult, DeploymentRecord } from './deploy.js';
import type { ContainerState, InfrastructureState } from '../../infrastructure/types.js';
import type { FleetNode, FleetSummary, NodeRegistration, NodeRole } from './fleet.js';
export type { RegisteredDeploymentTarget } from './pipelines.js';
import type { Pipeline, PipelineCatalogPage, PipelineCatalogQuery, PipelineSummary, PipelineDef, PipelineRun, PipelineRunSummary, PipelineWorkspace, PreparePipelineRun, StartPipelineRun } from './pipelines.js';
import type { Trace, TraceSpan, TraceFilter, ServiceMapEntry } from './traces.js';
import type { DiskSnapshot, SystemSnapshot } from './system-info.js';
import type { BackupInfo, BackupPassEntry } from './backups.js';
import type { K8sPod, K8sDeployment, K8sService } from './kubernetes.js';
import type { HealthReport, PlatformHealthReport } from './health.js';
import type { OmnitronDiscoveredTarget, DiscoveryScanResult } from './discovery.js';
import type { INode, INodeStatus, INodeWithStatus, AddNodeInput, UpdateNodeInput, SshKeyInfo, NodeCheckConfig, FleetHistoryConfig,
  IMeshNodeStatus, INodeIndicators, INodeSyncStatus, INodeRelayStats, INodeClusterState, INodeDaemonAnswer,
  INodeUpgradePlan, INodeRolloutStart,
} from './nodes.js';
import type { INodeHealthSummary } from '../../workers/types.js';
import type { MetricsSnapshot, MetricsQueryFilter, MetricsTimeSeries } from './metrics.js';

export type { MetricsSnapshot, MetricsQueryFilter, MetricsTimeSeries, MetricsAppSnapshot } from './metrics.js';
import type { HealthCheckRow, UptimeBucket } from './health.js';

export type { INode, INodeStatus, INodeWithStatus, AddNodeInput, UpdateNodeInput, SshKeyInfo, NodeCheckConfig, FleetHistoryConfig, IMeshNodeStatus, INodeIndicators, INodeSyncStatus, INodeRelayStats, INodeClusterState, INodeDaemonAnswer, INodeUpgradePlan, INodeUpgradePlanRow, INodeRolloutStart } from './nodes.js';

/** Where a node's upgrade got to — see `NodeUpgradeService`. */
export type { NodeUpgradeProgress, UpgradePhase } from './nodes.js';

export type { BackupInfo } from './backups.js';
export type { K8sPod, K8sDeployment, K8sService } from './kubernetes.js';
export type { HealthCheckResult, HealthReport, PlatformHealthReport } from './health.js';
export type { OmnitronDiscoveredTarget, DiscoveryScanResult } from './discovery.js';

export type { PipelineRecoveryReview, PipelineDeploymentTarget, PipelineDeploymentEvidence, PreparePipelineRun, StartPipelineRun, PipelineRunReview, Pipeline, PipelineCatalogPage, PipelineCatalogQuery, PipelineSummary, PipelineDef, PipelineStep, PipelineReleaseTarget, PipelineReleaseExecution, PipelineRun, PipelineRunStepResult, PipelineRunSummary, PipelineWorkspace } from './pipelines.js';
export type { Trace, TraceSpan, TraceFilter, ServiceMapEntry } from './traces.js';
export { readSystemSnapshot, type SystemSnapshot, type HostStorageSnapshot, type HostStorageResource } from './system-info.js';

export type { FleetNode, FleetSummary, NodeRegistration, NodeRole };
export type { NodeStatus } from './fleet.js';

export type { ContainerState, InfrastructureState };

export type { DeployResult, DeploymentRecord };

export type { AlertRule, AlertRuleTarget, AlertEvent, AlertSummary, ActiveAlert, CreateAlertRuleInput, UpdateAlertRuleInput };
export type { AlertSeverity, AlertRuleType, AlertEventStatus } from './alerts.js';

import type { LogQueryResult, LogStats, LogEntryRow, LevelCount } from './logs.js';

export type { OmnitronSignInResult, OmnitronAuthUser, OmnitronActiveSession };
export type { LogQueryResult, LogStats, LogEntryRow, LevelCount };

export interface IOmnitronAuthService {
  signIn(data: {
    username: string;
    password: string;
    userAgent?: string;
  }): Promise<OmnitronSignInResult>;

  validateToken(data: { token: string }): Promise<{
    valid: boolean;
    userId?: string;
    sessionId?: string;
  }>;

  signOut(data: { sessionId: string }): Promise<{ success: boolean }>;

  validateSession(data: { sessionId: string }): Promise<{
    valid: boolean;
    user?: OmnitronAuthUser;
    /**
     * Session expiry, when the session exists. The implementation has always
     * returned it — the console reads it to schedule a refresh — but the
     * contract omitted it, so that read was unchecked.
     */
    session?: { expiresAt: string };
  }>;

  /** Auth context derived from JWT — no token param needed */
  getActiveSessions(): Promise<OmnitronActiveSession[]>;

  refreshSession(data: { sessionId: string }): Promise<{
    success: boolean;
    result?: OmnitronSignInResult;
  }>;

  /** Auth context derived from JWT — no userId/token param needed */
  changePassword(data: {
    oldPassword: string;
    newPassword: string;
  }): Promise<{ success: boolean }>;
}

// ============================================================================
// Logs Service Interface (OmnitronLogs)
// ============================================================================

export interface IOmnitronLogsService {
  readLocalLaunchLogs(data: import('./logs.js').LocalLaunchLogQuery): Promise<import('./logs.js').LaunchLogPage>;
  queryLogs(data: {
    app?: string;
    appPrefixes?: string[];
    nodeId?: string;
    level?: string | string[];
    search?: string;
    labels?: Record<string, string>;
    traceId?: string;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }): Promise<LogQueryResult>;

  getLogStats(): Promise<LogStats>;

  /** In-memory ingestion counters — no database work, safe to poll. */
  getIngestionStats(): Promise<LogIngestionStats>;

  streamLogs(data: {
    app?: string;
    appPrefixes?: string[];
    level?: string | string[];
    search?: string;
    nodeId?: string;
    labels?: Record<string, string>;
    tail?: number;
    since?: string;
  }): Promise<LogEntryRow[]>;
}

// ============================================================================
// Infrastructure Service Interface
// ============================================================================

export interface ServerInfoDto {
  alias: string;
  host: string;
  port: number;
  tags: string[];
  status: 'online' | 'offline' | 'unknown';
  lastSeen: number;
}

export interface FleetStatusDto {
  servers: ServerInfoDto[];
  totalApps: number;
  healthyApps: number;
}

export interface IInfraService {
  addServer(data: { alias: string; host: string; port?: number; tags?: string[] }): Promise<ServerInfoDto>;
  removeServer(data: { alias: string }): Promise<{ success: boolean }>;
  listServers(): Promise<ServerInfoDto[]>;
  getServer(data: { alias: string }): Promise<ServerInfoDto>;
  fleetStatus(): Promise<FleetStatusDto>;
}

// ============================================================================
// Project Service Interface (OmnitronProject)
// ============================================================================

export * from './studio.js';
export * from './studio-policy.js';

import type {
  IProjectInfo,
  IStackInfo,
  IStackNodeStatus,
  ISyncStatus,
  StackRuntime,
  StackStatus,
  IStackAppStatus,
  IProjectAppStatus,
  IStackInfraStatus,
  IProjectRequirements,
  IStackAccount,
  IStackAccountLookup,
  IStackAccountRemoved,
  IStackAccountCensus,
  IStackLeftoversCensus,
  IStackMaintenance,
} from './project.js';

export type {
  IProjectInfo,
  IStackInfo,
  IStackNodeStatus,
  ISyncStatus,
  StackRuntime,
  StackStatus,
  IStackAppStatus,
  IProjectAppStatus,
  IStackInfraStatus,
  IProjectRequirements,
};

/**
 * One app's current state in a deployment, as the daemon last saw it.
 *
 * A remote deployment has phases that take minutes each — transferring the
 * artifact, installing its dependencies on the node, starting it, verifying
 * it — and every one of them was published to an event handler and to nobody
 * else. The console polls, so an event with nowhere to wait is an event the
 * console never sees: a quarter-hour deployment showed one row reading
 * `deploying` from start to finish, including the message naming the step
 * that failed.
 */
export interface DeployProgressRecord {
  /** Present on transfers attributed to a stack start by the serving controller. */
  project?: string;
  stack?: string;
  operationId?: string;
  releaseId?: string;
  manifestSha256?: string;
  deploymentReview?: string;
  /** `host:port` of the node. */
  node: string;
  app: string;
  status: 'waiting' | 'pending' | 'transferring' | 'extracting' | 'installing' | 'restarting' | 'verifying' | 'success' | 'failed' | 'unconfirmed';
  /** 0–100. */
  progress: number;
  message: string;
  /** ISO 8601. */
  at: string;
}

export interface ReleaseMigrationSelection {
  project: string;
  stack: string;
  app?: string;
  release: string;
  ledgers: import('./project.js').ReleaseMigrationLedger[];
}

export interface IProjectRpcService {
  importConfiguration(data: import('./project.js').ConfigurationImport): Promise<IProjectInfo>;
  detachConfiguration(data: { project: string; name: string; expectedRevision: string }): Promise<{ success: true }>;
  getTopologyInventory(): Promise<TopologyInventory>;
  getTopologyWorkspace(data: TopologyScope): Promise<TopologyWorkspace>;
  saveTopologyDraft(data: TopologyScope & { baseRevision: string; expectedDraft: number | null; spec: TopologySpec }): Promise<TopologyDraft>;
  planTopology(data: TopologyScope & { draftRevision: number }): Promise<TopologyPlan>;
  applyTopologyPlan(data: TopologyScope & { plan: string }): Promise<TopologyPlan>;
  // --- Projects (Viewer) ---
  listProjects(): Promise<IProjectInfo[]>;
  getProject(data: { name: string }): Promise<IProjectInfo>;
  getDeployProgress(scope?: { project: string; stack?: string }): Promise<DeployProgressRecord[]>;
  getReleaseStartupLogs(data: import('./project.js').ReleaseLaunchScope & {
    before?: import('./logs.js').LaunchLogCursor;
  }): Promise<import('./logs.js').LaunchLogPage>;
  getReleaseLaunchAttempts(data: import('./project.js').ReleaseLaunchAttempts): Promise<{
    attempts: import('./project.js').ReleaseLaunchAttempt[]; next: string | null;
  }>;
  scanRequirements(data: { project: string }): Promise<IProjectRequirements>;

  // --- Projects (Admin) ---
  reviewProjectCreation(data: { name: string; needs: import('./project.js').ProjectStarterNeeds }): Promise<import('./project.js').ProjectCreationReview>;
  createProject(data: { name: string; needs: import('./project.js').ProjectStarterNeeds; digest: string }): Promise<IProjectInfo>;
  addProject(data: { name: string; path: string }): Promise<IProjectInfo>;
  updateProject(data: { name: string; path?: string; expectedRevision?: string }): Promise<IProjectInfo>;
  refreshInfrastructureOwnership(data: { project: string; stack: string }): Promise<{ released: string[]; adopted: string[] }>;
  reloadCheckoutGateway(data: CheckoutGatewayRequest): Promise<CheckoutGatewayReport>;
  removeProject(data: { name: string; expectedRevision?: string }): Promise<{ success: boolean }>;

  // --- Apps (Viewer) ---
  getProjectApps(data: { project: string }): Promise<IProjectAppStatus[]>;

  // --- Stacks (Viewer) ---
  getTopology(data: { project?: string; stack?: string }): Promise<ProjectTopology>;
  refreshTopologyMetadata(data: { project: string; stack?: string; release?: string }): Promise<import('./project.js').TopologyMetadataRefresh>;
  listStacks(data: { project: string }): Promise<IStackInfo[]>;
  getStack(data: { project: string; stack: string }): Promise<IStackInfo>;
  confirmServingRelease(data: import('./project.js').ConfirmServingRelease): Promise<IStackInfo>;
  inspectInstalledArtifacts(data: { project: string; stack: string }): Promise<import('./installed-release.js').InstalledReleaseInspection>;
  diagnoseStack(data: { project: string; stack: string }): Promise<import('./stack-diagnosis.js').StackDiagnosis>;
  getStackStatus(data: { project: string; stack: string }): Promise<StackRuntime>;

  // --- Stack migrations (Admin) ---
  reviewStackMigrations(data: { project: string; stack: string; app?: string }): Promise<import('./project.js').StackMigrationReview>;
  migrateStack(data: Omit<import('./project.js').StackMigrationRequest, 'release' | 'ledgers'>): Promise<import('./execution-operations.js').OperationReceipt>;
  reviewReleaseMigrations(data: ReleaseMigrationSelection): Promise<import('./project.js').StackMigrationReview>;
  migrateRelease(data: import('./project.js').StackMigrationRequest & ReleaseMigrationSelection): Promise<import('./execution-operations.js').OperationReceipt>;
  getStackMigration(data: { project: string; stack: string; operationId: string }): Promise<import('./execution-operations.js').OperationReceipt | null>;
  assertSdkMutable(): Promise<void>;

  // --- Stacks (Operator) ---
  resumeInstalledStack(data: { project: string; stack: string }): Promise<import('./project.js').InstalledStackResumeResult>;
  reviewStackStart(data: { project: string; stack: string } & import('./project.js').StackStartOptions): Promise<import('./project.js').StackStartReview>;
  revalidateStack(data: { project: string; stack: string; review?: string }): Promise<import('./project.js').StackRevalidation>;
  reviewStackHostBindings(data: import('./host-bindings.js').HostBindingSelection): Promise<import('./host-bindings.js').HostBindingReview>;
  inspectMoneroWallet(data: import('./host-bindings.js').WalletMembershipRequest): Promise<import('./host-bindings.js').WalletMembershipReceipt>;
  installReviewedHostConfigs(data: import('./host-bindings.js').HostConfigInstallRequest): Promise<import('./host-bindings.js').HostConfigReceipt>;
  startStack(data: { project: string; stack: string } & import('./project.js').StackStartOptions): Promise<IStackInfo>;
  /** Would this stack take this release? The deployment's own decision, asked in advance. */
  preflightRemotePlacement(data: import('./project.js').PlacementRequest): Promise<import('./project.js').PlacementPreflight>;
  reviewRemotePlacement(data: import('./project.js').PlacementRequest): Promise<import('./project.js').PlacementReceipt>;
  selectRemotePlacement(data: import('./project.js').PlacementRequest & { review: string }): Promise<import('./project.js').PlacementReceipt>;
  prepareRemoteReleaseSource(data: { project: string; stack: string; release: string; input: import('./project.js').RemoteReleaseSourceInput; fileTransferId?: string }): Promise<import('./project.js').RemoteReleasePreparationResult>;
  reviewGatewayPreparation(data: import('./project.js').GatewayPreparationReviewRequest): Promise<{ gatewayReview: string }>;
  retryPublishedApplications(data: import('./project.js').RetryPublishedApplicationsRequest): Promise<import('./project.js').RemoteReleasePreparationResult>;
  listRemoteReleasePreparations(scope: import('./project.js').RuntimeStackScope): Promise<import('./project.js').RemoteReleasePreparationAttempt[]>;
  readRemoteReleasePreparationLog(data: import('./project.js').RuntimeStackScope & { attemptId: string; name: string; lines?: number; page?: { beforeByte?: number; version?: string } }):
    Promise<{ name: string; bytes: number; tail: string; previousByte?: number; version?: string }>;
  checkRemoteReleaseSource(data: { project: string; stack: string; release: string; digest: string }): Promise<import('./project.js').PreparedRemoteReleaseSource>;
  reviewPreparedStackStart(data: { project: string; stack: string; release: string; digest: string }): Promise<import('./project.js').StackStartReview>;
  reviewPreparedHostBindings(data: { project: string; stack: string; release: string; digest: string; nodeId: string }): Promise<import('./host-bindings.js').HostBindingReview>;
  planRecoveryQualification(data: PlanRecoveryQualificationRequest): Promise<PipelineDef>;
  planPreservedMigration(data: import('./preserved-migration.js').PlanPreservedMigration): Promise<PipelineDef>;
  preservedMigrationEnrollment(data: import('./preserved-migration.js').ReviewPreservedMigration): Promise<import('./preserved-migration.js').MigrationEnrollment>;
  reviewPreservedMigration(data: import('./preserved-migration.js').ReviewPreservedMigration): Promise<import('./preserved-migration.js').MigrationPreview>;
  applyPreservedMigration(data: import('./preserved-migration.js').ApplyPreservedMigration): Promise<import('./preserved-migration.js').MigrationResult>;
  preservedMigrationStatus(data: import('./preserved-migration.js').PreservedMigrationStatus): Promise<import('./preserved-migration.js').MigrationStatus | null>;
  checkRelease(data: CheckReleaseRequest): Promise<import('./project.js').ReleaseAdmission>;
  inspectFirstWrite(data: import('./first-write.js').InspectFirstWrite): Promise<import('./first-write.js').FirstWriteInspection>;
  prepareRehearsal(data: import('./first-write.js').PrepareRehearsalRequest): Promise<import('./first-write.js').PrepareRehearsalResult>;
  rehearseMigrations(data: import('./first-write.js').RehearseMigrationsRequest): Promise<import('./first-write.js').MigrationRehearsalResult>;
  dispatchReviewedRelease(data: ReviewedReleaseRequest & { dispatch: import('./project.js').DeploymentDispatch }): Promise<IStackInfo>;
  deployReviewedRelease(data: ReviewedReleaseRequest): Promise<IStackInfo>;
  reviewStackStop(data: { project: string; stack: string; keepInfrastructure?: boolean }): Promise<import('./project.js').StackStopReview>;
  stopStack(data: { project: string; stack: string; review?: string; keepInfrastructure?: boolean }): Promise<IStackInfo>;
  stopStackForRuntime(data: { project: string; stack: string; review: string; backupWindowId: string }): Promise<IStackInfo>;

  // --- Stacks (Admin) ---
  /** What each node of a stack would find and do on its host — read, never changed. */
  inspectStackHost(
    data: { project: string; stack: string } & Omit<
      import('./host-inspection.js').HostInspectionRequest,
      'services' | 'overrides'
    >,
  ): Promise<
    Array<{ node: string; inspection?: import('./host-inspection.js').HostInspection; error?: string }>
  >;
  createStack(data: {
    project: string;
    name: string;
    type: 'local' | 'remote' | 'cluster';
    apps: string[] | 'all';
    nodeIds?: string[];  // for remote (1 node) and cluster (multiple nodes)
  }): Promise<IStackInfo>;

  deleteStack(data: { project: string; stack: string }): Promise<{ success: boolean }>;
  /**
   * A named account with a platform role, made on a remote stack's node by the
   * project's own tool. The password goes to the vault, never into the answer.
   */
  createStackAccount(data: {
    project: string;
    stack: string;
    username: string;
    role?: string;
    displayName?: string;
    vaultKey?: string;
  }): Promise<IStackAccount>;
  /** The stand's accounts counted — by role, status and MFA form; no value. */
  censusStackAccounts(data: { project: string; stack: string }): Promise<IStackAccountCensus>;
  /** What the probes left on a remote stack's stand — the census, a rehearsal rolled back, or the removal (never accepting losses). */
  probeLeftovers(data: {
    project: string;
    stack: string;
    mode: 'census' | 'rehearse' | 'apply';
    also?: string[];
  }): Promise<IStackLeftoversCensus>;
  /**
   * The stack's maintenance lock at its gateway: its state as the gateway
   * enforces it, or held/released by hand (`services/maintenance-lock.ts`).
   */
  stackMaintenance(data: import('./project.js').StackMaintenanceRequest & {
    project: string;
    stack: string;
  }): Promise<IStackMaintenance>;
  /** What a remote stack's stand holds under a name — never a secret. */
  showStackAccount(data: { project: string; stack: string; username: string }): Promise<IStackAccountLookup>;
  /** Take an account away — the one with this name AND id — and the password the vault keeps for it. */
  removeStackAccount(data: {
    project: string;
    stack: string;
    username: string;
    id: string;
    vaultKey?: string;
  }): Promise<IStackAccountRemoved>;
}

// ============================================================================
// Alerts Service Interface
// ============================================================================

/**
 * Alert rule and event management.
 *
 * The console used to reach this service through
 * `Record<string, (...args: any[]) => any>`, so nothing checked that the
 * calls existed. They did not: the alerts page called `listRules()` and
 * `listActiveAlerts()` (neither exists anywhere in the codebase) and passed
 * positional arguments to `updateRule` / `deleteRule` / `acknowledgeAlert`,
 * which take a single object. Every request 404'd — reproduced in the
 * browser before this interface was introduced.
 */
export interface IOmnitronAlertsService {
  getRules(): Promise<AlertRule[]>;
  createRule(data: CreateAlertRuleInput): Promise<AlertRule>;
  updateRule(data: UpdateAlertRuleInput): Promise<AlertRule>;
  deleteRule(data: AlertRuleTarget): Promise<{ success: boolean }>;
  getEvents(data?: { ruleId?: string; status?: string; limit?: number }): Promise<AlertEvent[]>;
  getActiveAlerts(data?: { limit?: number; inboxFor?: string }): Promise<ActiveAlert[]>;
  markNotificationsRead(data: { inboxFor: string; ids: string[] }): Promise<{ ids: string[] }>;
  /** Who acknowledged is the caller — read from the session, never from the payload. */
  acknowledgeAlert(data: { alertId: string }): Promise<{ success: boolean }>;
  getSummary(): Promise<AlertSummary>;
}

// ============================================================================
// Deploy Service Interface
// ============================================================================

/**
 * Application deployment, rollback and history.
 *
 * Another contract the console reached through `Record<string, any>`: the
 * deployments page called `listDeployments()` and `listDeployableApps()`
 * (the first is named `getHistory` here, the second did not exist) and
 * `deploy()` (named `deployApp`). All three 404'd.
 */
export interface IOmnitronDeployService {
  deployApp(data: { app: string; version: string; strategy?: string; deployedBy?: string }): Promise<DeployResult>;
  rollback(data: { app: string; deployedBy?: string }): Promise<DeployResult>;
  getHistory(data?: { app?: string; limit?: number }): Promise<DeploymentRecord[]>;
  listDeployableApps(): Promise<string[]>;
}

// ============================================================================
// Infrastructure Service Interface
// ============================================================================

/**
 * Managed infrastructure containers.
 *
 * `ContainerState` / `InfrastructureState` come from the infrastructure
 * module's own type file, which is types-only — no decorators, safe for the
 * console's build.
 */
export interface ProvisioningServiceFailure {
  name: string;
  status: string;
  error: string | null;
  containerId?: string;
  /** Docker start of this placement's verified generation, including a resumed initial probe. */
  createdContainerStartedAt?: string;
  /** Time still available for the first native probe, measured by the recipient. */
  startupRemainingMs?: number;
}

export interface HostStartupObservation {
  unit: string;
  state: 'active' | 'pending' | 'failed';
}

export interface ManagedContainer extends ContainerState {
  /** Older daemons cannot bind actions to the container shown in the inventory. */
  supportsExpectedContainerId?: true;
}

export interface ManagedContainerTarget {
  name: string;
  /** Full native ID from listContainers. Legacy callers may omit it. */
  expectedContainerId?: string;
}

export interface IOmnitronInfraService {
  validateHostIngress(data: import('../../infrastructure/host-ingress-types.js').HostIngressApply): Promise<import('../../infrastructure/host-ingress-types.js').HostIngressValidation>;
  restoreHostIngressOwner(data: import('../../infrastructure/host-ingress-types.js').HostIngressOwnerRestore): Promise<import('../../infrastructure/host-ingress-types.js').HostIngressReceipt>;
  rollbackHostIngressTakeover(data: import('../../infrastructure/host-ingress-types.js').HostIngressTakeoverRollback): Promise<import('../../infrastructure/host-ingress-types.js').HostIngressTakeoverRollbackReceipt>;
  checkHostIngress(data: import('../../infrastructure/host-ingress-types.js').HostIngressApply): Promise<import('../../infrastructure/host-ingress-types.js').HostIngressCheck>;
  configureHostIngress(data: import('../../infrastructure/host-ingress-types.js').HostIngressSettings): Promise<{ configured: true; settings: import('../../infrastructure/host-ingress-types.js').HostIngressSettings }>;
  getHostIngress(): Promise<import('../../infrastructure/host-ingress-types.js').HostIngressStatus>;
  applyHostIngress(data: import('../../infrastructure/host-ingress-types.js').HostIngressApply): Promise<import('../../infrastructure/host-ingress-types.js').HostIngressReceipt>;
  removeHostIngress(data: import('../../infrastructure/host-ingress-types.js').HostIngressRemove): Promise<import('../../infrastructure/host-ingress-types.js').HostIngressReceipt>;
  recoverHostIngress(): Promise<import('../../infrastructure/host-ingress-types.js').HostIngressStatus>;

  /**
   * Bring up a stack's infrastructure on THIS node.
   *
   * The node executes; the master orchestrates. Refused by a daemon that
   * does not host one, rather than quietly doing nothing.
   */
  reviewStack(data: import('./project.js').StackInfrastructureInput): Promise<import('./project.js').ExistingInfrastructureReview>;
  selectGatewayModule(data: import('./project.js').GatewayModuleRequest):
    Promise<{ operation: string; phase: string }>;
  provisionStack(data: import('./project.js').StackInfrastructureInput): Promise<{
    ready: boolean;
    detail: string;
    running: string[];
    failed: ProvisioningServiceFailure[];
    missing: string[];
    pendingHostUnits?: string[];
    preservation?: import('./project.js').ExistingInfrastructureReview;
  }>;
  getState(): Promise<InfrastructureState | null>;
  /** What `provisionStack` would find and do on this host — read, never changed. */
  inspectHostServices(
    data: import('./host-inspection.js').HostInspectionRequest,
  ): Promise<import('./host-inspection.js').HostInspection>;
  observeHostStartup(data: { units: string[] }): Promise<HostStartupObservation[]>;
  listContainers(owner?: import('./stack-execution.js').StackExecutionScope): Promise<ManagedContainer[]>;
  storageActivity(): Promise<import('./storage.js').StorageActivity[]>;
  observeStorage(): Promise<import('./storage.js').StorageSnapshot>;
  storageStatus(scope: import('./storage.js').StorageStatusRequest): Promise<import('./storage.js').StorageStatus>;
  guardStorageDecline(input: import('./storage.js').StorageDeclineGuardRequest): Promise<void>;
  guardStorageRecovery(input: import('./storage.js').StorageRecoveryGuardRequest): Promise<void>;
  readStorageRecovery(permit: import('./storage.js').StorageRecoveryPermit): Promise<import('./storage.js').StorageRecoveryReceipt | undefined>;
  acknowledgeStorageCommit(receipt: import('./storage.js').StorageCommitReceipt): Promise<void>;
  reserveStorage(input: import('./storage.js').StorageBatch): Promise<import('./storage.js').StorageDecision>;
  submitStorage(ticket: import('./storage.js').StorageTicket): Promise<import('./storage.js').StorageDecision>;
  settleStorage(data: import('./storage.js').StorageSettlement): Promise<void>;
  getConnectionInfo(data: { service: string; project?: string; stack?: string }): Promise<Record<string, unknown> | null>;
  startContainer(data: ManagedContainerTarget): Promise<{ success: boolean }>;
  stopContainer(data: ManagedContainerTarget & { timeout?: number }): Promise<{ success: boolean }>;
  removeContainer(data: ManagedContainerTarget): Promise<{ success: boolean }>;
  getContainerLogs(data: ManagedContainerTarget & { tail?: number }): Promise<{ logs: string }>;
}

// ============================================================================
// Fleet Service Interface
// ============================================================================

/** Remote node registration and fleet topology. */
export interface IOmnitronFleetService {
  listNodes(): Promise<FleetNode[]>;
  getSummary(): Promise<FleetSummary>;
  registerNode(data: NodeRegistration): Promise<FleetNode>;
  removeNode(data: { nodeId: string }): Promise<{ success: boolean }>;
  getNode(data: { nodeId: string }): Promise<FleetNode | null>;
  setRole(data: { nodeId: string; role: NodeRole }): Promise<FleetNode>;
  drainNode(data: { nodeId: string }): Promise<{ success: boolean; drainRevision: string }>;
  resumeNode(data: { nodeId: string; drainRevision: string }): Promise<{ success: boolean }>;
  releaseOfflineNode(data: { nodeId: string; drainRevision: string }): Promise<{ success: boolean }>;
}

// ============================================================================
// Pipelines / Traces / System Info Service Interfaces
// ============================================================================

/** CI/CD pipeline definitions and runs. */
export type { InspectPhysicalRestore, PhysicalRestoreEvidence } from './physical-restore.js';
export interface IOmnitronPipelinesService {
  inspectPhysicalRestore(data: import('./physical-restore.js').InspectPhysicalRestore): Promise<import('./physical-restore.js').PhysicalRestoreEvidence>;
  resumeRun(data: import('./pipelines.js').StartPipelineRun): Promise<PipelineRun>;
  reconcileRun(data: { runId: string }): Promise<PipelineRun>;
  createPipeline(data: PipelineDef): Promise<Pipeline>;
  updatePipeline(data: { id: string; definition: PipelineDef; expectedRevision: string }): Promise<Pipeline>;
  getPipeline(data: { id: string; workspace?: PipelineWorkspace }): Promise<Pipeline | null>;
  listPipelines(query?: PipelineCatalogQuery): Promise<PipelineCatalogPage>;
  listWorkspace(data: import('./pipelines.js').PipelineWorkspaceHistory): Promise<{ definitions: PipelineSummary[]; definitionTotal: number; runs: PipelineRunSummary[] }>;
  deletePipeline(data: { id: string }): Promise<{ success: boolean }>;
  prepareRun(data: PreparePipelineRun): Promise<PipelineRun>;
  startRun(data: StartPipelineRun): Promise<PipelineRun>;
  executePipeline(data: PreparePipelineRun): Promise<PipelineRun>;
  cancelRun(data: { runId: string }): Promise<{ success: boolean; status?: PipelineRun['status']; unconfirmed?: string[] }>;
  getRunStatus(data: { runId: string }): Promise<PipelineRun | null>;
  listRuns(data?: { pipelineId?: string; limit?: number }): Promise<PipelineRunSummary[]>;
}

/** Distributed trace ingestion and query. */
export interface IOmnitronTracesService {
  ingestSpan(data: TraceSpan): Promise<{ success: boolean }>;
  ingestBatch(data: { spans: TraceSpan[] }): Promise<{ success: boolean }>;
  getTrace(data: { traceId: string }): Promise<Trace | null>;
  queryTraces(data: TraceFilter): Promise<Trace[]>;
  getServiceMap(): Promise<ServiceMapEntry[]>;
}

/** Host snapshot: OS, CPU, memory, disks, network, daemon runtime. */
export interface IOmnitronSystemInfoService {
  getSnapshot(options: { fresh: true; section: 'disks' }): Promise<DiskSnapshot>;
  getSnapshot(options?: { fresh?: boolean; section?: never }): Promise<SystemSnapshot>;
}

// ============================================================================
// Backups / Kubernetes / Health / Discovery / Secrets
// ============================================================================
//
// These four were the last services the console could only reach as
// `Record<string, (...args: any[]) => any>`. None of them is called from the
// UI yet — which is exactly why the contract is worth writing down now,
// while nothing has had a chance to drift against it.

/** Database and volume backups, plus their schedules. */
export interface IOmnitronBackupsService {
  createBackup(data: { database: string; compress?: boolean; operationId?: string }): Promise<BackupInfo>;
  createArtifactBackup(data: import('./backups.js').BackupArtifactRequest): Promise<import('./backups.js').BackupRecord>;
  createAllBackups(): Promise<Array<{ database: string; ok: boolean; id?: string; size?: number; error?: string }>>;
  createFullBackup(): Promise<BackupPassEntry[]>;
  listBackups(data?: { database?: string }): Promise<BackupInfo[]>;
  restoreBackup(data: { backupId: string; operationId?: string }): Promise<{ success: boolean }>;
  deleteBackup(data: { backupId: string }): Promise<{ success: boolean }>;
  setSchedule(data: { database: string; cron: string }): Promise<{ success: boolean }>;
  getSchedule(data: { database: string }): Promise<string | null>;
  listSchedules(): Promise<Record<string, string>>;
  removeSchedule(data: { database: string }): Promise<{ success: boolean }>;
  /** Each schedule's last pass and next run, and which stacks this host backs up. */
  getBackupStatus(): Promise<import('./backups.js').BackupStatus>;
  listOperations(): Promise<import('./execution-operations.js').OperationReceipt[]>;
  getOperation(data: { id: string }): Promise<import('./execution-operations.js').OperationReceipt | null>;
  cancelOperation(data: { id: string; revision: number }): Promise<import('./execution-operations.js').OperationReceipt>;
  reconcileOperation(data: { id: string; revision: number }): Promise<import('./execution-operations.js').OperationReceipt>;
  acknowledgeUnknownBackup(data: { id: string; revision: number; reason: string }): Promise<import('./execution-operations.js').OperationReceipt>;
}

/** Kubernetes workloads on the cluster this daemon is pointed at. */
export interface IOmnitronKubernetesService {
  listPods(data?: { namespace?: string; labelSelector?: string }): Promise<K8sPod[]>;
  getPod(data: { name: string; namespace?: string }): Promise<K8sPod | null>;
  deletePod(data: { name: string; namespace?: string }): Promise<{ success: boolean }>;
  getPodLogs(data: { name: string; namespace?: string; tail?: number }): Promise<string>;
  listDeployments(data?: { namespace?: string }): Promise<K8sDeployment[]>;
  scaleDeployment(data: { name: string; replicas: number; namespace?: string }): Promise<{ success: boolean }>;
  restartDeployment(data: { name: string; namespace?: string }): Promise<{ success: boolean }>;
  listServices(data?: { namespace?: string }): Promise<K8sService[]>;
  execInPod(data: { pod: string; command: string[]; namespace?: string }): Promise<string>;
}

/** Application and infrastructure health probes. */
export interface IOmnitronHealthService {
  checkApp(data: { appName: string; port?: number }): Promise<HealthReport>;
  checkApps(): Promise<HealthReport>;
  checkInfrastructure(): Promise<HealthReport>;
  checkAll(): Promise<PlatformHealthReport>;
}

/** Scanning for containers and nodes this daemon could adopt. */
export interface IOmnitronDiscoveryService {
  discoverContainers(): Promise<OmnitronDiscoveredTarget[]>;
  discoverNodes(data: { hosts: string[] }): Promise<OmnitronDiscoveredTarget[]>;
  scanAll(): Promise<DiscoveryScanResult>;
}

/** Encrypted secret storage. */
/**
 * The audit trail — who changed this control plane and what they changed.
 *
 * Admin-only: the rows name people, resources and addresses.
 */
export interface IOmnitronAuditService {
  list(data?: import('./audit.js').AuditQuery): Promise<
    import('./audit.js').AuditRow[]
  >;
  available(): Promise<{ available: boolean }>;
}

export interface IOmnitronSecretsService {
  get(data: { key: string }): Promise<{ key: string; value: string | null }>;
  set(data: { key: string; value: string }): Promise<{ success: boolean }>;
  delete(data: { key: string }): Promise<{ success: boolean; existed: boolean }>;
  list(): Promise<{ keys: string[] }>;
  /** Random bytes made and kept by the daemon; the answer names the key, never the value. */
  generate(data: {
    key: string;
    bytes?: number;
    encoding?: 'base64' | 'base64url' | 'hex';
  }): Promise<{ key: string; bytes: number; encoding: 'base64' | 'base64url' | 'hex' }>;
  /** A second key holding the same secret, made by the daemon; the answer names both keys, never the value. */
  copy(data: { from: string; to: string }): Promise<{ from: string; to: string }>;
}

/**
 * Fleet node inventory and health history.
 *
 * The setter methods the RPC class also exposes (`setHealthWorkerProxy`,
 * `setHealthRepository`) are wiring, not contract — they take server-side
 * objects and are deliberately absent here.
 */
export type { KernelRollout, KernelRolloutTarget } from './nodes.js';

export interface IOmnitronNodesService {
  startAlertDrill(data: { nodeId: string; reconnect: boolean }): Promise<import('./alerts.js').AlertDrillStart>;
  inspectAlertDrill(data: { nodeId: string; ticket: import('./alerts.js').AlertDrillTicket }): Promise<import('./alerts.js').AlertDrillEvidence>;
  /** Publish assets from verified, already prepared releases on one registered node. */
  publishStaticAssets(data: import('./static-assets.js').FleetStaticAssetRequest): Promise<import('./static-assets.js').FleetStaticAssetReceipt>;
  recoverLegacyStageFence(data: { action: 'prepare' | 'finish'; recordId: string; nodeId: string; inspectorArtifact: string }): Promise<import('./nodes.js').RegisteredStageRecoveryReceipt>;
  getSystemDeliveryRecipient(data: { nodeId: string }): Promise<import('./nodes.js').StageFenceRecipient>;
  deliverSystemReceiver(data: import('./nodes.js').FleetReceiverRequest): Promise<import('./nodes.js').FleetReceiverReceipt>;
  completeSystemReceiver(data: import('./receiver-completion.js').ReceiverCompletionRequest):
    Promise<import('./receiver-completion.js').ReceiverCompletionReceipt>;
  deliverSystemInputs(data: import('./nodes.js').FleetDeliveryRequest): Promise<{
    activationAuthorized: false; review: string; phase: string;
  }>;
  previewSystemPair(data: import('./nodes.js').FleetPreviewRequest): Promise<{ revision: number; reports: unknown[] }>;
  transitionSystemPair(data: import('./nodes.js').FleetTransitionRequest): Promise<import('./nodes.js').FleetTransitionReceipt | { phase: 'pending' }>;
  sealSystemPreparation(data: import('../system-preview.js').SealRequest): Promise<import('../system-preview.js').SealResult>;
  revalidateSystemPreparation(data: import('../system-preview.js').RevalidateRequest): Promise<import('../system-preview.js').RevalidateResult>;
  prepareUserPair(data: import('./nodes.js').FleetUserPairPreparation): Promise<{ binding: unknown; review: string }>;
  inspectUserEnrollment(data: import('./user-enrollment.js').UserEnrollmentRequest):
    Promise<import('./user-enrollment.js').UserEnrollment>;
  placeUserOperator(data: import('./nodes.js').FleetUserOperatorRequest):
    Promise<{ commandId: string; installed: boolean; activationAuthorized: false }>;
  importUserPair(data: import('./nodes.js').FleetUserPairImport): Promise<{ commandId: string; review: string; imported: true }>;
  transitionUserPair(data: import('./nodes.js').FleetUserPairRequest): Promise<import('./nodes.js').FleetUserPairReceipt>;
  inspectLegacyStageFence(data: { nodeId: string; inspectorArtifact: string; recordId?: string }): Promise<import('./nodes.js').LegacyStageFenceObservation>;
  listKernelBuilds(): Promise<import('./kernel-catalog.js').KernelCatalogEntry[]>;
  getPlatformUpdate(data: { nodeId: string }): Promise<import('./platform-update.js').PlatformUpdate | null>;
  startPlatformUpdate(data: { nodeId: string; id: string; review: string }): Promise<import('./platform-update.js').PlatformUpdate>;
  installInitialNode(data: { nodeId: string; id: string }): Promise<import('./initial-node.js').InitialNodeInstall>;
  getInitialNodeInstall(data: { nodeId: string }): Promise<import('./initial-node.js').InitialNodeInstall | null>;
  extendInitialReceiver(data: import('./initial-node.js').InitialReceiverRequest): Promise<import('./initial-node.js').InitialReceiverReceipt>;
  planKernelRollout(data: { commit: string; nodeIds?: string[]; requestId?: string; stage?: boolean }): Promise<import('./nodes.js').KernelRollout>;
  startKernelRollout(data: { id: string }): Promise<import('./nodes.js').KernelRollout>;
  getKernelRollout(data?: { id?: string }): Promise<import('./nodes.js').KernelRollout | null>;
  reconcileKernelRollout(data: { id: string }): Promise<import('./nodes.js').KernelRollout>;
  reconcileSupersededKernelRollout(data: { id: string; commit: string }): Promise<import('./nodes.js').KernelRollout>;
  listNodes(): INodeWithStatus[];
  getNode(data: { id: string }): INodeWithStatus | null;
  addNode(data: AddNodeInput): Promise<INode>;
  updateNode(data: { id: string } & UpdateNodeInput): Promise<INode>;
  removeNode(data: { id: string }): Promise<void>;
  checkNodeStatus(data: { id: string }): Promise<INodeStatus>;
  /**
   * Whether each node is replicating, and how it is being reached.
   *
   * Separate from `checkNodeStatus`, which answers "can this master reach
   * it". A node can pass every reachability check and deliver nothing.
   */
  getMeshStatus(): Promise<IMeshNodeStatus[]>;
  reconcileNodeMetrics(data: import('./nodes.js').INodeReconciliationRequest): Promise<import('./nodes.js').INodeReconciliationResult>;
  /**
   * The node's OWN titan-health report, asked over the mesh.
   *
   * Not a second health mechanism: every omnitron daemon already answers
   * `Health@1.0.0`, and `SlaveConnector.invokeOnSlave` already reaches any
   * service on any node. This joins the two.
   */
  getNodeIndicators(data: { nodeId: string }): Promise<INodeIndicators>;
  /**
   * Whether the node's data is MOVING, asked over the mesh.
   *
   * `OmnitronSync.getSyncStatus` has answered this since it was written — its
   * docblock says "for webapp monitoring" — and the console never knew the
   * service existed.
   */
  getNodeSyncStatus(data: { nodeId: string }): Promise<INodeSyncStatus>;
  /**
   * The node's telemetry relay, asked over the mesh — including the only
   * counter in the fleet that reports LOSS.
   */
  getNodeRelayStats(data: { nodeId: string }): Promise<INodeRelayStats>;
  /** Which node this node believes is the leader — a split brain is only visible across nodes. */
  getNodeClusterState(data: { nodeId: string }): Promise<INodeClusterState>;
  /**
   * What the node's own daemon says it is running, asked over the mesh.
   *
   * The fleet commands dial `host:9700` themselves, which a hardened node
   * does not answer — that is the reason the mesh tunnels over SSH. These
   * three put the same questions through the connection that works.
   */
  getNodeSystemSnapshot(data: { nodeId: string }): Promise<SystemSnapshot>;
  getNodeDaemonStatus(data: { nodeId: string }): Promise<INodeDaemonAnswer<DaemonStatusDto>>;
  getNodeDaemonHealth(data: { nodeId: string }): Promise<INodeDaemonAnswer<AggregatedHealthDto>>;
  getNodeDaemonMetrics(data: { nodeId: string }): Promise<INodeDaemonAnswer<AggregatedMetricsDto>>;
  /**
   * Upgrade a node's omnitron to the one this daemon is built from — the
   * same thing `fleet upgrade` does, startable from the console.
   *
   * Started and polled: a build is minutes.
   */
  upgradeNode(data: { nodeId: string }): Promise<{ started: boolean; reason?: string }>;
  getUpgradeProgress(): Promise<import('./nodes.js').NodeUpgradeProgress[]>;

  // ---------------------------------------------------------------------------
  // Fleet rollout — many nodes, from the console
  //
  // The queue lives in the DAEMON, not in the browser. A rollout across a
  // dozen servers outlives the tab that started it, and a page that closes
  // must not be able to leave half a fleet on one version and half on
  // another. So the console asks for a rollout and then watches one.
  // ---------------------------------------------------------------------------

  /**
   * What a rollout WOULD do, without doing any of it.
   *
   * The plan is the `--dry-run` of `fleet upgrade`, which builds a bundle to
   * learn the target version and then decides per node. Costly enough to be
   * worth showing, and cheap compared with finding out afterwards.
   *
   * `nodeIds` narrows it; absent means the whole registry.
   */
  planUpgrade(data?: { nodeIds?: string[] }): Promise<INodeUpgradePlan>;

  /**
   * Queue a rollout and return immediately.
   *
   * `concurrency` is how many nodes are touched at once; the rest wait in
   * `queued` with a position. Default 1, because an upgrade restarts the
   * daemon it lands on and a fleet that restarts together has no witness
   * left.
   *
   * What is refused here is refused BEFORE anything ships — an unknown node,
   * one already running, one held by another deployment's lease — and each
   * refusal carries its reason so the console can show it beside the node
   * rather than as a count.
   */
  upgradeNodes(data: { nodeIds: string[]; concurrency?: number }): Promise<INodeRolloutStart>;

  /**
   * Take a node out of a running rollout.
   *
   * Honest about what it can do: a node still `queued` is dropped, and one
   * already installing is NOT interrupted — stopping an upgrade between
   * `installBundle` and `activateBundle` is how a node ends up with a
   * half-switched `current`. `stopped: false` with the reason is the answer
   * in that case.
   */
  cancelUpgrade(data: { nodeId: string }): Promise<{ stopped: boolean; because: string }>;
  checkAllNodes(): Promise<INodeStatus[]>;
  getCheckHistory(data: { nodeId: string; limit?: number }): Promise<HealthCheckRow[]>;
  getUptimeBar(data: { nodeId: string; bucketCount?: number; intervalMs?: number }): Promise<UptimeBucket[]>;
  getNodeHealthSummaries(): Promise<INodeHealthSummary[]>;
  triggerNodeCheck(data: { nodeId?: string }): Promise<INodeHealthSummary[]>;
  listSshKeys(): SshKeyInfo[];
  getCheckConfig(): NodeCheckConfig;
  setCheckConfig(data: Partial<NodeCheckConfig>): NodeCheckConfig;
  getHistoryConfig(): FleetHistoryConfig;
  /**
   * Install a locally built omnitron bundle on a node, beside the version it
   * is running. Does not change what the node serves.
   *
   * `archivePath` is a path on the DAEMON's filesystem — the CLI builds the
   * bundle and the daemon ships it, because the node's SSH credentials live
   * in the daemon's vault and must not travel to a caller.
   */
  installBundleOnNode(data: { nodeId: string; archivePath: string; version: string }): Promise<boolean>;
  /** Make an installed version current and restart the node's daemon into it. */
  activateBundleOnNode(data: { nodeId: string; version: string; keepVersions?: number }): Promise<boolean>;
  recoverBundleOnNode(data: { nodeId: string; receiptId: string }): Promise<boolean>;
}

/**
 * Metrics snapshots and time series.
 *
 * `OmnitronMetrics` is implemented by `MetricsRpcService` in
 * `@omnitron-dev/titan-metrics`, so the `implements` half of this contract
 * lives in that package. Declared here so the console is type-checked against
 * it rather than reaching for `any` — the dashboard and the metrics page are
 * its only callers.
 */
export interface IOmnitronMetricsService {
  getStorageStatus(): Promise<import('./metrics.js').MetricsStorageStatus>;
  getSnapshot(): Promise<MetricsSnapshot>;
  querySeries(data: MetricsQueryFilter): Promise<MetricsTimeSeries[]>;
  getPrometheusText(): Promise<string>;
}

// ============================================================================
// Release Service Interface
// ============================================================================

export type {
  ReleaseSummary,
  ReleaseDetail,
  PruneResult,
} from '../../release/store.js';
export type { ReleaseManifest, GateOutcome, ReleaseArtifact, StackReleaseRequirements } from '../../release/manifest.js';
export type { BuildRecord, BuildRequest, ArtifactSourceReading } from './releases.js';
export type { StoredAttestation } from '../../release/attest.js';

/** Whether this master can build a release, and where they are kept. */
export interface ReleasePreflightDto {
  /** Configuration observed without connecting, signing or disclosing vault references. */
  readonly store?: { state: 'configured'; location: string } | { state: 'unconfigured' | 'invalid' };
  /** Older controllers use a single exclusive builder. */
  readonly buildSlots?: { limit: number; running: number; queued: number };
  /** Available only when this controller supports publishing completed builds and has a store. */
  readonly publish?: 1;
  /** Absent on controllers predating configurable SDK sources. */
  readonly frameworkSource?: 1;
  /** This controller understands the release test policy and records the resulting plan. */
  readonly testSelection?: 1;
  readonly testPreview?: 1;
  readonly root: string;
  readonly canBuild: boolean;
  /** `git`, `pnpm`, `node` — those not on the daemon's PATH. */
  readonly missingTools: string[];
  readonly path: string[];
  /** The machine's 1, 5 and 15-minute load averages right now. */
  readonly load: [number, number, number];
  readonly cpus: number;
}

/** The last recorded deployment of one stack. */
export interface ReleaseDeploymentDto {
  readonly project: string;
  readonly stack: string;
  readonly at: string;
  readonly actorId: string | null;
  /** `operator`, `boot`, `auto-resume` — who asked for that start. */
  readonly source: string | null;
  /** The release deployed, or `null` when the working tree was — or when the row cannot say. */
  readonly release: string | null;
  /**
   * True when the row recorded a release and cannot name it.
   *
   * Rows written before the audit trail learned to flatten this field hold
   * the literal `[object]`. «A release, name not recorded» and «the working
   * tree» are different facts, and a console that showed the second for the
   * first would be inventing a deployment nobody made.
   */
  readonly releaseUnnamed: boolean;
  readonly projectCommit: string | null;
  readonly omniCommit: string | null;
}

/**
 * What `OmnitronRelease.prune` answers: the store's result, plus what the
 * daemon protected on its own and, when it could not tell, why.
 */
export type ReleasePruneAnswer = import('../../release/store.js').PruneResult & {
  readonly project: string | null;
  readonly keep: number;
  readonly applied: boolean;
  /** Releases reported by the audit trail, live placements or their rollback targets. */
  readonly protectedByDeployment: readonly string[];
  /** Why the daemon cannot say which releases the stacks run; `null` when it can. */
  readonly unknown: string | null;
};

/**
 * Releases: what was built on this master, and the builds themselves.
 *
 * A build takes a quarter of an hour, so `build` starts one and returns its
 * record; the console follows it with `getBuild`. Everything that reads is a
 * viewer's, starting and stopping is an operator's, and `prune` — the only
 * call that deletes — is an administrator's.
 */

/**
 * What an attestation stored: its probes' tally, and what the run said about
 * the stand beyond them — the rows it took away and what it left — which a
 * «36 of 36» alone does not tell.
 */
export interface AttestStored {
  path: string;
  gates: number;
  passed: number;
  cleanup?: import('../../release/attest.js').AttestationCleanup;
  legalTextsUnread?: string;
}
export interface IOmnitronReleaseService {
  previewTests(data: Pick<import('./releases.js').BuildRequest, 'project' | 'forStack' | 'projectCommit' | 'tests' | 'testBase'>):
    Promise<import('../../release/test-preview.js').ReleaseTestPreview>;
  preflight(): Promise<ReleasePreflightDto>;
  list(): Promise<{ releases: import('../../release/store.js').ReleaseSummary[]; root: string }>;
  get(data: { id: string }): Promise<import('../../release/store.js').ReleaseDetail>;
  getLog(data: { id: string; name: string; lines?: number }): Promise<{ name: string; bytes: number; tail: string }>;
  builds(scope?: { project: string; stack: string }): Promise<import('./releases.js').BuildRecord[]>;
  getBuild(data: { buildId: string }): Promise<import('./releases.js').BuildRecord | null>;
  build(data: Omit<import('./releases.js').BuildRequest, 'envKeys'> & {
    env?: Record<string, string>;
  }): Promise<import('./releases.js').BuildRecord>;
  stopBuild(data: { buildId: string }): Promise<import('./releases.js').BuildRecord>;
  /** A review digest authorizes exactly the plan just seen. Never send the legacy apply flag. */
  prune(data: { project?: string; keep?: number; review?: string; protect?: string[]; allowUnprotected?: boolean }): Promise<ReleasePruneAnswer>;
  deployments(data?: { limit?: number }): Promise<ReleaseDeploymentDto[]>;
  /** Take what a stack measured about this release, or refuse it by name. */
  attest(data: { release: string; stack: string; stdout: string }): Promise<AttestStored>;
  /** Run this release's probes on the stack's node, over the master's transport, and keep what should be kept. */
  attestOnNode(data: { release: string; stack: string }): Promise<AttestStored & {
    node: string;
    scriptsFrom: 'release' | 'history';
    /** Application source files staged beside the probes; 0 when the commit has none. */
    sourceFiles: number;
    /** Where the probes' accounts came from — see `AttestAccounts` in project.service. */
    accounts: 'provisioned' | 'not-declared' | 'producer-cannot';
  }>;
}

import type { TerminalHostKey, TerminalPolicy, TerminalRead, TerminalSession } from './terminal.js';
export type { TerminalHostKey, TerminalPolicy, TerminalRead, TerminalSession } from './terminal.js';

/** Owner-scoped interactive SSH; every method requires an active administrator. */
export interface IOmnitronTerminalService {
  capabilities(): Promise<TerminalPolicy>;
  inspectHost(data: { nodeId: string }): Promise<TerminalHostKey>;
  trustHost(data: { nodeId: string; fingerprint: string; previous: string | null }): Promise<void>;
  open(data: { nodeId: string; cols: number; rows: number }): Promise<TerminalSession>;
  list(): Promise<TerminalSession[]>;
  read(data: { id: string; cursor: number; wait?: boolean }): Promise<TerminalRead>;
  /** Input is base64 bytes, including UTF-8 text and binary terminal protocols. */
  write(data: { id: string; sequence: number; data: string }): Promise<{ nextSequence: number }>;
  resize(data: { id: string; cols: number; rows: number }): Promise<void>;
  close(data: { id: string }): Promise<void>;
}


export type * from './files.js';
export { FILE_ARCHIVE_FORMATS } from './files.js';
export { fileNameError, fileStructureError } from '../file-policy.js';

export type { LogIngestionStats } from './logs.js';
export type { KernelCatalogEntry } from './kernel-catalog.js';
