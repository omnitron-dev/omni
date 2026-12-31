import type { RemoteDeployer } from '../../src/services/remote-deployer.service.js';
import type { AuditService } from '../../src/services/audit.service.js';
/**
 * A deployment that shipped five of six and called it started.
 *
 * Measured on `sample/test`, 2026-09-21, from the daemon log:
 *
 *     15:16:45  Starting remote stack — deploying to slave daemons
 *     15:17:27  [ERROR] Build failed for main (exit 2)
 *     15:17:27  artifacts: [storage, quotes, payments, messaging, geo]
 *     15:19:02  Stack started
 *
 * `main` — the app the other five talk to — did not compile, the five that
 * did were delivered, and the caller logged `Stack started`. `omnitron stack
 * status sample test` then answered `6/6 online`, which is true and useless:
 * the node daemon is restarted unconditionally on every deployment and
 * auto-starts whatever its config still lists, so `main` came back on the
 * artifact from the PREVIOUS cycle. The only visible trace was a minute of
 * difference in uptime. Earlier the same day three of six failed and the
 * deployment went out with three.
 *
 * A partial deployment is worse than none — the apps that landed are newer
 * than the ones that did not, and nothing on the node says which is which.
 *
 * The second half of the file is about the other question an operator asks
 * afterwards. `omnitron audit` knew about ONE deployment of that stack in
 * twenty-four hours; the daemon log knew about eight. The seven it missed
 * were the boot resume and the reconciler, which call `startStack` directly
 * and so never reached the RPC method that wrote the row.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { tmpdir } from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { vaultStore } from '../helpers/vault-store.js';
import { ProjectService } from '../../src/services/project.service.js';

const buildAll = vi.fn();
vi.mock('../../src/project/artifact-builder.js', () => ({
  ArtifactBuilder: class {
    buildAll = (...args: unknown[]) => buildAll(...args);
  },
}));

const APPS = ['main', 'storage', 'quotes', 'payments', 'messaging', 'geo'];
const built = (names: string[]) => names.map((app) => ({ app, version: '0.0.1' }));

/** A node that grants its deploy lease, renews it, and takes it back. */
const grantingLease = async (script: string) =>
  script.includes("echo 'ACQUIRED'") ? 'ACQUIRED\n' : script.includes("echo 'RENEWED'") ? 'RENEWED\n' : 'RELEASED\n';

