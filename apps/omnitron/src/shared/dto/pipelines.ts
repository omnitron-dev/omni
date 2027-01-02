/**
 * Pipeline DTOs — wire shapes shared with the Omnitron Console.
 *
 * Declared away from the service implementation for the reason set out in
 * `./auth.ts`: a DTO that imports from an implementation drags decorators and
 * the server's dependency graph into the console's build.
 */
import type { ArtifactIdentity } from '../../runtime/identity.js';
import type { TargetRuntime } from '../../release/target-runtime.js';

export interface PipelineDef {
  name: string;
  description?: string;
  steps: PipelineStep[];
  triggers?: PipelineTrigger[];
}

export interface PipelineWorkspace {
  project: string;
  stack?: string;
}

/** Public routing metadata for a pinned application workflow. It grants no permissions. */
export interface RegisteredDeploymentTarget {
  project: string;
  stack: string;
  nodeId: string;
  operator: string;
  revision: string;
  artifact: string;
}

export interface PipelineCatalogQuery {
  deployment?: { project: string; stack: string; nodeId?: string };
  offset?: number;
  limit?: number;
  /** Exact match. Never treat a partial name as permission to run a graph. */
  name?: string;
}

export type PipelineSummary = Omit<Pipeline, 'steps' | 'triggers' | 'conditionalUpdates'> & {
  deployment?: RegisteredDeploymentTarget;
  stepCount: number;
  triggerCount: number;
};

export interface PipelineCatalogPage {
  items: PipelineSummary[];
  total: number;
}

export interface PipelineWorkspaceHistory extends PipelineWorkspace {
  definitionsPage?: PipelineCatalogQuery;
  limit?: number;
  activityOnly?: boolean;
  /** Include this run in the bounded page only if its native admission belongs to the workspace. */
  activityRunId?: string;
}

/** Scope recorded from a native, single-purpose Pipeline definition at admission. */
export type DeploymentPipelineActivity = { project: string; stack: string; nodeId: string } & (
  | { kind: 'build'; projectCommit: string; omniCommit: string; tests?: 'all' | 'affected' | 'none'; testBase?: string; testScope?: string;
    captureFor?: string; releaseId?: string; manifestSha256?: string; declarationsSha256?: string }
  | { kind: 'build-workflow'; issuer: string; projectCommit: string; omniCommit: string; releaseId?: never; manifestSha256?: never }
  | { kind: 'rehearsal'; releaseId: string; manifestSha256: string; recoveryReleaseId: string; recoveryManifestSha256: string; probeCommit: string }
);

/** Expected identity of a builder reached through a controller-local SSH forward. */
export interface PipelineBuildIssuer {
  project: string;
  stack: string;
  projectCommit: string;
  omniCommit: string;
  issuer: string;
  host: '127.0.0.1' | '::1';
  port: number;
  fingerprint: string;
}

export interface BuildIssuerObservation {
  status: 'reachable' | 'unavailable' | 'identity-mismatch';
  observedAt: string;
}

/** A review binds a durable command to one definition and parameter set. */
export interface PipelineRunReview {
  protocol: 1;
  digest: string;
  definitionRevision: string;
  /** Derived from sealed release targets, never supplied as an authority claim. */
  projects: string[];
  parameterNames: string[];
  /** SHA-256 of the serving backend whose installed CLI will run a native issuer build. */
  issuerArtifact?: string;
}

export interface PreparePipelineRun {
  /** Caller-generated UUID. Retain it before sending; reuse it after a lost reply. */
  runId: string;
  id: string;
  expectedRevision: string;
  params?: Record<string, unknown>;
}

export interface StartPipelineRun {
  runId: string;
  expectedDigest: string;
  /** Re-supply parameters; their plaintext is never persisted in the admission. */
  params?: Record<string, unknown>;
}

export interface PipelineRecoveryReview {
  digest: string;
  completed: string[];
  pending: string[];
  blocked: string[];
}

/** An immutable release and a separately reviewed infrastructure-preserving start. */
export interface PipelineDeploymentTarget {
  project: string;
  stack: string;
  releaseId: string;
  manifestSha256: string;
  review: string;
}

export interface PipelineDeploymentEvidence {
  target: PipelineDeploymentTarget;
  scope: { project: string; stack: string; registeredAt: string };
  expected: Array<{ node: string; app: string; releaseId: string; manifestSha256: string; artifactSha256: string }>;
  state: 'prepared' | 'unconfirmed' | 'confirmed';
  /** Convergence evidence, not proof that this request caused a launch. */
  observation?: { basis: 'observed-target'; observedAt: string; confirmed: boolean;
    apps: Array<{ node: string; app: string; launchId: string | null; matches: boolean }> };
}

