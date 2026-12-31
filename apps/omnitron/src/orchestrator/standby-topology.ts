import { validateProcessTopology } from '../config/define-system.js';
import type { IProcessEntry } from '../config/types.js';
import type { AppReadinessConfig } from '../health/contracts.js';
import type { InstalledAppBinding } from '../shared/dto/stack-execution.js';

import type { StandbyProcess, StandbyTask } from '../config/managed-handoff.js';
export type { StandbyTask } from '../config/managed-handoff.js';

export function reviewedTasks(tasks: readonly StandbyTask[]): Map<string, StandbyTask['order']> {
  if (!Array.isArray(tasks) || tasks.length > 128) throw Error('Invalid standby task inventory');
  const seen = new Map<string, StandbyTask['order']>();
  for (const task of tasks) {
    if (!task || typeof task.label !== 'string' || !task.label || task.label.length > 256 ||
        task.label.trim() !== task.label || seen.has(task.label) ||
        (task.order !== 'service' && task.order !== 'scheduler')) throw Error('Invalid standby task inventory');
    seen.set(task.label, task.order);
  }
  return seen;
}

/** An owner review of the exact installed code, including hooks and DI startup.
 * Passive behaviour cannot be inferred from the presence of a listener. */
export interface StandbyPermit {
  source: string;
  generation: string;
  /** The stopped generation being replaced at the destination, verified by the owner. */
  replaces?: string;
  sourceManifest: string;
  installed: InstalledAppBinding;
  expiresAt: number;
  portOffset: number;
  processes: StandbyProcess[];
}

export function standbyScope(name: string): boolean {
  return name.split('/')[1] === 'deployed-b';
}

type StandbyRoute = Pick<StandbyPermit, 'portOffset' | 'replaces'> & { source?: string };

/** The child's first shifted launch only needs an offset. Reusing a slot
 * always requires its direction and the retired destination generation. */
function standbyTarget({ source, replaces, portOffset }: StandbyRoute): string | undefined {
  if (!Number.isSafeInteger(portOffset) || portOffset < 0 || portOffset > 65534 ||
      (replaces !== undefined && (typeof replaces !== 'string' || !replaces || replaces.trim() !== replaces)))
    throw Error('Invalid standby offset or replacement');
  if (source === undefined && replaces === undefined && portOffset > 0) return undefined;
  const parts = typeof source === 'string' && /^([a-zA-Z0-9][\w.-]{0,126})\/(deployed|deployed-b)\/([a-zA-Z0-9][\w.-]{0,126})$/.exec(source);
  if (!parts) throw Error('Invalid standby source');
  const returning = parts[2] === 'deployed-b';
  if (returning !== (portOffset === 0) || (returning && replaces === undefined))
    throw Error('Standby offset or replacement does not match the source');
  return parts[1] + (returning ? '/deployed/' : '/deployed-b/') + parts[3];
}

export function standbyName(permit: StandbyPermit): string {
  const target = standbyTarget(permit);
  if (!target || !permit.generation || permit.generation === permit.replaces || !/^[a-f0-9]{64}$/.test(permit.sourceManifest) ||
      !/^[a-f0-9]{64}$/.test(permit.installed.manifestSha256) ||
      (permit.installed.consumer?.manifestSha256 ?? permit.installed.manifestSha256) === permit.sourceManifest ||
      !Number.isSafeInteger(permit.expiresAt) || permit.expiresAt <= Date.now())
    throw Error('Invalid or expired standby admission');
  return target;
}

export function listenerPorts(topology: readonly Pick<IProcessEntry, 'transports'>[]): number[] {
  return topology.flatMap(p => [p.transports?.http, p.transports?.websocket].flatMap(t => t ? [t.port] : []));
}

/** Bind app-owned loopback probes to the HTTP listener in the reviewed
 * topology. External dependencies and the immutable admission stay intact. */
export function standbyReadiness(config: AppReadinessConfig, shifted: readonly IProcessEntry[], offset: number): AppReadinessConfig {
  if (!offset) return config;
  const ports = new Set(shifted.flatMap(p => p.transports?.http ? [p.transports.http.port] : []));
  return { ...config, probes: config.probes.map(probe => {
    if (probe.type !== 'http') return probe;
    const url = new URL(probe.url);
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) return probe;
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80)) + offset;
    if (!ports.has(port)) return probe;
    url.hostname = '127.0.0.1';
    url.port = String(port);
    return { ...probe, url: url.href };
  }) };
}

