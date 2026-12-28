import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ config: null as any, selection: null as any, activation: null as any, snapshot: null as any,
  lifetime: vi.fn(), prepareReview: vi.fn(), adoption: vi.fn(), accepting: vi.fn(), unchanged: vi.fn(),
  backendStatus: vi.fn(), launchctl: vi.fn(), supervision: vi.fn(),
  control: vi.fn(), opened: vi.fn(), job: vi.fn(), stopFence: vi.fn(), stopped: vi.fn(), readBoot: vi.fn(), recoveryCheck: vi.fn(), hold: vi.fn(),
  native: vi.fn(), isolation: vi.fn(), candidate: vi.fn(), ping: vi.fn(), publicService: vi.fn() }));
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFileSync: fake.launchctl,
  execFile: Object.assign(vi.fn(), { [Symbol.for('nodejs.util.promisify.custom')]: (...args: unknown[]) => fake.native(...args) }),
}));
vi.mock('@omnitron-dev/common/process-identity', async original => ({
  ...await original<typeof import('@omnitron-dev/common/process-identity')>(), readProcessLifetime: fake.lifetime,
}));
vi.mock('../../src/daemon/daemon-client.js', () => ({ createDaemonClient: () => ({
  ping: fake.ping, service: fake.publicService, status: fake.backendStatus, disconnect: vi.fn(),
}) }));
vi.mock('../../src/daemon/backend-candidate.js', async original => ({
  ...await original<typeof import('../../src/daemon/backend-candidate.js')>(), checkBackendCandidate: fake.candidate,
  checkBackendAdoption: fake.accepting, assertBackendArtifactUnchanged: fake.unchanged,
}));
vi.mock('../../src/daemon/reviewed-backend-recovery.js', async original => ({
  ...await original<typeof import('../../src/daemon/reviewed-backend-recovery.js')>(),
  checkReviewedBackendRecovery: fake.recoveryCheck, prepareReviewedBackendRecovery: fake.prepareReview,
  checkPreparedSourceAdoption: fake.adoption,
}));
vi.mock('../../src/daemon/managed-runtime.js', async original => ({
  ...await original<typeof import('../../src/daemon/managed-runtime.js')>(),
  readManagedRuntime: async () => fake.supervision() ?? fake.config, managedJobPid: fake.job, managedGuardianStopFence: fake.stopFence, assertGuardianStopped: fake.stopped,
  verifyManagedIsolation: fake.isolation,
}));
vi.mock('../../src/daemon/backend-handoff-types.js', async original => ({
  ...await original<typeof import('../../src/daemon/backend-handoff-types.js')>(), readBackendBootRecord: fake.readBoot,
}));
vi.mock('../../src/daemon/runtime-installation.js', async original => ({
  ...await original<typeof import('../../src/daemon/runtime-installation.js')>(),
  RuntimeInstallation: { open: fake.opened, openReadOnly: (home: string) => fake.opened(home, { readOnly: true }) },
}));
vi.mock('../../src/daemon/execution-client.js', () => ({ ExecutionClient: class {
  async connect() { return fake.snapshot; } async close() {}
} }));
vi.mock('../../src/daemon/private-control-client.js', async original => ({
  ...await original<typeof import('../../src/daemon/private-control-client.js')>(), privateControlClient: fake.control,
}));
import { checkRootGuardianCredentials, checkSystemGuardian, guardianUnitProperties, replaceGuardianExec } from '../../src/daemon/system-guardian-unit.js';
import type { ManagedRuntime } from '../../src/daemon/managed-runtime.js';
import { renderLaunchdPlist } from '../../src/commands/service-units.js';
import { applySupervisorTransition, prepareSupervisorTransition, readSupervisorTransition, supervisorTransitionIntentDigest, type SupervisorTransition } from '../../src/daemon/supervisor-transition.js';
import { writePrivateRecord } from '../../src/daemon/execution-journal.js';
import { projectExecutionIdentity } from '../../src/shared/execution-identity.js';
import { DEFAULT_DAEMON_CONFIG, DEFAULT_ECOSYSTEM } from '../../src/config/defaults.js';
import { backendConfigurationDigest } from '../../src/daemon/backend-handoff-types.js';
import { runtimeUpdatePlanDigest } from '../../src/daemon/runtime-update.js';
import type { RuntimeUpdatePlan } from '../../src/shared/dto/runtime-update.js';
import { missingJournalDestination, sourceControllerJournalCheck } from '../../src/daemon/controller-journal-compatibility.js';
import type { OperationReceipt } from '../../src/shared/dto/execution-operations.js';

vi.mock('../../src/daemon/controller-journal-compatibility.js', async original => ({
  ...await original<typeof import('../../src/daemon/controller-journal-compatibility.js')>(),
  sourceControllerJournalCheck: vi.fn(),
}));

const roots: string[] = [];
beforeEach(() => {
  vi.resetAllMocks(); fake.activation = null;
  vi.mocked(sourceControllerJournalCheck).mockReturnValue(async () => {});
  fake.native.mockRejectedValue(Error('Unexpected native service action'));
  fake.opened.mockResolvedValue({ exclusive: vi.fn(async (fn: () => unknown) => fn()), close: vi.fn(), artifact: vi.fn(), settledSelection: () => fake.selection,
    selection: () => fake.selection, activation: () => fake.activation, holdReviewedRecovery: fake.hold });
});
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, { force: true, recursive: true }); });
async function fixture(phase = 'prepared') {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'omni-guardian-plan-')); roots.push(home);
  const id = randomUUID(), file = path.join(home, 'runtime', `supervisor-transition-${id}.json`);
  const before = { protocol: 1, instanceHome: home, scope: 'user', directory: path.join(home, 'e'), cwd: home,
    environment: { OMNITRON_HOME: home }, owner: { label: 'dev.omnitron.test.owner', unit: 'omnitron-test-owner.service', artifact: 'a'.repeat(64) },
    backend: { label: 'dev.omnitron.test.backend', unit: 'omnitron-test-backend.service', artifact: 'b'.repeat(64) } };
  const after = { ...before, backend: { ...before.backend, artifact: 'c'.repeat(64) } };
  const plan = { protocol: 1, id, phase, createdAt: new Date().toISOString(), before, after,
    unit: { file: path.join(home, 'backend.unit'), before: 'original unit', after: 'replacement unit' },
    backend: { runtime: 'b'.repeat(64), pid: 1001, control: path.join(home, 'e/c.sock'), socket: path.join(home, 'daemon.sock') },
    backupOperations: [] as OperationReceipt[], guardianPid: 1002, owner: { id: 'owner', pid: 1003, inventory: 'd'.repeat(64) } };
  fake.config = phase === 'started' ? after : before; fake.selection = { current: plan.backend.runtime };
  fake.snapshot = { status: { owner: { id: plan.owner.id, pid: plan.owner.pid } }, inventoryDigest: plan.owner.inventory };
  await fs.writeFile(plan.unit.file, phase === 'started' ? plan.unit.after : plan.unit.before, { mode: 0o600 });
  await writePrivateRecord(file, plan);
  return { file, plan };
}

const backup: OperationReceipt = {
  protocol: 1, id: '01234567-0000-4000-8000-000000000001', kind: 'backup', revision: 2, state: 'running',
  resources: [{ kind: 'database', name: 'fixture', project: 'sample', stack: 'dev' }], inputDigest: 'd'.repeat(64),
  createdAt: '2026-11-15T00:00:00Z', updatedAt: '2026-11-15T00:00:01Z',
};
function backupView(plan: { owner: { id: string; inventory: string } }, backups: OperationReceipt[] = []) {
  return { configuration: { ownerId: plan.owner.id, inventoryDigest: plan.owner.inventory }, backups };
}

