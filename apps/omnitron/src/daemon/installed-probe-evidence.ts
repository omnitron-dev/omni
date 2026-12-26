import { once } from 'node:events';
import { readlink } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { ExecutionEngine } from '@xec-sh/core';

import { validateReadiness } from '../health/contracts.js';
import { connectedReadinessFailure } from '../health/readiness.js';
import type { OrchestratorService } from '../orchestrator/orchestrator.service.js';
import type { ExecutionSnapshot } from './execution-host.js';
import type { ExecutionClient } from './execution-client.js';

type Health = Awaited<ReturnType<OrchestratorService['getHealth']>>;
type Observation = NonNullable<Health[string]>;
type Observer = Pick<ExecutionClient, 'controlledOwnerSnapshot'>;

function unique<T>(items: T[] | null | undefined, match: (value: T) => boolean) {
  const found = items?.filter(match);
  return found?.length === 1 ? found[0] : undefined;
}

/** The owner of an installed bootstrap knows the supervised child and its
 * listener. Never accept a URL, port or PID from a caller or diagnostic text. */
export function installedHttpTarget(snapshot: ExecutionSnapshot, name: string, answer: Observation) {
  if (snapshot.status.phase !== 'active' || snapshot.status.pending || snapshot.devMode || snapshot.watchEnabled ||
      snapshot.capabilities?.['readinessFailureSamples'] !== undefined || snapshot.capabilities?.['installedStackStart'] !== 1 ||
      snapshot.watchedApps.some(watch => watch.name === name) ||
      !/^[\w.-]+\/deployed\/[\w.-]+$/.test(name) || answer.status !== 'unhealthy' || !answer.generation ||
      answer.failedProbes !== undefined) return undefined;
  const app = unique(snapshot.apps, item => item.info.name === name);
  if (!app?.declaredReadiness) return undefined;
  const { entry, info } = app;
  if (entry.name !== name || !entry.bootstrap || entry.watch || !entry.releaseRoot || entry.releaseRoot !== entry.cwd ||
      info.mode !== 'bootstrap' || info.status !== 'online' || info.restarts !== 0 ||
      info.generation !== answer.generation || info.release?.state !== 'confirmed' ||
      info.release.launchId !== info.generation || info.release.basis !== 'verified-launch') return undefined;
  const config = entry.readiness;
  if (!config || config.probes.length !== 1) return undefined;
  validateReadiness(config, 'bootstrap');
  const probe = config.probes[0]!;
  if (probe.type !== 'http' || !unique(answer.checks, check =>
    check.name === 'readiness: ' + probe.name && check.status === 'fail')) return undefined;
  const listener = unique(app.topology, proc => Boolean(proc.transports?.http));
  const http = listener?.transports?.http;
  if (!listener || !http || (listener.instances ?? 1) !== 1 || !['127.0.0.1', '0.0.0.0'].includes(http.host ?? '') ||
      !Number.isSafeInteger(http.port) || http.port < 1024 || http.port > 65535 ||
      probe.url !== 'http://127.0.0.1:' + http.port + '/health') return undefined;
  const proc = unique(info.processes, child => child.name === listener.name);
  const child = unique(app.children, item => item.name === name + '/' + listener.name);
  if (!child?.processId || !proc?.pid || proc.status !== 'online' || proc.restarts !== 0 ||
      proc.instances !== 1 || proc.declaredInstances !== 1) return undefined;
  const worker = unique(snapshot.workers, item => item.info.id === child.processId);
  if (!worker || worker.pid !== proc.pid || worker.info.status !== 'running' ||
      !Number.isSafeInteger(worker.info.startTime) || worker.info.startTime <= 0 ||
      (worker.info.pid !== undefined && worker.info.pid !== worker.pid)) return undefined;
  return { name, generation: info.generation, origin: info.release, appPid: info.pid, startedAt: app.startedAt,
    process: child.processId, pid: proc.pid, birth: worker.info.startTime, host: http.host!, port: http.port,
    probe, timeout: config.timeoutMs ?? 3000 };
}

type Target = NonNullable<ReturnType<typeof installedHttpTarget>>;

/** The remote end of a fresh connection must also belong to the supervised
 * process. Listener inspection alone could race a rebind or a proxy. */
