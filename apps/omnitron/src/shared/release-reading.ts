/** Shared, browser-safe readings of release gates, Git provenance and deployment evidence. */

import type { GateOutcome, ReleaseManifest } from '../release/manifest.js';
import type { DeployProgressRecord, ReleaseDeploymentDto } from './dto/services.js';
import { recoveryFromDeployment } from './dto/project.js';
import type { DeploymentRecoveryInput, IProjectInfo, IStackInfo, ReleaseAdmission, ReleaseMigrationHistory, StackStartReview } from './dto/project.js';
import { reviewTargetFailures } from './command-result.js';
import { isGitOid } from './git-oid.js';
export { isGitOid };
import { validReleaseConsumer } from './release-consumer.js';
import type { RuntimeReleaseEvidence } from '../config/types.js';
import type { PipelineRun } from './dto/pipelines.js';
import type { IProjectRpcService } from './dto/services.js';
import type { RemoteReleasePreparationResult } from './dto/project.js';

type PreparationRequest = Parameters<IProjectRpcService['prepareRemoteReleaseSource']>[0];

/** These names refer to the original producer manifest, never to the consumer test selection. */
export function validProducerGates(gates: unknown): gates is string[] {
  return Array.isArray(gates) && gates.length > 0 && gates.length <= 256 && new Set(gates).size === gates.length &&
    gates.every(gate => typeof gate === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,63}$/.test(gate));
}
const releaseDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** Preservation is all-or-nothing. A target count is diagnostic, never permission
 * to start a subset or to perform a replacement under a different review. */
export function readPreservationReview(
  review: StackStartReview,
  scope: { project: string; stack: string; release?: string; prepared?: string; workingTree?: boolean },
  admission?: ReleaseAdmission,
) {
  const targets = Array.isArray(review?.targets) ? review.targets : [];
  const total = targets.length;
  const reasons = new Set<string>();
  if (admission && !admission.ok) reasons.add(admission.because || 'The release was refused.');
  if (admission?.declarations === 'refresh-required') reasons.add(admission.declarationReason || 'Refresh the release declarations first.');
  // Prepared reviews name the resolved allocation, which may differ from its
  // logical name. Match the exact prepared source for that allocation.
  const matches = review?.protocol === 1 && review.infrastructure === 'preserve' &&
    (scope.prepared === undefined ? review.project === scope.project && review.stack === scope.stack
      : releaseDigest(scope.prepared) && review.selection?.preparedSource === scope.prepared) &&
    (!review.digest && !review.selection || (
      (!scope.release || review.selection?.release === scope.release) &&
      (!scope.workingTree || review.selection?.workingTree === true)));
  if (!matches) reasons.add('The controller did not confirm a preservation review for this selection.');
  if (!total) reasons.add('The controller returned no preservation targets.');
  const nodes = new Set<string>();
  let verified = 0;
  for (const target of targets) {
    const node = target?.node;
    if (typeof node !== 'string' || !node.trim() || nodes.has(node)) {
      reasons.add('The review contains an unnamed or repeated target.');
      continue;
    }
    nodes.add(node);
    const infra = target.infrastructure;
    const ready = target.applicationOnly === true ? !infra
      : infra?.protocol === 1 && infra.mode === 'preserve' && releaseDigest(infra.digest) &&
        Array.isArray(infra.checks) && infra.checks.every(check => check?.state === 'pass');
    if (ready && !target.reason && !target.refreshDeclarations) {
      verified++;
      continue;
    }
    const failures = reviewTargetFailures([target]);
    if (!failures.length) reasons.add(node + ': preservation could not be verified.');
    for (const failure of failures) reasons.add(failure);
  }
  if (total && verified === total && !releaseDigest(review?.digest)) reasons.add('The complete review digest is missing or invalid.');
  const status = !reasons.size ? 'verified' : verified && verified < total ? 'partial' : 'blocked';
  const summary = 'Infrastructure preservation' + (status === 'verified' ? '' : ' ' + status) + ' · ' + verified + '/' + total + ' targets verified';
  return { status, verified, total, summary, reasons: [...reasons], matches } as const;
}

