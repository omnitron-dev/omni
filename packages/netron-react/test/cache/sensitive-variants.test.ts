import { expect, it, vi } from 'vitest';
import { QueryCache } from '../../src/cache/query-cache.js';
import { sensitiveKey } from '../../src/cache/sensitive-key.js';
import type { QueryKey } from '../../src/core/types.js';

const key = ['access', { doc: 2 }] as const;
const other = ['access', { doc: 3 }] as const;
const secret = sensitiveKey(key, 42);
const next = sensitiveKey(key, 43);
const keys = [key, secret, next] as const;
function read(cache: QueryCache, target: QueryKey, infinite = false) {
  let signal!: AbortSignal;
  let reply!: (value: string) => void;
  let fail!: (error: Error) => void;
  const promise = cache.getOrCreateFetch(target, input => {
    signal = input;
    return new Promise<string>((resolve, reject) => { reply = resolve; fail = reject; });
  }, Infinity, infinite);
  return { signal, promise, reply, fail };
}

it.each(['remove', 'invalidate'] as const)('%s detaches every old variant before any abort listener runs', async action => {
  const cache = new QueryCache({ gcEnabled: false });
  const unrelated = read(cache, other);
  const original = [...keys.map(k => read(cache, k)), read(cache, key, true)];
  const fresh = vi.fn(async () => 'fresh');
  let replacement!: Promise<string>;
  let seen: boolean[] = [];
  original[0]!.signal.addEventListener('abort', () => {
    seen = [...keys.map(k => cache.isFetching(k)), cache.isFetching(key, true)];
    replacement = cache.getOrCreateFetch(secret, fresh);
  });
  cache[action](['access', { doc: 2 }]);
  expect(seen).toEqual([false, false, false, false]);
  expect(fresh).toHaveBeenCalledTimes(1);
  expect(original.every(request => request.signal.aborted)).toBe(true);
  expect(unrelated.signal.aborted).toBe(false);
  expect(await replacement).toBe('fresh');
  for (const request of original) request.reply('old');
  unrelated.reply('independent');
  await Promise.all([...original, unrelated].map(request => request.promise));
  expect(cache.get(secret)).toBe('fresh');
  expect(cache.get(key)).toBeUndefined();
  expect(cache.get(next)).toBeUndefined();
  expect(cache.get(other)).toBe('independent');
  expect(cache.dehydrate().map(q => q.state.data)).toEqual(['independent']);
});

it.each(['remove', 'invalidate'] as const)('%s on the private key leaves ordinary and other views active', async action => {
  const cache = new QueryCache({ gcEnabled: false });
  const original = [...keys.map(k => read(cache, k)), read(cache, key, true)];
  cache[action](secret);
  expect(original.map(request => request.signal.aborted)).toEqual([false, true, false, false]);
  for (const request of original) request.reply('visible');
  await Promise.all(original.map(request => request.promise));
  expect(cache.get(secret)).toBeUndefined();
  expect(cache.get(key)).toBe('visible');
  expect(cache.get(next)).toBe('visible');
  expect(cache.get(key, true)).toBe('visible');
});

it.each(['public', 'regular', 'private', 'infinite'] as const)('withdraws all views on %s access denial', async origin => {
  const cache = new QueryCache({ gcEnabled: false });
  for (const k of keys) cache.set(k, 'previous');
  cache.set(key, { pages: ['previous'] }, undefined, true);
  const original = [...keys.map(k => read(cache, k)), read(cache, key, true)];
  const error = Object.assign(new Error('denied'), { status: origin === 'private' ? 401 : 403 });
  const capture = vi.fn(() => [...keys.map(k => cache.get(k)), cache.get(key, true)]);
  for (const request of original) request.signal.addEventListener('abort', capture);
  if (origin === 'public') cache.setError(key, error);
  else {
    const denied = original[origin === 'regular' ? 0 : origin === 'private' ? 1 : 3]!;
    denied.fail(error);
    await expect(denied.promise).rejects.toBe(error);
  }
  expect(capture).toHaveBeenCalledTimes(origin === 'public' ? 4 : 3);
  for (const result of capture.mock.results) expect(result.value).toEqual([undefined, undefined, undefined, undefined]);
  for (const request of original) request.reply('late');
  await Promise.allSettled(original.map(request => request.promise));
  for (const k of keys) expect(cache.getQuery(k)?.state).toMatchObject({ error, readDenied: true, data: undefined });
  expect(cache.getQuery(key, true)?.state).toMatchObject({ error, readDenied: true, data: undefined });
  cache.set(secret, 'renewed');
  expect(cache.get(key)).toBeUndefined();
  expect(cache.dehydrate()).toEqual([]);
  cache.remove(key);
  expect(cache.getStats().size).toBe(0);
});

it.each([404, 503])('drops private data alone on %i for both transport and direct failures', async status => {
  const cache = new QueryCache({ gcEnabled: false });
  const error = Object.assign(new Error('failed'), { status });
  for (const k of keys) cache.set(k, 'previous');
  for (const k of [key, secret]) {
    const request = read(cache, k);
    request.fail(error);
    await expect(request.promise).rejects.toBe(error);
  }
  cache.setError(next, error);
  expect(cache.get(key)).toBe('previous');
  for (const k of [secret, next]) {
    expect(cache.getQuery(k)?.state).toMatchObject({ error, status: 'error', data: undefined, dataUpdatedAt: 0 });
  }
});
