import { afterEach, describe, expect, it, vi } from 'vitest';
import { Netron } from '@omnitron-dev/titan/netron';
import { AuthenticationManager } from '@omnitron-dev/titan/netron/auth';
import { WebSocketTransport } from '@omnitron-dev/titan/netron/transport/websocket';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { WebSocketClient } from '../../netron-browser/src/client/ws-client.js';
import { ResearchCollaboration } from '../../prism/src/components/research-editor/collaboration.js';
import { createNetronResearchTransport } from '../../prism/src/components/research-editor/live-transport.js';
import { EventBusService } from '../../titan-events/src/event-bus.service.js';
import { EnhancedEventEmitter } from '../../eventemitter/src/index.js';
import { LIVE_EDIT_TASK, LumenService, LiveEditService, type LiveEditNotice, type LiveRangeEdit, type LumenAuthoringDatabase } from '../src/index.js';
import { admin, createAuthoringFixture, hash, openAuthoringDatabase } from './authoring-fixture.js';

const docId = 'article.md';
const seed = 'Private draft';
const cursor = { docId, afterRevision: 1, afterHash: hash(seed) };
const edit: LiveRangeEdit = { docId, mode: 'range', from: 0, to: 0, patch: 'Update ',
  baseRevision: 1, baseHash: hash(seed), operationId: 'remote-1' };
const clients: WebSocketClient[] = [];
let server: Netron | undefined;
let service: LumenService | undefined;

afterEach(async () => {
  for (const socket of clients.splice(0)) await socket.disconnect();
  service?.onDestroy();
  await server?.stop();
  service = undefined;
  server = undefined;
});

async function room() {
  const bus = new EventBusService(new EnhancedEventEmitter());
  const { live, options, filename } = await createAuthoringFixture({ bus });
  await live.applyEdit({ docId, patch: seed, baseRevision: 0, baseHash: hash('') }, admin);
  const revoked = new Set<string>();
  const expires = new Map<string, Date>();
  const logger = createNullLogger();
  const netron = server = new Netron(logger, { id: crypto.randomUUID() });
  netron.configureAuth(new AuthenticationManager(logger, {
    authenticate: () => { throw new Error('Login required'); },
    validateToken: token => {
      if (revoked.has(token)) throw new Error('Session ended');
      return { userId: token, roles: ['staff'], permissions: token === 'reader' ? [] : ['lumen.documents.write'],
        token: { type: 'bearer' as const, expiresAt: expires.get(token) } };
    },
    tokenCache: { enabled: false },
  }));
  netron.registerTransport('ws', () => new WebSocketTransport());
  netron.registerTransportServer('ws', { name: 'ws', options: { host: '127.0.0.1', port: 0 } });
  await netron.start();
  service = new LumenService({ liveEdit: options }, undefined, live, netron);
  await netron.peer.exposeService(service);
  const port = (netron.transportServers.get('ws') as { port: number }).port;
  const newSocket = (reconnect = false) => {
    const socket = new WebSocketClient({ url: 'ws://127.0.0.1:' + port, enableServiceDiscovery: true,
      reconnect, reconnectInterval: 30, maxReconnectAttempts: 3, timeout: 3000 });
    clients.push(socket);
    return socket;
  };
  const connect = async (user = 'editor', reconnect = false) => {
    const socket = newSocket(reconnect);
    const notices: LiveEditNotice[] = [];
    socket.on('task', (name, event) => { if (name === LIVE_EDIT_TASK) notices.push(event); });
    await socket.connect();
    expect(await socket.runTask('authenticate', { token: user })).toMatchObject({ success: true });
    const invoke = (method: string, input: unknown) => socket.invoke('Lumen', method, [input]);
    return {
      socket, notices, invoke,
      subscribe: (subscriptionId: string) => invoke('subscribeLiveEdits', { docId, subscriptionId }),
      unsubscribe: (subscriptionId: string) => invoke('unsubscribeLiveEdits', { subscriptionId }),
    };
  };
  return { netron, port, live, connect, revoked, expires, options, filename, bus, newSocket };
}