async function backupFixture() {
  const value = await fixture();
  const { plan, file } = value;
  plan.backupOperations = [backup];
  const state = { pid: plan.backend.pid, instanceHome: plan.before.instanceHome, daemonSocket: plan.backend.socket,
    entry: path.join(plan.before.instanceHome, 'running/dist/daemon/daemon-entry.js'),
    backupHandoffProtocol: 1, runtimeRestartAdmissionProtocol: 1, retired: false, ticketId: null as string | null,
    runtime: { phase: 'active', owner: plan.owner, connection: { status: 'connected' },
      recovery: { status: 'invalid', reason: 'Backup or restore in progress' },
      blockers: { terminalSessions: 0, fileTransfers: 0, pipelineRuns: 0, releaseBuilds: 0, backupOperations: 1 } } };
  const control = { status: vi.fn(async () => state), runtimeRestartReview: vi.fn(async () => backupView(plan, [backup])),
    prepare: vi.fn(), retire: vi.fn(), abort: vi.fn() };
  const getOperation = vi.fn();
  fake.control.mockResolvedValue({ service: control, close: vi.fn() });
  fake.publicService.mockResolvedValue({ controlAddress: async () => ({ socket: plan.backend.control }), getOperation });
  fake.ping.mockResolvedValue({ pid: plan.backend.pid });
  fake.job.mockResolvedValue(plan.guardianPid);
  const fence = { group: '/user.slice/fixture.service', directoryId: '1'.repeat(64),
    guardianProcess: '2'.repeat(64), backendProcess: '3'.repeat(64) };
  Object.assign(plan, { linuxStop: fence });
  fake.stopFence.mockResolvedValue(fence);
  await writePrivateRecord(file, plan);
  return { ...value, state, control, getOperation };
}

it('prepares a read-only guardian plan from the authenticated backend address while its owned backup is active', async () => {
  const { plan, state, control } = await backupFixture();
  const directory = path.join(plan.before.instanceHome, 'candidate');
  await fs.mkdir(path.join(directory, 'daemon'), { recursive: true });
  for (const entry of ['managed-entry.js', 'backend-supervisor-entry.js']) await fs.writeFile(path.join(directory, 'daemon', entry), '// private fixture');
  fake.native.mockResolvedValue({ stdout: process.platform === 'darwin' ? `path = ${plan.unit.file}\n` : plan.unit.file });
  fake.candidate.mockResolvedValue({ runtimeHash: plan.backend.runtime });
  const installation = await fake.opened();
  Object.assign(installation, { directory: path.join(plan.before.instanceHome, 'runtime'),
    install: vi.fn(async () => ({ directory, execPath: process.execPath, runtimeHash: plan.after.backend.artifact })) });
  const result = await prepareSupervisorTransition(directory);
  const observed = await readSupervisorTransition(result.file);
  expect(observed.backend.socket).toBe(state.daemonSocket);
  expect(observed.backupOperations).toEqual([backup]);
  expect(result.plan.backupOperations).toEqual([backup]);
  expect(control.runtimeRestartReview).toHaveBeenCalledWith({ stacks: [] });
  expect(control.prepare).not.toHaveBeenCalled(); expect(control.retire).not.toHaveBeenCalled();
  expect(fake.isolation).toHaveBeenCalledWith(plan.before, plan.owner.pid, plan.guardianPid, plan.backend.pid);
  expect(fake.native).toHaveBeenCalledOnce();
  expect(fake.native.mock.calls[0]![1]).toContain(process.platform === 'darwin' ? 'print' : 'show');
});

it('refuses a foreign backend PID, changed address or a controller without the reviewed handoff protocol', async () => {
  const { file, state, control } = await backupFixture();
  const bytes = await fs.readFile(file);
  for (const change of [{ pid: state.pid + 1 }, { daemonSocket: '/different/daemon.sock' }, { backupHandoffProtocol: 0 }]) {
    control.status.mockResolvedValueOnce({ ...state, ...change });
    await expect(applySupervisorTransition(file, { checkOnly: true })).rejects.toThrow(/backend changed|address changed|cannot review/);
  }
  expect(control.prepare).not.toHaveBeenCalled(); expect(control.retire).not.toHaveBeenCalled();
  expect(await fs.readFile(file)).toEqual(bytes);
});

it('observes a completed reviewed backup without replay and rejects a new or changed active attempt', async () => {
  const { file, plan, state, control, getOperation } = await backupFixture();
  const bytes = await fs.readFile(file);
  state.runtime.blockers.backupOperations = 0;
  control.runtimeRestartReview.mockResolvedValue(backupView(plan));
  getOperation.mockResolvedValue({ ...backup, state: 'succeeded', revision: 3 });
  await expect(applySupervisorTransition(file, { checkOnly: true })).resolves.toMatchObject({ checked: true, backupOperations: [backup] });
  expect(getOperation).toHaveBeenCalledWith({ id: backup.id });
  for (const changed of [{ ...backup, id: randomUUID() }, { ...backup, revision: 3 }, { ...backup, state: 'unknown' as const }]) {
    state.runtime.blockers.backupOperations = 1;
    control.runtimeRestartReview.mockResolvedValue(backupView(plan, [changed]));
    await expect(applySupervisorTransition(file, { checkOnly: true })).rejects.toThrow(/changed after review|unknown/);
  }
  expect(control.prepare).not.toHaveBeenCalled(); expect(control.retire).not.toHaveBeenCalled();
  expect(await fs.readFile(file)).toEqual(bytes);
});

it('passes the exact backup references to canonical handoff once and never replays an unacknowledged preparation', async () => {
  const { file, plan, control } = await backupFixture();
  control.prepare.mockImplementation(async () => {
    expect((await readSupervisorTransition(file)).phase).toBe('preparing');
    throw Error('handoff acknowledgement lost');
  });
  await expect(applySupervisorTransition(file)).rejects.toThrow('handoff acknowledgement lost');
  expect(control.prepare).toHaveBeenCalledWith({ candidateId: plan.id, backups: [backup] });
  await expect(applySupervisorTransition(file)).rejects.toThrow('preparation is unconfirmed');
  expect(control.prepare).toHaveBeenCalledOnce(); expect(control.retire).not.toHaveBeenCalled(); expect(control.abort).not.toHaveBeenCalled();
  expect((await readSupervisorTransition(file)).phase).toBe('preparing');
  expect(await fs.readFile(plan.unit.file, 'utf8')).toBe(plan.unit.before);
});

it('cannot let an older unreviewed plan cancel current backups', async () => {
  const { file, plan, control } = await backupFixture();
  await writePrivateRecord(file, { ...plan, backupOperations: undefined });
  await expect(applySupervisorTransition(file, { checkOnly: true })).rejects.toThrow('reviewed backup operations');
  expect(control.prepare).not.toHaveBeenCalled(); expect(control.retire).not.toHaveBeenCalled();
});

async function reviewedGuardianFixture() {
  const { file, plan, state, control } = await backupFixture();
  const home = plan.before.instanceHome;
  Object.assign(plan, { selectionRevision: 7 });
  fake.selection.revision = 7;
  const installation = await fake.opened();
  installation.releasePath = (hash: string) => path.join(home, 'runtime/releases', hash);
  state.entry = path.join(installation.releasePath(plan.backend.runtime), 'packages/0/dist/daemon/daemon-entry.js');
  const backend = { entry: state.entry, runtimeHash: plan.backend.runtime };
  installation.artifact.mockImplementation(async (id: string) => id === plan.backend.runtime ? backend : { runtimeHash: id });
  installation.beginActivation = vi.fn();
  const grant = { ownerId: plan.owner.id, controllerId: 'serving-controller', epoch: 5 };
  Object.assign(state, { backendHandoffReviewProtocol: 1 });
  Object.assign(state.runtime, { epoch: grant.epoch });
  Object.assign(fake.snapshot.status, { phase: 'active', inFlight: 0, pending: null, controller: grant });
  const record = { protocol: 1 as const, previousPid: plan.backend.pid, previousEntry: state.entry, environment: { OMNITRON_HOME: home },
    cwd: home, createdAt: plan.createdAt, daemonConfig: { ...DEFAULT_DAEMON_CONFIG },
    controller: grant, runtimeHash: plan.backend.runtime, registryDigest: 'a'.repeat(64),
    state: { protocol: 1 as const, executionInventory: plan.owner.inventory, watchConfig: { ...DEFAULT_ECOSYSTEM, apps: [] },
      projects: { projects: [], stacks: [], infrastructure: [], resumeBackoff: [], reconciling: false }, infrastructure: null } };
  const admission = { backend: { pid: plan.backend.pid, controller: grant }, backups: [backup], configuration: {
    sha256: backendConfigurationDigest(record, record.registryDigest), registryDigest: record.registryDigest } };
  const review = vi.fn(async () => ({ record, admission }));
  Object.assign(control, { handoffReview: review });
  const ticket = { id: randomUUID(), ownerId: plan.owner.id, from: { ...grant },
    to: { ownerId: plan.owner.id, controllerId: plan.id, epoch: grant.epoch + 1 } };
  const checkpoint = path.join(plan.before.directory, 'handoff-' + ticket.id + '.json');
  const frozen = { previousPid: record.previousPid, previousEntry: record.previousEntry, protocol: record.protocol,
    daemonConfig: record.daemonConfig, environment: record.environment, cwd: home, createdAt: record.createdAt,
    configuration: { ...admission.configuration }, state: { ...record.state, ticket } };
  fake.readBoot.mockImplementation(async () => structuredClone(frozen));
  control.prepare.mockResolvedValue({ file: checkpoint, ticketId: ticket.id });
  control.retire.mockRejectedValue(Error('Stop before native commands'));
  await writePrivateRecord(file, plan);
  return { file, plan, state, control, home, grant, record, admission, review, backend, installation, ticket, checkpoint, frozen };
}

