import 'reflect-metadata';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { ControllerHandoff, type ControllerGrant, type HandoffTicket } from '@omnitron-dev/titan-pm';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DEFAULT_DAEMON_CONFIG, DEFAULT_ECOSYSTEM } from '../../src/config/defaults.js';
import type { BackendArtifact } from '../../src/daemon/backend-candidate.js';
import type { ManagedRuntime } from '../../src/daemon/managed-runtime.js';
import { backendConfigurationDigest, type BackendBootRecord } from '../../src/daemon/backend-handoff-types.js';
import type { ExecutionSnapshot } from '../../src/daemon/execution-host.js';
import { BACKEND_SHUTDOWN_INVALIDATION, BackendRecoveryJournal } from '../../src/daemon/backend-recovery-journal.js';
import type { BackendRecoveryRecord } from '../../src/daemon/backend-recovery-journal.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { RuntimeInstallation } from '../../src/daemon/runtime-installation.js';
import { ExecutionJournal, writePrivateRecord } from '../../src/daemon/execution-journal.js';
import { ProjectRegistry } from '../../src/project/registry.js';
import { supervisorTransitionIntentDigest, type SupervisorTransition } from '../../src/daemon/supervisor-transition.js';
import { prepareCertifiedRollback, inspectCandidateRollback, rollbackCertifiedCandidate, prepareReviewedBackendRecovery, checkReviewedBackendRecovery, checkPreparedSourceAdoption, inspectInterruptedActivation, inspectHeldBackendRecovery, acceptColdBackendRecovery, recoverReviewedBackend, inspectCertifiedSource, resumeCertifiedSource } from '../../src/daemon/reviewed-backend-recovery.js';

const fake = vi.hoisted(() => ({ config: undefined as ManagedRuntime | undefined, artifact: undefined as BackendArtifact | undefined,
  snapshot: vi.fn(), prepare: vi.fn(), cancel: vi.fn(), launch: vi.fn(), daemon: vi.fn(), proof: vi.fn(), candidate: vi.fn(),
  children: [] as ChildProcess[], native: vi.fn(), certificate: vi.fn(), verifyEntry: vi.fn(), unchanged: vi.fn(), shutdown: vi.fn(),
  userServices: vi.fn(), stoppedGroups: vi.fn(), adoption: vi.fn(), loaded: vi.fn(), jobPid: vi.fn() }));
vi.mock('../../src/commands/service-registration.js', async original => ({
  ...await original<typeof import('../../src/commands/service-registration.js')>(), nativeLoaded: fake.loaded,
}));
vi.mock('../../src/daemon/user-service-recovery.js', () => ({
  readColdUserServices: fake.userServices, verifyColdUserServicesStopped: fake.stoppedGroups,
}));
vi.mock('../../src/daemon/owner-reconciliation.js', async original => ({
  ...await original<typeof import('../../src/daemon/owner-reconciliation.js')>(), assertCleanManagedShutdown: fake.shutdown,
}));
vi.mock('../../src/daemon/managed-runtime.js', async original => ({
  ...await original<typeof import('../../src/daemon/managed-runtime.js')>(), readManagedRuntime: async () => fake.config,
  managedJobPid: fake.jobPid, verifyManagedIsolation: vi.fn(),
}));
vi.mock('@omnitron-dev/common/process-identity', async original => ({
  ...await original<typeof import('@omnitron-dev/common/process-identity')>(), readProcessLifetime: fake.native,
}));
vi.mock('../../src/daemon/managed-owner-build.js', () => ({ attestManagedOwnerRuntime: fake.proof }));
vi.mock('../../src/daemon/backend-candidate.js', async original => ({
  ...await original<typeof import('../../src/daemon/backend-candidate.js')>(), checkBackendCandidate: fake.candidate, verifyBackendEntry: fake.verifyEntry,
  assertBackendArtifactUnchanged: fake.unchanged, checkBackendAdoption: fake.adoption,
}));
vi.mock('../../src/daemon/execution-client.js', () => ({ ExecutionClient: class {
  connect = fake.snapshot; recoverySnapshot = fake.snapshot; prepareReviewedReplacement = fake.prepare;
  async prepareReplacement(ownerId: string, candidate: string) {
    const { status } = await fake.snapshot();
    expect(status.owner.id).toBe(ownerId);
    return (await fake.prepare(status.controller, candidate)).ticket;
  }
  cancelReplacement = fake.cancel; async close() {}
} }));
vi.mock('../../src/daemon/daemon-client.js', () => ({ createDaemonClient: fake.daemon }));
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, fork: (...args: Parameters<typeof actual.fork>) => {
    const child = actual.fork(...args); fake.children.push(child);
    child.on('message', (message: { type?: string }) => {
      if (message.type === 'fixture-start') void fake.launch(child, String(args[1]?.[1])).catch((error: unknown) => child.send({ error: String(error) }));
    });
    return child;
  } };
});

const roots: string[] = [];
const instances: RuntimeInstallation[] = [];
const stores: DaemonStateStore[] = [];
beforeEach(() => {
  vi.resetAllMocks(); fake.native.mockReturnValue({ state: 'dead' }); fake.certificate.mockImplementation(async record => record);
  fake.jobPid.mockResolvedValue(process.pid);
  fake.userServices.mockResolvedValue({ binding: 'c'.repeat(64), services: [] });
  // This fixture substitutes artifact verification, including reuse of its proof.
  // runtime-installation.test.ts exercises the real sealed bytes and private proof.
  fake.unchanged.mockImplementation(async artifact => { expect(artifact).toBe(fake.artifact); });
});
afterEach(async () => {
  for (const child of fake.children.splice(0)) if (child.exitCode === null && child.signalCode === null) {
    const ended = once(child, 'exit'); child.kill('SIGKILL'); await ended;
  }
  for (const store of stores.splice(0)) await store.dispose();
  for (const instance of instances.splice(0)) await instance.close();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function failedActivation(phase: 'committed' | 'prepared' = 'committed') {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'reviewed-backend-'))); roots.push(home);
  const directory = path.join(home, 'execution'); await fs.mkdir(directory, { mode: 0o700 });
  await fs.writeFile(path.join(directory, 'owner.pid'), String(process.pid));
  const instance = (await RuntimeInstallation.open(home))!; instances.push(instance);
  const runtime = 'a'.repeat(64), runtimeRoot = instance.releasePath(runtime), dist = path.join(runtimeRoot, 'packages/0/dist');
  await fs.mkdir(path.join(dist, 'daemon'), { recursive: true });
  await fs.writeFile(path.join(dist, '../package.json'), '{"type":"module"}');
  const entry = path.join(dist, 'daemon/daemon-entry.js');
  const build = { commit: 'a'.repeat(40), dirty: false, builtAt: '2026-01-01T00:00:00.000Z' };
  await fs.writeFile(entry, `setInterval(() => {}, 1000); process.send({type:'fixture-start'});
    process.on('message', message => { if (message.error) throw Error(message.error);
      process.send({type:'backend-ready',pid:process.pid,build:${JSON.stringify(build)},execution:message.execution}); });`);
  fake.artifact = { runtimeRoot, runtimeHash: runtime, directory: dist, entry, entryHash: 'b'.repeat(64), build, execPath: process.execPath };
  fake.candidate.mockImplementation(async () => fake.artifact);
  await instance.exclusive(() => instance.select(runtime, 0));
  const owner = { id: 'fixture-owner', pid: process.pid, startedAt: build.builtAt };
  const controller = { ownerId: owner.id, controllerId: 'original', epoch: 1 };
  const journal = new ExecutionJournal(path.join(directory, 'controller.json'));
  const handoff = new ControllerHandoff(owner, controller, grant => journal.write({ protocol: 1, owner, grant }));
  const originalTicket = await handoff.prepare(controller, 'failed-candidate');
  if (phase === 'prepared') await journal.write({ protocol: 1, owner, grant: controller });
  else await handoff.commit(originalTicket);
  let inventory = 'c'.repeat(64);
  const snapshot = (): ExecutionSnapshot => ({ protocol: 1, status: handoff.status(), inventoryDigest: inventory,
    apps: [], workers: [], events: [], acknowledgedEvent: 0, lastEvent: 0, droppedEvents: 0,
    revision: 1, devMode: false, watchedApps: [], watchEnabled: false } as unknown as ExecutionSnapshot);
  fake.snapshot.mockImplementation(async () => structuredClone(snapshot()));
  fake.prepare.mockImplementation(async (expected: ControllerGrant, candidateId: string) => {
    const ticket = await handoff.prepare(expected, candidateId); return { ticket, snapshot: snapshot() };
  });
  fake.cancel.mockImplementation(async (ticket: HandoffTicket) => handoff.abort(ticket.from, ticket));
  const config: ManagedRuntime = { protocol: 1, instanceHome: home, directory, cwd: home, scope: 'user', environment: { OMNITRON_HOME: home },
    owner: { artifact: 'd'.repeat(64), unit: 'test-owner.service', label: 'test-owner' },
    backend: { artifact: 'e'.repeat(64), unit: 'test-backend.service', label: 'test-backend' } };
  fake.config = config;
  fake.proof.mockResolvedValue({ lifetime: 'fixture-native-owner' });
  fake.daemon.mockReturnValue({ status: async () => ({ pid: fake.children.at(-1)!.pid,
    execution: { owner, epoch: handoff.status().controller.epoch } }), disconnect: vi.fn() });
  const database = new DaemonStateStore(createNullLogger(), path.join(home, 'data/daemon-state.db')); stores.push(database); database.initSync();
  const registryDigest = ProjectRegistry.readRecoveryDigest(database.dbPath);
  const boot: BackendBootRecord = { protocol: 1, createdAt: build.builtAt, previousEntry: entry, previousPid: 999999,
    cwd: home, environment: { OMNITRON_HOME: home },
    daemonConfig: { ...DEFAULT_DAEMON_CONFIG, pidFile: path.join(home, 'daemon.pid'), socketPath: path.join(home, 'daemon.sock'),
      executionHost: { enabled: true, directory } },
    state: { protocol: 1, ticket: originalTicket, watchConfig: { ...DEFAULT_ECOSYSTEM, apps: [] }, infrastructure: null,
      projects: { projects: [], infrastructure: [], stacks: [], resumeBackoff: [], reconciling: false }, executionInventory: 'f'.repeat(64) } };
  if (phase === 'prepared') boot.configuration = { registryDigest, sha256: backendConfigurationDigest(boot, registryDigest) };
  const checkpoint = path.join(directory, 'handoff-original.json'); await writePrivateRecord(checkpoint, boot);
  // The monitor constructs its state independently, in a different property
  // order from the handoff producer. Do not derive this fixture by object rest.
  const certifiedState: BackendRecoveryRecord['state'] = { protocol: 1,
    watchConfig: structuredClone(boot.state.watchConfig), projects: structuredClone(boot.state.projects),
    infrastructure: structuredClone(boot.state.infrastructure), executionInventory: boot.state.executionInventory };
  const certified = { ...boot, state: certifiedState, controller, runtimeHash: runtime, registryDigest };
  const recovery = new BackendRecoveryJournal(directory);
  try {
    recovery.publish(certified);
    recovery.invalidate(phase === 'prepared' ? BACKEND_SHUTDOWN_INVALIDATION : 'Failed candidate startup');
  } finally { await recovery.close(); }
  await instance.exclusive(async () => { instance.beginActivation('1'.repeat(64), runtime, checkpoint); });
  return { home, directory, instance, database, boot, checkpoint, handoff, owner, registryDigest, runtime, build, entry, config,
    inventory, changeInventory: () => { inventory = '9'.repeat(64); } };
}

