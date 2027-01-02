import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HealthMonitorService } from '../../src/workers/health-monitor.service.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(release => { resolve = release; });
  return { promise, resolve };
}

function fixture() {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const monitor = new HealthMonitorService({ logger } as never);
  const remote = {
    ping: vi.fn(async () => ({ reachable: true, latencyMs: 1 })),
    checkSsh: vi.fn(async () => ({ connected: true, latencyMs: 1 })),
    checkRemoteOmnitron: vi.fn(async () => ({ connected: true })),
    dispose: vi.fn(async () => {}),
  };
  const execute = vi.fn(async () => {});
  const db = {
    insertInto: vi.fn(() => ({ values: () => ({ execute }) })),
    destroy: vi.fn(async () => {}),
  };
  const sendIpc = vi.fn();
  Object.assign(monitor, {
    config: { intervalMs: 1000, concurrency: 1, pingEnabled: true, offlineTimeoutMs: 100 },
    remoteOps: remote, db, sendIpc, lastCleanup: Date.now(),
  });
  monitor.updateNodes(JSON.stringify([{ id: 'first' }, { id: 'second' }]));
  return { monitor, remote, db, execute, sendIpc, logger };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv('TITAN_DRAIN_TIMEOUT_MS', '100');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it('forwards the pinned monitor registration on demand and on the periodic round', async () => {
  const { monitor, remote } = fixture();
  const expectedHostFingerprint = 'SHA256:' + 'A'.repeat(43);
  const node = { id: 'first', host: 'node.example', sshPort: 22, sshUser: 'root', expectedHostFingerprint, daemonPort: 9700 };
  remote.checkSsh.mockImplementation(async () => ({ connected: true, latencyMs: 1, os: { platform: 'linux' } }));
  monitor.updateNodes(JSON.stringify([node]));
  monitor.updateConfig(JSON.stringify({ intervalMs: 10, omnitronCheckTimeout: 15000 }));
  await monitor.triggerCheck(node.id);
  await vi.advanceTimersByTimeAsync(10);
  expect(remote.checkRemoteOmnitron).toHaveBeenCalledTimes(2);
  for (const index of [1, 2]) {
    expect(remote.checkRemoteOmnitron).toHaveBeenNthCalledWith(index,
      { host: node.host, username: node.sshUser, port: node.sshPort, expectedHostFingerprint },
      15000, { id: node.id, daemonPort: 9700 });
  }
  remote.checkSsh.mockImplementation(async () => ({ connected: true, latencyMs: 1, os: { platform: 'darwin' } }));
  await monitor.triggerCheck(node.id);
  expect(remote.checkRemoteOmnitron).toHaveBeenLastCalledWith(expect.anything(), 15000, undefined);
  await monitor.shutdown();
});

it('does not resume a scheduled round, start another node or send a late IPC batch after shutdown', async () => {
  const { monitor, remote, db, sendIpc } = fixture();
  const pending = deferred<{ reachable: boolean; latencyMs: number }>();
  remote.ping.mockReturnValueOnce(pending.promise);
  monitor.updateConfig('{"intervalMs":10}');
  await vi.advanceTimersByTimeAsync(10);
  expect(remote.ping).toHaveBeenCalledOnce();
  const closed = monitor.shutdown();
  await vi.advanceTimersByTimeAsync(101);
  await closed;
  pending.resolve({ reachable: true, latencyMs: 1 });
  await vi.advanceTimersByTimeAsync(1);
  expect(remote.ping).toHaveBeenCalledOnce();
  expect(remote.checkSsh).not.toHaveBeenCalled();
  expect(sendIpc).not.toHaveBeenCalled();
  expect(monitor.getStatusSummaries()).toEqual([]);
  expect(db.destroy).toHaveBeenCalledOnce();
  expect(remote.dispose).toHaveBeenCalledOnce();
  monitor.updateConfig('{"intervalMs":20}');
  expect(vi.getTimerCount()).toBe(0);
});

it('joins an admitted manual check and rejects both new and resumed work before disposal', async () => {
  const { monitor, remote, db, sendIpc } = fixture();
  const pending = deferred<{ connected: boolean; latencyMs: number }>();
  remote.checkSsh.mockReturnValueOnce(pending.promise);
  const result = expect(monitor.triggerCheck('first')).rejects.toThrow('shutting down');
  await vi.advanceTimersByTimeAsync(0);
  expect(remote.checkSsh).toHaveBeenCalledOnce();
  const closed = monitor.shutdown();
  const duplicate = monitor.shutdown();
  await expect(monitor.triggerCheck('second')).rejects.toThrow('shutting down');
  await expect(monitor.triggerCheck()).rejects.toThrow('shutting down');
  await vi.advanceTimersByTimeAsync(5);
  expect(remote.dispose).not.toHaveBeenCalled();
  expect(db.destroy).not.toHaveBeenCalled();
  pending.resolve({ connected: true, latencyMs: 10 });
  await Promise.all([result, closed, duplicate]);
  expect(remote.ping).toHaveBeenCalledOnce();
  expect(remote.checkRemoteOmnitron).not.toHaveBeenCalled();
  expect(db.insertInto).not.toHaveBeenCalled();
  expect(sendIpc).not.toHaveBeenCalled();
  expect(db.destroy).toHaveBeenCalledOnce();
  expect(remote.dispose).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('does not issue row retries or broadcast after an in-flight batch insert fails during shutdown', async () => {
  const { monitor, db, execute, sendIpc } = fixture();
  const pending = deferred<void>();
  execute.mockReturnValueOnce(pending.promise.then(() => { throw Error('batch failed'); }));
  const result = expect(monitor.triggerCheck()).rejects.toThrow('shutting down');
  await vi.advanceTimersByTimeAsync(0);
  expect(execute).toHaveBeenCalledOnce();
  const closed = monitor.shutdown();
  await vi.advanceTimersByTimeAsync(1);
  expect(db.destroy).not.toHaveBeenCalled();
  pending.resolve();
  await Promise.all([result, closed]);
  expect(execute).toHaveBeenCalledOnce();
  expect(sendIpc).not.toHaveBeenCalled();
  expect(db.destroy).toHaveBeenCalledOnce();
});

it('starts both resource disposals even if one stalls and reports the bounded failure', async () => {
  const { monitor, db, remote } = fixture();
  db.destroy.mockReturnValueOnce(new Promise<void>(() => {}));
  const result = expect(monitor.shutdown()).rejects.toThrow('cleanup timed out');
  await vi.advanceTimersByTimeAsync(101);
  await result;
  expect(remote.dispose).toHaveBeenCalledOnce();
  expect(db.destroy).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('retains normal single and batched results and leaves no timer for a zero drain window', async () => {
  const { monitor, execute, sendIpc, db } = fixture();
  vi.stubEnv('TITAN_DRAIN_TIMEOUT_MS', '0');
  expect(await monitor.triggerCheck('first')).toMatchObject([{ nodeId: 'first' }]);
  expect((await monitor.triggerCheck()).map(s => s.nodeId)).toEqual(['first', 'second']);
  expect(execute).toHaveBeenCalledTimes(2);
  expect(sendIpc).toHaveBeenCalledTimes(2);
  await monitor.shutdown();
  expect(db.destroy).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
