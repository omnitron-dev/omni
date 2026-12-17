/**
 * A way past the record that nobody could take.
 *
 * A deployment skips an app whose artifact the node already records, and the
 * code said so beside the one escape: «`options.force` deploys anyway, for an
 * operator who has reason to doubt the record». Nothing passed it. Not the
 * CLI, not the RPC, not `ProjectService`, not even `deployToStack` — the one
 * caller of the method that read it.
 *
 * On sample/test, 2026-09-24, the record lied: a deployment stalled after
 * installing three artifacts, the node recorded them, and the retry left three
 * applications on the code they had started with an hour before. The record
 * is now written only once an app comes up on its artifact — which prevents
 * the next one and does not repair this one. `omnitron stack start
 * --reinstall` is the door: every artifact shipped, every app restarted,
 * whatever the node's record says.
 */

import { describe, expect, it, vi } from 'vitest';

// The lease and the master's address have courts of their own.
vi.mock('../../src/services/node-deploy-lease.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/node-deploy-lease.js')>()),
  withNodeLeases: async (_c: unknown, _s: string, _l: unknown, deploy: (leases: unknown) => Promise<unknown>) =>
    deploy({ has: () => true, confirm: async () => {}, unreachable: new Map() }),
}));
vi.mock('../../src/services/master-address.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/master-address.js')>()),
  resolveMasterHost: async () => ({ host: '10.0.0.1', source: 'given' }),
}));

import { ProjectRpcService } from '../../src/services/project.rpc-service.js';
import { ProjectService } from '../../src/services/project.service.js';
import { RemoteDeployer } from '../../src/services/remote-deployer.service.js';
import { InstallationIncomplete } from '../../src/project/remote-release-deployment.js';

const NODE = { host: '10.0.0.9', port: 9700 };
const ECOSYSTEM = { apps: [{ name: 'main', script: 'apps/main/dist/main.js' }] } as never;
// A declared release must pass the real origin validator before the tested node operation.
const RELEASE = {
  id: 'sample-202609241258-00000000', manifestSha256: 'a'.repeat(64),
  files: [{ app: 'main', version: '0.0.1', path: '/nowhere/main.tgz', bytes: 1, inputs: 'i', sha256: 'c'.repeat(64) }],
  manifest: { id: 'sample-202609241258-00000000', builtAt: '2026-09-24T12:58:00Z',
    project: { repo: 'https://example.test/project.git', commit: 'd'.repeat(40) },
    omni: { repo: 'https://example.test/framework.git', commit: 'b'.repeat(40) },
    artifacts: [{ app: 'main', version: '0.0.1', bytes: 1, sha256: 'c'.repeat(64),
      launch: { mode: 'script', file: 'dist/main.js', closureSha256: 'e'.repeat(64) } }],
  },
  staticsDir: null, remoteDefinitions: new Map(),
} as never;

/** A remote start, with every node-facing step answered — what reaches the deployer is the question. */
function remoteStart(infrastructureFailure?: string, refusal?: 'install' | 'migration' | 'different-node') {
  const quiet: any = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => quiet };
  const stateStore: any = { selectProjectsSync: () => [], kvGetSync: () => null, save() {}, load: () => null, get: () => null, set() {} };
  const svc: any = new ProjectService(quiet, { list: () => [], listHandleNames: () => [] } as never, stateStore, {
    secrets: { get: async () => null } as never,
  });
  const asked: Array<Record<string, unknown>> = [];
  svc.registry = { get: () => ({ name: 'sample', path: '/nowhere' }), list: () => [] };
  svc.collectDeclaredServices = async () => ({});
  svc.targetForStackNode = async () => ({ host: NODE.host, username: 'deploy', expectedHostFingerprint: 'fixture' });
  svc.getSlaveConnector = () => ({ addSlave: async () => {}, waitUntilConnected: async () => true, removeSlave: async () => {} });
  svc.provisionNodeInfrastructure = async () => ({ ready: true, detail: 'healthy' });
  svc.readNodeCredentials = async () => ({});
  svc.resolveNodeAppEnv = async () => ({ main: { DATABASE_URL: 'postgres://…/main' } });
  svc.deployer = {
    onProgress: () => () => {},
    // A node with no gateway stack: the maintenance lock finds nothing to hold.
    leaseRunner: () => async () => '',
    provisionSlaveNode: async () => true,
    deployToStack: async (_t: unknown, artifacts: Array<{ app: string }>, _p: string, options: Record<string, unknown>) => {
      asked.push(options);
      if (refusal) return artifacts.map(({ app }) => ({
        app, status: 'failed', node: refusal === 'different-node' ? 'another:9700' : `${NODE.host}:${NODE.port}`,
        ...(refusal !== 'migration' && { installationIncomplete: true }),
      }));
      return artifacts.map((a) => ({ app: a.app, status: 'success', node: `${NODE.host}:${NODE.port}` }));
    },
  };
  const stack = { type: 'remote', apps: ['main'], nodes: [{ ...NODE, nodeId: 'sample-node' }],
    ...(infrastructureFailure && { infrastructure: { redis: { port: 6379 } } }),
  } as never;
  if (infrastructureFailure) svc.provisionNodeInfrastructure = async () => ({ ready: false, detail: infrastructureFailure });
  const release = refusal ? Object.assign({}, RELEASE, { placement: {
    nodeId: 'sample-node', target: { host: NODE.host, fingerprint: 'fixture' }, recheck: vi.fn(),
  } }) : RELEASE;
  return {
    start: (reinstall?: boolean) => svc.startRemoteStack('sample', 'test', stack, ECOSYSTEM, release, reinstall),
    asked,
  };
}

