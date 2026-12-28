import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { MultiBackendClient } from '@omnitron-dev/netron-browser';
import { NetronReactClient } from '../src/core/client.js';
import { NetronProvider } from '../src/core/provider.js';
import { useNetronClient } from '../src/core/context.js';
import { MultiBackendProvider } from '../src/multi-backend/provider.js';
import { useBackendQuery, useBackendService, useBackendMutation } from '../src/multi-backend/hooks.js';
import { useService } from '../src/hooks/useService.js';
import type { QueryOptions } from '../src/core/types.js';

interface Knowledge { read(): Promise<string>; }
interface Pending { input: unknown[]; signal: AbortSignal; reply(data: string): void; }
function pendingFetch() {
  const pending: Pending[] = [];
  vi.stubGlobal('fetch', vi.fn((_url, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    const { id, input } = JSON.parse(String(init.body));
    const signal = init.signal!;
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    pending.push({ input, signal, reply(data) {
      signal.removeEventListener('abort', abort);
      resolve(new Response(JSON.stringify({ id, success: true, data })));
    } });
  })));
  return pending;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function Reader({ id }: { id: string }) {
  const query = useBackendQuery<string>('site', {
    service: 'Knowledge', method: 'read', queryKey: [id], args: [id],
  });
  return <output aria-label={id}>{query.error?.name ?? query.data}</output>;
}

function readerPool() {
  const pending = pendingFetch();
  const client = new MultiBackendClient({ baseUrl: 'https://example.test', backends: { site: { path: '/api' } } });
  const cache = React.createRef<ReturnType<NetronReactClient['getQueryCache']>>();
  function Probe() {
    const engine = useNetronClient();
    React.useImperativeHandle(cache, () => engine.getQueryCache(), [engine]);
    return null;
  }
  const tree = (children: React.ReactNode) => (
    <MultiBackendProvider client={client} cacheOptions={{ maxConcurrent: 1, maxQueued: 1 }}>
      <Probe />
      {children}
    </MultiBackendProvider>
  );
  return { client, pending, cache, tree };
}

