import 'reflect-metadata';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { ProcessManager, ProcessStatus, type ISpawnOptions } from '@omnitron-dev/titan-pm';
import { DEFAULT_ECOSYSTEM } from '../../src/config/defaults.js';
import type { IEcosystemAppEntry, IEcosystemConfig } from '../../src/config/types.js';
import { inspectPinnedInternalGroup, pinInternalGroup, type InternalGroupObservation } from '../../src/infrastructure/container-runtime.js';
import { internalNetworkSpec } from '../../src/infrastructure/internal-network.js';
import { AppHandle } from '../../src/orchestrator/app-handle.js';
import { installedEntryRevision } from '../../src/orchestrator/installed-execution.js';
import { OrchestratorService } from '../../src/orchestrator/orchestrator.service.js';
import * as provenance from '../../src/release/runtime-provenance.js';

vi.mock('../../src/infrastructure/container-runtime.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/infrastructure/container-runtime.js')>(),
  inspectPinnedInternalGroup: vi.fn(),
}));

const inspect = vi.mocked(inspectPinnedInternalGroup);
const reading: InternalGroupObservation = {
  group: 'sandbox', networkId: '1'.repeat(64),
  containers: [{ name: 'sample-test-ledger', id: '2'.repeat(64), imageId: 'sha256:' + '3'.repeat(64),
    startedAt: '2027-01-01T00:00:00.000Z', status: 'running', ports: [], volumes: [] }],
};
afterEach(() => { inspect.mockReset(); vi.restoreAllMocks(); });

