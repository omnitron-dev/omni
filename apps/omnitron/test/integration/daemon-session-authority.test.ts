import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignJWT, jwtVerify } from 'jose';
import { Netron, RemotePeer } from '@omnitron-dev/titan/netron';
import { Service, Public } from '@omnitron-dev/titan/decorators';
import { HttpNativeServer } from '@omnitron-dev/titan/netron/transport/http';
import { WebSocketTransport } from '@omnitron-dev/titan/netron/transport/websocket';
import { AuthenticationManager, AuthorizationManager } from '@omnitron-dev/titan/netron/auth';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { createAuthContextWrapper } from '../../src/services/auth-context.js';
import { createDaemonTokenValidator, createDaemonPrincipalValidator } from '../../src/services/daemon-authority.js';
import { SyncRpcService } from '../../src/services/sync.rpc-service.js';
import { FleetRpcService } from '../../src/services/fleet.rpc-service.js';
import { TelemetryRpcService } from '../../src/services/telemetry.rpc-service.js';
import { ClusterRpcService } from '../../src/cluster/cluster.rpc-service.js';
import { ProjectRpcService } from '../../src/services/project.rpc-service.js';
import { InfrastructureRpcService } from '../../src/services/infrastructure.rpc-service.js';
import { StorageAdmission } from '../../src/infrastructure/storage-admission.js';
import type { IOmnitronInfraService } from '../../src/shared/dto/services.js';
import type { StorageSnapshot } from '../../src/shared/dto/storage.js';
import { readStorageHeadroom } from '../../src/shared/storage-batch.js';

@Service('SessionFixture@1.0.0')
class SessionFixture {
  effects = 0;
  @Public({ auth: { roles: ['admin'] } })
  mutate() { return ++this.effects; }
  @Public({ auth: { roles: ['admin', 'viewer', 'service_role'] } })
  read() { return this.effects; }
}