describe('reviewed deployment failures', () => {
  it.each(['install', 'migration', 'different-node'] as const)('checks the stage and the selected recipient (%s)', async refusal => {
    const { start, asked } = remoteStart(undefined, refusal);
    const error: unknown = await start().catch((cause: unknown) => cause);
    expect(asked).toHaveLength(1);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof InstallationIncomplete).toBe(refusal === 'install');
  });
});

describe('`--reinstall`, from the service to the node', () => {
  it('preserves installed applications when an immutable release finds its infrastructure unready', async () => {
    const start = remoteStart('required PostgreSQL is unavailable');
    await expect(start.start()).rejects.toThrow(/before application installation.*required PostgreSQL is unavailable/);
    expect(start.asked).toEqual([]);
  });

  it('asks the deployer to ship past the record when the operator said so', async () => {
    const s = remoteStart();
    await s.start(true);
    expect(s.asked).toHaveLength(1);
    expect(s.asked[0]).toMatchObject({ force: true });
  });

  it('asks nothing of the kind otherwise — the record still spares what it can', async () => {
    const s = remoteStart();
    await s.start();
    expect(s.asked[0]).not.toHaveProperty('force');
  });

  it('is carried by the deployer to every node deployment, where the record is read', async () => {
    const deployer: any = Object.create(RemoteDeployer.prototype);
    const seen: Array<Record<string, unknown> | undefined> = [];
    deployer.logger = { info() {}, warn() {}, error() {}, debug() {} };
    deployer.deployToNode = async (_t: unknown, artifact: { app: string; version: string }, _p: string, options?: Record<string, unknown>) => {
      seen.push(options);
      return { node: 'n', app: artifact.app, version: artifact.version, status: 'failed', duration: 0, error: 'stop here' };
    };
    await deployer.deployToStack([{ host: NODE.host }], [{ app: 'main', version: '0.0.1', path: '/x', size: 1 }], 'sample', { force: true });
    expect(seen).toEqual([expect.objectContaining({ force: true })]);
  });
});

describe('`--reinstall`, from the daemon\'s door to the start', () => {
  it('is handed by the RPC to the service, and only when it was said', async () => {
    const opts: Array<Record<string, unknown> | undefined> = [];
    const rpc: any = Object.create(ProjectRpcService.prototype);
    rpc.projectService = {
      resolveProjectStack: async (scope: unknown) => scope,
      startStack: async (_p: string, _s: string, o?: Record<string, unknown>) => (opts.push(o), { apps: [], config: { type: 'remote' } }),
      withRemoteAppStatuses: async (_p: string, info: unknown) => info,
    };
    await rpc.startStack({ project: 'sample', stack: 'test', release: 'r', reinstall: true });
    await rpc.startStack({ project: 'sample', stack: 'test', release: 'r' });
    expect(opts[0]).toMatchObject({ source: 'operator', release: 'r', reinstall: true });
    expect(opts[1]).not.toHaveProperty('reinstall');
  });

  it('is carried by the service down its positional chain to the run', async () => {
    const quiet: any = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {}, child: () => quiet };
    const svc: any = new ProjectService(quiet, { list: () => [], listHandleNames: () => [] } as never, {
      selectProjectsSync: () => [], kvGetSync: () => null, save() {}, load: () => null, get: () => null, set() {},
    } as never, { secrets: { get: async () => null } as never });
    svc.infrastructurePolicy = () => null;
    const seen: unknown[][] = [];
    svc.runStackStart = async (...args: unknown[]) => (seen.push(args), { apps: [] });
    await svc.startStack('sample', 'test', { release: 'r', reinstall: true });
    // (projectName, stackName, source, allowDirty, releaseId, known, reinstall)
    expect(seen[0]![6]).toBe(true);
  });
});

describe('`omnitron stack start --reinstall` on the command line', () => {
  it('passes the word to the daemon, and only when it was said', async () => {
    const calls: Array<Record<string, unknown>> = [];
    vi.doMock('../../src/daemon/daemon-client.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../src/daemon/daemon-client.js')>()),
      createDaemonClient: () => ({
        service: async () => ({
          startStack: async (data: Record<string, unknown>) => {
            calls.push(data);
            return { name: 'test', project: 'sample', status: 'running', apps: [] };
          },
        }),
        disconnect: async () => undefined,
      }),
    }));
    vi.doMock('../../src/commands/output.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../src/commands/output.js')>();
      const say = () => undefined;
      return { ...actual, emitJson: () => false, emitError: () => true, emitStep: say, emitSuccess: say, emitInfo: say, emitWarn: say };
    });
    try {
      const { stackStartCommand } = await import('../../src/commands/stack.js');
      await stackStartCommand('sample', 'test', { reinstall: true, release: 'r' });
      await stackStartCommand('sample', 'test', { release: 'r' });
    } finally {
      process.exitCode = 0;
      vi.doUnmock('../../src/daemon/daemon-client.js');
      vi.doUnmock('../../src/commands/output.js');
      vi.resetModules();
    }
    expect(calls[0]).toMatchObject({ project: 'sample', stack: 'test', release: 'r', reinstall: true });
    expect(calls[1]).not.toHaveProperty('reinstall');
  });
});
