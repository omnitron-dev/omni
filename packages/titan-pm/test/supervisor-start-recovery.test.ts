import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { ProcessSupervisor } from '../src/process-supervisor.js';
import { RestartDecision, SupervisionStrategy, type ISupervisorConfig } from '../src/types.js';

const supervisors: ProcessSupervisor[] = [];
const pair = () => [{ name: 'worker', process: '/worker' }, { name: 'peer', process: '/peer' }];
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  await Promise.all(supervisors.splice(0).map(supervisor => supervisor.stop()));
  vi.useRealTimers();
});
function fixture(config: Partial<ISupervisorConfig> = {}) {
  let id = 0;
  const events = new EventEmitter();
  const manager = Object.assign(events, {
    spawn: vi.fn(async () => ({ __processId: `p${++id}` })), kill: vi.fn(async () => true),
  });
  const supervisor = ProcessSupervisor.fromConfig(manager as never, {
    strategy: SupervisionStrategy.ONE_FOR_ONE, maxRestarts: 3, window: 1000,
    backoff: { type: 'fixed', initial: 10, max: 10 },
    children: [{ name: 'worker', process: '/fixture/worker' }], ...config,
  }, createNullLogger());
  supervisors.push(supervisor);
  return { manager, supervisor };
}

it('retries an initial noncritical startup failure without losing its declaration', async () => {
  const { manager, supervisor } = fixture();
  manager.spawn.mockRejectedValueOnce(new Error('database down')).mockRejectedValueOnce(new Error('still down'));
  const failed = vi.fn(); supervisor.on('child:start-failed', failed);
  await supervisor.start();
  await vi.advanceTimersByTimeAsync(50);
  expect(manager.spawn).toHaveBeenCalledTimes(3);
  expect(failed).toHaveBeenCalledTimes(2);
  expect(supervisor.getChildProxy('worker')).not.toBeNull();
});

it.each(Object.values(SupervisionStrategy))('joins drain on stop without admitting another spawn (%s)', async strategy => {
  const { manager, supervisor } = fixture({ strategy });
  const release = Promise.withResolvers<boolean>();
  manager.kill.mockImplementationOnce(() => release.promise);
  await supervisor.start();
  manager.emit('process:crash', { id: 'p1' }, Error('crash'));
  await vi.advanceTimersByTimeAsync(20);
  expect(manager.kill).toHaveBeenCalledExactlyOnceWith('p1');
  const stopped = vi.fn();
  const done = supervisor.stop().then(stopped);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).not.toHaveBeenCalled();
  } finally {
    release.resolve(true);
    await done;
  }
  expect(manager.kill).toHaveBeenCalledOnce();
  expect(manager.spawn).toHaveBeenCalledOnce();
  expect(supervisor.getChildNames()).toEqual([]);
});

it.each(['kill', 'spawn'])('joins targeted %s before either stop caller can start another generation', async phase => {
  const { manager, supervisor } = fixture();
  await supervisor.start();
  const resume = Promise.withResolvers<void>();
  if (phase === 'kill') manager.kill.mockImplementationOnce(async () => { await resume.promise; return true; });
  else manager.spawn.mockImplementationOnce(async () => { await resume.promise; return { __processId: 'retiring' }; });
  const repair = supervisor.restartChild('worker');
  await vi.advanceTimersByTimeAsync(0);
  const stopped = vi.fn();
  const first = supervisor.stop().then(stopped);
  const next = supervisor.stop().then(() => supervisor.start());
  try {
    expect(manager.kill).toHaveBeenCalledExactlyOnceWith('p1');
    expect(manager.spawn).toHaveBeenCalledTimes(phase === 'kill' ? 1 : 2);
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).not.toHaveBeenCalled();
  } finally {
    resume.resolve();
    await Promise.all([repair, first, next]);
  }
  expect(manager.kill).toHaveBeenCalledTimes(phase === 'kill' ? 1 : 2);
  if (phase === 'spawn') expect(manager.kill).toHaveBeenCalledWith('retiring');
  expect(supervisor.getAllProcessIds()).toEqual(['p2']);
  await supervisor.stop();
  expect(manager.kill).toHaveBeenLastCalledWith('p2');
  expect(manager.listenerCount('process:crash')).toBe(0);
});

