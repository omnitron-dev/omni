/**
 * Project & Stack DTOs — Wire types for RPC communication
 *
 * These DTOs define the contract between webapp/CLI clients
 * and the daemon's ProjectService.
 */

import type { DaemonRole, IStackConfig, AppStatus } from '../../config/types.js';

export interface ConfigurationImport {
  project: string;
  name: string;
  path: string;
  /** Existing namespace for migration; new imports receive a stable generated namespace. */
  registration?: string;
  /** Source stack name -> public stack name within the owning project. */
  stacks: Record<string, string>;
  expectedRevision: string;
}

export interface ProjectConfigurationInfo {
  name: string;
  path: string;
  runtimeProject: string;
  stacks: Record<string, string>;
}

export interface RuntimeStackScope {
  project: string;
  stack: string;
}

// =============================================================================
// Project DTOs
// =============================================================================

export const projectStarterOptions = {
  persistence: { none: 'No persistence', sqlite: 'SQLite file', postgresql: 'PostgreSQL database', mysql: 'MySQL database' },
  service: { none: 'None · standalone commands', node: 'Node worker', titan: 'Titan application' },
} as const;

export interface ProjectStarterNeeds {
  automation: boolean;
  persistence: keyof typeof projectStarterOptions.persistence;
  service: keyof typeof projectStarterOptions.service;
}

export const defaultProjectStarterNeeds: Readonly<ProjectStarterNeeds> = Object.freeze({
  automation: false, persistence: 'none', service: 'node',
});

export function isProjectStarterNeeds(value: unknown): value is ProjectStarterNeeds {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = value as Record<string, unknown>;
  const { automation, persistence, service } = fields;
  return Object.keys(fields).length === 3 && ['automation', 'persistence', 'service'].every(key => Object.hasOwn(fields, key)) &&
    typeof automation === 'boolean' && typeof persistence === 'string' && Object.hasOwn(projectStarterOptions.persistence,persistence) &&
    typeof service === 'string' && Object.hasOwn(projectStarterOptions.service,service) && (automation || persistence !== 'none' || service !== 'none');
}

export interface ProjectStarterManifest {
  version: 1;
  name: string;
  needs: ProjectStarterNeeds;
  dependencies: Record<string, string>;
  commands: Record<string, string>;
  stack: string | null;
  app: string | null;
}

export interface ProjectCreationReview {
  name: string;
  path: string;
  manifest: ProjectStarterManifest;
  effects: string[];
  files: Array<{ path: string; content: string }>;
  digest: string;
}

export interface IProjectInfo {
  /** Registry name (directory-based, e.g. 'omni') */
  name: string;
  /** Display name from omnitron.config.ts `project` field (e.g. 'myproj') */
  displayName: string;
  /** Absolute path to monorepo root */
  path: string;
  /** When the project was registered */
  registeredAt: string;
  /** Stacks that are enabled (running or auto-start) */
  enabledStacks: string[];
  /** Number of running stacks */
  runningStacks: number;
  /** Total number of configured stacks */
  totalStacks: number;
  /** Configuration sources belong to this project; runtime namespaces are retained for history and recovery. */
  configurations?: ProjectConfigurationInfo[];
  catalogRevision?: string;
  /** This controller compares expectedRevision before moving or removing a registration. */
  reviewedProjectChanges?: true;
  /**
   * Set only on the answer to an add of a project already registered at that
   * path: its config was read again, and this many running apps took the new
   * definition for their next start.
   */
  reread?: { redefined: number };
}

// =============================================================================
// Stack DTOs
// =============================================================================

/**
 * An account `createStackAccount` made on a stand. Its password is not here:
 * it is in the daemon's vault under `vaultKey`, and nowhere else.
 */
export interface IStackAccount {
  username: string;
  /** The role the stand reports it holds — read back, not the one asked for. */
  role: string;
  id: string;
  /** `host:port` of the node it was made on. */
  node: string;
  vaultKey: string;
  /** The project commit whose tool made it. */
  commit: string;
}

/** An account as a stand holds it — no secret in it. */
export interface IStackAccountShown {
  username: string;
  id: string;
  role: string;
  status: string | null;
  createdAt: string | null;
  /** `null`: nobody has signed in with it. */
  lastActiveAt: string | null;
}

/** What `showStackAccount` found: the account, or `null` when the stand holds none by that name. */
export interface IStackAccountLookup {
  node: string;
  commit: string;
  account: IStackAccountShown | null;
}

/** What `censusStackAccounts` counted on a stand — no value in it. */
export interface IStackAccountCensus {
  node: string;
  commit: string;
  census: import('../../project/operator-account.js').StandCensus;
}

/** What `probeLeftovers` found on a stand: the project tool's report in the mode asked for, and its words. */
export interface IStackLeftoversCensus {
  node: string;
  commit: string;
  mode: import('../../project/operator-account.js').LeftoversMode;
  report: Readonly<Record<string, unknown>>;
  lines: readonly string[];
}

/** An account `removeStackAccount` took away. */
export interface IStackAccountRemoved {
  username: string;
  id: string;
  node: string;
  commit: string;
  /** The vault key of its password, removed with it — `null` when the vault kept none. */
  vaultKeyRemoved: string | null;
}

export type StackStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'degraded' | 'error' | 'unknown';

/** The review contains identities and digests only. It never carries file contents or absolute paths. */
export interface GatewayLuaPair {
  container: string;
  native: string;
  file: string;
  from: string;
  to: string;
  generation: string;
  previousInfrastructure: string;
  infrastructure: string;
}

export interface GatewayModuleInput extends RuntimeStackScope {
  pair: GatewayLuaPair;
  operation: string;
  target: import('../../infrastructure/config-payload.js').ConfigFile[];
}

/** The receiver verifies the stopped inventory before applying the reviewed module. */
export interface GatewayModuleRequest extends GatewayModuleInput {
  stop: string;
  inventory: string;
}

