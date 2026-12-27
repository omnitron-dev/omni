import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { openSqliteDatabase } from '@omnitron-dev/titan-database/sqlite';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { Netron, RemotePeer } from '@omnitron-dev/titan/netron';
import { AuthenticationManager, AuthorizationManager } from '@omnitron-dev/titan/netron/auth';
import { WebSocketTransport } from '@omnitron-dev/titan/netron/transport/websocket';
import { AlertRpcService } from '../../src/services/alert.rpc-service.js';
import type { AlertService } from '../../src/services/alert.service.js';
import { createAuthContextWrapper } from '../../src/services/auth-context.js';
import { createDaemonPrincipalValidator, createDaemonTokenValidator } from '../../src/services/daemon-authority.js';
import { EventBroadcasterRpcService } from '../../src/services/event-broadcaster.rpc-service.js';
import { EventBroadcasterService } from '../../src/services/event-broadcaster.service.js';
import { InboxReceipts } from '../../src/services/inbox-receipts.js';
import { DAEMON_EVENTS, DAEMON_EVENT_TASK } from '../../src/shared/events.js';

it('synchronizes personal alert reads across authenticated Netron sessions and rejects stale recipients', async () => {
  const logger = createNullLogger();
  const server = new Netron(logger, { id: randomUUID() });
  const clients: Netron[] = [];
  const database = openSqliteDatabase(':memory:');
  const sessions = new Map<string, string>();
  const authority = {
    async validateSessionAuthority(userId: string, sessionId: string) {
      return sessions.get(sessionId) === userId ? { userId, sessionId, role: 'viewer' } : null;
    },
    async validateSession(sessionId: string) {
      const id = sessions.get(sessionId);
      return id ? { id, role: 'viewer', username: id, displayName: null, totpEnabled: false, pgpEnabled: false } : null;
    },
  };
  const validatePrincipal = createDaemonPrincipalValidator(authority);
  const events = new EventBroadcasterService(logger);
  const receipts = new InboxReceipts(database, authority, events);
  const ids = ['alert-one', 'alert-two', 'alert-three'];
  const alerts = {
    getActiveAlerts: async () => ids.map(id => ({
      id, message: 'Storage nearing capacity', acknowledged: false, severity: 'warning' as const,
      node: null, ruleId: 'storage', ruleName: 'Storage', firedAt: new Date(0).toISOString(), resolvedAt: null,
    })),
  } satisfies Pick<AlertService, 'getActiveAlerts'>;

  try {
    server.configureAuth(new AuthenticationManager(logger, {
      authenticate: async () => { throw Error('Session required'); },
      validateToken: createDaemonTokenValidator(async sid => ({
        sub: sessions.get(sid), sid, iss: 'omnitron', role: 'viewer', exp: Math.floor(Date.now() / 1000) + 600,
      }), authority),
      // The daemon revalidates each call, so the invocation's authority
      // and the peer's long-lived session are distinct objects.
      tokenCache: { enabled: false },
    }), new AuthorizationManager(logger));
    server.registerTransport('ws', () => new WebSocketTransport());
    server.registerTransportServer('ws', { name: 'ws', options: {
      host: '127.0.0.1', port: 0, invocationWrapper: createAuthContextWrapper({ validatePrincipal }),
    } });
    await server.start();
    await server.peer.exposeService(new EventBroadcasterRpcService(events, server, validatePrincipal));
    await server.peer.exposeService(new AlertRpcService(alerts as AlertService, receipts));
    const { port } = server.transportServers.get('ws') as { port: number };

    const tab = async (userId: string, selector: string) => {
      const client = new Netron(logger, { id: randomUUID() });
      clients.push(client);
      client.registerTransport('ws', () => new WebSocketTransport());
      await client.start();
      const peer = await client.connect('ws://127.0.0.1:' + port);
      if (!(peer instanceof RemotePeer)) throw Error('Expected a Netron WebSocket peer');
      const token = randomUUID();
      sessions.set(token, userId);
      expect(await peer.runTask('authenticate', { token })).toMatchObject({ success: true });
      const received: unknown[] = [];
      peer.eventSubscribers.set(DAEMON_EVENT_TASK, [(event: unknown) => { received.push(event); }]);
      const stream = await peer.queryInterface<EventBroadcasterRpcService>('OmnitronEvents');
      const inbox = await peer.queryInterface<AlertRpcService>('OmnitronAlerts');
      await stream.subscribe({ channels: [selector] });
      const state = async () => (await inbox.getActiveAlerts({ inboxFor: userId })).map(alert => alert.inboxRead);
      const mark = (id: string) => inbox.markNotificationsRead({ inboxFor: userId, ids: [id] });
      return { token, received, state, mark, inbox, stream };
    };

    const first = await tab('alice', 'daemon.*');
    const second = await tab('alice', DAEMON_EVENTS.INBOX_CHANGED);
    const outsider = await tab('bob', '*');
    const wake = { channel: DAEMON_EVENTS.INBOX_CHANGED, timestamp: expect.any(Number), data: { source: 'alert' } };
    expect(await second.state()).toEqual([false, false, false]);
    await expect(outsider.inbox.markNotificationsRead({ inboxFor: 'alice', ids: ['alert-one'] })).rejects.toThrow();
    await expect(first.inbox.markNotificationsRead({ inboxFor: 'alice', ids: ['alert-one', 'gone'] })).rejects.toThrow();
    expect(await second.state()).toEqual([false, false, false]);
    expect(await first.mark('alert-one')).toEqual({ ids: ['alert-one'] });
    expect(await first.mark('alert-one')).toEqual({ ids: ['alert-one'] });
    await vi.waitFor(() => expect(second.received).toEqual([wake]));
    expect(await second.state()).toEqual([true, false, false]);
    expect(await outsider.state()).toEqual([false, false, false]);

    sessions.delete(second.token);
    await first.mark('alert-two');
    await vi.waitFor(() => expect(events.getSubscriberCount()).toBe(2));
    await vi.waitFor(() => expect(first.received).toEqual([wake, wake]));
    const resumed = await tab('alice', DAEMON_EVENTS.INBOX_CHANGED);
    expect(await resumed.state()).toEqual([true, true, false]);
    expect(await first.stream.unsubscribe()).toEqual({ success: true });
    await resumed.mark('alert-three');
    await vi.waitFor(() => expect(resumed.received).toEqual([wake]));
    expect(await first.state()).toEqual([true, true, true]);
    expect(first.received).toEqual([wake, wake]);
    expect(second.received).toEqual([wake]);
    expect(outsider.received).toEqual([]);
    await outsider.mark('alert-one');
    await vi.waitFor(() => expect(outsider.received).toEqual([wake]));
    expect(await outsider.state()).toEqual([true, false, false]);
    expect(resumed.received).toEqual([wake]);
  } finally {
    try { await Promise.all(clients.map(client => client.stop())); }
    finally {
      try { await server.stop(); }
      finally { database.close(); }
    }
  }
});