async function publishedCandidate() {
  const f = await failedActivation();
  const { boot, registryDigest, instance, directory, checkpoint } = f;
  boot.configuration = { registryDigest, sha256: backendConfigurationDigest(boot, registryDigest) };
  await writePrivateRecord(checkpoint, boot);
  const runtimeHash = instance.activation()!.candidate;
  const { ticket, ...state } = boot.state;
  const candidate: BackendRecoveryRecord = { ...boot, previousPid: 999997,
    previousEntry: path.join(instance.releasePath(runtimeHash), 'packages/0/dist/daemon/daemon-entry.js'),
    state: { ...state, executionInventory: '2'.repeat(64) }, controller: ticket.to, runtimeHash, registryDigest };
  const journal = new BackendRecoveryJournal(directory);
  try { journal.publish(candidate); } finally { await journal.close(); }
  return { ...f, candidate };
}

it('submits a separate recovery input only for the reviewed live inventory and leaves original evidence intact', async () => {
  const f = await publishedCandidate();
  const bytes = await fs.readFile(f.checkpoint);
  const review = await inspectCandidateRollback(f.checkpoint, f.home);
  expect(review).toMatchObject({ inventory: f.inventory, originalInventory: f.boot.state.executionInventory,
    certifiedInventory: f.candidate.state.executionInventory });
  const backend = await import('../../src/daemon/backend-upgrade.js');
  const recovery = vi.spyOn(backend, 'recoverBackend').mockRejectedValue(new Error('guardian boundary'));
  try {
    await expect(rollbackCertifiedCandidate(f.checkpoint, f.home, review.sha256)).rejects.toThrow('guardian boundary');
    expect(recovery).toHaveBeenCalledTimes(1);
    const input = JSON.parse(await fs.readFile(recovery.mock.calls[0]![0], 'utf8'));
    expect(input.state).toEqual({ ...f.boot.state, executionInventory: f.inventory });
    expect(input.configuration.sha256).toBe(backendConfigurationDigest(input, f.registryDigest));
    expect(input.certifiedRollback.review.sha256).toBe(review.sha256);
    expect(await fs.readFile(f.checkpoint)).toEqual(bytes);
    await expect(prepareCertifiedRollback({ ...input, cwd: '/other' }, f.instance)).rejects.toThrow('input changed');
    f.changeInventory();
    await expect(prepareCertifiedRollback(input, f.instance)).rejects.toThrow('input changed');
    expect(fake.prepare).not.toHaveBeenCalled();
    await expect(rollbackCertifiedCandidate(f.checkpoint, f.home, review.sha256)).rejects.toThrow('review changed');
    expect(recovery).toHaveBeenCalledTimes(1);
  } finally { recovery.mockRestore(); }
});

it('rechecks the live owner at admission and obtains a fresh successor ticket for rollback', async () => {
  const f = await publishedCandidate();
  const review = await inspectCandidateRollback(f.checkpoint, f.home);
  const backend = await import('../../src/daemon/backend-upgrade.js');
  const recovery = vi.spyOn(backend, 'recoverBackend').mockRejectedValue(new Error('guardian boundary'));
  try {
    await expect(rollbackCertifiedCandidate(f.checkpoint, f.home, review.sha256)).rejects.toThrow('guardian boundary');
    const input = JSON.parse(await fs.readFile(recovery.mock.calls[0]![0], 'utf8'));
    const next = await f.instance.exclusive(() => prepareCertifiedRollback(input, f.instance));
    expect(next.record.state.ticket.from).toEqual(f.boot.state.ticket.to);
    expect(next.record.state.ticket.to.epoch).toBe(f.boot.state.ticket.to.epoch + 1);
    expect(next.record.state.executionInventory).toBe(review.inventory);
    expect(JSON.parse(await fs.readFile(next.file, 'utf8'))).toEqual(next.record);
    expect(f.handoff.status().pending).toEqual(next.record.state.ticket);
    expect(fake.prepare).toHaveBeenCalledTimes(1);
  } finally { recovery.mockRestore(); }
});

it.each(['writer', 'registry', 'config', 'grant', 'invalid'] as const)('rejects candidate rollback with conflicting %s', async failure => {
  const f = await publishedCandidate();
  if (failure === 'writer') fake.native.mockReturnValue({ state: 'alive', identity: 'still-serving' });
  if (failure === 'registry') f.candidate.registryDigest = '7'.repeat(64);
  if (failure === 'config') f.candidate.environment = { ...f.candidate.environment, NEW: 'changed' };
  if (failure === 'grant') f.candidate.controller = f.boot.state.ticket.from;
  const journal = new BackendRecoveryJournal(f.directory);
  try {
    journal.publish(f.candidate);
    if (failure === 'invalid') journal.invalidate('Pending mutation');
  } finally { await journal.close(); }
  await expect(inspectCandidateRollback(f.checkpoint, f.home)).rejects.toThrow(/certificate/);
  expect(fake.prepare).not.toHaveBeenCalled();
});

