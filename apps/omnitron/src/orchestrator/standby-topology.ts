import type { IProcessEntry } from '../config/types.js';
import type { InstalledAppBinding } from '../shared/dto/stack-execution.js';

export interface StandbyTask {
  label: string;
  order: 'service' | 'scheduler';
}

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
  sourceManifest: string;
  installed: InstalledAppBinding;
  expiresAt: number;
  portOffset: number;
  processes: Array<{
    name: string;
    module: string;
    instances: number;
    provides: string[];
    sideEffects: 'none' | 'deferred';
    tasks: StandbyTask[];
  }>;
}

export function standbyScope(name: string): boolean {
  return name.split('/')[1] === 'deployed-b';
}

export function standbyName(permit: StandbyPermit): string {
  const parts = /^([a-zA-Z0-9][\w.-]{0,126})\/deployed\/([a-zA-Z0-9][\w.-]{0,126})$/.exec(permit.source);
  if (!parts || !permit.generation || !/^[a-f0-9]{64}$/.test(permit.sourceManifest) ||
      !/^[a-f0-9]{64}$/.test(permit.installed.manifestSha256) ||
      (permit.installed.consumer?.manifestSha256 ?? permit.installed.manifestSha256) === permit.sourceManifest ||
      !Number.isSafeInteger(permit.expiresAt) || permit.expiresAt <= Date.now())
    throw Error('Invalid or expired standby admission');
  return parts[1] + '/deployed-b/' + parts[2];
}

export function listenerPorts(topology: readonly IProcessEntry[]): number[] {
  return topology.flatMap(p => [p.transports?.http, p.transports?.websocket].flatMap(t => t ? [t.port] : []));
}

export function verifyStandbyServices(permit: StandbyPermit | undefined, name: string, actual: { name: string }[]): void {
  if (!permit) return;
  const expected = permit.processes.find(process => process.name === name)?.provides;
  if (!expected || expected.length !== actual.length || expected.some(service => !actual.some(item => item.name === service)))
    throw Error('Standby provider differs from review');
}

/** Validate the entire declaration. Silently dropping a provider can leave a
 * consumer attached to the serving generation or a broken standby. */
export function standbyTopology(topology: IProcessEntry[], permit: Pick<StandbyPermit, 'portOffset' | 'processes'>,
  occupied: number[] = []): IProcessEntry[] {
  const { portOffset, processes } = permit;
  const allowed = new Map(processes.map(p => [p.name, p]));
  if (!Number.isSafeInteger(portOffset) || portOffset <= 0 || portOffset > 65534 ||
      !topology.length || allowed.size !== topology.length || processes.length !== topology.length)
    throw Error('Invalid standby offset or process inventory');
  const result: IProcessEntry[] = topology.map(p => ({ ...p, ...(p.transports && { transports: {
    ...(p.transports.http && { http: { ...p.transports.http } }),
    ...(p.transports.websocket && { websocket: { ...p.transports.websocket } }),
  } }) }));
  const ports = new Set([...occupied, ...listenerPorts(topology)]);
  const providers = new Set<string>();
  for (const process of result) {
    const review = allowed.get(process.name);
    if (!review || (review.sideEffects !== 'none' && review.sideEffects !== 'deferred') || review.module !== process.module ||
        !Number.isSafeInteger(review.instances) || review.instances < 1 || review.instances !== (process.instances ?? 1) ||
        (review.sideEffects === 'deferred' && review.instances !== 1) ||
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
      if (review.instances !== 1 || !Number.isSafeInteger(listener.port) || listener.port < 1 ||
          shifted > 65535 || ports.has(shifted)) throw Error('Unsafe or duplicate standby listener');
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
