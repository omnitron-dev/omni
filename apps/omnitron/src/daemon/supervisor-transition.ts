import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { renderLaunchdPlist, renderSystemdUnit } from '../commands/service-units.js';
import { readServiceDefinition } from '../commands/service-definition.js';
import { BACKEND_ACTIVITY_COUNTERS } from '../shared/dto/backend.js';
import { assertReviewableBackendActivity, retainReviewedBackups } from '../shared/backup-admission.js';
import type { OperationReceipt } from '../shared/dto/execution-operations.js';
import type { BackupRpcService } from '../services/backup.rpc-service.js';
import { RuntimeInstallation, assertOrdinaryRecoveryAllowed } from './runtime-installation.js';
import { readManagedRuntime, managedRuntimeFile, managedSupervisorSocket, managedJobPid, managedGuardianStopFence, assertGuardianStopped, managedSystemdProperties, verifyManagedIsolation, type ManagedRuntime } from './managed-runtime.js';
import { privateControlClient, withControlDeadline } from './private-control-client.js';
import { createDaemonClient } from './daemon-client.js';
import type { BackendRpcService } from './backend.rpc-service.js';
import type { BackendControlService } from './backend-control.js';
import type { BackendSupervisorService } from './backend-supervisor.js';
import { assertBackendArtifactUnchanged, checkBackendAdoption, checkBackendCandidate, type BackendArtifact } from './backend-candidate.js';
import { assertBackendHandoffReview, backendConfigurationDigest, checkpointInstanceHome, readBackendBootRecord, type BackendHandoffAdmission } from './backend-handoff-types.js';
import { readRuntimeUpdateReceipt } from './runtime-update.js';
import { missingJournalDestination, sourceControllerJournalCheck } from './controller-journal-compatibility.js';
import { readPrivateRecord, writePrivateRecord } from './execution-journal.js';
import { ExecutionClient } from './execution-client.js';
import { PidManager } from './pid-manager.js';
import { checkRootGuardianCredentials, checkSystemGuardian, guardianUnitProperties, replaceGuardianExec } from './system-guardian-unit.js';
import { observeServiceFence, type GuardianStopFence } from './system-guardian-cgroup.js';
import { expandPath } from '../shared/paths.js';
import { projectExecutionIdentity, compareExecutionIdentityEvidence, describeExecutionIdentityDrift, type ExecutionIdentityEvidence } from '../shared/execution-identity.js';
import { assertGuardianUnloaded, assertReviewedBackendRecoveryFence, checkPreparedSourceAdoption, checkReviewedBackendRecovery, prepareReviewedBackendRecovery, type ReviewedBackendRecoveryFence } from './reviewed-backend-recovery.js';

export interface SupervisorTransition {
  protocol: 1;
  id: string;
  phase: 'prepared' | 'preparing' | 'retired' | 'stopped' | 'configured' | 'started' | 'complete';
  createdAt: string;
  before: ManagedRuntime;
  after: ManagedRuntime;
  unit: { file: string; before: string; after: string };
  backend: { runtime: string; pid: number; control: string; socket: string };
  /** Required before a new handoff; an existing checkpoint retains its own admission. */
  backupOperations?: OperationReceipt[];
  owner: { id: string; pid: number; inventory: string; identity?: ExecutionIdentityEvidence };
  guardianPid: number;
  selectionRevision?: number;
  linuxStop?: GuardianStopFence;
  checkpoint?: string;
  /** Persisted before dispatch. An ambiguous full-admission request can never be replayed as a legacy refusal. */
  prepareAdmission?: 'verified-destination';
  /** Pin the live grant and configuration across a lost prepare response. No private snapshot is stored here. */
  prepareBinding?: string;
  recovery?: ReviewedBackendRecoveryFence;
  result?: { backendPid: number; guardianPid: number; ownerPid: number };
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function prepareBinding(plan: SupervisorTransition, grant: BackendHandoffAdmission['backend']['controller'],
  configuration: BackendHandoffAdmission['configuration']) {
  return hash([plan.id, plan.backend.runtime, plan.backend.pid, plan.selectionRevision, grant.ownerId, grant.controllerId,
    grant.epoch, configuration.registryDigest, configuration.sha256]);
}

/** All authority-bearing fields are sealed; progress and the observed result
 * can advance without changing the operator's reviewed intent. */
export function supervisorTransitionIntentDigest(plan: SupervisorTransition): string {
  const { protocol, id, createdAt, before, after, unit, backend, owner, guardianPid,
    selectionRevision, linuxStop, recovery, backupOperations } = plan;
  return hash({ protocol, id, createdAt, before, after, unit, backend, owner, guardianPid,
    selectionRevision, linuxStop, recovery, backupOperations });
}
const execute = promisify(execFile);
async function native(command: string, args: string[]): Promise<string> {
  return (await execute(command, args, { encoding: 'utf8', timeout: 40_000, maxBuffer: 1024 * 1024 })).stdout;
}
const domain = () => `gui/${process.getuid!()}`;

const systemctlScope = (config: ManagedRuntime) => config.scope === 'user' ? ['--user'] : [];
function requireSystemGuardianOperator(): void {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0)
    throw Error('Automatic system guardian replacement requires a root-owned Linux instance and a root operator. A dedicated service account requires a separate privileged systemd coordinator.');
}
async function systemGuardianFile(config: ManagedRuntime, requireLoaded: boolean): Promise<string> {
  requireSystemGuardianOperator();
  const facts = await managedSystemdProperties(config, config.backend.unit, guardianUnitProperties);
  checkSystemGuardian(config.backend.unit, facts, requireLoaded);
  const file = facts['FragmentPath']!;
  if (await fs.realpath(file) !== file) throw Error('A system guardian requires a canonical unit file');
  return file;
}

