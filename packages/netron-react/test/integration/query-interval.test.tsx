import React from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetronProvider, NetronReactClient, useQueries, useQuery, type QueryOptions } from '../../src/index.js';

let client: NetronReactClient;
const wrapper = ({ children }: { children: React.ReactNode }) =>
  <NetronProvider client={client} autoConnect={false}>{children}</NetronProvider>;
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  client = new NetronReactClient({ url: 'https://example.test', cache: { maxConcurrent: 1 } });
});

afterEach(() => {
  cleanup();
  client.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe.each([
  { name: 'useQuery', useRead: (query: QueryOptions) => useQuery(query) },
  { name: 'useQueries', useRead: (query: QueryOptions) => useQueries({ queries: [query] })[0] },
])('$name interval', ({ useRead }) => {
  it('skips hidden ticks without catch-up and accepts a live opt-in to background polling', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const read = vi.fn(async () => 'value');
    const view = renderHook(({ background }: { background?: boolean }) => useRead({
      queryKey: ['read'], queryFn: read, refetchInterval: 100, refetchIntervalInBackground: background,
    }), { wrapper, initialProps: {} });
    await advance(350);
    expect(read).toHaveBeenCalledTimes(1); // The initial read is independent of polling.
    visibility.mockReturnValue('visible');
    await advance(49);
    expect(read).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(read).toHaveBeenCalledTimes(2);
    visibility.mockReturnValue('hidden');
    view.rerender({ background: true });
    await advance(200);
    expect(read).toHaveBeenCalledTimes(4);
    view.rerender({ background: false });
    await advance(200);
    expect(read).toHaveBeenCalledTimes(4);
    view.unmount();
    visibility.mockReturnValue('visible');
    await advance(200);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('never joins a queued read, an active read or its retry during a tick', async () => {
    let release!: () => void;
    const busy = client.prefetchQuery(['busy'], () => new Promise<void>(resolve => { release = resolve; }));
    let fail!: (error: Error) => void;
    const read = vi.fn(async () => 'fresh').mockImplementationOnce(() =>
      new Promise<string>((_, reject) => { fail = reject; }));
    renderHook(() => useRead({
      queryKey: ['read'], queryFn: read, refetchInterval: 100, retry: 1, retryDelay: 350,
    }), { wrapper });
    const cache = client.getQueryCache();
    await advance(300);
    expect(cache.getReadStats()).toMatchObject({ active: 1, queued: 1, joined: 0 });
    expect(read).not.toHaveBeenCalled();
    await act(async () => { release(); await busy; });
    await advance(300);
    expect(read).toHaveBeenCalledTimes(1);
    expect(cache.getReadStats().joined).toBe(0);
    await act(async () => fail(new Error('temporary')));
    await advance(350);
    expect(read).toHaveBeenCalledTimes(2);
    expect(cache.getReadStats()).toMatchObject({ active: 0, queued: 0, joined: 0, retries: 1 });
    await advance(50);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('does not install disabled, invalid or overflowing timers', async () => {
    const interval = vi.spyOn(globalThis, 'setInterval');
    const read = vi.fn(async () => 'value');
    const view = renderHook((delay: number) => useRead({
      queryKey: ['read'], queryFn: read, refetchInterval: delay,
    }), { wrapper, initialProps: NaN });
    for (const delay of [Infinity, -1, 0, 2_147_483_648]) view.rerender(delay);
    await advance(100);
    expect(interval).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    view.rerender(2_147_483_647);
    expect(interval).toHaveBeenCalledWith(expect.any(Function), 2_147_483_647);
  });
});

it('shares one read per tick across twenty staggered single and grouped observers', async () => {
  let value = 0;
  const read = vi.fn(async () => ++value);
  const query = { queryKey: ['counter'], queryFn: read, refetchInterval: 100, staleTime: 60_000 };
  const leader = renderHook(() => useQuery(query), { wrapper });
  await advance(20);
  const followers = renderHook(() => useQueries({ queries: Array.from({ length: 19 }, () => query) }), { wrapper });
  await advance(310);
  expect(read).toHaveBeenCalledTimes(4);
  expect(leader.result.current.data).toBe(4);
  expect(followers.result.current.map(result => result.data)).toEqual(Array(19).fill(4));
  leader.unmount();
  await advance(70);
  expect(read).toHaveBeenCalledTimes(5);
  followers.unmount();
  await advance(500);
  expect(read).toHaveBeenCalledTimes(5);
});

it('lets only an opted-in reader run a shared tick in a hidden tab', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const first = vi.fn(async () => 'foreground');
  const second = vi.fn(async () => 'background');
  const query = { queryKey: ['notices'], refetchInterval: 100, staleTime: 60_000 };
  const view = renderHook((allow: boolean) => {
    const leader = useQuery({ ...query, queryFn: first });
    useQueries({ queries: [{ ...query, queryFn: second, refetchIntervalInBackground: allow }] });
    return leader;
  }, { wrapper, initialProps: true });
  await advance(150);
  expect(view.result.current.data).toBe('background');
  view.rerender(false);
  await advance(100);
  expect(first).toHaveBeenCalledTimes(1);
  expect(second).toHaveBeenCalledTimes(1);
  visibility.mockReturnValue('visible');
  await advance(50);
  expect(first).toHaveBeenCalledTimes(2);
  expect(second).toHaveBeenCalledTimes(1);
});

it('keeps equal keys on separate client clocks and retires the old timer immediately on scope change', async () => {
  const other = new NetronReactClient({ url: 'https://example.test' });
  const first = vi.fn(async () => client.getQueryScopeRevision());
  const second = vi.fn(async () => 'other');
  const query = { queryKey: ['workspace'], refetchInterval: 100, staleTime: 60_000 };
  const view = renderHook(() => useQuery({ ...query, queryFn: first }), { wrapper });
  const isolated = renderHook(() => useQuery({ ...query, queryFn: second }), {
    wrapper: ({ children }) => <NetronProvider client={other} autoConnect={false}>{children}</NetronProvider>,
  });
  await advance(50);
  act(() => client.resetQueryScope());
  await advance(50);
  expect(first).toHaveBeenCalledTimes(2); // Initial reads only, the first scope's tick was cancelled.
  expect(second).toHaveBeenCalledTimes(2);
  expect(view.result.current.data).toBe(1);
  expect(isolated.result.current.data).toBe('other');
  await advance(50);
  expect(first).toHaveBeenCalledTimes(3);
  expect(second).toHaveBeenCalledTimes(2);
  isolated.unmount();
  other.clear();
});

it('maintains independent cadences across sibling results and uses the latest committed query function', async () => {
  const fast = vi.fn(async () => 'fast');
  const slow = vi.fn(async () => 'slow');
  const replacement = vi.fn(async () => 'updated');
  const view = renderHook((queryFn: () => Promise<string>) => useQueries({ queries: [
    { queryKey: ['fast'], queryFn: fast, refetchInterval: 100 },
    { queryKey: ['slow'], queryFn, refetchInterval: 250 },
  ] }), { wrapper, initialProps: slow });
  await advance(100);
  view.rerender(replacement);
  await advance(100);
  await advance(50);
  expect(fast).toHaveBeenCalledTimes(3);
  expect(slow).toHaveBeenCalledTimes(1);
  expect(replacement).toHaveBeenCalledTimes(1);
});