describe('Lumen push over native Netron WebSocket', () => {
  it.runIf(process.env.PRISM_CHROMIUM_PATH)('synchronizes visual edits, local undo and a reopened offline draft across two Chrome tabs', async () => {
    const { field, insert, launchResearchBrowser, mount } = await import('../../prism/tests/fixtures/research-editor-browser.js');
    const { port, filename, options, live, revoked, netron } = await room();
    const browser = await launchResearchBrowser(port);
    const errors: string[] = [];
    try {
      const context = await browser.newContext();
      const tab = async (userId: string, revision = 1) => {
        const page = await context.newPage();
        page.on('pageerror', error => errors.push(error.message));
        await mount(page, { docId, userId, port, corpusId: options.corpusId });
        await page.getByRole('status').filter({ hasText: 'Live · Revision ' + revision + ' · Saved' }).waitFor();
        return page;
      };
      const first = await tab('alice');
      const peer = Array.from(netron.peers.values())[0]!;
      const bob = await tab('bob');
      const prefix = '🔬 ';
      await insert(first, 'start', prefix);
      await expect.poll(() => field(bob).textContent(), { timeout: 4000 }).toBe(prefix + seed);
      await insert(bob, 'end', '!');
      await expect.poll(() => field(first).textContent(), { timeout: 4000 }).toBe(prefix + seed + '!');
      await field(first).press('ControlOrMeta+z');
      await expect.poll(() => field(bob).textContent(), { timeout: 4000 }).toBe(seed + '!');
      expect(await field(first).textContent()).toBe(seed + '!');

      // This fixture intentionally disables automatic reconnection. Lose the
      // socket, close the tab, then recover its slot in a new editor instance.
      await peer.close();
      await first.getByRole('status').filter({ hasText: 'Offline' }).waitFor();
      await insert(first, 'end', ' offline');
      await first.getByRole('status').filter({ hasText: 'Draft saved on this device' }).waitFor();
      await first.close();
      await insert(bob, 'start', 'New ');
      await bob.getByRole('status').filter({ hasText: 'Live · Revision 5 · Saved' }).waitFor();
      const alice = await tab('alice', 6);
      const final = 'New ' + seed + '! offline';
      await expect.poll(() => field(bob).textContent(), { timeout: 4000 }).toBe(final);
      expect(await field(alice).textContent()).toBe(final);

      // A separate SQLite connection sees the committed edits, in order, with
      // authors assigned from the admitted sockets.
      const { manager } = await openAuthoringDatabase(filename, false);
      const db = await manager.getConnection<LumenAuthoringDatabase>();
      const revisions = await db.selectFrom('lumen_document_revisions')
        .select(['revision', 'author', 'content']).where('corpus', '=', options.corpusId)
        .where('path', '=', docId).orderBy('revision').execute();
      expect(revisions).toEqual([
        { revision: 0, author: admin.userId, content: '' },
        { revision: 1, author: admin.userId, content: seed },
        { revision: 2, author: 'alice', content: prefix + seed },
        { revision: 3, author: 'bob', content: prefix + seed + '!' },
        { revision: 4, author: 'alice', content: seed + '!' },
        { revision: 5, author: 'bob', content: 'New ' + seed + '!' },
        { revision: 6, author: 'alice', content: final },
      ]);
      revoked.add('bob');
      await live.revokeLiveEdits({ userId: 'bob', docId });
      await expect.poll(() => bob.getByRole('alert').textContent(), { timeout: 4000 }).toBe('Access to this document has ended.');
      expect(await field(bob).count()).toBe(0);
      expect(await field(alice).textContent()).toBe(final);
    } finally { await browser.close(); }
    expect(errors).toEqual([]);
  }, 45000);

  it('updates a second Prism session without polling and clears its unsaved draft on idle revocation', async () => {
    const { live, newSocket, revoked } = await room();
    const tab = (user: string) => {
      const transport = createNetronResearchTransport(newSocket(), {
        authorize: async socket => {
          const auth = await socket.runTask<{ success: boolean }>('authenticate', { token: user });
          if (!auth.success) throw Object.assign(Error('Access ended'), { status: 401 });
        },
      });
      const read = vi.spyOn(transport, 'readLiveEdits');
      const session = new ResearchCollaboration({ docId, transport });
      const close = session.connect();
      return { session, close, read };
    };
    const alice = tab('alice'), bob = tab('bob');
    try {
      for (const { session } of [alice, bob]) {
        await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({
          status: 'ready', connection: 'live', source: seed, revision: 1, syncing: false,
        }));
      }
      expect(bob.read).not.toHaveBeenCalled();
      expect(alice.session.edit(edit, seed)).toBe(true);
      await alice.session.synchronize();
      const updated = edit.patch + seed;
      await vi.waitFor(() => expect(bob.session.getSnapshot()).toMatchObject({
        status: 'ready', source: updated, revision: 2, pending: 0, syncing: false,
      }));
      expect(bob.read).toHaveBeenCalledTimes(1);
      expect(bob.session.edit({ from: 0, to: 0, patch: 'unsaved' }, updated)).toBe(true);
      revoked.add('bob');
      await live.revokeLiveEdits({ userId: 'bob', docId });
      await vi.waitFor(() => expect(bob.session.getSnapshot()).toMatchObject({
        status: 'denied', source: undefined, pending: 0,
      }));
      expect(bob.read).toHaveBeenCalledTimes(1);
      expect(alice.session.getSnapshot()).toMatchObject({ status: 'ready', source: updated, revision: 2 });
      revoked.delete('bob');
      const restored = tab('bob');
      try {
        await vi.waitFor(() => expect(restored.session.getSnapshot()).toMatchObject({
          status: 'ready', connection: 'live', revision: 2, source: updated,
        }));
        expect(bob.session.getSnapshot().status).toBe('denied');
      } finally { restored.close(); }
    } finally { alice.close(); bob.close(); }
  });

  it('shares one login across documents, closing a sibling and reconnecting both sessions on one peer', async () => {
    const { live, newSocket, netron } = await room();
    const other = 'other.md';
    await live.applyEdit({ docId: other, patch: seed, baseRevision: 0, baseHash: hash('') }, admin);
    const socket = newSocket(true);
    const authorize = vi.fn(async () => {
      expect(await socket.runTask('authenticate', { token: 'staff' })).toMatchObject({ success: true });
    });
    const transport = createNetronResearchTransport(socket, { authorize });
    const a = new ResearchCollaboration({ docId, transport });
    const b = new ResearchCollaboration({ docId: other, transport });
    const close = a.connect(), detach = b.connect();
    const ready = async (session: ResearchCollaboration, revision: number) => {
      await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({
        status: 'ready', connection: 'live', revision, syncing: false,
      }), { timeout: 3000 });
    };
    await ready(a, 1);
    await ready(b, 1);
    expect(authorize).toHaveBeenCalledTimes(1);
    detach();
    const sibling = new ResearchCollaboration({ docId: other, transport });
    const release = sibling.connect();
    try {
      await ready(sibling, 1);
      expect(authorize).toHaveBeenCalledTimes(1);
      const ack = await live.applyEdit(edit, admin);
      await ready(a, 2);
      expect(sibling.getSnapshot().revision).toBe(1);
      const old = Array.from(netron.peers.values())[0]!;
      await old.close();
      await live.applyEdit({ ...edit, docId: other }, admin);
      await live.applyEdit({ ...edit, baseRevision: 2, baseHash: ack.hash!, operationId: 'next' }, admin);
      await ready(a, 3);
      await ready(sibling, 2);
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(sibling.getSnapshot().source).toBe(edit.patch + seed);
      expect(a.getSnapshot().source).toBe(edit.patch + edit.patch + seed);
    } finally { release(); close(); }
  }, 10000);

  it('delivers an opaque wake-up only to the admitted peer, then reads from its cursor', async () => {
    const { live, connect } = await room();
    const alice = await connect('alice'), bob = await connect('bob');
    expect(await alice.subscribe('one')).toEqual({ subscriptionId: 'one' });
    expect(await bob.unsubscribe('one')).toEqual({ success: true });
    const ack = await live.applyEdit(edit, admin);
    expect(ack).toMatchObject({ success: true });
    await vi.waitFor(() => expect(alice.notices).toEqual([{ subscriptionId: 'one', type: 'changed' }]));
    expect(await alice.invoke('readLiveEdits', cursor)).toMatchObject({ changes: [{ revision: 2, patch: edit.patch }] });
    expect(bob.notices).toEqual([]);
  });

  it('scopes matching IDs to their peers and refuses forged or unauthorized subscriptions', async () => {
    const { live, connect } = await room();
    const alice = await connect('alice'), bob = await connect('bob'), reader = await connect('reader');
    await expect(reader.subscribe('one')).rejects.toThrow();
    await expect(alice.invoke('subscribeLiveEdits', { docId, subscriptionId: 'one', userId: 'bob' })).rejects.toThrow();
    await expect(alice.subscribe('bad id')).rejects.toThrow();
    await alice.subscribe('one');
    await expect(alice.subscribe('one')).rejects.toThrow();
    await bob.subscribe('one');
    await alice.unsubscribe('one');
    await live.applyEdit(edit, admin);
    await vi.waitFor(() => expect(bob.notices).toEqual([{ subscriptionId: 'one', type: 'changed' }]));
    expect(alice.notices).toEqual([]);
    expect(reader.notices).toEqual([]);
  });

  it('retains commits during admission and refuses a late grant after revocation', async () => {
    const { live, connect } = await room();
    const alice = await connect('alice');
    const original = live.getDocument.bind(live);
    const read = vi.spyOn(live, 'getDocument');
    const pause = () => {
      const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
      read.mockImplementationOnce(async path => {
        const current = await original(path);
        started.resolve();
        await resume.promise;
        return current;
      });
      return { started: started.promise, resume: resume.resolve };
    };
    const start = pause();
    const admission = alice.subscribe('pending');
    await start.started;
    await live.applyEdit(edit, admin);
    start.resume();
    await expect(admission).resolves.toEqual({ subscriptionId: 'pending' });
    await vi.waitFor(() => expect(alice.notices).toEqual([{ subscriptionId: 'pending', type: 'changed' }]));
    await alice.unsubscribe('pending');
    const late = pause();
    const refused = expect(alice.subscribe('delayed')).rejects.toThrow();
    await late.started;
    await live.revokeLiveEdits({ userId: 'alice' });
    late.resume();
    await refused;
    await vi.waitFor(() => expect(alice.notices.at(-1)).toEqual({ subscriptionId: 'delayed', type: 'denied' }));
  });

  it('propagates commits and idle revocation through Titan Events without exposing edits or identity', async () => {
    const { live, connect, options, filename, bus } = await room();
    const publish = vi.spyOn(bus, 'publish');
    const writer = new LiveEditService(options, (await openAuthoringDatabase(filename)).manager);
    const alice = await connect('alice'), bob = await connect('bob');
    await alice.subscribe('active');
    await bob.subscribe('other');
    const read = vi.spyOn(live, 'getDocument');
    const ack = await writer.applyEdit(edit, admin);
    expect(await writer.applyEdit(edit, admin)).toEqual(ack);
    expect(publish).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(alice.notices).toEqual([{ subscriptionId: 'active', type: 'changed' }]));
    await writer.revokeLiveEdits({ userId: 'alice', docId });
    await vi.waitFor(() => expect(alice.notices.at(-1)).toEqual({ subscriptionId: 'active', type: 'denied' }));
    expect(bob.notices).toEqual([{ subscriptionId: 'other', type: 'changed' }]);
    expect(read).toHaveBeenCalledTimes(1);
    const sent = JSON.stringify(publish.mock.calls);
    for (const secret of [docId, edit.patch, edit.operationId, seed, 'alice', admin.userId, options.corpusId])
      expect(sent).not.toContain(secret);
    await writer.applyEdit({ ...edit, baseHash: ack.hash!, baseRevision: 2, operationId: 'remote-2' }, admin);
    await vi.waitFor(() => expect(bob.notices).toHaveLength(2));
    expect(alice.notices).toHaveLength(2);
  });

  it('coalesces edits while a document check is pending and suppresses late delivery after a revoke', async () => {
    const { live, connect } = await room();
    const alice = await connect('alice'), bob = await connect('bob');
    await alice.subscribe('one');
    await bob.subscribe('two');
    const original = live.getDocument.bind(live);
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const read = vi.spyOn(live, 'getDocument').mockImplementationOnce(async path => {
      const snapshot = await original(path);
      started.resolve();
      await resume.promise;
      return snapshot;
    });
    const ack = await live.applyEdit(edit, admin);
    await started.promise;
    await live.applyEdit({ ...edit, baseHash: ack.hash!, baseRevision: 2, operationId: 'next' }, admin);
    await live.revokeLiveEdits({ userId: 'alice' });
    resume.resolve();
    await vi.waitFor(() => expect(bob.notices).toEqual([{ subscriptionId: 'two', type: 'changed' }]));
    expect(alice.notices).toEqual([{ subscriptionId: 'one', type: 'denied' }]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('terminates a revoked token on a commit and a token with an expiry even on an idle document', async () => {
    const { live, connect, revoked, expires } = await room();
    const alice = await connect('alice');
    await alice.subscribe('session');
    revoked.add('alice');
    await live.applyEdit(edit, admin);
    await vi.waitFor(() => expect(alice.notices).toEqual([{ subscriptionId: 'session', type: 'denied' }]));
    expires.set('bob', new Date(Date.now() + 500));
    const bob = await connect('bob');
    await bob.subscribe('expiring');
    await vi.waitFor(() => expect(bob.notices).toEqual([{ subscriptionId: 'expiring', type: 'denied' }]), { timeout: 2000 });
  });

  it('does not advertise a document that no longer grants access to its subscriber', async () => {
    const { live, connect } = await room();
    const alice = await connect();
    await alice.subscribe('session');
    const secret = '---\naccess: confidential\n---\n';
    expect(await live.applyEdit({ ...edit, patch: secret }, admin)).toMatchObject({ success: true });
    await vi.waitFor(() => expect(alice.notices).toEqual([{ subscriptionId: 'session', type: 'denied' }]));
    await expect(alice.subscribe('again')).rejects.toThrow();
  });

  it('resumes the cursor on a new WebSocket peer and closes the last subscription on shutdown', async () => {
    const { live, connect, netron } = await room();
    const alice = await connect('alice', true);
    await alice.subscribe('lost');
    const ready = Promise.withResolvers<void>();
    alice.socket.on('reconnect', () => ready.resolve());
    const old = Array.from(netron.peers.values())[0]!;
    await old.close();
    const ack = await live.applyEdit(edit, admin);
    await ready.promise;
    expect(await alice.socket.runTask('authenticate', { token: 'alice' })).toMatchObject({ success: true });
    await alice.subscribe('fresh');
    expect(await alice.invoke('readLiveEdits', cursor)).toMatchObject({ changes: [{ revision: 2, hash: ack.hash }] });
    await live.applyEdit({ ...edit, baseHash: ack.hash!, baseRevision: 2, operationId: 'remote-2' }, admin);
    await vi.waitFor(() => expect(alice.notices).toEqual([{ subscriptionId: 'fresh', type: 'changed' }]));
    service!.onDestroy();
    await vi.waitFor(() => expect(alice.notices.at(-1)).toEqual({ subscriptionId: 'fresh', type: 'closed' }));
    await expect(alice.subscribe('late')).rejects.toThrow();
  }, 8000);
});