async function fixture(phase: 'committed' | 'prepared' = 'committed') {
  const { home, directory, instance, database, boot, checkpoint, handoff, owner, registryDigest,
    runtime, build, entry, inventory, changeInventory, config } = await failedActivation(phase);
  // Prepared-source transitions belong to the managed macOS user service.
  // Only the fixture uses this platform; native jobs and owner RPCs are mocked.
  if (phase === 'prepared' && process.platform !== 'darwin') {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    onTestFinished(() => { Object.defineProperty(process, 'platform', platform); });
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  }
  const fence = await prepareReviewedBackendRecovery(checkpoint, home);
  const id = randomUUID(), file = path.join(home, 'runtime', `supervisor-transition-${id}.json`);
  const plan: SupervisorTransition = { protocol: 1, id, phase: 'started', createdAt: build.builtAt,
    before: { ...config, backend: { ...config.backend, artifact: '2'.repeat(64) } }, after: config,
    unit: { file: path.join(home, 'guardian.unit'), before: 'old unit', after: 'new unit' },
    backend: { runtime, pid: boot.previousPid, control: path.join(directory, 'c-original.sock'), socket: boot.daemonConfig.socketPath },
    guardianPid: 999998, owner: { id: owner.id, pid: owner.pid, inventory }, selectionRevision: fence.selection.revision,
    ...(phase === 'prepared' && { backupOperations: [] }), checkpoint, recovery: fence };
  await writePrivateRecord(file, plan);
  const intent = supervisorTransitionIntentDigest(plan);
  await instance.exclusive(async () => instance.holdReviewedRecovery(fence.activation, fence.selection, { planId: id, planFile: file, planSha256: intent }));
  fake.launch.mockImplementation(async (child: ChildProcess, bootFile: string) => {
    const next = JSON.parse(await fs.readFile(bootFile, 'utf8')) as BackendBootRecord;
    await handoff.commit(next.state.ticket);
    // Real SQLite journal transitions mirror the admitted backend lifecycle:
    // startup invalidates the old certificate, then publishes the new writer.
    const nextJournal = new BackendRecoveryJournal(directory);
    try {
      nextJournal.invalidate('Controller startup has not published a recovery snapshot');
      const { ticket, ...state } = next.state;
      child.send({ execution: { owner, phase: 'active', epoch: next.state.ticket.to.epoch } });
      const nextRecord = { ...next, state, previousPid: child.pid!, previousEntry: entry, controller: ticket.to, runtimeHash: runtime, registryDigest };
      nextJournal.publish(await fake.certificate(nextRecord));
    } finally { await nextJournal.close(); }
  });
  return { home, directory, instance, database, boot, checkpoint, fence, plan, file, intent, handoff,
    changeInventory, invoke: () => recoverReviewedBackend(config, { plan: file, sha256: intent }) };
}

it('restores one harmless child from a new lineage checkpoint and accepts the new real SQLite certificate', async () => {
  const f = await fixture();
  const original = await fs.readFile(f.checkpoint);
  const result = await f.invoke();
  expect(fake.children).toHaveLength(1); expect(result.pid).toBe(fake.children[0]!.pid);
  expect(f.instance.activation()).toBeNull(); expect(f.instance.selection()?.revision).toBe(f.fence.selection.revision + 1);
  expect(await fs.readFile(f.checkpoint)).toEqual(original);
  const next = JSON.parse(await fs.readFile(result.checkpoint, 'utf8'));
  expect(next.reviewedRecovery).toMatchObject({ originalCheckpoint: f.checkpoint,
    originalCheckpointSha256: f.fence.originalCheckpointSha256, historicalExecutionDelta: 'unknown', acceptedInventoryDigest: f.fence.inventoryDigest });
  const journal = new BackendRecoveryJournal(f.directory, { readOnly: true });
  try { const current = journal.read(); expect(current?.status).toBe('ready');
    if (current?.status === 'ready') { expect(current.record.previousPid).toBe(result.pid); expect(hash(current.record)).not.toBe(f.fence.certifiedRecoveryRecordSha256); }
  } finally { await journal.close(); }
});

it('waits passively for the admitted writer to replace its real startup-invalid certificate without spawning again', async () => {
  const f = await fixture();
  const publication = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  fake.certificate.mockImplementationOnce(async record => { entered.resolve(); await publication.promise; return record; });
  let settled = false;
  const recovery = f.invoke().finally(() => { settled = true; });
  try {
    await Promise.race([entered.promise, recovery]);
    expect(fake.certificate).toHaveBeenCalledTimes(1);
    const journal = new BackendRecoveryJournal(f.directory, { readOnly: true });
    try { expect(journal.read()).toMatchObject({ status: 'invalid', reason: 'Failed candidate startup',
      reasons: ['Failed candidate startup', 'Controller startup has not published a recovery snapshot'] }); }
    finally { await journal.close(); }
    expect(settled).toBe(false); expect(fake.children).toHaveLength(1);
  } finally { publication.resolve(); await recovery; }
  await expect(recovery).resolves.toMatchObject({ pid: fake.children[0]!.pid });
  expect(fake.prepare).toHaveBeenCalledTimes(1); expect(fake.children).toHaveLength(1);
});

it.each([false, true])('rechecks the whole fence after temporary activity on the restored owner, inventory changes=%s', async changed => {
  const f = await fixture();
  const snapshot = fake.snapshot.getMockImplementation()!;
  let restoredReads = 0;
  fake.snapshot.mockImplementation(async () => {
    const current = await snapshot();
    if (current.status.controller.epoch > f.fence.controller.epoch) {
      restoredReads++;
      if (restoredReads === 2) current.status.inFlight = 1;
      if (changed && restoredReads >= 3) {
        current.status.inFlight = 1;
        current.inventoryDigest = '9'.repeat(64);
      }
    }
    return current;
  });
  if (changed) {
    await expect(f.invoke()).rejects.toThrow('Reviewed execution inventory changed');
    expect(restoredReads).toBe(3);
    expect(f.instance.activation()?.reviewedRecovery?.phase).toBe('unconfirmed');
  } else {
    await expect(f.invoke()).resolves.toMatchObject({ ownerPid: f.fence.owner.pid, epoch: f.fence.controller.epoch + 1 });
    expect(restoredReads).toBeGreaterThan(2);
    expect(f.instance.activation()).toBeNull();
  }
  expect(fake.prepare).toHaveBeenCalledOnce();
  expect(fake.children).toHaveLength(1);
});

it.each(['writer', 'registry', 'inventory', 'configuration'])('rejects a contradictory new %s certificate instead of waiting or retrying', async variant => {
  const f = await fixture();
  fake.certificate.mockImplementationOnce(async (record: BackendRecoveryRecord) => ({ ...record,
    ...(variant === 'writer' ? { controller: { ...record.controller, controllerId: 'foreign' } } : {}),
    ...(variant === 'registry' ? { registryDigest: '8'.repeat(64) } : {}),
    ...(variant === 'inventory' ? { state: { ...record.state, executionInventory: '8'.repeat(64) } } : {}),
    ...(variant === 'configuration' ? { state: { ...record.state, watchConfig: { ...record.state.watchConfig,
      apps: [{ name: 'unreviewed-restored-app', script: './other.js' }] } } } : {}),
  }));
  await expect(f.invoke()).rejects.toThrow('different writer, registry, runtime, execution inventory or configuration');
  expect(fake.children).toHaveLength(1); expect(fake.children[0]!.signalCode).not.toBeNull();
  expect(fake.prepare).toHaveBeenCalledTimes(1); expect(f.instance.activation()?.reviewedRecovery?.phase).toBe('unconfirmed');
});

it.each(['inventory', 'registry', 'checkpoint', 'selection', 'activation', 'owner', 'grant', 'native lifetime', 'plan'])
('refuses %s drift before a new ticket or child', async drift => {
  const f = await fixture();
  if (drift === 'inventory') f.changeInventory();
  if (drift === 'registry') f.database.upsertProjectSync({ name: 'another', path: f.home, added_at: f.boot.createdAt, last_seen: f.boot.createdAt });
  if (drift === 'checkpoint') await fs.appendFile(f.checkpoint, '\n');
  if (drift === 'selection' || drift === 'activation') {
    const db = new DaemonStateStore(createNullLogger(), path.join(f.home, 'runtime/state.db')); stores.push(db);
    const key = 'runtime.' + drift, value = drift === 'selection' ? { ...f.fence.selection, revision: 19 } : { ...f.instance.activation(), candidate: '8'.repeat(64) };
    db.kvSetSync(key, value);
  }
  if (drift === 'owner') fake.snapshot.mockImplementation(async () => ({ status: { ...f.handoff.status(), owner: { ...f.fence.owner, id: 'foreign' } }, inventoryDigest: f.fence.inventoryDigest }));
  if (drift === 'grant') { const ticket = await f.handoff.prepare(f.handoff.status().controller, 'foreign'); await f.handoff.commit(ticket); }
  if (drift === 'native lifetime') fake.proof.mockResolvedValue({ lifetime: 'reused-owner-pid' });
  if (drift === 'plan') await writePrivateRecord(f.file, { ...f.plan, unit: { ...f.plan.unit, after: 'changed intent' } });
  await expect(f.invoke()).rejects.toThrow();
  expect(fake.prepare).not.toHaveBeenCalled(); expect(fake.children).toHaveLength(0);
  expect(f.instance.activation()?.reviewedRecovery?.phase).toBe('held');
});

