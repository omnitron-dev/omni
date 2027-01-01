import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { once, EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';
import { defineEcosystem } from '../../src/config/define-ecosystem.js';
import { OrchestratorService } from '../../src/orchestrator/orchestrator.service.js';
import { requireInstalledBinding } from '../../src/orchestrator/installed-execution.js';
import { waitForReady } from '../../src/orchestrator/classic-launcher.js';
import { ProcessManager, ProcessStatus, type ISpawnOptions, type IWorkerHandle } from '@omnitron-dev/titan-pm';
import { AppHandle } from '../../src/orchestrator/app-handle.js';
import { ExecutionClient } from '../../src/daemon/execution-client.js';
import { recoveryState } from '../../src/daemon/recovery-state.js';
import { StateStore } from '../../src/daemon/state-store.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import * as provenance from '../../src/release/runtime-provenance.js';
import { stageApplicationClosure } from '../../src/release/application-closure.js';

const scope = { project: 'sample', stack: 'prod' };
const { RELEASE_RECEIPT, releaseTreeDigest } = provenance;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture(bootstrapWorker = false) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'omni-installed-start-')));
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const store = new DaemonStateStore(logger as never, path.join(dir, 'state.db'));
  const state = new StateStore(store);
  const handles = new Map<string, AppHandle>();
  const pm = new ProcessManager(logger as never, { livenessSweepIntervalMs: 0 });
  // Keep the real bootstrap topology, supervisor and release admission. Only
  // native process effects are substituted; the classic fixture below forks.
  Object.assign(pm, { spawner: { spawn: async (_source: unknown, options: ISpawnOptions) => {
    let alive = true;
    const listeners = new Set<Parameters<NonNullable<IWorkerHandle['onExit']>>[0]>();
    return { id: options.processId, status: ProcessStatus.RUNNING, isAlive: () => alive,
      proxy: { __processId: options.processId },
      onExit: (listener: Parameters<NonNullable<IWorkerHandle['onExit']>>[0]) => {
        listeners.add(listener); return () => listeners.delete(listener);
      },
      terminate: async () => { alive = false; for (const listener of listeners)
        listener({ workerId: options.processId!, serviceName: 'worker', code: 0, signal: null, expected: true }); },
    };
  } } });
  const owner = new OrchestratorService(logger as never, pm, state, dir, { reapForeignOrphans: false });
  Object.assign(owner, { handles, ensureBootReconciled: vi.fn(), ensureMetricsPolling: vi.fn(), persistState: vi.fn() });
  const config = defineEcosystem({ apps: [] });
  cleanups.push(async () => {
    for (const handle of handles.values()) {
      await handle.supervisor?.stop();
      const child = handle.childProcess;
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        handle.markStopping();
        const done = once(child, 'exit');
        child.kill('SIGTERM');
        await done;
      }
    }
    await pm.shutdown();
    await store.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  });
  for (const app of ['api', 'worker']) {
    const root = path.join(dir, app);
    const source = path.join(dir, app + '-source');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'package.json'), JSON.stringify({ name: app, version: '1.0.0',
      files: ['main.cjs', 'bootstrap.mjs', 'server.mjs', 'jobs.mjs'] }));
    await fs.writeFile(path.join(source, 'main.cjs'), "process.send({type:'ready'});setInterval(()=>{},1000);");
    const bootstrap = bootstrapWorker && app === 'worker';
    if (bootstrap) {
      await fs.writeFile(path.join(source, 'bootstrap.mjs'), "export default {name:'worker',version:'1',processes:[{name:'server',module:'./server.mjs'},{name:'jobs',module:'./jobs.mjs'}]}");
      for (const filename of ['server.mjs', 'jobs.mjs']) await fs.writeFile(path.join(source, filename), 'export default class Worker {}');
    }
    // Package real immutable inputs for both launch modes.
    await stageApplicationClosure(source, root, { name: app, script: 'main.cjs', env: { NODE_OPTIONS: '' } }, [dir]);
    const origin = { app, releaseId: 'r1', manifestSha256: 'a'.repeat(64), artifactSha256: 'b'.repeat(64),
      artifactBytes: 100, frameworkCommit: 'c'.repeat(40) };
    const receipt = { version: 1, root, origin, frameworkContentUnchanged: true, installedFrameworkCommit: origin.frameworkCommit,
      artifactPayloadUnchanged: true, treeSha256: await releaseTreeDigest(root) };
    await fs.writeFile(path.join(root, RELEASE_RECEIPT), JSON.stringify(receipt), { mode: 0o600 });
    const name = 'sample/prod/' + app;
    const appEntry = { name, cwd: root, releaseRoot: root, ...(bootstrap ? { bootstrap: 'bootstrap.mjs' } : { script: 'main.cjs' }),
      env: { NODE_OPTIONS: '', NODE_PATH: '', OMNITRON_STACK: 'prod' } };
    const handle = await owner.startApp(appEntry, config);
    if (bootstrap) {
      handle.childGone(`${handle.name}/jobs`);
      handle.childStarted(`${handle.name}/jobs`, null);
      expect(handle.release.state).toBe('unreported');
    }
  }
  await owner.stopStackExecution({ operationId: randomUUID(), plan: await owner.inspectStackExecution(scope) });
  return { state, owner, handles, dir };
}