/** Only the issuer's bound result supplies the pins. Paths are a separate, controller-local decision. */
export function preparationFromRun(run: PipelineRun | null,
  expected: { runId: string; project: string; stack: string; release: string },
  locations: { sourceRoot: string; storeRoot: string; fileTransferId?: string }): PreparationRequest {
  const { runId, project, stack, release } = expected;
  const activity = run?.activity, step = run?.steps?.[0], evidence = step?.releaseBuild;
  if (!runId || run?.id !== runId || run.status !== 'success' || run.steps?.length !== 1 ||
      step?.name !== 'build-release' || step.status !== 'success' || step.exitCode !== 0 || step.remoteOutcome === 'unconfirmed' ||
      activity?.kind !== 'build' || activity.project !== project || activity.stack !== stack ||
      !release || activity.releaseId !== release || !activity.captureFor || activity.captureFor === 'local' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(activity.captureFor) ||
      !releaseDigest(activity.testScope) || !releaseDigest(activity.manifestSha256) || !releaseDigest(activity.declarationsSha256) ||
      evidence?.releaseId !== release || evidence.captureFor !== activity.captureFor ||
      evidence.manifestSha256 !== activity.manifestSha256 || evidence.declarationsSha256 !== activity.declarationsSha256)
    throw Error('Select a successful issuer build with matching project, stack, release and captured declarations');
  const { sourceRoot, storeRoot, fileTransferId } = locations;
  if (![sourceRoot, storeRoot].every(p => typeof p === 'string' && p.startsWith('/') && p.length > 1 && !p.includes('\0')))
    throw Error('Provide absolute controller paths for the clean source and release store');
  if (fileTransferId !== undefined && !fileTransferId.trim()) throw Error('Provide a completed Files transfer ID or omit it');
  return { project, stack, release, input: { sourceRoot, storeRoot, nodeId: activity.captureFor,
    manifestSha256: activity.manifestSha256, declarationsSha256: activity.declarationsSha256 },
    ...(fileTransferId !== undefined && { fileTransferId }) };
}

export function assertPreparationReceipt(request: PreparationRequest, receipt: RemoteReleasePreparationResult, projectCommit?: string): void {
  const { project, stack, release, input, fileTransferId } = request;
  if (receipt?.protocol !== 1 || (projectCommit !== undefined && receipt.commit !== projectCommit) ||
      !releaseDigest(receipt.digest) || receipt.project !== project || receipt.stack !== stack ||
      receipt.release !== release || receipt.nodeId !== input.nodeId || receipt.manifestSha256 !== input.manifestSha256 ||
      receipt.declarationsSha256 !== input.declarationsSha256 || receipt.publication?.fileTransferId !== fileTransferId)
    throw Error('The preparation receipt does not match the requested release, recipient or publication');
}

const migrationAdvice: Record<ReleaseMigrationHistory['kind'], string> = {
  'added-migrations': 'The return release predates these migrations. To preserve post-migration writes, review a compatible return release with its successful qualification run and probe commit. First-write admission requires the data owner to fence every writer, verify a physical return point, test the candidate on an isolated copy and record the writer decision before opening access.',
  'existing-history-changed': 'Preserve each applied migration in the candidate and add a new migration for the next change.',
  'provenance-unavailable': 'Prepare the immutable source of each producer package and the previous release before changing placement.',
};
export function migrationHistoryAdvice(history: ReleaseMigrationHistory): string { return migrationAdvice[history.kind]; }

/** Read the qualified pair from the controller review, including when resuming after a lost reply. */
export function reviewedDeploymentRecovery(admission: ReleaseAdmission, requested?: DeploymentRecoveryInput): DeploymentRecoveryInput | undefined {
  const plan = admission.deployment;
  const proof = plan?.postWriteRecovery;
  if (admission.ok && proof && (!plan?.rollback.release || !proof.incumbent?.release || !proof.runId ||
      !isGitOid(proof.probeCommit) || !/^[a-f0-9]{64}$/.test(proof.proofDigest)))
    throw Error('The controller returned an incomplete post-write recovery review.');
  if (admission.ok && requested && (!proof || plan?.rollback.release !== requested.release || proof.runId !== requested.runId || proof.probeCommit !== requested.probeCommit))
    throw Error('The controller did not confirm the requested recovery release, qualification run and probe commit. Review the deployment again.');
  return plan && recoveryFromDeployment(plan);
}

