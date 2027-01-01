import 'reflect-metadata';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { writePrivateRecord } from '../../src/daemon/execution-journal.js';
import { captureBootstrapMetadata } from '../../src/project/bootstrap-metadata.js';
import { ProjectService } from '../../src/services/project.service.js';
import { DEFAULT_ECOSYSTEM } from '../../src/config/defaults.js';
import { createSystemPairAdmission } from '../../src/daemon/system-pair-admission.js';
import { assertSystemPairStop, reviewSystemPairStack, systemPairInventory } from '../../src/daemon/system-pair-update-observation.js';
import { stackDefinitionFingerprint } from '../../src/project/node-stack-stop.js';
import { stackStopReview } from '../../src/project/stack-stop-review.js';
import { readInstalledReleaseReceipt, writeInstalledReleaseReceipt, type InstalledReleaseReceipt } from '../../src/release/installed-origin.js';
import { captureManagedReceipts, indexManagedRestart, matchesManagedRestart, verifyManagedBoot } from '../../src/release/managed-restart.js';
import { releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { targetRuntime } from '../../src/release/target-runtime.js';
import type { RuntimeUpdateStatusObservation } from '../../src/shared/dto/runtime-update.js';
import { fixture, sha } from './system-pair-fixture.js';

vi.mock('../../src/daemon/managed-runtime.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/daemon/managed-runtime.js')>(),
  readManagedRuntime: async (instance: string) => ({ scope: 'user', cwd: path.join(instance, 'managed') }),
}));
vi.mock('../../src/daemon/startup-config.js', () => ({
  loadRegisteredStartupEcosystem: async () => ({ ...DEFAULT_ECOSYSTEM, apps: [] }),
}));

let home: string;
beforeEach(async () => {
  home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'managed-restart-')));
});
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

const scope = { project: 'example-0', stack: 'deployed' }, origin = { ...scope, stack: 'production' };
const key = 'example-0/deployed', handle = key + '/api';
const definition = { type: 'local' as const, infrastructureOwnership: 'controller' as const, managedOrigin: origin, apps: ['api'] };
const release = { id: 'fixture', manifestSha256: sha('d') };

async function allocation() {
  const host = fixture(home, 1);
  const { plan, live, configuration } = host;
  for (const identity of [plan.before, live]) {
    identity.backend = plan.target.artifact;
    identity.backendCommit = plan.target.commit;
    identity.scope = 'user';
  }
  const root = path.join(home, 'applications/api/v1');
  await fs.mkdir(root, { recursive: true });
  const entry = { name: 'api', releaseRoot: root, cwd: root, bootstrap: path.join(root, 'entry.js') };
  await fs.writeFile(entry.bootstrap, 'export default 1;');
  const launch = { ...entry, name: handle };
  const target = await targetRuntime();
  const owner = (id: string) => ({ target, root: path.join(home, 'runtime/releases', id, 'packages/0'),
    executable: path.join(home, 'runtime/releases', id, 'node'), commit: id.slice(0, 40) });
  const previous = owner(plan.before.owner), next = owner(plan.target.artifact);
  const application = { name: 'api', artifactSha256: sha('f'), treeSha256: await releaseTreeDigest(root) };
  const receipt: InstalledReleaseReceipt = {
    version: 2, root, nodeOptions: '', ownerPackage: previous.root, target,
    treeSha256: application.treeSha256,
    origin: { app: 'api', releaseId: release.id, manifestSha256: release.manifestSha256, artifactBytes: 17,
      artifactSha256: application.artifactSha256, frameworkCommit: 'd'.repeat(40),
      runtimeOrigin: { projectCommit: 'e'.repeat(40), producerApp: 'api',
        consumer: { releaseId: release.id, manifestSha256: release.manifestSha256, app: 'api' },
        entry: { relativeFile: 'entry.js', mode: 'bootstrap' } } },
    installedFrameworkCommit: 'd'.repeat(40), frameworkContentUnchanged: true, artifactPayloadUnchanged: true,
  };
  await writeInstalledReleaseReceipt(root, receipt);
  const managed = { origin, release, applications: [application] };
  const stack = plan.stacks[0]!;
  Object.assign(stack, scope, { runtimeScope: scope, managedOrigin: origin });
  stack.apps[0]!.handleKey = handle;
  const saved = configuration.stacks[0]!;
  Object.assign(saved, scope, { definition, selection: null, entries: [entry], launches: [launch] });
  Object.assign(saved.review, scope, { targets: [{ node: 'local', applicationOnly: true }], selection: { workingTree: true } });
  Object.assign(configuration.projects[0]![1].config, { stacks: { deployed: definition }, apps: [entry] });
  const fingerprint = stackDefinitionFingerprint([scope.project, scope.stack, definition, [entry]]);
  plan.systemPair!.userStops = [{ stack: key, revision: 10, definitionSha256: fingerprint, digest: sha('5'), managed }];
  const admission = createSystemPairAdmission(host.control, 'user');
  return { ...host, root, saved, entry, launch, receipt, previous, next, managed, stack, fingerprint, admission };
}