export interface ExistingInfrastructureReview {
  protocol: 1;
  mode: 'preserve';
  scope?: { project: string; stack: string };
  digest: string | null;
  checks: import('./stack-diagnosis.js').StackDiagnosisCheck[];
  containers: Array<{ name: string; id: string; fingerprint: string }>;
  hostServices?: Array<{ name: string; fingerprint: string }>;
  retainedIngress?: { name: string; id: string; generation: string; fingerprint: string };
  /** A live selector is verified separately from the resources shared by both
   * releases. The retained fingerprint never authorizes provisionStack. */
  gateway?: { route: string; tree: string; retained: string };
  /** Read-only projection. A start always needs a new observation of the selected bytes. */
  gatewayPreview?: { sourceTree: string; targetTree: string; previousInfrastructure: string; infrastructure: string };
  gatewayLua?: GatewayLuaPair;
}

/** A local observation can change without granting permission to launch new application bytes. */
export interface StackRevalidation {
  protocol: 1;
  scope: RuntimeStackScope;
  runtime: RuntimeStackScope;
  previous: string;
  current: string;
  savedStart: string;
  currentStart: string;
  launch: 'unchanged' | 'renew' | 'separate-review-required';
  containers: Array<{ name: string; id: string; changed: boolean }>;
  digest: string;
  applied: boolean;
}

/** Both commits are local Git objects. The client cannot submit a path, file contents or a reload action. */
export interface CheckoutGatewayRequest extends RuntimeStackScope {
  sourceCommit: string;
  targetCommit: string;
  /** Explicitly include new native start times in this review. */
  revalidate?: true;
  /** A completed local application-only stop. Cannot renew a running launch. */
  retainedStop?: string;
  review?: string;
}

function hasGatewayFields(value: unknown, fields: string[]): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

export function isCheckoutGatewayRequest(value: unknown): value is CheckoutGatewayRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = ['project', 'stack', 'sourceCommit', 'targetCommit'];
  if ('review' in value) fields.push('review');
  if ('revalidate' in value) fields.push('revalidate');
  if ('retainedStop' in value) fields.push('retainedStop');
  const input = value as Partial<CheckoutGatewayRequest>;
  return hasGatewayFields(value, fields) && (!('revalidate' in input) || input.revalidate === true) &&
    (!('retainedStop' in input) || !input.revalidate && typeof input.retainedStop === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.retainedStop)) &&
    typeof input.project === 'string' && !!input.project.trim() && typeof input.stack === 'string' && !!input.stack.trim() &&
    typeof input.sourceCommit === 'string' && /^[0-9a-f]{40}$/.test(input.sourceCommit) &&
    typeof input.targetCommit === 'string' && /^[0-9a-f]{40}$/.test(input.targetCommit) && input.sourceCommit !== input.targetCommit &&
    (!('review' in input) || typeof input.review === 'string' && /^[0-9a-f]{64}$/.test(input.review));
}

export interface CheckoutGatewayReport extends Omit<StackRevalidation, 'savedStart'> {
  savedStart: string | null;
  retainedStop?: string;
  sourceCommit: string;
  targetCommit: string;
  file: string;
  container: string;
  generation: string;
  operation: 'reload' | 'adopt';
  revalidation?: Array<{ name: string; id: string; startedAt: string }>;
}

/** Docker emits UTC timestamps with up to nine fractional digits. Validate
 * the calendar without rounding the evidence to JavaScript milliseconds. */
export function isCheckoutGatewayStartedAt(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?Z$/.test(value)) return false;
  const time = Date.parse(value);
  return time > 0 && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

/** The backend binds the private execution snapshot to the digest. On both
 * sides of RPC, require the public receipt to match this exact request. */
export function matchesCheckoutGatewayReport(request: CheckoutGatewayRequest, report: CheckoutGatewayReport): boolean {
  const fields = ['protocol', 'scope', 'runtime', 'previous', 'current', 'savedStart', 'currentStart', 'launch', 'containers',
    'digest', 'applied', 'sourceCommit', 'targetCommit', 'file', 'container', 'generation', 'operation'];
  if (request.revalidate || request.retainedStop) fields.push('revalidation');
  if (request.retainedStop) fields.push('retainedStop');
  const sha256 = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (!hasGatewayFields(report, fields) || report.protocol !== 1 ||
      !hasGatewayFields(report.scope, ['project', 'stack']) || report.scope.project !== request.project || report.scope.stack !== request.stack ||
      !hasGatewayFields(report.runtime, ['project', 'stack']) || typeof report.runtime.project !== 'string' || !report.runtime.project.trim() ||
      typeof report.runtime.stack !== 'string' || !report.runtime.stack.trim() ||
      report.sourceCommit !== request.sourceCommit || report.targetCommit !== request.targetCommit ||
      (report.operation !== 'reload' && report.operation !== 'adopt') || typeof report.file !== 'string' ||
      ![report.digest, report.container, report.generation, report.previous, report.current, report.currentStart].every(sha256) ||
      (request.retainedStop ? report.retainedStop !== request.retainedStop || report.savedStart !== null ||
        report.launch !== 'separate-review-required' : !sha256(report.savedStart)) ||
      report.previous === report.current || !['unchanged', 'renew', 'separate-review-required'].includes(report.launch) ||
      (report.launch === 'unchanged') !== (report.savedStart === report.currentStart) ||
      report.applied !== (request.review !== undefined) || (request.review !== undefined && report.digest !== request.review) ||
      !Array.isArray(report.containers)) return false;

  const ids = new Set<string>(), names = new Set<string>(), changed = new Map<string, string>();
  for (const item of report.containers) {
    if (!hasGatewayFields(item, ['name', 'id', 'changed']) || typeof item.name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(item.name) ||
        !sha256(item.id) || typeof item.changed !== 'boolean' || ids.has(item.id) || names.has(item.name)) return false;
    ids.add(item.id);
    names.add(item.name);
    if (item.changed) changed.set(item.id, item.name);
  }
  if (!changed.has(report.container)) return false;
  if (request.retainedStop) {
    // The stop binds IDs but has no prior timestamps. Show every current
    // generation. Only the gateway has an established declaration change.
    if (changed.size !== 1) return false;
    for (const item of report.containers) changed.set(item.id, item.name);
  } else if (!request.revalidate) return !('revalidation' in report) && changed.size === 1;
  if (!Array.isArray(report.revalidation) || report.revalidation.length !== changed.size) return false;
  for (const item of report.revalidation) {
    if (!hasGatewayFields(item, ['name', 'id', 'startedAt']) || !changed.has(item.id) || changed.get(item.id) !== item.name ||
        !isCheckoutGatewayStartedAt(item.startedAt)) return false;
    changed.delete(item.id);
  }
  return changed.size === 0;
}