/** A release id names one directory within the release root. */
export function isReleaseId(id: unknown): id is string {
  return typeof id === 'string' && id.length <= 255 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes('..');
}

/** Retried and concurrent builds can carry a private-directory suffix. */
export function readReleaseId(id: string) {
  const parts = /^(.*)-\d{12}-([0-9a-f]{8})-([0-9a-f]{8})(?:-[A-Za-z0-9]{6})?$/.exec(id);
  return { project: parts?.[1] ?? id, projectCommit: parts?.[2] ?? null, omniCommit: parts?.[3] ?? null };
}

/** A bare directory name or a project-name prefix cannot establish project ownership. */
export function releaseInScope(id: string, project?: string): boolean {
  if (!isReleaseId(id)) return false;
  if (project === undefined) return true;
  const identity = readReleaseId(id);
  return identity.projectCommit !== null && identity.project === project;
}

/** Interpret the daemon's start reply consistently for interactive and scripted callers. */
export function readStackStart(stack: Pick<IStackInfo, 'status' | 'apps' | 'notUp'>) {
  const down = stack.apps.filter(app => app.status !== 'online').map(app => `${app.name} (${app.status})`);
  const total = stack.apps.length;
  const online = total - down.length;
  const reported = stack.notUp ?? [];
  const issues = [...new Set([...reported, ...down.filter(app => !reported.some(issue => issue.startsWith(app + ': ')))])];
  if (stack.status !== 'running') issues.push(`stack state: ${stack.status}`);
  const outcome = issues.length === 0 ? 'confirmed' : stack.status === 'error' ? 'failed' : 'partial';
  return { confirmed: outcome === 'confirmed', outcome, online, total, issues } as const;
}

/** A reviewed start attests one recipient and its exact process generations.
 * A pool can have no main PID. A later launch of the same release has its own identity. */
export function matchesReviewedLaunch(stack: IStackInfo, nodeId: string): boolean {
  const { selectedRelease: selected, launchConfirmation: launch, placements, apps } = stack;
  const [node] = placements ?? [];
  if (!selected || !launch || launch.id !== selected.id || launch.manifestSha256 !== selected.manifestSha256 ||
      !nodeId || launch.nodeId !== nodeId || placements?.length !== 1 || !node?.appsObserved || node.nodeKey !== launch.node ||
      !Array.isArray(launch.apps) || !apps.length || launch.apps.length !== apps.length || node.apps.length !== apps.length) return false;
  const logical = new Map(apps.map(app => [app.name, app]));
  const proofs = new Map(launch.apps.map(app => [app.name, app]));
  if (logical.size !== apps.length || proofs.size !== apps.length) return false;
  for (const { name, expected, process } of node.apps) {
    const app = logical.get(name), proof = proofs.get(name);
    if (!expected || !app || !proof || !process?.generation || process.status !== 'online' || app.status !== 'online' ||
        !process.name || proof.handle !== process.name || app.handleKey !== process.name ||
        proof.generation !== process.generation || app.generation !== process.generation ||
        !(process.pid === null || (Number.isSafeInteger(process.pid) && process.pid > 0)) ||
        proof.pid !== process.pid || app.pid !== process.pid) return false;
    logical.delete(name);
  }
  return logical.size === 0;
}

export function isDeploymentInFlight(status: string): boolean {
  return status !== 'success' && status !== 'failed' && status !== 'unconfirmed';
}

export function deploymentProgressKey(record: Pick<DeployProgressRecord, 'project' | 'stack' | 'node' | 'app'>): string {
  return JSON.stringify([record.project, record.stack, record.node, record.app]);
}

