import { EventEmitter } from 'node:events';
import { redisEndpoint } from './redis-fixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Netron } from '@omnitron-dev/titan/netron';
import { AuthenticationManager } from '@omnitron-dev/titan/netron/auth';
import { WebSocketTransport } from '@omnitron-dev/titan/netron/transport/websocket';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { WebSocketClient } from '../../netron-browser/src/client/ws-client.js';
import { EventBusService } from '../../titan-events/src/event-bus.service.js';
import { EnhancedEventEmitter } from '../../eventemitter/src/index.js';
import {
  createRedisLiveEditBus, liveEditChannels, LIVE_EDIT_TASK, LIVE_INBOX_TASK, LumenService, LiveEditService,
  type LiveEditBus, type LiveEditNotice, type LiveSelection, type LiveSelectionSignal,
} from '../src/index.js';
import { SELECTION_LEASE_MS, SelectionBridge } from '../src/live/selection-bridge.js';
import { SelectionIndex } from '../src/live/selection.js';
import { admin, hash, openAuthoringDatabase } from './authoring-fixture.js';

const docId = 'chapter.md';
const corpusId = 'shared-corpus';
const seed = 'Private 🔬 manuscript';
const position = { revision: 1, hash: hash(seed), anchor: 6, head: 1 };
const channel = 'lumen.presence.' + hash(corpusId);
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function endpoint(bus: LiveEditBus, file?: string, corpus = corpusId) {
  const { manager, filename } = await openAuthoringDatabase(file, !file);
  const options = { corpusId: corpus, bus, shareSelections: true };
  const live = new LiveEditService(options, manager);
  const logger = createNullLogger();
  const netron = new Netron(logger, { id: crypto.randomUUID() });
  const blocked = new Set<string>();
  netron.configureAuth(new AuthenticationManager(logger, {
    authenticate: () => { throw Error('Login required'); },
    validateToken: userId => {
      if (blocked.has(userId)) throw Error('Session ended');
      return { userId, roles: ['staff'], permissions: ['lumen.documents.write'], token: { type: 'bearer' as const } };
    },
    tokenCache: { enabled: false },
  }));
  netron.registerTransport('ws', () => new WebSocketTransport());
  netron.registerTransportServer('ws', { name: 'ws', options: { host: '127.0.0.1', port: 0 } });
  await netron.start();
  const service = new LumenService({ liveEdit: options }, undefined, live, netron);
  cleanup.push(async () => { service.onDestroy(); await netron.stop(); });
  await netron.peer.exposeService(service);
  const { port } = netron.transportServers.get('ws') as { port: number };
  const connect = async (user: string, path = docId) => {
    const socket = new WebSocketClient({ url: 'ws://127.0.0.1:' + port, enableServiceDiscovery: true, reconnect: false });
    cleanup.push(async () => { await socket.disconnect(); });
    const notices: LiveEditNotice[] = [];
    socket.on('task', (name, event) => { if (name === LIVE_EDIT_TASK) notices.push(event); });
    await socket.connect();
    expect(await socket.runTask('authenticate', { token: user })).toMatchObject({ success: true });
    const subscriptionId = crypto.randomUUID();
    const invoke = (method: string, data = {}) => socket.invoke('Lumen', method, [{ subscriptionId, ...data }]);
    await invoke('subscribeLiveEdits', { docId: path });
    return {
      notices, socket, subscriptionId,
      move: (selection: LiveSelection | null) => invoke('updateLiveSelection', { selection }),
      peers: () => notices.findLast(message => message.type === 'presence')?.peers,
      leave: () => invoke('unsubscribeLiveEdits'),
    };
  };
  const create = (path = docId) => live.applyEdit({ docId: path, baseHash: hash(''), baseRevision: 0, patch: seed }, admin);
  return { filename, connect, live, blocked, create, service };
}