export function socketDescriptor(line: string, target: Target, clientPort?: number) {
  const match = /^(LISTEN|ESTAB)\s+\d+\s+\d+\s+([\d.:]+)\s+([\d.:*]+)\s+users:\(\("[^"\n]+",pid=(\d+),fd=(\d+)\)\)$/.exec(line.trim());
  if (!match || Number(match[4]) !== target.pid ||
      (clientPort ? match[1] !== 'ESTAB' || match[2] !== '127.0.0.1:' + target.port || match[3] !== '127.0.0.1:' + clientPort :
        match[1] !== 'LISTEN' || match[2] !== target.host + ':' + target.port || match[3] !== '0.0.0.0:*')) return undefined;
  return match[5];
}

let engine: ExecutionEngine | undefined;

async function socketIdentity(target: Target, signal: AbortSignal, clientPort?: number) {
  const filter = 'sport = :' + target.port + (clientPort ? ' and dport = :' + clientPort : '');
  engine ??= new ExecutionEngine({ defaultShell: false, preferLocal: false, quiet: true, enableEvents: false, retry: { retries: 0 } });
  const result = await engine.execute({ adapter: 'local', command: '/usr/bin/ss',
    args: [clientPort ? '-Htnp4' : '-Hltnp4', filter], envMode: 'replace', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    shell: false, timeout: 0, signal, maxBuffer: 8192, nothrow: true });
  const fd = socketDescriptor(result.stdout, target, clientPort);
  if (!fd || result.exitCode !== 0 || result.stderr.trim() || result.stdout.length >= 8192) return undefined;
  const inode = await readlink('/proc/' + target.pid + '/fd/' + fd);
  return /^socket:\[\d+\]$/.test(inode) ? inode : undefined;
}

async function confirm(target: Target, signal: AbortSignal) {
  const birth = readProcessLifetime(target.pid);
  if (birth.state !== 'alive') return undefined;
  const listener = await socketIdentity(target, signal);
  if (!listener || signal.aborted) return undefined;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(target.timeout)]);
  const socket = createConnection({ host: '127.0.0.1', port: target.port, family: 4, signal: deadline });
  socket.on('error', () => socket.destroy());
  try {
    await once(socket, 'connect', { signal: deadline });
    if (!socket.localPort || !await socketIdentity(target, deadline, socket.localPort)) return undefined;
    const sample = await connectedReadinessFailure(target.probe, socket, deadline);
    if (!sample || await socketIdentity(target, signal) !== listener ||
        !isDeepStrictEqual(readProcessLifetime(target.pid), birth)) return undefined;
    return sample;
  } finally { socket.destroy(); }
}

export function retainedMeasurement(before: ExecutionSnapshot, after: ExecutionSnapshot) {
  return after.revision > before.revision && /^[a-f0-9]{64}$/.test(before.inventoryDigest) &&
    after.inventoryDigest === before.inventoryDigest &&
    isDeepStrictEqual(before.status.owner, after.status.owner) &&
    isDeepStrictEqual(before.status.controller, after.status.controller) &&
    isDeepStrictEqual(before.watchedApps, after.watchedApps);
}

// Share only in-flight requests for one owner and one exact launch. Duplicate
// observations carry the original failure time, never the later caller's time.
const pending = new WeakMap<Observer, Map<string, ReturnType<typeof confirm>>>();
function sampleOnce(owner: Observer, snapshot: ExecutionSnapshot, target: Target, signal: AbortSignal) {
  const key = JSON.stringify([snapshot.status.controller, snapshot.inventoryDigest, target]);
  const group = pending.get(owner) ?? new Map<string, ReturnType<typeof confirm>>();
  const existing = group.get(key);
  if (existing) return existing;
  if (group.size >= 8) return undefined;
  pending.set(owner, group);
  const running = confirm(target, signal).catch(() => undefined).finally(() => group.delete(key));
  group.set(key, running);
  return running;
}

/** A cached failing answer is only a reason to check. Keep the owner's verdict
 * even if this independent observation times out, succeeds or loses its grant. */
export async function observeInstalledFailures(owner: Observer, answers: Health) {
  const candidates = Object.entries(answers).filter((item): item is [string, Observation] =>
    item[1]?.status === 'unhealthy' && item[1].generation !== undefined &&
    item[1].checks.some(check => check.status === 'fail' && check.name.startsWith('readiness: ')));
  if (!candidates.length || candidates.length > 8) return answers;
  const signal = AbortSignal.timeout(5000);
  const before = await owner.controlledOwnerSnapshot();
  if (signal.aborted) return answers;
  const measured = await Promise.all(candidates.map(async ([name, answer]) => {
    const target = installedHttpTarget(before, name, answer);
    if (!target) return undefined;
    const sample = await sampleOnce(owner, before, target, signal);
    return sample ? { target, sample, name, answer } : undefined;
  }));
  if (signal.aborted || !measured.some(Boolean)) return answers;
  const after = await owner.controlledOwnerSnapshot(before.status.controller);
  if (signal.aborted || !retainedMeasurement(before, after)) return answers;
  const result = { ...answers };
  for (const item of measured) {
    if (item && isDeepStrictEqual(item.target, installedHttpTarget(after, item.name, item.answer)))
      result[item.name] = { ...item.answer, failedProbes: [item.sample] };
  }
  return result;
}
