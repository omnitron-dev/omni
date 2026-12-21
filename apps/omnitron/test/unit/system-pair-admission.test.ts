import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_ECOSYSTEM } from '../../src/config/defaults.js';
import { runRuntimeUpdate, runtimeUpdatePlanDigest, type RuntimeUpdateActions } from '../../src/daemon/runtime-update.js';
import { loadRegisteredStartupEcosystem } from '../../src/daemon/startup-config.js';
import { assertSystemPairRestart } from '../../src/daemon/system-pair-admission.js';
import { readColdBatch } from '../../src/project/cold-stack-start.js';
import { readRestartConfiguration, restartConfigurationDigest } from '../../src/project/runtime-restart.js';
import { fixture, sha } from './system-pair-fixture.js';

vi.mock('../../src/daemon/managed-runtime.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/daemon/managed-runtime.js')>(),
  readManagedRuntime: async (instance: string) => ({ scope: 'system', cwd: path.join(instance, 'managed') }),
}));
vi.mock('../../src/daemon/startup-config.js', () => ({ loadRegisteredStartupEcosystem: vi.fn() }));

let home: string;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'system-pair-admission-'));
  vi.mocked(loadRegisteredStartupEcosystem).mockReset().mockResolvedValue({ ...DEFAULT_ECOSYSTEM, apps: [] });
});
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

function installed() {
  const host = fixture(home, 1);
  for (const identity of [host.plan.before, host.live]) {
    identity.backend = host.plan.target.artifact;
    identity.backendCommit = host.plan.target.commit;
  }
  host.configuration.projects[0]![1].config.apps = [{ name: 'api',
    releaseFrom: { release: 'producer', manifestSha256: sha('e'), app: 'api' } }];
  const stack = host.configuration.stacks[0]!;
  stack.review.selection = { release: 'fixture' };
  stack.review.targets[0]!.infrastructure = {
    protocol: 1, mode: 'preserve', scope: host.scopes[0]!, digest: sha('7'), checks: [], containers: [],
  };
  const location = (binding: string) => {
    const releaseRoot = path.join(home, 'releases', '.installed', sha('d'), sha('5') + '-' + sha(binding));
    return { releaseRoot, cwd: releaseRoot, bootstrap: path.join(releaseRoot, 'dist', 'api.js') };
  };
  const launch = stack.launches[0]!;
  Object.assign(stack.entries[0]!, location('a'));
  Object.assign(launch, location('a'));
  const restart = (direction: 'target' | 'previous') => {
    host.change(direction);
    host.live.revision = host.plan.before.revision;
    // The controller keeps the declaration and checks the relocated live entry.
    Object.assign(launch, location(direction === 'target' ? 'c' : 'a'));
    const observed = structuredClone(host.plan.stacks);
    observed[0]!.apps[0]!.generation = direction;
    return observed;
  };
  return { ...host, restart, launch, stack };
}

it('compares the managed startup configuration on the JSON wire before admission and stop', async () => {
  const { plan, admission, control, journal, configuration } = fixture(home);
  const startup = vi.mocked(loadRegisteredStartupEcosystem);
  const registered = { ...configuration.watchConfig, project: 'added-after-handoff' };
  startup.mockResolvedValueOnce(registered);
  await expect(admission.review(plan)).rejects.toThrow('startup ecosystem');
  expect(startup).toHaveBeenCalledWith(path.join(home, 'managed'), { home, digest: configuration.registryDigest });
  startup.mockResolvedValueOnce(Object.assign({ ...configuration.watchConfig }, { extra: undefined }));
  const reviewed = await admission.review(plan);
  const digest = await journal(reviewed);
  startup.mockResolvedValueOnce(registered);
  await expect(admission.admit(reviewed, digest)).rejects.toThrow('startup ecosystem');
  expect(control.runtimeRestartPrepare).not.toHaveBeenCalled();
  await admission.admit(reviewed, digest);
  startup.mockResolvedValueOnce(registered);
  await expect(admission.validateStop(reviewed, digest)).rejects.toThrow('startup ecosystem');
});

