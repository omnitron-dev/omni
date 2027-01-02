import type { DaemonStatusDto, IAppDefinition, IEcosystemAppEntry, IEcosystemConfig, IStackConfig, ProcessInfoDto } from '../../config/types.js';
import type { IProjectInfo, IStackInfo, SelectedRelease, StackRevalidation, StackStartReview } from './project.js';
import type { StackExecutionScope } from './stack-execution.js';
import type { OperationReceipt } from './execution-operations.js';
import { emptySystemIntent } from '../system-preview.js';

/** Scope of the platform service supervising the runtime. */
export type ServiceScope = 'user' | 'system';

/** Controller-selected, installed on a recipient without a local selector. */
export interface ManagedReleasePin {
  origin: StackExecutionScope;
  release: SelectedRelease;
  applications: Array<{ name: string; artifactSha256: string; treeSha256: string }>;
}

export interface RuntimeRestartScope extends StackExecutionScope {
  managed?: ManagedReleasePin;
}

/** The definitions retained for the next start of this stack. */
export interface RuntimeRestartStack extends StackExecutionScope {
  path: string;
  registeredAt: string;
  definition: IStackConfig;
  selection: SelectedRelease | null;
  environment: Record<string, Record<string, string>>;
  declarations: Array<[string, IAppDefinition]>;
  entries: IEcosystemAppEntry[];
  launches: IEcosystemAppEntry[];
  /** Original physical installation receipts indexed by the exact managed launch. */
  managedReceipts?: Record<string, string>;
  review: StackStartReview;
}

export interface RuntimeRestartConfiguration {
  protocol: 1;
  registryDigest: string;
  ownerId: string;
  inventoryDigest: string;
  watchConfig: IEcosystemConfig;
  projects: Array<[string, { config: IEcosystemConfig; loadedAt: number }]>;
  stacks: RuntimeRestartStack[];
}

export interface DarwinReconciliationScope {
  platform: 'darwin';
  domain: string;
  bootSession: string;
  processGroups: number[];
}

/** Read-only next-start intent. It is not a recovery or shutdown certificate. */
export interface RuntimeRestartReview {
  configuration: RuntimeRestartConfiguration;
  backups: OperationReceipt[];
}

export interface RuntimeRestartPrepareRequest {
  planDigest: string;
  stacks: RuntimeRestartScope[];
  configurationSha256: string;
  backups: OperationReceipt[];
}

export interface RuntimeRestartReleaseRequest {
  planDigest: string;
}

export type RuntimeUpdateSelection =
  | { kind: 'unreported' }
  | { kind: 'working-tree' }
  | ({ kind: 'release' } & SelectedRelease);

export interface RuntimeUpdateApplication {
  name: string;
  handleKey: string;
  status: IStackInfo['apps'][number]['status'];
  generation: string | null;
  pid: number | null;
  health: 'healthy' | 'degraded' | 'unhealthy' | 'unknown' | 'absent';
  release: SelectedRelease | null;
}

export interface RuntimeUpdateStack extends StackExecutionScope {
  runtimeScope: StackExecutionScope;
  managedOrigin?: StackExecutionScope;
  path: string;
  enabled: boolean;
  status: IStackInfo['status'];
  infrastructureMode: 'preserve' | 'reconcile' | null;
  infrastructureReview: string | null;
  sourceRenewals?: import('../../../bin/source-renewal.js').SourceRenewal[];
  selection: RuntimeUpdateSelection;
  apps: RuntimeUpdateApplication[];
}

export interface ReviewedRuntimeUpdateStack extends RuntimeUpdateStack {
  savedSelection: RuntimeUpdateSelection;
  startReview: string;
  /** A new checkout measurement for read-only SDK status, never launch authority. */
  registrySdk?: RuntimeRegistrySdk;
  /** Only a native generation changed. Both launch digests are explicitly reviewed. */
  preservationRenewal?: RuntimePreservationRenewal;
}

export type RuntimeRegistrySdk = import('../../../bin/sdk.js').RuntimeRegistrySdk;

export type RuntimePreservationRenewal = Pick<StackRevalidation, 'previous' | 'current' | 'savedStart' | 'currentStart' | 'containers'> & {
  /** Controller wait policy only. Both native receipts still include their original declarations. */
  startupWait?: { name: string; previousMs: number; currentMs: number };
};

export interface RuntimeUpdateExcludedStack extends StackExecutionScope {
  reason: 'remote' | 'disabled';
}

