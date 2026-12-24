import { afterEach, expect, it, vi } from 'vitest';
import { AuthorizationManager } from '../../src/netron/auth/authorization-manager.js';
import { invalidate_cache } from '../../src/netron/core-tasks/invalidate-cache.js';
import { Definition } from '../../src/netron/definition.js';
import type { Interface } from '../../src/netron/interface.js';
import type { INetron } from '../../src/netron/interfaces/core-types.js';
import { runWithInvocationContext, runWithInvocationResponseContext } from '../../src/netron/invocation-context.js';
import { createPacket, decodePacket, TYPE_TASK } from '../../src/netron/packet/index.js';
import { RemotePeer } from '../../src/netron/remote-peer.js';
import { createMockLogger } from './test-utils.js';

const peers: RemotePeer[] = [];
afterEach(() => {
  for (const peer of peers.splice(0)) peer.handleTransportLost('test cleanup');
  vi.useRealTimers();
});

// Count actual task packets and drive the peer's normal response and timeout paths.
function connect(timeout = 1000, disabled = false) {
  const packets: ReturnType<typeof decodePacket>[] = [];
  const netron = { logger: createMockLogger() } as INetron;
  const peer = new RemotePeer({
    readyState: 1, on: vi.fn(), once: vi.fn(),
    send(bytes, _options, done) {
      packets.push(decodePacket(bytes as Buffer));
      done?.();
    },
  }, netron, 'peer', timeout, { disabled });
  peers.push(peer);
  const reply = (index: number, data: unknown) =>
    peer.handlePacket(createPacket(packets[index]!.id, 0, TYPE_TASK, data));
  return { peer, packets, reply, query: (name = 'catalog') => peer.queryInterface<Interface>(name) };
}

function definition(id: string, version = '1.0.0') {
  return new Definition(id, 'peer', { name: 'catalog', version, methods: {}, properties: {} });
}

it('sends one discovery for concurrent latest lookups and releases only after the last reference', async () => {
  const { peer, query, packets, reply } = connect();
  const requests = [query(), query('catalog@*'), query()];
  expect(packets.map(packet => packet.data)).toEqual([['query_interface', 'catalog']]);
  await reply(0, definition('one'));
  const [first, second, third] = await Promise.all(requests);
  expect(first).toBe(second);
  expect(first).toBe(third);
  await peer.releaseInterface(first);
  await peer.releaseInterface(second);
  expect(packets).toHaveLength(1);
  const released = peer.releaseInterface(third);
  expect(packets[1]?.data).toEqual(['unref_service', 'one']);
  await reply(1, null);
  await released;
});

it('partitions discovery by peer instance and exact version even with the same peer ID', async () => {
  const a = connect(), b = connect();
  const requests = [a.query('catalog@1.0.0'), a.query('catalog@2.0.0'), b.query('catalog@1.0.0')];
  expect(a.packets).toHaveLength(2);
  expect(b.packets).toHaveLength(1);
  await a.reply(1, definition('two', '2.0.0'));
  await b.reply(0, definition('other'));
  await a.reply(0, definition('one'));
  expect((await Promise.all(requests)).map(view => view.$def?.id)).toEqual(['one', 'two', 'other']);
});

it('forwards a discovery refusal to every waiter and allows a fresh lookup immediately', async () => {
  const { peer, query, packets, reply } = connect();
  const refused = Promise.allSettled([query(), query()]);
  expect(packets).toHaveLength(1);
  await reply(0, null);
  expect(await refused).toMatchObject([
    { status: 'rejected', reason: { code: 404 } }, { status: 'rejected', reason: { code: 404 } },
  ]);
  expect(peer.getDefinitionCacheStats().size).toBe(0);
  const retry = query();
  expect(packets).toHaveLength(2);
  await reply(1, definition('second'));
  expect((await retry).$def?.id).toBe('second');
});