describe('Cross-instance Lumen selections on Titan Events', () => {
  it('replays idle positions on admission, merges each origin once and removes only departing editors', async () => {
    const bus = new EventBusService(new EnhancedEventEmitter());
    const a = await endpoint(bus);
    const b = await endpoint(bus, a.filename);
    await a.create();
    const publish = vi.spyOn(bus, 'publish');
    const alice = await a.connect('alice');
    await alice.move(position);
    await vi.waitFor(() => expect(publish).toHaveBeenCalledWith(channel, expect.objectContaining({ type: 'snapshot' })));
    const bob = await b.connect('bob');
    await vi.waitFor(() => expect(bob.peers()).toMatchObject([position]));
    const alicePeer = bob.peers()![0]!;
    expect(alicePeer).toEqual({ ...position, id: expect.any(String) });
    const self = await b.connect('alice');
    const caret = { ...position, anchor: 10, head: 10 };
    await bob.move(caret);
    await vi.waitFor(() => expect(alice.peers()).toMatchObject([caret]));
    await vi.waitFor(() => expect(self.peers()).toMatchObject([caret]));
    const carol = await b.connect('carol');
    await vi.waitFor(() => expect(carol.peers()).toHaveLength(2));
    expect(carol.peers()).toEqual(expect.arrayContaining([alicePeer, alice.peers()![0]]));
    await bob.leave();
    await vi.waitFor(() => expect(alice.peers()).toEqual([]));
    await vi.waitFor(() => expect(carol.peers()).toEqual([alicePeer]));
    await alice.socket.disconnect();
    await vi.waitFor(() => expect(carol.peers()).toEqual([]));
    const sent = JSON.stringify(publish.mock.calls);
    for (const secret of [docId, seed, corpusId, 'alice', 'bob', 'carol', alice.subscriptionId, bob.subscriptionId])
      expect(sent).not.toContain(secret);
    expect(await b.live.getHistory(docId, admin)).toHaveLength(2);
  });

  it('isolates equal document versions, rechecks the recipient and withdraws on revocation or shutdown', async () => {
    const bus = new EventBusService(new EnhancedEventEmitter());
    const a = await endpoint(bus);
    const b = await endpoint(bus, a.filename);
    const c = await endpoint(bus, a.filename, 'different-corpus');
    await a.create();
    await a.create('another.md');
    await c.create();
    const alice = await a.connect('alice'), bob = await b.connect('bob');
    const reader = await b.connect('reader'), other = await b.connect('reader', 'another.md');
    const foreign = await c.connect('reader');
    b.blocked.add('bob');
    await alice.move(position);
    await vi.waitFor(() => expect(reader.peers()).toMatchObject([position]));
    await vi.waitFor(() => expect(bob.notices).toEqual([{ subscriptionId: bob.subscriptionId, type: 'denied' }]));
    await b.live.revokeLiveEdits({ userId: 'alice', docId });
    await vi.waitFor(() => expect(reader.peers()).toEqual([]));
    await expect(alice.move(position)).rejects.toThrow();
    const next = await a.connect('new-user');
    await next.move(position);
    await vi.waitFor(() => expect(reader.peers()).toMatchObject([position]));
    a.service.onDestroy();
    await vi.waitFor(() => expect(reader.peers()).toEqual([]));
    expect(other.notices).toEqual([]);
    expect(foreign.notices).toEqual([]);
  });

  const verifyRoundTrip = async (first: LiveEditBus, second: LiveEditBus) => {
    const a = await endpoint(first);
    const b = await endpoint(second, a.filename);
    await a.create();
    const alice = await a.connect('alice'), bob = await b.connect('bob');
    await Promise.all([alice.move(position), bob.move(position)]);
    await vi.waitFor(() => expect(alice.peers()).toMatchObject([position]));
    await vi.waitFor(() => expect(bob.peers()).toMatchObject([position]));
    const ack = await a.live.applyEdit({ docId, baseHash: position.hash, baseRevision: 1, patch: '!' }, admin);
    await vi.waitFor(() => expect(alice.peers()).toEqual([]));
    await vi.waitFor(() => expect(bob.peers()).toEqual([]));
    await expect(bob.move(position)).resolves.toEqual({ success: false, conflict: true });
    const latest = { ...position, revision: ack.revision, hash: ack.hash! };
    await bob.move(latest);
    await vi.waitFor(() => expect(alice.peers()).toMatchObject([latest]));
    await a.live.revokeLiveEdits({ userId: 'bob', docId });
    await vi.waitFor(() => expect(bob.notices.at(-1)).toMatchObject({ type: 'denied' }));
    await vi.waitFor(() => expect(alice.peers()).toEqual([]));
  };

  it('clears both namespaces at commit and accepts only the newly authorized revision', async () => {
    const bus = new EventBusService(new EnhancedEventEmitter());
    await verifyRoundTrip(bus, bus);
  });

  it.runIf(process.env.LUMEN_REDIS_SOCKET)('shares positions through a private Redis socket', async () => {
    await verifyRoundTrip(await redisEndpoint(corpusId, cleanup), await redisEndpoint(corpusId, cleanup));
  });
});

