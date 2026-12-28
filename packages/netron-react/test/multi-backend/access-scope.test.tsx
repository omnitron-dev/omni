import { StrictMode, useLayoutEffect } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthenticationClient, MemoryTokenStorage, MultiBackendClient } from '@omnitron-dev/netron-browser';
import { MultiBackendProvider, useBackendQuery, useMultiBackendConnectionState } from '../../src/index.js';

const identity = (userId: string) => ({ userId, roles: ['reader'], permissions: ['read'] });
const backends = ['catalog', 'stock'] as const;
const reads: { backend: string; authorization: string | null; signal: AbortSignal; reply: (data: string) => void }[] = [];
const success = vi.fn();
const painted = vi.fn();
let auth: AuthenticationClient;
let client: MultiBackendClient;

beforeEach(() => {
  reads.length = 0;
  auth = new AuthenticationClient({
    storage: new MemoryTokenStorage(), crossTabSync: { enabled: false }, inactivityConfig: { timeout: 0 },
  });
  client = new MultiBackendClient({
    baseUrl: 'https://gateway.example.test',
    backends: { catalog: { path: '/catalog' }, stock: { path: '/stock' } },
    shared: { auth },
  });
  // Only replace the wire. The real HTTP clients still authenticate, serialize,
  // match request IDs and cancel requests. A late server may ignore cancellation.
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => new Promise<Response>(resolve => {
    const { id } = JSON.parse(String(init.body));
    reads.push({
      backend: new URL(url).pathname.split('/')[1]!,
      authorization: new Headers(init.headers).get('Authorization'),
      signal: init.signal!,
      reply: data => resolve(new Response(JSON.stringify({ id, success: true, data }))),
    });
  }));
});

afterEach(async () => {
  cleanup();
  await client.destroy();
  auth.destroy();
  vi.unstubAllGlobals();
});

function Reader({ backend, page }: { backend: string; page: number }) {
  const query = useBackendQuery<string>(backend, {
    service: 'Items', method: 'read', args: [page], queryKey: ['record', page],
    enabled: auth.isAuthenticated() && auth.getContext()?.permissions?.includes('read') === true,
    keepPreviousData: true, staleTime: Infinity, retry: false, onSuccess: success,
  });
  useLayoutEffect(() => { painted(backend, query.data, query.isPreviousData); });
  return <output aria-label={backend} data-previous={query.isPreviousData}>{query.data ?? 'empty'}</output>;
}

function Connections() {
  const { allConnected } = useMultiBackendConnectionState();
  return <output aria-label="connection">{allConnected ? 'online' : 'waiting'}</output>;
}

const tree = (scope: string, page = 1) => (
  <StrictMode>
    <MultiBackendProvider client={client} cacheScope={scope}>
      <Connections />
      {backends.map(backend => <Reader key={backend} backend={backend} page={page} />)}
    </MultiBackendProvider>
  </StrictMode>
);

async function batch(index: number) {
  await waitFor(() => expect(reads).toHaveLength((index + 1) * 2));
  const group = reads.slice(index * 2);
  expect(group.map(read => read.backend).sort()).toEqual(backends);
  return group;
}

const reply = async (group: typeof reads, label: string) => act(async () => {
  for (const read of group) read.reply(label + '/' + read.backend);
});

function expectRows(label?: string, previous = false) {
  for (const backend of backends) {
    const output = screen.getByLabelText(backend);
    expect(output.textContent).toBe(label ? label + '/' + backend : 'empty');
    expect(output).toHaveAttribute('data-previous', String(previous));
  }
}