describe('installed stack process owner', () => {
  it('binds the verified consuming release when an installed application came from a separate producer', () => {
    const hash = 'a'.repeat(64), release = { state: 'confirmed' as const, basis: 'verified-launch' as const,
      releaseId: 'producer', manifestSha256: hash, artifactSha256: hash, treeSha256: hash, launchId: 'generation', observedAt: new Date().toISOString(),
      consumer: { releaseId: 'selected', manifestSha256: 'b'.repeat(64), app: 'api' } };
    const atLaunch = requireInstalledBinding(release, hash);
    expect(requireInstalledBinding(release, hash, atLaunch).consumer).toEqual(release.consumer);
    expect(() => requireInstalledBinding({ ...release, consumer: { ...release.consumer, releaseId: 'other' } }, hash, atLaunch))
      .toThrow(/since its verified launch/);
  });
  it('refuses a separately fenced application before opening an installed stack', async () => {
    const { owner, state, handles } = await fixture();
    const plan = await owner.inspectInstalledStack(scope);
    await owner.stopExecution({ operationId: randomUUID(), plan: await owner.inspectExecution({ ...scope, application: 'api' }) });
    await expect(owner.inspectInstalledStack(scope)).rejects.toThrow('fenced');
    await expect(owner.openInstalledStack({ operationId: randomUUID(), plan })).rejects.toThrow('fenced');
    expect(state.getStackIntent(scope).phase).toBe('stopped');
    expect([...handles.values()].every(handle => handle.status === 'stopped')).toBe(true);
  });

  it('refuses unverified sealed code before bootstrap introspection or a classic spawn', async () => {
    const { owner, dir } = await fixture();
    await owner.setWatchMode(true);
    const root = path.join(dir, 'unverified');
    await fs.mkdir(root);
    const marker = path.join(dir, 'executed');
    await fs.writeFile(path.join(root, 'bootstrap.mjs'),
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)},'executed'); export default {name:'unverified',processes:[]};`);
    await fs.writeFile(path.join(root, 'main.cjs'),
      `require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed'); process.send?.({type:'ready'});`);
    for (const launch of [{ bootstrap: 'bootstrap.mjs' }, { script: 'main.cjs' }]) {
      await expect(owner.startApp({ name: 'unverified', cwd: root, releaseRoot: root,
        env: { NODE_OPTIONS: '', NODE_PATH: '' }, ...launch })).rejects.toThrow(/receipt|release|verified/i);
      await expect(fs.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('verifies each classic generation once before fork, closes the fence after readiness and refuses replay', async () => {
    const verify = vi.spyOn(provenance, 'verifyLaunchRelease');
    const { owner, handles, state } = await fixture();
    expect(verify.mock.calls.map(([, generation]) => generation)).toEqual([...handles.values()].map(h => h.generation));
    await owner.setWatchMode(true);
    const plan = await owner.inspectInstalledStack(scope);
    const first = plan.apps[0]!, second = plan.apps[1]!;
    expect(first.selectedRelease).toBeUndefined();
    expect((await owner.inspectInstalledStack(scope, 'selected-release')).apps.map(app => app.selectedRelease))
      .toEqual(plan.apps.map(app => ({ id: app.installed.releaseId, manifestSha256: app.installed.manifestSha256 })));
    expect(first.installed.releaseId).toBe('r1');
    const operation = { operationId: randomUUID(), plan };
    await owner.openInstalledStack(operation);
    expect(() => owner.assertAppStartAllowed(first.name)).toThrow('stack start');
    await expect(owner.enableStackExecution(scope)).rejects.toThrow('unfinished installed start');
    await expect(owner.redefineApp(first.name, handles.get(first.name)!.entry)).rejects.toThrow('cannot be changed');
    verify.mockClear(); // Inspection verifies the previous generations separately.
    await owner.resumeInstalledApp({ ...operation, name: first.name });
    expect(handles.get(first.name)?.release.state).toBe('confirmed');
    expect(state.getStackIntent(scope).remaining).toEqual([second.name]);
    await expect(owner.restartApp(first.name)).rejects.toThrow('unfinished');
    await expect(owner.startApp(handles.get(second.name)!.entry)).rejects.toThrow('unfinished');
    await expect(owner.restartAppChild(first.name, 'server')).rejects.toThrow('unfinished');
    expect(handles.get(first.name)?.status).toBe('online');
    await expect(owner.resumeInstalledApp({ ...operation, name: first.name })).rejects.toThrow();
    await owner.resumeInstalledApp({ ...operation, name: second.name });
    expect(verify.mock.calls.map(([, generation]) => generation)).toEqual([first, second].map(app => handles.get(app.name)!.generation));
    expect(handles.get(second.name)?.status).toBe('online');
    expect(state.getStackIntent(scope)).toEqual({ phase: 'running', revision: 2 });
    await expect(owner.openInstalledStack(operation)).rejects.toThrow('changed');
  });

  it('keeps a generation’s original launch proof when process membership changes and the owner loads another project policy', async () => {
    const { owner, handles } = await fixture(true);
    const worker = handles.get('sample/prod/worker')!;
    expect(worker.release.state).toBe('unreported');
    const otherConfig = defineEcosystem({ apps: [] });
    otherConfig.supervision.maxRestarts += 10;
    Object.assign(owner, { config: otherConfig });
    const plan = await owner.inspectInstalledStack(scope);
    const expected = plan.apps.find(app => app.name === worker.name)!.installed;
    expect(expected.releaseId).toBe('r1');
    expect(expected.treeSha256).toMatch(/^[a-f0-9]{64}$/);
    const operation = { operationId: randomUUID(), plan };
    await owner.openInstalledStack(operation);
    for (const app of plan.apps) await owner.resumeInstalledApp({ ...operation, name: app.name });
    expect(handles.get(worker.name)?.release).toMatchObject({ state: 'confirmed', treeSha256: expected.treeSha256 });
  });

  it('rejects changed launch inputs before preflight even when the new tree has a valid private receipt', async () => {
    const { owner, handles, dir } = await fixture();
    const root = path.join(dir, 'api');
    const receiptPath = path.join(root, RELEASE_RECEIPT);
    const receipt = JSON.parse(await fs.readFile(receiptPath, 'utf8'));
    const handle = handles.get('sample/prod/api')!;
    const original = handle.entry;
    handle.redefine({ ...original, env: { ...original.env, PORT: '4321' } });
    await expect(owner.inspectInstalledStack(scope)).rejects.toThrow('configuration changed');
    handle.redefine(original);
    await fs.appendFile(path.join(root, 'main.cjs'), '// replaced and resealed');
    const changed = { ...receipt, treeSha256: await releaseTreeDigest(root) };
    await fs.writeFile(receiptPath, JSON.stringify(changed));
    await expect(owner.inspectInstalledStack(scope)).rejects.toThrow('release changed');
    await fs.writeFile(receiptPath, JSON.stringify({ ...changed, origin: { ...receipt.origin, releaseId: 'replacement' } }));
    await expect(owner.inspectInstalledStack(scope)).rejects.toThrow('release changed');
    handles.set(original.name, new AppHandle(original, 'classic'));
    await expect(owner.inspectInstalledStack(scope)).rejects.toThrow('no verified installed launch');
  });

  it('keeps an ambiguous launch consumed after a payload changes and permits a newly reviewed stop', async () => {
    const { owner, state, handles, dir } = await fixture();
    const plan = await owner.inspectInstalledStack(scope);
    const first = plan.apps[0]!;
    const operation = { operationId: randomUUID(), plan };
    await owner.openInstalledStack(operation);
    await fs.appendFile(path.join(dir, 'api/main.cjs'), '// changed');
    await expect(owner.resumeInstalledApp({ ...operation, name: first.name })).rejects.toThrow('changed');
    expect(handles.get(first.name)?.pid).toBeNull();
    expect(state.getStackIntent(scope)).toMatchObject({ phase: 'starting', pendingApp: first.name });
    await expect(owner.resumeInstalledApp({ ...operation, name: plan.apps[1]!.name })).rejects.toThrow('consumed');
    const stop = await owner.inspectStackExecution(scope);
    expect(stop.phase).toBe('starting');
  });

  it('refuses alias collisions and configuration drift before opening a stopped fence', async () => {
    const { owner, handles, state } = await fixture();
    const plan = await owner.inspectInstalledStack(scope);
    handles.set('api', new AppHandle({ name: 'api', script: './other' }, 'classic'));
    await expect(owner.inspectInstalledStack(scope)).rejects.toThrow('unambiguous');
    handles.delete('api');
    const api = handles.get('sample/prod/api')!;
    api.redefine({ ...api.entry, env: { ...api.entry.env, PUBLIC_PORT: '1234' } });
    await expect(owner.openInstalledStack({ operationId: randomUUID(), plan })).rejects.toThrow('changed');
    expect(state.getStackIntent(scope).phase).toBe('stopped');
  });

  it.each([undefined, { stackControl: 1 }, { stackControl: 1, installedStackStart: 2 }])(
    'refuses an incompatible resident owner before changing recovery state or sending any RPC', async capabilities => {
      const client = new ExecutionClient('/unused', {} as never);
      const remote = { read: vi.fn(), mutate: vi.fn() };
      Object.assign(client, { remote, inventory: { capabilities }, observedAt: performance.now() });
      const token = recoveryState.token();
      const plan = { ...scope, phase: 'stopped' as const, revision: 2, apps: [] };
      const operation = { operationId: randomUUID(), plan };
      await expect(client.orchestrator.inspectInstalledStack(scope)).rejects.toThrow('owner upgrade');
      await expect(client.orchestrator.openInstalledStack(operation)).rejects.toThrow('owner upgrade');
      await expect(client.orchestrator.resumeInstalledApp({ ...operation, name: 'sample/prod/api' })).rejects.toThrow('owner upgrade');
      expect(remote.read).not.toHaveBeenCalled();
      expect(remote.mutate).not.toHaveBeenCalled();
      expect(recoveryState.token()).toBe(token);
    },
  );

  it('cannot confirm a classic installed process from silence at the readiness deadline', async () => {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), { pid: 12345 }) as ChildProcess;
    const handle = new AppHandle({ name: 'demo', script: 'demo.js' }, 'classic');
    const result = expect(waitForReady(child, handle, {} as never, true)).rejects.toThrow('did not confirm readiness');
    await vi.advanceTimersByTimeAsync(30_001);
    await result;
    expect(handle.status).toBe('errored');
  });
});