it('requires matching owner defaults for a retained start and exact watch intent after startup', async () => {
  const { plan, admission, configuration, journal, live, restart } = installed();
  const startup = vi.mocked(loadRegisteredStartupEcosystem);
  startup.mockResolvedValueOnce({ ...configuration.watchConfig, apps: [{ name: 'unexpected' }] });
  await expect(admission.review(plan)).rejects.toThrow('startup defaults');
  startup.mockResolvedValueOnce({ ...configuration.watchConfig, project: 'registered' });
  const reviewed = await admission.review(plan);
  const digest = await journal(reviewed, 'verifying');
  const observed = restart('target');
  configuration.watchConfig.project = 'registered';
  await expect(admission.verifyRestart(reviewed, digest, 'target', live, observed)).rejects.toThrow('configuration changed');
});

it('refuses a startup that could register a new project during the review', async () => {
  const { plan, admission } = fixture(home);
  await fs.mkdir(path.join(home, 'managed'));
  await fs.writeFile(path.join(home, 'managed', 'omnitron.config.ts'), '');
  await expect(admission.review(plan)).rejects.toThrow('outside the reviewed system stacks');
  expect(loadRegisteredStartupEcosystem).not.toHaveBeenCalled();
});

it('binds one private source to both owners while the selected backend remains fixed', async () => {
  const { admission, control, plan, configuration, journal, live, restart } = installed();
  const source = restartConfigurationDigest(configuration);
  const reviewed = await admission.review(plan);
  expect(reviewed.configuration).toEqual({ basis: 'retained-next-start', sha256: source });
  expect(reviewed.systemPair!.restartSha256).toBe(source);
  expect(JSON.stringify(reviewed)).not.toContain('private-fixture-value');
  expect(await admission.review(plan, reviewed)).toEqual(reviewed);
  const digest = await journal(reviewed);
  await admission.admit(reviewed, digest);
  await admission.validateStop(reviewed, digest);
  expect(control.runtimeRestartPrepare).toHaveBeenCalledOnce();
  for (const direction of ['target', 'previous'] as const) {
    await journal(reviewed, direction === 'target' ? 'verifying' : 'restoring');
    const observed = restart(direction);
    expect(await readColdBatch(home)).toMatchObject({ direction, artifact: sha('c'),
      ownerArtifact: direction === 'target' ? sha('c') : sha('a'), configuration: source });
    await admission.verifyRestart(reviewed, digest, direction, live, observed);
    expect((await readRestartConfiguration(home, source)).ownerId).toBe(plan.before.ownerId);
    expect(runtimeUpdatePlanDigest(reviewed)).toBe(digest);
  }
});

it.each(['missing', 'tampered', 'published'] as const)('does not recreate a %s private snapshot during admission', async fault => {
  const { admission, control, plan, directory, journal } = installed();
  const reviewed = await admission.review(plan);
  const file = path.join(directory, 'configuration-' + reviewed.configuration!.sha256 + '.json');
  const digest = await journal(reviewed);
  if (fault === 'missing') await fs.unlink(file);
  if (fault === 'tampered') await fs.writeFile(file, '{}');
  if (fault === 'published') await fs.chmod(file, 0o644);
  await expect(admission.review(plan, reviewed)).rejects.toThrow();
  await expect(admission.review(reviewed)).rejects.toThrow();
  await expect(admission.admit(reviewed, digest)).rejects.toThrow();
  expect(control.runtimeRestartPrepare).not.toHaveBeenCalled();
});

it('blocks stop and acceptance on private source loss without preventing admission release', async () => {
  const { admission, control, plan, directory, journal, restart, live } = installed();
  const reviewed = await admission.review(plan);
  const digest = await journal(reviewed);
  await admission.admit(reviewed, digest);
  await fs.unlink(path.join(directory, 'configuration-' + reviewed.configuration!.sha256 + '.json'));
  await expect(admission.validateStop(reviewed, digest)).rejects.toThrow();
  await admission.releaseAdmission(reviewed, digest, true);
  expect(control.runtimeRestartRelease).toHaveBeenCalledOnce();
  await journal(reviewed, 'verifying');
  const observed = restart('target');
  await expect(admission.verifyRestart(reviewed, digest, 'target', live, observed)).rejects.toThrow();
});