describe('live session authority across HTTP cache and persistent WebSocket', () => {
  const secret = new TextEncoder().encode('isolated-session-authority-fixture-secret');
  const fixture = new SessionFixture();
  const infra = new InfrastructureRpcService(() => null);
  const heartbeat = vi.fn(), receive = vi.fn();
  const reviewStackStop = vi.fn((_project: string, _stack: string, keepInfrastructure = false) => ({
    digest: null, targets: [], ...(keepInfrastructure && { keepInfrastructure: true }),
  }));
  const stopStack = vi.fn(() => ({ status: 'stopped', config: {}, apps: [], nodes: [] }));
  const checkRelease = vi.fn(() => ({ ok: true }));
  const planRecoveryQualification = vi.fn(() => ({ name: 'recovery-trial', steps: [] }));
  const deployReviewedRelease = vi.fn(() => ({ status: 'running', config: { type: 'remote' }, apps: [], nodes: [] }));
  const reviewStackMigrations = vi.fn(() => ({ digest: null })), migrateStack = vi.fn(() => ({ state: 'succeeded' })), getStackMigration = vi.fn(() => null);
  let role: string | null = 'admin', unavailable = false;
  const store = { validateSessionAuthority: async (userId: string, sessionId: string) => {
    if (unavailable) throw Object.assign(new Error('Session store is unavailable'), { code: 'SESSION_STORE_UNAVAILABLE', statusCode: 503 });
    return role && userId === 'human' && sessionId === 'active' ? { userId, sessionId, role } : null;
  } };
  let netron: Netron, http: HttpNativeServer, client: Netron;
  let endpoint: string, ws: string, token: string;
  beforeAll(async () => {
    const logger = createNullLogger();
    const wrapper = createAuthContextWrapper({ validatePrincipal: createDaemonPrincipalValidator(store) });
    netron = new Netron(logger);
    netron.configureAuth(new AuthenticationManager(logger, {
      authenticate: async () => { throw new Error('Token required'); },
      validateToken: createDaemonTokenValidator(async value => (await jwtVerify(value, secret, { algorithms: ['HS256'], issuer: 'omnitron' })).payload, store),
      tokenCache: { enabled: true, ttl: 60000 },
    }), new AuthorizationManager(logger));
    netron.registerTransport('ws', () => new WebSocketTransport());
    netron.registerTransportServer('ws', { name: 'ws', options: { host: '127.0.0.1', port: 0, invocationWrapper: wrapper } });
    await netron.start(); await netron.peer.exposeService(fixture);
    await netron.peer.exposeService(infra);
    await netron.peer.exposeService(new SyncRpcService({ receiveBatch: receive, ackDrained: () => ({ released: 0 }),
      acknowledgeReconciliation: () => ({}), readUnverifiedMetrics: () => [] } as never));
    await netron.peer.exposeService(new FleetRpcService({ heartbeat, getSummary: () => ({ total: 0 }) } as never));
    await netron.peer.exposeService(new TelemetryRpcService({ receive, stats: () => ({ totalReceived: 0 }) } as never));
    await netron.peer.exposeService(new ClusterRpcService({ isLeader: false, getClusterState: () => ({ state: 'follower' }) } as never));
    await netron.peer.exposeService(new ProjectRpcService({
      resolveProjectStack: (scope: unknown) => scope, reviewStackStop, stopStack, reviewStackMigrations, migrateStack, getStackMigration, assertSdkMutable: migrateStack,
      checkRelease, deployReviewedRelease, planRecoveryQualification,
      inspectNodeStackStop: () => 'observed', prepareNodeStackStop: () => 'prepared', executeNodeStackStop: () => 'executed',
      inspectNodeStartPolicy: (input: object) => ({ ...input, protocol: 1, mode: 'reconcile' }),
      inspectNodeHandoff: () => 'observed', reviewNodeHandoff: () => 'reviewed', executeNodeHandoff: () => 'executed',
      resumeInstalledStack: () => ({ outcome: 'running' }), prepareNodeInstalledResume: () => 'prepared',
      executeNodeInstalledResume: () => 'executed', getNodeInstalledResumeReceipt: () => 'observed',
    } as never));
    ws = `ws://127.0.0.1:${(netron.transportServers.get('ws') as { port: number }).port}`;
    http = new HttpNativeServer({ host: '127.0.0.1', port: 0, cors: false, invocationWrapper: wrapper });
    http.setPeer(netron.peer); await http.listen();
    endpoint = `http://127.0.0.1:${http.port}/netron/invoke`;
    client = new Netron(logger); client.registerTransport('ws', () => new WebSocketTransport()); await client.start();
    token = await mint({ sid: 'active', role: 'admin' });
  });
  beforeEach(() => { role = 'admin'; unavailable = false; fixture.effects = 0; reviewStackStop.mockClear(); stopStack.mockClear(); });
  afterAll(async () => { await client?.stop(); await http?.close(); await netron?.stop(); });
  async function mint(claims: Record<string, unknown>) {
    return new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setIssuer('omnitron').setSubject('human')
      .setExpirationTime('1h').sign(secret);
  }
  async function request(credential = token, method = 'mutate', extra: Record<string, unknown> = {}) {
    const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
      body: JSON.stringify({ id: randomUUID(), service: 'SessionFixture', method, input: [], ...extra }) });
    const body = await response.text(); return { status: response.status, body };
  }
  async function connect() {
    const peer = await client.connect(ws);
    if (!(peer instanceof RemotePeer)) throw new Error('Expected the native Netron peer');
    expect((await peer.runTask('authenticate', { token })).success).toBe(true);
    return { peer, service: await peer.queryInterface<SessionFixture>('SessionFixture') };
  }

  it('rejects a signed admin credential without a human session', async () => {
    expect((await request(await mint({ role: 'admin' }))).status).toBe(401);
    expect(fixture.effects).toBe(0);
  });
  it('reads pinned storage headroom over Netron only while the operator has authority', async () => {
    const scope = { project: 'sample', stack: 'dev', job: 'index' };
    const owner = randomUUID(), GiB = 1024 ** 3;
    const destinations = (['postgres-data', 'postgres-wal'] as const).map(storageRole => ({
      service: 'db', role: storageRole, containerId: 'a'.repeat(64), startedAt: '2026-08-01T00:00:00.000000123Z',
      mount: '/data', maxBytes: GiB,
    }));
    const policy = { ...scope, expectedOwner: owner, destinations };
    const collect = vi.fn(async (): Promise<StorageSnapshot> => {
      const now = Date.now(), measuredAt = new Date(now).toISOString();
      const reading = { observedAt: measuredAt, totalBytes: 512 * GiB, availableBytes: 17 * GiB };
      return { id: randomUUID(), owner, measuredAt, expiresAt: new Date(now + 30_000).toISOString(),
        writeVerified: false, gaps: [], host: [{ ...reading, device: '10', role: 'scratch' }],
        volumes: [{ ...reading, engine: 'test', device: '20', filesystemId: 'same',
          uses: destinations.map(({ service, role: storageRole, containerId, startedAt, mount }) => ({
            ...reading, project: scope.project, stack: scope.stack, container: 'db', service, role: storageRole, containerId, startedAt, mount,
          })) }] };
    });
    infra.setStorageAdmission(new StorageAdmission({
      kvGetSync: () => null, kvUpdateSync: () => { throw Error('Unexpected storage mutation'); },
    }, collect, () => owner));
    const peer = await client.connect(ws);
    if (!(peer instanceof RemotePeer)) throw Error('Expected native Netron peer');
    try {
      role = 'operator';
      const credential = await mint({ role, sid: 'active' });
      expect((await peer.runTask('authenticate', { token: credential })).success).toBe(true);
      const remote = await peer.queryInterface<IOmnitronInfraService>('OmnitronInfra');
      const sample = await remote.observeStorage();
      const expected = {
        state: 'observed', writeVerified: false, snapshot: sample.id, owner, minimumMarginBytes: 9 * GiB,
        volumes: [{ heldBytes: 0, destinations: [{ role: 'postgres-data' }, { role: 'postgres-wal' }] }],
      };
      expect(await readStorageHeadroom(remote, policy, sample)).toMatchObject(expected);
      const input = { service: 'OmnitronInfra', input: [{ ...scope, headroom: sample.id }] };
      const reply = await request(credential, 'storageStatus', input);
      expect(reply.status).toBe(200);
      expect(JSON.parse(reply.body).data).toMatchObject({ headroom: { snapshot: sample.id, heldBytes: [0, 0] } });
      expect(await remote.storageStatus(scope)).toEqual({ submitted: false, revision: 0 });
      role = 'viewer';
      const viewer = await mint({ role, sid: 'active' });
      expect((await request(viewer, 'storageStatus', input)).status).toBe(403);
      expect(await readStorageHeadroom(remote, policy, sample)).toEqual({ state: 'unknown', unit: 'byte', writeVerified: false });
      expect(collect).toHaveBeenCalledOnce();
    } finally { await peer.disconnect(); }
  });
  it('keeps node liveness and replicated writes off the public RPC surface for every principal', async () => {
    const claims = { userId: 'victim', roles: ['service_role'], metadata: { principalType: 'service' } };
    for (const principal of [null, 'viewer', 'operator', 'admin', 'service_role']) {
      role = principal;
      const credential = principal && await mint({ role: principal, ...(principal !== 'service_role' && { sid: 'active' }) });
      for (const [service, method] of [['OmnitronFleet', 'heartbeat'], ['OmnitronTelemetry', 'pushBatch'], ['OmnitronSync', 'receiveBatch']]) {
        const response = await fetch(endpoint, {
          method: 'POST', headers: { 'content-type': 'application/json', ...(credential && { authorization: 'Bearer ' + credential }) },
          body: JSON.stringify({ id: randomUUID(), service, method, metadata: { authContext: claims },
            input: [{ nodeId: 'victim', entries: [{ nodeId: 'another-victim', type: 'log', data: {} }] }] }),
        });
        expect(response.status).toBe(404);
        expect(await response.text()).toContain('not found');
      }
      if (credential) {
        for (const method of ['ackDrained', 'acknowledgeReconciliation']) {
          expect((await request(credential, method, { service: 'OmnitronSync', input: [{}] })).status).toBe(principal === 'service_role' ? 200 : 403);
        }
        expect((await request(credential, 'readUnverifiedMetrics', { service: 'OmnitronSync' })).status)
          .toBe(['admin', 'service_role'].includes(principal!) ? 200 : 403);
        expect((await request(credential, 'getRelayStats', { service: 'OmnitronTelemetry' })).status).toBe(200);
        expect((await request(credential, 'getSummary', { service: 'OmnitronFleet' })).status).toBe(principal === 'service_role' ? 403 : 200);
      }
    }
    expect(heartbeat).not.toHaveBeenCalled();
    expect(receive).not.toHaveBeenCalled();
  });
  it('separates human stop authority, controller protocol and administrative leadership transfer at HTTP ingress', async () => {
    for (const principal of ['viewer', 'operator', 'admin', 'service_role']) {
      role = principal;
      const credential = await mint({ role: principal, ...(principal !== 'service_role' && { sid: 'active' }) });
      expect((await request(credential, 'getClusterState', { service: 'OmnitronCluster' })).status).toBe(200);
      expect((await request(credential, 'stepDown', { service: 'OmnitronCluster' })).status).toBe(principal === 'admin' ? 200 : 403);
      const stack = { service: 'OmnitronProject', input: [{ project: 'sample', stack: 'prod' }] };
      expect((await request(credential, 'reviewStackStop', stack)).status).toBe(principal === 'service_role' ? 403 : 200);
      expect((await request(credential, 'stopStack', stack)).status).toBe(['operator','admin'].includes(principal) ? 200 : 403);
      expect((await request(credential, 'resumeInstalledStack', stack)).status).toBe(['operator','admin'].includes(principal) ? 200 : 403);
      for (const method of ['inspectNodeStackStop', 'prepareNodeStackStop', 'executeNodeStackStop',
        'inspectNodeStartPolicy', 'inspectNodeHandoff', 'reviewNodeHandoff', 'executeNodeHandoff',
        'prepareNodeInstalledResume', 'executeNodeInstalledResume', 'getNodeInstalledResumeReceipt']) {
        expect((await request(credential, method, { service: 'OmnitronProject', input: [{}] })).status).toBe(principal === 'service_role' ? 200 : 403);
      }
    }
  });
  it('reads the allocated start policy with a machine session on the persistent mesh connection', async () => {
    const peer = await client.connect(ws);
    if (!(peer instanceof RemotePeer)) throw Error('Expected native Netron peer');
    try {
      const credential = await mint({ role: 'service_role' });
      expect((await peer.runTask('authenticate', { token: credential })).success).toBe(true);
      const service = await peer.queryInterface<ProjectRpcService>('OmnitronProject');
      const origin = { project: 'sample', stack: 'production' }, runtime = { project: 'sample', stack: 'allocation' };
      await expect(service.inspectNodeStartPolicy({ origin, runtime })).resolves.toEqual({ protocol: 1, origin, runtime, mode: 'reconcile' });
      await expect(service.inspectNodeHandoff(origin)).resolves.toBe('observed');
      await expect(service.getStack(runtime)).rejects.toThrow();
      await expect(service.reviewStackStart({ ...runtime, infrastructure: 'preserve' })).rejects.toThrow();
      for (const method of ['getStack', 'reviewStackStart']) {
        expect((await request(credential, method, { service: 'OmnitronProject', input: [runtime] })).status).toBe(403);
      }
    } finally { await peer.disconnect(); }
  });
  it('publishes replacement admission to operators and limits confirmation to a live administrator', async () => {
    const input = { project: 'sample', stack: 'prod', release: 'second-release', review: 'e'.repeat(64) };
    const envelope = { service: 'OmnitronProject', input: [input] };
    for (const principal of ['viewer', 'operator', 'admin', 'service_role']) {
      role = principal;
      const credential = await mint({ role: principal, ...(principal !== 'service_role' && { sid: 'active' }) });
      expect((await request(credential, 'checkRelease', envelope)).status).toBe(['operator', 'admin'].includes(principal) ? 200 : 403);
      expect((await request(credential, 'deployReviewedRelease', envelope)).status).toBe(principal === 'admin' ? 200 : 403);
      if (principal === 'operator') {
        const direct = await request(credential, 'startStack', { ...envelope, input: [{ ...input, deploymentReview: input.review }] });
        expect(direct.status).toBe(400);
      }
    }
    expect(deployReviewedRelease).toHaveBeenCalledExactlyOnceWith(input.project, input.stack, input.release, input.review);
  });
  it('binds the recovery inputs to operator admission and administrator confirmation over Netron', async () => {
    const scope = { project: 'sample', stack: 'prod', release: 'candidate' };
    const recovery = { release: 'compatible', runId: randomUUID(), probeCommit: 'c'.repeat(40) };
    const send = (credential: string, method: string, extra: object) =>
      request(credential, method, { service: 'OmnitronProject', input: [{ ...scope, ...extra }] });
    for (const principal of ['operator', 'admin']) {
      role = principal;
      const credential = await mint({ role: principal, sid: 'active' });
      const plan = { recoveryRelease: recovery.release, probeCommit: recovery.probeCommit, qaNodeId: 'isolated' };
      expect((await send(credential, 'planRecoveryQualification', plan)).status).toBe(principal === 'admin' ? 200 : 403);
      expect((await send(credential, 'checkRelease', { recovery })).status).toBe(200);
      expect(checkRelease).toHaveBeenLastCalledWith(scope.project, scope.stack, scope.release, false, recovery);
      expect((await send(credential, 'checkRelease', { recovery, prepare: true })).status).toBe(400);
      expect((await send(credential, 'checkRelease', { recovery: { ...recovery, probeCommit: 'short' } })).status).toBe(400);
      expect((await send(credential, 'startStack', { recovery })).status).toBe(400);
      const review = 'e'.repeat(64);
      expect((await send(credential, 'deployReviewedRelease', { review, recovery })).status).toBe(principal === 'admin' ? 200 : 403);
      if (principal === 'admin') {
        expect((await send(credential, 'inspectFirstWrite', { recovery })).status).toBe(400);
        expect((await send(credential, 'prepareRemoteReleaseSource', { recovery })).status).toBe(400);
        expect(planRecoveryQualification).toHaveBeenCalledExactlyOnceWith(scope.project, scope.stack, scope.release,
          recovery.release, recovery.probeCommit, plan.qaNodeId, undefined);
        expect(deployReviewedRelease).toHaveBeenLastCalledWith(scope.project, scope.stack, scope.release, review, recovery);
      }
    }
  });
  it('requires live administrator authority for migration review, execution and receipts', async () => {
    const input = { project: 'sample', stack: 'dev', review: 'a'.repeat(64), operationId: randomUUID() };
    for (const principal of ['viewer', 'operator', 'admin', 'service_role']) {
      role = principal;
      const credential = await mint({ role: principal, ...(principal !== 'service_role' && { sid: 'active' }) });
      for (const [method, effect] of [['reviewStackMigrations', reviewStackMigrations], ['migrateStack', migrateStack],
        ['getStackMigration', getStackMigration], ['assertSdkMutable', migrateStack]] as const) {
        const before = effect.mock.calls.length;
        const response = await request(credential, method, { service: 'OmnitronProject', input: [input],
          metadata: { authContext: { userId: 'omnitron-local', roles: ['admin'], metadata: { source: 'local-unix-socket' } } } });
        expect(response.status).toBe(principal === 'admin' ? 200 : 403);
        expect(effect.mock.calls.length).toBe(before + (principal === 'admin' ? 1 : 0));
      }
    }
    role = 'admin';
    const peer = await client.connect(ws);
    if (!(peer instanceof RemotePeer)) throw Error('Expected native Netron peer');
    try {
      expect((await peer.runTask('authenticate', { token: await mint({ role: 'admin', sid: 'active' }) })).success).toBe(true);
      const service = await peer.queryInterface<ProjectRpcService>('OmnitronProject');
      await service.reviewStackMigrations(input);
      role = 'viewer';
      const before = migrateStack.mock.calls.length;
      await expect(service.migrateStack(input)).rejects.toThrow(/role changed/);
      expect(migrateStack.mock.calls.length).toBe(before);
    } finally { await peer.disconnect(); }
  });
  it('keeps infrastructure retention within the existing viewer/operator authority over HTTP', async () => {
    for (const principal of ['viewer', 'operator']) {
      role = principal;
      const credential = await mint({ role: principal, sid: 'active' });
      for (const keepInfrastructure of [false, true]) {
        const input = { project: 'sample', stack: 'prod', keepInfrastructure, review: 'a'.repeat(64) };
        const envelope = { service: 'OmnitronProject', input: [input],
          metadata: { authContext: { userId: 'omnitron-local', roles: ['admin'], metadata: { source: 'local-unix-socket' } } } };
        expect((await request(credential, 'reviewStackStop', envelope)).status).toBe(200);
        expect(reviewStackStop).toHaveBeenLastCalledWith('sample', 'prod', keepInfrastructure);
        const calls = stopStack.mock.calls.length;
        expect((await request(credential, 'stopStack', envelope)).status).toBe(principal === 'operator' ? 200 : 403);
        expect(stopStack.mock.calls.length).toBe(calls + (principal === 'operator' ? 1 : 0));
        if (principal === 'operator') expect(stopStack).toHaveBeenLastCalledWith('sample', 'prod', input.review, keepInfrastructure, undefined);
      }
    }
  });
  it('rejects malformed retention values at HTTP ingress before a stop or review effect', async () => {
    role = 'operator';
    const credential = await mint({ role: 'operator', sid: 'active' });
    for (const keepInfrastructure of [null, 0, 1, 'true', 'false', {}, []]) {
      for (const method of ['reviewStackStop', 'stopStack']) {
        const response = await request(credential, method, { service: 'OmnitronProject',
          input: [{ project: 'sample', stack: 'prod', keepInfrastructure }] });
        expect(response.status).toBe(400);
        expect(response.body).toContain('keepInfrastructure must be a boolean');
      }
    }
    expect(reviewStackStop).not.toHaveBeenCalled();
    expect(stopStack).not.toHaveBeenCalled();
  });
  it('uses the same retention authorization and strict arguments on persistent Netron WebSocket', async () => {
    for (const principal of ['viewer', 'operator']) {
      role = principal;
      const peer = await client.connect(ws);
      if (!(peer instanceof RemotePeer)) throw new Error('Expected the native Netron peer');
      try {
        const credential = await mint({ role: principal, sid: 'active' });
        expect((await peer.runTask('authenticate', { token: credential })).success).toBe(true);
        const service = await peer.queryInterface<ProjectRpcService>('OmnitronProject');
        const input = { project: 'sample', stack: 'prod', keepInfrastructure: true, review: 'b'.repeat(64) };
        await service.reviewStackStop(input);
        expect(reviewStackStop).toHaveBeenLastCalledWith('sample', 'prod', true);
        const calls = stopStack.mock.calls.length;
        if (principal === 'viewer') await expect(service.stopStack(input)).rejects.toThrow();
        else {
          await service.stopStack(input);
          expect(stopStack).toHaveBeenLastCalledWith('sample', 'prod', input.review, true, undefined);
        }
        expect(stopStack.mock.calls.length).toBe(calls + (principal === 'operator' ? 1 : 0));
        if (principal === 'operator') {
          const malformed = { ...input, keepInfrastructure: 'true' } as unknown as typeof input;
          await expect(service.reviewStackStop(malformed)).rejects.toThrow('keepInfrastructure must be a boolean');
          await expect(service.stopStack(malformed)).rejects.toThrow('keepInfrastructure must be a boolean');
          expect(stopStack.mock.calls.length).toBe(calls + 1);
          role = 'viewer';
          await expect(service.stopStack(input)).rejects.toThrow(/role changed/);
          expect(stopStack.mock.calls.length).toBe(calls + 1);
        }
      } finally { await peer.disconnect(); }
    }
  });
  it('refuses cached admin tokens immediately after demotion and cannot be tricked by caller metadata', async () => {
    expect((await request()).status).toBe(200);
    role = 'viewer';
    const result = await request(token, 'mutate', { metadata: { authContext: { userId: 'omnitron-local', roles: ['admin'], metadata: { source: 'local-unix-socket' } } } });
    expect(result.status).toBe(401);
    expect(fixture.effects).toBe(1);
  });
  it('revokes an already authenticated socket without disconnecting or waiting for its JWT cache', async () => {
    const { peer, service } = await connect();
    try {
      expect(await service.mutate()).toBe(1);
      role = 'viewer';
      await expect(service.mutate()).rejects.toThrow(/role changed/);
      role = null;
      await expect(service.read()).rejects.toThrow(/revoked/);
      expect(fixture.effects).toBe(1);
    } finally { await peer.disconnect(); }
  });
  it('reports store failure as unavailable while preventing side effects on HTTP and sockets', async () => {
    const { peer, service } = await connect();
    try {
      expect((await request()).status).toBe(200);
      unavailable = true;
      expect(await request()).toMatchObject({ status: 503, body: expect.stringContaining('Session store is unavailable') });
      await expect(service.mutate()).rejects.toThrow('Session store is unavailable');
      expect(fixture.effects).toBe(1);
    } finally { await peer.disconnect(); }
  });
  it('checks the expiry of an admitted service peer and accepts fresh authentication on that same peer', async () => {
    const peer = await client.connect(ws);
    if (!(peer instanceof RemotePeer)) throw new Error('Expected the native Netron peer');
    const credential = await mint({ role: 'service_role' });
    try {
      expect((await peer.runTask('authenticate', { token: credential })).success).toBe(true);
      const service = await peer.queryInterface<SessionFixture>('SessionFixture');
      expect(await service.read()).toBe(0);
      // Expire only the server's admitted authority, without altering timers or the signed token.
      const accepted = [...netron.peers.values()].find(
        (p): p is RemotePeer => p instanceof RemotePeer && p.getAuthContext()?.roles?.[0] === 'service_role',
      );
      const context = accepted?.getAuthContext();
      if (!accepted || !context) throw new Error('Expected an authenticated service session');
      accepted.setAuthContext({ ...context, metadata: { ...context.metadata, expiresAt: Date.now() - 1 } });
      await expect(service.read()).rejects.toThrow('expired');
      const fresh = await mint({ role: 'service_role', renewal: randomUUID() });
      expect((await peer.runTask('authenticate', { token: fresh })).success).toBe(true);
      expect(await service.read()).toBe(0);
      expect(fixture.effects).toBe(0);
    } finally { await peer.disconnect(); }
  });
});