export function verifyStandbyServices(permit: StandbyPermit | undefined, name: string, actual: { name: string }[]): void {
  if (!permit) return;
  const expected = permit.processes.find(process => process.name === name)?.provides;
  if (!expected || expected.length !== actual.length || expected.some(service => !actual.some(item => item.name === service)))
    throw Error('Standby provider differs from review');
}

/** Validate the entire declaration. Silently dropping a provider can leave a
 * consumer attached to the serving generation or a broken standby. */
export function standbyTopology(topology: IProcessEntry[], permit: StandbyRoute & Pick<StandbyPermit, 'processes'>,
  occupied: number[] = []): IProcessEntry[] {
  return reviewedTopology(topology, permit, occupied, false);
}

/** Providers serving requests may run a fixed-size pool. They have no
 * activation path, and each member registers its own disabled tasks. */
export function requestOnlyTopology(topology: IProcessEntry[], permit: Pick<StandbyPermit, 'portOffset' | 'processes'>) {
  if (topology.some(p => !listenerPorts([p]).length && !p.topology?.expose))
    throw Error('Request-only topology cannot import background workers');
  return reviewedTopology(topology, permit, [], true);
}

function reviewedTopology(topology: IProcessEntry[], permit: StandbyRoute & Pick<StandbyPermit, 'processes'>,
  occupied: number[], requestOnly: boolean): IProcessEntry[] {
  standbyTarget(permit);
  const { portOffset, processes } = permit;
  const allowed = new Map(processes.map(p => [p.name, p]));
  if (!topology.length || allowed.size !== topology.length || processes.length !== topology.length)
    throw Error('Invalid standby process inventory');
  validateProcessTopology({ name: 'standby', processes: topology });
  const result: IProcessEntry[] = topology.map(p => ({ ...p, ...(p.transports && { transports: {
    ...(p.transports.http && { http: { ...p.transports.http } }),
    ...(p.transports.websocket && { websocket: { ...p.transports.websocket } }),
  } }) }));
  // On return those base ports are precisely the requested listeners.
  // Actual live bindings, and duplicates within the request, still block them.
  const ports = new Set(occupied);
  if (portOffset > 0) for (const port of listenerPorts(topology)) ports.add(port);
  const providers = new Set<string>();
  for (const process of result) {
    const review = allowed.get(process.name);
    if (!review || (review.sideEffects !== 'none' && review.sideEffects !== 'deferred') || review.module !== process.module ||
        !Number.isSafeInteger(review.instances) || review.instances < 1 || review.instances !== (process.instances ?? 1) ||
        (!requestOnly && review.sideEffects === 'deferred' && review.instances !== 1) ||
        Boolean(process.topology?.expose) !== Boolean(review.provides.length) ||
        (!listenerPorts([process]).length && !review.provides.length && review.sideEffects !== 'deferred') ||
        process.scaling?.strategy === 'auto')
      throw Error('Unreviewed standby process');
    const tasks = reviewedTasks(review.tasks);
    if (review.sideEffects === 'none' ? tasks.size !== 0 :
      (listenerPorts([process]).length > 0 || process.topology?.expose) && tasks.size === 0)
      throw Error('Standby task inventory does not match the process');
    allowed.delete(process.name);
    for (const service of review.provides) {
      if (!service || providers.has(service)) throw Error('Ambiguous standby provider');
      providers.add(service);
    }
    for (const listener of [process.transports?.http, process.transports?.websocket]) {
      if (!listener) continue;
      const shifted = listener.port + portOffset;
      if (shifted > 65535 || ports.has(shifted)) throw Error('Unsafe or duplicate standby listener');
      ports.add(shifted);
      listener.host = '127.0.0.1';
      listener.port = shifted;
    }
  }
  if (!result.some(p => p.transports?.http) ||
      result.some(p => p.topology?.access?.some(service => !providers.has(service))))
    throw Error('Incomplete standby topology');
  return result;
}
