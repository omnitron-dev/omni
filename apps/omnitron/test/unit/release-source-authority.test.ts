import 'reflect-metadata';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import { Netron } from '@omnitron-dev/titan/netron';
import { AuthenticationManager, AuthorizationManager } from '@omnitron-dev/titan/netron/auth';
import { HttpTransport, type HttpResponseMessage } from '@omnitron-dev/titan/netron/transport/http';
import { WebSocketTransport } from '@omnitron-dev/titan/netron/transport/websocket';
import { UnixSocketTransport } from '@omnitron-dev/titan/netron/transport/unix';
import { createAuthContextWrapper, runWithAuth } from '../../src/services/auth-context.js';

const runner = vi.hoisted(() => vi.fn());
const preview = vi.hoisted(() => vi.fn());
vi.mock('../../src/release/test-preview.js', () => ({ previewReleaseTests: preview }));
vi.mock('../../src/release/build-run.js', async () => ({
  ...await vi.importActual<typeof import('../../src/release/build-run.js')>('../../src/release/build-run.js'),
  runReleaseBuild: runner,
}));
const { ReleaseService } = await import('../../src/services/release.service.js');
const { ReleaseRpcService } = await import('../../src/services/release.rpc-service.js');
const logger = {
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn(),
  child: () => logger, isLevelEnabled: () => false,
} as unknown as ILogger;
const source = { repository: 'https://forge.example/platform/omni.git', ref: 'refs/heads/stable' };
const request = { project: 'sample', frameworkSource: source };
const envRequest = { project: 'sample', env: { GIT_SSH_COMMAND: 'private-helper-value', TEST_DATABASE__PORT: '45432' } };
const actor = (role = 'admin') => ({ userId: 'alice', roles: [role], permissions: [], metadata: { sessionId: 'session' } });

function fixture() {
  const releases = new ReleaseService(logger);
  const auth = { validateSession: vi.fn(async (): Promise<{ id: string; role: string } | null> => ({ id: 'alice', role: 'admin' })) };
  const audit = { record: vi.fn(async () => {}) };
  const rpc = new ReleaseRpcService(releases, audit as never, undefined, auth as never);
  return { releases, auth, audit, rpc };
}