/** Observe changing target activity while the real start is pending. Only its reply settles the operation. */
export async function observeStackStart<T>(
  scope: { project: string; stack: string; release?: string },
  start: () => Promise<T>,
  read: () => Promise<DeployProgressRecord[]>,
  update: (records: DeployProgressRecord[], changed: DeployProgressRecord[], available: boolean) => void,
  intervalMs = 3000,
  idleMs?: number,
): Promise<T> {
  let active = true, initialized = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let arm: (() => void) | undefined;
  const idle = idleMs && new Promise<never>((_, reject) => {
    arm = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => reject(Object.assign(
        new Error('No new stack observation before the client deadline'), { code: 'REQUEST_TIMEOUT' })), idleMs);
    };
    arm();
  });
  const seen = new Map<string, string>(), current = new Map<string, DeployProgressRecord>();
  const observe = async () => {
    let available = true;
    const changed: DeployProgressRecord[] = [];
    try {
      const records = await read();
      if (!active) return;
      for (const row of records) {
        if (row.project !== scope.project || row.stack !== scope.stack || !row.operationId || row.releaseId !== scope.release) continue;
        const key = deploymentProgressKey(row);
        const fingerprint = JSON.stringify([row.operationId, row.status, row.progress, row.at, row.message]);
        if (initialized && seen.get(key) !== fingerprint) {
          changed.push(row);
          current.set(key, row);
        }
        seen.set(key, fingerprint);
      }
      initialized = true;
    } catch { available = false; }
    if (active) {
      if (changed.length) arm?.();
      update([...current.values()].sort((a, b) => b.at.localeCompare(a.at)), changed, available);
      timer = setTimeout(() => { void observe(); }, intervalMs);
    }
  };
  void observe();
  try { return await (idle ? Promise.race([start(), idle]) : start()); }
  finally { active = false; clearTimeout(timer); clearTimeout(idleTimer); }
}

/** Resolve a recorded runtime target to its public stack. Unknown imported targets have no owner here. */
export function publicDeploymentStack(
  project: Pick<IProjectInfo, 'name' | 'configurations'> | null, sourceProject: string, sourceStack: string,
): string | null {
  if (!project) return sourceStack;
  const source = project.configurations?.find(item => item.runtimeProject === sourceProject);
  return source?.stacks[sourceStack] ?? (sourceProject === project.name ? sourceStack : null);
}

/** Current observations, including imported stack names and earlier controllers with no attribution. */
export function readDeploymentProgress(records: readonly DeployProgressRecord[], project: Pick<IProjectInfo, 'name' | 'configurations'>, stack?: string | null) {
  const transfers: DeployProgressRecord[] = [];
  const unscoped: DeployProgressRecord[] = [];
  for (const record of records) {
    if (!record.project || !record.stack) { unscoped.push(record); continue; }
    const publicName = publicDeploymentStack(project, record.project, record.stack);
    if (publicName && (!stack || publicName === stack)) {
      transfers.push(record.project === project.name && record.stack === publicName
        ? record : { ...record, project: project.name, stack: publicName });
    }
  }
  return { transfers, unscoped };
}

export function releaseTargetLabel(target?: import('../release/target-runtime.js').TargetRuntime): string {
  return target ? `${target.platform}/${target.arch} · Node ${target.node} · ABI ${target.abi}` : 'Target not recorded';
}

export function frameworkSourceLabel(manifest: ReleaseManifest): string {
  const reproduced = manifest.omni.reproduced;
  const packages = reproduced?.packages ?? manifest.omni.registry?.packages;
  const count = packages?.length ?? manifest.builtWith?.packages?.length;
  if (count === undefined) return 'Framework source not recorded';
  return `${reproduced ? 'Reproduced archives' : packages ? 'npm registry' : 'Linked checkout'} · ${count} framework package${count === 1 ? '' : 's'}`;
}

/**
 * The part of a release summary its gates are read from. Not the per-outcome
 * counts beyond `failed`: what did not pass and did not fail is unfinished,
 * whatever a daemon of any age calls it — one that predates `timedOut` and
 * `killed` counted both in `notRun`.
 */