it('attests only the backend that will boot, even with two different guardian artifacts', async () => {
  const { file, plan, review, record, backend, control, installation, frozen, ticket, checkpoint } = await reviewedGuardianFixture();
  plan.before.backend.artifact = 'e'.repeat(64);
  await writePrivateRecord(file, plan);
  const original = await fs.readFile(file);
  await expect(applySupervisorTransition(file, { checkOnly: true })).resolves.toMatchObject({ checked: true });
  expect(review).toHaveBeenCalledOnce();
  expect(fake.accepting).toHaveBeenCalledExactlyOnceWith(backend, record);
  expect(control.prepare).not.toHaveBeenCalled();
  expect(await fs.readFile(file)).toEqual(original);
  fake.accepting.mockClear();
  await expect(applySupervisorTransition(file)).rejects.toThrow('Stop before native commands');
  expect(review).toHaveBeenCalledTimes(2);
  expect(fake.accepting.mock.calls).toEqual([[backend, record], [backend, frozen]]);
  expect(fake.accepting.mock.invocationCallOrder[1]).toBeLessThan(installation.beginActivation.mock.invocationCallOrder[0]);
  expect(installation.beginActivation).toHaveBeenCalledExactlyOnceWith(plan.backend.runtime, plan.backend.runtime, checkpoint);
  expect(control.retire).toHaveBeenCalledExactlyOnceWith({ ticketId: ticket.id });
  expect(control.abort).not.toHaveBeenCalled();
  expect(fake.native).not.toHaveBeenCalled();
});

it.each([true, false])('rejects live backend adoption before a guardian drain (checkOnly=%s)', async checkOnly => {
  const { file, control, installation } = await reviewedGuardianFixture();
  const original = await fs.readFile(file);
  fake.accepting.mockRejectedValueOnce(Error('Native generation changed'));
  await expect(applySupervisorTransition(file, { checkOnly })).rejects.toThrow('Native generation changed');
  expect(await fs.readFile(file)).toEqual(original);
  expect(control.prepare).not.toHaveBeenCalled(); expect(control.abort).not.toHaveBeenCalled();
  expect(installation.beginActivation).not.toHaveBeenCalled(); expect(control.retire).not.toHaveBeenCalled();
});

it.each(['entry', 'controller', 'digest', 'configuration', 'activation', 'checkpoint', 'selection', 'adoption', 'abort'])
  ('fences a guardian before retirement on frozen %s drift', async fault => {
    const { file, control, installation, ticket, frozen } = await reviewedGuardianFixture();
    if (fault === 'entry') frozen.previousEntry = '/other/daemon-entry.js';
    if (fault === 'controller') ticket.from.controllerId = 'foreign';
    if (fault === 'digest') frozen.configuration.sha256 = '0'.repeat(64);
    if (fault === 'configuration') frozen.cwd += '/changed';
    if (fault === 'abort') control.abort.mockRejectedValueOnce(Error('Abort acknowledgement lost'));
    fake.accepting.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      if (fault === 'selection') fake.selection = { ...fake.selection, revision: 9 };
      if (fault === 'activation') fake.activation = { checkpoint: '/foreign' };
      if (fault === 'checkpoint') frozen.cwd += '/changed';
      if (fault === 'adoption' || fault === 'abort') throw Error('Native resources changed after drain');
    });
    const failed = fault === 'abort' || fault === 'activation';
    await expect(applySupervisorTransition(file)).rejects.toThrow(failed ? /reconcile/ : /Frozen backend|after drain|during adoption/);
    if (fault === 'activation') expect(control.abort).not.toHaveBeenCalled();
    else expect(control.abort).toHaveBeenCalledExactlyOnceWith({ ticketId: ticket.id });
    expect(installation.beginActivation).not.toHaveBeenCalled(); expect(control.retire).not.toHaveBeenCalled();
    expect(fake.native).not.toHaveBeenCalled();
    const saved = await readSupervisorTransition(file);
    expect(saved.phase).toBe(failed ? 'preparing' : 'prepared');
    expect(Boolean(saved.checkpoint)).toBe(failed);
    expect(Boolean(saved.prepareBinding)).toBe(failed);
  });

it('resumes only the exact frozen ticket after a lost prepare reply', async () => {
  const { file, state, control, review, ticket, frozen, backend } = await reviewedGuardianFixture();
  control.prepare.mockRejectedValueOnce(Error('Lost reply'));
  await expect(applySupervisorTransition(file)).rejects.toThrow('Lost reply');
  state.ticketId = ticket.id;
  await expect(applySupervisorTransition(file)).rejects.toThrow('Stop before native commands');
  expect(review).toHaveBeenCalledOnce(); expect(control.prepare).toHaveBeenCalledOnce();
  expect(fake.accepting).toHaveBeenLastCalledWith(backend, frozen);
  expect(control.retire).toHaveBeenCalledExactlyOnceWith({ ticketId: ticket.id });
  expect(control.abort).not.toHaveBeenCalled(); expect(fake.native).not.toHaveBeenCalled();
});

it('checks the persisted grant after a lost prepare reply without replaying or aborting the ticket', async () => {
  const { file, state, control, installation, ticket, frozen } = await reviewedGuardianFixture();
  control.prepare.mockRejectedValueOnce(Error('Lost reply'));
  await expect(applySupervisorTransition(file)).rejects.toThrow('Lost reply');
  state.ticketId = ticket.id;
  frozen.configuration.registryDigest = '3'.repeat(64);
  frozen.configuration.sha256 = backendConfigurationDigest(frozen, frozen.configuration.registryDigest);
  await expect(applySupervisorTransition(file)).rejects.toThrow('Frozen backend checkpoint');
  expect(control.prepare).toHaveBeenCalledOnce(); expect(control.abort).not.toHaveBeenCalled();
  expect(installation.beginActivation).not.toHaveBeenCalled(); expect(control.retire).not.toHaveBeenCalled();
});

it('resumes only a proven legacy refusal and pins the serving backend when installing a different guardian', async () => {
  const { file, plan, control, home, grant, admission, review } = await reviewedGuardianFixture();
  plan.phase = 'preparing';
  const cold = { protocol: 1, instance: home, configuration: {}, target: { artifact: plan.before.backend.artifact },
    before: { guardian: plan.after.backend.artifact, backend: plan.backend.runtime, owner: plan.before.owner.artifact, ownerId: 'retired-owner' } } as RuntimeUpdatePlan;
  const parent = { protocol: 1, updatedAt: new Date().toISOString(), plan: cold, digest: runtimeUpdatePlanDigest(cold), phase: 'recovery-required',
    restoreAttempted: true, restoreGuardian: { file, intentSha256: supervisorTransitionIntentDigest(plan as SupervisorTransition) } };
  const parentFile = path.join(home, 'runtime/local-updates/current.json');
  await writePrivateRecord(file, plan);
  await writePrivateRecord(parentFile, { ...parent, recoveryError: 'handoff acknowledgement lost' });
  await expect(applySupervisorTransition(file)).rejects.toThrow('preparation is unconfirmed');
  await writePrivateRecord(parentFile, { ...parent, recoveryError: missingJournalDestination });
  await expect(applySupervisorTransition(file)).rejects.toThrow('preparation is unconfirmed');
  vi.mocked(sourceControllerJournalCheck).mockImplementation((_home, runtime) => async () => {
    if (!runtime) throw Error(missingJournalDestination);
    expect(runtime).toBe(plan.backend.runtime);
  });
  fake.snapshot.status.pending = { id: randomUUID() };
  await expect(applySupervisorTransition(file)).rejects.toThrow('preparation is unconfirmed');
  fake.snapshot.status.pending = { id: randomUUID(), ownerId: plan.owner.id,
    from: { ...grant, controllerId: 'earlier-controller', epoch: grant.epoch - 1 }, to: grant };
  expect(review).not.toHaveBeenCalled();
  await expect(applySupervisorTransition(file, { checkOnly: true })).resolves.toMatchObject({ checked: true });
  expect(control.prepare).not.toHaveBeenCalled();
  control.prepare.mockRejectedValue(Error('response lost after dispatch'));
  await expect(applySupervisorTransition(file)).rejects.toThrow('response lost after dispatch');
  expect(control.prepare).toHaveBeenCalledWith({ candidateId: plan.id, admission: { ...admission, targetRuntimeHash: plan.backend.runtime } });
  expect((await readSupervisorTransition(file)).prepareAdmission).toBe('verified-destination');
  await expect(applySupervisorTransition(file)).rejects.toThrow('preparation is unconfirmed');
  expect(control.prepare).toHaveBeenCalledOnce();
});