describe('query cancellation owns the transport invocation', () => {
  it('cancels the last enabled reader even if a disabled panel stays mounted and observes later writes', async () => {
    const { client, pending, cache, tree } = readerPool();
    function Panel({ enabled }: { enabled: boolean }) {
      const query = useBackendQuery<string>('site', {
        service: 'Knowledge', method: 'read', queryKey: ['item'], enabled,
      });
      return <output>{query.data ?? (query.isFetching ? 'reading' : 'idle')}</output>;
    }
    const panels = (enabled: boolean) => tree(<><Panel enabled={false} /><Panel enabled={enabled} /></>);
    const view = render(panels(true));
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => { view.rerender(panels(false)); });
    expect(pending[0]!.signal.aborted).toBe(true);
    expect(view.getAllByText('idle')).toHaveLength(2);
    act(() => cache.current!.set(['site', 'Knowledge', 'read', 'item'], 'updated'));
    expect(view.getAllByText('updated')).toHaveLength(2);
    view.unmount();
    await client.destroy();
  });

  it.each([429, 503])('honors the longer HTTP retry window for %s through a backend query', async status => {
    vi.useFakeTimers();
    const client = new MultiBackendClient({ baseUrl: 'https://example.test', backends: { site: { path: '/api' } } });
    try {
      const send = vi.fn(async (_url: unknown, init: RequestInit) => {
        const { id } = JSON.parse(String(init.body));
        if (send.mock.calls.length === 1) {
          const error = { code: String(status), message: 'busy', details: { retryAfter: 1 } };
          return new Response(JSON.stringify({ id, success: false, error }), { status, headers: { 'Retry-After': '3' } });
        }
        return new Response(JSON.stringify({ id, success: true, data: 'ready' }));
      });
      vi.stubGlobal('fetch', send);
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        <MultiBackendProvider client={client} autoConnect={false}>{children}</MultiBackendProvider>;
      const { result, unmount } = renderHook(() => useBackendQuery<string>('site', {
        service: 'Catalog', method: 'list', queryKey: ['catalog'], retry: 1, retryDelay: 0,
      }), { wrapper });
      await act(async () => { await vi.advanceTimersByTimeAsync(2999); });
      expect(send).toHaveBeenCalledOnce();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(send).toHaveBeenCalledTimes(2);
      expect(result.current.data).toBe('ready');
      unmount();
    } finally {
      vi.useRealTimers();
      await client.destroy();
    }
  });

  it('keeps a shared interval request alive when its initiator leaves and aborts it after the last reader', async () => {
    vi.useFakeTimers();
    const { client, pending, cache, tree } = readerPool();
    function Counter() {
      useBackendQuery('site', {
        service: 'Inbox', method: 'count', queryKey: ['count'], refetchInterval: 100, staleTime: 60_000,
      });
      return null;
    }
    const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const root = render(tree([<Counter key="first" />]));
    try {
      await tick(0);
      await act(async () => pending[0]!.reply('initial'));
      await tick(25);
      root.rerender(tree([<Counter key="first" />, <Counter key="second" />]));
      await tick(75);
      expect(pending).toHaveLength(2);
      root.rerender(tree([<Counter key="second" />]));
      await tick(300);
      expect(pending).toHaveLength(2);
      expect(pending[1]!.signal.aborted).toBe(false);
      root.rerender(tree(null));
      await tick(300);
      expect(pending[1]!.signal.aborted).toBe(true);
      expect(cache.current!.getReadStats()).toMatchObject({ active: 0, started: 2, joined: 0, cancelled: 1 });
    } finally {
      root.unmount();
      vi.useRealTimers();
      await client.destroy();
    }
  });

  it('shares one HTTP request across 100 components until the final observer leaves a live provider', async () => {
    const { client, pending, cache, tree } = readerPool();
    const readers = Array.from({ length: 100 }, (_, i) => <Reader key={i} id="shared" />);
    const root = render(tree(readers));
    await waitFor(() => expect(pending).toHaveLength(1));
    const initial = cache.current!;
    expect(initial.getStats()).toMatchObject({ observerCount: 100, fetchingCount: 1 });
    expect(initial.getReadStats()).toMatchObject({ active: 1, joined: 99, queued: 0, started: 1 });

    // Remove the component that initiated the request, along with 98 others.
    await act(async () => root.rerender(tree(readers.slice(-1))));
    expect(initial.getStats().observerCount).toBe(1);
    expect(pending[0]!.signal.aborted).toBe(false);
    expect(initial.getReadStats()).toMatchObject({ active: 1, cancelled: 0 });

    await act(async () => root.rerender(tree(null)));
    expect(cache.current).toBe(initial);
    expect(client.isConnected('site')).toBe(true);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.signal.aborted).toBe(true);
    expect(initial.getStats()).toMatchObject({ observerCount: 0, fetchingCount: 0 });
    expect(initial.getReadStats()).toMatchObject({ active: 0, queued: 0, started: 1, cancelled: 1, retries: 0 });
    root.unmount(); await client.destroy();
  });

  it('drops an unobserved queued read before HTTP and never retries an overflow when capacity returns', async () => {
    const { client, pending, cache, tree } = readerPool();
    const readers = (...ids: string[]) => tree(ids.map(id => <Reader key={id} id={id} />));
    const root = render(readers('running', 'removed', 'overflow'));
    await waitFor(() => expect(root.getByLabelText('overflow')).toHaveTextContent('QueryCapacityError'));
    expect(cache.current!.getReadStats()).toMatchObject({ active: 1, queued: 1, rejected: 1 });
    expect(pending.map(request => request.input)).toEqual([['running']]);

    await act(async () => root.rerender(readers('running', 'overflow')));
    expect(cache.current!.getReadStats()).toMatchObject({ active: 1, queued: 0, cancelled: 1 });
    root.rerender(readers('running', 'overflow', 'next'));
    expect(cache.current!.getReadStats().queued).toBe(1);
    expect(pending).toHaveLength(1);
    await act(async () => pending[0]!.reply('first'));
    expect(pending.map(request => request.input)).toEqual([['running'], ['next']]);
    await act(async () => pending[1]!.reply('second'));
    expect(root.getByLabelText('running')).toHaveTextContent('first');
    expect(root.getByLabelText('next')).toHaveTextContent('second');
    expect(root.getByLabelText('overflow')).toHaveTextContent('QueryCapacityError');
    expect(pending).toHaveLength(2);
    expect(cache.current!.getReadStats()).toMatchObject({
      active: 0, queued: 0, peak: 1, peakQueued: 1, started: 2, cancelled: 1, rejected: 1, retries: 0,
    });
    root.unmount(); await client.destroy();
  });

  it.each(['backend query', 'backend service'] as const)('%s forwards cancellation, then refetches with a fresh signal', async mode => {
    const pending = pendingFetch();
    const client = new MultiBackendClient({ baseUrl: 'https://example.test', backends: { site: { path: '/api' } } });
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      <MultiBackendProvider client={client} autoConnect={false} defaultOptions={{ queries: { retry: false } }}>{children}</MultiBackendProvider>;
    const { result, unmount } = renderHook(() => {
      const query = mode === 'backend query'
        ? useBackendQuery<string>('site', { service: 'Knowledge', method: 'read', queryKey: ['read'] })
        : useBackendService<Knowledge>('site', 'Knowledge').read.useQuery([]);
      return { query, engine: useNetronClient() };
    }, { wrapper });
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => { await result.current.engine.cancelQueries(); });
    expect(pending[0]!.signal.aborted).toBe(true);
    let refetch!: Promise<unknown>;
    act(() => { refetch = result.current.query.refetch(); });
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[1]!.signal.aborted).toBe(false);
    await act(async () => { pending[0]!.reply('stale'); pending[1]!.reply('fresh'); await refetch; });
    expect(result.current.query.data).toBe('fresh');
    unmount(); await client.destroy();
  });

  it('single-backend useService forwards its cache signal into the HTTP client', async () => {
    const pending = pendingFetch();
    const client = new NetronReactClient({ url: 'https://example.test', transport: 'http', defaults: { retry: 0 } });
    await client.connect();
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      <NetronProvider client={client} autoConnect={false}>{children}</NetronProvider>;
    const { unmount } = renderHook(() => useService<Knowledge>('Knowledge').read.useQuery([]), { wrapper });
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => { await client.cancelQueries(); });
    expect(pending[0]!.signal.aborted).toBe(true);
    unmount(); await client.disconnect(); client.clear();
  });

  it('registry query configurations preserve the signal through service middleware', async () => {
    const pending = pendingFetch();
    const client = new NetronReactClient({ url: 'https://example.test', transport: 'http' }); await client.connect();
    // This legacy registry API returns query configuration; useService is the actual hook API.
    const config = client.service<Knowledge>('Knowledge').read.useQuery([]) as unknown as QueryOptions<string>;
    const controller = new AbortController();
    const call = config.queryFn({ queryKey: ['Knowledge', 'read'], signal: controller.signal });
    const rejected = expect(call).rejects.toMatchObject({ name: 'AbortError' });
    await waitFor(() => expect(pending).toHaveLength(1)); controller.abort(); await rejected;
    expect(pending[0]!.signal.aborted).toBe(true);
    await client.disconnect(); client.clear();
  });

  it('unmount does not automatically cancel a mutation that may already have committed', async () => {
    const pending = pendingFetch();
    const client = new MultiBackendClient({ baseUrl: 'https://example.test', backends: { site: { path: '/api' } } });
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      <MultiBackendProvider client={client} autoConnect={false}>{children}</MultiBackendProvider>;
    const { result, unmount } = renderHook(() => useBackendMutation<string, Error, string[]>('site', { service: 'Knowledge', method: 'write' }), { wrapper });
    let mutation!: Promise<string>;
    act(() => { mutation = result.current.mutateAsync(['value']); });
    await waitFor(() => expect(pending).toHaveLength(1)); unmount();
    expect(pending[0]!.signal.aborted).toBe(false);
    pending[0]!.reply('committed'); await expect(mutation).resolves.toBe('committed'); await client.destroy();
  });
});