describe('Transient selection snapshots', () => {
  const document = hash(docId), corpus = hash(corpusId);
  const index = new SelectionIndex({ ...position, docId, content: seed, access: 'internal' });
  const entry = { author: hash('alice'), selection: { ...position, id: crypto.randomUUID() } };
  const callbacks = () => ({ refresh: vi.fn(), changed: vi.fn() });

  it('requires a trusted bus when opted in', () => {
    expect(() => new LiveEditService({ corpusId, shareSelections: true })).toThrow(/Titan Events/);
  });

  it('drops malformed, foreign, stale, duplicate and reordered packets without resurrecting a cleared cursor', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bus = new EventBusService(new EnhancedEventEmitter());
    const handlers = callbacks();
    const bridge = new SelectionBridge(bus, liveEditChannels(corpusId), handlers, vi.fn());
    bridge.join(document, index);
    const first: LiveSelectionSignal = {
      origin: crypto.randomUUID(), sequence: 1, type: 'snapshot', corpus, document, issuedAt: Date.now(), entries: [entry],
    };
    const send = (signal: LiveSelectionSignal) => bus.publish(channel, signal);
    for (const invalid of [
      { corpus: hash('another') }, { document: hash('elsewhere') }, { issuedAt: Date.now() - SELECTION_LEASE_MS },
      { issuedAt: Date.now() + SELECTION_LEASE_MS }, { sequence: -1 }, { entries: [null] },
      { entries: [{ ...entry, selection: { ...entry.selection, head: 9 } }] }, { entries: [entry, entry] },
    ]) await send({ ...first, ...invalid } as LiveSelectionSignal);
    expect(bridge.remote(document)).toEqual([]);
    await send(first);
    await send(first);
    expect(bridge.remote(document)).toEqual([entry]);
    expect(handlers.changed).toHaveBeenCalledOnce();
    await send({ ...first, sequence: 3, entries: [] });
    await send({ ...first, sequence: 2 });
    expect(bridge.remote(document)).toEqual([]);
    await send({ ...first, sequence: 4 });
    bridge.revoke(entry.author, document);
    await send({ ...first, sequence: 5 });
    expect(bridge.remote(document)).toEqual([]);
    bridge.dispose();
  });

  it('keeps an empty snapshot ahead of an older entry when an owner clock steps back', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bus = new EventBusService(new EnhancedEventEmitter());
    const bridge = new SelectionBridge(bus, liveEditChannels(corpusId), callbacks(), vi.fn());
    bridge.join(document, index);
    const original: LiveSelectionSignal = {
      origin: crypto.randomUUID(), sequence: 1, type: 'snapshot', corpus, document,
      issuedAt: Date.now() + 1000, entries: [entry],
    };
    await bus.publish(channel, original);
    expect(bridge.remote(document)).toEqual([entry]);
    await bus.publish(channel, { ...original, issuedAt: Date.now(), sequence: 2, entries: [] });
    await vi.advanceTimersByTimeAsync(SELECTION_LEASE_MS);
    await bus.publish(channel, original);
    expect(bridge.remote(document)).toEqual([]);
    bridge.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('revalidates after a stalled publication and ignores its late completion', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bus = new EventBusService(new EnhancedEventEmitter());
    const handlers = callbacks(), failure = vi.fn();
    const bridge = new SelectionBridge(bus, liveEditChannels(corpusId), handlers, failure);
    bridge.join(document, index);
    const delayed = Promise.withResolvers<void>();
    const publish = vi.spyOn(bus, 'publish').mockImplementationOnce(() => delayed.promise);
    const moved = { ...entry, selection: { ...entry.selection, head: 0 } };
    handlers.refresh.mockImplementation(() => bridge.publish(document, [moved]));
    bridge.publish(document, [entry]);
    bridge.publish(document, [moved]);
    expect(publish).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(SELECTION_LEASE_MS / 3);
    expect(failure).toHaveBeenCalledOnce();
    expect(handlers.refresh).toHaveBeenCalledOnce();
    expect(publish.mock.calls[1]![1]).toMatchObject({ entries: [moved] });
    delayed.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(publish).toHaveBeenCalledTimes(2);
    bridge.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('renews an idle selection without client input and expires a lost owner even after replay', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const bus = new EventBusService(new EnhancedEventEmitter());
    const publish = vi.spyOn(bus, 'publish');
    const handlers = callbacks(), owner = callbacks();
    const origin = new SelectionBridge(bus, liveEditChannels(corpusId), owner, vi.fn());
    const remote = new SelectionBridge(bus, liveEditChannels(corpusId), handlers, vi.fn());
    remote.join(document, index);
    origin.join(document, index);
    owner.refresh.mockImplementation(() => origin.publish(document, [entry]));
    origin.publish(document, [entry]);
    await vi.advanceTimersByTimeAsync(SELECTION_LEASE_MS * 2);
    expect(remote.remote(document)).toEqual([entry]);
    expect(handlers.changed).toHaveBeenCalledOnce();
    owner.refresh.mockReset();
    const latest = publish.mock.calls.at(-1)![1];
    await vi.advanceTimersByTimeAsync(SELECTION_LEASE_MS - 1);
    await bus.publish(channel, latest);
    expect(remote.remote(document)).toEqual([entry]);
    await vi.advanceTimersByTimeAsync(1);
    expect(remote.remote(document)).toEqual([]);
    expect(handlers.changed).toHaveBeenCalledTimes(2);
    remote.dispose();
    origin.dispose();
  });
});

