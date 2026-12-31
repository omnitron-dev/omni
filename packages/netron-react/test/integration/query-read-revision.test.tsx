import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  NetronProvider, NetronReactClient, QueryCache, useInfiniteQuery, useQueries, useQuery, type QueryResult,
} from '../../src/index.js';

const key = ['catalog', 'entry'];
let client: NetronReactClient;

beforeEach(() => {
  client = new NetronReactClient({ url: 'https://example.test', transport: 'http' });
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.restoreAllMocks();
});

function readers(retry: number | false = false) {
  const pending: { signal: AbortSignal; finish: (data: string) => void; fail: (error: Error) => void }[] = [];
  const read = vi.fn(({ signal }: { signal: AbortSignal }) =>
    new Promise<string>((finish, fail) => pending.push({ signal, finish, fail })));
  const views: QueryResult[] = [];
  function Owner(): React.ReactNode {
    views[0] = useQuery({ queryKey: key, queryFn: read, retry, retryDelay: 100, staleTime: Infinity });
    return null;
  }
  function Mirrors() {
    const passive = { queryKey: key, enabled: false } as const;
    views[1] = useQuery<string>(passive);
    views[2] = useQueries({ queries: [passive] })[0]!;
    return null;
  }
  const tree = (mirrors: boolean) =>
    <NetronProvider client={client} autoConnect={false}><Owner />{mirrors && <Mirrors />}</NetronProvider>;
  const root = render(tree(false));
  root.rerender(tree(true));
  return {
    views, read, pending,
    remount() { root.rerender(tree(false)); root.rerender(tree(true)); },
    check(expected: Partial<QueryResult<unknown, unknown>>) { for (const view of views) expect(view).toMatchObject(expected); },
  };
}

it.each(['set', 'hydrate', 'remove'])('observes a layout-effect %s before passive subscribers attach', change => {
  const cache = client.getQueryCache();
  if (change !== 'hydrate') cache.set(key, 'old');
  function Mirrors() {
    const options = { queryKey: key, enabled: false, initialData: 'seed' } as const;
    const single = useQuery<string>(options);
    const grouped = useQueries({ queries: [options] })[0]!;
    return <>{[single, grouped].map((result, index) => (
      <span key={index}>{String(result.data)}/{result.lastReadRevision}/{String(result.isReadConfirmed)}</span>
    ))}</>;
  }
  function Parent() {
    React.useLayoutEffect(() => {
      if (change === 'set') cache.set(key, 'new');
      else if (change === 'remove') cache.remove(key);
      else {
        const server = new QueryCache({ gcEnabled: false });
        server.set(key, 'new');
        cache.hydrate(server.dehydrate());
        server.destroy();
      }
    }, []);
    return <Mirrors />;
  }
  const root = render(<NetronProvider client={client} autoConnect={false}><Parent /></NetronProvider>);
  expect(root.getAllByText((change === 'remove' ? 'undefined' : 'new') + '/0/false')).toHaveLength(2);
});

it('never attributes a revoked previous result to a key holding failed history', () => {
  const cache = client.getQueryCache();
  cache.set(['a'], 'private-a');
  cache.set(['b'], 'history-b');
  cache.setError(['b'], { status: 503 });
  function View({ id }: { id: string }) {
    const view = useQuery<string>({ queryKey: [id], enabled: false, keepPreviousData: true });
    return <span>{view.data ?? 'empty'}</span>;
  }
  const tree = (id: string) => <NetronProvider client={client} autoConnect={false}><View id={id} /></NetronProvider>;
  const root = render(tree('a'));
  expect(root.container.textContent).toBe('private-a');
  root.rerender(tree('b'));
  expect(root.container.textContent).toBe('history-b');
  act(() => cache.setError(['a'], { status: 403 }));
  root.rerender(tree('c'));
  expect(root.container.textContent).toBe('empty');
});

it('uses the current reader for a saved refetch and ignores it after becoming passive', async () => {
  const old = vi.fn(async () => 'old');
  const current = vi.fn(async () => 'new');
  let view!: QueryResult;
  function View({ read }: { read?: () => Promise<string> }) {
    view = useQuery<string>(read ? { queryKey: key, enabled: false, queryFn: read } : { queryKey: key, enabled: false });
    return null;
  }
  const tree = (read?: () => Promise<string>) =>
    <NetronProvider client={client} autoConnect={false}><View read={read} /></NetronProvider>;
  const root = render(tree(old));
  const saved = view.refetch;
  root.rerender(tree(current));
  await act(async () => { await saved(); });
  root.rerender(tree());
  await act(async () => { await saved(); });
  expect(old).not.toHaveBeenCalled();
  expect(current).toHaveBeenCalledOnce();
  expect(view.data).toBe('new');
});