it('a resumed preparation inspects its existing ticket and never cancels a foreign checkpoint', async () => {
  const { file, plan, state, control } = await backupFixture();
  plan.phase = 'preparing'; await writePrivateRecord(file, plan);
  state.ticketId = randomUUID();
  fake.readBoot.mockResolvedValue({ previousPid: plan.backend.pid, state: { executionInventory: plan.owner.inventory,
    ticket: { id: state.ticketId, ownerId: plan.owner.id, from: { ownerId: plan.owner.id },
      to: { controllerId: randomUUID(), ownerId: plan.owner.id } } } });
  await expect(applySupervisorTransition(file)).rejects.toThrow('checkpoint does not match');
  expect(control.prepare).not.toHaveBeenCalled(); expect(control.abort).not.toHaveBeenCalled(); expect(control.retire).not.toHaveBeenCalled();
  expect((await readSupervisorTransition(file)).phase).toBe('preparing');
});

it('refuses an edited native unit before preparing or retiring a backend', async () => {
  const { file, plan } = await fixture();
  await fs.writeFile(plan.unit.file, 'unrelated unit');
  await expect(applySupervisorTransition(file)).rejects.toThrow('unit changed');
  expect(fake.control).not.toHaveBeenCalled(); expect(fake.job).not.toHaveBeenCalled();
});
it('revalidates configuration and unit contents before resuming an interrupted bootstrap', async () => {
  const { file, plan } = await fixture('started');
  await fs.writeFile(plan.unit.file, 'edited while coordinator was offline');
  await expect(applySupervisorTransition(file)).rejects.toThrow('changed before resume');
  expect(fake.job).not.toHaveBeenCalled();
  await fs.writeFile(plan.unit.file, plan.unit.after); fake.config = plan.before;
  await expect(applySupervisorTransition(file)).rejects.toThrow('changed before resume');
  expect(fake.job).not.toHaveBeenCalled();
});
it('refuses a changed application inventory without changing OS jobs or backend admission', async () => {
  const { file } = await fixture('started'); fake.snapshot.inventoryDigest = 'e'.repeat(64);
  await expect(applySupervisorTransition(file)).rejects.toThrow('application inventory changed');
  expect(fake.control).not.toHaveBeenCalled(); expect(fake.job).not.toHaveBeenCalled();
});
it('cannot use a plan to change owner configuration or another instance', async () => {
  const { file, plan } = await fixture();
  plan.after.owner = { ...plan.after.owner, artifact: 'f'.repeat(64) };
  await writePrivateRecord(file, plan);
  await expect(applySupervisorTransition(file)).rejects.toThrow('Invalid supervisor transition');
  expect(fake.opened).not.toHaveBeenCalled();
});
it('rejects a startup selection changed after preparation', async () => {
  const { file } = await fixture(); fake.selection = { current: 'f'.repeat(64) };
  await expect(applySupervisorTransition(file)).rejects.toThrow('selection changed');
  expect(fake.control).not.toHaveBeenCalled(); expect(fake.job).not.toHaveBeenCalled();
});

it('preserves site-specific working directory, restart and account directives when preparing a reversible system guardian', async () => {
  const { plan } = await fixture();
  const before = { ...plan.before, scope: 'system' } as ManagedRuntime;
  const after = { ...before, backend: plan.after.backend };
  const root = path.join(before.instanceHome, 'runtime/releases', before.backend.artifact);
  const exec = 'ExecStart=' + root + '/node ' + root + '/packages/0/dist/daemon/managed-entry.js backend';
  const unit = '[Service]\nUser=root\n' + exec + '\nRestart=on-failure\nWorkingDirectory=/opt/immutable/old-version\n';
  const changed = replaceGuardianExec(unit, before, after);
  expect(changed).toBe(unit.replaceAll(before.backend.artifact, after.backend.artifact));
  expect(replaceGuardianExec(changed, after, before)).toBe(unit);
  for (const invalid of [unit.replace(' backend\n', ' owner\n'), unit.replace(exec, ''), unit + exec + '\n']) {
    expect(() => replaceGuardianExec(invalid, before, after)).toThrow('ExecStart');
  }
});
it('checks all four kernel UID and GID values of the root-owned system guardian', () => {
  const status = 'Name:\tnode\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\n';
  expect(() => checkRootGuardianCredentials(status)).not.toThrow();
  for (const field of ['Uid:', 'Gid:']) {
    for (const ids of ['', '0 0 0', '1 0 0 0', '0 1 0 0', '0 0 1 0', '0 0 0 1']) {
      expect(() => checkRootGuardianCredentials(status.replace(field + '\t0\t0\t0\t0', field + '\t' + ids))).toThrow('UID/GID');
    }
  }
});

it('refuses system guardian preparation as the service account before installing or contacting systemd', async () => {
  const { plan, control } = await backupFixture();
  fake.config = { ...plan.before, scope: 'system' };
  const uid = vi.spyOn(process, 'getuid').mockReturnValue(1001);
  try {
    await expect(prepareSupervisorTransition('/unused')).rejects.toThrow('separate privileged systemd coordinator');
    expect(fake.opened).not.toHaveBeenCalled();
    expect(fake.native).not.toHaveBeenCalled();
    expect(control.prepare).not.toHaveBeenCalled();
  } finally { uid.mockRestore(); }
});

it('blocks stoppage when a system guardian cascades, has external hooks, uses drop-ins or has drifted', () => {
  const unit = 'omnitron-fixture.service';
  const facts = { ...Object.fromEntries(guardianUnitProperties.map(key => [key, ''])),
    FragmentPath: '/etc/systemd/system/' + unit, LoadState: 'loaded', NeedDaemonReload: 'no', User: 'root', Group: 'root', KillMode: 'control-group' };
  expect(() => checkSystemGuardian(unit, facts, true)).not.toThrow();
  for (const [key, value] of Object.entries({ RequiredBy: 'owner.service', PropagatesStopTo: 'owner.service', ConsistsOf: 'db.service',
    ExecStop: 'custom hook', DropInPaths: '/etc/systemd/system/override.conf', OnFailure: 'reboot.service',
    NeedDaemonReload: 'yes', FragmentPath: '/other/unit', User: 'someone' })) {
    expect(() => checkSystemGuardian(unit, { ...facts, [key]: value }, true)).toThrow();
  }
  expect(() => replaceGuardianExec('[Service]\nExecStop=/bin/kill\n', {} as ManagedRuntime, {} as ManagedRuntime)).toThrow('hooks');
  const { ConsistsOf: _unknown, ...incomplete } = facts as Record<string, string>;
  expect(() => checkSystemGuardian(unit, incomplete, true)).toThrow('ConsistsOf');
});