it.each(['targeted', 'automatic'])('joins an admitted %s repair of the same child', async firstRepair => {
  const { manager, supervisor } = fixture();
  await supervisor.start();
  const release = Promise.withResolvers<boolean>();
  manager.kill.mockImplementationOnce(() => release.promise);
  const first = firstRepair === 'targeted' ? supervisor.restartChild('worker') : undefined;
  if (!first) manager.emit('process:crash', { id: 'p1' }, Error('crash'));
  await vi.advanceTimersByTimeAsync(10);
  const second = supervisor.restartChild('worker');
  await vi.advanceTimersByTimeAsync(0);
  release.resolve(true);
  await Promise.all([first, second]);
  expect(manager.kill).toHaveBeenCalledExactlyOnceWith('p1');
  expect(manager.spawn).toHaveBeenCalledTimes(2);
  expect(supervisor.getAllProcessIds()).toEqual(['p2']);
  expect(supervisor.getRestartCount('worker')).toBe(firstRepair === 'targeted' ? 0 : 1);
  await supervisor.stop();
  expect(manager.kill).toHaveBeenCalledTimes(2);
  expect(manager.kill).toHaveBeenLastCalledWith('p2');
});

it('does not serialize independent targeted repairs behind a slow sibling', async () => {
  const { manager, supervisor } = fixture({ children: pair() });
  await supervisor.start();
  const release = Promise.withResolvers<boolean>();
  manager.kill.mockImplementationOnce(() => release.promise);
  const worker = supervisor.restartChild('worker');
  await vi.advanceTimersByTimeAsync(0);
  const ready = vi.fn();
  const peer = supervisor.restartChild('peer').then(ready);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toHaveBeenCalledOnce();
    expect(supervisor.getChildProcessId('peer')).toBe('p3');
  } finally {
    release.resolve(true);
    await Promise.all([peer, worker]);
  }
  expect(supervisor.getChildProcessId('worker')).toBe('p4');
});

it('leaves the shutdown inventory to stop when a targeted request arrives during drain', async () => {
  const { manager, supervisor } = fixture({ children: pair() });
  await supervisor.start();
  const release = Promise.withResolvers<boolean>();
  manager.kill.mockImplementationOnce(() => release.promise);
  const stopping = supervisor.stop();
  await vi.advanceTimersByTimeAsync(0);
  const attempts = Promise.allSettled([supervisor.restartChild('worker')]);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.kill).toHaveBeenCalledExactlyOnceWith('p2');
  } finally {
    release.resolve(true);
    await Promise.all([stopping, attempts]);
  }
  expect(manager.kill).toHaveBeenCalledTimes(2);
  expect(manager.spawn).toHaveBeenCalledTimes(2);
  expect(supervisor.getChildNames()).toEqual([]);
});

