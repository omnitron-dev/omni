import 'reflect-metadata';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Application, Module } from '@omnitron-dev/titan';
import { PreparedWork } from '@omnitron-dev/titan/lifecycle';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { ProcessManager, ProcessStatus, type ISpawnOptions } from '@omnitron-dev/titan-pm';
import { defineEcosystem } from '../../src/config/define-ecosystem.js';
import { defineSystem } from '../../src/config/define-system.js';
import * as metadata from '../../src/project/bootstrap-metadata.js';
import * as loader from '../../src/orchestrator/bootstrap-loader.js';
import BootstrapProcess from '../../src/orchestrator/bootstrap-process.js';
import { OrchestratorService } from '../../src/orchestrator/orchestrator.service.js';
import * as runtime from '../../src/runtime/context.js';

@Module({})
class WorkerModule {}

const key = '49649697-00c4-4054-b871-a3e330461764';
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

// Exercise the owner, supervisor, manager, bootstrap adapter and Titan.
// Supply the build and OS workers in memory. No external store or listener.
function fixture(probe = false) {
  const bootstrap = join(import.meta.dirname, 'fixture.js');
  const state = {
    broken: false, healthy: true, lost: false, pending: false, partial: false,
    claim: 'claimed' as 'claimed' | 'committed' | 'unknown',
  };
  const claimed = Promise.withResolvers<void>();
  const draining = Promise.withResolvers<void>();
  const completion = Promise.withResolvers<void>();
  const calls: string[] = [], effects: string[] = [], events: string[] = [];
  class Pool { dispose() { events.push('disposed'); } }
  const definition = defineSystem({
    name: 'fixture', version: '1.0.0',
    processes: [
      { name: 'jobs', module: './jobs.js', activation: 'after-ready', health: { enabled: false }, hooks: {
        async prepare(_app, signal) {
          let job: Promise<void> | undefined;
          events.push('prepare');
          signal.addEventListener('abort', () => events.push('abort'), { once: true });
          return {
            operationId: key,
            async claim(id) {
              events.push('claim:' + id);
              claimed.resolve();
              if (state.pending) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
              return state.claim;
            },
            async activate(id) {
              calls.push(id);
              effects.push(id);
              if (state.partial) throw Error('Object B failed after A; transaction rolled back');
              if (state.lost) throw Error('Lost acknowledgement after commit');
              job = completion.promise;
            },
            async drain() {
              if (job) { draining.resolve(); await job; }
              events.push('drain');
            },
          };
        },
        async beforeStop() { events.push('beforeStop'); },
      } },
      { name: 'http', module: './http.js', critical: false, health: { enabled: false }, hooks: {
        async afterCreate(app: Application) {
          app.container.register(Pool, { useClass: Pool });
          app.container.resolve(Pool);
          events.push('opened');
          if (state.broken) throw Error('HTTP afterCreate');
        },
        async onHealthCheck() { return { status: state.healthy ? 'healthy' : 'unhealthy' }; },
      } },
    ],
  });
  vi.spyOn(loader, 'loadBootstrapConfig').mockResolvedValue(definition);
  vi.spyOn(runtime, 'importRuntimeModule').mockImplementation(async runtimeContext => ({
    moduleFile: { default: WorkerModule }, runtimeContext,
  }));
  vi.spyOn(metadata, 'metadataSourceChanged').mockReturnValue(false);
  const logger = createNullLogger();
  const pm = new ProcessManager(logger, { livenessSweepIntervalMs: 0 });
  let pid = 100;
  const deadlines: number[] = [];
  Object.assign(pm, { spawner: { async spawn(_path: unknown, opts: ISpawnOptions) {
    const worker = new BootstrapProcess();
    await worker.init(opts.dependencies as Parameters<BootstrapProcess['init']>[0]);
    let live = true;
    return {
      id: opts.processId, pid: ++pid, status: ProcessStatus.RUNNING, onExit: vi.fn(), isAlive: () => live,
      proxy: { __processId: opts.processId, __getHealth: worker.checkHealth.bind(worker),
        __preparedWork: worker.__preparedWork.bind(worker) },
      async terminate(options?: { shutdownTimeout?: number }) {
        if (opts.dependencies?.['processName'] === 'jobs') deadlines.push(opts.shutdownTimeout!, options!.shutdownTimeout!);
        await worker.shutdown();
        live = false;
      },
    };
  } } });
  const owner = new OrchestratorService(logger, pm, {} as never, import.meta.dirname);
  owner.devMode = true;
  const graph = { definition, metadata: {} };
  const accepted = vi.fn();
  let watching = true;
  Object.assign(owner, {
    bootstrapRuntime: async () => bootstrap, ensureBootReconciled: vi.fn(), ensureMetricsPolling: vi.fn(),
    persistState: vi.fn(), startPostOnlineCooldown: vi.fn(), prepareInitialGraph: async () => graph,
    readLaunchDefinition: async () => graph,
    buildService: {
      isWatching: () => watching, unwatchApp: () => { watching = false; }, watchRevision: () => ({}),
      prepareWatchBuild: async () => ({ commit: vi.fn(), discard: vi.fn(), result: { bootstrapPath: bootstrap, modulePaths: new Map() } }),
      acceptWatchBuild: accepted,
    },
  });
  const launch = () => owner.startApp({ name: 'fixture', bootstrap, watch: import.meta.dirname,
    ...(probe && { readiness: { probes: [{ name: 'api', type: 'http' as const, url: 'http://localhost/ready' }] } }),
  }, defineEcosystem({ apps: [] }));
  return { launch, owner, state, claimed, calls, effects, events, deadlines, accepted, draining, completion,
    async close() { completion.resolve(); await owner.stopApp('fixture'); await pm.shutdown(); } };
}