export interface PlacementProvisionIntent {
  placementDigest: string;
  stopOperationId: string;
}

/** The registered origin and its actual allocation can have different stack names. */
export interface NodeStartPolicyRequest {
  checkManagedMembership?: true;
  origin: RuntimeStackScope;
  runtime: RuntimeStackScope;
}

export type NodeStartPolicy = NodeStartPolicyRequest & { protocol: 1; managedMembership?: 1 } & (
  | { mode: 'reconcile' }
  | { mode: 'preserve'; saved: string | null; current: string | null; refreshDeclarations: boolean }
);

/** The existing node infrastructure transport, with an explicit effect authority. */
export interface StackInfrastructureInput {
  /** After initial submission, reject any host plan that would issue a second mutation. */
  confirmHostServices?: boolean;
  placement?: PlacementProvisionIntent | undefined;
  config: import('../../infrastructure/types.js').InfrastructureConfig;
  services?: Record<string, import('../../infrastructure/types.js').IServiceRequirement> | undefined;
  project?: string | undefined;
  stack?: string | undefined;
  overrides?: Record<string, import('../../infrastructure/types.js').IServiceOverride> | undefined;
  configFiles?: import('../../infrastructure/config-payload.js').ConfigPayload | undefined;
  staticRoots?: Record<string, string> | undefined;
  staticLinkRoots?: Record<string, string> | undefined;
  /** Expected content of the existing static link. Preservation never uploads or repoints it. */
  staticDigests?: Record<string, string> | undefined;
  previewGatewayTree?: string;
  previewGatewayLua?: import('../../infrastructure/config-payload.js').ConfigFile[];
  infrastructure?: 'reconcile' | 'preserve' | undefined;
  review?: string | undefined;
}

/** Refusals that can safely cross the node registration boundary without exposing application output. */
export const stackStartRefusals = {
  'infrastructure-review-required': 'Preserved infrastructure requires a successful stack start review; inspect --dry-run --infrastructure preserve',
  'infrastructure-review-changed': 'Stack launch or native infrastructure changed since review; no startup effects were admitted',
  'declarations-refresh-required': 'The recipient requires a topology declaration refresh before it can review the start',
  'receiver-policy-unsupported': 'The enrolled node does not expose the start-policy check. Update its management backend before deploying this release',
  'receiver-admission-unknown': 'The selected node could not confirm the start policy of its registered application allocation',
} as const;

export interface StackStartOptions {
  allowDirty?: boolean;
  release?: string;
  workingTree?: boolean;
  reinstall?: boolean;
  /** Preserve admits only existing verified infrastructure; reconcile authorizes its normal deployment lifecycle. */
  infrastructure?: 'reconcile' | 'preserve';
  /** Required when selecting preserve. Binds the complete read-only review, including native IDs. */
  review?: string;
}
export interface StackStartReview {
  protocol: 1;
  project: string;
  stack: string;
  infrastructure: 'preserve';
  selection?: { release?: string; workingTree?: true; preparedSource?: string; nodeId?: string };
  checkedAt: string;
  digest: string | null;
  targets: Array<{ node: string; infrastructure?: ExistingInfrastructureReview; applicationOnly?: true; reason?: string; refreshDeclarations?: { release?: string } }>;
  deferred: string[];
}

export interface StackStopReview {
  project: string;
  stack: string;
  /** Explicit acknowledgement: applications stop while infrastructure keeps running. */
  keepInfrastructure?: true;
  checkedAt: string;
  /** Present only when every target was inspected. Changes invalidate this review. */
  digest: string | null;
  targets: Array<{
    node: string;
    runtime?: RuntimeStackScope & { revision?: number; phase?: import('./stack-execution.js').StackExecutionPlan['phase'] };
    definitionSha256?: string;
    inventorySha256?: string;
    coldGateway?: true;
    applications?: string[];
    containers?: string[];
    reason?: string;
  }>;
}
export interface InstalledStackResumeResult {
  project: string;
  stack: string;
  operationId: string;
  stopOperationId: string;
  outcome: 'running' | 'partial' | 'unconfirmed';
  nodes: Array<{
    node: string;
    outcome: 'running' | 'failed' | 'unconfirmed' | 'skipped';
    apps?: string[];
    reason?: string;
    observedAt?: string;
  }>;
}

export interface StackStopProgress {
  /** On a refused pre-launch replacement the original physical stop stays authoritative. */
  returnedFrom?: string;
  /** Identifies the reviewed release replacement that requested this stop. */
  deploymentReview?: string;
  /** Binds this local stop to its registration, PostgreSQL databases and retained native container identities. */
  retainedDatabaseSha256?: string;
  /** A cold gateway stop binds only the registered definition and container IDs, never database access. */
  retainedGatewaySha256?: string;
  backupWindow?: { id: string; target: string; expiresAt: string };
  keepInfrastructure?: true;
  intentCommitted?: boolean;
  supersededAt?: string;
  id: string;
  phase: 'preparing' | 'stopping' | 'stopped' | 'failed';
  startedAt: string;
  completedAt?: string;
  error?: string;
  nodes: Array<{ node: string; nodeId?: string; outcome: 'checking' | 'prepared' | 'stopping' | 'stopped' | 'unknown'; operationId?: string; observedAt?: string; reason?: string;
    definition?: string; execution?: { project: string; stack: string; revision: number };
    retainedInventory?: string;
    authority?: { clusterId: string; nodeId: string; epoch: string } }>;
}