/** A service with just the collaborators `startRemoteStack` reaches. */
function remoteStackService(deployToStack: RemoteDeployer['deployToStack'] = vi.fn(async () => [])) {
  const svc: any = Object.create(ProjectService.prototype);
  Object.assign(svc, {
    daemonStateStore: vaultStore(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    registry: { get: () => ({ name: 'sample', path: '/tmp/sample' }), list: () => [] },
    deployer: {
      deployToStack,
      onProgress: () => () => {},
      provisionSlaveNode: vi.fn(async () => true),
      leaseRunner: () => grantingLease,
    },
    // The node, asked for the credentials it generated, runs none of these
    // services — true of a stack that declares no infrastructure. The court
    // passed without an answer only because a failed read was waved through;
    // a read that fails now stops the deployment
    // (apps-configured-with-passwords-the-node-never-had).
    getSlaveConnector: () => ({ addSlave: vi.fn(async () => {}), invokeOnSlave: vi.fn(async () => null) }),
    collectDeclaredServices: vi.fn(async () => ({})),
    resolveStackApps: () => APPS.map((name) => ({ name, script: `apps/${name}/dist/main.js` })),
    provisionNode: vi.fn(async () => true),
    emit: vi.fn(),
  });
  return svc;
}

const REMOTE = {
  type: 'remote' as const,
  nodes: [{ host: '203.0.113.185', port: 9700, label: 'test' }],
  apps: 'all' as const,
};

describe('a build that failed stops the deployment', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses, and names the apps that did not build', async () => {
    buildAll.mockResolvedValue({
      built: built(APPS.filter((a) => a !== 'main')),
      failed: [{ app: 'main', error: 'exit 2: TS2416 …' }],
    });
    const deployToStack = vi.fn<RemoteDeployer['deployToStack']>(async () => []);
    const svc = remoteStackService(deployToStack);

    await expect(svc.startRemoteStack('sample', 'test', REMOTE, {})).rejects.toThrow(/main/);
    // The claim is not that it threw — it is that NOTHING was sent. A
    // deployment that refuses after delivering five has not refused.
    expect(deployToStack).not.toHaveBeenCalled();
  });

  it('says how many of how many, because three of six also happened', async () => {
    buildAll.mockResolvedValue({
      built: built(['quotes', 'messaging', 'geo']),
      failed: ['main', 'storage', 'payments'].map((app) => ({ app, error: 'exit 2' })),
    });
    const svc = remoteStackService();
    await expect(svc.startRemoteStack('sample', 'test', REMOTE, {})).rejects.toThrow(
      /3 of 6 artifact\(s\) failed to build/
    );
  });

  it('deploys when every artifact built', async () => {
    // The control. Without it a method that threw unconditionally would pass
    // both tests above.
    buildAll.mockResolvedValue({ built: built(APPS), failed: [] });
    const deployToStack = vi.fn<RemoteDeployer['deployToStack']>(async () => APPS.map((app) => ({ app, node: 'node', version: '0.0.1', duration: 0, status: 'success' })));
    const svc = remoteStackService(deployToStack);

    await svc.startRemoteStack('sample', 'test', REMOTE, {});
    expect(deployToStack).toHaveBeenCalledTimes(1);
    expect(deployToStack.mock.calls[0]![1]).toHaveLength(6);
  });

  it('refuses when the artifacts built and some did not land', async () => {
    // The other half of the same invariant: delivering four of six leaves
    // exactly the split state the refusal above exists to prevent, and it
    // was a WARN under a `Stack started` that followed regardless.
    buildAll.mockResolvedValue({ built: built(APPS), failed: [] });
    const deployToStack = vi.fn<RemoteDeployer['deployToStack']>(async () =>
      APPS.map((app) => ({ app, node: 'node', version: '0.0.1', duration: 0, status: app === 'main' || app === 'geo' ? 'failed' : 'success' }))
    );
    const svc = remoteStackService(deployToStack);

    await expect(svc.startRemoteStack('sample', 'test', REMOTE, {})).rejects.toThrow(
      /failed for 2 of 6 app\(s\): main, geo/
    );
  });
});

