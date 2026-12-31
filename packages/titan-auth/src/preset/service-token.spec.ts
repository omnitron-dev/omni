import { it, expect, vi, beforeAll, afterEach } from 'vitest';
import { generateKeyPair, SignJWT, jwtVerify, type CryptoKey } from 'jose';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { Netron, Service, Public, getCurrentInvocationContext } from '@omnitron-dev/titan/netron';
import { HttpConnection, HttpNativeServer } from '@omnitron-dev/titan/netron/transport/http';
import { createServiceTokenAuthManager, issueServiceToken, type ServiceTokenPolicy } from './service-token.js';

const policy: ServiceTokenPolicy = {
  issuer: 'jobs', audience: 'reports', subject: 'daily-reader',
  service: 'Reports@1.0.0', method: 'read', permission: 'reports.read',
};
const access = { roles: ['service_role'], permissions: [policy.permission] };
const invoked = vi.fn();

@Service({ name: policy.service })
class Reports {
  @Public({ transports: ['http'], auth: access })
  read() { invoked(getCurrentInvocationContext()?.auth); return 'snapshot'; }
  @Public({ auth: access })
  other() { invoked(); }
}

@Service({ name: 'Other@1.0.0' })
class Other {
  @Public({ auth: access })
  read() { invoked(); }
}

let privateKey: CryptoKey, publicKey: CryptoKey;
beforeAll(async () => { ({ privateKey, publicKey } = await generateKeyPair('ES256')); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); invoked.mockClear(); });

async function call(token: string, service = policy.service, method = policy.method, grant = policy) {
  const logger = createNullLogger();
  const node = new Netron(logger);
  const server = new HttpNativeServer();
  node.configureAuth(createServiceTokenAuthManager(grant, publicKey, logger));
  await node.peer.exposeService(new Reports());
  await node.peer.exposeService(new Other());
  server.setPeer(node.peer);
  const client = new HttpConnection('https://reports.invalid', {
    headers: { Authorization: `Bearer ${token}` }, requestTimeout: 10_000,
  });
  const responses: number[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const request = new Request(url, init);
    expect(new URL(url).pathname).toBe('/netron/invoke');
    expect(request.headers.get('authorization') === `Bearer ${token}`).toBe(true);
    expect(JSON.parse(String(init.body)).hints.timeout).toBe(10_000);
    const response = await server.handleRequest(request);
    responses.push(response.status);
    return response;
  });
  let data: unknown;
  client.on('message', (raw: Buffer) => { data = JSON.parse(raw.toString()).data; });
  try {
    await client.send(Buffer.from(JSON.stringify({ service, method, input: [] })));
    return { responses, data };
  } finally {
    await client.close();
    await server.close();
    await node.stop();
    expect(responses).toHaveLength(1);
  }
}

it('admits a service principal with a single permission and a fresh 120 s credential', async () => {
  const token = await issueServiceToken(policy, privateKey);
  const { payload } = await jwtVerify(token, publicKey, { algorithms: ['ES256'] });
  expect(payload.exp! - payload.iat!).toBe(120);
  expect(payload['sid']).toBeUndefined();
  expect(payload['roles']).toBeUndefined();
  expect(token === await issueServiceToken(policy, privateKey)).toBe(false);
  expect(await call(token)).toEqual({ responses: [200], data: 'snapshot' });
  expect(invoked).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    userId: policy.subject, ...access, metadata: { isServiceRole: true },
  }));
});

it('denies sibling operations, other services and untargeted transports', async () => {
  const token = await issueServiceToken(policy, privateKey);
  const auth = createServiceTokenAuthManager(policy, publicKey, createNullLogger());
  expect((await auth.validateToken(token)).success).toBe(false);
  await expect(call(token, policy.service, 'other')).rejects.toMatchObject({ code: 401 });
  await expect(call(token, 'Other@1.0.0')).rejects.toMatchObject({ code: 401 });
  expect(invoked).not.toHaveBeenCalled();
});

it('does not retry a forbidden request with different credentials', async () => {
  const grant = { ...policy, permission: 'other.read' };
  const token = await issueServiceToken(grant, privateKey);
  await expect(call(token, grant.service, grant.method, grant)).rejects.toMatchObject({ code: 403 });
  expect(invoked).not.toHaveBeenCalled();
});

it('rejects expired credentials', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const token = await issueServiceToken(policy, privateKey);
  vi.setSystemTime(Date.now() + 120_000);
  await expect(call(token)).rejects.toMatchObject({ code: 401 });
  expect(invoked).not.toHaveBeenCalled();
});

it.each(['issuer', 'subject', 'audience', 'service', 'method', 'permission'] as const)(
  'requires the configured %s', async key => {
    const token = await issueServiceToken({ ...policy, [key]: 'other.read' }, privateKey);
    await expect(call(token)).rejects.toMatchObject({ code: 401 });
    expect(invoked).not.toHaveBeenCalled();
  });

it.each([{ role: 'user' }, { sid: 'session' }, { roles: ['user'] }, { exp: 121 }])(
  'refuses incompatible claims %j', async claim => {
    const now = Math.floor(Date.now() / 1000);
    const { issuer, subject, audience, service, method, permission } = policy;
    const token = await new SignJWT({ role: 'service_role', service, method, permission, ...claim })
      .setProtectedHeader({ alg: 'ES256', typ: 'netron-service+jwt' })
      .setIssuer(issuer).setSubject(subject).setAudience(audience).setJti('fixture')
      .setIssuedAt(now).setExpirationTime(now + (claim.exp ?? 120)).sign(privateKey);
    await expect(call(token)).rejects.toMatchObject({ code: 401 });
    expect(invoked).not.toHaveBeenCalled();
  });