it('binds both source and runtime in the stop digest, plus both copies of each verified launch', async () => {
  const { stack, saved, managed, fingerprint, plan } = await allocation();
  const evidence = { state: 'confirmed', basis: 'verified-launch', launchId: 'worker-0', observedAt: new Date().toISOString(),
    releaseId: release.id, manifestSha256: release.manifestSha256, ...managed.applications[0]! };
  const app = { ...stack.apps[0], release: evidence };
  const status = { execution: { connection: { status: 'connected' } }, appsTotal: 1, appsOnline: 1,
    apps: [{ ...app, name: handle, release: { ...evidence } }] } as unknown as RuntimeUpdateStatusObservation;
  const registry = { name: scope.project, path: stack.path, enabledStacks: ['deployed'], totalStacks: 1 };
  const input = { ...stack, name: scope.stack, type: 'local', config: definition, apps: [app] };
  const call = async <T>(args: readonly string[]) => (args[0] === 'project' ? { online: true, projects: [registry] } :
    [{ project: scope.project, path: stack.path, stacks: [input] }]) as T;
  const inspect = () => systemPairInventory(status, call, new Map([[key, { managed }]]));
  await expect(systemPairInventory(status, call)).rejects.toThrow('deployment controller');
  const current = (await inspect()).targets[0]!;
  expect(current.selection).toEqual(stack.selection);
  const stop = (source: typeof origin) => stackStopReview(scope, [{ node: 'local', inventory: {
    ...source, protocol: 1, applications: true, keepInfrastructure: true, definition: fingerprint, containers: [],
    execution: { ...scope, phase: 'running', revision: 10, apps: [{ name: handle, generation: 'worker-0' }] },
  } }], true);
  expect(() => assertSystemPairStop(current, fingerprint, plan.infrastructure, stop(origin))).not.toThrow();
  expect(() => assertSystemPairStop(current, fingerprint, plan.infrastructure, stop(scope))).toThrow('active generations');
  expect(reviewSystemPairStack(current, saved.review, plan.infrastructure).startReview).toBe(sha('6'));
  expect(() => reviewSystemPairStack(current, { ...saved.review, targets: [{ node: 'local' }] }, plan.infrastructure))
    .toThrow('preserved local release');
  Object.assign(status.apps[0]!.release!, { treeSha256: sha('a') });
  await expect(inspect()).rejects.toThrow('managed launch');
  Object.assign(status.apps[0]!.release!, evidence);
  evidence.artifactSha256 = sha('b');
  await expect(inspect()).rejects.toThrow('managed launch');
  input.config = { ...definition, managedOrigin: { ...origin, stack: 'other' } };
  await expect(inspect()).rejects.toThrow('controller allocation');
});

it('admits the exact installed user release and keeps the physical receipt reversible', async () => {
  const { plan, saved, managed, previous, next, admission, receipt, journal, launch, control, root } = await allocation();
  saved.managedReceipts = await captureManagedReceipts(saved, managed, previous);
  const reviewed = await admission.review(plan);
  expect(control.runtimeRestartReview).toHaveBeenCalledWith({ stacks: [{ ...scope, managed }] });
  const digest = await journal(reviewed);
  await admission.admit(reviewed, digest);
  expect(control.runtimeRestartPrepare).toHaveBeenCalledWith(expect.objectContaining({ stacks: [{ ...scope, managed }] }));
  await indexManagedRestart(reviewed, digest);
  const permitted = () => matchesManagedRestart(next.root, launch, receipt);
  expect(await permitted()).toBe(false);
  await journal(reviewed, 'starting');
  await expect(verifyManagedBoot(home, digest, saved, next)).resolves.toBeUndefined();
  expect(await permitted()).toBe(true);
  expect(await matchesManagedRestart(next.root, { ...launch, env: { A: 'new' } }, receipt)).toBe(false);
  expect(await matchesManagedRestart(next.root, launch, { ...receipt, ownerPackage: '/another' })).toBe(false);
  expect(await matchesManagedRestart(previous.root, launch, receipt)).toBe(false);
  await journal(reviewed, 'restoring');
  expect(await permitted()).toBe(false);
  await expect(verifyManagedBoot(home, digest, saved, previous)).resolves.toBeUndefined();
  expect(await readInstalledReleaseReceipt(root)).toEqual(receipt);
  await journal(reviewed, 'rolled-back');
  expect(await permitted()).toBe(false);
});