describe('deployment admission between remote steps', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    buildAll.mockResolvedValue({ built: built(APPS), failed: [] });
  });

  it.each([0, 1])('refuses a held recipient on admission or after waiting for leases (%i)', async (openReads) => {
    const svc = remoteStackService();
    let calls = 0;
    svc.setPlacementFleet({
      listDrainingEndpoints: async () => calls++ < openReads ? [] : [{ address: REMOTE.nodes[0]!.host, port: 9700 }],
    });
    await expect(svc.startRemoteStack('sample', 'test', REMOTE, {})).rejects.toThrow(/draining/);
    expect(buildAll).toHaveBeenCalledTimes(openReads);
    expect(svc.deployer.provisionSlaveNode).not.toHaveBeenCalled();
    expect(svc.deployer.deployToStack).not.toHaveBeenCalled();
  });

  function twoNodes(failure?: number) {
    const deploy = vi.fn<RemoteDeployer['deployToStack']>(async ([target]) => APPS.map(app => ({
      app, node: target!.host + ':9700', version: '1', duration: 0, status: 'success',
    })));
    const svc = remoteStackService(deploy);
    const nodes = ['a', 'b'].map((nodeId, i) => ({ nodeId, host: '192.0.2.' + (10 + i), port: 9700 }));
    const stack = {
      ...REMOTE, type: 'cluster', nodes,
      capacity: { apps: APPS, peakConnections: 10, peakRequestsPerSecond: 1,
        connectionsPerNode: 25, requestsPerSecondPerNode: 5, headroomPercent: 20, reserveNodes: 1 },
    };
    svc.targetForStackNode = async (node: typeof nodes[number]) => ({ host: node.host, daemonPort: node.port });
    svc.daemonStateStore.selectNodesSync = () => nodes.map(n => ({ ...n, id: n.nodeId }));
    svc.getStack = () => ({ type: 'cluster', config: stack });
    svc.withRemoteAppStatuses = vi.fn(async () => {
      const observedAt = new Date().toISOString();
      const placements = nodes.map(n => ({
        observedAt, nodeKey: n.host + ':9700', appsObserved: true, infrastructureObserved: true,
        errors: [], infrastructure: { ready: true },
        apps: APPS.map(name => ({ name, expected: true, process: { status: 'online', generation: n.nodeId + name } })),
      }));
      const apps = placements.flatMap((p, i) => p.apps.map(a => ({
        name: a.name, node: p.nodeKey, generation: a.process.generation,
        status: failure === i + 1 && deploy.mock.calls.length >= failure ? 'unhealthy' : 'healthy',
      })));
      return { config: stack, placements, health: { observedAt, apps } };
    });
    return { start: () => svc.startRemoteStack('sample', 'test', stack, {}), deploy, svc, stack };
  }

  it.each(['lease', 'provision', 'infrastructure', 'receipt', 'confirmed', 'independent'])(
    'guards a shared migration before other recipients without a capacity policy (%s)', async step => {
      const address = await import('../../src/services/master-address.js');
      const resolve = vi.spyOn(address, 'resolveMasterHost').mockResolvedValue({ host: '192.0.2.1', source: 'advertiseHost' });
      try {
        const { svc, deploy, stack } = twoNodes();
        const [reader, owner] = stack.nodes;
        const config = { ...stack, capacity: undefined, nodes: [
          { ...reader, apps: APPS.slice(1) }, { ...owner, apps: ['main'] },
        ] };
        if (step !== 'independent') svc.collectDeclaredServices.mockResolvedValue({
          sql: { _preset: 'postgres', _presetConfig: { databases: { sample: { migrate: {
            app: 'main', config: 'schema.ts', releaseConfig: 'schema.js',
          } } } } },
        });
        svc.holdForDeployment = vi.fn(async () => null);
        svc.provisionNodeInfrastructure = vi.fn(async () => ({ ready: step !== 'infrastructure', detail: 'not ready' }));
        svc.resolveNodeAppEnv = async () => ({});
        svc.deployer.leaseRunner = (target: { host: string }) => async (command: string) => {
          if (step === 'lease' && target.host === owner!.host) throw Error('unavailable');
          return grantingLease(command);
        };
        if (step === 'provision' || step === 'independent') svc.deployer.provisionSlaveNode.mockResolvedValueOnce(false);
        deploy.mockImplementation(async ([target], files) => files.map(file => ({
          app: file.app, node: target!.host + ':9700', version: '1', duration: 0, status: 'success',
          ...(step === 'confirmed' && file.app === 'main' && { migrationsVerified: true as const }),
        })));
        const run = svc.startRemoteStack('sample', 'test', config, {});
        if (step === 'confirmed') {
          await expect(run).resolves.toMatchObject({ reached: 2 });
          expect(deploy.mock.calls.map(([targets]) => targets[0]!.host)).toEqual([owner!.host, reader!.host]);
          expect(deploy.mock.calls.map(call => call[3]?.migrations?.length)).toEqual([1, 0]);
        } else if (step === 'independent') {
          await expect(run).resolves.toMatchObject({ reached: 1, skipped: [reader!.host + ':9700'] });
          expect(deploy).toHaveBeenCalledOnce();
        } else {
          await expect(run).rejects.toThrow(/migration owner|provisioning unconfirmed|not ready/i);
          expect(deploy).toHaveBeenCalledTimes(step === 'receipt' ? 1 : 0);
          expect(svc.deployer.provisionSlaveNode).toHaveBeenCalledTimes(step === 'lease' ? 0 : 1);
        }
      } finally { resolve.mockRestore(); }
    });

  describe('maintenance release during rollout', () => {
    const id = 'sample-202609241258-00000000';
    const artifacts = built(APPS).map(file => ({
      ...file, bytes: 1, sha256: 'c'.repeat(64),
      launch: { mode: 'script', file: 'dist/main.js', closureSha256: 'e'.repeat(64) },
    }));
    const release = {
      id, manifestSha256: 'a'.repeat(64), remoteDefinitions: new Map(),
      files: artifacts.map(file => ({ ...file, path: `/nowhere/${file.app}.tgz`, inputs: 'i' })),
      manifest: {
        id, builtAt: '2026-09-24T12:58:00Z', artifacts,
        project: { repo: 'https://example.test/project.git', commit: 'd'.repeat(40) },
        omni: { repo: 'https://example.test/framework.git', commit: 'b'.repeat(40) },
      },
    };

    it.each(['provision', 'delivery', 'lease'])('stops a release without a capacity policy on missing %s confirmation', async step => {
      const address = await import('../../src/services/master-address.js');
      const resolve = vi.spyOn(address, 'resolveMasterHost').mockResolvedValue({ host: '192.0.2.1', source: 'advertiseHost' });
      try {
        const { svc, deploy, stack } = twoNodes();
        const config = { ...stack, capacity: undefined, settings: { maintenance: { noticeSeconds: 0 } } };
        if (step === 'provision') svc.deployer.provisionSlaveNode.mockResolvedValueOnce(false);
        if (step === 'delivery') deploy.mockResolvedValueOnce([]);
        if (step === 'lease') svc.deployer.leaseRunner = () => async (script: string) => {
          if (script.startsWith('docker ps')) return 'sample-test-gateway\nsample-test-redis\n';
          if (script.includes('EVAL')) {
            expect(script).toContain('Deployment lease was lost before remote execution');
            throw Error('node lease lost');
          }
          return grantingLease(script);
        };
        const error = step === 'lease' ? /node lease lost/ : step === 'delivery' ? /incomplete application delivery/ : /provisioning unconfirmed/;
        await expect(svc.startRemoteStack('sample', 'test', config, {}, release)).rejects.toThrow(error);
        expect(svc.deployer.provisionSlaveNode).toHaveBeenCalledTimes(step === 'lease' ? 0 : 1);
        expect(deploy).toHaveBeenCalledTimes(step === 'delivery' ? 1 : 0);
      } finally {
        resolve.mockRestore();
      }
    });

    for (const profile of ['release', 'release and capacity', 'capacity']) {
      it.each([
        { failed: [], reason: 'maintenance release is unconfirmed — check the gateway before continuing' },
        { failed: ['/ready'], reason: 'the platform did not answer through the gateway (/ready) — ' +
          'it stays in maintenance until the lock expires, or `omnitron stack maintenance … off`' },
      ])(`stops ${profile} before mesh join and the next recipient on $reason`, async ({ failed, reason }) => {
        const address = await import('../../src/services/master-address.js');
        const resolve = vi.spyOn(address, 'resolveMasterHost').mockResolvedValue({ host: '192.0.2.1', source: 'advertiseHost' });
        try {
          const { svc, deploy, stack } = twoNodes();
          const { capacity, ...plain } = stack;
          const config = profile === 'release' ? plain : { ...plain, capacity };
          const connector = svc.getSlaveConnector();
          svc.getSlaveConnector = () => connector;
          const liftWhenAnswering = vi.fn(async () => ({ lifted: false, reason: failed.length ? 'probe-failed' : 'release-unconfirmed', heldMs: 7, failed }));
          const lift = vi.fn(async () => {});
          svc.holdForDeployment = vi.fn(async () => ({ liftWhenAnswering, lift }));

          const run = svc.startRemoteStack('sample', 'test', config, {}, profile === 'capacity' ? undefined : release);
          const first = stack.nodes[0]!;
          await expect(run).rejects.toThrow(new Error(`Rollout paused: ${first.host}:${first.port}: ${reason}`));
          expect(buildAll).toHaveBeenCalledTimes(profile === 'capacity' ? 1 : 0);
          expect(svc.deployer.provisionSlaveNode).toHaveBeenCalledOnce();
          expect(svc.holdForDeployment).toHaveBeenCalledOnce();
          expect(deploy).toHaveBeenCalledOnce();
          expect(deploy.mock.calls[0]![0].map(target => target.host)).toEqual([first.host]);
          expect(liftWhenAnswering).toHaveBeenCalledOnce();
          expect(lift).not.toHaveBeenCalled();
          expect(connector.addSlave).not.toHaveBeenCalled();
          expect(svc.withRemoteAppStatuses).toHaveBeenCalledTimes(profile === 'release' ? 0 : 2);
        } finally {
          resolve.mockRestore();
        }
      });
    }
  });

  it.each([1, 2])('verifies replica %i before continuing or reporting success', async (failure) => {
    const { start, deploy, svc } = twoNodes(failure);
    await expect(start()).rejects.toThrow(/readiness after deployment/);
    expect(deploy).toHaveBeenCalledTimes(failure);
    expect(svc.deployer.provisionSlaveNode).toHaveBeenCalledTimes(failure);
  });

  it('refuses an empty delivery receipt even with two healthy old generations', async () => {
    const { start, deploy } = twoNodes();
    deploy.mockResolvedValueOnce([]);
    await expect(start()).rejects.toThrow(/incomplete application delivery/);
    expect(deploy).toHaveBeenCalledTimes(1);
  });

  it('finishes only when both replicas recover', async () => {
    const { start, deploy, svc } = twoNodes();
    await expect(start()).resolves.toMatchObject({ nodes: 2, reached: 2, skipped: [] });
    expect(deploy).toHaveBeenCalledTimes(2);
    expect(svc.withRemoteAppStatuses).toHaveBeenCalledTimes(4);
  });
});

