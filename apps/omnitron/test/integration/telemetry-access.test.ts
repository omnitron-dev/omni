import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { Netron, RemotePeer } from '@omnitron-dev/titan/netron';
import { AuthenticationManager, AuthorizationManager } from '@omnitron-dev/titan/netron/auth';
import { HttpNativeServer } from '@omnitron-dev/titan/netron/transport/http';
import { WebSocketTransport } from '@omnitron-dev/titan/netron/transport/websocket';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessRpcService } from '../../src/services/access.rpc-service.js';
import { createAuthContextWrapper, getCurrentAuth } from '../../src/services/auth-context.js';
import type { AuthService } from '../../src/services/auth.service.js';
import { createDaemonPrincipalValidator, createDaemonTokenValidator } from '../../src/services/daemon-authority.js';
import { TelemetryRpcService } from '../../src/services/telemetry.rpc-service.js';
import type { ConsoleAccess } from '../../src/shared/dto/access.js';
import type { ITelemetryResetService, TelemetryResetPreview, TelemetryResetResult } from '../../src/shared/dto/telemetry-reset.js';

const scope = 'logs';
const review = randomUUID();
const identity = { scope, controller: 'test-controller', database: 'test-database' } as const;
const plan: TelemetryResetPreview = {
  ...identity, review, expiresAt: new Date(Date.now() + 120_000).toISOString(), targets: [{ kind: scope, bytes: 400 }],
};
const receipt: TelemetryResetResult = {
  ...identity, completedAt: new Date().toISOString(), targets: [{ kind: scope, beforeBytes: 400, afterBytes: 32 }],
};
const history = {
  previewReset: vi.fn<ITelemetryResetService['previewReset']>().mockResolvedValue(plan),
  resetHistory: vi.fn<ITelemetryResetService['resetHistory']>(async () => {
    expect(getCurrentAuth()).toMatchObject({ userId: 'admin', metadata: { sessionId: 'admin' } });
    return receipt;
  }),
  resetReceipt: vi.fn<ITelemetryResetService['resetReceipt']>().mockResolvedValue(receipt),
};
const methods = ['previewReset', 'resetHistory', 'resetReceipt'] as const;
const roles = ['viewer', 'operator', 'admin'] as const;

describe('OmnitronTelemetry authorization over Netron HTTP and WebSocket', () => {
  const logger = createNullLogger();
  const server = new Netron(logger);
  const client = new Netron(logger);
  let http: HttpNativeServer;
  let ws: string;

  beforeAll(async () => {
    const sessions: Pick<AuthService, 'validateSession' | 'validateSessionAuthority'> = {
      async validateSessionAuthority(userId: string, sessionId: string) {
        return userId === sessionId ? { userId, sessionId, role: userId } : null;
      },
      async validateSession(id: string) {
        return { id, username: id, role: id, displayName: null, pgpEnabled: false, totpEnabled: false };
      },
    };
    const wrapper = createAuthContextWrapper({ validatePrincipal: createDaemonPrincipalValidator(sessions) });
    server.configureAuth(new AuthenticationManager(logger, {
      authenticate: async () => { throw Error('Token required'); },
      validateToken: createDaemonTokenValidator(async token => {
        const role = roles.find(value => token === `test-${value}`);
        if (!role) throw Error('Unknown test session');
        return { iss: 'omnitron', exp: Math.floor(Date.now() / 1000) + 60, sub: role, role, sid: role };
      }, sessions),
    }), new AuthorizationManager(logger));
    server.registerTransport('ws', () => new WebSocketTransport());
    server.registerTransportServer('ws', { name: 'ws', options: { host: '127.0.0.1', port: 0, invocationWrapper: wrapper } });
    await server.start();
    await server.peer.exposeService(new TelemetryRpcService(null, history));
    // describe() reads the live method registry and session only. No accounts or database are provisioned.
    await server.peer.exposeService(new AccessRpcService(null!, sessions as AuthService, null!, server));
    ws = `ws://127.0.0.1:${(server.transportServers.get('ws') as { port: number }).port}`;
    http = new HttpNativeServer({ host: '127.0.0.1', port: 0, cors: false, invocationWrapper: wrapper });
    http.setPeer(server.peer);
    await http.listen();
    client.registerTransport('ws', () => new WebSocketTransport());
    await client.start();
  });
  afterAll(async () => {
    await client.stop();
    await http?.close();
    await server.stop();
  });
  beforeEach(() => { for (const method of methods) history[method].mockClear(); });

  it.each(roles)('reports and enforces the same HTTP permissions for %s', async role => {
    async function call(service: string, method: string, input: unknown[] = []) {
      const response = await fetch(`http://127.0.0.1:${http.port}/netron/invoke`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer test-${role}` },
        body: JSON.stringify({ id: randomUUID(), service, method, input }),
      });
      return { status: response.status, data: (await response.json()).data };
    }
    const allowed = role === 'admin';
    const access = await call('OmnitronAccess', 'describe');
    expect(access.status).toBe(200);
    const { capabilities } = access.data as ConsoleAccess;
    for (const method of methods) {
      expect(capabilities).toContainEqual({ service: 'OmnitronTelemetry', method, roles: ['admin'], allowed, conditional: false });
      const args = method === 'previewReset' ? { scope } : { scope, review };
      const reply = await call('OmnitronTelemetry', method, [args]);
      expect(reply.status).toBe(allowed ? 200 : 403);
      if (allowed) {
        expect(reply.data).toEqual(method === 'previewReset' ? plan : receipt);
        expect(history[method]).toHaveBeenCalledExactlyOnceWith(args);
      } else expect(history[method]).not.toHaveBeenCalled();
    }
    expect((await call('OmnitronTelemetry', 'getRelayStats')).status).toBe(200);
  });

  it.each(roles)('gates the same methods for a persistent %s peer', async role => {
    const peer = await client.connect(ws);
    if (!(peer instanceof RemotePeer)) throw Error('Expected a remote Netron peer');
    try {
      expect((await peer.runTask('authenticate', { token: `test-${role}` })).success).toBe(true);
      const rpc = await peer.queryInterface<TelemetryRpcService>('OmnitronTelemetry');
      await expect(rpc.getRelayStats()).resolves.toMatchObject({ state: 'not-applicable' });
      if (role === 'admin') {
        await expect(rpc.previewReset({ scope })).resolves.toEqual(plan);
        await expect(rpc.resetHistory({ scope, review })).resolves.toEqual(receipt);
        await expect(rpc.resetReceipt({ scope, review })).resolves.toEqual(receipt);
      } else {
        await expect(rpc.previewReset({ scope })).rejects.toThrow();
        await expect(rpc.resetHistory({ scope, review })).rejects.toThrow();
        await expect(rpc.resetReceipt({ scope, review })).rejects.toThrow();
      }
      for (const method of methods) expect(history[method]).toHaveBeenCalledTimes(role === 'admin' ? 1 : 0);
    } finally { await peer.disconnect(); }
  });
});
