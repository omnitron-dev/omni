import { EventEmitter } from 'node:events';
import { Module, type Application } from '@omnitron-dev/titan';
import { afterEach, expect, it, vi } from 'vitest';
import * as loader from '../../src/orchestrator/bootstrap-loader.js';
import BootstrapProcess from '../../src/orchestrator/bootstrap-process.js';
import * as runtime from '../../src/runtime/context.js';
import * as observer from '../../src/runtime/internal-group-observer.js';

const consumer: runtime.RuntimeInternalGroupObservation['consumer'] =
  Object.freeze({ app: 'reports', releaseId: 'consumer-1', manifestSha256: 'a'.repeat(64) });
const failure = { message: 'Internal service group was not confirmed' };

function response(requestId: string) {
  return {
    type: 'omnitron:internal-services', requestId, ok: true,
    observation: {
      project: 'catalog', stack: 'test', consumer: { ...consumer }, workersReady: false, observedAt: new Date().toISOString(),
      observation: {
        group: 'ledger', networkId: 'b'.repeat(64),
        containers: [{
          id: 'c'.repeat(64), name: 'db', status: 'running', imageId: 'sha256:' + 'd'.repeat(64),
          startedAt: '2024-03-02T01:02:03.123456789Z',
          volumes: [{ name: 'data', target: '/data', readonly: true }],
          ports: [{ host: 8123, container: 8124, bindHost: '127.0.0.1' }],
        }],
      },
    },
  };
}