it('submits the approved grant to the real handoff fence even when takeover races its final observation', async () => {
  const f = await fixture();
  fake.prepare.mockImplementationOnce(async (expected: ControllerGrant, candidateId: string) => {
    const ticket = await f.handoff.prepare(f.handoff.status().controller, 'foreign'); await f.handoff.commit(ticket);
    return { ticket: await f.handoff.prepare(expected, candidateId), snapshot: await fake.snapshot() };
  });
  await expect(f.invoke()).rejects.toThrow('no longer owns');
  expect(fake.prepare.mock.calls[0]![0]).toEqual(f.fence.controller); expect(fake.children).toHaveLength(0);
  expect(f.instance.activation()?.reviewedRecovery?.phase).toBe('unconfirmed');
  await expect(f.invoke()).rejects.toThrow('earlier attempt'); expect(fake.prepare).toHaveBeenCalledTimes(1);
});

it('rejects an inventory change during owner prepare and cancels only its uncommitted ticket', async () => {
  const f = await fixture();
  fake.prepare.mockImplementationOnce(async (expected: ControllerGrant, candidateId: string) => {
    const ticket = await f.handoff.prepare(expected, candidateId); f.changeInventory(); return { ticket, snapshot: await fake.snapshot() };
  });
  await expect(f.invoke()).rejects.toThrow('Reviewed execution inventory changed'); expect(fake.children).toHaveLength(0);
  expect(fake.cancel).toHaveBeenCalledTimes(1); expect(f.handoff.status().controller).toEqual(f.fence.controller);
});

it('identifies the rotating pool when its worker changes between native owner observations', async () => {
  const f = await fixture();
  const before = { ...await fake.snapshot(),
    apps: [{ info: { name: 'files', pid: 4000, restarts: 0 }, startedAt: 1,
      children: [], pools: [{ name: 'transform', workerIds: ['first'] }] }],
    workers: [{ info: { id: 'first', startTime: 2 }, pid: 4001 }] };
  const after = { ...before, inventoryDigest: '9'.repeat(64),
    apps: [{ ...before.apps[0]!, pools: [{ name: 'transform', workerIds: ['second'] }] }],
    workers: [{ info: { id: 'second', startTime: 3 }, pid: 4002 }] };
  const { projectExecutionIdentity } = await import('../../src/shared/execution-identity.js');
  const identity = projectExecutionIdentity(before);
  if (!identity) throw Error('Expected a valid test pool');
  fake.snapshot.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
  await expect(checkReviewedBackendRecovery({ ...f.fence, identity })).rejects.toThrow('worker pools: "files/transform"');
  expect(fake.prepare).not.toHaveBeenCalled();
  expect(f.instance.activation()?.reviewedRecovery?.phase).toBe('held');
});

it('rechecks the exact prepared receipt after artifact verification before creating any child', async () => {
  const f = await fixture();
  fake.verifyEntry.mockImplementationOnce(async () => { f.changeInventory(); });
  await expect(f.invoke()).rejects.toThrow('inventory changed');
  expect(fake.children).toHaveLength(0); expect(fake.prepare).toHaveBeenCalledTimes(1); expect(fake.cancel).toHaveBeenCalledTimes(1);
  expect(f.handoff.status().controller).toEqual(f.fence.controller);
  expect(f.instance.activation()?.reviewedRecovery?.phase).toBe('unconfirmed');
});

it('detects rotation during final artifact verification, stops only its child and retains the failed hold', async () => {
  const f = await fixture();
  fake.unchanged.mockImplementation(async () => {
    if (fake.children.length) f.changeInventory();
  });
  await expect(f.invoke()).rejects.toThrow('inventory changed');
  expect(fake.children).toHaveLength(1); expect(fake.children[0]!.signalCode).not.toBeNull();
  expect(f.instance.selection()?.revision).toBe(f.fence.selection.revision);
  expect(f.instance.activation()?.reviewedRecovery).toMatchObject({ phase: 'unconfirmed', checkpoint: expect.any(String) });
  const activation = f.instance.activation();
  expect(await inspectHeldBackendRecovery(f.instance)).toMatchObject({ certificate: 'ready', durableGrantMatches: true,
    writerMatches: true, registryMatches: true, environmentMatches: true, projectState: 'certified' });
  expect(f.instance.activation()).toEqual(activation);
  expect(fake.prepare).toHaveBeenCalledOnce();
});

it('preserves a committed grant after its writer exits with an invalidated SQLite certificate', async () => {
  const f = await fixture();
  const original = await fs.readFile(f.checkpoint);
  const entered = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  fake.launch.mockImplementationOnce(async (child: ChildProcess, file: string) => {
    const next = JSON.parse(await fs.readFile(file, 'utf8')) as BackendBootRecord;
    const { ticket, ...state } = next.state;
    await f.handoff.commit(ticket);
    const journal = new BackendRecoveryJournal(f.directory);
    try {
      journal.publish({ ...next, state, previousPid: child.pid!, previousEntry: fake.artifact!.entry,
        controller: ticket.to, runtimeHash: fake.artifact!.runtimeHash, registryDigest: f.fence.registryDigest });
      journal.invalidate('loadProjectConfig');
      entered.resolve();
      await stopped.promise;
    } finally { await journal.close(); }
  });
  const failure = expect(f.invoke()).rejects.toThrow('Candidate backend exited');
  try {
    await entered.promise;
    const child = fake.children[0]!;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  } finally { stopped.resolve(); }
  await failure;
  const hold = f.instance.activation()?.reviewedRecovery;
  expect(hold).toMatchObject({ phase: 'unconfirmed', planId: f.plan.id, checkpoint: expect.any(String) });
  const derived = JSON.parse(await fs.readFile(hold!.checkpoint!, 'utf8')) as BackendBootRecord;
  const receipt = new BackendRecoveryJournal(f.directory, { readOnly: true });
  try {
    expect(receipt.read()).toMatchObject({ status: 'invalid', reason: 'loadProjectConfig', previous: {
      previousPid: fake.children[0]!.pid, controller: derived.state.ticket.to, registryDigest: f.fence.registryDigest,
    } });
  } finally { await receipt.close(); }
  expect(f.handoff.status()).toMatchObject({ phase: 'active', controller: derived.state.ticket.to, pending: derived.state.ticket });
  expect(f.instance.selection()).toEqual(f.fence.selection);
  const facts = await inspectHeldBackendRecovery(f.instance, { forColdReview: true });
  expect(facts).toMatchObject({ admittedEpoch: derived.state.ticket.to.epoch, durableGrantMatches: true,
    registryMatches: true, writerMatches: true, environmentMatches: true, writerPid: fake.children[0]!.pid,
    certificate: 'invalid', projectState: 'unconfirmed', invalidation: { reason: 'loadProjectConfig' } });
  expect(facts).not.toHaveProperty('environment');
  const review = facts.currentStateReview!;
  expect(review).toMatch(/^[a-f0-9]{64}$/);
  fake.shutdown.mockRejectedValueOnce(Error('Owner is still running'));
  await expect(acceptColdBackendRecovery(f.instance, review)).rejects.toThrow('Owner is still running');
  expect(f.instance.coldRecoveryDecision(review)).toBeNull();
  expect(f.instance.activation()?.reviewedRecovery).toEqual(hold);
  f.database.kvSetSync('lifecycle:test', { phase: 'changed' });
  await expect(acceptColdBackendRecovery(f.instance, review)).rejects.toThrow('Current-state review differs');
  f.database.kvDeleteSync('lifecycle:test');
  // Old writers only recorded the first invalidation. Their earlier snapshot cannot establish the final state.
  const oldJournal = new DaemonStateStore(createNullLogger(), path.join(f.directory, 'recovery.db'));
  stores.push(oldJournal);
  const saved = oldJournal.kvGetSync<Record<string, unknown>>('backend.recovery')!;
  const { reasons: _reasons, additionalReasons: _additional, ...legacy } = saved;
  oldJournal.kvSetSync('backend.recovery', legacy);
  expect(await inspectHeldBackendRecovery(f.instance)).toMatchObject({ projectState: 'unconfirmed',
    invalidation: { history: 'first-reason-only' } });
  f.database.upsertProjectSync({ name: 'new', path: path.join(f.home, 'new'), added_at: f.boot.createdAt, last_seen: f.boot.createdAt });
  expect(await inspectHeldBackendRecovery(f.instance)).toMatchObject({ registryMatches: false, projectState: 'unconfirmed' });
  await writePrivateRecord(hold!.checkpoint!, { ...derived, cwd: f.directory });
  await expect(inspectHeldBackendRecovery(f.instance)).rejects.toThrow('Admitted checkpoint differs');
  expect(f.instance.activation()?.reviewedRecovery).toEqual(hold);
  await expect(f.invoke()).rejects.toThrow('earlier attempt');
  expect(fake.prepare).toHaveBeenCalledOnce(); expect(fake.children).toHaveLength(1);
  expect(await fs.readFile(f.checkpoint)).toEqual(original);
});