it.each(['backend', 'commit', 'owner', 'unbound', 'authority', 'intent', 'protocol', 'watch'] as const)(
  'rejects a different %s on a retained return', async fault => {
    const { admission, plan } = installed();
    const reviewed = await admission.review(plan);
    switch (fault) {
      case 'backend': reviewed.before.backend = sha('b'); break;
      case 'commit': reviewed.before.backendCommit = 'b'.repeat(40); break;
      case 'owner': reviewed.before.owner = reviewed.before.guardian = sha('c'); break;
      case 'unbound': delete reviewed.configuration; break;
      case 'authority': reviewed.configuration!.sha256 = sha('f'); break;
      case 'intent': reviewed.systemPair!.intentSha256 = sha('f'); break;
      case 'protocol': delete reviewed.infrastructure.runtimeRestartProtocol; break;
      case 'watch': reviewed.watches.push({ name: 'extra', directory: home }); break;
      default: throw Error('Missing test mutation');
    }
    await expect(assertSystemPairRestart(reviewed)).rejects.toThrow();
  });

it.each(['manifest', 'release', 'inventory', 'health', 'relative', 'escape', 'cwd', 'env', 'import', 'revision'] as const)(
  'rejects %s drift on the live retained launch', async fault => {
    const { admission, plan, configuration, journal, restart, live, launch } = installed();
    const reviewed = await admission.review(plan);
    const digest = await journal(reviewed, 'verifying');
    const observed = restart('target');
    const app = observed[0]!.apps[0]!;
    switch (fault) {
      case 'manifest': app.release = { id: 'fixture', manifestSha256: sha('f') }; break;
      case 'release': app.release = null; break;
      case 'inventory': observed.pop(); break;
      case 'health': app.health = 'degraded'; break;
      case 'relative': launch.bootstrap = path.join(launch.releaseRoot!, 'dist', 'other.js'); break;
      case 'escape': launch.bootstrap = launch.releaseRoot + '/../../api.js'; break;
      case 'cwd': launch.cwd = home; break;
      case 'env': configuration.stacks[0]!.environment['api']!['EXAMPLE'] = 'different'; break;
      case 'import': configuration.projects[0]![1].config.apps[0]!.releaseFrom = {
        release: 'other-producer', manifestSha256: sha('e'), app: 'api' }; break;
      case 'revision': live.revision++; break;
      default: throw Error('Missing test mutation');
    }
    await expect(admission.verifyRestart(reviewed, digest, 'target', live, observed)).rejects.toThrow();
  });