export interface LocalRuntimeInventory {
  targets: RuntimeUpdateStack[];
  excluded: RuntimeUpdateExcludedStack[];
}

export interface RuntimeUpdateOwner {
  ownerId: string;
  ownerPid: number;
  ownerLifetime: string;
}

export interface RuntimeCompilerIdentity {
  pid: number;
  lifetime: string;
  packageIndex: number;
  version: string;
  sha256: string;
}

/** A direct application subprocess. Raw arguments never enter a receipt. */
export interface RuntimeApplicationChild {
  handleKey: string;
  generation: string;
  parentPid: number;
  parentLifetime: string;
  pid: number;
  lifetime: string;
  executable: string;
  sha256: string;
  commandSha256: string;
  argumentsSha256: string;
}

export interface RuntimeUpdateIdentity extends RuntimeUpdateOwner {
  backend: string;
  owner: string;
  guardian: string;
  backendCommit: string;
  ownerCommit: string;
  scope: ServiceScope;
  guardianPid: number;
  backendPid: number;
  revision: number;
  retiredPids: number[];
  /** Sealed Linux compiler children are distinct from applications and supervisors. */
  applicationChildren?: RuntimeApplicationChild[];
  ownerCompilers?: RuntimeCompilerIdentity[];
  backendCompilers?: RuntimeCompilerIdentity[];
  /** Protocol 1 owner snapshot at review. Older receipts record only the PIDs. */
  processInventory?: { epoch: number; digest: string };
}

/** An empty candidate owner can outlive a backend which never became ready.
 * Absence is explicit: no invented backend PID or serving build is recorded. */
export interface NativeEmptyRuntimeIdentity extends Omit<RuntimeUpdateIdentity, 'backendPid' | 'backendCommit'> {
  observation: 'native-empty-owner';
  /** Immutable evidence for the first candidate controller that exited before certifying recovery. */
  startupEvidence?: string;
  backendPid: null;
  backendCommit: null;
  guardianLifetime: string;
  native: DarwinReconciliationScope;
}

export type RuntimeUpdateRetiringIdentity = RuntimeUpdateIdentity | NativeEmptyRuntimeIdentity;

export interface RuntimeUpdateReference {
  artifact: string;
  commit: string;
}

/** Verified local execution paths, resolved from the installed artifact identity. */
export interface VerifiedRuntimeReference extends RuntimeUpdateReference {
  directory: string;
  node: string;
  cli: string;
  nodeVersion: string;
  platform: string;
  arch: string;
}

export interface RuntimeUpdateInfrastructure {
  schemaScope: 'node' | 'enrolled-node' | 'all';
  coldStackAdmissionProtocol?: 1;
  runtimeRestartProtocol?: 1;
  digest: string;
  containers: Array<{ name: string; id: string }>;
  database: string | null;
}

export interface RuntimeUpdateWatch {
  name: string;
  directory: string;
}

export interface RuntimeConsoleConfigIdentity {
  device: string;
  inode: string;
  sha256: string;
}

/** An independently accepted immutable project has no package-release selection. */
export interface SystemPairProject {
  stack: string;
  path: string;
  directory: string;
  registeredDirectory: string;
  artifact: string;
  manifestSha256: string;
  deliverySha256: string;
  definitionSha256: string;
  acceptanceSha256: string;
}

/** A distinct, once-only boot following an externally replaced, empty system pair.
 * The predecessor remains a refusal. Its original launch inputs never change. */
export interface ForwardBoot extends RuntimeUpdateOwner {
  predecessor: string;
  receiptSha256: string;
  operatorSha256: string;
  lifecycleSha256: string;
  registrySha256: string;
  priorOwner: RuntimeUpdateOwner;
  guardianPid: number;
  guardianLifetime: string;
  fenceSha256: string;
  unclaimedEpoch: number;
}