describe('every start is recorded, and says who asked', () => {
  const record = vi.fn<AuditService['record']>(async () => {});

  function startableService() {
    const svc: any = Object.create(ProjectService.prototype);
    Object.assign(svc, {
      daemonStateStore: vaultStore(),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      audit: { record },
      // `startStackOnce` asks the registry where the project is, to ask git
      // whether its tree is the commit it claims. A local stack is exempt
      // from the refusal, and this one is local — what the fixture owes is
      // the lookup, not a repository.
      registry: { get: () => ({ name: 'sample', path: tmpdir() }), list: () => [] },
      localSelection: () => ({ read: () => ({ revision: 0, release: null }) }),
      stackStates: new Map(),
      orchestrator: {
        inspectStackExecution: vi.fn(async (scope: { project: string; stack: string }) => ({ ...scope, revision: 0, phase: 'running', apps: [] })),
        enableStackExecution: vi.fn(async () => {}),
      },
    startsInFlight: new Map(),
    infrastructurePolicy: () => null,
    stopsInFlight: new Map(),
    assertStackMutable: vi.fn(),
    markPriorStopSuperseded: vi.fn(),
    rememberStackTargets: vi.fn(),
      loadProjectConfig: vi.fn(async () => ({ apps: [{ name: 'main', script: 'main.js' }] })),
      resolveStacks: () => ({ test: { type: 'local', apps: 'all' } }),
      startLocalStack: vi.fn(async () => {}),
      updateEnabledStacks: vi.fn(),
      toStackInfo: () => ({ name: 'test', type: 'local', apps: [{ name: 'main', status: 'online' }] }),
      emit: vi.fn(),
    });
    return svc;
  }

  beforeEach(() => vi.clearAllMocks());

  it('records the reconciler, which is the caller the trail was missing', async () => {
    const svc = startableService();
    await svc.startStack('sample', 'test', { source: 'auto-resume' });

    expect(record).toHaveBeenCalledTimes(1);
    const row = record.mock.calls[0]![0] as any;
    expect(row.action).toBe('stack.start');
    expect(row.resourceId).toBe('sample/test');
    expect(row.details.source).toBe('auto-resume');
  });

  it.each(['operator', 'boot', 'auto-resume'] as const)('records a %s start', async (source) => {
    const svc = startableService();
    await svc.startStack('sample', 'test', { source });
    expect((record.mock.calls[0]![0] as any).details.source).toBe(source);
  });

  it('says `unknown` rather than attributing an unlabelled caller to a person', async () => {
    const svc = startableService();
    await svc.startStack('sample', 'test');
    expect((record.mock.calls[0]![0] as any).details.source).toBe('unknown');
  });

  it('records a failed start as a failure, never as a deployment', async () => {
    // A trail that lists attempts as deployments is a different lie from the
    // one this fixes — which is why this used to record nothing at all, and
    // that was a lie too: 178 rows on the master and not one failure, while
    // the log held eight operator starts that threw. The row now says how it
    // ended, under an action no reader takes for a deployment. Driven in full
    // in `a-start-that-failed-left-no-row.test.ts`.
    const svc = startableService();
    svc.startLocalStack = vi.fn(async () => {
      throw new Error('infra did not come up');
    });
    await expect(svc.startStack('sample', 'test', { source: 'operator' })).rejects.toThrow(/infra/);
    expect(record).toHaveBeenCalledTimes(1);
    const row = record.mock.calls[0]![0] as any;
    expect(row.action).toBe('stack.start.failed');
    expect(row.outcome).toBe('failed');
    expect(row.details.source).toBe('operator');
  });
});