it('checks prepare, admission and rollback without taking the installation lease or writing the journal', async () => {
  const { file, plan } = await fixture();
  plan.backend.runtime = 'e'.repeat(64); fake.selection.current = plan.backend.runtime;
  Object.assign(plan, { linuxStop: { group: '/system.slice/daemon.service', directoryId: 'f'.repeat(64),
    guardianProcess: '5'.repeat(64), backendProcess: '6'.repeat(64) } });
  await writePrivateRecord(file, plan);
  const source = await fs.readFile(file);
  fake.job.mockResolvedValue(plan.guardianPid);
  const state = { pid: plan.backend.pid, instanceHome: plan.before.instanceHome, daemonSocket: plan.backend.socket,
    backupHandoffProtocol: 1, runtimeRestartAdmissionProtocol: 1, runtime: {
    phase: 'active', owner: plan.owner, connection: { status: 'connected' }, blockers: { terminalSessions: 0, fileTransfers: 0, pipelineRuns: 0, releaseBuilds: 0, backupOperations: 0 } },
    retired: false, ticketId: null as string | null };
  const control = { status: vi.fn(async () => state), runtimeRestartReview: vi.fn(async () => backupView(plan)), prepare: vi.fn(), retire: vi.fn() };
  fake.control.mockResolvedValue({ service: control, close: vi.fn() });
  await expect(applySupervisorTransition(file, { checkOnly: true })).resolves.toMatchObject({ id: plan.id, phase: 'prepared', checked: true });
  const installation = await fake.opened.mock.results[0]!.value;
  expect(fake.opened).toHaveBeenCalledWith(plan.before.instanceHome, { readOnly: true });
  expect(installation.artifact.mock.calls.map((args: string[]) => args[0]).sort()).toEqual([
    plan.before.backend.artifact, plan.after.backend.artifact, plan.backend.runtime].sort());
  expect(installation.exclusive).not.toHaveBeenCalled(); expect(control.prepare).not.toHaveBeenCalled(); expect(control.retire).not.toHaveBeenCalled();
  expect(await fs.readFile(file)).toEqual(source);
  state.runtime.blockers.terminalSessions = 1;
  await expect(applySupervisorTransition(file, { checkOnly: true })).rejects.toThrow('terminalSessions=1');
  state.runtime.blockers.terminalSessions = 0; state.ticketId = 'foreign';
  await expect(applySupervisorTransition(file, { checkOnly: true })).rejects.toThrow(/transfer/);
  expect(await fs.readFile(file)).toEqual(source);
});
it('requires reconciliation of an interrupted check and reports completion without revalidating a forward plan', async () => {
  const interrupted = await fixture('preparing');
  await expect(applySupervisorTransition(interrupted.file, { checkOnly: true })).rejects.toThrow(/reconcile/);
  const completed = await fixture('complete');
  await expect(applySupervisorTransition(completed.file, { checkOnly: true })).resolves.toMatchObject({ phase: 'complete', checked: false });
  expect(fake.opened).not.toHaveBeenCalled();
});

it('checks the Linux stop fence again after retirement before issuing a native stop, including resume', async () => {
  const { plan, file } = await fixture('retired');
  Object.assign(plan, { linuxStop: { group: '/system.slice/omnitron.service', directoryId: 'd'.repeat(64),
    guardianProcess: 'e'.repeat(64), backendProcess: 'f'.repeat(64) } });
  await writePrivateRecord(file, plan);
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const { PidManager } = await import('../../src/daemon/pid-manager.js');
  const alive = vi.spyOn(PidManager, 'isProcessAlive').mockImplementation(pid => pid === plan.guardianPid);
  try {
    Object.defineProperty(process, 'platform', { ...original, value: 'linux' });
    fake.job.mockResolvedValue(plan.guardianPid); fake.stopFence.mockRejectedValue(Error('Foreign process in the guardian cgroup'));
    await expect(applySupervisorTransition(file)).rejects.toThrow('Foreign process');
    expect(fake.stopFence).toHaveBeenCalledWith(plan.before, plan.guardianPid, plan.backend.pid, expect.objectContaining({ group: expect.any(String) }), true);
    expect(JSON.parse(await fs.readFile(file, 'utf8')).phase).toBe('retired');
    expect(fake.control).not.toHaveBeenCalled();
  } finally { Object.defineProperty(process, 'platform', original); alive.mockRestore(); }
});
it('rejects a selection revision that changed away and back to the same artifact', async () => {
  const { file, plan } = await fixture();
  Object.assign(plan, { selectionRevision: 4 }); await writePrivateRecord(file, plan);
  fake.selection.revision = 6;
  await expect(applySupervisorTransition(file, { checkOnly: true })).rejects.toThrow('selection changed');
  expect(fake.control).not.toHaveBeenCalled();
});

it.each([false, true])('rechecks the kill scope after drain and fences retirement when abort fails=%s', async abortFails => {
  const { file, plan } = await fixture();
  Object.assign(plan, { linuxStop: { group: '/system.slice/omnitron.service', directoryId: 'd'.repeat(64),
    guardianProcess: 'e'.repeat(64), backendProcess: 'f'.repeat(64) } });
  await writePrivateRecord(file, plan);
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const ticketId = randomUUID(), operations = {
    status: async () => ({ pid: plan.backend.pid, instanceHome: plan.before.instanceHome, daemonSocket: plan.backend.socket,
      backupHandoffProtocol: 1, runtimeRestartAdmissionProtocol: 1, runtime: { phase: 'active', owner: plan.owner,
      blockers: { terminalSessions: 0, fileTransfers: 0, pipelineRuns: 0, releaseBuilds: 0, backupOperations: 0 }, connection: { status: 'connected' } } }),
    runtimeRestartReview: vi.fn(async () => backupView(plan)),
    prepare: vi.fn(async () => ({ file: path.join(plan.before.directory, 'handoff-' + ticketId + '.json'), ticketId })),
    abort: vi.fn(async () => { if (abortFails) throw Error('Retirement is uncertain'); }), retire: vi.fn(),
  };
  try {
    Object.defineProperty(process, 'platform', { ...original, value: 'linux' });
    fake.job.mockResolvedValue(plan.guardianPid); fake.stopFence.mockResolvedValueOnce({}).mockRejectedValueOnce(Error('Process changed while draining'));
    fake.control.mockResolvedValue({ service: operations, close: vi.fn() });
    fake.readBoot.mockResolvedValue({ previousPid: plan.backend.pid, state: { executionInventory: plan.owner.inventory, ticket: { id: ticketId, ownerId: plan.owner.id, from: { ownerId: plan.owner.id }, to: { controllerId: plan.id, ownerId: plan.owner.id } } } });
    await expect(applySupervisorTransition(file)).rejects.toThrow(abortFails ? /reconcile/ : /while draining/);
    expect(operations.prepare).toHaveBeenCalledOnce(); expect(operations.retire).not.toHaveBeenCalled();
    expect(operations.abort).toHaveBeenCalledWith({ ticketId });
    const journal = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(journal.phase).toBe(abortFails ? 'preparing' : 'prepared');
    expect(Boolean(journal.checkpoint)).toBe(abortFails);
  } finally { Object.defineProperty(process, 'platform', original); }
});

it('resumes a legacy retired journal without a historical stop fence only when no native stop is required', async () => {
  const { file, plan } = await fixture('retired');
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const { PidManager } = await import('../../src/daemon/pid-manager.js');
  const alive = vi.spyOn(PidManager, 'isProcessAlive').mockReturnValue(false);
  try {
    Object.defineProperty(process, 'platform', { ...original, value: 'linux' });
    // A new native job appeared after both former PIDs exited. Updating
    // the unit would affect an unreviewed process, so retain the checkpoint.
    fake.stopped.mockRejectedValue(Error('The previous guardian unit is not verifiably stopped'));
    await expect(applySupervisorTransition(file)).rejects.toThrow(/not verifiably stopped/);
    expect(fake.stopped).toHaveBeenCalledWith(plan.before, undefined);
    expect(fake.stopFence).not.toHaveBeenCalled(); expect(fake.control).not.toHaveBeenCalled();
    expect(JSON.parse(await fs.readFile(file, 'utf8')).phase).toBe('retired');
    expect(await fs.readFile(plan.unit.file, 'utf8')).toBe(plan.unit.before);
  } finally { Object.defineProperty(process, 'platform', original); alive.mockRestore(); }
});