export interface ReleaseGates {
  readonly complete: boolean;
  readonly manifestError?: string;
  readonly gates: { readonly total: number; readonly passed: number; readonly failed: number };
  readonly gateList: readonly GateOutcome[];
}

/**
 * The words, and what they say about deploying it: `passed` all of them,
 * `failed` at least one, `unfinished` none failed and not all passed —
 * skipped, not run, timed out, killed — and `none` nothing to read.
 */
export interface GatesReading {
  readonly text: string;
  readonly tone: 'passed' | 'failed' | 'unfinished' | 'none';
}

/** The single outcome a build records when it ran no gate at all, or null. */
export function noGateRan(gates: readonly GateOutcome[]): GateOutcome | null {
  const only = gates.length === 1 ? gates[0]! : null;
  return only && only.name === 'gates' && only.status === 'not-run' ? only : null;
}

export function readGates(release: ReleaseGates): GatesReading {
  if (release.manifestError) return { text: 'invalid manifest', tone: 'failed' };
  if (!release.complete) return { text: 'no manifest', tone: 'none' };
  const none = noGateRan(release.gateList);
  // The builder records `--skip-gates` only as that outcome's reason, so the
  // reason is what is read; any other — no gates script at the commit, a
  // script that printed nothing — is «not run», which is true of all of them.
  if (none) return { text: /--skip-gates/.test(none.detail ?? '') ? 'skipped' : 'not run', tone: 'unfinished' };
  const { total, passed, failed } = release.gates;
  if (total === 0) return { text: '—', tone: 'none' };
  return { text: `${passed}/${total}`, tone: failed > 0 ? 'failed' : passed < total ? 'unfinished' : 'passed' };
}

/** Finishing the archive step does not imply successful checks or deployment admission. */
export function readBuildChecks(manifest: Pick<ReleaseManifest, 'gates' | 'artifactFailures'>): {
  exitCode: 0 | 1 | 2;
  reason: string | null;
} {
  const incomplete = manifest.gates.filter(gate => gate.status !== 'passed');
  const artifacts = manifest.artifactFailures ?? [];
  const failed = artifacts.length > 0 || incomplete.some(gate => gate.status === 'failed');
  const reasons = [
    ...(manifest.gates.length === 0 ? ['No release checks were recorded'] : []),
    ...incomplete.map(gate => `${gate.name}: ${gate.status}${gate.detail ? ` (${gate.detail})` : ''}`),
    ...artifacts.map(artifact => `${artifact.app}: ${artifact.error}`),
  ];
  return { exitCode: failed ? 1 : reasons.length > 0 ? 2 : 0, reason: reasons.length > 0 ? reasons.join('; ') : null };
}

// ---------------------------------------------------------------------------
// Recorded deployments
// ---------------------------------------------------------------------------

/**
 * The latest recorded deployment per stack, not an observation of its processes.
 * An unavailable audit trail is distinct from an empty history.
 */
export type DeploymentsAnswer =
  | { readonly known: true; readonly deployments: readonly ReleaseDeploymentDto[] }
  | { readonly known: false; readonly why: string };

/** Missing deployment history does not imply an unused release. */
export const NO_AUDIT_TRAIL =
  'the daemon cannot read the deployment audit history; current execution is a separate observation';

/**
 * The daemon's `deployments()` rows as an answer: known only when its audit
 * trail is there to have written them.
 */
export function deploymentsAnswer(trailAvailable: boolean, rows: readonly ReleaseDeploymentDto[]): DeploymentsAnswer {
  return trailAvailable ? { known: true, deployments: rows } : { known: false, why: NO_AUDIT_TRAIL };
}

/** Release id → every stack whose last start took it. */
export function stacksByRelease(deployments: readonly ReleaseDeploymentDto[]): Map<string, ReleaseDeploymentDto[]> {
  const out = new Map<string, ReleaseDeploymentDto[]>();
  for (const d of deployments) {
    if (!d.release) continue;
    out.set(d.release, [...(out.get(d.release) ?? []), d]);
  }
  return out;
}