describe('a deployment that reached no node at all', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    buildAll.mockResolvedValue({ built: built(APPS), failed: [] });
  });

  it('refuses rather than calling the stack started', async () => {
    // Measured 2026-09-22: the only node's SSH stopped completing
    // handshakes. Both attempts logged «Failed to provision slave —
    // skipping», the loop moved on with nothing left to move on to, and the
    // deployment marked the stack running and wrote a `stack.start` row
    // saying `apps: 6`. Nothing was installed on any machine.
    const svc = remoteStackService();
    svc.deployer.provisionSlaveNode = vi.fn(async () => false);

    await expect(svc.startRemoteStack('sample', 'test', REMOTE, {})).rejects.toThrow(
      /none of its 1 node\(s\) could be provisioned/
    );
  });

  it('names every node it could not reach', async () => {
    const svc = remoteStackService();
    svc.deployer.provisionSlaveNode = vi.fn(async () => false);
    const two = {
      ...REMOTE,
      nodes: [
        { host: '203.0.113.185', port: 9700, label: 'test' },
        { host: '10.0.0.9', port: 9700, label: 'spare' },
      ],
    };

    await expect(svc.startRemoteStack('sample', 'test', two, {})).rejects.toThrow(
      /203\.0\.113\.185:9700, 10\.0\.0\.9:9700/
    );
  });
});

