import { isGitOid } from '../shared/git-oid.js';
import { assertDispatchOwner, claimDispatch, inspectDispatch } from '../project/deployment-dispatch.js';
import { readColdBatch, reviewedColdStart, claimColdStart, type ColdStartPermit } from '../project/cold-stack-start.js';
import { readRestartConfiguration, restartLaunchIntent } from '../project/runtime-restart.js';
import { assertRenewalReceipt, preservedLaunchMaterial } from '../project/preservation-renewal.js';
import { gatewayExecution, stoppedGatewayExecution } from '../project/gateway-execution.js';
import { isCheckoutGatewayRequest, type CheckoutGatewayReport, type CheckoutGatewayRequest } from '../shared/dto/project.js';
import type { CheckoutChange, CheckoutPlan } from '../infrastructure/gateway-checkout.js';
import type { InfrastructureDefinition } from '../infrastructure/infrastructure-definition.js';
import { assertAttemptedApplicationOwner, deferredRuntimeApplications, interruptedApplicationStack, type RuntimeApplicationResumeRequest } from '../project/deferred-runtime-apps.js';
import type { RuntimeUpdateReceipt } from '../shared/dto/runtime-update.js';
import type { HostStartupObservation, IOmnitronInfraService } from '../shared/dto/services.js';
import { reviewTargetFailures } from '../shared/command-result.js';
import type { RuntimeRestartConfiguration, RuntimeRestartScope, RuntimeRestartStack } from '../shared/dto/runtime-update.js';
import { readProjectStacks, resolveProjectStacks } from '../config/project-stacks.js';
import { createProjectDirectory, reviewProjectCreation } from '../project/project-creation.js';
import { assertApplicationInstances } from '../config/define-ecosystem.js';
import { readSavedDaemonConfig } from '../config/saved.js';
import { observeStackHealth, type HealthAnswers } from '../project/stack-health.js';
import { LocalReleaseSelection } from '../project/local-release-selection.js';
import { StackMigrations, migrationReviewDigest, type PreparedStackMigrations } from '../project/stack-migrations.js';
import { beginPreparation, gatewayRefusal, installationRefusal, listPreparations, preparationLog } from '../project/release-preparation.js';
import type { GatewayPreparationReviewRequest, RemoteReleasePreparationResult, RetryPublishedApplicationsRequest } from '../shared/dto/project.js';
import type { PreparedRemoteReleaseSource, RemoteReleaseSourceInput, StackMigrationReview, StackMigrationRequest, ProjectStarterNeeds } from '../shared/dto/project.js';
import { planLocalMigrations, executeMigrationPlan, inspectMigrationDependencies } from './migration-execution.js';
import { inspectMigrationSdk } from '../../bin/sdk.js';
import { sourceRenewalBase, renewalDigest, renewalRegistration, type SourceRenewal } from '../../bin/source-renewal.js';
import { assertExecutionCapabilities } from '../daemon/execution-capabilities.js';
import { findWorkspaceRoot } from './bundle-builder.js';
import type { Command } from '@xec-sh/core';
import type { PipelineReleaseTarget, PipelineReleaseExecution } from '../shared/dto/pipelines.js';
import { assertResidentApplicationRuntime, assertSameApplicationRuntime, type ApplicationRuntime } from './host-upgrade.js';
import { assertReleaseLoaderEnvironment, assertReleaseTarget, releaseOptionsForEnv } from '../release/target-runtime.js';
import { withClosureLibraryPath } from '../release/closure-library-path.js';
import { resolveAppPath } from '../config/app-path.js';
import { infrastructureOwnership, ownsStackInfrastructure } from '../project/infrastructure-ownership.js';
import { Errors } from '@omnitron-dev/titan/errors';
import { isApplicationChange, isDeploymentRecoveryInput, recoveryFromDeployment, stackStartRefusals,
  type ApplicationChange, type ApplicationPlan } from '../shared/dto/project.js';
import { InstalledStackResume, resumeDestinations, type InstalledResumeExecution, type InstalledResumeRequest, type InstalledResumeReceipt, type ResumeDestination } from '../project/installed-stack-resume.js';
import type { InstalledStackResumeResult, NodeStartPolicy, NodeStartPolicyRequest, StackRevalidation, StackStopProgress, StackStartOptions, StackStartReview } from '../shared/dto/project.js';
import type { ClusterPermit, StackEffectPlan } from '../cluster/stop-authority.js';
import { isDeepStrictEqual } from 'node:util';
import { diagnoseContainers } from '../project/stack-diagnosis.js';
import type { ConfirmedRelease } from '../release/confirmed-retention.js';
import { diagnosisStatus, type StackDiagnosis, type StackDiagnosisCheck } from '../shared/dto/stack-diagnosis.js';
import { buildInfraFromRequirements, requirementsFromDefinitions } from '../project/requirements-scanner.js';
import { randomUUID, createHash } from 'node:crypto';
import { NodeStackStop, provisionedInventory, stackDefinitionFingerprint, type NodeStackStopExecution, type NodeStackStopRequest, type NodeStackStopPlan, type NodeStackStopInventory, type NodeStackStopReceipt } from '../project/node-stack-stop.js';
import { coldGatewayDefinition, retainedGatewayDigest, stackStopReview, type StopReviewTarget } from '../project/stack-stop-review.js';
import { retainedDatabaseBinding } from '../project/retained-database-backup.js';
import { assertMigrationRuntime, incumbentMigrationConfig, migrationGatewayTransition, verifyReleaseMigrationPrograms } from '../project/release-migration.js';
import { validateReleaseLedgers } from '../project/release-ledger.js';
import { reviewArtifactVolumeTransition, sameInfrastructureDefinition } from '../infrastructure/artifact-volume-transition.js';
import type { StopPermit, StopRecipient } from '../cluster/stop-authority.js';
import type { LeaderElection } from '../cluster/leader-election.js';
import { inspectStackContainers, removeContainer } from '../infrastructure/container-runtime.js';
import { internalServicePlan, internalServiceRequirements } from '../orchestrator/internal-service-observer.js';
import { HostIngressService } from '../infrastructure/host-ingress.service.js';
import { stackExecutionKey, type StackExecutionPlan, type StackExecutionScope } from '../shared/dto/stack-execution.js';
import { publicStack } from '../project/public-stack.js';
import { TopologyStateStore } from '../project/topology-state.js';
import { TopologyControl } from '../project/topology-control.js';
import { artifactVolumeBindings, artifactVolumeEntries } from '../release/artifact-volumes.js';
import { inspectStackInstallation, releaseInstallationEntries, resolveStackApps } from '../release/stack-installation.js';
import { needsHostGatewayRule } from '../infrastructure/gateway-reachability.js';
import { mergeInfrastructure, mergeInferredInfrastructure } from '../infrastructure/merge-config.js';
export { mergeInfrastructure } from '../infrastructure/merge-config.js';
import type { TopologyScope, TopologySpec, TopologyPlan, TopologyWorkspace } from '../shared/dto/topology.js';
import { currentActor, describeFailure } from './audit.service.js';
import { publicLaunchFailure } from '../project/launch-failure.js';
import { nodeApplicationNames, resolveNodePlacements, stackNodeKey } from '../project/stack-placement.js';
import { assertPlacementOpen, drainingEndpoints, type PlacementFleet } from '../project/placement-admission.js';
import { assertRestoredReplicas, assertRolloutCapacity, checkCapacity, orderReplicaRepairs } from '../project/cluster-capacity.js';
import { topologySpec } from '../project/topology-plan.js';
import { StackTargets, type StackTarget } from '../project/stack-targets.js';
import { type PreparedRemoteSourceRecord, unreferencedArchive } from '../project/release-retention.js';
import { retainRecipientArchive, type ArchiveNotice } from '../project/recipient-retention.js';
import { captureStoppedInstallations } from '../project/recipient-installations.js';
import { confirmStoppedPlacement, inversePreservedLaunch, placementProvisionIntent, remotePlacementReview, reviewReleasePreservation, reviewUnchangedGatewayReturn, type PlacementEndpoint, type RemotePlacement } from '../project/remote-placement.js';
import { cleanRegisteredCommit, committedStackDeclaration, confirmRegisteredReleaseNode, confirmReleaseRecipient, previousStackDeclaration, registeredStackAtCommit, remoteReleaseSourceKey, remoteReleaseSourcePrefix, type ReleaseRecipient } from '../release/remote-source.js';
import { accountsForPartialStart, confirmsRelease, launchConfirmation, deploymentApplications, planApplicationChange,
  verifyApplicationPlan, DeploymentMigrationRefusal, InstallationIncomplete, verifyDeploymentMigrations,
  verifyRegisteredDeploymentMigrations, type RemoteDeploymentOperation } from '../project/remote-release-deployment.js';
import { checkRehearsalCopy, confirmFirstWriteCopy, inspectFirstWriteOwner, missingFirstWriteAuthorities, rehearsalCopyPlan } from '../project/first-write-inspection.js';
import { checkMigrationRehearsal, planRehearsalMigrations } from '../project/rehearse-migrations.js';
import type { MigrationRehearsalPlan, MigrationRehearsalResult, RehearseMigrationsRequest } from '../shared/dto/first-write.js';
import type { FirstWriteInspection, InspectFirstWrite, PrepareRehearsalRequest, PrepareRehearsalResult, RehearsalCopyPlan, RehearsalCopyReceipt } from '../shared/dto/first-write.js';
import type { InspectPhysicalRestore, PhysicalRestoreEvidence } from '../shared/dto/physical-restore.js';
import { validateRunId } from './pipeline-admission.js';
import type { DeploymentDispatch, DeploymentRecoveryInput, PlacementProvisionIntent, RecoveryReleaseStores, ReleaseTransition, RemoteReleaseDeployment } from '../shared/dto/project.js';
import { handoffDeployment, retainedGatewayPair, verifyHandoffReceipt, type InstalledReleaseHandoff, type HandoffExecution,
  type HandoffRequest, type HandoffTicket } from '../project/release-handoff.js';
import type { InstalledHandoffReceipt } from '../infrastructure/installed-handoff.js';
import { effectiveStopDefinition, inspectEnrolledSlot, recordInstalledSlot } from '../project/installed-slot.js';
import { oppositeInstalledStack, type InstalledStack } from '../shared/dto/stack-execution.js';
import type { PipelineService } from './pipeline.service.js';
import { loadIssuedRecoverySources, recoveryQualificationInputs } from '../project/recovery-sources.js';
import { defineEcosystem } from '../config/define-ecosystem.js';
import { readCapturedSourceSync } from '../release/source-data.js';
import { readReleaseManifestRecord } from '../release/store.js';

import { configurationInfo, publicStackName, validateConfigurationNames, type ConfigurationImport, type RuntimeStackScope } from '../project/configuration-catalog.js';
import { nodePlacement, observeStack } from '../project/stack-observation.js';
import { getCachedBootstrapDefinition } from '../orchestrator/bootstrap-loader.js';
import { BootstrapMetadataStore, readBootstrapMetadata, metadataSourceChanged, TOPOLOGY_REFRESH_TIMEOUT_MS } from '../project/bootstrap-metadata.js';
import { appDependencies } from '../project/dependency-topology.js';
import { isControlPlaneWorkspace } from '../project/workspace-kind.js';
import { recoveryState, RecoveryMutation, RecoveryBusyError, observeRecoveryState } from '../daemon/recovery-state.js';
/**
 * ProjectService — Manages projects and their stacks
 *
 * Wraps ProjectRegistry with stack lifecycle management.
 * DI-managed singleton — resolves via PROJECT_SERVICE_TOKEN.
 *
 * Architecture:
 * - Projects are monorepos with omnitron.config.ts
 * - Each project has multiple stacks (dev, test, prod)
 * - Stacks run simultaneously — starting one does not affect others
 * - Each stack has its own namespace: project/stack/app
 * - Remote/cluster stacks have slave daemons that collect data locally
 *   and sync to master when connectivity is available
 */

import fs from 'node:fs';
import path from 'node:path';
import { LOGGER_SERVICE_TOKEN, type ILogger, type ILoggerModule } from '@omnitron-dev/titan/module/logger';
import { AUDIT_SERVICE_TOKEN, DAEMON_STATE_STORE_TOKEN, ORCHESTRATOR_TOKEN, SECRETS_SERVICE_TOKEN } from '../shared/tokens.js';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import type { SecretsService } from './secrets.service.js';
import { GATEWAY_STATIC_ROOT, gatewayStaticLinkName } from './static-carry-forward.js';
import type { AuditService } from './audit.service.js';
import { EventEmitter } from '@omnitron-dev/eventemitter';
import { ProjectRegistry } from '../project/registry.js';
import { describeWorkingTrees, refusalForDirtyTree } from '../project/working-tree.js';
import { reportPhases, type DeployPhases } from '../project/deploy-phases.js';

/** What a remote deployment actually reached, for the row that records it. */
interface NodeReach {
  readonly nodes: number;
  readonly reached: number;
  readonly skipped: readonly string[];
  /** Nodes that took it with infrastructure not up: `host:port: <the node's words>`. */
  readonly notReady: readonly string[];
}
import type { OrchestratorControl as OrchestratorService } from '../orchestrator/execution-contract.js';
import { effectiveAppName } from '../orchestrator/orchestrator.service.js';
import type {
  IEcosystemConfig,
  IEcosystemAppEntry,
  IStackConfig,
  IStackNode,
  ISeedProject,
  DaemonRole,
  IAppDefinition,
  AppStatus,
  OmnitronAppConfig,
} from '../config/types.js';
import { DEFAULT_PORT_BIND_HOST, type InfrastructureConfig, type IServiceRequirement, type PostgresDatabaseConfig } from '../infrastructure/types.js';
import { LOCAL_INFRA_HOST } from '../shared/local-infra-host.js';
import type {
  GatewayModuleRequest,
  IProjectInfo,
  IStackInfo,
  StackDeploymentProgress,
  StackRuntime,
  StackStatus,
  IStackNodeStatus,
  IStackAppStatus,
  IStackInfraStatus,
  IProjectRequirements,
  PlacementPreflight,
  PlacementReceipt,
  PlacementRequest,
  ISyncStatus,
} from '../shared/dto/project.js';
import { summariseSync } from './sync-summary.js';
import { StackInfrastructureManager } from '../infrastructure/stack-infra-manager.js';
import { describeProvisioning, summariseProvisioning, stackServiceObservation, waitForHostStartup, waitForProvisionedContainers } from '../infrastructure/provisioning-outcome.js';
import { resolveStack, resolvedConfigToEnv } from '../project/config-resolver.js';
import { resolveStartupOrder } from '../orchestrator/dependency-resolver.js';
import { SlaveConnector } from '../cluster/slave-connector.js';
import { staleBuild } from './bundle-builder.js';
import { NODE_STACK } from '../project/node-app-config.js';
import { overlayCredentials } from '../infrastructure/node-credentials.js';
import { readDeclaredConfig, withDeclaredConfig } from '../project/declared-config.js';
import { bindService } from '../infrastructure/service-binding.js';
import {
  RemoteDeployer,
  stackNodeToDeployTarget,
  withNodeCredentials,
  withDeploymentProgress,
  type DeployTarget,
  type DeployProgressRecord,
  type PreparedApplications,
} from './remote-deployer.service.js';
import { withNodeLeases } from './node-deploy-lease.js';
import { matchesReviewedLaunch, publicDeploymentStack, readDeploymentProgress } from '../shared/release-reading.js';
import { DEFAULT_MAINTENANCE_TIMING, MAINTENANCE_PROBE_PATHS, MaintenanceLock, maintenanceFailure } from './maintenance-lock.js';
import { gatewayRedisDb } from '../infrastructure/gateway-redis-db.js';
import { usesGatewayTemplate } from '../infrastructure/service-resolver.js';

import { migrationOutput } from './migration-output.js';
import { redactDiagnosticText } from '@omnitron-dev/titan/diagnostics';
import { COMPILED_MIGRATION_ENTRY, localMigrationTargets, requestedMigrations, migrationDatabaseEnvironment, migrationOwners, validateMigrationDestinations, validateMigrationOwners, orderMigrationPlacements, type MigrationRequiredFiles, type VerifyMigrationEntries } from './migration-target.js';
import { expandServiceDeclarations, normalizeInfraConfig } from '../infrastructure/config-normalizer.js';
import { createDefaultRegistry } from '../infrastructure/presets/index.js';
import { releasesRoot, retiredArtifacts, type LoadedRelease } from '../release/load.js';
import { readArchiveInfrastructure } from '../release/infrastructure.js';
import { releaseArtifactOrigins, requestOnlyArtifactOrigins } from '../release/origin.js';
import type { DeclaredConfig } from '../project/declared-config.js';
import type { ApplyPreservedMigration, MigrationEnrollment, MigrationPreview, MigrationStatus, PlanPreservedMigration, PreservedMigrationRequest,
  PreservedMigrationStatus, ReviewPreservedMigration } from '../shared/dto/preserved-migration.js';
import { beforeStart, hash as migrationDigest, reviewPreservedMigration, runPreservedMigration,
  settleMigration, type MigrationSettlement } from '../project/preserved-migration.js';
import { PreservedMigrationJournal } from '../project/preserved-migration-journal.js';
import { assertOwnerLaunch, receiveOwnerCall, remoteMigrationOwner, type OwnerBinding, type OwnerCall } from '../project/preserved-owner.js';
import { matchesMigrationGenerations, publishPreservedPlacement } from '../project/preserved-placement.js';
import { preservedMigrationInputs, qualifyPreservedMigration } from '../project/preserved-qualification.js';

import type { SyncService } from './sync.service.js';
import type { InfrastructureService, InfrastructureStartMode } from '../infrastructure/infrastructure.service.js';
import type { InfrastructureHealthContext } from '../monitoring/infrastructure-health.js';
import { ExecutionService, type SSHTarget } from '../execution/execution.service.js';

type RecordedStackRelease = { id: string; manifestSha256?: string };
const preparedApplicationsKey = (digest: string) => 'release:prepared-applications:' + digest;
const preparedGatewayKey = (digest: string) => 'release:prepared-gateway:' + digest;
const preparedModuleKey = (digest: string) => 'release:prepared-gateway-module:' + digest;
type AdmittedRelease = LoadedRelease & {
  readonly ownerFingerprint?: string;
  readonly remoteDefinitions?: Map<string, IAppDefinition>;
  readonly placement?: { root: string; nodeId: string; target: ReleaseRecipient; recheck: () => Promise<void>;
    prepared?: PreparedApplications;
    provisioning?: PlacementProvisionIntent | undefined };
};
type StartInfrastructure = { mode: 'reconcile' | 'preserve'; review: string | undefined; explicitReconcile: boolean; explicitPreserve?: true;
  cold?: ColdStartPermit; retained?: RuntimeRestartStack; deploymentReview?: string };

class LocalReleaseStopRequired extends Error {}
class DeclarationRefreshRequired extends Error {}

type RecoverySource = { receipt: PreparedRemoteReleaseSource; admitted: AdmittedRelease; opened: { sourceRoot: string } };
type QualifiedPlacementHistory = {
  selection: string;
  incumbent: PreparedRemoteReleaseSource;
  candidate: PreparedRemoteReleaseSource;
  recovery: PreparedRemoteReleaseSource;
  proofDigest: string;
};

async function validateDeploymentRecovery(recovery: DeploymentRecoveryInput): Promise<void> {
  if (!isDeploymentRecoveryInput(recovery))
    throw Error('Provide the recovery release, native qualification run ID and exact probe commit');
  (await import('../release/load.js')).assertReleaseId(recovery.release);
  validateRunId(recovery.runId);
}

function deploymentArtifacts(release: LoadedRelease, apps: readonly { name: string }[]) {
  const files = new Map(release.files.map(file => [file.app, file]));
  const origins = new Map(releaseArtifactOrigins(release.manifest, release.manifestSha256).map(source => [source.app, source]));
  return apps.flatMap(({ name }) => {
    const file = files.get(name), source = origins.get(name);
    if (!file || !source) return [];
    return [{ app: name, version: file.version, path: file.path, size: file.bytes, builtAt: release.manifest.builtAt,
      checksum: file.inputs, tarballSha256: file.sha256, release: source.origin,
      ...(source.artifact.launch && { launch: source.artifact.launch }) }];
  });
}

function sameLaunchCode(actual: IEcosystemAppEntry, expected: IEcosystemAppEntry): boolean {
  if (!expected.releaseRoot) return !actual.releaseRoot;
  return actual.bootstrap === expected.bootstrap && actual.script === expected.script && actual.releaseRoot === expected.releaseRoot;
}

/** A migration can claim a container and still run against an overridden URL.
 * Only a unique, verified local PostgreSQL publication can retire a prior binding. */
function nativeMigrationDatabase(scope: StackExecutionScope & { app?: string }, plan: PreparedStackMigrations['plan'],
  { definition, review }: Awaited<ReturnType<StackInfrastructureManager['inspectPreservedBindings']>>): PreparedStackMigrations['nativeDatabase'] {
  const item = plan[0];
  if (!scope.app || plan.length !== 1 || !item || item.target.app !== scope.app || !review.digest) return undefined;
  const { target, database, env } = item;
  const postgres = Object.entries(definition.normalizedServices).filter(([, service]) => service._preset === 'postgres');
  const databases = postgres[0]?.[1]._presetConfig?.['databases'];
  if (postgres.length !== 1 || postgres[0]?.[0] !== target.service || !databases || typeof databases !== 'object' ||
      Array.isArray(databases) || !Object.hasOwn(databases, target.database) || database.database !== target.database) return undefined;
  const declared = definition.containers.filter(value => value.labels['omnitron.service'] === target.service);
  const container = declared[0];
  if (declared.length !== 1 || !container || container.labels['omnitron.managed'] !== 'true' ||
      container.labels['omnitron.project'] !== scope.project || container.labels['omnitron.stack'] !== scope.stack ||
      container.labels['omnitron.app'] || container.labels['omnitron.internal']) return undefined;
  const observed = review.containers.filter(value => value.name === container.name);
  const id = observed[0]?.id, port = container.ports[0], network = container.network;
  if (observed.length !== 1 || !id || !/^[a-f0-9]{64}$/.test(id) || review.containers.some(value => value.id === id && value.name !== container.name) ||
      !network || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(network) || /^(host|none|container)$/i.test(network) ||
      container.ports.length !== 1 || !port || port.container !== 5432 || !Number.isSafeInteger(port.host) || port.host < 1 || port.host > 65535 ||
      ![LOCAL_INFRA_HOST, '0.0.0.0'].includes(port.bindHost ?? DEFAULT_PORT_BIND_HOST)) return undefined;
  if (database.host !== LOCAL_INFRA_HOST || database.port !== port.host || database.connectionString !== env['DATABASE_URL']) return undefined;
  const url = new URL(database.connectionString);
  if (url.hostname !== LOCAL_INFRA_HOST || Number(url.port || 5432) !== port.host || url.pathname !== '/' + target.database ||
      url.search || url.hash || url.href !== database.connectionString) return undefined;
  return { id, hostPort: port.host, network };
}

/** Whether two paths name one directory — symlinks and `..` resolved. */
function samePath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return fs.realpathSync(path.resolve(p));
    } catch {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}


// =============================================================================
// Config Registry — holds loaded configs per project
// =============================================================================

interface LoadedProject {
  config: IEcosystemConfig;
  loadedAt: number;
}

// =============================================================================
// Stack Runtime State
// =============================================================================

interface StackRuntimeState {
  project: string;
  stack: string;
  status: StackStatus;
  config: IStackConfig;
  /**
   * When this daemon started the stack — or, for a remote one, deployed it
   * or attached to it. For a remote stack that is NOT when its applications
   * started (`askNodes` reads that from the nodes); `toStackInfo` reports it
   * as `attachedAt`.
   */
  startedAt: number | null;
  /** InfrastructureService instance for this stack (local stacks only) */
  infraService: InfrastructureService | null;
  appStartErrors?: Record<string, string>;
  infrastructureStartFailed?: boolean;
}

/**
 * Who asked for this stack to start.
 *
 * Three callers reach `startStack`, and only one of them is a person: the
 * RPC surface an operator (or the CLI, or an MCP tool) goes through, the
 * boot resume, and the reconciler that retries an enabled stack after the
 * daemon restarts. The audit row carries this so «last deployment» stops
 * meaning «last deployment a human typed».
 */
export type StackStartSource = 'operator' | 'boot' | 'auto-resume' | 'unknown';
type AdmitBackupWindow = () => NonNullable<StackStopProgress['backupWindow']>;

/**
 * What a stack start has learned about itself so far — what its audit row
 * can say if it ends in a throw. Filled in by `runStackStart` as it goes and
 * read by `startStackOnce`, which is the one place every ending passes.
 */
interface StackStartKnown {
  /** A restart re-attaching a remote stack: it deploys nothing and writes no row. */
  attach: boolean;
  type?: IStackConfig['type'];
  release?: string;
  releaseManifestSha256?: string;
  nodeId?: string;
  /** The project tree's commit once it was read; `null` when it could not be. */
  commit?: string | null;
}

// =============================================================================
// ProjectService
// =============================================================================

/**
 * The stack's frontend could not be put on a node, twice.
 *
 * Its own class because it ends the deployment where every other failure to
 * bring up a node's infrastructure is logged and deployed past: nothing on
 * the node has changed yet, and a deployment that continued would recreate
 * the gateway without a web root — see `shipStackStatics`.
 */
export class FrontendNotDeliveredError extends Error {
  constructor(host: string, cause: string) {
    super(
      `The frontend could not be delivered to ${host} (two attempts): ${cause.slice(0, 400)}. ` +
        'Nothing on the node was changed — its gateway keeps serving the frontend it had.',
    );
    this.name = 'FrontendNotDeliveredError';
  }
}

/**
 * Where an on-node attestation's probes got the accounts they sign in with.
 *
 *   provisioned      the stack allows it and the release's producer can: the
 *                    run created them and removed them (`--provision`);
 *   not-declared     the stack does not declare `release.attest.provision`;
 *   producer-cannot  it does, and the release was built before its producer
 *                    knew the flag.
 *
 * In the latter two the probes that need a signed-in person say NOT RUN,
 * which is their floor — and the answer says why, so a reader does not look
 * for the cause in the release.
 */
export type AttestAccounts = 'provisioned' | 'not-declared' | 'producer-cannot';

interface GatewayPairReview {
  route: string;
  serving: string;
  statics: NonNullable<HandoffRequest['statics']>;
}

interface HandoffOperation {
  execution: HandoffExecution;
  revision: number;
  registration: string;
  receipt?: InstalledHandoffReceipt;
}

/** What `ProjectService` takes beyond its three required collaborators. */
export interface ProjectServiceOptions {
  /** The local installer alone may resolve a pair of verified native launch inputs.
   * A remote project may only reference previously admitted immutable identities. */
  readonly installedHandoff?: (request: HandoffRequest, ticket?: HandoffTicket) => Promise<InstalledReleaseHandoff>;
  readonly managedHandoff?: boolean;
  /** Supplied only by the local runtime that owns the installed application
   * evidence. No configuration or service request may construct an observer. */
  readonly rollbackGrant?: (scope: StackExecutionScope) => import('./managed-rollback-compatibility.js').ManagedRollbackGrant | undefined;
  /** Master-owned artifact store. Thin nodes only consume the installed release selected by their controller. */
  readonly receiveRelease?: (id: string, root: string) => Promise<void>;
  /** Slave→master replication, handed to the lazily built mesh connector. */
  readonly syncService?: SyncService;
  /**
   * The vault, for the secrets a stack's service overrides name. Without it
   * the references travel unresolved and say so.
   */
  readonly secrets?: import('./secrets.service.js').SecretsService;
  /**
   * The audit trail, for the one fact an operator asks this service about
   * afterwards: what was deployed and when.
   *
   * Taken HERE rather than left to the RPC layer because the RPC layer is not
   * the only caller. Measured on 2026-09-21: `omnitron audit` knew about one
   * deployment of `sample/test` in twenty-four hours; the daemon log knew about
   * eight. The seven it missed were the boot resume and the reconciler, both
   * of which call `startStack` directly — so the trail recorded the
   * deployments a human typed and none of the ones the daemon decided on,
   * which is the wrong half to have.
   */
  readonly audit?: import('./audit.service.js').AuditService;
}

/** The services whose credentials a node generates, and a deployment reads back from it. */
const CREDENTIALED_SERVICES = ['postgres', 'redis', 'minio'] as const;

export class ProjectService extends EventEmitter {
  recoveryRegistryDigest(): string { return this.registry.recoveryDigest(); }
  /** Read-only bookkeeping; no timers are stopped and no Docker call runs. */
  captureRecoveryState(): Awaited<ReturnType<ProjectService['prepareHandoff']>> {
    try { this.migrations.assertIdle(); } catch { throw new RecoveryBusyError('Stack migrations are not settled'); }
    if (this.remoteDeployments?.size || this.incomingReleases?.size || this.rereading?.size || this.ownershipFrozen || this.resumingInstalled || this.startsInFlight.size || this.stopsInFlight.size || this.nodeStackStop.busy || this.reconcilingStacks ||
        [...this.stackStates.values()].some(state => state.status === 'starting' || state.status === 'stopping')) {
      throw new RecoveryBusyError('Project ownership is changing; a recovery snapshot is not ready');
    }
    return this.projectSnapshot(this.infraManager.captureRecoveryState(), this.resumeTimer !== null);
  }

  private projectSnapshot(
    infrastructure: Awaited<ReturnType<StackInfrastructureManager['prepareHandoff']>>, reconciling: boolean,
  ): Awaited<ReturnType<ProjectService['prepareHandoff']>> {
    return structuredClone({
      projects: [...this.configRegistry], infrastructure,
      ...(this.retainedConfiguration && { restartConfiguration: this.retainedConfiguration.digest }),
      bootstrapTopology: [...this.bootstrapTopology],
      resumeBackoff: [...this.resumeBackoff], reconciling,
      stacks: [...this.stackStates].map(([key, { infraService: _infra, ...state }]) => [key, state] as [string, Omit<StackRuntimeState, 'infraService'>]),
    });
  }

  /** Capture controllers' bookkeeping, retaining native application ownership in the execution host. */
  async prepareHandoff(): Promise<{
    restartConfiguration?: string;
    bootstrapTopology?: Array<[string, Pick<IAppDefinition, 'requires' | 'omnitronConfig'>]>;
    projects: Array<[string, LoadedProject]>;
    stacks: Array<[string, Omit<StackRuntimeState, 'infraService'>]>;
    infrastructure: Awaited<ReturnType<StackInfrastructureManager['prepareHandoff']>>;
    resumeBackoff: Array<[string, { nextAt: number; delayMs: number }]>;
    reconciling: boolean;
  }> {
    this.migrations.assertIdle();
    if (this.remoteDeployments?.size || this.incomingReleases?.size || this.rereading?.size || this.ownershipFrozen || this.resumingInstalled || this.startsInFlight.size || this.stopsInFlight.size || this.nodeStackStop.busy || this.reconcilingStacks || [...this.stackStates.values()].some(state => state.status === 'starting' || state.status === 'stopping')) {
      throw new Error('A stack lifecycle operation is active; finish it before transferring the backend');
    }
    this.handoffReconciling = this.resumeTimer !== null;
    this.ownershipFrozen = true;
    if (this.resumeTimer) clearInterval(this.resumeTimer);
    this.resumeTimer = null;
    try {
      const infrastructure = await this.infraManager.prepareHandoff();
      return this.projectSnapshot(infrastructure, this.handoffReconciling);
    } catch (error) { this.resumeAfterHandoff(); throw error; }
  }

  resumeAfterHandoff(): void {
    this.ownershipFrozen = false;
    this.infraManager.resumeAfterHandoff();
    if (this.handoffReconciling) this.startEnabledStacksReconciler();
    this.handoffReconciling = false;
  }

  async adoptHandoff(snapshot: Awaited<ReturnType<ProjectService['prepareHandoff']>>): Promise<void> {
    if (this.stackStates.size) throw new Error('Project runtime is not empty before adoption');
    if (snapshot.restartConfiguration) {
      const value = await readRestartConfiguration(path.dirname(path.dirname(this.daemonStateStore.dbPath)), snapshot.restartConfiguration);
      this.retainedConfiguration = { digest: snapshot.restartConfiguration, value };
    }
    for (const [name, project] of snapshot.projects) {
      const registered = this.registry.get(name);
      if (!registered) throw new Error(`Project disappeared during backend transfer: ${name}`);
      this.configRegistry.set(name, project);
    }
    for (const [key, definition] of snapshot.bootstrapTopology ?? []) this.bootstrapTopology.set(key, definition);
    await this.infraManager.adoptHandoff(snapshot.infrastructure);
    for (const [key, value] of snapshot.resumeBackoff) this.resumeBackoff.set(key, value);
    this.handoffReconciling = snapshot.reconciling;
    this.ownershipFrozen = true;
    for (const [key, state] of snapshot.stacks) {
      this.stackStates.set(key, { ...state, infraService: this.infraManager.getInstance(state.project, state.stack) });
    }
  }

  private readonly registry: ProjectRegistry;
  private readonly topologyControl: TopologyControl;
  private placementFleet?: PlacementFleet;

  setPlacementFleet(fleet: PlacementFleet): void {
    this.placementFleet = fleet;
  }
  private readonly bootstrapTopology = new Map<string, Pick<IAppDefinition, 'requires' | 'omnitronConfig'>>();
  private readonly bootstrapMetadata: BootstrapMetadataStore;
  private readonly configRegistry = new Map<string, LoadedProject>();
  private retainedConfiguration?: { digest: string; value: RuntimeRestartConfiguration };
  private readonly stackStates = new Map<string, StackRuntimeState>();
  private readonly infraManager: StackInfrastructureManager;
  private readonly nodeStackStop: NodeStackStop;
  private clusterStop?: { recipient: StopRecipient; election: LeaderElection | undefined };
  private installedResume?: InstalledStackResume;
  private coordinatingResume = false;
  private placementConfigurations?: Map<string, IEcosystemConfig>;
  private remoteDeployments?: Map<string, { release: string; digest: string; recovery?: DeploymentRecoveryInput; infrastructure?: ReleaseTransition; applicationChange?: ApplicationChange; result: Promise<IStackInfo> }>;
  private readonly installedHandoff?: ProjectServiceOptions['installedHandoff'];
  private readonly rollbackGrant: ProjectServiceOptions['rollbackGrant'];
  private readonly requiresManagedPair: boolean;
  private handingOff = false;

  private assertDeploymentOwner(scope: StackExecutionScope, digest?: string): void {
    const active = this.remoteDeployments?.get(stackExecutionKey(scope));
    if (active && active.digest !== digest) throw Error('A reviewed remote release deployment owns this stack');
    const pending = this.pendingHandoff(scope);
    if (pending && pending.execution.review !== digest) throw Error('Reconcile the submitted handoff before another lifecycle operation');
  }

  private get resumingInstalled(): boolean { return this.handingOff || this.coordinatingResume || this.installedResume?.busy === true; }
  private hostedInfrastructure: () => InfrastructureService | undefined = () => undefined;
  private drainHostedProvisioning: (scope: StackExecutionScope) => Promise<void> = async () => {};
  private readonly stopsInFlight = new Map<string, { keepInfrastructure: boolean; promise: Promise<IStackInfo> }>();
  private migrationState?: StackMigrations;
  private get migrations(): StackMigrations { return this.migrationState ??= new StackMigrations(this.daemonStateStore); }
  private slaveConnector: SlaveConnector | null = null;
  private readonly deployer: RemoteDeployer;
  // Enabled-stacks reconciler state (see startEnabledStacksReconciler)
  private resumeTimer: NodeJS.Timeout | null = null;
  private readonly resumeBackoff = new Map<string, { nextAt: number; delayMs: number }>();
  private reconcilingStacks = false;
  private handoffReconciling = false;
  private ownershipFrozen = false;

  private readonly syncService: SyncService | undefined;
  private readonly secrets: import('./secrets.service.js').SecretsService | undefined;
  private readonly audit: import('./audit.service.js').AuditService | undefined;

  constructor(
    private readonly logger: ILogger,
    private readonly orchestrator: OrchestratorService,
    private readonly daemonStateStore: import('../daemon/daemon-state-store.service.js').DaemonStateStore,
    /**
     * Optional local collaborators — by NAME. Both daemon roles have a vault. These were four more
     * positional parameters, and the daemon's factory passed them through an
     * `any`: `new ProjectService(logger, orchestrator, dStore, fleet,
     * undefined, secrets, audit)`. A slot removed or reordered there moves
     * every later argument into its neighbour's place and still compiles. The
     * fourth had been read by nothing since the connector stopped writing the
     * fleet table (f785d7f0); it went, and the rest became names.
     */
    options: ProjectServiceOptions = {},
  ) {
    super();
    this.syncService = options.syncService;
    this.secrets = options.secrets;
    this.receiveRelease = options.receiveRelease;
    this.requiresManagedPair = options.managedHandoff === true && !options.installedHandoff;
    this.rollbackGrant = options.rollbackGrant;
    this.installedHandoff = options.installedHandoff ?? (options.managedHandoff
      ? (request, ticket) => this.openManagedHandoff(request, ticket) : undefined);
    this.audit = options.audit;
    // T-7 — registry persistence routed through DaemonStateStore
    // (SQLite, transactional, co-located with daemon-state-kv,
    // pid-lock, etc.). The registry itself is unchanged in API;
    // only its backing storage moved.
    this.registry = new ProjectRegistry(daemonStateStore);
    this.bootstrapMetadata = new BootstrapMetadataStore(daemonStateStore);
    this.topologyControl = new TopologyControl(new TopologyStateStore(daemonStateStore), {
      configuration: async (scope) => {
        const config = await this.loadProjectConfig(scope.project);
        const stack = this.resolveStack(config, scope.project, scope.stack);
        if (!stack) throw new Error(`Stack '${scope.stack}' not found`);
        return { config, stack, apps: this.resolveStackApps(stack, config), userStacks: this.loadUserStacks(scope.project) };
      },
      observation: scope => this.withRemoteAppStatuses(scope.project, this.getStack(scope.project, scope.stack)),
      dependencies: scope => this.getTopology(scope),
      draining: () => drainingEndpoints(this.placementFleet),
      nodes: () => daemonStateStore.selectNodesSync().map(node => ({
        id: node.id, name: node.name, host: node.host, port: node.port,
      })),
    });
    this.infraManager = new StackInfrastructureManager(logger);
    this.nodeStackStop = new NodeStackStop(daemonStateStore, {
      execution: orchestrator,
      definition: async (scope, cached) => effectiveStopDefinition(scope, await this.stopDefinition(scope, cached),
        { store: this.daemonStateStore, execution: this.orchestrator,
          requireRoute: !!options.installedHandoff || !!this.managedPair(scope) }),
      containers: scope => inspectStackContainers(scope),
      disableResume: (scope, keep) => {
        if (keep) this.setInfrastructurePolicy(scope.project, scope.stack, null);
        this.registry.setStackEnabled(scope.project, scope.stack, false);
      },
      captureInstallations: (plan, release) => captureStoppedInstallations(
        this.daemonStateStore, plan, release, () => this.applicationAllocation(plan)),
      forgetInfrastructureHold: scope => this.daemonStateStore.kvDeleteSync(this.infrastructurePolicyKey(scope.project, scope.stack)),
      holdInfrastructure: async scope => {
        await this.drainHostedProvisioning(scope);
        const hosted = this.hostedInfrastructure();
        if (hosted?.representsStack(scope)) await hosted.holdForPreservation();
        await this.infraManager.getInstance(scope.project, scope.stack)?.holdForPreservation();
      },
      retireInfrastructure: async scope => {
        await this.drainHostedProvisioning(scope);
        await this.hostedInfrastructure()?.retireStack(scope);
        await this.infraManager.getInstance(scope.project, scope.stack)?.retireStack(scope);
      },
      removeContainer: id => removeContainer(id, { graceful: true }),
    });
    // The deployer reaches nodes through the same SSH implementation as the
    // health checks, which is the only one that can present a password or a
    // key passphrase — see the note at the top of `remote-deployer.service.ts`.
    this.deployer = new RemoteDeployer(logger, new ExecutionService(logger));
    this.deployer.onProgress(event => {
      if (event.project && event.stack) this.emit('stack:deploy_progress', event.project, event.stack, event);
    });
  }

  setHostedInfrastructure(get: () => InfrastructureService | undefined, drain: (scope: StackExecutionScope) => Promise<void>): void {
    this.hostedInfrastructure = get;
    this.drainHostedProvisioning = drain;
  }

  /** Authority needed by an explicit start, including infrastructure provisioning. */
  private assertStartAuthority(scope: StackExecutionScope, stack: IStackConfig): void {
    if (this.clusterStop && (stack.type !== 'local' || stack.managedOrigin)) {
      throw new Error('Deploying this allocation requires a recipient-fenced deployment adapter. To recover retained applications after a confirmed stop, use stack resume.');
    }
    this.assertStackMutable(stack.managedOrigin ?? scope);
  }

  assertStackMutable(scope: StackExecutionScope): void {
    this.assertInfrastructureMutable(scope);
  }

  assertInfrastructureMutable(scope?: StackExecutionScope): void {
    this.migrations.assertIdle(scope);
    if (this.clusterStop) throw new Error('Direct cluster lifecycle changes require recipient-fenced authority. Use a reviewed stack stop or resume the installed applications.');
    this.nodeStackStop.assertMutable(scope);
  }

  withStoppedGateway<T>(scope: StackExecutionScope, stop: string, id: string, inventory: string, work: () => Promise<T>) {
    if (this.ownershipFrozen || this.reconcilingStacks || this.startsInFlight.size || this.stopsInFlight.size)
      throw Error('The gateway cannot change during a lifecycle operation');
    this.assertInfrastructureMutable(scope);
    return this.nodeStackStop.withStoppedGateway(scope, stop, id, inventory, work);
  }

  setClusterStop(recipient: StopRecipient, election?: LeaderElection): void {
    this.nodeStackStop.setRecipient(recipient);
    this.clusterStop = { recipient, election };
    this.installedResume = new InstalledStackResume(recipient, this.nodeStackStop, this.daemonStateStore,
      this.orchestrator, async scope => {
        const { runtime, fingerprint } = await this.stopDefinition({ ...scope, applications: true }, true);
        if (!runtime) throw new Error('No installed application allocation is bound to this stack');
        const config = this.getLoadedConfig(runtime.project)!;
        const stack = this.resolveStack(config, runtime.project, runtime.stack)!;
        if (ownsStackInfrastructure(stack)) throw new Error('Installed recovery requires application-only infrastructure ownership');
        const order = resolveStartupOrder(this.resolveStackApps(stack, config)).flat().map(app => app.name);
        return { runtime, fingerprint, order };
      }, (runtime, receipt) => {
        const state = this.stackStates.get(stackExecutionKey(runtime));
        if (state) {
          state.status = receipt.outcome === 'running' ? 'running' : 'error';
          state.startedAt = receipt.outcome === 'running' ? Date.parse(receipt.observedAt) : null;
        }
      });
  }

  private resumeRecipient(): InstalledStackResume {
    if (!this.installedResume) throw new Error('This node is not enrolled for signed application recovery');
    if (this.ownershipFrozen || this.reconcilingStacks || this.startsInFlight.size || this.stopsInFlight.size || this.nodeStackStop.busy) {
      throw new Error('A stack operation or backend transfer is in progress');
    }
    return this.installedResume;
  }

  prepareNodeInstalledResume(request: InstalledResumeRequest) { return this.resumeRecipient().prepare(request); }

  @RecoveryMutation()
  executeNodeInstalledResume(request: InstalledResumeExecution) { return this.resumeRecipient().execute(request); }

  getNodeInstalledResumeReceipt(request: InstalledResumeRequest) {
    if (!this.installedResume) throw new Error('This node is not enrolled for signed application recovery');
    return this.installedResume.receipt(request);
  }

  @RecoveryMutation()
  async resumeInstalledStack(project: string, stack: string): Promise<InstalledStackResumeResult> {
    const scope = { project, stack }, key = stackExecutionKey(scope);
    const cluster = this.clusterStop;
    if (!cluster?.election?.isLeader) throw new Error('Installed stack recovery requires the elected controller');
    const election = cluster.election;
    this.resumeRecipient();
    if (this.resumingInstalled) throw new Error('Another installed allocation is resuming');
    this.coordinatingResume = true;
    try {
      const stop = this.daemonStateStore.kvGetSync<StackStopProgress>(`stack:${key}:last-stop`, { strict: true });
      if (stop?.phase !== 'stopped' || stop.supersededAt || !stop.intentCommitted || !stop.nodes.length) {
        throw new Error('Review and complete a signed stop on every recipient before installed recovery');
      }
      const config = await this.loadProjectConfig(project);
      const declaration = this.resolveStack(config, project, stack);
      if (!declaration) throw new Error('Registered stack configuration is unavailable');
      const apps = this.resolveStackApps(declaration, config);
      const source = declaration.managedOrigin ?? scope;
      const operationId = randomUUID();
      const placements = declaration.type === 'local'
        ? [{ node: undefined, apps }]
        : resolveNodePlacements(declaration, apps);
      if (declaration.type === 'local' && !declaration.managedOrigin) throw new Error('Local recovery requires an explicitly bound allocation');
      const targets: ResumeDestination[] = placements.map(placement => {
        const { node } = placement;
        const nodeId = node ? node.nodeId : cluster.recipient.audience.nodeId;
        const label = node ? stackNodeKey(node.host, node.port) : 'local';
        const stopped = stop.nodes.find(item => item.authority?.nodeId === nodeId &&
          // Older stop journals used unbracketed IPv6 endpoint strings.
          (item.node === label || (node && item.node === `${node.host}:${node.port ?? 9700}`)));
        if (!nodeId || !placement.apps.length || !stopped?.observedAt || !stopped.operationId || stopped.outcome !== 'stopped' ||
            stopped.authority?.clusterId !== cluster.recipient.audience.clusterId) {
          throw new Error(`Target '${label}' lacks a matching signed stop for the application placement`);
        }
        const request: InstalledResumeRequest = { ...source, audience: { clusterId: stopped.authority.clusterId, nodeId },
          operationId, stopOperationId: stopped.operationId, stopObservedAt: stopped.observedAt, apps: placement.apps.map(app => app.name) };
        if (!node) return { node: label, request, prepare: () => this.prepareNodeInstalledResume(request),
          execute: (plan, permit) => this.executeNodeInstalledResume({ ...request, plan, permit }),
          receipt: async () => this.getNodeInstalledResumeReceipt(request) };
        const connector = this.slaveConnector;
        if (!connector) throw new Error('Cluster node RPC is unavailable');
        const rpc = (method: string, input: unknown, read = false) =>
          connector.invokeOnSlave(node.host, node.port ?? 9700, 'OmnitronProject', method, [input], { retryOnDisconnect: read });
        return { node: label, request,
          prepare: () => rpc('prepareNodeInstalledResume', request, true) as Promise<StackEffectPlan>,
          execute: (plan: StackEffectPlan, permit: ClusterPermit) => rpc('executeNodeInstalledResume', { ...request, plan, permit }) as Promise<InstalledResumeReceipt>,
          receipt: () => rpc('getNodeInstalledResumeReceipt', request, true) as Promise<InstalledResumeReceipt | null> };
      });
      if (targets.length !== stop.nodes.length || new Set(targets.map(t => t.request.audience.nodeId)).size !== targets.length) {
        throw new Error('Placement differs from the last confirmed stop');
      }
      const report: InstalledStackResumeResult = { ...scope, operationId, stopOperationId: stop.id, outcome: 'unconfirmed', nodes: [] };
      const journal = `stack:${key}:last-resume`;
      const previous = this.daemonStateStore.kvGetSync<InstalledStackResumeResult>(journal, { strict: true });
      if (previous?.stopOperationId === stop.id) throw new Error('Recovery was already attempted. Inspect its receipts and obtain a fresh signed stop before retrying.');
      let targetsRemembered = false;
      const result = await resumeDestinations(report, targets, plan => election.authorizeEffect(plan), progress => {
        if (!targetsRemembered && declaration.type !== 'local') {
          this.rememberStackTargets(project, stack, declaration, config);
          targetsRemembered = true;
        }
        this.daemonStateStore.kvUpdateSync<InstalledStackResumeResult>(journal, current => {
          if (current?.stopOperationId === stop.id && current.operationId !== operationId) throw new Error('A different controller already attempted this stop');
          return progress;
        });
      });
      this.stackStates.set(key, { project, stack, config: declaration, status: result.outcome === 'running' ? 'running' : 'error',
        startedAt: result.outcome === 'running' ? Date.now() : null, infraService: null });
      if (result.outcome === 'running') this.markPriorStopSuperseded(project, stack, stop.id);
      return result;
    } finally { this.coordinatingResume = false; }
  }

  private async stopDefinition(scope: NodeStackStopRequest, cached = false) {
    let allocation: { runtime: StackExecutionScope; fingerprint: string } | undefined;
    let unbound = false;
    // Only registrations owned by this project can claim one of its allocations.
    const registrations = this.registry.get(scope.project) ? this.registry.registrations(scope.project) : [];
    for (const registration of registrations) {
      const config = cached ? this.getLoadedConfig(registration.name) : await this.loadProjectConfig(registration.name);
      if (!config) throw new Error(`Configuration '${registration.name}' is unavailable for inspection; refresh its declarations`);
      for (const [name, stack] of Object.entries(this.resolveStacks(config, registration.name))) {
        if (stack.type !== 'local') continue;
        if (!stack.managedOrigin) { unbound = true; continue; }
        if (stack.managedOrigin.project !== scope.project || stack.managedOrigin.stack !== scope.stack) continue;
        if (allocation) throw new Error('Ambiguous node allocation ownership');
        if (!scope.applications) throw new Error('Node owns an application allocation outside the requested placement; reconcile the topology');
        const runtime = { project: registration.name, stack: name };
        allocation = { runtime, fingerprint: stackDefinitionFingerprint([runtime.project, name, stack, config.apps]) };
      }
    }
    if (!allocation && (scope.applications || unbound)) throw new Error(`Node allocation '${scope.project}/${scope.stack}' has no verified source-stack binding; bind its managedOrigin before remote stop`);
    return allocation ?? { runtime: null, fingerprint: stackDefinitionFingerprint([scope.project, scope.stack, false]) };
  }

  inspectNodeStackStop(scope: NodeStackStopRequest & { stoppedReleaseFor?: string }): Promise<NodeStackStopInventory> {
    return scope.stoppedReleaseFor === undefined ? this.nodeStackStop.inspect(scope)
      : this.nodeStackStop.inspectStoppedRelease(scope, scope.stoppedReleaseFor, (...args) => this.orchestrator.inspectInstalledStack(...args));
  }

  private managedPair(scope: StackExecutionScope) {
    const config = this.getLoadedConfig(scope.project);
    const stack = config && this.resolveStacks(config, scope.project)['deployed'];
    return stack && stack.type === 'local' && stack.infrastructureOwnership === 'controller' &&
      stack.managedOrigin?.project === scope.project && stack.managedOrigin.stack === scope.stack
      ? stack.installedHandoff : undefined;
  }

  private async openManagedHandoff(request: HandoffRequest, ticket?: HandoffTicket) {
    const { project, stack, definition } = request;
    const policy = structuredClone(this.managedPair(request));
    const config = this.getLoadedConfig(project);
    const registration = this.registry.get(project);
    if (!config || !policy || !registration) throw Error('Missing recipient installation review');
    const { managedReleaseHandoff } = await import('../project/managed-handoff.js');
    return managedReleaseHandoff(request, ticket, policy, {
      execution: this.orchestrator, store: this.daemonStateStore, config, cwd: process.cwd(),
      confirmInitial: async () => {
        const initial = await this.initialRouteHost({ project, stack }, ticket !== undefined);
        if (initial.binding.fingerprint !== definition || !isDeepStrictEqual(initial.policy, policy))
          throw Error('The initial gateway registration changed');
        await initial.host.confirm();
      },
      admit: async () => {
        this.assertHandoffIdle({ project, stack }, ticket !== undefined);
        const owner = await this.orchestrator.getExecutionOwnerRuntime?.();
        assertResidentApplicationRuntime(owner);
        if (stackDefinitionFingerprint(owner) !== policy.owner)
          throw Error('The resident execution owner differs from the installation review');
        const binding = await this.stopDefinition({ project, stack, applications: true }, true);
        if (binding.fingerprint !== definition || binding.runtime?.project !== project ||
            binding.runtime.stack !== 'deployed' || this.getLoadedConfig(project) !== config ||
            !isDeepStrictEqual(this.registry.get(project), registration) || !isDeepStrictEqual(this.managedPair(request), policy))
          throw Error('The installed application allocation changed during handoff');
      },
    });
  }

  private assertHandoffIdle(scope: StackExecutionScope, executing = false) {
    stackExecutionKey(scope);
    if (this.clusterStop) throw Error('A cluster handoff requires a recipient-fenced deployment adapter');
    if (this.ownershipFrozen || this.handingOff !== executing || this.coordinatingResume || this.installedResume?.busy ||
        this.reconcilingStacks || this.nodeStackStop.busy ||
        this.startsInFlight.size || this.stopsInFlight.size || this.rereading?.size)
      throw Error('A lifecycle operation is in progress on the handoff recipient');
    this.assertStackMutable(scope);
  }

  /** The existing gateway tree is addressed by its registered review. A peer
   * cannot select a file, grant, application port or OS process. */
  private async initialRouteHost(scope: StackExecutionScope, applying: boolean) {
    this.assertHandoffIdle(scope, applying);
    const policy = structuredClone(this.managedPair(scope));
    const config = this.getLoadedConfig(scope.project);
    const binding = await this.stopDefinition({ ...scope, applications: true }, true);
    if (!this.requiresManagedPair || !config || !policy?.initial?.listeners ||
        binding.runtime?.project !== scope.project || binding.runtime.stack !== 'deployed')
      throw Error('No verified initial gateway policy is installed');
    const { GatewayHandoff } = await import('../infrastructure/gateway-handoff.js');
    const gateway = new GatewayHandoff(GATEWAY_STATIC_ROOT, scope, policy);
    const { initial, slots } = policy;
    const { managedRollbackObserver, requireManagedRollbackCompatibility } = await import('./managed-rollback-compatibility.js');
    const observe = managedRollbackObserver(() => this.rollbackGrant?.({ ...scope }));
    const confirm = async () => {
      this.assertHandoffIdle(scope, applying);
      await this.orchestrator.refreshObservation?.();
      const current = await this.orchestrator.inspectStackExecution({ project: scope.project, stack: 'deployed' });
      if (this.getLoadedConfig(scope.project) !== config || !isDeepStrictEqual(policy, this.managedPair(scope)) ||
          !isDeepStrictEqual(initial.source, current) ||
          !isDeepStrictEqual(binding, await this.stopDefinition({ ...scope, applications: true }, true)))
        throw Error('Initial gateway registration changed');
      await requireManagedRollbackCompatibility(initial.rollback, {
        project: scope.project, stack: scope.stack, owner: policy.owner, nodeId: policy.nodeId,
        sourceManifest: slots.a.identity.manifestSha256, targetManifest: slots.b.identity.manifestSha256,
        operationId: initial.operationId, route: initial.route, source: initial.source,
        expiresAt: initial.expiresAt, execution: this.orchestrator, config, cwd: process.cwd(), slots, observe,
      });
    };
    return { policy, binding, host: { execution: this.orchestrator, gateway, confirm } };
  }

  async reviewNodeInitialRoute({ project, stack }: StackExecutionScope) {
    const scope = { project, stack };
    const { reviewInitialRoute } = await import('../project/initial-route.js');
    const { policy, host, binding } = await this.initialRouteHost(scope, false);
    const { id, inventory, digest, installations } = await reviewInitialRoute(scope, policy, host);
    return { protocol: 1 as const, ...scope, route: id, membership: inventory, installations, digest,
      definition: binding.fingerprint, source: policy.slots.a.identity, target: policy.slots.b.identity };
  }

  @RecoveryMutation()
  async adoptNodeInitialRoute({ project, stack, digest }: StackExecutionScope & { digest: string }) {
    const scope = { project, stack };
    this.assertHandoffIdle(scope);
    this.handingOff = true;
    try {
      const { adoptInitialRoute } = await import('../project/initial-route.js');
      const { policy, host } = await this.initialRouteHost(scope, true);
      return { protocol: 1 as const, ...scope, route: await adoptInitialRoute(scope, policy, host, digest) };
    } finally { this.handingOff = false; }
  }

  /** No permit, entry, path or executable can be supplied by a mesh peer. */
  async inspectNodeHandoff({ project, stack }: StackExecutionScope) {
    const scope = { project, stack };
    this.assertHandoffIdle(scope);
    const binding = await this.stopDefinition({ project, stack, applications: true }, true);
    if (binding.runtime?.project !== project || binding.runtime.stack !== 'deployed')
      throw Error('A registered managed allocation is required for installed handoff');
    const { GatewayHandoff } = await import('../infrastructure/gateway-handoff.js');
    const { inspectInstalledHandoff } = await import('../infrastructure/installed-handoff.js');
    const gateway = new GatewayHandoff(GATEWAY_STATIC_ROOT, scope);
    const policy = this.managedPair(scope);
    const inspectFirst = async () => {
      const { reviewInitialRoute } = await import('../project/initial-route.js');
      const current = await this.initialRouteHost(scope, false);
      const observed = await reviewInitialRoute(scope, current.policy, current.host);
      const selected = await gateway.selected();
      if (observed.id !== selected.id || !isDeepStrictEqual(observed.generation, selected.generation))
        throw Error('Initial gateway adoption must be confirmed before preparing listeners');
      return observed;
    };
    const host = { gateway, execution: this.orchestrator, store: this.daemonStateStore };
    const { id, generation, inventory, plan } = this.requiresManagedPair && policy?.initial?.listeners
      ? await inspectEnrolledSlot(scope, binding.fingerprint, policy, host, inspectFirst)
      : await inspectInstalledHandoff(scope, host);
    this.assertHandoffIdle(scope);
    if (!isDeepStrictEqual(binding, await this.stopDefinition({ project, stack, applications: true }, true)))
      throw Error('The installed allocation changed during inspection');
    if (!this.installedHandoff || (this.requiresManagedPair && !policy))
      throw Error('The recipient has no verified installed handoff pair');
    const destination = policy?.slots[generation.slot === 'a' ? 'b' : 'a'];
    const installations = destination?.apps.some(app => app.requestOnly)
      ? (await import('../project/managed-handoff.js')).managedInstallationDigest(destination) : undefined;
    return { protocol: 1 as const, ...scope, route: id, membership: inventory, definition: binding.fingerprint,
      ...(installations && { installations }),
      runtime: plan.stack, revision: plan.revision, manifestSha256: generation.manifestSha256, owner: generation.owner,
      inventory: generation.inventory };
  }

  /** Unlike a handoff ticket, this proof cannot select a route or retire a worker.
   * The machine owns the deadline, role, application set and both entry points. */
  @RecoveryMutation()
  async prepareNodeInitialListeners(input: HandoffRequest) {
    const request = structuredClone(input);
    const { project, stack } = request;
    const scope = { project, stack };
    this.assertHandoffIdle(scope);
    const config = this.getLoadedConfig(project);
    const policy = structuredClone(this.managedPair(scope));
    if (!this.requiresManagedPair || !config || !policy?.initial)
      throw Error('No verified initial listener installation is available');
    this.handingOff = true;
    try {
      const { GatewayHandoff } = await import('../infrastructure/gateway-handoff.js');
      const { prepareInitialGroup } = await import('../project/initial-listener-installation.js');
      const gateway = new GatewayHandoff(GATEWAY_STATIC_ROOT, scope, policy);
      const current = await gateway.selected();
      const { reviewInitialRoute } = await import('../project/initial-route.js');
      const initial = await this.initialRouteHost(scope, true);
      const reviewed = await reviewInitialRoute(scope, policy, initial.host);
      if (reviewed.id !== current.id || reviewed.inventory !== request.membership ||
          initial.binding.fingerprint !== request.definition)
        throw Error('The initial request does not identify the adopted gateway');
      const confirm = async () => {
        await initial.host.confirm();
        const binding = await this.stopDefinition({ ...scope, applications: true }, true);
        const observed = await this.orchestrator.inspectStackExecution({ project, stack: 'deployed' });
        if (binding.fingerprint !== request.definition || binding.runtime?.project !== project ||
            binding.runtime.stack !== 'deployed' || this.getLoadedConfig(project) !== config ||
            !isDeepStrictEqual(policy, this.managedPair(scope)) || !isDeepStrictEqual(observed, policy.initial?.source) ||
            current.id !== request.route || !isDeepStrictEqual(current, await gateway.selected()))
          throw Error('The initial listener allocation changed during preparation');
      };
      await confirm();
      const { receipt, target } = await prepareInitialGroup({ request, policy, generation: current.generation }, {
        execution: this.orchestrator, config, store: this.daemonStateStore, cwd: process.cwd(),
      }, confirm);
      await confirm();
      return { protocol: 1 as const, ...scope, operationId: policy.initial.operationId,
        digest: receipt.digest, route: current.id, generation: target, plan: receipt.plan };
    } finally { this.handingOff = false; }
  }

  async reviewNodeHandoff(request: HandoffRequest) {
    const { project, stack } = request;
    const current = await this.inspectNodeHandoff({ project, stack });
    if (!this.installedHandoff || request.route !== current.route || request.membership !== current.membership ||
        request.definition !== current.definition || request.source?.manifestSha256 !== current.manifestSha256 ||
        request.retention?.inventory !== current.inventory || request.retention.owner !== current.owner)
      throw Error('The retained deployment differs from the live receiver');
    const receiver = await this.installedHandoff(request);
    this.assertHandoffIdle({ project, stack });
    return receiver.review(request);
  }

  @RecoveryMutation()
  async executeNodeHandoff(execution: HandoffExecution) {
    const { project, stack } = execution.request;
    const scope = { project, stack };
    this.assertHandoffIdle(scope);
    if (!this.installedHandoff) throw Error('No native release pair is available for handoff');
    this.handingOff = true;
    try {
      const binding = await this.stopDefinition({ ...scope, applications: true }, true);
      if (binding.fingerprint !== execution.request.definition || binding.runtime?.project !== project ||
          binding.runtime.stack !== 'deployed') throw Error('Handoff allocation changed');
      const receiver = await this.installedHandoff(execution.request, execution.ticket);
      return recordInstalledSlot(this.daemonStateStore, execution, await receiver.execute(execution));
    } finally { this.handingOff = false; }
  }

  /** Machine-only observation of the same allocation and preserve authority that will govern startup. */
  async inspectNodeStartPolicy({ origin, runtime, checkManagedMembership }: NodeStartPolicyRequest): Promise<NodeStartPolicy> {
    stackExecutionKey(origin);
    stackExecutionKey(runtime);
    const { project, stack } = runtime;
    const inspect = async () => {
      const definition = await this.stopDefinition({ project: origin.project, stack: origin.stack, applications: true }, true);
      if (!isDeepStrictEqual(definition.runtime, runtime)) throw Errors.forbidden('The requested origin does not own this local application allocation');
      const config = this.getLoadedConfig(project);
      const allocation = config && this.resolveStack(config, project, stack);
      const registration = this.registry.get(project);
      if (!registration?.registeredAt || !config || !allocation || allocation.type !== 'local' ||
          !isDeepStrictEqual(allocation.managedOrigin, origin) || allocation.infrastructureOwnership !== 'controller' ||
          ownsStackInfrastructure(allocation) || definition.fingerprint !== stackDefinitionFingerprint([project, stack, allocation, config.apps]))
        throw Errors.forbidden('The requested origin does not own this local application allocation');
      return { registeredAt: registration.registeredAt, definition: definition.fingerprint, policy: this.infrastructurePolicy(project, stack, allocation) };
    };
    const before = await inspect();
    const receipt = { protocol: 1 as const, origin: { project: origin.project, stack: origin.stack }, runtime: { project, stack },
      ...(checkManagedMembership && this.orchestrator.getExecutionCapabilities?.()['stoppedStackReconciliation'] === 1 &&
        { managedMembership: 1 as const }) };
    if (!before.policy) return { ...receipt, mode: 'reconcile' };
    const saved = before.policy.review;
    if (!saved) return { ...receipt, mode: 'preserve', saved: null, current: null, refreshDeclarations: false };
    const review = await this.reviewStackStart(project, stack, { infrastructure: 'preserve' });
    if (!isDeepStrictEqual(before, await inspect()) || review.protocol !== 1 || review.project !== project ||
        review.stack !== stack || review.infrastructure !== 'preserve')
      throw Errors.conflict('The registered allocation or its start policy changed during inspection');
    const current = review.targets.length === 1 && review.targets[0]?.node === 'local' && review.targets[0].applicationOnly === true
      ? review.digest : null;
    return { ...receipt, mode: 'preserve', saved, current, refreshDeclarations: review.targets.some(target => Boolean(target.refreshDeclarations)) };
  }

  preparePlacementProvision(...args: Parameters<NodeStackStop['preparePlacementProvision']>): ReturnType<NodeStackStop['preparePlacementProvision']> {
    return this.nodeStackStop.preparePlacementProvision(...args);
  }

  @RecoveryMutation()
  async prepareNodeStackStop(scope: NodeStackStopRequest): Promise<NodeStackStopPlan> {
    if (this.resumingInstalled) throw new Error('An installed allocation is resuming');
    if (this.ownershipFrozen) throw new Error('Project ownership is frozen for backend transfer');
    if (this.startsInFlight.size || this.stopsInFlight.size) throw new Error('A stack lifecycle operation is active; retry when it finishes');
    return this.nodeStackStop.prepare(scope);
  }

  @RecoveryMutation()
  async executeNodeStackStop(scope: NodeStackStopExecution): Promise<NodeStackStopReceipt> {
    await this.requireNoColdBatch();
    if (this.resumingInstalled) throw new Error('An installed allocation is resuming');
    if (this.ownershipFrozen) throw new Error('Project ownership is frozen for backend transfer');
    const receipt = await this.nodeStackStop.execute(scope);
    if (receipt.applications) {
      const state = this.stackStates.get(stackExecutionKey(receipt.applications));
      if (state) { state.status = 'stopped'; state.startedAt = null; }
    }
    return receipt;
  }

  /**
   * Adopt the daemon's mesh connector.
   *
   * There must be ONE of these per master. It holds a live connection — and,
   * for a node whose daemon port is firewalled, an SSH tunnel — per node, so
   * a second instance means a second connection to every node and two
   * independent pulls of the same buffer, racing over which one acks an
   * entry the other has not ingested yet.
   *
   * The daemon builds it, because the daemon is what knows how to reach a
   * node: the SSH credentials live in the node registry's vault, not here.
   * Absent one, the lazy fallback below keeps the behaviour this class had
   * on its own, which is what the tests construct.
   */
  setSlaveConnector(connector: SlaveConnector): void {
    this.slaveConnector = connector;
  }

  /**
   * How to reach a host the node registry knows about.
   *
   * A stack says which host; the registry says how to reach it — the user,
   * the port, and the credential, which is in the daemon's vault because a
   * config file in a repository is not where those go. Wired by the daemon,
   * which is the side that has both.
   */
  setNodeCredentialResolver(resolve: (host: string, port: number, nodeId?: string) => Promise<SSHTarget | null>): void {
    this.resolveNodeCredentials = resolve;
  }

  private releaseRecipient?: (id: string) => import('../release/remote-source.js').ReleaseRecipient;

  setReleaseRecipientResolver(resolve: (id: string) => import('../release/remote-source.js').ReleaseRecipient): void {
    this.releaseRecipient = resolve;
  }

  private resolveNodeCredentials: ((host: string, port: number, nodeId?: string) => Promise<SSHTarget | null>) | null = null;

  /** A deploy target for a stack node, with the registry filling the gaps. */
  private async targetForStackNode(node: import('../config/types.js').IStackNode): Promise<DeployTarget> {
    const declared = stackNodeToDeployTarget(node);
    if (!this.resolveNodeCredentials) return declared;
    const registered = await this.resolveNodeCredentials(node.host, node.port ?? 9700, node.nodeId);
    return withNodeCredentials(declared, registered);
  }

  /**
   * Get or create the SlaveConnector.
   *
   * Created lazily here only when the daemon has not handed one over —
   * historically this was the sole owner, and it created one when the first
   * remote or cluster stack started. That is also why a node with no stack
   * on it was never connected to at all: nothing else ever asked.
   */
  private getSlaveConnector(): SlaveConnector {
    if (!this.slaveConnector) {
      this.slaveConnector = new SlaveConnector(this.logger, this.syncService ?? null);
    }
    return this.slaveConnector;
  }

  // ===========================================================================
  // Projects
  // ===========================================================================

  /**
   * Auto-detect project from CWD using the internal registry.
   * Keeps in-memory state consistent (unlike creating a separate ProjectRegistry).
   */
  autoDetectProject(cwd?: string): IProjectInfo | null {
    const detected = this.registry.autoDetect(cwd);
    return detected ? this.toProjectInfo(detected) : null;
  }

  /**
   * What each app on each node is doing, for a console that polls.
   *
   * A stack deployment publishes progress as it goes — transferring,
   * installing, the message naming the step that failed — and the console
   * polls. Without somewhere for an event to wait, those two never met: a
   * deployment that takes a quarter of an hour showed one row reading
   * `deploying` from the first second to the last, and every event that said
   * WHERE it was reached a handler that re-emitted it to nobody.
   */
  getDeployProgress(scope?: { project: string; stack?: string }): DeployProgressRecord[] {
    const records = this.deployer.getProgress();
    if (!scope) return records;
    const configurations = this.registry.registrations(scope.project).map(configurationInfo);
    return readDeploymentProgress(records, { name: scope.project, configurations }, scope.stack).transfers;
  }

  listWorkspaceNames(): string[] {
    return this.registry.list().filter(project => !isControlPlaneWorkspace(project.path)).map(project => project.name);
  }

  async getReleaseStartupLogs(request: Parameters<import('../shared/dto/services.js').IProjectRpcService['getReleaseStartupLogs']>[0]) {
    const placement = this.placement(request.project, request.stack);
    const selected = placement?.selected, proof = placement?.confirmation;
    if (!selected || !proof?.startAfter || selected.release !== request.id || selected.nodeId !== request.nodeId ||
        selected.manifestSha256 !== request.manifestSha256 || proof.id !== selected.release ||
        proof.nodeId !== selected.nodeId || proof.manifestSha256 !== selected.manifestSha256)
      throw Error('Select the confirmed release and enrolled recipient to read startup logs');
    const target = this.placementRecipient(selected.nodeId, selected);
    const read = this.getSlaveConnector().pinnedService(selected.host, selected.port, selected.nodeId, target.managementIdentity, 'OmnitronLogs');
    const page = await read('readLocalLaunchLogs', { handles: proof.apps.map(app => app.handle),
      from: proof.startAfter, to: proof.confirmedAt, before: request.before });
    if (!isDeepStrictEqual(this.placement(request.project, request.stack)?.selected, selected) ||
        !isDeepStrictEqual(this.placementRecipient(selected.nodeId, selected), target))
      throw Error('The selected release or its enrolled recipient changed during the log read');
    return page as import('../shared/dto/logs.js').LaunchLogPage;
  }

  async getReleaseLaunchAttempts(request: import('../shared/dto/project.js').ReleaseLaunchAttempts) {
    const scope = { project: request.project, stack: request.stack };
    const selected = this.placement(scope.project, scope.stack)?.selected;
    if (!(selected && selected.release === request.id && selected.manifestSha256 === request.manifestSha256 && selected.nodeId === request.nodeId) &&
        !(await this.listRemoteReleasePreparations(scope)).some(attempt => attempt.release === request.id &&
          attempt.manifestSha256 === request.manifestSha256 && attempt.nodeId === request.nodeId))
      throw Error('The release and recipient have no matching selection or preparation for this stack');
    if (!this.audit?.available) throw Error('The deployment request journal is unavailable');
    const rows = await this.audit.list({ limit: 41, beforeId: request.beforeId, launch: {
      resource: scope.project + '/' + scope.stack, release: request.id, manifestSha256: request.manifestSha256, nodeId: request.nodeId,
    } });
    const page = rows.slice(0, 40);
    return { attempts: page.map(row => ({
      id: row.id, at: row.createdAt, outcome: String(row.details?.['outcome'] ?? (row.action === 'stack.start.failed' ? 'failed' : 'recorded')),
      ...(typeof row.details?.['error'] === 'string' && { message: row.details['error'] }),
      manifestVerified: row.details?.['releaseManifestSha256'] === request.manifestSha256,
    })), next: rows.length > page.length ? page[page.length - 1]!.id : null };
  }

  listProjects(): Promise<IProjectInfo[]> {
    return this.readProjectCatalog(this.listWorkspaceNames());
  }

  private async readProjectCatalog(names: string[]): Promise<IProjectInfo[]> {
    const revision = this.registry.catalogRevision();
    const projects: IProjectInfo[] = [];
    let loadedConfiguration = false;
    for (const name of names) {
      const records = this.registry.registrations(name);
      const infos: IProjectInfo[] = [];
      for (const record of records) {
        let config = this.getLoadedConfig(record.name);
        if (!config) {
          // Each cold declaration may start a reader process. Concurrent
          // catalogue requests share each sequential load through ensureConfig.
          loadedConfiguration = true;
          try {
            config = await this.ensureConfig(record.name);
          } catch (cause) {
            throw new Error(`Cannot load configuration '${record.configuration?.name ?? 'default'}' for project '${name}'`, { cause });
          }
        }
        infos.push(this.toProjectInfo(record, config));
      }
      projects.push({
        ...infos.find(info => info.name === name)!,
        enabledStacks: records.flatMap(record => (record.enabledStacks ?? []).map(stack => publicStackName(record, stack))),
        runningStacks: infos.reduce((count, info) => count + info.runningStacks, 0),
        totalStacks: infos.reduce((count, info) => count + info.totalStacks, 0),
        configurations: records.map(configurationInfo),
        catalogRevision: revision,
        reviewedProjectChanges: true,
      });
    }
    if (loadedConfiguration && revision !== this.registry.catalogRevision()) {
      throw new Error('Project catalogue changed while loading configurations. Retry the read.');
    }
    return projects;
  }

  /** Read local stack declarations once per workspace-aware daemon inventory, without contacting workers. */
  localApplicationScopes(owner?: string): Map<string, RuntimeStackScope> {
    const scopes = new Map<string, RuntimeStackScope>();
    const owners = new Map<string, string>();
    const records = owner ? this.registry.registrations(owner) : this.registry.listRegistrations();
    for (const record of records) {
      const config = this.getLoadedConfig(record.name);
      if (!config || isControlPlaneWorkspace(record.path)) continue;
      const project = record.configuration?.project ?? record.name;
      const registration = { name: project, configurations: [configurationInfo(record)] };
      for (const [runtimeStack, definition] of Object.entries(this.resolveStacks(config, record.name))) {
        const stack = publicDeploymentStack(registration, record.name, runtimeStack);
        if (!stack) continue;
        const key = project + '/' + stack;
        const runtime = record.name + '/' + runtimeStack;
        const previous = owners.get(key);
        if (previous) { scopes.delete(previous); continue; }
        owners.set(key, runtime);
        if (definition.type === 'local') scopes.set(runtime, { project, stack });
      }
    }
    return scopes;
  }

  /** Source inventory for execution, backup and recovery; not the public project catalogue. */
  listProjectRegistrations(): IProjectInfo[] {
    return this.registry.listRegistrations().filter(project => !isControlPlaneWorkspace(project.path)).map(project => this.toProjectInfo(project));
  }

  projectConfigurations(project: string): ISeedProject[] {
    return this.registry.registrations(project);
  }

  /** A registered stack's placement from loaded configuration, without polling every application. */
  configuredStackType({ project, stack }: RuntimeStackScope): IStackConfig['type'] | null {
    const config = this.getLoadedConfig(project);
    return config ? this.resolveStack(config, project, stack)?.type ?? null : null;
  }

  async resolveProjectStack<T extends RuntimeStackScope>(scope: T, options: { readOnly?: boolean } = {}): Promise<T> {
    const resolved = this.registry.resolveStack(scope);
    if (resolved.project !== scope.project) {
      const config = options.readOnly ? this.getLoadedConfig(scope.project) : await this.ensureConfig(scope.project);
      if (!config) throw new Error('Project configuration is not loaded; reload it before resolving imported stack diagnostics');
      if (Object.hasOwn(this.resolveStacks(config, scope.project), scope.stack))
        throw new Error(`Ambiguous stack '${scope.stack}': both default and imported configurations declare it`);
    }
    return { ...scope, ...resolved };
  }

  publicStackInfo(project: string, source: ISeedProject, info: IStackInfo): IStackInfo {
    return {
      ...publicStack(info),
      name: project === source.name ? info.name : publicStackName(source, info.name),
      runtimeScope: { project: source.name, stack: info.name },
    };
  }

  @RecoveryMutation()
  async importProjectConfiguration(input: ConfigurationImport): Promise<IProjectInfo> {
    this.migrations.assertIdle();
    validateConfigurationNames(input?.name, input?.stacks);
    if (typeof input.project !== 'string' || typeof input.path !== 'string' || typeof input.expectedRevision !== 'string')
      throw new Error('Project, configuration path and catalogue revision are required');
    const candidate = this.registry.prepareConfiguration(input);
    const { loadEcosystemConfig } = await import('../config/loader.js');
    const source = await loadEcosystemConfig(candidate.path);
    const sourceStacks = this.resolveStacks(source, candidate);
    const declared = Object.keys(sourceStacks);
    if (declared.length !== Object.keys(input.stacks).length || declared.some(name => !Object.hasOwn(input.stacks, name)))
      throw new Error('Map every configured source stack explicitly; none may disappear during import');
    const owner = await this.ensureConfig(input.project);
    const occupied = new Set(Object.keys(this.resolveStacks(owner, input.project)));
    for (const name of Object.values(input.stacks))
      if (occupied.has(name)) throw new Error(`Stack '${name}' already exists in the project default configuration`);
    const existing = this.registry.get(candidate.name);
    if (existing) {
      for (const name of existing.enabledStacks ?? [])
        if (!input.stacks[name]) throw new Error(`Auto-start source stack '${name}' is missing from the mapping`);
      for (const name of this.getRunningStacks(existing.name, true))
        if (!input.stacks[name]) throw new Error(`Running source stack '${name}' is missing from the mapping`);
      for (const name of Object.keys(this.loadUserStacks(existing.name)))
        if (!input.stacks[name]) throw new Error(`User-defined source stack '${name}' is missing from the mapping`);
    }
    const record = this.registry.importConfiguration(input);
    this.configRegistry.set(record.name, { config: source, loadedAt: Date.now() });
    await this.audit?.record({ action: 'project.configuration.import', resourceType: 'project', resourceId: input.project,
      details: { configuration: input.name, runtimeProject: record.name, stacks: input.stacks } });
    this.emit('project:updated', input.project, {});
    return this.getProject(input.project);
  }

  @RecoveryMutation()
  async detachProjectConfiguration(data: { project: string; name: string; expectedRevision: string }): Promise<void> {
    this.migrations.assertIdle();
    this.registry.detachConfiguration(data.project, data.name, data.expectedRevision);
    await this.audit?.record({ action: 'project.configuration.detach', resourceType: 'project', resourceId: data.project,
      details: { configuration: data.name } });
    this.emit('project:updated', data.project, {});
  }

  async getProject(name: string): Promise<IProjectInfo> {
    const record = this.registry.get(name);
    const owner = record?.configuration ? this.registry.get(record.configuration.project) : record;
    if (!owner || isControlPlaneWorkspace(owner.path)) throw new Error(`Project '${name}' not found`);
    const [project] = await this.readProjectCatalog([owner.name]);
    return project!;
  }

  /** Resolve one user workspace without materializing every stack and its runtime inventory. */
  getWorkspaceDirectory(name: string): string {
    const project = this.registry.get(name);
    if (!project || (project.configuration && project.configuration.project !== name) || isControlPlaneWorkspace(project.path))
      throw Error('Select a registered workspace');
    return project.path;
  }

  reviewProjectCreation(name: string, needs: ProjectStarterNeeds) {
    if (this.registry.get(name)) throw Error('Project name is already registered');
    return reviewProjectCreation(name, needs);
  }

  @RecoveryMutation()
  async createProject(name: string, needs: ProjectStarterNeeds, digest: string): Promise<IProjectInfo> {
    this.migrations.assertIdle();
    if (this.registry.get(name)) throw Error('Project name is already registered');
    const created = createProjectDirectory(name, needs, digest);
    try {
      this.registerProject(name, created.path);
    } catch (error) {
      // A listener or the final registry read can fail after the durable insert.
      if (this.registry.get(name)?.path !== created.path) created.rollback();
      throw error;
    }
    try {
      return await this.getProject(name);
    } catch (cause) {
      throw Error(`Project '${name}' was registered at ${created.path}, but its configuration could not be loaded`, { cause });
    }
  }

  @RecoveryMutation()
  async addProject(name: string, projectPath: string): Promise<IProjectInfo & { reread?: { redefined: number } }> {
    this.migrations.assertIdle();
    // Already registered AT THIS PATH: read it again rather than refuse.
    //
    // A deployment registers a node's project after writing its config, on
    // every deployment. The node answered «Project 'sample' already registered»
    // to every one after the first (four in two days, measured), the
    // deployer's SSH step failed on the exit code, and the node never read
    // the config it had just been given — a redeployment that changed an
    // app's environment restarted the app on the old one (payments on
    // sample/test, pointed at the chain's previous address, 2026-09-23). A
    // different path under the same name is still refused: that is another
    // project, not the same one again.
    const existing = this.registry.get(name);
    if (existing && samePath(existing.path, projectPath)) {
      const redefined = await this.rereadProject(name);
      return { ...this.toProjectInfo(existing), reread: { redefined } };
    }
    return this.registerProject(name, projectPath);
  }

  private registerProject(name: string, projectPath: string): IProjectInfo {
    const project = this.registry.add(name, projectPath);
    this.logger.info({ project: name, path: projectPath }, 'Project registered');
    this.emit('project:added', name, projectPath);
    return this.toProjectInfo(project);
  }

  /**
   * Read a registered project's config again, and give every app its running
   * local stacks supervise the definition that config now describes.
   *
   * The processes are not restarted here: each takes its new definition on
   * its next start (`AppHandle.redefine`) — which a deployment asks for per
   * app, only where something changed (`decideRedeploy`). Returns how many
   * running apps were redefined.
   */
  @RecoveryMutation()
  async rereadProject(name: string): Promise<number> {
    this.migrations.assertIdle();
    if (this.ownershipFrozen || this.rereading?.has(name) || [...this.startsInFlight.keys()].some(key => key.startsWith(name + '/')))
      throw new Error('Project launch definitions are changing; retry after the current operation');
    (this.rereading ??= new Set()).add(name);
    try { return await this.rereadProjectOnce(name); }
    finally { this.rereading.delete(name); }
  }

  private async rereadProjectOnce(name: string): Promise<number> {
    this.configRegistry.delete(name);
    const config = await this.loadProjectConfig(name);
    const stacks = this.resolveStacks(config, name);

    let redefined = 0;
    for (const [key, state] of this.stackStates) {
      if (!key.startsWith(`${name}/`) || state.status === 'stopped' || (state.status === 'error' && state.startedAt === null)) continue;
      const stackConfig = stacks[state.stack];
      // A remote stack's apps run on its nodes; they are redefined there.
      if (!stackConfig || stackConfig.type !== 'local') continue;
      const { entries } = await this.inspectLaunch(name, state.stack, stackConfig, config);
      if (entries.some(entry => entry.releaseRoot) && !stackConfig.managedOrigin)
        await this.checkLocalOwner(name, state.stack, entries, false);
      const definitions = await this.loadAppDefinitions(name, stackConfig, config, entries);
      const stackEnv = await this.stackEnvFor(name, state.stack, stackConfig, entries.map((e) => e.name));
      const build = this.stackEntryBuilder(name, state.stack, stackConfig, config, definitions, stackEnv);
      for (const entry of entries) {
        const built = build(entry);
        if (await this.orchestrator.redefineApp(built.name, built)) redefined += 1;
      }
    }

    this.logger.info(
      { project: name, redefined },
      'Project read again — running apps take the new definition on their next start',
    );
    this.emit('project:updated', name, {});
    return redefined;
  }

  /** Refresh only local container monitoring from the current validated project config. */
  @RecoveryMutation()
  async refreshInfrastructureOwnership(projectName: string, stackName: string): Promise<{ released: string[]; adopted: string[] }> {
    return this.withInfrastructureOwnership(() => this.refreshInfrastructureOwnershipOnce(projectName, stackName));
  }

  private async withInfrastructureOwnership<T>(work: () => Promise<T>, fromReconciler = false): Promise<T> {
    this.migrations.assertIdle();
    if (this.ownershipFrozen || this.resumingInstalled || this.rereading?.size || this.incomingReleases?.size || this.remoteDeployments?.size ||
        this.startsInFlight.size || this.stopsInFlight.size || this.nodeStackStop.busy || (this.reconcilingStacks && !fromReconciler))
      throw new Error('Project lifecycle ownership is changing; retry the infrastructure refresh after it settles');
    this.ownershipFrozen = true;
    try { return await work(); }
    finally { this.ownershipFrozen = false; }
  }

  private async refreshInfrastructureOwnershipOnce(projectName: string, stackName: string): Promise<{ released: string[]; adopted: string[] }> {
    await this.requireNoColdBatch();
    const project = this.registry.get(projectName);
    if (!project) throw new Error(`Project '${projectName}' not found`);
    const config = await this.loadRegisteredProjectConfig(projectName, 'ownership-refresh');
    const stack = this.resolveStack(config, projectName, stackName);
    if (!stack || stack.type !== 'local') throw new Error('Ownership refresh requires a declared local stack');
    if (!ownsStackInfrastructure(stack)) {
      const released = await this.infraManager.refreshOwnership(projectName, stackName, stack, {}, undefined, project.path);
      const state = this.stackStates.get(`${projectName}/${stackName}`);
      if (state) { state.config = stack; state.infraService = null; }
      return released;
    }
    const { entries } = await this.inspectLaunch(projectName, stackName, stack, config);
    const definitions = await this.loadAppDefinitions(projectName, stack, config, entries);
    // The same requirements merge used at stack start. A failed fresh scan must
    // refuse a handoff rather than silently releasing auto-detected services.
    const auto = buildInfraFromRequirements(requirementsFromDefinitions(definitions));
    const effective = mergeInferredInfrastructure(auto, mergeInfrastructure(config, stack));
    return this.infraManager.refreshOwnership(projectName, stackName, stack, effective as InfrastructureConfig, definitions, project.path);
  }

  @RecoveryMutation()
  updateProject(name: string, data: { path?: string; expectedRevision?: string }): IProjectInfo {
    this.migrations.assertIdle();
    const project = this.registry.get(name);
    if (!project) throw new Error(`Project '${name}' not found`);

    if (data.path) {
      const nextPath = path.resolve(data.path);
      if (nextPath !== path.resolve(project.path)) {
        const running = this.getRunningStacks(name, true);
        if (running.length > 0) {
          throw new Error(`Project '${name}' has running stacks: ${running.join(', ')}. Stop them before changing its path.`);
        }
      }
      // Validate and persist first. A rejected path must not invalidate a live config.
      const updated = this.registry.updatePath(name, nextPath, data.expectedRevision);
      this.configRegistry.delete(name);
      this.logger.info({ project: name, path: nextPath }, 'Project path updated');
      this.emit('project:updated', name, { path: data.path });
      return this.toProjectInfo(updated);
    }

    return this.toProjectInfo(project);
  }

  @RecoveryMutation()
  removeProject(name: string, expectedRevision?: string): void {
    this.migrations.assertIdle();
    // Stop all running stacks for this project first
    const runningStacks = this.getRunningStacks(name, true);
    if (runningStacks.length > 0) {
      throw new Error(
        `Project '${name}' has running stacks: ${runningStacks.join(', ')}. Stop them first.`
      );
    }

    this.registry.remove(name, expectedRevision);
    this.configRegistry.delete(name);
    this.logger.info({ project: name }, 'Project removed');
    this.emit('project:removed', name);
  }

  async scanRequirements(projectName: string): Promise<IProjectRequirements> {
    const project = this.registry.get(projectName);
    if (!project) throw new Error(`Project '${projectName}' not found`);

    const { scanRequirements } = await import('../project/requirements-scanner.js');
    const config = await this.loadProjectConfig(projectName);
    const rawReqs = await scanRequirements(config.apps, project.path);

    // Map to DTO
    const apps: IProjectRequirements['apps'] = {};
    for (const [appName, reqs] of rawReqs.byApp) {
      apps[appName] = {
        postgres: !!reqs.database,
        redis: !!reqs.redis,
        s3: !!reqs.s3,
        discovery: !!reqs.services?.discovery,
        notifications: !!reqs.services?.notifications,
        custom: [],
      };
    }

    return {
      apps,
      needsPostgres: Object.values(apps).some((a) => a.postgres),
      needsRedis: Object.values(apps).some((a) => a.redis),
      needsS3: Object.values(apps).some((a) => a.s3),
    };
  }

  // ===========================================================================
  // User Stacks — persisted in omnitron.stacks.json in project root
  // ===========================================================================

  @RecoveryMutation()
  async createStack(project: string, input: {
    name: string;
    type: 'local' | 'remote' | 'cluster';
    apps: string[] | 'all';
    nodeIds?: string[];
  }): Promise<IStackInfo> {
    // Validate stack name
    this.migrations.assertIdle();
    if (!/^[a-z][a-z0-9-]*$/.test(input.name)) {
      throw new Error('Stack name must start with a letter and contain only lowercase alphanumeric characters and hyphens');
    }

    // Validate type
    const validTypes = ['local', 'remote', 'cluster'] as const;
    if (!validTypes.includes(input.type)) {
      throw new Error(`Invalid stack type '${input.type}'. Must be one of: ${validTypes.join(', ')}`);
    }

    // Validate nodeIds for remote/cluster
    if (input.type === 'remote') {
      if (!input.nodeIds || input.nodeIds.length !== 1) {
        throw new Error("Remote stacks require exactly 1 nodeId");
      }
    } else if (input.type === 'cluster') {
      if (!input.nodeIds || input.nodeIds.length < 2) {
        throw new Error("Cluster stacks require at least 2 nodeIds");
      }
    }

    // Check for duplicates in both config stacks and user stacks
    const config = await this.loadProjectConfig(project);
    const allStacks = this.resolveStacks(config, project);

    if (allStacks[input.name] || this.registry.registrations(project).some(source =>
      Object.values(source.configuration?.stacks ?? {}).includes(input.name))) {
      throw new Error(`Stack '${input.name}' already exists`);
    }

    // Build stack config
    const stackConfig: IStackConfig = {
      type: input.type,
      apps: input.apps,
      ...(input.nodeIds && input.type !== 'local' && {
        nodes: input.nodeIds.map((id) => {
          const node = this.daemonStateStore.selectNodesSync().find(candidate => candidate.id === id);
          if (!node) throw new Error(`Fleet node '${id}' not found; register it before creating a stack`);
          return { nodeId: node.id, host: node.host, port: node.port, label: node.name, role: 'app' as const };
        }),
      }),
    };

    // For local stacks, auto-generate optimal infrastructure from app requirements
    if (input.type === 'local') {
      const proj = this.registry.get(project);
      this.logger.info({ project, projFound: !!proj, projPath: proj?.path }, 'Generating infrastructure for local stack');
      if (proj) {
        try {
          const infrastructure = await this.generateDefaultInfrastructure(config, proj.path, input.apps);
          // Only set if apps actually need infrastructure
          if (infrastructure.postgres || infrastructure.redis || infrastructure.minio) {
            stackConfig.infrastructure = infrastructure;
            this.logger.info(
              {
                project,
                stack: input.name,
                postgres: !!infrastructure.postgres,
                redis: !!infrastructure.redis,
                minio: !!infrastructure.minio,
              },
              'Auto-generated infrastructure config from app requirements'
            );
          }
        } catch (err) {
          this.logger.warn(
            { project, stack: input.name, error: (err as Error).message },
            'Failed to auto-generate infrastructure config — stack created without infrastructure'
          );
        }
      }
    }

    // Persist to user stacks file
    this.saveUserStack(project, input.name, stackConfig);

    // For local stacks with infrastructure, verify Docker availability
    if (input.type === 'local' && stackConfig.infrastructure) {
      try {
        const { isDockerAvailable, ensureImage } = await import('../infrastructure/container-runtime.js');
        const dockerReady = await isDockerAvailable();
        if (dockerReady) {
          const services = expandServiceDeclarations(stackConfig.infrastructure, createDefaultRegistry());
          const images = new Set<string>();
          for (const name of ['postgres', 'redis', 'minio'] as const) {
            const image = services[name]?.docker?.image;
            if (image) images.add(image);
          }
          for (const img of images) {
            ensureImage(img).catch((err: Error) =>
              this.logger.warn({ image: img, error: err.message }, 'Failed to prepare image')
            );
          }
          this.logger.info({ project, stack: input.name, images: [...images] }, 'Docker available — preparing images');
        } else {
          this.logger.warn({ project, stack: input.name }, 'Docker not available — containers will be created when Docker is running');
        }
      } catch {
        // Non-critical — Docker check is best-effort
      }
    }

    this.logger.info({ project, stack: input.name, type: input.type }, 'Stack created');
    this.emit('stack:created', project, input.name, input.type);

    return this.toStackInfo(project, input.name, stackConfig);
  }

  @RecoveryMutation()
  async deleteStack(project: string, stackName: string): Promise<void> {
    this.migrations.assertIdle();
    await this.requireNoColdBatch();
    // Cannot delete config-defined stacks
    const config = await this.loadProjectConfig(project);
    const configStacks = config.stacks ?? {};
    if (configStacks[stackName]) {
      throw new Error(`Stack '${stackName}' is defined in omnitron.config.ts and cannot be deleted via API`);
    }

    // Must exist in user stacks
    const userStacks = this.loadUserStacks(project);
    if (!userStacks[stackName]) {
      throw new Error(`Stack '${stackName}' not found`);
    }

    // Cannot delete running stacks
    const stateKey = `${project}/${stackName}`;
    const state = this.stackStates.get(stateKey);
    if (state && state.status !== 'stopped') {
      throw new Error(`Stack '${stackName}' is currently ${state.status}. Stop it first.`);
    }

    if (userStacks[stackName]!.type === 'local') {
      const selection = this.localSelection(project, stackName).read();
      if (selection.release) throw new Error('Clear the selected release before deleting this stack');
    }
    this.deleteUserStack(project, stackName);
    this.stackStates.delete(stateKey);

    this.logger.info({ project, stack: stackName }, 'Stack deleted');
    this.emit('stack:deleted', project, stackName);
  }

  private getUserStacksPath(project: string): string {
    const proj = this.registry.get(project);
    if (!proj) throw new Error(`Project '${project}' not found`);
    return path.join(proj.path, 'omnitron.stacks.json');
  }

  private loadUserStacks(project: string, filePath = this.getUserStacksPath(project)): Record<string, IStackConfig> {
    return readProjectStacks(filePath, project);
  }

  private saveUserStack(project: string, name: string, config: IStackConfig): void {
    const filePath = this.getUserStacksPath(project);
    const stacks = this.loadUserStacks(project);
    stacks[name] = config;
    fs.writeFileSync(filePath, JSON.stringify(stacks, null, 2), 'utf-8');
  }

  private deleteUserStack(project: string, name: string): void {
    const filePath = this.getUserStacksPath(project);
    const stacks = this.loadUserStacks(project);
    delete stacks[name];
    fs.writeFileSync(filePath, JSON.stringify(stacks, null, 2), 'utf-8');
  }

  // ===========================================================================
  // Stacks
  // ===========================================================================

  /** Remote deployments across projects; local process/container inventory has its own authoritative source. */
  async getTopologyInventory(): Promise<import('../shared/dto/topology.js').TopologyInventory> {
    const result: import('../shared/dto/topology.js').TopologyInventory = {
      generatedAt: new Date().toISOString(), deployments: [], errors: [],
    };
    for (const project of this.listProjectRegistrations()) {
      const source = this.registry.get(project.name)!;
      const owner = source.configuration?.project ?? project.name;
      try {
        await this.ensureConfig(project.name);
        const stacks = this.listStacks(project.name).filter(stack => stack.type !== 'local');
        for (let offset = 0; offset < stacks.length; offset += 4) {
          const observations = await Promise.allSettled(
            stacks.slice(offset, offset + 4).map(stack => this.withRemoteAppStatuses(project.name, stack)),
          );
          observations.forEach((observation, index) => {
            if (observation.status === 'fulfilled') {
              result.deployments.push({ project: owner, stack: this.publicStackInfo(owner, source, observation.value) });
            } else {
              result.errors.push({
                project: owner, stack: publicStackName(source, stacks[offset + index]!.name), reason: 'Node inventory could not be read',
              });
            }
          });
        }
      } catch {
        result.errors.push({ project: owner, reason: `Configuration '${source.configuration?.name ?? 'default'}' could not be read` });
      }
    }
    return result;
  }

  async getTopologyWorkspace(scope: TopologyScope): Promise<TopologyWorkspace> {
    return this.topologyControl.workspace(scope);
  }

  @RecoveryMutation()
  async saveTopologyDraft(data: TopologyScope & { baseRevision: string; expectedDraft: number | null; spec: TopologySpec }) {
    return this.topologyControl.saveDraft(data);
  }

  @RecoveryMutation()
  async planTopology(data: TopologyScope & { draftRevision: number }): Promise<TopologyPlan> {
    return this.topologyControl.plan(data);
  }

  @RecoveryMutation()
  async applyTopologyPlan(data: TopologyScope & { plan: string }): Promise<TopologyPlan> {
    this.migrations.assertIdle();
    const result = await this.topologyControl.apply(data, currentActor());
    if (result.changed) {
      // The local FULL commit already contains intent and its receipt; this is a searchable audit copy.
      await this.audit?.record({
        action: 'topology.apply', resourceType: 'stack', resourceId: `${data.project}/${data.stack}`,
        details: {
          plan: result.plan.id, revision: result.plan.baseRevision,
          effect: result.plan.effect, changes: result.plan.changes,
        },
      });
      this.emit('project:updated', data.project, {});
    }
    return result.plan;
  }

  /** Reads persisted launch evidence and static JSON only; never imports application code. */
  private readAppDeclaration(project: string, stack: string, app: string, bootstrap: string) {
    const state = this.bootstrapMetadata?.readState(bootstrap);
    const saved = state?.metadata;
    const launched = this.orchestrator?.getHandle(ProjectService.handleKey(project, stack, app))?.bootstrapMetadata;
    const observed = launched?.bootstrap === bootstrap ? launched : null;
    const record = observed && (!saved || observed.capturedAt > saved.capturedAt) ? observed : saved;
    const metadata = record?.definition ?? getCachedBootstrapDefinition(bootstrap) ?? this.bootstrapTopology.get(bootstrap);
    const declared = readDeclaredConfig(bootstrap);
    return { state, record, metadata, declared, observed };
  }

  /** Inspect prerequisites without provisioning, migration, application start or bootstrap imports. */
  private readonly diagnosesInFlight = new Map<string, Promise<StackDiagnosis>>();

  async diagnoseStack(projectName: string, stackName: string): Promise<StackDiagnosis> {
    const key = JSON.stringify([projectName, stackName]);
    const pending = this.diagnosesInFlight.get(key);
    if (pending) return pending;
    const request = this.inspectStackReadiness(projectName, stackName);
    this.diagnosesInFlight.set(key, request);
    try { return await request; } finally { this.diagnosesInFlight.delete(key); }
  }

  private async inspectStackReadiness(projectName: string, stackName: string): Promise<StackDiagnosis> {
    const started = Date.now();
    const checks: StackDiagnosisCheck[] = [];
    const deferred = ['Application startup and application health', 'Database authentication, schema and migrations', 'Registry downloads and available storage capacity', 'Configuration changes made after this observation'];
    const done = (): StackDiagnosis => ({ project: projectName, stack: stackName, checkedAt: new Date().toISOString(), durationMs: Date.now() - started, status: diagnosisStatus(checks), checks, deferred });
    const add = (code: string, resource: string, state: StackDiagnosisCheck['state'], message: string, action?: string) => checks.push({ code, resource, state, message, ...(action && { action }) });
    const project = this.registry.get(projectName);
    if (!project) throw new Error('Project is not registered');
    const loaded = this.configRegistry.get(projectName);
    if (!loaded) {
      add('configuration.unloaded', 'Project configuration', 'unknown', 'Project configuration has not been loaded.', 'Reload the trusted project configuration, then retry.');
      return done();
    }
    const config = loaded.config;
    const stack = this.resolveStack(config, projectName, stackName);
    if (!stack) throw new Error('Stack is not declared');
    const placement = this.placement(projectName, stackName);
    if (placement?.selected && placement.from.nodeId === placement.selected.nodeId) {
      try {
        await this.checkReceiverStart({ project: projectName, stack: stackName }, placement);
        add('receiver.start-policy', 'Selected application allocation', 'pass', 'The enrolled receiver confirmed its start policy.');
      } catch (error) {
        const reported = (error as { details?: { reason?: keyof typeof stackStartRefusals } }).details?.reason;
        const reason = reported && Object.hasOwn(stackStartRefusals, reported) ? reported : 'receiver-admission-unknown';
        add('receiver.start-policy', 'Selected application allocation', reason === 'receiver-admission-unknown' ? 'unknown' : 'blocked',
          stackStartRefusals[reason],
          'Inspect the latest stop and registration in the stack workspace.');
      }
    }
    try {
      this.assertStartAuthority({ project: projectName, stack: stackName }, stack);
    } catch (err) {
      add('start.authority', 'Start authority', 'blocked', (err as Error).message, 'Inspect the allocation owner and its stop operation before planning a start.');
    }
    add('configuration.loaded', 'Project configuration', 'pass', `Using daemon configuration loaded at ${new Date(loaded.loadedAt).toISOString()}.`, 'Reload project configuration after editing it.');
    // This is observed history, not a fresh execution of user code. Reuse the
    // status reader so a recovered app or an intentionally stopped stack does
    // not keep an obsolete launch failure in its readiness report.
    if (stack.type === 'local' && this.stackStates.get(`${projectName}/${stackName}`)?.appStartErrors) {
      const previous = this.toStackInfo(projectName, stackName, stack);
      for (const issue of previous.notUp ?? []) add('application.previous-start', 'Previous start', 'unknown',
        `${previous.startedAt ? previous.startedAt + ' · ' : ''}${issue}`,
        'This records the previous start attempt; current startup remains unverified. Correct the cause and retry the stack start.');
    }
    let entries: IEcosystemAppEntry[];
    let infrastructure = mergeInfrastructure(config, stack);
    try {
      const selected = stack.type === 'local' && !stack.managedOrigin ? this.localSelection(projectName, stackName).read().release : null;
      if (selected && artifactVolumeBindings(infrastructure).length) {
        const { loadRelease } = await import('../release/load.js');
        const release = await loadRelease(selected.id, await this.releaseStore());
        if (release.manifestSha256 !== selected.manifestSha256) throw Error('Selected release manifest changed on disk');
        const installed = await this.installedRelease(projectName, stackName, stack, config, release);
        if (!installed.infrastructure) throw Error('Selected artifact infrastructure is unavailable');
        entries = installed.entries;
        infrastructure = installed.infrastructure;
      } else entries = (await this.inspectLaunch(projectName, stackName, stack, config)).entries;
      if (selected) add('release.selected', 'Release', 'pass', 'Next start uses verified release ' + selected.id);
      else if (stack.release?.mode === 'required') add('release.required', 'Release', 'unknown', 'This stack requires an immutable release; no release was selected for this check.', 'Use Deploy release and review its admission checks.');
    } catch (error) {
      add('release.unavailable', 'Selected release', 'blocked', describeFailure(error), 'Restore the pinned installation or select another verified release.');
      return done();
    }
    if (Array.isArray(stack.apps)) {
      const available = new Set(entries.map(entry => entry.name));
      for (const name of stack.apps) if (!available.has(name)) add('application.undeclared', name, 'blocked', 'The selected application is absent or disabled in project configuration.');
    }
    if (!entries.length) add('applications.empty', 'Applications', 'blocked', 'No enabled applications are selected.');
    try { resolveStartupOrder(entries); add('dependencies.valid', 'Application dependencies', 'pass', 'Startup dependency order resolved.'); }
    catch { add('dependencies.invalid', 'Application dependencies', 'blocked', 'Application dependencies cannot be ordered.', 'Check missing dependencies and dependency cycles in the project configuration.'); }
    let migrationEnvironment: Readonly<Record<string, Readonly<Record<string, string>>>> | null = null;
    try { migrationEnvironment = await this.stackEnvFor(projectName, stackName, stack, entries.map(entry => entry.name)); add('environment.valid', 'Environment', 'pass', 'Environment declarations and vault references resolved; values are withheld.'); }
    catch { add('environment.invalid', 'Environment', 'blocked', 'Environment declarations or vault references could not be resolved.', 'Check stack environment variable names and required vault entries.'); }
    const definitions = new Map<string, IAppDefinition>();
    for (const entry of entries) {
      if (entry.releaseFrom) {
        add('release.import-unselected', entry.name, 'blocked', 'This application comes from a pinned producer release; no verified installation is selected.', 'Prepare and select the consumer release before checking its application prerequisites.');
        continue;
      }
      if (!entry.bootstrap) {
        add('application.classic', entry.name, 'unknown', 'Executable prerequisites for this command-based application have not been probed.', 'Check the configured command and working directory before starting.');
        continue;
      }
      const bootstrap = resolveAppPath(project.path, entry, entry.bootstrap);
      if (!fs.existsSync(bootstrap)) add('bootstrap.missing', entry.name, 'blocked', 'The configured bootstrap file is missing.', 'Restore the application sources or correct its bootstrap path.');
      const { metadata, declared, state, record } = this.readAppDeclaration(projectName, stackName, entry.name, bootstrap);
      if (declared.malformed) add('declaration.invalid', entry.name, 'blocked', 'Application configuration is invalid or unreadable.', 'Check config/default.json syntax and permissions.');
      if (!metadata || !record || metadataSourceChanged(record) || state?.failure) add('declaration.unknown', entry.name, 'unknown',
        state?.failure ? `Last declaration read at ${state.failure.at}: ${state.failure.reason}` : 'Current bootstrap declarations have not been verified.',
        'Refresh declarations as an administrator, then run diagnosis again.');
      else add('declaration.current', entry.name, 'pass', `Bootstrap declaration captured at ${record.capturedAt}; source file is unchanged.`);
      if (metadata || declared.omnitron) definitions.set(entry.name, withDeclaredConfig({ name: entry.name, version: '', processes: [], ...metadata }, declared));
    }
    try {
      if (!ownsStackInfrastructure(stack)) {
        const mode = infrastructureOwnership(stack);
        const owner = mode === 'controller' ? `${stack.managedOrigin!.project}/${stack.managedOrigin!.stack}` : 'an external operator';
        add('infrastructure.delegated', 'Infrastructure ownership', 'pass', `Infrastructure provisioning and migrations belong to ${owner}; this stack starts applications only.`);
        add('infrastructure.external-readiness', 'Application connections', 'unknown', 'Explicit application connection settings are retained. Endpoint reachability, credentials and schema have not been verified.', 'Inspect the owning infrastructure and application health; this node will not create substitute services.');
        return done();
      }
    } catch (error) {
      add('infrastructure.ownership-invalid', 'Infrastructure ownership', 'blocked', (error as Error).message, 'Correct the explicit ownership binding; diagnosis changes no infrastructure.');
      return done();
    }
    if (stack.type !== 'local') {
      try { resolveNodePlacements(stack, entries); add('placement.valid', 'Placement', 'pass', 'Configured node placement resolved.'); }
      catch { add('placement.invalid', 'Placement', 'blocked', 'Node placement is incomplete or inconsistent.', 'Check selected applications, node identities and placement assignments.'); }
      add('remote.prerequisites', 'Remote infrastructure', 'unknown', 'Host prerequisites must be inspected on each target node; local Docker is not evidence for a remote stack.', `Use omnitron infra inspect ${projectName}/${stackName} for host-service evidence and Nodes for RPC diagnostics.`);
      return done();
    }
    try {
      const effective = mergeInferredInfrastructure(buildInfraFromRequirements(requirementsFromDefinitions(definitions)), infrastructure);
      const migrations = requestedMigrations(expandServiceDeclarations(effective, createDefaultRegistry()));
      if (migrations.length) {
        try {
          const targets = await localMigrationTargets(migrations, entries, project.path,
            async (names, files) => (await this.inspectLaunch(projectName, stackName, stack, config, names, files)).entries);
          if (migrationEnvironment) {
            const resolveMigration = this.stackEntryBuilder(projectName, stackName, stack, config, definitions, migrationEnvironment);
            validateMigrationDestinations(targets.map(target => {
              const entry = entries.find(app => app.name === target.app)!;
              return { app: target.app, database: migrationDatabaseEnvironment(target.environmentApp,
                resolveMigration(entry).env?.['DATABASE_URL'] ?? '', target.database, target.mode) };
            }));
          }
          add('migrations.entries', 'Database migration programs', 'pass', `Migration owners: ${targets.map(target => `${target.service}/${target.database} → ${target.app} (${target.mode === 'config' ? target.release : 'legacy script'})`).join('; ')}. Programs are available; database access, schema and execution remain unverified.`);
        } catch (error) {
          add('migrations.unavailable', 'Database migration programs', 'blocked', describeFailure(error),
            'Restore the requested migration program or prepare a complete verified release. No database or infrastructure was changed.');
        }
      }
      const declaredServices = { ...effective.services };
      for (const definition of definitions.values()) Object.assign(declaredServices, definition.omnitronConfig?.infrastructure);
      for (const [service, requirement] of Object.entries(declaredServices)) {
        // Presets acquire their provisioning definition in the shared resolver below.
        if ('preset' in requirement) continue;
        const binding = bindService(requirement, stack.serviceOverrides?.[service]);
        if (binding.provisioning === 'none') add('service.unconfigured', service, 'blocked', 'This service has no provisioning definition or external endpoint.');
        if (binding.provisioning === 'bareMetal' || binding.provisioning === 'external') add('service.host', service, 'unknown', 'This service uses a host or external endpoint; Docker readiness does not verify it.', 'Check the service endpoint, authentication and host configuration separately.');
      }
      const mounts = artifactVolumeBindings(effective);
      if (mounts.length) {
        add('release.mounts-unselected', 'Artifact volumes', 'blocked',
          'These mounts require an installed release: ' + mounts.map(([, mount]) => mount.app + ' → ' + mount.service + ':' + mount.target).join(', '),
          'Prepare and select the consumer release, then run diagnosis again.');
      } else {
        const containers = await this.infraManager.planStack(projectName, stackName, stack, effective, definitions, project.path);
        checks.push(...await diagnoseContainers(containers));
      }
    } catch {
      add('infrastructure.invalid', 'Infrastructure plan', 'blocked', 'The infrastructure declaration could not be resolved.', 'Review service presets, port mappings and service overrides. No infrastructure was changed.');
    }
    return done();
  }

  /** Configuration evidence from the launch builder; it never starts, probes or modifies applications. */
  async getTopology(scope: { project?: string; stack?: string }): Promise<import('../shared/dto/project.js').ProjectTopology> {
    const result: import('../shared/dto/project.js').ProjectTopology = { version: 1, generatedAt: new Date().toISOString(), dependencies: [], warnings: [], coverage: [] };
    const projects = scope.project ? [scope.project] : this.listProjectRegistrations().map(project => project.name);
    for (const project of projects) {
      let config: IEcosystemConfig;
      try { config = await this.ensureConfig(project); }
      catch { result.warnings.push({ project, reason: 'Project configuration could not be read' }); continue; }
      for (const [stack, stackConfig] of Object.entries(this.resolveStacks(config, project))) {
        if (scope.stack && stack !== scope.stack) continue;
        try {
          const entries = this.resolveStackApps(stackConfig, config);
          const pinned = stackConfig.type === 'local' && !stackConfig.managedOrigin && this.localSelection(project, stack).read().release;
          const definitions = new Map<string, IAppDefinition>();
          const directory = this.registry.get(project)?.path;
          for (const entry of entries) {
            const handle = pinned ? this.orchestrator.getHandle(ProjectService.handleKey(project, stack, entry.name)) : undefined;
            if (!entry.bootstrap && (!entry.releaseFrom || (handle?.entry?.script && !handle.entry.bootstrap))) {
              result.coverage!.push({ project, stack, app: entry.name, source: 'entry' });
              continue;
            }
            if (!directory) continue;
            const bootstrap = pinned ? handle?.bootstrapMetadata?.bootstrap
              : entry.bootstrap ? resolveAppPath(directory, entry, entry.bootstrap) : undefined;
            if (!bootstrap) {
              result.coverage!.push({ project, stack, app: entry.name, source: 'missing' });
              result.warnings.push({ project, stack, app: entry.name, reason: pinned ? 'Owner has not reported a launch declaration for the selected release' : 'Imported application has no selected release; prepare and select it before reading topology declarations' });
              continue;
            }
            const { state, record, metadata, declared, observed } = this.readAppDeclaration(project, stack, entry.name, bootstrap);
            result.coverage!.push({ project, stack, app: entry.name,
              source: record ? record === observed ? 'launch' : 'snapshot' : metadata ? 'memory' : 'missing',
              ...(record && { capturedAt: record.capturedAt }) });
            if (!metadata) result.warnings.push({ project, stack, app: entry.name, reason: 'Bootstrap metadata not loaded; refresh declarations before relying on complete dependency coverage' });
            if (state?.failure) result.warnings.push({ project, stack, app: entry.name, reason: state.failure.reason });
            if (record && metadataSourceChanged(record)) result.warnings.push({ project, stack, app: entry.name, reason: 'Bootstrap file changed after declaration capture; refresh metadata to inspect the current configuration' });
            if (declared.malformed) result.warnings.push({ project, stack, app: entry.name, reason: 'Application configuration is malformed; file declarations are unavailable' });
            if (metadata || declared.omnitron) definitions.set(entry.name, withDeclaredConfig({ name: entry.name, version: '', processes: [], ...metadata }, declared));
          }
          const env = await this.stackEnvFor(project, stack, stackConfig, entries.map(entry => entry.name));
          const build = this.stackEntryBuilder(project, stack, stackConfig, config, definitions, env);
          for (const entry of entries) {
            if (entry.enabled === false) continue;
            const definition = definitions.get(entry.name);
            result.dependencies.push(...appDependencies(project, stack, build(entry), definition));
          }
        } catch { result.warnings.push({ project, stack, reason: 'Launch configuration could not be resolved; dependencies are incomplete' }); }
      }
    }
    return result;
  }

  /** Explicit administrative discovery. Imports trusted declarations in bounded child processes, never starts a stack. */
  @RecoveryMutation()
  async refreshTopologyMetadata(scope: { project: string; stack?: string; release?: string }, deadline = Date.now() + TOPOLOGY_REFRESH_TIMEOUT_MS): Promise<import('../shared/dto/project.js').TopologyMetadataRefresh> {
    this.migrations.assertIdle();
    if (scope.release !== undefined && !scope.stack) throw Error('A candidate release requires an exact stack');
    const config = await this.ensureConfig(scope.project);
    const directory = this.registry.get(scope.project)?.path;
    if (!directory) throw new Error('Project is not registered');
    const bootstraps = new Map<string, { app: string; releaseRoot?: string }>();
    const stacks = this.resolveStacks(config, scope.project);
    if (scope.stack && !stacks[scope.stack]) throw new Error('Stack is not configured');
    for (const [name, stack] of Object.entries(stacks)) {
      if (scope.stack && scope.stack !== name) continue;
      let entries: IEcosystemAppEntry[];
      if (scope.release !== undefined) {
        if (stack.type !== 'local' || stack.managedOrigin) throw Error('Candidate declarations require an independently owned local stack');
        const release = await this.admitRelease(scope.project, name, stack, config, scope.release, 'check');
        entries = await this.installedEntries(scope.project, name, stack, config, release, false);
      } else entries = (await this.inspectLaunch(scope.project, name, stack, config)).entries;
      for (const app of entries)
        if (app.bootstrap) bootstraps.set(resolveAppPath(directory, app, app.bootstrap),
          { app: app.name, ...(app.releaseRoot && { releaseRoot: app.releaseRoot }) });
    }
    const result: import('../shared/dto/project.js').TopologyMetadataRefresh = { refreshed: 0, failures: [] };
    for (const [bootstrap, { app, releaseRoot }] of bootstraps) {
      try {
        const remaining = Math.min(30_000, deadline - Date.now());
        if (remaining <= 0) throw new Error('Declaration refresh deadline exceeded; this application was not read');
        const { metadata: record } = await readBootstrapMetadata(bootstrap, false, remaining, releaseRoot);
        this.bootstrapMetadata.save(record);
        this.bootstrapTopology.set(bootstrap, record.definition);
        result.refreshed += 1;
      } catch (error) {
        this.bootstrapMetadata.fail(bootstrap, error);
        this.logger.error({ project: scope.project, app, error }, 'Bootstrap metadata refresh failed; previous declaration retained');
        result.failures.push({ project: scope.project, app, reason: `Declaration read failed: ${publicLaunchFailure(error)}. Previous metadata was retained.` });
      }
    }
    await this.audit?.record({ action: 'topology.metadata.refresh', resourceType: 'project', resourceId: scope.project,
      details: { stack: scope.stack, ...(scope.release !== undefined && { release: scope.release }),
        refreshed: result.refreshed, failures: result.failures.length } });
    return result;
  }

  /** Registration membership does not depend on any placement's release media. */
  listStackNames(projectName: string): string[] {
    const config = this.getLoadedConfig(projectName);
    return config ? Object.keys(this.stackDeclarations(config, projectName).stacks) : [];
  }

  listStacks(projectName: string): IStackInfo[] {
    const config = this.getLoadedConfig(projectName);
    if (!config) return [];

    const stacks = this.resolveStacks(config, projectName);
    return Object.entries(stacks).map(([name, stackConfig]) =>
      this.toStackInfo(projectName, name, stackConfig)
    );
  }

  getStack(projectName: string, stackName: string): IStackInfo {
    const config = this.getLoadedConfig(projectName);
    if (!config) throw new Error(`Project '${projectName}' config not loaded`);

    const stackConfig = this.resolveStack(config, projectName, stackName);
    if (!stackConfig) throw new Error(`Stack '${stackName}' not found in project '${projectName}'`);

    return this.toStackInfo(projectName, stackName, stackConfig);
  }

  /**
   * Stack starts in flight, by `project/stack`.
   *
   * `stackStates` records `starting`, and it is written AFTER the config is
   * loaded and the short-circuits above have run — so two callers that arrive
   * together both see no state and both proceed. Measured on the test stack:
   * the daemon's own `startProjectStacks` on boot and an operator's
   * `omnitron stack start sample test` landed within twenty seconds of each
   * other, and ran the whole remote deployment TWICE, concurrently.
   *
   * That is not merely wasteful. The artifact build rebuilds shared packages
   * whose `build` script is `rm -rf dist && tsc`, so one pass emptied
   * `@omnitron-dev/titan-database/dist` while the other compiled `@sample/main`
   * against it:
   *
   *     src/modules/rbac/rls-schema.ts(53,41): error TS2307: Cannot find
   *     module '@omnitron-dev/titan-database/rls'
   *
   * — an error about a subpath that exists, reported against a build that is
   * correct, which sends the reader to the wrong package entirely. Building
   * the same app by hand a minute later exits zero.
   *
   * A second caller gets the FIRST call's promise rather than a refusal:
   * asking for a stack that is already being started should end when it has
   * been started, which is what the caller meant.
   */
  private rereading?: Set<string>;
  private readonly startsInFlight = new Map<string, { selection: string; promise: Promise<IStackInfo> }>();

  private readColdBatch() {
    const db = this.daemonStateStore?.dbPath;
    return db ? readColdBatch(path.dirname(path.dirname(db))) : null;
  }

  private async requireNoColdBatch(): Promise<void> {
    if (await this.readColdBatch()) throw Error('Stack lifecycle is held by the local platform update');
  }

  /** Used only by private local runtime preparation; ordinary deployment keeps
   * source admission. Every recorded entry must match the owner's next start. */
  async captureRuntimeRestart(scopes: readonly RuntimeRestartScope[]): Promise<Pick<RuntimeRestartConfiguration, 'projects' | 'stacks'>> {
    // A read-only health sweep may overlap either boundary. Wait for that
    // observation to settle without repeating installed-payload verification.
    // The daemon still brackets the whole capture with its ownership revision.
    await observeRecoveryState(() => this.captureRecoveryState());
    await this.orchestrator.refreshObservation?.();
    const projects = structuredClone([...this.configRegistry]);
    for (const [name, loaded] of projects) loaded.config.stacks = structuredClone(this.resolveStacks(loaded.config, name));
    const stacks: RuntimeRestartStack[] = [];
    for (const { managed, ...scope } of scopes) {
      const registration = this.registry.get(scope.project), config = this.getLoadedConfig(scope.project);
      const definition = config && this.resolveStack(config, scope.project, scope.stack);
      if (!registration || !config || definition?.type !== 'local' || !isDeepStrictEqual(definition.managedOrigin, managed?.origin) ||
          !registration.enabledStacks?.includes(scope.stack)) throw Error('Runtime restart requires an enabled local stack with verified ownership');
      const selection = this.localSelection(scope.project, scope.stack).read().release;
      if (managed && (selection || ownsStackInfrastructure(definition) || definition.installedHandoff ||
          definition.infrastructureOwnership !== 'controller' || scope.project !== managed.origin.project || scope.stack !== 'deployed'))
        throw Error('Runtime restart cannot change the managed allocation');
      const { entries, installation } = await this.inspectLaunch(scope.project, scope.stack, definition, config);
      // The full installed payload was just verified. Retain its captured
      // declarations and original review identity across owner-bound relocation.
      const previous = this.retainedConfiguration?.value.stacks.find(value => value.project === scope.project && value.stack === scope.stack);
      const retainedPayload = previous?.selection && isDeepStrictEqual(previous.selection, selection) &&
        isDeepStrictEqual(entries.map(restartLaunchIntent), previous.entries.map(restartLaunchIntent)) ? previous : undefined;
      const declarations = retainedPayload ? new Map(retainedPayload.declarations) : this.preservationDefinitions(scope.project, scope.stack, entries);
      const environment = await this.stackEnvFor(scope.project, scope.stack, definition, entries.map(entry => entry.name));
      const build = this.stackEntryBuilder(scope.project, scope.stack, definition, config, declarations, environment);
      const launches = entries.map(entry => {
        const expected = build(entry), actual = this.orchestrator.getHandle(expected.name)?.entry;
        if (!actual || !(managed ? isDeepStrictEqual(actual, expected) :
          isDeepStrictEqual(restartLaunchIntent(actual), restartLaunchIntent(expected))))
          throw Error('Retained next-start definition differs from the effective configuration for ' + expected.name);
        return structuredClone(actual);
      });
      const retained: RuntimeRestartStack = { ...scope, path: registration.path, registeredAt: registration.registeredAt,
        definition: structuredClone(definition), selection: structuredClone(selection), environment: structuredClone(environment),
        declarations: structuredClone([...declarations]), entries: structuredClone(retainedPayload?.entries ?? entries), launches,
        review: { protocol: 1, ...scope, infrastructure: 'preserve', checkedAt: '', digest: null, targets: [], deferred: [] } };
      if (managed) {
        const owner = await this.orchestrator.getExecutionOwnerRuntime?.();
        assertResidentApplicationRuntime(owner);
        const { captureManagedReceipts } = await import('../release/managed-restart.js');
        retained.managedReceipts = await captureManagedReceipts(retained, managed, owner);
      }
      retained.review = await this.reviewStackStartIntent(scope.project, scope.stack, { infrastructure: 'preserve' }, { retained, installation });
      if (!retained.review.digest) {
        const reasons = reviewTargetFailures(retained.review.targets);
        throw Error(['Retained launch and infrastructure cannot be verified for ' + scope.project + '/' + scope.stack, ...reasons].join('\n'));
      }
      // A timestamp is not part of restart authority and must not invalidate a
      // second preparation of the same private configuration.
      retained.review.checkedAt = '';
      stacks.push(retained);
    }
    await observeRecoveryState(() => this.captureRecoveryState());
    return { projects, stacks };
  }

  private async retainedRestartConfiguration(): Promise<RuntimeRestartConfiguration | null> {
    const batch = await this.readColdBatch();
    if (!batch?.configuration) return null;
    if (this.retainedConfiguration?.digest !== batch.configuration) {
      const value = await readRestartConfiguration(path.dirname(path.dirname(this.daemonStateStore.dbPath)), batch.configuration);
      if (value.registryDigest !== this.recoveryRegistryDigest()) throw Error('Project registrations differ from the retained runtime configuration');
      this.retainedConfiguration = { digest: batch.configuration, value };
      for (const [name, loaded] of value.projects) this.configRegistry.set(name, structuredClone(loaded));
    }
    if (this.retainedConfiguration.value.registryDigest !== this.recoveryRegistryDigest())
      throw Error('Project registrations differ from the retained runtime configuration');
    return this.retainedConfiguration.value;
  }

  /** Called by the private controller while it owns the local update lock. */
  async resumeRuntimeApplications(home: string, receipt: RuntimeUpdateReceipt, request: RuntimeApplicationResumeRequest,
    backend: { artifact: string; pid: number }) {
    const { stack, configuration, direction, ownerArtifact } = interruptedApplicationStack(receipt, home, request);
    const scope = stack.runtimeScope;
    this.assertStackMutable(scope);
    const saved = await readRestartConfiguration(home, configuration);
    const retained = saved.stacks.find(s => s.project === scope.project && s.stack === scope.stack);
    const config = this.getLoadedConfig(scope.project);
    const state = this.stackStates.get(scope.project + '/' + scope.stack);
    if (!retained || !config || !state?.startedAt || state.config.type !== 'local' || state.config.managedOrigin ||
        retained.selection || retained.path !== stack.path || saved.registryDigest !== this.recoveryRegistryDigest() ||
        !this.registry.get(scope.project)?.enabledStacks?.includes(scope.stack) || state.infrastructureStartFailed)
      throw Error('Cannot establish the retained local stack and its completed infrastructure start');
    const preservation = await this.reviewStackStartIntent(scope.project, scope.stack, { infrastructure: 'preserve' }, { retained });
    if (!preservation.digest || preservation.digest !== stack.startReview || preservation.digest !== retained.review.digest)
      throw Error('The saved application launch or infrastructure has changed');
    const owner = await this.orchestrator.getExecutionOwnerRuntime?.();
    assertResidentApplicationRuntime(owner);
    const execution = owner.execution!;
    if (owner.executable !== path.join(home, 'runtime/releases', ownerArtifact, 'node'))
      throw Error('The resident owner is running a different artifact');
    assertAttemptedApplicationOwner(this.daemonStateStore, receipt, retained, direction, execution);
    const allowed = new Set(receipt.plan.stacks.flatMap(s => s.apps.map(app => app.handleKey)));
    const current = this.orchestrator.list().map(({ name, status, generation, pid }) => ({ name, status, generation, pid }))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (current.some(a => !allowed.has(a.name) || a.status !== 'online' || !a.generation))
      throw Error('The resident application inventory has an unreviewed or unsettled member');
    const registered = new Set(current.map(a => a.name));
    const observed = await this.withRemoteAppStatuses(scope.project, this.getStack(scope.project, scope.stack));
    const deferred = deferredRuntimeApplications(retained, observed.apps, state.appStartErrors ?? {}, registered);
    const launch = this.stackEntryBuilder(scope.project, scope.stack, state.config, config, new Map(retained.declarations), retained.environment);
    const entries = retained.entries.map(launch);
    for (const entry of entries) {
      const expected = retained.launches.find(e => e.name === entry.name);
      const active = registered.has(entry.name) ? this.orchestrator.getHandle(entry.name)?.entry : undefined;
      if (!expected || !stack.apps.some(a => a.handleKey === entry.name) ||
          !isDeepStrictEqual(restartLaunchIntent(entry), restartLaunchIntent(expected)) ||
          (registered.has(entry.name) && (!active || !isDeepStrictEqual(restartLaunchIntent(active), restartLaunchIntent(expected)))))
        throw Error('An application differs from the original owner-verified launch');
    }
    if (deferred.some(name => !stack.apps.some(a => a.handleKey === name && a.status === 'online' && a.generation)))
      throw Error('A deferred application was not running in the reviewed update');
    type Claim = { digest: string; direction: string; owner: string; review: string };
    const claimKey = (name: string) => 'lifecycle:deferred-app:' + stackExecutionKey(scope) + ':' + name;
    const unresolved = deferred.filter(name => {
      const prior = this.daemonStateStore.kvGetSync<Claim>(claimKey(name), { strict: true });
      return prior?.digest === receipt.digest && prior.direction === direction;
    });
    const names = deferred.filter(name => !unresolved.includes(name));
    const controller = { ...backend, epoch: execution.epoch };
    const evidence = { digest: receipt.digest, direction, scope, configuration, preservation: preservation.digest,
      owner: { id: execution.ownerId, pid: execution.pid }, controller, current, applications: names, unresolved };
    const review = stackDefinitionFingerprint(evidence);
    const results: Array<{ name: string; status: 'online' | 'unconfirmed'; generation?: string }> = [];
    if (request.review !== undefined) {
      if (request.review !== review) throw Error('The application recovery review changed. Inspect the new review');
      for (const name of names) {
        await this.orchestrator.refreshObservation?.();
        const info = await this.withRemoteAppStatuses(scope.project, this.getStack(scope.project, scope.stack));
        const live = this.orchestrator.list();
        if (current.some(a => !live.some(b => b.name === a.name && b.pid === a.pid && b.generation === a.generation && b.status === a.status)) ||
            live.some(a => !registered.has(a.name) && !results.some(b => b.name === a.name)))
          throw Error('A resident application changed since the recovery review');
        const handles = new Set(live.map(app => app.name));
        if (!deferredRuntimeApplications(retained, info.apps, state.appStartErrors ?? {}, handles).includes(name))
          throw Error('A dependency or the deferred application changed before launch');
        const entry = entries.find(e => e.name === name)!;
        this.daemonStateStore.kvUpdateSync<Claim>(claimKey(name), prior => {
          if (prior?.digest === receipt.digest && prior.direction === direction)
            throw Error('This deferred launch was already issued. Inspect the application and its owner');
          return { digest: receipt.digest, direction, owner: execution.ownerId, review };
        });
        try {
          await this.orchestrator.startApp(entry, config);
          await this.orchestrator.refreshObservation?.();
          const app = this.orchestrator.getApp(name);
          if (app?.status !== 'online' || !app.generation) throw Error('Launch acknowledgement is incomplete');
          results.push({ name, status: 'online', generation: app.generation });
        } catch { results.push({ name, status: 'unconfirmed' }); }
      }
    }
    return { ...evidence, review, results };
  }

  private async retainedRelease(project: string, stack: string, definition: IStackConfig, retained: RuntimeRestartStack): Promise<LoadedRelease | null> {
    const registration = this.registry.get(project);
    if (!registration || registration.path !== retained.path || registration.registeredAt !== retained.registeredAt ||
        retained.project !== project || retained.stack !== stack || !isDeepStrictEqual(definition, retained.definition) ||
        !isDeepStrictEqual(this.localSelection(project, stack).read().release, retained.selection))
      throw Error('Retained restart registration, definition or release selection changed');
    if (!retained.selection) return null;
    const { loadRelease } = await import('../release/load.js');
    const release = await loadRelease(retained.selection.id, await this.releaseStore());
    if (release.manifestSha256 !== retained.selection.manifestSha256) throw Error('Retained release manifest changed');
    return release;
  }

  private infrastructurePolicyKey(project: string, stack: string): string {
    const registration = this.registry.get(project);
    if (!registration?.registeredAt) throw Error('Infrastructure authority requires a project registration');
    return `lifecycle:infrastructure:${stackExecutionKey({ project, stack })}:${registration.registeredAt}`;
  }

  private infrastructurePolicy(project: string, stack: string, declaration?: IStackConfig) {
    const key = this.infrastructurePolicyKey(project, stack);
    const value = this.daemonStateStore.kvGetSync<{ mode: 'preserve'; review: string | null; sourceRenewals?: SourceRenewal[] }>(key, { strict: true });
    if (value && (value.mode !== 'preserve' || (value.review !== null && !/^[a-f0-9]{64}$/.test(value.review))))
      throw Error('Invalid retained infrastructure authority');
    if (value && !declaration) {
      const cached = this.getLoadedConfig(project);
      if (cached) declaration = this.resolveStack(cached, project, stack);
    }
    // Older nodes committed the full-stop receipt without retiring the hold. Only
    // that allocation's later receipt can supersede it. A status read writes nothing.
    if (value && !this.clusterStop && declaration?.managedOrigin && declaration.infrastructureOwnership === 'controller' && !ownsStackInfrastructure(declaration)) {
      const heldAt = this.daemonStateStore.kvUpdatedAtSync(key);
      if (heldAt && this.nodeStackStop.retiredInfrastructureAfter(declaration.managedOrigin, { project, stack }, heldAt)) return null;
    }
    return value;
  }

  private setInfrastructurePolicy(project: string, stack: string, review: string | null, reconcile = false): void {
    this.daemonStateStore.kvUpdateSync(this.infrastructurePolicyKey(project, stack), () => reconcile ? null : { mode: 'preserve', review });
  }

  /** Read declarations without importing application code or executing startup hooks. */
  private preservationDefinitions(project: string, stack: string, entries: IEcosystemAppEntry[],
    archived?: ReadonlyMap<string, DeclaredConfig>): Map<string, IAppDefinition> {
    const root = this.registry.get(project)?.path;
    if (!root) throw Error('Project is not registered');
    const definitions = new Map<string, IAppDefinition>();
    for (const entry of entries) {
      if (entry.releaseFrom) throw Error('Preservation requires a prepared release installation');
      if (!entry.bootstrap) continue;
      const bootstrap = resolveAppPath(root, entry, entry.bootstrap);
      const { metadata, declared: local, state, record } = this.readAppDeclaration(project, stack, entry.name, bootstrap);
      const declared = archived?.get(entry.name) ?? local;
      if (declared.malformed) throw Error('Application configuration is invalid for ' + entry.name);
      if (state?.failure) throw new DeclarationRefreshRequired(entry.name + ': ' + state.failure.reason);
      if (!metadata || !record) throw new DeclarationRefreshRequired(entry.name + ': bootstrap declarations have not been captured');
      if (metadataSourceChanged(record))
        throw new DeclarationRefreshRequired(entry.name + ': bootstrap source changed after its last declaration capture');
      definitions.set(entry.name, withDeclaredConfig({ name: entry.name, version: '', processes: [], ...metadata }, declared));
    }
    return definitions;
  }

  /** Shared lifecycle preflight. No release installation, bootstrap import, provisioning or database effects. */
  async reviewStackStart(project: string, stackName: string, options: StackStartOptions = {}): Promise<StackStartReview> {
    return this.reviewStackStartIntent(project, stackName, options);
  }

  /** Recheck Docker after a restart without entering the application lifecycle. */
  async revalidateStack(scope: RuntimeStackScope, review?: string): Promise<StackRevalidation> {
    return this.revalidateLocalInventory(scope, review);
  }

  private async revalidateLocalInventory(scope: RuntimeStackScope, review?: string, recovering?: InfrastructureService): Promise<StackRevalidation> {
    return this.withInfrastructureOwnership(async () => {
      await this.requireNoColdBatch();
      const runtime = await this.resolveProjectStack(scope, { readOnly: true });
      const { project, stack } = runtime;
      this.nodeStackStop.assertMutable(runtime);
      const registeredAt = this.registry.get(project)?.registeredAt;
      const config = this.getLoadedConfig(project);
      const declaration = config && this.resolveStack(config, project, stack);
      if (!registeredAt || !declaration || declaration.type !== 'local' || declaration.managedOrigin ||
          !ownsStackInfrastructure(declaration) || this.placement(project, stack))
        throw Error('Revalidation requires a registered local stack with its own infrastructure');
      const savedStart = this.infrastructurePolicy(project, stack, declaration)?.review;
      const owner = this.infraManager.getInstance(project, stack);
      if (!savedStart || !owner || !this.infraManager.getPortAllocation(project, stack))
        throw Error('A retained local allocation and an approved preserve start are required');
      const prior: { digest: string; start?: string } = { digest: owner.reviewRevalidation(runtime).digest };
      const assertCurrent = () => {
        this.migrations.assertIdle();
        this.nodeStackStop.assertMutable(runtime);
        const registration = this.registry.get(project);
        if (registration?.registeredAt !== registeredAt || !isDeepStrictEqual(this.registry.resolveStack(scope), runtime) ||
            this.getLoadedConfig(project) !== config || this.placement(project, stack) || this.infraManager.getInstance(project, stack) !== owner ||
            this.infrastructurePolicy(project, stack, declaration)?.review !== savedStart)
          throw Error('Stack registration or authority changed during revalidation');
        if (recovering) {
          const state = this.stackStates.get(project + '/' + stack);
          if (recovering !== owner || !registration.enabledStacks?.includes(stack) || !state?.startedAt ||
              (state.status !== 'running' && state.status !== 'degraded') || state.infrastructureStartFailed ||
              this.localSelection(project, stack).read().release || this.clusterStop)
            throw Error('Automatic recovery requires a running enabled local checkout');
        }
      };
      if (recovering) assertCurrent();
      const start = await this.reviewStackStartIntent(project, stack, { infrastructure: 'preserve' }, { prior,
        ...(recovering && { checkout: (planned: CheckoutChange['planned']) =>
          this.infraManager.inspectPreservedRestart(runtime, owner, planned, assertCurrent) }),
      });
      const target = start.targets[0];
      const observed = target?.infrastructure;
      if (start.targets.length !== 1 || target?.node !== 'local' || !start.digest || !prior.start || !observed?.digest)
        throw Error('Cannot verify the current start and native infrastructure. Inspect stack start --dry-run --infrastructure preserve.');
      const previous = owner.reviewRevalidation(runtime, observed);
      if (previous.digest !== prior.digest) throw Error('Preservation changed during inspection');
      const launch = savedStart === start.digest ? 'unchanged' : savedStart === prior.start ? 'renew' : 'separate-review-required';
      const evidence = { scope, runtime, previous: previous.digest, current: observed.digest, savedStart, currentStart: start.digest, launch } as const;
      const digest = stackDefinitionFingerprint(['omnitron/stack-revalidation/v1', registeredAt, evidence]);
      const fingerprints = new Map(previous.containers.map(item => [item.id, item.fingerprint]));
      const containers = observed.containers.map(({ name, id, fingerprint }) => ({ name, id, changed: fingerprints.get(id) !== fingerprint }));
      if (review !== undefined || recovering) {
        if (!recovering && review !== digest) throw Error('Stack revalidation changed after review. Request a fresh preview.');
        const commit = launch === 'renew' ? await this.prepareRenewal(runtime, evidence, assertCurrent) : assertCurrent;
        await this.infraManager.revalidatePreservation(runtime, owner, previous.digest, observed.digest, commit,
          undefined, recovering ? 'observe' : 'admit');
      }
      return { protocol: 1, ...evidence, containers, digest, applied: !!recovering || review !== undefined };
    }, !!recovering);
  }

  /** Explicitly reload one already-mounted local module. Unlike a release
   * receiver, a checkout owns its files and remains the only writer of them. */
  async reloadCheckoutGateway(input: CheckoutGatewayRequest): Promise<CheckoutGatewayReport> {
    if (!isCheckoutGatewayRequest(input)) throw Error('Invalid gateway checkout request');
    const { sourceCommit, targetCommit, review } = input;
    const scope = { project: input.project, stack: input.stack };
    return this.withInfrastructureOwnership(async () => {
      await this.requireNoColdBatch();
      const runtime = await this.resolveProjectStack(scope, { readOnly: true });
      const { project, stack } = runtime;
      const registration = this.registry.get(project);
      const config = this.getLoadedConfig(project);
      const declaration = config && this.resolveStack(config, project, stack);
      if (!registration?.registeredAt || !config || !declaration || declaration.type !== 'local' || declaration.managedOrigin ||
          !ownsStackInfrastructure(declaration) || this.placement(project, stack) || this.localSelection(project, stack).read().release)
        throw Error('A checkout reload requires a registered local working tree with its own infrastructure');
      this.assertStartAuthority(runtime, declaration);
      if (input.retainedStop)
        return this.reloadStoppedCheckout(input, input.retainedStop, runtime, registration, config, declaration);
      const { registeredAt, path: root } = registration;
      const savedStart = this.infrastructurePolicy(project, stack, declaration)?.review;
      const owner = this.infraManager.getInstance(project, stack);
      const allocation = this.infraManager.getPortAllocation(project, stack);
      if (!savedStart || !owner || !allocation) throw Error('A reviewed preserved allocation is required');
      const assertAuthority = () => {
        this.migrations.assertIdle();
        const current = this.registry.get(project);
        if (current?.registeredAt !== registeredAt || current?.path !== root ||
            !isDeepStrictEqual(this.registry.resolveStack(scope), runtime) || this.getLoadedConfig(project) !== config ||
            this.placement(project, stack) || this.localSelection(project, stack).read().release ||
            this.infraManager.getInstance(project, stack) !== owner || this.infraManager.getPortAllocation(project, stack) !== allocation ||
            this.infrastructurePolicy(project, stack, declaration)?.review !== savedStart)
          throw Error('Stack registration or authority changed during checkout reload');
      };
      const original = owner.reviewRevalidation(runtime);
      const prior: { digest: string; start?: string } = { digest: original.digest };
      const applications = this.resolveStackApps(declaration, config).map(app => app.name);
      const execution = await gatewayExecution(this.orchestrator, runtime, applications);
      const { reviewCheckoutGateway } = await import('../infrastructure/gateway-checkout.js');
      const commits = { sourceCommit, targetCommit };
      const projection: { change?: CheckoutChange; plan?: CheckoutPlan } = {};
      const start = await this.reviewStackStartIntent(project, stack, { workingTree: true, infrastructure: 'preserve' }, {
        prior, checkout: async planned => {
          const change = { commits, root, planned, retained: owner.getDesiredContainers(), baseline: owner.gatewayBaseline(runtime),
            ...(input.revalidate && { revalidate: original }) };
          const plan = await reviewCheckoutGateway(change);
          Object.assign(projection, { change, plan });
          return plan.observed;
        },
      });
      const { plan, change } = projection;
      if (!plan || !change || !plan.observed.digest || !start.digest || !prior.start || start.targets.length !== 1 ||
          start.targets[0]?.node !== 'local' || start.targets[0].infrastructure !== plan.observed)
        throw Error('Cannot prove the checkout, native gateway and preserved working-tree launch');
      const { generation, operation, binding, group } = plan;
      const launch = savedStart === start.digest ? 'unchanged' : savedStart === prior.start ? 'renew' : 'separate-review-required';
      const evidence = { scope, runtime, ...commits, file: binding.file, container: group.id, generation, operation,
        ...(binding.renewal && { revalidation: binding.renewal.changed }),
        previous: prior.digest, current: plan.observed.digest, savedStart, currentStart: start.digest, launch } as const;
      const digest = stackDefinitionFingerprint(['omnitron/checkout-gateway/v1', registeredAt, execution, evidence]);
      const verify = async () => {
        if (execution !== await gatewayExecution(this.orchestrator, runtime, applications))
          throw Error('Gateway application owner or generation changed');
        assertAuthority();
      };
      await verify();
      if (review !== undefined) {
        if (review !== digest) throw Error('Gateway checkout review changed. Request a fresh preview.');
        await this.nodeStackStop.withLocalGateway(runtime, 'running', async () => {
          await this.drainHostedProvisioning(runtime);
          const commit = launch === 'renew' ? await this.prepareRenewal(runtime, evidence, assertAuthority) : assertAuthority;
          await this.infraManager.revalidatePreservation(runtime, owner, evidence.previous, evidence.current, commit,
            { change, plan, review, verify });
        });
      }
      const changed = new Set(binding.renewal?.changed.map(c => c.id) ?? [group.id]);
      const containers = plan.observed.containers.map(({ name, id }) => ({ name, id, changed: changed.has(id) }));
      return { protocol: 1, ...evidence, containers, digest, applied: review !== undefined };
    });
  }

  /** A disabled local stack has no active monitor after a cold boot. Only
   * an application-only stop that bound every native ID can stand in for it.
   * Never convert its null preservation policy into startup authority. */
  private async reloadStoppedCheckout(input: CheckoutGatewayRequest, retainedStop: string, runtime: RuntimeStackScope,
    registration: ISeedProject, config: IEcosystemConfig, declaration: IStackConfig): Promise<CheckoutGatewayReport> {
    const { project, stack } = runtime;
    const scope = { project: input.project, stack: input.stack };
    const commits = { sourceCommit: input.sourceCommit, targetCommit: input.targetCommit };
    const readStop = () => this.daemonStateStore.kvGetSync<StackStopProgress>(`stack:${stackExecutionKey(runtime)}:last-stop`, { strict: true });
    const stop = structuredClone(readStop());
    const previous = stop?.retainedGatewaySha256 ?? stop?.retainedDatabaseSha256;
    if (!stop || stop.id !== retainedStop || stop.phase !== 'stopped' || stop.keepInfrastructure !== true ||
        stop.intentCommitted !== true || !stop.completedAt || stop.error || stop.supersededAt || stop.returnedFrom ||
        stop.deploymentReview || stop.backupWindow || !Array.isArray(stop.nodes) || stop.nodes.length ||
        !previous || !/^[0-9a-f]{64}$/.test(previous) ||
        (stop.retainedGatewaySha256 !== undefined && stop.retainedDatabaseSha256 !== undefined) ||
        isControlPlaneWorkspace(registration.path) || registration.enabledStacks?.includes(stack))
      throw Error('A completed local application-only stop with retained container identities is required');
    const registered = structuredClone(registration);
    const selected = this.localSelection(project, stack).read();
    const definitionHash = stackDefinitionFingerprint(declaration);
    const applications = this.resolveStackApps(declaration, config).map(app => app.name);
    const assertAuthority = () => {
      this.migrations.assertIdle();
      if (this.clusterStop || this.placement(project, stack) || !isDeepStrictEqual(this.registry.get(project), registered) ||
          !isDeepStrictEqual(this.registry.resolveStack(scope), runtime) || this.getLoadedConfig(project) !== config ||
          stackDefinitionFingerprint(this.resolveStack(config, project, stack) ?? null) !== definitionHash ||
          selected.release || !isDeepStrictEqual(selected, this.localSelection(project, stack).read()) ||
          this.infraManager.getInstance(project, stack) || this.infraManager.getPortAllocation(project, stack) ||
          this.infrastructurePolicy(project, stack, declaration)?.review !== null || !isDeepStrictEqual(readStop(), stop))
        throw Error('The retained stop, ownership or infrastructure policy changed');
    };
    assertAuthority();
    const execution = await stoppedGatewayExecution(this.orchestrator, runtime, applications);
    const verify = async () => {
      await this.requireNoColdBatch();
      if (!isDeepStrictEqual(execution, await stoppedGatewayExecution(this.orchestrator, runtime, applications)))
        throw Error('Retained gateway execution changed');
      assertAuthority();
    };
    const { reviewStoppedCheckout, applyStoppedCheckout } = await import('../infrastructure/gateway-checkout.js');
    const projection: { result?: Awaited<ReturnType<typeof reviewStoppedCheckout>>; definition?: InfrastructureDefinition } = {};
    const start = await this.reviewStackStartIntent(project, stack, { workingTree: true, infrastructure: 'preserve' }, {
      stoppedCheckout: async definition => {
        projection.definition = definition;
        projection.result = await reviewStoppedCheckout(runtime, registered.path, commits, retainedStop, [...definition.containers],
          inventory => {
            const binding = stop.retainedGatewaySha256
              ? retainedGatewayDigest(coldGatewayDefinition(runtime, registered, declaration), retainedStop, execution.revision, inventory)
              : retainedDatabaseBinding(runtime, retainedStop, execution.revision, registered, definition, inventory)?.digest;
            if (binding !== previous)
              throw Error('The registration, execution revision or container IDs differ from the retained stop');
          });
        return projection.result.plan.observed;
      },
    });
    const { result, definition } = projection;
    if (!result || !definition || !start.digest || !result.plan.observed.digest || start.targets.length !== 1 ||
        start.targets[0]?.node !== 'local' || start.targets[0].infrastructure !== result.plan.observed)
      throw Error('Cannot prove the stopped checkout, complete retained inventory and proposed launch');
    const { plan, change, revalidation } = result;
    const evidence = { scope, runtime, ...commits, retainedStop, file: plan.binding.file, container: plan.group.id,
      generation: plan.generation, operation: plan.operation, previous, current: result.plan.observed.digest, savedStart: null,
      currentStart: start.digest, launch: 'separate-review-required', revalidation } as const;
    const digest = stackDefinitionFingerprint(['omnitron/stopped-checkout-gateway/v1', stop, selected, execution, evidence]);
    await verify();
    const { review } = input;
    if (review !== undefined) {
      if (review !== digest) throw Error('Stopped gateway checkout review changed. Request a fresh preview.');
      await this.nodeStackStop.withLocalGateway(runtime, 'stopped', async () => {
        await this.drainHostedProvisioning(runtime);
        await this.infraManager.withColdGateway(runtime, definition, async () => {
          await verify();
          await applyStoppedCheckout({ change, plan, review, verify });
        });
      });
    }
    const containers = plan.observed.containers.map(({ name, id }) => ({ name, id, changed: id === plan.group.id }));
    return { protocol: 1, ...evidence, containers, digest, applied: review !== undefined };
  }

  /** The execution owner accepts the whole group at one point in its event loop.
   * Project only that decision into the unchanged local infrastructure policy. */
  private async prepareRenewal(scope: RuntimeStackScope,
    evidence: Pick<StackRevalidation, 'previous' | 'current' | 'savedStart' | 'currentStart'>, assertCurrent: () => void) {
    const { project, stack } = scope;
    const { previous, current, savedStart, currentStart } = evidence;
    const prior = this.infrastructurePolicy(project, stack)?.sourceRenewals;
    const root = this.registry.get(project)!.path;
    const guarded = () => !!(this.orchestrator?.devMode || prior ||
      fs.lstatSync(path.join(root, '.omnitron/dev-sdk/transition.json'), { throwIfNoEntry: false }));
    if (!guarded()) return () => {
      assertCurrent();
      if (guarded()) throw Error('Source renewal policy changed');
      this.renewPreservedStart(scope, savedStart, currentStart);
    };
    assertExecutionCapabilities(this.orchestrator.getExecutionCapabilities?.(), { sourceWatchRenewal: 1 }, 'Source renewal');
    const context = () => {
      const entry = this.registry.get(project)!;
      const registration = entry.configuration ? this.registry.get(entry.configuration.project) : entry;
      if (!registration?.registeredAt) throw Error('Source project registration is no longer available');
      const config = this.getLoadedConfig(project)!;
      const stackConfig = this.resolveStack(config, project, stack);
      if (!stackConfig) throw Error('Stack source registration is no longer available');
      const sources = this.resolveStackApps(stackConfig, config)
        .map(app => ({ name: app.name, watch: app.watch !== false }));
      const stop = this.daemonStateStore.kvGetSync<StackStopProgress>('stack:' + stackExecutionKey(scope) + ':last-stop', { strict: true });
      return { sources, registration: renewalRegistration(entry.path, registration.registeredAt), stop: stop?.id ?? null };
    };
    assertCurrent();
    const baseline = context();
    const request = { project, stack, sources: baseline.sources };
    const { watch, head } = await this.orchestrator.inspectSourceGroup(request);
    const draft = { ...watch, project, stack, registration: baseline.registration, stop: baseline.stop,
      previous, current, savedStart, currentStart, parent: prior?.at(-1)?.digest ?? null };
    const decision = { ...draft, digest: renewalDigest(draft) };
    const sourceRenewals = [...(prior ?? []), decision];
    sourceRenewalBase(sourceRenewals, scope, currentStart, baseline);
    const verify = () => {
      assertCurrent();
      if (!isDeepStrictEqual(context(), baseline) || !isDeepStrictEqual(this.infrastructurePolicy(project, stack)?.sourceRenewals, prior))
        throw Error('Source registration, stop or renewal changed');
    };
    verify();
    return async () => {
      verify();
      const accepted = await this.orchestrator.commitSourceRenewal({ ...request, head, decision });
      if (!isDeepStrictEqual(accepted, decision)) throw Error('Unconfirmed source renewal');
      verify();
      this.renewPreservedStart(scope, savedStart, currentStart, sourceRenewals);
    };
  }

  private renewPreservedStart(scope: RuntimeStackScope, previous: string, current: string, sourceRenewals?: SourceRenewal[]) {
    this.daemonStateStore.kvUpdateSync<{ mode: 'preserve'; review: string; sourceRenewals?: SourceRenewal[] }>(
      this.infrastructurePolicyKey(scope.project, scope.stack), held => {
        if (held?.mode !== 'preserve' || held.review !== previous ||
            !isDeepStrictEqual(held.sourceRenewals, sourceRenewals && sourceRenewals.length > 1 ? sourceRenewals.slice(0, -1) : undefined))
          throw Error('Preserved start changed during revalidation');
        return { mode: 'preserve', review: current, ...(sourceRenewals && { sourceRenewals }) };
      });
  }

  private async reviewStackStartIntent(project: string, stackName: string, options: StackStartOptions = {}, context: {
    retained?: RuntimeRestartStack | undefined; prepare?: boolean;
    prior?: { digest: string; start?: string };
    checkout?: (planned: CheckoutChange['planned']) => Promise<CheckoutPlan['observed']>;
    stoppedCheckout?: (definition: InfrastructureDefinition) => Promise<CheckoutPlan['observed']>;
    remoteSource?: Awaited<ReturnType<ProjectService['preparedRemoteRelease']>>;
    gatewayPair?: GatewayPairReview;
    directPreview?: { serving: string; pair: import('../shared/dto/project.js').DirectGatewayPair };
    previewGatewayLua?: import('../infrastructure/config-payload.js').ConfigFile[];
    /** Only the caller's current inspection; never cached between preparations or starts. */
    installation?: Awaited<ReturnType<ProjectService['installedRelease']>> | undefined;
  } = {}): Promise<StackStartReview> {
    const { retained, prepare = false } = context;
    if (context.installation && (!retained || prepare)) throw Error('A verified installation belongs to one retained restart capture');
    if (options.infrastructure !== undefined && options.infrastructure !== 'preserve') throw Error('Start review requires infrastructure=preserve');
    if (options.workingTree && options.release) throw Error('Select either a release or the working tree');
    const report: StackStartReview = { protocol: 1, project, stack: stackName, infrastructure: 'preserve', checkedAt: new Date().toISOString(),
      digest: null, targets: [], deferred: ['Application startup and application health; framework setup and migrations are forbidden in preserve mode'] };
    let candidate: string | undefined;
    try {
      const placement = context.remoteSource || retained ? undefined : this.placement(project, stackName);
      if (placement) await this.verifyPendingPlacementHistory({ project, stack: stackName }, placement);
      const active = placement?.selected;
      if (active && (options.workingTree || (options.release && options.release !== active.release))) throw Error('Start review must use the selected immutable remote release');
      const remote = context.remoteSource ?? (active ? await this.preparedRemoteRelease(project, stackName, active.release, active.prepared) : undefined);
      const config = remote?.opened.config ?? this.getLoadedConfig(project);
      if (!config) throw Error('Project configuration is not loaded');
      const stack = remote?.opened.stackConfig ?? this.resolveStack(config, project, stackName);
      if (!stack) throw Error('Stack is not declared');
      if (!remote) this.assertStartAuthority({ project, stack: stackName }, stack);
      const local = stack.type === 'local' && !stack.managedOrigin;
      const prior = local ? this.localSelection(project, stackName).read().release : null;
      const id = remote?.receipt.release ?? options.release ?? (options.workingTree ? undefined : prior?.id);
      if (local) candidate = id;
      report.selection = id ? { release: id, ...(remote && { preparedSource: remote.receipt.digest, nodeId: remote.receipt.nodeId }) } : { workingTree: true };
      const release = remote?.admitted ?? (retained ? await this.retainedRelease(project, stackName, stack, retained)
        : id ? await this.admitRelease(project, stackName, stack, config, id, 'check') : null);
      if (placement && !active) await this.verifyRegisteredStartSource(project, placement, release);
      if (!release && stack.release?.mode === 'required') throw Error('A verified release is required');
      if (release && prior && prior.id === id && prior.manifestSha256 !== release.manifestSha256) throw Error('Selected release changed');
      const installation = local && release ? context.installation ?? await this.installedRelease(project, stackName, stack, config, release, prepare, undefined, undefined, undefined, retained) : undefined;
      const entries = installation?.entries ?? this.resolveStackApps(stack, config);
      if (retained && !isDeepStrictEqual(entries.map(restartLaunchIntent), retained.entries.map(restartLaunchIntent)))
        throw Error('Prepared release entries differ from the retained configuration');
      for (const entry of entries) assertApplicationInstances(entry);
      resolveStartupOrder(entries);
      const definitions = retained ? new Map(retained.declarations) : (release as AdmittedRelease | null)?.remoteDefinitions ?? this.preservationDefinitions(project, stackName, entries);
      // An independently registered external stack can still review its local bindings.
      // A generated allocation's container review belongs to its source controller.
      const applicationOnly = !ownsStackInfrastructure(stack) && stack.infrastructureOwnership === 'controller';
      const effective = applicationOnly ? undefined : mergeInferredInfrastructure(buildInfraFromRequirements(requirementsFromDefinitions(definitions)),
        installation?.infrastructure ?? mergeInfrastructure(config, stack));
      const normalized = normalizeInfraConfig(effective ?? {}, createDefaultRegistry());
      const requirements = { ...normalized };
      if (!applicationOnly) for (const definition of definitions.values()) Object.assign(requirements, definition.omnitronConfig?.infrastructure);
      const hostRequired = Object.entries(requirements).some(([name, requirement]) => {
        const binding = bindService(requirement, stack.serviceOverrides?.[name]);
        return binding.provisioning === 'bareMetal' || binding.provisioning === 'none';
      });
      if (hostRequired) {
        try {
          const { preservedHostNames } = await import('../infrastructure/host-preservation.js');
          if (!remote || !preservedHostNames(requirements, stack.serviceOverrides).length) throw Error();
        } catch {
          report.targets.push({ node: 'preflight', reason: 'A host resource has no verifiable native preservation identity' });
          return report;
        }
      }
      const environment = retained?.environment ?? await this.stackEnvFor(project, stackName, stack, entries.map(entry => entry.name));
      if (applicationOnly) {
        report.targets.push({ node: 'local', applicationOnly: true });
      } else if (stack.type === 'local') {
        const directory = this.registry.get(project)!.path;
        const infrastructure = context.stoppedCheckout
          ? await context.stoppedCheckout(await this.infraManager.planStackDefinition(project, stackName, stack, effective ?? {}, definitions, directory))
          : context.checkout
          ? await context.checkout(await this.infraManager.planStack(project, stackName, stack, effective ?? {}, definitions, directory))
          : await this.infraManager.reviewPreservation(project, stackName, stack, effective ?? {}, definitions, directory);
        report.targets.push({ node: 'local', infrastructure });
      } else {
        const services = await this.collectDeclaredServices(project, stack, config, { definitions });
        const { preservedHostNames } = await import('../infrastructure/host-preservation.js');
        const profiles = preservedHostNames({ ...requirements, ...services }, stack.serviceOverrides);
        if (profiles.length || hostRequired) {
          if (!remote || !profiles.length || remote.target.fingerprint !== remote.receipt.sshFingerprint)
            throw Error('Host bindings require a prepared source and its registered recipient');
          const { reviewHostBindings } = await import('../infrastructure/host-binding-review.js');
          const { receipt } = remote;
          reviewHostBindings({ project, stack: stackName, release: receipt.release, nodeId: receipt.nodeId,
            commit: receipt.commit, manifestSha256: receipt.manifestSha256, sshFingerprint: receipt.sshFingerprint },
          services, stack.serviceOverrides);
        }
        for (const { node } of resolveNodePlacements(stack, entries)) {
          const gateway = context.gatewayPair;
          const observation = await this.reviewNodeInfrastructure(node, mergeInfrastructure(config, stack) ?? {}, services,
            { project, stack: stackName, overrides: await this.resolveOverrideSecrets(project, stack.serviceOverrides) }, remote?.opened.sourceRoot ?? this.registry.get(project)!.path,
            gateway?.serving ?? context.directPreview?.serving ?? release?.staticsDir ?? undefined,
            remote?.target.managementIdentity, context.directPreview?.pair.targetTree, context.previewGatewayLua);
          const lua = observation.gatewayLua;
          if (!!context.previewGatewayLua !== !!lua || (lua && (gateway || lua.previousInfrastructure !== observation.digest)))
            throw Error('The recipient did not verify both gateway configurations');
          const preview = observation.gatewayPreview;
          if (context.directPreview && (!preview || preview.previousInfrastructure !== observation.digest ||
              preview.sourceTree !== context.directPreview.pair.sourceTree || preview.targetTree !== context.directPreview.pair.targetTree ||
              observation.gateway || gateway))
            throw Error('The recipient did not verify the serving gateway and projected launch');
          // This internal review can only produce a handoff ticket. The node
          // still requires its original route-specific digest for provisionStack.
          const infrastructure = gateway ? { ...observation,
            digest: retainedGatewayPair(observation, gateway.route, gateway.statics) }
            : lua ? { ...observation, digest: lua.infrastructure }
              : context.directPreview && preview ? { ...observation, digest: preview.infrastructure } : observation;
          const proofs = infrastructure.hostServices ?? [];
          if (!isDeepStrictEqual(profiles, proofs.map(proof => proof.name)) ||
              proofs.some(proof => typeof proof.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(proof.fingerprint)))
            throw Error('Recipient did not attest every private host binding');
          report.targets.push({ node: stackNodeKey(node.host, node.port ?? 9700), infrastructure });
        }
      }
      // Bind launch bytes as well as declarations; release installation verification binds the full payload closure.
      if (report.targets.length && report.targets.every(target => target.applicationOnly || target.infrastructure?.digest)) {
        const registration = this.registry.get(project)!;
        const material = preservedLaunchMaterial({ project, stack: stackName, registeredAt: registration.registeredAt, path: registration.path,
          definition: stack, entries: retained?.entries ?? entries, declarations: [...definitions], environment },
        release?.manifestSha256 ?? null, remote?.receipt.digest, entries);
        // A standalone keep-stop can outlive an owner rotation. A review from
        // before that stop or for the previous application runtime cannot resume it.
        const kept = remote && this.keptReleaseStop({ project, stack: stackName }, remote.receipt.digest);
        if (kept && remote) await this.verifyKeptRelease(kept, report, remote.admitted);
        report.digest = stackDefinitionFingerprint([...material,
          ...(kept ? [['stopped-release/v1', kept, remote?.admitted.ownerFingerprint]] : []),
          report.targets.map(target => [target.node, target.applicationOnly ? 'application-only' : target.infrastructure!.digest]),
        ]);
        if (context.prior && report.targets.length === 1 && report.targets[0]?.node === 'local' && report.targets[0].infrastructure?.digest)
          context.prior.start = stackDefinitionFingerprint([...material, [['local', context.prior.digest]]]);
      }
    } catch (error) {
      // Source errors may contain credential values. Evidence contains only reviewed fingerprints and controlled diagnostics.
      if ((context.checkout || context.stoppedCheckout) && error instanceof (await import('../infrastructure/existing-containers.js')).GatewayReviewRefused)
        throw error;
      if (error instanceof DeclarationRefreshRequired) {
        report.targets.push({ node: 'preflight', reason: error.message, refreshDeclarations: candidate ? { release: candidate } : {} });
      } else {
        report.targets.push({ node: 'preflight', reason: 'Complete launch and infrastructure preservation could not be verified. Check release preparation, current declarations and recipient capability.' });
      }
    }
    return report;
  }

  @RecoveryMutation()
  async startStack(
    projectName: string,
    stackName: string,
    opts?: StackStartOptions & { source?: StackStartSource },
    deployment?: string,
  ): Promise<IStackInfo> {
    this.assertDeploymentOwner({ project: projectName, stack: stackName }, deployment);
    this.migrations.assertIdle({ project: projectName, stack: stackName });
    if (this.resumingInstalled) throw new Error('An installed allocation is resuming');
    if (this.ownershipFrozen) throw new Error('Project ownership is frozen for backend transfer');
    const inFlightKey = `${projectName}/${stackName}`;
    if (this.stopsInFlight.has(inFlightKey)) throw new Error('This stack is stopping; wait for its acknowledgement');
    if (this.rereading?.has(projectName)) throw new Error('Project definitions are being updated; retry the start');
    if (opts?.workingTree && opts.release) throw new Error('Select either a release or the working tree');
    if (opts?.infrastructure !== undefined && !['reconcile', 'preserve'].includes(opts.infrastructure)) throw Error('Invalid infrastructure start mode');
    const batch = await this.readColdBatch();
    let cold: ColdStartPermit | null = null;
    if (batch) {
      const scope = { project: projectName, stack: stackName };
      const record = this.registry.get(projectName);
      const config = this.getLoadedConfig(projectName);
      const logical = record?.configuration ? { project: record.configuration.project, stack: record.configuration.stacks?.[stackName] ?? stackName } : scope;
      cold = await reviewedColdStart(path.dirname(path.dirname(this.daemonStateStore.dbPath)), batch, scope, record, config ? this.resolveStack(config, projectName, stackName)?.type : undefined,
        (opts?.source === 'boot' || opts?.source === 'auto-resume') && !opts?.release && !opts?.reinstall && !opts?.workingTree && !opts?.allowDirty && !opts?.infrastructure && !opts?.review, logical);
    }
    const policy = this.infrastructurePolicy(projectName, stackName);
    if (policy && opts?.infrastructure === 'reconcile' && (opts.source === 'boot' || opts.source === 'auto-resume'))
      throw Error('Automatic starts cannot expand preserved infrastructure authority');
    if (cold?.preservationRenewal) {
      if (!policy || policy.review !== cold.preservationRenewal.savedStart &&
          !(cold.direction === 'previous' && policy.review === cold.review))
        throw Error('Saved preservation policy differs from the reviewed native restart');
    } else if (cold && policy && policy.review !== cold.review) throw Error('Local update cannot expand an existing preserved infrastructure review');
    const mode = cold ? 'preserve' : opts?.infrastructure ?? policy?.mode ?? 'reconcile';
    const review = cold?.review ?? opts?.review ?? (mode === 'preserve' ? policy?.review : undefined);
    if (mode === 'preserve' && (!review || !/^[a-f0-9]{64}$/.test(review)))
      throw Errors.conflict(stackStartRefusals['infrastructure-review-required'], { reason: 'infrastructure-review-required' });
    if (opts?.review && mode !== 'preserve') throw Error('A preservation review cannot authorize reconciliation');
    const retained = cold ? (await this.retainedRestartConfiguration())?.stacks.find(value => value.project === projectName && value.stack === stackName) : undefined;
    if (cold && batch?.configuration && !retained) throw Error('Stack has no retained restart configuration');
    const infrastructure: StartInfrastructure = { mode, review: review ?? undefined, explicitReconcile: opts?.infrastructure === 'reconcile',
      ...(opts?.infrastructure === 'preserve' && opts.review && { explicitPreserve: true as const }),
      ...(deployment && { deploymentReview: deployment }), ...(cold && { cold }), ...(retained && { retained }) };
    const automatic = opts?.source === 'boot' || opts?.source === 'auto-resume';
    const selection = JSON.stringify([opts?.release, opts?.workingTree === true, opts?.reinstall === true, infrastructure, automatic]);
    this.assertDeploymentOwner({ project: projectName, stack: stackName }, deployment);
    const running = this.startsInFlight.get(inFlightKey);
    if (running) {
      this.logger.info(
        { project: projectName, stack: stackName },
        'This stack is already being started — joining the run in progress',
      );
      if (running.selection !== selection) throw new Error('Another stack start selected different launch code; retry after it completes');
      return running.promise;
    }

    this.migrations.assertIdle({ project: projectName, stack: stackName });
    const started = this.startStackOnce(
      projectName,
      stackName,
      opts?.source ?? 'unknown',
      opts?.allowDirty === true,
      opts?.release,
      opts?.reinstall === true,
      opts?.workingTree === true,
      infrastructure,
    ).finally(() => {
      this.startsInFlight.delete(inFlightKey);
    });
    this.startsInFlight.set(inFlightKey, { selection, promise: started });
    return started;
  }

  /**
   * One start of a stack, recorded however it ends.
   *
   * The row was written on the success path only — inside the `try` at the
   * end of `runStackStart` — so a start that was refused or failed left
   * nothing in the trail. Measured on the master 2026-09-23: 178 rows since
   * the trail began (2026-09-20 15:37Z), not one of them a failure, against
   * the log's eight operator starts that threw — five dirty-tree refusals
   * (09-22 04:37:24 … 08:27:49), a release refused for a failed gate
   * (15:12:41), «sample/test takes releases only» (15:32:43), and the
   * deployment of 21:19:02 that failed on 6 of 6 apps, followed at 21:20:37
   * by the redeploy the trail DID record, alone, as if it had been the only
   * attempt.
   *
   * Written as `stack.start.failed`, not as `stack.start` with a flag. Two
   * readers take every `stack.start` row as a deployment that happened —
   * `ReleaseRpcService.deployments` (the console's «last deployed») and
   * `lastDeployedAt` (the attestation freshness refusal) — and a refused
   * deployment is not one; filed under the same action it would become the
   * stack's «last deployment». Same shape as `node.upgrade.failed`.
   *
   * A remote stack that a restart re-attaches is left out both ways: it
   * deploys nothing, and the reconciler re-asks a node that does not answer
   * every few minutes — rows about looking, not about changing anything.
   */
  private async startStackOnce(
    projectName: string,
    stackName: string,
    source: StackStartSource,
    allowDirty: boolean,
    releaseId?: string,
    reinstall = false,
    workingTree = false,
    infrastructure?: StartInfrastructure,
  ): Promise<IStackInfo> {
    const known: StackStartKnown = { attach: false };
    try {
      return await this.runStackStart(projectName, stackName, source, allowDirty, releaseId, known, reinstall, workingTree, infrastructure);
    } catch (err) {
      if (!known.attach) {
        await this.audit?.record({
          action: 'stack.start.failed',
          resourceType: 'stack',
          resourceId: `${projectName}/${stackName}`,
          outcome: 'failed',
          error: err,
          details: {
            source,
            ...(infrastructure?.mode === 'preserve' ? { infrastructureMode: 'preserve', review: infrastructure.review }
              : infrastructure?.explicitReconcile ? { infrastructureMode: 'reconcile' } : {}),
            ...(known.type ? { type: known.type } : {}),
            ...((releaseId ?? known.release) ? { release: releaseId ?? known.release } : {}),
            ...(known.releaseManifestSha256 && { releaseManifestSha256: known.releaseManifestSha256 }),
            ...(known.nodeId && { nodeId: known.nodeId }),
            ...(known.commit !== undefined ? { commit: known.commit } : {}),
          },
        });
      }
      throw err;
    }
  }

  private async runStackStart(
    projectName: string,
    stackName: string,
    source: StackStartSource,
    allowDirty: boolean,
    releaseId: string | undefined,
    known: StackStartKnown,
    reinstall = false,
    workingTree = false,
    infrastructure?: StartInfrastructure,
  ): Promise<IStackInfo> {
    const route = this.placement(projectName, stackName);
    if (route?.selected && !this.remoteDeployments?.has(stackExecutionKey({ project: projectName, stack: stackName })) &&
        this.pendingReleaseDeployment(projectName, stackName, route))
      throw Error('An unconfirmed release deployment owns this stack. Use its deployment review to continue or check the return release');
    const automaticAttachment = source === 'boot' || source === 'auto-resume';
    if (route && !route.selected && !automaticAttachment && (!releaseId || allowDirty || workingTree))
      throw Error('Restored placement requires an explicitly verified immutable release before deployment');
    if (route?.selected && (workingTree || allowDirty || (releaseId && releaseId !== route.selected.release)))
      throw Error('This remote stack is bound to a different immutable release; review a new placement first');
    const bound = route?.selected && !automaticAttachment ? await this.preparedRemoteRelease(projectName, stackName, route.selected.release, route.selected.prepared) : undefined;
    const config = bound?.opened.config ?? (route?.selected ? this.placementConfiguration(projectName, stackName, route) :
      infrastructure?.mode === 'preserve' ? this.getLoadedConfig(projectName) : await this.loadProjectConfig(projectName));
    if (!config) throw Error('Project configuration must be loaded before preservation');
    for (const entry of config.apps) assertApplicationInstances(entry);
    const stackConfig = route?.selected ? config.stacks?.[stackName] : this.resolveStack(config, projectName, stackName);
    if (!stackConfig) throw new Error(`Stack '${stackName}' not found in project '${projectName}'`);
    if (route) this.placementRecipient((route.selected ?? route.origin).nodeId, route.selected ?? route.origin);
    if (route && !automaticAttachment) await this.verifyPlacementDonor({ project: projectName, stack: stackName }, route);
    known.type = stackConfig.type;
    ownsStackInfrastructure(stackConfig); // Reject ambiguous ownership before attachment, build, migration or provisioning.

    // A restart of this daemon re-attaches a remote stack; it never deploys
    // one. See `attachRemoteStack`.
    if (stackConfig.type !== 'local' && (source === 'boot' || source === 'auto-resume')) {
      known.attach = true;
      return this.attachRemoteStack(projectName, stackName, stackConfig, source);
    }
    this.assertStartAuthority({ project: projectName, stack: stackName }, stackConfig);
    const retained = route && !route.activated ? route.receipt.preservation : undefined;
    if (retained && (infrastructure?.mode !== 'preserve' || infrastructure.review !== retained.forward ||
        infrastructure.deploymentReview !== route?.sourceStop.deploymentReview || bound?.admitted.ownerFingerprint !== retained.owner))
      throw Error('The preserved placement requires its exact deployment, owner and start review');
    const scope = { project: projectName, stack: stackName };
    const kept = route?.selected && bound && source === 'operator' && infrastructure?.explicitPreserve &&
      !allowDirty && !reinstall && !workingTree && !infrastructure.cold && !infrastructure.deploymentReview &&
      releaseId === route.selected.release ? this.keptReleaseStop(scope, bound.receipt.digest) : undefined;
    if (route?.selected && route.from.nodeId === route.selected.nodeId)
      await this.checkReceiverStart(scope, route, kept?.ack.execution, kept ? 'stopped-release' : !!retained);

    let preservation: StackStartReview | undefined;
    if (infrastructure?.mode === 'reconcile' && !infrastructure.explicitReconcile && this.infrastructurePolicy(projectName, stackName, stackConfig))
      throw Errors.conflict(stackStartRefusals['infrastructure-review-required'], { reason: 'infrastructure-review-required' });
    if (infrastructure?.mode === 'preserve') {
      const renewal = infrastructure.cold?.preservationRenewal;
      const priorNative: { digest: string; start?: string } | undefined = renewal && { digest: renewal.previous };
      if (infrastructure.cold && infrastructure.retained) claimColdStart(this.daemonStateStore, infrastructure.cold);
      preservation = await this.reviewStackStartIntent(projectName, stackName, { infrastructure: 'preserve', ...(releaseId && { release: releaseId }), ...(workingTree && { workingTree: true }) }, {
        ...(priorNative && { prior: priorNative }),
        ...(bound && { remoteSource: bound }), retained: infrastructure.retained, prepare: Boolean(infrastructure.cold && infrastructure.retained),
      });
      if (!preservation.digest || preservation.digest !== infrastructure.review) {
        const reason = preservation.targets.some(target => target.refreshDeclarations) ? 'declarations-refresh-required' : 'infrastructure-review-changed';
        throw Errors.conflict(stackStartRefusals[reason], { reason });
      }
      if (infrastructure.cold) {
        if (stackConfig.managedOrigin) {
          if (!infrastructure.retained?.managedReceipts) throw Error('No retained release receipts for the managed allocation');
          const owner = await this.orchestrator.getExecutionOwnerRuntime?.();
          assertResidentApplicationRuntime(owner);
          const { verifyManagedBoot } = await import('../release/managed-restart.js');
          await verifyManagedBoot(path.dirname(path.dirname(this.daemonStateStore.dbPath)), infrastructure.cold.digest,
            infrastructure.retained, owner);
        }
        // A review can take time. Losing the persisted direction before the first effect revokes authority.
        const intent = await this.readColdBatch();
        if (!intent || intent.digest !== infrastructure.cold.digest || intent.direction !== infrastructure.cold.direction ||
          !['starting', 'verifying', 'restoring'].includes(intent.phase)) throw Error('The local update changed during stack start review');
        if (!infrastructure.retained) claimColdStart(this.daemonStateStore, infrastructure.cold);
        if (renewal) {
          if (!infrastructure.retained) throw Error('Renewal requires the exact retained next start');
          assertRenewalReceipt(renewal, preservation, priorNative?.start);
          // Restoration can follow either side of this atomic compare-and-swap.
          const held = this.infrastructurePolicy(projectName, stackName);
          if (!(intent.direction === 'previous' && held?.review === renewal.currentStart))
            this.renewPreservedStart(infrastructure.cold.scope, renewal.savedStart, renewal.currentStart);
        }
      } else this.setInfrastructurePolicy(projectName, stackName, preservation.digest);
    }

    // A release, when one is named — and a stack that takes nothing else.
    const local = stackConfig.type === 'local' && !stackConfig.managedOrigin;
    if ((workingTree || (releaseId && stackConfig.type === 'local')) && !local)
      throw new Error('Only an independently managed local stack can change its local release selection');
    const selector = local ? this.localSelection(projectName, stackName) : null;
    const prior = selector?.read();
    const requested = bound?.receipt.release ?? releaseId ?? (workingTree ? undefined : prior?.release?.id);
    let release: AdmittedRelease | null = null;
    if (requested) {
      known.release = requested;
      if (!bound && this.receiveRelease && releaseId && source === 'operator') await this.fetchMissingRelease(releaseId);
      release = bound?.admitted ?? (infrastructure?.retained ? await this.retainedRelease(projectName, stackName, stackConfig, infrastructure.retained)
        : await this.admitRelease(projectName, stackName, stackConfig, config, requested));
      if (!release) throw Error('Retained restart has lost its selected release');
      known.releaseManifestSha256 = release.manifestSha256;
      if (route) {
        const endpoint = route.selected ?? route.origin;
        const root = bound?.opened.sourceRoot ?? this.registry.get(projectName)!.path;
        const target = this.placementRecipient(endpoint.nodeId, endpoint);
        known.nodeId = endpoint.nodeId;
        const manifest = release.manifestSha256;
        // The source receipt also binds the registration and pinned recipient.
        // Only use installation paths for selection, never as launch evidence.
        const readPrepared = () => bound && !route.activated
          ? this.daemonStateStore.kvGetSync<PreparedApplications>(preparedApplicationsKey(bound.receipt.digest), { strict: true }) : null;
        const prepared = readPrepared();
        const recheck = async () => {
          await this.verifyPlacementDonor({ project: projectName, stack: stackName }, route);
          if (!isDeepStrictEqual(this.placement(projectName, stackName), route) || !isDeepStrictEqual(this.placementRecipient(endpoint.nodeId, endpoint), target))
            throw Error('Active release placement changed before deployment');
          if (bound) {
            const verified = await this.preparedRemoteRelease(projectName, stackName, requested, bound.receipt.digest);
            if (kept && (!isDeepStrictEqual(this.keptReleaseStop(scope, bound.receipt.digest), kept) ||
                verified.admitted.ownerFingerprint !== bound.admitted.ownerFingerprint))
              throw Error('The execution owner or application stop changed after review');
            if (kept) await this.checkReceiverStart(scope, route, kept.ack.execution, 'stopped-release');
            if (retained && verified.admitted.ownerFingerprint !== retained.owner)
              throw Error('The execution owner changed during preserved deployment');
            if (!isDeepStrictEqual(readPrepared(), prepared)) throw Error('Prepared installations changed before deployment');
          }
          else {
            const restored = await this.admitRelease(projectName, stackName, stackConfig, config, requested);
            await this.verifyRegisteredStartSource(projectName, route, restored);
            if (restored.manifestSha256 !== manifest) throw Error('The restored release manifest changed during admission');
          }
        };
        if (!bound) await recheck();
        release = { ...release, placement: { root, nodeId: endpoint.nodeId, target, recheck,
          ...(prepared !== null && { prepared }), provisioning: placementProvisionIntent(route) } };
      }
      if (prior?.release?.id === requested && prior.release.manifestSha256 !== release.manifestSha256)
        throw new Error('The selected release manifest changed on disk; restore its original bytes');
    } else if (stackConfig.release?.mode === 'required') {
      throw new Error(
        `${projectName}/${stackName} takes releases only: \`omnitron release build ${projectName} --for ${stackName}\`, ` +
          `then \`omnitron stack start ${projectName} ${stackName} --release <id>\`.`,
      );
    }

    // A remote deployment ships what is on DISK, so before anything is built
    // the disk has to be a commit.
    //
    // Measured over one night with three sessions in one checkout: an
    // automatic resume compiled somebody's half-finished edit, `main` failed
    // to build, and five artifacts of six went out under `Stack started`.
    // The hazard is not the operator typing the command — it is that every
    // master restart runs this path, and a restart happens for reasons
    // nobody chose: a crash, a laptop asleep, launchd. Four of them did so
    // that day.
    //
    // Local stacks are exempt on purpose. Compiling the working tree is what
    // a development stand is FOR — hot reload is that feature — and a rule
    // that refused there would be turned off within the hour.
    const projectForTree = this.registry.get(projectName);
    // Not only the project's own repository. The static bundle INLINES the
    // sources of the packages it links — the portal's vite alias resolves
    // prism and netron-browser to their `src` in another checkout — so an
    // uncommitted change there rides to the node inside `dist` while this
    // tree is spotless. The backends differ: their vendored
    // `@omnitron-dev/*` are replaced on the node by symlinks to the node
    // daemon's copy, so what was packed for them never runs.
    //
    // The list is derived from the mechanism, not written down:
    // `linkedSourceDirs` is the same function the staleness check uses to
    // decide what the bundle is built from.
    const treeInputs: string[] = [];
    if (projectForTree) {
      const treeRoot = bound?.opened.sourceRoot ?? projectForTree.path;
      treeInputs.push(treeRoot);
      const staticAbs = bound ? null : this.staticDirOf(stackConfig.infrastructure, treeRoot);
      if (staticAbs) {
        const { linkedSourceDirs } = await import('./bundle-builder.js');
        const pkgDir = staticAbs.replace(/\/[^/]+\/?$/, '');
        treeInputs.push(...linkedSourceDirs(pkgDir));
      }
    }
    const trees = projectForTree
      ? await describeWorkingTrees(treeInputs)
      : [
          {
            root: projectName,
            tree: { checked: false as const, why: `project '${projectName}' is not in the registry`, dirty: [] },
          },
        ];
    const tree = trees[0]?.tree ?? { checked: false as const, why: 'no tree to read', dirty: [] };
    known.commit = tree.checked ? (tree.head ?? null) : null;

    // With a release the disk has already been held to the release's commit
    // (`admitRelease`) — stricter than HEAD, and the artifacts are not built
    // from it at all.
    if (stackConfig.type !== 'local' && !release) {
      if (!allowDirty) {
        for (const { root, tree: t } of trees) {
          const refusal = refusalForDirtyTree(t, `${projectName}/${stackName}`);
          if (refusal) throw new Error(trees.length > 1 ? `${refusal}\n(in ${root})` : refusal);
        }
      } else if (tree.checked && tree.dirty.length > 0) {
        this.logger.warn(
          { project: projectName, stack: stackName, dirty: tree.dirty.length, head: tree.head },
          'Deploying a working tree that is not its commit — asked for with --allow-dirty',
        );
      }
      if (!tree.checked) {
        // Not a pass. The deployment goes on, because refusing every project
        // that is not a git checkout would be a rule about git rather than
        // about deployments — but the log says the check did not run.
        this.logger.warn(
          { project: projectName, stack: stackName, why: tree.why },
          'Could not tell whether the working tree matches its commit — shipping what is on disk',
        );
      }
    }

    const selected = release ? { id: release.id, manifestSha256: release.manifestSha256 } : null;
    const changing = !!selector && !isDeepStrictEqual(prior?.release, selected);
    const mounted = artifactVolumeBindings(mergeInfrastructure(config, stackConfig));
    if (mounted.length && (!local || !release || !ownsStackInfrastructure(stackConfig)))
      throw Error('Artifact volumes require a selected release on an independently owned local stack');
    const installation = mounted.length && release
      ? await this.installedRelease(projectName, stackName, stackConfig, config, release, !preservation, undefined, undefined, undefined, infrastructure?.retained) : undefined;
    const entries = installation?.entries ?? (local && release ? infrastructure?.retained
      ? (await this.installedRelease(projectName, stackName, stackConfig, config, release, !preservation, undefined, undefined, undefined, infrastructure.retained)).entries
      : await this.installedEntries(projectName, stackName, stackConfig, config, release, !preservation) : undefined);
    const automatic = source === 'boot' || source === 'auto-resume';
    let localMembershipChanged = false;
    if (local) {
      const target = entries ?? this.resolveStackApps(stackConfig, config);
      const plan = await this.checkLocalOwner(projectName, stackName, target, changing, automatic);
      // A changed immutable mount may not reach Docker before the ordinary owner stop fence.
      if (mounted.length && changing && plan.phase !== 'stopped')
        throw new LocalReleaseStopRequired('Stop this local stack before changing its immutable artifact volumes');
      const names = new Set(target.map(entry => ProjectService.handleKey(projectName, stackName, entry.name)));
      localMembershipChanged = plan.apps.some(app => !names.has(app.name));
      if (automatic && plan.phase !== 'running')
        throw new Error('The selected local stack is fenced; an explicit start must recover or roll back the selection');
      // A crash after unpublication can leave resume enabled. Do not create
      // missing infrastructure if the host no longer confirms the listener's owner.
      if (automatic && !preservation && ownsStackInfrastructure(stackConfig))
        await new HostIngressService().retainedOrigin(scope);
    }
    const stateKey = `${projectName}/${stackName}`;
    const existing = this.stackStates.get(stateKey);
    // Not for a release: putting a release onto a running stack is the point.
    const completedLocalStart = stackConfig.type === 'local' && existing?.startedAt != null &&
      (existing.status === 'degraded' || existing.status === 'error');
    if ((existing?.status === 'running' || completedLocalStart) && !changing && !localMembershipChanged && (!release || local)) {
      // `running` is a claim about the past, and nothing revises it when the
      // apps underneath fall over — so this short-circuit used to hand the
      // operator a stack it had not touched. `toStackInfo` reads live
      // orchestrator statuses, which means the very response we returned
      // already said how many apps were up; nothing compared the two halves.
      // Observed on the dev stand with all six apps dead: `stack start`
      // printed "Stack acme/dev started — 0/6 apps online", exited 0, and
      // started nothing. Ask what is actually online before believing it.
      //
      // And ask the machine that runs them. `toStackInfo` reads THIS
      // daemon's orchestrator, which lists none of a remote stack's
      // applications because they run on the node — so `down` was all six,
      // every time, and this short-circuit could never fire for a remote
      // stack. Measured 2026-09-22: six occurrences, every one of them
      // `down: [main, storage, quotes, payments, messaging, geo]` against
      // a node where all six were online with pids and uptimes to show for
      // it. Each fell through to a full deployment of a stack that needed
      // nothing — which is most of the «four master restarts, four full
      // redeploys, twenty-four application restarts» that `decideRedeploy`
      // was written to stop. Same reader, same mistake, third caller: see
      // `getStackStatus` and `withRemoteAppStatuses`, which is what this
      // now goes through. For a local stack it changes nothing — the
      // wrapper returns the info untouched.
      const current = await this.withRemoteAppStatuses(
        projectName,
        this.toStackInfo(projectName, stackName, stackConfig),
      );
      const down = current.apps.filter((a) => a.status !== 'online');
      if (down.length === 0 && !current.notUp?.length && !preservation && !infrastructure?.explicitReconcile) {
        if (existing) existing.status = 'running';
        this.logger.warn({ project: projectName, stack: stackName }, 'Stack already running');
        return current;
      }
      this.logger.warn(
        { project: projectName, stack: stackName, down: down.map((a) => a.name) },
        'Stack is marked running but some of its apps are not — starting them',
      );
      // Fall through. Starting is idempotent for the apps still up:
      // `startAppInternal` returns the existing handle for an online app.
      this.stackStates.delete(stateKey);
    }
    // Reset stale "starting" state (daemon may have restarted mid-launch)
    if (existing?.status === 'starting') {
      this.logger.warn({ project: projectName, stack: stackName }, 'Resetting stale "starting" state');
      this.stackStates.delete(stateKey);
    }

    this.logger.info({ project: projectName, stack: stackName, type: stackConfig.type }, 'Starting stack');

    const state: StackRuntimeState = {
      project: projectName,
      stack: stackName,
      status: 'starting',
      config: stackConfig,
      startedAt: null,
      infraService: null,
    };
    this.stackStates.set(stateKey, state);

    this.emit('stack:starting', projectName, stackName, stackConfig.type);

    let reach: NodeReach | null = null;
    try {
      this.assertStackMutable(stackConfig.managedOrigin ?? scope);
      if (stackConfig.type === 'local') {
        const startMode = automatic ? 'automatic' : infrastructure?.explicitReconcile ? 'reconcile' : 'start';
        const enable = () => this.orchestrator.enableStackExecution(scope, { automatic });
        if (selector && prior) {
          const target = entries ?? this.resolveStackApps(stackConfig, config);
          await this.startLocalStack(projectName, stackName, stackConfig, config, target, async build => {
            await this.prepareLocalOwner(projectName, stackName, target, changing, build, () => {
              if (changing) selector.select(prior.revision, selected);
              else if (selector.read().revision !== prior.revision) throw new Error('Local release selection changed during admission');
            });
            await enable();
          }, release ? (names, files) => this.installedEntries(projectName, stackName, stackConfig, config, release, false, names, files) : undefined,
          installation ? async () => {
            const plan = await this.checkLocalOwner(projectName, stackName, target, changing);
            if (changing && plan.phase !== 'stopped') throw new LocalReleaseStopRequired('Artifact volume selection requires the owner stop fence');
            return (await this.installedRelease(projectName, stackName, stackConfig, config, release!, false, undefined, undefined, undefined, infrastructure?.retained)).infrastructure;
          } : undefined, preservation, startMode, infrastructure?.retained);
        } else {
          await this.startLocalStack(projectName, stackName, stackConfig, config, undefined, async build => {
            if (stackConfig.managedOrigin && preservation && !automatic)
              await this.reconcileManagedReturn(projectName, stackName, this.resolveStackApps(stackConfig, config), build, preservation);
            await enable();
          }, undefined, undefined, preservation, startMode, infrastructure?.retained);
        }
      } else {
        this.rememberStackTargets(projectName, stackName, stackConfig, config);
        reach = await this.startRemoteStack(projectName, stackName, stackConfig, config, release, reinstall, preservation,
          infrastructure?.explicitReconcile || !!route, infrastructure?.deploymentReview);
      }

      state.status = 'running';
      state.startedAt = Date.now();

      // Update registry with enabled stack
      this.updateEnabledStacks(projectName, stackName, true);
      if (infrastructure?.explicitReconcile) this.setInfrastructurePolicy(projectName, stackName, null, true);
      this.markPriorStopSuperseded(projectName, stackName);

      const info = this.toStackInfo(projectName, stackName, stackConfig);
      // What did not come up, said in the row. A boot at 12:14 UTC on
      // 2026-09-23 started sample/dev with payments and messaging errored and
      // recorded `outcome: ok, apps: 6`: the stack «started», two of its six
      // apps never did. For a local stack the apps are this daemon's; for a
      // remote one, what did not happen is a node that was skipped.
      const notUp =
        stackConfig.type === 'local'
          ? info.notUp ?? info.apps.filter((a) => a.status !== 'online').map((a) => `${a.name} (${a.status})`)
          : [
              ...(reach?.skipped ?? []).map((n) => `node ${typeof n === 'string' ? n : JSON.stringify(n)}`),
              ...(reach?.notReady ?? []).map((n) => `infrastructure on ${n}`),
            ];
      if (stackConfig.type === 'local') state.status = info.status;
      const outcome = notUp.length === 0 ? 'ok' : state.status === 'error' ? 'failed' : 'partial';
      if (outcome === 'ok') {
        if (route && !route.activated) new StackTargets(this.daemonStateStore)
          .activated({ project: projectName, stack: stackName }, route.receipt.digest);
        this.emit('stack:started', projectName, stackName, stackConfig.type, info.apps.length, info.nodes?.length ?? 0);
        this.logger.info({ project: projectName, stack: stackName, source }, 'Stack started');
      } else {
        this.emit('stack:error', projectName, stackName, notUp.join(', '));
        this.logger.warn({ project: projectName, stack: stackName, source, outcome, notUp }, 'Stack start incomplete');
      }
      // Recorded for every caller, and saying WHICH one. `source: 'unknown'`
      // is deliberate rather than a default of `'operator'`: a caller that
      // has not been taught to identify itself should be visible in the
      // trail, not quietly attributed to a person.
      //
      // The online count the RPC layer used to attach is gone on purpose —
      // it was measured AFTER this returned, by re-asking the node, so it
      // described a later moment than the row it sat in.
      await this.audit?.record({
        action: 'stack.start',
        resourceType: 'stack',
        resourceId: `${projectName}/${stackName}`,
        // Said, now that the other ending is recorded too (`startStackOnce`).
        outcome,
        // The commit, so the trail answers what went out and not only when.
        // A node's artifacts carry no revision (every app is version `0.0.1`
        // forever, and `BUNDLE.json` is excluded from the checksum and read
        // by nobody), so this row is the only place the two can be joined.
        details: {
          type: stackConfig.type,
          // How many the stack DECLARES. What a remote deployment reached is
          // a different number and now sits beside it: a row saying `apps: 6`
          // described a deployment whose only node could not be provisioned,
          // and nothing in it said so.
          apps: info.apps.length,
          ...(notUp.length > 0 ? { notUp: notUp.join(', ') } : {}),
          source,
          ...(preservation ? { infrastructureMode: 'preserve', review: preservation.digest }
            : infrastructure?.explicitReconcile ? { infrastructureMode: 'reconcile' } : {}),
          ...(reach ? { nodes: reach.nodes, reached: reach.reached } : {}),
          ...(reach && reach.skipped.length > 0 ? { skipped: reach.skipped } : {}),
          ...(reach && (reach.notReady?.length ?? 0) > 0 ? { notReady: reach.notReady } : {}),
          ...(tree.checked ? { commit: tree.head, dirty: tree.dirty.length } : { commit: null }),
          // Every tree the artifacts were built from, not only the project's:
          // the omni checkout's packages are vendored into them, and the
          // project's commit alone could not say which omni went out.
          // The release, when that is what went out: its id and the two
          // commits its artifacts were built from in clean clones. Flat,
          // because `scrubDetails` keeps facts and replaces a nested object
          // with `[object]` — measured on the first release deployed, whose
          // row said exactly that. Not the same as `trees` below, which
          // describes THIS master's disk: the artifacts came from the
          // release's omni, and the master's may have moved since.
          ...(release
            ? {
                release: release.id,
                releaseManifestSha256: release.manifestSha256,
                ...(known.nodeId && { nodeId: known.nodeId }),
                releaseProjectCommit: release.manifest.project.commit.slice(0, 8),
                releaseOmniCommit: release.manifest.omni.commit.slice(0, 8),
              }
            : {}),
          trees: trees.map(({ root, tree: t }) => ({
            repo: path.basename(root),
            ...(t.checked ? { commit: t.head ?? null, dirty: t.dirty.length } : { commit: null, why: t.why ?? null }),
          })),
        },
      });
      // For a remote stack, what did not come up is not in its app list — a
      // node skipped, infrastructure not up — so the answer says it too.
      return stackConfig.type !== 'local' && notUp.length > 0 ? { ...info, notUp } : info;
    } catch (err) {
      state.status = 'error';
      this.emit('stack:error', projectName, stackName, (err as Error).message);
      throw err;
    }
  }

  private declaredStopTargets(stack: IStackConfig, config: IEcosystemConfig): StackTarget[] {
    if (stack.type === 'local') return [];
    const apps = this.resolveStackApps(stack, config).map(app => app.name);
    return (stack.nodes ?? []).map(node => ({ host: node.host, port: node.port ?? 9700,
      applications: nodeApplicationNames(stack, node, apps).length > 0, ...(node.nodeId && { nodeId: node.nodeId }) }));
  }

  private stopRequest(scope: StackExecutionScope, node: StackTarget, keepInfrastructure = false): NodeStackStopRequest {
    if (this.clusterStop && !node.nodeId) throw new Error('A pinned recipient nodeId is required for clustered stack stop');
    return { ...scope, applications: node.applications, ...(keepInfrastructure && { keepInfrastructure: true }),
      ...(this.clusterStop && { audience: { clusterId: this.clusterStop.recipient.audience.clusterId, nodeId: node.nodeId! } }) };
  }

  private validateStopInventory(request: NodeStackStopRequest, result: NodeStackStopInventory): void {
    const handoff = request.applications && this.placement(request.project, request.stack)?.handoff;
    if (handoff && (result?.execution?.stack !== handoff.execution.stack || result.execution.project !== handoff.execution.project))
      throw Error('The receiver reported another active slot');
    if (result?.protocol !== 1 || result.project !== request.project || result.stack !== request.stack ||
        result.applications !== request.applications || !result.definition || !Array.isArray(result.containers) ||
        (request.applications ? !result.execution || !Array.isArray(result.execution.apps) : result.execution !== null)) {
      throw new Error('Invalid node stop inventory; update the recipient before stopping');
    }
    if (result.audience?.clusterId !== request.audience?.clusterId || result.audience?.nodeId !== request.audience?.nodeId) {
      throw new Error('Recipient did not confirm the required cluster and node identity');
    }
    if ((result.keepInfrastructure === true) !== (request.keepInfrastructure === true) ||
        (result.keepInfrastructure !== undefined && typeof result.keepInfrastructure !== 'boolean')) {
      throw new Error('Recipient did not confirm the requested infrastructure retention mode; update it before stopping');
    }
  }

  private async localStopInventory(scope: StackExecutionScope, stack: IStackConfig, execution: StackExecutionPlan, keepInfrastructure = false): Promise<NodeStackStopInventory> {
    // A cold application-only stop has no monitor to enumerate its containers.
    // Inspect the complete label-scoped inventory. Never feed it to teardown.
    if (keepInfrastructure && stack.type === 'local' && !stack.managedOrigin && ownsStackInfrastructure(stack) &&
        !this.infraManager.getInstance(scope.project, scope.stack)) {
      const config = this.getLoadedConfig(scope.project);
      const infrastructure = config && mergeInfrastructure(config, stack);
      if (infrastructure?.gateway || infrastructure?.services?.['gateway']) {
        const { existingContainerProbes } = await import('../infrastructure/existing-containers.js');
        const inventory = await existingContainerProbes.inventory(scope);
        if (inventory.retained || this.infraManager.getPortAllocation(scope.project, scope.stack) ||
            this.infraManager.getInstance(scope.project, scope.stack))
          throw Error('Cold checkout stop requires independent stable infrastructure ownership');
        if (inventory.containers.length) {
          if (!provisionedInventory(inventory.containers)) throw Error('Incomplete cold gateway container inventory');
          const definition = coldGatewayDefinition(scope, this.registry.get(scope.project), stack);
          return { ...scope, protocol: 1, applications: true, execution, definition, containers: inventory.containers,
            keepInfrastructure: true, coldGateway: true };
        }
      }
    }
    const containers = await this.infraManager.inspectStopContainers(scope.project, scope.stack, keepInfrastructure ? 'observe' : 'teardown');
    return { ...scope, protocol: 1, applications: true, execution, definition: stackDefinitionFingerprint(stack),
      containers, ...(keepInfrastructure && { keepInfrastructure: true }) };
  }

  async reviewStackStop(project: string, stack: string, keepInfrastructure = false) {
    if (typeof keepInfrastructure !== 'boolean') throw new Error('Invalid infrastructure retention mode');
    const scope = { project, stack };
    const key = stackExecutionKey(scope);
    const targets: StopReviewTarget[] = [];
    try {
      if (this.ownershipFrozen || this.resumingInstalled || this.startsInFlight.has(key) || this.stopsInFlight.has(key)) throw new Error('A lifecycle operation is active; wait and check again');
      if (this.clusterStop) {
        if (!this.clusterStop.election) throw new Error('Review this stop on the elected controller');
        await this.clusterStop.election.confirmStopAuthority();
      }
      const config = this.getLoadedConfig(project);
      if (!config) throw new Error('Project declarations are unavailable; refresh them before reviewing this stop');
      const declaration = this.stackStates.get(key)?.config ?? this.resolveStack(config, project, stack);
      if (!declaration) throw new Error(`Stack '${key}' not found`);
      const journal = new StackTargets(this.daemonStateStore);
      const { nodes } = journal.inspect(scope, this.declaredStopTargets(declaration, config));
      if (declaration.type === 'local') {
        try {
          if (this.clusterStop && !declaration.managedOrigin) throw new Error('Cluster stack stop requires an explicitly bound allocation');
          const inventory = declaration.managedOrigin
            ? await this.nodeStackStop.inspect({ ...declaration.managedOrigin, applications: true,
              ...(keepInfrastructure && { keepInfrastructure: true }),
              ...(this.clusterStop && { audience: this.clusterStop.recipient.audience }) })
            : await this.localStopInventory(scope, declaration, await this.orchestrator.inspectStackExecution(scope), keepInfrastructure);
          targets.push({ node: 'local', inventory });
        } catch (error) { targets.push({ node: 'local', reason: describeFailure(error) }); }
      } else if (!nodes.length) throw new Error('No remote allocation inventory is available');
      for (const node of nodes) {
        const endpoint = stackNodeKey(node.host, node.port);
        try {
          if (!this.slaveConnector) throw new Error('Node RPC is unavailable');
          const request = this.stopRequest(scope, node, keepInfrastructure);
          const inventory = await this.callStackTarget(scope, node, 'OmnitronProject', 'inspectNodeStackStop', request) as NodeStackStopInventory;
          this.validateStopInventory(request, inventory);
          targets.push({ node: endpoint, inventory });
        } catch (error) { targets.push({ node: endpoint, reason: describeFailure(error) }); }
      }
    } catch (error) { targets.push({ node: 'controller', reason: describeFailure(error) }); }
    return stackStopReview(scope, targets, keepInfrastructure);
  }

  @RecoveryMutation()
  async stopStack(projectName: string, stackName: string, review?: string, keepInfrastructure = false, admitMaintenance?: AdmitBackupWindow, deployment?: string): Promise<IStackInfo> {
    this.assertDeploymentOwner({ project: projectName, stack: stackName }, deployment);
    this.migrations.assertIdle({ project: projectName, stack: stackName });
    await this.requireNoColdBatch();
    this.assertDeploymentOwner({ project: projectName, stack: stackName }, deployment);
    this.migrations.assertIdle({ project: projectName, stack: stackName });
    if (typeof keepInfrastructure !== 'boolean') throw new Error('Invalid infrastructure retention mode');
    const key = stackExecutionKey({ project: projectName, stack: stackName });
    if (this.resumingInstalled) throw new Error('An installed allocation is resuming');
    if (this.ownershipFrozen) throw new Error('Project ownership is frozen for backend transfer');
    if (this.startsInFlight.has(key)) throw new Error('This stack is starting; finish or reconcile the start before stopping');
    const pending = this.stopsInFlight.get(key);
    if (pending && (review !== undefined || pending.keepInfrastructure !== keepInfrastructure)) throw new Error('A stop is already running; inspect its progress');
    if (pending) return pending.promise;
    if (review !== undefined && (typeof review !== 'string' || !/^[a-f0-9]{64}$/.test(review))) throw new Error('Invalid stack stop review');
    if (admitMaintenance && (!keepInfrastructure || !review)) throw Error('Maintenance requires an exact application-only stop review');
    const operation = this.stopStackOnce(projectName, stackName, review, keepInfrastructure, admitMaintenance, deployment).finally(() => this.stopsInFlight.delete(key));
    this.stopsInFlight.set(key, { keepInfrastructure, promise: operation });
    return operation;
  }

  private async stopStackOnce(projectName: string, stackName: string, review: string | undefined, keepInfrastructure: boolean, admitMaintenance?: AdmitBackupWindow, deployment?: string): Promise<IStackInfo> {
    const key = `${projectName}/${stackName}`;
    const config = await this.loadProjectConfig(projectName);
    const stackConfig = this.stackStates.get(key)?.config ?? this.resolveStack(config, projectName, stackName);
    if (!stackConfig) throw new Error(`Stack '${stackName}' not found`);
    const state = this.stackStates.get(key) ?? {
      project: projectName, stack: stackName, status: 'stopped' as StackStatus,
      config: stackConfig, startedAt: null, infraService: null,
    };
    this.stackStates.set(key, state);
    const progress: import('../shared/dto/project.js').StackStopProgress = {
      id: randomUUID(), phase: 'preparing', startedAt: new Date().toISOString(), nodes: [],
      ...(deployment && { deploymentReview: deployment }),
      ...(keepInfrastructure && { keepInfrastructure: true }),
    };
    const stopKey = `stack:${key}:last-stop`;
    // Until local admission passes, a stale retry must not erase the only
    // receipt able to authorize a retained checkout, including its return.
    const prior = keepInfrastructure && !deployment && !admitMaintenance && !this.clusterStop &&
      stackConfig.type === 'local' && !stackConfig.managedOrigin && !this.infraManager.getInstance(projectName, stackName)
      ? structuredClone(this.daemonStateStore.kvGetSync<StackStopProgress>(stopKey, { strict: true })) : null;
    let recorded = false;
    const persist = () => {
      this.daemonStateStore.kvUpdateSync<StackStopProgress>(stopKey, current => {
        if (!recorded && prior && !isDeepStrictEqual(current, prior))
          throw Error('The previous retained stop changed during review');
        if (progress.phase === 'stopped' && !keepInfrastructure)
          this.daemonStateStore.kvDeleteSync(this.infrastructurePolicyKey(projectName, stackName));
        return progress;
      });
      recorded = true;
    };
    if (prior?.phase !== 'stopped' || !prior.keepInfrastructure || prior.nodes?.length) persist();
    try {
      // Complete every read-only admission check before sending any stop.
      const prepared: Array<{ host: string; port: number; nodeId?: string; plan: NodeStackStopPlan; permit: StopPermit | undefined }> = [];
      const cluster = this.clusterStop;
      if (cluster && !cluster.election?.isLeader) throw new Error('Stack stop requires the elected controller of this cluster');
      let managedPlan: NodeStackStopPlan | null = null;
      let managedPermit: StopPermit | undefined;
      let targetsRevision: number | undefined;
      let localPlan: Awaited<ReturnType<OrchestratorService['inspectStackExecution']>> | null = null;
      if (stackConfig.type === 'local' && stackConfig.managedOrigin) {
        managedPlan = await this.nodeStackStop.prepare({ ...stackConfig.managedOrigin, applications: true,
          ...(keepInfrastructure && { keepInfrastructure: true }),
          ...(cluster && { audience: cluster.recipient.audience }) });
        managedPermit = cluster?.election?.authorizeStop(managedPlan);
      } else if (stackConfig.type === 'local') {
        if (cluster) throw new Error('Cluster stack stop requires an explicitly bound allocation');
        localPlan = await this.orchestrator.inspectStackExecution({ project: projectName, stack: stackName });
      }
      const scope = { project: projectName, stack: stackName };
      const localInventory = localPlan ? await this.localStopInventory(scope, stackConfig, localPlan, keepInfrastructure) : null;
      if (localInventory?.coldGateway && review === undefined)
        throw Error('A cold checkout gateway requires explicit review of the complete retained inventory');
      const declared = this.declaredStopTargets(stackConfig, config);
      const targetJournal = new StackTargets(this.daemonStateStore);
      if (!recorded && declared.length) persist();
      if (declared.length) targetJournal.remember({ project: projectName, stack: stackName }, declared);
      const targets = targetJournal.inspect({ project: projectName, stack: stackName });
      if (stackConfig.type !== 'local' && targets.nodes.length === 0) throw new Error('No remote allocation inventory is available; stop cannot be confirmed');
      if (targets.nodes.length) {
        if (!this.slaveConnector) throw new Error('Node RPC is unavailable; no remote stop has been sent');
        targetsRevision = targets.revision;
        progress.nodes = targets.nodes.map(node => ({
          node: stackNodeKey(node.host, node.port), ...(node.nodeId && { nodeId: node.nodeId }), outcome: 'checking',
        }));
        persist();
        for (const [index, node] of targets.nodes.entries()) {
          let plan: NodeStackStopPlan;
          try {
            const request = this.stopRequest(scope, node, keepInfrastructure);
            plan = await this.callStackTarget(scope, node, 'OmnitronProject', 'prepareNodeStackStop', request) as NodeStackStopPlan;
            this.validateStopInventory(request, plan);
            if (!plan.operationId) throw new Error('Invalid node stop plan');
            const permit = cluster?.election?.authorizeStop(plan);
            prepared.push({ ...node, plan, permit });
            if (permit && request.audience) progress.nodes[index]!.authority = { ...request.audience, epoch: permit.epoch };
          } catch (error) {
            progress.nodes[index]!.outcome = 'unknown';
            progress.nodes[index]!.reason = describeFailure(error);
            throw new Error(`Cannot prepare ${node.host}:${node.port}: ${describeFailure(error)}`, { cause: error });
          }
          progress.nodes[index]!.outcome = 'prepared'; persist();
        }
      }
      if (review !== undefined) {
        const actual: StopReviewTarget[] = [];
        if (managedPlan) actual.push({ node: 'local', inventory: managedPlan });
        if (localInventory) actual.push({ node: 'local', inventory: localInventory });
        for (const target of prepared) actual.push({ node: stackNodeKey(target.host, target.port), inventory: target.plan });
        if (stackStopReview(scope, actual, keepInfrastructure).digest !== review) throw new Error('Stack changed since review; inspect the current footprint before stopping');
      }
      // Losing this durable write refuses the operation before any effect.
      if (!recorded) persist();
      if (cluster) await cluster.election!.confirmStopAuthority();
      if (admitMaintenance) {
        if (!localPlan || prepared.length || cluster) throw Error('A local runtime update window requires a host-local application stack');
        progress.backupWindow = admitMaintenance();
      }
      this.updateEnabledStacks(projectName, stackName, false);
      if (keepInfrastructure) this.setInfrastructurePolicy(projectName, stackName, null);
      progress.phase = 'stopping'; progress.intentCommitted = true;
      persist();
      state.status = 'stopping';
      this.emit('stack:stopping', projectName, stackName);
      if (managedPlan) {
        const receipt = await this.nodeStackStop.execute({ ...stackConfig.managedOrigin!, operationId: managedPlan.operationId,
          ...(keepInfrastructure && { keepInfrastructure: true }), ...(managedPermit && { permit: managedPermit }) });
        if (receipt.authority) {
          progress.nodes.push({ node: 'local', outcome: 'stopped', operationId: receipt.operationId, observedAt: receipt.observedAt, authority: receipt.authority });
          persist();
        }
      } else if (localPlan && localInventory) {
        const owner = keepInfrastructure ? this.infraManager.getInstance(projectName, stackName) : null;
        const registration = owner ? this.registry.get(projectName) : null;
        const verifyRetained = async () => {
          const cold = localInventory.coldGateway && await this.localStopInventory(scope, stackConfig, localPlan, true);
          if (cold && (!cold.coldGateway || cold.definition !== localInventory.definition))
            throw Error('Retained gateway ownership changed during stop');
          const retained = cold ? cold.containers : await this.infraManager.inspectStopContainers(projectName, stackName);
          if (!isDeepStrictEqual([...retained].sort((a, b) => a.id.localeCompare(b.id)),
            [...localInventory.containers].sort((a, b) => a.id.localeCompare(b.id))))
            throw new Error('Retained stack infrastructure changed; inspect before confirming this application stop');
        };
        if (keepInfrastructure) {
          await owner?.holdForPreservation();
          await verifyRetained();
        }
        const stopped = await this.orchestrator.stopStackExecution({ operationId: progress.id, plan: localPlan });
        if (keepInfrastructure) {
          await verifyRetained();
          if (localInventory.coldGateway && !prepared.length && !owner && !deployment && !admitMaintenance) {
            if (stopped?.operationId !== progress.id || stopped.project !== scope.project || stopped.stack !== scope.stack ||
                stopped.revision !== localPlan.revision + 1)
              throw Error('Unconfirmed application ownership after the cold gateway stop');
            progress.retainedGatewaySha256 = retainedGatewayDigest(localInventory.definition, progress.id,
              stopped.revision, localInventory.containers);
          }
          if (!prepared.length && owner && registration && stopped?.operationId === progress.id &&
              stopped.project === scope.project && stopped.stack === scope.stack) {
            try {
              if (ownsStackInfrastructure(stackConfig)) {
                const binding = retainedDatabaseBinding(scope, progress.id, stopped.revision, registration, owner.getDefinition(), localInventory.containers);
                if (binding) progress.retainedDatabaseSha256 = binding.digest;
              }
            } catch {
              this.logger.warn(scope, 'Could not record a database backup binding for the completed application stop');
            }
          }
        } else await this.infraManager.teardownStack(projectName, stackName, localInventory.containers);
      }
      if (prepared.length) {
        const failures: string[] = [];
        for (const [index, target] of prepared.entries()) {
          const item = progress.nodes[index]!;
          item.outcome = 'stopping'; persist();
          try {
            const receipt = await this.callStackTarget(scope, target, 'OmnitronProject',
              'executeNodeStackStop', { project: projectName, stack: stackName, operationId: target.plan.operationId,
                ...(keepInfrastructure && { keepInfrastructure: true }),
                ...(target.permit && { permit: target.permit }) }, true) as NodeStackStopReceipt;
            if (receipt?.protocol !== 1 || receipt.operationId !== target.plan.operationId || receipt.project !== projectName ||
                receipt.stack !== stackName || receipt.outcome !== 'stopped' ||
                (receipt.keepInfrastructure === true) !== keepInfrastructure ||
                (keepInfrastructure && (!Array.isArray(receipt.keptContainers) || receipt.removedContainers?.length !== 0 ||
                  !isDeepStrictEqual([...receipt.keptContainers].sort(), target.plan.containers.map(c => c.id).sort()))) || (target.permit &&
                  (receipt.authority?.epoch !== target.permit.epoch || receipt.authority.nodeId !== target.plan.audience!.nodeId ||
                   receipt.authority.clusterId !== target.plan.audience!.clusterId))) throw new Error('Invalid node stop acknowledgement');
            item.outcome = 'stopped'; item.operationId = receipt.operationId; item.observedAt = receipt.observedAt;
            if (keepInfrastructure) {
              const inventory = provisionedInventory(target.plan.containers);
              if (!inventory && deployment) throw Error('Missing original container inventory for preserved deployment');
              // An owner restart can discard stopped handles. Only carry forward a
              // complete membership attested by the plan, receipt and active release.
              const apps = targets.placement?.confirmation?.apps.map(app => app.handle).sort();
              if (inventory && (deployment || (apps?.length && target.plan.execution?.phase === 'running' &&
                  isDeepStrictEqual(target.plan.execution.apps.map(app => app.name).sort(), apps) &&
                  isDeepStrictEqual(receipt.applications?.stopped.slice().sort(), apps)))) item.retainedInventory = inventory;
            }
            if (target.plan.execution && receipt.applications?.operationId === receipt.operationId &&
                receipt.applications.project === target.plan.execution.project && receipt.applications.stack === target.plan.execution.stack &&
                Number.isSafeInteger(receipt.applications.revision)) {
              item.definition = target.plan.definition;
              item.execution = { project: receipt.applications.project, stack: receipt.applications.stack, revision: receipt.applications.revision };
            }
          } catch (error) {
            item.outcome = 'unknown'; item.reason = describeFailure(error);
            failures.push(`${item.node}: ${item.reason}`);
          }
          persist();
        }
        if (failures.length) throw new Error(`Stack stop is unconfirmed on ${failures.join('; ')}`);
      }
      // Retained infrastructure is still owned here, including former placements.
      // A later full stop must retain the obligation to contact those nodes.
      if (!keepInfrastructure && targetsRevision !== undefined) new StackTargets(this.daemonStateStore)
        .confirmStopped({ project: projectName, stack: stackName }, targetsRevision);
      progress.phase = 'stopped'; progress.completedAt = new Date().toISOString(); persist();
      state.status = 'stopped'; state.startedAt = null;
      this.emit('stack:stopped', projectName, stackName, 'manual');
      return this.toStackInfo(projectName, stackName, stackConfig);
    } catch (error) {
      if (recorded) {
        progress.phase = 'failed'; progress.error = describeFailure(error); persist();
      }
      if (progress.intentCommitted) state.status = 'error';
      this.emit('stack:error', projectName, stackName, String(error));
      throw error;
    }
  }

  private rememberStackTargets(project: string, stack: string, definition: IStackConfig, config: IEcosystemConfig): void {
    const targets = resolveNodePlacements(definition, this.resolveStackApps(definition, config))
      .map(({ node, apps }) => ({ host: node.host, port: node.port ?? 9700, applications: apps.length > 0,
        ...(node.nodeId && { nodeId: node.nodeId }) }));
    new StackTargets(this.daemonStateStore).remember({ project, stack }, targets);
  }

  /**
   * What is running in this stack, asked of whoever is running it.
   *
   * For a remote stack that is the node. This counted `this.orchestrator
   * .list()` — the MASTER's process table — which lists none of a remote
   * stack's applications, so `stack runtime sample test` answered
   * `totalApps: 0, onlineApps: 0, connectedNodes: 0` while `stack status`
   * listed six apps online from the same node, three times in three seconds
   * (measured 2026-09-22). The JSON surface is the one a script and a
   * dashboard read.
   *
   * The sibling readers were taught this already — `listStacks`, `getStack`
   * and `startStack` all pass through `withRemoteAppStatuses`, and the
   * comment beside one of them names the same symptom: «only 0/6 apps came
   * online» about six that were running. The fix reached three callers of
   * four.
   */
  async getStackStatus(projectName: string, stackName: string): Promise<StackRuntime> {
    const stateKey = `${projectName}/${stackName}`;
    const state = this.stackStates.get(stateKey);

    const config = this.getLoadedConfig(projectName);
    const stacks = config ? this.resolveStacks(config, projectName) : {};
    const stackConfig = stacks[stackName] ?? state?.config;
    if (!stackConfig) throw new Error(`Stack '${stackName}' not found`);

    const observed = stackConfig.type === 'local'
      ? { info: await this.withRemoteAppStatuses(projectName, this.toStackInfo(projectName, stackName, stackConfig)), answered: 1 }
      : await this.askNodes(projectName, this.getStack(projectName, stackName));
    const { info, answered } = observed;
    return {
      name: stackName,
      type: stackConfig.type,
      status: info.status,
      ...(info.health && { health: info.health }),
      ...(info.notUp?.length && { notUp: info.notUp }),
      totalApps: info.apps.length,
      onlineApps: info.apps.filter(app => app.status === 'online').length,
      totalNodes: stackConfig.type === 'local' ? 1 : stackConfig.nodes?.length ?? 0,
      connectedNodes: answered,
      totalCpu: info.apps.reduce((sum, app) => sum + (app.cpu ?? 0), 0),
      totalMemory: info.apps.reduce((sum, app) => sum + (app.memory ?? 0), 0),
      syncSummary: stackConfig.type === 'local' ? null : summariseSync(this.nodesWithSync(stackConfig)),
    };
  }

  /**
   * Each configured node paired with what it last said about its own
   * replication — the input the summary is counted from.
   *
   * Matching is by `host` and effective `port`, the same rule the node list
   * below uses; a node with no connection contributes `null`, which the
   * summary reads as «not heard from» rather than «nothing pending».
   */
  private nodesWithSync(stackConfig: IStackConfig): Array<{
    role: string;
    syncStatus: ISyncStatus | null;
  }> {
    const connections = this.slaveConnector?.getConnections() ?? [];
    return (stackConfig.nodes ?? []).map((node) => {
      const port = node.port ?? 9700;
      const conn = connections.find((c) => c.host === node.host && c.port === port);
      return { role: node.role, syncStatus: conn?.syncStatus ?? null };
    });
  }

  /** Inspect an administrator-approved detached source without changing the registered launch configuration. */
  private async inspectRemoteReleaseSource(project: string, name: string, releaseId: string, input: RemoteReleaseSourceInput, saved?: PreparedRemoteSourceRecord,
    observeSource?: (opened: Awaited<ReturnType<typeof import('../release/remote-source.js').openRemoteReleaseSource>>) => void) {
    const { openRemoteReleaseSource } = await import('../release/remote-source.js');
    const baseline = () => this.registeredRemoteScope(project, name);
    const before = baseline();
    if (!this.releaseRecipient) throw Error('Registered recipient proof unavailable');
    const target = this.releaseRecipient(input.nodeId);
    if (saved && (before.fingerprint !== saved.registration || saved.recipient !== target.pin))
      throw Error('Prepared stack registration or recipient changed; prepare it again');
    const opened = await openRemoteReleaseSource(before.registration, name, releaseId, input, target);
    observeSource?.(opened);
    const admitted = await this.admitRelease(project, name, opened.stackConfig, opened.config, releaseId, 'check',
      { ...opened, fingerprint: target.fingerprint, registeredStack: before.stack });
    if (!admitted.remoteDefinitions) throw Error('Remote release has no verified application declarations');
    await opened.verifyTree();
    if (baseline().fingerprint !== before.fingerprint || !isDeepStrictEqual(this.releaseRecipient(input.nodeId), target))
      throw Error('Registered stack or recipient changed during release source admission');
    const evidence = { protocol: 1 as const, project, stack: name, release: releaseId, manifestSha256: admitted.manifestSha256,
      commit: admitted.manifest.project.commit, declarationsSha256: input.declarationsSha256, nodeId: input.nodeId, sshFingerprint: target.fingerprint };
    // Never put resolved configuration, environment values or credentials into the source receipt.
    const digest = stackDefinitionFingerprint(['omnitron/remote-release-source/v1', evidence, before.fingerprint, target.pin,
      opened.sourceRoot, opened.storeRoot, opened.config, opened.stackConfig, [...admitted.remoteDefinitions].map(([app, definition]) =>
        [app, definition.requires, definition.omnitronConfig])]);
    const record: PreparedRemoteSourceRecord = { input, release: releaseId, registration: before.fingerprint, recipient: target.pin };
    return { receipt: { ...evidence, digest } satisfies PreparedRemoteReleaseSource, opened, admitted, record, target };
  }

  private preparingReleases = 0;
  private retryingInstallation = false;

  /** Covers the interval after Files finishes, including the wait for the remote owner. */
  get activeReleasePreparationCount(): number { return this.preparingReleases ?? 0; }

  @RecoveryMutation()
  async prepareRemoteReleaseSource(project: string, stack: string, release: string, input: RemoteReleaseSourceInput, fileTransferId?: string): Promise<import('../shared/dto/project.js').RemoteReleasePreparationResult> {
    if (this.retryingInstallation) throw Error('An installation retry is in progress');
    this.preparingReleases = this.activeReleasePreparationCount + 1;
    try {
      return await this.prepareRegisteredRelease(project, stack, release, input, fileTransferId);
    } finally {
      this.preparingReleases--;
    }
  }

  async reviewGatewayPreparation(request: GatewayPreparationReviewRequest) {
    return this.withReviewedPublication(request, true, (check, serving) =>
      this.resumeGatewayPreparation(request, check, serving, async review => ({ gatewayReview: review })));
  }

  @RecoveryMutation()
  async retryPublishedApplications(request: RetryPublishedApplicationsRequest): Promise<RemoteReleasePreparationResult> {
    const { project, stack, release, input, fileTransferId, predecessorAttemptId, commit, review, gatewayReview } = request;
    const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    if (!digest(review) || (gatewayReview !== undefined && !digest(gatewayReview)))
      throw Error('Expected an exact reviewed installation refusal');
    return this.withReviewedPublication(request, gatewayReview !== undefined, (check, serving) => {
      if (gatewayReview !== undefined) {
        return this.resumeGatewayPreparation(request, check, serving, async (observed, issue) => {
          if (gatewayReview !== observed) throw Error('Gateway preparation review changed');
          return issue(review);
        });
      }
      return this.prepareRegisteredRelease(project, stack, release, input, fileTransferId,
        { predecessorAttemptId, fileTransferId, commit, review, check });
    });
  }

  private async withReviewedPublication<T>(request: GatewayPreparationReviewRequest, gateway: boolean,
    work: (check: () => void, serving: string) => Promise<T>): Promise<T> {
    const { project, stack, release, input, fileTransferId, predecessorAttemptId, commit } = request;
    const scope = { project, stack };
    const uuid = (value: string) => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
    if (!uuid(fileTransferId) || !uuid(predecessorAttemptId) || !isGitOid(commit) ||
        !input || (gateway && (input.stageGatewayLua !== true || input.stageDirectGateway !== true)) ||
        Object.keys(input).some(key => !['storeRoot', 'sourceRoot', 'nodeId', 'manifestSha256', 'declarationsSha256', 'stageDirectGateway', 'stageGatewayLua'].includes(key)))
      throw Error('Expected an exact reviewed installation refusal');
    if (this.activeReleasePreparationCount) throw Error('Release preparation is in progress');
    this.retryingInstallation = true;
    this.preparingReleases = 1;
    try {
      const placement = this.placement(project, stack);
      const selected = placement?.selected, confirmation = placement?.confirmation;
      if (!placement?.activated || !selected || !confirmation || selected.nodeId !== input.nodeId ||
          confirmation.nodeId !== selected.nodeId || confirmation.id !== selected.release ||
          confirmation.manifestSha256 !== selected.manifestSha256 || !confirmation.apps.length ||
          selected.release === release || selected.manifestSha256 === input.manifestSha256)
        throw Error('A distinct confirmed serving placement is required for an installation retry');
      const check = () => {
        this.migrations.assertIdle(scope);
        this.nodeStackStop.assertMutable(scope);
        const current = this.placement(project, stack);
        if (this.ownershipFrozen || this.resumingInstalled || this.reconcilingStacks || this.nodeStackStop.busy ||
            this.startsInFlight.size || this.stopsInFlight.size || this.rereading?.size ||
            !current?.activated || !isDeepStrictEqual(current.selected, selected) ||
            current.receipt.digest !== placement.receipt.digest || !isDeepStrictEqual(current.confirmation?.apps, confirmation.apps))
          throw Error('The serving placement changed during installation review');
      };
      check();
      const attempts = (await this.listRemoteReleasePreparations(scope)).filter(row =>
        row.fileTransferId === fileTransferId || row.attemptId === predecessorAttemptId || row.predecessorAttemptId === predecessorAttemptId);
      const [prior] = attempts;
      if (attempts.length !== 1 || !prior || !(gateway ? prior.gatewayReviewable : prior.retryableInstallation) ||
          prior.attemptId !== predecessorAttemptId ||
          prior.fileTransferId !== fileTransferId || prior.release !== release || prior.nodeId !== input.nodeId ||
          prior.manifestSha256 !== input.manifestSha256 || prior.state !== 'refused' || prior.reason !== installationRefusal)
        throw Error('No unique refused installation for this publication');
      check();
      return await work(check, stackDefinitionFingerprint([selected, placement.receipt.digest, confirmation.apps]));
    } finally {
      this.preparingReleases = 0;
      this.retryingInstallation = false;
    }
  }

  /** The only available write is a fresh private static publication. No installer,
   * selector switch or application start is reachable from this branch. */
  private async resumeGatewayPreparation<T>(request: GatewayPreparationReviewRequest, check: () => void, serving: string,
    use: (proof: string, issue: (review: string) => Promise<RemoteReleasePreparationResult>) => Promise<T>) {
    const { project, stack, release, input, fileTransferId, predecessorAttemptId, commit } = request;
    const { stageGatewayLua, stageDirectGateway, ...sourceInput } = input;
    const { verifiedReleasePublication } = await import('../files/files.rpc-service.js');
    const source = await this.inspectRemoteReleaseSource(project, stack, release, sourceInput);
    const { receipt, opened, admitted, record, target } = source;
    if (receipt.commit !== commit || !admitted.staticsDir || !stageGatewayLua || !stageDirectGateway)
      throw Error('Gateway recovery requires the original direct release');
    const { nodeId, manifestSha256 } = receipt;
    const identity = { project, stack, release, nodeId, manifestSha256, stageGatewayLua };
    const publication = () => ({ fileTransferId, storeRoot: input.storeRoot, commit,
      files: verifiedReleasePublication(this.daemonStateStore, fileTransferId, nodeId, target.registeredAt, release, manifestSha256) });
    const prior = gatewayRefusal(this.daemonStateStore, identity, record.registration, target.pin, predecessorAttemptId, publication());
    const context = await this.publicationContext(source, predecessorAttemptId, check, true);
    if (!context?.statics) throw Error('Gateway recovery requires the original static declaration');
    const { publisher, bundle, scope, applications, checkRegistration } = context;
    const directory = admitted.staticsDir;
    const verify = async () => {
      checkRegistration();
      const pairs = await this.deployer.verifyPublishedApplications(publisher, bundle, scope, applications, checkRegistration);
      const installed = await this.publicationReceipt(receipt, context, pairs);
      if (!installed.pair || pairs.some(item => !item.requestDirectory || !/^[a-f0-9]{64}$/.test(item.requestTreeSha256)))
        throw Error('Incomplete installed gateway application pairs');
      await opened.verifyTree();
      checkRegistration();
      return installed;
    };
    return this.deployer.underLease(publisher, 'review refused direct gateway', async () => {
      const installation = await verify();
      const observed = await this.deployer.reviewGatewayRefusal(publisher, bundle, gatewayStaticLinkName(project, stack),
        directory, prior.sealed ? undefined : { startedAt: prior.startedAt, finishedAt: prior.finishedAt });
      const seal = stackDefinitionFingerprint([installation.seal, observed.archive]);
      if (prior.sealed && prior.sealed !== seal) throw Error('The originally sealed installations or gateway archive changed');
      checkRegistration();
      const current = publication();
      if (gatewayRefusal(this.daemonStateStore, identity, record.registration, target.pin, predecessorAttemptId, current)
        .priorDigest !== prior.priorDigest) throw Error('Gateway refusal changed during review');
      const proof = stackDefinitionFingerprint(['omnitron/gateway-only/v1', prior.priorDigest, serving, seal, observed.proof]);
      return use(proof, async review => {
        checkRegistration();
        const attempt = beginPreparation(this.daemonStateStore, identity, record.registration, target.pin,
          { ...current, predecessorAttemptId, review, gateway: { review: proof, priorDigest: prior.priorDigest } }, fileTransferId);
        try {
          attempt.producer(opened.release, opened.storeRoot);
          attempt.publication(fileTransferId, current.files);
          const gateway = await this.deployer.stageDirectGateway(publisher, directory, bundle, observed.archive);
          if (gateway !== observed.archive.slice(0, 16) || (await verify()).seal !== installation.seal ||
              !isDeepStrictEqual(publication(), current)) throw Error('Gateway or paired installations changed before acceptance');
          checkRegistration();
          return this.retainPreparation(source, attempt, { ...installation, gateway }, fileTransferId, true);
        } catch (error) {
          attempt.refused('The reviewed gateway publication could not be confirmed');
          throw error;
        }
      });
    });
  }

  private async prepareRegisteredRelease(
    project: string, stack: string, release: string, input: RemoteReleaseSourceInput, fileTransferId?: string,
    retry?: { predecessorAttemptId: string; fileTransferId: string; commit: string; review: string; check: () => void },
  ): Promise<import('../shared/dto/project.js').RemoteReleasePreparationResult> {
    // Reject malformed scope before looking up a filesystem input.
    remoteReleaseSourceKey(project, stack, input?.manifestSha256);
    const { stageDirectGateway, stageGatewayLua, ...sourceInput } = input;
    if (stageGatewayLua !== undefined && (stageGatewayLua !== true || !stageDirectGateway || !fileTransferId))
      throw Error('Gateway Lua requires an explicit direct gateway publication');
    if (stageDirectGateway !== undefined && (stageDirectGateway !== true || !fileTransferId))
      throw Error('Gateway staging requires an explicit Files publication');
    const { assertReleaseId } = await import('../release/load.js');
    assertReleaseId(release);
    if (typeof input.nodeId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(input.nodeId)) throw Error('Invalid recipient node ID');
    const registration = this.registeredRemoteScope(project, stack).fingerprint, target = this.releaseRecipient?.(input.nodeId);
    if (!target) throw Error('Registered recipient proof unavailable');
    const { verifiedReleasePublication } = await import('../files/files.rpc-service.js');
    const scope = { project, stack }, identity = { ...scope, release, nodeId: input.nodeId, manifestSha256: input.manifestSha256,
      ...(stageGatewayLua && { stageGatewayLua: true as const }) };
    retry?.check();
    const claim = retry && { predecessorAttemptId: retry.predecessorAttemptId, commit: retry.commit, review: retry.review,
      fileTransferId: retry.fileTransferId, storeRoot: input.storeRoot,
      files: verifiedReleasePublication(this.daemonStateStore, retry.fileTransferId, input.nodeId, target.registeredAt, release, input.manifestSha256) };
    const attempt = beginPreparation(this.daemonStateStore, identity, registration, target.pin, claim, fileTransferId);
    let reason = 'The producer source, declarations or manifest could not be verified';
    let gatewayFailure: string | undefined;
    try {
      const inspected = await this.inspectRemoteReleaseSource(project, stack, release, sourceInput, undefined, opened => {
        if (!this.preparationCurrent(scope)(registration, input.nodeId, target.pin)) throw Error('Registered release preparation target changed');
        attempt.producer(opened.release, opened.storeRoot);
        if (fileTransferId !== undefined) {
          reason = 'Files could not confirm the selected publication for this manifest and recipient';
          const files = verifiedReleasePublication(this.daemonStateStore, fileTransferId, input.nodeId, target.registeredAt, release, opened.release.manifestSha256);
          attempt.publication(fileTransferId, files);
        }
        reason = 'The registered recipient did not admit this release';
      });
      // Only an administrator's completed Files publication can write an
      // installation. Reopening a source or reviewing a deployment stays read-only.
      let installation: Awaited<ReturnType<ProjectService['installPublishedApplications']>>;
      if (fileTransferId !== undefined) {
        if (retry && inspected.receipt.commit !== retry.commit) throw Error('Installation source revision changed');
        reason = installationRefusal;
        installation = await this.installPublishedApplications(inspected, attempt.attemptId, retry?.check, stageDirectGateway,
          stageGatewayLua && !retry ? seal => { gatewayFailure = seal; } : undefined);
      }
      reason = 'The verified source could not be retained under its registration';
      if (!this.preparationCurrent(scope)(registration, input.nodeId, target.pin)) throw Error('Registered release preparation target changed');
      return this.retainPreparation(inspected, attempt, installation, fileTransferId, stageGatewayLua);
    } catch (error) {
      if (reason === 'The registered recipient did not admit this release' && error instanceof Error && /\b(lease|fence)\b/i.test(error.message))
        reason = 'The recipient refused admission at the installation lease';
      attempt.refused(reason, gatewayFailure);
      throw error;
    }
  }

  private retainPreparation(inspected: Awaited<ReturnType<ProjectService['inspectRemoteReleaseSource']>>,
    attempt: ReturnType<typeof beginPreparation>, installation: Awaited<ReturnType<ProjectService['installPublishedApplications']>>,
    fileTransferId?: string, stageGatewayLua?: true) {
    this.rememberRemoteSource(inspected.receipt, inspected.record, () => {
      const digest = inspected.receipt.digest;
      if (installation) {
        installation.assertPrior?.();
        if (installation.pair) {
          const key = 'release:installations:' + digest;
          const previous = this.daemonStateStore.kvGetSync<string>(key, { strict: true });
          if (previous !== null && previous !== installation.pair) throw Error('The published installations changed under the same receipt');
          this.daemonStateStore.kvSetSync(key, installation.pair);
        }
        this.daemonStateStore.kvSetSync(preparedApplicationsKey(digest), installation.prepared);
        if (installation.gateway) this.daemonStateStore.kvSetSync(preparedGatewayKey(digest), installation.gateway);
        if (stageGatewayLua) {
          if (!installation.gateway) throw Error('No immutable direct gateway publication');
          this.daemonStateStore.kvSetSync(preparedModuleKey(digest), inspected.receipt.manifestSha256);
        }
      }
      attempt.preparedInTransaction(digest);
    });
    return fileTransferId ? { ...inspected.receipt, publication: { attemptId: attempt.attemptId, fileTransferId } } : inspected.receipt;
  }

  private async publicationTarget(node: import('../config/types.js').IStackNode, nodeId: string, target: ReleaseRecipient) {
    const admin = await this.targetForStackNode(node);
    if (node.nodeId !== nodeId || admin.host !== target.host || admin.expectedHostFingerprint !== target.fingerprint ||
        (admin.daemonPort ?? 9700) !== target.port || (admin.sshPort ?? 22) !== (target.sshPort ?? 22))
      throw Error('Installation route differs from the registered recipient');
    return admin;
  }

  private async enrolledPublisher(nodeId: string, target: ReleaseRecipient, admin: DeployTarget) {
    const { meshManagementIdentity } = await import('../cluster/mesh-link.js');
    if (meshManagementIdentity(nodeId, { host: admin.host, port: admin.sshPort ?? 22,
      username: admin.username ?? 'root', expectedHostFingerprint: target.fingerprint }) !== target.managementIdentity)
      throw Error('Application installation requires the enrolled management account');
    return { ...admin, registrationId: nodeId };
  }

  private async publicationContext(
    source: Awaited<ReturnType<ProjectService['inspectRemoteReleaseSource']>>, operationId: string,
    checkRetry?: () => void, stageDirectGateway?: true,
  ) {
    const { receipt, opened, admitted, target, record } = source;
    const { project, stack, nodeId, release, manifestSha256 } = receipt;
    const checkRegistration = () => {
      checkRetry?.();
      if (!this.preparationCurrent({ project, stack })(record.registration, nodeId, target.pin) ||
          !isDeepStrictEqual(this.releaseRecipient?.(nodeId), target))
        throw Error('Registered release preparation target changed');
    };
    const node = confirmReleaseRecipient(opened.stackConfig, nodeId, target);
    const admin = await this.publicationTarget(node, nodeId, target);
    checkRegistration();
    const bundle = await this.deployer.inspectInstalledBundle(admin);
    // Other recipients use the original transport during deployment. Never
    // copy or expand an archive as the SSH login in the preparation phase.
    if (!bundle.managed?.applicationAccount) {
      if (stageDirectGateway) throw Error('Gateway staging requires a managed recipient');
      if (checkRetry) throw Error('Installation retry requires the registered application account');
      return undefined;
    }
    const publisher = await this.enrolledPublisher(nodeId, target, admin);
    const apps = this.resolveStackApps(opened.stackConfig, opened.config);
    const [placement] = resolveNodePlacements(opened.stackConfig, apps);
    if (!placement || placement.node !== node || placement.apps.length !== apps.length)
      throw Error('Incomplete release application placement');
    const artifacts = deploymentArtifacts(admitted, placement.apps);
    if (artifacts.length !== apps.length) throw Error('Incomplete published application set');
    assertResidentApplicationRuntime(bundle.applicationRuntime);
    assertReleaseTarget(admitted.manifest.builtWith.target, bundle.applicationRuntime.target);
    const env = await this.stackEnvFor(project, stack, opened.stackConfig, apps.map(app => app.name));
    const listeners = new Map(requestOnlyArtifactOrigins(admitted.manifest, admitted.manifestSha256)
      .map(proof => [proof.app, proof]));
    const applications = artifacts.map((artifact, i) => {
      const configured = placement.apps[i]!;
      // An imported payload cannot carry its producer's listener privileges
      // into another consumer. Its ordinary installation is still admissible.
      const listener = configured.releaseFrom ? undefined : listeners.get(artifact.app);
      if (listener?.artifact.requestOnlyLaunch.file !== configured.requestOnlyEntry)
        throw Error('The declared request-only entry differs from the published application');
      return { artifact, nodeOptions: releaseOptionsForEnv({ ...configured.env, ...env[artifact.app] }),
        ...(listener && { requestOnly: { ...artifact, release: listener.origin, launch: listener.artifact.requestOnlyLaunch } }) };
    });
    if (checkRetry && (!applications.length || applications.length !== admitted.manifest.artifacts.length ||
        applications.some(item => !item.requestOnly)))
      throw Error('Installation retry requires paired origins for every published application');
    checkRegistration();
    const scope = { project, stack, operationId, releaseId: release, manifestSha256 };
    const accountDigest = stackDefinitionFingerprint(bundle.managed.applicationAccount);
    const runtime = stackDefinitionFingerprint(bundle.applicationRuntime);
    const statics = stageDirectGateway && this.staticDirOf(mergeInfrastructure(opened.config, opened.stackConfig), opened.sourceRoot);
    return { admin, publisher, bundle, scope, applications, checkRegistration, accountDigest, runtime, statics };
  }

  private async installPublishedApplications(
    source: Awaited<ReturnType<ProjectService['inspectRemoteReleaseSource']>>, operationId: string,
    checkRetry?: () => void, stageDirectGateway?: true, rejected?: (seal: string) => void,
  ): Promise<{ prepared: PreparedApplications; pair?: string; gateway?: string; assertPrior?: () => void } | undefined> {
    const context = await this.publicationContext(source, operationId, checkRetry, stageDirectGateway);
    if (!context) return undefined;
    const { admin, publisher, bundle, scope, applications, checkRegistration, statics } = context;
    const { opened, admitted } = source;
    const { digest, project, stack } = source.receipt;
    const readPrior = () => ({
      applications: this.daemonStateStore.kvGetSync<PreparedApplications>(preparedApplicationsKey(digest), { strict: true }),
      pair: this.daemonStateStore.kvGetSync<string>('release:installations:' + digest, { strict: true }),
    });
    const previous = readPrior();
    // Reopening the same publication must not keep allocating UUIDs when
    // its deterministic base was already occupied. Never scan for siblings.
    const prior = previous.applications;
    const pinned = previous.pair !== null || (prior && (applications.some(item => item.requestOnly) ||
      prior.members.some(member => member.requestDirectory !== undefined || member.requestTreeSha256 !== undefined ||
        /-[a-f0-9]{64}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(member.directory))));
    const assertPrior = () => {
      if (!isDeepStrictEqual(previous, readPrior()) || (pinned && !isDeepStrictEqual(source.record,
        this.daemonStateStore.kvGetSync<PreparedRemoteSourceRecord>(remoteReleaseSourceKey(project, stack, digest), { strict: true }))))
        throw Error('The retained publication changed during preparation');
    };
    if (pinned && !prior) throw Error('The paired installation has no retained application evidence');
    const recheck = () => { checkRegistration(); assertPrior(); };
    recheck();
    const sealed = pinned && prior
      ? await this.deployer.preparePublishedApplications(admin, bundle, scope, applications, recheck,
        { digest, applications: prior, pair: previous.pair })
      : await this.deployer.preparePublishedApplications(admin, bundle, scope, applications, recheck);
    recheck();
    const installation = await this.publicationReceipt(source.receipt, context, sealed);
    if (previous.pair !== null && previous.pair !== installation.pair)
      throw Error('The retained installation pair changed during preparation');
    let gateway: string | undefined;
    if (statics) {
      checkRegistration();
      if (!admitted.staticsDir) throw Error('No immutable static build for this release');
      const { GatewayPublicationRefused } = await import('../infrastructure/gateway-upload.js');
      try {
        gateway = await this.deployer.stageDirectGateway(publisher, admitted.staticsDir, bundle);
      } catch (error) {
        if (rejected && error instanceof GatewayPublicationRefused && sealed.every(item => item.requestDirectory && item.requestTreeSha256))
          rejected(stackDefinitionFingerprint([installation.seal, error.archive]));
        throw error;
      }
      if (!/^[0-9a-f]{16}$/.test(gateway)) throw Error('Invalid staged gateway build');
    }
    await opened.verifyTree();
    checkRegistration();
    return { ...installation, assertPrior, ...(gateway && { gateway }) };
  }

  private async publicationReceipt(receipt: PreparedRemoteReleaseSource,
    context: NonNullable<Awaited<ReturnType<ProjectService['publicationContext']>>>,
    sealed: Awaited<ReturnType<RemoteDeployer['preparePublishedApplications']>>) {
    const { applications, accountDigest, runtime, checkRegistration } = context;
    const { release, manifestSha256 } = receipt;
    if (!sealed || sealed.length !== applications.length || !sealed.every((item, i) =>
      item.app === applications[i]?.artifact.app && item.directory && /^[0-9a-f]{64}$/.test(item.treeSha256)))
      throw Error('Incomplete installed application group');
    const seal = stackDefinitionFingerprint(['omnitron/gateway-applications/v1', receipt.digest, accountDigest, runtime,
      sealed.map(item => [item.app, item.directory, item.treeSha256, item.requestDirectory, item.requestTreeSha256])]);
    const prepared = { accountDigest,
      members: sealed.map(({ app, directory, treeSha256, requestDirectory, requestTreeSha256 }) =>
        ({ app, directory, treeSha256, ...(requestDirectory && requestTreeSha256 && { requestDirectory, requestTreeSha256 }) })) };
    if (applications.some(item => item.requestOnly)) {
      const { installationDigest } = await import('../project/managed-handoff.js');
      const proof = installationDigest({ release, manifestSha256, prepared: receipt.digest },
        sealed.map(({ app, directory, requestDirectory }) => ({ app, directory, ...(requestDirectory && { requestDirectory }) })));
      checkRegistration();
      return { prepared, pair: proof, seal };
    }
    return { prepared, seal };
  }

  private preparationCurrent(scope: RuntimeStackScope) {
    const registered = this.findRegisteredRemoteScope(scope.project, scope.stack);
    return (registration: string, nodeId: string, recipient: string) => {
      if (registration !== registered?.fingerprint) return false;
      try { return this.releaseRecipient?.(nodeId).pin === recipient; } catch { return false; }
    };
  }

  async listRemoteReleasePreparations(scope: RuntimeStackScope) {
    return listPreparations(this.daemonStateStore, scope, () => this.preparationCurrent(scope));
  }

  readRemoteReleasePreparationLog(scope: RuntimeStackScope, attemptId: string, name: string, lines?: number, page?: { beforeByte?: number; version?: string }) {
    return preparationLog(this.daemonStateStore, scope, attemptId, name, lines, this.preparationCurrent(scope), page);
  }

  private rememberRemoteSource(receipt: PreparedRemoteReleaseSource, record: PreparedRemoteSourceRecord, onRetain?: () => void): void {
    this.daemonStateStore.kvUpdateSync<PreparedRemoteSourceRecord>(remoteReleaseSourceKey(receipt.project, receipt.stack, receipt.digest), prior => {
      if (prior && !isDeepStrictEqual(prior, record)) throw Error('Conflicting prepared release record');
      onRetain?.();
      return prior ?? record;
    });
  }

  private async preparedRemoteRelease(project: string, stack: string, release: string, digest: string) {
    const record = this.daemonStateStore.kvGetSync<PreparedRemoteSourceRecord>(remoteReleaseSourceKey(project, stack, digest), { strict: true });
    if (!record || record.release !== release) throw Error('No prepared remote release source for this registration and release');
    const result = await this.inspectRemoteReleaseSource(project, stack, release, record.input, record);
    if (result.receipt.digest !== digest) throw Error('Prepared release source, declarations, registration or recipient changed; prepare it again');
    return result;
  }

  /** Re-admit the retained bytes against the current registration before promising an executable return. */
  private async selectedReturnSource(scope: StackExecutionScope, placement: RemotePlacement) {
    const selected = placement.selected;
    const saved = selected && this.daemonStateStore.kvGetSync<PreparedRemoteSourceRecord>(
      remoteReleaseSourceKey(scope.project, scope.stack, selected.prepared), { strict: true });
    if (!selected || !saved || saved.release !== selected.release || saved.registration !== placement.registration ||
        saved.recipient !== selected.pin || saved.input.nodeId !== selected.nodeId || saved.input.manifestSha256 !== selected.manifestSha256)
      throw Error('The selected return release is missing or its proof has changed');
    return this.inspectRemoteReleaseSource(scope.project, scope.stack, selected.release, saved.input);
  }

  private async verifyRegisteredStartSource(project: string, placement: RemotePlacement, release: AdmittedRelease | null) {
    const root = this.registry.get(project)?.path;
    if (!release || !root || !placement.originCommit || release.manifest.project.commit !== placement.originCommit ||
        await cleanRegisteredCommit(root) !== placement.originCommit)
      throw Error('The restored registration and immutable release must identify the original clean commit');
  }

  /** Old pending selections omitted their predecessor. Recover its identity at the exact stop before the first effect. */
  private async verifyPendingPlacementHistory(scope: StackExecutionScope, placement: RemotePlacement): Promise<void> {
    if (placement.activated || placement.receipt.migrationBaseline) return;
    const key = stackExecutionKey(scope), stop = placement.sourceStop;
    const last = this.daemonStateStore.kvGetSync<StackStopProgress>('stack:' + key + ':last-stop', { strict: true });
    const operation = last?.id === stop.id && last.deploymentReview ? this.daemonStateStore.kvGetSync<RemoteDeploymentOperation>(
      'release:deployment:' + key + ':' + last.deploymentReview, { strict: true }) : null;
    const selected = placement.selected;
    let previous: Awaited<ReturnType<ProjectService['inspectRemoteReleaseSource']>>;
    if (selected && operation && operation.review.digest === last?.deploymentReview &&
        operation.review.project === scope.project && operation.review.stack === scope.stack && operation.stopId === stop.id &&
        operation.selectionDigest === placement.receipt.digest && operation.review.nodeId === placement.from.nodeId &&
        operation.review.prepared === selected.prepared && operation.review.release === selected.release &&
        ['selecting', 'selected', 'starting', 'confirmed'].includes(operation.phase)) {
      const rollback = operation.review.postWriteRecovery?.incumbent ?? operation.review.rollback;
      previous = await this.preparedRemoteRelease(scope.project, scope.stack, rollback.release, rollback.prepared);
      if (previous.receipt.nodeId !== placement.from.nodeId || previous.target.pin !== placement.from.pin)
        throw Error('The recorded previous release belongs to a different recipient');
    } else {
      const from = placement.from, target = this.placementRecipient(from.nodeId, from);
      const acknowledgement = stop.nodes[0];
      const rpc = this.getSlaveConnector().pinnedService(from.host, from.port, from.nodeId, target.managementIdentity, 'OmnitronProject');
      const request = { ...scope, applications: true, stoppedReleaseFor: acknowledgement?.operationId };
      const observed = await rpc('inspectNodeStackStop', request) as NodeStackStopInventory;
      this.validateStopInventory(request, observed);
      const { execution } = confirmStoppedPlacement(scope, from, stop, observed, placementProvisionIntent(placement));
      const evidence = observed.stoppedRelease;
      if (!evidence || evidence.operationId !== acknowledgement?.operationId || evidence.observedAt !== acknowledgement?.observedAt ||
          !/^[a-f0-9]{64}$/.test(evidence.manifestSha256) || !Array.isArray(evidence.apps) || !evidence.apps.length ||
          !isDeepStrictEqual(evidence.apps.map(({ name, generation }) => ({ name, generation })), execution.apps) ||
          new Set(evidence.apps.map(app => app.name)).size !== evidence.apps.length)
        throw Error('This older pending placement needs its original node to verify the retained release at the recorded full stop');
      previous = await this.replacementSource(scope, evidence.release, from.nodeId, placement.registration, evidence.manifestSha256);
      const prefix = stackExecutionKey(execution) + '/';
      const declaration = previous.opened.stackConfig;
      const expected = nodeApplicationNames(declaration, declaration.nodes![0]!,
        this.resolveStackApps(declaration, previous.opened.config).map(entry => entry.name)).map(name => prefix + name).sort();
      if (!isDeepStrictEqual(expected, evidence.apps.map(app => app.name).sort()) || previous.receipt.manifestSha256 !== evidence.manifestSha256 ||
          evidence.apps.some(app => !app.name.startsWith(prefix) ||
          !previous.admitted.files.some(file => file.app === app.name.slice(prefix.length) && file.sha256 === app.artifactSha256)))
        throw Error('The prepared source differs from the immutable application closures retained by the stopped owner');
    }
    const before = { manifest: previous.admitted.manifest, root: previous.opened.sourceRoot };
    if (selected) {
      const next = await this.selectedReturnSource(scope, placement);
      await verifyDeploymentMigrations(before, { manifest: next.admitted.manifest, root: next.opened.sourceRoot },
        [...new Set([...previous.admitted.files, ...next.admitted.files].map(file => file.app))]);
    } else {
      const root = this.registeredRemoteScope(scope.project, scope.stack).registration.path;
      if (!placement.originCommit || await cleanRegisteredCommit(root) !== placement.originCommit)
        throw Error('The restored registration no longer identifies its original clean commit');
      await verifyRegisteredDeploymentMigrations({ root, commit: placement.originCommit }, before, previous.admitted.files.map(file => file.app), true);
    }
    if (!isDeepStrictEqual(this.placement(scope.project, scope.stack), placement))
      throw Error('Pending placement changed while verifying its previous release');
  }

  private async verifyPlacementHistory(scope: StackExecutionScope, intent: Awaited<ReturnType<ProjectService['inspectPlacementIntent']>>,
    inspectedPrior?: Awaited<ReturnType<ProjectService['inspectRemoteReleaseSource']>>, qualification?: QualifiedPlacementHistory,
    applicationPlan?: ApplicationPlan) {
    const prior = intent.current.placement, candidate = intent.candidate;
    if (prior) await this.verifyPendingPlacementHistory(scope, prior);
    if (qualification) {
      const verified = qualification.incumbent;
      if (!prior?.selected || !candidate || prior.receipt.digest !== qualification.selection ||
          prior.selected.release !== verified.release || prior.selected.manifestSha256 !== verified.manifestSha256 ||
          verified.project !== scope.project || verified.stack !== scope.stack ||
          !isDeepStrictEqual(intent.from, intent.to) || intent.from.nodeId !== verified.nodeId ||
          ![qualification.candidate, qualification.recovery].some(receipt => isDeepStrictEqual(receipt, candidate.receipt)))
        throw Error('The qualified recovery does not cover this source, recipient or destination');
      return;
    }
    if (prior?.selected && candidate && prior.selected.manifestSha256 === candidate.admitted.manifestSha256) {
      if (applicationPlan) throw Error('Application expansion requires two different immutable releases');
      return;
    }
    const before = prior?.selected ? inspectedPrior ?? await this.selectedReturnSource(scope, prior) : undefined;
    if (!before || !candidate) {
      const release = before ?? candidate;
      if (!release) throw Error('A prepared release is required to establish migration history');
      await verifyRegisteredDeploymentMigrations({ root: this.registeredRemoteScope(scope.project, scope.stack).registration.path,
        commit: intent.originCommit }, { root: release.opened.sourceRoot, manifest: release.admitted.manifest },
        release.admitted.files.map(file => file.app), Boolean(before));
      return;
    }
    if (applicationPlan) {
      await verifyApplicationPlan(before, candidate, applicationPlan, this.registeredRemoteScope(scope.project, scope.stack).registration.path);
      return;
    }
    if (!isDeepStrictEqual(deploymentApplications(before), deploymentApplications(candidate)))
      throw Error('Application membership changed. Review a named expansion or its exact return with preserved infrastructure');
    const apps = [...new Set([...before.admitted.files, ...candidate.admitted.files].map(file => file.app))];
    await verifyDeploymentMigrations({ manifest: before.admitted.manifest, root: before.opened.sourceRoot },
      { manifest: candidate.admitted.manifest, root: candidate.opened.sourceRoot }, apps);
  }

  async checkRemoteReleaseSource(project: string, stack: string, release: string, digest: string): Promise<PreparedRemoteReleaseSource> {
    const { receipt, admitted } = await this.preparedRemoteRelease(project, stack, release, digest);
    return { ...receipt, omniCommit: admitted.manifest.omni.commit };
  }

  async reviewPreparedStackStart(project: string, stack: string, release: string, digest: string): Promise<StackStartReview> {
    const remoteSource = await this.preparedRemoteRelease(project, stack, release, digest);
    const report = await this.reviewStackStartIntent(project, stack, { release, infrastructure: 'preserve' }, { remoteSource });
    report.deferred.push('Replacement activation requires a separately confirmed handoff from the serving recipient');
    return report;
  }

  async reviewPreparedHostBindings(project: string, stack: string, release: string, digest: string, nodeId: string) {
    const { receipt, opened, admitted } = await this.preparedRemoteRelease(project, stack, release, digest);
    if (receipt.nodeId !== nodeId) throw Error('Host binding review names a different prepared recipient');
    const services = await this.collectDeclaredServices(project, opened.stackConfig, opened.config, { definitions: admitted.remoteDefinitions! });
    const { reviewHostBindings } = await import('../infrastructure/host-binding-review.js');
    return reviewHostBindings({ project, stack, release, nodeId, commit: receipt.commit, manifestSha256: receipt.manifestSha256,
      sshFingerprint: receipt.sshFingerprint }, services, opened.stackConfig.serviceOverrides);
  }

  /** Bindings live with the deployment obligation journal. Absence means the registered project supplies the stack. */
  private placement(project: string, stack: string): RemotePlacement | undefined {
    return new StackTargets(this.daemonStateStore).inspect({ project, stack }).placement;
  }

  private placementRecipient(nodeId: string, expected?: PlacementEndpoint): ReleaseRecipient {
    const target = this.releaseRecipient?.(nodeId);
    if (!target || (expected && (expected.nodeId !== nodeId || target.host !== expected.host ||
        target.port !== expected.port || target.pin !== expected.pin))) throw Error('The selected fleet registration or approved SSH connection has changed');
    return target;
  }

  /** Bind a read of Files activity to the enrolled receiver for the requested public stack. */
  async stackFileRecipient(scope: RuntimeStackScope): Promise<{ nodeId: string; registeredAt: string }> {
    const { project, stack } = await this.resolveProjectStack(scope, { readOnly: true });
    const baseline = this.registeredRemoteScope(project, stack);
    const placement = this.placement(project, stack);
    const binding = placement?.selected ?? placement?.origin;
    // If the declaration changed, only its explicit enrollment at the same endpoint can identify the receiver.
    // An unchanged historical declaration may instead name the source of a verified placement.
    const changed = placement && placement.registration !== baseline.fingerprint;
    const declaration = placement?.selected && !changed ? this.placementConfiguration(project, stack, placement)?.stacks?.[stack] : baseline.stack;
    const node = declaration?.nodes?.[0];
    const nodeId = binding?.nodeId ?? node?.nodeId;
    if (!nodeId || !node || declaration?.nodes?.length !== 1 || (changed && !node.nodeId) || (node.nodeId && node.nodeId !== nodeId))
      throw Error('Files activity requires one registered remote stack recipient');
    const target = this.placementRecipient(nodeId, binding);
    if (target.host !== node.host || target.port !== (node.port ?? 9700) || !target.registeredAt || !Number.isFinite(Date.parse(target.registeredAt)))
      throw Error('Files activity requires the current enrolled endpoint');
    return { nodeId, registeredAt: target.registeredAt };
  }

  /** Only an ordinary, completed stop of this already active placement can
   * authorize a same-release restart. Deployment and HA stops have separate owners. */
  private keptReleaseStop(scope: StackExecutionScope, prepared: string) {
    if (this.clusterStop) return undefined;
    const stop = this.daemonStateStore.kvGetSync<StackStopProgress>('stack:' + stackExecutionKey(scope) + ':last-stop', { strict: true });
    if (!stop?.id || stop.phase !== 'stopped' || !stop.intentCommitted || !stop.keepInfrastructure || stop.supersededAt ||
        stop.deploymentReview || stop.returnedFrom || !stop.completedAt || stop.nodes.length !== 1) return undefined;
    const { placement, nodes } = new StackTargets(this.daemonStateStore).inspect(scope);
    const selected = placement?.selected, node = nodes[0], ack = stop.nodes[0];
    if (!placement?.activated || !placement.confirmation || placement.handoff || !selected || selected.prepared !== prepared ||
        placement.from.nodeId !== selected.nodeId || placement.sourceStop.id === stop.id ||
        nodes.length !== 1 || !node?.applications || node.nodeId !== selected.nodeId || node.host !== selected.host || node.port !== selected.port ||
        ack?.outcome !== 'stopped' || !ack.operationId || !ack.observedAt || ack.authority || ack.nodeId !== selected.nodeId || !ack.retainedInventory ||
        ack.node !== stackNodeKey(selected.host, selected.port) || !/^[a-f0-9]{64}$/.test(ack.definition ?? '') ||
        ack.execution?.project !== scope.project || ack.execution.stack !== 'deployed' ||
        !Number.isSafeInteger(ack.execution.revision) || ack.execution.revision < 1) return undefined;
    return { stopId: stop.id, placement: placement.receipt.digest, selected, ack, apps: placement.confirmation.apps.map(app => app.handle).sort() };
  }

  private async verifyKeptRelease(kept: NonNullable<ReturnType<ProjectService['keptReleaseStop']>>,
    review: StackStartReview, release: AdmittedRelease): Promise<void> {
    const { selected, ack, apps } = kept, scope = { project: review.project, stack: review.stack };
    const target = review.targets[0], native = target?.infrastructure;
    if (review.targets.length !== 1 || target?.node !== ack.node || !native || !isDeepStrictEqual(native.scope, scope) ||
        !Array.isArray(native.checks) || native.checks.some(check => check.state !== 'pass') ||
        provisionedInventory(native.containers) !== ack.retainedInventory || release.manifestSha256 !== selected.manifestSha256 ||
        !/^[a-f0-9]{64}$/.test(release.ownerFingerprint ?? '') || !apps.length ||
        !isDeepStrictEqual(release.files.map(file => ProjectService.handleKey(scope.project, 'deployed', file.app)).sort(), apps))
      throw Error('The preserved release does not match the stopped recipient or its reviewed infrastructure');

    const request = { ...scope, applications: true, keepInfrastructure: true };
    const observed = await this.callStackTarget(scope, selected, 'OmnitronProject', 'inspectNodeStackStop', request) as NodeStackStopInventory;
    this.validateStopInventory(request, observed);
    const current = stackStopReview(scope, [{ node: ack.node, inventory: observed }], true).targets[0];
    if (observed.provisioned || current?.definitionSha256 !== ack.definition || current?.inventorySha256 !== ack.retainedInventory ||
        !isDeepStrictEqual(current?.runtime, { ...ack.execution, phase: 'stopped' }) ||
        (current?.applications?.length && !isDeepStrictEqual(current.applications.slice().sort(), apps)) ||
        !isDeepStrictEqual(this.keptReleaseStop(scope, selected.prepared), kept))
      throw Error('The stopped application allocation or retained containers changed before restart');
  }

  /** Verify a returning receiver before publishing files, reconciling containers or running migrations. */
  private async checkReceiverStart(scope: StackExecutionScope, placement: RemotePlacement,
    runtime: StackExecutionScope | undefined = placement.sourceStop.nodes[0]?.execution,
    retainedStop: boolean | 'running-preserved' | 'stopped-release' = false, requireMembership = false): Promise<void> {
    let reason: keyof typeof stackStartRefusals;
    const request = runtime && { project: runtime.project, stack: runtime.stack };
    try {
      if (!request || !placement.selected) throw Error();
      const policy = await this.callStackTarget(scope, placement.selected, 'OmnitronProject', 'inspectNodeStartPolicy',
        { origin: scope, runtime: request, ...(requireMembership && { checkManagedMembership: true }) }) as NodeStartPolicy;
      if (policy?.protocol !== 1 || !isDeepStrictEqual(policy.origin, scope) || !isDeepStrictEqual(policy.runtime, request)) throw Error();
      if (requireMembership && policy.managedMembership !== 1) throw Error('The receiver cannot reconcile a stopped managed release');
      if (policy.mode === 'reconcile' && !retainedStop) return;
      if (policy.mode !== 'preserve' || typeof policy.refreshDeclarations !== 'boolean' ||
          ![policy.saved, policy.current].every(value => value === null || (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)))) throw Error();
      reason = 'infrastructure-review-required';
      if ((retainedStop === true || retainedStop === 'stopped-release') &&
          policy.saved === null && policy.current === null && !policy.refreshDeclarations) return;
      if (policy.saved !== null && retainedStop !== 'stopped-release') {
        if (policy.current === policy.saved && !policy.refreshDeclarations) return;
        reason = policy.refreshDeclarations ? 'declarations-refresh-required' : 'infrastructure-review-changed';
      }
    } catch (error) {
      const failure = error as { code?: string; service?: string; method?: string } | null;
      reason = failure?.code === 'PEER_METHOD_NOT_FOUND' && failure.service === 'OmnitronProject' && failure.method === 'inspectNodeStartPolicy'
        ? 'receiver-policy-unsupported' : 'receiver-admission-unknown';
    }
    throw Errors.conflict(stackStartRefusals[reason], { reason });
  }

  /** A release-bound stack uses its enrolled session for effects, health, stop and recovery reads. */
  private async callStackTarget(scope: StackExecutionScope, node: { host: string; port?: number; nodeId?: string },
    service: string, method: string, payload?: unknown, retryOnDisconnect = false): Promise<unknown> {
    const placement = this.placement(scope.project, scope.stack);
    const connector = this.getSlaveConnector(), port = node.port ?? 9700;
    if (placement) {
      const selected = placement.selected ?? placement.origin, recipient = this.placementRecipient(selected.nodeId, selected);
      if (node.host !== selected.host || port !== selected.port || node.nodeId !== selected.nodeId)
        throw Error('Remote operation is outside the selected deployment recipient');
      return connector.pinnedService(node.host, port, selected.nodeId, recipient.managementIdentity, service)(method, payload);
    }
    return connector.invokeOnSlave(node.host, port, service, method, payload === undefined ? [] : [payload],
      ...(retryOnDisconnect ? [{ retryOnDisconnect: true }] : []));
  }

  private placementSourceRecord(project: string, stack: string, placement: RemotePlacement) {
    const selected = placement.selected;
    if (!selected) throw Error('No active remote release selection');
    const saved = this.daemonStateStore.kvGetSync<PreparedRemoteSourceRecord>(remoteReleaseSourceKey(project, stack, selected.prepared), { strict: true });
    if (!saved || saved.release !== selected.release || saved.registration !== placement.registration || saved.recipient !== selected.pin ||
        saved.input.nodeId !== selected.nodeId || saved.input.manifestSha256 !== selected.manifestSha256) throw Error('Active remote release source is missing or has changed');
    return saved;
  }

  /** Read only the selected preparation's bounded manifest. No inspection, remote calls or filesystem search. */
  remoteTestBaseline(project: string, stack: string, expected: import('../shared/dto/project.js').SelectedRelease) {
    const placement = this.placement(project, stack);
    if (!placement?.selected || placement.selected.release !== expected.id || placement.selected.manifestSha256 !== expected.manifestSha256)
      throw Error('Remote selection changed. Retry the preview or use --test-base with a verified full Git commit');
    const saved = this.placementSourceRecord(project, stack, placement);
    const { manifest, sha256 } = readReleaseManifestRecord(expected.id, saved.input.storeRoot);
    return { id: expected.id, manifest, manifestSha256: sha256 };
  }

  private placementConfiguration(project: string, stack: string, placement: RemotePlacement): IEcosystemConfig | undefined {
    const selected = placement.selected;
    if (!selected) return undefined;
    const saved = this.placementSourceRecord(project, stack, placement);
    const key = selected.prepared;
    const prior = this.placementConfigurations?.get(key);
    if (prior) return prior;
    const payload = readCapturedSourceSync(saved.input.storeRoot, saved.input.declarationsSha256, saved.input.sourceRoot);
    if (payload.project !== project || payload.stack !== stack || payload.release !== selected.release || payload.manifestSha256 !== selected.manifestSha256)
      throw Error('The active release configuration differs from its receipt');
    const config = defineEcosystem(payload.config);
    const node = config.stacks?.[stack]?.nodes?.[0];
    if (config.stacks?.[stack]?.type !== 'remote' || config.stacks[stack]!.nodes?.length !== 1 || node?.nodeId !== selected.nodeId ||
        node.host !== selected.host || (node.port ?? 9700) !== selected.port) throw Error('Active release placement differs from its registered endpoint');
    (this.placementConfigurations ??= new Map()).set(key, config);
    return config;
  }

  private findRegisteredRemoteScope(project: string, stack: string) {
    const registration = this.registry.get(project), config = this.getLoadedConfig(project);
    const declaration = registration && config && resolveProjectStacks(config, registration.path, project)[stack];
    if (!registration || !config || declaration?.type !== 'remote') return undefined;
    return { registration, config, stack: declaration, fingerprint: stackDefinitionFingerprint([registration.name, registration.path, registration.registeredAt, declaration]) };
  }

  private registeredRemoteScope(project: string, stack: string) {
    const scope = this.findRegisteredRemoteScope(project, stack);
    if (!scope) throw Error('A currently registered remote stack is required');
    return scope;
  }

  /** Repeating this check in the SQLite transaction closes races with local starts, stops, registration and recovery. */
  private placementIdle(scope: StackExecutionScope): void {
    const key = stackExecutionKey(scope);
    if (this.startsInFlight.has(key) || this.stopsInFlight.has(key) || this.rereading?.has(scope.project) || this.resumingInstalled ||
        this.ownershipFrozen || this.reconcilingStacks || this.registry.get(scope.project)?.enabledStacks?.includes(scope.stack))
      throw Error('This allocation is enabled or a lifecycle operation is active');
    this.migrations.assertIdle(scope);
    if (this.clusterStop) throw Error('Cluster replacement requires a recipient-fenced deployment adapter');
  }

  private async inspectPlacementIntent(request: PlacementRequest, inspected?: Awaited<ReturnType<ProjectService['inspectRemoteReleaseSource']>>) {
    const { project, stack, fromNodeId, destination } = request, scope = { project, stack };
    stackExecutionKey(scope);
    if (!destination || typeof destination !== 'object' ||
        !('registered' in destination ? destination.registered === true && Object.keys(destination).length === 1 :
          typeof destination.release === 'string' && /^[a-f0-9]{64}$/.test(destination.prepared) && Object.keys(destination).length === 2))
      throw Error('Choose a complete prepared release or restore its recorded original registration');
    if (this.clusterStop) throw Error('Cluster replacement requires a recipient-fenced deployment adapter');
    const journal = new StackTargets(this.daemonStateStore), current = journal.inspect(scope);
    const baseline = this.registeredRemoteScope(project, stack);
    const previous = current.placement, expected = previous?.selected ?? previous?.origin;
    let registrationChange: PlacementReceipt['registrationChange'];
    let nodesChanged = false;
    if (previous && previous.registration !== baseline.fingerprint) {
      if (!request.previousDeclarationCommit || previous.selected?.nodeId !== fromNodeId || !('release' in destination))
        throw Error('The original registered stack has changed; review its previous declaration commit for a same-recipient release');
      const reg = baseline.registration;
      const prior = await registeredStackAtCommit(reg.path, request.previousDeclarationCommit, stack);
      if (stackDefinitionFingerprint([reg.name, reg.path, reg.registeredAt, prior]) !== previous.registration)
        throw Error('Prior declaration or project registration does not match the existing placement');
      nodesChanged = !isDeepStrictEqual(prior.nodes, baseline.stack.nodes);
      registrationChange = { previous: previous.registration, current: baseline.fingerprint, previousDeclarationCommit: request.previousDeclarationCommit };
    } else if (request.previousDeclarationCommit !== undefined) {
      throw Error('The placement has no changed registration to review');
    }
    const old = this.placementRecipient(fromNodeId, expected);
    const originNode = baseline.stack.nodes?.[0];
    if (!originNode || baseline.stack.nodes?.length !== 1 || (!previous?.selected &&
        (originNode.host !== old.host || (originNode.port ?? 9700) !== old.port || (originNode.nodeId && originNode.nodeId !== fromNodeId))))
      throw Error('The source identity does not match the current single-recipient allocation');
    const from: PlacementEndpoint = { nodeId: fromNodeId, host: old.host, port: old.port, pin: old.pin };
    const candidate = 'registered' in destination ? null : inspected ?? await this.preparedRemoteRelease(project, stack, destination.release, destination.prepared);
    if (inspected && (!('release' in destination) || inspected.receipt.project !== project || inspected.receipt.stack !== stack ||
        inspected.receipt.release !== destination.release || inspected.receipt.digest !== destination.prepared ||
        inspected.record.registration !== baseline.fingerprint || !isDeepStrictEqual(inspected.target, this.placementRecipient(inspected.receipt.nodeId))))
      throw Error('Inspected release or its registered recipient changed');
    if (!candidate && !previous?.selected) throw Error('There is no previous registered placement to restore');
    const endpoint = candidate?.target ?? this.placementRecipient(previous!.origin.nodeId, previous!.origin);
    const to: PlacementEndpoint = candidate ? { nodeId: candidate.receipt.nodeId, host: endpoint.host, port: endpoint.port, pin: endpoint.pin } : previous!.origin;
    if (registrationChange && !isDeepStrictEqual(from, to)) throw Error('A changed registration requires the same pinned recipient');
    if (nodesChanged && registrationChange && candidate) {
      confirmRegisteredReleaseNode(baseline.stack, candidate.opened.stackConfig, fromNodeId, old);
      registrationChange.currentDeclarationCommit = await committedStackDeclaration(baseline.registration.path, stack, baseline.stack);
    }
    if (to.nodeId !== fromNodeId && to.host === from.host && to.port === from.port)
      throw Error('Two recipient identities cannot hand off the same endpoint');
    const cleanCommit = previous?.selected && candidate ? null : await cleanRegisteredCommit(baseline.registration.path);
    const originCommit = previous ? previous.originCommit : cleanCommit;
    if ((!candidate || (previous && !previous.selected)) && (!originCommit || cleanCommit !== originCommit))
      throw Error('The original checkout is unavailable or has changed; prepare its exact immutable release instead');
    const recheckIntent = () => {
      if (this.registeredRemoteScope(project, stack).fingerprint !== baseline.fingerprint ||
          !isDeepStrictEqual(this.placementRecipient(fromNodeId), old) || !isDeepStrictEqual(this.placementRecipient(to.nodeId), endpoint))
        throw Error('Source registration or selected recipient changed during placement review');
    };
    const inspectSource = async (keepInfrastructure = false) => {
      const rpc = this.getSlaveConnector().pinnedService(from.host, from.port, fromNodeId, old.managementIdentity, 'OmnitronProject');
      const input = { ...scope, applications: true, ...(keepInfrastructure && { keepInfrastructure: true }) };
      const observation = await rpc('inspectNodeStackStop', input) as NodeStackStopInventory;
      this.validateStopInventory(input, observation);
      return observation;
    };
    return { current, from, to, candidate, registration: baseline.fingerprint, registrationChange, originCommit,
      sshFingerprint: endpoint.fingerprint, recheckIntent, inspectSource };
  }

  async preflightRemotePlacement(request: PlacementRequest): Promise<PlacementPreflight> {
    return this.placementPreflight(request);
  }

  private async placementPreflight(request: PlacementRequest, inspected?: Awaited<ReturnType<ProjectService['inspectRemoteReleaseSource']>>,
    inspectedPrior?: Awaited<ReturnType<ProjectService['inspectRemoteReleaseSource']>>, qualification?: QualifiedPlacementHistory,
    applicationPlan?: ApplicationPlan): Promise<PlacementPreflight> {
    const { project, stack } = request, scope = { project, stack };
    const intent = await this.inspectPlacementIntent(request, inspected);
    const { from, to, current, registration, registrationChange } = intent;
    await this.verifyPlacementHistory(scope, intent, inspectedPrior, qualification, applicationPlan);
    if (current.nodes.some(node => node.host !== from.host || node.port !== from.port || node.nodeId && node.nodeId !== from.nodeId))
      throw Error('A single-recipient placement requires resolving all other deployment targets first');
    const observed = await intent.inspectSource(), execution = observed.execution;
    if (!execution || !Number.isSafeInteger(execution.revision) || execution.revision < 0 || !/^[a-f0-9]{64}$/.test(observed.definition))
      throw Error('The source must report its allocation definition and execution revision before stopping');
    stackExecutionKey(execution);
    intent.recheckIntent();
    if (new StackTargets(this.daemonStateStore).inspect(scope).revision !== current.revision)
      throw Error('The deployment target journal changed during placement preflight');
    return { ...scope, fromNodeId: from.nodeId, toNodeId: to.nodeId, release: intent.candidate?.receipt.release ?? null,
      registration, ...(registrationChange && { registrationChange }), sshFingerprint: intent.sshFingerprint,
      source: { definition: observed.definition, project: execution.project, stack: execution.stack, revision: execution.revision } };
  }

  private async inspectRemotePlacement(request: PlacementRequest, deployment?: string) {
    const { project, stack, fromNodeId } = request, scope = { project, stack };
    this.placementIdle(scope);
    const intent = await this.inspectPlacementIntent(request);
    const { current, from, to, candidate, registration, registrationChange, originCommit, recheckIntent, inspectSource } = intent;
    const previous = current.placement;
    const stopKey = 'stack:' + stackExecutionKey(scope) + ':last-stop';
    const stop = this.daemonStateStore.kvGetSync<StackStopProgress>(stopKey, { strict: true });
    if (candidate && previous?.selected?.prepared === candidate.receipt.digest) {
      const prior = previous.sourceStop.nodes[0]?.execution;
      const latest = stop?.nodes[0]?.execution;
      // Execution revisions belong to an allocation on one node. The controller's
      // target journal orders the first stop on a receiver after a cross-node move.
      const newer = prior && latest && (previous.from.nodeId === fromNodeId
        ? latest.project === prior.project && latest.stack === prior.stack && latest.revision > prior.revision
        : stop?.nodes[0]?.nodeId === fromNodeId);
      if (!newer || stop?.id === previous.sourceStop.id || current.revision <= previous.receipt.generation)
        throw Error('This release source is already selected; a newer full stop of the same allocation is required to renew it');
    }
    const op = deployment && deployment === stop?.deploymentReview ? this.recordedDeployment(project, stack, deployment) : null;
    const preservation = op?.review.preservation;
    if (preservation?.mode === 'overlap') throw Error('A traffic handoff cannot authorize a stopped placement');
    if (!stop || stop.phase !== 'stopped' || stop.supersededAt || !!stop.keepInfrastructure !== !!preservation ||
        current.nodes.length !== (preservation ? 1 : 0))
      throw Error('Complete a full stop on every source recipient before changing placement');
    if (preservation) {
      const node = current.nodes[0];
      if (!op || !previous?.selected || !candidate || !node?.applications || node.host !== from.host ||
          node.port !== from.port || node.nodeId !== from.nodeId || !isDeepStrictEqual(from, to) ||
          op.priorSelection !== previous.receipt.digest || op.priorSelection !== preservation.sourcePlacement ||
          op.review.prepared !== candidate.receipt.digest || op.review.rollback.prepared !== previous.selected.prepared ||
          op.review.nodeId !== fromNodeId || op.review.postWriteRecovery || op.stopId !== stop.id ||
          !['stopped', 'selecting'].includes(op.phase) || candidate.admitted.ownerFingerprint !== preservation.owner)
        throw Error('The retained application stop no longer belongs to this reviewed release and return source');
    }
    const qualification = deployment && stop.deploymentReview === deployment
      ? await this.qualificationAtStop(scope, deployment, stop, previous, candidate) : undefined;
    const applicationPlan = op?.review.applicationPlan;
    if (applicationPlan) {
      if (!preservation || !previous || !isDeepStrictEqual(from, to)) throw Error('The application plan lost its preserved placement');
      await this.checkReceiverStart(scope, previous, stop.nodes[0]?.execution, true, true);
    }
    await this.verifyPlacementHistory(scope, intent, undefined, qualification, applicationPlan);
    const observation = await inspectSource(!!preservation);
    if (applicationPlan && !isDeepStrictEqual(observation.execution?.apps.map(app => app.name), op!.review.stop.applications))
      throw Error('The stopped application membership changed after review');
    const migrationBaseline = previous?.selected ? { release: previous.selected.release, manifestSha256: previous.selected.manifestSha256 }
      : { registeredCommit: originCommit! }; // verifyPlacementHistory checked the exact registered Git source.
    const receipt = remotePlacementReview(scope, current.revision, registration, originCommit, from, to, candidate?.receipt ?? null, stop, observation,
      migrationBaseline, registrationChange, preservation);
    const acknowledgement = stop.nodes[0]!;
    const sourceStop: StackStopProgress = { id: stop.id, phase: 'stopped', startedAt: stop.startedAt, completedAt: stop.completedAt!,
      ...(preservation && { keepInfrastructure: true, deploymentReview: deployment! }),
      ...(preservation && stop.returnedFrom && { returnedFrom: stop.returnedFrom }),
      intentCommitted: true, nodes: [{ node: acknowledgement.node, outcome: 'stopped', operationId: acknowledgement.operationId!,
        ...(preservation && { nodeId: fromNodeId, retainedInventory: preservation.inventory }),
        observedAt: acknowledgement.observedAt!, definition: acknowledgement.definition!, execution: acknowledgement.execution! }] };
    const value: RemotePlacement = { registration, origin: previous?.origin ?? from, originCommit, activated: false, from, sourceStop, selected: candidate ? {
      ...to, release: candidate.receipt.release, manifestSha256: candidate.receipt.manifestSha256, prepared: candidate.receipt.digest,
    } : null, receipt };
    const recheck = () => {
      this.placementIdle(scope);
      recheckIntent();
      if (!isDeepStrictEqual(this.daemonStateStore.kvGetSync(stopKey, { strict: true }), stop))
        throw Error('Source stop receipt changed during placement review');
    };
    recheck();
    return { value, revision: current.revision, recheck };
  }

  private async verifyPlacementDonor(scope: StackExecutionScope, placement: RemotePlacement): Promise<void> {
    if (placement.activated) return;
    await this.verifyPendingPlacementHistory(scope, placement);
    const from = placement.from, old = this.placementRecipient(from.nodeId, from);
    const rpc = this.getSlaveConnector().pinnedService(from.host, from.port, from.nodeId, old.managementIdentity, 'OmnitronProject');
    const proof = placement.receipt.preservation;
    const request = { ...scope, applications: true, ...(proof && { keepInfrastructure: true }) };
    const observation = await rpc('inspectNodeStackStop', request) as NodeStackStopInventory;
    this.validateStopInventory(request, observation);
    confirmStoppedPlacement(scope, from, placement.sourceStop, observation, placementProvisionIntent(placement), proof);
    if (!isDeepStrictEqual(this.placement(scope.project, scope.stack), placement)) throw Error('Selected placement changed before launch');
  }

  async reviewRemotePlacement(request: PlacementRequest): Promise<PlacementReceipt> {
    return (await this.inspectRemotePlacement(request)).value.receipt;
  }

  /** Locate an administrator-prepared source on this recipient. Two different inputs require an explicit placement review. */
  private async findPreparedSource(scope: StackExecutionScope, release: string, nodeId: string, registration: string, manifest?: string) {
    const prefix = remoteReleaseSourcePrefix(scope.project, scope.stack);
    const matches: PreparedRemoteSourceRecord[] = [];
    for (const key of await this.daemonStateStore.kvKeys(prefix)) {
      if (!key.startsWith(prefix)) continue;
      const saved = this.daemonStateStore.kvGetSync<PreparedRemoteSourceRecord>(key, { strict: true });
      if (saved?.release === release && saved.input.nodeId === nodeId && saved.recipient === this.placementRecipient(nodeId).pin &&
          (manifest === undefined || saved.input.manifestSha256 === manifest)) matches.push(saved);
    }
    const latest = matches.filter(record => record.registration === registration);
    const records = latest.length ? latest : matches;
    const first = records[0];
    if (first && records.some(record => !isDeepStrictEqual(first.input, record.input)))
      throw Error('Multiple prepared sources match this release. Review the intended digest with stack select-placement');
    return first;
  }

  private async replacementSource(scope: StackExecutionScope, release: string, nodeId: string, registration: string, manifest?: string) {
    const first = await this.findPreparedSource(scope, release, nodeId, registration, manifest);
    if (!first) throw Error('Prepare the immutable release source for this recipient with stack prepare-release before deploying it');
    return this.inspectRemoteReleaseSource(scope.project, scope.stack, release, first.input);
  }

  private async releaseDeploymentSources(project: string, stack: string, release: string, resumeMigration?: string) {
    const scope = { project, stack }, journal = new StackTargets(this.daemonStateStore);
    const scopeKey = stackExecutionKey(scope);
    if (resumeMigration === undefined) this.migrations.assertIdle(scope);
    else {
      const claim = new PreservedMigrationJournal(this.daemonStateStore).read(resumeMigration);
      if (!claim || claim.project !== project || claim.stack !== stack || claim.events.at(-1)?.kind === 'finished')
        throw Error('Only the owning unresolved preserved migration can reopen sources');
    }
    if (this.startsInFlight.has(scopeKey) || this.stopsInFlight.has(scopeKey) || this.rereading?.has(project) ||
        this.ownershipFrozen || this.resumingInstalled || this.reconcilingStacks)
      throw Error('Wait for the current lifecycle operation before reviewing a release');
    const before = journal.inspect(scope), placement = before.placement, selected = placement?.selected;
    if (!placement || !selected) throw Error('A selected immutable remote release is required');
    const baseline = this.registeredRemoteScope(project, stack), reg = baseline.registration;
    this.placementRecipient(selected.nodeId, selected);
    const replacement = release === selected.release ? null : await this.replacementSource(scope, release, selected.nodeId, baseline.fingerprint);
    const previousDeclarationCommit = placement.registration === baseline.fingerprint ? undefined :
      await previousStackDeclaration(reg.path, stack, [placement.receipt.registrationChange?.currentDeclarationCommit, placement.originCommit],
        prior => stackDefinitionFingerprint([reg.name, reg.path, reg.registeredAt, prior]) === placement.registration);
    const previous = await this.selectedReturnSource(scope, placement);
    const next = replacement ?? previous;
    const requestFor = (target: PreparedRemoteReleaseSource): PlacementRequest => ({
      ...scope, fromNodeId: selected.nodeId, destination: { release: target.release, prepared: target.digest },
      ...(previousDeclarationCommit && { previousDeclarationCommit }),
    });
    return { scope, scopeKey, journal, before, placement, selected, baseline, previous, next, requestFor, previousDeclarationCommit };
  }

  private recoveryPipelines?: Pick<PipelineService, 'inspectRecoveryQualification' | 'recoveryQualificationDefinition'> & Partial<Pick<PipelineService, 'getRunStatus'>>;

  setRecoveryQualificationProvider(provider: NonNullable<ProjectService['recoveryPipelines']>): void {
    this.recoveryPipelines = provider;
  }

  private migrationOwner?: OwnerBinding;

  /** Only the installed data owner can supply writer fencing and release-specific checks.
   * No command, SQL, path, executable or adapter registration comes from an RPC. */
  setPreservedMigrationOwner(binding: OwnerBinding) {
    if (this.migrationOwner) throw Error('A migration owner is already registered');
    this.migrationOwner = binding;
  }

  receivePreservedMigration(call: OwnerCall) {
    return receiveOwnerCall(this.migrationOwner, call);
  }

  private async migrationSources(input: PreservedMigrationRequest, resume?: string) {
    const { project, stack, release, recoveryRelease, probeCommit, approval, approvalSha256 } = input;
    const scope = { project, stack };
    const { assertReleaseId } = await import('../release/load.js');
    assertReleaseId(release);
    assertReleaseId(recoveryRelease);
    if (!this.recoveryPipelines || (approval === undefined) !== (approvalSha256 === undefined) ||
      (approval !== undefined && (typeof approval !== 'string' || Buffer.byteLength(approval) > 131072 ||
        createHash('sha256').update(approval).digest('hex') !== approvalSha256)))
      throw Error('Native migration qualification and exact handler approval bytes are required');
    const pipelines = this.recoveryPipelines;
    const { journal, before, placement, selected, baseline, previous, next, previousDeclarationCommit } =
      await this.releaseDeploymentSources(project, stack, release, resume);
    if (!placement.activated || !placement.confirmation || placement.handoff || previousDeclarationCommit ||
        placement.registration !== baseline.fingerprint || previous.receipt.digest !== selected.prepared ||
        before.nodes.length !== 1 || !before.nodes[0]?.applications || before.nodes[0].nodeId !== selected.nodeId ||
        before.nodes[0].host !== selected.host || before.nodes[0].port !== selected.port)
      throw Error('Preserved migration requires one confirmed, unchanged immutable placement');
    const recovery = await this.replacementSource(scope, recoveryRelease, selected.nodeId, baseline.fingerprint);
    const source = { incumbent: previous, candidate: next, recovery };
    const owner = previous.admitted.ownerFingerprint;
    if (!owner || Object.values(source).some(item => item.admitted.ownerFingerprint !== owner ||
        item.target.pin !== selected.pin || item.receipt.nodeId !== selected.nodeId))
      throw Error('Migration requires the same execution owner and recipient for all releases');
    const registeredRoot = baseline.registration.path;
    const store = (s: RecoverySource) => ({ storeRoot: path.dirname(s.admitted.root), sourceRoot: s.opened.sourceRoot,
      release: s.receipt.release, manifestSha256: s.receipt.manifestSha256 });
    const sources = { ...scope, ...source, registeredRoot, probeCommit, nodeId: selected.nodeId,
      selection: placement.receipt.digest, sshFingerprint: previous.receipt.sshFingerprint, revision: before.revision,
      generations: Object.fromEntries(placement.confirmation.apps.map(a => [a.name, a.generation])),
      ...(approval !== undefined && { handler: { registeredRoot, apps: next.admitted.files.map(file => file.app),
        incumbent: store(previous), candidate: store(next), recovery: store(recovery),
        approval: Buffer.from(approval), approvalSha256: approvalSha256! } }) };
    const recheck = () => {
      const key = stackExecutionKey(scope);
      if (this.recoveryPipelines !== pipelines || journal.inspect(scope).revision !== before.revision ||
          this.registeredRemoteScope(project, stack).fingerprint !== baseline.fingerprint ||
          this.remoteDeployments?.has(key) || this.startsInFlight.has(key) || this.stopsInFlight.has(key) ||
          this.rereading?.has(project) || this.ownershipFrozen || this.resumingInstalled || this.reconcilingStacks)
        throw Error('Migration authority, enrollment or placement changed');
      this.placementRecipient(selected.nodeId, selected);
    };
    recheck();
    return { scope, before, placement, selected, pipelines, sources, source, owner, recheck };
  }

  async planPreservedMigration(input: PlanPreservedMigration) {
    const { sources, pipelines, recheck } = await this.migrationSources(input);
    const expected = await preservedMigrationInputs(sources);
    const definition = await pipelines.recoveryQualificationDefinition(expected, input.qaNodeId);
    recheck();
    return definition;
  }

  async preservedMigrationEnrollment(input: ReviewPreservedMigration): Promise<MigrationEnrollment> {
    const { runId } = input;
    const { sources, pipelines, recheck, owner } = await this.migrationSources(input);
    const qualification = await qualifyPreservedMigration({ ...sources, pipelines, runId });
    recheck();
    // Never hand out the issued object, even across an in-process RPC.
    return { kind: 'preserved-migration-enrollment', deploymentAuthorized: false, owner,
      qualification: structuredClone(qualification), digest: migrationDigest(qualification) };
  }

  private async migrationReview(input: ReviewPreservedMigration, resume?: string, issued = false) {
    const sources = await this.migrationSources(input, resume);
    const { scope, selected, source, placement, recheck, pipelines } = sources;
    const qualification = await qualifyPreservedMigration({ ...sources.sources, pipelines, runId: input.runId });
    const owner = remoteMigrationOwner(call => {
      if (call.kind === 'settle') return this.acknowledgeMigration(scope, call.settlement);
      recheck();
      return this.callStackTarget(scope, selected, 'OmnitronProject', 'receivePreservedMigration', call);
    });
    const plan = await reviewPreservedMigration(qualification, owner);
    if (plan.layout.owner !== sources.owner) throw Error('Unrecognized execution owner');
    if (!issued) {
      const { project, stack } = scope;
      const original = await this.observeSelectedOwner(scope, selected, source.incumbent,
        () => this.withRemoteAppStatuses(project, this.getStack(project, stack)));
      if (original.phase !== 'running' || !original.containers.length || !placement.confirmation)
        throw Error('A running source with retained infrastructure is required');
      const state = await owner.observe(plan);
      beforeStart(plan, state);
      assertOwnerLaunch(plan, state, provisionedInventory(original.containers), placement.confirmation.apps);
      if (!matchesMigrationGenerations(placement.confirmation, original.apps))
        throw Error('Serving generations changed since the current selection was confirmed');
    }
    recheck();
    return { ...sources, owner, qualification, plan };
  }

  async reviewPreservedMigration(input: ReviewPreservedMigration): Promise<MigrationPreview> {
    const { plan, qualification: q } = await this.migrationReview(input);
    const { writers, applications, inventory, restoreProof, schemas, databases, dataIdentity, launches, owner } = plan.layout;
    return { project: q.project, stack: q.stack, nodeId: q.nodeId, runId: q.runId, probeCommit: q.probeCommit,
      incumbent: q.incumbent.id, release: q.candidate.id, recoveryRelease: q.recovery.id,
      ...(q.approvalSha256 && { approvalSha256: q.approvalSha256 }),
      digest: plan.digest, inventory, infrastructure: plan.layout.infrastructure, writers, applications, restoreProof, proofDigest: q.proofDigest,
      addedMigrations: q.addedMigrations, replayRecordSet: q.replayRecordSet, recordSets: q.recordSets,
      selection: q.selection, revision: q.revision, generations: q.generations, owner, dataIdentity, launches, databases,
      endpointsDigest: migrationDigest(plan.layout.endpoints), manifests: { incumbent: q.incumbent.manifestSha256,
        candidate: q.candidate.manifestSha256, recovery: q.recovery.manifestSha256 },
      schemas: schemas.map(s => ({ history: s.history, physical: s.physical, applied: s.applied, repairs: s.repairs ?? [] })) };
  }

  preservedMigrationStatus(input: PreservedMigrationStatus): MigrationStatus | null {
    const row = new PreservedMigrationJournal(this.daemonStateStore).read(input.operationId);
    if (!row || input.project !== row.project || input.stack !== row.stack) return null;
    const { operationId, review, revision, events } = row;
    return { operationId, review, revision, events };
  }

  private async acknowledgeMigration(scope: StackExecutionScope, settlement: MigrationSettlement) {
    const targets = new StackTargets(this.daemonStateStore);
    const current = targets.inspect(scope);
    const selected = current.placement?.selected;
    if (!selected || !current.placement?.activated || !current.placement.confirmation ||
        current.placement.registration !== this.registeredRemoteScope(scope.project, scope.stack).fingerprint ||
        this.daemonStateStore.kvGetSync('preserved-selection:' + settlement.operationId, { strict: true }) !==
          migrationDigest({ current, settlement }))
      throw Error('The migration selection changed before acknowledgement');
    this.placementRecipient(selected.nodeId, selected);
    const ack = await this.callStackTarget(scope, selected, 'OmnitronProject', 'receivePreservedMigration',
      { kind: 'settle', settlement });
    if (!isDeepStrictEqual(current, targets.inspect(scope)))
      throw Error('The migration placement changed during acknowledgement');
    return ack as string;
  }

  @RecoveryMutation()
  async applyPreservedMigration(input: ApplyPreservedMigration) {
    const { operationId, review, project, stack } = input;
    const journal = new PreservedMigrationJournal(this.daemonStateStore);
    const prior = journal.read(operationId);
    if (prior && (prior.review !== review || prior.project !== project || prior.stack !== stack))
      throw Error('Migration operation belongs to a different review');
    if (prior && prior.events.at(-1)?.kind === 'selected') {
      // The source has changed. Rehearsing again against it would reinterpret
      // the original intent. Only settle the already-committed decision.
      const scope = { project, stack };
      const release = new StackTargets(this.daemonStateStore).inspect(scope).placement?.selected?.release;
      if (!release || this.daemonStateStore.kvGetSync('preserved-request:' + operationId, { strict: true }) !== migrationDigest(input))
        throw Error('The migration settlement requires the original request and selection');
      return settleMigration(journal, prior, { settle: decision => this.acknowledgeMigration(scope, decision) }, release);
    }
    if (prior?.events.at(-1)?.kind === 'finished') {
      journal.open(prior);
      throw Error('Migration is complete. Inspect its recorded status');
    }
    const { before, scope, placement, selected, recheck, source, qualification, plan, owner } =
      await this.migrationReview(input, prior?.operationId, !!prior?.events.length);
    if (plan.digest !== review) throw Error('Preserved migration review changed');
    return runPreservedMigration(qualification, {
      owner, journal,
      guard: async () => {
        recheck();
        for (const item of Object.values(source)) await item.opened.verifyTree();
        recheck();
      },
      publish: async (command, result) => {
        const original = await owner.retainedStop(plan, command);
        const target = source[command.target], pin = qualification[command.target];
        const identity = { id: pin.id, manifestSha256: pin.manifestSha256 };
        const info = await this.askNodes(project, { ...this.getStack(project, stack), selectedRelease: identity });
        const confirmation = launchConfirmation(info.info, identity, selected.nodeId, new Date().toISOString());
        const observed = await this.callStackTarget(scope, selected, 'OmnitronProject', 'inspectNodeStackStop',
          { project, stack, applications: true }) as NodeStackStopInventory;
        this.validateStopInventory({ project, stack, applications: true }, observed);
        if (observed.execution?.phase !== 'running' || !matchesMigrationGenerations(confirmation, observed.execution.apps))
          throw Error('The enrolled owner has not confirmed the live launch');
        assertOwnerLaunch(plan, result.after, provisionedInventory(observed.containers), confirmation.apps);
        recheck();
        return () => {
          publishPreservedPlacement(this.daemonStateStore, placement, before.revision, plan, command,
            result, target.receipt, original, confirmation, recheck);
          const current = new StackTargets(this.daemonStateStore).inspect(scope);
          const settlement: MigrationSettlement = { project, stack, operationId, review, evidence: migrationDigest(result),
            step: command.target === 'candidate' ? 'accepted' : 'returned' };
          this.daemonStateStore.kvSetSync('preserved-selection:' + operationId, migrationDigest({ current, settlement }));
          this.daemonStateStore.kvSetSync('preserved-request:' + operationId, migrationDigest(input));
        };
      },
    }, { operationId, review });
  }

  private async recoveryQualification(scope: StackExecutionScope, previous: RecoverySource, next: RecoverySource,
    fallback: RecoverySource, probeCommit: string) {
    const sources = [previous, next, fallback], pin = previous.receipt;
    if (new Set(sources.map(s => s.receipt.release)).size !== 3 ||
        sources.some(({ receipt }) => receipt.project !== scope.project || receipt.stack !== scope.stack ||
          receipt.nodeId !== pin.nodeId || receipt.sshFingerprint !== pin.sshFingerprint))
      throw Error('Qualification requires three distinct immutable releases for the same registered recipient');
    const root = this.registeredRemoteScope(scope.project, scope.stack).registration.path;
    const source = (s: RecoverySource) => ({ release: s.admitted, root: s.opened.sourceRoot });
    return recoveryQualificationInputs(scope, pin.nodeId, root, probeCommit, source(previous), source(next), source(fallback));
  }

  private async inspectRecoveryHistory(scope: StackExecutionScope, selection: string, previous: RecoverySource,
    next: RecoverySource, fallback: RecoverySource, input: DeploymentRecoveryInput): Promise<QualifiedPlacementHistory> {
    if (!this.recoveryPipelines || input.release !== fallback.receipt.release)
      throw Error('The native recovery qualification is unavailable for the requested release');
    const expected = await this.recoveryQualification(scope, previous, next, fallback, input.probeCommit);
    const proofDigest = await this.recoveryPipelines.inspectRecoveryQualification(input.runId, expected);
    if (!/^[a-f0-9]{64}$/.test(proofDigest)) throw Error('The recovery qualification has no verified result');
    return { selection, incumbent: previous.receipt, candidate: next.receipt, recovery: fallback.receipt, proofDigest };
  }

  /** Reopen the immutable sources and the native Pipeline receipt before committing a post-stop selection. */
  private async qualificationAtStop(scope: StackExecutionScope, digest: string, stop: StackStopProgress,
    previous: RemotePlacement | null | undefined, candidate: RecoverySource | null) {
    const op = this.daemonStateStore.kvGetSync<RemoteDeploymentOperation>(
      'release:deployment:' + stackExecutionKey(scope) + ':' + digest, { strict: true });
    if (!op) throw Error('The recorded release deployment is missing');
    const plan = op.review, proof = plan.postWriteRecovery;
    if (!proof) return undefined;
    if (!candidate || !previous?.selected || plan.digest !== digest || plan.project !== scope.project || plan.stack !== scope.stack ||
        plan.nodeId !== previous.selected.nodeId || op.priorSelection !== previous.receipt.digest ||
        !['stopped', 'selecting'].includes(op.phase) || op.stopId !== stop.id || !stop.intentCommitted ||
        plan.release !== candidate.receipt.release || plan.prepared !== candidate.receipt.digest)
      throw Error('The qualification is not bound to this deployment and completed stop');
    const reopen = (source: RemoteReleaseDeployment['rollback']) =>
      this.preparedRemoteRelease(scope.project, scope.stack, source.release, source.prepared);
    const [incumbent, fallback] = await Promise.all([reopen(proof.incumbent), reopen(plan.rollback)]);
    const qualified = await this.inspectRecoveryHistory(scope, op.priorSelection, incumbent, candidate, fallback,
      { release: plan.rollback.release, runId: proof.runId, probeCommit: proof.probeCommit });
    if (qualified.proofDigest !== proof.proofDigest) throw Error('The original recovery qualification evidence changed');
    return qualified;
  }

  async planRecoveryQualification(project: string, stack: string, release: string, recoveryRelease: string, probeCommit: string, qaNodeId: string,
    issued?: RecoveryReleaseStores) {
    if (!this.recoveryPipelines) throw Error('Native recovery qualification is unavailable');
    const { assertReleaseId } = await import('../release/load.js');
    assertReleaseId(release);
    assertReleaseId(recoveryRelease);
    if (issued !== undefined) {
      const scope = { project, stack }, journal = new StackTargets(this.daemonStateStore);
      const before = journal.inspect(scope), selected = before.placement?.selected;
      if (!selected) throw Error('An immutable selected deployment is required for recovery qualification');
      const baseline = this.registeredRemoteScope(project, stack);
      const recipient = this.placementRecipient(selected.nodeId, selected);
      confirmReleaseRecipient(baseline.stack, selected.nodeId, recipient);
      const root = baseline.registration.path;
      const sources = await loadIssuedRecoverySources(issued, root, selected, release, recoveryRelease);
      const expected = await recoveryQualificationInputs(scope, selected.nodeId, root, probeCommit, ...sources);
      const definition = await this.recoveryPipelines.recoveryQualificationDefinition(expected, qaNodeId);
      if (journal.inspect(scope).revision !== before.revision || this.registeredRemoteScope(project, stack).fingerprint !== baseline.fingerprint ||
          !isDeepStrictEqual(this.placementRecipient(selected.nodeId, selected), recipient))
        throw Error('The selected release, registration or recipient changed during qualification planning');
      return definition;
    }
    const { scope, previous, next, selected, baseline } = await this.releaseDeploymentSources(project, stack, release);
    const fallback = await this.replacementSource(scope, recoveryRelease, selected.nodeId, baseline.fingerprint);
    const expected = await this.recoveryQualification(scope, previous, next, fallback, probeCommit);
    return this.recoveryPipelines.recoveryQualificationDefinition(expected, qaNodeId);
  }

  private async reviewReleaseDeployment(project: string, stack: string, release: string, recovery?: DeploymentRecoveryInput,
    infrastructure?: ReleaseTransition, applicationChange?: ApplicationChange) {
    const { scope, scopeKey, journal, before, placement, selected, baseline, previous, next, requestFor, previousDeclarationCommit } =
      await this.releaseDeploymentSources(project, stack, release);
    const overlap = infrastructure === 'seamless';
    if (overlap && (this.clusterStop || recovery || previousDeclarationCommit || !placement.activated ||
        !placement.confirmation || placement.confirmation.id !== selected.release ||
        placement.confirmation.manifestSha256 !== selected.manifestSha256 || next.receipt.digest === selected.prepared))
      throw Error('Handoff requires a confirmed immutable allocation, unchanged registration and a different prepared release');
    if (!overlap && placement.handoff)
      throw Error('A live delegation requires a reviewed handoff. A conventional replacement cannot address a delegated slot');
    let live: Awaited<ReturnType<ProjectService['inspectNodeHandoff']>> | undefined;
    if (overlap) {
      try {
        live = await this.callStackTarget(scope, selected, 'OmnitronProject', 'inspectNodeHandoff', scope) as typeof live;
      } catch (error) {
        if ((error as { code?: string })?.code === 'PEER_METHOD_NOT_FOUND')
          throw Error('The enrolled receiver lacks installed handoff. No stop or migration was requested', { cause: error });
        throw error;
      }
      if (live?.protocol !== 1 || live.project !== project || live.stack !== stack ||
          live.runtime !== (placement.handoff?.execution.stack ?? 'deployed') ||
          live.manifestSha256 !== selected.manifestSha256 || live.owner !== previous.admitted.ownerFingerprint ||
          (placement.handoff && placement.handoff.route !== live.route))
        throw Error('The installed owner and serving gateway did not attest the selected release');
      if (next.opened.config.apps.some(app => app.requestOnlyEntry)) {
        const proof = this.daemonStateStore.kvGetSync<string>('release:installations:' + next.receipt.digest, { strict: true });
        if (!proof || proof !== live.installations) throw Error('The paired application installations were not confirmed');
      }
    }
    const fallback = recovery ? await this.replacementSource(scope, recovery.release, selected.nodeId, baseline.fingerprint) : previous;
    const qualified = recovery ? await this.inspectRecoveryHistory(scope, placement.receipt.digest, previous, next, fallback, recovery) : undefined;
    let applicationPlan: ApplicationPlan | undefined;
    const expansion = applicationChange && 'returnOf' in applicationChange
      ? this.recordedDeployment(project, stack, applicationChange.returnOf) : null;
    if (applicationChange) {
      if (infrastructure !== 'preserve' || recovery || previousDeclarationCommit || !isApplicationChange(applicationChange))
        throw Error('Application changes require a preserved, immutable deployment without migrations');
      if ('returnOf' in applicationChange) {
        if (!expansion || expansion.review.preservation?.mode !== 'applications-only' ||
            !['selected', 'starting', 'confirmed'].includes(expansion.phase) ||
            expansion.stopId !== placement.sourceStop.id || expansion.selectionDigest !== placement.receipt.digest ||
            expansion.review.nodeId !== selected.nodeId || expansion.review.release !== selected.release ||
            expansion.review.prepared !== selected.prepared || expansion.review.rollback.release !== release ||
            expansion.review.rollback.prepared !== next.receipt.digest)
          throw Error('The selected expansion does not authorize this application return');
      } else if (!placement.activated || !placement.confirmation || placement.confirmation.id !== selected.release ||
          placement.confirmation.manifestSha256 !== selected.manifestSha256)
        throw Error('Confirm the incumbent release before expanding its application set');
      applicationPlan = planApplicationChange(applicationChange, deploymentApplications(previous), deploymentApplications(next), expansion ?? undefined);
    }
    const forward = await this.placementPreflight(requestFor(next.receipt), next, previous, qualified, applicationPlan);
    const pendingPreserved = infrastructure === 'preserve' && !placement.activated &&
      !placement.confirmation && !!placement.receipt.preservation;
    const reverse = next === fallback ? forward : await this.placementPreflight(requestFor(fallback.receipt), fallback, previous, qualified);
    const preserve = infrastructure === 'preserve' || overlap;
    // Check the actual publication authority before an application stop, including a
    // return that needs static files when the incoming release carries none.
    if (!preserve && (next.admitted.staticsDir || fallback.admitted.staticsDir)) {
      const node = next.opened.stackConfig.nodes?.[0];
      if (!node || node.nodeId !== selected.nodeId) throw Error('No selected gateway recipient');
      const target = await this.targetForStackNode(node);
      if (target.expectedHostFingerprint !== next.target.fingerprint) throw Error('Gateway recipient identity changed');
      await this.deployer.reviewStaticSelector(target, gatewayStaticLinkName(project, stack));
    }
    const stop = await this.reviewStackStop(project, stack, preserve);
    const target = stop.targets[0], runtime = target?.runtime;
    if (forward.toNodeId !== selected.nodeId || reverse.toNodeId !== selected.nodeId || !isDeepStrictEqual(forward.source, reverse.source) ||
        !stop.digest || stop.targets.length !== 1 || !runtime || !['running','stopped'].includes(runtime.phase ?? '') ||
        target.node !== stackNodeKey(selected.host, selected.port) || target.definitionSha256 !== forward.source.definition ||
        runtime.project !== forward.source.project || runtime.stack !== forward.source.stack || runtime.revision !== forward.source.revision ||
        journal.inspect(scope).revision !== before.revision)
      throw Error('The running allocation, registered recipient or stop review changed during deployment admission');
    let preservation: import('../shared/dto/project.js').ReleasePreservation | undefined;
    const returningStopped = pendingPreserved && runtime.phase === 'stopped';
    const returningPartial = pendingPreserved && runtime.phase === 'running';
    await this.checkReceiverStart(scope, placement, live ? { project, stack: 'deployed' } : forward.source,
      returningPartial ? 'running-preserved' : returningStopped, !!applicationPlan);
    let gatewayPair: GatewayPairReview | undefined;
    let directPreview: { serving: string; pair: import('../shared/dto/project.js').DirectGatewayPair } | undefined;
    if (preserve) {
      const [node] = before.nodes;
      if (recovery || previousDeclarationCommit || previous.receipt.digest !== selected.prepared ||
          next.admitted.ownerFingerprint !== previous.admitted.ownerFingerprint || runtime.phase !== (returningStopped ? 'stopped' : 'running') ||
          !stop.keepInfrastructure || before.nodes.length !== 1 || !node?.applications || node.host !== selected.host ||
          node.nodeId !== selected.nodeId || node.port !== selected.port)
        throw Error('Preservation requires the same running allocation, execution owner and unchanged registration');
      const failedReview = returningStopped && placement.sourceStop.deploymentReview;
      const failed = failedReview && this.recordedDeployment(project, stack, failedReview);
      if (failed && failed.startRefusal === 'gateway') {
        const candidate = await this.reviewStackStartIntent(project, stack,
          { release: next.receipt.release, infrastructure: 'preserve' }, { remoteSource: next });
        preservation = reviewUnchangedGatewayReturn(scope, selected, placement.receipt.digest, target.inventorySha256,
          next.admitted.ownerFingerprint, candidate, failed);
      } else {
        const serves = (source: typeof next) => this.staticDirOf(mergeInfrastructure(source.opened.config, source.opened.stackConfig), source.opened.sourceRoot);
        const oldPortal = serves(previous), newPortal = serves(next);
        if (oldPortal || newPortal) {
          const serving = previous.admitted.staticsDir, incoming = next.admitted.staticsDir;
          if (!oldPortal || !newPortal || !serving || !incoming) throw Error('A gateway handoff requires both immutable static builds');
          const { releaseTreeDigest } = await import('../release/runtime-provenance.js');
          const [sourceTree, targetTree] = await Promise.all([releaseTreeDigest(serving, true), releaseTreeDigest(incoming, true)]);
          if (live) gatewayPair = { route: live.route, serving, statics: { source: sourceTree, target: targetTree } };
          else if (sourceTree !== targetTree) {
            // A retained release selected by an earlier full reconciliation
            // need not have a staging receipt. Its backlink is in this exact
            // placement, independently rechecked against both release trees.
            const prior = placement.receipt.preservation?.direct;
            const origin = placement.receipt.migrationBaseline;
            const returning = prior && prior.targetTree === sourceTree && prior.sourceTree === targetTree &&
              origin && 'release' in origin && origin.release === next.receipt.release && origin.manifestSha256 === next.receipt.manifestSha256;
            const digest = returning ? prior.previous :
              this.daemonStateStore.kvGetSync<string>(preparedGatewayKey(next.receipt.digest), { strict: true });
            if (!digest) throw Error('Stage the changed gateway build with the Files publication before preserving infrastructure');
            const recipient = confirmReleaseRecipient(next.opened.stackConfig, selected.nodeId, next.target);
            const admin = await this.enrolledPublisher(selected.nodeId, next.target,
              await this.publicationTarget(recipient, selected.nodeId, next.target));
            const pair = await this.deployer.directGatewayPair(admin, gatewayStaticLinkName(project, stack),
              { digest, sourceTree, targetTree });
            if (returning && pair.previous !== prior.digest) throw Error('Gateway selection changed before return');
            directPreview = { serving, pair };
          }
        }
        let previewGatewayLua: import('../infrastructure/config-payload.js').ConfigFile[] | undefined;
        let expectedModule: { file: string; from: string; to: string } | undefined;
        const priorModule = placement.receipt.preservation?.gatewayLua;
        const origin = placement.receipt.migrationBaseline;
        const returningModule = priorModule && origin && 'release' in origin &&
          origin.release === next.receipt.release && origin.manifestSha256 === next.receipt.manifestSha256;
        const stagedModule = !live && oldPortal && newPortal &&
          this.daemonStateStore.kvGetSync<string>(preparedModuleKey(next.receipt.digest), { strict: true }) === next.receipt.manifestSha256;
        if (returningModule || stagedModule) {
          if (live || !oldPortal || !newPortal) throw Error('Gateway Lua cannot change during a listener handoff');
          const [priorFiles, after] = await Promise.all([this.gatewayFilesFor(previous), this.gatewayFilesFor(next)]);
          const { gatewayDelta } = await import('../infrastructure/gateway-lua.js');
          const delta = gatewayDelta(priorFiles, after);
          expectedModule = delta;
          if (returningModule && (priorModule.to !== delta.from || priorModule.from !== delta.to))
            throw Error('Gateway return no longer inverts the approved module');
          previewGatewayLua = priorFiles;
        }
        const inspect = (remoteSource: typeof next) => this.reviewStackStartIntent(project, stack,
          { release: remoteSource.receipt.release, infrastructure: 'preserve' }, { remoteSource, ...(gatewayPair && { gatewayPair }),
            ...(remoteSource === next && previewGatewayLua && { previewGatewayLua }),
            ...(remoteSource === next && directPreview && { directPreview }) });
        const [candidate, incumbent] = await Promise.all([inspect(next), inspect(previous)]);
        preservation = reviewReleasePreservation(scope, selected, placement.receipt.digest,
          target.inventorySha256, next.admitted.ownerFingerprint, candidate, incumbent, directPreview?.pair);
        const projected = preservation.gatewayLua;
        if (projected?.file !== expectedModule?.file || projected?.from !== expectedModule?.from || projected?.to !== expectedModule?.to)
          throw Error('The recipient projected a different gateway module');
      }
    }
    if (applicationPlan) {
      const handles = (names: string[]) => names.map(name => ProjectService.handleKey(runtime.project, runtime.stack, name)).sort();
      const actual = [...target.applications ?? []].sort();
      if (!preservation || preservation.gatewayLua || preservation.direct || preservation.unchangedGateway ||
          (expansion && (expansion.review.preservation?.mode !== 'applications-only' ||
            !inversePreservedLaunch(expansion.review.preservation, preservation))) ||
          (!isDeepStrictEqual(actual, handles(applicationPlan.current)) &&
            !(expansion && (returningPartial || returningStopped) && isDeepStrictEqual(actual, handles(applicationPlan.next)))))
        throw Error('The application plan requires its exact stopped or running owner inventory and unchanged gateway');
    }
    let recoveryOf: string | undefined;
    let reuseStopId: string | undefined;
    if (runtime.phase === 'stopped' && !recovery && !previousDeclarationCommit && !placement.activated && !placement.confirmation &&
        (returningStopped || (!preserve && !placement.receipt.preservation))) {
      const stopKey = 'stack:' + scopeKey + ':last-stop';
      const last = this.daemonStateStore.kvGetSync<StackStopProgress>(stopKey, { strict: true });
      const parent = last?.deploymentReview && this.recordedDeployment(project, stack, last.deploymentReview);
      // A stopped owner also occurs during an ordinary start, or after a lost reply.
      // Only a local pre-launch refusal can authorize the exact inverse of this selection.
      if (parent && parent.startRefusal) {
        const prior = parent.review, original = placement.sourceStop;
        const refusal = (parent.phase === 'starting' && parent.startRefusal === 'frontend') ||
          (parent.phase === 'selected' && (parent.startRefusal === 'installation' || (returningStopped && parent.startRefusal === 'gateway')));
        if (!refusal || !!prior.preservation !== returningStopped || prior.recoveryOf || !last || last.phase !== 'stopped' ||
            !last.intentCommitted || last.supersededAt || last.returnedFrom || !!last.keepInfrastructure !== returningStopped || !last.completedAt ||
            last.id !== original.id || last.id !== parent.stopId || last.completedAt !== original.completedAt ||
            last.nodes.length !== 1 || last.nodes[0]?.outcome !== 'stopped' ||
            last.nodes[0].operationId !== original.nodes[0]?.operationId ||
            last.nodes[0].node !== original.nodes[0]?.node || last.nodes[0].observedAt !== original.nodes[0]?.observedAt ||
            (last.nodes[0].nodeId !== undefined && last.nodes[0].nodeId !== selected.nodeId) ||
            !isDeepStrictEqual(last.nodes[0].execution, { project: runtime.project, stack: runtime.stack, revision: runtime.revision }) ||
            last.nodes[0].definition !== target.definitionSha256 ||
            parent.selectionDigest !== placement.receipt.digest || prior.nodeId !== selected.nodeId ||
            prior.prepared !== selected.prepared || prior.release !== selected.release ||
            previous.receipt.digest !== prior.prepared || prior.rollback.release !== release || prior.rollback.prepared !== next.receipt.digest ||
            !isDeepStrictEqual(prior.stop.applications, target.applications))
          throw Error('The stopped deployment does not match its reviewed return');
        if (returningStopped) {
          const out = prior.preservation, back = preservation;
          if (out?.mode !== 'applications-only' || !back ||
              !isDeepStrictEqual(out, placement.receipt.preservation) || prior.postWriteRecovery ||
              out.forward !== back.rollback || out.rollback !== back.forward || out.owner !== back.owner ||
              out.inventory !== back.inventory || out.inventory !== last.nodes[0].retainedInventory)
            throw Error('Preserved installation refusal does not authorize this return');
          if (parent.startRefusal === 'gateway') {
            if (back.unchangedGateway !== prior.digest || !out.gatewayLua || back.gatewayLua || back.direct ||
                back.infrastructure !== out.gatewayLua.previousInfrastructure)
              throw Error('The gateway refusal did not retain the approved release');
          } else if (parent.startRefusal !== 'installation' || !inversePreservedLaunch(out, back))
            throw Error('Preserved installation refusal does not authorize this return');
          reuseStopId = last.id;
        }
        await this.verifyPlacementDonor(scope, placement);
        const proof = prior.postWriteRecovery;
        if (proof) {
          const incumbent = await this.preparedRemoteRelease(project, stack, proof.incumbent.release, proof.incumbent.prepared);
          const verified = await this.inspectRecoveryHistory(scope, parent.priorSelection, incumbent, previous, next,
            { release, runId: proof.runId, probeCommit: proof.probeCommit });
          if (verified.proofDigest !== proof.proofDigest) throw Error('The original recovery qualification evidence changed');
        }
        if (!isDeepStrictEqual(this.daemonStateStore.kvGetSync(stopKey, { strict: true }), last) ||
            !isDeepStrictEqual(this.recordedDeployment(project, stack, prior.digest), parent))
          throw Error('The original stop or deployment changed during return review');
        recoveryOf = prior.digest;
      }
    }
    if (returningStopped && !reuseStopId) throw Error('A stopped preserved owner requires a confirmed installation refusal');
    if (runtime.phase === 'running') {
      const info = await this.withRemoteAppStatuses(project, this.getStack(project, stack));
      const identity = { id: selected.release, manifestSha256: selected.manifestSha256 };
      if (!confirmsRelease(info, identity)) {
        if (overlap || (applicationPlan && !expansion)) throw Error('A handoff or expansion cannot replace a partially started allocation');
        const lastStop = this.daemonStateStore.kvGetSync<StackStopProgress>('stack:' + scopeKey + ':last-stop', { strict: true });
        const parent = lastStop?.deploymentReview && this.daemonStateStore.kvGetSync<RemoteDeploymentOperation>(
          'release:deployment:' + scopeKey + ':' + lastStop.deploymentReview, { strict: true });
        if (!parent || parent.startRefusal || !['starting', 'confirmed'].includes(parent.phase) || parent.stopId !== lastStop?.id ||
            parent.stopId !== placement.sourceStop.id || parent.selectionDigest !== placement.receipt.digest ||
            parent.review.project !== project || parent.review.stack !== stack || parent.review.digest !== lastStop?.deploymentReview ||
            parent.review.nodeId !== selected.nodeId || parent.review.prepared !== selected.prepared ||
            parent.review.rollback.release !== release || parent.review.rollback.prepared !== next.receipt.digest ||
            !accountsForPartialStart(info, identity, target.node, returningPartial))
          throw Error('The recipient has not confirmed the current release or a reviewed return from a partial start');
        if (returningPartial) {
          // A lost start reply is not proof of failure. Require a newer running
          // allocation, a missing application and an observed owner for every
          // survivor. The old stop is historical and must never be reused.
          const original = placement.sourceStop, stopped = original.nodes[0], out = parent.review.preservation;
          const prior = stopped?.execution;
          if (parent.phase !== 'starting' || parent.review.recoveryOf || parent.review.postWriteRecovery ||
              parent.review.release !== selected.release || !lastStop || lastStop.phase !== 'stopped' ||
              !lastStop.keepInfrastructure || !lastStop.intentCommitted || !lastStop.completedAt || lastStop.supersededAt ||
              lastStop.returnedFrom || lastStop.error || lastStop.deploymentReview !== original.deploymentReview ||
              lastStop.completedAt !== original.completedAt || lastStop.nodes.length !== 1 || lastStop.nodes[0]?.outcome !== 'stopped' ||
              lastStop.nodes[0].operationId !== stopped?.operationId || lastStop.nodes[0].node !== stopped?.node ||
              lastStop.nodes[0].observedAt !== stopped?.observedAt || lastStop.nodes[0].definition !== stopped?.definition ||
              (lastStop.nodes[0].nodeId !== undefined && lastStop.nodes[0].nodeId !== selected.nodeId) ||
              !isDeepStrictEqual(lastStop.nodes[0].execution, prior) ||
              !prior || runtime.project !== prior.project || runtime.stack !== prior.stack || runtime.revision === undefined ||
              runtime.revision <= prior.revision || out?.mode !== 'applications-only' || !preservation ||
              !isDeepStrictEqual(out, placement.receipt.preservation) || out.inventory !== lastStop.nodes[0].retainedInventory ||
              !inversePreservedLaunch(out, preservation))
            throw Error('The incomplete launch does not match the original preserved deployment');
          const request = { ...scope, applications: true, keepInfrastructure: true };
          const observed = await this.callStackTarget(scope, selected, 'OmnitronProject', 'inspectNodeStackStop', request) as NodeStackStopInventory;
          this.validateStopInventory(request, observed);
          const apps = info.placements?.[0]?.apps;
          if (stackStopReview(scope, [{ node: target.node, inventory: observed }], true).digest !== stop.digest ||
              !apps || !observed.execution?.apps.every(entry =>
                apps.some(app => entry.name === `${runtime.project}/${runtime.stack}/${app.name}`)) ||
              !apps.every(app => !app.process || observed.execution?.apps.some(entry =>
                entry.name === app.process!.name && entry.generation === app.process!.generation)) ||
              !isDeepStrictEqual(this.daemonStateStore.kvGetSync('stack:' + scopeKey + ':last-stop', { strict: true }), lastStop) ||
              !isDeepStrictEqual(this.recordedDeployment(project, stack, parent.review.digest), parent))
            throw Error('The partial launch changed during the preserved return review');
        }
        recoveryOf = parent.review.digest;
      }
      if (returningPartial && !recoveryOf)
        throw Error('Confirm the running deployment before selecting another release');
    }
    if (journal.inspect(scope).revision !== before.revision || this.registeredRemoteScope(project, stack).fingerprint !== baseline.fingerprint)
      throw Error('Release selection or registration changed during deployment admission');
    if (overlap) {
      if (!live || !preservation || live.inventory !== preservation.inventory || live.revision !== runtime.revision ||
          live.runtime !== runtime.stack || runtime.project !== project ||
          next.receipt.release !== release || next.receipt.nodeId !== selected.nodeId)
        throw Error('The reviewed owner, allocation or retained inventory changed during handoff');
      const request: HandoffRequest = { ...scope, nodeId: selected.nodeId, route: live.route, membership: live.membership,
        definition: live.definition, retention: preservation,
        ...(gatewayPair && { statics: gatewayPair.statics }),
        source: { release: selected.release, prepared: selected.prepared, manifestSha256: selected.manifestSha256 },
        target: { release, prepared: next.receipt.digest, manifestSha256: next.receipt.manifestSha256 } };
      const ticket = await this.callStackTarget(scope, selected, 'OmnitronProject', 'reviewNodeHandoff', request) as HandoffTicket;
      const review = handoffDeployment(request, ticket);
      if (ticket.expiresAt <= Date.now() || before.revision !== journal.inspect(scope).revision ||
          baseline.fingerprint !== this.registeredRemoteScope(project, stack).fingerprint)
        throw Error('The recipient admission expired or the deployment changed during handoff');
      return { review, priorSelection: placement.receipt.digest, next, previous, fallback,
        handoff: { request, ticket, review: review.digest }, revision: before.revision };
    }
    const values = { ...scope, nodeId: selected.nodeId, release, prepared: next.receipt.digest,
      rollback: { release: fallback.receipt.release, prepared: fallback.receipt.digest },
      ...(applicationPlan && { applicationPlan }),
      ...(preservation && { preservation }),
      ...(qualified && recovery && { postWriteRecovery: {
        incumbent: { release: selected.release, prepared: previous.receipt.digest },
        runId: recovery.runId, probeCommit: recovery.probeCommit, proofDigest: qualified.proofDigest,
      } }),
      stop: { digest: stop.digest, applications: target.applications ?? [], containers: preservation ? [] : target.containers ?? [],
        ...(preservation && { retainedContainers: target.containers ?? [] }) },
      ...(previousDeclarationCommit && { previousDeclarationCommit }), ...(recoveryOf && { recoveryOf }), ...(reuseStopId && { reuseStopId }) };
    const review: RemoteReleaseDeployment = { ...values, digest: stackDefinitionFingerprint([
      'omnitron/remote-release-deployment/v1', before.revision, placement.receipt.digest, forward, reverse, values,
    ]) };
    return { review, priorSelection: placement.receipt.digest, next, previous, fallback };
  }

  private physicalRestore?: (request: InspectPhysicalRestore) => Promise<PhysicalRestoreEvidence>;
  private preparePhysicalCopy: ((plan: RehearsalCopyPlan, previous?: RehearsalCopyReceipt) => Promise<RehearsalCopyReceipt>) | undefined;
  private runPrivateMigrations: ((plan: MigrationRehearsalPlan, archive: string, readOnly: boolean, runtime: () => Promise<number>) => Promise<MigrationRehearsalResult>) | undefined;
  setPhysicalRestoreInspector(inspect: (request: InspectPhysicalRestore) => Promise<PhysicalRestoreEvidence>,
    prepare?: (plan: RehearsalCopyPlan, previous?: RehearsalCopyReceipt) => Promise<RehearsalCopyReceipt>,
    rehearse?: NonNullable<ProjectService['runPrivateMigrations']>): void {
    this.physicalRestore = inspect;
    this.preparePhysicalCopy = prepare;
    this.runPrivateMigrations = rehearse;
  }

  /** Inspect a possible first write. A closed physical observation cannot issue a start or route decision. */
  async inspectFirstWrite(request: InspectFirstWrite): Promise<FirstWriteInspection> {
    if (Object.keys(request).some(key => !['project','stack','release','verifyRunId'].includes(key)))
      throw Error('Only the project, stack, candidate release and optional native verify run ID are accepted');
    const { project, stack, release, verifyRunId } = request;
    stackExecutionKey(request);
    (await import('../release/load.js')).assertReleaseId(release);
    if (verifyRunId !== undefined) validateRunId(verifyRunId);
    const { scope, journal, before, placement, selected, previous, next, requestFor } =
      await this.releaseDeploymentSources(project, stack, release);
    if (!placement.activated || previous.receipt.release === next.receipt.release)
      throw Error('First-write inspection requires an activated incumbent and a separate prepared candidate');
    const intent = await this.inspectPlacementIntent(requestFor(next.receipt), next);
    if (!isDeepStrictEqual(intent.from, intent.to) || before.nodes.some(node => node.host !== selected.host ||
        node.port !== selected.port || (node.nodeId && node.nodeId !== selected.nodeId)))
      throw Error('First-write inspection requires one enrolled source and the same candidate recipient');
    let migrationHistory: FirstWriteInspection['migrationHistory'] | undefined;
    try { await this.verifyPlacementHistory(scope, intent, previous); }
    catch (error) {
      if (!(error instanceof DeploymentMigrationRefusal) || error.history.kind !== 'added-migrations') throw error;
      migrationHistory = error.history;
    }
    if (!migrationHistory) throw Error('Use the standard deployment review for a release with compatible migration history');
    const observe = () => this.observeSelectedOwner(scope, selected, previous,
      () => this.withRemoteAppStatuses(project, this.getStack(project, stack)));
    const owner = await observe();
    let physical: FirstWriteInspection['physical'] = { state: 'unverified', reason: owner.stop
      ? 'Supply the completed native service-data-adopt verify run ID to re-read the stopped source and reserved receiver.'
      : 'The source is serving. Its exact full stop and isolated restored volumes are required for a current physical verification.' };
    if (owner.stop && verifyRunId) {
      if (!this.physicalRestore) throw Error('The authenticated physical restore inspector is unavailable on this controller');
      const proof = await this.physicalRestore({ ...scope, verifyRunId });
      const endpoints = () => confirmFirstWriteCopy(request, owner, proof, id => this.placementRecipient(id));
      const enrollment = endpoints();
      const fresh = await this.releaseDeploymentSources(project, stack, release);
      if (!isDeepStrictEqual(fresh.previous.receipt, previous.receipt) || !isDeepStrictEqual(fresh.next.receipt, next.receipt))
        throw Error('A reviewed release changed during physical inspection');
      if (!isDeepStrictEqual(owner, await observe())) throw Error('The source execution changed during physical inspection');
      if (!isDeepStrictEqual(enrollment, endpoints())) throw Error('A physical endpoint was re-enrolled during first-write inspection');
      physical = { state: 'verified-closed-copy', evidence: proof };
    }
    intent.recheckIntent();
    if (!isDeepStrictEqual(before, journal.inspect(scope))) throw Error('Release placement changed during first-write inspection');
    return { ...scope, protocol: 1, ok: false, writeAdmission: 'withheld', selectionDigest: placement.receipt.digest, selectedPrepared: selected.prepared,
      incumbent: previous.receipt,
      candidate: next.receipt, migrationHistory, owner, physical, missing: missingFirstWriteAuthorities };
  }

  async prepareRehearsal(request: PrepareRehearsalRequest): Promise<PrepareRehearsalResult> {
    if (!request || Object.keys(request).some(key => !['project','stack','release','verifyRunId','operationId','review'].includes(key)))
      throw Error('Choose an exact release, verify run and rehearsal operation');
    const { project, stack, release, verifyRunId, operationId, review } = request;
    validateRunId(operationId); validateRunId(verifyRunId);
    if (review !== undefined && (typeof review !== 'string' || !/^[a-f0-9]{64}$/.test(review))) throw Error('An exact rehearsal review is required');
    const inspect = async () => rehearsalCopyPlan(await this.inspectFirstWrite({ project, stack, release, verifyRunId }), operationId);
    const plan = await inspect();
    if (review === undefined) return { state: 'awaiting-confirmation', plan };
    if (review !== plan.digest || !this.preparePhysicalCopy) throw Error('The rehearsal review changed or this controller cannot prepare a private copy');
    return this.materializeRehearsal(plan, this.preparePhysicalCopy, inspect);
  }

  @RecoveryMutation()
  private async materializeRehearsal(plan: RehearsalCopyPlan, prepare: NonNullable<ProjectService['preparePhysicalCopy']>,
    inspect: () => Promise<RehearsalCopyPlan>): Promise<PrepareRehearsalResult> {
    const key = 'release:private-rehearsal:' + plan.operationId;
    type State = { plan: RehearsalCopyPlan; receipt?: RehearsalCopyReceipt };
    const reservation = this.daemonStateStore.kvUpdateSync<State>(key, prior => {
      if (prior && !isDeepStrictEqual(prior.plan, plan)) throw Error('Another rehearsal already owns this operation ID');
      return prior ?? { plan };
    });
    // Always re-observe even a completed reservation. The receiver refuses to overwrite a published copy.
    const receipt = await prepare(plan, reservation.receipt);
    checkRehearsalCopy(plan, receipt);
    if (!isDeepStrictEqual(await inspect(), plan)) throw Error('The release or physical recovery boundary changed while preparing the private data');
    this.daemonStateStore.kvUpdateSync<State>(key, prior => {
      if (!prior || !isDeepStrictEqual(prior.plan, plan) || (prior.receipt && !isDeepStrictEqual(prior.receipt, receipt)))
        throw Error('The recorded rehearsal reservation or receipt has changed');
      return { plan, receipt };
    });
    return { state: 'prepared', plan, receipt };
  }

  async rehearseMigrations(request: RehearseMigrationsRequest): Promise<MigrationRehearsalResult> {
    if (!request || Object.keys(request).some(key => !['project','stack','release','app','operationId','review'].includes(key)) ||
      typeof request.app !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(request.app) ||
      (request.review !== undefined && (typeof request.review !== 'string' || !/^[a-f0-9]{64}$/.test(request.review))))
      throw Error('Choose a prepared pair, declared application and exact release');
    const { project, stack, release, operationId, app, review } = request;
    validateRunId(operationId);
    const saved = this.daemonStateStore.kvGetSync<{ plan: RehearsalCopyPlan; receipt?: RehearsalCopyReceipt }>(
      'release:private-rehearsal:' + operationId, { strict: true });
    if (!saved?.receipt || saved.plan.project !== project || saved.plan.stack !== stack || saved.plan.release !== release)
      throw Error('A confirmed private pair for this exact release and stack is required');
    const { verifyRunId } = saved.plan;
    const inspect = async () => {
      const fresh = await this.inspectFirstWrite({ project, stack, release, verifyRunId });
      if (!isDeepStrictEqual(rehearsalCopyPlan(fresh, operationId), saved.plan)) throw Error('The approved recovery boundary changed');
      const { previous, next } = await this.releaseDeploymentSources(project, stack, release);
      if (next.receipt.digest !== fresh.candidate.digest || previous.receipt.digest !== fresh.incumbent.digest)
        throw Error('Release selection changed during private rehearsal admission');
      return planRehearsalMigrations(saved.plan, saved.receipt!, app, previous.admitted, next.admitted,
        next.opened.config, next.opened.stackConfig, fresh.migrationHistory);
    };
    const { plan, archive } = await inspect();
    const key = 'release:private-migration:' + operationId;
    type Reservation = { plan: MigrationRehearsalPlan; terminal?: MigrationRehearsalResult };
    const prior = this.daemonStateStore.kvGetSync<Reservation>(key, { strict: true });
    if (prior && !isDeepStrictEqual(prior.plan, plan)) throw Error('Another migration review already owns this working pair');
    if (review === undefined && !prior) return { state: 'awaiting-confirmation', writeAdmission: 'withheld', plan };
    if (review !== undefined && review !== plan.digest) throw Error('The migration trial review changed');
    const run = this.runPrivateMigrations;
    if (!run) throw Error('The authenticated private migration executor is unavailable');
    const runtimePid = async () => {
      const receiver = plan.copy.receiver;
      const ssh = await this.resolveNodeCredentials?.(receiver.host, receiver.daemonPort, receiver.nodeId);
      if (!ssh || ssh.host !== receiver.host) throw Error('The migration rehearsal receiver is not registered');
      const target = withNodeCredentials({ host: receiver.host, daemonPort: receiver.daemonPort, registrationId: receiver.nodeId }, ssh);
      if (target.expectedHostFingerprint !== receiver.fingerprint || (target.sshPort ?? 22) !== receiver.sshPort)
        throw Error('The migration rehearsal receiver registration changed');
      const runtime = (await this.deployer.inspectInstalledBundle(target)).applicationRuntime;
      assertResidentApplicationRuntime(runtime);
      assertReleaseTarget(plan.target, runtime.target);
      return runtime.execution!.pid;
    };
    const observe = async (readOnly: boolean, reservation: Reservation) => {
      const result = await run(plan, archive, readOnly, runtimePid);
      if (!isDeepStrictEqual(result.plan, plan) || result.writeAdmission !== 'withheld') throw Error('Private trial returned a different binding');
      if (reservation.terminal && !isDeepStrictEqual(reservation.terminal, result))
        throw Error('The receiver no longer confirms the recorded migration outcome');
      if (result.state === 'verified') {
        checkMigrationRehearsal(plan, result.receipt);
        if (!isDeepStrictEqual((await inspect()).plan, plan)) throw Error('Recovery boundary changed while verifying private migrations');
      }
      if (!reservation.terminal && (result.state === 'verified' || result.state === 'refused')) {
        this.daemonStateStore.kvUpdateSync<Reservation>(key, current => {
          if (!current || !isDeepStrictEqual(current.plan, plan) || (current.terminal && !isDeepStrictEqual(current.terminal, result)))
            throw Error('The recorded migration outcome changed');
          return { plan, terminal: result };
        });
      }
      return result;
    };
    if (prior && (review === undefined || prior.terminal)) return observe(true, prior);
    return recoveryState.run('rehearseMigrations', async () => {
      const reservation = this.daemonStateStore.kvUpdateSync<Reservation>(key, current => {
        if (current && !isDeepStrictEqual(current.plan, plan)) throw Error('Another migration trial owns this working pair');
        return current ?? { plan };
      });
      return observe(!!reservation.terminal, reservation);
    });
  }

  private async confirmRemoteRelease(scope: StackExecutionScope, release: string, manifest: string): Promise<IStackInfo> {
    const info = await this.withRemoteAppStatuses(scope.project, this.getStack(scope.project, scope.stack));
    if (!confirmsRelease(info, { id: release, manifestSha256: manifest }))
      throw Error('The recipient has not confirmed every application on release ' + release + '. Inspect stack status and release evidence');
    return info;
  }

  private async observeSelectedOwner(scope: StackExecutionScope, selected: NonNullable<RemotePlacement['selected']>,
    source: Awaited<ReturnType<ProjectService['selectedReturnSource']>>, running: () => Promise<IStackInfo>) {
    const declared = source.opened.stackConfig;
    const names = nodeApplicationNames(declared, declared.nodes![0]!, this.resolveStackApps(declared, source.opened.config).map(app => app.name));
    const expected = new Map(names.map(name => {
      const files = source.admitted.files.filter(file => file.app === name);
      if (files.length !== 1) throw Error('The selected release lacks a unique artifact for application ' + name);
      return [name, files[0]!.sha256];
    }));
    const target = this.placementRecipient(selected.nodeId, selected);
    const rpc = this.getSlaveConnector().pinnedService(selected.host, selected.port, selected.nodeId, target.managementIdentity, 'OmnitronProject');
    return inspectFirstWriteOwner({ ...scope, release: selected.release }, selected, expected, async stoppedReleaseFor => {
      const input = { ...scope, applications: true, ...(stoppedReleaseFor && { stoppedReleaseFor }) };
      const observed = await rpc('inspectNodeStackStop', input) as NodeStackStopInventory;
      this.validateStopInventory(input, observed);
      return observed;
    }, running, () => this.daemonStateStore.kvGetSync<StackStopProgress>('stack:' + stackExecutionKey(scope) + ':last-stop', { strict: true }));
  }

  /** Reconcile a lost standalone start reply while the selected applications can still prove their launch. */
  @RecoveryMutation()
  async confirmServingRelease(request: import('../shared/dto/project.js').ConfirmServingRelease): Promise<IStackInfo> {
    await this.requireNoColdBatch();
    const scope = { project: request.project, stack: request.stack };
    const key = stackExecutionKey(scope), journal = new StackTargets(this.daemonStateStore);
    const before = journal.inspect(scope), placement = before.placement, selected = placement?.selected;
    const [node] = before.nodes;
    if (!placement || !selected || selected.release !== request.release || selected.manifestSha256 !== request.manifestSha256 ||
        selected.nodeId !== request.nodeId || before.nodes.length !== 1 || node?.nodeId !== selected.nodeId ||
        node.host !== selected.host || node.port !== selected.port || !node.applications || !isDeepStrictEqual(placement.from, {
          host: selected.host, port: selected.port, nodeId: selected.nodeId, pin: selected.pin,
        })) throw Error('Confirm the exact immutable release and its original enrolled recipient');
    const target = this.placementRecipient(selected.nodeId, selected);
    const registration = this.registeredRemoteScope(scope.project, scope.stack).fingerprint;
    const stop = () => this.daemonStateStore.kvGetSync<StackStopProgress>('stack:' + key + ':last-stop', { strict: true });
    const original = stop();
    if (!original || original.id !== placement.sourceStop.id || original.phase !== 'stopped' || !original.intentCommitted ||
        original.keepInfrastructure || original.deploymentReview || original.nodes.length !== 1)
      throw Error('A standalone selection with its original completed full stop is required');
    const journals = request.journalRuns ?? [];
    if (!Array.isArray(journals) || journals.length > 16) throw Error('Select up to 16 retained deployment journals');
    for (const id of new Set(journals)) {
      validateRunId(id);
      const run = await this.recoveryPipelines?.getRunStatus?.(id);
      if (!run?.review || !run.completedAt || (run.review.projects.length && !run.review.projects.includes(scope.project)) ||
          (run.activity && (run.activity.project !== scope.project || run.activity.stack !== scope.stack ||
            run.activity.releaseId !== selected.release || run.activity.manifestSha256 !== selected.manifestSha256 ||
            (run.activity.kind !== 'build' && run.activity.nodeId !== selected.nodeId))))
        throw Error('The requested Pipeline journal is unfinished, unavailable or belongs to another release');
    }
    const assertCurrent = () => {
      this.assertDeploymentOwner(scope);
      this.migrations.assertIdle(scope);
      if (this.startsInFlight.has(key) || this.stopsInFlight.has(key) || this.rereading?.has(scope.project) ||
          this.ownershipFrozen || this.reconcilingStacks || this.resumingInstalled || this.clusterStop ||
          journal.inspect(scope).revision !== before.revision || !isDeepStrictEqual(original, stop()) ||
          this.registeredRemoteScope(scope.project, scope.stack).fingerprint !== registration ||
          !isDeepStrictEqual(target, this.placementRecipient(selected.nodeId, selected)))
        throw Error('The selected release, recipient or lifecycle operation changed during confirmation');
    };
    assertCurrent();
    const source = await this.selectedReturnSource(scope, placement);
    const info = await this.confirmRemoteRelease(scope, selected.release, selected.manifestSha256);
    const owner = await this.observeSelectedOwner(scope, selected, source, async () => info);
    const stopped = placement.sourceStop.nodes[0]?.execution;
    if (!stopped || owner.phase !== 'running' || owner.project !== stopped.project || owner.stack !== stopped.stack || owner.revision <= stopped.revision)
      throw Error('The running allocation must be newer than the selected full stop');
    await this.requireNoColdBatch();
    assertCurrent();
    let confirmed = placement.confirmation;
    if (!confirmed || journals.some(id => !confirmed?.journalRuns?.includes(id)))
      confirmed = this.acknowledgeServingPlacement(scope, placement, info, original.supersededAt, journals);
    return { ...info, launchConfirmation: confirmed };
  }

  private recordedDeployment(project: string, stack: string, digest: string) {
    const key = stackExecutionKey({ project, stack });
    const op = this.daemonStateStore.kvGetSync<RemoteDeploymentOperation>('release:deployment:' + key + ':' + digest, { strict: true });
    if (op?.review?.digest === digest && op.review.project === project && op.review.stack === stack) return op;
    return null;
  }

  private deploymentProgress(project: string, stack: string, placement: RemotePlacement, stop: StackStopProgress | null): StackDeploymentProgress | undefined {
    const active = this.remoteDeployments?.get(stackExecutionKey({ project, stack }));
    const pending = this.pendingHandoff({ project, stack }, placement);
    if (pending) {
      const { review, request } = pending.execution;
      return { review, phase: 'starting', nodeId: request.nodeId, release: request.target.release, rollbackRelease: request.source.release };
    }
    const handoff = placement.handoff;
    if (handoff && placement.selected && (!active || active.digest === handoff.review))
      return { review: handoff.review, phase: 'confirmed', nodeId: placement.selected.nodeId,
        release: placement.selected.release, rollbackRelease: handoff.source.release, manifestSha256: placement.selected.manifestSha256 };
    const digest = active?.digest ?? stop?.deploymentReview;
    if (!digest) return undefined;
    const op = this.recordedDeployment(project, stack, digest);
    const selected = placement.selected;
    if (!op || !selected || selected.nodeId !== op.review.nodeId) return undefined;
    // A removed registration can leave historical receipts under the same project and stack names.
    const source = this.daemonStateStore.kvGetSync<PreparedRemoteSourceRecord>(remoteReleaseSourceKey(project, stack, op.review.prepared), { strict: true });
    if (!source || source.release !== op.review.release || source.input.nodeId !== selected.nodeId || source.recipient !== selected.pin ||
        source.registration !== this.findRegisteredRemoteScope(project, stack)?.fingerprint) return undefined;
    const currentStop = stop?.deploymentReview === digest ? stop : undefined;
    if (op.stopId && currentStop?.id !== op.stopId) return undefined;
    if (!currentStop && (op.phase !== 'stopping' || (stop?.id ?? null) !== op.priorStop)) return undefined;
    const targetSelected = placement.receipt.digest === op.selectionDigest && selected.release === op.review.release &&
      selected.prepared === op.review.prepared && placement.sourceStop.id === op.stopId;
    if (!targetSelected && (placement.receipt.digest !== op.priorSelection || ['selected', 'starting', 'confirmed'].includes(op.phase)))
      return undefined;
    return {
      review: digest, phase: op.phase, nodeId: selected.nodeId, release: op.review.release, rollbackRelease: op.review.rollback.release,
      ...(currentStop && { stopId: currentStop.id }),
      ...(currentStop?.phase === 'failed' && currentStop.error && { error: currentStop.error }),
      ...(op.review.postWriteRecovery && { recoveryRunId: op.review.postWriteRecovery.runId }),
      ...(targetSelected && op.startRefusal && { startRefusal: op.startRefusal }),
      ...(targetSelected && { manifestSha256: selected.manifestSha256 }),
    };
  }

  /** Reopening the deploy dialog must lead back to the same durable stop and selection. */
  private pendingReleaseDeployment(project: string, stack: string, placement: RemotePlacement) {
    const pending = this.pendingHandoff({ project, stack }, placement);
    if (pending) return { review: handoffDeployment(pending.execution.request, pending.execution.ticket), phase: 'starting' as const };
    const key = stackExecutionKey({ project, stack });
    const stop = this.daemonStateStore.kvGetSync<StackStopProgress>('stack:' + key + ':last-stop', { strict: true });
    if (!stop?.deploymentReview) return null;
    const op = this.recordedDeployment(project, stack, stop.deploymentReview);
    if (!op) throw Error('The stop receipt refers to a missing or conflicting release deployment');
    if (op.phase === 'confirmed' || (op.stopId && op.stopId !== stop.id) ||
        (op.priorSelection !== placement.receipt.digest && op.selectionDigest !== placement.receipt.digest)) return null;
    return { review: op.review, phase: op.phase };
  }

  /** Bind the launch journal to the generations attested by the recipient, including after a lost reply. */
  private async confirmReviewedStart(scope: StackExecutionScope, placement: RemotePlacement, info: IStackInfo) {
    const selected = placement.selected!, stopped = placement.sourceStop.nodes[0]?.execution;
    const journal = new StackTargets(this.daemonStateStore), target = this.placementRecipient(selected.nodeId, selected);
    const rpc = this.getSlaveConnector().pinnedService(selected.host, selected.port, selected.nodeId, target.managementIdentity, 'OmnitronProject');
    const request = { ...scope, applications: true };
    const owner = await rpc('inspectNodeStackStop', request) as NodeStackStopInventory;
    this.validateStopInventory(request, owner);
    const state = journal.inspect(scope), [node] = state.nodes, execution = owner.execution;
    const apps = info.placements?.[0]?.apps ?? [];
    if (!stopped || !execution || execution.phase !== 'running' || execution.project !== stopped.project || execution.stack !== stopped.stack ||
        !Number.isSafeInteger(execution.revision) || execution.revision <= stopped.revision ||
        state.nodes.length !== 1 || node?.nodeId !== selected.nodeId || node.host !== selected.host || node.port !== selected.port ||
        state.placement?.receipt.digest !== placement.receipt.digest || apps.length !== execution.apps.length ||
        !apps.every(app => app.expected && app.process?.generation && execution.apps.some(other =>
          other.name === app.process!.name && other.generation === app.process!.generation)) ||
        !isDeepStrictEqual(target, this.placementRecipient(selected.nodeId, selected)))
      throw Error('The recipient has not confirmed the reviewed application generations');
    if (placement.receipt.preservation && provisionedInventory(owner.containers) !== placement.receipt.preservation.inventory)
      throw Error('The recipient lost a retained container before launch confirmation');
    if (!placement.activated) {
      const proof = placement.receipt.preservation;
      this.setInfrastructurePolicy(scope.project, scope.stack, proof?.forward ?? null, !proof);
    }
    return this.acknowledgeServingPlacement(scope, placement, info);
  }

  private acknowledgeServingPlacement(scope: StackExecutionScope, placement: RemotePlacement, info: IStackInfo, at?: string, journals: string[] = []) {
    const selected = placement.selected!;
    const proof = { ...(placement.confirmation ?? launchConfirmation(info, { id: selected.release, manifestSha256: selected.manifestSha256 },
      selected.nodeId, at ?? new Date().toISOString())) };
    if (journals.length) proof.journalRuns = [...new Set([...(proof.journalRuns ?? []), ...journals])];
    if (placement.sourceStop.completedAt) proof.startAfter = placement.sourceStop.completedAt;
    if (!placement.activated) {
      this.updateEnabledStacks(scope.project, scope.stack, true);
      this.markPriorStopSuperseded(scope.project, scope.stack, placement.sourceStop.id);
    }
    new StackTargets(this.daemonStateStore).activated(scope, placement.receipt.digest, proof);
    return proof;
  }

  @RecoveryMutation()
  async deployReviewedRelease(project: string, stack: string, release: string, digest: string, recovery?: DeploymentRecoveryInput,
    infrastructure?: ReleaseTransition, observeRefusal?: true, dispatch?: DeploymentDispatch, applicationChange?: ApplicationChange): Promise<IStackInfo> {
    const scope = { project, stack }, key = stackExecutionKey(scope);
    if (applicationChange !== undefined && (!isApplicationChange(applicationChange) || infrastructure !== 'preserve' || recovery || dispatch))
      throw Error('An application change requires an explicit reviewed preserve request');
    if (infrastructure !== undefined && ((infrastructure !== 'preserve' && infrastructure !== 'seamless') || recovery !== undefined))
      throw Error('Invalid preserved deployment options');
    if (!/^[a-f0-9]{64}$/.test(digest)) throw Error('An exact deployment review from check-release is required');
    if (recovery !== undefined) await validateDeploymentRecovery(recovery);
    const inFlight = this.remoteDeployments ??= new Map();
    const active = inFlight.get(key);
    if (active) {
      if (active.digest !== digest || active.release !== release || active.infrastructure !== infrastructure ||
          !isDeepStrictEqual(active.applicationChange, applicationChange))
        throw Error('Another release deployment owns this stack');
      if (recovery && !isDeepStrictEqual(active.recovery, recovery)) throw Error('Conflicting recovery qualification for an active deployment');
      return active.result;
    }
    if (dispatch !== undefined) claimDispatch(this.daemonStateStore, key, digest, dispatch);
    const result = (infrastructure === 'seamless'
      ? this.runReviewedHandoff(scope, release, digest, dispatch)
      : this.runReviewedRelease(scope, release, digest, recovery, infrastructure, observeRefusal, dispatch, applicationChange)).finally(() => inFlight.delete(key));
    inFlight.set(key, { release, digest, ...(recovery && { recovery }), ...(infrastructure && { infrastructure }),
      ...(applicationChange && { applicationChange }), result });
    return result;
  }

  /** The placement CAS is the durable commit point. Loss of the response
   * before it may only resume the same operation against the original pin. */
  private pendingHandoff(scope: StackExecutionScope, placement?: RemotePlacement): HandoffOperation | null {
    const op = this.daemonStateStore.kvGetSync<HandoffOperation>('release:handoff:' + stackExecutionKey(scope), { strict: true });
    if (!op) return null;
    const { request, ticket, review } = op.execution;
    if (stackExecutionKey(request) !== stackExecutionKey(scope) || handoffDeployment(request, ticket).digest !== review)
      throw Error('The recorded handoff no longer matches its review');
    const live = placement ?? this.placement(scope.project, scope.stack);
    if (live?.handoff?.review === review && live.handoff.operationId === ticket.operationId &&
        live.selected?.prepared === request.target.prepared && op.receipt?.to === live.handoff.route) return null;
    if (!live?.selected || live.receipt.digest !== request.retention.sourcePlacement ||
        live.selected.prepared !== request.source.prepared || live.selected.nodeId !== request.nodeId)
      throw Error('Handoff lost its original placement. Inspect both slots before continuing');
    return op;
  }

  private afterReleaseConfirmed(event: ConfirmedRelease): void {
    // Leave the dispatch single-flight before checking for other owners. No
    // maintenance error, including a bad observer, may reject a deployment.
    setImmediate(() => {
      try { this.emit('release:confirmed', event); }
      catch { this.logger.warn('Release retention could not start'); }
    });
  }

  /** In-process only. Hold the same SQLite writer as stop, selection,
   * preparation and handoff for the final synchronous retirement. */
  withUnreferencedRelease<T>(event: ConfirmedRelease, candidate: { id: string; digest: string },
    commit: (upload?: string) => T): T | undefined {
    const db = this.daemonStateStore.initSync();
    if (db.inTransaction) return undefined;
    return db.transaction(() => {
      if (this.activeReleasePreparationCount || this.handingOff || this.installedResume?.busy || this.coordinatingResume) return undefined;
      this.captureRecoveryState();
      const { project, stack, release, review, manifestSha256 } = event;
      const live = this.placement(project, stack);
      const stop = this.daemonStateStore.kvGetSync<StackStopProgress>('stack:' + stackExecutionKey(event) + ':last-stop', { strict: true });
      const op = live && this.deploymentProgress(project, stack, live, stop);
      if (!live?.selected || !live.activated || !live.confirmation || live.confirmation.id !== release ||
          live.confirmation.manifestSha256 !== manifestSha256 || live.selected.release !== release ||
          live.selected.manifestSha256 !== manifestSha256 || live.selected.nodeId !== live.confirmation.nodeId ||
          op?.phase !== 'confirmed' || op.nodeId !== live.selected.nodeId || op.review !== review || op.release !== release ||
          op.manifestSha256 !== manifestSha256 ||
          !op.rollbackRelease || op.error || op.startRefusal || [release, op.rollbackRelease].includes(candidate.id)) return undefined;
      const proof = unreferencedArchive(db, event, candidate, live);
      return proof ? commit(proof.upload) : undefined;
    }).immediate();
  }

  /** Only after physical retirement and audit on the publishing controller.
   * Revalidate the consumed Files grant again as the pinned peer is acquired. */
  async notifyArchiveRetirement(event: ConfirmedRelease, candidate: { id: string; digest: string }, upload: string,
    stillEligible?: () => boolean, previous?: ArchiveNotice['previous']) {
    const read = () => stillEligible && !stillEligible() ? undefined : this.withUnreferencedRelease(event, candidate, current => {
      const live = this.placement(event.project, event.stack), selected = live?.selected;
      const [node] = live?.sourceStop.nodes ?? [];
      if (current !== upload || !selected || !live?.confirmation || live.sourceStop.nodes.length !== 1 ||
          node?.nodeId !== selected.nodeId || node.outcome !== 'stopped' || !node.operationId || !node.definition ||
          !node.execution || this.registeredRemoteScope(event.project, event.stack).fingerprint !== live.registration ||
          process.env['OMNITRON_RELEASES_DIR'] !== undefined) return undefined;
      if (previous) {
        const original = this.recordedDeployment(event.project, event.stack, previous.review);
        if (original?.phase !== 'confirmed' || original.review.nodeId !== selected.nodeId ||
            original.review.release !== previous.successor || original.startRefusal) return undefined;
      }
      const stop = this.daemonStateStore.kvGetSync<StackStopProgress>('stack:' + stackExecutionKey(event) + ':last-stop', { strict: true });
      const rollback = this.deploymentProgress(event.project, event.stack, live, stop)?.rollbackRelease;
      if (!rollback || rollback === candidate.id) return undefined;
      const source = path.join(releasesRoot(), candidate.id), history = path.join(source, retiredArtifacts);
      if (fs.lstatSync(path.join(source, 'artifacts'), { throwIfNoEntry: false }) ||
          !fs.lstatSync(history, { throwIfNoEntry: false })?.isDirectory() ||
          fs.realpathSync.native(history) !== history || fs.readdirSync(history).length) return undefined;
      const target = this.placementRecipient(selected.nodeId, selected);
      return { target, nodeId: selected.nodeId, notice: {
        event, upload, digest: candidate.digest, rollback, stop: node.operationId, definition: node.definition,
        ...(previous && { previous }),
        revision: node.execution.revision, apps: live.confirmation.apps.map(({ handle, generation, pid }) => ({ handle, generation, pid })),
      } satisfies ArchiveNotice };
    });
    const issued = read();
    if (!issued) return false;
    const { target, nodeId, notice } = issued;
    const rpc = this.getSlaveConnector().pinnedService(target.host, target.port, nodeId, target.managementIdentity, 'OmnitronFileNode');
    return await rpc('confirmArchiveRetirement', notice, async () => {
      if (!isDeepStrictEqual(issued, read())) throw Error('Release retirement ownership changed');
    }) === true;
  }

  /** This narrower authority concerns executable directories. Never infer it
   * from a transfer, a path supplied by the publisher, or a missing config. */
  private applicationAllocation(scope: StackExecutionScope) {
    const { project, stack } = scope;
    this.registry.recoveryDigest();
    const registrations = this.registry.listRegistrations();
    const [registration] = registrations;
    const config = this.getLoadedConfig(project);
    const stacks = config && this.resolveStacks(config, project);
    const allocation = stacks?.[NODE_STACK];
    if (!config || !stacks || Object.keys(stacks).length !== 1 || !allocation || allocation.type !== 'local' ||
        allocation.installedHandoff || allocation.infrastructureOwnership !== 'controller' ||
        !isDeepStrictEqual(allocation.managedOrigin, { project, stack }) ||
        registrations.length !== 1 || registration?.name !== project || registration.configuration ||
        registration.path !== '/opt/omnitron/projects/' + project || !registration.registeredAt ||
        this.retainedConfiguration || this.localSelection(project, NODE_STACK).read().release) return undefined;
    const rows = this.orchestrator.list();
    if (!rows.length || rows.length !== config.apps.length) return undefined;
    const apps = config.apps.map(app => {
      const name = project + '/' + NODE_STACK + '/' + app.name;
      const handle = this.orchestrator.getHandle(name);
      const row = rows.find(item => item.name === name);
      if (!row || handle?.name !== name || !sameLaunchCode(handle.entry, app) || !app.releaseRoot ||
          app.cwd !== app.releaseRoot || handle.entry.cwd !== app.cwd)
        throw Error('Unexpected application allocation');
      return { app: app.name, root: app.releaseRoot, row };
    });
    return { registration: registration.registeredAt, apps };
  }

  async confirmArchiveRetirement(notice: ArchiveNotice, guard: (root: string, release: string) => string,
    confirmOwner: () => Promise<void>) {
    return retainRecipientArchive(notice, this.daemonStateStore, this.orchestrator, confirmOwner, (root, release) => {
      const peer = guard(root, release);
      this.captureRecoveryState();
      this.nodeStackStop.assertMutable();
      if (this.clusterStop || this.activeReleasePreparationCount || this.handingOff || this.installedResume?.busy || this.coordinatingResume)
        throw Error('The receiver is not idle');
      const { project, stack } = notice.event;
      const config = this.getLoadedConfig(project), registration = this.registry.get(project);
      const allocation = config && this.resolveStacks(config, project)[NODE_STACK];
      if (!config || !registration || !allocation || allocation.type !== 'local' || allocation.installedHandoff ||
          allocation.infrastructureOwnership !== 'controller' || !isDeepStrictEqual(allocation.managedOrigin, { project, stack }))
        throw Error('Expected a controller-owned application allocation');
      return { peer, registration: registration.registeredAt, runtime: { project, stack: NODE_STACK },
        stopped: this.nodeStackStop.archiveStop({ project, stack }) };
    }, () => this.applicationAllocation(notice.event));
  }

  private async runReviewedHandoff(scope: StackExecutionScope, release: string, digest: string, dispatch?: DeploymentDispatch): Promise<IStackInfo> {
    await this.requireNoColdBatch();
    this.migrations.assertIdle(scope);
    if (this.clusterStop) throw Error('A cluster handoff requires a recipient-fenced deployment adapter');
    const { project, stack } = scope, journal = new StackTargets(this.daemonStateStore);
    const key = 'release:handoff:' + stackExecutionKey(scope);
    const { placement, revision } = journal.inspect(scope), selected = placement?.selected;
    if (!placement || !selected) throw Error('A confirmed live placement is required');
    const read = () => this.withRemoteAppStatuses(project, this.getStack(project, stack));
    let op = this.pendingHandoff(scope, placement);
    if (dispatch && op) throw Error('A handoff already owns the reviewed release');
    if (!op && placement.handoff?.review === digest && selected.release === release) return read();
    if (!op) {
      const previous = this.daemonStateStore.kvGetSync<HandoffOperation>(key, { strict: true });
      const proof = await this.reviewReleaseDeployment(project, stack, release, undefined, 'seamless');
      // A handoff activates the recipient directly, outside deployRemoteStack.
      // Check after review and before reserving the operation.
      await assertPlacementOpen(this.placementFleet, [selected]);
      if (!proof.handoff || proof.handoff.review !== digest || proof.revision !== revision ||
          proof.priorSelection !== placement.receipt.digest || journal.inspect(scope).revision !== revision)
        throw Error('The reviewed handoff or its return path changed before submission');
      this.rememberRemoteSource(proof.previous.receipt, proof.previous.record);
      this.rememberRemoteSource(proof.next.receipt, proof.next.record);
      const reservation = { execution: proof.handoff, registration: placement.registration, revision };
      op = this.daemonStateStore.kvUpdateSync<HandoffOperation>(key, current => {
        if (dispatch) assertDispatchOwner(this.daemonStateStore, stackExecutionKey(scope), dispatch);
        if (!isDeepStrictEqual(previous, current)) throw Error('Another release handoff owns the stack');
        return reservation;
      });
    } else if (!op.receipt) {
      // A pending submission may still execute. A saved receipt needs observation only.
      await assertPlacementOpen(this.placementFleet, [selected]);
    }
    const { execution, registration, revision: expectedRevision } = op, { request, ticket } = execution;
    const recheck = () => {
      this.migrations.assertIdle(scope);
      if (expectedRevision !== revision || journal.inspect(scope).revision !== revision ||
          registration !== this.registeredRemoteScope(project, stack).fingerprint ||
          execution.review !== digest || request.target.release !== release || selected.manifestSha256 !== request.source.manifestSha256 ||
          selected.release !== request.source.release || this.ownershipFrozen)
        throw Error('The registered source or controller changed during handoff');
      this.placementRecipient(selected.nodeId, selected);
    };
    recheck();
    if (!op.receipt) {
      const answer = await this.callStackTarget(scope, selected, 'OmnitronProject', 'executeNodeHandoff', execution);
      const receipt = verifyHandoffReceipt(execution, answer as InstalledHandoffReceipt);
      op = this.daemonStateStore.kvUpdateSync<HandoffOperation>(key, current => {
        if (!current || !isDeepStrictEqual(current, op)) throw Error('The handoff reservation changed');
        return { ...current, receipt };
      });
    }
    const receipt = verifyHandoffReceipt(execution, op.receipt!);
    const slot = oppositeInstalledStack(placement.handoff?.execution.stack ?? 'deployed');
    if (receipt.plan.stack !== slot) throw Error('The handoff did not reach the reviewed slot');
    const live = await this.callStackTarget(scope, selected, 'OmnitronProject', 'inspectNodeHandoff', scope) as
      Awaited<ReturnType<ProjectService['inspectNodeHandoff']>>;
    if (live?.protocol !== 1 || live.project !== project || live.stack !== stack || live.route !== receipt.to ||
        live.runtime !== slot || live.revision !== receipt.plan.revision || live.definition !== request.definition ||
        live.inventory !== request.retention.inventory || live.owner !== request.retention.owner ||
        live.manifestSha256 !== request.target.manifestSha256)
      throw Error('The recipient has not confirmed the new gateway and worker assignment');
    const identity = { id: release, manifestSha256: request.target.manifestSha256 };
    const info = await this.askNodes(project, { ...this.getStack(project, stack), selectedRelease: identity }, slot);
    const confirmation = launchConfirmation(info.info, identity, selected.nodeId, new Date().toISOString());
    const target = { ...selected, ...request.target };
    const overlap = handoffDeployment(request, ticket).preservation;
    journal.confirmHandoff(scope, { revision, registration, source: selected, target, overlap,
      route: receipt.to, confirmation, execution: receipt.plan, operationId: ticket.operationId, review: digest }, recheck);
    this.afterReleaseConfirmed({ ...scope, release, review: digest, manifestSha256: confirmation.manifestSha256 });
    return read();
  }

  private async runReviewedRelease(scope: StackExecutionScope, release: string, digest: string, recovery?: DeploymentRecoveryInput,
    infrastructure?: 'preserve', observeRefusal?: true, dispatch?: DeploymentDispatch, applicationChange?: ApplicationChange): Promise<IStackInfo> {
    await this.requireNoColdBatch();
    const { project, stack } = scope, scopeKey = stackExecutionKey(scope);
    if (this.pendingHandoff(scope)) throw Error('A live handoff cannot continue through the stop and start path');
    const key = 'release:deployment:' + scopeKey + ':' + digest;
    const currentStop = () => this.daemonStateStore.kvGetSync<StackStopProgress>('stack:' + scopeKey + ':last-stop', { strict: true });
    const route = () => this.placement(project, stack);
    const checkBeforeStop = async (selection: string, nodeId: string) => {
      const current = route();
      if (current?.receipt.digest !== selection || current.selected?.nodeId !== nodeId)
        throw Error('The previously selected release changed before the reviewed stop');
      await assertPlacementOpen(this.placementFleet, [current.selected]);
      if (route()?.receipt.digest !== selection) throw Error('Placement changed during Fleet admission');
    };
    let op = this.daemonStateStore.kvGetSync<RemoteDeploymentOperation>(key, { strict: true });
    const needsNewStopReview = Boolean(op);
    if (dispatch && op) throw Error('A deployment already owns the reviewed release');
    if (!op) {
      const proof = await this.reviewReleaseDeployment(project, stack, release, recovery, infrastructure, applicationChange);
      if (proof.review.digest !== digest) throw Error('The deployment review changed. Check the release again before stopping');
      await checkBeforeStop(proof.priorSelection, proof.review.nodeId);
      this.rememberRemoteSource(proof.previous.receipt, proof.previous.record);
      this.rememberRemoteSource(proof.next.receipt, proof.next.record);
      if (proof.review.postWriteRecovery) this.rememberRemoteSource(proof.fallback.receipt, proof.fallback.record);
      op = this.daemonStateStore.kvUpdateSync<RemoteDeploymentOperation>(key, prior => {
        if (dispatch) assertDispatchOwner(this.daemonStateStore, scopeKey, dispatch);
        return prior ?? {
          review: proof.review, priorSelection: proof.priorSelection, priorStop: currentStop()?.id ?? null, phase: 'stopping',
        };
      });
    }
    if (op.review.release !== release || op.review.project !== project || op.review.stack !== stack || op.review.digest !== digest)
      throw Error('Release does not match the reviewed operation');
    const plan = op.review;
    if (!isDeepStrictEqual(applicationChange, plan.applicationPlan?.change))
      throw Error('The original application change and review must be supplied together');
    if (plan.preservation?.mode === 'overlap' || !!plan.preservation !== (infrastructure === 'preserve'))
      throw Error('Infrastructure mode differs from the reviewed deployment');
    const originalRecovery = recoveryFromDeployment(plan);
    if (recovery && !isDeepStrictEqual(recovery, originalRecovery)) throw Error('Recovery does not match the original deployment review');
    // A prior request may have settled after the caller's last observation.
    if ((observeRefusal || plan.preservation) && op.startRefusal) throw Error('The release failed before launch. Review its recorded return');
    const advance = (change: Partial<RemoteDeploymentOperation>) => {
      op = this.daemonStateStore.kvUpdateSync<RemoteDeploymentOperation>(key, prior => {
        if (!prior || !isDeepStrictEqual(prior, op)) throw Error('Concurrent deployment progress changed; inspect the original operation');
        const updated = { ...prior, ...change };
        if (prior.phase === 'selected' && change.phase === 'starting') delete updated.startRefusal;
        return updated;
      });
    };
    const request: PlacementRequest = { ...scope, fromNodeId: plan.nodeId, destination: { release, prepared: plan.prepared },
      ...(plan.previousDeclarationCommit && { previousDeclarationCommit: plan.previousDeclarationCommit }) };
    if (op.phase === 'stopping') {
      if (route()?.receipt.digest !== op.priorSelection) throw Error('The previously selected release changed before the reviewed stop');
      let stop = currentStop();
      if (stop?.deploymentReview !== digest) {
        if ((stop?.id ?? null) !== op.priorStop) throw Error('Another stop superseded this deployment review');
        // A retry of an interrupted request must still prove both sources before the first stop.
        if (needsNewStopReview && (await this.reviewReleaseDeployment(project, stack, release, originalRecovery, infrastructure, applicationChange)).review.digest !== digest)
          throw Error('Release, return source or recipient changed before stopping');
        if (needsNewStopReview) await checkBeforeStop(op.priorSelection, plan.nodeId);
        if (plan.reuseStopId) {
          // Transfer the deployment binding only. A second physical stop
          // could advance the recipient revision or invalidate its delegation.
          const original = stop;
          this.daemonStateStore.kvUpdateSync<StackStopProgress>('stack:' + scopeKey + ':last-stop', current => {
            const parent = plan.recoveryOf && this.recordedDeployment(project, stack, plan.recoveryOf);
            if (!plan.preservation || !current || !isDeepStrictEqual(current, original) || current.id !== plan.reuseStopId ||
                !current.keepInfrastructure || current.returnedFrom || current.supersededAt || !current.completedAt ||
                current.phase !== 'stopped' || !current.intentCommitted || !parent || parent.phase !== 'selected' ||
                (plan.preservation.unchangedGateway !== undefined
                  ? parent.startRefusal !== 'gateway' || plan.preservation.unchangedGateway !== parent.review.digest
                  : parent.startRefusal !== 'installation') || parent.selectionDigest !== op!.priorSelection ||
                parent.stopId !== current.id || current.deploymentReview !== parent.review.digest ||
                parent.review.rollback.prepared !== plan.prepared || parent.review.prepared !== plan.rollback.prepared ||
                current.nodes[0]?.retainedInventory !== plan.preservation.inventory || route()?.receipt.digest !== op!.priorSelection)
              throw Error('The original installation refusal changed before returning');
            return { ...current, returnedFrom: parent.review.digest, deploymentReview: digest };
          });
        } else await this.stopStack(project, stack, plan.stop.digest, !!plan.preservation, undefined, digest);
        stop = currentStop();
      }
      if (stop?.deploymentReview !== digest || stop.phase !== 'stopped' || !stop.intentCommitted || stop.supersededAt ||
          !!stop.keepInfrastructure !== !!plan.preservation ||
          (plan.preservation && stop.nodes[0]?.retainedInventory !== plan.preservation.inventory))
        throw Error('The original reviewed stop is unconfirmed; inspect its receipt before continuing');
      advance({ phase: 'stopped', stopId: stop.id });
    }
    let inspected: Awaited<ReturnType<ProjectService['inspectRemotePlacement']>> | undefined;
    if (op.phase === 'stopped') {
      this.assertDeploymentOwner(request, digest);
      await this.requireNoColdBatch();
      if (route()?.receipt.digest !== op.priorSelection) throw Error('Placement changed after stopping');
      inspected = await this.inspectRemotePlacement(request, digest);
      const placement = inspected.value.receipt;
      if (placement.stopId !== op.stopId) throw Error('The stop receipt changed before release selection');
      advance({ phase: 'selecting', selectionDigest: placement.digest });
    }
    if (op.phase === 'selecting') {
      const selection = { ...request, review: op.selectionDigest! };
      // Commit the fresh inspection synchronously. Only a resumed operation
      // needs to distinguish a lost selection reply from a pending write.
      if (inspected) this.commitRemotePlacement(selection, inspected, digest);
      else await this.selectRemotePlacement(selection, digest);
      advance({ phase: 'selected' });
    }
    // The selected manifest can outlive this operation. A new stop or a new
    // registration invalidates the old authority even while the bytes match.
    const { stopId, selectionDigest } = op;
    const currentDeployment = (phase: RemoteDeploymentOperation['phase']) => {
      const live = route(), stop = currentStop();
      const progress = live && this.deploymentProgress(project, stack, live, stop);
      if (!live?.selected || live.receipt.digest !== selectionDigest || live.selected.prepared !== plan.prepared ||
          live.selected.release !== release || live.sourceStop.id !== stopId ||
          stop?.deploymentReview !== digest || stop.phase !== 'stopped' || !stop.intentCommitted ||
          !!stop.keepInfrastructure !== !!plan.preservation || !isDeepStrictEqual(live.receipt.preservation, plan.preservation) ||
          (plan.preservation && stop.nodes[0]?.retainedInventory !== plan.preservation.inventory) ||
          progress?.review !== digest || progress.phase !== phase || progress.manifestSha256 !== live.selected.manifestSha256)
        throw Error('This deployment has been superseded or its stop and selection are no longer confirmed');
      return { live, selected: live.selected, progress };
    };
    const { selected } = currentDeployment(op.phase);
    if (op.phase === 'selected') {
      const modulePair = plan.preservation?.gatewayLua;
      if (modulePair && plan.preservation) {
        const source = await this.preparedRemoteRelease(project, stack, release, selected.prepared);
        const target = await this.gatewayFilesFor(source);
        const placement = currentDeployment('selected').live;
        await this.checkReceiverStart(scope, placement, undefined, true);
        await this.verifyPlacementDonor(scope, placement);
        const authority = () => {
          const { live } = currentDeployment('selected');
          const stop = currentStop(), node = stop?.nodes[0];
          if (stop?.supersededAt || !stop?.completedAt || !stop.keepInfrastructure || live.activated || live.confirmation ||
              stop.nodes.length !== 1 || node?.outcome !== 'stopped' || !node.operationId ||
              node.operationId !== live.sourceStop.nodes[0]?.operationId || node.nodeId !== selected.nodeId ||
              source.admitted.ownerFingerprint !== plan.preservation?.owner || source.target.pin !== selected.pin ||
              !this.preparationCurrent(scope)(source.record.registration, selected.nodeId, selected.pin))
            throw Error('Gateway module selection no longer owns this preserved stop');
          return node.operationId;
        };
        // The receiver persists the outcome before replying. Reconciliation after
        // a lost reply must use exactly this operation and never redispatch HUP.
        await assertPlacementOpen(this.placementFleet, [selected]);
        const change: GatewayModuleRequest = {
          ...scope, operation: digest, pair: modulePair, target, inventory: plan.preservation.inventory, stop: authority(),
        };
        const result = await this.callStackTarget(scope, selected, 'OmnitronInfra', 'selectGatewayModule', change);
        authority();
        if (isDeepStrictEqual(result, { operation: digest, phase: 'refused' })) {
          advance({ phase: 'selected', startRefusal: 'gateway' });
          throw Error('Gateway rejected the staged module and verified restoration before reload');
        }
        if (!isDeepStrictEqual(result, { operation: digest, phase: 'confirmed' }))
          throw Error('The selected gateway module has not been confirmed');
      }
      const direct = plan.preservation?.direct;
      if (direct) {
        // A lost reply leaves the operation in selected. Only the exact
        // durable receiver receipt can confirm an already changed link.
        const source = await this.preparedRemoteRelease(project, stack, release, selected.prepared);
        const node = confirmReleaseRecipient(source.opened.stackConfig, selected.nodeId, source.target);
        const admin = await this.enrolledPublisher(selected.nodeId, source.target,
          await this.publicationTarget(node, selected.nodeId, source.target));
        const check = () => {
          const { live } = currentDeployment('selected');
          const stop = currentStop();
          if (stop?.supersededAt || !stop?.completedAt || !stop.keepInfrastructure || live.activated || live.confirmation ||
              source.admitted.ownerFingerprint !== plan.preservation?.owner ||
              source.target.pin !== selected.pin || admin.expectedHostFingerprint !== source.target.fingerprint ||
              direct.link !== gatewayStaticLinkName(project, stack) ||
              !this.preparationCurrent(scope)(source.record.registration, selected.nodeId, selected.pin))
            throw Error('Gateway publication authority changed after selection');
        };
        check();
        const verify = async () => {
          const { live } = currentDeployment('selected');
          await this.checkReceiverStart(scope, live, undefined, true);
          await this.verifyPlacementDonor(scope, live);
          await assertPlacementOpen(this.placementFleet, [selected]);
        };
        await this.deployer.directGatewayPair(admin, direct.link, direct,
          { previous: direct.previous, sourceGeneration: direct.sourceGeneration, verify, check });
        check();
      }
      // Keep a held deployment retryable in 'selected'. 'starting' retries
      // only observe a launch that might already have reached the recipient.
      await assertPlacementOpen(this.placementFleet, [selected]);
      currentDeployment('selected');
      advance({ phase: 'starting' });
      try {
        await this.startStack(project, stack, { source: 'operator', release, ...(plan.preservation
          ? { infrastructure: 'preserve' as const, review: plan.preservation.forward }
          : { infrastructure: 'reconcile' as const }) }, digest);
      } catch (error) {
        // Only a completed refusal before any migration or launch permits another
        // explicit submission. Lost replies must still go through confirmation.
        if (error instanceof InstallationIncomplete) {
          currentDeployment('starting');
          advance({ phase: 'selected', startRefusal: 'installation' });
        } else if (!plan.preservation && error instanceof FrontendNotDeliveredError) {
          currentDeployment('starting');
          advance({ startRefusal: 'frontend' });
        }
        throw error;
      }
    }
    // Re-read the same infrastructure and installed owner even if the first
    // confirmation was lost. A launch receipt cannot attest a later observation.
    if (op.startRefusal) throw Error('The release failed before launch. Review its recorded return');
    if (plan.preservation) {
      const remoteSource = await this.preparedRemoteRelease(project, stack, release, selected.prepared);
      const checked = await this.reviewStackStartIntent(project, stack, { release, infrastructure: 'preserve' }, { remoteSource });
      const current = checked.targets[0]?.infrastructure;
      if (checked.digest !== plan.preservation.forward || checked.targets.length !== 1 ||
          remoteSource.admitted.ownerFingerprint !== plan.preservation.owner || current?.digest !== plan.preservation.infrastructure ||
          !Array.isArray(current.checks) || current.checks.some(check => check.state !== 'pass') ||
          provisionedInventory(current.containers) !== plan.preservation.inventory)
        throw Error('The retained infrastructure or owner changed during launch confirmation');
      currentDeployment(op.phase);
    }
    // Once submitted, a start is observed rather than reissued after a disconnect or controller restart.
    const info = await this.confirmRemoteRelease(scope, release, selected.manifestSha256);
    if (plan.applicationPlan && !isDeepStrictEqual(info.placements?.[0]?.apps.map(app => app.name).sort(), plan.applicationPlan.next))
      throw Error('The active applications differ from the reviewed application plan');
    const { live } = currentDeployment(op.phase);
    if (live.confirmation) info.launchConfirmation = live.confirmation;
    else if (op.phase !== 'confirmed') info.launchConfirmation = await this.confirmReviewedStart(scope, live, info);
    if (!matchesReviewedLaunch(info, plan.nodeId))
      throw Error('The current processes no longer confirm the reviewed launch. Inspect the original receipt and stack status.');
    const fresh = op.phase !== 'confirmed';
    if (fresh) advance({ phase: 'confirmed' });
    info.deploymentOperation = currentDeployment('confirmed').progress;
    if (fresh) this.afterReleaseConfirmed({ ...scope, release, review: digest, manifestSha256: selected.manifestSha256 });
    return info;
  }

  @RecoveryMutation()
  async selectRemotePlacement(request: PlacementRequest & { review: string }, deployment?: string): Promise<PlacementReceipt> {
    this.assertDeploymentOwner(request, deployment);
    if (!/^[a-f0-9]{64}$/.test(request.review)) throw Error('An exact placement review digest is required');
    await this.requireNoColdBatch();
    const previous = this.placement(request.project, request.stack);
    if (previous?.receipt.digest === request.review && previous.receipt.fromNodeId === request.fromNodeId &&
        previous.receipt.registrationChange?.previousDeclarationCommit === request.previousDeclarationCommit &&
        ('registered' in request.destination ? previous.selected === null : previous.selected?.prepared === request.destination.prepared &&
          previous.selected.release === request.destination.release)) {
      await this.verifyPendingPlacementHistory(request, previous);
      return previous.receipt;
    }
    const inspected = await this.inspectRemotePlacement(request, deployment);
    return this.commitRemotePlacement(request, inspected, deployment);
  }

  private commitRemotePlacement(request: PlacementRequest & { review: string },
    { value, revision, recheck }: Awaited<ReturnType<ProjectService['inspectRemotePlacement']>>, deployment?: string): PlacementReceipt {
    if (value.receipt.digest !== request.review) throw Error('Remote placement review changed; inspect the current stop and recipient again');
    new StackTargets(this.daemonStateStore).select(request, revision, value, () => {
      this.assertDeploymentOwner(request, deployment);
      recheck();
    });
    this.stackStates.delete(stackExecutionKey(request));
    this.placementConfigurations?.clear();
    return value.receipt;
  }

  /** Where releases are kept on this master — `~/.omnitron/releases`. */
  private async releaseStore(): Promise<string> {
    return releasesRoot();
  }

  private readonly receiveRelease: ProjectServiceOptions['receiveRelease'];
  private readonly incomingReleases = new Map<string, Promise<void>>();

  /** A failed or unfinished local build owns its directory; a pull must never replace it. */
  private async fetchMissingRelease(id: string): Promise<void> {
    if (!this.receiveRelease) return;
    const { assertReleaseId } = await import('../release/load.js');
    assertReleaseId(id);
    const root = await this.releaseStore();
    try { await fs.promises.lstat(path.join(root, id)); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    let operation = this.incomingReleases.get(id);
    if (!operation) {
      if (this.ownershipFrozen) throw new RecoveryBusyError('Release transfer must wait for the backend handoff');
      operation = this.receiveRelease(id, root).finally(() => this.incomingReleases.delete(id));
      this.incomingReleases.set(id, operation);
    }
    await operation;
  }

  /** Explicit disk inspection: never performed by polling and never alters launch evidence. */
  async inspectInstalledArtifacts(project: string, stack: string, catalogProject: string) {
    const { inspectInstalledArtifacts } = await import('../release/installed-artifacts.js');
    const { installedReleaseCatalog, installedReleaseReport, boundedInstalledNodeRead, installedNodeFailure, installedReadDeadline } = await import('../release/installed-release.js');
    await this.ensureConfig(project);
    const configured = this.getStack(project, stack);
    const catalog = await installedReleaseCatalog(await this.releaseStore(), catalogProject);
    let info = configured;
    if (configured.type !== 'local') {
      this.getSlaveConnector();
      try { info = await installedReadDeadline(() => this.withRemoteAppStatuses(project, configured), 10_000); }
      catch { return installedReleaseReport(catalogProject, stack, catalog, [{ node: stack, error: 'Stack node inventory is unavailable or timed out; installed files were not inspected' }]); }
    }
    const nodes: Array<{ node: string; observations?: import('../shared/dto/installed-release.js').InstalledArtifactObservation[]; error?: string }> = [];
    if (info.type === 'local') {
      const names = info.apps.map(app => app.handleKey);
      try { nodes.push({ node: 'local', observations: names.length ? await inspectInstalledArtifacts(this.orchestrator, names) : [] }); }
      catch { nodes.push({ node: 'local', error: 'Installed-file inspection failed or the process owner is unavailable' }); }
    } else {
      const placements = info.placements ?? [];
      if (placements.length > 16) throw new Error('Installed-file inspection supports up to 16 nodes per stack');
      const deadline = Date.now() + 60_000;
      for (let offset = 0; offset < placements.length; offset += 4) {
        await Promise.all(placements.slice(offset, offset + 4).map(async placement => {
          const node = placement.label ?? placement.nodeKey;
          if (deadline - Date.now() < 55_000) { nodes.push({ node, error: 'Stack inspection time budget exhausted before this node; inspect again' }); return; }
          const names = placement.apps.flatMap(app => app.process ? [app.process.name] : []);
          if (!placement.appsObserved) { nodes.push({ node, error: 'Node inventory is unavailable' }); return; }
          if (!names.length) { nodes.push({ node, error: 'No installed application handles were reported by this node' }); return; }
          try {
            const observations = await boundedInstalledNodeRead(() => this.getSlaveConnector().invokeOnSlave(placement.host, placement.port, 'OmnitronDaemon', 'inspectInstalledArtifacts', [{ names }]));
            nodes.push({ node, observations });
          } catch (error) { nodes.push({ node, error: installedNodeFailure(error) }); }
        }));
      }
    }
    return installedReleaseReport(catalogProject, stack, catalog, nodes);
  }

  /**
   * Take a release for a stack, or say why not.
   *
   * Three things are checked, each refusing by name. The stack's own
   * requirements (`decideStackRelease`): every gate the release recorded
   * passed, the floor it names is among them, every app the stack runs is
   * carried. The disk: the stack definition is still evaluated HERE — the
   * project's config keeps machine-local state beside itself (a generated
   * dev signing key, an admin's saved coverage), so it cannot be run from a
   * snapshot — and therefore this directory must be exactly the release's
   * project commit, or the definition deployed is not the release's. And
   * the statics: a stack whose gateway serves a bundle takes it from the
   * release, built for this stack, or not at all.
   */
  /**
   * Would this release be taken by this stack? Asked without deploying it.
   *
   * The console shows this before an operator presses Deploy, and it is the
   * DEPLOYMENT'S OWN decision — the same `admitRelease` a start runs, with
   * nothing skipped and nothing re-implemented. A second copy of these rules
   * in the browser would drift from these ones within a week, and the only
   * thing worse than a refusal at deploy time is a console that promised the
   * opposite.
   */
  async checkRelease(
    projectName: string,
    stackName: string,
    releaseId: string,
    prepare = false,
    recovery?: DeploymentRecoveryInput,
    infrastructure?: ReleaseTransition,
    applicationChange?: ApplicationChange,
  ): Promise<import('../shared/dto/project.js').ReleaseAdmission> {
    let preparedArtifactVolumes: import('../shared/dto/project.js').PreparedArtifactVolume[] | undefined;
    let declarationReason: string | undefined;
    let replacing = false;
    try {
      const placement = this.placement(projectName, stackName), selected = placement?.selected;
      const pending = placement?.selected && this.pendingReleaseDeployment(projectName, stackName, placement);
      if (applicationChange !== undefined && (!isApplicationChange(applicationChange) || infrastructure !== 'preserve' || prepare || recovery))
        throw Error('Review application changes only with prepared releases and preserved infrastructure');
      if (pending?.review.release === releaseId && !isDeepStrictEqual(applicationChange, pending.review.applicationPlan?.change))
        throw Error('The supplied application change differs from the reviewed deployment');
      if (pending?.review.preservation?.mode === 'overlap' && (pending.review.release !== releaseId || infrastructure !== 'seamless'))
        throw Error('The original handoff must be reconciled before any other deployment');
      if (infrastructure !== undefined) {
        replacing = true;
        if ((infrastructure !== 'preserve' && infrastructure !== 'seamless') || prepare || recovery || !selected ||
            (releaseId === selected.release && pending?.review.release !== releaseId))
          throw Error('Preservation requires a different prepared release and no post-write recovery');
      }
      if (recovery !== undefined) {
        await validateDeploymentRecovery(recovery);
        if (prepare || !selected || (pending?.review.release !== releaseId && selected.release === releaseId))
          throw Error('Recovery qualification applies only to a reviewed immutable remote release replacement');
        if (pending?.review.release === releaseId && !isDeepStrictEqual(recoveryFromDeployment(pending.review), recovery))
          throw Error('The supplied recovery differs from the original deployment review');
      }
      replacing = Boolean(placement && !placement.activated && !placement.receipt.migrationBaseline);
      if (replacing && placement && !(pending?.phase === 'starting' && releaseId === pending.review.release))
        await this.verifyPendingPlacementHistory({ project: projectName, stack: stackName }, placement);
      if (pending?.review.release === releaseId) {
        if ((infrastructure === 'seamless') !== (pending.review.preservation?.mode === 'overlap'))
          throw Error('The saved deployment uses another transition mode');
        if (infrastructure === 'preserve' && !pending.review.preservation)
          throw Error('An existing full-stop operation cannot resume as a preserved deployment');
        return { ok: true, deployment: pending.review, deploymentPhase: pending.phase,
          because: 'Continue the recorded release deployment using its original confirmation.' };
      }
      if (selected && (selected.release !== releaseId || placement.registration !== this.registeredRemoteScope(projectName, stackName).fingerprint)) {
        replacing = true;
        const { review } = await this.reviewReleaseDeployment(projectName, stackName, releaseId, recovery, infrastructure, applicationChange);
        const key = stackExecutionKey({ project: projectName, stack: stackName });
        const dispatch = this.remoteDeployments?.has(key) ? undefined : inspectDispatch(this.daemonStateStore, key, review.digest);
        const admitted = { ok: true, deployment: review, ...(dispatch && { dispatch }) };
        if (review.preservation?.mode === 'overlap')
          return { ...admitted, because: 'The receiver verified the live route, retained services and exclusive worker transfer.' };
        return { ...admitted, because: review.preservation
          ? 'Applications will stop. Both releases were checked against the same retained containers. No migration or provisioning is authorized.'
          : 'The full stop, release selection and return source have been verified on the selected node.' };
      }
      const bound = selected ? await this.preparedRemoteRelease(projectName, stackName, releaseId, selected.prepared) : undefined;
      const config = bound?.opened.config ?? await this.loadProjectConfig(projectName);
      const stacks = this.resolveStacks(config, projectName);
      const stackConfig = stacks[stackName];
      if (!stackConfig) throw new Error(`Stack '${stackName}' not found in project '${projectName}'`);
      this.assertStartAuthority({ project: projectName, stack: stackName }, stackConfig);
      if (!bound && prepare && this.receiveRelease) await this.fetchMissingRelease(releaseId);
      const release = bound?.admitted ?? await this.admitRelease(projectName, stackName, stackConfig, config, releaseId, 'check');
      if (placement && !selected) await this.verifyRegisteredStartSource(projectName, placement, release);
      let retiring: string[] = [];
      if (stackConfig.type === 'local') {
        const inspected = artifactVolumeBindings(mergeInfrastructure(config, stackConfig)).length
          ? await this.installedRelease(projectName, stackName, stackConfig, config, release, prepare) : undefined;
        const entries = inspected?.entries ?? await this.installedEntries(projectName, stackName, stackConfig, config, release, prepare);
        if (prepare && inspected) preparedArtifactVolumes = inspected.preparedArtifactVolumes;
        try { this.preservationDefinitions(projectName, stackName, entries); }
        catch (error) {
          if (!(error instanceof DeclarationRefreshRequired)) throw error;
          declarationReason = error.message;
        }
        const prior = this.localSelection(projectName, stackName).read().release;
        if (prior?.id === release.id && prior.manifestSha256 !== release.manifestSha256) throw new Error('Selected manifest changed on disk');
        const plan = await this.checkLocalOwner(projectName, stackName, entries, prior?.id !== release.id);
        if (artifactVolumeBindings(mergeInfrastructure(config, stackConfig)).length && prior?.id !== release.id && plan.phase !== 'stopped')
          throw new LocalReleaseStopRequired('Stop this local stack before changing its immutable artifact volumes');
        const target = new Set(entries.map(entry => ProjectService.handleKey(projectName, stackName, entry.name)));
        retiring = plan.apps.filter(app => !target.has(app.name)).map(app => app.name);
      }
      const gates = release.manifest.gates;
      const passed = gates.filter((g) => g.status === 'passed').length;
      return {
        ok: true,
        ...(declarationReason && { declarations: 'refresh-required' as const, declarationReason }),
        ...(preparedArtifactVolumes?.length && { preparedArtifactVolumes }),
        because:
          `${projectName}/${stackName} would take ${release.id}: ${passed} of ${gates.length} gates passed, ` +
          `${release.files.length} artifact(s) match the manifest` +
          `${release.staticsDir ? `, static bundle built for ${release.manifest.statics?.stack}` : ''}.` +
          (retiring.length ? ` After a confirmed whole-stack stop, reconciliation will retire these application registrations: ${retiring.join(', ')}. Logs, artifacts and infrastructure are preserved.` : ''),
      };
    } catch (err) {
      if (replacing) return { ok: false, state: 'replacement-unavailable', because: (err as Error).message,
        ...(err instanceof DeploymentMigrationRefusal && { migrationHistory: err.history }) };
      const { LocalReleaseNotPreparedError } = await import('../release/local-installation.js');
      const { MissingReleaseError } = await import('../release/load.js');
      if (!prepare && this.receiveRelease && err instanceof MissingReleaseError) {
        return {
          ok: false, state: 'missing', because: `Release ${releaseId} is absent from this controller. Fetch it from the configured release store and check target admission.`,
        };
      }
      if (err instanceof DeclarationRefreshRequired) return { ok: false, because: err.message + '. Ask an administrator to refresh the source stack declarations.' };
      return { ok: false, because: (err as Error).message,
        ...(err instanceof DeploymentMigrationRefusal && { migrationHistory: err.history, state: 'replacement-unavailable' as const }),
        ...(declarationReason && { declarations: 'refresh-required' as const, declarationReason }),
        ...(err instanceof LocalReleaseNotPreparedError && { state: 'unprepared' as const }),
        ...(err instanceof LocalReleaseStopRequired && { state: 'requires-stop' as const,
          ...(preparedArtifactVolumes?.length && { preparedArtifactVolumes }) }) };
    }
  }

  /**
   * Run a release's probes on the node of the stack that carries it, and
   * hand back what the producer printed and how it exited.
   *
   * Deciding whether to KEEP the result is not done here: that is
   * `release/attest.ts`, reached through the release service, which also
   * holds the audit trail the freshness refusal needs. This method is the
   * transport — the release's own scripts and the stack definition at its
   * commit, uploaded and run on the node under its deploy lease, so an
   * attestation never interleaves with a deployment.
   *
   * One node only, and refused by name otherwise. The probes reach
   * `localhost` and the stack's containers; on a stack of several nodes one
   * run measures one machine, and an attestation is stored per STACK — kept
   * as it is, it would claim for all of them what was measured on one.
   */
  async attestOnNode(
    projectName: string,
    stackName: string,
    releaseId: string,
  ): Promise<{
    stdout: string;
    stderr: string;
    code: number;
    node: string;
    scriptsFrom: 'release' | 'history';
    sourceFiles: number;
    accounts: AttestAccounts;
  }> {
    const config = await this.loadProjectConfig(projectName);
    const stacks = this.resolveStacks(config, projectName);
    const stackConfig = stacks[stackName];
    if (!stackConfig) throw new Error(`Stack '${stackName}' not found in project '${projectName}'`);
    if (stackConfig.type === 'local') {
      throw new Error(
        `${projectName}/${stackName} is local: its probes run on this machine with \`node scripts/attest.mjs --stack=${stackName}\`, and need no transport`,
      );
    }
    // The probes write to the system they measure — accounts, organisations,
    // payments accounts with their deposit addresses (on sample/test, 2026-09-24:
    // 91 probe organisations in the public catalogue, 10 mainnet addresses on
    // accounts nobody owns). So they run only where a stack said they may,
    // and never on one that takes other stacks' attestations: a stack that
    // declares `verifiedOn` is where people are, and is verified elsewhere.
    const releaseRules = stackConfig.release;
    if (releaseRules?.verifiedOn) {
      throw new Error(
        `${projectName}/${stackName} takes releases verified on '${releaseRules.verifiedOn.stack}' — it is verified there, ` +
          `and the probes, which write accounts and organisations into what they measure, do not run here`,
      );
    }
    if (!releaseRules?.attest) {
      throw new Error(
        `${projectName}/${stackName} does not declare \`release.attest\` — the probes write accounts and organisations ` +
          `into the stack they measure, and run only on a stack that said they may`,
      );
    }
    const nodes = stackConfig.nodes ?? [];
    if (nodes.length === 0) throw new Error(`${projectName}/${stackName} has no nodes to run the probes on`);
    if (nodes.length > 1) {
      throw new Error(
        `${projectName}/${stackName} has ${nodes.length} nodes. The probes reach localhost and the stack's containers, so one run ` +
          `measures one machine, and an attestation is stored per stack — it would claim for ${nodes.length} what was measured ` +
          `on 1. Not supported until attestations are kept per node.`,
      );
    }
    const project = this.registry.get(projectName);
    if (!project) throw new Error(`Project '${projectName}' is not in the registry`);

    const { loadRelease } = await import('../release/load.js');
    const release = await loadRelease(releaseId, await this.releaseStore());
    const { stageAttestation, attestationCommand, producerProvisions } = await import('../release/attest-on-node.js');
    const staged = await stageAttestation({
      releaseRoot: release.root,
      projectPath: fs.realpathSync(project.path),
      projectCommit: release.manifest.project.commit,
    });
    // The stack decides whether its probes may create accounts; the release's
    // producer decides whether it can. Both, or the flag is not passed — a
    // producer handed a flag it does not know measures nothing (exit 2).
    const accounts: AttestAccounts =
      stackConfig.release?.attest?.provision !== true
        ? 'not-declared'
        : producerProvisions(staged.dir)
          ? 'provisioned'
          : 'producer-cannot';
    const target = await this.targetForStackNode(nodes[0]!);
    const machine = `${target.host}:${target.sshPort ?? 22}`;
    const containerPrefix = stackConfig.settings?.containerPrefix ?? `${projectName}-${stackName}`;
    try {
      return await this.deployer.underLease(target, `attestation of ${releaseId} on ${projectName}/${stackName}`, async () => {
        const { remoteDir } = await this.deployer.uploadStaticBundle(target, staged.dir, '/opt/omnitron/attest');
        this.logger.info(
          {
            project: projectName,
            stack: stackName,
            release: releaseId,
            node: machine,
            remoteDir,
            scriptsFrom: staged.scriptsFrom,
            sourceFiles: staged.sourceFiles,
            accounts,
          },
          'Running the release\'s probes on its node',
        );
        try {
          // Through the data channel: the producer's line is evidence to
          // store, and a probe's output that said `password=…` was cut by
          // the transport's masker through its closing quote.
          const run = await this.deployer.readFromNode(
            target,
            attestationCommand({ projectName, remoteDir, stack: stackName, releaseId, containerPrefix, provision: accounts === 'provisioned' }),
          );
          return { ...run, node: machine, scriptsFrom: staged.scriptsFrom, sourceFiles: staged.sourceFiles, accounts };
        } finally {
          // The stage carries the application's source. The run's output is
          // the record, kept on this side; the node keeps its artifacts and
          // not a copy of the code they were built from. With its marker, so
          // the next run uploads again instead of trusting a directory gone.
          //
          // This ended in `.catch(() => undefined)`, which catches a throw —
          // and `runOnNode` answers a failed command with its exit code, over
          // a transport that turns even an unreachable node into `exit 1`. An
          // `rm` the node refused left the source where it was, the
          // attestation finished without a word, and nothing else ever
          // removes `/opt/omnitron/attest/`. So it is said here, and only
          // said: the probes' result stands, since this `rm` measured none of
          // it, and a failure in a `finally` must not replace what it guards.
          const { shellEscape } = await import('../shared/shell-escape.js');
          const removed = await this.deployer
            .runOnNode(target, `rm -rf ${shellEscape(remoteDir)} ${shellEscape(`${remoteDir}.delivered`)}`, 60_000)
            .catch((err: unknown) => ({ stdout: '', stderr: err instanceof Error ? err.message : String(err), code: -1 }));
          if (removed.code !== 0) {
            const words = (removed.stderr || removed.stdout).trim().split('\n').slice(-3).join(' | ');
            this.logger.warn(
              {
                project: projectName,
                stack: stackName,
                release: releaseId,
                node: machine,
                remoteDir,
                code: removed.code,
                reason: words || `exit ${removed.code}`,
              },
              'The release\'s source is still on the node after its probes, and nothing else removes it',
            );
          }
        }
      });
    } finally {
      fs.rmSync(staged.dir, { recursive: true, force: true });
    }
  }

  /**
   * Make a named account with a platform role on a remote stack, and keep
   * its password in this daemon's vault — never in the answer.
   *
   * The project's own tool makes it (`scripts/operator-account.mjs` at the
   * project's HEAD commit), on the stack's node, under its deploy lease
   * (`withOperatorTool`). The password comes back sealed to a key made for
   * this run and is opened only to go into the vault — the SSH layer masks
   * anything that looks like a password on its way back (see
   * `project/operator-account.ts`).
   *
   * Two steps that must both happen or neither: the account on the stand and
   * its password in the vault. The vault is asked first whether the key is
   * free — a key already there is somebody's secret, and a new password would
   * replace it — and if the write still fails, the account just made is taken
   * away again, by its name AND the id the tool printed: an account whose
   * password nobody holds is a privileged row under a name every later run
   * refuses as taken. When the run's outcome is not known at all, the stand is
   * asked what it holds, and the answer says it — with the command that takes
   * the account away if it is there.
   */
  async createOperatorAccount(
    projectName: string,
    stackName: string,
    input: {
      username: string;
      role?: string | undefined;
      displayName?: string | undefined;
      vaultKey?: string | undefined;
    },
  ): Promise<import('../shared/dto/project.js').IStackAccount> {
    const secrets = this.secrets;
    if (!secrets) {
      throw new Error('This daemon has no vault: a password made on the node would have nowhere to go, so nothing was made');
    }
    const username = input.username?.trim();
    if (!username) throw new Error('An account needs a name (--username)');
    const tool = await import('../project/operator-account.js');
    const vaultKey = input.vaultKey?.trim() || tool.accountVaultKey(projectName, stackName, username);
    // Before the node is touched.
    if ((await secrets.get(vaultKey)) !== null) {
      throw new Error(
        `The vault already holds '${vaultKey}' — somebody's secret, which a new password would replace. ` +
          'Name another key with --vault-key; nothing was made',
      );
    }
    const key = await tool.sealingKey();

    return this.withOperatorTool(projectName, stackName, `operator account ${username}`, async (on) => {
      const facts = { project: projectName, stack: stackName, node: on.machine, username };
      const run = await on.run(
        (remoteDir, containerPrefix) =>
          tool.operatorAccountCommand({ projectName,
            remoteDir,
            containerPrefix,
            username,
            role: input.role,
            displayName: input.displayName,
            sealTo: key.spki,
          }),
        180_000,
      );
      const outcome = tool.readAccountRun(run, username, (sealed) => key.open(sealed));
      if (!outcome.made) {
        this.logger.error({ ...facts, code: run.code, uncertain: outcome.uncertain }, 'No operator account was made');
        // Not known whether it exists: ask the stand, so the answer can say
        // what is there and how to take it away.
        let holds = '';
        if (outcome.uncertain) {
          const shown = tool.readShowRun(
            await on.run((remoteDir, containerPrefix) => tool.operatorAccountShowCommand({ projectName, remoteDir, containerPrefix, username }), 60_000),
          );
          holds = !shown.ok
            ? ` What the stand holds could not be read either: ${shown.because}`
            : shown.account
              ? ` The stand holds ${username}: id ${shown.account.id}, role ${shown.account.role}, made ${shown.account.createdAt ?? '(unknown)'}, ` +
                `${shown.account.lastActiveAt ? `last active ${shown.account.lastActiveAt}` : 'never signed in'}. Nobody holds its password; ` +
                `take it away with \`omnitron stack account ${projectName} ${stackName} --remove ${username} --id ${shown.account.id}\``
              : ` The stand holds no ${username} — nothing was made.`;
        }
        throw new Error(`${on.where}: ${outcome.because}.${holds}`);
      }
      const { account } = outcome;
      try {
        await secrets.set(vaultKey, account.password);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        const undo = tool.readRemoveRun(
          await on.run(
            (remoteDir, containerPrefix) =>
              tool.operatorAccountRemoveCommand({ projectName, remoteDir, containerPrefix, username, id: account.id }),
            120_000,
          ),
          username,
          account.id,
        );
        this.logger.error(
          { ...facts, id: account.id, vaultKey, undone: undo.removed, error: why },
          'The vault refused an operator account\'s password',
        );
        throw new Error(
          undo.removed
            ? `${on.where}: the vault refused the password of ${username} (${why}) — the account was taken away again; nothing is left on the stand`
            : `${on.where}: the vault refused the password of ${username} (${why}), and taking the account away failed too ` +
                `(${undo.because}): ${username} (id ${account.id}) is on the stand with a password nobody holds`,
          { cause: err },
        );
      }
      this.logger.info(
        { ...facts, role: account.role, id: account.id, vaultKey, commit: on.commit },
        'Operator account made — its password is in the vault',
      );
      return { username, role: account.role, id: account.id, node: on.machine, vaultKey, commit: on.commit };
    });
  }

  /**
   * The stack's maintenance lock by hand (`maintenance-lock.ts`): the state
   * as its gateway enforces it, or held for a bounded time, or let go — a lock
   * a failed deployment left (it also expires by itself), or work outside a
   * deployment. Not under the node's deploy lease: letting go of the lock is
   * exactly what an operator does while a stuck deployment holds that lease.
   * Only omnitron's keys; the administrators' mode is main's, in /admin.
   */
  async stackMaintenance(
    projectName: string,
    stackName: string,
    request: import('../shared/dto/project.js').StackMaintenanceRequest,
  ): Promise<import('../shared/dto/project.js').IStackMaintenance> {
    const config = await this.loadProjectConfig(projectName);
    const stackConfig = this.resolveStack(config, projectName, stackName);
    if (!stackConfig) throw new Error(`Stack '${stackName}' not found in project '${projectName}'`);
    if (stackConfig.type === 'local') {
      throw new Error(`${projectName}/${stackName} is local: its gateway is on this machine, and so is anyone using it`);
    }
    const nodes = stackConfig.nodes ?? [];
    if (nodes.length !== 1) {
      throw new Error(
        `${projectName}/${stackName} has ${nodes.length} node(s); which one runs the gateway is not decided here — one is supported`,
      );
    }
    const prefix = stackConfig.settings?.containerPrefix ?? `${projectName}-${stackName}`;
    if (request.userHold !== undefined || !['status', 'on', 'off'].includes(request.action)) {
      // The reviewed operator belongs to the selected release's enrollment.
      // Never infer its registration from an SSH address or the request.
      const scope = { project: projectName, stack: stackName };
      const journal = new StackTargets(this.daemonStateStore);
      const before = journal.inspect(scope), selected = before.placement?.selected;
      if (!selected) throw Error('User maintenance requires a selected remote release');
      const { nodeId } = selected;
      const recipient = this.placementRecipient(nodeId, selected);
      const node = confirmReleaseRecipient(stackConfig, nodeId, recipient);
      const check = () => {
        if (journal.inspect(scope).revision !== before.revision ||
            !isDeepStrictEqual(this.placementRecipient(nodeId, selected), recipient))
          throw Error('The selected maintenance release or recipient changed');
      };
      const { requestUserHold } = await import('./user-pair-hold.js');
      return requestUserHold(projectName, stackName, prefix, request, async () => {
        check();
        const admin = await this.publicationTarget(node, nodeId, recipient);
        const target = await this.enrolledPublisher(nodeId, recipient, admin);
        check();
        return target;
      }, this.deployer);
    }
    const lockModule = await import('./maintenance-lock.js');
    const target = await this.targetForStackNode(nodes[0]!);
    let holdReview: string | undefined;
    // Only a write needs the gateway's Redis database. Status asks the
    // gateway itself once, including when its environment cannot be read.
    if (request.action !== 'status') {
      const site = await lockModule.runningGatewaySite(this.deployer.leaseRunner(target), prefix, 'by-hand');
      if (request.action === 'on') holdReview = await lockModule.holdByHand(site, request.minutes ?? 15);
      else if (request.action === 'off') await lockModule.releaseByHand(site);
      else throw Error('Invalid maintenance action');
      // Wait out the gateway's two-second cache after a manual change.
      await new Promise((resolve) => setTimeout(resolve, 2_500));
    }
    const state = await lockModule.readMaintenanceState({
      prefix, read: command => this.deployer.readFromNode(target, command, 30_000),
    });
    this.logger.info(
      { project: projectName, stack: stackName, action: request.action, active: state.active, reason: state.reason },
      'Maintenance lock by hand',
    );
    return { where: `${projectName}/${stackName} on ${target.host}`, ...state,
      ...(holdReview && state.active && state.reason === 'deploy' && !state.notice && { holdReview }) };
  }

  /**
   * What the probes left on a stand — the project's own census of it,
   * `scripts/probe-leftovers.mjs` without a flag: SELECTs and nothing else,
   * the accounts, organisations and orphans it would take and what would hold
   * each back. Its removal is not a door here: that takes the owner's word
   * each time, and this census is what the word is given on.
   */
  async probeLeftovers(
    projectName: string,
    stackName: string,
    request: {
      mode: import('../project/operator-account.js').LeftoversMode;
      /** Accounts no template matches, named after reading the census. */
      also?: readonly string[] | undefined;
    },
  ): Promise<import('../shared/dto/project.js').IStackLeftoversCensus> {
    const tool = await import('../project/operator-account.js');
    const mode = request.mode;
    if (mode !== 'census' && mode !== 'rehearse' && mode !== 'apply') {
      throw new Error(`'${String(mode)}' is not asked for from here — the census, a rehearsal, or the removal`);
    }
    const what =
      mode === 'census'
        ? 'census of what the probes left'
        : mode === 'rehearse'
          ? 'rehearsal of removing what the probes left'
          : 'removal of what the probes left';
    return this.withOperatorTool(
      projectName,
      stackName,
      what,
      async (on) => {
        const read = tool.readLeftoversRun(
          await on.run(
            (remoteDir, containerPrefix) => tool.probeLeftoversCommand({ projectName, remoteDir, containerPrefix, mode, also: request.also }),
            // A rehearsal or a removal runs every database's removal and its
            // invariants — longer than counting.
            mode === 'census' ? 300_000 : 900_000,
          ),
          mode,
        );
        if (!read.ok) throw new Error(`${on.where}: could not take the ${what}: ${read.because}`);
        return { node: on.machine, commit: on.commit, mode, report: read.census.report, lines: read.census.lines };
      },
      tool.PROBE_LEFTOVERS_TOOL,
    );
  }

  /**
   * The stand's accounts counted — by role, by status, by the form their MFA
   * data is in, and whether the seeded admin still opens with its published
   * password. Counts only. For decisions that depend on what a stand holds
   * without reading it: a new MFA root cannot open what the old one sealed,
   * so how many rows are sealed is asked first.
   */
  async censusOperatorAccounts(
    projectName: string,
    stackName: string,
  ): Promise<import('../shared/dto/project.js').IStackAccountCensus> {
    const tool = await import('../project/operator-account.js');
    return this.withOperatorTool(projectName, stackName, 'census of accounts', async (on) => {
      // Three minutes, not one: the census checks privileged accounts against
      // every password the repository publishes with bcrypt at the stand's
      // cost — 18 s for 17 accounts on the dev stand.
      const read = tool.readCensusRun(
        await on.run((remoteDir, containerPrefix) => tool.operatorCensusCommand({ projectName, remoteDir, containerPrefix }), 180_000),
      );
      if (!read.ok) throw new Error(`${on.where}: could not take the census: ${read.because}`);
      return { node: on.machine, commit: on.commit, census: read.census };
    });
  }

  /** What a remote stack's stand holds under a name — never a secret. */
  async showOperatorAccount(
    projectName: string,
    stackName: string,
    username: string,
  ): Promise<import('../shared/dto/project.js').IStackAccountLookup> {
    const name = username?.trim();
    if (!name) throw new Error('Which account? (--show <name>)');
    const tool = await import('../project/operator-account.js');
    return this.withOperatorTool(projectName, stackName, `reading operator account ${name}`, async (on) => {
      const shown = tool.readShowRun(
        await on.run((remoteDir, containerPrefix) => tool.operatorAccountShowCommand({ projectName, remoteDir, containerPrefix, username: name }), 60_000),
      );
      if (!shown.ok) throw new Error(`${on.where}: could not read ${name}: ${shown.because}`);
      return { node: on.machine, commit: on.commit, account: shown.account };
    });
  }

  /**
   * Take an account away from a remote stack's stand — the row with this
   * name AND this id, or nothing — and the password this daemon keeps for it,
   * if it keeps one: a password for an account that is gone is not a secret
   * worth keeping, and a vault that still lists it says the account exists.
   */
  async removeOperatorAccount(
    projectName: string,
    stackName: string,
    input: { username: string; id: string; vaultKey?: string | undefined },
  ): Promise<import('../shared/dto/project.js').IStackAccountRemoved> {
    const username = input.username?.trim();
    const id = input.id?.trim();
    if (!username || !id) throw new Error('Taking an account away needs its name and its id (--remove <name> --id <uuid>)');
    const tool = await import('../project/operator-account.js');
    const vaultKey = input.vaultKey?.trim() || tool.accountVaultKey(projectName, stackName, username);
    const removed = await this.withOperatorTool(projectName, stackName, `removing operator account ${username}`, async (on) => {
      const outcome = tool.readRemoveRun(
        await on.run((remoteDir, containerPrefix) => tool.operatorAccountRemoveCommand({ projectName, remoteDir, containerPrefix, username, id }), 120_000),
        username,
        id,
      );
      if (!outcome.removed) throw new Error(`${on.where}: ${username} (id ${id}) was not removed: ${outcome.because}`);
      return { node: on.machine, commit: on.commit };
    });
    // After the stand, never before: a key removed for an account that stayed
    // would be a password lost.
    const dropped = (await this.secrets?.delete(vaultKey)) === true;
    this.logger.info(
      { project: projectName, stack: stackName, node: removed.node, username, id, vaultKey: dropped ? vaultKey : null },
      'Operator account removed',
    );
    return { username, id, node: removed.node, commit: removed.commit, vaultKeyRemoved: dropped ? vaultKey : null };
  }

  /**
   * The release this stack last started with, as the audit trail recorded it
   * (`stack.start`, `details.release`) — or null: no trail, no start, or a
   * start that was not a release.
   */
  private async releaseRunningOn(projectName: string, stackName: string, requireHistory = false): Promise<RecordedStackRelease | null> {
    if (!this.audit) {
      if (requireHistory) throw Error('The prior release history for this registered stack is unavailable');
      return null;
    }
    try {
      const rows = await this.audit.latestPerResource('stack.start');
      const row = rows.find((r) => r.resourceId === `${projectName}/${stackName}`);
      const release = row?.details?.['release'];
      if (typeof release !== 'string' || release === '[object]') return null;
      const digest = row?.details?.['releaseManifestSha256'];
      if (digest === undefined) return { id: release };
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw Error('Invalid recorded release manifest digest');
      return { id: release, manifestSha256: digest };
    } catch (err) {
      if (requireHistory) throw Error('The prior release history for this registered stack is unavailable', { cause: err });
      this.logger.warn(
        { project: projectName, stack: stackName, error: (err as Error).message },
        'The audit trail could not be read — which release runs on this stack is unknown',
      );
      return null;
    }
  }

  /**
   * What every operator-account action shares: a remote stack of one node,
   * the project's tool staged from its HEAD commit, the node's deploy lease,
   * and the stage taken away again on both sides, whatever `work` did.
   *
   * One node, like the attestation: the tool reaches the node's containers,
   * and which of several nodes holds the stack's database is not decided
   * here.
   */
  private async withOperatorTool<T>(
    projectName: string,
    stackName: string,
    purpose: string,
    work: (on: {
      run: (
        command: (remoteDir: string, containerPrefix: string) => string,
        timeoutMs: number,
      ) => Promise<{ stdout: string; stderr: string; code: number }>;
      machine: string;
      where: string;
      commit: string;
    }) => Promise<T>,
    /** The project's tool the work runs — its commit must have it. */
    toolPath?: string,
  ): Promise<T> {
    const config = await this.loadProjectConfig(projectName);
    const stackConfig = this.resolveStack(config, projectName, stackName);
    if (!stackConfig) throw new Error(`Stack '${stackName}' not found in project '${projectName}'`);
    const tool = await import('../project/operator-account.js');
    if (stackConfig.type === 'local') {
      throw new Error(
        `${projectName}/${stackName} is local: its containers are on this machine — run ` +
          `\`node ${tool.OPERATOR_ACCOUNT_TOOL}\` in the project`,
      );
    }
    const nodes = stackConfig.nodes ?? [];
    if (nodes.length === 0) throw new Error(`${projectName}/${stackName} has no node to reach its stand on`);
    if (nodes.length > 1) {
      throw new Error(
        `${projectName}/${stackName} has ${nodes.length} nodes. The tool reaches one node's containers, and which of them ` +
          'holds the stack\'s database is not decided here — not supported until it is',
      );
    }
    const project = this.registry.get(projectName);
    if (!project) throw new Error(`Project '${projectName}' is not in the registry`);

    const placement = this.placement(projectName, stackName);
    const selected = placement?.selected;
    const bound = selected ? await this.preparedRemoteRelease(projectName, stackName, selected.release, selected.prepared) : null;
    const staged = await tool.stageOperatorTool(bound?.opened.sourceRoot ?? fs.realpathSync(project.path), toolPath ?? tool.OPERATOR_ACCOUNT_TOOL);
    const target = await this.targetForStackNode(nodes[0]!);
    const machine = `${target.host}:${target.sshPort ?? 22}`;
    const containerPrefix = stackConfig.settings?.containerPrefix ?? `${projectName}-${stackName}`;
    const { shellEscape } = await import('../shared/shell-escape.js');
    try {
      return await this.deployer.underLease(target, `${purpose} on ${projectName}/${stackName}`, async () => {
        if (placement) {
          const participant = selected ?? placement.origin;
          if (staged.commit !== (bound?.receipt.commit ?? placement.originCommit) || !isDeepStrictEqual(this.placement(projectName, stackName), placement) ||
              target.expectedHostFingerprint !== this.placementRecipient(participant.nodeId, participant).fingerprint)
            throw Error('Operator tool or recipient differs from the selected placement');
        }
        const { remoteDir } = await this.deployer.uploadStaticBundle(target, staged.dir, '/opt/omnitron/operator');
        try {
          return await work({
            // The tool's answer line is data; the sealed password needs no
            // help past the masker, and the rest of the line gets it here.
            run: (command, timeoutMs) => this.deployer.readFromNode(target, command(remoteDir, containerPrefix), timeoutMs),
            machine,
            where: `${projectName}/${stackName} on ${machine}`,
            commit: staged.commit,
          });
        } finally {
          // The tool leaves the node with its run, as the attestation's stage
          // does, and a removal the node refused is said rather than swallowed.
          const removed = await this.deployer
            .runOnNode(target, `rm -rf ${shellEscape(remoteDir)} ${shellEscape(`${remoteDir}.delivered`)}`, 60_000)
            .catch((err: unknown) => ({ stdout: '', stderr: err instanceof Error ? err.message : String(err), code: -1 }));
          if (removed.code !== 0) {
            this.logger.warn(
              {
                project: projectName,
                stack: stackName,
                node: machine,
                remoteDir,
                code: removed.code,
                reason: removed.stderr.trim().split('\n').slice(-3).join(' | ') || `exit ${removed.code}`,
              },
              'The operator tool is still on the node after its run, and nothing else removes it',
            );
          }
        }
      });
    } finally {
      fs.rmSync(staged.dir, { recursive: true, force: true });
    }
  }

  /**
   * The paths of the working tree a deployment of this stack reads, relative
   * to its root — what admission requires to be the release's commit.
   *
   * The definition (`release/definition-inputs.ts`), and the directories the
   * deployment ships to its nodes (`shippedDirsOf`): the gateway's nginx tree,
   * a service's scripts. Those were read from the working tree and compared
   * with nothing, so an uncommitted edit to the gateway's template reached the
   * test node past every gate a release has.
   */
  private async deploymentReads(
    projectName: string,
    stackConfig: IStackConfig,
    config: IEcosystemConfig,
    root: string,
    definitions?: Map<string, IAppDefinition>,
  ): Promise<string[]> {
    const { definitionInputs } = await import('../release/definition-inputs.js');
    const { shippedDirsOf } = await import('../infrastructure/shipped-config.js');
    const shipped = shippedDirsOf(
      mergeInfrastructure(config, stackConfig),
      await this.collectDeclaredServices(projectName, stackConfig, config, { definitions }),
    );
    return definitionInputs(
      root,
      this.resolveStackApps(stackConfig, config).flatMap((a) => (a.bootstrap ? [resolveAppPath(root, a, a.bootstrap)] : [])),
      shipped,
    );
  }

  private async loadMigrationPredecessor(scope: StackExecutionScope, running: RecordedStackRelease, candidateStore?: string) {
    const { assertReleaseId, loadRelease } = await import('../release/load.js');
    assertReleaseId(running.id);
    let root = await this.releaseStore();
    const placement = candidateStore ? this.placement(scope.project, scope.stack) : undefined;
    const selected = placement?.selected;
    const baseline = placement?.receipt.migrationBaseline;
    const pinned = selected?.release === running.id ? selected :
      baseline && 'release' in baseline && baseline.release === running.id ? baseline : undefined;
    if (running.manifestSha256 && pinned && running.manifestSha256 !== pinned.manifestSha256)
      throw Error('The recorded start and placement disagree on the previous release manifest');
    const expected = running.manifestSha256 ?? pinned?.manifestSha256;
    if (candidateStore && !fs.existsSync(path.join(root, running.id))) {
      let record: PreparedRemoteSourceRecord | null | undefined;
      if (selected?.release === running.id) {
        record = this.daemonStateStore.kvGetSync<PreparedRemoteSourceRecord>(
          remoteReleaseSourceKey(scope.project, scope.stack, selected.prepared), { strict: true });
      } else if (placement && selected && expected) {
        record = await this.findPreparedSource(scope, running.id, selected.nodeId, placement.registration, expected);
      }
      root = record?.input.storeRoot ?? candidateStore;
    }
    const prior = await loadRelease(running.id, root);
    if (expected && prior.manifestSha256 !== expected) throw Error('The previous release manifest differs from the recorded start or placement');
    return prior.manifest;
  }

  private async admitRelease(
    projectName: string,
    stackName: string,
    stackConfig: IStackConfig,
    config: IEcosystemConfig,
    releaseId: string,
    purpose: 'deploy' | 'check' = 'deploy',
    source?: { sourceRoot: string; storeRoot: string; release: LoadedRelease; declarations: import('../release/source-capture.js').CapturedSource['declarations']; fingerprint: string; registeredStack: IStackConfig },
  ): Promise<AdmittedRelease> {
    if (stackConfig.type === 'local' && stackConfig.managedOrigin)
      throw new Error('A node allocation takes its release from its owning controller');
    const { loadRelease, treeEqualsCommit } = await import('../release/load.js');
    const { decideStackRelease } = await import('../release/manifest.js');
    const store = source?.storeRoot ?? await this.releaseStore();
    const release = source?.release ?? await loadRelease(releaseId, store);

    const configuredApps = this.resolveStackApps(stackConfig, config);
    if (stackConfig.type !== 'local' && configuredApps.some(entry => entry.releaseFrom || release.manifest.artifacts.some(artifact => artifact.app === entry.name && artifact.origin)))
      throw Error('Imported applications require verified local release installation. Remote admission needs producer-captured deployment declarations and a compatible execution owner.');
    const mounted = artifactVolumeEntries(mergeInfrastructure(config, stackConfig), config.apps);
    if (mounted.length && (stackConfig.type !== 'local' || stackConfig.managedOrigin || !ownsStackInfrastructure(stackConfig)))
      throw Error('Artifact volumes require an independently owned local stack');
    const apps = [...new Set([...configuredApps, ...mounted].map(a => a.name))];
    // The fourth argument, which was `[]` for as long as nothing wrote one:
    // a stack declaring `verifiedOn` refused every release forever, with a
    // refusal that read «nothing has been verified on 'test'» while there
    // was no way for anything to be. See `release/attest.ts`.
    const { loadAttestations } = await import('../release/attest.js');
    const attestations = loadAttestations(release.id, store);
    if (source) {
      const baseline = decideStackRelease(release.manifest, source.registeredStack.release, apps, attestations);
      if (baseline.action === 'refuse') throw Error('The registered stack release policy refuses this source: ' + baseline.because);
    }
    const verdict = decideStackRelease(release.manifest, stackConfig.release, apps, attestations);
    if (verdict.action === 'refuse') {
      throw new Error(`Refusing release ${release.id} for ${projectName}/${stackName}: ${verdict.because}.`);
    }

    // A migration that ran on this stack is history: the release running
    // here says which ran, and a file among them that changed since is
    // refused now — not at the migration step, after the build and the
    // transfer. See `release/migrations.ts`.
    const recorded = await this.releaseRunningOn(projectName, stackName, !!source);
    if (!recorded) {
      this.logger.info(
        { project: projectName, stack: stackName },
        'No release is recorded as running on this stack — applied migrations are not compared',
      );
    } else if (recorded.id === release.id) {
      if (recorded.manifestSha256 && recorded.manifestSha256 !== release.manifestSha256)
        throw Error('The release ID is already recorded with a different manifest');
    } else {
      const running = recorded.id;
      let previous: import('../release/manifest.js').ReleaseManifest | undefined;
      try {
        previous = await this.loadMigrationPredecessor({ project: projectName, stack: stackName }, recorded, source?.storeRoot);
      } catch (err) {
        if (source) throw Error('The prior release for this registered stack is unavailable for migration comparison', { cause: err });
        this.logger.warn(
          { project: projectName, stack: stackName, running, error: (err as Error).message },
          'The release running on this stack could not be read — its migrations are not compared',
        );
      }
      if (previous) {
        const { changedImportedMigrations } = await import('../release/migrations.js');
        const imported = changedImportedMigrations(previous, release.manifest, apps);
        if (imported.length) throw Error('Refusing release ' + release.id + ': imported migration history changed (' + imported.slice(0, 5).join(', ') + '). Preserve applied migrations in the producer package.');
      } else if (release.manifest.artifacts.some(artifact => apps.includes(artifact.app) && artifact.origin)) {
        throw Error('Cannot verify imported migration history because the previously running release is unavailable: ' + running);
      }
      const ran = previous?.migrations;
      if (ran && release.manifest.migrations) {
        const { changedReleasedMigrations } = await import('../release/migrations.js');
        const changed = changedReleasedMigrations(ran, release.manifest.migrations);
        if (changed.length > 0) {
          if (source) throw new DeploymentMigrationRefusal('existing-history-changed', changed, 'The candidate changes existing migration history');
          throw new Error(
            `Refusing release ${release.id} for ${projectName}/${stackName}: ${changed.length} migration(s) that ran here ` +
              `with ${running} changed or went away (${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ', …' : ''}). ` +
              `An applied migration is history — put the change in a new migration.`,
          );
        }
      } else {
        this.logger.info(
          { project: projectName, stack: stackName, running },
          'A release without migration digests on one side — applied migrations are not compared this time',
        );
      }
    }

    const project = this.registry.get(projectName);
    if (!project) throw new Error(`Project '${projectName}' is not in the registry`);
    const commit = release.manifest.project.commit;
    if (stackConfig.type === 'local') {
      if (!isGitOid(commit)) throw new Error('A local release requires a full source commit');
      const { promisify } = await import('node:util');
      const { execFile } = await import('node:child_process');
      const { stdout } = await promisify(execFile)('git', ['rev-parse', '--show-object-format=storage', '--show-prefix'], { cwd: project.path });
      const format = commit.length === 64 ? 'sha256\n' : 'sha1\n';
      if (!stdout.startsWith(format)) throw Error('The release commit differs from the project Git format');
      const directory = stdout.slice(format.length).replace(/\/?\n$/, '');
      if (directory !== (release.manifest.project.directory ?? ''))
        throw new Error('This local release belongs to another project directory in the repository');
    }
    // Only what the definition reads has to be the release's. A failed input
    // inventory cannot be replaced by a narrower or unverified comparison.
    const root = source?.sourceRoot ?? fs.realpathSync(project.path);
    // Local admission materializes the verified package itself. On remote deployments
    // the old single-project bootstrap still supplies its code declarations; its data
    // file must come from the admitted archive, including when that file is absent.
    let remoteDefinitions: Map<string, IAppDefinition> | undefined;
    if (stackConfig.type !== 'local') {
      const entries = this.resolveStackApps(stackConfig, config);
      const archived = new Map<string, DeclaredConfig>();
      for (const entry of entries) {
        if (entry.bootstrap) archived.set(entry.name, await readArchiveInfrastructure(release, entry.name));
      }
      if (source) {
        const { remoteSourceDeclarations } = await import('../release/remote-source.js');
        remoteDefinitions = await remoteSourceDeclarations(root, commit, entries, archived, source.declarations);
      } else {
        remoteDefinitions = purpose === 'check' ? this.preservationDefinitions(projectName, stackName, entries, archived)
          : await this.loadAppDefinitions(projectName, stackConfig, config, entries, archived);
      }
    }
    let inputs: string[] | undefined;
    try {
      // Local launches read executable app declarations from the verified installation. Only
      // project-level configuration and explicitly mounted infrastructure still come from Git.
      if (stackConfig.type === 'local') {
        const { definitionInputs } = await import('../release/definition-inputs.js');
        const { shippedDirsOf } = await import('../infrastructure/shipped-config.js');
        inputs = await definitionInputs(root, [], shippedDirsOf(mergeInfrastructure(config, stackConfig)), true);
        if (!inputs.length) throw new Error('No registered configuration inputs are available');
      } else inputs = await this.deploymentReads(projectName, stackConfig, config, root, remoteDefinitions);
    } catch (err) {
      throw new Error(`Cannot verify deployment inputs for ${projectName}/${stackName}: ${(err as Error).message}`, { cause: err });
    }
    const tree = await treeEqualsCommit(root, commit, inputs);
    if (!tree.equal) {
      throw new Error(
        `Refusing release ${release.id} for ${projectName}/${stackName}: ` +
          `${inputs ? `of the ${inputs.length} path(s) the stack definition and what it ships are read from, ` : ''}` +
          `${tree.files.length} differ from its commit ${commit.slice(0, 8)} ` +
          `(${tree.files.slice(0, 5).join(', ')}${tree.files.length > 5 ? ', …' : ''}). ` +
          `The definition is read from ${project.path}, so those have to be the release's: commit or set them aside, ` +
          `check out ${commit.slice(0, 8)}, or build a release from what is here.`,
      );
    }

    // Admission and installation use the same native resident/runtime proof.
    // A frozen application supplies its own SDK; a controller build is not its runtime.
    const { refuseReleaseOwners } = await import('../release/owner-admission.js');
    const owners = stackConfig.type === 'local' ? null : await this.askReleaseOwners(stackConfig, configuredApps, release, source?.fingerprint);
    const incompatible = owners && refuseReleaseOwners(release.manifest, stackConfig, configuredApps, owners);
    if (incompatible) {
      throw new Error(`Refusing release ${release.id} for ${projectName}/${stackName}: ${incompatible}.`);
    }

    const infra = mergeInfrastructure(config, stackConfig) as
      | { gateway?: { staticDir?: string }; services?: Record<string, { config?: { staticDir?: string } }> }
      | undefined;
    const servesStatics = Boolean(infra?.services?.['gateway']?.config?.staticDir ?? infra?.gateway?.staticDir);
    if (servesStatics && stackConfig.type === 'local')
      throw new Error('This local gateway serves a working-tree static directory; an immutable local gateway binding is required');
    if (servesStatics && (!release.staticsDir || release.manifest.statics?.stack !== stackName)) {
      throw new Error(
        `Refusing release ${release.id} for ${projectName}/${stackName}: the stack's gateway serves a static bundle, and the ` +
          `release carries ${release.manifest.statics ? `one built for '${release.manifest.statics.stack}'` : 'none'} — ` +
          `\`omnitron release build ${projectName} --for ${stackName}\` builds it with this stack's environment.`,
      );
    }

    this.logger.info(
      {
        project: projectName,
        stack: stackName,
        release: release.id,
        because: verdict.because,
        projectCommit: commit.slice(0, 8),
        omniCommit: release.manifest.omni.commit.slice(0, 8),
      },
      purpose === 'check' ? 'Release would be admitted — asked, not deployed' : 'Release admitted',
    );
    const owner = owners?.length === 1 && owners[0]?.runtime;
    return remoteDefinitions ? { ...release, remoteDefinitions, ...(owner && { ownerFingerprint: stackDefinitionFingerprint(owner) }) } : release;
  }

  /** Inspect exactly the nodes that will execute applications. Delivery repeats
   * this OS/private-Netron proof; version suffixes never substitute for it. */
  private async askReleaseOwners(
    stackConfig: IStackConfig, apps: readonly IEcosystemAppEntry[], release: LoadedRelease, expectedFingerprint?: string,
  ): Promise<Array<import('../release/owner-admission.js').ReleaseOwnerAnswer>> {
    return Promise.all(
      resolveNodePlacements(stackConfig, apps).filter(placement => placement.apps.length).map(async ({ node, apps: assigned }) => {
        try {
          const target = await this.targetForStackNode(node);
          if (expectedFingerprint && target.expectedHostFingerprint !== expectedFingerprint) throw Error('Release recipient SSH key changed');
          const bundle = await this.deployer.inspectInstalledBundle(target);
          if (bundle.managed?.applicationAccount) {
            const artifacts = deploymentArtifacts(release, assigned);
            if (artifacts.length !== assigned.length) throw Error('Release lacks a canonical archive for an assigned application');
            await this.deployer.checkRecipientApplicationArchives(target, bundle, artifacts);
          }
          return { host: node.host, port: node.port ?? 9700,
            ...(bundle.applicationRuntime && { runtime: bundle.applicationRuntime }) };
        } catch (err) {
          return { host: node.host, port: node.port ?? 9700, error: describeFailure(err) };
        }
      }),
    );
  }

  /**
   * What a restart of THIS daemon may do to a remote stack: look, not ship.
   *
   * Boot and the enabled-stacks reconciler resumed every enabled stack through
   * a full start, and for a remote stack a full start is a deployment — build,
   * deliver, restart — of whatever this machine's working tree holds, onto
   * machines other people deploy to as well. Measured 2026-09-22: a master
   * restarted on a clean tree shipped its tree to the one test server by
   * itself (`source: 'auto-resume'`, 13:56:56 → 14:00:05, five applications
   * restarted onto new artifacts); the three restarts before it that morning
   * were stopped only because the tree happened to be dirty — a condition
   * that has nothing to do with intent, and a clean tree of an old commit
   * passes it as easily. Every development machine with the stack enabled did
   * the same, on every restart, past every gate.
   *
   * The applications on a node are supervised by the node's own daemon. What
   * this master lost in its restart is its own picture of them, so that is
   * what is rebuilt: the nodes are asked what they run, and the answer becomes
   * the stack's state — `running`, or `degraded` when some application is not
   * online (the node restarts its own; this master does not ship over it). A
   * stack no node answered for is an error the reconciler retries, by asking
   * again. Deploying stays something an operator asks for.
   */
  private async attachRemoteStack(
    projectName: string,
    stackName: string,
    stackConfig: IStackConfig,
    source: StackStartSource,
  ): Promise<IStackInfo> {
    const { info, answered } = await this.askNodes(projectName, this.toStackInfo(projectName, stackName, stackConfig));
    const why = source === 'boot' ? 'a daemon boot' : 'an automatic resume';
    if (answered === 0) {
      throw new Error(
        `Not deploying ${projectName}/${stackName} from ${why}: none of its node(s) answered, so there is nothing ` +
          `to attach to yet. \`omnitron stack start ${projectName} ${stackName}\` deploys it, deliberately.`,
      );
    }
    const down = info.apps.filter((a) => a.status !== 'online');
    this.stackStates.set(`${projectName}/${stackName}`, {
      project: projectName,
      stack: stackName,
      status: down.length === 0 ? 'running' : 'degraded',
      config: stackConfig,
      startedAt: Date.now(),
      infraService: null,
    });
    this.logger.info(
      {
        project: projectName,
        stack: stackName,
        source,
        online: info.apps.length - down.length,
        total: info.apps.length,
        ...(down.length > 0 ? { down: down.map((a) => a.name) } : {}),
      },
      down.length === 0
        ? 'Attached to a remote stack running on its nodes — nothing deployed'
        : 'Attached to a remote stack with applications not online — its nodes supervise them; nothing deployed from a restart',
    );
    return info;
  }

  /**
   * Get the infrastructure manager (for daemon-level access).
   */
  getInfraManager(): StackInfrastructureManager {
    return this.infraManager;
  }

  /** Read a named database from a completed local stop when a cold owner has no infrastructure instance. */
  async inspectRetainedDatabaseBackup(scope: StackExecutionScope, database: string) {
    const key = stackExecutionKey(scope);
    if (!database || database.includes('\0') || Buffer.byteLength(database) > 63)
      throw Error('A valid PostgreSQL database name is required for a retained backup');
    const registration = this.registry.get(scope.project), config = this.getLoadedConfig(scope.project);
    if (!registration || isControlPlaneWorkspace(registration.path) || !config)
      throw Error(`Retained database backup requires the registered, loaded project '${scope.project}'`);
    const stack = this.resolveStack(config, scope.project, scope.stack);
    if (!stack || stack.type !== 'local' || stack.managedOrigin || !ownsStackInfrastructure(stack))
      throw Error(`Retained database backup requires an independently owned local stack '${key}'`);
    const readStop = () => this.daemonStateStore.kvGetSync<StackStopProgress>(`stack:${key}:last-stop`, { strict: true });
    const stop = readStop();
    if (!stop?.id || stop.phase !== 'stopped' || stop.keepInfrastructure !== true || stop.intentCommitted !== true ||
        stop.supersededAt || !Array.isArray(stop.nodes) || stop.nodes.length || registration.enabledStacks?.includes(scope.stack))
      throw Error(`No current completed local stop with retained infrastructure for '${key}'`);
    if (!stop.retainedDatabaseSha256)
      throw Error(`The stop for '${key}' has no retained database identity. A fresh --keep-infrastructure stop from the owning stack is required for a cold backup.`);
    const registry = this.recoveryRegistryDigest();
    const selection = this.localSelection(scope.project, scope.stack).read();
    const declaration = stackDefinitionFingerprint(stack);
    const assertCurrent = () => {
      if (this.clusterStop || this.ownershipFrozen || this.resumingInstalled || this.startsInFlight.has(key) || this.stopsInFlight.has(key) ||
          this.rereading?.has(scope.project) || this.infraManager.getInstance(scope.project, scope.stack) ||
          this.recoveryRegistryDigest() !== registry || this.getLoadedConfig(scope.project) !== config ||
          stackDefinitionFingerprint(this.resolveStack(config, scope.project, scope.stack) ?? null) !== declaration ||
          !isDeepStrictEqual(selection, this.localSelection(scope.project, scope.stack).read()) || !isDeepStrictEqual(stop, readStop()))
        throw Error(`Ownership, stop or declarations changed for '${key}' during retained backup admission`);
      this.nodeStackStop.assertMutable(scope);
    };
    assertCurrent();
    const { entries, installation } = await this.inspectLaunch(scope.project, scope.stack, stack, config);
    const definitions = this.preservationDefinitions(scope.project, scope.stack, entries);
    const effective = mergeInferredInfrastructure(buildInfraFromRequirements(requirementsFromDefinitions(definitions)),
      installation?.infrastructure ?? mergeInfrastructure(config, stack));
    const { definition, review } = await this.infraManager.inspectPreservedBindings(scope.project, scope.stack, stack,
      effective ?? {}, definitions, registration.path, 'backup');
    if (review.scope?.project !== scope.project || review.scope.stack !== scope.stack)
      throw Error(`Native infrastructure ownership is unconfirmed for '${key}'`);
    const execution = await this.orchestrator.inspectStackExecution(scope);
    const declaredApps = new Set(entries.map(entry => ProjectService.handleKey(scope.project, scope.stack, entry.name)));
    if (execution.project !== scope.project || execution.stack !== scope.stack || execution.phase !== 'stopped' ||
        execution.apps.some(({ name }) => {
          const app = this.orchestrator.getApp(name);
          return !declaredApps.has(name) || app?.status !== 'stopped' || !!app.pid;
        })) throw Error(`Application stop is unconfirmed for '${key}'`);
    const binding = retainedDatabaseBinding(scope, stop.id, execution.revision, registration, definition, review.containers);
    if (!binding || binding.digest !== stop.retainedDatabaseSha256)
      throw Error(`The registration, declared databases or native infrastructure differ from the confirmed stop for '${key}'`);
    if (!binding.names.includes(database)) throw Error(`PostgreSQL database '${database}' is not declared for '${key}'`);
    assertCurrent();
    return { dbConfig: { ...binding.connection, database }, containerName: binding.containerName, id: binding.id, assertCurrent };
  }

  /** Cached declarations plus persisted intent; this query never starts infrastructure. */
  getInfrastructureHealthContext(): InfrastructureHealthContext {
    const context: InfrastructureHealthContext = { stacks: [], requiredContainers: [], unresolvedStacks: [],
      observedServices: this.infraManager.listInstances().flatMap(({ infra }) => Object.values(infra.getState().services)) };
    const apps = this.orchestrator.list();
    for (const project of this.registry.listRegistrations()) {
      const config = this.getLoadedConfig(project.name);
      if (!config) continue; // Unknown ownership must remain visible to the indicator.
      const running = this.getRunningStacks(project.name);
      for (const [stack, declaration] of Object.entries(this.resolveStacks(config, project.name))) {
        if (declaration.type !== 'local') continue;
        const prefix = `${project.name}/${stack}/`;
        const active = project.enabledStacks?.includes(stack) || running.includes(stack) ||
          apps.some(app => app.name.startsWith(prefix) && ['online', 'starting', 'restarting'].includes(app.status));
        const intent = active ? 'running' : project.enabledStacks ? 'inactive' : 'unknown';
        const scope: InfrastructureHealthContext['stacks'][number] = { project: project.name, stack, intent };
        context.stacks.push(scope);
        if (intent !== 'running') continue;
        const infra = this.infraManager.getInstance(project.name, stack);
        if (infra) {
          scope.containers = infra.getDesiredServices().map(service => service.name);
          context.requiredContainers.push(...scope.containers);
        }
        else if (mergeInfrastructure(config, declaration)) context.unresolvedStacks.push(`${project.name}/${stack}`);
      }
    }
    return context;
  }

  // ===========================================================================
  // Enabled-stacks reconciler — desired-state convergence
  // ===========================================================================

  /**
   * Periodically converge running stacks onto the persisted desired state
   * (`project.enabledStacks`). Boot-time resume in daemon.startApps() is
   * one-shot — on 2026-07-11 it fired seconds after login while Docker
   * (OrbStack) was still coming up, failed with "Docker is not available",
   * and the platform stayed appless for days despite a healthy supervised
   * daemon. The reconciler retries with per-stack exponential backoff until
   * the stack is running, and picks up any later divergence (a stack that
   * crashed into 'error', infra that vanished) the same way.
   *
   * Manual intent is respected by construction: `stack stop` removes the
   * stack from enabledStacks (persisted), so a deliberately stopped stack is
   * never resurrected; 'starting'/'stopping' states are skipped as in-flight.
   */
  startEnabledStacksReconciler(intervalMs = 60_000): void {
    if (this.resumeTimer) return;
    this.resumeTimer = setInterval(() => {
      if (this.ownershipFrozen || this.resumingInstalled || this.reconcilingStacks) return;
      this.reconcilingStacks = true;
      void this.reconcileEnabledStacks().catch((err) => {
        this.logger.warn({ error: (err as Error).message }, 'Enabled-stacks reconciler tick failed');
      }).finally(() => { this.reconcilingStacks = false; });
    }, intervalMs);
    this.resumeTimer.unref();
    this.logger.info({ intervalMs }, 'Enabled-stacks reconciler started');
  }

  private async reconcileEnabledStacks(): Promise<void> {
    // Collect the divergence set first — cheap, no I/O.
    const pending: Array<{ project: string; stack: string }> = [];
    const retained: Array<{ scope: RuntimeStackScope; owner: InfrastructureService }> = [];
    for (const project of this.registry.listRegistrations()) {
      for (const stackName of project.enabledStacks ?? []) {
        const state = this.stackStates.get(`${project.name}/${stackName}`);
        // Only retry a failed lifecycle attempt. App supervision owns later
        // changes to a running stack, including individual operator stops.
        const status = state?.status === 'error' && state.config.type === 'local' && state.startedAt != null
          ? this.toStackInfo(project.name, stackName, state.config).status : state?.status;
        // Converge only from fully-down states (absent/stopped/error).
        // 'degraded' means mostly-up — restarting the whole stack over it
        // would churn healthy apps; per-app recovery owns that case.
        if (status === 'running' || status === 'starting' || status === 'stopping' || status === 'degraded') {
          if ((status === 'running' || status === 'degraded') && state?.startedAt && state.config.type === 'local' &&
              !state.config.managedOrigin && !state.infrastructureStartFailed && ownsStackInfrastructure(state.config)) {
            const owner = this.infraManager.getInstance(project.name, stackName);
            if (owner?.needsRestartRecovery()) retained.push({ scope: { project: project.name, stack: stackName }, owner });
          }
          continue;
        }
        pending.push({ project: project.name, stack: stackName });
      }
    }
    const now = Date.now();
    const due = pending.filter(({ project, stack }) => {
      const backoff = this.resumeBackoff.get(`${project}/${stack}`);
      return !backoff || now >= backoff.nextAt;
    });
    // A preserved application graph stays live across Docker outages. Repair
    // its retained infrastructure independently of application supervision.
    for (const { scope, owner } of retained) {
      try {
        const { containers, launch } = await this.revalidateLocalInventory(scope, undefined, owner);
        this.logger.info({ scope, launch, count: containers.length }, 'Retained Docker generation recovered');
      } catch {
        // A failed or warming observation remains visible in stack status.
        // Retry on the next scheduled tick, never fall through to startStack.
        this.logger.debug({ scope }, 'Preserved infrastructure is not yet eligible for automatic recovery');
      }
    }
    if (due.length === 0) return;

    // Infrastructure admission belongs to startStack, including ownership and
    // inferred requirements. A global Docker probe would strand remote and
    // externally provisioned stacks behind an unrelated local dependency.
    // An observational tick must not invalidate a concurrent restart review.
    // Configuration loads, launch attempts and backoff changes remain fenced.
    await recoveryState.run('reconcileEnabledStacks', async () => {
      for (const { project, stack } of due) {
        const key = `${project}/${stack}`;
        const backoff = this.resumeBackoff.get(key);

        this.logger.info({ project, stack, attemptDelayMs: backoff?.delayMs ?? 0 }, 'Reconciler: resuming enabled stack');
        try {
          // Config may not be loaded yet on a fresh daemon (boot resume died
          // before reaching this project) — load lazily, same as boot does.
          if (!this.getLoadedConfig(project)) {
            await this.loadProjectConfig(project);
          }
          const result = await this.startStack(project, stack, { source: 'auto-resume' });
          if (result.type === 'local' && result.status !== 'running') {
            if (result.status === 'degraded') {
              this.logger.warn({ project, stack, notUp: result.notUp }, 'Reconciler: partial start under application supervision');
              continue;
            }
            throw new Error(result.notUp?.join(', ') || `Stack state: ${result.status}`);
          }
          this.resumeBackoff.delete(key);
          this.logger.info({ project, stack }, 'Reconciler: stack resumed');
        } catch (err) {
          const prev = backoff?.delayMs ?? 0;
          const delayMs = Math.min(prev > 0 ? prev * 2 : 60_000, 15 * 60_000);
          this.resumeBackoff.set(key, { nextAt: Date.now() + delayMs, delayMs });
          this.logger.error(
            { project, stack, error: (err as Error).message, retryInMs: delayMs },
            'Reconciler: stack resume failed — will retry',
          );
        }
      }
    });
  }

  /**
   * Dispose of all resources held by this service.
   * Called during daemon shutdown.
   */
  async dispose(): Promise<void> {
    if (this.resumeTimer) {
      clearInterval(this.resumeTimer);
      this.resumeTimer = null;
    }
    this.slaveConnector?.dispose();
    this.infraManager.dispose();
  }

  // ===========================================================================
  // Config Management
  // ===========================================================================

  async loadProjectConfig(projectName: string): Promise<IEcosystemConfig> {
    const retained = await this.retainedRestartConfiguration();
    if (retained) {
      const loaded = this.configRegistry.get(projectName);
      if (!loaded) throw Error('Project is absent from the retained runtime configuration');
      return loaded.config;
    }
    return this.loadRegisteredProjectConfig(projectName, 'ordinary');
  }

  private async loadRegisteredProjectConfig(projectName: string, caller: 'ordinary' | 'ownership-refresh'): Promise<IEcosystemConfig> {
    const project = this.registry.get(projectName);
    if (!project) throw new Error(`Project '${projectName}' not found`);

    const before = this.configRegistry.get(projectName);
    const { loadEcosystemConfig } = await import('../config/loader.js');
    const config = await loadEcosystemConfig(project.path);
    const registration = this.registry.get(projectName);
    if (!registration || registration.path !== project.path || registration.registeredAt !== project.registeredAt)
      throw new Error('Project registration changed while loading configuration');
    const current = this.configRegistry.get(projectName);
    this.migrations.assertIdle();
    if (current && !this.retainedConfiguration && isDeepStrictEqual(current.config, config)) return current.config;
    const ownsWrite = caller === 'ownership-refresh' ? this.ownershipFrozen : !this.ownershipFrozen;
    if (!ownsWrite || current !== before)
      throw new RecoveryBusyError('Project ownership or cached configuration changed while loading; retry on the current backend');
    return recoveryState.run('loadProjectConfig', () => {
      // Publishing mutable project declarations also releases the retained configuration.
      delete this.retainedConfiguration;
      this.configRegistry.set(projectName, { config, loadedAt: Date.now() });
      return config;
    });
  }

  getLoadedConfig(projectName: string): IEcosystemConfig | null {
    return this.configRegistry.get(projectName)?.config ?? null;
  }

  /** In-flight loads, so callers arriving together load a project once. */
  private readonly configLoads = new Map<string, Promise<IEcosystemConfig>>();

  /**
   * The project's config, loaded now if the daemon has not got to it yet.
   *
   * A reader that arrived in the first seconds after a daemon start found no
   * config and was answered with an error: measured on the master restarted
   * at 12:07:48 UTC, 20 ERROR lines «Project 'sample' config not loaded» from
   * the console's `getStack` polls, logged as server failures and counted by
   * `doctor` — for a project that loads a moment later, which is what the
   * reconciler already does for itself (`loadProjectConfig` when absent).
   */
  async ensureConfig(projectName: string): Promise<IEcosystemConfig> {
    const loaded = this.getLoadedConfig(projectName);
    if (loaded) return loaded;
    let pending = this.configLoads.get(projectName);
    if (!pending) {
      pending = this.loadProjectConfig(projectName).finally(() => this.configLoads.delete(projectName));
      this.configLoads.set(projectName, pending);
    }
    return pending;
  }

  async reloadConfig(projectName?: string): Promise<void> {
    if (projectName) {
      await this.loadProjectConfig(projectName);
      this.emit('project:config_reloaded', projectName);
    } else {
      for (const project of this.registry.listRegistrations()) {
        await this.loadProjectConfig(project.name);
        this.emit('project:config_reloaded', project.name);
      }
    }
  }

  // ===========================================================================
  // Helpers
  // ===========================================================================

  getRunningStacks(projectName: string, includeIncomplete = false): string[] {
    const result: string[] = [];
    for (const [, state] of this.stackStates) {
      if (state.project !== projectName) continue;
      if (includeIncomplete && state.status !== 'stopped') { result.push(state.stack); continue; }
      const status = state.config.type === 'local' && state.startedAt != null
        ? this.toStackInfo(projectName, state.stack, state.config).status : state.status;
      if (status === 'running' || status === 'starting') result.push(state.stack);
    }
    return result;
  }

  /** Build the stack handle key for an app */
  static handleKey(project: string, stack: string, app: string): string {
    return `${project}/${stack}/${app}`;
  }

  // ===========================================================================
  // Infrastructure Generation & Validation
  // ===========================================================================

  /**
   * Generate optimal default infrastructure config by scanning app requirements.
   *
   * Reads each app's config/default.json `omnitron` section (same pattern as
   * requirements-scanner) and aggregates needs into a minimal InfrastructureConfig:
   * - Any app with `database` → shared PostgreSQL with per-app databases
   * - Any app with `redis` → shared Redis with auto-allocated DB indices
   * - Any app with `s3` → shared MinIO with per-app buckets
   */
  private async generateDefaultInfrastructure(
    projectConfig: IEcosystemConfig,
    projectPath: string,
    appNames: string[] | 'all',
  ): Promise<InfrastructureConfig> {
    // Resolve which apps to scan
    const apps = appNames === 'all'
      ? projectConfig.apps.filter((a) => a.enabled !== false)
      : projectConfig.apps.filter((a) => a.enabled !== false && appNames.includes(a.name));

    // Read omnitron config from each app's config/default.json
    const appConfigs = new Map<string, OmnitronAppConfig>();
    for (const app of apps) {
      if (!app.bootstrap) continue;

      const bootstrapPath = `${projectPath}/${app.bootstrap}`;
      const srcDir = path.dirname(bootstrapPath);
      const appRoot = path.resolve(srcDir, '..');
      const configPath = path.join(appRoot, 'config', 'default.json');

      try {
        const content = fs.readFileSync(configPath, 'utf-8');
        const json = JSON.parse(content);
        if (json.omnitron) {
          appConfigs.set(app.name, json.omnitron as OmnitronAppConfig);
        }
      } catch (err) {
        this.logger.debug({ app: app.name, configPath, error: (err as Error).message }, 'Could not read app config for infrastructure scan');
      }
    }

    if (appConfigs.size === 0) {
      return {};
    }

    // Aggregate needs
    const needsPostgres = [...appConfigs.values()].some((c) => !!c.database);
    const needsRedis = [...appConfigs.values()].some((c) => !!c.redis);
    const needsS3 = [...appConfigs.values()].some((c) => !!c.s3);

    const infrastructure: InfrastructureConfig = {};

    // PostgreSQL: shared instance with per-app databases
    if (needsPostgres) {
      const databases: Record<string, PostgresDatabaseConfig> = {};
      for (const [appName, config] of appConfigs) {
        if (config.database) {
          const dbConfig = typeof config.database === 'object' ? config.database : {};
          databases[appName] = {
            // A discovered dependency is not authority to execute a migration.
            ...(dbConfig.extensions?.length ? { extensions: dbConfig.extensions } : {}),
          };
        }
      }
      infrastructure.postgres = {
        port: 5432,
        databases,
      };
    }

    // Redis: shared instance with auto-allocated DB indices per app
    if (needsRedis) {
      const dbAllocations: Record<string, number> = {};
      let nextDb = 0;

      for (const [appName, config] of appConfigs) {
        if (config.redis) {
          dbAllocations[appName] = nextDb++;
        }
      }

      // Titan service modules get their own DB indices
      for (const [appName, config] of appConfigs) {
        if (config.services?.discovery) {
          dbAllocations[`${appName}:discovery`] = nextDb++;
        }
        if (config.services?.notifications) {
          dbAllocations[`${appName}:notifications`] = nextDb++;
        }
      }

      infrastructure.redis = {
        port: 6379,
        databases: dbAllocations,
      };
    }

    // MinIO: shared instance with per-app buckets
    if (needsS3) {
      const buckets: string[] = [];
      for (const [appName, config] of appConfigs) {
        if (config.s3) {
          const s3Config = typeof config.s3 === 'object' ? config.s3 : {};
          buckets.push(s3Config.bucket ?? appName);
        }
      }
      infrastructure.minio = {
        ports: { api: 9000, console: 9001 },
        buckets,
      };
    }

    return infrastructure;
  }

  /** Read the original mainnet wallet through its registered node. The password stays in the controller. */
  async inspectMoneroWallet(request: import('../shared/dto/host-bindings.js').WalletMembershipRequest) {
    const { checkWalletMembership, checkWalletProfile, inspectMoneroWallet } = await import('../infrastructure/monero-wallet-inspection.js');
    checkWalletMembership(request);
    const { project, stack, nodeId } = request;
    await this.ensureConfig(project);
    const binding = () => {
      const baseline = this.registeredRemoteScope(project, stack);
      const placement = this.placement(project, stack);
      if (placement && placement.registration !== baseline.fingerprint) throw Error('Remote stack registration changed');
      const declared = placement?.selected
        ? this.placementConfiguration(project, stack, placement)?.stacks?.[stack]
        : baseline.stack;
      const target = this.placementRecipient(nodeId, placement?.selected ?? placement?.origin);
      const node = declared?.nodes?.[0];
      if (!declared || !node || declared.nodes?.length !== 1 || (node.nodeId && node.nodeId !== nodeId) ||
          node.host !== target.host || (node.port ?? 9700) !== target.port || target.fingerprint !== request.fingerprint)
        throw Error('Wallet inspection requires the selected registered node and its approved SSH key');
      return { registration: baseline.fingerprint, target, references: checkWalletProfile(declared, request) };
    };
    const initial = binding();
    const current = () => {
      if (!isDeepStrictEqual(binding(), initial)) throw Error('Wallet registration or profile changed during inspection');
    };
    const ssh = await this.resolveNodeCredentials?.(initial.target.host, initial.target.port, nodeId);
    if (!ssh || ssh.username !== 'root' || ssh.expectedHostFingerprint !== initial.target.fingerprint)
      throw Error('No authorized administrative route to the registered wallet node');
    const { meshManagementIdentity } = await import('../cluster/mesh-link.js');
    if (meshManagementIdentity(nodeId, ssh) !== initial.target.managementIdentity) throw Error('Wallet management route changed');
    const receipt = await inspectMoneroWallet(ssh, request, async () => {
      current();
      if (!this.secrets) throw Error('Controller vault unavailable');
      const { user: userRef, password: passwordRef } = initial.references;
      const [user, password] = await Promise.all([this.secrets.get(userRef), this.secrets.get(passwordRef)]);
      current();
      if (!user || !password) throw Error('Declared wallet profile unavailable');
      return { user, password };
    }, initial.references.host);
    current();
    return receipt;
  }

  /** An independently authorized local installer accepts only bindings from the saved release and recipient. */
  @RecoveryMutation()
  async installReviewedHostConfigs(request: import('../shared/dto/host-bindings.js').HostConfigInstallRequest) {
    const { checkRequest } = await import('../infrastructure/host-config-transfer.js');
    checkRequest(request);
    const { project, stack, release, prepared, nodeId, ticket, review } = request;
    const { receipt, opened, admitted, target: recipient } = await this.preparedRemoteRelease(project, stack, release, prepared);
    const currentRecipient = () => isDeepStrictEqual(this.releaseRecipient?.(nodeId), recipient);
    if (!currentRecipient() || receipt.nodeId !== nodeId || recipient.fingerprint !== receipt.sshFingerprint || !admitted.remoteDefinitions)
      throw Error('Prepared release and registered recipient do not match');
    const declared = await this.collectDeclaredServices(project, opened.stackConfig, opened.config, { definitions: admitted.remoteDefinitions });
    const { hostBindingMaterial } = await import('../infrastructure/host-binding-review.js');
    const material = hostBindingMaterial({ project, stack, release, nodeId, commit: receipt.commit, manifestSha256: receipt.manifestSha256,
      sshFingerprint: recipient.fingerprint }, declared, opened.stackConfig.serviceOverrides);
    if (material.review.digest !== review) throw Error('The reviewed host configuration has changed');
    const ssh = await this.resolveNodeCredentials?.(recipient.host, recipient.port, nodeId);
    if (!ssh || ssh.username !== 'root' || ssh.expectedHostFingerprint !== recipient.fingerprint)
      throw Error('A registered administrative SSH route with the approved host key is required');
    const { meshManagementIdentity } = await import('../cluster/mesh-link.js');
    const identity = meshManagementIdentity(nodeId, ssh);
    if (identity !== recipient.managementIdentity) throw Error('The saved administrative route changed');
    const call = this.getSlaveConnector().pinnedService(recipient.host, recipient.port, nodeId, identity, 'OmnitronDaemon');
    const recheck = async () => {
      const current = await this.preparedRemoteRelease(project, stack, release, prepared);
      if (current.receipt.digest !== receipt.digest || !currentRecipient())
        throw Error('The saved source or recipient changed');
      await call('ping', undefined);
      if (!currentRecipient()) throw Error('The registered recipient changed during verification');
    };
    await recheck();
    const { connectHostConfigInstaller, installOverHostConfigChannel } = await import('../infrastructure/host-config-delivery.js');
    const deadline = AbortSignal.timeout(600000);
    const channel = await connectHostConfigInstaller(ssh, ticket, deadline);
    deadline.addEventListener('abort', channel.close, { once: true });
    try {
      return await installOverHostConfigChannel({ nodeId, ticket, review }, material, channel.stream, recheck, async key => {
        if (!this.secrets) throw Error('The controller vault is unavailable');
        return this.secrets.get(key);
      });
    } finally { deadline.removeEventListener('abort', channel.close); channel.close(); }
  }

  /** Public digest of the admitted release's symbolic bindings on one pinned recipient. */
  async reviewStackHostBindings(selection: import('../shared/dto/host-bindings.js').HostBindingSelection) {
    const { project, stack: stackName, release: requested, nodeId } = selection;
    const config = await this.loadProjectConfig(project);
    const stack = this.resolveStack(config, project, stackName);
    const nodes = stack?.nodes?.filter(node => node.nodeId === nodeId) ?? [];
    if (!stack || stack.type === 'local' || nodes.length !== 1 || !this.resolveNodeCredentials)
      throw Error('A registered remote stack with an explicitly pinned recipient is required');
    const node = nodes[0]!;
    const target = await this.resolveNodeCredentials(node.host, node.port ?? 9700, nodeId);
    if (!target?.expectedHostFingerprint) throw Error('The SSH registration must have an approved host key');
    const release = await this.admitRelease(project, stackName, stack, config, requested, 'check');
    if (!release.remoteDefinitions) throw Error('The admitted release has no captured remote application declarations');
    const services = await this.collectDeclaredServices(project, stack, config, { definitions: release.remoteDefinitions });
    const { reviewHostBindings } = await import('../infrastructure/host-binding-review.js');
    return reviewHostBindings({ project, stack: stackName, nodeId, release: release.id, commit: release.manifest.project.commit,
      manifestSha256: release.manifestSha256, sshFingerprint: target.expectedHostFingerprint }, services, stack.serviceOverrides);
  }

  /**
   * What each node of a stack would find and do on its host for the services
   * the stack declares — asked, not done (`host-inspection.ts`).
   *
   * Built from the parts a deployment sends — the applications'
   * declarations and the stack's overrides with their references resolved
   * from this vault — plus the services reached elsewhere, to say whether
   * they answer. The node that runs mainnet chains could otherwise be read
   * only by deploying to it: it takes SSH by password, and that stays in
   * the vault.
   */
  async inspectStackHost(
    data: { project: string; stack: string } & Omit<
      import('../shared/dto/host-inspection.js').HostInspectionRequest,
      'services' | 'overrides'
    >,
  ): Promise<Array<{ node: string; inspection?: import('../shared/dto/host-inspection.js').HostInspection; error?: string }>> {
    const scope = { project: data.project, stack: data.stack };
    const placement = this.placement(scope.project, scope.stack);
    const selected = placement?.selected;
    const bound = selected && await this.preparedRemoteRelease(scope.project, scope.stack, selected.release, selected.prepared);
    const config = bound?.opened.config ?? await this.loadProjectConfig(data.project);
    const stackConfig = bound?.opened.stackConfig ?? this.resolveStack(config, data.project, data.stack);
    if (!stackConfig) throw new Error(`No stack '${data.stack}' in ${data.project}`);
    const nodes = stackConfig.nodes ?? [];
    if (stackConfig.type === 'local' || nodes.length === 0) {
      throw new Error(`${data.project}/${data.stack} runs on no node of its own — its host is this machine`);
    }

    const definitions = bound?.admitted.remoteDefinitions ?? this.preservationDefinitions(data.project, data.stack,
      (await this.inspectLaunch(data.project, data.stack, stackConfig, config)).entries);
    const services = await this.collectDeclaredServices(data.project, stackConfig, config, { external: true, definitions });
    const overrides = await this.resolveOverrideSecrets(data.project, stackConfig.serviceOverrides);
    const { project: _project, stack: _stack, ...asked } = data;
    const connector = this.getSlaveConnector();

    const readings: Array<{ node: string; inspection?: import('../shared/dto/host-inspection.js').HostInspection; error?: string }> = [];
    for (const node of nodes) {
      const host = node.host;
      const port = node.port ?? 9700;
      try {
        if (!placement) {
          await connector.addSlave({ host, port, label: node.label });
          if (!(await connector.waitUntilConnected(host, port, 60_000)))
            throw new Error('it did not join the mesh within a minute');
        }
        if (!isDeepStrictEqual(this.placement(scope.project, scope.stack), placement))
          throw Error('Stack placement changed during host inspection');
        const inspection = await this.callStackTarget(scope, node, 'OmnitronInfra', 'inspectHostServices',
          { ...asked, services, overrides }, true) as import('../shared/dto/host-inspection.js').HostInspection;
        readings.push({ node: `${host}:${port}`, inspection });
      } catch (err) {
        readings.push({ node: `${host}:${port}`, error: (err as Error).message });
      }
    }
    return readings;
  }

  /** Validate the stack's infrastructure against its application requirements. */
  async validateStackInfrastructure(
    projectName: string,
    stackName: string,
  ): Promise<{ valid: boolean; issues: string[] }> {
    const report = await this.diagnoseStack(projectName, stackName);
    const issues = report.checks.filter(check => check.state === 'blocked' || check.state === 'unknown').map(check => `${check.resource}: ${check.message}`);
    return { valid: issues.length === 0, issues };
  }

  // ===========================================================================
  // Private — Stack Launchers
  // ===========================================================================

  private async startLocalStack(
    projectName: string,
    stackName: string,
    stackConfig: IStackConfig,
    ecosystemConfig: IEcosystemConfig,
    selectedEntries?: IEcosystemAppEntry[],
    enable?: (build: (entry: IEcosystemAppEntry) => IEcosystemAppEntry) => Promise<void>,
    verifyMigrations?: VerifyMigrationEntries,
    verifyArtifactInfrastructure?: () => Promise<InfrastructureConfig | undefined>,
    preservation?: StackStartReview,
    startMode: InfrastructureStartMode = 'start',
    retained?: RuntimeRestartStack,
  ): Promise<void> {
    const ownsInfrastructure = ownsStackInfrastructure(stackConfig);
    const stateKey = `${projectName}/${stackName}`;
    const state = this.stackStates.get(stateKey)!;

    // 1. Load bootstrap definitions (needed for both infra provisioning and config resolution)
    const appEntries = selectedEntries ?? this.resolveStackApps(stackConfig, ecosystemConfig);
    for (const entry of appEntries) assertApplicationInstances(entry);
    // What the stack gives its apps, vault references resolved — now, before
    // anything is provisioned: a key the vault does not hold refuses the
    // start here (project/stack-env.ts).
    const stackEnv = retained?.environment ?? await this.stackEnvFor(projectName, stackName, stackConfig, appEntries.map((e) => e.name));
    const project = this.registry.get(projectName);
    const appDefinitions = retained ? new Map(retained.declarations) : preservation ? this.preservationDefinitions(projectName, stackName, appEntries)
      : await this.loadAppDefinitions(projectName, stackConfig, ecosystemConfig, appEntries);

    // 2. Provision per-stack infrastructure (built-in + app-declared services)
    //    Auto-detect core services (postgres, redis, minio) from app requirements,
    //    then merge with explicit infrastructure config (gateway, custom services).
    // Merge stack-level + ecosystem-level infrastructure (stack overrides ecosystem, but both contribute)
    for (const entry of appEntries) {
      if (entry.bootstrap && !appDefinitions.has(entry.name)) throw new Error(`Bootstrap declarations unavailable for ${entry.name}`);
    }
    const effectiveInfra = ownsInfrastructure ? mergeInferredInfrastructure(
      buildInfraFromRequirements(requirementsFromDefinitions(appDefinitions)),
      verifyArtifactInfrastructure ? await verifyArtifactInfrastructure() : mergeInfrastructure(ecosystemConfig, stackConfig),
    ) : undefined;
    if (preservation) {
      const current = await this.reviewStackStartIntent(projectName, stackName, { infrastructure: 'preserve', ...preservation.selection }, { retained });
      if (!current.digest || current.digest !== preservation.digest) throw Error('Launch, release or native infrastructure changed immediately before start');
    }
    // Refuse missing/tampered migrators before creating or changing infrastructure.
    if (effectiveInfra && project && !preservation) {
      const migrations = await localMigrationTargets(requestedMigrations(normalizeInfraConfig(effectiveInfra, createDefaultRegistry())),
        appEntries, project.path, verifyMigrations);
      const resolveMigration = this.stackEntryBuilder(projectName, stackName, stackConfig, ecosystemConfig, appDefinitions, stackEnv);
      validateMigrationDestinations(migrations.map(target => {
        const entry = appEntries.find(app => app.name === target.app)!;
        return { app: target.app, database: migrationDatabaseEnvironment(target.environmentApp,
          resolveMigration(entry).env?.['DATABASE_URL'] ?? '', target.database, target.mode) };
      }));
    }
    if (effectiveInfra) {
      try {
        const infraService = preservation ? await this.infraManager.preserveStack(
          projectName, stackName, stackConfig, effectiveInfra, preservation.targets.find(target => target.node === 'local')!.infrastructure!.digest!, appDefinitions, project?.path,
        ) : await this.infraManager.provisionStack(
          projectName,
          stackName,
          stackConfig,
          effectiveInfra as InfrastructureConfig,
          appDefinitions,
          project?.path,
          startMode,
        );
        state.infraService = infraService;
        const outcome = summariseProvisioning(infraService.getDesiredServices(), infraService.getState().services);
        if (!outcome.ready && !outcome.empty) {
          throw new Error(describeProvisioning(outcome));
        }
      } catch (err) {
        const reason = (err as Error).message;
        this.logger.error(
          { project: projectName, stack: stackName, error: reason },
          'Failed to provision stack infrastructure'
        );

        // Fail-fast by default: apps almost always depend on the
        // stack-provisioned infrastructure (postgres, redis, …) and starting
        // them on top of broken infra produces cascading misleading errors
        // ("Redis client connection timed out", "Container not found", …).
        // Bail out with a clear, structured error so the operator sees the
        // real cause first.
        //
        // Explicit controller/external ownership never enters this provisioning
        // branch. Declarations alone do not imply permission to manage an
        // application's existing services. For deliberate degraded-mode
        // operation of stack-owned infrastructure, settings can opt in via
        // `settings.allowDegradedInfra: true` (the field is namespaced under
        // settings to remain forward-compatible with stack schema).
        const allowDegraded =
          (stackConfig.settings as Record<string, unknown> | undefined)?.['allowDegradedInfra'] === true;
        if (!allowDegraded || preservation) {
          const cleanMsg =
            `Stack '${projectName}/${stackName}' infrastructure provisioning failed:\n` +
            `  ${reason}\n\n` +
            `Apps were not started. Fix the underlying infrastructure issue (Docker socket, ` +
            `image pull, port conflict, …) and rerun 'omnitron stack start ${projectName} ${stackName}'.\n` +
            `\nIf you intentionally run apps against external infrastructure, set ` +
            `'settings.allowDegradedInfra: true' in your stack config.`;
          const throwable = new Error(cleanMsg);
          (throwable as any).code = 'INFRA_PROVISIONING_FAILED';
          (throwable as any).cause = err;
          throw throwable;
        }

        state.infrastructureStartFailed = true;
        this.logger.warn(
          { project: projectName, stack: stackName },
          'allowDegradedInfra=true — proceeding with app start despite infra failure'
        );
      }
    }

    // Resolve once for both migrations and application startup. Inferred service
    // requirements are not permission to connect to a database or run migrations.
    const build = this.stackEntryBuilder(projectName, stackName, stackConfig, ecosystemConfig, appDefinitions, stackEnv);
    const appConfigBuilder = (entry: IEcosystemAppEntry) => {
      const result = build(entry);
      if (retained) {
        const expected = retained.launches.find(value => value.name === result.name);
        if (!expected || !(retained.managedReceipts ? isDeepStrictEqual(JSON.parse(JSON.stringify(result)), expected) :
          isDeepStrictEqual(restartLaunchIntent(result), restartLaunchIntent(expected))))
          throw Error('Launch differs from the retained next-start intent for ' + result.name);
      }
      return result;
    };
    if (effectiveInfra && project && !preservation) {
      await this.runStackMigrations(projectName, stackName, this.infraManager.getNormalizedServices(projectName, stackName) ?? {}, appEntries, project.path, appConfigBuilder, verifyMigrations);
    }
    await enable?.(appConfigBuilder);

    // 4. Start apps in dependency-aware parallel batches.
    //
    // Pre-fix this was a serial `for ... await` loop in declaration
    // order. For the downstream stack that meant geo + pricing (zero
    // deps) waited 30+ seconds for unrelated apps to finish booting
    // before they themselves were even spawned — every app paid
    // the cumulative cold-start cost. The dependency-aware batched
    // start that `OrchestratorService.startAll` uses was bypassed
    // entirely because stack-mode goes through this code path
    // instead of startAll.
    //
    // resolveStartupOrder returns waves: every app in wave N has
    // all its `dependsOn` already in wave 0..N-1. We start each
    // wave with Promise.all so apps without deps run truly in
    // parallel, and a wave can't start until every member of the
    // previous wave is online. Same skip-on-failed-dep semantics
    // as startAll.
    const problems = new Map<string, string>();

    for (const wave of resolveStartupOrder(appEntries)) {
      await Promise.all(
        wave.map(async (entry) => {
          const blockingDep = (entry.dependsOn ?? []).find((d) => problems.has(d));
          if (blockingDep) {
            problems.set(entry.name, `dependency ${blockingDep} did not start`);
            this.logger.warn(
              { app: entry.name, project: projectName, stack: stackName, blockedBy: blockingDep },
              'Skipping app — dependency failed or was blocked',
            );
            return;
          }
          const namespacedEntry = appConfigBuilder(entry);
          const envMap = namespacedEntry.env as Record<string, string | undefined> | undefined;
          this.logger.info(
            {
              app: entry.name,
              wave: 'parallel',
              envKeys: envMap ? Object.keys(envMap) : [],
              hasS3: !!envMap?.['S3_ENDPOINT'],
              hasDb: !!envMap?.['DATABASE_URL'],
            },
            'Infrastructure env vars for app',
          );
          try {
            await this.orchestrator.startApp(namespacedEntry, ecosystemConfig);
          } catch (err) {
            // The raw exception can contain credentials, app output or host paths.
            // Keep bounded process evidence in stack views available to readers.
            problems.set(entry.name, publicLaunchFailure(err));
            this.logger.error(
              { app: entry.name, project: projectName, stack: stackName, error: (err as Error).message },
              'Failed to start app in stack',
            );
          }
        }),
      );
    }
    if (problems.size) state.appStartErrors = Object.fromEntries(problems);
  }

  /**
   * Deploy a stack to its nodes, and say what it is doing while it does it.
   *
   * Measured on 2026-09-22: 829 seconds between this method's first log line
   * and its next one, with the work in flight the whole time. The CLI stops
   * waiting at 600 and says the operation is «probably still running» — true,
   * and silent about which of its seven steps was running. See
   * `deploy-phases.ts`.
   */
  private async startRemoteStack(
    projectName: string,
    stackName: string,
    stackConfig: IStackConfig,
    ecosystemConfig: IEcosystemConfig,
    release: AdmittedRelease | null = null,
    reinstall = false,
    preservation?: StackStartReview,
    reconcile = false,
    deploymentReview?: string,
  ): Promise<NodeReach> {
    const phases = reportPhases(this.logger, { project: projectName, stack: stackName });
    try {
      return await withDeploymentProgress(
        { project: projectName, stack: stackName, operationId: randomUUID(), ...(release && { releaseId: release.id, manifestSha256: release.manifestSha256 }),
          ...(deploymentReview && { deploymentReview }) },
        () => this.deployRemoteStack(projectName, stackName, stackConfig, ecosystemConfig, phases, release, reinstall, preservation, reconcile),
      );
    } finally {
      // Every exit, including the refusals: a reporter that outlives its
      // deployment narrates a step nobody is taking.
      phases.done();
    }
  }

  private async deployRemoteStack(
    projectName: string,
    stackName: string,
    stackConfig: IStackConfig,
    ecosystemConfig: IEcosystemConfig,
    phases: DeployPhases,
    release: AdmittedRelease | null = null,
    reinstall = false,
    preservation?: StackStartReview,
    reconcile = false,
  ): Promise<NodeReach> {
    const nodes = stackConfig.nodes ?? [];
    if (nodes.length === 0) {
      throw new Error(`Remote stack '${stackName}' has no nodes configured`);
    }

    // The gateway and maintenance lock read the merged infrastructure. Apps
    // reserve the stack's DB. A different inherited DB can overlap an active
    // allocation, so require an explicit choice before contacting any node.
    const deploymentInfra = mergeInfrastructure(ecosystemConfig, stackConfig);
    const normalizedInfra = normalizeInfraConfig(deploymentInfra ?? {}, createDefaultRegistry());
    if (usesGatewayTemplate(normalizedInfra['gateway']) &&
        gatewayRedisDb(deploymentInfra?.redis?.databases) !== gatewayRedisDb(stackConfig.infrastructure?.redis?.databases)) {
      throw new Error('Gateway Redis database differs from the stack allocation. Declare infrastructure.redis.databases.gateway on the stack.');
    }

    this.logger.info(
      { project: projectName, stack: stackName, nodes: nodes.length },
      'Starting remote stack — deploying to slave daemons'
    );

    const connector = this.getSlaveConnector();

    // Which nodes this deployment actually reached.
    //
    // A node that fails to provision is skipped and the loop moves on —
    // right when there are others, and a lie when there are not. Measured
    // 2026-09-22: the only node's SSH stopped completing handshakes, both
    // attempts logged «Failed to provision slave — skipping», and the
    // deployment went on to mark the stack running and write a `stack.start`
    // row saying `apps: 6`. The CLI was honest — «only 0/6 apps came
    // online» — and the audit trail, which is what anyone reads a week
    // later, recorded a deployment that never touched the machine.
    const reached: string[] = [];
    const skipped: string[] = [];
    /** Nodes that took the deployment with infrastructure not up, in the node's words. */
    const notReady: string[] = [];

    // What the applications in this stack declare they need.
    //
    // Collected here and sent to the node, because the node does not have
    // the application definitions when it is asked to provision — and
    // reading them again on that side would be a second implementation of
    // variant selection and override merging, on the side with less
    // information.
    phases.enter('reading what the applications declare');
    if (release && !release.remoteDefinitions) throw Error('Checked remote release has no admitted infrastructure definitions');
    const declaredServices = await this.collectDeclaredServices(projectName, stackConfig, ecosystemConfig, { definitions: release?.remoteDefinitions });
    const selectedGroups = release?.remoteDefinitions
      ? [...release.remoteDefinitions].flatMap(([app, definition]) =>
        internalServiceRequirements(app, definition.omnitronConfig?.infrastructure ?? {}, stackConfig.serviceOverrides))
      : [];
    if (!release && internalServiceRequirements('', declaredServices, stackConfig.serviceOverrides).length)
      throw Error('Private service groups require a checked remote release');

    // Build artifacts for apps in this stack
    const appEntries = this.resolveStackApps(stackConfig, ecosystemConfig);
    const migrationRequests = requestedMigrations({ ...declaredServices, ...normalizedInfra });
    if (!preservation) validateMigrationOwners(migrationRequests, appEntries);
    const policy = stackConfig.capacity;
    const activeMigrations = preservation ? [] : migrationRequests;
    const placements = orderMigrationPlacements(activeMigrations,
      resolveNodePlacements(stackConfig, appEntries), policy !== undefined);
    const capacitySpec = policy !== undefined ? topologySpec(stackConfig, appEntries) : undefined;
    if (capacitySpec && policy !== undefined) checkCapacity(policy, capacitySpec, this.daemonStateStore.selectNodesSync());
    await assertPlacementOpen(this.placementFleet, nodes);
    // What the stack gives its apps, vault references resolved — before any
    // node is touched: a key the vault does not hold refuses the deployment
    // here, not after a node was provisioned (project/stack-env.ts). A remote
    // stack's `settings.env` reached no app before this; a local one's did.
    const stackEnv = await this.stackEnvFor(projectName, stackName, stackConfig, appEntries.map((e) => e.name));
    const project = this.registry.get(projectName);
    let artifacts: import('../project/artifact-builder.js').ArtifactInfo[] = [];

    // Why a variable and not a `throw` inside the `try` below: the `catch`
    // is right there, and it swallowed exactly this. Caught by the test for
    // this change on its first run — the refusal fired, the catch logged
    // "deploying without rebuild", and the deployment carried on to the node
    // as if nothing had happened.
    let refusal: string | null = null;

    if (release) {
      // Built in clean clones, gated, and checked against the manifest by
      // `loadRelease` — nothing is compiled here, from this machine's disk.
      artifacts = deploymentArtifacts(release, appEntries);
      const landed = new Set(artifacts.map(artifact => artifact.app));
      const missing = appEntries.filter(entry => !landed.has(entry.name)).map(entry => entry.name);
      if (missing.length > 0) {
        refusal = `Refusing to deploy ${stackName}: release ${release.id} carries no artifact for ${missing.join(', ')}.`;
      } else {
        this.logger.info(
          { release: release.id, artifacts: artifacts.map((a) => `${a.app}@${a.version}`), stack: stackName },
          'Deploying a release — artifacts from its clean build, nothing compiled here',
        );
      }
    } else if (project) {
      try {
        const { ArtifactBuilder } = await import('../project/artifact-builder.js');
        const builder = new ArtifactBuilder(project.path, undefined, {
          info: (msg) => this.logger.info({ project: project.name }, msg),
        });
        phases.enter('building artifacts');
        const outcome = await builder.buildAll(appEntries);
        artifacts = outcome.built;
        if (outcome.failed.length > 0) {
          // Said at error level and per app: a stack whose artifacts did not
          // build deploys nothing, and the reason is in the builder's hands
          // and nowhere else.
          for (const f of outcome.failed) {
            this.logger.error({ app: f.app, stack: stackName, error: f.error }, 'Artifact build failed');
          }
          // ...and then the deployment STOPS, which it did not.
          //
          // Measured on 2026-09-21: `main` failed to compile at 15:17:27,
          // the five that did compile were deployed, and at 15:19:02 this
          // method's caller logged `Stack started`. `omnitron stack status`
          // then reported `6/6 online` — true and useless, because the node
          // daemon is restarted unconditionally on every deploy and
          // auto-starts whatever its config still lists. `main` kept serving
          // the artifact from the PREVIOUS cycle while the operator was
          // shown a green stack. Earlier the same day three of six failed
          // and the deployment went out with three.
          //
          // A partial deployment is worse than none: the apps that landed
          // are newer than the ones that did not, and nothing on the node or
          // in this log says which is which. The one place that can refuse
          // is here, before a single byte leaves the machine.
          refusal =
            `Refusing to deploy ${stackName}: ${outcome.failed.length} of ${appEntries.length} artifact(s) failed to build — ` +
            outcome.failed.map((f) => f.app).join(', ') +
            '. Nothing was deployed; the per-app errors are above.';
        } else {
          this.logger.info(
            { artifacts: artifacts.map((a) => `${a.app}@${a.version}`), stack: stackName },
            'Artifacts built for deployment'
          );
        }
      } catch (err) {
        // The build system itself did not run — a missing module, a spawn
        // that threw, a timeout. `deploying without rebuild` described what
        // came next and did not object to it: the node was handed whatever
        // it had from the last cycle and told it was current.
        this.logger.error(
          { error: (err as Error).message, stack: stackName },
          'The artifact build did not run — nothing will be deployed'
        );
        refusal = `Refusing to deploy ${stackName}: the artifact build did not run — ${(err as Error).message}`;
      }
    } else {
      // `if (project)` with nothing on the other side meant a name the
      // registry does not know produced NO log line at all: no build, no
      // error, an empty artifact list, and step 3 below skipped by
      // `if (artifacts.length > 0)`. The deployment then opened the mesh,
      // told the node to start what it already had, and reported success —
      // a stack "deployed" without a single byte leaving this machine.
      this.logger.error(
        { project: projectName, stack: stackName, known: this.registry.list().map((p) => p.name) },
        'This project is not in the registry, so nothing was built and nothing will be deployed',
      );
      refusal =
        `Refusing to deploy ${stackName}: project '${projectName}' is not in the registry, so nothing was built. ` +
        `Known projects: ${this.registry.list().map((p) => p.name).join(', ') || '(none)'}.`;
    }

    // Before the mesh is opened and before the node is touched at all.
    if (refusal) throw new Error(refusal);

    // Resolve master address (from the SLAVE's perspective — what it dials)
    const { DEFAULT_DAEMON_CONFIG: _dc } = await import('../config/defaults.js');
    const { resolveMasterHost } = await import('./master-address.js');
    const masterPort = _dc.port;

    // One writer per node. Every development machine is a master deploying
    // to these same nodes, and nothing made them see each other: two
    // `stack start`s interleaved on one node. Each node's lease is taken
    // before anything on it changes, confirmed before every step that changes
    // it, and given back when this deployment is done — `node-deploy-lease.ts`.
    const targets = new Map<string, DeployTarget>();
    for (const node of nodes) {
      const target = await this.targetForStackNode(node);
      if (release?.placement && (node.nodeId !== release.placement.nodeId || target.expectedHostFingerprint !== release.placement.target.fingerprint ||
          target.host !== release.placement.target.host)) throw Error('Deployment SSH route differs from the selected recipient');
      targets.set(`${node.host}:${node.port ?? 9700}`, target);
    }
    phases.enter(`leasing ${nodes.length} node(s)`);
    const waited = new Set<string>();
    return withNodeLeases(
      [...targets].map(([node, target]) => ({
        node,
        machine: `${target.host}:${target.sshPort ?? 22}`,
        run: this.deployer.leaseRunner(target),
      })),
      `${projectName}/${stackName}`,
      this.logger,
      async (leases) => {
        if (preservation) {
          const current = await this.reviewStackStart(projectName, stackName, { infrastructure: 'preserve', ...preservation.selection });
          if (!current.digest || current.digest !== preservation.digest) throw Error('Preserved stack changed while acquiring deployment authority');
        }
        if ((release || capacitySpec) && leases.unreachable.size) {
          const missing = [...leases.unreachable].map(([node, reason]) => `${node}: ${reason}`).join(', ');
          throw Error('Release deployment requires every selected node to be reachable before activation: ' + missing);
        }
        if (release?.placement) await release.placement.recheck();
        else if (waited.size && release) {
          const current = await this.admitRelease(projectName, stackName, stackConfig, ecosystemConfig, release.id);
          if (current.manifestSha256 !== release.manifestSha256) throw Error('Release changed while waiting for the target');
        }
        for (const node of waited) this.deployer.emitProgress(node, '*', 'pending', 0, 'Node lease acquired');
        // A lease can take longer than an operator's drain. Check the whole
        // wave again before the first write, then each actual recipient.
        await assertPlacementOpen(this.placementFleet, nodes);
        // Each node's platform is held at its gateway from before the first
        // step that can stop an app until the apps answer through it again
        // (`maintenance-lock.ts`). A node whose deployment throws or is
        // skipped keeps its lock only until this callback ends.
        const locks = new Map<string, MaintenanceLock>();
        const completed = new Set<string>();
        const verifyPool = async (target?: IStackNode) => {
          if (!capacitySpec || policy === undefined) return;
          if (notReady.length || skipped.length) throw Error('Rollout paused after an incomplete deployment step');
          const observed = await this.withRemoteAppStatuses(projectName, this.getStack(projectName, stackName));
          const excluded = await drainingEndpoints(this.placementFleet);
          const registry = this.daemonStateStore.selectNodesSync();
          const now = Date.now();
          assertRestoredReplicas(policy, capacitySpec, observed, registry, excluded, now, completed);
          if (target) {
            assertRolloutCapacity(policy, capacitySpec, target, observed, registry, excluded, now);
          } else if (release && !confirmsRelease(observed, release)) {
            throw Error('Rollout incomplete: the selected release is unconfirmed on the cluster');
          }
        };
        try {
        // Deploy to each node: provision slave → deploy artifacts → connect
        const ordered = policy === undefined ? placements : orderReplicaRepairs(policy, placements,
          await this.withRemoteAppStatuses(projectName, this.getStack(projectName, stackName)), Date.now(), activeMigrations);
        const pendingOwners = migrationOwners(activeMigrations);
        for (const { node, apps: nodeApps } of ordered) {
          const selectedNames = new Set(nodeApps.map(app => app.name));
          const nodeArtifacts = artifacts.filter(artifact => selectedNames.has(artifact.app));
          const nodeKey = `${node.host}:${node.port ?? 9700}`;
          // All configured owners must be on the first recipient. Do not
          // skip that host and start consumers on the old database version.
          const requireConfirmation = Boolean(release || capacitySpec || pendingOwners.size);
          for (const owner of pendingOwners) {
            if (!leases.has(nodeKey) || !nodeArtifacts.some(artifact => artifact.app === owner))
              throw Error(`Rollout paused: migration owner ${owner} unavailable on ${nodeKey}`);
          }
          if (!leases.has(nodeKey)) {
            skipped.push(nodeKey);
            this.logger.error(
              { node: nodeKey, because: leases.unreachable.get(nodeKey) },
              'Could not reach this node to lease it — skipping',
            );
            continue;
          }

          // 1. Provision slave: install runtime + omnitron + generate slave config + start daemon
          const target = targets.get(nodeKey)!;
          const master = await resolveMasterHost(
            { advertiseHost: _dc.advertiseHost, bindHost: _dc.host },
            target,
          );
          if (master.host) {
            this.logger.info(
              { node: nodeKey, masterHost: master.host, from: master.source },
              'Resolved the master address this slave will dial',
            );
          } else {
            // Not an obstacle: the mesh connects the other way. Said once, at
            // warn level, because a deployment that hands out no master address
            // is worth noticing if somebody expected the push path to exist.
            this.logger.warn(
              { node: nodeKey, because: master.reason },
              'Provisioning this node without a master address — it will be pulled from, not dial in',
            );
          }
          const confirmStep = async (step: string) => {
            await assertPlacementOpen(this.placementFleet, [node]);
            await leases.confirm(nodeKey, step);
          };
          await verifyPool(node);
          await confirmStep(`provisioning ${node.host}`);
          const lock = preservation ? null : await this.holdForDeployment(target, projectName, stackName, stackConfig, ecosystemConfig, release, phases,
            command => leases.guard(nodeKey, command, 20_000));
          if (lock) locks.set(nodeKey, lock);
          phases.enter(`provisioning ${node.host}`);
          // Native release admission already verified the installed runtime through this pinned SSH route.
          const provisioned = preservation || release?.placement ? true : await this.deployer.provisionSlaveNode(
            target,
            master.host,
            masterPort,
            projectName,
          );

          if (!provisioned) {
            if (requireConfirmation) throw Error('Rollout paused: provisioning unconfirmed on ' + nodeKey);
            skipped.push(nodeKey);
            this.logger.error({ node: nodeKey }, 'Failed to provision slave — skipping');
            continue;
          }
          reached.push(nodeKey);

          // 2. Bring up the stack's infrastructure, ON the node, before the
          //    applications that need it arrive.
          //
          //    This step did not exist. A remote stack provisioned the daemon,
          //    shipped the artifacts and opened the mesh connection, and the
          //    stack's `infrastructure` block — its Postgres, its Redis, its
          //    MinIO — was read by the master and never left it. The
          //    applications started on the node and had nothing to connect to,
          //    which surfaces as every one of them failing its first query
          //    rather than as a missing deployment step.
          //
          //    Ordered before the artifacts deliberately: an app that starts
          //    against a database that is not there yet spends its startup
          //    budget retrying, and a supervisor's deadline turns that into a
          //    crash loop over a condition that would have resolved.
          // The same infrastructure a local stack would get: the ecosystem's
          // services — gateway, Tor, tiles — plus whatever this stack declares.
          // Sending only the stack's own block is why a remote deployment had
          // databases and no gateway, and no onion address to reach it by.
          const nodeInfra = mergeInfrastructure(ecosystemConfig, stackConfig);
          if (preservation || nodeInfra || Object.keys(declaredServices).length > 0) {
            await confirmStep(`bringing up infrastructure on ${node.host}`);
            phases.enter(`bringing up infrastructure on ${node.host}`);
            const infrastructure = await this.provisionNodeInfrastructure(
              connector,
              node,
              (nodeInfra ?? {}) as import('../infrastructure/types.js').InfrastructureConfig,
              declaredServices,
              // Resolved, as `resolveNodeAppEnv` resolves them: the node renders
              // a host service's config from these, and a reference it cannot
              // resolve — it has no copy of this vault — left the bare-metal
              // templates with nothing but the declaration's own credentials.
              {
                project: projectName,
                stack: stackName,
                overrides: await this.resolveOverrideSecrets(projectName, stackConfig.serviceOverrides),
              },
              release?.placement?.root ?? project?.path,
              release?.staticsDir ?? undefined,
              preservation || reconcile ? { ...(preservation ? { mode: 'preserve' as const, review: preservation.targets.find(preservedTarget => preservedTarget.node === nodeKey)?.infrastructure?.digest ?? undefined } : { mode: 'reconcile' as const }),
                ...(release?.placement && { managementIdentity: release.placement.target.managementIdentity, leasedTarget: target,
                  progress: (message: string) => this.deployer.emitProgress(nodeKey, '*', 'waiting', 0, message),
                  confirmLease: () => confirmStep(`confirming infrastructure on ${node.host}`),
                  ...(!preservation && release.placement.provisioning && { placement: release.placement.provisioning }) }) } : undefined,
            );
            if (release?.placement && reconcile) this.deployer.emitProgress(nodeKey, '*', infrastructure.ready ? 'success' : 'failed',
              infrastructure.ready ? 100 : 0, infrastructure.detail);
            if (!infrastructure.ready) {
              if (requireConfirmation || preservation) {
                throw new Error(`Deployment stopped before application installation on ${nodeKey}: ${infrastructure.detail}`);
              }
              // Not fatal: a node whose infrastructure is incomplete can still
              // be looked at, and stopping here would leave the fleet in a state
              // no command describes. It is said at error level with the node —
              // and carried to the start's answer and its audit row, where it
              // used to stop: bitcoind failed to start on the test node and the
              // deployment reported «6/6 apps online», exit 0, `outcome: ok`.
              this.logger.error(
                { node: nodeKey, stack: stackName, detail: infrastructure.detail },
                'Node infrastructure is not ready — deploying anyway, applications may not reach their databases',
              );
              notReady.push(`${nodeKey}: ${infrastructure.detail}`);
            }
          }

          // 2b. Ask the node what it actually provisioned.
          //
          // The credentials are generated ON THE NODE — `provisionStack` runs
          // `withGeneratedCredentials` against the node's own vault — so the
          // master's copy of the stack's infrastructure carries whatever was
          // DECLARED, which for a stack that declares none is nothing at all.
          // Writing that into the node's config left `resolveStackAddresses`
          // with no `infrastructure` block, and its fallback chain ends in a
          // literal:
          //
          //     infra?.postgres?.password ?? getEnv().POSTGRES_PASSWORD ?? 'postgres'
          //
          // Six apps were handed `postgres://postgres:postgres@localhost:5432/…`
          // against a container holding a 43-character generated secret, and
          // every one of them died with `password authentication failed for user
          // "postgres" (28P01)` after five retries.
          //
          // Only the secrets are taken from the node: ports, database names and
          // the rest stay as this stack declared them, because those are the
          // master's to decide and the node merely carried them out.
          phases.enter(`reading credentials from ${node.host}`);
          const nodeCredentials = await this.readNodeCredentials(
            connector,
            node,
            CREDENTIALED_SERVICES.filter(service => Boolean(nodeInfra?.[service] || nodeInfra?.services?.[service] || declaredServices[service])),
            { project: projectName, stack: stackName }, release?.placement?.target.managementIdentity,
          );
          const deployedInfra = overlayCredentials(
            nodeInfra as Record<string, unknown> | undefined,
            nodeCredentials,
          );

          // Resolved as a LOCAL stack, because from the node's side these
          // services are: containers on that machine, ports on its loopback. The
          // remote branch of `resolveStackAddresses` answers with the node's
          // public host, which is the master's way of reaching it and not the
          // app's — and omnitron publishes every managed port on 127.0.0.1, so
          // that address reaches nothing from inside the node.
          //
          // Per app, and NOT as an `infrastructure` block in the node's config.
          // Writing one was the first attempt and it was worse than the problem:
          // a stack with an infrastructure block is a stack the node PROVISIONS,
          // so the node autostarted its own `deployed` stack, built a second
          // complete set of containers under `sample-deployed-*` on empty volumes,
          // and swept the master's `sample-test-*` as orphans. An address is not an
          // instruction to build what it points at.
          phases.enter(`resolving the environment for ${node.host}`);
          const appEnv = await this.resolveNodeAppEnv(
            ecosystemConfig,
            projectName,
            stackConfig,
            nodeApps,
            deployedInfra as import('../infrastructure/types.js').InfrastructureConfig | undefined,
            release?.remoteDefinitions,
          );
          // The stack's own, over the computed — as on a local stack, where
          // `settings.env` wins over both.
          for (const [app, env] of Object.entries(stackEnv).filter(([name]) => selectedNames.has(name))) appEnv[app] = { ...(appEnv[app] ?? {}), ...env };

          // 3. Deploy app artifacts via SSH
          if (nodeArtifacts.length > 0) {
            // The definitions travel with the artifacts. A node that receives
            // one without the other has files it cannot run, and says so only if
            // someone asks it directly.
            await confirmStep(`delivering ${nodeArtifacts.length} artifact(s) to ${node.host}`);
            phases.enter(`delivering ${nodeArtifacts.length} artifact(s) to ${node.host}`);
            const sink = ecosystemConfig.monitoring?.alertSink;
            const results = await this.deployer.deployToStack([target], nodeArtifacts, projectName, {
              apps: nodeApps,
              appEnv,
              ...(selectedGroups.length && { managedServiceGroups: selectedGroups }),
              migrations: activeMigrations.filter(request => selectedNames.has(request.app)),
              stack: stackName,
              gatewayNeedsHostTcp: !preservation && needsHostGatewayRule(nodeInfra, declaredServices['gateway']),
              ...(preservation && release?.placement && release.ownerFingerprint && { preservedOwner: release.ownerFingerprint }),
              ...(!reinstall && release?.placement?.prepared && { prepared: release.placement.prepared }),
              ...((release?.placement || capacitySpec || pendingOwners.size || this.placementFleet) && {
                confirmLease: () => confirmStep('activating applications'),
              }),
              // Past the node's record of what each app runs: ship and restart all.
              ...(reinstall ? { force: true } : {}),
              // The node counts its own alarms and hands them to this project's
              // sink on the stack it runs; named as the master names the stack.
              ...(sink && { alertSink: { ...sink, host: `${projectName}/${stackName}` } }),
            });
            const unconfirmed = results.find(result => result.status === 'unconfirmed');
            if (unconfirmed) throw Error(unconfirmed.error ?? 'Remote application registration is unconfirmed');
            const failed = results.filter((r) => r.status === 'failed');
            if (failed.length > 0) {
              // The other half of the same invariant. Building every artifact
              // and then failing to DELIVER some of them leaves exactly the
              // split state the throw above exists to prevent, and it was a
              // WARN — a level nothing acts on, under a `Stack started` that
              // follows regardless.
              this.logger.error({ node: nodeKey, failed: failed.map((f) => f.app) }, 'App deployments failed');
              const message = `Deployment to ${nodeKey} failed for ${failed.length} of ${results.length} app(s): ` +
                failed.map(f => f.app).join(', ') +
                '. Inspect the recorded steps with omnitron stack progress and the live applications with omnitron stack status before retrying.';
              const recipient = `${target.host}:${target.daemonPort ?? 9700}`;
              if (release?.placement && placements.length === 1 && failed.length === results.length &&
                  failed.length === nodeArtifacts.length && failed.every(result => result.installationIncomplete) &&
                  nodeArtifacts.every(artifact => failed.some(result => result.app === artifact.app && result.node === recipient))) {
                throw new InstallationIncomplete(message);
              }
              throw new Error(message);
            }
            if (requireConfirmation) {
              // An old but healthy process cannot prove a partial delivery succeeded.
              const recipient = `${target.host}:${target.daemonPort ?? 9700}`;
              const delivered = new Set(results.filter(r => r.node === recipient && r.status === 'success').map(r => r.app));
              if (results.length !== nodeArtifacts.length || delivered.size !== nodeArtifacts.length ||
                  nodeArtifacts.some(artifact => !delivered.has(artifact.app)))
                throw Error('Rollout paused: incomplete application delivery on ' + nodeKey);
              for (const owner of pendingOwners) {
                if (!results.some(r => r.app === owner && r.migrationsVerified === true))
                  throw Error(`Rollout paused: migration owner ${owner} did not confirm schema history on ${nodeKey}`);
              }
              pendingOwners.clear();
            }
          }

          // 3b. Let the platform go — once it answers through the gateway, as
          //     a person's request will. One that does not keeps the lock,
          //     which then expires by itself; said, and carried to the answer.
          const held = locks.get(nodeKey);
          if (held) {
            locks.delete(nodeKey);
            phases.enter(`lifting maintenance on ${node.host}`);
            const lifted = await held.liftWhenAnswering(MAINTENANCE_PROBE_PATHS);
            if (!lifted.lifted) {
              const detail = `${nodeKey}: ${maintenanceFailure(lifted)}`;
              // Do not join this recipient or use it as spare capacity for the next one.
              // A diagnostic start still returns the partial inventory to its caller.
              if (requireConfirmation) throw new Error(`Rollout paused: ${detail}`);
              notReady.push(detail);
            }
          }

          // 4. Connect master to slave daemon via Netron TCP
          await confirmStep(`joining ${node.host} to the mesh`);
          phases.enter(`joining ${node.host} to the mesh`);
          if (!release?.placement) await connector.addSlave({
            host: node.host,
            port: node.port ?? 9700,
            label: node.label,
            stack: stackName,
            project: projectName,
          });
          completed.add(stackNodeKey(node.host, node.port));
        }

        // Not one node took the deployment. Nothing was installed, nothing was
        // started, and the applications on those machines — if any are still up
        // — are running whatever they were running before. Marking the stack
        // `running` and recording a `stack.start` after that is how a trail
        // acquires a deployment that did not happen.
        if (reached.length === 0 && nodes.length > 0) {
          throw new Error(
            `Refusing to call ${stackName} started: none of its ${nodes.length} node(s) could be provisioned — ` +
              `${skipped.join(', ')}. The per-node errors are above.`,
          );
        }

        await verifyPool();
        return { nodes: nodes.length, reached: reached.length, skipped, notReady };
        } finally {
          // A node whose deployment threw or was skipped: its platform is not
          // held past this deployment — the state it is in is the one to see.
          for (const [nodeKey, lock] of locks) {
            await lock.lift('failed').catch((err: unknown) =>
              this.logger.error({ node: nodeKey, err: (err as Error).message }, 'Could not lift maintenance — it expires by itself'),
            );
          }
        }
      },
      undefined, {
        seconds: stackConfig.settings?.deploymentLeaseWaitSeconds ?? (release ? 300 : 0),
        onWait: (node, holder, remaining) => {
          waited.add(node);
          this.deployer.emitProgress(node, '*', 'waiting', 0, `Waiting for ${holder} on this node · ${remaining}s remaining`);
        },
      },
    ).catch((error: unknown) => {
      for (const node of waited) this.deployer.emitProgress(node, '*', 'failed', 0, describeFailure(error));
      throw error;
    });
  }

  /**
   * Warn the platform on this node, then hold it at its gateway for the
   * deployment (`maintenance-lock.ts`). `null` when the stack opted out, or
   * when the node has no running gateway and Redis to hold with — a first
   * deployment, which nobody is using yet.
   */
  private async holdForDeployment(
    target: DeployTarget,
    projectName: string,
    stackName: string,
    stackConfig: IStackConfig,
    ecosystemConfig: IEcosystemConfig,
    release: LoadedRelease | null,
    phases: DeployPhases,
    guard: (command: string) => string,
  ): Promise<MaintenanceLock | null> {
    const settings = stackConfig.settings?.maintenance;
    if (settings?.disabled) {
      this.logger.warn({ stack: stackName }, 'Maintenance lock disabled for this stack — deploying under its users');
      return null;
    }
    const timing = {
      ...DEFAULT_MAINTENANCE_TIMING,
      ...(settings?.noticeSeconds !== undefined ? { noticeSeconds: settings.noticeSeconds } : {}),
      ...(settings?.etaSeconds !== undefined ? { etaSeconds: settings.etaSeconds } : {}),
    };
    // The database by the one rule the gateway on the node used for its own
    // REDIS_DB — from the same merged infrastructure the node was sent.
    const infra = mergeInfrastructure(ecosystemConfig, stackConfig) as
      | { redis?: { databases?: Record<string, number> } }
      | undefined;
    if (timing.noticeSeconds > 0) phases.enter(`warning the platform: maintenance in ${timing.noticeSeconds} s`);
    const run = this.deployer.leaseRunner(target);
    return MaintenanceLock.open(
      {
        run,
        // Confirm the exact deployment on the node while applying the Redis
        // mutation, even for the first claim after the warning interval.
        guardedWrite: command => run(guard(command)),
        prefix: stackConfig.settings?.containerPrefix ?? `${projectName}-${stackName}`,
        db: gatewayRedisDb(infra?.redis?.databases),
        release: release?.id ?? 'unreleased',
      },
      this.logger,
      timing,
    );
  }

  /**
   * Ask a node to bring up the infrastructure a stack declares.
   *
   * Over the mesh connection rather than over SSH: the node already runs a
   * reconciler that knows how to wait on a container's health, how to detect
   * a drifted spec, and how to clean up a phantom endpoint. Driving `docker`
   * over SSH from here would be a second implementation of all of it, on the
   * side of the wire with the least information.
   *
   * The connection is opened for this and kept — it is the same one the mesh
   * uses afterwards, so the node is joined by the time its applications
   * start rather than at the next heartbeat.
   */
/**
   * Deliver each service's static content to the node, and report where.
   *
   * Only services that declare a `staticDir`, which today is the gateway
   * serving the portal. A stack that declares none sends nothing and this
   * costs nothing.
   *
   * A failure is reported and not thrown: a node whose databases came up and
   * whose frontend did not is a node worth looking at, and stopping the whole
   * provisioning over a frontend leaves less working, not more.
   */
  /**
   * What each deployed app should connect to, once it is on the node.
   *
   * The same `resolveStack` + `resolvedConfigToEnv` pair a local stack uses,
   * fed the infrastructure the node actually provisioned — so there is one
   * implementation of "what is DATABASE_URL" rather than a second one written
   * for nodes, which would drift from the first the first time either
   * changed.
   *
   * `type: 'local'` is not a pretence: the apps run as host processes on the
   * node, beside containers whose ports are published on that node's
   * loopback. Local is what they are from where they stand.
   */
  private async resolveNodeAppEnv(
    ecosystemConfig: IEcosystemConfig,
    projectName: string,
    stackConfig: IStackConfig,
    appEntries: readonly IEcosystemAppEntry[],
    infrastructure: import('../infrastructure/types.js').InfrastructureConfig | undefined,
    admitted?: Map<string, IAppDefinition>,
  ): Promise<Record<string, Record<string, string>>> {
    if (!infrastructure) return {};
    try {
      // The app DEFINITIONS, not an empty map. `resolveStack` reads each
      // app's `omnitron.infrastructure` to learn which database it wants,
      // which redis index, which bucket — and without them it produces an
      // app config with no `database` at all, so `resolvedConfigToEnv` emits
      // `APP_NAME`, `STACK_NAME` and `JWT_SECRET` and no `DATABASE_URL`.
      //
      // Measured: the node's config carried five environment variables per
      // app and not the one the apps were failing for. An empty map is not a
      // map of nothing declared; it is a map nobody filled.
      const definitions = admitted ?? await this.loadAppDefinitions(projectName, stackConfig, ecosystemConfig);

      // The stack's answers about services it does not provision.
      //
      // `serviceOverrides` is where a stack says that bitcoin and monero are
      // not containers here — they are daemons already running on the node,
      // on mainnet, at an address only this stack knows. It was left out of
      // the config this resolver was given, so a deployed app was configured
      // with the defaults its own declaration carries. Measured on the test
      // node, whose chains run at 192.168.200.8 with mainnet credentials:
      //
      //     BITCOIN_RPC_URL  http://localhost:18443   (regtest)
      //     MONERO_DAEMON_URL  http://localhost:38081 (stagenet)
      //     MONERO_RPC_PASS  omni_stagenet_dev_password
      //
      // — three facts about a laptop, written into the configuration of a
      // server, in the one subsystem where being wrong costs money.
      const serviceOverrides = await this.resolveOverrideSecrets(
        projectName,
        stackConfig.serviceOverrides,
      );

      const resolved = resolveStack(
        { ...ecosystemConfig, infrastructure },
        projectName,
        NODE_STACK,
        {
          // Bind to this node's loopback, but allocate Redis for the entire
          // stack, including applications placed only on other nodes.
          ...stackConfig,
          type: 'local',
          ...(serviceOverrides ? { serviceOverrides } : {}),
        },
        definitions,
      );

      // Send only this placement's bindings.
      const out: Record<string, Record<string, string>> = {};
      for (const entry of appEntries) {
        const appConfig = resolved.appConfigs.get(entry.name);
        if (!appConfig) continue;
        out[entry.name] = resolvedConfigToEnv(appConfig, entry.name, NODE_STACK);
      }
      return out;
    } catch (err) {
      // Not fatal, and loud: the apps would start with whatever their own
      // definitions carry, which is how they came to be started with
      // `postgres:postgres` in the first place.
      this.logger.error(
        { project: projectName, error: (err as Error).message },
        'Could not resolve application service bindings; deployment refused before application delivery',
      );
      throw new Error('Could not resolve application service bindings', { cause: err });
    }
  }

  /** Resolve the stack's declared service credentials before delivery to its node. */
  private async resolveOverrideSecrets(
    projectName: string,
    overrides: IStackConfig['serviceOverrides'],
  ): Promise<IStackConfig['serviceOverrides']> {
    if (!overrides || Object.keys(overrides).length === 0) return overrides;
    const { resolveSecretRefs } = await import('../project/config-resolver.js');
    const resolved = await resolveSecretRefs(
      overrides as unknown as Record<string, unknown>,
      async (key) => {
        if (!this.secrets) throw new Error(`The vault for project '${projectName}' is unavailable while resolving '${key}'.`);
        return this.secrets.get(key);
      },
    );
    return resolved as unknown as IStackConfig['serviceOverrides'];
  }

  /**
   * The credentials the NODE resolved, read back from the node.
   *
   * `getConnectionInfo` answers from the config `provisionStack` stored after
   * running `withGeneratedCredentials` against the node's vault, so it is the
   * only account of these secrets that is true on the machine the apps will
   * run on.
   *
   * `null` is an answer — the node runs no such service — and leaves it as
   * the stack declared it. A read that did not happen is not an answer. This
   * was «best-effort per service»: a failed read fell back to the declared
   * credentials, and for a secret the node generated those are wrong by
   * construction. Test node, 2026-09-22 21:17:51 UTC: the heartbeat dropped
   * the peer mid-read («manual disconnect»), the apps were configured with
   * the declared postgres password, 6 of 6 migrations failed on it, and the
   * node was left in a mixed state. So a dropped connection is reconnected
   * and asked once more — this is a read, it can be — and a read that still
   * fails stops the deployment HERE, before any application is configured
   * with a password that is not the node's.
   */
  private async readNodeCredentials(
    connector: SlaveConnector,
    node: import('../config/types.js').IStackNode,
    /** The services this stack declares — each must be answered for. */
    declared: readonly string[],
    scope: StackExecutionScope, managementIdentity?: string,
  ): Promise<Record<string, Record<string, unknown>>> {
    const pinned = managementIdentity ? connector.pinnedService(node.host, node.port ?? 9700, node.nodeId!, managementIdentity, 'OmnitronInfra') : undefined;
    const out: Record<string, Record<string, unknown>> = {};
    for (const service of declared) {
      let info: Record<string, unknown> | null;
      try {
        info = (pinned ? await pinned('getConnectionInfo', { service, ...scope }) : await connector.invokeOnSlave(
          node.host,
          node.port ?? 9700,
          'OmnitronInfra',
          'getConnectionInfo',
          [{ service, ...scope }],
          { retryOnDisconnect: true },
        )) as Record<string, unknown> | null;
      } catch (err) {
        throw new Error(
          `Could not read ${service}'s credentials from ${node.host}: ${(err as Error).message}. ` +
            'A secret the node generated is known only there, and the one this stack declares would be wrong — ' +
            'stopping before any application is configured with it.',
          { cause: err },
        );
      }
      if (info) out[service] = info;
    }
    // Nothing is an answer only for a service the stack does not run. For one
    // it does, it means the node's daemon holds no infrastructure for it — it
    // restarted since it last provisioned, and the step that would have
    // provisioned it did not reach it. The declared password in its place is
    // wrong by construction: on sample/test (2026-09-25) a deployment right
    // after a `fleet upgrade` found the node 66 s into a 60 s mesh wait,
    // «deployed anyway», configured six apps with `postgres`, and was stopped
    // only because each app's migrations had to log in first.
    const missing = declared.filter((service) => !out[service]);
    if (missing.length > 0) {
      throw new Error(
        `${node.host} answered nothing for ${missing.join(', ')}, which this stack runs there: its daemon holds no ` +
          'infrastructure for them — it restarted since it last provisioned, and this deployment did not reach it to ' +
          'provision them again (see the infrastructure step above). Their generated credentials are known only there, ' +
          'so no application is configured with the declared ones. Run the deployment again once the node is in the mesh.',
      );
    }
    return out;
  }

  private async shipStackStatics(
    infrastructure: import('../infrastructure/types.js').InfrastructureConfig,
    projectRoot: string,
    node: import('../config/types.js').IStackNode,
    /**
     * A release's bundle, built in its clean clone with this stack's
     * `staticEnv`. Shipped as it is: rebuilding it from this disk would put
     * the developer's tree back into a release.
     */
    releasedStatics?: string,
    /**
     * Whose stack this is. Given, the delivery also points
     * `current-<project>-<stack>` at what it unpacked, and the roots come back
     * beside the build directories so the gateway can mount the ROOT instead
     * of the build — which is what stops it being recreated, and with it the
     * second of 000 a deployment costs.
     */
    owner?: { project: string; stack: string } | undefined,
    leasedTarget?: DeployTarget,
  ): Promise<{ dirs: Record<string, string>; roots: Record<string, string> }> {
    // Both spellings, like the config reader beside it: a stack may declare
    // the gateway as a preset service or through the legacy top-level block,
    // and reading only one is how `serviceOverrides` was honoured for half
    // the services in this codebase once already.
    const legacy = (infrastructure as { gateway?: { staticDir?: string; staticEnv?: Record<string, string> } })
      .gateway;
    const preset = (
      infrastructure as {
        services?: Record<string, { config?: { staticDir?: string; staticEnv?: Record<string, string> } }>;
      }
    ).services?.['gateway'];
    const staticDir = preset?.config?.staticDir ?? legacy?.staticDir;
    if (!staticDir) return { dirs: {}, roots: {} };

    // How to build it, when it turns out to be stale. See `staticEnv`.
    const staticEnv =
      (preset?.config as { staticEnv?: Record<string, string> } | undefined)?.staticEnv ??
      (legacy as { staticEnv?: Record<string, string> } | undefined)?.staticEnv ??
      {};

    const abs =
      releasedStatics ??
      (staticDir.startsWith('/')
        ? staticDir
        : `${projectRoot.replace(/\/$/, '')}/${staticDir.replace(/^\.\//, '')}`);

    try {
      // Build it if it is behind, for the same reason a vendored package is
      // built if its `dist` is behind: "deploy" has to mean "deploy what is
      // in the tree". Measured on the test stack before this existed — the
      // `index.html` the gateway was serving had been built ten days and 879
      // source files earlier, so the test portal was not a test of anything
      // in the working tree, and nothing said so because nothing looked.
      //
      // Best-effort: a frontend that will not build is still worth shipping
      // as it stands, beside an error that says which it is. Refusing would
      // block a deployment whose BACKENDS are what changed.
      const stale = releasedStatics ? null : staleBuild(`${path.dirname(abs)}/src`, abs);
      if (stale) {
        this.logger.info({ dir: abs, stale }, 'The built frontend is behind its sources — rebuilding');
        try {
          const { resolvePnpm } = await import('../shared/pnpm.js');
          const { execFile } = await import('node:child_process');
          const { promisify } = await import('node:util');
          await promisify(execFile)(resolvePnpm(), ['run', 'build'], {
            cwd: path.dirname(abs),
            timeout: 900_000,
            maxBuffer: 16 * 1024 * 1024,
            env: { ...process.env, ...staticEnv },
          });
        } catch (err) {
          this.logger.error(
            {
              dir: abs,
              error: (err as Error).message.slice(0, 800),
              staticEnv: Object.keys(staticEnv),
            },
            'Could not rebuild the frontend — shipping the build that is there. ' +
              'A build that refuses to guess needs `staticEnv` on the gateway service.',
          );
        }
      }

      // The same target the deployer uses for artifacts — with the node's SSH
      // user and credential. Passing a bare `{ host }` is how the first
      // attempt failed: `Failed to connect to 203.0.113.185`, an error about
      // credentials that were sitting in the registry all along.
      const target = leasedTarget ?? await this.targetForStackNode(node);
      // Shared by every stack on the NODE — the literal names no project and
      // no stack — which is why the link inside it is per stack.
      const gatewayRoot = GATEWAY_STATIC_ROOT;
      const link = owner ? gatewayStaticLinkName(owner.project, owner.stack) : undefined;
      const deliver = () => this.deployer.uploadStaticBundle(target, abs, gatewayRoot, link);
      // Once more before giving up: `uploadStaticBundle` starts from nothing
      // each time — it removes what a failed attempt left — so a second try
      // is a clean one, and a transfer that broke once on a loaded link
      // usually does not break twice.
      const { remoteDir, bytes } = await deliver().catch((first: Error) => {
        this.logger.warn(
          { node: node.host, service: 'gateway', dir: abs, error: first.message.slice(0, 400) },
          'The frontend did not reach the node whole — sending it once more',
        );
        return deliver();
      });
      this.logger.info(
        { node: node.host, service: 'gateway', from: abs, remoteDir, bytes },
        bytes === 0 ? 'The node already has this build' : 'Frontend delivered to the node',
      );
      // The root travels only when the link was made: a node that gets a root
      // mounts it and serves through the link, and one that does not behaves
      // exactly as it did before. An ADDITIVE field for the same reason — the
      // master's omni may legitimately be newer than the node's, so a changed
      // value type would break both mixing directions while a field an old
      // node ignores breaks neither.
      return { dirs: { gateway: remoteDir }, roots: link ? { gateway: gatewayRoot } : {} };
    } catch (err) {
      // Fatal, and before anything on the node changes. This returned `{}`,
      // and the node was then provisioned with no static root: the gateway,
      // recreated without its `/var/www/portal`, fell back to proxying `/` to
      // a Vite that is not there, and answered 504 after 60 s to every page
      // — while the deployment reported «6/6 apps online» and exited 0.
      // Measured on test, 2026-09-22 20:12–20:20 UTC. Refusing here leaves
      // the gateway serving the frontend it had.
      this.logger.error(
        { node: node.host, service: 'gateway', dir: abs, error: (err as Error).message },
        'Could not deliver the frontend — refusing to provision a gateway that would serve nothing at /',
      );
      throw new FrontendNotDeliveredError(node.host, (err as Error).message);
    }
  }

  /**
   * Where the stack's static build lives, absolute, or undefined.
   *
   * Both spellings, and the same resolution `shipStackStatics` performs —
   * named once because two questions ask it: what to ship, and whether the
   * trees it is built from are the commits they claim.
   */
  private staticDirOf(
    infrastructure: import('../infrastructure/types.js').InfrastructureConfig | undefined,
    projectRoot: string,
  ): string | undefined {
    if (!infrastructure) return undefined;
    const legacy = (infrastructure as { gateway?: { staticDir?: string } }).gateway;
    const preset = (infrastructure as { services?: Record<string, { config?: { staticDir?: string } }> })
      .services?.['gateway'];
    const staticDir = preset?.config?.staticDir ?? legacy?.staticDir;
    if (!staticDir) return undefined;
    return staticDir.startsWith('/')
      ? staticDir
      : `${projectRoot.replace(/\/$/, '')}/${staticDir.replace(/^\.\//, '')}`;
  }

  private async gatewayFilesFor(source: Awaited<ReturnType<ProjectService['preparedRemoteRelease']>>) {
    const { opened } = source;
    const files = await this.readStackConfigFiles(mergeInfrastructure(opened.config, opened.stackConfig) ?? {},
      opened.sourceRoot, undefined, undefined, true);
    if (!files['gateway']?.length) throw Error('Expected a shipped gateway directory');
    await opened.verifyTree();
    return files['gateway'];
  }

  /** Read only services with a shipped directory, such as gateway nginx configuration or import scripts. */
  private async readStackConfigFiles(
    infrastructure: import('../infrastructure/types.js').InfrastructureConfig,
    projectRoot: string,
    /** Filled with each service whose directory was sent → that directory's absolute path here. */
    shippedDirs?: Map<string, string>,
    /** The services the stack's apps require — each may name a directory of its own, as the stack's may. */
    services?: Record<string, import('../infrastructure/types.js').IServiceRequirement>,
    strict = false,
  ): Promise<import('../infrastructure/config-payload.js').ConfigPayload> {
    const { readConfigDirectory } = await import('../infrastructure/config-payload.js');
    const { shippedDirsOf } = await import('../infrastructure/shipped-config.js');
    const fsp = await import('node:fs/promises');
    const payload: import('../infrastructure/config-payload.js').ConfigPayload = {};

    // The stack's own services first — an app's requirement of the same name
    // is the same service, and one directory is shipped for it.
    const candidates = shippedDirsOf(infrastructure, services);

    for (const { service: name, dir: configDir, modes } of candidates) {
      const abs = configDir.startsWith('/')
        ? configDir
        : `${projectRoot.replace(/\/$/, '')}/${configDir.replace(/^\.\//, '')}`;
      try {
        const { files, skipped } = await readConfigDirectory(abs, {
          readdir: (d) => fsp.readdir(d, { withFileTypes: true }),
          readFile: (f) => fsp.readFile(f, 'utf-8'),
          stat: (f) => fsp.stat(f),
        }, modes);
        if (files.length > 0) {
          payload[name] = files;
          shippedDirs?.set(name, abs);
        }
        if (skipped.length > 0) {
          if (strict) throw Error('Complete service configuration is required for preservation');
          // Said out loud: a file left behind changes what the service does,
          // and silence here would make the node's behaviour unexplainable
          // from the master.
          this.logger.warn({ service: name, dir: abs, skipped }, 'Some files were not sent to the node');
        }
      } catch (err) {
        if (strict || modes) throw Error(`Service configuration for ${name} could not be verified: ${(err as Error).message}`, { cause: err });
        // Not fatal. A stack whose gateway config is missing still gets its
        // databases, and the gateway fails visibly rather than the whole
        // provisioning stopping before anything was done.
        this.logger.error(
          { service: name, dir: abs, error: (err as Error).message },
          'Could not read this service\'s config directory — the node will run it unconfigured',
        );
      }
    }

    return payload;
  }

  private async reviewNodeInfrastructure(
    node: import('../config/types.js').IStackNode, infrastructure: InfrastructureConfig,
    services: Record<string, IServiceRequirement>,
    owner: { project: string; stack: string; overrides?: Record<string, import('../infrastructure/types.js').IServiceOverride> | undefined },
    projectRoot: string, releasedStatics?: string, managementIdentity?: string, previewGatewayTree?: string,
    previewGatewayLua?: import('../infrastructure/config-payload.js').ConfigFile[],
  ): Promise<import('../shared/dto/project.js').ExistingInfrastructureReview> {
    const result = await this.provisionNodeInfrastructure(this.getSlaveConnector(), node, infrastructure, services, owner, projectRoot, releasedStatics,
      { mode: 'review', ...(managementIdentity && { managementIdentity }), ...(previewGatewayTree && { previewGatewayTree }),
        ...(previewGatewayLua && { previewGatewayLua }) });
    if (!result.preservation || result.preservation.protocol !== 1 || result.preservation.mode !== 'preserve')
      throw Error('Recipient does not confirm infrastructure preservation capability; update or inspect the node before recovery');
    return result.preservation;
  }

  private async provisionNodeInfrastructure(
    connector: SlaveConnector,
    node: import('../config/types.js').IStackNode,
    infrastructure: import('../infrastructure/types.js').InfrastructureConfig,
    services?: Record<string, import('../infrastructure/types.js').IServiceRequirement> | undefined,
    owner?: {
      project: string;
      stack: string;
      overrides?: Record<string, import('../infrastructure/types.js').IServiceOverride> | undefined;
    } | undefined,
    /**
     * This project's root on the MASTER, for reading the config files a
     * service needs on the node.
     *
     * The gateway is configured by files — an nginx template, an entrypoint,
     * Lua modules — and `resolveGateway` mounts them from this path. A node
     * has no copy of the project, so on a node those mounts do not exist and
     * the container comes up as bare openresty: measured on the test server,
     * an empty `Mounts` array, a null entrypoint, zero UPSTREAM variables,
     * and an onion serving `Welcome to OpenResty!` over Tor.
     */
    projectRoot?: string | undefined,
    /** A release's static bundle, shipped as it was built — see `shipStackStatics`. */
    releasedStatics?: string | undefined,
    authority?: { mode: 'review' | 'preserve' | 'reconcile'; review?: string | undefined; managementIdentity?: string; leasedTarget?: DeployTarget; previewGatewayTree?: string;
      previewGatewayLua?: import('../infrastructure/config-payload.js').ConfigFile[];
      placement?: PlacementProvisionIntent; progress?: (message: string) => void; confirmLease?: () => Promise<void> },
  ): Promise<{ ready: boolean; detail: string; preservation?: import('../shared/dto/project.js').ExistingInfrastructureReview }> {
    const host = node.host;
    const port = node.port ?? 9700;

    const pinned = authority?.managementIdentity
      ? connector.pinnedService(host, port, node.nodeId!, authority.managementIdentity, 'OmnitronInfra') : undefined;
    if (!pinned) {
      await connector.addSlave({ host, port, label: node.label });
      if (!(await connector.waitUntilConnected(host, port, 60_000))) {
        this.logger.error({ node: `${host}:${port}` }, 'Node did not join the mesh before infrastructure review or provisioning');
        return { ready: false, detail: 'the node did not join the mesh within a minute' };
      }
    }

    try {
      const shippedDirs = new Map<string, string>();
      const preserving = authority?.mode === 'review' || authority?.mode === 'preserve';
      const configFiles = projectRoot ? await this.readStackConfigFiles(infrastructure, projectRoot, shippedDirs, services, preserving || !!pinned) : {};
      // A service's bind mounts inside its shipped directory name the node's
      // copy, not this machine's path — the stack's own services and the ones
      // its apps require alike. See `shipped-config.ts`.
      const { pointMountsAtShippedConfig } = await import('../infrastructure/shipped-config.js');
      const configForNode =
        projectRoot && infrastructure.services
          ? { ...infrastructure, services: pointMountsAtShippedConfig(infrastructure.services, shippedDirs, projectRoot) }
          : infrastructure;
      const servicesForNode = projectRoot && services ? pointMountsAtShippedConfig(services, shippedDirs, projectRoot) : services;

      // The frontend the gateway serves, if this stack declares one. It goes
      // by SSH rather than inside the call: 32 MB is the wrong size for an
      // RPC argument, which is held whole on both sides and blocks the call
      // it rides on. Config files are 65 KB and ride along; a build does not.
      const shipped = projectRoot && !preserving
        ? await this.shipStackStatics(infrastructure, projectRoot, node, releasedStatics, owner, authority?.leasedTarget)
        : { dirs: {}, roots: {} };
      const staticRoots = shipped.dirs;
      const staticLinkRoots = shipped.roots;
      const staticDigests: Record<string, string> = {};
      if (preserving && projectRoot && this.staticDirOf(infrastructure, projectRoot)) {
        const { releaseTreeDigest } = await import('../release/runtime-provenance.js');
        staticDigests['gateway'] = await releaseTreeDigest(releasedStatics ?? this.staticDirOf(infrastructure, projectRoot)!, true);
      }

      // Retry once if the connection turns out to be gone: the deployer just
      // restarted this node's daemon, so the mesh connection the master holds
      // was established to the process that exited. `provisionStack` is a
      // reconciler, so applying it twice is applying it once.
      const request = { config: configForNode, services: servicesForNode, ...(owner ?? {}), configFiles, staticRoots, staticLinkRoots,
        ...(authority?.mode === 'review' && authority.previewGatewayTree && { previewGatewayTree: authority.previewGatewayTree }),
        ...(authority?.mode === 'review' && authority.previewGatewayLua && { previewGatewayLua: authority.previewGatewayLua }),
        ...(authority?.placement && { placement: authority.placement }),
        ...(preserving ? { infrastructure: 'preserve', staticDigests, ...(authority?.review && { review: authority.review }) }
          : authority?.mode === 'reconcile' ? { infrastructure: 'reconcile' } : {}) };
      const provision = async (confirm = false) => (pinned ? await pinned(authority?.mode === 'review' ? 'reviewStack' : 'provisionStack',
        confirm ? { ...request, confirmHostServices: true } : request) :
        await connector.invokeOnSlave(host, port, 'OmnitronInfra', authority?.mode === 'review' ? 'reviewStack' : 'provisionStack',
          [request], { retryOnDisconnect: true })) as (Partial<Awaited<ReturnType<IOmnitronInfraService['provisionStack']>>>
        & Partial<import('../shared/dto/project.js').ExistingInfrastructureReview>) | undefined;

      let report = await provision();
      if (!preserving && pinned && owner && report?.ready === false) {
        const containersReady = await waitForProvisionedContainers(report, owner,
          async () => await pinned('listContainers', owner) as import('../infrastructure/types.js').ContainerState[], authority?.progress);
        const units = report.pendingHostUnits;
        if (containersReady || (units?.length && report.failed?.length === 0 && report.missing?.length === 0)) {
          if (units) {
            await waitForHostStartup(units, async data =>
              await pinned('observeHostStartup', data) as HostStartupObservation[], authority?.progress);
          }
          await authority?.confirmLease?.();
          authority?.progress?.('Native checks passed. Confirming placement, host services and setup.');
          report = await provision(true);
        }
      }
      if (report?.ready && report.pendingHostUnits?.length) throw Error('Recipient still has pending systemd jobs');
      const preservation = authority?.mode === 'review' ? report as import('../shared/dto/project.js').ExistingInfrastructureReview : report?.preservation;
      if (preserving) {
        if (preservation?.protocol !== 1 || preservation.mode !== 'preserve' || !Array.isArray(preservation.checks) || !Array.isArray(preservation.containers))
          throw Error('Recipient does not implement the preservation protocol');
        if (authority?.mode === 'preserve' && (!preservation.digest || preservation.digest !== authority.review))
          throw Error('Recipient did not confirm the reviewed infrastructure identity');
        return { ready: preservation.digest !== null, detail: 'Native infrastructure preservation checked', preservation };
      }

      this.logger.info(
        {
          node: `${host}:${port}`,
          ready: report?.ready ?? false,
          running: report?.running?.length ?? 0,
          missing: report?.missing ?? [],
          failed: report?.failed ?? [],
        },
        report?.detail ?? 'Node infrastructure provisioned',
      );
      // The node's own words travel with the verdict: «not ready» without
      // them is a sentence nobody downstream can act on.
      return { ready: report?.ready === true, detail: report?.detail ?? 'the node did not say' };
    } catch (err) {
      // Not «infrastructure incomplete, deploying anyway»: the node was not
      // touched, and going on would put new backends behind the old frontend.
      if (err instanceof FrontendNotDeliveredError) throw err;
      if (authority?.mode === 'review' || authority?.mode === 'preserve')
        return { ready: false, detail: 'Recipient preservation capability or complete native identity could not be verified; no provisioning fallback is permitted' };
      this.logger.error(
        { node: `${host}:${port}`, error: (err as Error).message },
        'Could not bring up this node\'s infrastructure',
      );
      return { ready: false, detail: `could not ask the node: ${(err as Error).message}` };
    }
  }

  // ===========================================================================
  // Private — Utilities
  // ===========================================================================

  /**
   * Execute the explicit normalized migration owners in their declared order. Migrations are executed after databases are
   * created but before apps are started, so apps always see a current schema.
   *
   * Config bindings use declared cwd and verified release members. Legacy true
   * retains the conventional script. Both receive the owner's resolved environment.
   * Normalized presets are the authority for opt-in, including legacy sugar.
   */
  async reviewStackMigrations(scope: StackExecutionScope & Pick<StackMigrationRequest, 'app' | 'release' | 'ledgers'>): Promise<StackMigrationReview> {
    return this.migrations.review(scope, () => this.prepareStackMigrations(scope));
  }

  /** SDK writers share their filesystem lock with migrations. This owner-side
   * admission also preserves uncertainty after a backend restart. */
  assertSdkMutable(): void { this.migrations.assertIdle(); }

  getStackMigration(scope: StackExecutionScope & { operationId: string }) {
    return this.migrations.read(scope, scope.operationId);
  }

  @RecoveryMutation()
  async migrateStack(request: StackMigrationRequest) {
    const prior = this.migrations.readRequest(request);
    if (prior) return this.migrations.complete(prior);
    await this.requireNoColdBatch();
    const receipt = await this.migrations.execute(request, () => this.prepareStackMigrations(request), (target, stdout) => {
      for (const line of migrationOutput(stdout)) this.logger.info({ database: target.database, line: redactDiagnosticText(line) }, 'Migration said');
    }, async () => {
      // Earlier admitted infrastructure operations may still be awaiting Docker.
      // Reserve first, drain those effects, then capture the exact review again.
      await this.drainHostedProvisioning(request);
      const hosted = this.hostedInfrastructure();
      if (hosted?.representsStack(request)) await hosted.holdForPreservation();
      await this.infraManager.getInstance(request.project, request.stack)?.holdForPreservation();
    });
    await this.audit?.record({ action: 'stack.migrate', resourceType: 'stack', resourceId: `${request.project}/${request.stack}`,
      details: { operationId: receipt.id, state: receipt.state, review: receipt.inputDigest, ...(receipt.code && { code: receipt.code }) } });
    return receipt;
  }

  /** Reads admitted declarations and owner bindings; never imports a bootstrap,
   * provisions infrastructure, selects a release or connects to a database. */
  private async prepareStackMigrations(scope: StackExecutionScope & Pick<StackMigrationRequest, 'app' | 'release' | 'ledgers'>): Promise<PreparedStackMigrations> {
    if (scope.release === undefined && scope.ledgers !== undefined)
      throw Error('Migration ledgers require an explicit candidate release');
    if (scope.app !== undefined && (typeof scope.app !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(scope.app)))
      throw Error('Select one declared migration application');
    const scopeKey = stackExecutionKey(scope);
    // These writers already retain RecoveryMutation admission across awaits.
    // Their entry guards reject a new write during a migration; this check
    // rejects migration admission while an earlier write is still settling.
    const writers = new Set(['importProjectConfiguration', 'detachProjectConfiguration', 'addProject', 'createProject',
      'updateProject', 'removeProject', 'createStack', 'deleteStack', 'rereadProject',
      'refreshInfrastructureOwnership', 'applyTopologyPlan', 'refreshTopologyMetadata']);
    if (recoveryState.pendingOperations().some(operation => writers.has(operation.reason)))
      throw Error('Project configuration is changing; inspect migrations after it settles');
    if (this.ownershipFrozen || this.resumingInstalled || this.startsInFlight.has(scopeKey) || this.stopsInFlight.has(scopeKey) ||
        this.rereading?.has(scope.project) || this.reconcilingStacks)
      throw Error('Project lifecycle ownership is changing; inspect migrations after it settles');
    if (this.clusterStop) throw Error('Stack migrations require the elected infrastructure controller');
    this.nodeStackStop.assertMutable(scope);
    const registration = this.registry.get(scope.project), config = this.getLoadedConfig(scope.project);
    if (!registration || !config) throw Error('Migrations require a registered, loaded project');
    const stack = this.resolveStack(config, scope.project, scope.stack);
    if (!stack || stack.type !== 'local' || stack.managedOrigin || !ownsStackInfrastructure(stack))
      throw Error('Migrations require an independently owned local infrastructure stack');
    const configuration = migrationReviewDigest({ registration, config, stack });
    const selection = this.localSelection(scope.project, scope.stack).read();
    const owner = await this.orchestrator.getExecutionOwnerRuntime?.();
    assertResidentApplicationRuntime(owner);
    assertExecutionCapabilities(this.orchestrator.getExecutionCapabilities?.(), { applicationRuntimeResolution: 2 }, 'Stack migrations');
    const execution = await this.orchestrator.inspectStackExecution(scope);
    // The selected installation still owns the running mounts. The candidate
    // can supply code only after independent admission against the registration.
    let transition: { current: LoadedRelease; next: LoadedRelease; review: NonNullable<StackMigrationReview['release']> } | undefined;
    if (scope.release !== undefined) {
      const ledgers = validateReleaseLedgers(scope.ledgers);
      await assertMigrationRuntime(owner.target);
      const { assertReleaseId, loadRelease } = await import('../release/load.js');
      assertReleaseId(scope.release);
      if (!selection.release || selection.release.id === scope.release)
        throw Error('A candidate migration requires a distinct selected local release');
      const current = await loadRelease(selection.release.id, await this.releaseStore());
      if (current.id !== selection.release.id || current.manifestSha256 !== selection.release.manifestSha256)
        throw Error('Selected release manifest changed on disk');
      const next = await this.admitRelease(scope.project, scope.stack, stack, config, scope.release, 'check');
      if (next.id !== scope.release || next.manifest.id !== scope.release || !/^[a-f0-9]{64}$/.test(next.manifestSha256))
        throw Error('Unexpected candidate migration release');
      transition = { current, next, review: { id: next.id, manifestSha256: next.manifestSha256, commit: next.manifest.project.commit, programs: [], ledgers, gatewayTransition: null,
        selected: { id: current.id, manifestSha256: current.manifestSha256, revision: selection.revision } } };
    }
    const { entries, installation } = await this.inspectLaunch(scope.project, scope.stack, stack,
      transition ? incumbentMigrationConfig(config, transition.current) : config);
    const definitions = this.preservationDefinitions(scope.project, scope.stack, entries);
    const environment = await this.stackEnvFor(scope.project, scope.stack, stack, entries.map(entry => entry.name));
    // Reconstruct the selected installation's mounts even after a cold owner restart.
    // A retained definition cannot authorize an unbound artifact volume either.
    const effective = mergeInferredInfrastructure(buildInfraFromRequirements(requirementsFromDefinitions(definitions)),
      installation?.infrastructure ?? mergeInfrastructure(config, stack));
    const requests = requestedMigrations(normalizeInfraConfig(effective, createDefaultRegistry()));
    const selected = requests.filter(request => !scope.app || request.app === scope.app);
    if (!selected.length) throw Error('No selected application declares migration ownership');
    const bindings = await this.infraManager.inspectPreservedBindings(scope.project, scope.stack, stack, effective ?? {}, definitions, registration.path);
    const candidate = transition ? await this.installedRelease(scope.project, scope.stack, stack, config,
      transition.next, false, undefined, undefined, owner) : undefined;
    const programs = candidate?.entries ?? entries;
    const programDefinitions = candidate ? this.preservationDefinitions(scope.project, scope.stack, programs) : definitions;
    let volume;
    if (candidate && transition) {
      if (!installation || !isDeepStrictEqual(entries.map(e => e.name), programs.map(e => e.name)))
        throw Error('A candidate migration cannot change the selected application set');
      const proposed = mergeInferredInfrastructure(buildInfraFromRequirements(requirementsFromDefinitions(programDefinitions)),
        candidate.infrastructure ?? mergeInfrastructure(config, stack));
      const nextDefinition = await this.infraManager.planStackDefinition(scope.project, scope.stack, stack, proposed ?? {}, programDefinitions, registration.path);
      if (!sameInfrastructureDefinition(bindings.definition, nextDefinition)) {
        volume = reviewArtifactVolumeTransition(bindings.definition, nextDefinition,
          installation.preparedArtifactVolumes, candidate.preparedArtifactVolumes);
        transition.review.gatewayTransition = migrationGatewayTransition(volume, bindings.review.containers);
      } else if (!isDeepStrictEqual(installation.preparedArtifactVolumes, candidate.preparedArtifactVolumes)) {
        throw Error('The declared artifact volumes do not match retained infrastructure');
      }
    }
    const resolve = this.stackEntryBuilder(scope.project, scope.stack, stack, config, programDefinitions, environment, bindings);
    const plan = await planLocalMigrations(selected, programs, registration.path, resolve, async (names, files) =>
      transition ? (await this.installedRelease(scope.project, scope.stack, stack, config, transition.next, false, names, files, owner)).entries
        : (await this.inspectLaunch(scope.project, scope.stack, stack, config, names, files)).entries);
    if (transition) {
      const { ledgers } = transition.review;
      if (ledgers.length !== plan.length || plan.some(({ target }, index) => {
        const ledger = ledgers[index];
        return !ledger || ledger.app !== target.app || ledger.service !== target.service ||
          ledger.database !== target.database || ledger.program !== target.release;
      })) throw Error('Release migration ledgers must match every selected database in declaration order');
      transition.review.programs = await verifyReleaseMigrationPrograms(transition.current, transition.next, plan);
    }
    const sdk = await inspectMigrationSdk(findWorkspaceRoot(registration.path) ?? registration.path);
    if (plan.some(({ target }) => !target.sealed && target.cwd !== sdk.root && !target.cwd.startsWith(sdk.root + path.sep)))
      throw Error('Source migration belongs to another consumer workspace; register its owning configuration');
    const dependencies = await inspectMigrationDependencies(plan, sdk);
    const endpoints: string[] = [];
    for (const { target, database } of plan) {
      // The final owner environment may deliberately override the native
      // service address. Always claim the actual SQL destination as well.
      endpoints.push(JSON.stringify([`${database.host}:${database.port}`, database.database]));
      const container = bindings.definition.containers.find(value => value.labels['omnitron.service'] === target.service)?.name;
      if (container) {
        const actual = bindings.review.containers.find(value => value.name === container);
        if (!actual || !/^[a-f0-9]{64}$/.test(actual.id)) throw Error('The owned migration database container is not currently verified');
        endpoints.push(JSON.stringify([actual.id, database.database]));
      }
    }
    const stop = this.daemonStateStore.kvGetSync<StackStopProgress>(`stack:${scopeKey}:last-stop`, { strict: true });
    const declaredNames = new Set(entries.map(entry => ProjectService.handleKey(scope.project, scope.stack, entry.name)));
    // A native owner restart retains the durable stopped intent, but no process
    // handles. Absence is safe only with that intent and a completed stop;
    // every handle actually retained by the current owner must still be stopped.
    const stopped = !!stop?.id && stop.phase === 'stopped' && stop.keepInfrastructure === true && stop.intentCommitted === true && !stop.supersededAt &&
      execution.phase === 'stopped' && !(registration.enabledStacks ?? []).includes(scope.stack) &&
      execution.apps.every(({ name }) => {
        const app = this.orchestrator.getApp(name);
        return declaredNames.has(name) && app?.status === 'stopped' && !app.pid;
      });
    if (transition) {
      const retained = stopped && stop && retainedDatabaseBinding(scope, stop.id, execution.revision, registration, bindings.definition, bindings.review.containers);
      if (stopped && (!retained || retained.digest !== stop?.retainedDatabaseSha256))
        throw Error('Candidate migrations require the exact PostgreSQL binding retained at stop');
      for (const item of plan) {
        const db = nativeMigrationDatabase({ ...scope, app: item.target.app }, [item], bindings);
        if (!db || (retained && (db.id !== retained.id || !retained.names.includes(item.target.database) ||
            item.database.user !== retained.connection.user || item.database.password !== retained.connection.password)))
          throw Error('Candidate migration does not use the retained native PostgreSQL endpoint');
      }
    }
    const currentOwner = await this.orchestrator.getExecutionOwnerRuntime?.();
    assertSameApplicationRuntime(owner, currentOwner);
    if (!isDeepStrictEqual(execution, await this.orchestrator.inspectStackExecution(scope)) ||
        configuration !== migrationReviewDigest({ registration: this.registry.get(scope.project), config: this.getLoadedConfig(scope.project),
          stack: this.resolveStack(this.getLoadedConfig(scope.project)!, scope.project, scope.stack) }) ||
        !isDeepStrictEqual(selection, this.localSelection(scope.project, scope.stack).read()))
      throw Error('Stack ownership or declarations changed during migration review');
    const targets = plan.map(({ target, program }) => ({ app: target.app, service: target.service, database: target.database,
      mode: target.mode, program: target.sealed ? target.release : target.source, sourceSha256: program }));
    const digest = stopped ? migrationReviewDigest({ scope: { project: scope.project, stack: scope.stack, app: scope.app },
      ...(transition && { release: transition.review, volume }), configuration, selection, owner, execution, stop, plan, endpoints, sdk, dependencies, infrastructure: bindings.review.digest }) : null;
    const nativeDatabase = nativeMigrationDatabase(scope, plan, bindings);
    return { review: { protocol: 1, project: scope.project, stack: scope.stack, ...(scope.app && { app: scope.app }),
      ...(transition && { release: transition.review }),
      digest, stopped, ...(!stopped && { reason: 'Stop every application with --keep-infrastructure before applying migrations' }), targets },
    plan, endpoints: [...new Set(endpoints)], sdk, ...(nativeDatabase && { nativeDatabase }) };
  }

  private async runStackMigrations(
    projectName: string,
    stackName: string,
    services: Readonly<Record<string, IServiceRequirement>>,
    appEntries: IEcosystemAppEntry[],
    projectPath: string,
    resolveEntry: (entry: IEcosystemAppEntry) => IEcosystemAppEntry,
    verifyMigrations?: VerifyMigrationEntries,
  ): Promise<void> {
    const inspect = () => planLocalMigrations(requestedMigrations(services), appEntries, projectPath, resolveEntry, verifyMigrations);
    const plan = await inspect();
    try {
      await executeMigrationPlan(plan, { inspect, output: (target, stdout) => {
        for (const line of migrationOutput(stdout)) this.logger.info({ database: target.database, line: redactDiagnosticText(line) }, 'Migration said');
        this.logger.info({ database: target.database, attempts: 1 }, 'Migrations applied');
      }, failed: (target, diagnostic) => {
        this.logger.error({ database: target.database, stderr: diagnostic }, 'Migration failed — stack startup refused');
      } });
    } catch (error) {
      throw new Error(`Migration failed for ${projectName}/${stackName}: ${describeFailure(error)}`, { cause: error });
    }
  }

  /**
   * Resolve stacks from config + user stacks.
   * User-created stacks (from omnitron.stacks.json) are merged with config stacks.
   * Config stacks take precedence over user stacks with the same name.
   * No implicit fallbacks — stacks must be created explicitly.
   */
  private stackDeclarations(config: IEcosystemConfig, project?: string | ISeedProject) {
    if (!project || (typeof project === 'string' && this.retainedConfiguration?.value.projects.some(([name, loaded]) =>
      name === project && isDeepStrictEqual(loaded.config, config)))) return { stacks: config.stacks ?? {} };
    const name = typeof project === 'string' ? project : project.name;
    const directory = typeof project === 'string' ? path.dirname(this.getUserStacksPath(project)) : project.path;
    return { name, stacks: resolveProjectStacks(config, directory, name) };
  }

  private resolveStack(config: IEcosystemConfig, project: string, stack: string): IStackConfig | undefined {
    return this.resolveStacks(config, project, stack)[stack];
  }

  private resolveStacks(config: IEcosystemConfig, project?: string | ISeedProject, only?: string): Record<string, IStackConfig> {
    const { name, stacks: declarations } = this.stackDeclarations(config, project);
    // Narrow before opening any captures. A missing sibling must not prevent
    // a local start. The requested placement still needs its verified source.
    const stacks = only === undefined ? declarations
      : Object.hasOwn(declarations, only) ? { [only]: declarations[only]! } : {};
    if (!name) return stacks;
    for (const [stack, declaration] of Object.entries(stacks)) {
      const placement = this.placement(name, stack);
      if (!placement) continue;
      const selected = this.placementConfiguration(name, stack, placement);
      if (selected) stacks[stack] = selected.stacks![stack]!;
      else {
        const node = declaration.nodes?.[0], origin = placement.origin;
        if (declaration.type !== 'remote' || declaration.nodes?.length !== 1 || node?.host !== origin.host ||
            (node.port ?? 9700) !== origin.port || (node.nodeId && node.nodeId !== origin.nodeId))
          throw Error('Restored remote placement differs from its original registration');
        stacks[stack] = { ...declaration, nodes: [{ ...node, nodeId: origin.nodeId }] };
      }
    }
    return stacks;
  }

  /**
   * The environment a stack gives its apps, vault references resolved
   * (`project/stack-env.ts`). Throws — the start is refused — for a key the
   * vault does not hold, an `appEnv` for an app the stack does not run, or a
   * malformed entry. Values never leave this call except into the apps' env.
   */
  private async stackEnvFor(
    projectName: string,
    stackName: string,
    stackConfig: IStackConfig,
    apps: readonly string[],
  ): Promise<import('../project/stack-env.js').StackEnv> {
    const { resolveStackEnv } = await import('../project/stack-env.js');
    const secrets = this.secrets;
    return resolveStackEnv({
      settings: stackConfig.settings,
      apps,
      getSecret: secrets ? (key) => secrets.get(key) : undefined,
      where: `${projectName}/${stackName}`,
    });
  }

  /**
   * How each app of a local stack is started: the entry handed to the
   * orchestrator — named into its stack, its environment computed from the
   * stack's resolved configuration and then the project config's own.
   *
   * One builder for the start and for a re-read of the project
   * (`rereadProject`), so a running app is redefined exactly as it would be
   * started.
   */
  private stackEntryBuilder(
    projectName: string,
    stackName: string,
    stackConfig: IStackConfig,
    ecosystemConfig: IEcosystemConfig,
    appDefinitions: Map<string, IAppDefinition>,
    stackEnv: Readonly<Record<string, Readonly<Record<string, string>>>>,
    bindings?: Awaited<ReturnType<StackInfrastructureManager['inspectPreservedBindings']>>,
  ): (entry: IEcosystemAppEntry) => IEcosystemAppEntry {
    const project = this.registry.get(projectName);
    const portAllocation = bindings?.allocation ?? this.infraManager.getPortAllocation(projectName, stackName);
    const normalizedSvcs = bindings?.definition.normalizedServices ?? this.infraManager.getNormalizedServices(projectName, stackName);
    const resolvedStack = ownsStackInfrastructure(stackConfig) ? resolveStack(
      ecosystemConfig,
      projectName,
      stackName,
      stackConfig,
      appDefinitions,
      portAllocation ?? undefined,
      normalizedSvcs ?? undefined,
    ) : undefined;

    return (entry: IEcosystemAppEntry): IEcosystemAppEntry => {
      const appConfig = resolvedStack?.appConfigs.get(entry.name);
      const infraEnv = appConfig ? resolvedConfigToEnv(appConfig, entry.name, stackName) : {};
      if (Object.hasOwn(entry, 'internalServices')) throw Error('Internal service pins cannot be supplied by the project');
      const execution = { project: projectName, stack: stackName };
      const origin = stackConfig.managedOrigin ?? execution;
      let internalServices: IEcosystemAppEntry['internalServices'];
      const definition = appDefinitions.get(entry.name);
      const selection = stackConfig.managedOrigin ? stackConfig.managedServiceGroups : undefined;
      if (selection?.some(member => member.app === entry.name) && (!entry.releaseRoot || !entry.bootstrap))
        throw Error('An internal service group requires an installed bootstrap');
      if (entry.releaseRoot && entry.bootstrap && (definition?.omnitronConfig?.infrastructure || selection?.length)) {
        const hosted = this.hostedInfrastructure();
        const owner = this.infraManager.getInstance(origin.project, origin.stack) ??
          (hosted?.representsStack(origin) ? hosted : undefined);
        internalServices = internalServicePlan(origin, execution, entry.name, definition,
          bindings?.definition.containers ?? owner?.getDesiredContainers() ?? [], stackConfig.serviceOverrides, selection);
        if (internalServices) assertExecutionCapabilities(this.orchestrator.getExecutionCapabilities?.(),
          { internalServiceObservation: 1 }, 'Installed internal service observation');
      }
      return {
        ...entry,
        ...(internalServices && { internalServices }),
        name: ProjectService.handleKey(projectName, stackName, entry.name),
        ...(entry.bootstrap && project
          ? { bootstrap: resolveAppPath(project.path, entry, entry.bootstrap) }
          : {}),
        ...(project ? { cwd: resolveAppPath(project.path, entry) } : {}),
        env: {
          // Derived first, stated second. `infraEnv` is COMPUTED from the
          // stack's configuration; `entry.env` is WRITTEN — by a developer
          // in the project config, or, on a node, by the master that
          // provisioned the services and read their credentials back from
          // the machine they run on.
          //
          // The other order made the computed value win, and on a node the
          // computation has nothing to compute from: the generated config
          // carries no `infrastructure` block, so `resolveStackAddresses`
          // ends at its literal and overwrote a correct
          // `postgres://postgres:<43-char secret>@…` with
          // `postgres://postgres:postgres@…`. The apps then failed with
          // `password authentication failed for user "postgres" (28P01)`
          // against credentials that had been handed to them correctly and
          // thrown away one line later.
          //
          // It also meant an operator could not override a computed address
          // at all, which is not a thing a config system should refuse.
          // The stack's own (`settings.env`, then `settings.appEnv[app]`,
          // vault references resolved by `stackEnvFor`) still wins over both.
          ...infraEnv,
          ...entry.env,
          ...stackEnv[entry.name],
          OMNITRON_PROJECT: projectName,
          OMNITRON_STACK: stackName,
          OMNITRON_STACK_TYPE: 'local',
        },
      };
    };
  }

  /**
   * Every application in a stack, with what it declares it needs.
   *
   * Extracted because a remote stack needs exactly this and had no way to
   * get it: `startRemoteStack` built its own list of app ENTRIES and never
   * their definitions, so the `infrastructure` an application declares —
   * its chain daemon, its cache — was invisible on that path. The local
   * path had it all along, twenty lines up from where it was needed.
   */
  private async loadAppDefinitions(
    projectName: string,
    stackConfig: IStackConfig,
    ecosystemConfig: IEcosystemConfig,
    appEntries = this.resolveStackApps(stackConfig, ecosystemConfig),
    archived?: ReadonlyMap<string, DeclaredConfig>,
  ): Promise<Map<string, IAppDefinition>> {
    const appDefinitions = new Map<string, IAppDefinition>();
    const project = this.registry.get(projectName);

    for (const entry of appEntries) {
      if (entry.releaseFrom) throw Error('Application ' + entry.name + ' requires a prepared and selected release before its prerequisites can be read');
      if (entry.bootstrap && project) {
        try {
          const bootstrapAbsPath = resolveAppPath(project.path, entry, entry.bootstrap);
          const { definition: loaded, metadata } = await readBootstrapMetadata(bootstrapAbsPath, false, 30_000, entry.releaseRoot);
          this.bootstrapMetadata.save(metadata);
          // Preserve only declarative data across backend handoffs, never executable hooks.
          this.bootstrapTopology.set(bootstrapAbsPath, structuredClone({ ...(loaded.requires ? { requires: loaded.requires } : {}), ...(loaded.omnitronConfig ? { omnitronConfig: loaded.omnitronConfig } : {}) }));

          // The app's `config/default.json`, read now and put on a COPY of
          // the definition: the loaded one is the loader's cache entry, and
          // writing to it made the first read the only one until the daemon
          // restarted (`project/declared-config.ts`).
          const declared = archived ? archived.get(entry.name) : readDeclaredConfig(bootstrapAbsPath);
          if (!declared) throw Error('Missing admitted app declaration');
          if (declared.malformed) throw new Error(`Application configuration is invalid or unreadable: ${entry.name}`);
          const definition = withDeclaredConfig(loaded, declared);

          appDefinitions.set(entry.name, definition);
        } catch (err) {
          this.bootstrapMetadata.fail(resolveAppPath(project.path, entry, entry.bootstrap), err);
          this.logger.error({ app: entry.name, bootstrap: entry.bootstrap }, 'Stack prerequisites unavailable; refusing incomplete provisioning');
          throw new Error(`Could not read declarations for ${entry.name}: ${publicLaunchFailure(err)}. Refresh declarations before starting.`, { cause: err });
        }
      }
    }

    return appDefinitions;
  }

  /**
   * The infrastructure a stack's applications declare, merged and overridden.
   *
   * One entry per service name: two applications that both declare
   * `postgres` mean one Postgres, which is what `serviceOverrides` keys on
   * and what the container resolver has always assumed. A later declaration
   * that disagrees with an earlier one refuses the plan; application ordering
   * must not silently choose the configuration of a shared service.
   */
  private async collectDeclaredServices(
    projectName: string,
    stackConfig: IStackConfig,
    ecosystemConfig: IEcosystemConfig,
    /** Keep the ones reached elsewhere too — to ask whether they answer, not to provision them. */
    options: { external?: boolean; definitions?: Map<string, IAppDefinition> | undefined } = {},
  ): Promise<Record<string, import('../infrastructure/types.js').IServiceRequirement>> {
    const merged: Record<string, import('../infrastructure/types.js').IServiceRequirement> = {};
    const definitions = options.definitions ?? await this.loadAppDefinitions(projectName, stackConfig, ecosystemConfig);

    for (const [appName, definition] of definitions) {
      const declared = definition.omnitronConfig?.infrastructure;
      if (!declared) continue;

      for (const [name, requirement] of Object.entries(declared)) {
        const shared = stackConfig.serviceOverrides?.[name];
        const scoped = stackConfig.serviceOverrides?.[`${appName}/${name}`];
        const override = scoped ?? shared;
        // Disabled, or pointed at something that already exists: there is
        // nothing to provision, and an address reaches the application
        // through its environment instead.
        const { provisioning } = bindService(requirement as import('../infrastructure/types.js').IServiceRequirement, override);
        if (provisioning === 'disabled' || (provisioning === 'external' && !options.external)) continue;

        // A remote plan has one declaration per service. The node resolves it
        // without an app name. Check every contributor before deduplication,
        // including the stack-wide readiness flag inherited by scoped entries.
        if (stackConfig.type !== 'local') {
          const selected = scoped && shared?.critical === true ? { ...scoped, critical: true } : override;
          if (stackConfig.serviceOverrides?.[`undefined/${name}`] || !isDeepStrictEqual(selected ?? {}, shared ?? {}))
            throw Error(`Remote service '${name}' cannot preserve the override for '${appName}/${name}'; use one shared specification or distinct service names`);
        }

        if (merged[name]) {
          if (!isDeepStrictEqual(merged[name], requirement)) throw new Error(`Conflicting infrastructure declarations for ${name}; use one shared specification or distinct service names`);
          continue;
        }
        merged[name] = requirement as import('../infrastructure/types.js').IServiceRequirement;
      }
    }

    return merged;
  }

  private localSelection(project: string, stack: string): LocalReleaseSelection {
    const registration = this.registry.get(project);
    if (!registration) throw new Error('Project is not registered');
    return new LocalReleaseSelection(this.daemonStateStore, { project, stack }, registration.registeredAt);
  }

  private async installedEntries(project: string, stack: string, definition: IStackConfig, config: IEcosystemConfig, release: LoadedRelease, prepare = false, requiredApps?: readonly string[], requiredFiles?: MigrationRequiredFiles) {
    return (await this.installedRelease(project, stack, definition, config, release, prepare, requiredApps, requiredFiles)).entries;
  }

  private async installedRelease(project: string, stack: string, definition: IStackConfig, config: IEcosystemConfig, release: LoadedRelease, prepare = false, requiredApps?: readonly string[], requiredFiles?: MigrationRequiredFiles, admittedOwner?: ApplicationRuntime, retained?: RuntimeRestartStack) {
    const root = this.registry.get(project)?.path;
    if (!root) throw new Error('Project is not registered');
    const stackEntries = this.resolveStackApps(definition, config);
    // Validate the complete stack before narrowing executable verification to
    // requested executable owners. Other applications still own their declared environment.
    const env = retained?.environment ?? await this.stackEnvFor(project, stack, definition, stackEntries.map(entry => entry.name));
    const configured = stackEntries.filter(entry => !requiredApps || requiredApps.includes(entry.name));
    const entries = releaseInstallationEntries(root, configured, env);
    const owner = admittedOwner ?? await this.orchestrator.getExecutionOwnerRuntime?.();
    assertResidentApplicationRuntime(owner);
    assertReleaseTarget(owner.target, owner.target);
    return inspectStackInstallation(release, stack, definition, config, entries, { prepare,
      ownerPid: owner.execution!.pid, ownerPackage: owner.root, runtime: owner.target!,
      ...(requiredApps && { requiredFiles: requiredFiles ?? Object.fromEntries(requiredApps.map(app => [app, [COMPILED_MIGRATION_ENTRY]])) }),
    });
  }

  /** Native remote deployment, preserving the exact reviewed infrastructure and release. */
  async resolvePipelineDeployment(target: import('../shared/dto/pipelines.js').PipelineDeploymentTarget) {
    const scope = await this.resolveProjectStack(target, { readOnly: true });
    const registeredAt = this.registry.get(scope.project)?.registeredAt;
    if (!registeredAt) throw Error('Deployment requires a registered project');
    const info = await this.withRemoteAppStatuses(scope.project, this.getStack(scope.project, scope.stack));
    if (info.type === 'local') throw Error('Deployment steps require a remote or cluster stack');
    const { loadRelease } = await import('../release/load.js');
    const release = await loadRelease(target.releaseId, await this.releaseStore());
    if (release.manifestSha256 !== target.manifestSha256) throw Error('Deployment manifest differs from the reviewed target');
    const origins = releaseArtifactOrigins(release.manifest, release.manifestSha256);
    const expected = (info.placements ?? []).flatMap(node => node.apps.filter(app => app.expected).map(app => {
      const origin = origins.find(item => item.app === app.name)?.origin;
      if (!origin) throw Error('Deployment manifest does not identify every expected application');
      return { node: node.nodeKey, app: app.name, releaseId: origin.releaseId, manifestSha256: origin.manifestSha256, artifactSha256: origin.artifactSha256 };
    }));
    if (!expected.length) throw Error('Deployment has no observable application placements');
    const evidence: import('../shared/dto/pipelines.js').PipelineDeploymentEvidence = { target: structuredClone(target),
      scope: { project: scope.project, stack: scope.stack, registeredAt }, expected, state: 'prepared' };
    return { evidence, execute: async () => {
      const currentScope = await this.resolveProjectStack(target, { readOnly: true });
      if (currentScope.project !== scope.project || currentScope.stack !== scope.stack || this.registry.get(scope.project)?.registeredAt !== registeredAt)
        throw Error('Deployment registration changed before dispatch');
      const current = await loadRelease(target.releaseId, await this.releaseStore());
      if (current.manifestSha256 !== target.manifestSha256) throw Error('Deployment manifest changed before dispatch');
      await this.startStack(scope.project, scope.stack, { source: 'operator', release: target.releaseId,
        infrastructure: 'preserve', review: target.review });
    } };
  }

  /** Read-only reconciliation; never restarts, installs or selects a release. */
  async inspectPipelineDeployment(evidence: import('../shared/dto/pipelines.js').PipelineDeploymentEvidence) {
    const scope = await this.resolveProjectStack(evidence.target, { readOnly: true });
    if (scope.project !== evidence.scope.project || scope.stack !== evidence.scope.stack || this.registry.get(scope.project)?.registeredAt !== evidence.scope.registeredAt)
      throw Error('Deployment registration changed; the original receiver remains unconfirmed');
    const info = await this.withRemoteAppStatuses(scope.project, this.getStack(scope.project, scope.stack));
    const { observePipelineDeployment } = await import('./pipeline-deployment.js');
    return observePipelineDeployment(evidence, info);
  }

  /** Use exactly the endpoint already authenticated by Pipeline. Never look up an issuer by host name. */
  async inspectPipelineIssuer(registrationId: string, daemonPort: number, ssh: SSHTarget) {
    if (!ssh.expectedHostFingerprint) throw Error('Build issuer requires a pinned SSH endpoint');
    return this.deployer.inspectInstalledBundle(withNodeCredentials({ host: ssh.host, registrationId, daemonPort }, ssh));
  }

  /** Read-only admission for an operation in an already selected, prepared release.
   * The returned fence repeats admission before each Xec attempt; it cannot install,
   * select a release, run setup, or silently adopt a different owner/registration. */
  async resolvePipelineRelease(target: PipelineReleaseTarget, options: { cwd?: string; args?: string[]; env: Record<string, string> }): Promise<{
    command: Command;
    evidence: Omit<PipelineReleaseExecution, 'attempt' | 'state'>;
    verify(): Promise<void>;
  }> {
    const { readInstalledReleaseReceipt } = await import('../release/installed-origin.js');
    const { frozenMember } = await import('../release/frozen-installation.js');
    const inspect = async () => {
      assertReleaseLoaderEnvironment(process.env);
      assertReleaseLoaderEnvironment(options.env);
      const scope = await this.resolveProjectStack({ project: target.project, stack: target.stack }, { readOnly: true });
      this.assertStackMutable(scope);
      const registered = this.registry.get(scope.project);
      const config = this.getLoadedConfig(scope.project);
      if (!registered || !config) throw Error('Release pipeline target requires a registered, loaded project');
      const registration = structuredClone(registered);
      const definition = this.resolveStack(config, scope.project, scope.stack);
      if (!definition || definition.type !== 'local' || definition.managedOrigin)
        throw Error('Release pipeline target requires an independently owned local stack; remote execution is unsupported');
      const fingerprint = () => createHash('sha256').update(JSON.stringify({
        definition: this.resolveStack(this.getLoadedConfig(scope.project)!, scope.project, scope.stack),
        config: this.getLoadedConfig(scope.project),
      })).digest('hex');
      const definitionFingerprint = fingerprint();
      const selection = this.localSelection(scope.project, scope.stack).read();
      if (!selection.release) throw Error('Release pipeline target has no selected immutable release');
      const owner = await this.orchestrator.getExecutionOwnerRuntime?.();
      assertResidentApplicationRuntime(owner);
      assertReleaseTarget(owner.target, owner.target);
      if (!owner.execution?.lifetime) throw Error('Release pipeline execution requires native owner lifetime evidence');
      const release = await this.admitRelease(scope.project, scope.stack, definition, config, selection.release.id, 'check');
      if (release.manifestSha256 !== selection.release.manifestSha256) throw Error('Selected release manifest changed on disk');
      const source = releaseArtifactOrigins(release.manifest, release.manifestSha256).find(item => item.app === target.app);
      const origin = source?.origin;
      const artifact = origin?.runtimeOrigin && { releaseId: origin.releaseId, manifestSha256: origin.manifestSha256,
        artifactSha256: origin.artifactSha256, producerApp: origin.runtimeOrigin.producerApp,
        projectCommit: origin.runtimeOrigin.projectCommit, frameworkCommit: origin.frameworkCommit };
      if (!artifact || !isDeepStrictEqual(artifact, target.artifact)) throw Error('Selected release does not contain the pinned pipeline artifact');
      const installed = await this.installedRelease(scope.project, scope.stack, definition, config, release, false,
        [target.app], { [target.app]: [target.entry] }, owner);
      if (installed.entries.length !== 1 || !installed.entries[0]?.releaseRoot) throw Error('Pipeline application is absent from the selected stack');
      const entry = installed.entries[0], root = entry.releaseRoot!;
      const file = await frozenMember(root, target.entry);
      const receipt = await readInstalledReleaseReceipt(root);
      const env = { ...Object.fromEntries(Object.entries(process.env).filter((item): item is [string, string] => typeof item[1] === 'string')),
        ...entry.env, ...options.env, NODE_OPTIONS: releaseOptionsForEnv(entry.env), NODE_PATH: '',
        PATH: path.dirname(owner.executable) + path.delimiter + '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' };
      const cwd = options.cwd ?? entry.cwd ?? root;
      if (!path.isAbsolute(cwd) || await fs.promises.realpath(cwd) !== cwd || !(await fs.promises.stat(cwd)).isDirectory())
        throw Error('A release pipeline working directory must be an absolute physical directory');
      const command: Command = { command: owner.executable, args: [file, ...options.args ?? []], shell: false,
        cwd,
        env: withClosureLibraryPath(env, { verifiedRoot: root }, {}) ?? env };
      const evidence: Omit<PipelineReleaseExecution, 'attempt' | 'state'> = { artifact,
        consumer: origin!.runtimeOrigin!.consumer,
        installationRoot: root, treeSha256: receipt.treeSha256, entry: file, executable: owner.executable, cwd,
        environmentSha256: createHash('sha256').update(JSON.stringify(Object.entries(command.env!).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))).digest('hex'), target: owner.target!,
        owner: { id: owner.execution!.ownerId, pid: owner.execution!.pid, epoch: owner.execution!.epoch,
          lifetime: owner.execution!.lifetime, frameworkCommit: owner.commit } };
      const observed = await this.orchestrator.getExecutionOwnerRuntime?.();
      assertSameApplicationRuntime(owner, observed);
      assertReleaseTarget(owner.target, observed?.target);
      this.assertStackMutable(scope);
      if (!isDeepStrictEqual(registration, this.registry.get(scope.project)) ||
          !isDeepStrictEqual(selection, this.localSelection(scope.project, scope.stack).read()) || fingerprint() !== definitionFingerprint)
        throw Error('Pipeline registration, configuration or release selection changed during admission');
      return { command, evidence, registration, selection, scope, definition: definitionFingerprint };
    };
    const admitted = await inspect();
    return { command: admitted.command, evidence: admitted.evidence, verify: async () => {
      if (!isDeepStrictEqual(admitted, await inspect())) throw Error('Pipeline release, application environment or execution owner changed after admission');
    } };
  }

  /** All consumers of executable declarations must see the same physical entry as the owner. */
  private async inspectLaunch(project: string, stack: string, definition: IStackConfig, config: IEcosystemConfig, requiredMigrations?: readonly string[], migrationFiles?: MigrationRequiredFiles) {
    const selected = definition.type === 'local' && !definition.managedOrigin ? this.localSelection(project, stack).read().release : null;
    if (!selected) return { entries: this.resolveStackApps(definition, config) };
    const { loadRelease } = await import('../release/load.js');
    const release = await loadRelease(selected.id, await this.releaseStore());
    if (release.manifestSha256 !== selected.manifestSha256) throw new Error('Selected release manifest changed on disk');
    const installation = await this.installedRelease(project, stack, definition, config, release, false, requiredMigrations, migrationFiles);
    return { entries: installation.entries, installation };
  }

  /** A managed installation has no local selector. Never enable the previous
   * stopped graph with an unselected worker still retained. */
  private async reconcileManagedReturn(project: string, stack: string, target: IEcosystemAppEntry[],
    build: (entry: IEcosystemAppEntry) => IEcosystemAppEntry, review: StackStartReview) {
    const stopped = await this.checkLocalOwner(project, stack, target, false);
    const names = new Set(target.map(app => ProjectService.handleKey(project, stack, app.name)));
    const removed = stopped.apps.filter(app => !names.has(app.name));
    if (!removed.length) return;
    if (stopped.phase !== 'stopped' || removed.length !== 1 || !names.size || names.size !== target.length ||
        stopped.apps.length !== names.size + 1 || target.some(app => !app.releaseRoot) ||
        !review.digest || review.targets.length !== 1 || !review.targets[0]?.applicationOnly)
      throw Error('Managed membership requires a reviewed, stopped application-only release');
    await this.orchestrator.reconcileStoppedStack({ operationId: randomUUID(), plan: stopped, entries: target.map(build) });
  }

  private async checkLocalOwner(project: string, stack: string, entries: IEcosystemAppEntry[], changing: boolean, automatic = false) {
    const plan = await this.orchestrator.inspectStackExecution({ project, stack });
    await this.orchestrator.refreshObservation?.();
    for (const entry of entries) assertApplicationInstances(entry);
    if (plan.phase === 'stopping' || plan.phase === 'starting')
      throw new Error('Stack has an unfinished owner operation; inspect it before selecting a release');
    const expected = new Map(entries.map(entry => [ProjectService.handleKey(project, stack, entry.name), entry]));
    const retiring = plan.apps.filter(app => !expected.has(app.name));
    if (retiring.length) {
      if (this.orchestrator.getExecutionCapabilities?.()['stoppedStackReconciliation'] !== 1)
        throw new Error('Execution owner does not support stopped stack reconciliation; prepare an owner upgrade with an application restart plan before changing stack membership.');
      if (automatic) throw new Error('Automatic resume cannot remove retained applications; explicitly stop and start the selected stack to reconcile its membership');
    }
    for (const app of plan.apps) {
      const handle = this.orchestrator.getHandle(app.name);
      const entry = expected.get(app.name);
      if (!handle) throw new Error('Owner observation changed; inspect the local stack before selecting a release: ' + app.name);
      if (handle.status === 'stopped' && handle.pid === null) continue;
      if (retiring.length || changing || plan.phase === 'stopped' || !entry || !sameLaunchCode(handle.entry, entry))
        throw new LocalReleaseStopRequired('Stop the applications of this local stack before changing launch code or membership: ' + app.name);
    }
    return plan;
  }

  /** The owner's durable stop fence covers the gap between the SQLite commit and the complete graph reconciliation. */
  private async prepareLocalOwner(project: string, stack: string, entries: IEcosystemAppEntry[], changing: boolean,
    build: (entry: IEcosystemAppEntry) => IEcosystemAppEntry, commit: () => void) {
    let plan = await this.checkLocalOwner(project, stack, entries, changing);
    const next = new Map(entries.map(entry => {
      const built = build(entry);
      assertApplicationInstances(built);
      return [built.name, built];
    }));
    const retiring = plan.apps.some(app => !next.has(app.name));
    if ((changing || retiring) && plan.phase !== 'stopped') {
      await this.orchestrator.stopStackExecution({ operationId: randomUUID(), plan });
      plan = await this.orchestrator.inspectStackExecution({ project, stack });
    }
    commit();
    if (changing || plan.phase === 'stopped') {
      if (this.orchestrator.getExecutionCapabilities?.()['stoppedStackReconciliation'] === 1) {
        await this.orchestrator.reconcileStoppedStack({ operationId: randomUUID(), plan, entries: [...next.values()] });
      } else {
        // Existing owners can replace entries of an unchanged inventory only.
        // checkLocalOwner refuses membership changes before committing a selection.
        for (const { name } of plan.apps) {
          if (!await this.orchestrator.redefineApp(name, next.get(name)!))
            throw new Error('Owner could not confirm the selected entry for ' + name + '; the stack remains fenced');
        }
      }
    }
  }

  private resolveStackApps(
    stackConfig: IStackConfig,
    ecosystemConfig: IEcosystemConfig,
  ) {
    return resolveStackApps(stackConfig, ecosystemConfig);
  }

  private markPriorStopSuperseded(project: string, stack: string, expectedStopId?: string): void {
    this.daemonStateStore.kvUpdateSync<StackStopProgress | null>(`stack:${project}/${stack}:last-stop`, prior => {
      if (!prior || (expectedStopId && prior.id !== expectedStopId)) return prior;
      return { ...prior, supersededAt: new Date().toISOString() };
    });
  }

  private updateEnabledStacks(projectName: string, stackName: string, enabled: boolean): void {
    this.registry.setStackEnabled(projectName, stackName, enabled);
  }

  private toProjectInfo(project: ISeedProject, config = this.getLoadedConfig(project.name)): IProjectInfo {
    const stacks = config ? this.resolveStacks(config, project.name) : {};
    const runningStacks = this.getRunningStacks(project.name);

    return {
      name: project.name,
      displayName: config?.project ?? project.name,
      path: project.path,
      registeredAt: project.registeredAt,
      enabledStacks: project.enabledStacks ?? [],
      runningStacks: runningStacks.length,
      totalStacks: Object.keys(stacks).length,
    };
  }

  /**
   * A remote stack's apps, as the NODES report them.
   *
   * `toStackInfo` reads this daemon's own orchestrator handles. For a remote
   * stack there are none — the applications run on the nodes, under the
   * node's own naming (`<project>/deployed/<app>`) — so every app came back
   * `stopped` and the report was:
   *
   *     Stack sample/test: only 0/6 apps came online.
   *     Not online: main (stopped), storage (stopped), quotes (stopped),
   *     payments (stopped), messaging (stopped), geo (stopped)
   *
   * measured against a node answering `appsTotal: 6, appsOnline: 6` with
   * every port listening, thirty seconds after this same master installed,
   * migrated and started them. The CLI exits 1 on that count, so a correct
   * deployment fails a script; and the console's stack page shows the same
   * six rows, stopped.
   *
   * Each node retains its own observation. An unavailable source is unknown;
   * a replica on another node cannot turn that missing observation into online.
   */
  private localHealthRead: Promise<HealthAnswers | null> | null = null;

  async withRemoteAppStatuses(projectName: string, info: IStackInfo): Promise<IStackInfo> {
    if (info.type !== 'local') return (await this.askNodes(projectName, info)).info;
    // Concurrent inventory consumers share one owner read; no stale health cache
    // survives an application restart or silently becomes a green default.
    const read: Promise<HealthAnswers | null> = this.localHealthRead ??= Promise.resolve().then(() => this.orchestrator.getHealth())
      .catch(() => null).finally(() => { if (this.localHealthRead === read) this.localHealthRead = null; });
    const health = await read;
    // Re-read lifecycle after the asynchronous health observation.
    const current = this.getStack(projectName, info.name);
    const unchanged = new Set(info.apps.filter(a => current.apps.some(b => b.handleKey === a.handleKey &&
      b.generation === a.generation && b.pid === a.pid && b.status === a.status && b.restarts === a.restarts)).map(a => a.handleKey));
    const bound = health && Object.fromEntries(Object.entries(health).filter(([name]) => unchanged.has(name)));
    return observeStackHealth(current, new Map([['local', bound]]), new Date().toISOString());
  }

  /**
   * The same question, with the count of nodes that answered it.
   *
   * `connectedNodes` used to be read from the connector's registry, which
   * said 0 about a node that was answering RPCs at that moment — measured
   * 2026-09-22, three times in three seconds, beside a `stack status` that
   * listed six apps online from the very same node. A registry is
   * bookkeeping; an answer is a fact, and this is where the answers are.
   */
  private async askNodes(
    projectName: string,
    info: IStackInfo,
    observedSlot?: InstalledStack,
  ): Promise<{ info: IStackInfo; answered: number }> {
    if (info.type !== 'remote' && info.type !== 'cluster') return { info, answered: 0 };
    const scope = { project: projectName, stack: info.name };
    const selectedSlot = observedSlot ?? this.placement(projectName, info.name)?.handoff?.execution.stack;
    if (selectedSlot !== undefined && selectedSlot !== 'deployed' && selectedSlot !== 'deployed-b')
      throw Error('Invalid installed slot in the placement journal');
    const nodes = [...(info.config.nodes ?? [])];
    // Keep the last actual runtime footprint visible if its source configuration changes.
    // Unadmitted target plans are never evidence that a workload ran on a node.
    for (const old of this.stackStates.get(`${projectName}/${info.name}`)?.config.nodes ?? [])
      if (!nodes.some(node => node.host === old.host && (node.port ?? 9700) === (old.port ?? 9700))) nodes.push({ ...old, apps: [] });
    if (nodes.length === 0) return { info: observeStackHealth(info, new Map(), new Date().toISOString()), answered: 0 };
    if (!this.slaveConnector) return {
      info: observeStackHealth(observeStack(info, nodes.map(node => nodePlacement(projectName, info, node, null, null, new Date().toISOString()))),
        new Map(), new Date().toISOString()),
      answered: 0,
    };

    const health = new Map<string, HealthAnswers | null>();
    const placements: import('../shared/dto/project.js').IStackPlacement[] = [];
    // Health has one timestamp for the whole sweep. A slow peer must not renew
    // an earlier reading when its infrastructure inventory finally arrives.
    const startedAt = new Date().toISOString();
    // Bounded fan-out: one failed peer must not hide the other peers' inventory.
    for (let offset = 0; offset < nodes.length; offset += 4) {
      placements.push(...await Promise.all(nodes.slice(offset, offset + 4).map(async node => {
        const sampledAt = new Date().toISOString();
        const [processAnswer, infrastructureAnswer, healthAnswer] = await Promise.allSettled([
          this.callStackTarget(scope, node, 'OmnitronDaemon', 'status'),
          this.remoteInfraStatus(projectName, info.name, node),
          this.callStackTarget(scope, node, 'OmnitronDaemon', 'getHealth', {}),
        ]);
        const status = processAnswer.status === 'fulfilled'
          ? processAnswer.value as import('../config/types.js').DaemonStatusDto : null;
        const processes = status && Array.isArray(status.apps) ? status.apps : null;
        const reading = healthAnswer.status === 'fulfilled' ? healthAnswer.value as { apps?: HealthAnswers } : null;
        health.set(stackNodeKey(node.host, node.port), reading?.apps ?? null);
        return nodePlacement(projectName, info, node, processes,
          infrastructureAnswer.status === 'fulfilled' ? infrastructureAnswer.value : null,
          sampledAt, selectedSlot);
      })));
    }
    return { info: observeStackHealth(observeStack(info, placements), health, startedAt), answered: placements.filter(node => node.appsObserved).length };
  }


  /**
   * One node's infrastructure, named the way the stack names it.
   *
   * The node's container names carry ITS prefix (`sample-test-postgres`), and
   * a reader wants the service — `postgres` — so the same stripping the
   * local path does is done here. `null` means the node could not answer;
   * an empty inventory is an observed absence, never this master's inventory.
   */
  private async remoteInfraStatus(
    projectName: string,
    stackName: string,
    node: import('../config/types.js').IStackNode,
  ): Promise<IStackInfraStatus | null> {
    if (!this.slaveConnector) return null;
    try {
      const scope = { project: projectName, stack: stackName };
      const state = (await this.callStackTarget(scope, node, 'OmnitronInfra', 'getState')) as import('../infrastructure/types.js').InfrastructureState | null;

      const prefix = `${projectName}-${stackName}-`;
      const services: IStackInfraStatus['services'] = {};

      // A node's infra state is IN MEMORY. After its daemon restarts it
      // answers `null` until a master provisions the stack again, while the
      // containers keep running — so the stack read "not provisioned" about
      // six healthy containers. The containers are the fact; the state is a
      // cache of it.
      const entries: Array<[string, import('../infrastructure/types.js').ContainerState]> = state?.services
        ? Object.entries(state.services)
        : ((await this.callStackTarget(scope, node, 'OmnitronInfra', 'listContainers')) as import('../infrastructure/types.js').ContainerState[] ?? [])
            .map((c) => [c.name, c]);

      const owned = entries.filter(([, service]) => service.project || service.stack
        ? service.project === projectName && service.stack === stackName
        : service.name.startsWith(prefix));

      for (const [containerName, svc] of owned) {
        const name = containerName.startsWith(prefix) ? containerName.slice(prefix.length) : containerName;
        services[name] = stackServiceObservation({ ...svc, service: svc.service ?? name });
      }

      // Without the node's own verdict, "ready" is what the containers say:
      // every one of them running.
      const preservationIssues = state?.preservationIssues?.filter(issue => issue.scope?.project === projectName && issue.scope.stack === stackName);
      const ready = !preservationIssues?.length && Object.values(services).every(svc => svc.status === 'running' && svc.health !== 'unhealthy' && svc.health !== 'starting' && !svc.error && (!svc.provisioning || svc.provisioning === 'ready'));
      return { ready, services, ...(preservationIssues?.length && { preservationIssues }) };
    } catch (err) {
      this.logger.warn(
        { project: projectName, stack: stackName, node: node.host, error: (err as Error).message },
        'Node infrastructure inventory unavailable; placement state is unknown',
      );
      return null;
    }
  }

  private toStackInfo(projectName: string, stackName: string, config: IStackConfig): IStackInfo {
    const stateKey = `${projectName}/${stackName}`;
    const state = this.stackStates.get(stateKey);
    const prefix = `${projectName}/${stackName}/`;

    // Build app list from config — include both running and stopped apps.
    const placement = this.placement(projectName, stackName);
    const ecosystemConfig = placement?.selected ? this.placementConfiguration(projectName, stackName, placement) : this.getLoadedConfig(projectName);
    const configuredApps = ecosystemConfig ? this.resolveStackApps(config, ecosystemConfig) : [];
    // A bare handle carries no project/stack ownership. Assigning it by basename
    // admitted the same process into every project that configured "api". Only an
    // exact namespace proves ownership; ad-hoc bare processes remain visible in list.
    const runningByName = new Map<string, ReturnType<OrchestratorService['list']>[number]>();
    for (const a of this.orchestrator.list()) {
      const effective = effectiveAppName(a.name);
      const inThisPrefix = a.name.startsWith(prefix);
      if (!inThisPrefix) continue;
      // An exact qualified identity belongs to this stack only.
      const existing = runningByName.get(effective);
      if (!existing || a.name.startsWith(prefix)) {
        runningByName.set(effective, a);
      }
    }

    const observedApp = (name: string, running: ReturnType<OrchestratorService['list']>[number]): IStackAppStatus => ({
      name, handleKey: running.name, status: running.status, pid: running.pid, instances: running.instances,
      uptime: running.uptime, restarts: running.restarts, cpu: running.cpu, memory: running.memory,
      port: running.port ?? null,
      ...(running.generation !== undefined && { generation: running.generation }),
      ...(running.release && { release: running.release }),
      ...(config.type === 'local' && running.watch && { watch: running.watch }),
    });
    const apps: IStackAppStatus[] = configuredApps.map((entry) => {
      const running = runningByName.get(entry.name);
      if (running) {
        runningByName.delete(entry.name);
        return observedApp(entry.name, running);
      }
      // App is configured but not running
      return {
        name: entry.name,
        handleKey: `${prefix}${entry.name}`,
        status: 'stopped' as AppStatus,
        pid: null,
        instances: 0,
        uptime: 0,
        restarts: 0,
        cpu: 0,
        memory: 0,
        port: null,
      };
    });

    // Include any running apps not in config (shouldn't happen, but be safe)
    for (const [name, running] of runningByName) {
      apps.push(observedApp(name, running));
    }

    // Populate real node connectivity from SlaveConnector
    const slaveConnections = this.slaveConnector?.getConnections() ?? [];
    const nodes: IStackNodeStatus[] = (config.nodes ?? []).map((n) => {
        const port = n.port ?? 9700;
        const conn = slaveConnections.find((c: any) => c.host === n.host && c.port === port);
        const connected = conn?.status === 'connected';

        return {
          host: n.host,
          port,
          role: n.role,
          label: n.label ?? null,
          daemonRole: n.role === 'master' ? 'master' as DaemonRole : 'slave' as DaemonRole,
          connected,
          lastSeen: conn?.lastHeartbeat ?? null,
          syncStatus: (conn?.syncStatus ?? null) as ISyncStatus | null,
        };
      });

    // For local stacks, add implicit local node
    if (config.type === 'local' && nodes.length === 0) {
      nodes.push({
        host: 'localhost',
        port: 9700,
        role: 'app',
        label: 'Local',
        daemonRole: 'master',
        connected: true,
        lastSeen: Date.now(),
        syncStatus: null,
      });
    }

    // Populate infrastructure status from actual InfrastructureService
    const infraInstance = this.infraManager.getInstance(projectName, stackName);
    const infraState = infraInstance?.getState();
    const infraServices: IStackInfraStatus['services'] = {};

    if (infraState?.services) {
      // Container names are "{project}-{stack}-{service}" (e.g. omni-dev-postgres).
      // UI looks up by service name (e.g. "postgres"), so strip the stack prefix.
      const stackPrefix = `${projectName}-${stackName}-`;
      for (const [containerName, svcState] of Object.entries(infraState.services)) {
        const serviceName = containerName.startsWith(stackPrefix)
          ? containerName.slice(stackPrefix.length)
          : containerName;
        infraServices[serviceName] = stackServiceObservation(svcState);
      }
    }

    const infrastructure: IStackInfraStatus = {
      ready: infraState?.ready ?? false,
      services: infraServices,
      ...(infraState?.preservationIssues?.length && { preservationIssues: infraState.preservationIssues }),
    };

    // A remote stack's applications run on its nodes, and when they started
    // is the nodes' to say (`askNodes`). What this master remembers is when
    // IT took charge — deployed the stack, or attached to it after its own
    // restart — and that was printed as the stack's start: «13:03:46», 25
    // minutes of uptime, on a stack whose six applications had been running
    // on the node since 12:20:48 (measured 2026-09-23, after a master
    // restart). It is reported as what it is.
    const onNodes = config.type === 'remote' || config.type === 'cluster';
    const since = state?.startedAt ?? null;
    let status = state?.status ?? 'stopped';
    const notUp: string[] = [];
    if (!onNodes && (status === 'running' || (since !== null && (status === 'degraded' || status === 'error')))) {
      const down = apps.filter(app => app.status !== 'online');
      for (const app of down) {
        const errors = state?.appStartErrors;
        const reason = errors && Object.hasOwn(errors, app.name) ? errors[app.name] : undefined;
        notUp.push(`${app.name} (${app.status})${reason ? ': ' + reason : ''}`);
      }
      if (infrastructure.preservationIssues?.length) {
        for (const issue of infrastructure.preservationIssues) notUp.push(issue.resource + ': ' + issue.message);
      } else if (!infrastructure.ready && (state?.infrastructureStartFailed || state?.infraService?.getDesiredServices().length)) {
        notUp.push('infrastructure: required services are not ready (see daemon log)');
      }
      if (notUp.length === 0) status = 'running';
      else if (down.length < apps.length || down.some(app => app.status === 'starting') ||
        (apps.length === 0 && Object.values(infrastructure.services).some(service => service.status === 'running'))) status = 'degraded';
      else status = 'error';
    }

    const selectedRelease = placement?.selected ? { id: placement.selected.release, manifestSha256: placement.selected.manifestSha256 } :
      config.type === 'local' && !config.managedOrigin ? this.localSelection(projectName, stackName).read().release : null;
    const policy = this.infrastructurePolicy(projectName, stackName, config);
    const stopOperation = this.daemonStateStore.kvGetSync<StackStopProgress>(`stack:${stateKey}:last-stop`, { strict: true });
    const deploymentOperation = placement && this.deploymentProgress(projectName, stackName, placement, stopOperation);
    return {
      name: stackName,
      infrastructureMode: policy?.mode ?? 'reconcile',
      infrastructureReview: policy?.review ?? null,
      ...(policy?.sourceRenewals && { sourceRenewals: policy.sourceRenewals }),
      type: config.type,
      ...(selectedRelease && { selectedRelease }),
      ...(placement?.confirmation && { launchConfirmation: placement.confirmation }),
      status,
      ...(notUp.length > 0 && { notUp }),
      resumeOperation: this.daemonStateStore.kvGetSync<InstalledStackResumeResult>(`stack:${stateKey}:last-resume`, { strict: true }) ?? undefined,
      stopOperation: stopOperation ?? undefined,
      ...(deploymentOperation && { deploymentOperation }),
      config,
      nodes,
      apps,
      infrastructure,
      portRange: config.portRange ?? null,
      startedAt: !onNodes && since ? new Date(since).toISOString() : null,
      uptime: !onNodes && since ? Date.now() - since : 0,
      attachedAt: onNodes && since ? new Date(since).toISOString() : null,
    };
  }
}

/**
 * How a master's daemon builds this service: the tokens it resolves, in
 * order, and the factory that receives them.
 *
 * Here and not inline in daemon.module.ts so that the ORDER can be held to
 * account: `inject` and the factory's parameters are two lists that must
 * agree position by position, and the container hands the values over as
 * `any`. Swapped there, the vault arrives as the audit trail and neither
 * complains until a deployment needs one of them. See
 * `test/unit/a-factory-that-passed-its-arguments-by-position.test.ts`.
 */
export const MASTER_PROJECT_SERVICE_PROVIDER: {
  readonly inject: readonly unknown[];
  readonly useFactory: (
    loggerModule: ILoggerModule,
    orchestrator: OrchestratorService,
    daemonStateStore: DaemonStateStore,
    secrets: SecretsService,
    audit: AuditService,
  ) => ProjectService;
} = {
  inject: [LOGGER_SERVICE_TOKEN, ORCHESTRATOR_TOKEN, DAEMON_STATE_STORE_TOKEN, SECRETS_SERVICE_TOKEN, AUDIT_SERVICE_TOKEN],
  useFactory: (
    loggerModule: ILoggerModule,
    orchestrator: OrchestratorService,
    daemonStateStore: DaemonStateStore,
    secrets: SecretsService,
    audit: AuditService,
  ): ProjectService =>
    // `syncService` has never been passed here; `secrets` is what a stack's
    // service overrides name their credentials with, and without it a
    // deployed app is handed `<secret:…>` as a password. `audit` is here
    // because two of the three callers of `startStack` never pass through the
    // RPC layer that used to record it.
    new ProjectService(loggerModule.logger, orchestrator, daemonStateStore, {
      secrets, audit, ...(readSavedDaemonConfig()?.releaseStore ? { receiveRelease: async (id: string, root: string) => {
        const { configuredReleaseStore, configuredStoreConfig } = await import('../release/configured-store.js');
        const { pullRelease } = await import('../release/artifact-store.js');
        await audit.record({ action: 'release.pull.requested', resourceType: 'release', resourceId: id }, true);
        const store = await configuredReleaseStore(configuredStoreConfig(), key => secrets.get(key));
        try {
          const result = await pullRelease(id, store, { root });
          await audit.record({ action: 'release.pull', resourceType: 'release', resourceId: id,
            details: { indexSha256: result.indexSha256, files: result.moved.files, bytes: result.moved.bytes } }, true);
        } catch (error) {
          await audit.record({ action: 'release.pull', resourceType: 'release', resourceId: id, outcome: 'failed', error });
          throw error;
        } finally { await store.close(); }
      } } : {}),
    }),
};

/** A slave has its own encrypted vault even though it has no master database/audit service. */
export const SLAVE_PROJECT_SERVICE_PROVIDER: {
  readonly inject: readonly unknown[];
  readonly useFactory: (
    loggerModule: ILoggerModule,
    orchestrator: OrchestratorService,
    daemonStateStore: DaemonStateStore,
    secrets: SecretsService,
  ) => ProjectService;
} = {
  inject: [LOGGER_SERVICE_TOKEN, ORCHESTRATOR_TOKEN, DAEMON_STATE_STORE_TOKEN, SECRETS_SERVICE_TOKEN] as const,
  useFactory: (
    loggerModule: ILoggerModule,
    orchestrator: OrchestratorService,
    daemonStateStore: DaemonStateStore,
    secrets: SecretsService,
  ): ProjectService => new ProjectService(loggerModule.logger, orchestrator, daemonStateStore, { secrets, managedHandoff: true }),
};