it('keeps the first packet deadline and drops the timed-out lookup', async () => {
  vi.useFakeTimers();
  const { query, packets, reply } = connect(100);
  const first = query();
  await vi.advanceTimersByTimeAsync(80);
  const both = Promise.allSettled([first, query()]);
  expect(packets).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(20);
  expect(await both).toMatchObject([
    { status: 'rejected', reason: { code: 408 } }, { status: 'rejected', reason: { code: 408 } },
  ]);
  const retry = query();
  await reply(0, definition('late'));
  await reply(1, definition('second'));
  expect((await retry).$def?.id).toBe('second');
});

it.each(['pattern', 'clear', 'task', 'dispose'])(
  'rejects stale replies after %s without deleting the replacement lookup',
  async mode => {
    const { peer, query, packets, reply } = connect();
    const previous = Promise.allSettled([query(), query()]);
    peer.invalidateDefinitionCache('other*');
    expect(packets).toHaveLength(1);
    if (mode === 'pattern') peer.invalidateDefinitionCache('cat*');
    if (mode === 'clear') peer.clearDefinitionCache();
    if (mode === 'task') await invalidate_cache(peer, 'catalog@1.0.0');
    if (mode === 'dispose') peer.disposeDefinitionCache();
    const next = query();
    expect(packets).toHaveLength(2);
    await reply(0, definition('old'));
    expect(await previous).toMatchObject([{ status: 'rejected' }, { status: 'rejected' }]);
    expect(peer.definitions.size).toBe(0);
    expect(peer.services.size).toBe(0);
    expect(peer.getDefinitionCacheStats().size).toBe(0);
    const joined = query();
    expect(packets).toHaveLength(2);
    await reply(1, definition('new'));
    expect((await next).$def?.id).toBe('new');
    expect(await joined).toBe(await next);
  },
);

it('does not share filtered interfaces when authorization is configured, even with identical definition IDs', async () => {
  const { peer, query, packets, reply } = connect();
  peer.netron.authorizationManager = new AuthorizationManager(createMockLogger());
  const first = query(), second = query();
  expect(packets).toHaveLength(2);
  const full = definition('one'), filtered = definition('one');
  full.meta.methods['write'] = { type: 'void', arguments: [] };
  await reply(1, filtered);
  await reply(0, full);
  expect((await first).$def).toBe(full);
  expect((await second).$def).toBe(filtered);
  expect(await first).not.toBe(await second);
  const third = query();
  expect(packets).toHaveLength(3);
  await reply(2, filtered);
  await third;
});

it.each(['disabled', 'identity', 'invocation', 'response', 'login'])(
  'keeps %s lookups out of the shared discovery',
  async mode => {
    const { peer, query, packets, reply } = connect(1000, mode === 'disabled');
    if (mode === 'identity') peer.setAuthContext({ userId: 'user', roles: [], permissions: [] });
    if (mode === 'login') {
      const login = peer.runTask('authenticate', {});
      await reply(0, { success: true });
      await login;
      packets.length = 0;
    }
    const read = (requestId: string) => {
      if (mode === 'invocation') return runWithInvocationContext({ methodName: 'get', requestId }, () => query());
      if (mode === 'response') return runWithInvocationResponseContext({ metadata: new Map() }, () => query());
      return query();
    };
    const requests = [read('first'), read('second')];
    expect(packets).toHaveLength(2);
    await reply(0, definition('one'));
    await reply(1, definition('two'));
    expect((await Promise.all(requests)).map(view => view.$def?.id)).toEqual(['one', 'two']);
  },
);

it('does not publish an anonymous discovery after an intervening identity change', async () => {
  const { peer, query, reply } = connect();
  const first = query();
  peer.setAuthContext({ userId: 'user', roles: [], permissions: [] });
  peer.clearAuthContext();
  await reply(0, definition('anonymous'));
  await expect(first).rejects.toThrow(/invalidated/);
  expect(peer.services.size).toBe(0);
});

it('rejects all pending waiters on transport loss and starts independently on the next peer', async () => {
  const old = connect();
  const previous = Promise.allSettled([old.query(), old.query()]);
  old.peer.handleTransportLost('closed');
  expect(await previous).toMatchObject([{ status: 'rejected' }, { status: 'rejected' }]);
  const next = connect();
  const current = next.query();
  expect(next.packets).toHaveLength(1);
  await next.reply(0, definition('replacement'));
  expect((await current).$def?.id).toBe('replacement');
});
