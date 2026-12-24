import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { useInfiniteScroll } from './use-infinite-scroll.js';
import { useLazyQuery } from './use-lazy-query.js';
import { useMutation } from './use-mutation.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe('useMutation delivery', () => {
  it('does not replay a successful write if a notification fails', async () => {
    const write = vi.fn(async (id: number) => id);
    const failure = new Error('view unavailable');
    const onError = vi.fn(), onSettled = vi.fn();
    const { result } = renderHook(() => useMutation(write, {
      retry: 2, retryDelay: 0, onSuccess: async () => { throw failure; }, onError, onSettled,
    }));
    await act(async () => { await expect(result.current.mutateAsync(7)).rejects.toBe(failure); });
    expect(write).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(7, undefined, 7);
    expect(result.current).toMatchObject({ status: 'success', data: 7 });
  });

  it('preserves the operation failure through a failing observer and retries only the write', async () => {
    const failure = new Error('write failed');
    const write = vi.fn(async () => { throw failure; });
    const onMutate = vi.fn(), onSettled = vi.fn();
    const { result } = renderHook(() => useMutation(write, {
      retry: 1, retryDelay: 0, onMutate, onError: () => { throw new Error('observer'); }, onSettled,
    }));
    await act(async () => { await expect(result.current.mutateAsync(undefined)).rejects.toBe(failure); });
    expect(write).toHaveBeenCalledTimes(2);
    expect(onMutate).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(undefined, failure, undefined);
    expect(result.current.error).toBe(failure);
  });

  it('does not retry preparation or issue a write if preparation failed', async () => {
    const onMutate = vi.fn(() => { throw new Error('prepare'); });
    const write = vi.fn(async () => true);
    const { result } = renderHook(() => useMutation(write, { onMutate, retry: true, retryDelay: 0 }));
    await act(async () => { await expect(result.current.mutateAsync()).rejects.toThrow('prepare'); });
    expect(onMutate).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it('settles all callers across overlaps and a reset without publishing stale results', async () => {
    const previous = deferred<string>(), last = deferred<string>();
    const { result } = renderHook(() => useMutation(async (id: string) => {
      if (id === 'first') return previous.promise;
      if (id === 'last') return last.promise;
      return id;
    }));
    await act(async () => {
      const first = result.current.mutateAsync('first');
      await result.current.mutateAsync('second');
      previous.resolve('first');
      await expect(first).resolves.toBe('first');
    });
    expect(result.current.data).toBe('second');
    await act(async () => {
      const pending = result.current.mutateAsync('last');
      result.current.reset();
      last.reject(new Error('late'));
      await expect(pending).rejects.toThrow('late');
    });
    expect(result.current.status).toBe('idle');
  });

  it('abandons scheduled retries on reset', async () => {
    vi.useFakeTimers();
    try {
      const write = vi.fn(async () => { throw new Error('lost'); });
      const { result } = renderHook(() => useMutation(write, { retry: 1, retryDelay: 100 }));
      await act(async () => {
        const outcome = expect(result.current.mutateAsync()).rejects.toThrow('lost');
        await vi.advanceTimersByTimeAsync(1);
        result.current.reset();
        await vi.advanceTimersByTimeAsync(100);
        await outcome;
      });
      expect(write).toHaveBeenCalledTimes(1);
      expect(result.current.status).toBe('idle');
    } finally { vi.useRealTimers(); }
  });
});

describe('useLazyQuery cache', () => {
  it('restores a fresh value over a pending query and ignores the late result', async () => {
    const slow = deferred<string>();
    const fetch = vi.fn(async (id: string) => id === 'a' ? id : slow.promise);
    const { result } = renderHook(() => useLazyQuery(fetch, { cacheTime: 10000, staleTime: 10000 }));
    let pending!: Promise<string>;
    await act(async () => {
      await result.current.query('a');
      pending = result.current.query('b');
    });
    expect(result.current.isLoading).toBe(true);
    await act(async () => { await result.current.query('a'); });
    expect(result.current).toMatchObject({ data: 'a', isFetching: false, isLoading: false, isRefetching: false });
    await act(async () => {
      slow.resolve('b');
      await expect(pending).resolves.toBe('b');
    });
    expect(result.current.data).toBe('a');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not serialize or retain variables with caching disabled', async () => {
    const fetch = vi.fn(async (id: bigint) => id);
    const { result } = renderHook(() => useLazyQuery(fetch, { staleTime: 10000, initialData: 0n }));
    expect(result.current.isSuccess).toBe(true);
    await act(async () => { await result.current.query(1n); await result.current.refetch(); });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('never serves an expired cache entry even with a longer stale time', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(100);
    try {
      const fetch = vi.fn(async () => 1);
      const { result } = renderHook(() => useLazyQuery(fetch, { cacheTime: 5, staleTime: 1000 }));
      await act(async () => {
        await result.current.query();
        now.mockReturnValue(105);
        await result.current.refetch();
      });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { now.mockRestore(); }
  });

  it('propagates observer failures without refetching or losing data', async () => {
    const fetch = vi.fn(async () => 42);
    const onSettled = vi.fn();
    const { result } = renderHook(() => useLazyQuery(fetch, {
      retry: 2, retryDelay: 0, onSuccess: () => { throw new Error('render'); }, onSettled,
    }));
    await act(async () => { await expect(result.current.query(undefined)).rejects.toThrow('render'); });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(42, undefined, undefined);
    expect(result.current.data).toBe(42);
  });
});

describe('useInfiniteScroll requests', () => {
  it('shares the same cursor request even before React publishes loading state', async () => {
    const fetch = vi.fn(async ({ cursor }: { cursor?: number | string }) => ({
      items: [cursor ?? 0], pageInfo: { endCursor: 1, hasNextPage: cursor === undefined },
    }));
    const { result } = renderHook(() => useInfiniteScroll(fetch));
    await act(async () => { await result.current.fetchNextPage(); });
    await act(async () => {
      await Promise.all([result.current.fetchNextPage(), result.current.fetchNextPage()]);
      await result.current.fetchNextPage();
    });
    expect(fetch.mock.calls.map(([p]) => p.cursor)).toEqual([undefined, 1]);
    expect(result.current.items).toEqual([0, 1]);
  });

  it('never appends a page twice after an observer failure', async () => {
    const fetch = vi.fn(async () => ({ items: [1], pageInfo: { hasNextPage: false } }));
    const { result } = renderHook(() => useInfiniteScroll(fetch, {
      retry: true, retryDelay: 0, onSuccess: () => { throw new Error('observer'); },
    }));
    await act(async () => { await result.current.fetchNextPage(); });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.current.items).toEqual([1]);
  });
});