beforeEach(() => { vi.clearAllMocks(); runner.mockImplementation(() => new Promise(() => {})); });
const connections: Netron[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const connection of connections.splice(0).reverse()) await connection.stop();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function transportFixture(protocol: 'http' | 'ws') {
  const f = fixture();
  const server = new Netron(logger, { id: `source-server-${crypto.randomUUID()}` });
  connections.push(server);
  server.configureAuth(new AuthenticationManager(logger, {
    authenticate: async () => { throw Error('token required'); },
    validateToken: async (token) => {
      if (!['admin', 'operator', 'viewer'].includes(token)) throw Error('invalid token');
      return actor(token);
    },
  }), new AuthorizationManager(logger));
  const transport = () => protocol === 'http' ? new HttpTransport() : new WebSocketTransport();
  server.registerTransport(protocol, transport);
  server.registerTransportServer(protocol, { name: 'source-test', options: {
    host: '127.0.0.1', port: 0, invocationWrapper: createAuthContextWrapper(),
  } });
  await server.start();
  await server.peer.exposeService(f.rpc);
  const port = server.transportServers.get(protocol)!.port!;
  expect(port).toBeGreaterThan(0);
  const invoke = async (role: string, input: Parameters<InstanceType<typeof ReleaseRpcService>['build']>[0] = request) => {
    if (protocol === 'http') {
      const response = await fetch(`http://127.0.0.1:${port}/netron/invoke`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${role}` },
        body: JSON.stringify({ id: crypto.randomUUID(), service: 'OmnitronRelease', method: 'build', input: [input] }),
      });
      const body = await response.json() as HttpResponseMessage;
      if (!response.ok || !body.success) throw Error(body.error?.message ?? 'RPC refused');
      return body.data;
    }
    const client = new Netron(logger, { id: `source-client-${crypto.randomUUID()}` });
    connections.push(client);
    client.registerTransport('ws', () => new WebSocketTransport());
    await client.start();
    const peer = await client.connect(`ws://127.0.0.1:${port}`);
    if (!('runTask' in peer)) throw Error('Expected the Netron WebSocket peer');
    await peer.runTask('authenticate', { token: role });
    const service = await peer.queryInterface<Pick<InstanceType<typeof ReleaseRpcService>, 'build'>>('OmnitronRelease');
    return service.build(input);
  };
  return { ...f, invoke };
}

describe('release source authority before build admission', () => {
  it.each(['viewer', 'operator'])('refuses an override from %s before records, audit or execution', async (role) => {
    const f = fixture();
    await expect(runWithAuth(actor(role), () => f.rpc.build(request))).rejects.toThrow(/admin/i);
    expect(f.releases.builds()).toEqual([]);
    expect(f.audit.record).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
  });

  it.each([null, { id: 'alice', role: 'operator' }, { id: 'other', role: 'admin' }])('revalidates current human authority (%j)', async (user) => {
    const f = fixture();
    f.auth.validateSession.mockResolvedValue(user);
    await expect(runWithAuth(actor(), () => f.rpc.build(request))).rejects.toThrow();
    expect(f.releases.builds()).toEqual([]);
    expect(f.audit.record).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
  });

  it('refuses missing authentication and missing authority service', async () => {
    const f = fixture();
    await expect(f.rpc.build(request)).rejects.toThrow();
    const missingAuth = new ReleaseRpcService(f.releases, f.audit as never);
    await expect(runWithAuth(actor(), () => missingAuth.build(request))).rejects.toThrow(/administrator/);
    expect(f.releases.builds()).toEqual([]);
    expect(f.audit.record).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
  });

  it('preserves an operator build using the project source selection', async () => {
    const f = fixture();
    const record = await runWithAuth(actor('operator'), () => f.rpc.build({ project: 'sample' }));
    expect(record.request).toEqual({ project: 'sample', tests: 'none' });
    expect(record.requestedBy).toBe('alice');
    expect(runner).toHaveBeenCalledOnce();
    expect(runner).toHaveBeenCalledWith('sample', expect.objectContaining({ tests: 'none' }), expect.any(Function));
    expect(f.auth.validateSession).not.toHaveBeenCalled();
    expect(f.audit.record).toHaveBeenCalledOnce();
  });

  it('previews only registered committed inputs and never creates a job', async () => {
    const f = fixture(), projects = {
      resolveProjectStack: vi.fn(async () => ({ project: 'sample--site', stack: 'live' })),
      projectConfigurations: vi.fn(() => [{ name: 'sample--site', path: '/registered/site' }]),
    };
    const rpc = new ReleaseRpcService(f.releases, f.audit as never, projects as never, f.auth as never);
    const request = { project: 'sample', forStack: 'site/live', tests: 'none' as const };
    const result = { testPlan: { mode: 'none', selected: ['build'], omitted: ['unit:web'] } };
    preview.mockResolvedValueOnce(result);
    expect((await rpc.preflight()).testPreview).toBe(1);
    await expect(rpc.previewTests(request)).resolves.toEqual(result);
    expect(preview).toHaveBeenCalledWith('/registered/site', { project: 'sample--site', forStack: 'live', tests: 'none' });
    await expect(rpc.previewTests({ ...request, path: '/other' } as never)).rejects.toThrow(/only/);
    await expect(rpc.previewTests({ ...request, testBase: 'HEAD' })).rejects.toThrow(/SHA/);
    projects.projectConfigurations.mockReturnValue([]);
    await expect(rpc.previewTests(request)).rejects.toThrow(/registered/);
    expect(preview).toHaveBeenCalledTimes(1);
    expect(runner).not.toHaveBeenCalled();
    expect(f.audit.record).not.toHaveBeenCalled();
  });

  it('resolves imported stack identity and pins the selected release before queueing an affected build', async () => {
    const f = fixture(), id = 'previous', manifestSha256 = 'd'.repeat(64), testBase = 'e'.repeat(40);
    const projects = {
      resolveProjectStack: vi.fn(async () => ({ project: 'sample--site', stack: 'live' })),
      getStack: vi.fn(() => ({ selectedRelease: { id, manifestSha256 } })),
      projectConfigurations: vi.fn(),
    };
    vi.spyOn(f.releases, 'testBaseline').mockReturnValue({ id, manifestSha256, manifest: { id, project: { commit: testBase } } } as never);
    const rpc = new ReleaseRpcService(f.releases, f.audit as never, projects as never, f.auth as never);
    const scope = { project: 'sample', stack: 'site/live' };
    const job = await runWithAuth(actor('operator'), () => rpc.build({ project: scope.project, forStack: scope.stack, tests: 'affected' }));
    expect(job.request).toEqual({ project: 'sample--site', forStack: 'live', tests: 'affected', testBase });
    expect(runner).toHaveBeenCalledWith('sample--site', expect.objectContaining({ forStack: 'live', tests: 'affected', testBase }), expect.any(Function));
    expect(f.audit.record).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ tests: 'affected', testBase }) }));
    expect(await rpc.builds(scope)).toEqual([job]);
    expect((await rpc.preflight()).testSelection).toBe(1);
  });

  it('does not queue a partial selection with an unverified default baseline', async () => {
    const f = fixture();
    await expect(f.rpc.build({ project: 'sample', tests: 'affected' })).rejects.toThrow(/test-base/);
    expect(runner).not.toHaveBeenCalled();
    expect(f.releases.builds()).toEqual([]);
    expect(f.audit.record).not.toHaveBeenCalled();
  });

  it('treats an explicit empty environment object as no override', async () => {
    const f = fixture();
    await runWithAuth(actor('operator'), () => f.rpc.build({ project: 'sample', env: {} }));
    expect(runner).toHaveBeenCalledOnce();
    expect(f.auth.validateSession).not.toHaveBeenCalled();
    expect(f.audit.record).toHaveBeenCalledOnce();
  });

  it.each([
    { TEST_DATABASE__PORT: '45432' },
    { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.sshCommand', GIT_CONFIG_VALUE_0: 'private-helper-value' },
  ])('requires administrator admission for every nonempty environment, regardless of variable name', async (env) => {
    const f = fixture();
    await expect(runWithAuth(actor('operator'), () => f.rpc.build({ project: 'sample', env }))).rejects.toThrow(/admin/i);
    expect(f.releases.builds()).toEqual([]);
    expect(f.audit.record).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
  });

  it.each([null, [], '', 1, { TEST_PORT: 123 }, { NODE_OPTIONS: 'private-value' }, new Date(0)])(
    'rejects malformed or prohibited environment before admission (%j)', async (env) => {
      const f = fixture();
      await expect(runWithAuth(actor(), () => f.rpc.build({ project: 'sample', env: env as never }))).rejects.toThrow();
      expect(f.auth.validateSession).not.toHaveBeenCalled();
      expect(f.audit.record).not.toHaveBeenCalled();
      expect(f.releases.builds()).toEqual([]);
      expect(runner).not.toHaveBeenCalled();
    },
  );

  it('records only environment names, freezing the admitted values before asynchronous audit', async () => {
    const f = fixture();
    const env = { GIT_SSH_COMMAND: 'private-helper-value', TEST_PORT: '45432' };
    f.audit.record.mockImplementationOnce(async () => { env.TEST_PORT = '1'; });
    const record = await runWithAuth(actor(), () => f.rpc.build({ project: 'sample', env }));
    expect(f.audit.record).toHaveBeenNthCalledWith(1, {
      action: 'release.build.requested', resourceType: 'release', details: { project: 'sample', envKeys: 'GIT_SSH_COMMAND,TEST_PORT' },
    }, true);
    expect(record.request.envKeys).toEqual(['GIT_SSH_COMMAND', 'TEST_PORT']);
    expect(JSON.stringify(f.audit.record.mock.calls)).not.toContain('private-helper-value');
    expect(JSON.stringify(f.releases.builds())).not.toContain('private-helper-value');
    expect(runner.mock.calls[0]?.[1].env).toEqual({ GIT_SSH_COMMAND: 'private-helper-value', TEST_PORT: '45432' });
    expect(Object.isFrozen(runner.mock.calls[0]?.[1].env)).toBe(true);
  });

  it('records a required normalized intent before admitting an administrator build', async () => {
    const f = fixture();
    f.audit.record.mockImplementation(async () => {
      if (f.audit.record.mock.calls.length === 1) {
        expect(f.releases.builds()).toEqual([]);
        expect(runner).not.toHaveBeenCalled();
      }
    });
    const record = await runWithAuth(actor(), () => f.rpc.build(request));
    expect(f.audit.record).toHaveBeenNthCalledWith(1, {
      action: 'release.build.requested', resourceType: 'release', details: { project: 'sample', frameworkSource: source },
    }, true);
    expect(f.auth.validateSession).toHaveBeenCalledWith('session');
    expect(record.request.frameworkSource).toEqual(source);
    expect(Object.isFrozen(record.request.frameworkSource)).toBe(true);
    expect(runner).toHaveBeenCalledOnce();
  });

  it('accepts the existing trusted Unix administrator identity contract', async () => {
    const f = fixture();
    const local = { userId: 'omnitron-local', roles: ['admin'], permissions: [], metadata: { source: 'local-unix-socket' } };
    const record = await runWithAuth(local, () => f.rpc.build(request));
    expect(record.requestedBy).toBe('omnitron-local');
    expect(f.auth.validateSession).not.toHaveBeenCalled();
    expect(runner).toHaveBeenCalledOnce();
  });

  it('does not start when administrator access is revoked during the audit write', async () => {
    const f = fixture();
    f.audit.record.mockImplementationOnce(async () => {
      f.auth.validateSession.mockResolvedValue({ id: 'alice', role: 'operator' });
    });
    await expect(runWithAuth(actor(), () => f.rpc.build(request))).rejects.toThrow();
    expect(f.audit.record).toHaveBeenCalledOnce();
    expect(f.releases.builds()).toEqual([]);
    expect(runner).not.toHaveBeenCalled();
  });

  it('refuses an override if the required audit cannot be stored', async () => {
    const f = fixture();
    f.audit.record.mockRejectedValueOnce(Error('audit unavailable'));
    await expect(runWithAuth(actor(), () => f.rpc.build(request))).rejects.toThrow('audit unavailable');
    expect(f.releases.builds()).toEqual([]);
    expect(runner).not.toHaveBeenCalled();
    const withoutAudit = new ReleaseRpcService(f.releases, undefined, undefined, f.auth as never);
    await expect(runWithAuth(actor(), () => withoutAudit.build(request))).rejects.toThrow(/Audit storage/);
    expect(f.releases.builds()).toEqual([]);
    expect(runner).not.toHaveBeenCalled();
  });

  it('rejects credentials before any audit or build record without echoing them', async () => {
    const f = fixture();
    await expect(runWithAuth(actor(), () => f.rpc.build({ project: 'sample', frameworkSource: { repository: 'https://private-token@forge.example/omni.git' } })))
      .rejects.not.toThrow('private-token');
    expect(f.audit.record).not.toHaveBeenCalled();
    expect(f.auth.validateSession).not.toHaveBeenCalled();
    expect(f.releases.builds()).toEqual([]);
    expect(runner).not.toHaveBeenCalled();
  });
});