it('allows observation after a lost response, then only an accepted receipt survives the next maintenance window', async () => {
  const { plan, saved, managed, previous, next, admission, receipt, journal, launch, directory, stack } = await allocation();
  saved.managedReceipts = await captureManagedReceipts(saved, managed, previous);
  const approved = await admission.review(plan);
  const digest = await journal(approved);
  await indexManagedRestart(approved, digest);
  const at = new Date().toISOString();
  const current = path.join(directory, 'current.json');
  const record = { protocol: 1, digest, plan: approved, phaseEnteredAt: { starting: at }, updatedAt: at };
  await writePrivateRecord(current, { ...record, phase: 'recovery-required' });
  expect(await matchesManagedRestart(next.root, launch, receipt)).toBe(false);
  await expect(captureManagedReceipts(saved, managed, next)).resolves.toEqual(saved.managedReceipts);
  const acceptance = { owner: plan.target.artifact, guardian: plan.target.artifact, backend: plan.target.artifact,
    ownerId: 'replacement', stacks: [{ ...scope, selection: stack.selection,
      apps: [{ handleKey: handle, generation: 'worker-1', health: 'healthy', release }] }] };
  const history = path.join(directory, digest + '.json');
  await writePrivateRecord(history, { ...record, phase: 'starting' });
  await journal({ ...approved, target: { ...approved.target, artifact: sha('e') } });
  expect(await matchesManagedRestart(next.root, launch, receipt)).toBe(false);
  await writePrivateRecord(history, { ...record, phase: 'accepted', acceptance });
  expect(await matchesManagedRestart(next.root, launch, receipt)).toBe(true);
  acceptance.stacks[0]!.apps[0]!.generation = 'worker-0';
  await writePrivateRecord(history, { ...record, phase: 'accepted', acceptance });
  expect(await matchesManagedRestart(next.root, launch, receipt)).toBe(false);
});

it('uses the real application-only start review without creating a local selector or importing code', async () => {
  const { managed, previous, entry, launch, stack, saved } = await allocation();
  await fs.mkdir(path.join(home, 'data'));
  const logger = createNullLogger();
  const db = new DaemonStateStore(logger, path.join(home, 'data/daemon-state.db'));
  const actual = { ...launch, env: { OMNITRON_PROJECT: scope.project, OMNITRON_STACK: scope.stack, OMNITRON_STACK_TYPE: 'local' } };
  const owner = {
    getExecutionOwnerRuntime: async () => ({ ...previous, execution: { mode: 'resident', protocol: 1, ownerId: 'owner', pid: 21, epoch: 1 } }),
    getHandle: (name: string) => name === handle ? { entry: actual, status: 'online' } : undefined,
  };
  const service = new ProjectService(logger, owner as never, db);
  try {
    const config = { ...structuredClone(DEFAULT_ECOSYSTEM), apps: [entry], stacks: { deployed: definition } };
    Object.assign(service, { registry: { get: () => ({ path: stack.path, registeredAt: saved.registeredAt,
      name: scope.project, enabledStacks: ['deployed'] }), recoveryDigest: () => sha('a') } });
    service['configRegistry'].set(scope.project, { config, loadedAt: 1000 });
    service['bootstrapMetadata'].save(captureBootstrapMetadata(entry.bootstrap, entry.bootstrap, { requires: {} }));
    await expect(service.captureRuntimeRestart([scope])).rejects.toThrow('ownership');
    const captured = await service.captureRuntimeRestart([{ ...scope, managed }]);
    expect(captured.stacks[0]).toMatchObject({ selection: null, managedReceipts: { [handle]: expect.stringMatching(/^[a-f0-9]{64}$/) },
      review: { selection: { workingTree: true }, targets: [{ node: 'local', applicationOnly: true }] } });
    expect(service['localSelection'](scope.project, scope.stack).read().release).toBeNull();
    actual.cwd = path.join(home, 'elsewhere');
    await expect(service.captureRuntimeRestart([{ ...scope, managed }])).rejects.toThrow('effective configuration');
  } finally {
    await service.dispose();
    await db.dispose();
  }
});

it('rejects a different binary, executable, stop definition, ownership, receipt or physical content', async () => {
  const { plan, saved, entry, managed, previous, admission, root, receipt } = await allocation();
  const capture = () => captureManagedReceipts(saved, managed, previous);
  await expect(captureManagedReceipts(saved, managed,
    { ...previous, target: { ...previous.target, executableSha256: sha('1') } })).rejects.toThrow('executableSha256');
  saved.managedReceipts = await capture();
  const wrong = structuredClone(plan);
  wrong.systemPair!.userStops![0]!.definitionSha256 = sha('c');
  await expect(admission.review(wrong)).rejects.toThrow('allocation');
  delete wrong.systemPair!.userStops![0]!.managed;
  await expect(admission.review(wrong)).rejects.toThrow('allocation');
  await expect(captureManagedReceipts(saved, managed, { ...previous, root: '/other' })).rejects.toThrow('receipt');
  const changed = structuredClone(receipt);
  changed.origin.runtimeOrigin!.entry.relativeFile = 'other.js';
  const file = path.join(root, '.omnitron-release.json');
  await fs.writeFile(file, JSON.stringify(changed));
  await expect(capture()).rejects.toThrow('receipt');
  await fs.writeFile(file, JSON.stringify(receipt));
  await fs.appendFile(entry.bootstrap, '/* drift */');
  await expect(capture()).rejects.toThrow('tree');
});
