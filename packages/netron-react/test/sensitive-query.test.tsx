import { StrictMode } from 'react';
import { renderToString } from 'react-dom/server';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MultiBackendClient } from '@omnitron-dev/netron-browser';
import { MultiBackendProvider, useNetronClient, useQuery, useSensitiveQuery, type QueryCache, type QueryResult } from '../src/index.js';
import { useSensitiveQuery as useSensitiveHook } from '../src/hooks/index.js';

const queryKey = ['seat'];
const calls: { signal: AbortSignal; reply: (value: string) => void }[] = [];
const success = vi.fn();
const regular = vi.fn(async () => 'ordinary');
let client: MultiBackendClient;
let cache: QueryCache;
let latest: QueryResult<string>;
let visible: boolean;
let authorized: boolean;

beforeEach(() => {
  calls.length = 0;
  success.mockClear();
  regular.mockClear();
  visible = true;
  authorized = true;
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => !visible);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible ? 'visible' : 'hidden');
  client = new MultiBackendClient({ baseUrl: 'https://example.invalid', backends: { site: { path: '/' } } });
});
afterEach(async () => {
  cleanup();
  await client.destroy();
  vi.restoreAllMocks();
});

function Private({ enabled = true, resource = 'seat' }: { enabled?: boolean; resource?: string }) {
  cache = useNetronClient().getQueryCache();
  const result = useSensitiveQuery<string>({
    queryKey: [resource], enabled, isSessionActive: () => authorized, staleTime: Infinity,
    queryFn: context => {
      expect(context.queryKey).toEqual([resource]);
      return new Promise(resolve => calls.push({ signal: context.signal, reply: resolve }));
    },
    onSuccess: success,
  });
  latest = result;
  return <output>{result.data ?? '-'}</output>;
}

function Ordinary() {
  const result = useQuery({ queryKey, queryFn: regular, staleTime: Infinity });
  return <output>{result.data}</output>;
}

function tree({ count = 1, extra = false, enabled = true, scope = 'first' } = {}) {
  return <StrictMode><MultiBackendProvider client={client} cacheScope={scope} autoConnect={false}>
    {extra && <Ordinary />}
    {Array.from({ length: count }, (_, i) => <Private key={i} enabled={enabled} />)}
  </MultiBackendProvider></StrictMode>;
}

const reply = async (i: number, data: string) => act(async () => { calls[i]!.reply(data); });

function Visit({ id }: { id: string | number }) {
  cache = useNetronClient().getQueryCache();
  const result = useSensitiveQuery<string>({
    queryKey, visitKey: id, staleTime: Infinity, onSuccess: success,
    queryFn: context => {
      expect(context.queryKey).toEqual(queryKey);
      return new Promise(resolve => calls.push({ signal: context.signal, reply: resolve }));
    },
  });
  return <output>{result.data ?? '-'}</output>;
}

it('shares one read per visit and drops late replies after changing visits without unmounting', async () => {
  const route = (id: string | number) => (
    <StrictMode><MultiBackendProvider client={client} autoConnect={false}>
      <Visit id={id} /><Visit id={id} />
    </MultiBackendProvider></StrictMode>
  );
  const view = render(route(1));
  await act(async () => { view.rerender(route('1')); });
  expect(calls).toHaveLength(2);
  expect(calls[0]!.signal.aborted).toBe(true);
  await reply(1, 'new');
  await reply(0, 'obsolete');
  expect(view.container.textContent).toBe('newnew');
  expect(success.mock.calls.flat()).toEqual(['new', 'new']);
  view.rerender(route('next'));
  expect(view.container.textContent).toBe('--');
  expect(calls).toHaveLength(3);
  await reply(2, 'latest');
  expect(view.container.textContent).toBe('latestlatest');
});

it('withdraws all visits by their unmodified public resource key', async () => {
  const view = render(
    <MultiBackendProvider client={client} autoConnect={false}>
      <Visit id="one" /><Visit id={'x:\0infinite:\0y'} />
    </MultiBackendProvider>,
  );
  expect(calls).toHaveLength(2);
  await reply(0, 'A');
  expect(view.container.textContent).toBe('A-');
  act(() => cache.remove(queryKey));
  expect(calls[1]!.signal.aborted).toBe(true);
  await reply(1, 'late');
  expect(view.container.textContent).toBe('--');
  expect(cache.getStats().size).toBe(0);
});

