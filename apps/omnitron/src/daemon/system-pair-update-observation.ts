import { pairCompilers } from '../shared/system-pair-compilers.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { OMNITRON_HOME } from '../config/defaults.js';
import { readSavedDaemonConfig } from '../config/saved.js';
import type { IEcosystemConfig } from '../config/types.js';
import { initialHostWithoutDocker } from './initial-docker.js';
import { OWNER_SYSTEMD_UNIT, SYSTEMD_UNIT } from '../commands/service-units.js';
import { localStackInventory } from '../project/local-stack-inventory.js';
import { observePairCompilers } from './system-pair-compiler.js';
import { stackStopReview } from '../project/stack-stop-review.js';
import { EXECUTION_INVENTORY } from '../orchestrator/execution-contract.js';
import { readBuildStamp } from '../shared/build-stamp.js';
import type { StackStartReview, StackStopReview } from '../shared/dto/project.js';
import type {
  RuntimeUpdateIdentity, RuntimeUpdateInfrastructure, RuntimeUpdateProjectObservation, RuntimeUpdateStack,
  RuntimeUpdateStackObservation, RuntimeUpdateStatusObservation, ReviewedRuntimeUpdateStack, SystemPairProject,
} from '../shared/dto/runtime-update.js';
import type { BackendControlService } from './backend-control.js';
import type { BackendRpcService } from './backend.rpc-service.js';
import type { ExecutionHostService } from './execution-host.js';
import type { RuntimeSelection } from './runtime-installation.js';
import { readManagedRuntime, verifyManagedIsolation } from './managed-runtime.js';
import { privateControlClient } from './private-control-client.js';
import { readRetiringRuntimeProcesses } from './runtime-update-processes.js';
import { assertLocalIdle, assertReviewedBoot, type RuntimeUpdateCall } from './runtime-update-host.js';
import { RuntimeObservationConflict } from './runtime-observation.js';

const sha = /^[a-f0-9]{64}$/;

export async function assertSystemPairAccount(home: string) {
  if (process.platform !== 'linux' || !process.getuid?.() || process.geteuid?.() !== process.getuid() ||
      home !== OMNITRON_HOME || !path.isAbsolute(home) || await fs.realpath(home) !== home)
    throw Error('Use the reviewed Linux service account and canonical instance');
  const dir = await fs.lstat(home);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) !== 0)
    throw Error('The instance must be private to its dedicated service account');
}

export function systemPairCommit(home: string, id: string) {
  if (!sha.test(id)) throw Error('An installed runtime hash is required');
  const stamp = readBuildStamp(path.join(home, 'runtime/releases', id, 'packages/0/dist'));
  if (!stamp || stamp.dirty || !/^[a-f0-9]{40}$/.test(stamp.commit))
    throw Error('A clean installed runtime is required for both directions');
  return stamp.commit;
}

/** Read each replacement through its own control socket. Do not keep a client across a stop. */
export async function withSystemPairControl<T>(home: string, pid: number, body: (service: BackendControlService) => Promise<T>): Promise<T> {
  const { createDaemonClient } = await import('./daemon-client.js');
  const client = createDaemonClient();
  let address;
  try { address = await (await client.service<BackendRpcService>('OmnitronBackend')).controlAddress(); }
  finally { await client.disconnect(); }
  const control = await privateControlClient<BackendControlService>(address.socket, 'OmnitronBackendControl', 600_000, 30_000);
  try {
    const status = await control.service.status();
    if (status.instanceHome !== home || status.pid !== pid || status.retired || status.ticketId ||
        status.runtimeRestartProtocol !== 1 || status.runtimeRestartAdmissionProtocol !== 1 || status.runtimeRollbackAdmissionProtocol !== 1)
      throw Error('The reviewed controller cannot fence the system pair update');
    return await body(control.service);
  } finally { await control.close(); }
}

function assertCompilerPids(current: RuntimeUpdateIdentity) {
  try { pairCompilers(current); }
  catch { throw new RuntimeObservationConflict('Invalid compiler membership in the supervised inventory'); }
}