it('joins an active request, then commits one accepted read on a shared retry', async () => {
  let fail!: (error: Error) => void;
  const queryFn = vi.fn()
    .mockImplementationOnce(() => new Promise<string>((_, reject) => { fail = reject; }))
    .mockResolvedValue('entry');
  const options = { queryKey: key, queryFn, staleTime: Infinity, retry: false };
  let single!: QueryResult, grouped!: QueryResult;
  function First() { single = useQuery(options); return null; }
  function Second() { grouped = useQueries({ queries: [options] })[0]!; return null; }
  const tree = (joined: boolean) =>
    <NetronProvider client={client} autoConnect={false}><First />{joined && <Second />}</NetronProvider>;
  const root = render(tree(false));
  root.rerender(tree(true));
  await act(async () => { fail(Object.assign(new Error('Rejected'), { status: 403 })); });
  expect(queryFn).toHaveBeenCalledOnce();
  for (const result of [single, grouped]) {
    expect(result).toMatchObject({ isError: true, isReadConfirmed: false, lastReadRevision: 0 });
  }
  await act(async () => {
    const replies = await Promise.all([single.refetch(), grouped.refetch()]);
    expect(replies[0]!.lastReadRevision).toBe(replies[1]!.lastReadRevision);
  });
  expect(queryFn).toHaveBeenCalledTimes(2);
  expect(single.lastReadRevision).toBeGreaterThan(0);
  for (const result of [single, grouped]) {
    expect(result).toMatchObject({ data: 'entry', isReadConfirmed: true, lastReadRevision: single.lastReadRevision });
  }
});

it.each([403, 503])('revokes confirmation for every observer on %i until one accepted retry', async status => {
  const { pending, views, read, check, remount } = readers();
  check({ lastReadRevision: 0, isReadConfirmed: false, isFetching: true });
  await act(async () => { pending[0]!.finish('original'); });
  const first = views[0]!.lastReadRevision;
  expect(first).toBeGreaterThan(0);
  check({ data: 'original', isReadConfirmed: true, lastReadRevision: first });
  for (const mirror of views.slice(1)) {
    expect(await mirror.refetch()).toMatchObject({ isReadConfirmed: true, lastReadRevision: first });
  }
  expect(read).toHaveBeenCalledOnce();

  let refresh!: Promise<QueryResult>;
  act(() => { refresh = views[0]!.refetch(); });
  check({ isReadConfirmed: true, isFetching: true, lastReadRevision: first });
  const error = Object.assign(new Error('Rejected'), { status });
  let retry!: Promise<QueryResult>;
  await act(async () => {
    pending[1]!.fail(error);
    expect(await refresh).toMatchObject({ isReadConfirmed: false, isError: true, lastReadRevision: first });
    // Start the next read before React commits the refusal. Keep it pending.
    retry = views[0]!.refetch();
  });
  const refused = {
    isError: true, isFetching: true, error, lastReadRevision: first, isReadConfirmed: false,
    data: status === 403 ? undefined : 'original',
  };
  check(refused);
  remount();
  check(refused);
  await act(async () => { pending[2]!.finish('original'); });
  const next = (await retry).lastReadRevision;
  expect(next).toBeGreaterThan(first);
  check({ lastReadRevision: next, isReadConfirmed: true, isError: false, data: 'original' });
  expect(read).toHaveBeenCalledTimes(3);
});