it('drains a pending targeted replacement with its group before ONE_FOR_ALL starts any new child', async () => {
  const policy = Promise.withResolvers<RestartDecision>();
  const onChildCrash = vi.fn<NonNullable<ISupervisorConfig['onChildCrash']>>()
    .mockReturnValueOnce(policy.promise).mockResolvedValue(RestartDecision.RESTART);
  const { manager, supervisor } = fixture({ children: pair(), strategy: SupervisionStrategy.ONE_FOR_ALL, onChildCrash });
  manager.spawn.mockRejectedValueOnce(Error('worker unavailable'));
  await supervisor.start();
  const ready = Promise.withResolvers<{ __processId: string }>();
  manager.spawn.mockImplementationOnce(() => ready.promise);
  manager.emit('process:crash', { id: 'p1' }, Error('peer failed'));
  const worker = supervisor.restartChild('worker');
  try {
    await vi.advanceTimersByTimeAsync(20);
    expect(manager.spawn).toHaveBeenCalledTimes(3);
  } finally {
    ready.resolve({ __processId: 'repair' });
    policy.resolve(RestartDecision.IGNORE);
    await worker;
  }
  await vi.advanceTimersByTimeAsync(20);
  expect(manager.kill).toHaveBeenCalledTimes(2);
  expect(manager.kill).toHaveBeenCalledWith('repair');
  expect(manager.kill).toHaveBeenCalledWith('p1');
  expect(manager.spawn).toHaveBeenCalledTimes(5);
  expect(manager.kill.mock.invocationCallOrder[1]).toBeLessThan(manager.spawn.mock.invocationCallOrder[3]!);
  expect(supervisor.getAllProcessIds()).toHaveLength(2);
  await supervisor.stop();
  expect(manager.kill).toHaveBeenCalledTimes(4);
});

it('retains the stopped prefix for the next ONE_FOR_ALL recovery after a partial drain', async () => {
  const { manager, supervisor } = fixture({ children: pair(), strategy: SupervisionStrategy.ONE_FOR_ALL });
  const rejected = vi.fn();
  supervisor.on('child:recovery-stopped', rejected);
  await supervisor.start();
  const failure = Error('peer stop unconfirmed');
  manager.kill.mockResolvedValueOnce(true).mockRejectedValueOnce(failure);
  manager.emit('process:crash', { id: 'p2' }, Error('peer crashed'));
  await vi.advanceTimersByTimeAsync(100);
  expect(manager.kill.mock.calls).toEqual([['p1'], ['p2']]);
  expect(rejected).toHaveBeenCalledExactlyOnceWith('peer', expect.objectContaining({ cause: failure }));
  expect(manager.spawn).toHaveBeenCalledTimes(2);
  expect(supervisor.getAllProcessIds()).toEqual(['p2']);

  manager.emit('process:crash', { id: 'p2' }, Error('peer failed again'));
  await vi.advanceTimersByTimeAsync(20);
  expect(manager.kill.mock.calls).toEqual([['p1'], ['p2'], ['p2']]);
  expect(manager.spawn).toHaveBeenCalledTimes(4);
  expect(supervisor.getChildProcessId('worker')).toBe('p3');
  expect(supervisor.getChildProcessId('peer')).toBe('p4');
});

it('queues a crash outside the REST_FOR_ONE tail while the tail is escalating', async () => {
  const { manager, supervisor } = fixture({
    children: pair(), strategy: SupervisionStrategy.REST_FOR_ONE,
    onChildCrash: async child => child.name === 'peer' ? RestartDecision.ESCALATE : RestartDecision.RESTART,
  });
  await supervisor.start();
  const drain = Promise.withResolvers<boolean>();
  manager.kill.mockImplementationOnce(() => drain.promise);
  manager.emit('process:crash', { id: 'p2' }, Error('peer escalated'));
  try {
    await vi.advanceTimersByTimeAsync(0);
    manager.emit('process:crash', { id: 'p1' }, Error('unrelated worker failure'));
    await vi.advanceTimersByTimeAsync(20);
    expect(manager.kill).toHaveBeenCalledExactlyOnceWith('p2');
    expect(manager.spawn).toHaveBeenCalledTimes(2);
  } finally {
    drain.resolve(true);
  }
  await vi.advanceTimersByTimeAsync(20);
  expect(manager.kill.mock.calls).toEqual([['p2'], ['p1']]);
  expect(supervisor.getChildProcessId('worker')).toBe('p3');
  expect(supervisor.getChildProcessId('peer')).toBeNull();
});