/** Fresh operator evidence about a host-local prepared payload, not gateway publication. */
export interface PreparedArtifactVolume {
  binding: string;
  service: string;
  app: string;
  directory: string;
  /** Physical source returned by the verified installer on this execution node. */
  source: string;
  target: string;
  readonly: true;
  releaseId: string;
  manifestSha256: string;
  artifactSha256: string;
}

export interface PlacementRequest extends RuntimeStackScope {
  fromNodeId: string;
  destination: { release: string; prepared: string } | { registered: true };
  previousDeclarationCommit?: string;
}
export interface PlacementReceipt extends RuntimeStackScope {
  preservation?: ReleasePreservation;
  digest: string; generation: number; fromNodeId: string; toNodeId: string; stopId: string; release: string | null;
  registrationChange?: { previous: string; current: string; previousDeclarationCommit: string; currentDeclarationCommit?: string };
  /** Previous source used for the two-way migration comparison. Older selections omit it. */
  migrationBaseline?: { release: string; manifestSha256: string } | { registeredCommit: string };
}

/** Read-only evidence available before stopping a remote allocation. Only a post-stop review can authorize selection. */
export interface PlacementPreflight extends RuntimeStackScope {
  fromNodeId: string;
  toNodeId: string;
  release: string | null;
  registration: string;
  registrationChange?: NonNullable<PlacementReceipt['registrationChange']>;
  sshFingerprint: string;
  source: { definition: string; project: string; stack: string; revision: number };
}

/** Controller-local, administrator-selected input for a single remote replacement. */
export interface RemoteReleaseSourceInput {
  /** Only for an administrator's Files publication. Never switches traffic. */
  stageDirectGateway?: true;
  stageGatewayLua?: true;
  sourceRoot: string;
  storeRoot: string;
  manifestSha256: string;
  declarationsSha256: string;
  nodeId: string;
}
export interface PreparedRemoteReleaseSource {
  protocol: 1;
  /** Read from the reverified manifest on inspection, without changing the durable v1 source digest. */
  omniCommit?: string;
  project: string;
  stack: string;
  release: string;
  manifestSha256: string;
  declarationsSha256: string;
  commit: string;
  nodeId: string;
  sshFingerprint: string;
  digest: string;
}

/** Controller observation of one prepare request. Only a successful admission creates a prepared source. */
export interface RemoteReleasePreparationAttempt extends RuntimeStackScope {
  stageGatewayLua?: true;
  attemptId: string;
  predecessorAttemptId?: string;
  installationReview?: string;
  retryableInstallation?: true;
  /** Eligible only for a read-only examination of the retained installations and gateway. */
  gatewayReviewable?: true;
  /** Proof of the exact paired trees, serving generation and gateway reviewed for a static-only successor. */
  gatewayReview?: string;
  release: string;
  nodeId: string;
  manifestSha256: string;
  startedAt: string;
  finishedAt?: string;
  state: 'checking' | 'prepared' | 'refused' | 'interrupted';
  reason?: string;
  preparedDigest?: string;
  fileTransferId?: string;
  producer?: {
    builtAt?: string;
    gates: Array<Pick<import('../../release/manifest.js').GateOutcome, 'name' | 'status' | 'durationMs'>>;
    logs: string[];
  };
}

export interface GatewayPreparationReviewRequest extends RuntimeStackScope {
  release: string;
  input: RemoteReleaseSourceInput;
  fileTransferId: string;
  predecessorAttemptId: string;
  commit: string;
}

export interface RetryPublishedApplicationsRequest extends GatewayPreparationReviewRequest {
  review: string;
  gatewayReview?: string;
}

export type RemoteReleasePreparationResult = PreparedRemoteReleaseSource & { publication?: { attemptId: string; fileTransferId: string } };

export interface ConfirmServingRelease extends RuntimeStackScope {
  release: string;
  manifestSha256: string;
  nodeId: string;
  /** Additional retained Pipeline journals identified by the deployment administrator. */
  journalRuns?: string[];
}

export interface ReleaseAdmission {
  /** Only an unregistered review may consume its next single-use dispatch. */
  dispatch?: DeploymentDispatch;
  /** File history and producer provenance measured from both immutable release sources. */
  migrationHistory?: ReleaseMigrationHistory;
  /** A whole-stack replacement on its selected recipient. Confirmation requires administrator access. */
  deployment?: RemoteReleaseDeployment;
  deploymentPhase?: RemoteDeploymentPhase;
  /** Installed candidate declarations needed for a preservation review. This is independent of the stop fence. */
  declarations?: 'refresh-required';
  declarationReason?: string;
  /** Only a successful prepare inspection supplies paths. Requires-stop may retain this
   * evidence so an operator can publish immutable assets before quiescing applications.
   * It does not select a release, update a gateway, or authorize any filesystem mutation. */
  preparedArtifactVolumes?: PreparedArtifactVolume[];
  ok: boolean;
  because: string;
  state?: 'missing' | 'unprepared' | 'requires-stop' | 'replacement-unavailable';
}

export interface ReleaseMigrationHistory {
  kind: 'existing-history-changed' | 'added-migrations' | 'provenance-unavailable';
  total: number;
  /** First 20 affected entries. The total counts all distinct differences in the refused direction. */
  entries: string[];
}

export type RemoteDeploymentPhase = 'stopping' | 'stopped' | 'selecting' | 'selected' | 'starting';