describe('after-ready work', () => {
  it('requires the prepare hook, owner proof and a real readiness source for a listener', async () => {
    expect(() => defineSystem({ name: 'fixture', version: '1', processes: [
      { name: 'jobs', module: './jobs.js', activation: 'after-ready' },
    ] })).toThrow(/prepare/);
    const run = fixture();
    const deps = { bootstrapPath: join(import.meta.dirname, 'fixture.js'), processName: 'jobs' };
    try {
      await expect(new BootstrapProcess().init(deps)).rejects.toThrow(/matching owner/);
      await expect(new BootstrapProcess().init({ ...deps, __preparedProof: 'f'.repeat(64), __requireHealth: true }))
        .rejects.toThrow(/listener health/);
      expect(run.events).toEqual([]);
    } finally { await run.close(); }
  });

  it('rejects partial startup, admits one edit and drains the job before replacing it', async () => {
    const run = fixture();
    try {
      run.state.broken = true;
      await expect(run.launch()).rejects.toThrow('HTTP afterCreate');
      expect(run.calls).toEqual([]);
      expect(run.events).toEqual(['prepare', 'opened', 'disposed', 'abort', 'drain', 'beforeStop']);
      run.state.broken = false;
      await run.owner.restartAfterChange('fixture');
      expect(run.accepted).toHaveBeenCalledTimes(1);
      expect(run.calls).toEqual([key]);
      run.state.claim = 'committed';
      const replacement = run.owner.reloadApp('fixture');
      await run.draining.promise;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      setTimeout(run.completion.resolve, 6_000);
      vi.advanceTimersByTime(5_999);
      expect(run.events.filter(e => e === 'prepare')).toHaveLength(2);
      vi.advanceTimersByTime(1);
      vi.useRealTimers();
      await expect(replacement).resolves.toMatchObject({ status: 'online' });
      expect(run.events.slice(-6)).toEqual(['abort', 'drain', 'beforeStop', 'prepare', 'opened', 'claim:' + key]);
      expect(run.deadlines).toEqual([15000, 15000, 15000, 15000]);
      expect(run.calls).toEqual([key]);
    } finally {
      vi.useRealTimers();
      await run.close();
    }
  });

  it.each([false, true])('blocks unready siblings and unknown outcomes after a committed or partial effect (partial=%s)', async partial => {
    const run = fixture();
    try {
      run.state.healthy = false;
      await expect(run.launch()).rejects.toThrow(/readiness/);
      expect(run.events).not.toContain('claim:' + key);
      run.state.healthy = true;
      run.state.lost = !partial;
      run.state.partial = partial;
      await expect(run.launch()).rejects.toThrow(partial ? /rolled back/ : /acknowledgement/);
      run.state.claim = 'unknown';
      await expect(run.launch()).rejects.toThrow(/uncertain/);
      if (!partial) {
        run.state.claim = 'committed';
        await expect(run.launch()).resolves.toMatchObject({ status: 'online' });
      }
      expect(run.calls).toEqual([key]);
      expect(run.effects).toEqual([key]);
    } finally { await run.close(); }
  });

  it('checks the declared readiness route again after the durable claim, before activation', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response()).mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    const run = fixture(true);
    try {
      await expect(run.launch()).rejects.toThrow(/readiness.*activate/);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(run.events).toContain('claim:' + key);
      expect(run.calls).toEqual([]);
      expect(run.events.slice(-3)).toEqual(['abort', 'drain', 'beforeStop']);
    } finally { await run.close(); }
  });

  it('keeps a lost reply terminal for one worker even on concurrent duplicate grants', async () => {
    const decision = Promise.withResolvers<'claimed'>();
    const claim = vi.fn(() => decision.promise);
    const activate = vi.fn(async () => { throw Error('Unacknowledged'); });
    const drain = vi.fn(async () => {});
    const work = await PreparedWork.prepare(async () => ({ operationId: key, claim, activate, drain }));
    const claiming = work.claim();
    await expect(work.activate()).rejects.toThrow('not claimed');
    decision.resolve('claimed');
    await Promise.all([claiming, work.claim()]);
    await Promise.all([work.activate(), work.activate()].map(p => expect(p).rejects.toThrow('Unacknowledged')));
    await expect(work.activate()).rejects.toThrow('Unacknowledged');
    await Promise.all([work.drain(), work.drain()]);
    await expect(work.claim()).rejects.toThrow();
    expect(claim).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledTimes(1);
    expect(drain).toHaveBeenCalledTimes(1);
  });

  it('revokes a queued activation on stop and never retries from a stale watch event', async () => {
    const run = fixture();
    try {
      run.state.pending = true;
      const attempt = expect(run.launch()).rejects.toThrow(/Stop interrupted/);
      await run.claimed.promise;
      await run.owner.stopApp('fixture');
      await attempt;
      await run.owner.restartAfterChange('fixture');
      expect(run.calls).toEqual([]);
      expect(run.events.slice(-3)).toEqual(['abort', 'drain', 'beforeStop']);
    } finally { await run.close(); }
  });
});
