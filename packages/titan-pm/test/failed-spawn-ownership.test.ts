import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { ProcessSupervisor } from '../src/process-supervisor.js';
import { ProcessManager } from '../src/process-manager.js';
import { NetronClient } from '../src/netron-client.js';
import { SupervisionStrategy } from '../src/types.js';

const fakeFork = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), fork: fakeFork }));
vi.mock('../src/liveness.js', () => ({ isAlive: () => true }));
vi.mock('../src/confirm-death.js', () => ({
  confirmDeath: async (child: { exitCode: number | null }) => ({
    dead: child.exitCode !== null, waitedMs: 0, state: 'fixture',
  }),
}));

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode = null;
  constructor(readonly pid: number, readonly behavior: string) { super(); }

  kill() {
    if (this.behavior === 'throws') throw Error('signal rejected');
    if (this.behavior === 'confirmed') this.exit();
    return true;
  }

  exit() {
    if (this.exitCode !== null) return;
    this.exitCode = 0;
    this.emit('exit', 0, null);
  }
}

// The worker has already reported ready. The control connection fails before
// the manager can publish a proxy. Only a confirmed exit allows another fork.
it.each(['confirmed', 'unconfirmed', 'throws'])('retains ownership after a failed handshake (%s)', async outcome => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  const first = new FakeChild(1_900_000_000, outcome);
  const replacement = new FakeChild(first.pid + 1, 'confirmed');
  const jobs = outcome === 'unconfirmed' ? new FakeChild(first.pid + 2, 'confirmed') : undefined;
  const planned = jobs ? [jobs, first, replacement] : [first, replacement];
  const handshake = Promise.withResolvers<void>();
  const recovered = Promise.withResolvers<void>();
  let overlap = false;
  fakeFork.mockReset().mockImplementation(() => {
    const child = planned[fakeFork.mock.calls.length - 1];
    if (!child) throw Error('Unexpected additional fork');
    if (child === replacement && first.exitCode === null) overlap = true;
    setImmediate(() => child.emit('message', { type: 'ready' }));
    return child;
  });
  expect(fork).toBe(fakeFork);
  const logger = createNullLogger();
  const pm = new ProcessManager(logger, { isolation: 'child', livenessSweepIntervalMs: 0 });
  vi.spyOn((pm as any).spawner, 'setupTransport').mockResolvedValue({ type: 'unix', url: 'unix:///fixture' });
  vi.spyOn(NetronClient.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn(NetronClient.prototype, 'connect').mockImplementation(async () => {
    if (planned[fakeFork.mock.calls.length - 1] !== first) return;
    handshake.resolve();
    const error = Error('control handshake failed');
    throw outcome === 'throws' ? Object.freeze(error) : error;
  });
  vi.spyOn(NetronClient.prototype, 'disconnect').mockResolvedValue(undefined);
  const supervisor = ProcessSupervisor.fromConfig(pm, {
    maxRestarts: 1,
    strategy: jobs ? SupervisionStrategy.ONE_FOR_ALL : SupervisionStrategy.ONE_FOR_ONE,
    children: [
      ...(jobs ? [{ name: 'jobs', process: import.meta.filename, spawnOptions: { name: 'jobs' } }] : []),
      { name: 'http', process: import.meta.filename, spawnOptions: { name: 'http' } },
    ],
  }, logger);
  supervisor.on('child:recovery-stopped', () => recovered.resolve());
  supervisor.on('child:started', name => { if (name === 'http') recovered.resolve(); });

  // Attach the rejection handler before allowing the termination ladder to run.
  async function rejectsCleanup(action: Promise<unknown>) {
    const error = action.then(() => undefined, reason => reason);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await error).toBeInstanceOf(Error);
  }

  try {
    const started = supervisor.start();
    await handshake.promise;
    expect(pm.getForkedPids().has(first.pid)).toBe(true);
    const original = pm.listProcesses().find(info => info.name === 'http')!;
    await vi.advanceTimersByTimeAsync(4_100);
    await started;
    await vi.advanceTimersByTimeAsync(10_000);
    await recovered.promise;
    expect(overlap).toBe(false);
    if (outcome !== 'confirmed') {
      expect(original.pid).toBe(first.pid);
      expect(pm.getWorkerHandle(original.id)?.pid).toBe(first.pid);
      expect(fakeFork).toHaveBeenCalledTimes(planned.length - 1);
      if (jobs) expect(jobs.exitCode).toBeNull();
      expect(supervisor.getChildProcessId('http')).toBeNull();
      await rejectsCleanup(pm.kill(original.id));
      expect(pm.getWorkerHandle(original.id)?.pid).toBe(first.pid);
      if (outcome === 'throws') {
        await rejectsCleanup(supervisor.stop());
        first.exit();
        await supervisor.stop();
        expect(fakeFork).toHaveBeenCalledOnce();
        return;
      }
      first.exit();
      await supervisor.restartChild('http');
    }
    expect(fakeFork).toHaveBeenCalledTimes(planned.length);
    if (jobs) expect(jobs.exitCode).toBeNull();
    const id = supervisor.getChildProcessId('http');
    expect(id).toBeTruthy();
    expect(pm.getProcess(id!)?.pid).toBe(replacement.pid);
  } finally {
    first.exit();
    replacement.exit();
    jobs?.exit();
    vi.useRealTimers();
    await supervisor.stop();
    await pm.shutdown();
    vi.restoreAllMocks();
  }
}, 3_000);