/** Last journal checkpoint for the reviewed deployment on this stack's selected recipient. */
export interface StackDeploymentProgress {
  review: string;
  phase: RemoteDeploymentPhase | 'confirmed';
  nodeId: string;
  release: string;
  rollbackRelease: string;
  recoveryRunId?: string;
  stopId?: string;
  /** The selected recipient has not been asked to run application migrations or processes. */
  startRefusal?: 'frontend' | 'installation' | 'gateway';
  /** Available once the target release has a matching selection receipt. */
  manifestSha256?: string;
  /** An error recorded by the stop associated with this deployment. */
  error?: string;
}

/** The native qualification run for a return release that can process post-migration writes. */
export interface DeploymentRecoveryInput {
  release: string;
  runId: string;
  probeCommit: string;
}

export function isDeploymentRecoveryInput(value: unknown): value is DeploymentRecoveryInput {
  if (!value || typeof value !== 'object') return false;
  const input = value as Record<string, unknown>;
  return Object.keys(input).length === 3 && ['release', 'runId', 'probeCommit'].every(key => Object.hasOwn(input, key)) &&
    typeof input['release'] === 'string' && input['release'].trim().length > 0 && typeof input['runId'] === 'string' && input['runId'].trim().length > 0 &&
    typeof input['probeCommit'] === 'string' && /^[a-f0-9]{40}$/.test(input['probeCommit']);
}

export interface PlanRecoveryQualificationRequest extends RuntimeStackScope {
  release: string;
  recoveryRelease: string;
  probeCommit: string;
  qaNodeId: string;
  /** Read immutable issuer copies on the controller before recipient admission. */
  issued?: RecoveryReleaseStores;
}

export interface RecoveryReleaseStore { storeRoot: string; sourceRoot: string; manifestSha256: string }
export interface RecoveryReleaseStores {
  incumbent: RecoveryReleaseStore;
  candidate: RecoveryReleaseStore;
  recovery: RecoveryReleaseStore;
}

export type ReleaseTransition = 'preserve' | 'seamless';

export type ApplicationChange = { add: string } | { returnOf: string };
export interface ApplicationPlan {
  change: ApplicationChange;
  application: string;
  current: string[];
  next: string[];
  rollback: string[];
}

export function isApplicationChange(input: unknown): input is ApplicationChange {
  if (!input || typeof input !== 'object' || Object.keys(input).length !== 1) return false;
  const value = input as Record<string, unknown>;
  return Object.hasOwn(value, 'add')
    ? typeof value['add'] === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value['add'])
    : Object.hasOwn(value, 'returnOf') && typeof value['returnOf'] === 'string' && /^[a-f0-9]{64}$/.test(value['returnOf']);
}

export interface CheckReleaseRequest extends RuntimeStackScope {
  applicationChange?: ApplicationChange;
  release: string;
  infrastructure?: ReleaseTransition;
  prepare?: boolean;
  recovery?: DeploymentRecoveryInput;
}

export interface DeploymentDispatch {
  protocol: 1;
  review: string;
  attempt: number;
}

export interface ReviewedReleaseRequest extends RuntimeStackScope {
  applicationChange?: ApplicationChange;
  release: string;
  infrastructure?: ReleaseTransition;
  review: string;
  recovery?: DeploymentRecoveryInput;
  /** An automatic replay must observe any settled refusal, never retry installation. */
  observeRefusal?: true;
}

/** Same allocation, exact live inventory, two independently verified immutable starts.
 * The application stop is explicit. This proof cannot authorize a traffic handoff. */
export interface DirectGatewayPair {
  mode: 'direct';
  link: string;
  previous: string;
  digest: string;
  sourceGeneration: string;
  sourceTree: string;
  targetTree: string;
}

export interface ReleasePreservation {
  mode: 'applications-only';
  continuity: 'interrupted';
  sourcePlacement: string;
  owner: string;
  inventory: string;
  infrastructure: string;
  forward: string;
  rollback: string;
  direct?: DirectGatewayPair & { previousInfrastructure: string };
  /** An exact stopped return after the gateway retained the incumbent configuration. */
  unchangedGateway?: string;
  gatewayLua?: GatewayLuaPair;
}

/** The proposed route binds an immutable build and a slot. Its actual
 * selection, including listener identities, is verified after startup. */
export interface ReleaseOverlap extends Omit<ReleasePreservation, 'mode' | 'continuity' | 'direct'> {
  mode: 'overlap';
  continuity: 'uninterrupted';
  /** Exact gateway selection including the outgoing process generations.
   * Route digests below exclude those ephemeral IDs so fresh rollback PIDs
   * can reproduce the reviewed inverse mapping. */
  sourceSelection: string;
  previousRoute: string;
  nextRoute: string;
  workerFence: string;
}

export interface RemoteReleaseDeployment extends RuntimeStackScope {
  applicationPlan?: ApplicationPlan;
  preservation?: ReleasePreservation | ReleaseOverlap;
  digest: string;
  nodeId: string;
  release: string;
  prepared: string;
  rollback: { release: string; prepared: string };
  postWriteRecovery?: {
    incumbent: { release: string; prepared: string };
    runId: string;
    proofDigest: string;
    probeCommit: string;
  };
  stop: { digest: string; applications: string[]; containers: string[]; retainedContainers?: string[] };
  previousDeclarationCommit?: string;
  recoveryOf?: string;
  reuseStopId?: string;
}

export function recoveryFromDeployment(review: RemoteReleaseDeployment): DeploymentRecoveryInput | undefined {
  const proof = review.postWriteRecovery;
  return proof && { release: review.rollback.release, runId: proof.runId, probeCommit: proof.probeCommit };
}

export interface SelectedRelease {
  id: string;
  manifestSha256: string;
}