it.each(['prepared', 'retired', 'started'])('names stale worker pools before any dispatch and gives phase-correct advice for %s', async phase => {
  const { file, plan } = await fixture(phase);
  const before = { status: fake.snapshot.status, inventoryDigest: plan.owner.inventory,
    apps: [{ info: { name: 'files', pid: 3000, restarts: 0 }, startedAt: 1,
      children: [], pools: [{ name: 'transform', workerIds: ['old-worker'] }] }],
    workers: [{ info: { id: 'old-worker', startTime: 2 }, pid: 3001 }] };
  Object.assign(plan.owner, { identity: projectExecutionIdentity(before) });
  await writePrivateRecord(file, plan);
  const original = await fs.readFile(file, 'utf8');
  fake.snapshot = structuredClone(before);
  fake.snapshot.inventoryDigest = 'e'.repeat(64);
  fake.snapshot.apps[0].pools[0].workerIds = ['new-worker'];
  fake.snapshot.workers = [{ info: { id: 'new-worker', startTime: 3 }, pid: 3002 }];
  const error = await applySupervisorTransition(file).catch(cause => cause as Error);
  expect(error).toBeInstanceOf(Error);
  if (!(error instanceof Error)) throw new Error('Expected supervisor transition refusal');
  expect(error.message).toContain('worker pools: "files/transform"');
  expect(error.message).toContain(phase === 'prepared' ? 'prepare a new guardian transition plan' : 'Reconcile this transition checkpoint');
  if (phase !== 'prepared') expect(error.message).not.toContain('prepare a new guardian transition plan');
  expect(fake.control).not.toHaveBeenCalled(); expect(fake.job).not.toHaveBeenCalled();
  expect(await fs.readFile(file, 'utf8')).toBe(original);
});

async function reviewedFixture() {
  const source = await fixture();
  const plan = source.plan as unknown as SupervisorTransition;
  plan.selectionRevision = 8;
  plan.checkpoint = path.join(plan.before.directory, `handoff-${randomUUID()}.json`);
  fake.selection = { protocol: 1, revision: 8, current: plan.backend.runtime, previous: null,
    bootstrap: plan.after.backend.artifact, selectedAt: plan.createdAt };
  fake.activation = { candidate: 'e'.repeat(64), previous: plan.backend.runtime,
    checkpoint: plan.checkpoint, startedAt: plan.createdAt };
  plan.recovery = { protocol: 1, instanceHome: plan.before.instanceHome, activation: fake.activation,
    selection: fake.selection, owner: { id: plan.owner.id, pid: plan.owner.pid, startedAt: plan.createdAt },
    inventoryDigest: plan.owner.inventory, originalCheckpointSha256: 'f'.repeat(64),
    certifiedRecoveryRecordSha256: '4'.repeat(64), registryDigest: '5'.repeat(64),
    controller: { ownerId: plan.owner.id, controllerId: 'candidate', epoch: 2 }, pending: null,
    ownerLifetime: 'boot:owner-start', ownerArtifact: plan.before.owner.artifact,
    managedOwnerSha256: '6'.repeat(64), retiredBackendLifetime: 'boot:backend-start',
    identity: { protocol: 1, owner: { id: plan.owner.id, pid: plan.owner.pid }, appCount: 0, workerCount: 0,
      workersDigest: '7'.repeat(64), groups: [] }, historicalExecutionDelta: 'unknown' };
  plan.linuxStop = { group: '/system.slice/fixture.service', directoryId: '1'.repeat(64),
    guardianProcess: '2'.repeat(64), backendProcess: '3'.repeat(64) };
  fake.job.mockResolvedValue(plan.guardianPid);
  const state = { pid: plan.backend.pid, instanceHome: plan.before.instanceHome,
    retired: true, ticketId: 'original-ticket', runtime: { owner: plan.owner } };
  const control = { status: vi.fn(async () => state), prepare: vi.fn(), retire: vi.fn() };
  fake.control.mockResolvedValue({ service: control, close: vi.fn() });
  fake.readBoot.mockResolvedValue({ previousPid: plan.backend.pid, state: { ticket: { id: state.ticketId } } });
  await writePrivateRecord(source.file, plan);
  return { file: source.file, plan, state, control };
}

it('checks explicit retired recovery without rewriting the failed checkpoint, taking a lease or admitting work', async () => {
  const { file, plan, control } = await reviewedFixture();
  const before = await fs.readFile(file);
  await expect(applySupervisorTransition(file, { checkOnly: true })).resolves.toMatchObject({
    checked: true, reviewedRecovery: { historicalExecutionDelta: 'unknown', acceptedInventory: plan.owner.inventory },
  });
  expect(fake.recoveryCheck).toHaveBeenCalledWith(plan.recovery);
  expect(fake.hold).not.toHaveBeenCalled();
  expect((await fake.opened.mock.results[0]!.value).exclusive).not.toHaveBeenCalled();
  expect(control.prepare).not.toHaveBeenCalled(); expect(control.retire).not.toHaveBeenCalled();
  expect(await fs.readFile(file)).toEqual(before);
});

async function withPlatform(platform: 'linux' | 'darwin', run: () => Promise<void>) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    Object.defineProperty(process, 'platform', { ...original, value: platform });
    await run();
  } finally { Object.defineProperty(process, 'platform', original); }
}

async function preparedSourceFixture() {
  const { file, plan } = await reviewedFixture();
  delete plan.linuxStop;
  const fence = plan.recovery!;
  const from = { ownerId: plan.owner.id, controllerId: 'previous', epoch: 1 };
  fence.preparedSource = true;
  fence.preparedGenerationsSha256 = 'a'.repeat(64);
  fence.pending = { id: randomUUID(), ownerId: plan.owner.id, from, to: fence.controller };
  fence.controller = from;
  fence.retiredBackendLifetime = null;
  plan.backend.control = path.join(plan.before.directory, 'c-previous.sock');
  const runtime = path.join(plan.before.instanceHome, 'runtime');
  const releasePath = (hash: string) => path.join(runtime, 'releases', hash);
  const previousEntry = path.join(releasePath(plan.backend.runtime), 'packages/0/dist/daemon/daemon-entry.js');
  const original = releasePath(plan.before.backend.artifact);
  plan.unit.before = renderLaunchdPlist({ scope: 'user', label: plan.before.backend.label,
    execPath: path.join(original, 'node'), entryPath: path.join(original, 'packages/0/dist/daemon/managed-entry.js'),
    workdir: path.join(original, 'packages/0'), path: '/usr/bin:/bin', nodeArgs: [], args: ['backend'],
    environment: { OMNITRON_HOME: plan.before.instanceHome }, stderrLog: path.join(plan.before.directory, 'supervisor.log') });
  await fs.writeFile(plan.unit.file, plan.unit.before);
  const target = { runtimeHash: plan.after.backend.artifact, execPath: path.join(releasePath(plan.after.backend.artifact), 'node'),
    directory: path.join(releasePath(plan.after.backend.artifact), 'packages/0/dist'), preparedSourceRecoveryProtocol: 1 };
  await fs.mkdir(path.join(target.directory, 'daemon'), { recursive: true });
  for (const entry of ['managed-entry.js', 'backend-supervisor-entry.js']) await fs.writeFile(path.join(target.directory, 'daemon', entry), '');
  const installation = await fake.opened();
  Object.assign(installation, { directory: runtime, releasePath, install: vi.fn(async () => target),
    artifact: vi.fn(async (runtimeHash: string) => runtimeHash === target.runtimeHash ? target : { runtimeHash, entry: previousEntry }) });
  fake.snapshot.status = { owner: fence.owner, controller: from, pending: fence.pending, phase: 'prepared', inFlight: 0 };
  fake.lifetime.mockReturnValue({ state: 'dead' });
  fake.readBoot.mockResolvedValue({ environment: plan.before.environment, previousPid: plan.backend.pid, previousEntry,
    state: { ticket: fence.pending }, daemonConfig: { socketPath: plan.backend.socket } });
  fake.prepareReview.mockResolvedValue(fence);
  fake.native.mockResolvedValue({ stdout: `path = ${plan.unit.file}\n` });
  fake.launchctl.mockImplementation((command, args) => {
    expect(command).toBe('/bin/launchctl');
    expect(args).toEqual(['print', `gui/${process.getuid!()}/${plan.before.backend.label}`]);
    throw Object.assign(Error('Missing job'), { status: 113,
      stderr: `Could not find service "${plan.before.backend.label}" in domain gui/${process.getuid!()}` });
  });
  await writePrivateRecord(file, plan);
  const prepare = () => prepareSupervisorTransition(target.directory, undefined, { recoveryCheckpoint: plan.checkpoint! });
  return { file, plan, target, installation, prepare };
}

