import React, { type ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NetronProvider, NetronReactClient, useMutation } from '../src/index.js';

const mutationKey = ['update'];
const records = ['records'];
let client: NetronReactClient;

beforeEach(() => {
  client = new NetronReactClient({ url: 'https://example.test', transport: 'http' });
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.restoreAllMocks();
});

function wrapper({ children }: { children: ReactNode }) {
  return <NetronProvider client={client} autoConnect={false}>{children}</NetronProvider>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

it.each(['invalidation', 'onSuccess', 'onSettled'])(
  'rejects mutateAsync on %s failure without repeating or rolling back the write',
  async stage => {
    const failure = new Error(stage);
    const mutationFn = vi.fn(async () => 'written');
    const retryCondition = vi.fn(() => true);
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    if (stage === 'invalidation') invalidate.mockRejectedValueOnce(failure);
    client.setQueryData(records, 'old');
    const onError = vi.fn();
    const onSuccess = vi.fn(() => { if (stage === 'onSuccess') throw failure; });
    const onSettled = vi.fn(async () => {
      // A later failure must not mask the first one.
      throw stage === 'onSettled' ? failure : new Error('later');
    });
    const { result } = renderHook(() => useMutation({
      mutationFn, mutationKey, retry: { attempts: 2, retryCondition }, retryDelay: 0,
      invalidateQueries: [['summary'], records], onSuccess, onSettled, onError,
    }), { wrapper });

    await act(async () => {
      await expect(result.current.mutateAsync(undefined)).rejects.toBe(failure);
    });

    expect(mutationFn).toHaveBeenCalledTimes(1);
    expect(retryCondition).not.toHaveBeenCalled();
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(client.getQueryState(records)?.state.isInvalidated).toBe(true);
    expect(onError).not.toHaveBeenCalled();
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledWith('written', null, undefined, undefined);
    const success = { status: 'success', data: 'written', error: null };
    expect(result.current).toMatchObject(success);
    expect(client.getMutationCache().getByKey(mutationKey)).toMatchObject([success]);
  },
);

it('preserves the final write rejection when both failure callbacks throw', async () => {
  const failure = new Error('write');
  const mutationFn = vi.fn(async () => { throw failure; });
  const onError = vi.fn(async () => { throw new Error('callback'); });
  const onSettled = vi.fn(() => { throw new Error('settled'); });
  const { result } = renderHook(() => useMutation({
    mutationFn, mutationKey, retry: 1, retryDelay: 0, onError, onSettled,
  }), { wrapper });
  await act(async () => {
    await expect(result.current.mutateAsync(undefined)).rejects.toBe(failure);
  });
  expect(mutationFn).toHaveBeenCalledTimes(2);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(onSettled).toHaveBeenCalledTimes(1);
  expect(onSettled).toHaveBeenCalledWith(undefined, failure, undefined, undefined);
  expect(result.current.error).toBe(failure);
  expect(client.getMutationCache().getByKey(mutationKey)[0]?.error).toBe(failure);
});

it('handles a rejected notification on a fire-and-forget mutation', async () => {
  const onSettled = vi.fn(async () => { throw new Error('notification'); });
  const mutationFn = vi.fn(async () => 'written');
  const { result } = renderHook(() => useMutation({ mutationFn, onSettled, retry: 1, retryDelay: 0 }), { wrapper });
  await act(async () => { result.current.mutate(undefined); });
  expect(onSettled).toHaveBeenCalledTimes(1);
  expect(mutationFn).toHaveBeenCalledTimes(1);
  expect(result.current.status).toBe('success');
});

it('keeps each invocation and its invalidations when the first onMutate finishes last', async () => {
  const context = deferred<string>();
  const onSuccess = vi.fn();
  const { result } = renderHook(() => useMutation({
    mutationKey, mutationFn: async (id: string) => id.toUpperCase(),
    onMutate: id => id === 'a' ? context.promise : 'second',
    invalidateQueries: [records], onSuccess,
  }), { wrapper });
  let first!: Promise<string>;
  await act(async () => {
    first = result.current.mutateAsync('a');
    await expect(result.current.mutateAsync('b')).resolves.toBe('B');
  });
  client.setQueryData(records, 'between writes');
  await act(async () => {
    context.resolve('first');
    await expect(first).resolves.toBe('A');
  });
  expect(result.current).toMatchObject({ status: 'success', variables: 'b', data: 'B', context: 'second' });
  expect(client.getMutationCache().getByKey(mutationKey)).toMatchObject([
    { status: 'success', variables: 'a', data: 'A', context: 'first' },
    { status: 'success', variables: 'b', data: 'B', context: 'second' },
  ]);
  expect(onSuccess.mock.calls).toEqual([['B', 'b', 'second'], ['A', 'a', 'first']]);
  expect(client.getQueryState(records)?.state.isInvalidated).toBe(true);
});

it('settles an older failed write without changing the newer success', async () => {
  const pending = deferred<string>();
  const failure = new Error('first');
  const onError = vi.fn();
  const { result } = renderHook(() => useMutation({
    mutationKey, mutationFn: async (id: string) => id === 'a' ? pending.promise : 'B', onError,
  }), { wrapper });
  let first!: Promise<string>;
  await act(async () => {
    first = result.current.mutateAsync('a');
    await result.current.mutateAsync('b');
  });
  await act(async () => {
    pending.reject(failure);
    await expect(first).rejects.toBe(failure);
  });
  expect(result.current).toMatchObject({ status: 'success', variables: 'b', data: 'B', error: null });
  expect(client.getMutationCache().getByKey(mutationKey)).toMatchObject([
    { status: 'error', variables: 'a', error: failure },
    { status: 'success', variables: 'b', data: 'B' },
  ]);
  expect(onError).toHaveBeenCalledWith(failure, 'a', undefined);
});

it.each(['success', 'error'])('keeps reset idle on a late %s, even during onMutate', async outcome => {
  const context = deferred<string>();
  const failure = new Error('write');
  const onSettled = vi.fn();
  client.setQueryData(records, 'old');
  const { result } = renderHook(() => useMutation({
    mutationKey, onMutate: () => context.promise, onSettled, invalidateQueries: [records],
    mutationFn: async () => {
      if (outcome === 'error') throw failure;
      return 'written';
    },
  }), { wrapper });
  let request!: Promise<string>;
  act(() => {
    request = result.current.mutateAsync(undefined);
    result.current.reset();
  });
  await act(async () => {
    context.resolve('optimistic');
    if (outcome === 'error') await expect(request).rejects.toBe(failure);
    else await expect(request).resolves.toBe('written');
  });
  const idle = { status: 'idle', data: undefined, error: null, context: undefined };
  expect(result.current).toMatchObject(idle);
  expect(client.getMutationCache().getByKey(mutationKey)).toMatchObject([idle]);
  expect(client.getQueryState(records)?.state.isInvalidated).toBe(outcome === 'success');
  expect(onSettled).toHaveBeenCalledTimes(1);
});