it('reserves the recovery loop before a policy synchronously reports a peer crash', async () => {
  const policy = Promise.withResolvers<RestartDecision>();
  const calls: string[] = [];
  const { manager, supervisor } = fixture({
    children: pair(),
    onChildCrash(child) {
      calls.push(child.name);
      if (calls.length === 1) manager.emit('process:crash', { id: 'p2' }, Error('peer crashed'));
      return policy.promise;
    },
  });
  await supervisor.start();
  manager.emit('process:crash', { id: 'p1' }, Error('worker crashed'));
  await vi.advanceTimersByTimeAsync(0);
  const stopped = vi.fn();
  const done = supervisor.stop().then(stopped);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect.soft(calls).toEqual(['worker']);
    expect(stopped).toHaveBeenCalledOnce();
  } finally {
    policy.reject(Error('late decision'));
    await done;
  }
  expect(manager.kill).toHaveBeenCalledTimes(2);
  expect(manager.spawn).toHaveBeenCalledTimes(2);
});

it('gives a repaired child its own deadline when it crashes before the old backoff expires', async () => {
  const { manager, supervisor } = fixture({ maxRestarts: 1 });
  manager.spawn.mockRejectedValueOnce(Error('startup failed'));
  await supervisor.start();
  await vi.advanceTimersByTimeAsync(5);
  await supervisor.restartChild('worker');
  const repaired = supervisor.getChildProcessId('worker');
  manager.emit('process:crash', { id: repaired }, Error('new failure'));
  await vi.advanceTimersByTimeAsync(6);
  expect(supervisor.getRestartCount('worker')).toBe(0);
  expect(manager.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5);
  expect(supervisor.getRestartCount('worker')).toBe(1);
  expect(manager.kill).toHaveBeenCalledExactlyOnceWith(repaired);
  expect(manager.spawn).toHaveBeenCalledTimes(3);
  expect(supervisor.getChildProcessId('worker')).not.toBe(repaired);
});

it.each(['worker', 'peer'])('does not block recovery of %s on a superseded policy', async name => {
  const pending = Promise.withResolvers<RestartDecision>();
  const onChildCrash = vi.fn<NonNullable<ISupervisorConfig['onChildCrash']>>()
    .mockReturnValueOnce(pending.promise).mockResolvedValue(RestartDecision.RESTART);
  const { manager, supervisor } = fixture({
    children: pair(), onChildCrash,
  });
  manager.spawn.mockRejectedValueOnce(Error('startup failed'));
  const stopped = vi.fn();
  supervisor.on('child:recovery-stopped', stopped);
  try {
    await supervisor.start();
    expect(onChildCrash).toHaveBeenCalledOnce();
    await supervisor.restartChild('worker');
    const id = supervisor.getChildProcessId(name);
    manager.emit('process:crash', { id }, Error('fresh crash'));
    await vi.advanceTimersByTimeAsync(20);
    expect(onChildCrash).toHaveBeenCalledTimes(2);
    expect(manager.kill).toHaveBeenCalledExactlyOnceWith(id);
    expect(supervisor.getChildProcessId(name)).not.toBe(id);
    expect(supervisor.getChildNames()).toHaveLength(2);
  } finally {
    pending.reject(Error('late policy failure'));
  }
  await vi.advanceTimersByTimeAsync(20);
  expect(stopped).not.toHaveBeenCalled();
  expect(manager.spawn).toHaveBeenCalledTimes(4);
});

it('stops without waiting for an undecided recovery policy', async () => {
  const policy = Promise.withResolvers<RestartDecision>();
  const { manager, supervisor } = fixture({ onChildCrash: () => policy.promise });
  manager.spawn.mockRejectedValueOnce(Error('startup failed'));
  await supervisor.start();
  const stopped = vi.fn();
  const done = supervisor.stop().then(stopped);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toHaveBeenCalledOnce();
    expect(manager.listenerCount('process:crash')).toBe(0);
  } finally {
    policy.resolve(RestartDecision.RESTART);
    await done;
  }
  expect(manager.spawn).toHaveBeenCalledOnce();
});