/**
 * Stacks whose last start recorded a release and not its name (rows from
 * before the trail flattened the field). No release can be marked as theirs,
 * and none can be protected for them.
 */
export function unnamedStacks(deployments: readonly ReleaseDeploymentDto[]): string[] {
  return deployments.filter((d) => d.releaseUnnamed).map((d) => `${d.project}/${d.stack}`);
}

/**
 * Why audit-based retention cannot identify its protected releases. A null
 * result only establishes readable history, not current process provenance.
 */
export function pruneBlindness(answer: DeploymentsAnswer): string | null {
  if (!answer.known) return answer.why;
  const unnamed = unnamedStacks(answer.deployments);
  return unnamed.length > 0 ? `${unnamed.join(', ')} last took a release whose name the trail did not record` : null;
}

/** Git provenance captured by the build, never an execution location. */
export function readSourcePublication(onRemote: { project: boolean | null; omni: boolean | null }, project: string) {
  const missing = [onRemote.project === false ? project : null, onRemote.omni === false ? 'omni' : null].filter(Boolean);
  const unknown = [onRemote.project == null ? project : null, onRemote.omni == null ? 'omni' : null].filter(Boolean);
  return {
    state: missing.length ? 'missing' as const : unknown.length ? 'unknown' as const : 'recorded' as const,
    label: missing.length ? 'Git: unpublished source' : unknown.length ? 'Git: unverified' : 'Git: publication recorded',
    detail: missing.length
      ? `This release records unpublished source for ${missing.join(' and ')}. Source publication is separate from where applications are deployed or running.`
      : unknown.length ? `Git publication could not be verified for ${unknown.join(' and ')} when this release was built. This does not establish that the source is unpublished.`
        : 'This release records both source commits as published at build time. This saved observation does not check current availability or identify running deployments.',
  };
}

export type StackDeploymentHistory =
  | { known: true; last: ReleaseDeploymentDto | null }
  | { known: false; why: string };

/** Resolve retained runtime namespaces without creating another project model. */
export function stackDeploymentHistory(project: string, stack: Pick<IStackInfo, 'name' | 'runtimeScope'>, answer: DeploymentsAnswer): StackDeploymentHistory {
  if (!answer.known) return answer;
  const scope = stack.runtimeScope ?? { project, stack: stack.name };
  const rows = answer.deployments.filter(row =>
    (row.project === project && row.stack === stack.name) || (row.project === scope.project && row.stack === scope.stack));
  if (rows.length === 0) return { known: true, last: null };
  if (rows.some(row => !Number.isFinite(Date.parse(row.at)))) return { known: false, why: 'Deployment history contains an invalid timestamp' };
  const latestAt = Math.max(...rows.map(row => Date.parse(row.at)));
  const latest = rows.filter(row => Date.parse(row.at) === latestAt);
  if (new Set(latest.map(row => JSON.stringify([row.release, row.releaseUnnamed, row.projectCommit, row.omniCommit]))).size > 1) {
    return { known: false, why: 'Conflicting deployment records have the same timestamp' };
  }
  return { known: true, last: latest[0]! };
}

export interface ReleaseStackObservation {
  project: string;
  stack: string;
  type: IStackInfo['type'];
  status: IStackInfo['status'];
  apps: { online: number; total: number; unknown: number };
  nodes: Array<{ host: string; port: number; endpoint: string; label: string | null; connected: boolean }>;
  history: StackDeploymentHistory;
  /** Launch provenance is distinct from deployment history and continuous code integrity. */
  runningRelease: 'not-running' | 'confirmed' | 'mixed' | 'modified' | 'unreported';
  releaseEvidence: StackReleaseEvidence;
}

export interface StackReleaseEvidence {
  verified: number;
  total: number;
  releases: Array<{ releaseId: string; manifestSha256: string }>;
  observations: Array<{
    app: string;
    node: string | null;
    pid: number | null;
    generation?: string;
    state: 'confirmed' | 'unreported' | 'modified' | 'unavailable';
    releaseId?: string;
    /** Original producer remains releaseId; this is the separately verified installed selection. */
    consumer?: { releaseId: string; manifestSha256: string; app: string };
    reason?: string;
    observedAt?: string;
    launchId?: string;
  }>;
}

