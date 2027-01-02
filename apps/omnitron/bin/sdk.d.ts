export interface DevelopmentSdkStatus {
  mode: 'development' | 'registry' | 'vendored';
  verifiedImports: number;
  projectCommit?: string;
  frameworkCommit?: string;
  source?: string;
  distributionLock?: 'present' | 'absent' | 'manager-only';
  distributionLockChanged?: boolean;
  consumerProfileChanged?: boolean | null;
  transition?: { id: string; phase: 'committed' | 'restored' | 'superseded'; source: string;
    adoption?: { review: string; launch: 'unconfirmed'; history: string } };
  build?: { status: 'current'; packages: string[] };
  refresh?: { stack: string; confirmed: string[]; inactive: string[]; optedOut: string[]; unaffected: string[]; suspended?: string[];
    evidence?: RegistryStackEvidence | { kind: 'local-sync'; ownerId: string; epoch: number; updates: string[];
      chainSha256: string; registrySdk?: RuntimeRegistrySdk } };
}
export interface DevelopmentSdkProfile {
  schema: 1;
  root: string;
  source: string;
  links: Record<string, string>;
  lockSha256?: string | null;
  versions?: Record<string, string>;
  inputSha256?: string;
}
export interface MigrationSdkInspection {
  root: string;
  source: string | null;
  bindings: Readonly<Record<string, string>>;
  workspaces: import('./sdk-operation.js').SdkWorkspaceIdentity[];
  inputsSha256: string;
}
export type { MigrationSdkReference, MigrationSdkHold, SdkWorkspaceIdentity } from './sdk-operation.js';
export { releaseTerminalMigrationSdk } from './sdk-operation.js';
export function inspectMigrationSdk(projectDirectory: string): Promise<MigrationSdkInspection>;
export interface RuntimeRegistrySdk {
  protocol: 1;
  registeredPath: string;
  root: string;
  revision: string;
  tree: string;
  stop: string;
  transition: string;
  review: string;
  attemptSha256: string;
  lock: string;
  inputs: string;
  release: string;
  framework: string;
  imports: number;
  /** Pinned only by a reviewed local update that takes over a changed preserve start. */
  scopedReview?: { startReview: string; digest: string };
}
export interface RegistryStackEvidence {
  kind: 'stack-reattest';
  ownerId: string;
  epoch: number;
  registrySdk: RuntimeRegistrySdk;
  review: string;
  updates: [string];
}
export function reattestRegistrySdk(projectDirectory: string, stack: string, revision: string,
  options?: { check?: boolean; review?: string }): Promise<{
    state: 'reviewed' | 'accepted'; digest: string; revision: string; stack: string;
    confirmed: string[]; evidence: RegistryStackEvidence;
  }>;
export function retainedStopId(stop?: {
  id: string; phase: string; intentCommitted?: boolean; keepInfrastructure?: true; supersededAt?: string;
  startedAt: string; completedAt?: string; error?: string;
}): string | undefined;
export function inspectRuntimeRegistrySdk(registeredPath: string, target: {
  project: string; stack: string; path: string; runtimeScope: { project: string; stack: string };
  registrySdk?: RuntimeRegistrySdk;
  startReview: string; infrastructureReview: string | null; infrastructureMode: string | null;
  selection: { kind: string }; savedSelection: { kind: string }; preservationRenewal?: unknown;
  apps: readonly { handleKey: string; name: string; generation?: string | null; pid?: number | null }[];
}, stopId?: string, signal?: AbortSignal,
  owner?: { instance: string; ownerId: string; archiveScope?: object;
    watches?: readonly { name: string; directory: string }[] }): Promise<RuntimeRegistrySdk | undefined>;
export function preflightRuntimeRegistrySdks(
  reads: readonly { registeredPath: string; stack: Parameters<typeof inspectRuntimeRegistrySdk>[1]; stop: string | undefined }[],
  owner: { instance: string; ownerId: string },
  reviewed?: readonly { project: string; stack: string; registrySdk?: RuntimeRegistrySdk }[],
  signal?: AbortSignal,
): Promise<void>;
export function withMigrationSdk<T>(projectDirectory: string, reference: import('./sdk-operation.js').MigrationSdkReference,
  body: (hold: import('./sdk-operation.js').MigrationSdkHold) => Promise<T>): Promise<T>;