/** A launch observation retained with the recipient's exact selected placement. */
export interface StackLaunchConfirmation extends SelectedRelease {
  nodeId: string;
  node: string;
  confirmedAt: string;
  startAfter?: string;
  journalRuns?: string[];
  observedAt: string | null;
  apps: Array<{ name: string; handle: string; generation: string; pid: number | null; health: StackHealthObservation['status'] }>;
}

export interface ReleaseLaunchScope extends RuntimeStackScope, SelectedRelease {
  nodeId: string;
}

export interface ReleaseLaunchAttempts extends ReleaseLaunchScope {
  beforeId?: string;
}

export interface ReleaseLaunchAttempt {
  id: string;
  at: string;
  outcome: string;
  message?: string;
  manifestVerified: boolean;
}

/** Owner measurement time survives cache hits and repeated stack observations. */
export interface FailedReadinessProbe { probe: string; measuredAt: number }

/** Application health is an observation, separate from process lifecycle and start prerequisites. */
export interface StackHealthObservation {
  status: 'healthy' | 'degraded' | 'unhealthy' | 'unknown' | 'not-running';
  observedAt: string | null;
  apps: Array<{
    name: string;
    node: string;
    /** Set only when a health response names the observed process generation. */
    generation?: string;
    status: StackHealthObservation['status'];
    checks: Array<{ name: string; status: string; message?: string }>;
    failedProbes?: FailedReadinessProbe[];
  }>;
}

export interface IStackInfo {
  /** Durable authority for subsequent starts, including automatic resumes. */
  infrastructureMode?: 'reconcile' | 'preserve';
  /** Stored preserve authority; a null review cannot authorize an automatic boot. */
  infrastructureReview?: string | null;
  sourceRenewals?: import('../../../bin/source-renewal.js').SourceRenewal[];
  health?: StackHealthObservation;
  /** Desired release for the next local launch. Runtime evidence is reported separately. */
  selectedRelease?: SelectedRelease;
  launchConfirmation?: StackLaunchConfirmation;
  /** Last explicit recovery of the applications retained by their process owners. */
  resumeOperation?: InstalledStackResumeResult | undefined;
  /** Last durable stop operation; failures and unreachable peers remain visible. */
  stopOperation?: StackStopProgress | undefined;
  deploymentOperation?: StackDeploymentProgress;
  /** Execution/history identity, which can predate this stack's public project/name. */
  runtimeScope?: RuntimeStackScope;
  /** Stack name (e.g., 'dev', 'test', 'prod') */
  name: string;
  /** Stack deployment type */
  type: 'local' | 'remote' | 'cluster';
  /** Current runtime status */
  status: StackStatus;
  /** Stack configuration */
  config: IStackConfig;
  /** Nodes participating in this stack (remote/cluster) */
  nodes: IStackNodeStatus[];
  /** Apps running in this stack */
  apps: IStackAppStatus[];
  /** Infrastructure services provisioned for this stack */
  infrastructure: IStackInfraStatus;
  /** Node-qualified observations. Missing peers are retained as unknown placements. */
  placements?: IStackPlacement[];
  /** Port range allocated to this stack */
  portRange: { start: number; end: number } | null;
  /**
   * When this stack's applications started, as the machine that runs them
   * says: this daemon for a local stack; for a remote or cluster stack, the
   * nodes — the start of the longest-running app they report online. `null`
   * when that is not known (no node answered, or none runs an app of it):
   * a start time is never made up from this master's memory.
   */
  startedAt: string | null;
  /** Milliseconds since `startedAt` (0 when that is `null`) */
  uptime: number;
  /**
   * When THIS master took charge of a remote or cluster stack: deployed it,
   * or attached to it after its own restart. Not when the stack started —
   * see `startedAt`. `null` for a local stack, and for one this master has
   * neither deployed nor attached.
   */
  attachedAt: string | null;
  /**
   * Unavailable resources and observed causes. Local observations include app
   * launch failures, blocked dependencies and stack-owned infrastructure.
   * Remote start replies include skipped nodes and unavailable infrastructure.
   */
  notUp?: string[];
}

export interface IStackNodeStatus {
  /** Node host */
  host: string;
  /** Node port */
  port: number;
  /** Node role */
  role: string;
  /** Node label */
  label: string | null;
  /** Daemon role on this node */
  daemonRole: DaemonRole;
  /** Whether the node's daemon is reachable */
  connected: boolean;
  /** Last heartbeat timestamp */
  lastSeen: number | null;
  /** Sync status (for slave nodes) */
  syncStatus: ISyncStatus | null;
}

/**
 * Sync status for a slave daemon.
 * Tracks local buffer state and last successful sync to master.
 */
export interface ReplicationEvidence {
  /** Scope of the durable evidence. No guarantee is inferred before this epoch. */
  epoch: string;
  since: string;
  firstTrackedId: string;
  producedThrough: string;
  /** Includes discards and evictions; this is not proof of delivery. */
  releasedThrough: string;
  /** Contiguous, durable master receipts starting at firstTrackedId. */
  committedThrough: string;
  committedRows: number;
  discardedRows: number;
  unverifiedRows: number;
  evictedRows: number;
  lastCommittedAt: number | null;
  lastLossAt: number | null;
  /** Later verification/restoration, distinct from the original delivery acknowledgement. */
  reconciliation?: {
    verifiedRows: number;
    restoredRows: number;
    lastReconciledAt: string | null;
    scope: 'source' | 'master';
  };
}

/** A bounded audit of retained sources; never implies coverage before firstAt. */
export interface HistoryCoverage {
  sourceId: string;
  category: 'metrics' | 'logs';
  status: 'partial' | 'verified';
  expectedRows: number;
  processedRows: number;
  presentRows: number;
  restoredRows: number;
  /** Missing from the live table after configured retention; source archive remains. */
  expiredRows: number;
  firstAt: string;
  lastAt: string;
  verifiedAt: string | null;
  precision: 'original' | 'millisecond';
  gaps: Array<{
    reason: string;
    from: string | null;
    to: string | null;
    rows: number | null;
    /** A separate committed source proof; the original audit is retained. */
    resolution?: { sourceId: string; explanation: string; verifiedAt: string };
  }>;
}

