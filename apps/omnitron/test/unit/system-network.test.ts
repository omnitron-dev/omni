import { EventEmitter, once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker, threadId } from 'node:worker_threads';
import { transform } from 'esbuild';
import { afterEach, expect, it, vi } from 'vitest';

class Thread extends EventEmitter {
  static created: Thread[] = [];
  readonly postMessage = vi.fn();
  readonly terminate = vi.fn(async () => 1);
  readonly ref = vi.fn();
  readonly unref = vi.fn();
  constructor(readonly source: URL, readonly options: unknown) {
    super();
    Thread.created.push(this);
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock('node:worker_threads');
  vi.doUnmock('systeminformation');
  vi.resetModules();
  Thread.created.length = 0;
});

async function client() {
  vi.doMock('node:worker_threads', () => ({ Worker: Thread, parentPort: null, workerData: undefined }));
  vi.doMock('systeminformation', () => ({ default: {} }));
  return (await import('../../src/services/system-network.js')).readLinuxNetwork;
}

it('keeps one isolated reader across samples so the library can compute rates', async () => {
  const read = await client();
  const requests = Array.from({ length: 32 }, read);
  const [thread] = Thread.created;
  expect(Thread.created).toHaveLength(1);
  expect(thread!.source.pathname).toMatch(/\/services\/system-network\.[jt]s$/);
  expect(thread!.options).toEqual({ name: 'omnitron-linux-network', workerData: 'omnitron-linux-network', execArgv: [] });
  expect(thread!.postMessage).toHaveBeenCalledTimes(1);
  const first = { interfaces: [{ iface: 'x' }], stats: [{ iface: 'x', rx_sec: null }] };
  thread!.emit('message', first);
  expect(await Promise.all(requests)).toEqual(Array(32).fill(first));
  const next = read();
  thread!.emit('message', { ...first, stats: [{ iface: 'x', rx_sec: 0 }] });
  expect((await next).stats[0]!.rx_sec).toBe(0);
  expect(Thread.created).toHaveLength(1);
  expect(thread!.unref).toHaveBeenCalledTimes(2);
});

it('keeps the slot until a timed-out worker exits and ignores its late reply', async () => {
  const read = await client();
  vi.useFakeTimers();
  const first = expect(read()).rejects.toThrow('could not be confirmed');
  const old = Thread.created[0]!;
  await vi.advanceTimersByTimeAsync(15_000);
  await first;
  expect(old.terminate).toHaveBeenCalledTimes(1);
  old.emit('message', { interfaces: [], stats: [] });
  await expect(read()).rejects.toThrow('has not stopped');
  expect(Thread.created).toHaveLength(1);
  old.emit('exit', 1);
  const fresh = read();
  old.emit('message', { interfaces: [{ iface: 'late' }], stats: [] });
  Thread.created[1]!.emit('message', { interfaces: [], stats: [] });
  expect(await fresh).toEqual({ interfaces: [], stats: [] });
  expect(vi.getTimerCount()).toBe(0);
});

it('reports a missing section on worker failure and allows a fresh read after exit', async () => {
  const read = await client();
  const first = read();
  Thread.created[0]!.emit('error', Error('untrusted helper output'));
  await expect(first).rejects.toThrow('Network inventory could not be confirmed');
  Thread.created[0]!.emit('exit', 1);
  const retry = read();
  Thread.created[1]!.emit('exit', 0);
  await expect(retry).rejects.toThrow('could not be confirmed');
});

it('samples every interface in serial batches of four and rejects partial inventories', async () => {
  const port = Object.assign(new EventEmitter(), { postMessage: vi.fn() });
  const interfaces = Array.from({ length: 9 }, (_, i) => ({ iface: 'v' + i }));
  const networkInterfaces = vi.fn(async () => interfaces);
  const networkStats = vi.fn(async (names: string) => names.split(',').map(iface => ({ iface })));
  vi.doMock('node:worker_threads', () => ({ Worker: Thread, parentPort: port, workerData: 'omnitron-linux-network' }));
  vi.doMock('systeminformation', () => ({ default: { networkInterfaces, networkStats } }));
  await import('../../src/services/system-network.js');
  port.emit('message');
  await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalledWith({ interfaces, stats: interfaces }));
  expect(networkStats.mock.calls).toEqual([['v0,v1,v2,v3'], ['v4,v5,v6,v7'], ['v8']]);
  networkStats.mockResolvedValueOnce([]).mockRejectedValueOnce(Error('private information'));
  port.emit('message');
  await vi.waitFor(() => expect(port.postMessage).toHaveBeenLastCalledWith(null));
  expect(Thread.created).toHaveLength(0);
});

it('runs the emitted worker from an isolated ESM package with a synthetic statistics library', async () => {
  const root = await mkdtemp(join(tmpdir(), 'network-reader-'));
  let worker: Worker | undefined;
  try {
    const entry = join(root, 'dist/services/system-network.js');
    const dependency = join(root, 'node_modules/systeminformation');
    await mkdir(join(root, 'dist/services'), { recursive: true });
    await mkdir(dependency, { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(join(dependency, 'package.json'), JSON.stringify({ type: 'module', exports: './index.js' }));
    await writeFile(join(dependency, 'index.js'), `
      import { threadId } from 'node:worker_threads';
      let n = 0;
      export default {
        networkInterfaces() { return { iface: 'fixture', threadId }; },
        networkStats(iface) { return [{ iface, rx_sec: n++ === 0 ? null : 10 }]; }
      };
    `);
    const source = await readFile(join(import.meta.dirname, '../../src/services/system-network.ts'), 'utf8');
    await writeFile(entry, (await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' })).code);
    worker = new Worker(entry, { execArgv: [], workerData: 'omnitron-linux-network' });
    expect(worker.threadId).not.toBe(threadId);
    for (const rx_sec of [null, 10]) {
      const reply = once(worker, 'message', { signal: AbortSignal.timeout(5000) });
      worker.postMessage(null);
      expect(await reply).toEqual([{ interfaces: [{ iface: 'fixture', threadId: worker.threadId }],
        stats: [{ iface: 'fixture', rx_sec }] }]);
    }
  } finally {
    await worker?.terminate();
    await rm(root, { recursive: true, force: true });
  }
});