export function sdkCommand(args: string[]): Promise<void>;
/** Read-only. The input writer must hold its SDK workspace lock through the write. */
export function verifyPreparedRegistryInputs(projectDirectory: string, options: {
  stack: string; previous: string; candidate: string; previousArtifacts: string; registryArtifacts: string; token: string;
}): Promise<{ root: string; stack: string; stop: string; transition: string; currentLock: string; nextLock: string }>;
export type DevelopmentSdkSelectionCheck = { root: string; source: string; reason: string } & (
  | { action: 'reuse'; snapshotRequired: false; reuseDigest: string }
  | { action: 'rebuild' | 'rebind'; snapshotRequired: true }
  | { action: 'unconfirmed'; snapshotRequired: null }
);
export function inspectDevelopmentSdkSelection(projectDirectory: string, checkout?: string): Promise<DevelopmentSdkSelectionCheck>;
export function prepareDevelopmentSdk(projectDirectory: string, checkout?: string): Promise<{
  root: string; source: string; token: string; paths: number; bytes: number;
  projectRevision: string | { unborn: string } | null; sourceRevision: string | { unborn: string } | null;
}>;
export function inspectSdk(projectDirectory?: string, stack?: string): Promise<DevelopmentSdkStatus>;
/** Read an existing launch decision for local runtime review only. Grants no SDK mutation authority. */
export function inspectRuntimeApproval(projectDirectory: string, stack: string, digest: string): Promise<
  Omit<DevelopmentSdkStatus, 'refresh'> & {
    mode: 'registry';
    refresh: Omit<NonNullable<DevelopmentSdkStatus['refresh']>, 'evidence'> & {
      evidence: Omit<RegistryStackEvidence, 'kind'> & { kind: 'runtime-reattest' };
    };
  }
>;
export function explainSdkStatus(projectDirectory: string, stack: string): Promise<{
  kind: 'sdk-diagnostic';
  admission: 'not-checked';
  checkout: { revision: string | null; recordedRevision: string; tree: string | null; recordedTree: string | null; clean: boolean | null };
  workspace: Record<'lock' | 'inputs', 'match' | 'changed' | 'unavailable'>;
  sdk: { version: string | null; imports: number | null; resolved: number | null; recordedImports: number };
  previous: { identity: 'match' | 'changed' | 'device-changed-without-uuid' | 'unavailable' };
}>;
export interface DevelopmentSdkLaunchStatus {
  stack: string;
  stop: string | null;
  state: 'absent' | 'unconfirmed' | 'confirmed';
  reconcilable: boolean;
  reason?: string;
  transition: { id: string; phase: string; source: string } | null;
  observation: { status: string; reason?: string; apps?: Array<{ name: string; status: string; generation?: string }> };
}
export function inspectSdkLaunch(projectDirectory: string, stack: string): Promise<DevelopmentSdkLaunchStatus>;
export function reconcileSdkLaunch(projectDirectory: string, stack: string): Promise<{
  state: 'confirmed'; stop: string; stack: string; confirmed: string[]; inactive: string[]; optedOut: string[]; unaffected: string[];
}>;
export interface DevelopmentSdkAdoption {
  digest: string;
  plan: { protocol: 1; root: string; source: string; stack: string;
    workspaces: import('./sdk-operation.js').SdkWorkspaceIdentity[];
    transition: { id: string; source: string; journalSha256: string; proofSha256: string };
    startAttemptsSha256: string | null; profileSha256: string; checkpointSha256: string; buildSha256: string };
  launch: 'unconfirmed';
}
export function inspectSdkAdoption(projectDirectory: string, stack: string): Promise<DevelopmentSdkAdoption>;
export function adoptSdk(projectDirectory: string, stack: string, review: string): Promise<{
  state: 'current-files-adopted'; digest: string; source: string; stack: string; launch: 'unconfirmed'; history: string;
}>;
export function watchSdk(profile: DevelopmentSdkProfile, stack: string | undefined, signal: AbortSignal): Promise<void>;
