import { defineSystem } from '../config/define-system.js';
import type { IAppDefinition, IProcessEntry } from '../config/types.js';
import type { InstalledRuntimeContext, RuntimeStandby } from '../runtime/context.js';
import { listenerPorts, reviewedTasks, requestOnlyTopology, type StandbyPermit } from './standby-topology.js';

export interface RequestOnlySpec {
  portOffset: number;
  processes: Omit<StandbyPermit['processes'][number], 'sideEffects'>[];
}

export interface RequestOnlyDefinition extends IAppDefinition {
  readonly requestOnly: RequestOnlySpec & { protocol: 1 };
}

// A metadata reader gets the declaration and a rejecting hook, never the
// application's hooks. Only the installed adapter in the same SDK instance
// can retrieve the original definition. No environment switch or RPC grant.
const definitions = new WeakMap<IAppDefinition, { original: IAppDefinition; spec: RequestOnlySpec }>();
const reject = Object.freeze({
  beforeCreate() { throw Error('A verified request-only bootstrap adapter is required before module import'); },
});

/** Use as the default export of a separate, sealed bootstrap artifact. */
export function defineRequestOnly(input: IAppDefinition, spec: RequestOnlySpec): RequestOnlyDefinition {
  if ('requestOnly' in input || !spec || !Array.isArray(spec.processes) || !spec.processes.length ||
      spec.processes.length > 128) throw Error('Invalid request-only declaration');
  const definition = defineSystem(input);
  const portOffset = spec.portOffset;
  const processes = spec.processes.map(({ name, module, instances, provides, tasks }) => {
    if (!Array.isArray(provides) || !Array.isArray(tasks) || provides.some(s => typeof s !== 'string' || !s.trim()))
      throw Error('Invalid request-only providers or task list');
    reviewedTasks(tasks);
    return { name, module, instances, provides: [...provides], tasks: tasks.map(({ label, order }) => ({ label, order })) };
  });
  // A background-only module must never be imported, including on automatic
  // restart by an owner that only understands ordinary application launches.
  const selected = definition.processes.filter(p => listenerPorts([p]).length || p.topology?.expose);
  const topology = requestOnlyTopology(selected, {
    portOffset,
    processes: processes.map(p => ({ ...p, sideEffects: p.tasks.length ? 'deferred' : 'none' })),
  });
  const result: RequestOnlyDefinition = {
    ...definition, requestOnly: { protocol: 1, portOffset, processes },
    hooks: reject, processes: topology.map(p => ({ ...p, hooks: reject })),
  };
  definitions.set(result, { original: { ...definition, processes: topology },
    spec: structuredClone({ portOffset, processes }) });
  return result;
}

export interface RequestOnlyRuntime {
  entry: IProcessEntry;
  definition: IAppDefinition;
  offset: number;
  context: RuntimeStandby;
  ready(): void;
}

/** This gate never stores callbacks, issues a grant or transitions to active. */
export function openRequestOnly(definition: IAppDefinition, installed: InstalledRuntimeContext,
  process: string | undefined): RequestOnlyRuntime {
  const sealed = definitions.get(definition);
  const original = sealed?.original;
  const entry = original?.processes.find(p => p.name === process);
  if (!sealed || !original || !entry || installed.state !== 'verified' || installed.entry.mode !== 'bootstrap' ||
      installed.consumer.app !== original.name || !('requestOnly' in definition))
    throw Error('Request-only launch requires its own verified installed entry and declared process');
  const spec = sealed.spec;
  const review = spec.processes.find(p => p.name === process);
  if (!review) throw Error('Missing request-only process');
  const pending = reviewedTasks(review.tasks);
  let closed = false;
  const context: RuntimeStandby = Object.freeze<RuntimeStandby>({
    active: false,
    defer(label, callback, order = 'service') {
      if (closed || typeof callback !== 'function' || pending.get(label) !== order) {
        closed = true;
        throw Error('Unexpected request-only task or closed registration');
      }
      pending.delete(label);
    },
  });
  return {
    entry, definition: original, offset: spec.portOffset, context,
    ready() {
      if (closed || pending.size) throw Error('Incomplete request-only registration');
      closed = true;
    },
  };
}