describe('the row says what the deployment reached', () => {
  const record = vi.fn<AuditService['record']>(async () => {});

  function remoteStartable(reach: { nodes: number; reached: number; skipped: string[] } | null) {
    const svc: any = Object.create(ProjectService.prototype);
    Object.assign(svc, {
      daemonStateStore: vaultStore(),
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      audit: { record },
      registry: { get: () => null, list: () => [] },
      localSelection: () => ({ read: () => ({ revision: 0, release: null }) }),
      stackStates: new Map(),
      orchestrator: {
        inspectStackExecution: vi.fn(async (scope: { project: string; stack: string }) => ({ ...scope, revision: 0, phase: 'running', apps: [] })),
        enableStackExecution: vi.fn(async () => {}),
      },
    startsInFlight: new Map(),
    infrastructurePolicy: () => null,
    stopsInFlight: new Map(),
    assertStackMutable: vi.fn(),
    markPriorStopSuperseded: vi.fn(),
    rememberStackTargets: vi.fn(),
      loadProjectConfig: vi.fn(async () => ({ apps: [{ name: 'main', script: 'main.js' }] })),
      resolveStacks: () => ({
        test: reach ? { type: 'remote', apps: 'all', nodes: [] } : { type: 'local', apps: 'all' },
      }),
      startLocalStack: vi.fn(async () => {}),
      startRemoteStack: vi.fn(async () => reach),
      updateEnabledStacks: vi.fn(),
      toStackInfo: () => ({ name: 'test', type: reach ? 'remote' : 'local', apps: APPS.map((name) => ({ name, status: 'stopped' })) }),
      emit: vi.fn(),
    });
    return svc;
  }

  beforeEach(() => vi.clearAllMocks());

  it('reports an unconfirmed maintenance release even when all apps and gateway probes answered', async () => {
    const { publicStack } = await import('../../src/project/public-stack.js');
    const { readStackStart } = await import('../../src/shared/release-reading.js');
    const address = await import('../../src/services/master-address.js');
    const resolve = vi.spyOn(address, 'resolveMasterHost').mockResolvedValue({ host: '192.0.2.1', source: 'advertiseHost' });
    try {
      buildAll.mockResolvedValue({ built: built(APPS), failed: [] });
      const node = REMOTE.nodes[0]!;
      const key = `${node.host}:${node.port}`;
      const deployment = remoteStackService(async () => APPS.map(app => ({
        app, node: key, version: '0.0.1', duration: 0, status: 'success' as const,
      })));
      const liftWhenAnswering = vi.fn(async () => ({ lifted: false, reason: 'release-unconfirmed', heldMs: 7, failed: [] }));
      const lift = vi.fn(async () => {});
      deployment.holdForDeployment = async () => ({ liftWhenAnswering, lift });

      const reach = await deployment.startRemoteStack('sample', 'test', REMOTE, {});
      const detail = `${key}: maintenance release is unconfirmed — check the gateway before continuing`;
      expect(liftWhenAnswering).toHaveBeenCalledOnce();
      expect(lift).not.toHaveBeenCalled();
      expect(reach).toEqual({ nodes: 1, reached: 1, skipped: [], notReady: [detail] });

      const svc = remoteStartable(reach);
      svc.toStackInfo = () => ({
        name: 'test', type: 'remote', config: REMOTE, status: 'running',
        apps: APPS.map(name => ({ name, status: 'online' })),
      });
      const reply = await svc.startStack('sample', 'test', { source: 'operator' });
      const issue = `infrastructure on ${detail}`;
      expect(svc.emit).toHaveBeenCalledWith('stack:error', 'sample', 'test', issue);
      expect(record).toHaveBeenCalledWith(expect.objectContaining({
        action: 'stack.start', outcome: 'partial',
        details: expect.objectContaining({ notReady: [detail], notUp: issue }),
      }));
      expect(readStackStart(publicStack(reply))).toEqual({
        confirmed: false, outcome: 'partial', online: APPS.length, total: APPS.length, issues: [issue],
      });
    } finally {
      resolve.mockRestore();
    }
  });

  it('carries how many nodes there were and how many took it', async () => {
    const svc = remoteStartable({ nodes: 2, reached: 1, skipped: ['10.0.0.9:9700'] });
    await svc.startStack('sample', 'test', { source: 'operator' });

    const row = (record.mock.calls[0]![0] as any).details;
    expect(row.apps).toBe(6);
    expect(row.nodes).toBe(2);
    expect(row.reached).toBe(1);
    expect(row.skipped).toEqual(['10.0.0.9:9700']);
  });

  it('leaves `skipped` out when every node took it, rather than writing an empty list', async () => {
    const svc = remoteStartable({ nodes: 1, reached: 1, skipped: [] });
    await svc.startStack('sample', 'test', { source: 'operator' });

    const row = (record.mock.calls[0]![0] as any).details;
    expect(row.reached).toBe(1);
    expect(row).not.toHaveProperty('skipped');
  });

  it('says nothing about nodes for a local stack — the control', async () => {
    const svc = remoteStartable(null);
    await svc.startStack('sample', 'test', { source: 'operator' });

    const row = (record.mock.calls[0]![0] as any).details;
    expect(row.type).toBe('local');
    expect(row).not.toHaveProperty('nodes');
    expect(row).not.toHaveProperty('reached');
  });

  it('names every tree the artifacts were built from, with its commit', async () => {
    // The project's commit alone could not say which omni went out with it.
    const repo = fs.mkdtempSync(path.join(tmpdir(), 'stack-start-trees-'));
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: repo, encoding: 'utf8' });
    git('init', '-q');
    fs.writeFileSync(path.join(repo, 'omnitron.config.ts'), 'export default {};\n');
    git('add', '.');
    git('commit', '-qm', 'one');
    const head = git('rev-parse', '--short', 'HEAD').trim();

    const svc = remoteStartable({ nodes: 1, reached: 1, skipped: [] });
    svc.registry = { get: () => ({ name: 'sample', path: repo }), list: () => [] };
    await svc.startStack('sample', 'test', { source: 'operator' });

    const row = (record.mock.calls[0]![0] as any).details;
    expect(row.trees).toEqual([{ repo: path.basename(repo), commit: head, dirty: 0 }]);
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it('keeps a tree it could not read in the list, saying why', async () => {
    const svc = remoteStartable({ nodes: 1, reached: 1, skipped: [] });
    await svc.startStack('sample', 'test', { source: 'operator' });

    const row = (record.mock.calls[0]![0] as any).details;
    expect(row.trees).toEqual([{ repo: 'sample', commit: null, why: expect.stringMatching(/not in the registry/) }]);
  });
});