export interface RuntimeUpdatePlan {
  protocol: 1;
  /** Linux verifies both original release declarations. The rollback boots the original backend directly. */
  systemPair?: {
    hostReview: string;
    nativeReview: string;
    residentReview: string;
    /** The service-account worker retains approved release stops inside the
     * cold digest. System-manager operators keep their own independent copy. */
    userStops?: Array<{ stack: string; revision: number; digest: string; definitionSha256: string; managed?: ManagedReleasePin }>;
    restartSha256: string;
    intentSha256: string;
    /** Cold A/A/A to C/C/C. The candidate consumes the private launch snapshot.
     * The return boots the original backend from the reviewed registration. */
    direct?: true;
    /** A dedicated node has no application batch to admit on either boot. */
    emptySystem?: true;
    forwardBoot?: ForwardBoot;
    projects?: SystemPairProject[];
  };
  /** A former create can arrive late. A new attempt must have its own immutable Docker name. */
  retryAfter?: string;
  stackAdmissionProtocol?: 1;
  /** Native incumbent and binding reviewed before allocating its successor. Absent on older plans. */
  consolePublication?: { containerId: string; address: string; port: number; configuration: RuntimeConsoleConfigIdentity };
  /** Stopped candidate observed before this plan was captured. Bound by the plan digest. */
  consoleReservation?: { reservation: string; creation: string; containerId: string };
  /** Private effective definitions; never contains environment values in the public plan. */
  configuration?: { sha256: string; basis: 'retained-next-start' };
  /** Only these reviewed, locally owned attempts may be cancelled before shutdown. */
  backupOperations: OperationReceipt[];
  instance: string;
  target: RuntimeUpdateReference;
  before: RuntimeUpdateIdentity & { console: string | null; consoleCommit: string | null };
  stacks: ReviewedRuntimeUpdateStack[];
  excluded: RuntimeUpdateExcludedStack[];
  watches: RuntimeUpdateWatch[];
  infrastructure: RuntimeUpdateInfrastructure;
}

/** A stack admission receipt would instruct even the returning controller to
 * boot a registered stack. Only a direct, demonstrably vacant system may
 * omit it. Both private restart reviews and their admission still apply. */
export function emptySystemPair(plan: RuntimeUpdatePlan): boolean {
  const { systemPair: pair, before, infrastructure } = plan;
  const empty = (items: unknown) => Array.isArray(items) && items.length === 0;
  return pair?.emptySystem === true && pair.direct === true && pair.forwardBoot === undefined &&
    pair.projects === undefined && pair.userStops === undefined && plan.configuration === undefined &&
    before.scope === 'system' && before.owner === before.guardian && before.owner === before.backend &&
    before.ownerCommit === before.backendCommit && before.owner !== plan.target.artifact &&
    before.ownerCommit !== plan.target.commit && before.console === null && before.consoleCommit === null &&
    before.applicationChildren === undefined && before.ownerCompilers === undefined && before.backendCompilers === undefined &&
    before.retiredPids.length === 2 && before.retiredPids.includes(before.backendPid) && before.retiredPids.includes(before.guardianPid) &&
    plan.consolePublication === undefined && plan.consoleReservation === undefined && plan.stackAdmissionProtocol === undefined &&
    empty(plan.stacks) && empty(plan.excluded) && empty(plan.watches) && empty(plan.backupOperations) &&
    infrastructure.coldStackAdmissionProtocol === 1 && infrastructure.runtimeRestartProtocol === 1 &&
    infrastructure.schemaScope === 'node' && infrastructure.database === null && empty(infrastructure.containers) &&
    infrastructure.digest === emptySystemIntent;
}

/** Direct cold replacement relocates the installed launches on C. A always
 * boots its original registered paths on return, including older A builds
 * that predate the direct route. The retained-handoff protocol instead
 * starts C as backend in both directions. Never conflate these authorities. */
export function directPairConfiguration(plan: RuntimeUpdatePlan): string | undefined {
  const pair = plan.systemPair;
  if (pair?.direct === undefined && pair?.emptySystem === undefined) return undefined;
  const { before, target, infrastructure } = plan;
  if (pair?.direct !== true || pair.forwardBoot !== undefined || plan.configuration !== undefined ||
      plan.protocol !== 1 || (pair.emptySystem === undefined ? plan.stackAdmissionProtocol !== 1 || !plan.stacks.length : !emptySystemPair(plan)) ||
      infrastructure.coldStackAdmissionProtocol !== 1 || infrastructure.runtimeRestartProtocol !== 1 ||
      before.scope !== 'system' || before.owner !== before.guardian || before.owner !== before.backend ||
      before.ownerCommit !== before.backendCommit || before.owner === target.artifact || before.ownerCommit === target.commit ||
      ![before.owner, target.artifact, pair.nativeReview, pair.residentReview, pair.hostReview, pair.intentSha256, pair.restartSha256]
        .every(value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)) ||
      ![before.ownerCommit, target.commit].every(value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)) ||
      !Number.isSafeInteger(before.revision) || before.revision < 1 || before.revision > Number.MAX_SAFE_INTEGER - 2 ||
      before.console !== null || before.consoleCommit !== null || plan.consolePublication || plan.consoleReservation ||
      plan.watches.length || plan.backupOperations.length || plan.stacks.some(stack => stack.preservationRenewal))
    throw Error('Invalid direct system pair restart authority');
  return pair.restartSha256;
}

