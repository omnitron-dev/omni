import { describe, expect, it, vi } from 'vitest';
import { Public, Service } from '../../../src/decorators/core.js';
import { AuthenticationManager } from '../../../src/netron/auth/authentication-manager.js';
import { SessionManager } from '../../../src/netron/auth/session-manager.js';
import { Netron } from '../../../src/netron/netron.js';
import type { RemotePeer } from '../../../src/netron/remote-peer.js';
import { HttpTransport } from '../../../src/netron/transport/http/http-transport.js';
import { createMockLogger } from '../test-utils.js';

@Service({ name: 'SessionProbe', version: '1.0.0' })
class SessionProbe {
  calls = 0;

  @Public({ auth: true })
  async read() {
    this.calls++;
    return 'accepted';
  }
}

describe('Netron session revocation with cached token validation', () => {
  it.each(['token', 'user'])('refreshes HTTP and the connected WebSocket after %s revocation', async (scope) => {
    const logger = createMockLogger();
    const sessions = new SessionManager(logger, { autoCleanup: false });
    const server = new Netron(logger, { id: 'session-server' });
    const client = new Netron(logger, { id: 'session-client' });
    const service = new SessionProbe();
    const validateToken = vi.fn(async (token: string) => {
      const session = await sessions.getSession(token);
      if (!session) throw new Error('Session inactive');
      return session.context;
    });
    const manager = new AuthenticationManager(logger, {
      authenticate: (credentials) => validateToken(credentials.token ?? ''),
      validateToken,
      tokenCache: { enabled: true, ttl: 60_000 },
    });

    try {
      // A session owner can share an immutable principal across devices.
      const principal = Object.freeze({ userId: 'member', roles: ['reader'], permissions: [] });
      const first = await sessions.createSession(principal.userId, principal);
      const second = await sessions.createSession(principal.userId, principal);
      server.configureAuth(manager);
      server.registerTransport('http', () => new HttpTransport());
      for (const name of ['http', 'websocket']) {
        server.registerTransportServer(name, { name, options: { host: '127.0.0.1', port: 0 } });
      }
      await server.start();
      await server.peer.exposeService(service);
      await client.start();
      const wsPort = server.transportServers.get('websocket')!.port;
      const httpPort = server.transportServers.get('http')!.port;
      const peer = (await client.connect(`ws://127.0.0.1:${wsPort}`, false)) as RemotePeer;
      await expect(peer.runTask('authenticate', { token: first.sessionId })).resolves.toMatchObject({ success: true });
      const proxy = await peer.queryInterface<{ read(): Promise<string> }>('SessionProbe');
      const readHttp = async (token: string) => {
        const response = await fetch(`http://127.0.0.1:${httpPort}/netron/invoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ id: crypto.randomUUID(), service: 'SessionProbe', method: 'read', input: [] }),
        });
        const body = (await response.json()) as { success: boolean };
        return { status: response.status, success: body.success };
      };
      const allowed = { status: 200, success: true };
      const denied = { status: 401, success: false };
      expect(await proxy.read()).toBe('accepted');
      expect(await readHttp(first.sessionId)).toEqual(allowed);
      expect(await readHttp(second.sessionId)).toEqual(allowed);
      expect(validateToken).toHaveBeenCalledTimes(2);
      expect(manager.getCacheStats().size).toBe(2);
      expect(service.calls).toBe(3);

      if (scope === 'token') {
        expect(await sessions.revokeSession(first.sessionId)).toBe(true);
        expect(server.revokeToken(first.sessionId)).toBe(true);
        expect(server.revokeToken(first.sessionId)).toBe(false);
      } else {
        expect(await sessions.revokeUserSessions(principal.userId)).toBe(2);
        expect(server.revokeUserSessions(principal.userId)).toBe(2);
        expect(server.revokeUserSessions(principal.userId)).toBe(0);
      }

      await expect(proxy.read()).rejects.toMatchObject({ code: 401 });
      expect(await readHttp(first.sessionId)).toEqual(denied);
      expect(service.calls).toBe(3);
      expect(await readHttp(second.sessionId)).toEqual(scope === 'token' ? allowed : denied);
      expect(service.calls).toBe(scope === 'token' ? 4 : 3);
    } finally {
      await client.stop();
      await server.stop();
      await sessions.destroy();
      manager.clearCache();
    }
  });
});
