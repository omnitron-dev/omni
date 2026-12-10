import 'reflect-metadata';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { claimColdStart } from '../../src/project/cold-stack-start.js';
import { localRecoveryController } from '../../src/project/deferred-runtime-apps.js';
import { saveRestartConfiguration } from '../../src/project/runtime-restart.js';
import { ProjectService } from '../../src/services/project.service.js';
import type { RuntimeRestartConfiguration } from '../../src/shared/dto/runtime-update.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function fixture() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'deferred-runtime-'));
  const db = new DaemonStateStore(createNullLogger(), path.join(home, 'data/state.db'));
  await fs.mkdir(path.join(home, 'data'));
  cleanup.push(async () => { await db.dispose(); await fs.rm(home, { recursive: true, force: true }); });
  const scope = { project: 'demo', stack: 'dev' };
  const root = path.join(home, 'repo'), api = 'demo/dev/api', worker = 'demo/dev/worker';
  const digest = 'b'.repeat(64), preservation = 'c'.repeat(64), artifact = 'd'.repeat(64);
  const entries = [{ name: 'api', script: 'api.js' }, { name: 'worker', script: 'worker.js', dependsOn: ['api'] }];
  const build = (e: typeof entries[number]) => ({ ...e, name: 'demo/dev/' + e.name, cwd: root });
  const launches = entries.map(build), config = { apps: entries }, definition = { type: 'local' };
  const saved = { protocol: 1, registryDigest: 'a'.repeat(64), inventoryDigest: 'e'.repeat(64), ownerId: 'original',
    watchConfig: config, projects: [], stacks: [{ ...scope, path: root, registeredAt: 'original-registration', definition,
      selection: null, environment: {}, declarations: [], entries, launches, review: { digest: preservation } }] };
  const sha256 = await saveRestartConfiguration(home, saved as unknown as RuntimeRestartConfiguration);
  const before = { owner: artifact, ownerId: 'original' };
  const receipt = { digest, restoreAttempted: true, rollbackOwner: { ownerId: 'candidate' }, phase: 'recovery-required',
    plan: { instance: home, target: { artifact: '9'.repeat(64) }, before, configuration: { sha256 }, stacks: [{
      ...scope, runtimeScope: scope, path: root, startReview: preservation, enabled: true, selection: { kind: 'working-tree' },
      apps: [api, worker].map(name => ({ handleKey: name, status: 'online', generation: 'previous-' + name })),
    }] } };
  const lifetime = '01234567-0000-0000-0000-000000000001:1234';
  const owner = { ownerId: 'restored', pid: 1234, epoch: 5, lifetime, mode: 'resident', protocol: 1 };
  claimColdStart(db, { scope, digest, review: preservation, direction: 'previous', ownerId: owner.ownerId, ownerPid: owner.pid, ownerLifetime: lifetime });
  const live = new Map([[api, { name: api, pid: 1235, status: 'online', generation: 'generation-a' }]]);
  const readiness = { api: 'healthy' };
  const start = vi.fn(async (entry: typeof launches[number]) => {
    expect(entry).toEqual(launches[1]);
    live.set(worker, { name: worker, pid: 1236, status: 'online', generation: 'generation-b' });
  });
  const state = { startedAt: 123, config: definition, appStartErrors: { worker: 'dependency api did not start' } };
  const service: any = Object.assign(Object.create(ProjectService.prototype), {
    daemonStateStore: db, stackStates: new Map([['demo/dev', state]]),
    registry: { get: () => ({ enabledStacks: ['dev'] }), recoveryDigest: () => saved.registryDigest },
    getLoadedConfig: () => config, assertStackMutable: vi.fn(), reviewStackStartIntent: vi.fn(async () => ({ digest: preservation })),
    stackEntryBuilder: () => build, getStack: vi.fn(),
    withRemoteAppStatuses: async () => ({ apps: entries.map(e => {
      const handleKey = 'demo/dev/' + e.name, app = live.get(handleKey);
      return { name: e.name, handleKey, status: app?.status ?? 'stopped', generation: app?.generation ?? null,
        pid: app?.pid ?? null, health: app ? readiness.api : 'not-running' };
    }) }),
    orchestrator: { getExecutionOwnerRuntime: async () => ({ root, executable: path.join(home, 'runtime/releases', artifact, 'node'),
      commit: 'a'.repeat(40), execution: owner }), list: () => [...live.values()], startApp: start, getApp: (name: string) => live.get(name),
      getHandle: (name: string) => live.has(name) ? { entry: launches.find(e => e.name === name) } : undefined },
  });
  const controller = localRecoveryController(home, path.join(home, 'runtime/releases', 'f'.repeat(64), 'node'), 1233);
  const resume = (review?: string) => service.resumeRuntimeApplications(home, receipt, { digest, ...scope, review }, controller);
  return { resume, start, live, api, worker, readiness, service, owner, receipt, state };
}

it('resumes only a never-started dependent of the same generation through a reviewed cold restoration', async () => {
  const f = await fixture();
  const proposal = await f.resume();
  expect(proposal.applications).toEqual([f.worker]);
  expect(f.start).not.toHaveBeenCalled();
  f.readiness.api = 'degraded';
  const launched = await f.resume(proposal.review);
  expect(launched.results).toEqual([{ name: f.worker, status: 'online', generation: 'generation-b' }]);
  expect((await f.resume()).applications).toEqual([]);
  expect(f.start).toHaveBeenCalledOnce();
});

it('keeps an ambiguous reply single-use when the owner has no observed registration', async () => {
  const f = await fixture();
  f.start.mockRejectedValueOnce(Error('lost reply'));
  expect((await f.resume((await f.resume()).review)).results).toEqual([{ name: f.worker, status: 'unconfirmed' }]);
  const after = await f.resume();
  expect(after.applications).toEqual([]);
  expect(after.unresolved).toEqual([f.worker]);
  await f.resume(after.review);
  expect(f.start).toHaveBeenCalledOnce();
});

it('refuses changes in generation, operator intent, reviewed infrastructure or owner', async () => {
  const f = await fixture();
  const proposal = await f.resume();
  f.live.get(f.api)!.generation = 'changed';
  await expect(f.resume(proposal.review)).rejects.toThrow('review changed');
  f.readiness.api = 'unhealthy';
  expect((await f.resume()).applications).toEqual([]);
  f.readiness.api = 'healthy';
  f.state.appStartErrors.worker = 'stopped by operator';
  expect((await f.resume()).applications).toEqual([]);
  f.service.reviewStackStartIntent.mockResolvedValueOnce({ digest: '0'.repeat(64) });
  await expect(f.resume()).rejects.toThrow('infrastructure has changed');
  f.owner.ownerId = 'different';
  await expect(f.resume()).rejects.toThrow('does not hold');
  expect(f.start).not.toHaveBeenCalled();
});

it('requires an interrupted transaction and a sealed controller in the same instance', async () => {
  const f = await fixture();
  f.receipt.phase = 'restoring';
  await expect(f.resume()).rejects.toThrow('interrupted local update');
  expect(() => localRecoveryController('/instance', '/external/runtime/releases/' + 'a'.repeat(64) + '/node', 10)).toThrow('installed');
  expect(f.start).not.toHaveBeenCalled();
});
