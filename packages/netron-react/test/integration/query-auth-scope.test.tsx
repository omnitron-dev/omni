import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthenticationClient, MemoryTokenStorage, watchAuthScope } from '@omnitron-dev/netron-browser';
import { NetronProvider, NetronReactClient, useQueries, useQuery } from '../../src/index.js';
import { AuthProvider, useAuth } from '../../src/auth/context.js';

const key = ['catalog', 'account'];
const syncKey = 'fixture-scope-sync';
const identity = (userId: string, role = 'reader') => ({ userId, roles: [role], permissions: ['read'] });
let storage: MemoryTokenStorage;
let auth: AuthenticationClient;
let client: NetronReactClient;

beforeEach(() => {
  storage = new MemoryTokenStorage();
  auth = new AuthenticationClient({ storage, crossTabSync: { enabled: true, syncKey }, inactivityConfig: { timeout: 0 } });
  client = new NetronReactClient({ url: 'https://example.test', transport: 'http', auth: { client: auth } });
});

afterEach(() => {
  cleanup();
  client.clear();
  auth.destroy();
});

it('deduplicates two observers and a same-session refresh, then reads once per account or permission change', async () => {
  const rpc = vi.fn(async () => {
    const context = auth.getContext()!;
    return [context.userId, ...context.roles, ...context.permissions].join('/');
  });
  function Reader() {
    const query = useQuery({ queryKey: key, queryFn: rpc, enabled: auth.isAuthenticated(), staleTime: Infinity });
    return <span>{query.data ?? '-'}</span>;
  }
  const tree = (show: boolean) => (
    <NetronProvider client={client} autoConnect={false}>{show && <><Reader /><Reader /></>}</NetronProvider>
  );
  auth.setToken('one', identity('a'));
  const root = render(tree(true));
  await act(async () => {});
  expect(root.getAllByText('a/reader/read')).toHaveLength(2);
  root.rerender(tree(false));
  root.rerender(tree(true));
  await act(async () => auth.setToken('rotated', identity('a')));
  expect(rpc).toHaveBeenCalledTimes(1);
  await act(async () => auth.setToken('two', identity('b', 'editor')));
  expect(root.getAllByText('b/editor/read')).toHaveLength(2);
  expect(rpc).toHaveBeenCalledTimes(2);
  await act(async () => auth.setToken('two', { ...identity('b', 'editor'), permissions: [] }));
  expect(root.getAllByText('b/editor')).toHaveLength(2);
  expect(rpc).toHaveBeenCalledTimes(3);
  await act(async () => auth.clearAuth());
  expect(root.getAllByText('-')).toHaveLength(2);
  expect(client.getQueryData(key)).toBeUndefined();
  expect(rpc).toHaveBeenCalledTimes(3);
});

it('aborts in-flight work and ignores its late result after an opaque credential change', async () => {
  const requests: { signal: AbortSignal; finish: (value: string) => void }[] = [];
  const onSuccess = vi.fn();
  function Reader() {
    const query = useQuery({
      queryKey: key, keepPreviousData: true, staleTime: Infinity, onSuccess,
      queryFn: ({ signal }) => new Promise<string>(finish => requests.push({ signal, finish })),
    });
    return <span>{query.data}</span>;
  }
  auth.setToken('first');
  const root = render(<NetronProvider client={client} autoConnect={false}><Reader /></NetronProvider>);
  expect(requests).toHaveLength(1);
  await act(async () => auth.setToken('second'));
  expect(requests[0]!.signal.aborted).toBe(true);
  expect(requests).toHaveLength(2);
  await act(async () => requests[1]!.finish('current'));
  await act(async () => requests[0]!.finish('obsolete'));
  expect(onSuccess.mock.calls).toEqual([['current']]);
  expect(root.container.textContent).toBe('current');
  expect(client.getQueryData(key)).toBe('current');
});

it('prevents saved single and grouped refetches from reading the next account under the same key', async () => {
  auth.setToken('one', identity('reader'));
  let finish!: (data: string) => void;
  const rpc = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
  const selector = vi.fn((value: string) => value);
  type Read = () => Promise<{ data: unknown; status: string }>;
  let saved!: Read[];
  function Reader() {
    const options = { enabled: false, queryKey: key, queryFn: rpc, select: selector };
    const single = useQuery(options);
    const group = useQueries({ queries: [options] });
    saved = [single.refetch, group[0]!.refetch];
    return null;
  }
  const view = render(<NetronProvider client={client} autoConnect={false}><Reader /></NetronProvider>);
  const old = saved;
  let started!: ReturnType<Read>[];
  act(() => { started = old.map(read => read()); });
  expect(rpc).toHaveBeenCalledOnce();
  view.unmount();
  auth.setToken('two', identity('another'));
  client.setQueryData(key, 'current');
  finish('old');
  for (const result of await Promise.all([...started, ...old.map(read => read())])) {
    expect(result).toMatchObject({ data: undefined, status: 'idle' });
  }
  expect(selector).not.toHaveBeenCalledWith('current');
  expect(rpc).toHaveBeenCalledOnce();
  expect(client.getQueryData(key)).toBe('current');
});

it('clears an inactive cache on logout even without a mounted provider', () => {
  auth.setToken('one', identity('reader'));
  client.setQueryData(key, 'private');
  auth.clearAuth();
  expect(client.getQueryData(key)).toBeUndefined();
  expect(client.dehydrate().queries).toEqual([]);
});