/** Both the cold starter and its independent observer use the artifact selected by the review. */
export function reviewedRuntimeConsole(plan: RuntimeUpdatePlan, direction: 'target' | 'previous'): RuntimeUpdateReference | null {
  const { console: artifact, consoleCommit: commit } = plan.before;
  if (artifact === null && commit === null) return null;
  if (typeof artifact !== 'string' || !/^[a-f0-9]{64}$/.test(artifact) ||
      typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit) ||
      !/^[a-f0-9]{64}$/.test(plan.target.artifact) || !/^[a-f0-9]{40}$/.test(plan.target.commit))
    throw Error('Invalid reviewed Console artifact or build');
  return direction === 'target' ? plan.target : { artifact, commit };
}

export interface PreparedRuntimeUpdate {
  protocol: 1;
  digest: string;
  plan: RuntimeUpdatePlan;
}

export type RuntimeUpdatePhase = 'draining' | 'aborted' | 'stopping' | 'starting' | 'verifying' | 'accepted' | 'failed'
  | 'stopping-candidate' | 'restoring' | 'rolled-back' | 'recovery-required';

export const RUNTIME_UPDATE_TERMINAL_PHASES = ['accepted', 'rolled-back', 'aborted'] as const satisfies readonly RuntimeUpdatePhase[];

export interface RuntimeUpdateAcceptance {
  backend: string;
  owner: string;
  guardian: string;
  ownerId: string;
  console: { artifact: string | null; commit: string | null };
  stacks: Array<StackExecutionScope & {
    selection: RuntimeUpdateSelection;
    registrySdk?: RuntimeRegistrySdk;
    apps: Array<Pick<RuntimeUpdateApplication, 'handleKey' | 'generation' | 'health' | 'release'>>;
  }>;
  watches: RuntimeUpdateWatch[];
}

export interface RuntimeUpdateReceipt extends PreparedRuntimeUpdate {
  phase: RuntimeUpdatePhase;
  updatedAt: string;
  /** Lower grades actually reported by still-serving generations immediately before the handoff. */
  preflightHealth?: Array<{ handleKey: string; reviewed: RuntimeUpdateApplication['health']; observed: RuntimeUpdateApplication['health'] }>;
  /** First UTC entry recorded for each phase. Older attempts may have only partial timing. */
  phaseEnteredAt?: Partial<Record<RuntimeUpdatePhase, string>>;
  /** Set before contacting the serving daemon after a reviewed Console has been allocated. */
  admissionRequestedAt?: string;
  consoleAllocation?: Partial<Record<'target' | 'previous', { startedAt: string; readyAt?: string; creation?: string }>>;
  /** The update was aborted before admission. Only cleanup of this stopped allocation is allowed. */
  consoleCleanup?: { creation: string; completedAt?: string };
  rollbackOwner?: RuntimeUpdateRetiringIdentity;
  restoreAttempted?: true;
  /** Existing guardian transaction, retained before its first effect. */
  restoreGuardian?: { file: string; intentSha256: string };
  acceptance?: RuntimeUpdateAcceptance;
  error?: string;
  recoveryError?: string;
}

/** Local CLI projection. The daemon's HTTP API cannot authorize a host update. */
export interface RuntimeUpdateStatus {
  prepared: PreparedRuntimeUpdate | null;
  receipt: RuntimeUpdateReceipt | null;
  runtime: VerifiedRuntimeReference | null;
}

export interface RuntimeUpdateStatusObservation extends Pick<DaemonStatusDto, 'execution' | 'build' | 'pid'> {
  appsTotal: number;
  appsOnline: number;
  apps: ProcessInfoDto[];
}

export interface RuntimeUpdateProjectObservation {
  online: boolean;
  projects: IProjectInfo[];
}

export interface RuntimeUpdateStackObservation {
  project: string;
  path: string;
  stacks: IStackInfo[];
}