// Each host owns a real Titan Events bus and Netron. Only this Pub/Sub
// boundary is in memory. No JS object or local event reaches the other host.
class Subscriber extends EventEmitter {
  status = 'ready';
  channels = new Set<string>();
  disconnect() { this.status = 'end'; this.channels.clear(); }
}

function redisFixture() {
  const clients: Subscriber[] = [];
  const redis = {
    createSubscriber: vi.fn((_namespace?: string) => {
      const client = new Subscriber();
      clients.push(client);
      return client;
    }),
    subscribeClient: vi.fn(async (client: Subscriber, channels: string[]) => {
      client.channels = new Set(channels);
    }),
    unsubscribeClient: vi.fn(async (client: Subscriber, channels: string[]) => {
      for (const name of channels) client.channels.delete(name);
    }),
    publish: vi.fn(async (name: string, message: unknown, _namespace?: string) => {
      const targets = clients.filter(client => client.status === 'ready' && client.channels.has(name));
      for (const target of targets) target.emit('message', name, JSON.stringify(message));
      return targets.length;
    }),
  };
  const attach = async () => {
    const events = new EventBusService(new EnhancedEventEmitter());
    const bus = await createRedisLiveEditBus({ corpusId, redis, events, namespace: 'editor-redis' });
    cleanup.push(() => bus.close());
    return bus;
  };
  return { redis, clients, attach };
}

