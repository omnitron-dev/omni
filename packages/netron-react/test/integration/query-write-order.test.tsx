import React, { type ReactNode } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MultiBackendClient } from '@omnitron-dev/netron-browser';
import {
  MultiBackendProvider,
  NetronProvider,
  NetronReactClient,
  QueryCache,
  useInfiniteQuery,
  useNetronClient,
  useQueries,
  useQuery,
  type QueryResult,
} from '../../src/index.js';

afterEach(cleanup);

const key = ['catalog', 'records'];

function deferred<T>() {
  let resolve!: (data: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

// Keep the provider mounted across navigation. Recreating a multi-backend
// provider would clear the engine and hide stale-cache regressions.
function mount(provider: 'single' | 'multi') {
  const pool = provider === 'multi' ? new MultiBackendClient({
    baseUrl: 'https://example.test', backends: { catalog: { path: '/api' } },
  }) : null;
  const single = pool ? null : new NetronReactClient({ url: 'https://example.test', transport: 'http' });
  let client!: NetronReactClient;
  function Capture({ children }: { children: ReactNode }) {
    client = useNetronClient();
    return <>{children}</>;
  }
  const tree = (view: ReactNode) => pool
    ? <MultiBackendProvider client={pool} autoConnect={false}><Capture>{view}</Capture></MultiBackendProvider>
    : <NetronProvider client={single!} autoConnect={false}><Capture>{view}</Capture></NetronProvider>;
  const root = render(tree(null));
  return {
    client,
    show: (view: ReactNode) => root.rerender(tree(view)),
    async close() {
      root.unmount();
      single?.clear();
      await pool?.destroy();
    },
  };
}

it('keeps a late response in the previous pool out of the replacement session', async () => {
  const makePool = () => new MultiBackendClient({
    baseUrl: 'https://example.test', backends: { catalog: { path: '/api' } },
  });
  const first = makePool(), next = makePool();
  const old = deferred<string>(), active = deferred<string>();
  const onSuccess = vi.fn();
  let current!: QueryResult<string>, client!: NetronReactClient;
  function View({ response }: { response: Promise<string> }) {
    client = useNetronClient();
    current = useQuery({
      queryKey: key, queryFn: () => response, staleTime: Infinity, keepPreviousData: true, onSuccess,
    });
    return null;
  }
  const tree = (pool: typeof first, response: Promise<string>) => (
    <MultiBackendProvider client={pool} autoConnect={false}>
      <View response={response} />
    </MultiBackendProvider>
  );
  const root = render(tree(first, old.promise));
  try {
    root.rerender(tree(next, active.promise));
    await act(async () => { active.resolve('new account'); });
    await act(async () => { old.resolve('previous account'); });
    expect(current.data).toBe('new account');
    expect(client.getQueryData(key)).toBe('new account');
    expect(onSuccess.mock.calls).toEqual([['new account']]);
  } finally {
    root.unmount();
    await first.destroy();
    await next.destroy();
  }
});

it.each([0, Infinity])('uses the retained page window during provider hydration at %s', async staleTime => {
  const source = new QueryCache({ gcEnabled: false });
  const previous = { pages: [3, 4], pageParams: [3, 4] };
  source.set(key, previous, staleTime, true);
  const client = new NetronReactClient({ url: 'https://example.test', transport: 'http' });
  let current!: ReturnType<typeof useInfiniteQuery<number, Error, number>>;
  const read = vi.fn(async ({ pageParam }: { pageParam: number }) => pageParam * 10);
  function View() {
    current = useInfiniteQuery<number, Error, number>({
      queryKey: key, queryFn: read, staleTime, initialPageParam: 0, getNextPageParam: () => undefined,
    });
    return null;
  }
  const root = render(
    <NetronProvider client={client} autoConnect={false} dehydratedState={{ queries: source.dehydrate(), mutations: [] }}>
      <View />
    </NetronProvider>
  );
  try {
    await waitFor(() => expect(current.data?.pages).toEqual(staleTime === 0 ? [30, 40] : [3, 4]));
    expect(read.mock.calls.map(([context]) => context.pageParam)).toEqual(staleTime === 0 ? [3, 4] : []);
  } finally {
    root.unmount();
    client.clear();
  }
});

it('honours a detached observer’s retention deadline after a refusal', () => {
  vi.useFakeTimers();
  const cache = new QueryCache({ defaultCacheTime: 50, gcInterval: 1_000 });
  try {
    cache.set(key, 'private');
    const unsubscribe = cache.subscribe(key, () => {}, 75);
    unsubscribe();
    cache.setError(key, { status: 403 });
    vi.advanceTimersByTime(74);
    expect(cache.getQuery(key)?.state.readDenied).toBe(true);
    vi.advanceTimersByTime(1);
    expect(cache.getQuery(key)).toBeUndefined();
  } finally {
    cache.destroy();
    vi.useRealTimers();
  }
});

it('applies a denial update even when only the page window is present', () => {
  const cache = new QueryCache({ gcEnabled: false });
  cache.set(key, { pages: ['private'], pageParams: ['cursor'] }, Infinity, true);
  const snapshot = cache.dehydrate();
  cache.update(key, { error: { code: 'PERMISSION_DENIED' } });
  expect(cache.get(key, true)).toBeUndefined();
  expect(cache.getQuery(key, true)?.state.readDenied).toBe(true);
  const fresh = new QueryCache({ gcEnabled: false });
  snapshot[0]!.state.readDenied = true;
  fresh.hydrate(snapshot);
  expect(fresh.get(key, true)).toBeUndefined();
});

describe.each(['single', 'multi'] as const)('%s backend cache ordering', provider => {
  it('revokes data carried into a different key without cancelling that new read', async () => {
    const app = mount(provider);
    const cache = app.client.getQueryCache();
    let direct!: QueryResult<string>, grouped!: QueryResult;
    let pages!: ReturnType<typeof useInfiniteQuery<number, Error, number>>;
    const active = deferred<string>();
    function View({ id }: { id: string }) {
      const options = { queryKey: [id], enabled: false, keepPreviousData: true };
      const regular = { ...options, queryFn: () => active.promise };
      direct = useQuery<string>(regular);
      grouped = useQueries({ queries: [regular] })[0]!;
      pages = useInfiniteQuery<number, Error, number>({
        ...options, queryFn: async () => 2, initialPageParam: 0, getNextPageParam: n => n + 1,
      });
      return null;
    }
    try {
      cache.set(['a'], 'old');
      cache.set(['a'], { pages: [1], pageParams: [0] }, Infinity, true);
      app.show(<View id="a" />);
      app.show(<View id="b" />);
      for (const query of [direct, grouped, pages]) expect(query.isPreviousData).toBe(true);
      let read!: ReturnType<typeof direct.refetch>;
      act(() => { read = direct.refetch(); });
      act(() => cache.setError(['a'], { code: 'FORBIDDEN' }));
      for (const query of [direct, grouped, pages]) {
        expect(query.data).toBeUndefined();
        expect(query.isPreviousData).toBe(false);
      }
      expect(cache.isFetching(['b'])).toBe(true);
      await act(async () => { active.resolve('new'); await read; });
      expect(direct.data).toBe('new');
      expect(grouped.data).toBe('new');
    } finally { await app.close(); }
  });

  it('clears seeds without a prior cache entry and does not restore them after an outage', async () => {
    const app = mount(provider);
    const cache = app.client.getQueryCache();
    const seed = vi.fn(() => 'private');
    const denied = Object.assign(new Error('Denied'), { status: 403 });
    const unavailable = Object.assign(new Error('Offline'), { status: 503 });
    let direct!: QueryResult<string>, grouped!: QueryResult;
    function View() {
      const options = { queryKey: key, enabled: false, initialData: seed, queryFn: async () => 'allowed' };
      direct = useQuery<string>(options);
      grouped = useQueries({ queries: [options] })[0]!;
      return null;
    }
    try {
      app.show(<View />);
      expect(grouped.data).toBe('private');
      seed.mockClear();
      await act(async () => {
        await expect(cache.getOrCreateFetch(key, async () => { throw denied; }, 0, true)).rejects.toBe(denied);
      });
      expect(direct.data).toBeUndefined();
      expect(grouped.data).toBeUndefined();
      app.show(null);
      await expect(cache.getOrCreateFetch(key, async () => { throw unavailable; })).rejects.toBe(unavailable);
      cache.update(key, { data: 'old' });
      app.show(<View />);
      expect(seed).not.toHaveBeenCalled();
      for (const query of [direct, grouped]) expect(query).toMatchObject({ data: undefined, error: unavailable });
      await act(async () => { await direct.refetch(); });
      expect(grouped.data).toBe('allowed');
    } finally { await app.close(); }
  });

  it('recognizes a revocation between render and subscription and rejects a late raw result', async () => {
    const app = mount(provider);
    const cache = app.client.getQueryCache();
    const denied = { code: 'SESSION_REVOKED' };
    const pending = deferred<string>();
    let direct!: QueryResult<string>, grouped!: QueryResult;
    function View() {
      const options = { queryKey: key, enabled: false, queryFn: async () => 'allowed' };
      direct = useQuery<string>(options);
      grouped = useQueries({ queries: [options] })[0]!;
      React.useLayoutEffect(() => cache.setError(key, denied), []);
      return null;
    }
    try {
      cache.set(key, 'private');
      const snapshot = cache.dehydrate();
      const read = cache.getOrCreateFetch(key, () => pending.promise);
      app.show(<View />);
      cache.hydrate(snapshot);
      for (const query of [direct, grouped]) expect(query).toMatchObject({ data: undefined, error: denied });
      pending.resolve('late');
      await expect(read).rejects.toBe(denied);
      expect(cache.dehydrate()).toEqual([]);
    } finally { await app.close(); }
  });

  it('discards a denied result in all observers without retry, placeholders or carry-over', async () => {
    const app = mount(provider);
    const cache = app.client.getQueryCache();
    const refused = Object.assign(new Error('refused'), { details: { error: { code: '403' } } });
    const read = vi.fn().mockRejectedValue(refused);
    const placeholder = vi.fn(() => 'old page');
    const onError = vi.fn();
    let direct!: QueryResult<string>, grouped!: QueryResult;
    function View({ id }: { id: string }) {
      const options = { queryKey: [id], queryFn: read, retry: 3, retryDelay: 0,
        keepPreviousData: true, placeholderData: placeholder, enabled: false };
      direct = useQuery<string>({ ...options, onError });
      grouped = useQueries({ queries: [options] })[0]!;
      return null;
    }
    try {
      cache.set(['first'], 'private');
      app.show(<View id="first" />);
      expect(direct.data).toBe('private');
      await act(async () => { await direct.refetch(); });
      expect(read).toHaveBeenCalledOnce();
      expect(onError).toHaveBeenCalledExactlyOnceWith(refused);
      const check = () => {
        for (const query of [direct, grouped]) expect(query).toMatchObject({
          data: undefined, dataUpdatedAt: 0, error: refused, isPreviousData: false, status: 'error',
        });
      };
      check();
      expect(cache.dehydrate()).toEqual([]);
      expect(cache.isStale(['first'], Infinity)).toBe(true);
      cache.set(['next'], 'allowed');
      app.show(<View id="next" />);
      app.show(<View id="first" />);
      check();
      app.show(null);
      app.show(<View id="first" />);
      check();
      expect(placeholder).not.toHaveBeenCalled();
      read.mockResolvedValueOnce('new grant');
      await act(async () => { await direct.refetch(); });
      expect(direct.data).toBe('new grant');
      expect(grouped.data).toBe('new grant');
    } finally { await app.close(); }
  });

  it('drops all pages and a concurrent regular read even if the transport ignores cancellation', async () => {
    const app = mount(provider);
    const cache = app.client.getQueryCache();
    const pending = deferred<string>();
    const success = vi.fn();
    const readPage = vi.fn().mockRejectedValue({ status: 401 });
    let pages!: ReturnType<typeof useInfiniteQuery<number, Error, number>>;
    let single!: QueryResult<string>;
    function View() {
      single = useQuery<string>({ queryKey: key, queryFn: () => pending.promise, enabled: false, onSuccess: success });
      pages = useInfiniteQuery<number, Error, number>({
        queryKey: key, queryFn: readPage, initialPageParam: 0, getNextPageParam: n => n + 1,
        enabled: false, keepPreviousData: true,
      });
      return null;
    }
    try {
      cache.set(key, 'private');
      cache.set(key, { pages: [1, 2], pageParams: [0, 1] }, Infinity, true);
      cache.set(['other'], 'unrelated');
      app.show(<View />);
      let request!: ReturnType<typeof single.refetch>;
      act(() => { request = single.refetch(); });
      await act(async () => { await pages.fetchNextPage(); });
      expect(readPage).toHaveBeenCalledOnce();
      expect(pages).toMatchObject({ data: undefined, isError: true, hasNextPage: false, isFetching: false });
      expect(single).toMatchObject({ data: undefined, isError: true, isFetching: false });
      await act(async () => {
        pending.resolve('late');
        expect((await request).data).toBeUndefined();
      });
      expect(success).not.toHaveBeenCalled();
      expect(cache.get(key)).toBeUndefined();
      expect(cache.get(key, true)).toBeUndefined();
      expect(cache.get(['other'])).toBe('unrelated');
    } finally { await app.close(); }
  });

  it('keeps transient failures readable and ignores a superseded refusal after a newer write', async () => {
    const app = mount(provider);
    const cache = app.client.getQueryCache();
    try {
      cache.set(key, 'available');
      const outage = Object.assign(new Error('Unavailable'), { status: 503 });
      await expect(cache.getOrCreateFetch(key, async () => { throw outage; })).rejects.toBe(outage);
      expect(cache.get(key)).toBe('available');
      const pending = deferred<string>();
      const read = cache.getOrCreateFetch(key, () => pending.promise);
      cache.set(key, 'new owner');
      pending.reject(Object.assign(new Error(), { code: 'FORBIDDEN' }));
      await expect(read).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(cache.get(key)).toBe('new owner');
      cache.setError(key, { code: '401' });
      expect(cache.get(key)).toBeUndefined();
    } finally { await app.close(); }
  });

  it.each(['remove', 'clear'])('keeps observers subscribed when %s interrupts a shared read', async action => {
    const app = mount(provider);
    const pending = deferred<string>();
    const options = { queryKey: key, queryFn: () => pending.promise, staleTime: Infinity, onSettled: vi.fn() };
    let first!: QueryResult<string>, second!: QueryResult;
    function View() {
      first = useQuery(options);
      second = useQueries({ queries: [options] })[0]!;
      return null;
    }
    try {
      app.show(<View />);
      expect(first.isLoading).toBe(true);
      act(() => {
        if (action === 'remove') app.client.removeQueries({ queryKey: key });
        else app.client.clear();
      });
      await act(async () => { pending.resolve('old'); });
      for (const query of [first, second]) {
        expect(query).toMatchObject({ data: undefined, status: 'idle', isFetching: false });
      }
      expect(options.onSettled).not.toHaveBeenCalled();
      expect(app.client.getQueryCache().getStats()).toMatchObject({ size: 0, observerCount: 2 });
      act(() => { app.client.setQueryData(key, 'new'); });
      for (const query of [first, second]) {
        expect(query).toMatchObject({ data: 'new', status: 'success', isFetching: false });
      }
    } finally {
      await app.close();
    }
  });

  it('keeps a failed projection local to its observer and publishes the raw result', async () => {
    const app = mount(provider);
    const read = vi.fn(async () => 'raw');
    const error = new Error('invalid projection');
    const options = { queryKey: key, queryFn: read, staleTime: Infinity };
    const broken = { ...options, select: () => { throw error; } };
    let one!: QueryResult<string>, group!: readonly QueryResult[];
    function View() {
      one = useQuery(broken);
      group = useQueries({ queries: [broken, options] });
      return null;
    }
    try {
      app.show(<View />);
      await waitFor(() => expect(group[1]?.data).toBe('raw'));
      expect(read).toHaveBeenCalledTimes(1);
      for (const query of [one, group[0]!]) {
        expect(query).toMatchObject({ data: undefined, error, isFetching: false, status: 'error' });
      }
      expect(app.client.getQueryCache().getQuery(key)?.state).toMatchObject({
        data: 'raw', error: null, status: 'success',
      });
    } finally {
      await app.close();
    }
  });

  it('ignores saved handlers when a useQueries slot is removed and later reused for the same key', async () => {
    const app = mount(provider);
    const oldRead = vi.fn(async () => 'old'), nextRead = vi.fn(async () => 'fresh');
    let current!: QueryResult;
    function View({ read }: { read?: () => Promise<string> }) {
      current = useQueries({ queries: read ? [{ queryKey: key, queryFn: read, staleTime: Infinity }] : [] })[0]!;
      return null;
    }
    try {
      app.client.setQueryData(key, 'cached');
      app.show(<View read={oldRead} />);
      const saved = current;
      app.show(<View />);
      app.show(<View read={nextRead} />);
      await act(async () => { await current.refetch(); });
      await act(async () => { await saved.refetch(); saved.remove(); });
      expect(current.data).toBe('fresh');
      expect(app.client.getQueryData(key)).toBe('fresh');
      expect(oldRead).not.toHaveBeenCalled();
      expect(nextRead).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('uses the current selector for a pending useQueries observer', async () => {
    const app = mount(provider);
    const pending = deferred<string>();
    let current!: QueryResult;
    function View({ prefix }: { prefix: string }) {
      current = useQueries({ queries: [{
        queryKey: key, queryFn: () => pending.promise, select: data => prefix + data,
      }] })[0]!;
      return null;
    }
    try {
      app.show(<View prefix="first:" />);
      app.show(<View prefix="next:" />);
      await act(async () => { pending.resolve('record'); });
      expect(current.data).toBe('next:record');
      expect(app.client.getQueryData(key)).toBe('record');
    } finally {
      await app.close();
    }
  });

  it('keeps refetch results bound to the original selector and rejects actions from stale handlers', async () => {
    const app = mount(provider);
    const pending = deferred<string>();
    const first = vi.fn(() => pending.promise), next = vi.fn(async () => 'next');
    let current!: QueryResult<string>;
    function View({ source }: { source: string }) {
      current = useQuery({
        queryKey: [source],
        queryFn: source === 'a' ? first : next,
        select: value => source + ':' + value,
        staleTime: Infinity,
      });
      return null;
    }
    try {
      app.client.setQueryData(['a'], 'cached');
      app.show(<View source="a" />);
      const original = current;
      let response!: Promise<QueryResult<string>>;
      act(() => { response = original.refetch(); });
      app.show(<View source="b" />);
      await act(async () => {
        pending.resolve('old');
        expect((await response).data).toBe('a:old');
      });
      await act(async () => {
        await original.refetch();
        original.remove();
      });
      expect(first).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledTimes(1);
      expect(current.data).toBe('b:next');
      expect(app.client.getQueryData(['a'])).toBe('old');
    } finally {
      await app.close();
    }
  });

  it('releases the retry delay immediately when invalidated', async () => {
    const app = mount(provider);
    const retrying = deferred<void>();
    const read = vi.fn(async () => { throw new Error('offline'); });
    function View() {
      useQuery({
        queryKey: key, queryFn: read, retry: 1,
        retryDelay: () => { retrying.resolve(); return 60_000; },
      });
      return null;
    }
    try {
      app.show(<View />);
      await retrying.promise;
      const inFlight = app.client.getQueryCache().getInFlightPromise(key);
      await act(async () => {
        await app.client.invalidateQueries({ queryKey: key });
        await expect(inFlight).rejects.toThrow('cancelled');
      });
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('uses explicit invalidation on remount and re-enable even at infinite stale time', async () => {
    const app = mount(provider);
    const read = vi.fn(async () => 'fresh');
    let current!: QueryResult<string>;
    function View({ enabled = true }) {
      current = useQuery({ queryKey: key, queryFn: read, staleTime: Infinity, enabled });
      return null;
    }
    try {
      app.client.setQueryData(key, 'cached');
      app.show(<View />);
      expect(current.data).toBe('cached');
      expect(read).not.toHaveBeenCalled();
      await act(async () => { await app.client.invalidateQueries({ queryKey: ['catalog'] }); });
      expect(current.isStale).toBe(true);
      expect(read).not.toHaveBeenCalled();
      app.show(null);
      app.show(<View />);
      await waitFor(() => expect(current.data).toBe('fresh'));
      expect(current.isStale).toBe(false);
      expect(read).toHaveBeenCalledTimes(1);

      app.show(<View enabled={false} />);
      await act(async () => { await app.client.invalidateQueries({ queryKey: key }); });
      expect(read).toHaveBeenCalledTimes(1);
      app.show(<View />);
      await waitFor(() => expect(current.isStale).toBe(false));
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it('observes a write made synchronously while the first read starts', async () => {
    const app = mount(provider);
    const onSuccess = vi.fn();
    let current!: QueryResult<string>;
    function View() {
      current = useQuery({
        queryKey: key,
        queryFn: async () => {
          app.client.setQueryData(key, 'replacement');
          return 'old';
        },
        onSuccess,
      });
      return null;
    }
    try {
      app.show(<View />);
      await act(async () => {});
      expect(current).toMatchObject({ data: 'replacement', status: 'success', isFetching: false });
      expect(onSuccess).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each(['result', 'failure'])('keeps a newer write over a shared late %s', async outcome => {
    const app = mount(provider);
    const pending = deferred<string>();
    const read = vi.fn(() => pending.promise);
    const onSuccess = vi.fn(), onError = vi.fn(), onSettled = vi.fn();
    const options = { queryKey: key, queryFn: read, staleTime: Infinity, retry: false, onSuccess, onError, onSettled };
    let first!: QueryResult<string>, second!: QueryResult;
    function View() {
      first = useQuery({ ...options, select: value => value.toUpperCase() });
      second = useQueries({ queries: [options] })[0]!;
      return null;
    }
    try {
      app.client.setQueryData(key, 'before');
      app.show(<View />);
      let response!: Promise<QueryResult<string>>;
      act(() => { response = first.refetch(); void second.refetch(); });
      expect(read).toHaveBeenCalledTimes(1);
      act(() => { app.client.setQueryData(key, 'new'); });
      await act(async () => {
        if (outcome === 'result') pending.resolve('old');
        else pending.reject(new Error('late'));
        expect(await response).toMatchObject({ data: 'NEW', error: null, status: 'success' });
      });
      expect(first).toMatchObject({ data: 'NEW', error: null, status: 'success', isFetching: false });
      expect(second).toMatchObject({ data: 'new', error: null, status: 'success', isFetching: false });
      expect(app.client.getQueryData(key)).toBe('new');
      expect(onSuccess).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(onSettled).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('does not retry or surface an abort from an invalidated read', async () => {
    const app = mount(provider);
    const onError = vi.fn(), onSettled = vi.fn();
    const read = vi.fn(({ signal }: { signal: AbortSignal }) => new Promise<string>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    let current!: QueryResult<string>;
    function View() {
      current = useQuery({ queryKey: key, queryFn: read, staleTime: Infinity, retry: 3, retryDelay: 0, onError, onSettled });
      return null;
    }
    try {
      app.client.setQueryData(key, 'cached');
      app.show(<View />);
      let response!: Promise<QueryResult<string>>;
      act(() => { response = current.refetch(); });
      await act(async () => {
        await app.client.invalidateQueries({ queryKey: key });
        expect(read.mock.calls[0]![0].signal.aborted).toBe(true);
        expect(await response).toMatchObject({ data: 'cached', error: null, isStale: true });
      });
      expect(current).toMatchObject({ data: 'cached', error: null, isStale: true, isFetching: false });
      expect(read).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
      expect(onSettled).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('isolates a post-invalidation refetch from the earlier pending request', async () => {
    const app = mount(provider);
    const first = deferred<string>(), next = deferred<string>();
    const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
    const onSuccess = vi.fn();
    let current!: QueryResult<string>;
    function View() {
      current = useQuery<string>({ queryKey: key, queryFn: read, staleTime: Infinity, onSuccess });
      return null;
    }
    try {
      app.show(<View />);
      await act(async () => { await app.client.invalidateQueries({ queryKey: key }); });
      expect(current).toMatchObject({ isStale: true, isLoading: false, isFetching: false });
      let response!: Promise<QueryResult<string>>;
      act(() => { response = current.refetch(); });
      expect(read).toHaveBeenCalledTimes(2);
      await act(async () => { first.resolve('obsolete'); });
      expect(current).toMatchObject({ isStale: true, isFetching: true, data: undefined });
      await act(async () => { next.resolve('current'); await response; });
      expect(current).toMatchObject({ data: 'current', isStale: false, isFetching: false });
      expect(read).toHaveBeenCalledTimes(2);
      expect(onSuccess.mock.calls).toEqual([['current']]);
    } finally {
      await app.close();
    }
  });

  it('keeps the window stale when a page is appended after invalidation', async () => {
    const app = mount(provider);
    const cache = app.client.getQueryCache();
    const read = vi.fn(async ({ pageParam }: { pageParam: number }) => pageParam * 100);
    let current!: ReturnType<typeof useInfiniteQuery<number, Error, number>>;
    function View() {
      current = useInfiniteQuery<number, Error, number>({
        queryKey: key, queryFn: read, staleTime: Infinity, initialPageParam: 0, getNextPageParam: () => 3,
      });
      return null;
    }
    try {
      cache.set(key, { pages: [10, 20], pageParams: [1, 2] }, Infinity, true);
      app.show(<View />);
      await act(async () => {
        await app.client.invalidateQueries({ queryKey: key });
        await current.fetchNextPage();
      });
      expect(cache.isStale(key, Infinity, true)).toBe(true);
      app.show(null);
      app.show(<View />);
      await waitFor(() => expect(current.data?.pages).toEqual([100, 200, 300]));
      expect(read.mock.calls.map(([context]) => context.pageParam)).toEqual([3, 1, 2, 3]);
      expect(cache.isStale(key, Infinity, true)).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('prioritizes a full refresh over a pending page extension', async () => {
    const app = mount(provider);
    const cache = app.client.getQueryCache();
    const pending = deferred<number>();
    const read = vi.fn(async ({ pageParam }: { pageParam: number }) => pageParam === 3 ? pending.promise : pageParam * 100);
    let current!: ReturnType<typeof useInfiniteQuery<number, Error, number>>;
    function View() {
      current = useInfiniteQuery<number, Error, number>({
        queryKey: key, queryFn: read, staleTime: Infinity, initialPageParam: 0, getNextPageParam: () => 3,
      });
      return null;
    }
    try {
      cache.set(key, { pages: [10, 20], pageParams: [1, 2] }, Infinity, true);
      app.show(<View />);
      let extension!: Promise<void>, refresh!: Promise<void>;
      act(() => { extension = current.fetchNextPage(); });
      act(() => { refresh = current.refetch(); });
      expect(read).toHaveBeenCalledTimes(2);
      await act(async () => { await refresh; });
      expect(current.data?.pages).toEqual([100, 200]);
      await act(async () => { pending.resolve(30); await extension; });
      expect(current.data?.pages).toEqual([100, 200]);
      expect(current.isFetchingNextPage).toBe(false);
      expect(read.mock.calls.map(([context]) => context.pageParam)).toEqual([3, 1, 2]);
    } finally {
      await app.close();
    }
  });

  it('does not loop on a failed refresh or commit a partial page window', async () => {
    const app = mount(provider);
    const cache = app.client.getQueryCache();
    const previous = { pages: [10, 20], pageParams: [1, 2] };
    const failure = new Error('second page unavailable');
    const read = vi.fn(async ({ pageParam }: { pageParam: number }) => {
      if (pageParam === 2) throw failure;
      return 100;
    });
    let current!: ReturnType<typeof useInfiniteQuery<number, Error, number>>;
    function View() {
      current = useInfiniteQuery<number, Error, number>({
        queryKey: key, queryFn: read, staleTime: Infinity, initialPageParam: 1,
        getNextPageParam: () => undefined, retry: false,
      });
      return null;
    }
    try {
      cache.set(key, previous, Infinity, true);
      await app.client.invalidateQueries({ queryKey: key });
      app.show(<View />);
      await waitFor(() => expect(current.isError).toBe(true));
      app.show(<View />);
      expect(current.error).toBe(failure);
      expect(current.data).toBe(previous);
      expect(cache.get(key, true)).toBe(previous);
      expect(cache.isStale(key, Infinity, true)).toBe(true);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
    }
  });

  it.each([0, Infinity])('refreshes retained pages once on a stale mount at %s', async staleTime => {
    const app = mount(provider);
    const cache = app.client.getQueryCache();
    const read = vi.fn(async ({ pageParam }: { pageParam: number }) => pageParam * 10);
    const previous = { pages: [2, 3], pageParams: [2, 3] };
    let current!: ReturnType<typeof useInfiniteQuery<number, Error, number>>;
    function View() {
      current = useInfiniteQuery<number, Error, number>({
        queryKey: key, queryFn: read, staleTime, initialPageParam: 0,
        getNextPageParam: last => last / 10 + 1, getPreviousPageParam: first => first / 10 - 1, maxPages: 2,
      });
      return null;
    }
    try {
      app.client.setQueryData(key, 'regular');
      cache.set(key, previous, staleTime, true);
      if (staleTime === Infinity) {
        app.show(<View />);
        expect(read).not.toHaveBeenCalled();
        app.show(null);
        await app.client.invalidateQueries({ queryKey: key });
      }
      app.show(<View />);
      expect(current.data).toEqual(previous);
      await waitFor(() => expect(current.data?.pages).toEqual([20, 30]));
      app.show(<View />);
      expect(read.mock.calls.map(([context]) => context.pageParam)).toEqual([2, 3]);
      expect(cache.getQuery(key, true)?.state.isInvalidated).toBe(false);
      await act(async () => { await current.fetchNextPage(); });
      expect(current.data).toEqual({ pages: [30, 40], pageParams: [3, 4] });
      await act(async () => { await current.fetchPreviousPage(); });
      expect(current.data).toEqual({ pages: [20, 30], pageParams: [2, 3] });
      expect(app.client.getQueryData(key)).toBe('regular');
    } finally {
      await app.close();
    }
  });
});