it('reviews a proven dead prepared source on macOS without opening its control socket or taking a hold', () =>
  withPlatform('darwin', async () => {
    const { prepare, plan, installation } = await preparedSourceFixture();
    const result = await prepare();
    const saved = await readSupervisorTransition(result.file);
    expect(saved.recovery).toEqual(plan.recovery);
    expect(saved.backend).toEqual(plan.backend);
    expect(saved.owner).toMatchObject(plan.owner);
    expect(saved.unit.after).toContain('managed-entry.js');
    expect(saved.after.owner).toEqual(saved.before.owner);
    const before = await fs.readFile(result.file);
    installation.exclusive.mockClear();
    await expect(applySupervisorTransition(result.file, { checkOnly: true })).resolves.toMatchObject({
      checked: true, reviewedRecovery: { preparedSource: true, acceptedInventory: plan.owner.inventory },
    });
    expect(await fs.readFile(result.file)).toEqual(before);
    expect(fake.prepareReview).toHaveBeenCalledWith(plan.checkpoint, plan.before.instanceHome);
    expect(fake.adoption).toHaveBeenCalledExactlyOnceWith(plan.recovery, expect.objectContaining({ runtimeHash: plan.backend.runtime }));
    expect(fake.recoveryCheck).toHaveBeenCalledWith(plan.recovery);
    expect(fake.isolation).toHaveBeenCalledWith(plan.before, plan.owner.pid, plan.guardianPid);
    expect(fake.control).not.toHaveBeenCalled(); expect(fake.ping).not.toHaveBeenCalled();
    expect(installation.exclusive).not.toHaveBeenCalled(); expect(fake.hold).not.toHaveBeenCalled();
    expect(fake.native.mock.calls.every(([, args]) => args[0] === 'print')).toBe(true);
  }));

it('refuses prepared source recovery on Linux both at preparation and admission', () =>
  withPlatform('linux', async () => {
    const { prepare, file } = await preparedSourceFixture();
    await expect(prepare()).rejects.toThrow('macOS user instance');
    await expect(applySupervisorTransition(file)).rejects.toThrow('macOS user instance');
    expect(fake.native).not.toHaveBeenCalled(); expect(fake.control).not.toHaveBeenCalled();
    expect(fake.hold).not.toHaveBeenCalled();
  }));

it('rejects an old management artifact before any hold, even on a previously saved prepared source plan', () =>
  withPlatform('darwin', async () => {
    const { prepare, target, file } = await preparedSourceFixture();
    Reflect.deleteProperty(target, 'preparedSourceRecoveryProtocol');
    await expect(prepare()).rejects.toThrow('prepared source recovery protocol');
    await expect(applySupervisorTransition(file, { checkOnly: true })).rejects.toThrow('prepared source recovery protocol');
    await expect(applySupervisorTransition(file)).rejects.toThrow('prepared source recovery protocol');
    expect(fake.native.mock.calls.every(([, args]) => args[0] === 'print')).toBe(true);
    expect(fake.control).not.toHaveBeenCalled(); expect(fake.hold).not.toHaveBeenCalled();
  }));

it.each(['alive', 'unknown'])('rejects a prepared source whose PID is now %s before holding the installation', state =>
  withPlatform('darwin', async () => {
    const { prepare } = await preparedSourceFixture();
    const { file } = await prepare();
    fake.native.mockClear();
    fake.lifetime.mockReturnValue({ state });
    await expect(applySupervisorTransition(file)).rejects.toThrow('dead backend');
    expect(fake.native).not.toHaveBeenCalled(); expect(fake.control).not.toHaveBeenCalled();
    expect(fake.hold).not.toHaveBeenCalled();
  }));

it('refuses an altered launchd target even when the reviewed guardian artifact is capable', () =>
  withPlatform('darwin', async () => {
    const { prepare, target } = await preparedSourceFixture();
    const { file } = await prepare();
    const plan = await readSupervisorTransition(file);
    plan.unit.after = plan.unit.after.replace(target.execPath, '/other/node');
    await writePrivateRecord(file, plan);
    await expect(applySupervisorTransition(file, { checkOnly: true })).rejects.toThrow('replacement launchd job');
    await expect(applySupervisorTransition(file)).rejects.toThrow('replacement launchd job');
    expect(fake.hold).not.toHaveBeenCalled(); expect(fake.control).not.toHaveBeenCalled();
    expect(fake.native.mock.calls.every(([, args]) => args[0] === 'print')).toBe(true);
  }));

it('blocks both inspection and application before holding or unloading launchd if the old backend refuses native adoption', () =>
  withPlatform('darwin', async () => {
    const { prepare, plan } = await preparedSourceFixture();
    const { file } = await prepare();
    const before = await fs.readFile(file);
    fake.adoption.mockRejectedValue(Error('Native resource identity changed'));
    await expect(applySupervisorTransition(file, { checkOnly: true })).rejects.toThrow('Native resource identity changed');
    await expect(applySupervisorTransition(file)).rejects.toThrow('Native resource identity changed');
    expect(fake.adoption).toHaveBeenCalledTimes(2);
    expect(fake.adoption).toHaveBeenCalledWith(plan.recovery, expect.objectContaining({ runtimeHash: plan.backend.runtime }));
    expect(await fs.readFile(file)).toEqual(before);
    expect(fake.hold).not.toHaveBeenCalled(); expect(fake.control).not.toHaveBeenCalled();
    expect(fake.native.mock.calls.every(([, args]) => args[0] === 'print')).toBe(true);
  }));

it.each(['unsupported', 'supported', 'lost bootout', 'lost bootstrap'] as const)('requires one verified guardian on macOS with %s', scenario =>
  withPlatform('darwin', async () => {
    const { prepare, plan } = await preparedSourceFixture();
    const result = await prepare();
    const configFile = path.join(plan.before.instanceHome, 'runtime/supervision.json');
    await writePrivateRecord(configFile, plan.before);
    fake.supervision.mockImplementation(async () => JSON.parse(await fs.readFile(configFile, 'utf8')));
    const supported = scenario !== 'unsupported';
    const { PidManager } = await import('../../src/daemon/pid-manager.js');
    let job = plan.guardianPid;
    const alive = vi.spyOn(PidManager, 'isProcessAlive').mockImplementation(pid => pid === job);
    fake.hold.mockImplementation((activation, _selection, hold) => {
      fake.activation = { ...activation, reviewedRecovery: { ...hold, phase: 'held' } };
    });
    fake.job.mockImplementation(async () => {
      if (!job) throw Error('No job loaded');
      return job;
    });
    const events: string[] = [];
    fake.native.mockImplementation(async (command, args) => {
      expect(command).toBe('/bin/launchctl');
      if (args[0] === 'print') return { stdout: `path = ${plan.unit.file}\n` };
      events.push(args[0]);
      if (args[0] === 'bootout') {
        expect(args[1]).toBe(`gui/${process.getuid!()}/${plan.before.backend.label}`);
        expect(fake.activation.reviewedRecovery).toMatchObject({ phase: 'held', planFile: result.file });
        job = 0;
        if (scenario === 'lost bootout') throw Error('Bootout response lost');
      } else if (args[0] === 'bootstrap') {
        expect(args[2]).toBe(plan.unit.file);
        expect(await fake.supervision()).toEqual(plan.after);
        if (scenario === 'lost bootstrap') throw Error('Bootstrap response lost');
        job = 4002;
      } else throw Error('Unexpected job operation');
      return { stdout: '' };
    });
    const recoverReviewed = vi.fn(async () => { fake.activation = null; });
    fake.control.mockImplementation(async (_socket, name) => {
      expect(name).toBe('OmnitronSupervisor');
      return { close: vi.fn(), service: { recoverReviewed, status: async () => ({
        pid: job, state: fake.activation ? 'blocked' : 'ready', backendPid: fake.activation ? null : 4001,
        reviewedRecovery: 1, ...(supported && { preparedSourceRecoveryProtocol: 1 }),
      }) } };
    });
    fake.backendStatus.mockResolvedValue({ pid: 4001 });
    try {
      if (scenario === 'lost bootout') {
        await expect(applySupervisorTransition(result.file)).rejects.toThrow('Bootout response lost');
        expect((await readSupervisorTransition(result.file)).phase).toBe('retired');
        expect(events).toEqual(['bootout']);
        expect(fake.activation.reviewedRecovery.phase).toBe('held');
        fake.recoveryCheck.mockClear();
      }
      if (scenario === 'lost bootstrap') {
        await expect(applySupervisorTransition(result.file)).rejects.toThrow('Bootstrap response lost');
        expect((await readSupervisorTransition(result.file)).phase).toBe('started');
        await expect(applySupervisorTransition(result.file)).rejects.toThrow('no repeat was issued');
        expect(events).toEqual(['bootout', 'bootstrap']);
        expect(fake.activation.reviewedRecovery.phase).toBe('held');
        expect(recoverReviewed).not.toHaveBeenCalled();
        return;
      }
      const action = applySupervisorTransition(result.file);
      if (supported) {
        await expect(action).resolves.toMatchObject({ phase: 'complete', backendRuntime: plan.backend.runtime,
          result: { ownerPid: plan.owner.pid, guardianPid: 4002, backendPid: 4001 } });
        expect(recoverReviewed).toHaveBeenCalledExactlyOnceWith({ plan: result.file, sha256: result.plan.reviewedRecovery!.intentSha256 });
        if (scenario === 'lost bootout') {
          expect(fake.adoption).toHaveBeenCalledWith(plan.recovery, expect.objectContaining({ runtimeHash: plan.backend.runtime }),
            { pid: plan.guardianPid, file: plan.unit.file, body: plan.unit.before });
          expect(fake.recoveryCheck).toHaveBeenCalledExactlyOnceWith(plan.recovery, {
            afterGuardianStop: true, unloaded: { pid: plan.guardianPid, file: plan.unit.file, body: expect.stringContaining('managed-entry.js') },
          });
        }
      } else {
        await expect(action).rejects.toThrow('prepared source recovery protocol');
        expect(recoverReviewed).not.toHaveBeenCalled();
        expect(fake.activation.reviewedRecovery.phase).toBe('held');
      }
      expect(events).toEqual(['bootout', 'bootstrap']);
      expect(fake.hold).toHaveBeenCalledOnce();
    } finally { alive.mockRestore(); }
  }));