describe('Redis transport between independent Titan Events buses', () => {
  it('pushes a private corpus inbox across instances after the editor closes, including read and access changes', async () => {
    const { attach } = redisFixture();
    const a = await endpoint(await attach()), b = await endpoint(await attach(), a.filename);
    const other = 'other.md';
    await a.create();
    await a.create(other);
    const watch = async (instance: typeof a, user: string) => {
      const client = await instance.connect(user);
      await client.leave();
      const key = { subscriptionId: crypto.randomUUID() };
      const tasks: unknown[] = [];
      client.socket.on('task', (name, event) => { if (name === LIVE_INBOX_TASK) tasks.push(event); });
      const rpc = (method: string, input: unknown) => client.socket.invoke('Lumen', method, [input]);
      expect(await rpc('subscribeLiveInbox', key)).toEqual(key);
      return { tasks, rpc, key, wake: { ...key, type: 'notifications' } };
    };
    const alice = await watch(a, 'alice'), alice2 = await watch(b, 'alice'), observer = await watch(a, 'observer');
    const owner = { userId: 'alice', roles: ['staff'] };
    const message = { docId: other, action: 'create' as const, operationId: 'root', baseHash: hash(seed), baseRevision: 1,
      from: 0, to: 7, quote: 'Private', body: 'First comment' };
    await b.live.writeLiveDiscussion(message, owner);
    await b.live.writeLiveDiscussion({ docId: other, action: 'reply', operationId: 'answer', id: 1,
      version: 1, body: 'An answer' }, admin);
    await vi.waitFor(() => {
      expect(alice.tasks).toEqual([alice.wake]);
      expect(alice2.tasks).toEqual([alice2.wake]);
    });
    const snapshot = await alice.rpc('listLiveInbox', {}) as { boundary: string };
    expect(snapshot).toMatchObject({ items: [{ docId: other, body: 'An answer', kind: 'reply' }] });
    expect(await alice.rpc('markLiveInboxReadThrough', { boundary: snapshot.boundary })).toEqual({ updated: 1 });
    await vi.waitFor(() => expect(alice2.tasks).toEqual([alice2.wake, alice2.wake]));
    expect(await alice2.rpc('listLiveInbox', { unreadOnly: true })).toEqual({ items: [] });
    expect(await alice2.rpc('unsubscribeLiveInbox', alice2.key)).toEqual({ success: true });
    await b.live.applyEdit({ docId: other, patch: '---\naccess: confidential\n---\n' + seed,
      mode: 'replace', baseRevision: 1, baseHash: hash(seed) }, admin);
    await vi.waitFor(() => expect(alice.tasks).toEqual([alice.wake, alice.wake, alice.wake]));
    expect(await alice.rpc('listLiveInbox', {})).toEqual({ items: [] });
    await b.live.revokeLiveEdits({ userId: 'alice', docId: other });
    await vi.waitFor(() => expect(alice.tasks.at(-1)).toEqual({ ...alice.key, type: 'denied' }));
    expect(alice2.tasks).toHaveLength(2);
    expect(observer.tasks).toEqual([]);
  });

  it('coalesces a multi-document inbox read, ignores replays and resumes after a subscriber gap', async () => {
    const { redis, clients, attach } = redisFixture();
    const a = await endpoint(await attach());
    const replica = await attach();
    const b = await endpoint(replica, a.filename);
    const owner = { userId: 'alice', roles: ['staff'] };
    const answer = (path: string, version: number) => a.live.writeLiveDiscussion({
      docId: path, action: 'reply', operationId: 'answer' + version, id: 1, version, body: 'Private',
    }, admin);
    for (const path of [docId, 'extra.md']) {
      await a.create(path);
      await a.live.writeLiveDiscussion({ docId: path, action: 'create', operationId: 'root',
        baseHash: hash(seed), baseRevision: 1, from: 0, to: 7, quote: 'Private', body: 'First' }, owner);
      await answer(path, 1);
      await answer(path, 2);
    }
    const tab = await b.connect('alice');
    await tab.leave();
    const events: unknown[] = [];
    tab.socket.on('task', (name, message) => { if (name === LIVE_INBOX_TASK) events.push(message); });
    const rpc = (method: string, input: unknown) => tab.socket.invoke('Lumen', method, [input]);
    const subscriptionId = crypto.randomUUID();
    await rpc('subscribeLiveInbox', { subscriptionId });
    const snapshot = await rpc('listLiveInbox', { unreadOnly: true }) as { boundary: string; items: unknown[] };
    expect(snapshot.items).toHaveLength(4);
    const furtherChecks = vi.spyOn(b.live, 'canReceiveInboxRead');
    const read = () => a.live.markLiveInboxReadThrough({ boundary: snapshot.boundary }, owner);
    expect(await read()).toEqual({ updated: 4 });
    expect(await read()).toEqual({ updated: 0 });
    const wake = { subscriptionId, type: 'notifications' };
    await vi.waitFor(() => expect(events).toEqual([wake]));
    expect(await rpc('listLiveInbox', { unreadOnly: true })).toEqual({ items: [] });
    const frames = redis.publish.mock.calls.filter(([, message]) => (message as { type: string }).type === 'inbox-read');
    expect(frames).toHaveLength(1);
    const [channel, encoded] = frames[0]!;
    const frame = encoded as { items: unknown[] };
    expect(frame.items).toHaveLength(4);
    expect(JSON.stringify(frame)).not.toMatch(/extra.md|chapter.md|Private|alice/);
    const upstream = clients[1]!;
    for (const item of [frame, { ...frame, userId: 'alice' }, { ...frame, items: [frame.items[0], frame.items[0]] },
      { ...frame, items: [{ document: docId }] }]) upstream.emit('message', channel, JSON.stringify(item));
    await new Promise(resolve => setImmediate(resolve));
    expect(furtherChecks).not.toHaveBeenCalled();
    upstream.status = 'reconnecting';
    upstream.emit('close');
    await vi.waitFor(() => expect(events).toEqual([wake, { subscriptionId, type: 'closed' }]));
    await answer(docId, 3);
    upstream.status = 'ready';
    upstream.emit('ready');
    await vi.waitFor(() => expect(replica.available).toBe(true));
    const next = { subscriptionId: crypto.randomUUID() };
    await rpc('subscribeLiveInbox', next);
    expect(await rpc('listLiveInbox', { unreadOnly: true })).toMatchObject({ items: [{ version: 4 }] });
    await a.live.markLiveNotificationRead({ docId, id: 3 }, owner);
    await vi.waitFor(() => expect(events.at(-1)).toEqual({ ...next, type: 'notifications' }));
    expect(await rpc('listLiveInbox', { unreadOnly: true })).toEqual({ items: [] });
    expect(furtherChecks).not.toHaveBeenCalled();
    expect(events).toHaveLength(3);
  });

  it('wakes only authorized recipient tabs across instances and refuses late private invalidations after revocation', async () => {
    const { redis, attach } = redisFixture();
    const a = await endpoint(await attach()), b = await endpoint(await attach(), a.filename);
    await a.create();
    const owner = await a.connect('alice'), otherTab = await b.connect('alice');
    const observer = await a.connect('observer'), bob = await b.connect('bob');
    const notices = (peer: typeof owner) => peer.notices.filter(n => n.type === 'notifications');
    const task = (peer: typeof owner) => ({ subscriptionId: peer.subscriptionId, type: 'notifications' });
    await owner.socket.invoke('Lumen', 'writeLiveDiscussion', [{
      docId, action: 'create', operationId: 'open', baseHash: position.hash, baseRevision: 1,
      from: 0, to: 7, quote: 'Private', body: 'Please review',
    }]);
    const reply = { docId, action: 'reply', operationId: 'answer', id: 1, version: 1, body: 'An answer' };
    const post = () => bob.socket.invoke('Lumen', 'writeLiveDiscussion', [reply]);
    const saved = await post();
    expect(saved).toEqual({ success: true, id: 1, version: 2 });
    await vi.waitFor(() => {
      expect(notices(owner)).toEqual([task(owner)]);
      expect(notices(otherTab)).toEqual([task(otherTab)]);
    });
    expect(await post()).toEqual(saved);
    expect(await owner.socket.invoke('Lumen', 'listLiveNotifications', [{ docId }])).toMatchObject({
      notifications: [{ id: 1, author: 'bob', body: reply.body, kind: 'reply', read: false }],
    });
    b.blocked.add('alice');
    expect(await owner.socket.invoke('Lumen', 'markLiveNotificationRead', [{ docId, id: 1 }])).toEqual({ success: true });
    await vi.waitFor(() => {
      expect(notices(owner)).toEqual([task(owner), task(owner)]);
      expect(otherTab.notices.at(-1)).toEqual({ subscriptionId: otherTab.subscriptionId, type: 'denied' });
    });
    expect(notices(otherTab)).toEqual([task(otherTab)]);
    expect(notices(observer)).toEqual([]);
    expect(notices(bob)).toEqual([]);
    const publications = redis.publish.mock.calls.filter(([, message]) =>
      (message as { type: string }).type === 'notifications');
    const wake = { type: 'notifications', origin: expect.any(String), document: hash(docId), author: hash('alice') };
    const publication = [liveEditChannels(corpusId).edits, wake, 'editor-redis'];
    expect(publications).toEqual([publication]);
    expect(redis.publish.mock.calls.filter(([, message]) => (message as { type: string }).type === 'inbox-read')).toEqual([
      [liveEditChannels(corpusId).edits, {
        type: 'inbox-read', origin: expect.any(String), author: hash('alice'),
        items: [{ document: hash(docId), discussion: true, receipt: hash(JSON.stringify([docId, 1, 2])) }],
      }, 'editor-redis'],
    ]);
  });

  it('forwards only an opaque discussion notice while preserving the remote author selection', async () => {
    const { redis, attach } = redisFixture();
    const a = await endpoint(await attach()), b = await endpoint(await attach(), a.filename);
    await a.create();
    const alice = await a.connect('alice'), bob = await b.connect('bob');
    await alice.move(position);
    await vi.waitFor(() => expect(bob.peers()).toMatchObject([position]));
    const author = bob.peers()![0]!;
    const request = {
      docId, action: 'create' as const, operationId: 'comment-redis-1',
      baseHash: position.hash, baseRevision: 1, from: 0, to: 7, quote: 'Private', body: 'Discuss the method',
    };
    const post = () => alice.socket.invoke('Lumen', 'writeLiveDiscussion', [request]);
    const saved = await post();
    expect(saved).toMatchObject({ success: true, version: 1 });
    await vi.waitFor(() => expect(bob.notices.filter(n => n.type === 'discussions')).toEqual([
      { type: 'discussions', subscriptionId: bob.subscriptionId },
    ]));
    expect(await post()).toEqual(saved);
    const publications = redis.publish.mock.calls.filter(([, message]) =>
      (message as { type: string }).type === 'discussions');
    expect(publications).toEqual([
      [liveEditChannels(corpusId).edits, { type: 'discussions', origin: expect.any(String), document: hash(docId) }, 'editor-redis'],
    ]);
    expect(bob.peers()).toEqual([author]);
    expect(await bob.socket.invoke('Lumen', 'listLiveDiscussions', [{ docId }])).toMatchObject({
      headRevision: 1, threads: [{ author: 'alice', body: request.body, quote: 'Private' }],
    });
  });

  it('closes views during a gap and waits for confirmed subscription before a new authenticated session', async () => {
    const { redis, clients, attach } = redisFixture();
    const first = await attach(), second = await attach();
    const a = await endpoint(first), b = await endpoint(second, a.filename);
    const client = clients[1]!;
    expect(redis.createSubscriber).toHaveBeenCalledWith('editor-redis');
    expect([...client.channels]).toEqual(['lumen.live-edit.' + hash(corpusId), channel]);
    await a.create();
    const alice = await a.connect('alice'), bob = await b.connect('bob');
    await alice.move(position);
    await vi.waitFor(() => expect(bob.peers()).toMatchObject([position]));
    expect(redis.publish).toHaveBeenCalledWith(channel, expect.objectContaining({ type: 'snapshot' }), 'editor-redis');
    client.status = 'close';
    client.emit('close');
    expect(second.available).toBe(false);
    await vi.waitFor(() => expect(bob.notices.at(-1)).toEqual({ type: 'closed', subscriptionId: bob.subscriptionId }));
    await expect(b.connect('during-gap')).rejects.toThrow();
    const edit = await a.live.applyEdit({ docId, patch: '!', baseHash: position.hash, baseRevision: 1 }, admin);
    const resume = Promise.withResolvers<void>();
    redis.subscribeClient.mockImplementationOnce(() => resume.promise);
    client.status = 'ready';
    client.emit('ready');
    expect(second.available).toBe(false);
    resume.resolve();
    await vi.waitFor(() => expect(second.available).toBe(true));
    const resumed = await b.connect('bob');
    const latest = { ...position, revision: edit.revision, hash: edit.hash! };
    expect(await resumed.socket.invoke('Lumen', 'getEditableDocument', [docId])).toMatchObject({
      revision: latest.revision, hash: latest.hash,
    });
    await alice.move(latest);
    await vi.waitFor(() => expect(resumed.peers()).toMatchObject([latest]));
    await a.live.revokeLiveEdits({ userId: 'bob', docId });
    await vi.waitFor(() => expect(resumed.notices.at(-1)).toMatchObject({ type: 'denied' }));
    await Promise.all([second.close(), second.close()]);
    expect(redis.unsubscribeClient).toHaveBeenCalledOnce();
    expect(client.status).toBe('end');
    expect(client.eventNames()).toEqual([]);
    expect(first.available).toBe(true);
  });

  it('rejects mixed channels and invalid ingress and releases the duplicate on admission failure', async () => {
    const { redis, clients, attach } = redisFixture();
    redis.subscribeClient.mockRejectedValueOnce(Error('Channel unavailable'));
    await expect(attach()).rejects.toThrow('Channel unavailable');
    expect(clients[0]!.status).toBe('end');
    expect(clients[0]!.eventNames()).toEqual([]);
    const bus = await attach();
    const handler = vi.fn();
    const { edits, presence } = liveEditChannels(corpusId);
    const signal = { type: 'changed', origin: crypto.randomUUID(), document: hash(docId) } as const;
    expect(() => bus.subscribeToChannel('other', handler)).toThrow();
    await expect(bus.publish(presence, signal)).rejects.toThrow();
    await expect(bus.publish(liveEditChannels('another').edits, signal)).rejects.toThrow();
    bus.subscribeToChannel(presence, handler);
    bus.subscribeToChannel(edits, handler);
    for (const input of ['not json', 'null', '{}', JSON.stringify(signal), JSON.stringify({ ...signal, type: 'denied' })])
      clients[1]!.emit('message', presence, input);
    expect(handler).not.toHaveBeenCalled();
    await bus.publish(edits, signal);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    await bus.close();
    await expect(bus.publish(edits, signal)).rejects.toThrow();
  });

  it('ignores stale subscription responses after a second gap and always releases its subscriber', async () => {
    const { redis, clients } = redisFixture();
    const events = new EventBusService(new EnhancedEventEmitter());
    const bus = await createRedisLiveEditBus({ redis, events, corpusId }), client = clients[0]!;
    const gap = Promise.withResolvers<void>();
    redis.subscribeClient.mockImplementationOnce(() => gap.promise);
    const transitions: boolean[] = [];
    bus.watchConnection!(ready => transitions.push(ready));
    client.emit('close');
    client.emit('ready');
    client.emit('close');
    client.emit('ready');
    await vi.waitFor(() => expect(bus.available).toBe(true));
    gap.reject(Error('Superseded connection'));
    await new Promise(resolve => setImmediate(resolve));
    expect(transitions).toEqual([true, false, true]);
    expect(bus.available).toBe(true);
    redis.unsubscribeClient.mockRejectedValueOnce(Error('Already disconnected'));
    await expect(bus.close()).rejects.toThrow('Already disconnected');
    expect(client.eventNames()).toEqual([]);
    expect(client.status).toBe('end');
    expect(bus.available).toBe(false);
  });
});
