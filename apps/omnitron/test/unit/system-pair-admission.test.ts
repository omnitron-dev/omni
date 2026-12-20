import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runRuntimeUpdate, runtimeUpdatePlanDigest, type RuntimeUpdateActions } from '../../src/daemon/runtime-update.js';
import { readColdBatch } from '../../src/project/cold-stack-start.js';
import { restartConfigurationDigest } from '../../src/project/runtime-restart.js';
import { fixture, sha } from './system-pair-fixture.js';

let home: string;
beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), 'system-pair-admission-')); });
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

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