it('rotates both readers once for a shared login, account change and logout without reconnecting', async () => {
  const connect = vi.spyOn(client, 'connect');
  const changed = vi.fn();
  client.onQueryScopeChange(changed);
  render(tree('org/read-1'));
  await waitFor(() => expect(screen.getByLabelText('connection')).toHaveTextContent('online'));
  expectRows();
  expect(reads).toHaveLength(0);
  await act(async () => auth.setToken('first', identity('a')));
  const first = await batch(0);
  expect(first.every(read => read.authorization === 'Bearer first')).toBe(true);
  await reply(first, 'a');
  expectRows('a');
  await act(async () => auth.setToken('rotated', identity('a')));
  expect(changed).toHaveBeenCalledTimes(1);
  expect(reads).toHaveLength(2);

  painted.mockClear();
  await act(async () => auth.setToken('next', identity('b')));
  const next = await batch(1);
  expectRows();
  expect(painted.mock.calls.every(([, data, previous]) => data === undefined && !previous)).toBe(true);
  expect(next.every(read => read.authorization === 'Bearer next')).toBe(true);
  await act(async () => auth.clearAuth());
  expectRows();
  expect(next.every(read => read.signal.aborted)).toBe(true);
  expect(changed).toHaveBeenCalledTimes(3);
  expect(reads).toHaveLength(4);

  await act(async () => auth.setToken('current', identity('a')));
  expectRows();
  await reply(await batch(2), 'current');
  await reply(next, 'obsolete');
  expectRows('current');
  expect(success).toHaveBeenCalledTimes(4);
  expect(changed).toHaveBeenCalledTimes(4);
  expect(connect.mock.calls).toEqual([['catalog'], ['stock']]);
});

it('keeps previous pages only within an access scope and rejects stale replies after its revision changes', async () => {
  auth.setToken('first', identity('a'));
  const connect = vi.spyOn(client, 'connect');
  const view = render(tree('org/read-1'));
  await reply(await batch(0), 'page 1');
  view.rerender(tree('org/read-1', 2));
  const old = await batch(1);
  expectRows('page 1', true);
  painted.mockClear();
  view.rerender(tree('org/read-2', 2));
  const current = await batch(2);
  expectRows();
  expect(painted.mock.calls.every(([, data, previous]) => data === undefined && !previous)).toBe(true);
  expect(old.every(read => read.signal.aborted)).toBe(true);
  await reply(current, 'permitted');
  await reply(old, 'obsolete');
  expectRows('permitted');
  expect(success).toHaveBeenCalledTimes(4);
  view.rerender(tree('another/read-2', 2));
  expectRows();
  await reply(await batch(3), 'another');
  expectRows('another');
  expect(connect.mock.calls).toEqual([['catalog'], ['stock']]);
});

it('withdraws visible rows on permission loss and reads both backends again after reauthorization', async () => {
  const user = identity('a');
  auth.setToken('session', user);
  render(tree('org/read-1'));
  await reply(await batch(0), 'private');
  expectRows('private');
  painted.mockClear();
  await act(async () => auth.setToken('session', { ...user, permissions: [] }));
  expectRows();
  expect(painted.mock.calls.every(([, data, previous]) => data === undefined && !previous)).toBe(true);
  expect(reads).toHaveLength(2);
  await act(async () => auth.setToken('session', user));
  expectRows();
  await reply(await batch(1), 'current');
  expectRows('current');
  await act(async () => auth.clearAuth());
  expectRows();
  expect(reads).toHaveLength(4);
});

it('keeps the ready connection and the outstanding connection during a scope switch', async () => {
  const stock = client.backend('stock');
  const connect = stock.connect.bind(stock);
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  const startStock = vi.spyOn(stock, 'connect').mockImplementation(async () => { await waiting; await connect(); });
  const startCatalog = vi.spyOn(client.backend('catalog'), 'connect');
  const ready = vi.fn();
  const panel = (scope: string) => (
    <StrictMode>
      <MultiBackendProvider client={client} cacheScope={scope} onConnect={name => ready(name)}>
        <Connections />
      </MultiBackendProvider>
    </StrictMode>
  );
  const view = render(panel('org/read-1'));
  await waitFor(() => expect(ready).toHaveBeenCalledWith('catalog'));
  view.rerender(panel('org/read-2'));
  await act(async () => { resume(); });
  await waitFor(() => expect(screen.getByLabelText('connection')).toHaveTextContent('online'));
  expect(startStock).toHaveBeenCalledTimes(1);
  expect(startCatalog).toHaveBeenCalledTimes(1);
  expect(ready.mock.calls).toEqual([['catalog'], ['stock']]);
});
