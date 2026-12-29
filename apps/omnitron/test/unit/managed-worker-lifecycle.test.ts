import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Application, ApplicationState, Module } from '@omnitron-dev/titan';
import type { IAppDefinition } from '../../src/config/types.js';
import * as loader from '../../src/orchestrator/bootstrap-loader.js';
import BootstrapProcess from '../../src/orchestrator/bootstrap-process.js';
import * as runtime from '../../src/runtime/context.js';
import HealthMonitorProcess from '../../src/workers/health-monitor-process.js';
import { HealthMonitorService } from '../../src/workers/health-monitor.service.js';

afterEach(() => { vi.restoreAllMocks(); });

@Module({})
class WorkerModule {}

// Keep the ordinary adapter, Titan application, DI and hooks. Only the
// project's two imported files are supplied in memory.
function bootstrap(hooks: NonNullable<IAppDefinition['hooks']>) {
  vi.spyOn(loader, 'loadBootstrapConfig').mockResolvedValueOnce({
    name: 'fixture', version: '1.0.0', processes: [{ name: 'jobs', module: './worker.js', hooks }],
  });
  vi.spyOn(runtime, 'importRuntimeModule').mockImplementationOnce(async runtimeContext => ({
    moduleFile: { default: WorkerModule }, runtimeContext,
  }));
  const worker = new BootstrapProcess();
  const init = () => worker.init({ bootstrapPath: join(import.meta.dirname, 'bootstrap.js'), processName: 'jobs' });
  return { worker, init };
}

describe('application bootstrap before PM has installed its shutdown hook', () => {
  it('stops a running app once when afterStart fails and preserves that failure through cleanup', async () => {
    const failure = Error('afterStart failed');
    const stop = vi.spyOn(Application.prototype, 'stop');
    const events: string[] = [];
    let started!: Application;
    const { worker, init } = bootstrap({
      async afterStart(app) { started = app; events.push(app.state); throw failure; },
      async beforeStop() { events.push('beforeStop'); throw Error('beforeStop failed'); },
      async afterStop() { events.push(started.state); throw Error('afterStop failed'); },
    });
    await expect(init()).rejects.toBe(failure);
    expect(events).toEqual([ApplicationState.Started, 'beforeStop', ApplicationState.Stopped]);
    await worker.shutdown();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(await worker.checkHealth()).toMatchObject({ status: 'unhealthy' });
  });

  it('disposes eager providers on a pre-start failure even when disposal itself fails', async () => {
    const failure = Error('beforeStart failed');
    const disposed = vi.fn();
    const { worker, init } = bootstrap({
      async beforeStart(app: Application) {
        const dispose = app.container.dispose.bind(app.container);
        vi.spyOn(app.container, 'dispose').mockImplementation(async () => {
          await dispose();
          disposed();
          throw Error('disposal failed');
        });
        throw failure;
      },
    });
    await expect(init()).rejects.toBe(failure);
    expect(disposed).toHaveBeenCalledOnce();
    await worker.shutdown();
    expect(disposed).toHaveBeenCalledOnce();
  });

  it('leaves a failed Titan start to its own module rollback', async () => {
    const stop = vi.spyOn(Application.prototype, 'stop');
    const { worker, init } = bootstrap({
      async beforeStart(app: Application) { app.onStart(() => { throw Error('Titan start failed'); }); },
    });
    await expect(init()).rejects.toThrow('Titan start failed');
    await worker.shutdown();
    expect(stop).not.toHaveBeenCalled();
  });
});

describe('PM-managed health monitor', () => {
  const deps = { configJson: '{}', nodesJson: '[]' };
  it('leaves process handlers with PM and joins concurrent teardown', async () => {
    const signals = ['SIGTERM', 'SIGINT', 'SIGHUP', 'uncaughtException', 'unhandledRejection'] as const;
    // LoggerModule installs independent once-only flushers on SIGTERM/SIGINT.
    const listeners = () => signals.map(signal => process.rawListeners(signal).filter(fn => !('listener' in fn)));
    const before = listeners();
    vi.spyOn(HealthMonitorService.prototype, 'init').mockResolvedValue(undefined);
    const serviceStop = vi.spyOn(HealthMonitorService.prototype, 'shutdown').mockResolvedValue(undefined);
    const stop = vi.spyOn(Application.prototype, 'stop');
    const worker = new HealthMonitorProcess();
    await worker.init(deps);
    try {
      expect(listeners()).toEqual(before);
    } finally {
      await Promise.all([worker.shutdown(), worker.shutdown()]);
    }
    expect(serviceStop).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    expect(serviceStop).toHaveBeenCalledBefore(stop);
  });

  it('stops Titan even if both worker initialization and service cleanup fail', async () => {
    const failure = Error('monitor failed');
    vi.spyOn(HealthMonitorService.prototype, 'init').mockRejectedValue(failure);
    const serviceStop = vi.spyOn(HealthMonitorService.prototype, 'shutdown').mockRejectedValue(Error('cleanup failed'));
    const stop = vi.spyOn(Application.prototype, 'stop');
    const worker = new HealthMonitorProcess();
    await expect(worker.init(deps)).rejects.toBe(failure);
    expect(stop).toHaveBeenCalledOnce();
    await expect(worker.shutdown()).rejects.toThrow('cleanup failed');
    expect(serviceStop).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });
});