interface PipelineStepOptions {
  name: string;
  cwd?: string;
  /** Registered node ID. Omission or local executes locally. */
  nodeId?: string;
  dependsOn?: string[];
  env?: Record<string, string>;
  timeout?: number;
  retries?: number;
  condition?: string;
}

/** Logical producer identity is independent of the owner's installation directory. */
export interface PipelineReleaseTarget {
  project: string;
  stack: string;
  app: string;
  artifact: ArtifactIdentity;
  /** Physical compiled JavaScript member of the verified application closure. */
  entry: string;
}

export type PipelineStep = PipelineStepOptions & ({
  /** Shell command or a TypeScript script with $, $target and params. */
  kind?: 'shell' | 'xec';
  run: string;
  target?: never;
  args?: never;
} | {
  kind: 'release';
  target: PipelineReleaseTarget;
  args?: string[];
  run?: never;
} | {
  kind: 'build-issuer';
  target: PipelineBuildIssuer;
  run?: never;
  args?: never;
} | {
  kind: 'deploy';
  target: PipelineDeploymentTarget;
  run?: never;
  args?: never;
});

/** Per-attempt observations, never part of the registered semantic definition. */
export interface PipelineReleaseExecution {
  attempt: number;
  artifact: ArtifactIdentity;
  consumer: { releaseId: string; manifestSha256: string; app: string };
  installationRoot: string;
  treeSha256: string;
  entry: string;
  executable: string;
  cwd: string;
  /** Fingerprint only: environment values can contain credentials. */
  environmentSha256: string;
  target: TargetRuntime;
  owner: { id: string; pid: number; epoch: number; lifetime: string; frameworkCommit: string };
  pid?: number;
  state: 'prepared' | 'started' | 'completed' | 'unconfirmed';
}

export interface PipelineTrigger {
  type: 'cron' | 'webhook' | 'manual';
  config: Record<string, unknown>;
}

export interface Pipeline {
  id: string;
  /** Content revision required when admitting the reviewed definition. */
  revision: string;
  /** Older daemons silently ignore update preconditions. Require this before sending an update. */
  conditionalUpdates?: true;
  name: string;
  description: string | null;
  steps: PipelineStep[];
  triggers: PipelineTrigger[];
  createdAt: string;
  updatedAt: string;
}

export interface PipelineRunStepResult {
  name: string;
  /** Digest of the exact admitted step definition, including its target. */
  sourceHash?: string;
  status: string;
  duration: number;
  output?: string;
  error?: string;
  startedAt?: string;
  completedAt?: string;
  attempts?: number;
  exitCode?: number;
  stderr?: string;
  outputTruncated?: boolean;
  nodeId?: string;
  kind?: PipelineStep['kind'];
  issuerObservation?: BuildIssuerObservation;
  lastIssuerFailure?: BuildIssuerObservation;
  executions?: PipelineReleaseExecution[];
  /** Exit of the admitted command. For Xec this covers the script as a whole. */
  remoteOutcome?: 'unconfirmed' | 'completed';
  deployment?: PipelineDeploymentEvidence;
  /** Successful build on the issuer, bound to the approved project and framework revisions. */
  releaseBuild?: { releaseId: string; manifestSha256: string; captureFor?: string; declarationsSha256?: string };
}

export interface PipelineRun {
  deployment?: RegisteredDeploymentTarget;
  id: string;
  pipelineId: string;
  status: 'awaiting-review' | 'pending' | 'running' | 'cancelling' | 'success' | 'failed' | 'cancelled' | 'interrupted';
  steps: PipelineRunStepResult[];
  startedAt: string;
  completedAt: string | null;
  triggeredBy: string;
  params: Record<string, unknown> | null;
  review?: PipelineRunReview;
  activity?: DeploymentPipelineActivity;
  /** Human/server principal that atomically claimed the reviewed request. */
  startedBy?: string;
  recovery?: PipelineRecoveryReview;
}

/** History rows exclude potentially large step output; retrieve details only for the selected run. */
export type PipelineRunSummary = Omit<PipelineRun, 'steps' | 'params'> & {
  issuerObservation?: BuildIssuerObservation;
  /** Name from the admitted graph, when recorded by the controller. */
  pipelineName?: string;
};