it('retires pending reads once per access signal and preserves each observer projection', async () => {
  const views: QueryResult<string>[] = [];
  function Watch({ id }: { id: number }) {
    const result = useSensitiveQuery<string>({
      queryKey, staleTime: Infinity, select: data => data + id,
      queryFn: ({ signal }) => new Promise(resolve => calls.push({ signal, reply: resolve })),
    });
    views[id] = result;
    return <output>{result.data ?? '-'}</output>;
  }
  const view = render(
    <MultiBackendProvider client={client} cacheScope="first" autoConnect={false}>
      <Ordinary /><Watch id={0} /><Watch id={1} />
    </MultiBackendProvider>,
  );
  expect(calls).toHaveLength(1);
  let refresh!: Promise<QueryResult<string>[]>;
  act(() => { refresh = Promise.all(views.map(observer => observer.refetch())); });
  expect(calls).toHaveLength(2);
  expect(calls[0]!.signal.aborted).toBe(true);
  await reply(1, 'new');
  expect((await refresh).map(query => query.data)).toEqual(['new0', 'new1']);
  await reply(0, 'old');
  expect(view.container.textContent).toBe('ordinarynew0new1');
  act(() => {
    refresh = Promise.all(views.map(observer => observer.refetch()));
    expect(view.container.textContent).toBe('ordinary--');
  });
  expect(calls).toHaveLength(3);
  await reply(2, 'fresh');
  await refresh;
  expect(view.container.textContent).toBe('ordinaryfresh0fresh1');
  let single!: Promise<QueryResult<string>>;
  act(() => { single = views[0]!.refetch(); });
  expect(views.map(observer => observer.status)).toEqual(['loading', 'loading']);
  await reply(3, 'last');
  await single;
  expect(view.container.textContent).toBe('ordinarylast0last1');
  expect(regular).toHaveBeenCalledTimes(1);
});

it('removes data before an explicit refresh and does not restore it after a missing resource', async () => {
  const missing = Object.assign(new Error('missing'), { status: 404 });
  const read = vi.fn().mockResolvedValueOnce('first').mockRejectedValueOnce(missing);
  function Watch() {
    latest = useSensitiveQuery<string>({ queryKey, queryFn: read, staleTime: Infinity });
    return <output>{latest.data ?? '-'}</output>;
  }
  const view = render(
    <MultiBackendProvider client={client} cacheScope="first" autoConnect={false}>
      <Watch /><Watch />
    </MultiBackendProvider>,
  );
  await act(async () => {});
  expect(view.container.textContent).toBe('firstfirst');
  await act(async () => {
    const task = latest.refetch();
    expect(view.container.textContent).toBe('--');
    const next = await task;
    expect(next.data).toBeUndefined();
    expect(next.error).toBe(missing);
  });
  expect(read).toHaveBeenCalledTimes(2);
  expect(view.container.textContent).toBe('--');
});
function visibility(show: boolean) {
  visible = show;
  document.dispatchEvent(new Event('visibilitychange'));
}
const page = (name: 'pagehide' | 'pageshow' | 'focus') =>
  window.dispatchEvent(Object.assign(new Event(name), { persisted: true }));

it('withdraws before pagehide returns, leaves ordinary data intact and reads once across all restore events', async () => {
  expect(useSensitiveHook).toBe(useSensitiveQuery);
  const view = render(tree({ count: 3, extra: true }));
  await reply(0, 'private');
  expect(view.container.textContent).toBe('ordinaryprivateprivateprivate');
  expect(cache.get(queryKey)).toBe('ordinary');
  expect(cache.dehydrate().map(query => query.state.data)).toEqual(['ordinary']);
  act(() => {
    page('pagehide');
    expect(view.container.textContent).toBe('ordinary---');
    visibility(false);
    page('focus');
    page('pageshow');
  });
  expect(calls).toHaveLength(1);
  await act(async () => { visibility(true); });
  await reply(1, 'fresh');
  await act(async () => { page('pageshow'); visibility(true); page('focus'); });
  expect(calls).toHaveLength(2);
  expect(regular).toHaveBeenCalledTimes(1);
  expect(view.container.textContent).toBe('ordinaryfreshfreshfresh');
  await act(async () => { view.rerender(tree({ count: 0, extra: true })); });
  expect(cache.get(queryKey)).toBe('ordinary');
  expect(cache.getStats().size).toBe(1);
});