it.each(['live PID', 'unknown PID', 'registered job', 'wrong label', 'timeout', 'hold', 'unit', 'configuration', 'native drift'])
('does not repeat a guardian action when bootout lacks proof due to %s', reason =>
  withPlatform('darwin', async () => {
    const { prepare } = await preparedSourceFixture();
    const { file } = await prepare();
    const plan = await readSupervisorTransition(file);
    plan.phase = 'retired';
    await writePrivateRecord(file, plan);
    fake.activation = { ...plan.recovery!.activation, reviewedRecovery: {
      planId: plan.id, planFile: file, planSha256: supervisorTransitionIntentDigest(plan), phase: 'held',
    } };
    fake.native.mockClear();
    fake.recoveryCheck.mockClear();
    if (reason === 'live PID' || reason === 'unknown PID') fake.lifetime.mockImplementation(pid =>
      ({ state: pid === plan.guardianPid ? (reason === 'live PID' ? 'alive' : 'unknown') : 'dead' }));
    if (reason === 'registered job') fake.launchctl.mockReturnValue('state = waiting');
    if (reason === 'timeout' || reason === 'wrong label') fake.launchctl.mockImplementation(() => {
      throw Object.assign(Error('Cannot observe job'), { status: reason === 'timeout' ? null : 113,
        stderr: 'Could not find service "other" in domain gui/123' });
    });
    if (reason === 'hold') fake.activation.reviewedRecovery.planSha256 = '0'.repeat(64);
    if (reason === 'unit') await fs.appendFile(plan.unit.file, 'changed');
    if (reason === 'configuration') fake.config = plan.after;
    if (reason === 'native drift') fake.adoption.mockRejectedValueOnce(Error('Resource identity changed'));
    const before = await fs.readFile(file);
    await expect(applySupervisorTransition(file)).rejects.toThrow();
    expect(await fs.readFile(file)).toEqual(before);
    expect(fake.activation.reviewedRecovery.phase).toBe('held');
    expect(fake.hold).not.toHaveBeenCalled();
    expect(fake.control).not.toHaveBeenCalled();
    expect(fake.native).not.toHaveBeenCalled();
    expect(fake.recoveryCheck).not.toHaveBeenCalled();
  }));

it('refuses changed reviewed ownership before inspecting or stopping OS jobs', async () => {
  const { file } = await reviewedFixture();
  fake.recoveryCheck.mockRejectedValue(Error('Reviewed controller grant changed'));
  await expect(applySupervisorTransition(file)).rejects.toThrow('Reviewed controller grant changed');
  expect(fake.job).not.toHaveBeenCalled(); expect(fake.control).not.toHaveBeenCalled(); expect(fake.hold).not.toHaveBeenCalled();
});

it.each(['original', 'derived'])('reports the durable hold before connecting to a dead writer for the %s checkpoint', async which => {
  const { file, plan } = await reviewedFixture();
  const original = plan.checkpoint!;
  const derived = path.join(plan.before.directory, 'handoff-derived.json');
  const selected = which === 'original' ? original : derived;
  fake.activation = { ...fake.activation, reviewedRecovery: { planId: plan.id, planFile: file,
    planSha256: supervisorTransitionIntentDigest(plan), phase: 'unconfirmed', checkpoint: derived } };
  fake.readBoot.mockResolvedValue({ environment: { OMNITRON_HOME: plan.before.instanceHome } });
  await expect(prepareSupervisorTransition('/unused/runtime', undefined, { recoveryCheckpoint: selected }))
    .rejects.toMatchObject({ details: { phase: 'unconfirmed', plan: file, originalCheckpoint: original, admittedCheckpoint: derived } });
  expect(fake.opened).toHaveBeenCalledWith(plan.before.instanceHome, { readOnly: true });
  expect((await fake.opened.mock.results[0]!.value).exclusive).not.toHaveBeenCalled();
  expect(fake.control).not.toHaveBeenCalled(); expect(fake.job).not.toHaveBeenCalled(); expect(fake.hold).not.toHaveBeenCalled();
});

it.each(['active', 'ticket', 'foreign-hold', 'uncertain-hold'])('refuses %s recovery state before a native stop', async variant => {
  const { file, plan, state, control } = await reviewedFixture();
  if (variant === 'active') state.retired = false;
  if (variant === 'ticket') state.ticketId = 'other-ticket';
  if (variant.endsWith('hold')) fake.activation = { ...fake.activation, reviewedRecovery: {
    planId: variant === 'foreign-hold' ? randomUUID() : plan.id, planFile: file,
    planSha256: supervisorTransitionIntentDigest(plan), phase: variant === 'foreign-hold' ? 'held' : 'unconfirmed',
  } };
  await expect(applySupervisorTransition(file)).rejects.toThrow(/retired controller|reviewed recovery|uncertain attempt/);
  expect(fake.hold).not.toHaveBeenCalled(); expect(control.prepare).not.toHaveBeenCalled(); expect(control.retire).not.toHaveBeenCalled();
});

it('seals every authority-bearing field while allowing only progress and result to advance', async () => {
  const { plan } = await reviewedFixture();
  const digest = supervisorTransitionIntentDigest(plan);
  expect(supervisorTransitionIntentDigest({ ...plan, phase: 'started', result: { backendPid: 4001, guardianPid: 4002, ownerPid: plan.owner.pid } })).toBe(digest);
  for (const key of ['protocol', 'id', 'createdAt', 'before', 'after', 'unit', 'backend', 'owner',
    'guardianPid', 'selectionRevision', 'linuxStop', 'recovery', 'backupOperations'] as const) {
    const modified = { ...plan, [key]: 'edited' } as unknown as SupervisorTransition;
    expect(supervisorTransitionIntentDigest(modified), key).not.toBe(digest);
  }
});

it('binds the progress checkpoint to the immutable failed activation', async () => {
  const { file, plan } = await reviewedFixture();
  plan.checkpoint = path.join(plan.before.directory, 'unrelated.json');
  await writePrivateRecord(file, plan);
  await expect(readSupervisorTransition(file)).rejects.toThrow('Reviewed recovery does not match');
  expect(fake.opened).not.toHaveBeenCalled();
});