class Channel extends EventEmitter {
  connected = true;
  send = vi.fn<(
    message: { type: string; requestId: string }, done: (error: Error | null) => void
  ) => boolean>(() => true);
  reply(index = 0) { return response(this.send.mock.calls[index]![0].requestId); }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('offers only the installed bootstrap a non-serialized observer before start, without an eager request', async () => {
  const channel = new Channel();
  const bind = observer.internalGroupObserver;
  vi.spyOn(observer, 'internalGroupObserver').mockImplementation((id, signal) => bind(id, signal, channel));
  class Reports {}
  Module({})(Reports);
  const installed: runtime.InstalledRuntimeContext = {
    state: 'verified', basis: 'verified-installed-runtime', ownerAttestation: null,
    producer: { producerApp: 'sources', releaseId: 'producer-1', manifestSha256: '1'.repeat(64),
      artifactSha256: '2'.repeat(64), projectCommit: '3'.repeat(40), frameworkCommit: '4'.repeat(40) },
    consumer, entry: { mode: 'bootstrap', relativeFile: 'bootstrap.js' }, observedAt: new Date().toISOString(),
    executableSha256: '5'.repeat(64), payloadSha256: '6'.repeat(64),
  };
  let context!: runtime.InstalledRuntimeContext;
  let startup: runtime.RuntimeInternalGroupObservation | undefined;
  channel.send.mockImplementationOnce(({ requestId }) => {
    channel.emit('message', response(requestId));
    return true;
  });
  const verify = vi.spyOn(runtime, 'verifyInstalledRuntime').mockResolvedValue(installed);
  vi.spyOn(runtime, 'importRuntimeModule').mockImplementation(async runtimeContext => ({
    moduleFile: { default: Reports }, runtimeContext,
  }));
  vi.spyOn(loader, 'loadBootstrapConfig').mockResolvedValue({
    name: 'reports', version: '1', processes: [{ name: 'reader', module: './reader.js' }],
    hooks: {
      async beforeStart(app: Application) {
        context = app.container.resolve(runtime.RUNTIME_CONTEXT);
        if (context.state === 'verified') {
          expect(channel.send).not.toHaveBeenCalled();
          startup = await context.observeInternalGroup?.('ledger');
        }
      },
    },
  });
  const launch = { bootstrapPath: '/fixture/bootstrap.js', processName: 'reader' };
  const worker = new BootstrapProcess();
  try {
    await worker.init(launch);
    if (context.state !== 'verified') throw Error('Missing installed runtime');
    expect(Object.isFrozen(context)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(context, 'observeInternalGroup')).toMatchObject({
      value: expect.any(Function), enumerable: false, writable: false,
    });
    expect(JSON.parse(JSON.stringify(context))).toEqual(installed);
    expect(startup?.consumer).toEqual(consumer);
    expect(startup?.workersReady).toBe(false);
    expect(channel.send).toHaveBeenCalledOnce();
    expect(channel.send.mock.calls[0]![0]).toEqual({
      type: 'omnitron:observe-internal-services', requestId: expect.stringMatching(/^[a-f0-9]{32}$/),
    });
    const read = context.observeInternalGroup!;
    const pending = read('ledger');
    const reply = channel.reply(1);
    reply.observation.workersReady = true;
    channel.emit('message', reply);
    await expect(pending).resolves.toEqual(reply.observation);
    const abandoned = read('ledger');
    const rejected = expect(abandoned).rejects.toMatchObject(failure);
    await worker.shutdown();
    await rejected;
    await expect(read('ledger')).rejects.toMatchObject(failure);
    expect(channel.send).toHaveBeenCalledTimes(3);
    expect(channel.eventNames()).toEqual([]);
  } finally { await worker.shutdown(); }
  verify.mockResolvedValue({ state: 'unavailable', reason: 'development' });
  const development = new BootstrapProcess();
  try {
    await development.init(launch);
    expect(context).not.toHaveProperty('observeInternalGroup');
    expect(observer.internalGroupObserver).toHaveBeenCalledOnce();
  } finally { await development.shutdown(); }
});

it('does not reuse a late reply, overlap requests, or send again on timeout', async () => {
  vi.useFakeTimers();
  const channel = new Channel();
  const read = observer.internalGroupObserver(consumer, new AbortController().signal, channel);
  await expect(read('other/group')).rejects.toMatchObject(failure);
  const first = read('ledger');
  await expect(read('ledger')).rejects.toMatchObject(failure);
  const late = channel.reply();
  channel.emit('message', { type: 'heartbeat' });
  const rejected = expect(first).rejects.toMatchObject(failure);
  await vi.advanceTimersByTimeAsync(12_000);
  await rejected;
  expect(channel.eventNames()).toEqual([]);
  expect(channel.send).toHaveBeenCalledOnce();
  const next = read('ledger');
  const current = channel.reply(1);
  expect(current.requestId).not.toBe(late.requestId);
  channel.emit('message', late);
  channel.emit('message', current);
  await expect(next).resolves.toEqual(current.observation);
  expect(channel.eventNames()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it('rejects mismatched, stale, incomplete or expanded observations without disclosing any payload', async () => {
  const channel = new Channel();
  const read = observer.internalGroupObserver(consumer, new AbortController().signal, channel);
  const changes: Array<(reply: ReturnType<typeof response>) => void> = [
    r => { r.ok = false; },
    r => { r.type = 'other'; },
    r => { Object.assign(r, { error: 'private' }); },
    r => { Reflect.deleteProperty(r.observation, 'workersReady'); },
    r => { Object.assign(r.observation, { workersReady: 'true' }); },
    r => { Object.assign(r.observation, { workersReady: 1 }); },
    r => { r.observation.consumer.releaseId = 'producer-1'; },
    r => { r.observation.consumer.app = 'sources'; },
    r => { r.observation.consumer.manifestSha256 = '1'.repeat(64); },
    r => { r.observation.observedAt = '2020-01-01T00:00:00.000Z'; },
    r => { r.observation.observedAt = '2999-01-01T00:00:00.000Z'; },
    r => { r.observation.observation.group = 'other'; },
    r => { r.observation.observation.networkId = 'short'; },
    r => { r.observation.observation.containers.length = 0; },
    r => { const list = r.observation.observation.containers; list.push({ ...list[0]!, name: 'duplicate' }); },
    r => { r.observation.observation.containers[0]!.status = 'exited'; },
    r => { r.observation.observation.containers[0]!.ports[0]!.bindHost = '0.0.0.0'; },
    r => { r.observation.observation.containers[0]!.ports[0]!.host = 65536; },
    r => { Object.assign(r.observation.observation.containers[0]!, { env: ['private'] }); },
  ];
  for (const [index, change] of changes.entries()) {
    const pending = read('ledger');
    const reply = channel.reply(index);
    change(reply);
    channel.emit('message', reply);
    await expect(pending, String(change)).rejects.toMatchObject(failure);
    expect(channel.eventNames()).toEqual([]);
  }
});

it('fails closed on a missing parent, disconnect, or send failure and drops the channel listeners', async () => {
  const channel = new Channel();
  const read = observer.internalGroupObserver(consumer, new AbortController().signal, channel);
  channel.connected = false;
  await expect(read('ledger')).rejects.toMatchObject(failure);
  expect(channel.send).not.toHaveBeenCalled();
  channel.connected = true;
  channel.send.mockImplementationOnce(() => { throw Error('private'); });
  await expect(read('ledger')).rejects.toMatchObject(failure);
  channel.send.mockImplementationOnce((_, done) => { done(Error('private')); return false; });
  await expect(read('ledger')).rejects.toMatchObject(failure);
  const pending = read('ledger');
  channel.emit('disconnect');
  await expect(pending).rejects.toMatchObject(failure);
  expect(channel.eventNames()).toEqual([]);
});