it('drops a late reply, including callbacks, on a background tab switch with no page transition', async () => {
  const view = render(tree());
  act(() => { visibility(false); });
  expect(calls[0]!.signal.aborted).toBe(true);
  await act(async () => { visibility(true); });
  await reply(1, 'active');
  await reply(0, 'obsolete');
  expect(view.container.textContent).toBe('active');
  expect(success.mock.calls).toEqual([['active']]);
});

it('avoids disabled, hidden, expired-session and unmounted reads', async () => {
  visible = false;
  const view = render(tree());
  await act(async () => { view.rerender(tree({ enabled: false })); });
  await act(async () => { visibility(true); page('focus'); });
  expect(calls).toHaveLength(0);
  await act(async () => { view.rerender(tree()); });
  expect(calls).toHaveLength(1);
  act(() => { page('pagehide'); });
  authorized = false;
  await act(async () => { page('pageshow'); page('focus'); });
  expect(calls).toHaveLength(1);
  authorized = true;
  await act(async () => { view.rerender(tree({ scope: 'next' })); });
  expect(calls).toHaveLength(2);
  await act(async () => { view.unmount(); });
  expect(calls[1]!.signal.aborted).toBe(true);
  await act(async () => { visibility(false); visibility(true); });
  expect(calls).toHaveLength(2);
});

it('uses the current scope on resume and does not retain a withdrawn session', async () => {
  const view = render(tree());
  act(() => { page('pagehide'); });
  await act(async () => { view.rerender(tree({ scope: 'second' })); });
  expect(calls).toHaveLength(1);
  await act(async () => { page('pageshow'); });
  await reply(1, 'current');
  await reply(0, 'withdrawn');
  expect(view.container.textContent).toBe('current');
  expect(success.mock.calls).toEqual([['current']]);
});

it('does not publish a response after the current session expires during the read', async () => {
  const view = render(tree());
  authorized = false;
  await reply(0, 'private');
  expect(view.container.textContent).toBe('-');
  expect(cache.dehydrate()).toEqual([]);
  expect(success).not.toHaveBeenCalled();
});

it('neither reads nor renders sensitive values during server rendering', async () => {
  const html = renderToString(tree());
  expect(html).toContain('<output>-</output>');
  expect(calls).toHaveLength(0);
});

it('does not restart an old imperative refetch or reuse its result after the page returns', async () => {
  const view = render(tree());
  await reply(0, 'first');
  const old = latest.refetch;
  let pending!: Promise<QueryResult<string>>;
  act(() => { pending = old(); });
  expect(calls).toHaveLength(2);
  act(() => { page('pagehide'); });
  expect(calls[1]!.signal.aborted).toBe(true);
  await act(async () => { page('pageshow'); });
  await reply(2, 'second');
  await reply(1, 'late');
  expect((await pending).isIdle).toBe(true);
  expect((await old()).isIdle).toBe(true);
  expect(calls).toHaveLength(3);
  expect(view.container.textContent).toBe('second');
});

it('cancels a queued key and shares one request per distinct key when a page returns', async () => {
  const view = render(
    <MultiBackendProvider client={client} autoConnect={false} cacheOptions={{ maxConcurrent: 1 }}>
      <Private /><Private resource="other" /><Private resource="other" />
    </MultiBackendProvider>
  );
  expect(cache.getReadStats()).toMatchObject({ active: 1, queued: 1 });
  act(() => { visibility(false); });
  expect(cache.getReadStats()).toMatchObject({ queued: 0, cancelled: 2 });
  await reply(0, 'discarded');
  expect(calls).toHaveLength(1);
  await act(async () => { visibility(true); page('focus'); page('pageshow'); });
  await reply(1, 'A');
  await reply(2, 'B');
  expect(view.container.textContent).toBe('ABB');
  expect(calls).toHaveLength(3);
});

it('keeps a pending read for the remaining enabled reader only', async () => {
  const view = render(tree({ count: 2 }));
  await act(async () => { view.rerender(tree({ count: 1 })); });
  expect(calls[0]!.signal.aborted).toBe(false);
  await act(async () => { view.rerender(tree({ enabled: false })); });
  expect(calls[0]!.signal.aborted).toBe(true);
  await reply(0, 'late');
  expect(success).not.toHaveBeenCalled();
  expect(view.container.textContent).toBe('-');
});