it('rejects a release with a mismatched local preserve review before storing a snapshot', async () => {
  const { admission, plan, stack, directory } = installed();
  stack.review.targets[0]!.infrastructure!.containers.push({ name: 'unexpected', id: sha('f'), fingerprint: sha('8') });
  await expect(admission.review(plan)).rejects.toThrow('verified preserved local release');
  await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['runtimeRestartProtocol', 'runtimeRestartAdmissionProtocol', 'runtimeRollbackAdmissionProtocol',
  'backupHandoffProtocol'] as const)('requires the resident controller to report %s', async protocol => {
  const { plan, admission, control } = installed();
  const reply = await control.status();
  Reflect.deleteProperty(reply, protocol);
  control.status.mockResolvedValueOnce(reply);
  await expect(admission.review(plan)).rejects.toThrow();
  expect(control.runtimeRestartPrepare).not.toHaveBeenCalled();
});

it.each(['entries', 'launches'] as const)('refuses owner-bound %s before claiming the batch', async which => {
  const { plan, control, configuration, admission } = fixture(home);
  configuration.stacks[1]![which][0]!.releaseRoot = path.join(home, '.installed', 'previous-owner');
  await expect(admission.review(plan)).rejects.toThrow('requires a retained launch');
  expect(control.runtimeRestartPrepare).not.toHaveBeenCalled();
});

it.each([1, 2, 4])('holds one private admission for all %i reviewed stacks', async count => {
  const { plan, control, configuration, admission, scopes, journal } = fixture(home, count);
  const reviewed = await admission.review(plan);
  expect(reviewed.systemPair?.restartSha256).toBe(restartConfigurationDigest(configuration));
  expect(reviewed.configuration).toBeUndefined();
  expect(JSON.stringify(reviewed)).not.toContain('private-fixture-value');
  expect(reviewed.stacks.every(stack => stack.startReview === sha('6'))).toBe(true);
  const digest = await journal(reviewed);
  await admission.admit(reviewed, digest);
  await admission.validateStop(reviewed, digest);
  await expect(admission.admit(reviewed, digest)).rejects.toThrow('already issued');
  expect(control.runtimeRestartPrepare).toHaveBeenCalledExactlyOnceWith({ backups: [], stacks: scopes,
    planDigest: digest, configurationSha256: reviewed.systemPair!.restartSha256 });
  await admission.releaseAdmission(reviewed, digest, true);
  expect(control.runtimeRestartRelease).toHaveBeenCalledExactlyOnceWith({ planDigest: digest });
  await expect(admission.validateStop(reviewed, digest)).rejects.toThrow();
});

it('the runtime journal holds both stacks until acceptance and directly restores the mixed baseline on failure', async () => {
  const { plan, admission, control, directory, live, change } = fixture(home);
  let digest = '';
  const coldBoots: string[] = [];
  const actions: RuntimeUpdateActions = {
    prepare: () => admission.review(plan), admit: admission.admit, releaseAdmission: admission.releaseAdmission,
    validateStop: async (_previous, target) => { if (target) await admission.validateStop(target, digest); },
    stop: vi.fn(), assertStopped: vi.fn(), validateRestore: vi.fn(), canRestore: async () => false,
    captureForRollback: async () => structuredClone(live),
    withRollbackAdmission: async (_plan, _live, stop) => stop(),
    prepareConsole: vi.fn(), retireConsole: vi.fn(),
    async start() {
      const batch = await readColdBatch(home);
      expect(batch?.digest).toBe(digest);
      expect(batch?.stacks).toHaveLength(2);
      coldBoots.push(batch!.artifact);
      change(batch!.direction);
    },
    async accept(reviewed, direction) {
      await admission.verifyRestart(reviewed, digest, direction, live);
      if (direction === 'target') throw Error('fixture health declined');
      return { owner: live.owner, guardian: live.guardian, backend: live.backend, ownerId: live.ownerId,
        console: { artifact: null, commit: null }, stacks: [], watches: [] };
    },
  };
  digest = (await runRuntimeUpdate({ actions, directory, operation: 'prepare' })).digest;
  await expect(runRuntimeUpdate({ actions, directory, operation: 'apply', digest })).rejects.toThrow('rolled-back');
  expect(coldBoots).toEqual([plan.target.artifact, plan.before.backend]);
  expect(control.runtimeRestartPrepare).toHaveBeenCalledOnce();
  expect(control.runtimeRestartRelease).not.toHaveBeenCalled();
  expect(await readColdBatch(home)).toBeNull();
});

it.each(['duplicate', 'missing', 'managed', 'handle', 'selection', 'review', 'epoch', 'digest', 'registry', 'operation'] as const)(
  'refuses %s drift before preparing backups', async fault => {
    const { plan, control, configuration, blockers, admission, journal, live } = fixture(home);
    const reviewed = await admission.review(plan);
    const digest = await journal(reviewed);
    const stack = configuration.stacks[1]!;
    switch (fault) {
      case 'duplicate': configuration.stacks[1] = configuration.stacks[0]!; break;
      case 'missing': configuration.stacks.pop(); break;
      case 'managed': stack.definition.managedOrigin = { project: 'delegated', stack: 'remote' }; break;
      case 'handle': stack.launches[0]!.name = 'unknown'; break;
      case 'selection': stack.selection = null; break;
      case 'review': stack.review.digest = sha('0'); break;
      case 'epoch': live.processInventory!.epoch++; break;
      case 'digest': configuration.inventoryDigest = sha('f'); break;
      case 'registry': configuration.registryDigest = sha('e'); break;
      case 'operation': blockers.backupOperations++; break;
      default: throw Error('Missing test mutation');
    }
    await expect(admission.admit(reviewed, digest)).rejects.toThrow();
    expect(control.runtimeRestartPrepare).not.toHaveBeenCalled();
  });

it('a lost prepare reply permits only release of this admission, never a second attempt or stop', async () => {
  const { plan, control, admission, journal } = fixture(home);
  const reviewed = await admission.review(plan);
  const digest = await journal(reviewed);
  control.runtimeRestartPrepare.mockRejectedValueOnce(new Error('lost acknowledgement'));
  await expect(admission.admit(reviewed, digest)).rejects.toThrow();
  await expect(admission.validateStop(reviewed, digest)).rejects.toThrow();
  await expect(admission.admit(reviewed, digest)).rejects.toThrow();
  await expect(admission.releaseAdmission(reviewed, sha('d'), true)).rejects.toThrow();
  await admission.releaseAdmission(reviewed, digest, true);
  expect(control.runtimeRestartPrepare).toHaveBeenCalledOnce();
  expect(control.runtimeRestartRelease).toHaveBeenCalledExactlyOnceWith({ planDigest: digest });
});

it('refuses admission without a matching active draining receipt', async () => {
  const { plan, control, admission, journal } = fixture(home);
  const reviewed = await admission.review(plan);
  await expect(admission.admit(reviewed, runtimeUpdatePlanDigest(reviewed))).rejects.toThrow();
  const digest = await journal(reviewed, 'aborted');
  await expect(admission.admit(reviewed, digest)).rejects.toThrow();
  expect(control.runtimeRestartPrepare).not.toHaveBeenCalled();
});

it('will not release a live hold through a successor claiming the old slot', async () => {
  const { plan, admission, control, live, journal } = fixture(home);
  const reviewed = await admission.review(plan);
  const digest = await journal(reviewed);
  await admission.admit(reviewed, digest);
  live.guardianPid++;
  await expect(admission.releaseAdmission(reviewed, digest, true)).rejects.toThrow('replacement controller');
  expect(control.runtimeRestartRelease).not.toHaveBeenCalled();
});

it('rejects a changed acknowledgement even when the same scopes were admitted', async () => {
  const { plan, admission, control, configuration, journal } = fixture(home);
  const reviewed = await admission.review(plan);
  const digest = await journal(reviewed);
  control.runtimeRestartPrepare.mockResolvedValueOnce({ ...configuration, registryDigest: sha('a') });
  await expect(admission.admit(reviewed, digest)).rejects.toThrow('did not confirm');
  await expect(admission.validateStop(reviewed, digest)).rejects.toThrow();
  expect(control.runtimeRestartPrepare).toHaveBeenCalledOnce();
});

it('checks private definitions again after the last admitted stop review and on both boots', async () => {
  const { plan, admission, journal, live, change, configuration } = fixture(home);
  const reviewed = await admission.review(plan);
  const digest = await journal(reviewed);
  await admission.admit(reviewed, digest);
  configuration.stacks[0]!.environment['api']!['EXAMPLE'] = 'changed';
  await expect(admission.validateStop(reviewed, digest)).rejects.toThrow();
  for (const direction of ['target', 'previous'] as const) {
    change(direction);
    await journal(reviewed, direction === 'target' ? 'verifying' : 'restoring');
    await expect(admission.verifyRestart(reviewed, digest, direction, live)).rejects.toThrow('configuration changed');
  }
});
