/**
 * NET-14b — verify property metadata and wire behavior independently.
 *
 * The decorator records explicit public fields without constructing a service.
 * Registration must retain that metadata for classes requiring injected
 * dependencies. Wire access is checked independently on the live instance,
 * including private fields, read-only properties and ordinary data objects.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { Netron } from '../../../src/netron/netron.js';
import { AuthenticationManager } from '../../../src/netron/auth/authentication-manager.js';
import { Service, Public } from '../../../src/decorators/core.js';
import { createMockLogger } from '../test-utils.js';
import { WebSocketTransport } from '../../../src/netron/transport/websocket/index.js';
import type { RemotePeer } from '../../../src/netron/remote-peer.js';
import type { AuthCredentials } from '../../../src/netron/auth/types.js';
import { getFreePort } from '../../utils/index.js';

// A literal address on both ends, never 'localhost' — see
// wire-level-decorator-authz.spec.ts for what 'localhost' did under load.
const HOST = '127.0.0.1';

@Service('vault@1.0.0')
class VaultService {
  /** Annotated, and therefore published. */
  @Public({ readonly: true })
  public label = 'vault-label';

  /** No annotation: an ordinary field of the implementation. */
  public jwtSecret: string;

  /** No annotation: an object field, which serialises whole. */
  public config = { dbUrl: 'postgres://user:pw@host/db', pepper: 'PEPPER' };

  /** A gate the implementation reads. Writable => defeatable. */
  public enforcing = true;

  constructor(deps: { secret: string }) {
    // A valid instance requires an injected dependency.
    this.jwtSecret = deps.secret;
  }

  @Public({ auth: true })
  async open(): Promise<string> {
    return this.enforcing ? 'refused' : 'opened';
  }
}

const netrons: Netron[] = [];

async function boot(): Promise<{ server: Netron; port: number }> {
  const port = await getFreePort(HOST);
  const logger = createMockLogger();
  const server = new Netron(logger, { id: `net14b-server-${port}` });

  // Authentication only, no ACL — so the decorator surface is the sole control,
  // which is the posture the downstream backends actually run.
  const authn = new AuthenticationManager(logger, {
    authenticate: async (creds: AuthCredentials) => {
      if (creds.username === 'user' && creds.password === 'pw') {
        return { userId: 'u-user', username: 'user', roles: ['user'], permissions: [] };
      }
      throw new Error('Invalid credentials');
    },
    validateToken: async (token: string) => JSON.parse(Buffer.from(token, 'base64').toString()),
  });
  (server as any).authenticationManager = authn;

  server.registerTransport('ws', () => new WebSocketTransport());
  server.registerTransportServer('ws', { name: 'ws', options: { host: HOST, port } });
  await server.start();
  await server.peer.exposeService(new VaultService({ secret: 'THE-SIGNING-SECRET' }));
  netrons.push(server);
  return { server, port };
}

async function connectAuthed(server: Netron, port: number): Promise<{ peer: RemotePeer; defId: string }> {
  const client = new Netron(createMockLogger(), { id: `net14b-client-${port}-${Math.random()}` });
  client.registerTransport('ws', () => new WebSocketTransport());
  netrons.push(client);
  const peer = (await client.connect(`ws://${HOST}:${port}`)) as RemotePeer;
  await peer.runTask('authenticate', { username: 'user', password: 'pw' });

  const stub: any = (server as any).services.get('vault@1.0.0');
  if (!stub) throw new Error('vault@1.0.0 stub not registered');
  (peer as any).definitions.set(stub.definition.id, stub.definition);
  return { peer, defId: stub.definition.id };
}

afterEach(async () => {
  await new Promise((r) => setTimeout(r, 50));
  for (const n of netrons.splice(0)) await n.stop().catch(() => {});
  await new Promise((r) => setTimeout(r, 100));
});

describe('property metadata on a service with constructor injection', () => {
  it('publishes exactly the declared read-only field and the public method', async () => {
    const { server } = await boot();
    const stub: any = (server as any).services.get('vault@1.0.0');
    const { properties, methods } = stub.definition.meta;
    expect(Object.keys(properties)).toEqual(['label']);
    expect(properties.label).toMatchObject({ readonly: true });
    expect(Object.keys(methods)).toContain('open');
  });
});

describe('property GET over the persistent wire', () => {
  it('refuses a field that carries no @Public', async () => {
    const { server, port } = await boot();
    const { peer, defId } = await connectAuthed(server, port);

    await expect(peer.get(defId, 'jwtSecret')).rejects.toThrow();
  });

  it('refuses an object field, which would serialise whole', async () => {
    const { server, port } = await boot();
    const { peer, defId } = await connectAuthed(server, port);

    await expect(peer.get(defId, 'config')).rejects.toThrow();
  });

  it('still serves a property that IS annotated', async () => {
    const { server, port } = await boot();
    const { peer, defId } = await connectAuthed(server, port);

    expect(await peer.get(defId, 'label')).toBe('vault-label');
  });

  it('answers a real unpublished field and a made-up one the same way', async () => {
    const { server, port } = await boot();
    const { peer, defId } = await connectAuthed(server, port);

    // The two messages differ only by the name the CALLER supplied, so they
    // are not comparable strings — what must match is the outcome. A field
    // that exists but is not published must be indistinguishable from one
    // that does not exist.
    const real = await peer.get(defId, 'jwtSecret').catch((e: any) => e.code ?? e.constructor.name);
    const absent = await peer.get(defId, 'nothingNamedThis').catch((e: any) => e.code ?? e.constructor.name);
    expect(real).toBe(absent);
  });
});

describe('property SET over the persistent wire', () => {
  it('refuses to write a field that carries no @Public, and the field is unchanged', async () => {
    const { server, port } = await boot();
    const { peer, defId } = await connectAuthed(server, port);
    const instance: any = (server as any).services.get('vault@1.0.0').instance;

    await expect(peer.set(defId, 'jwtSecret', 'ATTACKER-CHOSEN')).rejects.toThrow();
    expect(instance.jwtSecret).toBe('THE-SIGNING-SECRET');
  });

  it('cannot switch off a gate the implementation reads', async () => {
    const { server, port } = await boot();
    const { peer, defId } = await connectAuthed(server, port);
    const instance: any = (server as any).services.get('vault@1.0.0').instance;

    await expect(peer.set(defId, 'enforcing', false)).rejects.toThrow();
    expect(instance.enforcing).toBe(true);
    expect(await peer.call(defId, 'open', [])).toBe('refused');
  });
});
