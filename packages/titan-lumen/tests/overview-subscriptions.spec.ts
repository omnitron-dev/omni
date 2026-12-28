import { afterEach, expect, it, vi } from 'vitest';
import { Netron, type RemotePeer } from '@omnitron-dev/titan/netron';
import { AuthenticationManager } from '@omnitron-dev/titan/netron/auth';
import { WebSocketTransport } from '@omnitron-dev/titan/netron/transport/websocket';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { WebSocketClient } from '../../netron-browser/src/client/ws-client.js';
import { EventBusService } from '../../titan-events/src/event-bus.service.js';
import { EnhancedEventEmitter } from '../../eventemitter/src/index.js';
import {
  LIVE_REVIEW_OVERVIEW_TASK, LumenService, LiveEditService, liveEditChannels,
  type LiveEditBus, type LiveReviewOverviewNotice, type LiveReviewOverview, type LumenAuthoringDatabase,
} from '../src/index.js';
import { OverviewSubscriptions } from '../src/live/overview-subscriptions.js';
import { admin, hash, openAuthoringDatabase } from './authoring-fixture.js';

const corpusId = 'press';
const workflow = { authorRoles: ['admin'], reviewerRoles: ['reviewer'], publisherRoles: ['staff'] };
const hidden = '---\naccess: internal\n---\n\nInvisible document';
const close: (() => Promise<void>)[] = [];
const wait = () => new Promise(resolve => setTimeout(resolve, 100));

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of close.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const { manager, filename } = await openAuthoringDatabase();
  const writer = await openAuthoringDatabase(filename, false);
  const events = new EventBusService(new EnhancedEventEmitter());
  let connected = true;
  const watchers = new Set<(on: boolean) => void>();
  function connection(on: boolean) {
    connected = on;
    for (const watch of watchers) watch(on);
  }
  const bus: LiveEditBus = {
    publish: (channel, signal) => events.publish(channel, signal),
    subscribeToChannel: (channel, receive) => events.subscribeToChannel(channel, receive),
    watchConnection(watch) { watchers.add(watch); watch(connected); return () => watchers.delete(watch); },
  };
  const options = { corpusId, workflow, bus };
  const live = new LiveEditService(options, manager);
  const other = new LiveEditService(options, writer.manager);
  const logger = createNullLogger();
  const netron = new Netron(logger, { id: crypto.randomUUID() });
  const blocked = new Set<string>();
  netron.configureAuth(new AuthenticationManager(logger, {
    authenticate: () => { throw Error('Login required'); },
    validateToken: userId => ({
      userId, roles: blocked.has(userId) ? ['reviewer'] : ['staff'],
      permissions: ['lumen.documents.write'], token: { type: 'bearer' as const },
    }),
    tokenCache: { enabled: false },
  }));
  netron.registerTransport('ws', () => new WebSocketTransport());
  netron.registerTransportServer('ws', { name: 'ws', options: { host: '127.0.0.1', port: 0 } });
  await netron.start();
  const service = new LumenService({ accessFilter: { grants: { staff: [] } } }, undefined, live, netron);
  close.push(async () => { service.onDestroy(); await netron.stop(); });
  await netron.peer.exposeService(service);
  const { port } = netron.transportServers.get('ws') as { port: number };
  async function connect(user: string) {
    const socket = new WebSocketClient({ url: 'ws://127.0.0.1:' + port, enableServiceDiscovery: true, reconnect: false });
    close.push(async () => { await socket.disconnect(); });
    const notices: LiveReviewOverviewNotice[] = [];
    socket.on('task', (name, notice) => { if (name === LIVE_REVIEW_OVERVIEW_TASK) notices.push(notice); });
    await socket.connect();
    expect(await socket.runTask('authenticate', { token: user })).toMatchObject({ success: true });
    const invoke = (method: string, input: object) => socket.invoke('Lumen', method, [input]);
    return {
      socket, notices,
      subscribe: (subscriptionId: string) => invoke('subscribeLiveReviewOverview', { subscriptionId }),
      unsubscribe: (subscriptionId: string) => invoke('unsubscribeLiveReviewOverview', { subscriptionId }),
      read: (subscriptionId?: string) => invoke('getLiveReviewOverview', subscriptionId ? { subscriptionId } : {}),
    };
  }
  async function save(docId: string, patch: string) {
    const row = await other.getDocument(docId);
    expect(await other.applyEdit({ docId, baseHash: row?.hash ?? hash(''), baseRevision: row?.revision ?? 0,
      patch, mode: 'replace' }, admin)).toMatchObject({ success: true });
  }
  return { live, other, events, blocked, connection, connect, save, manager };
}