it.each(['shutdown', 'reject'])('ignores a superseded policy result (%s)', async outcome => {
  const policy = Promise.withResolvers<RestartDecision>();
  const { manager, supervisor } = fixture({ onChildCrash: () => policy.promise });
  manager.spawn.mockRejectedValueOnce(Error('startup failed'));
  const stopped = vi.fn();
  supervisor.on('child:recovery-stopped', stopped);
  await supervisor.start();
  await supervisor.restartChild('worker');
  const repaired = supervisor.getChildProcessId('worker');
  if (outcome === 'reject') policy.reject(Error('stale policy'));
  else policy.resolve(RestartDecision.SHUTDOWN);
  await vi.advanceTimersByTimeAsync(20);
  expect(stopped).not.toHaveBeenCalled();
  expect(supervisor.getChildProcessId('worker')).toBe(repaired);
  expect(manager.kill).not.toHaveBeenCalled();
});

it('still reports a teardown failure after a restart has been admitted', async () => {
  const { manager, supervisor } = fixture();
  const failure = Error('stop unconfirmed');
  const stopped = vi.fn();
  supervisor.on('child:recovery-stopped', stopped);
  await supervisor.start();
  manager.kill.mockRejectedValueOnce(failure);
  manager.emit('process:crash', { id: 'p1' }, Error('crash'));
  await vi.advanceTimersByTimeAsync(20);
  expect(stopped).toHaveBeenCalledExactlyOnceWith('worker', expect.objectContaining({ cause: failure }));
  expect(manager.spawn).toHaveBeenCalledOnce();
});

it('continues bounded recovery when a crash restart itself cannot boot', async () => {
  const { manager, supervisor } = fixture();
  await supervisor.start();
  manager.spawn.mockRejectedValueOnce(new Error('dependency lost')).mockRejectedValueOnce(new Error('dependency unavailable'));
  manager.emit('process:crash', { id: 'p1' }, new Error('connection closed'));
  await vi.advanceTimersByTimeAsync(80);
  expect(manager.spawn).toHaveBeenCalledTimes(4);
  expect(supervisor.getChildProxy('worker')).not.toBeNull();
});

it('stops at the configured budget and leaves the last failure observable', async () => {
  const { manager, supervisor } = fixture({ maxRestarts: 2 });
  manager.spawn.mockRejectedValue(new Error('authentication refused'));
  const stopped = vi.fn(); supervisor.on('child:recovery-stopped', stopped);
  await supervisor.start(); await vi.advanceTimersByTimeAsync(100);
  expect(manager.spawn).toHaveBeenCalledTimes(3);
  expect(stopped).toHaveBeenCalledWith('worker', expect.objectContaining({ message: 'authentication refused' }));
  await vi.advanceTimersByTimeAsync(2000);
  expect(manager.spawn).toHaveBeenCalledTimes(3);
});

it('honours zero retries and allows an explicit retry of the missing child', async () => {
  const { manager, supervisor } = fixture({ maxRestarts: 0 });
  manager.spawn.mockRejectedValueOnce(new Error('not ready'));
  await supervisor.start(); await vi.advanceTimersByTimeAsync(100);
  expect(manager.spawn).toHaveBeenCalledTimes(1);
  await supervisor.restartChild('worker');
  expect(supervisor.getChildProxy('worker')).not.toBeNull();
});

it('preserves fail-fast critical initial startup', async () => {
  const { manager, supervisor } = fixture({ children: [{ name: 'worker', process: '/fixture/worker', critical: true }] });
  manager.spawn.mockRejectedValue(new Error('fatal configuration'));
  await expect(supervisor.start()).rejects.toThrow('fatal configuration');
  await vi.advanceTimersByTimeAsync(100);
  expect(manager.spawn).toHaveBeenCalledTimes(1);
});

it('cancels retries immediately on stop and never resurrects the child', async () => {
  const { manager, supervisor } = fixture();
  manager.spawn.mockRejectedValue(new Error('unavailable'));
  await supervisor.start(); await supervisor.stop(); await vi.advanceTimersByTimeAsync(500);
  expect(manager.spawn).toHaveBeenCalledTimes(1);
  expect(manager.listenerCount('process:crash')).toBe(0);
});