/** Differences between two authenticated observations of one source epoch. */
export interface ReplicationWindow {
  elapsedMs: number;
  produced: number;
  committed: number;
  pendingDelta: number;
  discarded: number;
  evicted: number;
  unverified: number;
}

export interface ISyncStatus {
  /** Legacy reverse-channel indicator. Pull connectivity is observed by the controller. */
  connected: boolean;
  /** Last successful sync timestamp. Advanced by `ackDrained` — the pull path. */
  lastSyncAt: number | null;
  /** Number of buffered items pending sync. Counted from `sync_buffer`. */
  pendingItems: number;
  /** Age of the oldest pending row, measured on the node (no clock skew). Absent on older nodes. */
  oldestPendingAgeMs?: number | null;
  /** Age of the last actual acknowledgement, measured on the node. */
  lastSyncAgeMs?: number | null;
  /** Actual rows acknowledged per second over the last 60 seconds, including idle time. */
  deliveryRatePerSecond?: number;
  /** Computed by the controller from heartbeats. A release alone does not prove delivery. */
  deliveryWindow?: ReplicationWindow;
  /** Pending payload bytes (UTF-8), measured on new nodes; older nodes estimate it. */
  bufferSize: number;
  bufferSizeAccuracy?: 'measured';
  /** All retained payload bytes, including released records awaiting cleanup. */
  retainedBufferSize?: number;
  /** Durable receipts and explicit gaps; absent on peers without evidence tracking. */
  evidence?: ReplicationEvidence;
  /** A failed reconciliation-history read must not disappear behind healthy transport. */
  reconciliationError?: string;
  /** Earlier source coverage is independent of the current receipt frontier. */
  history?: HistoryCoverage[];
  /** Legacy reverse-channel error. The master exposes pull failures through mesh diagnostics. */
  lastError: string | null;
  /** Legacy reverse-channel retry count. */
  failedAttempts: number;
}

export interface IStackAppStatus {
  watch?: import('./services.js').SourceWatchReading;
  /** Observed health of all physical replicas, independent of process status. */
  health?: StackHealthObservation['status'];
  release?: import('../../config/types.js').RuntimeReleaseEvidence;
  /** Owner's launch generation for a single observed replica; absent on older owners. */
  generation?: string;
  /** App name */
  name: string;
  /** Namespaced handle key: project/stack/app */
  handleKey: string;
  /** Current status */
  status: AppStatus | 'degraded' | 'unknown';
  /** Main PID, or null when stopped or no single process represents the application. */
  pid: number | null;
  /** Number of instances */
  instances: number;
  /** Uptime in ms */
  uptime: number;
  /** Restarts since the app was first started — a crash loop shows up here. */
  restarts: number;
  /** CPU percentage, 0 when not running or not yet sampled. */
  cpu: number;
  /** Resident memory in bytes, 0 when not running or not yet sampled. */
  memory: number;
  /** HTTP port the app listens on, null when it has no HTTP transport. */
  port: number | null;
}

/**
 * One deployment of an app, as `getProjectApps` lists them: an app that two
 * stacks run appears twice, once with each stack.
 */
export interface IProjectAppStatus extends IStackAppStatus {
  /** The stack this deployment belongs to. */
  stack: string;
  /** Where that stack runs — only a `local` stack's apps are this daemon's own. */
  stackType: IStackInfo['type'];
}

export interface IStackInfraStatus {
  /** Whether infrastructure is provisioned and healthy */
  ready: boolean;
  preservationIssues?: import('../../infrastructure/types.js').InfrastructureState['preservationIssues'];
  /** Individual service statuses */
  services: Record<
    string,
    {
      status: 'running' | 'stopped' | 'error';
      /** Docker lifecycle, separate from the service verdict and setup. */
      nativeStatus?: import('../../infrastructure/types.js').ContainerStatus;
      containerName: string;
      port: number | null;
      service?: string;
      nodeKey?: string;
      containerId?: string;
      image?: string;
      health?: 'healthy' | 'unhealthy' | 'starting' | 'none';
      /** Docker's start of this container incarnation, when reporting a completed probe. */
      startedAt?: string;
      /** Last observed completion. It can differ from aggregate health and be repeated across polls. */
      healthCheck?: { completedAt: string; exitCode: number };
      provisioning?: 'pending' | 'ready' | 'failed';
      error?: string;
      ports?: Record<string, number>;
      app?: string;
    }
  >;
}

/** One node's observations, distinct from the desired placement in config.nodes. */
export interface IStackPlacement {
  nodeKey: string;
  host: string;
  port: number;
  label: string | null;
  observedAt: string | null;
  appsObserved: boolean;
  infrastructureObserved: boolean;
  apps: Array<{
    name: string;
    expected: boolean;
    /** Null means absent on an answering node, unknown on a non-answering node. */
    process: import('../../config/types.js').ProcessInfoDto | null;
  }>;
  infrastructure: IStackInfraStatus | null;
  /** Safe source-level reasons, with no credentials or launch environment. */
  errors: string[];
}

// =============================================================================
// Stack Runtime (detailed runtime state for a stack)
// =============================================================================

export interface StackRuntime {
  health?: StackHealthObservation;
  /** Stack name */
  name: string;
  /** Stack type */
  type: 'local' | 'remote' | 'cluster';
  /** Current status */
  status: StackStatus;
  /** Current unavailable applications and bounded evidence from the last start, as in IStackInfo. */
  notUp?: string[];
  /** Total apps */
  totalApps: number;
  /** Online apps */
  onlineApps: number;
  /** Total nodes (1 for local) */
  totalNodes: number;
  /** Connected nodes */
  connectedNodes: number;
  /** Aggregate CPU across all apps in this stack */
  totalCpu: number;
  /** Aggregate memory across all apps in this stack */
  totalMemory: number;
  /** Sync status summary (for remote/cluster stacks) */
  syncSummary: {
    /** Total slave nodes */
    totalSlaves: number;
    /** Slaves currently syncing successfully */
    syncedSlaves: number;
    /** Total pending items across all slaves */
    totalPending: number;
  } | null;
}