it('stops a cancelled snapshot at the outstanding query and permits a new view with the same ID', async () => {
  const { connect, save, manager } = await fixture();
  await save('paper.md', 'Review');
  const db = await manager.getConnection<LumenAuthoringDatabase>();
  const paper = await db.selectFrom('lumen_documents').selectAll().executeTakeFirstOrThrow();
  await db.insertInto('lumen_documents').values(Array.from({ length: 128 }, (_, i) =>
    ({ ...paper, path: 'paper-' + i + '.md' }))).execute();

  const reader = await connect('publisher');
  await reader.subscribe('dashboard');
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let selects = 0;
  const measured = db.withPlugin({
    transformQuery({ node }) {
      if (node.kind === 'SelectQueryNode') selects++;
      return node;
    },
    async transformResult({ result }) {
      if (selects === 1) {
        started.resolve();
        await release.promise;
      }
      return result;
    },
  });
  vi.spyOn(manager, 'getConnection').mockResolvedValue(measured);
  let settled = false;
  const first = expect(reader.read('dashboard').finally(() => { settled = true; })).rejects.toThrow();
  try {
    await started.promise;
    await reader.unsubscribe('dashboard');
    await reader.subscribe('dashboard');
    // Keep the active corpus slot until the outstanding SQL actually returns.
    expect(settled).toBe(false);
  } finally { release.resolve(); }
  await first;
  const cancelled = selects;
  expect(await reader.read('dashboard')).toMatchObject({ documents: 129, rounds: 0 });
  expect({ cancelled, fresh: selects - cancelled }).toEqual({ cancelled: 1, fresh: 9 });
  expect(reader.notices).toEqual([]);
});

it('delivers only visible changes across instances, coalescing duplicates on each authenticated view', async () => {
  const { other, events, connect, save, live } = await fixture();
  const docId = 'background.md';
  await save(docId, 'First');
  const a = await connect('reader'), b = await connect('reader');
  expect(await a.subscribe('one')).toEqual({ subscriptionId: 'one' });
  await expect(a.subscribe('one')).rejects.toThrow();
  await expect(a.subscribe('!')).rejects.toThrow();
  await a.subscribe('two');
  await expect(b.read('one')).rejects.toThrow();
  await b.subscribe('one');
  expect(await b.unsubscribe('one')).toEqual({ success: true });
  expect(await a.read('one')).toMatchObject({ documents: 1, rounds: 0 });
  await a.read('two');
  const scans = vi.spyOn(live, 'findReviewPaths');
  await save('private.md', hidden);
  await wait();
  expect(a.notices).toEqual([]);
  expect(scans).toHaveBeenCalledOnce();
  const step = { docId, action: 'submit' as const, baseHash: hash('First'), baseRevision: 1, version: 0, operationId: 'fresh' };
  expect(await other.writeLiveWorkflow(step, admin)).toMatchObject({ success: true });
  await vi.waitFor(() => expect(a.notices).toHaveLength(2));
  expect(a.notices).toEqual(expect.arrayContaining(['one', 'two'].map(subscriptionId => ({ subscriptionId, type: 'overview' }))));
  expect(b.notices).toEqual([]);
  for (let i = 0; i < 5; i++) await events.publish(liveEditChannels(corpusId).edits, {
    origin: crypto.randomUUID(), type: 'workflow', document: hash(docId),
  });
  await wait();
  expect(a.notices).toHaveLength(2);
  await a.unsubscribe('two');
  await other.writeLiveWorkflow({ ...step, action: 'withdraw', version: 1, operationId: 'withdraw' }, admin);
  await vi.waitFor(() => expect(a.notices).toHaveLength(3));
  expect(await a.read('one')).toMatchObject({ withdrawn: 1 });
  await save(docId, hidden);
  await vi.waitFor(() => expect(a.notices).toHaveLength(4));
  expect(await a.read('one')).toMatchObject({ documents: 0, rounds: 0 });
  await save(docId, hidden + ' again');
  await other.revokeLiveEdits({ userId: 'reader', docId: 'private.md' });
  await wait();
  expect(a.notices).toHaveLength(4);
  await save(docId, 'Public again');
  await vi.waitFor(() => expect(a.notices).toHaveLength(5));
  expect(await a.read('one')).toMatchObject({ documents: 1 });
  await other.revokeLiveEdits({ userId: 'reader', docId });
  await vi.waitFor(() => expect(a.notices.at(-1)).toEqual({ subscriptionId: 'one', type: 'denied' }));
  await expect(a.read('one')).rejects.toThrow();
  expect(a.notices.slice(2, 5)).toEqual(Array(3).fill({ subscriptionId: 'one', type: 'overview' }));
});

it.each(['role', 'document'])('rejects a cold stream and revalidates %s access in flight after reconnect', async kind => {
  const { connection, connect, blocked, save, live, other } = await fixture();
  const reader = await connect('editor');
  connection(false);
  await expect(reader.subscribe('offline')).rejects.toThrow();
  connection(true);
  blocked.add('editor');
  await expect(reader.subscribe('wrong-role')).rejects.toThrow();
  blocked.delete('editor');
  await reader.subscribe('first');
  connection(false);
  await vi.waitFor(() => expect(reader.notices).toEqual([{ subscriptionId: 'first', type: 'closed' }]));
  await reader.socket.disconnect();
  connection(true);
  const current = await connect('editor');
  await current.subscribe('fresh');
  expect(await current.read('fresh')).toMatchObject({ documents: 0 });
  const reading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const stamp = live.reviewOverviewStamp.bind(live);
  vi.spyOn(live, 'reviewOverviewStamp').mockImplementationOnce(async (...args) => {
    const result = await stamp(...args);
    reading.resolve();
    await release.promise;
    return result;
  });
  await save('article.md', 'Visible');
  await reading.promise;
  if (kind === 'role') blocked.add('editor');
  else await other.revokeLiveEdits({ userId: 'editor', docId: 'article.md' });
  release.resolve();
  await vi.waitFor(() => expect(current.notices).toEqual([{ subscriptionId: 'fresh', type: 'denied' }]));
});