it('archives the admitted evidence exactly once before allowing a cold start from current intent', async () => {
  const f = await fixture();
  fake.unchanged.mockImplementation(async () => {
    if (fake.children.length) f.changeInventory();
  });
  await expect(f.invoke()).rejects.toThrow('inventory changed');
  const held = f.instance.activation()!;
  const checkpointBytes = await fs.readFile(held.reviewedRecovery!.checkpoint!);
  const journal = new BackendRecoveryJournal(f.directory);
  journal.invalidate('loadProjectConfig');
  const receipt = journal.read();
  try {
    const report = await inspectHeldBackendRecovery(f.instance, { forColdReview: true });
    const review = report.currentStateReview!;
    expect(review).toBeTruthy();
    fake.userServices.mockResolvedValueOnce({ binding: 'b'.repeat(64), services: [] });
    await expect(acceptColdBackendRecovery(f.instance, review)).rejects.toThrow('Current-state review differs');
    expect(f.instance.activation()).toEqual(held);
    const decision = await acceptColdBackendRecovery(f.instance, review);
    expect(decision).toMatchObject({ review, epoch: report.admittedEpoch, historicalState: 'unverified' });
    expect(f.instance.activation()).toBeNull();
    expect(f.instance.selection()).toEqual(f.fence.selection);
    expect(await acceptColdBackendRecovery(f.instance, review)).toEqual(decision);
    expect(fake.shutdown).toHaveBeenCalledOnce();
    expect(journal.read()).toEqual(receipt);
    journal.invalidate('New boot');
    const history = new DaemonStateStore(createNullLogger(), path.join(f.home, 'runtime/state.db')); stores.push(history);
    const archive = history.kvGetSync<{ evidence: { receipt: unknown; admitted: BackendBootRecord } }>('runtime.recovery-history.' + review);
    expect(archive?.evidence.receipt).toEqual(receipt);
    expect(archive?.evidence.admitted).toEqual(JSON.parse(checkpointBytes.toString()));
    expect(await fs.readFile(held.reviewedRecovery!.checkpoint!)).toEqual(checkpointBytes);
  } finally { await journal.close(); }
});

it('does not treat a different owner or foreign controller as a reviewable baseline', async () => {
  const f = await fixture();
  const db = new DaemonStateStore(createNullLogger(), path.join(f.home, 'runtime/state.db')); stores.push(db);
  db.kvSetSync('runtime.activation', f.fence.activation);
  const ticket = await f.handoff.prepare(f.handoff.status().controller, 'foreign'); await f.handoff.commit(ticket);
  await expect(prepareReviewedBackendRecovery(f.checkpoint, f.home)).rejects.toThrow('original activation candidate grant');
  expect(fake.prepare).not.toHaveBeenCalled(); expect(fake.children).toHaveLength(0);
});

it.each([false, true])('waits for a quiet owner after a slow first certified observation, persistent activity=%s', async persistent => {
  const f = await fixture();
  const snapshot = fake.snapshot.getMockImplementation()!;
  const clock = Date.now.bind(Date);
  let elapsed = 0, restoredReads = 0;
  const now = vi.spyOn(Date, 'now').mockImplementation(() => clock() + elapsed);
  try {
    fake.snapshot.mockImplementation(async () => {
      const current = await snapshot();
      if (current.status.controller.epoch > f.fence.controller.epoch) {
        restoredReads++;
        if (restoredReads === 2 || (persistent && restoredReads > 2)) {
          elapsed += 16_000;
          current.status.inFlight = 1;
        }
      }
      return current;
    });
    if (persistent) {
      await expect(f.invoke()).rejects.toThrow('operations in flight');
      expect(f.instance.activation()?.reviewedRecovery?.phase).toBe('unconfirmed');
    } else {
      await expect(f.invoke()).resolves.toMatchObject({ epoch: f.fence.controller.epoch + 1 });
      expect(f.instance.activation()).toBeNull();
    }
    expect(fake.prepare).toHaveBeenCalledOnce();
    expect(fake.children).toHaveLength(1);
  } finally { now.mockRestore(); }
});

it.each(['watch configuration', 'project configuration'])('still rejects genuine %s drift despite independent certificate property order', async variant => {
  const f = await fixture();
  const journal = new BackendRecoveryJournal(f.directory);
  try {
    const state = journal.read();
    if (state?.status !== 'invalid' || !state.previous) throw Error('Missing fixture certificate');
    const changed = structuredClone(state.previous);
    if (variant === 'watch configuration') changed.state.watchConfig.apps.push({ name: 'unreviewed-app', script: './other.js' });
    else changed.state.projects.reconciling = true;
    journal.publish(changed); journal.invalidate('Configuration changed before preparation');
  } finally { await journal.close(); }
  const db = new DaemonStateStore(createNullLogger(), path.join(f.home, 'runtime/state.db')); stores.push(db);
  db.kvSetSync('runtime.activation', f.fence.activation);
  await expect(prepareReviewedBackendRecovery(f.checkpoint, f.home)).rejects.toThrow('Certified project/configuration ownership differs');
  expect(fake.prepare).not.toHaveBeenCalled(); expect(fake.children).toHaveLength(0);
});

it('refuses reused or unknown retired PID identity without invoking a control socket', async () => {
  const f = await fixture();
  fake.native.mockReturnValue({ state: 'alive', identity: 'unrelated-process' });
  await expect(checkReviewedBackendRecovery(f.fence, { afterGuardianStop: true })).rejects.toThrow('lifetime changed');
  fake.native.mockReturnValue({ state: 'unknown' });
  await expect(f.invoke()).rejects.toThrow('absence is unconfirmed');
  expect(fake.prepare).not.toHaveBeenCalled(); expect(fake.children).toHaveLength(0);
});

it('inspects an interrupted preparation without changing its ticket, grant or activation', async () => {
  const f = await failedActivation('prepared');
  const before = f.instance.activation();
  const { ticket } = f.boot.state;
  const report = await inspectInterruptedActivation(f.checkpoint, f.home);
  expect(report).toMatchObject({
    previousProcess: 'dead', markedPid: null, phase: 'prepared', writer: 'previous', durable: true,
    originalTicket: true, inventoryMatches: false, held: false,
    matches: { controller: true, runtime: true, backend: true, configuration: true, registry: true,
      checkpoint: true, certifiedInventory: true, certifiedState: true },
  });
  expect(JSON.stringify(report)).not.toContain(f.home);
  expect(f.instance.activation()).toEqual(before);
  expect(f.handoff.status()).toMatchObject({ phase: 'prepared', controller: ticket.from, pending: ticket });
  expect(fake.cancel).not.toHaveBeenCalled();
  expect(fake.prepare).not.toHaveBeenCalled();
});

it.each(['before review', 'after review'])('rejects a second reason recorded %s for a prepared shutdown', async when => {
  const reviewed = when === 'after review' ? await fixture('prepared') : null;
  const f = reviewed ?? await failedActivation('prepared');
  const before = f.handoff.status();
  const journal = new BackendRecoveryJournal(f.directory);
  try {
    expect(journal.read()).toMatchObject({ status: 'invalid', previousCertifiedAt: expect.any(String),
      reasons: ['Explicit application shutdown or backend replacement'] });
    journal.invalidate('other reason');
    expect(journal.read()).toMatchObject({ reasons: [BACKEND_SHUTDOWN_INVALIDATION, 'other reason'] });
  } finally { await journal.close(); }
  const review = reviewed ? reviewed.invoke() : prepareReviewedBackendRecovery(f.checkpoint, f.home);
  await expect(review).rejects.toThrow('isolated shutdown invalidation');
  expect(f.handoff.status()).toEqual(before);
  expect(fake.cancel).not.toHaveBeenCalled();
  expect(fake.prepare).not.toHaveBeenCalled();
  expect(fake.children).toHaveLength(0);
});

