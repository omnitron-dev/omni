import { parentPort, Worker, workerData } from 'node:worker_threads';
import si from 'systeminformation';

type Reading = {
  interfaces: si.Systeminformation.NetworkInterfacesData[];
  stats: si.Systeminformation.NetworkStatsData[];
};

const role = 'omnitron-linux-network';

// systeminformation runs synchronous subprocesses per interface on Linux.
// Keep its rate counters in one long-lived worker. Its '*' query expands to
// this same name list but starts a shell for every interface simultaneously.
async function sample(): Promise<Reading> {
  const found = await si.networkInterfaces();
  const interfaces = Array.isArray(found) ? found : [found];
  const stats: Reading['stats'] = [];
  for (let i = 0; i < interfaces.length; i += 4) {
    const names = interfaces.slice(i, i + 4).map(item => item.iface);
    if (names.some(name => !name || name !== name.trim() || /[,|*]/.test(name)))
      throw Error('Network interface cannot be represented in a statistics request');
    stats.push(...await si.networkStats(names.join(',')));
  }
  return { interfaces, stats };
}

if (parentPort && workerData === role) {
  const port = parentPort;
  port.on('message', () => {
    void sample().then(data => port.postMessage(data), () => port.postMessage(null));
  });
}

// The snapshot has its own shorter section budget. Keep ownership even
// after the caller stops waiting. A blocked native call can delay terminate(),
// so the only event that permits a replacement is the old worker's exit.
let worker: Worker | undefined;
let retiring = false;
let pending: { promise: Promise<Reading>; finish: (data: Reading | null) => void } | undefined;

function retire(thread: Worker) {
  if (thread !== worker || retiring) return;
  retiring = true;
  pending?.finish(null);
  void thread.terminate().catch(() => { /* still owns the slot until exit */ });
  thread.unref(); // terminate() can re-reference the worker until it actually exits.
}

function start() {
  // Same ESM file in source and in the sealed dist/services tree.
  const thread = new Worker(new URL(import.meta.url), { workerData: role, name: role, execArgv: [] });
  thread.on('message', (data: Reading | null) => {
    if (thread === worker && !retiring) pending?.finish(data);
  });
  thread.on('error', () => retire(thread));
  thread.on('messageerror', () => retire(thread));
  thread.once('exit', () => {
    if (thread !== worker) return;
    pending?.finish(null);
    worker = undefined;
    retiring = false;
  });
  return thread;
}

export async function readLinuxNetwork(): Promise<Reading> {
  if (pending) return pending.promise;
  if (retiring) throw Error('Previous network reader has not stopped');
  const thread = worker ??= start();
  thread.ref();
  const timer = setTimeout(() => retire(thread), 15_000);
  let finish!: (data: Reading | null) => void;
  const promise = new Promise<Reading>((resolve, reject) => {
    finish = data => {
      clearTimeout(timer);
      pending = undefined;
      thread.unref();
      if (data) resolve(data);
      else reject(Error('Network inventory could not be confirmed'));
    };
  });
  pending = { promise, finish };
  try { thread.postMessage(null); }
  catch { retire(thread); }
  return promise;
}