it('withdraws confirmation on the first failed attempt before the automatic retry', async () => {
  vi.useFakeTimers();
  try {
    const { pending, views, check } = readers(1);
    await act(async () => { pending[0]!.finish('history'); });
    const first = views[0]!.lastReadRevision;
    act(() => { void views[0]!.refetch(); });
    await act(async () => { pending[1]!.fail(Object.assign(new Error('Unavailable'), { status: 503 })); });
    const history = { isFetching: true, lastReadRevision: first, isReadConfirmed: false, data: 'history' };
    check(history);
    expect(pending).toHaveLength(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(pending).toHaveLength(3);
    check(history);
    await act(async () => { pending[2]!.finish('fresh'); });
    expect(views[0]!.lastReadRevision).toBeGreaterThan(first);
    check({ isReadConfirmed: true, data: 'fresh', lastReadRevision: views[0]!.lastReadRevision });
  } finally {
    vi.useRealTimers();
  }
});

it('distinguishes identical reads in the same tick from writes and hydration', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  const cache = client.getQueryCache();
  cache.set(key, 'same');
  const { views, pending, check } = readers();
  check({ lastReadRevision: 0, isReadConfirmed: false });
  for (const index of [0, 1]) {
    act(() => { void views[0]!.refetch(); });
    const previous = views[0]!.lastReadRevision;
    await act(async () => { pending[index]!.finish('same'); });
    const current = views[0]!.lastReadRevision;
    expect(current).toBeGreaterThan(previous);
    check({ isReadConfirmed: true, lastReadRevision: current });
    expect(cache.findAll()[0]!.state.lastReadRevision).toBe(current);
  }
  const revision = views[0]!.lastReadRevision;
  const serialized = cache.dehydrate();
  expect(serialized[0]!.state).not.toHaveProperty('isReadConfirmed');
  expect(serialized[0]!.state).not.toHaveProperty('lastReadRevision');
  act(() => { cache.set(key, 'same'); });
  check({ lastReadRevision: revision, isReadConfirmed: false });
  const restored = new QueryCache({ gcEnabled: false });
  Object.assign(serialized[0]!.state, { isReadConfirmed: true, lastReadRevision: revision });
  restored.hydrate(serialized);
  expect(restored.getQuery(key)?.state).toMatchObject({ data: 'same', lastReadRevision: 0, isReadConfirmed: false });
  restored.destroy();
});

it('does not double-project warm data or confirm a failing selector', async () => {
  const cache = client.getQueryCache();
  await cache.getOrCreateFetch(key, async () => 'value');
  const select = vi.fn((data: string) => data.toUpperCase());
  const fail = () => { throw new Error('invalid projection'); };
  function Mirrors() {
    const view = useQuery<string>({ queryKey: key, enabled: false, select });
    const broken = useQuery<string>({ queryKey: key, enabled: false, select: fail });
    expect(view.lastReadRevision).toBe(broken.lastReadRevision);
    expect(view.isReadConfirmed).toBe(true);
    expect(broken.isReadConfirmed).toBe(false);
    expect(broken.isError).toBe(true);
    return <span>{view.data}</span>;
  }
  const root = render(<NetronProvider client={client} autoConnect={false}><Mirrors /></NetronProvider>);
  expect(root.container.textContent).toBe('VALUE');
  expect(select).toHaveBeenCalledOnce();
});

it('discards cancelled and previous-scope responses even when the transport ignores abort', async () => {
  const { views, pending, check } = readers();
  await act(async () => { pending[0]!.finish('first'); });
  const first = views[0]!.lastReadRevision;
  act(() => { void views[0]!.refetch(); });
  act(() => { client.getQueryCache().invalidate(key); });
  expect(pending[1]!.signal.aborted).toBe(true);
  await act(async () => { pending[1]!.finish('obsolete'); });
  check({ lastReadRevision: first, isReadConfirmed: false, data: 'first' });
  const scope = client.getQueryScopeRevision();
  let old!: Promise<QueryResult>;
  act(() => { old = views[0]!.refetch(); });
  act(() => { client.resetQueryScope(); });
  expect(client.getQueryScopeRevision()).not.toBe(scope);
  expect(pending[2]!.signal.aborted).toBe(true);
  check({ lastReadRevision: 0, isReadConfirmed: false, data: undefined });
  await act(async () => { pending[3]!.finish('current'); });
  const next = views[0]!.lastReadRevision;
  expect(next).toBeGreaterThan(first);
  await act(async () => { pending[2]!.finish('previous account'); });
  expect(await old).toMatchObject({ lastReadRevision: 0, isReadConfirmed: false, data: undefined });
  check({ lastReadRevision: next, isReadConfirmed: true, data: 'current' });
});

it('only confirms a retained page window after a full read', async () => {
  let result!: ReturnType<typeof useInfiniteQuery>;
  function Pages() {
    result = useInfiniteQuery({
      queryKey: key, queryFn: async ({ pageParam }) => pageParam, initialPageParam: 0,
      getNextPageParam: (_, pages) => pages.length, staleTime: Infinity,
    });
    return null;
  }
  render(<NetronProvider client={client} autoConnect={false}><Pages /></NetronProvider>);
  await act(async () => {});
  expect(result.isReadConfirmed).toBe(true);
  act(() => { client.getQueryCache().invalidate(key); });
  await act(async () => { await result.fetchNextPage(); });
  expect(result.isReadConfirmed).toBe(false);
  await act(async () => { await result.refetch(); });
  expect(result.isReadConfirmed).toBe(true);
});