it.each(['previousCertifiedAt', 'reasons', 'additionalReasons'])('requires complete shutdown history for a prepared source: %s', async field => {
  const f = await failedActivation('prepared');
  const journal = new DaemonStateStore(createNullLogger(), path.join(f.directory, 'recovery.db'));
  stores.push(journal);
  const saved = journal.kvGetSync<Record<string, unknown>>('backend.recovery')!;
  if (field === 'additionalReasons') saved[field] = true;
  else delete saved[field];
  journal.kvSetSync('backend.recovery', saved);
  await expect(prepareReviewedBackendRecovery(f.checkpoint, f.home)).rejects.toThrow('isolated shutdown invalidation');
  expect(f.handoff.status()).toMatchObject({ phase: 'prepared', pending: f.boot.state.ticket });
  expect(fake.cancel).not.toHaveBeenCalled();
  expect(fake.prepare).not.toHaveBeenCalled();
});

it('leaves the original ticket and hold untouched when native adoption refuses the checkpoint', async () => {
  const f = await fixture('prepared');
  const before = f.instance.activation();
  const pending = f.handoff.status();
  fake.adoption.mockRejectedValueOnce(Error('Incompatible native backend'));
  await expect(f.invoke()).rejects.toThrow('Incompatible native backend');
  expect(fake.adoption).toHaveBeenCalledWith(fake.artifact, f.boot);
  expect(f.instance.activation()).toEqual(before);
  expect(f.handoff.status()).toEqual(pending);
  expect(fake.cancel).not.toHaveBeenCalled();
  expect(fake.prepare).not.toHaveBeenCalled();
  expect(fake.children).toHaveLength(0);
});

it('checks the prepared grant, journal and native owner across adoption without requiring the unloaded guardian', async () => {
  const f = await fixture('prepared');
  const source = { pid: f.plan.guardianPid, file: f.plan.unit.file, body: f.plan.unit.before };
  fake.loaded.mockReturnValue(false);
  fake.jobPid.mockImplementation(async (_config, role) => {
    if (role !== 'owner') throw Error('Guardian is not loaded');
    return process.pid;
  });
  const inspect = () => checkPreparedSourceAdoption(f.fence, fake.artifact!, source);
  const original = f.handoff.status();
  await inspect();
  expect(fake.loaded).toHaveBeenCalledWith({ scope: 'user', name: f.plan.before.backend.label, file: source.file, body: source.body });
  expect(fake.adoption).toHaveBeenCalledWith(fake.artifact, f.boot);
  // Ordinary checks may not reuse the exceptional gap between the OS jobs.
  await expect(checkReviewedBackendRecovery(f.fence)).rejects.toThrow('Guardian is not loaded');
  fake.loaded.mockReturnValueOnce({ state: 'waiting' });
  await expect(inspect()).rejects.toThrow('must both be absent');
  fake.proof.mockResolvedValueOnce({ lifetime: 'different-owner' });
  await expect(inspect()).rejects.toThrow('native owner');
  const snapshot = fake.snapshot.getMockImplementation()!;
  fake.adoption.mockImplementationOnce(async () => {
    fake.snapshot.mockImplementation(async () => ({ ...await snapshot(), watchEnabled: true }));
  });
  await expect(inspect()).rejects.toThrow('watch registration');
  fake.snapshot.mockImplementation(snapshot);
  fake.adoption.mockImplementationOnce(async () => {
    fake.snapshot.mockImplementation(async () => {
      const value = await snapshot();
      return { ...value, status: { ...value.status, pending: null } };
    });
  });
  await expect(inspect()).rejects.toThrow('ticket changed');
  expect(f.handoff.status()).toEqual(original);
  expect(f.instance.activation()?.reviewedRecovery?.phase).toBe('held');
  expect(fake.cancel).not.toHaveBeenCalled();
  expect(fake.prepare).not.toHaveBeenCalled();
});

it('aborts only the reviewed preparation under the hold, then observes the idle source before a fresh handoff', async () => {
  const f = await fixture('prepared');
  const original = await fs.readFile(f.checkpoint);
  const { ticket } = f.boot.state;
  expect(f.fence).toMatchObject({ preparedSource: true, controller: ticket.from, pending: ticket, retiredBackendLifetime: null });
  expect(f.fence.activation.previous).toBe(f.fence.selection.current);
  expect(f.fence.activation.candidate).not.toBe(f.fence.activation.previous);
  expect(f.fence.inventoryDigest).not.toBe(f.boot.state.executionInventory);
  expect(fake.cancel).not.toHaveBeenCalled();
  const snapshot = fake.snapshot.getMockImplementation()!;
  let observedIdle = false;
  let plannedController: string | undefined;
  fake.snapshot.mockImplementation(async () => {
    const view: ExecutionSnapshot = await snapshot();
    if (view.status.phase === 'active' && view.status.pending === null) {
      expect(view.status.controller).toEqual(ticket.from);
      expect(view.status.inFlight).toBe(0);
      observedIdle = true;
    }
    return view;
  });
  fake.cancel.mockImplementationOnce(async (pending: HandoffTicket) => {
    expect(fake.adoption).toHaveBeenCalledWith(fake.artifact, f.boot);
    const hold = f.instance.activation()?.reviewedRecovery;
    expect(hold).toMatchObject({ planId: f.plan.id, phase: 'applying', controllerId: expect.any(String) });
    plannedController = hold!.controllerId;
    expect(pending).toEqual(ticket);
    f.handoff.abort(pending.from, pending);
  });
  const prepare = fake.prepare.getMockImplementation()!;
  fake.prepare.mockImplementationOnce(async (grant: ControllerGrant, candidate: string) => {
    expect(observedIdle).toBe(true);
    expect(grant).toEqual(ticket.from);
    expect(candidate).toBe(plannedController);
    expect(candidate).not.toBe(ticket.to.controllerId);
    expect(f.instance.activation()?.reviewedRecovery).toMatchObject({ phase: 'applying', controllerId: candidate });
    return prepare(grant, candidate);
  });
  const result = await f.invoke();
  const next = JSON.parse(await fs.readFile(result.checkpoint, 'utf8')) as BackendBootRecord;
  expect(next.state.ticket.id).not.toBe(ticket.id);
  expect(next.state.ticket.from).toEqual(ticket.from);
  expect(next.state.ticket.to.controllerId).toBe(plannedController);
  expect(next.state.ticket.to.epoch).toBe(ticket.from.epoch + 1);
  expect(next.state.executionInventory).toBe(f.fence.inventoryDigest);
  expect(next.configuration).toEqual({ registryDigest: f.fence.registryDigest,
    sha256: backendConfigurationDigest(next, f.fence.registryDigest) });
  expect(await fs.readFile(f.checkpoint)).toEqual(original);
  expect(f.handoff.status()).toMatchObject({ phase: 'active', controller: next.state.ticket.to, pending: next.state.ticket });
  expect(f.instance.activation()).toBeNull();
  expect(f.instance.selection()?.current).toBe(f.fence.activation.previous);
  expect(fake.cancel).toHaveBeenCalledTimes(1);
  expect(fake.prepare).toHaveBeenCalledTimes(1);
  expect(fake.children).toHaveLength(1);
});

it.each(['unknown PID', 'stale marker', 'missing configuration', 'changed digest', 'registry', 'certificate', 'ticket'])
('refuses an uncommitted handoff with conflicting %s before authorizing cancellation', async conflict => {
  const f = await failedActivation('prepared');
  const { ticket } = f.boot.state;
  if (conflict === 'unknown PID') fake.native.mockReturnValue({ state: 'unknown' });
  if (conflict === 'stale marker') await fs.writeFile(f.boot.daemonConfig.pidFile, String(f.boot.previousPid));
  if (conflict === 'missing configuration') delete f.boot.configuration;
  if (conflict === 'changed digest') f.boot.configuration!.sha256 = '0'.repeat(64);
  if (conflict === 'registry') f.boot.configuration!.registryDigest = '1'.repeat(64);
  if (conflict === 'certificate') {
    // A self-consistent replacement digest cannot contradict the certified writer.
    f.boot.environment['NEW'] = 'changed';
    f.boot.configuration!.sha256 = backendConfigurationDigest(f.boot, f.registryDigest);
  }
  if (conflict === 'ticket') {
    f.handoff.abort(ticket.from, ticket);
    await f.handoff.prepare(ticket.from, ticket.to.controllerId);
  }
  await writePrivateRecord(f.checkpoint, f.boot);
  const before = f.handoff.status();
  await expect(prepareReviewedBackendRecovery(f.checkpoint, f.home)).rejects.toThrow();
  expect(f.handoff.status()).toEqual(before);
  expect(fake.cancel).not.toHaveBeenCalled();
  expect(fake.prepare).not.toHaveBeenCalled();
  expect(fake.children).toHaveLength(0);
});