it('carries the local administrator over an actual private Netron Unix socket', async () => {
  const f = fixture();
  const directory = await mkdtemp(path.join(tmpdir(), 'release-source-'));
  directories.push(directory);
  const socket = path.join(directory, 'console.sock');
  const server = new Netron(logger, { id: 'source-unix-server' });
  connections.push(server);
  server.registerTransport('unix', () => new UnixSocketTransport());
  server.registerTransportServer('unix', { name: 'local', options: {
    path: socket, mode: 0o600, invocationWrapper: createAuthContextWrapper(),
  } });
  server.setTransportAuthContext('unix', {
    userId: 'omnitron-local', roles: ['admin'], permissions: [], metadata: { source: 'local-unix-socket' },
  });
  await server.start();
  await server.peer.exposeService(f.rpc);
  const client = new Netron(logger, { id: 'source-unix-client' });
  connections.push(client);
  client.registerTransport('unix', () => new UnixSocketTransport());
  await client.start();
  const peer = await client.connect(`unix://${socket}`);
  const service = await peer.queryInterface<Pick<InstanceType<typeof ReleaseRpcService>, 'build'>>('OmnitronRelease');
  const record = await service.build(request);
  expect(record.requestedBy).toBe('omnitron-local');
  expect(f.auth.validateSession).not.toHaveBeenCalled();
  expect(runner).toHaveBeenCalledOnce();
});