// Exercise the launch, installed admission, supervisor and PM replacement path.
// Only the release and Docker readings and the native process boundary are synthetic.
async function topology(check: (run: ReturnType<typeof setup>) => Promise<void>, oldAdapter = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'internal-topology-')));
  try {
    const run = setup(root, oldAdapter);
    try { await check(run); }
    finally {
      try { await run.handle.supervisor?.stop(); }
      finally { await run.pm.shutdown({ force: true, timeout: 10000 }); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function setup(root: string, oldAdapter: boolean) {
  const bootstrap = join(root, 'bootstrap.js');
  writeFileSync(join(root, '.omnitron-closure.json'), '{}');
  writeFileSync(bootstrap, 'export default {};');
  const runtime = resolve(import.meta.dirname, '../../src/orchestrator/bootstrap-process.ts');
  const origin = { project: 'sample', stack: 'test' };
  const labels = { 'omnitron.managed': 'true', 'omnitron.project': origin.project, 'omnitron.stack': origin.stack,
    'omnitron.service': 'ledger' };
  const pins = pinInternalGroup([{ name: 'sample-test-ledger', image: 'sample:1', labels, restart: 'no',
    command: ['ledger'], environment: {}, ports: [], volumes: [],
    ...internalNetworkSpec({ name: reading.group, internal: true }, labels) }]);
  const entry: IEcosystemAppEntry = {
    name: 'sample/deployed/archive', releaseRoot: root, bootstrap, critical: false,
    internalServices: { app: 'archive', origin, execution: { ...origin, stack: 'deployed' }, group: reading.group, pins },
  };
  const config: IEcosystemConfig = { ...DEFAULT_ECOSYSTEM, apps: [entry],
    supervision: { ...DEFAULT_ECOSYSTEM.supervision, maxRestarts: 0 } };
  const logger = createNullLogger();
  const pm = new ProcessManager(logger, { livenessSweepIntervalMs: 0 });
  const spawned: string[] = [];
  const readers: Array<(identity?: { processId?: string; pid?: number }) => Promise<unknown>> = [];
  const phases: string[] = [];
  let deferred = false;
  Object.assign(pm, { spawner: { async spawn(_path: string, opts: ISpawnOptions) {
    spawned.push(String(opts.dependencies?.['processName']));
    let live = true;
    const pid = 100 + spawned.length;
    const read = (identity?: { processId?: string; pid?: number }) => opts.observeInternalServices!({
      processId: opts.processId!, pid, signal: new AbortController().signal, ...identity,
    });
    readers.push(read);
    if (deferred) await expect(read()).resolves.toMatchObject({ workersReady: false, observation: reading });
    return { id: opts.processId, pid, status: ProcessStatus.RUNNING,
      onExit: vi.fn(), isAlive: () => live, proxy: { __processId: opts.processId,
        __getHealth: async () => ({ status: 'healthy' }),
        async __preparedWork(phase: string) {
          phases.push(phase);
          await expect(read()).resolves.toMatchObject({ workersReady: false, observation: reading });
          return { phase, process: 'jobs' };
        } },
      async terminate() { live = false; } };
  } } });
  const owner = new OrchestratorService(logger, pm, {} as never, root);
  Object.assign(owner, { bootstrapRuntime: async () => oldAdapter ? bootstrap : runtime,
    persistState: vi.fn(), startPostOnlineCooldown: vi.fn() });
  const handle = new AppHandle(entry, 'bootstrap');
  handle.markStarting();
  owner['handles'].set(handle.name, handle);
  const binding = { releaseId: 'approved', manifestSha256: 'a'.repeat(64), artifactSha256: 'b'.repeat(64),
    treeSha256: 'c'.repeat(64), entrySha256: installedEntryRevision(entry, config, root) };
  const verify = vi.spyOn(provenance, 'verifyLaunchRelease').mockResolvedValue({ ...binding, state: 'confirmed',
    observedAt: new Date().toISOString(), launchId: handle.generation, basis: 'verified-launch' });
  inspect.mockResolvedValue(reading);
  const admit = owner['installedSpawnAdmission'](handle, entry, config, [bootstrap], binding);
  const launch = (activate = false) => {
    deferred = activate;
    return owner['launchTopology'](entry, handle, config, bootstrap, [
      { name: 'api', module: 'api.js', critical: true, health: { enabled: false } },
      { name: 'jobs', module: 'jobs.js', critical: false, health: { enabled: false },
        ...(activate && { activation: 'after-ready' as const }) },
    ], undefined, admit);
  };
  const confirm = () => {
    // Same post-activation verification as launchBootstrapMode.
    owner['installedLaunches'].get(handle)!.membership!.active = true;
    return owner['refreshInstalledMembership'](handle);
  };
  return { handle, pm, launch, spawned, verify, readers, phases, confirm, owner };
}

it('admits early DI, claim and activation without waiting for the final release and worker receipt', async () => {
  await topology(async ({ launch, readers, phases, handle, confirm }) => {
    await launch(true);
    expect(phases).toEqual(['claim', 'activate']);
    expect(handle.status).toBe('online');
    await expect(readers[0]!()).resolves.toMatchObject({ workersReady: false });
    await confirm();
    for (const read of readers) await expect(read()).resolves.toMatchObject({ workersReady: true });
    await expect(readers[0]!({ pid: 102 })).resolves.toMatchObject({ workersReady: false });
    await expect(readers[0]!({ processId: 'outside' })).resolves.toMatchObject({ workersReady: false });
  });
});

it('does not upgrade a reading that started before membership confirmation', async () => {
  await topology(async ({ launch, readers, confirm }) => {
    await launch();
    inspect.mockImplementationOnce(async () => { await confirm(); return reading; });
    await expect(readers[0]!()).resolves.toMatchObject({ workersReady: false });
    await expect(readers[0]!()).resolves.toMatchObject({ workersReady: true });
  });
});

it('rejects a stale requesting fork after replacement and verifies the current one independently', async () => {
  await topology(async ({ launch, readers, handle, confirm }) => {
    await launch();
    await confirm();
    await expect(readers[1]!()).resolves.toMatchObject({ workersReady: true });
    await handle.supervisor!.restartChild(handle.name + '/jobs');
    await confirm();
    await expect(readers[1]!()).resolves.toMatchObject({ workersReady: false });
    await expect(readers[2]!()).resolves.toMatchObject({ workersReady: true });
  });
});

it.each(['stop', 'release', 'revision', 'exit', 'replacement'])('does not confirm a crossing %s', async change => {
  await topology(async ({ launch, readers, handle, pm, confirm, owner }) => {
    await launch();
    await confirm();
    const jobs = handle.name + '/jobs';
    const peer = pm.getWorkerHandle(handle.supervisor!.getChildProcessId(jobs)!)!;
    inspect.mockImplementationOnce(async () => {
      if (change === 'stop') owner['appStopIntents'].set(handle.name, { revision: 1, stopped: true });
      if (change === 'release') Object.assign(handle.release, { artifactSha256: 'f'.repeat(64) });
      if (change === 'revision') handle.releaseRevision++;
      if (change === 'exit') await peer.terminate();
      if (change === 'replacement') {
        await handle.supervisor!.restartChild(jobs);
        await confirm();
      }
      return reading;
    });
    if (change === 'stop') await expect(readers[0]!()).rejects.toThrow(/lifecycle/);
    else await expect(readers[0]!()).resolves.toMatchObject({ workersReady: false });
  });
});

it('requires the nominally optional second process to pass its own group check before going online', async () => {
  await topology(async ({ launch, handle, spawned, verify }) => {
    inspect.mockResolvedValueOnce(reading).mockResolvedValueOnce(reading)
      .mockRejectedValueOnce(Error('jobs lost its group'));
    await expect(launch()).rejects.toThrow('jobs lost its group');
    expect(spawned).toEqual(['api']);
    expect(handle.status).not.toBe('online');
    expect(verify).toHaveBeenCalledTimes(2);
    expect(inspect).toHaveBeenCalledTimes(3);
  });
});

it('refuses an older bootstrap adapter before allocating children', async () => {
  await topology(async ({ launch, handle, spawned }) => {
    await expect(launch()).rejects.toThrow(/matching bootstrap adapter/);
    expect(handle.supervisor).toBeNull();
    expect(spawned).toEqual([]);
  }, true);
});

it('rechecks the original group on supervisor replacement and refuses a new container behind the same name', async () => {
  await topology(async ({ launch, handle, spawned, verify }) => {
    await launch();
    expect(handle.status).toBe('online');
    expect(spawned).toEqual(['api', 'jobs']);
    expect(inspect).toHaveBeenCalledTimes(3);
    const supervisor = handle.supervisor!;
    const jobs = handle.name + '/jobs';
    await supervisor.restartChild(jobs);
    expect(spawned).toEqual(['api', 'jobs', 'jobs']);
    expect(inspect).toHaveBeenCalledTimes(4);
    const failure = vi.fn();
    supervisor.on('child:start-failed', failure);
    inspect.mockResolvedValue({ ...reading, containers: [{ ...reading.containers[0]!, id: '4'.repeat(64) }] });
    await supervisor.restartChild(jobs);
    expect(failure).toHaveBeenCalledWith(jobs, expect.objectContaining({ message: 'Installed service group changed' }));
    expect(verify).toHaveBeenCalledTimes(4);
    expect(inspect).toHaveBeenCalledTimes(5);
    expect(spawned).toEqual(['api', 'jobs', 'jobs']);
    expect(supervisor.getChildProcessId(jobs)).toBeNull();
  });
});