// =============================================================================
// Project Requirements (from static analysis)
// =============================================================================

export interface IProjectRequirements {
  /** Per-app infrastructure requirements */
  apps: Record<
    string,
    {
      postgres: boolean;
      redis: boolean;
      s3: boolean;
      discovery: boolean;
      notifications: boolean;
      custom: string[];
    }
  >;
  /** Aggregated: does any app need postgres? */
  needsPostgres: boolean;
  /** Aggregated: does any app need redis? */
  needsRedis: boolean;
  /** Aggregated: does any app need S3? */
  needsS3: boolean;
}

/** A stack's maintenance lock, as its gateway answers `/_/maintenance`. */
export interface StackMaintenanceRequest {
  action: 'status' | 'on' | 'off' | 'review' | 'hold' | 'verify' | 'release';
  minutes?: number | undefined;
  userHold?: string | undefined;
}

interface UserMaintenanceSite {
  project: string;
  stack: string;
  prefix: string;
  db: number;
  redis: { id: string; startedAt: string };
  gateway: { id: string; startedAt: string };
}

/** Wire shape only. The operator validates the full receipt before use. */
export interface UserMaintenanceReceipt {
  review: string;
  baseline: { bootId: string; site: UserMaintenanceSite };
  state: 'ready' | 'held' | 'released';
  maintenance?: {
    protocol: 1;
    bootId: string;
    notBefore: number;
    expiresAt: number;
    sites: Array<UserMaintenanceSite & { holdReview: string }>;
  } | undefined;
}

export interface IStackMaintenance {
  userHold?: UserMaintenanceReceipt;
  where: string;
  /** SHA-256 of this manual hold on creation only. Recheck actual ownership at dispatch. */
  holdReview?: string;
  active: boolean;
  reason: string | null;
  message: string | null;
  endsAt: number | null;
  retryAfter: number | null;
  notice: { startsAt: number; startsIn: number; reason: string; message: string | null } | null;
}

/** Configured dependencies, never a claim that a live socket is connected. */
export interface ProjectDependency {
  project: string;
  stack: string;
  app: string;
  targetApp?: string;
  service?: string;
  host?: string;
  port?: number;
  /** Configuration key establishing this relationship, without its value. */
  via: string;
  evidence: 'configuration' | 'declaration';
}
export interface ProjectTopology {
  version: 1;
  generatedAt: string;
  dependencies: ProjectDependency[];
  /** Snapshot provenance. Captured declarations do not assert live traffic or connection health. */
  coverage?: Array<{ project: string; stack: string; app: string;
    source: 'entry' | 'launch' | 'snapshot' | 'memory' | 'missing'; capturedAt?: string }>;
  /** Canonical ownership of unchanged runtime/history namespaces. */
  scopes?: Array<{ project: string; stack: string; runtimeProject: string; runtimeStack: string }>;
  /** Missing definitions/configuration are explicit; a partial graph is not a complete census. */
  warnings: Array<{ project: string; stack?: string; app?: string; reason: string }>;
}

export interface TopologyMetadataRefresh {
  refreshed: number;
  failures: Array<{ project: string; app: string; reason: string }>;
}
/** Independently reviewed database history and ordered, complete target delta. */
export interface ReleaseMigrationLedger {
  program: string;
  app: string;
  service: string;
  database: string;
  executed: Array<{ name: string; checksum: string }>;
  pending: Array<{ name: string; checksum: string }>;
}
/** Package files describe declared sources, never the current SQL ledger. */
export interface ReleaseMigrationProgram {
  program: string;
  app: string;
  service: string;
  database: string;
  producerRelease: string;
  producerCommit: string;
  programSha256: string;
  sourceHistorySha256: string;
  addedFiles: Array<{ path: string; sha256: string }>;
}
/** Path hashes identify the owner's verified mounts without publishing host paths. */
export interface MigrationGatewayTransition {
  container: string;
  containerId: string;
  binding: string;
  app: string;
  readonly: true;
  targetSha256: string;
  from: MigrationGatewaySource;
  to: MigrationGatewaySource;
  activationAuthorized: false;
}
interface MigrationGatewaySource {
  releaseId: string;
  manifestSha256: string;
  artifactSha256: string;
  sourceSha256: string;
}
/** Resolved credentials stay inside the controller. No infrastructure effects
 * or application start are authorized by a migration review. */
export interface StackMigrationReview {
  protocol: 1;
  project: string;
  stack: string;
  app?: string;
  /** The migration program belongs to this prepared release. The selected release still owns the live bindings. */
  release?: SelectedRelease & {
    commit: string;
    selected: SelectedRelease & { revision: number };
    /** Null only when both definitions and all prepared mounts match. */
    gatewayTransition: MigrationGatewayTransition | null;
    programs: ReleaseMigrationProgram[];
    ledgers: ReleaseMigrationLedger[];
  };
  /** Only the migration endpoint is isolated. The backup outcome is still unknown. */
  retiredBackup?: { id: string; revision: number; evidenceSha256: string };
  digest: string | null;
  stopped: boolean;
  reason?: string;
  targets: Array<{ app: string; service: string; database: string; mode: 'script' | 'config'; program: string; sourceSha256: string }>;
}
export interface StackMigrationRequest {
  project: string;
  stack: string;
  app?: string;
  release?: string;
  ledgers?: ReleaseMigrationLedger[];
  review: string;
  operationId: string;
}