export async function observeSystemPair(home: string, status: RuntimeUpdateStatusObservation, call: RuntimeUpdateCall,
  mode: 'prepare' | 'verify', scope: 'system' | 'user' = 'system') {
  assertLocalIdle(status);
  const config = await readManagedRuntime(home);
  const execution = status.execution!;
  const owner = execution.owner!;
  const guardianPid = execution.supervision!.guardianPid;
  if (!config || config.scope !== scope || config.owner.unit !== OWNER_SYSTEMD_UNIT || config.backend.unit !== SYSTEMD_UNIT ||
      !Number.isSafeInteger(guardianPid) || !Number.isSafeInteger(status.pid) || !Array.isArray(status.apps))
    throw Error('Missing systemd pair or live native roles');
  const state = await call<{ directory: string; selection: RuntimeSelection | null; activation: unknown }>(['backend', 'installation']);
  const selected = state.selection;
  if (state.directory !== path.join(home, 'runtime') || state.activation !== null || !selected ||
      !Number.isSafeInteger(selected.revision) || selected.revision < 1 ||
      status.build?.dirty !== false || status.build.commit !== systemPairCommit(home, selected.current) ||
      execution.ownerBuild?.dirty !== false || execution.ownerBuild.commit !== systemPairCommit(home, config.owner.artifact))
    throw Error('Native installation is unsettled or differs from the active system pair');
  await verifyManagedIsolation(config, owner.pid, guardianPid, status.pid);
  const parent = (await fs.readFile('/proc/' + status.pid + '/status', 'utf8')).match(/^PPid:\s+(\d+)$/m);
  const life = readProcessLifetime(owner.pid);
  if (life.state !== 'alive' || Number(parent?.[1]) !== guardianPid) throw Error('Native parent or owner identity changed');
  const client = await privateControlClient<ExecutionHostService>(path.join(config.directory, 'owner.sock'), 'OmnitronExecution', 60_000, 30_000);
  try {
    const processes = await readRetiringRuntimeProcesses(async () => {
      const snapshot = await client.service.snapshot(EXECUTION_INVENTORY);
      if (!Array.isArray(snapshot.watchedApps) || snapshot.watchedApps.length) throw Error('Source watches cannot be transferred by this system pair');
      return snapshot;
    }, status, guardianPid, mode);
    const ownerCompilers = await observePairCompilers(home, config.owner.artifact, owner.pid, processes.retiredPids);
    // Fleet selects the backend independently of its guardian. Only the owner
    // has application workers, so the backend has no known children to skip.
    const backendCompilers = await observePairCompilers(home, selected.current, status.pid, []);
    const current = {
      backend: selected.current, owner: config.owner.artifact, guardian: config.backend.artifact,
      backendCommit: status.build.commit, ownerCommit: execution.ownerBuild.commit,
      scope: config.scope, ownerId: owner.id, ownerPid: owner.pid, ownerLifetime: life.identity, guardianPid,
      backendPid: status.pid, revision: selected.revision, ...processes,
      ...(ownerCompilers && { ownerCompilers }),
      ...(backendCompilers && { backendCompilers }),
    } satisfies RuntimeUpdateIdentity;
    assertCompilerPids(current);
    return current;
  } finally { await client.close(); }
}

export async function systemPairInventory(status: RuntimeUpdateStatusObservation, call: RuntimeUpdateCall,
  reviewed?: Parameters<typeof localStackInventory>[3], emptySystem = false) {
  const projects = await call<RuntimeUpdateProjectObservation>(['project', 'list']);
  if (projects?.online !== true || !Array.isArray(projects.projects) ||
      (emptySystem ? reviewed !== undefined || projects.projects.length !== 0 : !projects.projects.length))
    throw Error('An online local registry matching the reviewed system scope is required');
  const groups = await call<RuntimeUpdateStackObservation[]>(['stack', 'list']);
  const inventory = localStackInventory(projects, groups, status, reviewed);
  if (emptySystem && (groups.length || status.apps.length || inventory.targets.length || inventory.excluded.length))
    throw Error('The dedicated system acquired a project, stack or application');
  // The shared inventory projects both missing and inconsistent release evidence
  // to null. Never reinterpret a modified or partly observed release as a project.
  const owners = new Map(status.apps.map(app => [app.name, app]));
  for (const group of groups) for (const stack of group.stacks) {
    if (stack.type !== 'local' || Object.hasOwn(stack, 'selectedRelease') ||
        inventory.targets.some(s => s.project === group.project && s.stack === stack.name && s.managedOrigin)) continue;
    for (const app of stack.apps) {
      for (const release of [app.release, owners.get(app.handleKey)?.release]) {
        if (release !== undefined && (release?.state !== 'unreported' || release.releaseId !== undefined))
          throw Error('A project observation conflicts with an installed release');
      }
    }
  }
  return inventory;
}

/** Resolve only explicitly reviewed project stacks. The on-disk installation and
 * acceptance evidence are checked separately by checkPairProjects. */
