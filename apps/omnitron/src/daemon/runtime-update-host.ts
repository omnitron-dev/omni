import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { compareProcessLifetimes, readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { inspectRuntimeArtifact, verifyRuntimeArtifact } from '../shared/runtime-artifact.js';
import { readBuildStamp } from '../shared/build-stamp.js';
import { reviewedRuntimeConsole } from '../shared/dto/runtime-update.js';
import { consoleConfigIdentity, ReviewedConsoleAllocation } from '../webapp/console-allocation.js';
import { BACKEND_ACTIVITY_COUNTERS, type BackendRuntimeStatus } from '../shared/dto/backend.js';
import { assertReviewableBackendActivity, retainReviewedBackups } from '../shared/backup-admission.js';
import { LAUNCHD_LABEL, OWNER_LAUNCHD_LABEL } from '../commands/service-units.js';
import { localStackInventory } from '../project/local-stack-inventory.js';
import { assertRenewalAuthority, renewalOwnerInventory, reviewRetainedPreservation } from '../project/preservation-renewal.js';
import { assertBackendHandoffReview } from './backend-handoff-types.js';
import { sourceControllerJournalCheck } from './controller-journal-compatibility.js';
import type { LocalRuntimeInventory, RuntimeRegistrySdk, RuntimeUpdateWatch } from '../shared/dto/runtime-update.js';
import type { IDaemonService } from '../shared/dto/services.js';
import { readRestartConfiguration, saveRestartConfiguration, restartConfigurationDigest, restartIntentDigest, restartLaunchIntent, assertRestartOwnerDefaults } from '../project/runtime-restart.js';
import { privateControlClient } from './private-control-client.js';
import { runtimeUpdateHealthRegression, runtimeUpdatePlanDigest } from './runtime-update.js';
import { RuntimeObservationPending, RuntimeObservationConflict, RuntimeObservationUnconfirmed,
  observeRuntimeUntil, observeStartingController, withRuntimeObservation, type RuntimeObservation } from './runtime-observation.js';
import { CommandResultError, reviewTargetFailures } from '../shared/command-result.js';
import { captureNativeEmptyRuntime } from './runtime-update-native.js';
import { PROCESS_REVIEW_WAIT_MS, readRetiringRuntimeProcesses } from './runtime-update-processes.js';
import { reviewRetainedRuntimes } from './runtime-update-review.js';
import type { BackendControlService } from './backend-control.js';
import type { BackendRpcService } from './backend.rpc-service.js';
import type { ExecutionHostService } from './execution-host.js';
import { EXECUTION_INVENTORY } from '../orchestrator/execution-contract.js';
import type { BackupRpcService } from '../services/backup.rpc-service.js';
import type { OperationReceipt } from '../shared/dto/execution-operations.js';

import type { ReleaseCommand } from '@xec-sh/ops/release';
import type { ContainerState } from '../infrastructure/types.js';
import { nativeProbeIssue } from '../shared/native-probe.js';
import type { BuildStamp } from '../shared/build-stamp.js';
import type { ManagedRuntime } from './managed-runtime.js';
import type { RuntimeSelection } from './runtime-installation.js';
import type { StackStartReview, SelectedRelease } from '../shared/dto/project.js';
import type { RuntimeUpdateActions, RuntimeUpdateRestoration } from './runtime-update.js';
import type { ConsoleReservationRequest } from './console-reservation.js';
import type { RuntimeRestartConfiguration, RuntimeRestartReview, RuntimeUpdateIdentity, RuntimeUpdateRetiringIdentity, RuntimeUpdateInfrastructure, RuntimeUpdatePlan, RuntimeUpdateProjectObservation, RuntimeUpdateStack, RuntimeUpdateStackObservation, RuntimeUpdateStatusObservation, RuntimeUpdateSelection, ReviewedRuntimeUpdateStack, VerifiedRuntimeReference } from '../shared/dto/runtime-update.js';

export type RuntimeUpdateCall = <T>(argv: readonly string[], options?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<T>;
interface ColdStartObservation {
  checked: boolean; candidate: string; current: string | null; schemaScope: 'node' | 'enrolled-node' | 'all'; coldStackAdmissionProtocol?: number | null;
  runtimeRestartProtocol?: number | null;
  directPairRestartProtocol?: number | null;
  coldConsoleProtocol?: number | null;
  preparedConsoleProtocol?: number | null;
  preservationRenewalProtocol?: number | null;
  infrastructure: {
    coverage: string;
    reason?: string;
    intentDigest?: string;
    containers?: Array<{ name: string; id?: string; action: string; issue?: string; changed?: string[] }>;
    controlPlaneDatabase?: { id?: string; action: string };
  };
}

const hash = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40}$/;
const LOCAL_PROBE_TIMEOUT_MS = 30_000;
const cleanBuild = (stamp: Pick<BuildStamp, 'dirty' | 'commit'> | null | undefined): stamp is Pick<BuildStamp, 'dirty' | 'commit'> => stamp?.dirty === false && commit.test(stamp.commit);
const projectKey = (stack: { project: string; stack: string }) => JSON.stringify([stack.project, stack.stack]);
const cliDist = 'packages/0/dist';
const runtimeInspections = new WeakMap<VerifiedRuntimeReference, Awaited<ReturnType<typeof inspectRuntimeArtifact>>>();

// Candidate output can include native error details. Only known observations
// belong in the durable refusal, and none of them authorizes retention.
const previewIssues = new Set(['inspection-unavailable', 'ownership-unverified', 'unhealthy', 'peer-unverified', 'peer-unhealthy', 'probe-unverified', 'probe-pending']);

/** Both the foreground stack stop and native restart use the candidate's own cold-start prediction. */
export async function reviewRuntimeInfrastructure(artifact: string, call: RuntimeUpdateCall,
  { requireLive = false, separateConsole = false, started, rollback }: {
    requireLive?: boolean; separateConsole?: boolean; started?: RuntimeUpdateInfrastructure;
    rollback?: Pick<RuntimeUpdateIdentity, 'backend' | 'revision'>;
  } = {}): Promise<{ current: string | null; infrastructure: RuntimeUpdateInfrastructure;
    preparedConsoleProtocol?: 1; preservationRenewalProtocol?: 1; directPairRestartProtocol?: 1 }> {
  const response = await call<ColdStartObservation & { returnCheck?: ColdStartObservation & { revision: number } }>(
    ['backend', 'select', artifact, '--check', ...(rollback ? ['--check-return', rollback.backend] : [])]);
  const target = validateColdPreview(artifact, response, { requireLive, separateConsole, paired: !!rollback, ...(started && { started }) });
  if (rollback) {
    const previous = response.returnCheck;
    if (artifact === rollback.backend || response.current !== rollback.backend || !previous ||
        !['node', 'enrolled-node', 'all'].includes(response.schemaScope) || !Number.isSafeInteger(rollback.revision) || rollback.revision < 1 ||
        previous.current !== rollback.backend || previous.revision !== rollback.revision ||
        previous.schemaScope !== response.schemaScope)
      throw Error('Missing or stale return preview for the selected runtime');
    const source = validateColdPreview(rollback.backend, previous, { requireLive, paired: true }).infrastructure;
    if (response.infrastructure.coverage !== previous.infrastructure.coverage ||
        source.digest !== target.infrastructure.digest || source.database !== target.infrastructure.database ||
        !isDeepStrictEqual(source.containers, target.infrastructure.containers))
      throw Error('Return preview does not match the reviewed infrastructure');
  }
  return target;
}

function validateColdPreview(artifact: string, response: ColdStartObservation,
  { requireLive, separateConsole, paired, started }: {
    requireLive: boolean; separateConsole?: boolean; paired: boolean; started?: RuntimeUpdateInfrastructure;
  }) {
  const infra = response.infrastructure;
  if (separateConsole && response.coldConsoleProtocol !== 1)
    throw Error('The cold controller cannot restore the independently selected Console');
  const coverage = infra?.coverage;
  const inspect = `Inspect omnitron backend select ${artifact} --check`;
  if (response.checked !== true || response.candidate !== artifact ||
      !(coverage === 'reviewed-declarations' || (!requireLive && coverage === 'certified-declarations')) ||
      !Array.isArray(infra?.containers) || !infra.intentDigest ||
      (paired && typeof infra.intentDigest !== 'string') || !hash.test(infra.intentDigest))
    throw Error(`Cannot verify retained infrastructure for the cold start (${infra?.reason ?? coverage ?? 'missing preview'}). ${inspect}`);
  const database = infra.controlPlaneDatabase;
  const resources = database ? [...infra.containers, { ...database, name: 'Control-plane PostgreSQL' }] : infra.containers;
  // Compare only well-formed observations. A falsy database must not become
  // an absent one, and RegExp.test would coerce a singleton array to a hash.
  if (paired && ((database !== undefined && (!database || typeof database !== 'object' || Array.isArray(database))) ||
      infra.containers.some(item => !item || typeof item.name !== 'string' || !item.name.trim()) ||
      resources.some(item => item.id !== undefined && typeof item.id !== 'string')))
    throw Error(`Malformed retained infrastructure preview. ${inspect}`);
  const changes = resources.filter(item => item.action !== 'retain' || !item.id || !hash.test(item.id))
    .map(item => {
      if (item.action === 'retain') return `${item.name}: retain (unverified container ID)`;
      if (item.action === 'unknown' && 'issue' in item && typeof item.issue === 'string' && previewIssues.has(item.issue))
        return `${item.name}: unknown (${item.issue})`;
      return `${item.name}: ${item.action}`;
    });
  const infrastructure: RuntimeUpdateInfrastructure = {
    schemaScope: response.schemaScope,
    ...(response.coldStackAdmissionProtocol === 1 && { coldStackAdmissionProtocol: 1 }),
    ...(response.runtimeRestartProtocol === 1 && { runtimeRestartProtocol: 1 }),
    digest: infra.intentDigest,
    containers: infra.containers.map(({ name, id }) => ({ name, id: id! })).sort((a, b) => a.name.localeCompare(b.name)),
    database: database?.id ?? null,
  };
  if (changes.length) {
    // Only an explicit probe blocker on the complete live, reviewed allocation
    // can defer post-start acceptance. Repeat the whole observation, never start.
    if (started && coverage === 'reviewed-declarations' && response.current === artifact &&
        (!database || database.action === 'retain') && infra.containers.every(item => item.changed === undefined) &&
        resources.every(item => item.id && hash.test(item.id) && (item.action === 'retain' ||
          (item.action === 'unknown' && 'issue' in item && item.issue === 'probe-pending'))) &&
        isDeepStrictEqual(infrastructure, started))
      throw new RuntimeObservationPending('infrastructure', 'Waiting for fresh native probes: ' + changes.join(', '));
    throw Error(`Cold start requires retained infrastructure. ${changes.join(', ')}. ${inspect}`);
  }
  return {
    current: response.current,
    ...(response.preparedConsoleProtocol === 1 && { preparedConsoleProtocol: 1 as const }),
    ...(response.preservationRenewalProtocol === 1 && { preservationRenewalProtocol: 1 as const }),
    ...(response.directPairRestartProtocol === 1 && { directPairRestartProtocol: 1 as const }),
    infrastructure,
  };
}

async function runtimeBuildCommit(runtimeRoot: string, console = false): Promise<string> {
  const value = JSON.parse(await fs.readFile(path.join(runtimeRoot, 'packages/0', console ? 'webapp/dist' : 'dist', 'BUILD.json'), 'utf8')) as BuildStamp;
  if (!cleanBuild(value)) throw Error('Cannot use a dirty or unknown installed build: ' + runtimeRoot);
  return value.commit;
}

export async function verifyRuntimeUpdateTarget(runtime: string, expectedHash?: string): Promise<VerifiedRuntimeReference> {
  const directory = await fs.realpath(runtime);
  const node = path.join(directory, 'node');
  const cli = path.join(directory, cliDist, 'cli/omnitron.js');
  let sourceCommit: string | undefined;
  const inspection = await inspectRuntimeArtifact(directory, expectedHash, undefined, async root => {
    if (root !== directory) throw Error('Runtime directory changed during verification');
    sourceCommit = await runtimeBuildCommit(directory);
    if (await runtimeBuildCommit(directory, true) !== sourceCommit) throw Error('Runtime and Console have different source revisions');
    if (await fs.realpath(node) !== node || await fs.realpath(cli) !== cli) throw Error('Native runtime entry points must be regular files at their sealed locations');
  });
  if (!sourceCommit) throw Error('Unconfirmed runtime revision');
  const { manifest } = inspection;
  const reference = Object.freeze({ artifact: manifest.sha256, commit: sourceCommit, directory, node, cli,
    nodeVersion: manifest.nodeVersion, platform: manifest.platform, arch: manifest.arch });
  runtimeInspections.set(reference, inspection);
  return reference;
}

/** A serialized reference describes a target; only this process's live proof can admit it. */
async function inspectedRuntime(reference: VerifiedRuntimeReference) {
  const inspection = runtimeInspections.get(reference);
  if (!inspection) throw Error('Runtime target has no in-process verification');
  await inspection.assertUnchanged();
  return inspection.manifest;
}

/** Only the reviewed retiring process can explain a pending shutdown. */
export function assertRetiringOwnerExited(previous: Pick<RuntimeUpdateIdentity, 'ownerPid' | 'ownerLifetime'>,
  observed: ReturnType<typeof readProcessLifetime>) {
  if (observed.state === 'dead') return;
  const relation = observed.state === 'alive' ? compareProcessLifetimes(previous.ownerLifetime, observed.identity) : 'unknown';
  if (relation === 'same')
    throw new RuntimeObservationPending('shutdown', 'Waiting for the reviewed execution owner to exit', previous.ownerPid);
  if (relation === 'unknown')
    throw new RuntimeObservationUnconfirmed('Cannot establish the lifetime of the retiring execution owner');
}

/** A review may observe an owned backup; it never certifies shutdown admission. */
export function assertLocalReview(status: RuntimeUpdateStatusObservation) {
  const execution = status?.execution;
  if (execution?.mode !== 'resident' || execution.phase !== 'active' || execution.connection?.status !== 'connected' ||
      execution.supervision?.type !== 'independent' || !execution.owner?.id || !Number.isSafeInteger(execution.epoch))
    throw Error('Local admission requires a connected, independently supervised execution owner');
  assertReviewableBackendActivity(execution.blockers, BACKEND_ACTIVITY_COUNTERS);
}

export function assertLocalIdle(status: RuntimeUpdateStatusObservation) {
  assertLocalReview(status);
  const execution = status.execution!;
  const backups = execution.blockers.backupOperations!;
  if (backups > 0) throw new RuntimeObservationPending('backup', 'Local update deferred while work is active: backupOperations=' + backups);
  if (execution.recovery?.status === 'pending')
    throw new RuntimeObservationPending('controller', execution.recovery.reason || 'Waiting for the current recovery certificate', status.pid);
  if (execution.recovery?.status !== 'ready') throw new RuntimeObservationUnconfirmed(execution.recovery?.reason || 'The current recovery certificate is unavailable');
}

/** A periodic infrastructure sweep can invalidate a certificate on either
 * side of a slow SDK scan. Only poll public status, never the scan or admission.
 * The private owner inventory and process lifetimes are still required at stop. */
export function observeShutdownStatus(plan: RuntimeUpdatePlan,
  read: (observation: RuntimeObservation) => Promise<RuntimeUpdateStatusObservation>,
  progress: (message: string) => void, budget = PROCESS_REVIEW_WAIT_MS, interval = 500) {
  const { before } = plan;
  const apps = new Map(plan.stacks.flatMap(stack => stack.apps.map(app => [app.handleKey, app] as const)));
  const pids = new Set(before.retiredPids);
  pids.delete(before.backendPid);
  pids.delete(before.guardianPid);
  let initial: unknown[] | undefined;
  return observeRuntimeUntil(async observation => {
    let status: RuntimeUpdateStatusObservation;
    try { status = await read(observation); }
    catch (error) {
      // Only the recovery field of an otherwise complete status proves pending.
      if (error instanceof RuntimeObservationPending)
        throw new RuntimeObservationUnconfirmed('Cannot observe ownership before shutdown', error);
      throw error;
    }
    observation.remaining();
    const execution = status?.execution;
    if (execution?.blockers?.backupOperations !== 0 || status.pid !== before.backendPid ||
        execution.owner?.id !== before.ownerId || execution.owner.pid !== before.ownerPid ||
        execution.supervision?.guardianPid !== before.guardianPid ||
        before.processInventory && execution.epoch !== before.processInventory.epoch)
      throw new RuntimeObservationConflict('Controller or ownership changed before shutdown');
    if (!Array.isArray(status.apps) || status.appsTotal !== status.apps.length ||
        new Set(status.apps.map(app => app.name)).size !== status.apps.length ||
        status.appsOnline !== status.apps.filter(app => app.status === 'online').length)
      throw new RuntimeObservationConflict('Incomplete application observation before shutdown');
    const missing = new Set(apps.keys());
    const processes = status.apps.map(({ name, generation, pid, status: state, mode, instances, restarts, processes: rows }) => {
      const app = apps.get(name);
      missing.delete(name);
      if ((app ? app.status !== state || app.generation !== (generation ?? null) || app.pid !== pid : state !== 'stopped') ||
          pid !== null && !pids.has(pid) || rows?.some(child => child.pid !== null && !pids.has(child.pid)))
        throw new RuntimeObservationConflict('Application or worker identity changed before shutdown');
      const children = rows?.map(child => ({
        name: child.name, type: child.type, pid: child.pid, status: child.status,
        instances: child.instances, declaredInstances: child.declaredInstances, restarts: child.restarts,
      })).sort((a, b) => a.name.localeCompare(b.name));
      return { name, generation, pid, state, mode, instances, restarts, children };
    }).sort((a, b) => a.name.localeCompare(b.name));
    if ([...missing].some(key => apps.get(key)!.status !== 'stopped') || initial && !isDeepStrictEqual(initial, processes))
      throw new RuntimeObservationConflict('Application inventory changed before shutdown');
    initial ??= processes;
    if (execution.recovery?.status === 'pending' && !before.processInventory)
      throw new RuntimeObservationUnconfirmed('Cannot wait for ownership without a reviewed process inventory');
    assertLocalIdle(status);
    return status;
  }, budget, 'Ownership did not settle before shutdown', interval, progress);
}

type RestartProbeStatus = Pick<Awaited<ReturnType<BackendControlService['status']>>,
  'pid' | 'instanceHome' | 'retired' | 'ticketId' | 'runtimeRestartProtocol' | 'runtimeRestartAdmissionProtocol'> &
  { runtime: BackendRuntimeStatus };

/** Only the two read-only ownership RPCs may be retried. The caller dispatches
 * admission outside this deadline, once, after the observation has settled. */
export function observeRestartProbe<T>(plan: RuntimeUpdatePlan, read: () => Promise<RestartProbeStatus>,
  probe: () => Promise<T>, allowBackups: boolean, progress: (message: string) => void,
  budget = LOCAL_PROBE_TIMEOUT_MS, interval = 500): Promise<T> {
  const before = plan.before;
  return observeRuntimeUntil(async observation => {
    const status = await read().catch(error => {
      throw new RuntimeObservationUnconfirmed('Cannot observe the reviewed controller', error);
    });
    observation.remaining();
    const execution = status.runtime;
    if (status.pid !== before.backendPid || status.instanceHome !== plan.instance ||
        status.retired !== false || status.ticketId !== null || status.runtimeRestartProtocol !== 1 ||
        status.runtimeRestartAdmissionProtocol !== 1 || execution?.mode !== 'resident' ||
        execution.phase !== 'active' || execution.connection?.status !== 'connected' ||
        execution.owner?.id !== before.ownerId || execution.owner.pid !== before.ownerPid ||
        execution.supervision?.type !== 'independent' || execution.supervision.guardianPid !== before.guardianPid ||
        !Number.isSafeInteger(execution.epoch) || before.processInventory && execution.epoch !== before.processInventory.epoch)
      throw new RuntimeObservationConflict('Control or execution ownership changed before local restart');
    assertReviewableBackendActivity(execution.blockers, BACKEND_ACTIVITY_COUNTERS);
    const backups = execution.blockers.backupOperations!;
    if (backups > 0 && !allowBackups) throw new RuntimeObservationConflict('Unexpected backup activity before restart');
    if (execution.recovery?.status === 'pending' && !backups)
      throw new RuntimeObservationPending('controller', 'Waiting for the reviewed ownership certificate', status.pid);
    if (execution.recovery?.status !== 'ready' && !(backups > 0 && execution.recovery?.status === 'pending'))
      throw new RuntimeObservationUnconfirmed('The reviewed ownership certificate is unavailable');
    try {
      return await probe();
    } catch (error) {
      // The private RPC preserves the error code and details across processes,
      // but the remote class prototype and error message are not evidence.
      const remote = error as { code?: unknown; details?: { stage?: unknown; pid?: unknown } } | undefined;
      if (error instanceof Error && remote?.code === 'RUNTIME_OBSERVATION_PENDING' && remote.details?.stage === 'controller' &&
          remote.details.pid === status.pid)
        throw new RuntimeObservationPending('controller', 'Waiting for the reviewed ownership snapshot', status.pid);
      if (error instanceof RuntimeObservationPending)
        throw new RuntimeObservationUnconfirmed('Unexpected ownership observation', error);
      throw error;
    }
  }, budget, 'Restart ownership did not settle', interval, progress);
}

/** A pending reply inside prepare can follow backup cancellation. Even a
 * subsequently healthy controller cannot confirm that admission succeeded. */
export async function admitRestartOnce(plan: RuntimeUpdatePlan, planDigest: string,
  configuration: RuntimeRestartConfiguration, service: Pick<BackendControlService, 'runtimeRestartPrepare'> &
    { status(): Promise<RestartProbeStatus> }, progress: (message: string) => void) {
  if (runtimeUpdatePlanDigest(plan) !== planDigest || configuration.ownerId !== plan.before.ownerId)
    throw new RuntimeObservationConflict('The admission request differs from the reviewed restart');
  const request = await observeRestartProbe(plan, () => service.status(), async () => ({
    planDigest, stacks: plan.stacks.map(stack => stack.runtimeScope),
    configurationSha256: restartConfigurationDigest(configuration), backups: plan.backupOperations,
  }), plan.backupOperations.length > 0, progress);
  return service.runtimeRestartPrepare(request);
}

/** A ready ownership checkpoint permits inspection/recovery, not acceptance of
 * a failed Console publication. Unknown side effects never authorize retry or
 * automatic rollback. Older controllers still require the native checks. */
export function assertRuntimeConsoleStartup(status: RuntimeUpdateStatusObservation, plan: RuntimeUpdatePlan, direction: 'target' | 'previous'): void {
  const startup = status.execution?.consoleStartup;
  if (!startup) return;
  if (startup.required && (startup.review?.digest !== runtimeUpdatePlanDigest(plan) || startup.review.direction !== direction))
    throw new RuntimeObservationUnconfirmed('Console startup belongs to another reviewed update or direction');
  if (startup.state === 'pending') throw new RuntimeObservationPending('console', 'Waiting for the reviewed Console startup observation', status.pid);
  if (startup.state !== 'ready') throw new RuntimeObservationUnconfirmed('Console startup is unconfirmed: ' + (startup.reason || 'No successful publication observation'));
}

// The controller which restores both directions must admit the exact review.
export function assertReviewedBoot(stack: RuntimeUpdateStack, digest: string, protocol: 1 | undefined) {
  const refusal = (reason: string) => Error('Local restart cannot prove reviewed boot for ' + stack.project + '/' + stack.stack + '. ' + reason);
  if (!stack.enabled) throw refusal('The saved stack is disabled.');
  if (!hash.test(digest)) throw refusal('The retained launch and infrastructure review digest is invalid.');
  if (stack.infrastructureMode === 'preserve') {
    if (stack.infrastructureReview === digest) return;
    const saved = stack.infrastructureReview && hash.test(stack.infrastructureReview)
      ? 'Saved preserve review ' + stack.infrastructureReview + '.' : 'The stack has no valid saved preserve review.';
    throw refusal(saved + ' Current retained launch and infrastructure review ' + digest +
      '. Compare omnitron stack status <project> <stack> with omnitron stack start <project> <stack> --dry-run --infrastructure preserve.');
  }
  if (stack.infrastructureMode !== 'reconcile' || stack.infrastructureReview !== null)
    throw refusal('One-time admission requires saved reconcile mode with an empty review.');
  if (protocol !== 1) throw refusal('One-time admission requires coldStackAdmissionProtocol@1 on the restoring controller.');
}

export function assertSameSavedSelection(prior: ReviewedRuntimeUpdateStack, now: RuntimeUpdateStack) {
  if (!prior.savedSelection) throw Error('The local update plan has no saved launch selection for ' + projectKey(prior));
  if (!isDeepStrictEqual(prior.savedSelection, now.selection)) throw new RuntimeObservationConflict('Saved launch selection changed for ' + projectKey(prior));
}

type RegistryPhase = 'prepare' | 'admit' | 'shutdown' | 'accept' | 'restore' | 'start';
type RegistryInventory = LocalRuntimeInventory & { ownerId: string | undefined };
type RegistryRead = { stack: ReviewedRuntimeUpdateStack; registeredPath: string; stop: string | undefined };

/** A registration alone cannot distinguish a pending or failed build from
 * the previous generation still serving traffic. Read the same registration
 * from the owner, including its verified publication, before projecting it
 * to the portable watch coordinates shared across a cold restart. */
export async function readRuntimeWatches(stacks: RuntimeUpdateStack[],
  client: Pick<IDaemonService, 'getWatchStatus' | 'inspectSourceWatch'>, verifyBuilds: boolean,
  expected?: readonly RuntimeUpdateWatch[], signal?: AbortSignal) {
  const all = new Map(stacks.flatMap(s => s.apps.map(a => [a.handleKey, a])));
  signal?.throwIfAborted();
  const view = await client.getWatchStatus();
  signal?.throwIfAborted();
  if (!Array.isArray(view.apps) || (view.apps.length && (view.enabled !== true || view.watching !== true)))
    throw Error('Development source watches cannot be verified');
  const seen = new Set<string>();
  const registrations = view.apps.map(watch => {
    if (seen.has(watch.name) || !all.has(watch.name) || !watch.generation ||
        watch.generation !== all.get(watch.name)!.generation || !path.isAbsolute(watch.directory))
      throw Error('Source watch disagrees with the running application generation: ' + watch.name);
    seen.add(watch.name);
    return { name: watch.name, directory: watch.directory };
  }).sort((a, b) => a.name.localeCompare(b.name));
  if (expected && !isDeepStrictEqual(registrations, expected))
    throw new RuntimeObservationConflict('The development source watches differ from the reviewed registrations');
  if (verifyBuilds) for (const watch of view.apps) {
    const observed = await client.inspectSourceWatch({ name: watch.name });
    signal?.throwIfAborted();
    if (observed.name !== watch.name || observed.online !== true || watch.definitionRevision !== 0 ||
        !isDeepStrictEqual(observed.registration, watch))
      throw new RuntimeObservationConflict('Source watch changed during registry review: ' + watch.name);
    const build = observed.build;
    if (!build || !Number.isSafeInteger(build.attempt) || build.attempt < 1 ||
        !Number.isSafeInteger(build.accepted) || build.accepted < 0 || !['pending', 'stable', 'failed'].includes(build.state))
      throw new RuntimeObservationUnconfirmed('Incomplete source publication evidence: ' + watch.name);
    if (build.state === 'pending')
      throw new RuntimeObservationPending('applications', 'Waiting for source publication: ' + watch.name);
    if (build.state !== 'stable' || build.accepted !== build.attempt)
      throw new RuntimeObservationConflict('Source publication was not accepted: ' + watch.name);
  }
  return registrations;
}

// Independent projects share the process-wide file and tree limits in
// registry-framework and sdk-transition. Never multiply those pools here.
const REGISTRY_PROJECT_CONCURRENCY = 3;

/** Refill free slots within one phase. Drain every issued read on failure
 * and preserve the original order of the proofs. */
export async function inspectRegistryGroup(reads: readonly RegistryRead[], phase: RegistryPhase,
  owner: { instance: string; ownerId: string; archiveScope?: object; watches?: readonly RuntimeUpdateWatch[] },
  inspect: typeof import('../../bin/sdk.js').inspectRuntimeRegistrySdk,
  progress: (message: string) => void, signal?: AbortSignal) {
  const started = performance.now();
  const proofs: (RuntimeRegistrySdk | undefined)[] = new Array(reads.length);
  const roots: string[] = [];
  for (const read of reads) {
    signal?.throwIfAborted();
    roots.push(await fs.realpath(read.registeredPath));
  }
  const overlaps = (i: number, j: number) => {
    const a = roots[i]!, b = roots[j]!;
    return reads[i]!.stack.project === reads[j]!.stack.project || a === b ||
      a.startsWith(path.join(b, path.sep)) || b.startsWith(path.join(a, path.sep));
  };
  const checkRoot = async (index: number) => {
    signal?.throwIfAborted();
    if (await fs.realpath(reads[index]!.registeredPath).catch(() => undefined) !== roots[index])
      throw Error('Registered project changed during SDK review');
  };
  const verify = async (index: number) => {
    const { stack, registeredPath, stop } = reads[index]!;
    const label = 'installed registry SDK for ' + projectKey(stack) + ' (' + phase + ')';
    if (phase !== 'prepare') progress('Verifying ' + label);
    const start = performance.now();
    const measured = await inspect(registeredPath, stack, stop, signal, owner);
    signal?.throwIfAborted();
    if ((measured && measured.root !== roots[index]) ||
        (phase !== 'prepare' && (!measured || !isDeepStrictEqual(stack.registrySdk, measured))))
      throw Error('Registry SDK evidence changed for ' + projectKey(stack));
    if (measured) progress('Verified ' + label + ' elapsedMs=' + Math.round(performance.now() - start));
    proofs[index] = measured;
  };
  const active = new Map<number, Promise<void>>();
  let failure: { reason: unknown } | undefined;
  try {
    for (let index = 0; index < reads.length; index++) {
      while (active.size >= REGISTRY_PROJECT_CONCURRENCY || [...active.keys()].some(other => overlaps(index, other))) {
        const running = [...active.keys()];
        await Promise.race(active.values());
        // Any registration can move while its peers work, including
        // one whose verification has just finished.
        for (const other of running) await checkRoot(other);
      }
      if (index > 0) await checkRoot(index);
      signal?.throwIfAborted();
      if (failure) throw failure.reason;
      active.set(index, verify(index).catch(reason => { failure ??= { reason }; }).finally(() => active.delete(index)));
    }
  } finally {
    await Promise.all(active.values());
  }
  signal?.throwIfAborted();
  if (failure) throw failure.reason;
  // Also catch a completed project moving while a slower peer drains.
  for (let index = 0; index < reads.length; index++) await checkRoot(index);
  signal?.throwIfAborted();
  progress('Registry SDK review (' + phase + ') elapsedMs=' + Math.round(performance.now() - started));
  return proofs;
}

/** Keep the catalogue binding in the observation. Only the SDK proof carries
 * the registered root into a plan, independently of the retained launch path. */
export function registeredStackInventory(projects: RuntimeUpdateProjectObservation, rows: RuntimeUpdateStackObservation[],
  status: RuntimeUpdateStatusObservation) {
  const stacks = localStackInventory(projects, rows, status);
  // localStackInventory has checked uniqueness and agreement of both catalogues.
  const roots = new Map(projects.projects.map(entry => [entry.name, entry.path]));
  const projectRootFor = (target: RuntimeUpdateStack) => {
    const root = roots.get(target.project);
    if (!root) throw Error('Missing project registration for ' + target.project);
    return root;
  };
  const stopFor = (target: RuntimeUpdateStack) => rows.find(row => row.project === target.project)
    ?.stacks.find(stack => stack.name === target.stack)?.stopOperation;
  return { ...stacks, stopFor, projectRootFor, ownerId: status.execution?.owner?.id };
}

/** Compare the complete, canonically ordered inventories. Diagnostics name fields,
 * never the contents of a release, a checkout, or an ownership certificate. */
export function assertRegistryInventory(phase: RegistryPhase, before: RegistryInventory, after: RegistryInventory) {
  const fail = (what: string): never => {
    throw Error('Local execution changed during registry SDK review (' + phase + '): ' + what);
  };
  if (!before.ownerId || before.ownerId !== after.ownerId) fail('owner');
  if (!isDeepStrictEqual(before.excluded, after.excluded)) fail('excluded stacks');
  if (isDeepStrictEqual(before.targets, after.targets)) return;
  if (before.targets.length !== after.targets.length) fail('stack membership');
  for (const [i, prior] of before.targets.entries()) {
    const current = after.targets[i]!;
    if (isDeepStrictEqual(prior, current)) continue;
    const key = projectKey(prior);
    if (key !== projectKey(current)) fail('stack membership at ' + key);
    if (prior.apps.length !== current.apps.length) fail(key + ' application membership');
    for (const [j, app] of prior.apps.entries()) {
      const next = current.apps[j]!;
      if (isDeepStrictEqual(app, next)) continue;
      const fields = (['name', 'handleKey', 'generation', 'pid', 'status', 'health', 'release'] as const)
        .filter(field => !isDeepStrictEqual(app[field], next[field]));
      fail(key + ' application ' + JSON.stringify(app.name) + ' ' + (fields.join(', ') || 'metadata'));
    }
    const fields = (['enabled', 'status', 'path', 'selection', 'runtimeScope', 'infrastructureMode', 'infrastructureReview'] as const)
      .filter(field => !isDeepStrictEqual(prior[field], current[field]));
    fail(key + ' ' + (fields.join(', ') || 'metadata'));
  }
  // Reject differences in array structure or metadata not understood by this version, too.
  fail('stack inventory');
}

/** A running registry consumer can drift while Console is being allocated.
 * Reject it before walking the installed trees. Never match new processes
 * against pre-restart PIDs on acceptance or restoration. */
export function assertRegistryServing(prior: ReviewedRuntimeUpdateStack, current: RuntimeUpdateStack,
  phase: 'prepare' | 'admit' | 'shutdown') {
  if (current.status !== 'running') throw Error('Registry SDK stack is not running: ' + projectKey(prior));
  if (!current.apps.length || prior.apps.length !== current.apps.length)
    throw Error('Registry SDK application membership changed for ' + projectKey(prior));
  for (const [i, app] of current.apps.entries()) {
    const reviewed = prior.apps[i]!;
    if (!app.generation || app.handleKey !== reviewed.handleKey || app.generation !== reviewed.generation ||
        app.pid !== reviewed.pid || !isDeepStrictEqual(app.release, reviewed.release))
      throw Error('Registry SDK application identity changed for ' + JSON.stringify(app.handleKey));
    if (app.status !== 'online' || app.health !== 'healthy') {
      // Persist only known verdicts, never untrusted probe text or extra application fields.
      const observed = <T extends string>(value: T, allowed: readonly NoInfer<T>[]) =>
        allowed.includes(value) ? value : 'unknown';
      const stage = observed(phase, ['prepare', 'admit', 'shutdown']);
      // localStackInventory admits only these stable process states.
      const status = observed(app.status, ['online', 'stopped', 'crashed', 'errored']);
      const health = observed(app.health, ['healthy', 'degraded', 'unhealthy', 'absent', 'unknown']);
      throw Error('Registry SDK application is not healthy and online: ' + JSON.stringify(app.handleKey) +
        ' (phase=' + stage + ', status=' + status + ', health=' + health + ')');
    }
  }
}

export function assertRegistryScope(prior: ReviewedRuntimeUpdateStack, current: RuntimeUpdateStack | undefined,
  stop: string | undefined, registeredPath: string): asserts current is RuntimeUpdateStack {
  if (!current?.enabled || !stop || prior.registrySdk?.stop !== stop || prior.registrySdk.registeredPath !== registeredPath ||
      current.path !== prior.path || projectKey(current) !== projectKey(prior) ||
      !isDeepStrictEqual(current.runtimeScope, prior.runtimeScope) || current.infrastructureMode !== 'preserve' ||
      current.infrastructureReview !== prior.startReview || !isDeepStrictEqual(current.sourceRenewals, prior.sourceRenewals))
    throw Error('Registry SDK registration or retained stop changed for ' + projectKey(prior));
  assertSameSavedSelection(prior, current);
}

/** A failed boot may have started only some reviewed applications. It cannot authorize a different stack or application. */
export function assertRollbackStackScope(plan: RuntimeUpdatePlan, current: LocalRuntimeInventory) {
  const reviewed = new Map(plan.stacks.map(stack => [projectKey(stack), stack]));
  if (reviewed.size !== current.targets.length) throw Error('Local stack membership changed since the reviewed update');
  for (const stack of current.targets) {
    const before = reviewed.get(projectKey(stack));
    if (!before || before.enabled !== stack.enabled || before.path !== stack.path || !isDeepStrictEqual(before.runtimeScope, stack.runtimeScope))
      throw Error('Local stack scope changed since the reviewed update: ' + projectKey(stack));
    if (before.savedSelection) assertSameSavedSelection(before, stack);
    if (before.preservationRenewal && (stack.infrastructureMode !== 'preserve' ||
        ![before.infrastructureReview, before.startReview].includes(stack.infrastructureReview)))
      throw Error('Preservation authority changed before rollback: ' + projectKey(stack));
    const handles = new Set(before.apps.map(app => app.handleKey));
    if (stack.apps.some(app => !handles.has(app.handleKey))) throw Error('An application is outside the reviewed rollback scope: ' + projectKey(stack));
  }
}

export async function withServingRollbackAdmission(
  service: Pick<BackendControlService, 'runtimeRollbackHold' | 'runtimeRollbackRelease'>,
  protocol: unknown,
  digest: string,
  stop: () => Promise<unknown>,
) {
  if (protocol !== 1)
    throw Error('The serving controller cannot hold the reviewed application inventory during cold rollback. Use a compatible managed backend handoff or a new forward plan.');
  const attempt = randomUUID();
  try {
    await service.runtimeRollbackHold({ digest, callerPid: process.pid, attempt });
    return await stop();
  } catch (error) {
    try { await service.runtimeRollbackRelease({ digest, attempt }); }
    catch (release) { throw new AggregateError([error, release], 'Cold rollback admission release is unconfirmed', { cause: release }); }
    throw error;
  }
}

export function assertLocalServiceTargets(config: ManagedRuntime | null): asserts config is ManagedRuntime {
  if (config?.scope !== 'user' || config.owner.label !== OWNER_LAUNCHD_LABEL || config.backend.label !== LAUNCHD_LABEL)
    throw Error('Local service commands address only the standard Omnitron user services');
}

export function assertLocalUpdatePlatform(): void {
  if (process.platform !== 'darwin')
    throw Error('Local runtime updates require macOS user services. For a managed Linux server, run omnitron fleet rollout plan from its controller.');
}

/** Stopped stacks can disappear from boot declarations while their containers remain retained. */
export function assertRetainedRuntimeInfrastructure(expected: RuntimeUpdateInfrastructure, boot: RuntimeUpdateInfrastructure,
  observed: readonly Pick<ContainerState, 'name' | 'containerId'>[]): void {
  if (boot.database !== expected.database) throw new RuntimeObservationConflict('The control-plane database identity changed');
  const reviewed = new Map(expected.containers.map(container => [container.name, container.id]));
  const native = new Map(observed.map(container => [container.name, container.containerId]));
  if (reviewed.size !== expected.containers.length || native.size !== observed.length)
    throw Error('Container identity observation contains duplicate names');
  for (const [name, id] of reviewed)
    if (native.get(name) !== id) throw new RuntimeObservationConflict('Retained native container identity changed: ' + name);
  for (const container of boot.containers)
    if (reviewed.get(container.name) !== container.id) throw new RuntimeObservationConflict('Unreviewed container in boot declarations: ' + container.name);
}

/** Complete a restored owner through the existing warm role handoffs. Repeating
 * this after a lost reply observes committed roles; it never starts an owner. */
export async function restoreRuntimeRoles(plan: RuntimeUpdatePlan, observe: () => Promise<RuntimeUpdateIdentity>,
  accept: () => Promise<unknown>, call: RuntimeUpdateCall, restoration: RuntimeUpdateRestoration): Promise<void> {
  if (!plan.configuration) return;
  const guardianPlan = async (file: string, intentSha256?: string, owner?: RuntimeUpdateIdentity) => {
    const { readSupervisorTransition, supervisorTransitionIntentDigest } = await import('./supervisor-transition.js');
    const transition = await readSupervisorTransition(file), digest = supervisorTransitionIntentDigest(transition);
    if (transition.before.instanceHome !== plan.instance || transition.before.scope !== plan.before.scope || transition.before.owner.artifact !== plan.before.owner ||
        transition.before.backend.artifact !== plan.target.artifact || transition.after.backend.artifact !== plan.before.guardian ||
        transition.backend.runtime !== plan.before.backend || transition.owner.id === plan.before.ownerId ||
        (owner && (transition.owner.id !== owner.ownerId || transition.owner.pid !== owner.ownerPid)) ||
        (intentSha256 && digest !== intentSha256)) throw Error('Guardian transaction differs from the reviewed runtime restoration');
    return { phase: transition.phase, reference: { file, intentSha256: digest } };
  };
  const resumeGuardian = async (reference: NonNullable<ReturnType<RuntimeUpdateRestoration['guardian']>>) => {
    const { phase } = await guardianPlan(reference.file, reference.intentSha256);
    if (phase === 'complete') return;
    if (phase === 'prepared') await call(['backend', 'guardian', 'apply', reference.file, '--check']);
    await call(['backend', 'guardian', 'apply', reference.file]);
  };
  // A retired/configured guardian may have no healthy backend yet. Its own
  // durable transaction verifies native ownership before resuming that stage.
  const pending = restoration.guardian();
  if (pending) await resumeGuardian(pending);
  let roles = await observe();
  if (roles.owner !== plan.before.owner || roles.ownerId === plan.before.ownerId ||
      ![plan.target.artifact, plan.before.backend].includes(roles.backend))
    throw Error('Cannot complete restoration without its verified replacement owner and controller');
  if (roles.backend === plan.target.artifact && roles.guardian === plan.target.artifact) {
    await accept();
    if (plan.before.backend !== plan.target.artifact) {
      await call(['backend', 'upgrade', path.join(plan.instance, 'runtime/releases', plan.before.backend, cliDist)]);
      roles = await observe();
    }
  }
  if (roles.backend !== plan.before.backend) throw Error('Previous backend restoration is unconfirmed');
  if (roles.guardian !== plan.before.guardian) {
    if (pending) throw Error('Recorded guardian restoration is unconfirmed');
    if (roles.guardian !== plan.target.artifact) throw Error('Guardian changed outside the reviewed restoration');
    const transition = await call<{ file: string }>(['backend', 'guardian', 'prepare', path.join(plan.instance, 'runtime/releases', plan.before.guardian)]);
    const { phase, reference } = await guardianPlan(transition.file, undefined, roles);
    if (phase !== 'prepared') throw Error('A new guardian restoration must be prepared before its first effect');
    await restoration.recordGuardian(reference);
    await resumeGuardian(reference);
  }
}

/** Native supervision and application admission share the local update authority. */
export async function runtimeUpdateActions({ runtime: reference, instance: home, call, run, progress = () => {} }: {
  runtime: VerifiedRuntimeReference; instance: string; call: RuntimeUpdateCall; run: ReleaseCommand; progress?: (message: string) => void;
}): Promise<RuntimeUpdateActions> {
  const runtime = reference.directory;
  const installation = path.join(home, 'runtime');
  const installed = (id: string) => {
    if (!hash.test(id)) throw Error('The operation requires an installed runtime SHA-256');
    return path.join(installation, 'releases', id);
  };
  const manifest = await inspectedRuntime(reference);
  const journalChecks = new Map<string, () => Promise<void>>();
  const checkJournals = async (artifact: string) => {
    const check = journalChecks.get(artifact) ?? sourceControllerJournalCheck(home, artifact);
    journalChecks.set(artifact, check);
    await check();
  };
  const checkRestorationJournals = async (plan: RuntimeUpdatePlan) => {
    await checkJournals(plan.before.backend);
    if (plan.configuration && plan.before.backend !== plan.target.artifact) await checkJournals(plan.target.artifact);
  };
  const [{ readManagedRuntime, verifyManagedIsolation }, { assertCleanManagedShutdown }, { assertResidentServicesStopped },
    { getContainerState, listManagedContainers }, { assertConsoleOwnership, consoleContainerName, assertConsoleBuild, inspectInstalledConsole }, { readSavedDaemonConfig },
    { createDaemonClient }] = await Promise.all([
    import('./managed-runtime.js'), import('./owner-reconciliation.js'), import('../commands/service-resident.js'),
    import('../infrastructure/container-runtime.js'), import('../webapp/console-container.js'),
    import('../config/saved.js'),
    import('./daemon-client.js'),
  ]);
  // Human-only lifecycle commands must not inherit the enclosing JSON RPC envelope.
  const raw = (id: string, args: string[]) => run(home, path.join(installed(id), 'node'), [path.join(installed(id), cliDist, 'cli/omnitron.js'), ...args], {
    timeoutMs: 10 * 60_000, env: { OMNITRON_OUTPUT: 'human' },
  });
  const observeCall = <T>(args: readonly string[], observation?: RuntimeObservation): Promise<T> =>
    call<T>(args, observation ? { timeoutMs: observation.remaining(), signal: observation.signal } : undefined);
  const shutdownStatus = (plan: RuntimeUpdatePlan) => observeShutdownStatus(plan,
    observation => observeCall<RuntimeUpdateStatusObservation>(['status'], observation), progress);
  const consoleState = async (observation?: RuntimeObservation, reviewPublication = false) => {
    const state = await getContainerState(consoleContainerName(home), { orThrow: true, fullId: true });
    const running = state?.status === 'running';
    if (Boolean(readSavedDaemonConfig(path.join(home, 'config.json'))?.webapp) !== running)
      throw Error('Serving Console disagrees with its saved boot policy');
    if (!state) return { artifact: null, commit: null };
    const containerId = assertConsoleOwnership(state, home);
    if (state.status === 'exited') return { artifact: null, commit: null };
    if (!running || state.health !== 'healthy') throw Error('Console has no healthy native serving identity');
    if (nativeProbeIssue(state, true)) throw Error('Console requires a fresh successful native probe');
    const mount = state.mounts?.find(volume => volume.target === '/usr/share/nginx/html');
    const id = mount && path.relative(path.join(installation, 'releases'), mount.source).split(path.sep)[0];
    if (!mount?.readOnly || !id || !hash.test(id) || mount.source !== path.join(installed(id), 'packages/0/webapp/dist'))
      throw Error('Serving Console does not have a verified installed rollback artifact');
    const stamp = readBuildStamp(mount.source);
    if (!cleanBuild(stamp)) throw Error('Mounted Console has no clean installed build');
    const timeout = AbortSignal.timeout(observation?.remaining(LOCAL_PROBE_TIMEOUT_MS) ?? LOCAL_PROBE_TIMEOUT_MS);
    const confirmed = await assertConsoleBuild(state, stamp, observation ? AbortSignal.any([observation.signal, timeout]) : timeout, home);
    if (confirmed.startedAt !== state.startedAt) throw Error('Console generation changed during verification');
    if (nativeProbeIssue(confirmed, true)) throw Error('Console requires a fresh successful native probe');
    if (!reviewPublication) return { artifact: id, commit: stamp.commit, containerId };
    const bindings = state.portBindings?.['80/tcp'];
    const config = state.mounts?.find(volume => volume.target === '/etc/nginx/nginx.conf');
    if (bindings?.length !== 1 || !config?.readOnly || config.source !== path.join(home, 'webapp/nginx/nginx.conf'))
      throw Error('Console allocation requires the native publication address and the instance configuration mount');
    return { artifact: id, commit: stamp.commit, publication: { containerId, address: bindings[0]!.address, port: bindings[0]!.port,
      configuration: await consoleConfigIdentity(home) } };
  };
  const allocation = (plan: RuntimeUpdatePlan, direction: 'target' | 'previous') => {
    const release = reviewedRuntimeConsole(plan, direction);
    return release && plan.consolePublication
      ? new ReviewedConsoleAllocation(home, runtimeUpdatePlanDigest(plan), direction, release, plan.consolePublication, plan.target) : null;
  };
  const reservedConsole = (request: ConsoleReservationRequest) => {
    if (request.instance !== home) throw Error('Console reservation belongs to another instance');
    return new ReviewedConsoleAllocation(home, request.reservation, 'target', request.target, request.publication, request.target);
  };
  const installationState = async (observation?: RuntimeObservation) => {
    const state = await observeCall<{ directory: string; selection: RuntimeSelection | null; activation: unknown }>(['backend', 'installation'], observation);
    if (state.directory !== installation || (!state.selection || !hash.test(state.selection.current)) || state.activation) throw Error('Local native installation is unsettled or belongs to another instance');
    return state.selection;
  };
  const identity = async (status: RuntimeUpdateStatusObservation, { requireIdle = true, observation, preparing = false }: {
    requireIdle?: boolean; observation?: RuntimeObservation | undefined; preparing?: boolean;
  } = {}): Promise<RuntimeUpdateIdentity> => {
    if (requireIdle) assertLocalIdle(status);
    const execution = status.execution;
    const config = await readManagedRuntime(home);
    if (!config || execution?.mode !== 'resident' || execution.connection?.status !== 'connected' || execution.phase !== 'active' ||
        !Array.isArray(status.apps) || !execution.owner?.id || !Number.isSafeInteger(execution.supervision?.guardianPid)) throw Error('Live native execution identity is incomplete');
    assertLocalUpdatePlatform();
    assertLocalServiceTargets(config);
    const selection = await installationState(observation);
    const ownerPid = execution.owner.pid, guardianPid = execution.supervision!.guardianPid;
    await verifyManagedIsolation(config, ownerPid, guardianPid, status.pid);
    const parent = await run(home, '/bin/ps', ['-p', String(status.pid), '-o', 'ppid='], {
      timeoutMs: observation?.remaining(LOCAL_PROBE_TIMEOUT_MS) ?? LOCAL_PROBE_TIMEOUT_MS, ...(observation && { signal: observation.signal }),
    });
    if (Number(parent.trim()) !== guardianPid) throw Error('Serving backend is not a child of the reviewed native guardian');
    const life = readProcessLifetime(ownerPid);
    if (life.state !== 'alive') throw Error('Cannot establish execution owner process lifetime');
    if (!cleanBuild(status.build) || await runtimeBuildCommit(installed(selection.current)) !== status.build.commit ||
        !cleanBuild(execution.ownerBuild) || await runtimeBuildCommit(installed(config.owner.artifact)) !== execution.ownerBuild.commit) throw Error('Native roles disagree with the serving backend or owner');
    const owner = await privateControlClient<ExecutionHostService>(path.join(config.directory, 'owner.sock'), 'OmnitronExecution',
      preparing ? PROCESS_REVIEW_WAIT_MS : observation?.remaining(), observation?.remaining(LOCAL_PROBE_TIMEOUT_MS) ?? LOCAL_PROBE_TIMEOUT_MS);
    try {
      const processes = await readRetiringRuntimeProcesses(() => owner.service.snapshot(EXECUTION_INVENTORY), status, guardianPid, preparing ? 'prepare' : 'verify', progress);
      return { backend: selection.current, owner: config.owner.artifact, guardian: config.backend.artifact,
        backendCommit: status.build.commit, ownerCommit: execution.ownerBuild.commit, scope: config.scope, ownerId: execution.owner.id,
        ownerPid, ownerLifetime: life.identity, guardianPid, backendPid: status.pid, revision: selection.revision,
        ...processes };
    } finally { await owner.close(); }
  };
  const inventory = async (status: RuntimeUpdateStatusObservation, observation?: RuntimeObservation) => {
    const projects = await observeCall<RuntimeUpdateProjectObservation>(['project', 'list'], observation);
    if (projects?.online !== true) throw Error('A live project catalogue is required');
    const rows = projects.projects.length ? await observeCall<RuntimeUpdateStackObservation[]>(['stack', 'list'], observation) : [];
    return registeredStackInventory(projects, rows, status);
  };
  const archiveScope = {};
  const checkRegistry = async (plan: RuntimeUpdatePlan, phase: RegistryPhase, live?: Awaited<ReturnType<typeof inventory>>, observation?: RuntimeObservation) => {
    if (!plan.stacks.some(stack => stack.registrySdk)) return undefined;
    const { inspectRuntimeRegistrySdk, retainedStopId } = await import('../../bin/sdk.js');
    const verifyScope = (snapshot: NonNullable<typeof live>, stack: ReviewedRuntimeUpdateStack) => {
      const current = snapshot.targets.find(item => projectKey(item) === projectKey(stack));
      assertRegistryScope(stack, current, retainedStopId(snapshot.stopFor(stack)), snapshot.projectRootFor(stack));
      if (phase === 'admit' || phase === 'shutdown') {
        if (snapshot.ownerId !== plan.before.ownerId) throw Error('Registry SDK owner changed before ' + phase);
        assertRegistryServing(stack, current, phase);
      }
    };
    if (live) {
      for (const stack of plan.stacks) if (stack.registrySdk) verifyScope(live, stack);
      // Acceptance already read the replacement owner's watches.
      if (phase !== 'accept') await watches(live.targets, observation, true, plan.watches);
    }
    // Between retirement and startup only the approved stop ID is available.
    // The new owner must independently confirm it again before acceptance.
    const reads = plan.stacks.flatMap(stack => stack.registrySdk
      ? [{ stack, registeredPath: stack.registrySdk.registeredPath, stop: stack.registrySdk.stop }] : []);
    await inspectRegistryGroup(reads, phase, { instance: home, ownerId: plan.before.ownerId, archiveScope, watches: plan.watches },
      inspectRuntimeRegistrySdk, progress, observation?.signal);
    if (!live) return undefined;
    // The byte scan can outlast an owner or a worker. Never publish the old
    // observation as evidence for a registration or generation that moved.
    const status = phase === 'shutdown' ? await shutdownStatus(plan)
      : await observeCall<RuntimeUpdateStatusObservation>(['status'], observation);
    const fresh = await inventory(status, observation);
    assertRegistryInventory(phase, live, fresh);
    for (const stack of plan.stacks) if (stack.registrySdk) verifyScope(fresh, stack);
    await watches(fresh.targets, observation, true, plan.watches);
    return status;
  };
  const watches = async (stacks: RuntimeUpdateStack[], observation?: RuntimeObservation, verifyBuilds = false,
    expected?: readonly RuntimeUpdateWatch[]) => {
    const client = createDaemonClient(undefined, observation?.remaining());
    try {
      return await readRuntimeWatches(stacks, client, verifyBuilds, expected, observation?.signal);
    } finally { await client.disconnect(); }
  };
  const runtimeControl = async <T>(body: (service: BackendControlService, status: Awaited<ReturnType<BackendControlService['status']>>) => Promise<T>, expectedPid?: number): Promise<T> => {
    const client = createDaemonClient();
    let address: { socket: string };
    try { address = await (await client.service<BackendRpcService>('OmnitronBackend')).controlAddress(); }
    finally { await client.disconnect(); }
    const control = await privateControlClient<BackendControlService>(address.socket, 'OmnitronBackendControl', 10 * 60_000, LOCAL_PROBE_TIMEOUT_MS);
    try {
      const status = await control.service.status();
      if (status.instanceHome !== home || status.runtimeRestartProtocol !== 1 || status.runtimeRestartAdmissionProtocol !== 1 ||
          expectedPid !== undefined && status.pid !== expectedPid)
        throw Error('The serving controller cannot admit the reviewed local update; update the backend through its managed handoff before preparing an owner update');
      return await body(control.service, status);
    } finally { await control.close(); }
  };
  const retainedConfiguration = async (plan: RuntimeUpdatePlan): Promise<RuntimeRestartConfiguration> =>
    runtimeControl(service => observeRestartProbe(plan, () => service.status(),
      () => service.runtimeRestart({ stacks: plan.stacks.map(stack => stack.runtimeScope) }), false, progress), plan.before.backendPid);
  const retainedReview = async (stacks: RuntimeUpdateStack[], plan?: RuntimeUpdatePlan): Promise<RuntimeRestartReview> =>
    runtimeControl(service => {
      const review = () => service.runtimeRestartReview({ stacks: stacks.map(stack => stack.runtimeScope) });
      return plan ? observeRestartProbe(plan, () => service.status(), review, plan.backupOperations.length > 0, progress) : review();
    }, plan?.before.backendPid);
  // The immutable old approval is held by the serving monitor, not by the
  // current Docker inspection. Fetch both through the incumbent's existing
  // private protocols, retaining only public digests and IDs in the plan.
  const preservationRenewals = async (stacks: RuntimeUpdateStack[], configuration: RuntimeRestartConfiguration,
    before: RuntimeUpdateIdentity, capability: 1 | undefined) => {
    const stale = stacks.filter(stack => stack.infrastructureMode === 'preserve' && stack.infrastructureReview &&
      stack.infrastructureReview !== configuration.stacks.find(item => projectKey(item) === projectKey(stack.runtimeScope))?.review.digest);
    const renewals = new Map<string, Awaited<ReturnType<typeof reviewRetainedPreservation>>>();
    if (!stale.length || !capability) return renewals;
    const processes = renewalOwnerInventory(before, configuration);
    await runtimeControl(async (service, status) => {
      if (status.retired || status.ticketId || status.backendHandoffReviewProtocol !== 1 ||
          status.runtime?.owner?.id !== before.ownerId || status.runtime.epoch !== processes.epoch)
        throw Error('A stable private handoff review is required for a preserved restart');
      const observation = await service.handoffReview();
      assertBackendHandoffReview(observation, { pid: before.backendPid, entry: status.entry, instanceHome: home,
        ownerId: before.ownerId, epoch: processes.epoch, inventory: processes.digest, runtimeHash: before.backend });
      const record = observation.record;
      if (record.registryDigest !== configuration.registryDigest)
        throw Error('The project registry changed during preservation review');
      for (const stack of stale) {
        const key = projectKey(stack.runtimeScope);
        const retained = configuration.stacks.filter(item => projectKey(item) === key);
        const monitors = record.state.projects.infrastructure.filter(item => item.key === stack.runtimeScope.project + '/' + stack.runtimeScope.stack);
        if (retained.length !== 1 || monitors.length !== 1 || !monitors[0]?.allocation)
          throw Error('The retained launch or its infrastructure monitor is ambiguous');
        renewals.set(key, await reviewRetainedPreservation(stack, retained[0]!, monitors[0].infrastructure, configuration.projects));
      }
    }, before.backendPid);
    return renewals;
  };
  const recheckRenewals = async (plan: RuntimeUpdatePlan, configuration: RuntimeRestartConfiguration) => {
    if (!plan.stacks.some(item => item.preservationRenewal)) return;
    const fresh = await preservationRenewals(plan.stacks, configuration, plan.before, 1);
    for (const stack of plan.stacks) {
      if (!isDeepStrictEqual(stack.preservationRenewal, fresh.get(projectKey(stack.runtimeScope))))
        throw Error('Native renewal changed after review for ' + projectKey(stack));
    }
  };
  const sameRetainedIntent = async (plan: RuntimeUpdatePlan, current: RuntimeRestartConfiguration): Promise<boolean> => {
    if (!plan.configuration) return false;
    const retained = await readRestartConfiguration(home, plan.configuration.sha256);
    return restartIntentDigest(retained) === restartIntentDigest(current);
  };
  const backupReview = async (current: OperationReceipt[], reviewed?: OperationReceipt[]) => {
    if (!reviewed) return retainReviewedBackups(current, reviewed, async () => null);
    const client = createDaemonClient();
    try {
      return await retainReviewedBackups(current, reviewed, async id =>
        (await client.service<BackupRpcService>('OmnitronBackups')).getOperation({ id }));
    } finally { await client.disconnect(); }
  };
  const verifyPreviousOwnerDefaults = async (configuration: RuntimeRestartConfiguration) => {
    const managed = await readManagedRuntime(home);
    if (!managed) throw Error('Retained restart requires managed execution');
    const { loadRegisteredStartupEcosystem } = await import('./startup-config.js');
    assertRestartOwnerDefaults(await loadRegisteredStartupEcosystem(managed.cwd), configuration.watchConfig);
  };
  const verifyRetainedLaunches = async (plan: RuntimeUpdatePlan, ownerId: string, observation?: RuntimeObservation) => {
    if (!plan.configuration) return;
    const configuration = await readRestartConfiguration(home, plan.configuration.sha256);
    const managed = await readManagedRuntime(home);
    if (!managed) throw Error('Retained launch verification requires managed execution');
    const owner = await privateControlClient<ExecutionHostService>(path.join(managed.directory, 'owner.sock'), 'OmnitronExecution',
      observation?.remaining(), observation?.remaining(LOCAL_PROBE_TIMEOUT_MS) ?? LOCAL_PROBE_TIMEOUT_MS);
    try {
      const snapshot = await owner.service.snapshot(EXECUTION_INVENTORY);
      if (snapshot.status.owner.id !== ownerId) throw new RuntimeObservationConflict('Replacement owner changed during application observation');
      if (snapshot.status.phase !== 'active') throw new RuntimeObservationConflict('Replacement owner is no longer active');
      if (snapshot.status.inFlight !== 0) throw new RuntimeObservationPending('applications', 'Replacement owner has unsettled applications');
      for (const stack of configuration.stacks) for (const expected of stack.launches) {
        const actual = snapshot.apps.find(app => app.info.name === expected.name)?.entry;
        if (!actual || !isDeepStrictEqual(restartLaunchIntent(actual), restartLaunchIntent(expected)))
          throw new RuntimeObservationConflict('Application differs from the retained next-start intent: ' + expected.name);
      }
    } finally { await owner.close(); }
  };
  const startReview = async (stack: RuntimeUpdateStack, observation?: RuntimeObservation): Promise<{ digest: string; selection: RuntimeUpdateSelection }> => {
    const args = ['stack', 'start', stack.project, stack.stack, '--infrastructure', 'preserve'];
    const review = await observeCall<StackStartReview>([...args, '--dry-run'], observation);
    const inspected = review.targets?.[0]?.infrastructure;
    if (!(typeof review.digest === 'string' && hash.test(review.digest)) || review.project !== stack.project || review.stack !== stack.stack || review.targets?.length !== 1 ||
        review.targets[0]!.node !== 'local' || !Array.isArray(inspected?.containers)) {
      throw Error(['Cannot establish launch and infrastructure for ' + projectKey(stack), ...reviewTargetFailures(review.targets)].join('\n'));
    }
    let selection: RuntimeUpdateSelection;
    if (typeof review.selection?.release === 'string' && !review.selection.workingTree) {
      if (stack.selection.kind === 'release') {
        if (stack.selection.id !== review.selection.release) throw Error('Saved and reviewed releases disagree for ' + projectKey(stack));
        selection = stack.selection;
      } else {
        const release = await observeCall<SelectedRelease>(['release', 'show', review.selection.release], observation);
        if (release.id !== review.selection.release || !hash.test(release.manifestSha256)) throw Error('Release identity is incomplete for ' + projectKey(stack));
        selection = { kind: 'release', id: release.id, manifestSha256: release.manifestSha256 };
      }
    } else if (review.selection?.workingTree === true && !review.selection.release && stack.selection.kind !== 'release') selection = { kind: 'working-tree' };
    else throw Error('Saved launch and reviewed release disagree for ' + projectKey(stack));
    return { digest: review.digest, selection };
  };
  const coldPreview = async (artifact: string, observation?: RuntimeObservation, started?: RuntimeUpdateInfrastructure) =>
    (await reviewRuntimeInfrastructure(artifact, args => observeCall(args, observation), started ? { started } : {})).infrastructure;
  const stopped = async (previous: RuntimeUpdateRetiringIdentity) => {
    const config = await readManagedRuntime(home);
    if (!config || config.scope !== previous.scope) throw Error('Native service instance changed');
    assertLocalServiceTargets(config);
    assertRetiringOwnerExited(previous, readProcessLifetime(previous.ownerPid));
    assertResidentServicesStopped(config.scope);
    await assertCleanManagedShutdown(config, { pid: previous.ownerPid, lifetime: previous.ownerLifetime }, previous.retiredPids,
      previous.backendPid === null ? previous.native : undefined);
  };
  const sameOwner = (a: RuntimeUpdateIdentity, b: RuntimeUpdateIdentity) => (['scope', 'ownerId', 'ownerLifetime', 'ownerPid', 'guardianPid', 'backendPid', 'revision', 'backend', 'guardian', 'owner'] as const).every(k => a[k] === b[k]);
  const accept = async (plan: RuntimeUpdatePlan, direction: 'target' | 'previous', inspected = false, interim = false) => {
    const target = direction === 'target', expect = target || interim ? plan.target.artifact : plan.before.backend;
    let registry: ReturnType<typeof checkRegistry> | undefined;
    const observe = async (observation?: RuntimeObservation) => {
      const status = await observeStartingController(() => observeCall<RuntimeUpdateStatusObservation>(['status'], observation));
      const roles = await identity(status, { requireIdle: false, observation });
      if (roles.backend !== expect || roles.guardian !== (target || interim ? expect : plan.before.guardian) ||
          roles.owner !== (target ? expect : plan.before.owner) || roles.ownerId === plan.before.ownerId)
        throw new RuntimeObservationConflict('The reviewed roles have not taken ownership');
      if (status.execution?.recovery?.status === 'pending')
        throw new RuntimeObservationPending('controller', status.execution.recovery.reason ?? 'Controller startup observation is pending', status.pid);
      if (status.execution?.recovery?.status !== 'ready') throw Error('The serving controller has no recovery readiness evidence');
      assertRuntimeConsoleStartup(status, plan, direction);
      const [web, stacks] = await Promise.all([consoleState(observation), inventory(status, observation)]);
      const reviewedConsole = reviewedRuntimeConsole(plan, direction);
      if (web.artifact !== (reviewedConsole?.artifact ?? null) || web.commit !== (reviewedConsole?.commit ?? null))
        throw new RuntimeObservationConflict('The serving Console has not reached its reviewed version');
      await allocation(plan, direction)?.assertPublished(web.containerId);
      if (stacks.targets.length !== plan.stacks.length || !isDeepStrictEqual(stacks.excluded, plan.excluded))
        throw new RuntimeObservationConflict('Local stack membership differs from the plan');
      const observed = new Map(stacks.targets.map(stack => [projectKey(stack), stack]));
      const results = plan.stacks.map(prior => {
        const now = observed.get(projectKey(prior));
        if (!now || now.enabled !== prior.enabled || now.infrastructureMode !== prior.infrastructureMode || now.path !== prior.path || !isDeepStrictEqual(now.runtimeScope, prior.runtimeScope) ||
            now.apps.length !== prior.apps.length) throw new RuntimeObservationConflict('Stack intent differs from the plan: ' + projectKey(prior));
        if (prior.preservationRenewal && now.infrastructureReview === prior.infrastructureReview && now.status !== 'running')
          throw new RuntimeObservationPending('applications', 'Waiting for native renewal of ' + projectKey(prior));
        if (now.infrastructureReview !== (prior.preservationRenewal ? prior.startReview : prior.infrastructureReview) ||
            !isDeepStrictEqual(now.sourceRenewals, prior.sourceRenewals))
          throw new RuntimeObservationConflict('Preservation review differs from the plan: ' + projectKey(prior));
        if (now.status !== 'running') throw new RuntimeObservationPending('applications', 'Waiting for ' + projectKey(prior));
        assertSameSavedSelection(prior, now);
        for (const app of prior.apps) {
          const current = now.apps.find(v => v.handleKey === app.handleKey);
          if (current?.status !== 'online' || !current.generation || current.generation === app.generation)
            throw new RuntimeObservationPending('applications', 'Waiting for a verified new generation of ' + app.handleKey);
          if (prior.registrySdk && current.health !== 'healthy')
            throw new RuntimeObservationPending('health', 'Waiting for a healthy registry SDK generation of ' + app.handleKey);
          if ((app.release && !isDeepStrictEqual(current.release, app.release)) || (prior.selection.kind === 'release' &&
              (current.release?.id !== prior.selection.id || current.release?.manifestSha256 !== prior.selection.manifestSha256)))
            throw new RuntimeObservationConflict('Running release differs from the plan: ' + app.handleKey);
          const regression = runtimeUpdateHealthRegression(app, current);
          if (regression) throw new RuntimeObservationPending('health', regression);
        }
        return { project: now.project, stack: now.stack, selection: prior.selection,
          ...(target && prior.registrySdk && { registrySdk: prior.registrySdk }),
          apps: now.apps.map(({ handleKey, generation, health, release }) => ({ handleKey, generation, health, release })) };
      });
      const watching = await watches(stacks.targets, observation, plan.stacks.some(stack => stack.registrySdk));
      if (!isDeepStrictEqual(watching, plan.watches)) throw new RuntimeObservationConflict('The development stack has not restored its original source watches');
      await verifyRetainedLaunches(plan, roles.ownerId, observation);
      for (const prior of plan.configuration ? [] : plan.stacks) {
        const current = observed.get(projectKey(prior));
        if (!current) throw new RuntimeObservationConflict('Stack disappeared from the accepted inventory');
        const review = await startReview(current, observation);
        if (!isDeepStrictEqual(review.selection, prior.selection) || review.digest !== prior.startReview)
          throw new RuntimeObservationConflict('Launch declaration, volumes or runtime selection changed for ' + projectKey(prior));
      }
      let actual: RuntimeUpdateInfrastructure;
      try { actual = await coldPreview(expect, observation, inspected ? undefined : plan.infrastructure); }
      catch (error) {
        // JSON carries an explicit pending code from the serving process. A
        // foreign lease or an unclassified transport error is not startup work.
        const reported = error instanceof CommandResultError ? error.details['reported'] as { stage?: string; pid?: number } | undefined : undefined;
        if (error instanceof CommandResultError && error.code === 'RUNTIME_OBSERVATION_PENDING' &&
            reported?.pid === status.pid && ['installation', 'controller'].includes(reported.stage ?? ''))
          throw new RuntimeObservationPending(reported!.stage!, error.message, status.pid);
        throw error;
      }
      observation?.remaining();
      const retained = await listManagedContainers({ orThrow: true, checkNames: new Set(plan.infrastructure.containers.map(container => container.name)) });
      assertRetainedRuntimeInfrastructure(plan.infrastructure, actual, retained);
      observation?.remaining();
      registry = checkRegistry(plan, 'accept', stacks, observation);
      await registry;
      observation?.remaining();
      return { backend: roles.backend, owner: roles.owner, guardian: roles.guardian, ownerId: roles.ownerId, console: web, stacks: results, watches: watching };
    };
    const verify = async (observation: RuntimeObservation) => {
      try { return await observe(observation); }
      catch (error) {
        if (error instanceof RuntimeObservationPending || error instanceof RuntimeObservationConflict || error instanceof RuntimeObservationUnconfirmed) throw error;
        throw new RuntimeObservationUnconfirmed('Local batch acceptance is unconfirmed: ' + (error instanceof Error ? error.message : String(error)), error);
      }
    };
    if (!inspected) progress('Waiting for the serving Console and independently observed application generations');
    try {
      return await (inspected ? withRuntimeObservation(verify, 15 * 60_000, 'Local batch inspection remains unconfirmed')
        : observeRuntimeUntil(verify, 15 * 60_000, 'Local batch acceptance remains unconfirmed', 2000, progress));
    } finally {
      // A deadline can reject the observation before the cancelled readers exit.
      if (registry) await Promise.allSettled([registry]);
    }
  };

  const restoredStatus = (observation: RuntimeObservation) =>
    observeStartingController(() => observeCall<RuntimeUpdateStatusObservation>(['status'], observation));
  const completeRestore = async (plan: RuntimeUpdatePlan, restoration: RuntimeUpdateRestoration) => {
    await restoreRuntimeRoles(plan, () => observeRuntimeUntil(async observation =>
      identity(await restoredStatus(observation), { observation }), 10 * 60_000, 'Waiting for the restored controller', 2000, progress),
    () => accept(plan, 'previous', false, true), call, restoration);
    await allocation(plan, 'target')?.discard(true);
  };
  return {
    async retiredConsoleAbsent(prior, creation) {
      if (prior.instance !== home) throw Error('Archived Console belongs to another instance');
      return await allocation(prior, 'target')?.retiredCreationAbsent(creation) === true;
    },
    consoleReservation: {
      async reserve(request, observeOnly) {
        if (request.target.artifact !== reference.artifact || request.target.commit !== reference.commit)
          throw Error('The installed Console differs from its reservation');
        const { generateNginxConfig } = await import('../webapp/webapp.service.js');
        const { port } = request.publication;
        const web = await consoleState(undefined, true);
        if (web.artifact !== request.previous.artifact || web.commit !== request.previous.commit ||
            !isDeepStrictEqual(web.publication, request.publication)) throw Error('The incumbent Console changed before reservation');
        progress(observeOnly ? 'Checking the existing stopped Console.' : 'Reserving a stopped Console before local update review.');
        return reservedConsole(request).prepareReserve(generateNginxConfig('host.docker.internal', port + 1, port + 2),
          request.creation, observeOnly);
      },
      async discard(request) {
        await reservedConsole(request).discard(false, undefined, request.creation);
      },
    },
    async prepare(reviewed?: RuntimeUpdatePlan): Promise<RuntimeUpdatePlan> {
      assertLocalUpdatePlatform();
      await inspectedRuntime(reference);
      const live = await call<RuntimeUpdateStatusObservation>(['status']);
      assertLocalReview(live);
      const observeIdentity = (status: RuntimeUpdateStatusObservation) => identity(status, { requireIdle: false, preparing: true });
      const [before, stacks, web] = await Promise.all([observeIdentity(live), inventory(live), consoleState(undefined, !reviewed || Boolean(reviewed.consolePublication))]);
      const existing = await fs.lstat(installed(manifest.sha256)).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
      let candidate;
      if (existing) {
        if (existing.isSymbolicLink() || !existing.isDirectory()) throw Error('Invalid installed runtime directory');
        if (installed(manifest.sha256) === runtime) await inspectedRuntime(reference);
        else await verifyRuntimeArtifact(installed(manifest.sha256), manifest.sha256);
        candidate = { id: manifest.sha256, directory: installed(manifest.sha256), build: { commit: await runtimeBuildCommit(installed(manifest.sha256)), dirty: false } };
      } else candidate = await call<{ id: string; directory: string; build: BuildStamp }>(['backend', 'install', runtime]);
      if (candidate.id !== manifest.sha256 || candidate.directory !== installed(candidate.id) || !cleanBuild(candidate.build) || candidate.build.commit !== await runtimeBuildCommit(runtime, true)) throw Error('Installed candidate or Console differs from the sealed checkout');
      const { infrastructure, preparedConsoleProtocol, preservationRenewalProtocol } = await reviewRuntimeInfrastructure(candidate.id, call,
        { separateConsole: web.artifact !== null && web.artifact !== candidate.id,
          ...(before.backend !== candidate.id && { rollback: before }) });
      if (infrastructure.runtimeRestartProtocol !== 1 || infrastructure.coldStackAdmissionProtocol !== 1)
        throw Error('The target controller cannot restore retained next-start definitions');
      const protocol = 1;
      // Both directions use the target controller for application restoration.
      // The previous backend is restored through its existing warm handoff.
      const review = await retainedReview(stacks.targets);
      const configuration = review.configuration;
      const backupOperations = await backupReview(review.backups, reviewed?.backupOperations);
      if (configuration.ownerId !== before.ownerId) throw Error('Retained configuration belongs to another owner');
      await verifyPreviousOwnerDefaults(configuration);
      const renewals = await preservationRenewals(stacks.targets, configuration, before, preservationRenewalProtocol);
      const targets: ReviewedRuntimeUpdateStack[] = [];
      const consumers: ReviewedRuntimeUpdateStack[] = [];
      for (const stack of stacks.targets) {
        const retained = configuration.stacks.find(value => value.project === stack.runtimeScope.project && value.stack === stack.runtimeScope.stack);
        if (!retained?.review.digest || retained.path !== stack.path) throw Error('Retained stack review is incomplete');
        const selection: RuntimeUpdateSelection = retained.selection ? { kind: 'release', ...retained.selection } : { kind: 'working-tree' };
        const renewal = renewals.get(projectKey(stack.runtimeScope));
        const target: ReviewedRuntimeUpdateStack = { ...stack, savedSelection: stack.selection, selection, startReview: retained.review.digest,
          ...(renewal && { preservationRenewal: renewal }) };
        if (renewal) assertRenewalAuthority(target, target.startReview, renewal, infrastructure);
        else assertReviewedBoot(stack, target.startReview, protocol);
        if (protocol === 1 && !renewal && selection.kind === 'working-tree' && stack.infrastructureMode === 'preserve')
          consumers.push(target);
        targets.push(target);
      }
      let readConsumers: ((watching: RuntimeUpdateWatch[]) => Promise<void>) | undefined;
      if (consumers.length) {
        const { inspectRuntimeRegistrySdk, preflightRuntimeRegistrySdks, retainedStopId } = await import('../../bin/sdk.js');
        const reads = consumers.map(stack => ({ stack, registeredPath: stacks.projectRootFor(stack), stop: retainedStopId(stacks.stopFor(stack)) }));
        const owner = { instance: home, ownerId: before.ownerId, archiveScope };
        await preflightRuntimeRegistrySdks(reads, owner, reviewed?.stacks);
        readConsumers = async watching => {
          const proofs = await inspectRegistryGroup(reads, 'prepare', { ...owner, watches: watching }, inspectRuntimeRegistrySdk, progress);
          for (const [i, proof] of proofs.entries()) if (proof) consumers[i]!.registrySdk = proof;
        };
      }
      const watching = await reviewRetainedRuntimes([before.backend, before.owner, before.guardian, web.artifact],
        candidate.id, installed, async () => {
          const active = await watches(stacks.targets, undefined, !!readConsumers);
          await readConsumers?.(active);
          return active;
        }, progress);
      const finalStatus = await call<RuntimeUpdateStatusObservation>(['status']);
      assertLocalReview(finalStatus);
      if (targets.some(stack => stack.registrySdk)) {
        const { retainedStopId } = await import('../../bin/sdk.js');
        const latest = await inventory(finalStatus);
        assertRegistryInventory('prepare', stacks, latest);
        await watches(latest.targets, undefined, true, watching);
        for (const stack of targets) {
          if (!stack.registrySdk) continue;
          const current = latest.targets.find(item => projectKey(item) === projectKey(stack));
          assertRegistryScope(stack, current, retainedStopId(latest.stopFor(stack)), latest.projectRootFor(stack));
          assertRegistryServing(stack, current, 'prepare');
        }
      }
      const after = await observeIdentity(finalStatus);
      if (!isDeepStrictEqual(before, after)) throw Error('Local execution changed during preparation. Inspect the current plan');
      const sha256 = reviewed && await sameRetainedIntent(reviewed, configuration)
        ? reviewed.configuration!.sha256 : await saveRestartConfiguration(home, configuration);
      return { protocol: 1, stackAdmissionProtocol: protocol, configuration: { sha256, basis: 'retained-next-start' }, backupOperations, instance: home, target: { artifact: candidate.id, commit: candidate.build.commit },
        before: { ...before, console: web.artifact, consoleCommit: web.commit },
        ...(preparedConsoleProtocol && web.publication && { consolePublication: web.publication }),
        stacks: targets, excluded: stacks.excluded, watches: watching, infrastructure };
    },
    async prepareConsole(plan, direction, issue) {
      const selected = allocation(plan, direction);
      if (!selected || !plan.consolePublication) throw Error('The reviewed update has no Console allocation authority');
      const { port } = plan.consolePublication;
      const { generateNginxConfig } = await import('../webapp/webapp.service.js');
      progress(issue?.observeOnly ? 'Checking the previously issued Console creation before backup admission.'
        : direction === 'target' ? 'Allocating the stopped Console before backup admission. Serving applications are still running.'
        : 'Allocating the retained Console before retiring the candidate.');
      const release = reviewedRuntimeConsole(plan, direction)!;
      const proof = release.artifact === reference.artifact && installed(release.artifact) === reference.directory && runtimeInspections.get(reference);
      const started = performance.now();
      const timer = setInterval(() => progress('Waiting for Docker to confirm the prepared Console (' +
        Math.floor((performance.now() - started) / 1000) + 's). The serving processes have not been stopped.'), 60_000);
      try {
        const rendered = generateNginxConfig('host.docker.internal', port + 1, port + 2);
        const reserved = direction === 'target' && plan.consoleReservation;
        if (reserved) {
          if (issue?.creation !== reserved.creation) throw Error('The Console reservation nonce changed');
          await selected.claimReserve(reserved.reservation, reserved.creation, reserved.containerId, rendered);
        }
        await selected.prepare(rendered, proof ? { directory: reference.directory, assertUnchanged: proof.assertUnchanged } : undefined,
          reserved ? { creation: reserved.creation, observeOnly: true } : issue);
      } finally { clearInterval(timer); }
    },
    async retireConsole(plan, direction) {
      const selected = allocation(plan, direction);
      if (!selected) throw Error('Cannot establish reviewed Console handoff authority');
      await selected.releaseCanonical();
    },
    async admit(plan, planDigest) {
      if (plan.stacks.some(stack => stack.registrySdk))
        await checkRegistry(plan, 'admit', await inventory(await call<RuntimeUpdateStatusObservation>(['status'])));
      if (!plan.configuration) throw Error('Runtime update admission requires retained next-start intent');
      const web = await consoleState(undefined, Boolean(plan.consolePublication));
      if (web.artifact !== plan.before.console || web.commit !== plan.before.consoleCommit || !isDeepStrictEqual(web.publication, plan.consolePublication))
        throw Error('Console changed before runtime admission');
      const reviewed = await retainedReview(plan.stacks, plan);
      if (!await sameRetainedIntent(plan, reviewed.configuration)) throw Error('Retained next-start intent changed before backup admission');
      await recheckRenewals(plan, reviewed.configuration);
      await backupReview(reviewed.backups, plan.backupOperations);
      const configuration = await runtimeControl(service =>
        admitRestartOnce(plan, planDigest, reviewed.configuration, service, progress), plan.before.backendPid);
      if (!await sameRetainedIntent(plan, configuration))
        throw Error('Retained next-start intent changed during backup admission');
    },
    async releaseAdmission(plan, planDigest, requested, defer, expectedCreation) {
      if (requested) await runtimeControl(service => service.runtimeRestartRelease({ planDigest }), plan.before.backendPid);
      if (plan.consoleReservation) {
        const selected = allocation(plan, 'target');
        const { reservation, creation, containerId } = plan.consoleReservation;
        if (!selected || expectedCreation !== undefined && expectedCreation !== creation)
          throw Error('Cannot verify the reserved Console during admission release');
        return selected.discardClaim(reservation, creation, containerId);
      }
      return allocation(plan, 'target')?.discard(false, requested ? undefined : defer, expectedCreation);
    },
    async validateStop(previous, plan, rollbackPlan, verifyAllocation = true) {
      if (rollbackPlan?.consolePublication) {
        await allocation(rollbackPlan, 'previous')?.predecessor();
      }
      if (previous.backendPid === null) {
        if (plan) throw Error('Native empty-owner evidence cannot authorize an ordinary update');
        const observed = await captureNativeEmptyRuntime(home, { artifact: previous.backend, commit: previous.ownerCommit }, undefined, rollbackPlan);
        if (!isDeepStrictEqual(previous, observed)) throw Error('Native candidate changed before shutdown');
        if (rollbackPlan) await checkRestorationJournals(rollbackPlan);
        return;
      }
      if (plan) {
        if (plan.consolePublication) {
          const web = await consoleState(undefined, true);
          if (!isDeepStrictEqual(web.publication, plan.consolePublication) || web.artifact !== plan.before.console || web.commit !== plan.before.consoleCommit)
            throw Error('The incumbent Console changed before shutdown');
        }
        if (plan.configuration) {
          const configuration = await retainedConfiguration(plan);
          if (!await sameRetainedIntent(plan, configuration))
            throw Error('Retained next-start intent changed before shutdown');
          await recheckRenewals(plan, configuration);
          await verifyPreviousOwnerDefaults(configuration);
        }
        const infra = await coldPreview(plan.target.artifact);
        if (!isDeepStrictEqual(infra, plan.infrastructure)) throw Error('Cold-start infrastructure changed before shutdown');
      }
      let status: RuntimeUpdateStatusObservation;
      if (plan?.stacks.some(stack => stack.preservationRenewal || stack.registrySdk)) {
        status = await shutdownStatus(plan);
        const observed = await inventory(status);
        status = await checkRegistry(plan, 'shutdown', observed) ?? status;
        for (const prior of plan.stacks.filter(stack => stack.preservationRenewal)) {
          const current = observed.targets.find(item => projectKey(item) === projectKey(prior));
          if (!current?.enabled || current.infrastructureMode !== 'preserve' || current.infrastructureReview !== prior.infrastructureReview ||
              !isDeepStrictEqual(current.runtimeScope, prior.runtimeScope) || current.path !== prior.path)
            throw Error('Saved preservation changed before shutdown for ' + projectKey(prior));
        }
      } else status = await call<RuntimeUpdateStatusObservation>(['status']);
      if (rollbackPlan) {
        const stacks = await inventory(status);
        assertRollbackStackScope(rollbackPlan, stacks);
        const actualWatches = await watches(stacks.targets);
        if (actualWatches.some(watch => !rollbackPlan.watches.some(prior => isDeepStrictEqual(watch, prior))))
          throw Error('A development source watch is outside the reviewed rollback scope');
      }
      const observed = await identity(status);
      if (!sameOwner(previous, observed) || !isDeepStrictEqual(previous.retiredPids, observed.retiredPids) ||
          previous.processInventory && !isDeepStrictEqual(previous.processInventory, observed.processInventory)) throw Error('Native ownership or worker set changed before shutdown');
      if (plan && verifyAllocation) await allocation(plan, 'target')?.verify();
      if (rollbackPlan) await checkRestorationJournals(rollbackPlan);
    },
    stop: previous => raw(previous.backend, ['down']),
    async withRollbackAdmission(plan, live, stop) {
      if (live.backendPid === null) return stop(); // Native absence and an empty owner were independently observed after the receipt.
      return runtimeControl((service, status) =>
        withServingRollbackAdmission(service, status.runtimeRollbackAdmissionProtocol, runtimeUpdatePlanDigest(plan), stop), live.backendPid);
    },
    assertStopped: previous => observeRuntimeUntil(() => stopped(previous), 90_000, 'Clean shutdown could not be confirmed', 2000, progress),
    async canRestore(previous) { try { await stopped(previous); return true; } catch { return false; } },
    async validateRestore(plan) {
      await checkRegistry(plan, 'restore');
      const starter = plan.configuration ? plan.target.artifact : plan.before.backend;
      await checkRestorationJournals(plan);
      const retained = reviewedRuntimeConsole(plan, 'previous');
      if (!retained) return;
      if (!plan.consolePublication) await inspectInstalledConsole(home, retained); // Preallocation verifies its release while the candidate still serves.
      if (retained.artifact !== starter || plan.consolePublication) {
        if (plan.stackAdmissionProtocol !== 1) throw Error('The retained Console requires a cold-start admission receipt');
        // Recovery can be invoked by a newer installed CLI while the daemon is unavailable.
        const { checkBackendCandidate } = await import('./backend-candidate.js');
        const controller = await checkBackendCandidate(path.join(installed(starter), cliDist), undefined, starter);
        if (controller.coldConsoleProtocol !== 1) throw Error('The installed cold controller cannot restore the independently selected Console');
        if (plan.consolePublication && controller.preparedConsoleProtocol !== 1) throw Error('The installed cold controller cannot publish the prepared Console');
      }
    },
    async isPreviousServing(this: RuntimeUpdateActions, plan) {
      try {
        await this.validateStop(plan.before, plan, undefined, false);
        return true;
      } catch { return false; }
    },
    async captureForRollback(plan) {
      let live: RuntimeUpdateRetiringIdentity;
      try { live = await identity(await call<RuntimeUpdateStatusObservation>(['status'])); }
      catch (error) {
        // Failure of the public API never proves absence. The independent native
        // path verifies the empty owner and, when already claimed, independently
        // certifies the failed first controller before admitting retirement.
        try { live = await captureNativeEmptyRuntime(home, plan.target, undefined, plan); }
        catch (nativeError) { throw new AggregateError([error, nativeError], 'Cannot establish candidate ownership for rollback', { cause: nativeError }); }
      }
      if (live.ownerId === plan.before.ownerId || live.backend !== plan.target.artifact || live.owner !== plan.target.artifact || live.guardian !== plan.target.artifact) throw Error('Cannot identify the candidate as the exclusive serving owner');
      return live;
    },
    async start(destination, plan, restoration) {
      assertLocalServiceTargets(await readManagedRuntime(home));
      const restoring = !('artifact' in destination);
      await checkRegistry(plan, 'start');
      if (restoring && plan.configuration && !restoration) throw Error('Runtime restoration requires its durable receipt');
      const backend = 'artifact' in destination ? destination.artifact : plan.configuration ? plan.target.artifact : destination.backend;
      const owner = 'artifact' in destination ? destination.artifact : destination.owner;
      if (restoring && plan.configuration)
        await verifyPreviousOwnerDefaults(await readRestartConfiguration(home, plan.configuration.sha256));
      const selected = await call<{ selection: RuntimeSelection | null }>(['backend', 'select', backend]);
      if (selected?.selection?.current !== backend) throw Error('Native selector did not confirm the reviewed backend');
      const args = ['service', 'install', '--scope', plan.before.scope, '--owner-runtime', owner];
      await raw(backend, [...args, '--prepare']);
      await raw(backend, args);
      const guardian = 'guardian' in destination ? destination.guardian : backend;
      if (guardian !== backend && !plan.configuration) {
        // Service install binds the guardian to the selected backend. Restore an independently pinned guardian through its own handoff.
        await observeRuntimeUntil(async observation => assertLocalIdle(await restoredStatus(observation)),
          10 * 60_000, 'Waiting for the restored controller', 2000, progress);
        const transition = await call<{ file: string }>(['backend', 'guardian', 'prepare', installed(guardian)]);
        await call(['backend', 'guardian', 'apply', transition.file, '--check']);
        await call(['backend', 'guardian', 'apply', transition.file]);
      }
      if (restoring && plan.configuration) await completeRestore(plan, restoration!);
    },
    completeRestore,
    accept,
  };
}