async function assertSystemGuardianProcess(config: ManagedRuntime, pid: number): Promise<void> {
  const root = path.join(config.instanceHome, 'runtime/releases', config.backend.artifact);
  checkRootGuardianCredentials(await fs.readFile(`/proc/${pid}/status`, 'utf8'));
  const args = (await fs.readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').filter(Boolean);
  if (await fs.realpath(`/proc/${pid}/exe`) !== path.join(root, 'node') ||
      args.length !== 3 || args[1] !== path.join(root, 'packages/0/dist/daemon/managed-entry.js') || args[2] !== 'backend')
    throw Error('Actual guardian process differs from the sealed system unit');
}

async function unitFile(config: ManagedRuntime): Promise<string> {
  let file: string | undefined;
  if (process.platform === 'darwin') {
    file = (await native('/bin/launchctl', ['print', `${domain()}/${config.backend.label}`])).match(/^\s*path = (.+)$/m)?.[1];
  } else if (process.platform === 'linux') {
    file = config.scope === 'system' ? await systemGuardianFile(config, true) :
      (await native('systemctl', ['--user', 'show', config.backend.unit, '--property=FragmentPath', '--value'])).trim();
  }
  if (!file || !path.isAbsolute(file)) throw new Error('The loaded guardian has no verifiable unit file');
  await assertUnitFile(file);
  return file;
}

async function assertUnitFile(file: string): Promise<void> {
  const [stat, parent] = await Promise.all([fs.lstat(file), fs.lstat(path.dirname(file))]);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 128 * 1024 || (stat.mode & 0o022) ||
      !parent.isDirectory() || parent.isSymbolicLink() || (parent.mode & 0o022) ||
      (process.getuid && (stat.uid !== process.getuid() || parent.uid !== process.getuid()))) {
    throw new Error('The guardian unit and its directory must be owned by the instance user and not writable by other users');
  }
}