export function bindSystemPairProjects(stacks: RuntimeUpdateStack[], projects: readonly SystemPairProject[] = []) {
  const bindings = new Map(projects.map(project => [project.stack, project]));
  if (bindings.size !== projects.length) throw Error('Duplicate system pair project stack');
  const resolved = stacks.map(stack => {
    const key = stack.project + '/' + stack.stack;
    const binding = bindings.get(key);
    if (!binding) {
      if (stack.selection.kind !== 'release') throw Error('Unreviewed project or missing release for ' + key);
      return stack;
    }
    if (stack.path !== binding.path || stack.runtimeScope.project !== stack.project || stack.runtimeScope.stack !== stack.stack ||
        stack.selection.kind !== 'unreported' || stack.apps.some(app => app.release !== null))
      throw Error('A reviewed project must cover one complete registered stack with no release');
    bindings.delete(key);
    return { ...stack, selection: { kind: 'working-tree' as const } };
  });
  if (bindings.size) throw Error('A reviewed project is outside the live scope');
  return resolved;
}

/** Stop observations fingerprint the actual running stack definition. The
 * launch review uses a different fingerprint that includes entries and env. */
export function assertSystemPairStop(stack: RuntimeUpdateStack, definitionSha256: string,
  infrastructure: RuntimeUpdateInfrastructure, report: StackStopReview) {
  const item = report.targets?.[0];
  const revision = item?.runtime?.revision;
  if (!item || report.targets.length !== 1 || report.project !== stack.project || report.stack !== stack.stack ||
      report.keepInfrastructure !== true || !report.digest || item.definitionSha256 !== definitionSha256 ||
      !Number.isSafeInteger(revision) || revision === undefined || revision < 0 ||
      !Array.isArray(item.applications) || new Set(item.applications).size !== stack.apps.length ||
      stack.apps.length !== item.applications.length || !Array.isArray(item.containers) ||
      new Set(item.containers).size !== item.containers.length)
    throw new RuntimeObservationConflict('Incomplete application-only stop review for the system pair');
  const scope = stack.runtimeScope;
  const apps = item.applications.map(name => {
    const generation = stack.apps.find(app => app.handleKey === name)?.generation;
    if (!generation) throw new RuntimeObservationConflict('Unreviewed project application or generation');
    return { name, generation };
  });
  const containers = item.containers.map(name => {
    const found = infrastructure.containers.find(container => container.name === name);
    if (!found) throw new RuntimeObservationConflict('Unknown project container');
    return found;
  });
  const replay = stackStopReview(scope, [{ node: 'local', inventory: {
    ...(stack.managedOrigin ?? scope), protocol: 1, applications: true, keepInfrastructure: true, definition: definitionSha256,
    execution: { ...scope, phase: 'running', revision, apps }, containers,
  } }], true);
  if (replay.digest !== report.digest || !isDeepStrictEqual(replay.targets, report.targets))
    throw new RuntimeObservationConflict('Project stop review does not cover the active generations');
}

/** readRetiringRuntimeProcesses has joined every child and pool member to its generation.
 * Cross-check the resulting set against the independent local stack view. Parentless
 * applications need at least one distinct worker beyond the known parent PIDs. */
export function assertSystemPairMembers(current: RuntimeUpdateIdentity, stacks: RuntimeUpdateStack[]) {
  assertCompilerPids(current);
  for (const child of current.applicationChildren ?? []) {
    const app = stacks.flatMap(stack => stack.apps).find(item => item.handleKey === child.handleKey);
    if (!app || child.generation !== app.generation || child.parentPid !== app.pid || !current.retiredPids.includes(child.parentPid) ||
        current.retiredPids.includes(child.pid))
      throw new RuntimeObservationConflict('Unverified application child generation');
  }
  const workers = new Set(current.retiredPids);
  if (!current.processInventory || !sha.test(current.processInventory.digest) || workers.size !== current.retiredPids.length ||
      current.retiredPids.some(pid => !Number.isSafeInteger(pid) || pid < 1) || workers.has(current.ownerPid) ||
      !workers.delete(current.backendPid) || !workers.delete(current.guardianPid))
    throw new RuntimeObservationConflict('Unverified system pair process inventory');
  let parentless = 0;
  for (const stack of stacks) {
    for (const app of stack.apps) {
      if (app.status !== 'online') continue;
      if (!app.generation || (app.pid !== null && !workers.delete(app.pid)))
        throw new RuntimeObservationConflict('Unverified application generation or PID');
      if (app.pid === null) parentless++;
    }
  }
  if (workers.size < parentless) throw new RuntimeObservationConflict('Incomplete parentless application inventory');
}

export interface CandidateFailure {
  identity: RuntimeUpdateIdentity;
  stacks: RuntimeUpdateStack[];
  since: number;
  last: number;
  readings: number;
}