it('bounds state allocation for 10,000 distinct prefetches and still joins an admitted key', async () => {
  const limited = new NetronReactClient({
    url: 'https://example.test', auth: { client: auth }, cache: { maxConcurrent: 4, maxQueued: 12 },
  });
  const cache = limited.getQueryCache();
  const read = vi.fn(async (signal: AbortSignal) => {
    expect(signal.aborted).toBe(false);
    return 'item';
  });
  const work = Array.from({ length: 10_000 }, (_, i) => limited.prefetchQuery(['catalog', i], read));
  work.push(limited.prefetchQuery(['catalog', 12], read));
  const allocated = cache.getStats().size;
  await Promise.all(work);
  expect(allocated).toBe(16);
  expect(read).toHaveBeenCalledTimes(16);
  expect(cache.getReadStats()).toMatchObject({ peak: 4, peakQueued: 12, started: 16, rejected: 9984, joined: 1 });
  expect(limited.getQueryData(['catalog', 12])).toBe('item');
  limited.clear();
});

it('discards queued prefetches on a scope change and waits for the old transport to settle', async () => {
  const limited = new NetronReactClient({
    url: 'https://example.test', auth: { client: auth }, cache: { maxConcurrent: 1, maxQueued: 1 },
  });
  auth.setToken('first');
  let finish!: (data: string) => void;
  const slow = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
  const queued = vi.fn(async () => 'obsolete');
  const fresh = vi.fn(async () => 'current');
  const running = limited.prefetchQuery(key, slow);
  const duplicate = limited.prefetchQuery(key, slow);
  const waiting = limited.prefetchQuery(['other'], queued);
  expect(limited.getQueryCache().getReadStats()).toMatchObject({ active: 1, queued: 1, joined: 1 });
  auth.setToken('second');
  const next = limited.prefetchQuery(key, fresh);
  expect(fresh).not.toHaveBeenCalled();
  finish('previous');
  await Promise.all([running, duplicate, waiting, next]);
  expect(slow).toHaveBeenCalledOnce();
  expect(queued).not.toHaveBeenCalled();
  expect(fresh).toHaveBeenCalledOnce();
  expect(limited.getQueryData(key)).toBe('current');
  expect(limited.getQueryCache().getReadStats()).toMatchObject({ active: 0, queued: 0, started: 2, cancelled: 2 });
  limited.clear();
});

it('skips an SSR snapshot if the account changed before the hydration effect', () => {
  auth.setToken('one', identity('first'));
  client.setQueryData(key, 'private');
  const snapshot = client.dehydrate();
  client.clear();
  function SwitchAccount() {
    React.useLayoutEffect(() => auth.setToken('two', identity('second')), []);
    return null;
  }
  render(<NetronProvider client={client} autoConnect={false} dehydratedState={snapshot}><SwitchAccount /></NetronProvider>);
  expect(client.getQueryData(key)).toBeUndefined();
});

it('uses the current authorization fields even if display metadata still describes the former role', async () => {
  const metadata = { roles: ['editor'], permissions: ['read'] };
  auth.setToken('first', { ...identity('reader', 'editor'), metadata });
  function Account() {
    const { hasRole, hasPermission } = useAuth();
    return <span>{hasRole('editor') || hasPermission('read') ? 'allowed' : 'revoked'}</span>;
  }
  const root = render(<AuthProvider client={auth}><Account /></AuthProvider>);
  expect(root.container.textContent).toBe('allowed');
  await act(async () => auth.setToken('first', { userId: 'reader', roles: [], permissions: [], metadata }));
  expect(root.container.textContent).toBe('revoked');
});

it('observes account, role, scope and opaque claim changes and unsubscribes cleanly', () => {
  const changed = vi.fn();
  const unsubscribe = watchAuthScope(auth, changed);
  auth.setToken('one', identity('reader'));
  auth.setToken('two', identity('reader'));
  expect(changed).toHaveBeenCalledOnce();
  auth.setToken('two', identity('reader', 'editor'));
  auth.setToken('two', { ...identity('reader', 'editor'), scopes: ['publish'] });
  auth.setToken('two', { ...identity('reader', 'editor'), scopes: ['publish'], metadata: { workspace: 1 } });
  auth.setToken('two', { ...identity('reader', 'editor'), scopes: ['publish'], metadata: { workspace: 2 } });
  expect(changed).toHaveBeenCalledTimes(5);
  unsubscribe();
  auth.clearAuth();
  expect(changed).toHaveBeenCalledTimes(5);
});

it('clears the cache and updates the auth provider when the shared store reports logout', async () => {
  const writer = new AuthenticationClient({ storage, crossTabSync: { enabled: false } });
  auth.setToken('first', identity('reader'));
  client.setQueryData(key, 'private');
  function Account() {
    return <span>{useAuth().isAuthenticated ? 'signed in' : 'signed out'}</span>;
  }
  const root = render(<AuthProvider client={auth}><Account /></AuthProvider>);
  try {
    writer.clearAuth();
    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: syncKey, newValue: JSON.stringify({ type: 'unauthenticated', timestamp: Date.now() }),
      }));
    });
    expect(root.container.textContent).toBe('signed out');
    expect(client.getQueryData(key)).toBeUndefined();
  } finally {
    writer.destroy();
  }
});
