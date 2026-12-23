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

describe.each(['single', 'multi'] as const)('%s backend cache ordering', provider => {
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