describe.each(['http', 'ws'] as const)('build override authority over real Netron %s', (protocol) => {
  it('allows an operator build with only registered project defaults', async () => {
    const f = await transportFixture(protocol);
    const record = await f.invoke('operator', { project: 'sample' });
    expect(record.request).toEqual({ project: 'sample', tests: 'none' });
    expect(runner).toHaveBeenCalledOnce();
  });

  describe.each([['source', request], ['environment', envRequest]] as const)('%s override', (_kind, override) => {
    it('denies viewer/operator overrides and permits a validated administrator', async () => {
      const f = await transportFixture(protocol);
      for (const role of ['viewer', 'operator']) {
        await expect(f.invoke(role, override)).rejects.toThrow();
        expect(f.releases.builds()).toEqual([]);
        expect(f.audit.record).not.toHaveBeenCalled();
        expect(runner).not.toHaveBeenCalled();
      }
      const record = await f.invoke('admin', override);
      expect(record.request).toMatchObject('frameworkSource' in override
        ? { frameworkSource: source } : { envKeys: ['GIT_SSH_COMMAND', 'TEST_DATABASE__PORT'] });
      expect(JSON.stringify(f.audit.record.mock.calls)).not.toContain('private-helper-value');
      expect(runner).toHaveBeenCalledOnce();
    });

    it('refuses an admitted admin transport token after session demotion', async () => {
      const f = await transportFixture(protocol);
      f.auth.validateSession.mockResolvedValue({ id: 'alice', role: 'operator' });
      await expect(f.invoke('admin', override)).rejects.toThrow();
      expect(f.releases.builds()).toEqual([]);
      expect(f.audit.record).not.toHaveBeenCalled();
      expect(runner).not.toHaveBeenCalled();
    });

    it('refuses an administrator when the required audit write fails', async () => {
      const f = await transportFixture(protocol);
      f.audit.record.mockRejectedValueOnce(Error('audit unavailable'));
      await expect(f.invoke('admin', override)).rejects.toThrow(/audit unavailable/);
      expect(f.releases.builds()).toEqual([]);
      expect(runner).not.toHaveBeenCalled();
    });
  });
});