it('joins an in-flight restart before stopping its newly ready process', async () => {
  const { manager, supervisor } = fixture();
  await supervisor.start();
  let ready!: (proxy: { __processId: string }) => void;
  manager.spawn.mockImplementationOnce(() => new Promise(resolve => { ready = resolve; }));
  manager.emit('process:crash', { id: 'p1' }, new Error('crash'));
  await vi.advanceTimersByTimeAsync(20);
  const stopping = supervisor.stop();
  ready({ __processId: 'late' }); await stopping;
  expect(manager.kill).toHaveBeenCalledWith('late');
  expect(supervisor.getChildProxy('worker')).toBeNull();
});

it('coalesces duplicate crash reports while a restart waits', async () => {
  const { manager, supervisor } = fixture(); await supervisor.start();
  for (let i = 0; i < 4; i++) {
    manager.emit('process:crash', { id: 'p1' }, new Error('same crash'));
    await vi.advanceTimersByTimeAsync(3);
  }
  // Duplicate reports must not shift the first deadline at t=10.
  expect(manager.spawn).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(100);
  expect(manager.spawn).toHaveBeenCalledTimes(2);
});

it('honours a shutdown decision without waiting on its own recovery loop', async () => {
  const { manager, supervisor } = fixture({ onChildCrash: async () => RestartDecision.SHUTDOWN });
  await supervisor.start(); manager.emit('process:crash', { id: 'p1' }, new Error('stop tree'));
  await vi.advanceTimersByTimeAsync(100);
  expect(supervisor.getChildProxy('worker')).toBeNull();
  expect(manager.listenerCount('process:crash')).toBe(0);
});

describe.each([SupervisionStrategy.ONE_FOR_ALL, SupervisionStrategy.REST_FOR_ONE])('%s', strategy => {
  it('retains a failed child in declaration order through group recovery', async () => {
    const { manager, supervisor } = fixture({ strategy, children: [
      { name: 'dependency', process: '/fixture/dependency' }, { name: 'consumer', process: '/fixture/consumer' },
    ] });
    manager.spawn.mockRejectedValueOnce(new Error('dependency unavailable'));
    await supervisor.start(); await vi.advanceTimersByTimeAsync(100);
    expect(supervisor.getChildProxy('dependency')).not.toBeNull();
    expect(supervisor.getChildProxy('consumer')).not.toBeNull();
    expect(manager.spawn).toHaveBeenCalledTimes(4);
  });
});

it('retries a critical child after a later crash without changing fail-fast initial startup', async () => {
  const { manager, supervisor } = fixture({ children: [{ name: 'worker', process: '/fixture/worker', critical: true }] });
  await supervisor.start();
  manager.spawn.mockRejectedValueOnce(new Error('temporary dependency outage'));
  manager.emit('process:crash', { id: 'p1' }, new Error('disconnected'));
  await vi.advanceTimersByTimeAsync(100);
  expect(manager.spawn).toHaveBeenCalledTimes(3);
  expect(supervisor.getChildProxy('worker')).not.toBeNull();
});

it('retains a crash reported while another initial child is still starting', async () => {
  const { manager, supervisor } = fixture({ children: [
    { name: 'worker', process: '/fixture/worker' }, { name: 'slow', process: '/fixture/slow' },
  ] });
  let ready!: (proxy: { __processId: string }) => void;
  manager.spawn.mockResolvedValueOnce({ __processId: 'early' })
    .mockImplementationOnce(() => new Promise(resolve => { ready = resolve; }));
  const starting = supervisor.start(); await vi.advanceTimersByTimeAsync(0);
  manager.emit('process:crash', { id: 'early' }, new Error('early crash'));
  ready({ __processId: 'slow' }); await starting; await vi.advanceTimersByTimeAsync(100);
  expect(manager.spawn).toHaveBeenCalledTimes(3);
  expect(supervisor.getChildProxy('worker').__processId).not.toBe('early');
});