it('rechecks visibility on ordinary autosaves without asking every dashboard to rescan its corpus', async () => {
  const { connect, live, save } = await fixture();
  const article = 'article.md';
  await save(article, 'Visible');
  const reader = await connect('editor');
  await reader.subscribe('first');
  expect(await reader.read('first')).toMatchObject({ documents: 1, rounds: 0 });
  const projection = vi.spyOn(live, 'reviewOverviewStamp');
  await save(article, 'Visible after editing');
  await vi.waitFor(() => expect(projection).toHaveBeenCalled());
  await wait();
  expect(reader.notices).toEqual([]);
  await save(article, hidden);
  await vi.waitFor(() => expect(reader.notices).toEqual([{ subscriptionId: 'first', type: 'overview' }]));
  expect(await reader.read('first')).toMatchObject({ documents: 0, rounds: 0 });
});

it('keeps a first claim queued during a report and accepts duplicate signals for an included version', async () => {
  const { connect, live, save, events } = await fixture();
  await save('present.md', 'Visible');
  const reader = await connect('editor');
  await reader.subscribe('first');
  const read = live.getLiveReviewOverview.bind(live);
  const spy = vi.spyOn(live, 'getLiveReviewOverview').mockImplementation(async (...args) => {
    const snapshot = await read(...args);
    await events.publish(liveEditChannels(corpusId).edits, {
      type: 'changed', origin: crypto.randomUUID(), document: hash('present.md'),
    });
    if (snapshot.documents === 1) await save('new.md', 'Newly visible');
    await wait();
    expect(reader.notices).toHaveLength(snapshot.documents - 1);
    return snapshot;
  });
  expect(await reader.read('first')).toMatchObject({ documents: 1 });
  await vi.waitFor(() => expect(reader.notices).toEqual([{ subscriptionId: 'first', type: 'overview' }]));
  expect(await reader.read('first')).toMatchObject({ documents: 2 });
  await wait();
  expect(spy).toHaveBeenCalledTimes(2);
  expect(reader.notices).toHaveLength(1);
});

it('does not return the previous snapshot when the source becomes hidden during the first read', async () => {
  const { connect, live, save } = await fixture();
  await save('article.md', 'Visible');
  const reader = await connect('editor');
  await reader.subscribe('first');
  const read = live.getLiveReviewOverview.bind(live);
  const spy = vi.spyOn(live, 'getLiveReviewOverview').mockImplementationOnce(async (...args) => {
    const snapshot = await read(...args);
    expect(snapshot.documents).toBe(1);
    await save('article.md', hidden);
    return snapshot;
  });
  expect(await reader.read('first')).toMatchObject({ documents: 0 });
  expect(spy).toHaveBeenCalledTimes(2);
  await wait();
  expect(reader.notices).toEqual([]);
});

it('wakes once just after each view’s nearest deadline, and cancels stale timers', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100);
  const authority = { userId: 'staff', roles: ['staff'], permissions: ['lumen.documents.write'] };
  const send = vi.fn(async () => {});
  const peer = { id: 'peer', runTask: send, getAuthContext: () => authority } as unknown as RemotePeer;
  const netron = { peers: new Map([[peer.id, peer]]), authenticationManager: {
    revalidateContext: async () => authority,
  } } as unknown as Netron;
  const channel = new OverviewSubscriptions(netron, new LiveEditService({ corpusId, workflow }));
  const read = (id: string, at?: number) => channel.observe(peer, 'staff', id, async (_visible, deadline) => {
    if (at !== undefined) deadline(at);
    return {} as LiveReviewOverview;
  });
  for (const id of ['one', 'two', 'cancelled']) await channel.subscribe(peer, 'staff', id);
  await read('one', 300);
  await read('two', 200);
  await read('cancelled', 220);
  await read('one', 400);
  channel.unsubscribe(peer, 'staff', 'cancelled');
  await vi.advanceTimersByTimeAsync(100);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(150);
  expect(send).toHaveBeenCalledExactlyOnceWith(LIVE_REVIEW_OVERVIEW_TASK, { subscriptionId: 'two', type: 'overview' });
  await vi.advanceTimersByTimeAsync(1000);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith(LIVE_REVIEW_OVERVIEW_TASK, { subscriptionId: 'one', type: 'overview' });
  channel.close();
  expect(vi.getTimerCount()).toBe(0);
});