/** Only a complete set of new, online generations can demonstrate a sustained
 * probe refusal. Repeated reads of one instantaneous result are not evidence.
 * The caller also discards the window whenever a read fails or is incomplete. */
export function observeCandidateFailure(reviewed: readonly ReviewedRuntimeUpdateStack[], identity: RuntimeUpdateIdentity,
  stacks: RuntimeUpdateStack[], now: number, previous?: CandidateFailure): CandidateFailure | undefined {
  if (!stacks.some(stack => stack.apps.some(app => app.health === 'unhealthy')) ||
      stacks.length !== reviewed.length) return undefined;
  for (const prior of reviewed) {
    const stack = stacks.find(item => item.project === prior.project && item.stack === prior.stack);
    if (!stack || !['running', 'degraded'].includes(stack.status) || !isDeepStrictEqual(stack.selection, prior.selection) ||
        stack.infrastructureMode !== prior.infrastructureMode || stack.infrastructureReview !== prior.infrastructureReview ||
        stack.apps.length !== prior.apps.length || !prior.apps.every(app => {
          const live = stack.apps.find(item => item.handleKey === app.handleKey);
          return live?.status === 'online' && live.generation && live.generation !== app.generation &&
            (live.health === 'healthy' || live.health === 'unhealthy') && isDeepStrictEqual(live.release, app.release);
        })) return undefined;
  }
  if (!previous || !isDeepStrictEqual(previous.identity, identity) || !isDeepStrictEqual(previous.stacks, stacks))
    return { identity, stacks, since: now, last: now, readings: 1 };
  return now - previous.last < 5_000 ? previous : { ...previous, last: now, readings: previous.readings + 1 };
}

/** A working-tree observation is admitted only via the bound immutable project path. */
export function reviewSystemPairStack(stack: RuntimeUpdateStack, review: StackStartReview,
  infrastructure: RuntimeUpdateInfrastructure, project?: SystemPairProject): ReviewedRuntimeUpdateStack {
  const release = stack.selection;
  const target = review.targets?.[0];
  const retained = target?.infrastructure;
  const managed = Boolean(stack.managedOrigin);
  const selection = managed ? !project && release.kind === 'release' ? { workingTree: true } : null :
    project && release.kind === 'working-tree' ? { workingTree: true } :
    !project && release.kind === 'release' ? { release: release.id } : null;
  const verifiedTarget = managed
    ? isDeepStrictEqual(target, { node: 'local', applicationOnly: true }) && stack.infrastructureMode === 'preserve'
    : target?.node === 'local' && !target.reason && !target.applicationOnly &&
      retained?.protocol === 1 && retained.mode === 'preserve' && retained.digest && sha.test(retained.digest) &&
      Array.isArray(retained.containers) && retained.containers.every(container =>
        infrastructure.containers.some(item => item.name === container.name && item.id === container.id));
  if (stack.status !== 'running' || !stack.enabled || !stack.apps.length || !selection ||
      review.protocol !== 1 || review.project !== stack.project || review.stack !== stack.stack ||
      review.infrastructure !== 'preserve' || !review.digest || !isDeepStrictEqual(review.selection, selection) ||
      review.targets.length !== 1 || !verifiedTarget)
    throw new RuntimeObservationConflict('A verified preserved local release is required for ' + stack.project + '/' + stack.stack);
  for (const app of stack.apps) {
    if (!app.generation || app.status !== 'online' || app.health !== 'healthy' ||
        (release.kind === 'release' ? app.release?.id !== release.id || app.release.manifestSha256 !== release.manifestSha256 :
          app.release !== null))
      throw new RuntimeObservationConflict('Unconfirmed live release, health or generation for ' + app.handleKey);
  }
  assertReviewedBoot(stack, review.digest, infrastructure.coldStackAdmissionProtocol);
  return { ...stack, savedSelection: release, startReview: review.digest };
}

export async function assertNoSystemPairConsole(home: string, dedicated?: IEcosystemConfig) {
  const saved = readSavedDaemonConfig(path.join(home, 'config.json'));
  if (dedicated && saved?.role === 'slave' && saved.initialized === true && saved.executionHost?.enabled === true &&
      !saved.webapp && !saved.cluster?.enabled && initialHostWithoutDocker(home, dedicated)) return;
  const { getContainerState } = await import('../infrastructure/container-runtime.js');
  const { consoleContainerName } = await import('../webapp/console-container.js');
  if (saved?.webapp ||
      await getContainerState(consoleContainerName(home), { orThrow: true, fullId: true }))
    throw Error('The system pair update requires an instance without a managed Console');
}