describe('one writer per node', () => {
  beforeEach(() => vi.clearAllMocks());

  it("takes the node's lease before touching it, and gives it back after", async () => {
    buildAll.mockResolvedValue({ built: built(APPS), failed: [] });
    const order: string[] = [];
    const svc = remoteStackService(
      vi.fn<RemoteDeployer['deployToStack']>(async () => {
        order.push('deliver');
        return APPS.map((app) => ({ app, node: 'node', version: '0.0.1', duration: 0, status: 'success' }));
      }),
    );
    svc.deployer.leaseRunner = () => async (script: string) => {
      if (script.includes("echo 'ACQUIRED'")) {
        order.push('lease');
        return 'ACQUIRED\n';
      }
      if (script.includes("echo 'RENEWED'")) {
        order.push('confirm');
        return 'RENEWED\n';
      }
      // The maintenance lock asks the node's docker whether a gateway runs
      // (maintenance-lock.ts); none does here, so nothing is held.
      if (script.startsWith('docker ')) {
        order.push('maintenance');
        return '';
      }
      order.push('release');
      return 'RELEASED\n';
    };
    svc.deployer.provisionSlaveNode = vi.fn(async () => {
      order.push('provision');
      return true;
    });

    await svc.startRemoteStack('sample', 'test', REMOTE, {});

    // The maintenance lock's look at the node sits between the confirmation
    // and the first change — under the lease, before anything stops.
    expect(order.indexOf('maintenance')).toBeGreaterThan(order.indexOf('confirm'));
    expect(order.indexOf('maintenance')).toBeLessThan(order.indexOf('provision'));
    const steps = order.filter((s) => s !== 'maintenance');
    expect(steps[0]).toBe('lease');
    // Confirmed with the node before each step that changes it…
    expect(steps.slice(0, 3)).toEqual(['lease', 'confirm', 'provision']);
    expect(steps[steps.indexOf('deliver') - 1]).toBe('confirm');
    // …and given back exactly once, after everything else.
    expect(steps.at(-1)).toBe('release');
    expect(steps.filter((s) => s === 'release')).toHaveLength(1);
  });

  it('a node another deployment holds is refused before anything on it changes', async () => {
    buildAll.mockResolvedValue({ built: built(APPS), failed: [] });
    const svc = remoteStackService();
    const holder = JSON.stringify({
      token: 't-other',
      holder: 'laptop-2 pid 4242',
      stack: 'sample/test',
      startedAt: '2026-09-22T13:40:00.000Z',
    });
    svc.deployer.leaseRunner = () => async (script: string) =>
      script.includes("echo 'ACQUIRED'") ? `HELD 12\t${holder}\n` : 'RELEASED\n';

    await expect(svc.startRemoteStack('sample', 'test', REMOTE, {})).rejects.toThrow(
      /203\.0\.113\.185:9700 is being deployed by laptop-2 pid 4242 \(deploying sample\/test, since .*\); its lease was renewed 12s ago/,
    );
    expect(svc.deployer.provisionSlaveNode).not.toHaveBeenCalled();
    expect(svc.deployer.deployToStack).not.toHaveBeenCalled();
  });
});
