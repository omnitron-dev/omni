import type { ICache } from './cache.types.js';

/** Calls share a result only within the same decorated method. Mutations
 * supersede all matching methods that use the same backing cache. */
type Tags = readonly string[] | undefined | 'dynamic';
type Read = {
  method: symbol;
  tags: Tags;
  result: Promise<unknown>;
  active: boolean;
  writing: boolean;
};
type Selection = string | ((key: string, tags: Tags) => boolean);
const all = Symbol('all keys');

class Activity {
  readonly reads = new Map<string, Read[]>();
  readonly writes = new Map<string | symbol, Promise<void>>();
}

const active = new WeakMap<ICache<unknown>, Activity>();

function activity(cache: ICache<unknown>): Activity {
  let state = active.get(cache);
  if (!state) active.set(cache, state = new Activity());
  return state;
}

/** Wait only for overlapping writes already dispatched, never for a loader.
 * An earlier rejection belongs to its own caller and cannot skip a deletion. */
export async function mutateDecorated(
  cache: ICache<unknown>,
  selection: Selection,
  apply: () => Promise<unknown>
): Promise<void> {
  const state = activity(cache);
  const waits: Promise<unknown>[] = [];
  const revoke = (key: string, readers: Read[]) => {
    for (let i = readers.length - 1; i >= 0; i--) {
      const read = readers[i]!;
      if (typeof selection !== 'string' && !selection(key, read.tags)) continue;
      read.active = false;
      if (read.writing) waits.push(read.result);
      readers.splice(i, 1);
    }
    if (!readers.length) state.reads.delete(key);
  };
  if (typeof selection === 'string') {
    const readers = state.reads.get(selection);
    if (readers) revoke(selection, readers);
  } else {
    for (const [key, readers] of state.reads) revoke(key, readers);
  }

  // Publish our position before calling an adapter that might reenter.
  const key = typeof selection === 'string' ? selection : all;
  if (key === all) {
    for (const prior of state.writes.values()) waits.push(prior);
  } else {
    const broad = state.writes.get(all);
    const exact = state.writes.get(key);
    if (broad) waits.push(broad);
    if (exact) waits.push(exact);
  }
  const tail = Promise.withResolvers<void>();
  state.writes.set(key, tail.promise);
  try {
    if (waits.length) await Promise.allSettled(waits);
    await apply();
  } finally {
    if (state.writes.get(key) === tail.promise) state.writes.delete(key);
    tail.resolve();
  }
}

export function loadDecorated(
  cache: ICache<unknown>,
  method: symbol,
  key: string,
  tags: Tags,
  load: (read: Read) => Promise<unknown>
): Promise<unknown> {
  const state = activity(cache);
  const readers = state.reads.get(key) ?? [];
  for (const other of readers) if (other.method === method) return other.result;
  // Install ownership before the second cache check can invoke user code.
  const ready = state.writes.size
    ? Promise.all([state.writes.get(all), state.writes.get(key)])
    : Promise.resolve();
  const read: Read = {
    method, tags, active: true, writing: false,
    result: ready.then(() => load(read)).finally(() => {
      if (!read.active) return;
      readers.splice(readers.indexOf(read), 1);
      if (!readers.length) state.reads.delete(key);
    }),
  };
  if (!readers.length) state.reads.set(key, readers);
  readers.push(read);
  return read.result;
}