export interface ReleaseApplicationObservation {
  name: string;
  status: string;
  pid?: number | null;
  generation?: string;
  release?: RuntimeReleaseEvidence;
}

/** Read every physical replica; a healthy peer cannot attest for an unreachable one. */
export function readStackRelease(stack: Pick<IStackInfo, 'type' | 'status' | 'nodes' | 'placements'> & {
  apps: readonly ReleaseApplicationObservation[];
}): Pick<ReleaseStackObservation, 'runningRelease' | 'releaseEvidence'> {
  const observations: StackReleaseEvidence['observations'] = [];
  const releases = new Map<string, StackReleaseEvidence['releases'][number]>();
  const producerManifests = new Map<string, Set<string>>();
  const inspect = (app: ReleaseApplicationObservation, node: string | null, available = true) => {
    if (available && app.status === 'stopped') return;
    const base = { app: app.name, node, pid: app.pid ?? null,
      ...(typeof app.generation === 'string' && { generation: app.generation }) };
    if (!available || app.status === 'unknown') {
      observations.push({ ...base, state: 'unavailable', reason: 'Application inventory unavailable; launch identity is unknown' });
      return;
    }
    const evidence = app.release;
    // Threads, pools and worker-only topologies need not have one main PID.
    // Bind the receipt to the owner's existing application generation instead.
    // A conflicting/malformed generation never falls back to a surviving PID.
    const hasGeneration = app.generation !== undefined;
    const validGeneration = typeof app.generation === 'string' && app.generation.length > 0 &&
      evidence?.state === 'confirmed' && app.generation === evidence.launchId;
    const validPid = Number.isSafeInteger(app.pid) && app.pid! > 0;
    const validIdentity = hasGeneration ? validGeneration && (app.pid == null || validPid) : validPid;
    const consumer = evidence?.state === 'confirmed' ? evidence.consumer : undefined;
    const validConsumer = consumer === undefined || validReleaseConsumer(consumer, app.name);
    if (evidence?.state === 'confirmed' && app.status === 'online' && validIdentity &&
      evidence.basis === 'verified-launch' && typeof evidence.releaseId === 'string' && evidence.releaseId.length > 0 &&
      /^[a-f0-9]{64}$/.test(evidence.manifestSha256) && /^[a-f0-9]{64}$/.test(evidence.artifactSha256) &&
      typeof evidence.launchId === 'string' && evidence.launchId.length > 0 && Number.isFinite(Date.parse(evidence.observedAt)) && validConsumer) {
      observations.push({ ...base, state: 'confirmed', releaseId: evidence.releaseId, observedAt: evidence.observedAt, launchId: evidence.launchId,
        ...(consumer && { consumer: { ...consumer } }) });
      const selected = consumer ?? evidence;
      releases.set(`${selected.releaseId}:${selected.manifestSha256}`, { releaseId: selected.releaseId, manifestSha256: selected.manifestSha256 });
      const producer = producerManifests.get(evidence.releaseId) ?? new Set<string>();
      producer.add(evidence.manifestSha256); producerManifests.set(evidence.releaseId, producer);
    } else if (evidence?.state === 'modified') {
      observations.push({ ...base, state: 'modified', ...(evidence.releaseId && { releaseId: evidence.releaseId }), reason: evidence.reason });
    } else {
      observations.push({ ...base, state: 'unreported', reason: app.status !== 'online'
        ? `Application is ${app.status}; no active launch is confirmed`
        : evidence?.state === 'confirmed' && hasGeneration && !validGeneration ? 'Application generation is invalid or differs from its launch receipt; request a fresh owner observation'
        : evidence?.state === 'confirmed' && !validIdentity ? 'Application is online but its process identity is unavailable; the launch receipt cannot be bound to this instance'
        : !validConsumer ? 'Runtime launch consumer does not match this application or has invalid identity'
        : evidence?.state === 'unreported' ? evidence.reason : evidence ? 'Runtime launch evidence is incomplete or invalid' : 'Runtime does not report a verified launch receipt' });
    }
  };
  if (stack.type !== 'local' && stack.placements?.length) {
    for (const node of stack.placements) {
      for (const app of node.apps) inspect(app.process ?? { name: app.name, status: node.appsObserved ? 'stopped' : 'unknown' }, node.nodeKey, node.appsObserved);
      if (!node.appsObserved && node.apps.length === 0) inspect({ name: 'inventory', status: 'unknown' }, node.nodeKey, false);
    }
  } else {
    for (const app of stack.apps) inspect(app, null);
    if (stack.type !== 'local') {
      for (const node of stack.nodes.filter(peer => !peer.connected)) inspect({ name: 'inventory', status: 'unknown' }, `${node.host}:${node.port}`, false);
    }
  }
  const releaseEvidence: StackReleaseEvidence = { verified: observations.filter(row => row.state === 'confirmed').length,
    total: observations.length, releases: [...releases.values()], observations };
  const conflictingManifests = new Set(releaseEvidence.releases.map(row => row.releaseId)).size !== releases.size ||
    [...producerManifests.values()].some(manifests => manifests.size > 1);
  const runningRelease = observations.length === 0 && stack.status === 'stopped' ? 'not-running'
    : conflictingManifests || observations.some(row => row.state === 'modified') ? 'modified'
      : observations.length === 0 || observations.some(row => row.state !== 'confirmed') ? 'unreported'
        : releases.size > 1 ? 'mixed' : 'confirmed';
  return { runningRelease, releaseEvidence };
}