it.each(['ticket', 'native owner lifetime', 'inventory', 'daemon marker', 'watch'])('keeps the prepared hold on %s drift before cancellation', async drift => {
  const f = await fixture('prepared');
  const { ticket } = f.boot.state;
  if (drift === 'ticket') {
    f.handoff.abort(ticket.from, ticket);
    await f.handoff.prepare(ticket.from, ticket.to.controllerId);
  }
  if (drift === 'native owner lifetime') fake.proof.mockResolvedValue({ lifetime: 'another-lifetime' });
  if (drift === 'inventory') f.changeInventory();
  if (drift === 'daemon marker') await fs.writeFile(f.boot.daemonConfig.pidFile, String(f.boot.previousPid));
  if (drift === 'watch') {
    const snapshot = fake.snapshot.getMockImplementation()!;
    fake.snapshot.mockImplementation(async () => ({ ...await snapshot(), watchEnabled: true }));
  }
  const before = f.handoff.status();
  await expect(f.invoke()).rejects.toThrow();
  expect(f.instance.activation()?.reviewedRecovery?.phase).toBe('held');
  expect(f.handoff.status()).toEqual(before);
  expect(fake.cancel).not.toHaveBeenCalled();
  expect(fake.prepare).not.toHaveBeenCalled();
  expect(fake.children).toHaveLength(0);
});

it.each(['generation', 'offline', 'missing generation'])('rechecks %s even when the owner inventory digest is unchanged', async drift => {
  const f = await failedActivation('prepared');
  const snapshot = fake.snapshot.getMockImplementation()!;
  const info = { name: 'sample/dev/api', pid: 1234, restarts: 0, status: 'online', generation: 'first' };
  fake.snapshot.mockImplementation(async () => ({ ...await snapshot(),
    apps: [{ info: { ...info }, startedAt: 1, children: [], pools: [] }] }));
  const fence = await prepareReviewedBackendRecovery(f.checkpoint, f.home);
  if (drift === 'offline') info.status = 'stopped';
  else info.generation = drift === 'generation' ? 'second' : '';
  await expect(checkReviewedBackendRecovery(fence)).rejects.toThrow(/generation/);
  expect(fake.cancel).not.toHaveBeenCalled();
  expect(fake.prepare).not.toHaveBeenCalled();
});

it.each(['lost reply', 'inventory', 'another preparation', 'another grant'])('does not retry or prepare a successor after abort with %s', async outcome => {
  const f = await fixture('prepared');
  const { ticket } = f.boot.state;
  fake.cancel.mockImplementationOnce(async (pending: HandoffTicket) => {
    f.handoff.abort(pending.from, pending);
    if (outcome === 'lost reply') throw Error('Lost abort acknowledgement');
    if (outcome === 'inventory') f.changeInventory();
    if (outcome === 'another preparation' || outcome === 'another grant') {
      const other = await f.handoff.prepare(ticket.from, 'other');
      if (outcome === 'another grant') await f.handoff.commit(other);
    }
  });
  await expect(f.invoke()).rejects.toThrow();
  expect(f.instance.activation()?.reviewedRecovery?.phase).toBe('unconfirmed');
  expect(f.instance.selection()).toEqual(f.fence.selection);
  const after = f.handoff.status();
  if (outcome === 'another preparation') expect(after.pending?.to.controllerId).toBe('other');
  if (outcome === 'another grant') expect(after.controller.controllerId).toBe('other');
  expect(await inspectInterruptedActivation(f.checkpoint, f.home)).toMatchObject({
    held: true, durable: true, preparationOutcome: outcome === 'lost reply' || outcome === 'inventory' ? 'source-active' : 'unconfirmed',
  });
  await expect(f.invoke()).rejects.toThrow('earlier attempt');
  expect(f.handoff.status()).toEqual(after);
  expect(fake.cancel).toHaveBeenCalledExactlyOnceWith(ticket);
  expect(fake.prepare).not.toHaveBeenCalled();
  expect(fake.children).toHaveLength(0);
});

it.each(['original-prepared', 'replacement-prepared'])('inspects %s after a lost acknowledgement without resubmission', async outcome => {
  const f = await fixture('prepared');
  const original = f.boot.state.ticket;
  if (outcome === 'original-prepared') fake.cancel.mockRejectedValueOnce(Error('No abort acknowledgement'));
  else fake.prepare.mockImplementationOnce(async (grant: ControllerGrant, candidate: string) => {
    await f.handoff.prepare(grant, candidate);
    throw Error('No prepare acknowledgement');
  });
  await expect(f.invoke()).rejects.toThrow(/acknowledgement/);
  const after = f.handoff.status();
  const hold = f.instance.activation()?.reviewedRecovery;
  expect(hold).toMatchObject({ phase: 'unconfirmed', controllerId: expect.any(String) });
  expect(hold?.checkpoint).toBeUndefined();
  expect(after.pending?.to.controllerId).toBe(outcome === 'original-prepared' ? original.to.controllerId : hold!.controllerId);
  expect(await inspectInterruptedActivation(f.checkpoint, f.home)).toMatchObject({
    held: true, durable: true, phase: 'prepared', writer: 'previous',
    preparationOutcome: outcome, originalTicket: outcome === 'original-prepared',
  });
  await expect(f.invoke()).rejects.toThrow('earlier attempt');
  expect(f.handoff.status()).toEqual(after);
  expect(f.instance.activation()?.reviewedRecovery).toEqual(hold);
  expect(fake.cancel).toHaveBeenCalledExactlyOnceWith(original);
  expect(fake.prepare).toHaveBeenCalledTimes(outcome === 'original-prepared' ? 0 : 1);
  expect(fake.children).toHaveLength(0);
});

it.each(['original ticket', 'foreign candidate', 'wrong epoch'])('never cancels an unverified prepare response: %s', async reply => {
  const f = await fixture('prepared');
  const original = f.boot.state.ticket;
  fake.prepare.mockImplementationOnce(async (grant: ControllerGrant, candidate: string) => {
    if (reply === 'original ticket') return { ticket: original, snapshot: await fake.snapshot() };
    const ticket = await f.handoff.prepare(grant, reply === 'foreign candidate' ? 'foreign' : candidate);
    if (reply === 'wrong epoch') ticket.to.epoch++;
    return { ticket, snapshot: await fake.snapshot() };
  });
  await expect(f.invoke()).rejects.toThrow();
  expect(fake.cancel).toHaveBeenCalledExactlyOnceWith(original);
  expect(fake.prepare).toHaveBeenCalledTimes(1);
  expect(fake.children).toHaveLength(0);
  expect(f.instance.activation()?.reviewedRecovery?.phase).toBe('unconfirmed');
  expect(f.handoff.status().controller).toEqual(original.from);
  if (reply === 'foreign candidate') expect(f.handoff.status().pending?.to.controllerId).toBe('foreign');
});

it('refuses a prepared-source confirmation with a different environment even when the new grant matches', async () => {
  const f = await fixture('prepared');
  fake.certificate.mockImplementationOnce(async (record: BackendRecoveryRecord) => ({
    ...record, environment: { ...record.environment, EXTRA: 'unexpected-environment' },
  }));
  await expect(f.invoke()).rejects.toThrow('different writer, registry, runtime, execution inventory or configuration');
  const facts = await inspectHeldBackendRecovery(f.instance);
  expect(facts).toMatchObject({ durableGrantMatches: true, writerMatches: true, registryMatches: true,
    certificate: 'ready', environmentMatches: false, projectState: 'unconfirmed', currentStateReview: null });
  expect(JSON.stringify(facts)).not.toContain('unexpected-environment');
  expect(f.instance.activation()?.reviewedRecovery?.phase).toBe('unconfirmed');
  expect(fake.cancel).toHaveBeenCalledExactlyOnceWith(f.boot.state.ticket);
  expect(fake.prepare).toHaveBeenCalledOnce();
  expect(fake.children).toHaveLength(1);
});

it('keeps the admitted successor inspectable if a worker rotates after a prepared-source recovery', async () => {
  const f = await fixture('prepared');
  fake.unchanged.mockImplementation(async () => {
    if (fake.children.length) f.changeInventory();
  });
  await expect(f.invoke()).rejects.toThrow('inventory changed');
  expect(f.instance.activation()?.reviewedRecovery?.phase).toBe('unconfirmed');
  expect(await inspectHeldBackendRecovery(f.instance)).toMatchObject({
    admittedEpoch: f.boot.state.ticket.from.epoch + 1, durableGrantMatches: true, writerMatches: true,
    registryMatches: true, certificate: 'ready', projectState: 'certified',
  });
  expect(fake.cancel).toHaveBeenCalledExactlyOnceWith(f.boot.state.ticket);
  expect(fake.children).toHaveLength(1);
});

