/**
 * `stop()` issued while `start()` is still in flight must actually stop.
 *
 * T#59 fixed the concurrent-START half of this: two `start()` calls used to
 * both pass an `isStarted` guard that was only set at the END of the children
 * loop, so every child got spawned twice. The fix tracked the in-flight
 * promise — for `start()`.
 *
 * `stop()` kept the original shape: `if (!this.isStarted) return`, against a
 * flag `doStart()` still assigns only after its last child has spawned. So a
 * shutdown arriving during startup — a SIGTERM while booting — read `false`,
 * concluded there was nothing to stop and returned. The children already
 * spawned kept running, the remaining ones went on spawning, the crash handler
 * stayed registered on the manager, and the caller held a resolved promise
 * telling it the supervisor was down.
 */
import { describe, it, expect, vi } from 'vitest';

import { ProcessSupervisor } from '../src/process-supervisor.js';
import { RestartDecision, SupervisionStrategy } from '../src/types.js';
import type { IProcessManager } from '../src/types.js';

const noopLogger: any = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
  trace: () => undefined,
  fatal: () => undefined,
  child: () => noopLogger,
};

function createMockManager(spawnGate?: Promise<void>, onFirstSpawn?: () => void) {
  const listeners = new Map<string, Array<(...args: any[]) => void>>();
  let nextId = 1;

  const manager: any = {
    on(event: string, fn: any) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    off: vi.fn((event: string, fn: any) => {
      const list = listeners.get(event);
      if (!list) return;
      listeners.set(
        event,
        list.filter((l) => l !== fn)
      );
    }),
    emit(event: string, ...args: any[]) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    },
    spawn: vi.fn(async (cls: any) => {
      const id = nextId++;
      if (id === 1) onFirstSpawn?.();
      if (spawnGate) await spawnGate;
      return { __processId: `pm-${id}`, __cls: cls?.name ?? cls };
    }),
    kill: vi.fn(async () => true),
    pool: vi.fn(),
    getMetrics: vi.fn(async () => null),
    getHealth: vi.fn(async () => null),
    getWorkerHandle: vi.fn((id: string) => ({ id, send: vi.fn() })),
  };

  return manager as IProcessManager;
}

class FakeProcess {}

describe('ProcessSupervisor lifecycle reentry', () => {
  it.each(['start', 'stop'] as const)('tracks the first spawn before it can call %s()', async operation => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let nested!: Promise<void>;
    const manager = createMockManager(release.promise, () => {
      nested = supervisor[operation]();
      entered.resolve();
    });
    const supervisor = ProcessSupervisor.fromConfig(manager, {
      children: [{ name: 'worker', process: FakeProcess }],
    }, noopLogger);

    const starting = supervisor.start();
    await entered.promise;
    release.resolve();
    await Promise.all([starting, nested]);
    if (operation === 'start') await supervisor.stop();
    expect(manager.spawn).toHaveBeenCalledOnce();
    expect(manager.kill).toHaveBeenCalledExactlyOnceWith('pm-1');
    expect(manager.off).toHaveBeenCalledOnce();
    expect(supervisor.running).toBe(false);
    expect(supervisor.getChildNames()).toEqual([]);
  });

  it.each(['stop', 'policy'])('joins a stop requested by the shutdown listener (%s)', async origin => {
    const manager = createMockManager();
    const supervisor = ProcessSupervisor.fromConfig(manager, {
      children: [{ name: 'worker', process: FakeProcess }],
      onChildCrash: async () => RestartDecision.SHUTDOWN,
    }, noopLogger);
    const draining = Promise.withResolvers<void>();
    const release = Promise.withResolvers<boolean>();
    vi.mocked(manager.kill).mockImplementationOnce(() => {
      draining.resolve();
      return release.promise;
    });
    let shutdowns = 0;
    let nested!: Promise<void>;
    supervisor.on('shutdown', () => {
      if (++shutdowns === 1) nested = supervisor.stop();
    });
    await supervisor.start();
    let first: Promise<void> | undefined;
    if (origin === 'stop') first = supervisor.stop();
    else manager.emit('process:crash', { id: 'pm-1' }, Error('crash'));
    await draining.promise;
    const joined = supervisor.stop();
    release.resolve(true);
    await Promise.all([first, nested, joined]);
    expect(shutdowns).toBe(1);
    expect(manager.kill).toHaveBeenCalledExactlyOnceWith('pm-1');
    expect(manager.off).toHaveBeenCalledOnce();
    expect(supervisor.running).toBe(false);
    expect(supervisor.getChildNames()).toEqual([]);
  });
});

describe('ProcessSupervisor — stop() during an in-flight start()', () => {
  it('keeps ownership after a partial critical start until stop has completed', async () => {
    const manager = createMockManager();
    const supervisor = ProcessSupervisor.fromConfig(manager, {
      children: [
        { name: 'worker', process: FakeProcess },
        { name: 'api', process: FakeProcess, critical: true },
      ],
    }, noopLogger);
    const spawn = vi.mocked(manager.spawn).getMockImplementation()!;
    vi.mocked(manager.spawn).mockImplementationOnce(spawn).mockRejectedValueOnce(Error('boot failed'));
    await expect(supervisor.start()).rejects.toThrow('boot failed');
    await expect(supervisor.start()).rejects.toThrow(/partially started/);
    expect(manager.spawn).toHaveBeenCalledTimes(2);
    await supervisor.stop();
    expect(manager.kill).toHaveBeenCalledExactlyOnceWith('pm-1');
    await supervisor.start();
    expect(supervisor.getChildNames()).toEqual(['worker', 'api']);
    await supervisor.stop();
    expect(manager.kill).toHaveBeenCalledTimes(3);
  });

  it('tears the children down instead of resolving as a no-op', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const manager = createMockManager(gate);
    const m = manager as any;

    const supervisor = ProcessSupervisor.fromConfig(
      manager,
      {
        strategy: SupervisionStrategy.ONE_FOR_ONE,
        children: [
          { name: 'a', process: FakeProcess as any },
          { name: 'b', process: FakeProcess as any },
        ],
      } as any,
      noopLogger
    );

    const starting = supervisor.start();
    const stopping = supervisor.stop();
    release();
    await Promise.all([starting, stopping]);

    // Every child that was spawned must have been killed.
    expect(m.spawn).toHaveBeenCalledTimes(2);
    expect(m.kill).toHaveBeenCalledTimes(2);

    // And the crash handler must be off the manager, or a child dying after
    // shutdown would still be restarted by a supervisor nobody is running.
    expect(m.off).toHaveBeenCalledWith('process:crash', expect.any(Function));
  });

  it('leaves a never-started supervisor alone', async () => {
    const manager = createMockManager();
    const m = manager as any;
    const supervisor = ProcessSupervisor.fromConfig(
      manager,
      { strategy: SupervisionStrategy.ONE_FOR_ONE, children: [] } as any,
      noopLogger
    );

    await supervisor.stop();

    expect(m.kill).not.toHaveBeenCalled();
  });
});