/** Shared wording for human CLI output and Console. */
export function runningReleaseLabel(row: Pick<ReleaseStackObservation, 'runningRelease' | 'releaseEvidence'>): string {
  switch (row.runningRelease) {
    case 'not-running': return 'No applications running';
    case 'confirmed': return 'Launch release verified';
    case 'mixed': return 'Different releases are running';
    case 'modified': return 'Runtime differs from its release evidence';
    default: return 'Current release not reported';
  }
}

export interface ReleaseDeploymentState {
  project: string;
  observedAt: string;
  inventory: { known: true } | { known: false; why: string };
  history: DeploymentsAnswer;
  stacks: ReleaseStackObservation[];
}

/** One read model used by CLI, Console and callers of the public package. No mutations. */
export async function readReleaseDeploymentState(project: string, ports: {
  stacks(): Promise<IStackInfo[]>;
  deployments(): Promise<DeploymentsAnswer>;
}): Promise<ReleaseDeploymentState> {
  const [inventory, trail] = await Promise.allSettled([ports.stacks(), ports.deployments()]);
  const rawHistory: DeploymentsAnswer = trail.status === 'fulfilled' ? trail.value
    : { known: false, why: 'Deployment history could not be read' };
  const scopes = inventory.status === 'fulfilled' ? inventory.value.flatMap(stack => stack.runtimeScope ? [stack.runtimeScope] : []) : [];
  const history: DeploymentsAnswer = rawHistory.known ? { known: true, deployments: rawHistory.deployments.filter(row =>
    row.project === project || scopes.some(scope => row.project === scope.project && row.stack === scope.stack)) } : rawHistory;
  return {
    project, observedAt: new Date().toISOString(), history,
    inventory: inventory.status === 'fulfilled' ? { known: true } : { known: false, why: 'Stack inventory could not be read; execution state is unknown' },
    stacks: inventory.status === 'fulfilled' ? inventory.value.map(stack => ({
      project, stack: stack.name, type: stack.type, status: stack.status,
      apps: { online: stack.apps.filter(app => app.status === 'online').length, total: stack.apps.length,
        unknown: stack.apps.filter(app => app.status === 'unknown').length },
      nodes: stack.nodes.map(({ host, port, label, connected }) => ({ host, port, label, connected,
        endpoint: `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`,
      })),
      history: stackDeploymentHistory(project, stack, history),
      ...readStackRelease(stack),
    })) : [],
  };
}