async function exitedSource() {
  const f = await fixture('prepared');
  fake.unchanged.mockImplementation(async () => {
    if (fake.children.length) throw Error('lost final confirmation');
  });
  await expect(f.invoke()).rejects.toThrow('lost final confirmation');
  fake.unchanged.mockResolvedValue(undefined);
  expect(fake.children[0]!.signalCode).not.toBeNull();
  fake.jobPid.mockResolvedValue(999990);
  fake.native.mockImplementation((pid: number) => pid === 999990 ?
    { state: 'alive', identity: 'guardian' } : { state: 'dead' });
  return f;
}

it('hands a newly reviewed checkpoint to normal supervision and keeps both original records', async () => {
  const f = await exitedSource();
  const held = f.instance.activation()!;
  const files = [f.checkpoint, held.reviewedRecovery!.checkpoint!, f.file];
  const originals = await Promise.all(files.map(file => fs.readFile(file)));
  const before = f.handoff.status();
  const review = await inspectCertifiedSource(f.instance);
  expect(f.instance.activation()).toEqual(held);
  expect(review.epoch).toBe(before.controller.epoch);
  expect(review.review).toEqual((await inspectCertifiedSource(f.instance)).review);
  const decision = await resumeCertifiedSource(f.instance, review.review);
  const next = f.instance.activation()!;
  expect(next).toEqual({ previous: held.previous, candidate: held.previous,
    checkpoint: decision.checkpoint, startedAt: decision.acceptedAt });
  expect(f.instance.selection()).toEqual(f.fence.selection);
  const input = JSON.parse(await fs.readFile(next.checkpoint, 'utf8')) as BackendBootRecord;
  expect(input.previousPid).toBe(fake.children[0]!.pid);
  expect(input.state.ticket).toEqual(before.pending);
  expect(input.configuration?.sha256).toBe(backendConfigurationDigest(input, f.fence.registryDigest));
  expect(await Promise.all(files.map(file => fs.readFile(file)))).toEqual(originals);
  await expect(resumeCertifiedSource(f.instance, review.review)).rejects.toThrow('unconfirmed');
  expect(f.handoff.status()).toEqual(before);
  expect(fake.children).toHaveLength(1);
  expect(fake.prepare).toHaveBeenCalledOnce();
  // Exercise the actual supervisor-side recovery routine. The only child
  // launched here is the isolated IPC test process from failedActivation().
  fake.config = undefined;
  const { recoverBackend } = await import('../../src/daemon/backend-upgrade.js');
  const result = await recoverBackend(next.checkpoint);
  expect(result.epoch).toBe(review.epoch + 1);
  expect(result.ownerPid).toBe(review.ownerPid);
  expect(fake.children).toHaveLength(2);
  expect(f.instance.activation()).toBeNull();
  expect(f.instance.selection()?.current).toEqual(held.previous);
  expect(f.instance.selection()?.revision).toBe(f.fence.selection.revision + 1);
});

it.each(['inventory', 'watch', 'PID', 'unknown PID', 'wrong digest', 'native', 'guardian', 'ticket', 'marker'])
('retains the unconfirmed activation on a changed certified source: %s', async scenario => {
  const f = await exitedSource();
  const held = f.instance.activation();
  const before = f.handoff.status();
  const prior = fake.snapshot.getMockImplementation()!;
  const { review } = await inspectCertifiedSource(f.instance);
  if (scenario === 'inventory') fake.adoption.mockImplementationOnce(() => f.changeInventory());
  if (scenario === 'watch') fake.snapshot.mockImplementation(async () => ({ ...await prior(), watchEnabled: true }));
  if (scenario === 'PID' || scenario === 'unknown PID') fake.native.mockReturnValue({ state: scenario === 'PID' ? 'alive' : 'unknown' });
  if (scenario === 'native') fake.adoption.mockRejectedValueOnce(Error('native drift'));
  if (scenario === 'guardian') fake.jobPid.mockResolvedValueOnce(f.plan.guardianPid);
  if (scenario === 'marker') await fs.writeFile(f.boot.daemonConfig.pidFile, '999991');
  if (scenario === 'ticket') fake.snapshot.mockImplementation(async () => ({ ...await prior(), status: { ...before, pending: null } }));
  await expect(resumeCertifiedSource(f.instance, scenario === 'wrong digest' ? '0'.repeat(64) : review)).rejects.toThrow();
  expect(f.instance.activation()).toEqual(held);
  expect(f.handoff.status()).toEqual(before);
  expect(fake.children).toHaveLength(1);
});

type HandoffInfrastructure = NonNullable<BackendBootRecord['state']['infrastructure']>;

function observedDatabase(): HandoffInfrastructure {
  const database = { name: 'database', image: 'postgres', ports: [], environment: {}, volumes: [], labels: {}, restart: 'unless-stopped' };
  const at = '2026-01-01T00:00:00.000Z';
  return {
    config: {}, normalizedServices: {}, containers: [database], controlPlaneContainer: { ...database, name: 'control' },
    usingGlobalOmnitronPg: false, needsControlPlaneDatabase: false, monitoring: true, janitorNetworks: [],
    nativeState: { protocol: 1 }, unhealthyTicks: [], restartBackoff: [],
    state: { ready: true, lastReconciled: at, services: { database: {
      name: database.name, image: database.image, containerId: '1'.repeat(64), status: 'running',
      startedAt: at, health: 'healthy', healthCheck: { exitCode: 0, completedAt: at },
    } } },
  };
}

it.each(['healthy tick', 'earlier check', 'earlier reconciliation', 'removed check', 'exit code', 'readiness',
  'preservation issue', 'container', 'startedAt', 'failure counter', 'backoff', 'definition', 'committed grant'])
('limits health observation changes to prepared-source recovery: %s', async change => {
  const f = await failedActivation(change === 'committed grant' ? 'committed' : 'prepared');
  const journal = new BackendRecoveryJournal(f.directory);
  try {
    const state = journal.read();
    if (state?.status !== 'invalid' || !state.previous) throw Error('Expected the previous certified writer');
    const before = state.previous;
    before.state.infrastructure = observedDatabase();
    before.state.projects.infrastructure = [{ key: 'sample/dev', infrastructure: observedDatabase(),
      allocation: { servicePorts: {}, postgresPort: 5432, redisPort: 6379, redisDbStart: 0, redisDbEnd: 4,
        minioPort: 9000, minioConsolePort: 9001, containerPrefix: 'sample-dev' } }];
    before.state.infrastructure.state.preservationIssues = [];
    journal.publish(before);
    journal.invalidate(change === 'committed grant' ? 'Retired writer' : BACKEND_SHUTDOWN_INVALIDATION);
    f.boot.state.infrastructure = structuredClone(before.state.infrastructure);
    f.boot.state.projects.infrastructure = structuredClone(before.state.projects.infrastructure);
  } finally { await journal.close(); }

  const later = '2026-01-01T00:00:10.000Z', earlier = '2025-12-31T23:59:59.000Z';
  const host = f.boot.state.infrastructure;
  const stack = f.boot.state.projects.infrastructure[0]!.infrastructure;
  for (const scope of [host, stack]) {
    scope.state.lastReconciled = later;
    scope.state.services['database']!.healthCheck!.completedAt = later;
  }
  delete host.state.preservationIssues;
  stack.state.preservationIssues = [];
  const service = stack.state.services['database']!;
  if (change === 'earlier check') service.healthCheck!.completedAt = earlier;
  if (change === 'earlier reconciliation') host.state.lastReconciled = earlier;
  if (change === 'removed check') delete service.healthCheck;
  if (change === 'exit code') service.healthCheck!.exitCode = 1;
  if (change === 'readiness') host.state.ready = false;
  if (change === 'preservation issue') stack.state.preservationIssues.push({
    code: 'identity', state: 'blocked', resource: 'database', message: 'Unverified container',
  });
  if (change === 'container') service.containerId = '2'.repeat(64);
  if (change === 'startedAt') service.startedAt = later;
  if (change === 'failure counter') stack.unhealthyTicks.push(['database', 1]);
  if (change === 'backoff') stack.restartBackoff.push(['database', { failures: 1, nextAttemptAt: 123 }]);
  if (change === 'definition') host.containers[0]!.image = 'other';
  f.boot.configuration = { registryDigest: f.registryDigest, sha256: backendConfigurationDigest(f.boot, f.registryDigest) };
  await writePrivateRecord(f.checkpoint, f.boot);
  const review = prepareReviewedBackendRecovery(f.checkpoint, f.home);
  if (change === 'healthy tick') await expect(review).resolves.toMatchObject({ preparedSource: true });
  else await expect(review).rejects.toThrow(/configuration|ownership/);
  expect(fake.cancel).not.toHaveBeenCalled();
  expect(fake.prepare).not.toHaveBeenCalled();
});