/** Unit directories are commonly 0755; record writers intentionally require 0700. */
async function replaceUnit(file: string, expected: string[], contents: string): Promise<void> {
  await assertUnitFile(file);
  if (!expected.includes(await fs.readFile(file, 'utf8'))) throw new Error('The guardian unit changed since preparation');
  const temporary = path.join(path.dirname(file), `.omnitron-${randomUUID()}`);
  try {
    const handle = await fs.open(temporary, 'wx', 0o600);
    try { await handle.writeFile(contents); await handle.sync(); } finally { await handle.close(); }
    await fs.rename(temporary, file);
    const parent = await fs.open(path.dirname(file), 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  } finally { await fs.unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
}

async function inventory(config: ManagedRuntime) {
  const client = new ExecutionClient(path.join(config.directory, 'owner.sock'), createNullLogger());
  try { return await client.connect(); } finally { await client.close(); }
}

function assertSameOwner(plan: SupervisorTransition, current: Awaited<ReturnType<typeof inventory>>): void {
  if (current.status.owner.id !== plan.owner.id || current.status.owner.pid !== plan.owner.pid || current.inventoryDigest !== plan.owner.inventory) {
    const expected = plan.owner.identity?.owner?.id === plan.owner.id && plan.owner.identity.owner.pid === plan.owner.pid ? plan.owner.identity : undefined;
    const detail = describeExecutionIdentityDrift(compareExecutionIdentityEvidence(expected, projectExecutionIdentity(current)));
    const action = plan.phase === 'prepared' && !plan.checkpoint
      ? 'Review current status and prepare a new guardian transition plan.'
      : 'Reconcile this transition checkpoint before preparing another plan.';
    throw new Error('Execution owner or application inventory changed; automatic guardian transition is refused. ' + detail + '. ' + action);
  }
}

function assertPreparedSourceHost(config: ManagedRuntime): void {
  if (process.platform !== 'darwin' || config.scope !== 'user')
    throw Error('Recovery of a dead prepared backend requires a managed macOS user instance');
}

function assertPreparedSourceGuardian(target: { preparedSourceRecoveryProtocol?: number }): void {
  if (target.preparedSourceRecoveryProtocol !== 1)
    throw Error('The guardian does not support prepared source recovery protocol 1');
}

function guardianInputs(config: ManagedRuntime, candidate: BackendArtifact) {
  return { scope: 'user' as const, execPath: candidate.execPath,
    entryPath: path.join(candidate.directory, 'daemon/managed-entry.js'), nodeArgs: [], args: ['backend'],
    workdir: path.dirname(candidate.directory), path: config.environment['PATH'] ?? process.env['PATH'] ?? '/usr/bin:/bin',
    environment: { OMNITRON_HOME: config.instanceHome,
      ...(config.environment['TMPDIR'] ? { TMPDIR: config.environment['TMPDIR'] } : {}) }, label: config.backend.label,
    stderrLog: path.join(config.directory, 'supervisor.log') };
}

/** The resident installer and a later guardian transition may carry different
 * PATH or TMPDIR settings. Decode the old job with the installer grammar and
 * bind its executable to the guardian artifact, not the selected backend. */
function assertOriginalGuardianPlist(config: ManagedRuntime, body: string): void {
  const job = readServiceDefinition(body, 'darwin', 'user', config.backend.label, config.instanceHome);
  const root = path.join(config.instanceHome, 'runtime/releases', config.backend.artifact);
  if (job.home !== config.instanceHome || job.role !== 'backend' ||
      job.argv[0] !== path.join(root, 'node') || job.workdir !== path.join(root, 'packages/0'))
    throw Error('The original launchd job does not match its managed guardian artifact');
}

export async function readSupervisorTransition(file: string): Promise<SupervisorTransition> {
  const stat = await fs.lstat(file);
  if (stat.size > 1024 * 1024) throw new Error('Supervisor transition record exceeds its size limit');
  const plan = await readPrivateRecord<SupervisorTransition>(file);
  if (!plan || plan.protocol !== 1 || !/^[0-9a-f-]{36}$/.test(plan.id) || !Number.isFinite(Date.parse(plan.createdAt)) ||
      !['prepared', 'preparing', 'retired', 'stopped', 'configured', 'started', 'complete'].includes(plan.phase) ||
      !path.isAbsolute(plan.before?.instanceHome ?? '') || plan.after?.instanceHome !== plan.before.instanceHome ||
      !['user', 'system'].includes(plan.before.scope) || plan.after.scope !== plan.before.scope ||
      !path.isAbsolute(plan.unit?.file ?? '') || typeof plan.unit.before !== 'string' || typeof plan.unit.after !== 'string' ||
      !/^[a-f0-9]{64}$/.test(plan.backend?.runtime ?? '') || !Number.isSafeInteger(plan.backend.pid) || plan.backend.pid < 1 ||
      !path.isAbsolute(plan.backend.control ?? '') || !path.isAbsolute(plan.backend.socket ?? '') ||
      !plan.owner?.id || !Number.isSafeInteger(plan.owner.pid) || plan.owner.pid < 1 || !/^[a-f0-9]{64}$/.test(plan.owner.inventory ?? '') ||
      !Number.isSafeInteger(plan.guardianPid) || plan.guardianPid < 1 ||
      (plan.backupOperations !== undefined && (!Array.isArray(plan.backupOperations) || plan.backupOperations.length > 1000)) ||
      (plan.linuxStop !== undefined && (!plan.linuxStop || !path.isAbsolute(plan.linuxStop.group ?? '') ||
        [plan.linuxStop.directoryId, plan.linuxStop.guardianProcess, plan.linuxStop.backendProcess].some(value => !/^[a-f0-9]{64}$/.test(value)))) ||
      (plan.selectionRevision !== undefined && (!Number.isSafeInteger(plan.selectionRevision) || plan.selectionRevision < 1)) ||
      (plan.checkpoint !== undefined && !path.isAbsolute(plan.checkpoint)) ||
      (plan.prepareAdmission !== undefined && plan.prepareAdmission !== 'verified-destination') ||
      (plan.prepareBinding !== undefined && (plan.prepareAdmission !== 'verified-destination' || !/^[a-f0-9]{64}$/.test(plan.prepareBinding))) ||
      hash({ ...plan.before, backend: plan.after.backend }) !== hash(plan.after) ||
      plan.before.backend.label !== plan.after.backend.label || plan.before.backend.unit !== plan.after.backend.unit) {
    throw new Error('Invalid supervisor transition record');
  }
  if (plan.before.scope === 'system' && (plan.unit.file !== '/etc/systemd/system/' + plan.before.backend.unit ||
      replaceGuardianExec(plan.unit.before, plan.before, plan.after) !== plan.unit.after)) throw Error('Invalid system guardian unit transition');
  if (path.resolve(file) !== path.join(plan.before.instanceHome, 'runtime', `supervisor-transition-${plan.id}.json`)) {
    throw new Error('Supervisor transition record is outside its instance');
  }
  if (plan.recovery) assertReviewedBackendRecoveryFence(plan.recovery);
  if (plan.recovery?.preparedSource) {
    assertPreparedSourceHost(plan.before);
    if (plan.linuxStop || plan.phase === 'preparing' || plan.prepareAdmission || plan.backupOperations?.length !== 0)
      throw Error('Invalid prepared source guardian transition');
  }
  if (plan.recovery && (plan.recovery.instanceHome !== plan.before.instanceHome ||
      plan.checkpoint !== plan.recovery.activation?.checkpoint || plan.backend.runtime !== plan.recovery.activation.previous ||
      plan.selectionRevision !== plan.recovery.selection?.revision || plan.owner.id !== plan.recovery.owner?.id ||
      plan.owner.pid !== plan.recovery.owner.pid || plan.owner.inventory !== plan.recovery.inventoryDigest)) {
    throw new Error('Reviewed recovery does not match the guardian transition');
  }
  return plan;
}

/** The private serving backend owns this address. Reading configuration does
 * not require, or grant, a recovery certificate for process replacement. */
function guardianBackendSocket(state: Awaited<ReturnType<BackendControlService['status']>>, pid: number, instance: string): string {
  if (state.pid !== pid || state.instanceHome !== instance || state.retired || state.ticketId ||
      state.backupHandoffProtocol !== 1 || state.runtimeRestartAdmissionProtocol !== 1 ||
      typeof state.daemonSocket !== 'string' || !path.isAbsolute(state.daemonSocket) ||
      state.runtime.phase !== 'active' || state.runtime.connection?.status !== 'connected')
    throw Error('The serving backend cannot review backup admission for this guardian transition');
  assertReviewableBackendActivity(state.runtime.blockers, BACKEND_ACTIVITY_COUNTERS);
  return state.daemonSocket;
}

async function guardianBackupReview(service: BackendControlService, owner: SupervisorTransition['owner'], socket: string,
  reviewed?: OperationReceipt[]): Promise<OperationReceipt[]> {
  const observation = await service.runtimeRestartReview({ stacks: [] });
  if (observation.configuration.ownerId !== owner.id || observation.configuration.inventoryDigest !== owner.inventory)
    throw Error('Execution owner or application inventory changed during guardian backup review');
  return guardianBackups(socket, observation.backups, reviewed);
}

async function guardianBackups(socket: string, active: OperationReceipt[], reviewed?: OperationReceipt[]) {
  const client = createDaemonClient(socket, 15_000);
  try {
    return await retainReviewedBackups(active, reviewed, async id =>
      (await client.service<BackupRpcService>('OmnitronBackups')).getOperation({ id }));
  } finally { await client.disconnect(); }
}

/** Recover only a synchronous, pre-drain legacy rejection recorded by this exact cold rollback. */
async function legacyGuardianRefusal(file: string, plan: SupervisorTransition) {
  if (plan.prepareAdmission || plan.checkpoint || !plan.selectionRevision) return false;
  const receipt = await readRuntimeUpdateReceipt(path.join(plan.before.instanceHome, 'runtime/local-updates'));
  const bound = !!receipt && ['restoring', 'recovery-required'].includes(receipt.phase) && receipt.restoreAttempted === true &&
    receipt.recoveryError === missingJournalDestination && receipt.restoreGuardian?.file === file &&
    receipt.restoreGuardian.intentSha256 === supervisorTransitionIntentDigest(plan) &&
    receipt.plan.instance === plan.before.instanceHome && receipt.plan.target.artifact === plan.before.backend.artifact &&
    receipt.plan.before.guardian === plan.after.backend.artifact && receipt.plan.before.backend === plan.backend.runtime &&
    receipt.plan.before.owner === plan.before.owner.artifact && receipt.plan.before.ownerId !== plan.owner.id;
  if (!bound) return false;
  // Even a late delivery of the original request must still be refused before drain.
  try { await sourceControllerJournalCheck(plan.before.instanceHome)(); }
  catch (error) {
    if (error instanceof Error && error.message === missingJournalDestination) return true;
    throw error;
  }
  return false;
}

/** Install a management artifact and save a reviewable plan; running services are untouched. */
export async function prepareSupervisorTransition(directory: string, socket?: string, options: {
  recoveryCheckpoint?: string;
} = {}): Promise<{ file: string; plan: ReturnType<typeof summarize> }> {
  let controlAddress: { socket: string };
  let backendPid: number;
  const recoveryCheckpoint = options.recoveryCheckpoint ? path.resolve(options.recoveryCheckpoint) : undefined;
  const retired = recoveryCheckpoint ? await readBackendBootRecord(recoveryCheckpoint) : null;
  if (retired) {
    if (socket) throw Error('Reviewed recovery derives the instance from its checkpoint, not a public socket');
    const installation = await RuntimeInstallation.openReadOnly(checkpointInstanceHome(retired));
    try {
      await assertOrdinaryRecoveryAllowed(installation?.activation());
    } finally { await installation?.close(); }
    backendPid = retired.previousPid;
    controlAddress = { socket: path.join(path.dirname(recoveryCheckpoint!), `c-${retired.state.ticket.from.controllerId}.sock`) };
  } else {
    const client = createDaemonClient(socket, 15_000);
    try {
      backendPid = (await client.ping()).pid;
      controlAddress = await (await client.service<BackendRpcService>('OmnitronBackend')).controlAddress();
    } finally { await client.disconnect(); }
  }
  // Socket failure never proves death. Only the prepared-source fence can
  // replace live retirement evidence, and only for this checkpoint's PID.
  const lifetime = retired && readProcessLifetime(backendPid);
  if (lifetime?.state === 'unknown') throw Error('Cannot verify the original backend lifetime');
  const exited = lifetime?.state === 'dead';
  const control = exited ? null : await privateControlClient<BackendControlService>(controlAddress.socket, 'OmnitronBackendControl');
  let installation: RuntimeInstallation | null = null;
  try {
    const current = await control?.service.status();
    const config = await readManagedRuntime(exited ? checkpointInstanceHome(retired!) : current!.instanceHome);
    if (!config) throw new Error('Automatic guardian replacement requires a managed instance');
    if (exited) assertPreparedSourceHost(config);
    if (config.scope === 'system') requireSystemGuardianOperator();
    if (path.dirname(controlAddress.socket) !== config.directory || (current && (!current.runtime.owner ||
        (retired ? (!current.retired || current.pid !== backendPid || current.ticketId !== retired.state.ticket.id ||
          current.instanceHome !== checkpointInstanceHome(retired)) : (current.retired || current.ticketId))))) {
      throw new Error('The backend is not ready for a guardian transition in this instance');
    }
    const daemonSocket = retired ? expandPath(retired.daemonConfig.socketPath) : guardianBackendSocket(current!, backendPid, config.instanceHome);
    const guardianPid = await managedJobPid(config, 'backend');
    if (current) await verifyManagedIsolation(config, current.runtime.owner!.pid, guardianPid, retired ? undefined : backendPid);
    const file = await unitFile(config);
    if (config.scope === 'system') await assertSystemGuardianProcess(config, guardianPid);
    installation = await RuntimeInstallation.open(config.instanceHome, { existing: true });
    if (!installation) throw new Error('No permanent installation exists');
    return await installation.exclusive(async () => {
      if (!retired && installation!.activation()) throw new Error('Finish the pending backend activation first');
      const recovery = recoveryCheckpoint ? await prepareReviewedBackendRecovery(recoveryCheckpoint, config.instanceHome) : undefined;
      if (exited !== (recovery?.preparedSource === true))
        throw Error('Original backend lifetime disagrees with the reviewed handoff');
      if (recovery?.preparedSource) await verifyManagedIsolation(config, recovery.owner.pid, guardianPid);
      const selected = installation!.selection();
      const running = recovery?.preparedSource ? await installation!.artifact(recovery.activation.previous)
        : await checkBackendCandidate(path.dirname(path.dirname(current!.entry)));
      if (exited && running.entry !== retired!.previousEntry) throw Error('Checkpoint does not identify the selected backend entry');
      if (selected?.current !== running.runtimeHash) throw new Error('Running backend does not match the startup selection');
      const candidate = await installation!.install(path.resolve(directory));
      if (exited) assertPreparedSourceGuardian(candidate);
      await fs.access(path.join(candidate.directory, 'daemon/managed-entry.js'));
      await fs.access(path.join(candidate.directory, 'daemon/backend-supervisor-entry.js'));
      const view = await inventory(config);
      if (recovery && (view.inventoryDigest !== recovery.inventoryDigest || view.status.owner.id !== recovery.owner.id ||
          view.status.owner.pid !== recovery.owner.pid)) throw Error('Reviewed ownership changed while preparing the guardian');
      const identity = projectExecutionIdentity(view);
      const after: ManagedRuntime = { ...config, backend: { ...config.backend, artifact: candidate.runtimeHash } };
      const inputs = guardianInputs(config, candidate);
      const beforeUnit = await fs.readFile(file, 'utf8');
      if (exited) assertOriginalGuardianPlist(config, beforeUnit);
      const afterUnit = config.scope === 'system' ? replaceGuardianExec(beforeUnit, config, after) :
        process.platform === 'darwin' ? renderLaunchdPlist(inputs) : renderSystemdUnit(inputs);
      const plan: SupervisorTransition = { protocol: 1, id: randomUUID(), phase: 'prepared', createdAt: new Date().toISOString(),
        before: config, after, unit: { file, before: beforeUnit, after: afterUnit },
        backend: { runtime: running.runtimeHash, pid: backendPid, control: controlAddress.socket,
          socket: daemonSocket },
        owner: { id: view.status.owner.id, pid: view.status.owner.pid, inventory: view.inventoryDigest, ...(identity ? { identity } : {}) }, guardianPid };
      plan.backupOperations = retired ? [] : await guardianBackupReview(control!.service, plan.owner, daemonSocket);
      if (!retired && guardianBackendSocket(await control!.service.status(), backendPid, config.instanceHome) !== daemonSocket)
        throw Error('Serving backend address changed during guardian preparation');
      plan.selectionRevision = selected.revision;
      if (process.platform === 'linux') plan.linuxStop = await managedGuardianStopFence(config, guardianPid, backendPid);
      if (recovery) {
        plan.recovery = recovery;
        plan.checkpoint = recovery.activation.checkpoint;
        plan.backend.socket = expandPath(retired!.daemonConfig.socketPath);
        await checkReviewedBackendRecovery(recovery);
      }
      const record = path.join(installation!.directory, `supervisor-transition-${plan.id}.json`);
      await writePrivateRecord(record, plan);
      return { file: record, plan: summarize(plan) };
    });
  } finally { await installation?.close(); await control?.close(); }
}

async function verifyStopBoundary(plan: SupervisorTransition, retired: boolean): Promise<GuardianStopFence> {
  if (!plan.linuxStop) {
    if (plan.phase === 'prepared' && !plan.checkpoint) throw Error('This Linux guardian plan predates the stop fence. Prepare a new plan before retirement.');
    throw Error('This Linux checkpoint predates the stop fence. Reconcile the original backend and ticket; an unretired ticket can be aborted before preparing a new plan.');
  }
  return managedGuardianStopFence(plan.before, plan.guardianPid, plan.backend.pid, plan.linuxStop, retired);
}

function summarize(plan: SupervisorTransition) {
  return { id: plan.id, phase: plan.phase, instanceHome: plan.before.instanceHome,
    from: plan.before.backend.artifact, to: plan.after.backend.artifact, backendRuntime: plan.backend.runtime,
    ownerPid: plan.owner.pid, backendPid: plan.backend.pid, guardianPid: plan.guardianPid,
    backupOperations: plan.backupOperations ?? null,
    unit: plan.unit.file, checkpoint: plan.checkpoint ?? null, result: plan.result ?? null,
    ...(plan.recovery ? { reviewedRecovery: { intentSha256: supervisorTransitionIntentDigest(plan),
      ...(plan.recovery.preparedSource && { preparedSource: true as const }),
      originalCheckpointSha256: plan.recovery.originalCheckpointSha256,
      acceptedInventory: plan.recovery.inventoryDigest, historicalExecutionDelta: 'unknown' as const } } : {}) };
}

/** An unloaded job has no PID or control socket to authenticate. Admit only
 * exact states reachable between bootout and bootstrap under the original lease. */
async function verifyUnloadedTransition(file: string, plan: SupervisorTransition, installation: RuntimeInstallation) {
  const fence = plan.recovery;
  const { reviewedRecovery, ...activation } = installation.activation() ?? {};
  const hold = { planId: plan.id, planFile: file, planSha256: supervisorTransitionIntentDigest(plan), phase: 'held' };
  if (!fence?.preparedSource || !isDeepStrictEqual(reviewedRecovery, hold) ||
      !isDeepStrictEqual(activation, fence.activation) || !isDeepStrictEqual(installation.selection(), fence.selection) ||
      !isDeepStrictEqual(await readSupervisorTransition(file), plan))
    throw Error('Prepared source recovery lost its exact held transition');
  if (readProcessLifetime(plan.backend.pid).state !== 'dead')
    throw Error('The recorded backend is not confirmed dead after guardian bootout');
  const config = await readManagedRuntime(plan.before.instanceHome);
  await assertUnitFile(plan.unit.file);
  const body = await fs.readFile(plan.unit.file, 'utf8');
  const before = isDeepStrictEqual(config, plan.before) && body === plan.unit.before;
  const after = isDeepStrictEqual(config, plan.after) && body === plan.unit.after;
  // The unit is replaced before the configuration is published.
  const replacing = isDeepStrictEqual(config, plan.before) && body === plan.unit.after;
  if (!(plan.phase === 'retired' && before || plan.phase === 'stopped' && (before || replacing || after) ||
        plan.phase === 'configured' && after))
    throw Error('Guardian configuration or service definition changed after bootout');
  const unloaded = { pid: plan.guardianPid, file: plan.unit.file, body };
  assertGuardianUnloaded(plan.before, unloaded);
  return unloaded;
}

/** Resume a private plan. Only the backend OS job is stopped; its owner is never signalled. */
export async function applySupervisorTransition(file: string, options: { checkOnly?: boolean } = {}) {
  file = path.resolve(file);
  let plan = await readSupervisorTransition(file);
  const requestedIntent = plan.recovery?.preparedSource ? supervisorTransitionIntentDigest(plan) : undefined;
  let bootstrapIssued = false;
  if (plan.phase === 'complete') return options.checkOnly ? { ...summarize(plan), checked: false } : summarize(plan);
  if (plan.before.scope === 'system') requireSystemGuardianOperator();
  const checkable = async (value: SupervisorTransition) => value.phase === 'prepared' ||
    (value.phase === 'preparing' && !value.recovery && await legacyGuardianRefusal(file, value));
  if (options.checkOnly && !await checkable(plan)) throw Error('Guardian transition already started; reconcile its checkpoint before continuing');
  const installation = options.checkOnly ? await RuntimeInstallation.openReadOnly(plan.before.instanceHome) :
    await RuntimeInstallation.open(plan.before.instanceHome, { existing: true });
  if (!installation) throw new Error('No permanent installation exists');
  try {
    const inspectOrApply = async () => {
      plan = await readSupervisorTransition(file);
      if ((plan.recovery?.preparedSource || requestedIntent) && supervisorTransitionIntentDigest(plan) !== requestedIntent)
        throw Error('Prepared source intent changed before admission');
      if (options.checkOnly && !await checkable(plan)) throw Error('Guardian transition changed during inspection; reconcile its checkpoint');
      if (plan.phase === 'complete') return;
      const active = await readManagedRuntime(plan.before.instanceHome);
      if (hash(active) !== hash(plan.before) && hash(active) !== hash(plan.after)) throw new Error('Supervision configuration changed since preparation');
      // The selected backend, replacement guardian and its rollback may be three distinct runtimes.
      const backend = await installation.artifact(plan.backend.runtime);
      for (const artifact of new Set([plan.before.backend.artifact, plan.after.backend.artifact])) {
        const checked = artifact === plan.backend.runtime ? backend : await installation.artifact(artifact);
        if (plan.recovery?.preparedSource && artifact === plan.after.backend.artifact) {
          assertPreparedSourceGuardian(checked);
          assertOriginalGuardianPlist(plan.before, plan.unit.before);
          if (renderLaunchdPlist(guardianInputs(plan.before, checked)) !== plan.unit.after)
            throw Error('The replacement launchd job does not match the verified guardian artifact');
        }
      }
      const selected = options.checkOnly && !plan.recovery ? installation.settledSelection() : installation.selection();
      if (selected?.current !== plan.backend.runtime || (['prepared', 'preparing', 'retired'].includes(plan.phase) &&
          plan.selectionRevision !== undefined && selected.revision !== plan.selectionRevision)) throw new Error('Backend selection changed since preparation');
      const owner = await inventory(plan.before);
      assertSameOwner(plan, owner);
      // A saved retired phase cannot tell whether bootout was submitted. Never
      // issue it again, even if a launchd observation fails or still sees a job.
      const resumeUnloaded = plan.recovery?.preparedSource && ['retired', 'stopped', 'configured'].includes(plan.phase);
      if (resumeUnloaded && plan.recovery) {
        const unloaded = await verifyUnloadedTransition(file, plan, installation);
        await checkPreparedSourceAdoption(plan.recovery, backend, unloaded);
        await verifyUnloadedTransition(file, plan, installation);
      } else if (plan.recovery && ['prepared', 'preparing', 'retired'].includes(plan.phase)) {
        await checkReviewedBackendRecovery(plan.recovery);
        const hold = installation.activation()?.reviewedRecovery;
        if (hold && (hold.planId !== plan.id || hold.planFile !== file ||
            hold.planSha256 !== supervisorTransitionIntentDigest(plan) || hold.phase !== 'held')) {
          throw Error('Another reviewed recovery or an uncertain attempt owns this installation');
        }
        // The original backend must adopt the frozen native resources itself.
        // A capable replacement guardian alone cannot establish that fact.
        if (plan.recovery.preparedSource) await checkPreparedSourceAdoption(plan.recovery, backend);
      }
      if (plan.before.scope === 'system') {
        await systemGuardianFile(plan.before, ['prepared', 'preparing', 'retired'].includes(plan.phase));
        if (['prepared', 'preparing', 'retired'].includes(plan.phase) && PidManager.isProcessAlive(plan.guardianPid)) {
          await assertSystemGuardianProcess(plan.before, plan.guardianPid);
          await verifyManagedIsolation(plan.before, plan.owner.pid, plan.guardianPid, PidManager.isProcessAlive(plan.backend.pid) ? plan.backend.pid : undefined);
        }
      }
      if (plan.phase === 'started') {
        await assertUnitFile(plan.unit.file);
        if (hash(active) !== hash(plan.after) || await fs.readFile(plan.unit.file, 'utf8') !== plan.unit.after) {
          throw new Error('Prepared guardian configuration changed before resume');
        }
        return;
      }
      if (plan.phase === 'prepared' || plan.phase === 'preparing') {
        await assertUnitFile(plan.unit.file);
        if (await fs.readFile(plan.unit.file, 'utf8') !== plan.unit.before) throw new Error('The guardian unit changed since preparation');
        const intent = installation.activation();
        if (intent && intent.checkpoint !== plan.checkpoint) throw new Error('Another runtime activation is in progress');
        if (hash(active) !== hash(plan.before) || await managedJobPid(plan.before, 'backend') !== plan.guardianPid) throw new Error('The original guardian is no longer running');
        const control = plan.recovery?.preparedSource ? null :
          await privateControlClient<BackendControlService>(plan.backend.control, 'OmnitronBackendControl');
        try {
          const state = await control?.service.status();
          let admission: BackendHandoffAdmission | undefined;
          if (state?.pid !== undefined && state.pid !== plan.backend.pid) throw new Error('The original backend changed');
          if (options.checkOnly && plan.phase === 'preparing' && state?.ticketId)
            throw Error('Guardian transition already has a ticket; reconcile its checkpoint');
          if (plan.recovery) {
            const record = await readBackendBootRecord(plan.checkpoint);
            if (plan.recovery.preparedSource) {
              if (record.previousPid !== plan.backend.pid || checkpointInstanceHome(record) !== plan.before.instanceHome ||
                  record.previousEntry !== path.join(installation.releasePath(plan.backend.runtime), 'packages/0/dist/daemon/daemon-entry.js') ||
                  plan.backend.socket !== expandPath(record.daemonConfig.socketPath) || readProcessLifetime(record.previousPid).state !== 'dead')
                throw Error('Prepared source no longer identifies the dead backend of this installation');
              await verifyManagedIsolation(plan.before, plan.owner.pid, plan.guardianPid);
            } else if (!state?.retired || state.pid !== plan.backend.pid || state.ticketId !== record.state.ticket.id ||
                state.instanceHome !== plan.before.instanceHome || record.previousPid !== plan.backend.pid) {
              throw Error('The checkpoint backend is not the verified retired controller');
            }
          } else if (!control || !state) {
            throw Error('The original backend did not report its handoff status');
          } else if (plan.phase === 'prepared' || !state.ticketId) {
            const retry = plan.phase === 'preparing';
            if (retry && (state.backendHandoffReviewProtocol !== 1 || intent || owner.status.phase !== 'active' ||
                owner.status.inFlight !== 0 || !await legacyGuardianRefusal(file, plan)))
              throw Error('Guardian handoff preparation is unconfirmed; reconcile the original backend before continuing');
            const previous = owner.status.pending;
            // The execution owner retains its last committed ticket to acknowledge retries of that commit.
            if (retry && previous !== null && (!previous?.from || !previous.to || previous.ownerId !== plan.owner.id ||
                previous.from.ownerId !== plan.owner.id || previous.to.controllerId === plan.id ||
                previous.from.controllerId === previous.to.controllerId || previous.from.epoch + 1 !== previous.to.epoch ||
                !isDeepStrictEqual(previous.to, owner.status.controller)))
              throw Error('Guardian handoff preparation is unconfirmed; the owner has an unrelated ticket');
            if (intent || state.retired || state.ticketId) throw Error('Another backend transfer has started; reconcile its checkpoint');
            if (state.pid !== plan.backend.pid || state.instanceHome !== plan.before.instanceHome ||
                state.runtime.owner?.id !== plan.owner.id || state.runtime.owner.pid !== plan.owner.pid ||
                state.runtime.phase !== 'active' || state.runtime.connection?.status !== 'connected') {
              throw Error('The original backend is not connected to the reviewed resident owner');
            }
            if (!plan.backupOperations) throw Error('Prepare a guardian plan with reviewed backup operations before a new handoff');
            if (guardianBackendSocket(state, plan.backend.pid, plan.before.instanceHome) !== plan.backend.socket)
              throw Error('Serving backend address changed since guardian preparation');
            if (state.backendHandoffReviewProtocol === 1) {
              const entry = path.join(installation.releasePath(plan.backend.runtime), 'packages/0/dist/daemon/daemon-entry.js');
              if (state.entry !== entry || backend.entry !== entry || backend.runtimeHash !== plan.backend.runtime)
                throw Error('The serving backend entry differs from its selected installation');
              const review = await control.service.handoffReview();
              assertBackendHandoffReview(review, { pid: plan.backend.pid, entry, instanceHome: plan.before.instanceHome,
                ownerId: plan.owner.id, epoch: state.runtime.epoch, inventory: plan.owner.inventory, runtimeHash: plan.backend.runtime });
              if (retry && !isDeepStrictEqual(owner.status.controller, review.admission.backend.controller))
                throw Error('The resident owner and serving backend disagree on the active controller grant');
              admission = { ...review.admission, targetRuntimeHash: plan.backend.runtime,
                backups: await guardianBackups(plan.backend.socket, review.admission.backups, plan.backupOperations) };
              // A guardian-only transition boots the same selected backend in both
              // directions. Neither guardian executable is an adoption target.
              await checkBackendAdoption(backend, review.record);
              await assertBackendArtifactUnchanged(backend);
            } else {
              if (plan.prepareAdmission) throw Error('The serving backend can no longer review this guardian transition');
              await guardianBackupReview(control.service, plan.owner, plan.backend.socket, plan.backupOperations);
            }
            await sourceControllerJournalCheck(plan.before.instanceHome, admission?.targetRuntimeHash)();
          }
          if (process.platform === 'linux') await verifyStopBoundary(plan, !!plan.recovery);
          if (options.checkOnly) {
            const observedSelection = plan.recovery ? installation.selection() : installation.settledSelection();
            if (hash(observedSelection) !== hash(selected) || hash(await readSupervisorTransition(file)) !== hash(plan)) {
              throw Error('Guardian transition changed during inspection');
            }
            return;
          }
          if (plan.recovery) {
            // The previous controller has retired or its exit is proven.
            // The failed activation's immutable checkpoint is never rewritten.
            installation.holdReviewedRecovery(plan.recovery.activation, plan.recovery.selection,
              { planId: plan.id, planFile: file, planSha256: supervisorTransitionIntentDigest(plan) });
            plan.phase = 'retired';
            await writePrivateRecord(file, plan);
          } else if (control && state) {
            if (admission) {
              if (!isDeepStrictEqual(installation.selection(), selected)) throw Error('Backend selection changed before guardian handoff');
              plan.prepareAdmission = 'verified-destination';
              plan.prepareBinding = prepareBinding(plan, admission.backend.controller, admission.configuration);
            }
            plan.phase = 'preparing'; await writePrivateRecord(file, plan);
            const prepared = state.ticketId ? { ticketId: state.ticketId, file: path.join(plan.before.directory, `handoff-${state.ticketId}.json`) }
              : await control.service.prepare({ candidateId: plan.id, ...(admission ? { admission } : { backups: plan.backupOperations! }) });
            try {
              if (!/^[0-9a-f-]{36}$/i.test(prepared.ticketId) ||
                  prepared.file !== path.join(plan.before.directory, `handoff-${prepared.ticketId}.json`)) {
                throw Error('Unexpected private checkpoint path for this guardian transition');
              }
              const record = await readBackendBootRecord(prepared.file), ticket = record.state.ticket;
              if (ticket.id !== prepared.ticketId || ticket.to.controllerId !== plan.id || ticket.ownerId !== plan.owner.id ||
                  ticket.from.ownerId !== plan.owner.id || ticket.to.ownerId !== plan.owner.id || record.previousPid !== plan.backend.pid ||
                  record.state.executionInventory !== plan.owner.inventory) throw Error('Prepared checkpoint does not match the reviewed guardian transition');
              plan.checkpoint = prepared.file; await writePrivateRecord(file, plan);
              const activation = installation.activation();
              if (activation && (activation.checkpoint !== prepared.file || activation.candidate !== plan.backend.runtime || activation.previous !== plan.backend.runtime)) {
                throw Error('Another runtime activation is in progress');
              }
              if (plan.prepareAdmission || state.backendHandoffReviewProtocol === 1) {
                const expected = path.join(installation.releasePath(plan.backend.runtime), 'packages/0/dist/daemon/daemon-entry.js');
                if (backend.runtimeHash !== plan.backend.runtime || backend.entry !== expected || state.entry !== expected ||
                    record.previousEntry !== backend.entry || checkpointInstanceHome(record) !== plan.before.instanceHome ||
                    !record.configuration || prepareBinding(plan, ticket.from, record.configuration) !== plan.prepareBinding ||
                    backendConfigurationDigest(record, record.configuration.registryDigest) !== record.configuration.sha256)
                  throw Error('Frozen backend checkpoint differs from the reviewed guardian admission');
                await checkBackendAdoption(backend, record);
                await assertBackendArtifactUnchanged(backend);
                if (!isDeepStrictEqual(await readBackendBootRecord(prepared.file), record) ||
                    !isDeepStrictEqual(await readSupervisorTransition(file), plan) ||
                    !isDeepStrictEqual(installation.selection(), selected) || !isDeepStrictEqual(installation.activation(), activation))
                  throw Error('Guardian checkpoint or selection changed during adoption');
              }
              // The drain can outlive a child process or a change in cgroup membership.
              assertSameOwner(plan, await inventory(plan.before));
              // Draining can overlap a short-lived native query in the
              // guardian's group. Only repeat read-only observations here.
              // Never repeat prepare, activation, retirement or systemctl stop.
              if (process.platform === 'linux') await observeServiceFence(
                [plan.guardianPid, plan.backend.pid, plan.owner.pid],
                () => verifyStopBoundary(plan, false),
                async () => {
                  assertSameOwner(plan, await inventory(plan.before));
                  if (!isDeepStrictEqual(await readBackendBootRecord(prepared.file), record) ||
                      !isDeepStrictEqual(await readSupervisorTransition(file), plan) ||
                      !isDeepStrictEqual(installation.selection(), selected) || !isDeepStrictEqual(installation.activation(), activation))
                    throw Error('Guardian checkpoint or selection changed while waiting for the drained service');
                },
              );
              if (!activation) installation.beginActivation(plan.backend.runtime, plan.backend.runtime, prepared.file);
            } catch (refusal) {
              // Only this invocation's new ticket is known not to have been retired.
              // Preserve any existing or ambiguous activation for reconciliation.
              if (!state.ticketId && !intent) {
                try {
                  if (installation.activation()) throw Error('Installation intent requires reconciliation', { cause: refusal });
                  await control.service.abort({ ticketId: prepared.ticketId });
                  plan.phase = 'prepared'; delete plan.checkpoint; delete plan.prepareBinding;
                  await writePrivateRecord(file, plan);
                } catch (recovery) {
                  throw new AggregateError([refusal, recovery], 'Guardian preflight failed after drain; reconcile the checkpoint before continuing', { cause: recovery });
                }
              }
              throw refusal;
            }
            await control.service.retire({ ticketId: prepared.ticketId });
            plan.phase = 'retired'; await writePrivateRecord(file, plan);
          }
        } finally { await control?.close(); }
      }
      if (plan.phase === 'retired') {
        // After a crash during bootout, both recorded processes may already be gone.
        if (!resumeUnloaded && PidManager.isProcessAlive(plan.guardianPid)) {
          if (await managedJobPid(plan.before, 'backend') !== plan.guardianPid) throw new Error('A different guardian now owns the OS job');
          if (plan.recovery?.preparedSource) {
            if (await unitFile(plan.before) !== plan.unit.file || await fs.readFile(plan.unit.file, 'utf8') !== plan.unit.before)
              throw Error('The loaded guardian unit changed before replacement');
            await verifyManagedIsolation(plan.before, plan.owner.pid, plan.guardianPid);
            await checkReviewedBackendRecovery(plan.recovery);
          }
          if (process.platform === 'darwin') await native('/bin/launchctl', ['bootout', `${domain()}/${plan.before.backend.label}`]);
          else {
            if (plan.before.scope === 'system') {
              await systemGuardianFile(plan.before, true);
              await assertSystemGuardianProcess(plan.before, plan.guardianPid);
            }
            assertSameOwner(plan, await inventory(plan.before));
            await verifyStopBoundary(plan, true);
            await native('systemctl', [...systemctlScope(plan.before), 'stop', plan.before.backend.unit]);
          }
        }
        const stoppedBy = Date.now() + 35_000;
        while ((PidManager.isProcessAlive(plan.guardianPid) || PidManager.isProcessAlive(plan.backend.pid)) && Date.now() < stoppedBy) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (PidManager.isProcessAlive(plan.guardianPid) || PidManager.isProcessAlive(plan.backend.pid)) throw new Error('Old guardian/backend still exists; no replacement will be started');
        if (process.platform === 'linux') await assertGuardianStopped(plan.before, plan.linuxStop);
        if (plan.recovery?.preparedSource && !resumeUnloaded) await verifyUnloadedTransition(file, plan, installation);
        assertSameOwner(plan, await inventory(plan.before));
        plan.phase = 'stopped'; await writePrivateRecord(file, plan);
      }
      if (plan.phase === 'stopped') {
        if (process.platform === 'linux') {
          if (PidManager.isProcessAlive(plan.guardianPid) || PidManager.isProcessAlive(plan.backend.pid)) {
            throw Error('The recorded guardian/backend still exists. Reconcile before replacing its unit.');
          }
          await assertGuardianStopped(plan.before, plan.linuxStop);
        }
        await replaceUnit(plan.unit.file, [plan.unit.before, plan.unit.after], plan.unit.after);
        await writePrivateRecord(managedRuntimeFile(plan.before.instanceHome), plan.after);
        plan.phase = 'configured'; await writePrivateRecord(file, plan);
      }
      if (plan.phase === 'configured') {
        if (plan.recovery?.preparedSource) {
          const unloaded = await verifyUnloadedTransition(file, plan, installation);
          await checkReviewedBackendRecovery(plan.recovery, { afterGuardianStop: true, unloaded });
          await verifyUnloadedTransition(file, plan, installation);
        }
        // Persist the dispatch boundary first. A resumed prepared-source plan
        // may observe the replacement job but must never bootstrap it again.
        plan.phase = 'started'; await writePrivateRecord(file, plan);
        if (plan.recovery?.preparedSource) {
          await native('/bin/launchctl', ['bootstrap', domain(), plan.unit.file]);
          bootstrapIssued = true;
        }
      }
    };
    if (options.checkOnly) {
      await inspectOrApply();
      return { ...summarize(plan), checked: true };
    }
    await installation.exclusive(inspectOrApply);
  } finally { await installation.close(); }
  plan = await readSupervisorTransition(file);
  if ((plan.recovery?.preparedSource || requestedIntent) &&
      (supervisorTransitionIntentDigest(plan) !== requestedIntent || !['started', 'complete'].includes(plan.phase)))
    throw Error('Prepared source intent changed after guardian admission');
  if (plan.phase === 'complete') return summarize(plan);
  // The installation lease is released before the new guardian recovers the backend.
  let guardianPid = await managedJobPid(plan.after, 'backend').catch(error => {
    if (plan.recovery?.preparedSource && !bootstrapIssued)
      throw Error('Guardian bootstrap outcome is unconfirmed; no repeat was issued', { cause: error });
    return null;
  });
  if (!guardianPid && !plan.recovery?.preparedSource) {
    if (PidManager.isProcessAlive(plan.guardianPid) || PidManager.isProcessAlive(plan.backend.pid)) throw new Error('Recorded old processes still exist; refusing bootstrap');
    if (process.platform === 'darwin') await native('/bin/launchctl', ['bootstrap', domain(), plan.unit.file]);
    else {
      await assertGuardianStopped(plan.after, plan.linuxStop);
      const scope = systemctlScope(plan.after);
      await native('systemctl', [...scope, 'daemon-reload']);
      if (plan.after.scope === 'system') await systemGuardianFile(plan.after, true);
      await native('systemctl', [...scope, 'start', plan.after.backend.unit]);
    }
  }
  const client = createDaemonClient(plan.backend.socket, 4000);
  try {
    let until = Date.now() + 150_000;
    let reason = 'Guardian has not reported readiness';
    let recoveryRequested = false;
    while (Date.now() < until) {
      let state: Awaited<ReturnType<BackendSupervisorService['status']>> | undefined;
      let supervisor: Awaited<ReturnType<typeof privateControlClient<BackendSupervisorService>>> | undefined;
      try {
        guardianPid = await managedJobPid(plan.after, 'backend');
        supervisor = await privateControlClient<BackendSupervisorService>(managedSupervisorSocket(plan.after), 'OmnitronSupervisor', 4000);
        state = await withControlDeadline(supervisor.service.status(), 4000, 'Guardian status timed out');
        reason = state.reason ?? state.state;
      } catch (error) { reason = error instanceof Error ? error.message : String(error); }
      finally { await supervisor?.close(); }
      if (state) {
        if (state.pid !== guardianPid || guardianPid === plan.guardianPid) throw new Error('Guardian identity disagrees with the replacement OS job');
        if (plan.recovery?.preparedSource) assertPreparedSourceGuardian(state);
        if (plan.recovery && state.state === 'blocked' && !recoveryRequested) {
          if (state.reviewedRecovery !== 1) throw Error('The installed guardian cannot atomically verify reviewed recovery; no recovery was requested');
          recoveryRequested = true;
          // One receiver-owned attempt. A lost response or refusal leaves its
          // durable hold observable; never replay it with a freshly read grant.
          const receiver = await privateControlClient<BackendSupervisorService>(managedSupervisorSocket(plan.after), 'OmnitronSupervisor', 600_000);
          try { await receiver.service.recoverReviewed({ plan: file, sha256: supervisorTransitionIntentDigest(plan) }); }
          finally { await receiver.close(); }
          until = Date.now() + 60_000;
          continue;
        }
        if (state.state === 'ready' && state.backendPid && state.backendPid !== plan.backend.pid && guardianPid) {
          if (plan.after.scope === 'system') await assertSystemGuardianProcess(plan.after, guardianPid);
          const status = await client.status();
          if (status.pid !== state.backendPid) throw new Error('Public backend identity disagrees with the guardian');
          assertSameOwner(plan, await inventory(plan.after));
          await verifyManagedIsolation(plan.after, plan.owner.pid, guardianPid);
          const selected = await RuntimeInstallation.open(plan.after.instanceHome, { existing: true });
          try {
            if (!selected || selected.selection()?.current !== plan.backend.runtime || selected.activation()) {
              throw new Error('Guardian has not committed the expected backend selection');
            }
            if (hash(await readManagedRuntime(plan.after.instanceHome)) !== hash(plan.after)) throw new Error('Guardian configuration changed during transition');
          } finally { await selected?.close(); }
          plan.phase = 'complete'; plan.result = { backendPid: status.pid, guardianPid, ownerPid: plan.owner.pid };
          await writePrivateRecord(file, plan);
          return summarize(plan);
        }
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error(`Guardian transition did not become ready: ${reason}. Applications remain with their owner. Inspect and resume ${file}`);
  } finally { await client.disconnect(); }
}
