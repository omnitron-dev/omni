import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { defineEcosystem } from '../../src/config/define-ecosystem.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { OWNER_CAPABILITIES } from '../../src/daemon/execution-capabilities.js';
import { GatewayHandoff } from '../../src/infrastructure/gateway-handoff.js';
import { inspectInstalledHandoff, type InstalledHandoffHost } from '../../src/infrastructure/installed-handoff.js';
import { AppHandle } from '../../src/orchestrator/app-handle.js';
import { nativeReleaseHandoff, type NativeHandoffPair, type ResolveNativeHandoff } from '../../src/project/native-release-handoff.js';
import { handoffDeployment, handoffRequestFingerprint, type HandoffRequest } from '../../src/project/release-handoff.js';
import { writeInstalledReleaseReceipt } from '../../src/release/installed-origin.js';
import { releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { targetRuntime } from '../../src/release/target-runtime.js';
import type { StackExecutionPlan } from '../../src/shared/dto/stack-execution.js';

// Exercise the actual gateway exchange, replacing only the OS socket adapter.
vi.mock(import('../../src/infrastructure/gateway-listeners.js'), async original => {
  const listeners = await original();
  return { ...listeners,
    ensureStandbySockets: (name, roles, binding, confirm) =>
      listeners.ensureStandbySockets(name, roles, binding, confirm, {
        inspect: async () => ({ source: '/srv/slots', instance: 'container' }),
        verify: async unit => unit.name, prepare: async () => {}, start: async () => {},
      }),
  };
});

const scope = { project: 'sample', stack: 'public' };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) await close();
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'receiver-')));
  await mkdir(join(root, 'state'), { mode: 0o700 });
  const db = new DaemonStateStore(createNullLogger(), join(root, 'state/owner.db'));
  cleanup.push(async () => { await db.dispose(); await rm(root, { recursive: true, force: true }); });
  await chmod(root, 0o755);
  const hostId = 'a'.repeat(64), inventory = 'b'.repeat(64);
  const portal = async (slot: 'a' | 'b') => {
    const build = slot.repeat(16), path = join(root, build);
    await mkdir(path);
    await chmod(path, 0o755);
    await writeFile(join(path, 'index.html'), slot);
    return { build, slot, owner: hostId, inventory, tree: await releaseTreeDigest(path, true),
      manifestSha256: slot.repeat(64) };
  };
  const a = await portal('a'), b = await portal('b');
  const gateway = new GatewayHandoff(root, scope);
  const old = new AppHandle({ name: 'sample/deployed/api' }, 'bootstrap');
  old.status = 'online';
  old.topologyProcesses = [{ name: 'http', module: './api.js', transports: { http: { host: '127.0.0.1', port: 4000 } } }];
  const handles = new Map([[old.name, old]]);
  const plans: Record<string, StackExecutionPlan> = {
    deployed: { project: scope.project, stack: 'deployed', revision: 1, phase: 'running',
      apps: [{ name: old.name, generation: old.generation }] },
    'deployed-b': { project: scope.project, stack: 'deployed-b', revision: 0, phase: 'running', apps: [] },
  };
  await symlink(a.build, join(root, 'current-sample-public'));
  const witness = vi.fn(async () => {});
  const source = await gateway.adopt({ ...a, listeners: { api: old.generation } }, witness);
  const cwd = join(root, 'incoming'), bootstrap = join(cwd, 'app.js');
  await mkdir(cwd);
  await writeFile(bootstrap, 'export default {};');
  const artifactSha256 = 'c'.repeat(64);
  const consumer = { app: 'api', releaseId: 'release-b', manifestSha256: b.manifestSha256 };
  const framework = 'd'.repeat(40);
  await writeInstalledReleaseReceipt(cwd, {
    version: 2, root: cwd, target: await targetRuntime(), nodeOptions: '',
    ownerPackage: await realpath(join(import.meta.dirname, '../..')),
    treeSha256: await releaseTreeDigest(cwd), installedFrameworkCommit: framework,
    artifactPayloadUnchanged: true, frameworkContentUnchanged: true,
    origin: { ...consumer, artifactSha256, artifactBytes: 18, frameworkCommit: framework,
      runtimeOrigin: { projectCommit: 'a'.repeat(40), producerApp: 'api', consumer,
        entry: { mode: 'bootstrap', relativeFile: 'app.js' } } },
  });
  const local: NativeHandoffPair = {
    ...scope, nodeId: 'node', definition: '3'.repeat(64),
    source: { manifestSha256: a.manifestSha256, release: 'release-a', prepared: '1'.repeat(64) },
    target: { manifestSha256: b.manifestSha256, release: consumer.releaseId, prepared: '2'.repeat(64) },
    sockets: { container: '1'.repeat(64), volume: 'slots', ports: { api: 4000 }, offset: 10000 },
    gateway: b, apps: [{
      entry: { name: 'sample/deployed-b/api', cwd, bootstrap, releaseRoot: cwd,
        env: { OMNITRON_STACK: scope.stack, NODE_PATH: '', NODE_OPTIONS: '', SAMPLE_VALUE: 'private-value' } },
      processes: [{ name: 'http', module: './api.js', instances: 1, provides: [], sideEffects: 'none', tasks: [] }],
      operations: { http: ['catalog.read'] }, artifactSha256,
    }],
  };
  const retirements = new Set<string>();
  const host: InstalledHandoffHost = {
    cwd: root, config: defineEcosystem({ apps: [] }), gateway, gatewayRoot: root, store: db,
    admit: vi.fn(async () => {}), drain: vi.fn(async () => {}), witness,
    probe: async (_app, _child, challenge) => ({ challenge, pid: 102, manifestSha256: b.manifestSha256, ready: ['catalog.read'] }),
    execution: {
      getExecutionCapabilities: () => OWNER_CAPABILITIES,
      getHandle: name => handles.get(name),
      getApp(name) {
        const handle = handles.get(name);
        if (!handle) return null;
        const { generation, status } = handle;
        const pid = handle === old ? 101 : 102;
        return { name, generation, status, pid, instances: 1, mode: 'bootstrap', cpu: 0, memory: 0, uptime: 1,
          port: null, critical: false, restarts: 0,
          processes: [{ name: 'http', type: 'server', pid, status, cpu: 0, memory: 0,
            uptime: 1, restarts: 0, instances: 1, declaredInstances: 1 }],
          release: { state: 'confirmed', releaseId: handle === old ? 'release-a' : 'release-b', observedAt: new Date().toISOString(),
            artifactSha256, manifestSha256: (handle === old ? a : b).manifestSha256, basis: 'verified-launch', launchId: generation } };
      },
      inspectStackExecution: async ({ stack }) => structuredClone(plans[stack]!),
      async startInstalledStandby(entry) {
        const next = new AppHandle(entry, 'bootstrap');
        next.status = 'online';
        next.topologyProcesses = [{ name: 'http', module: './api.js', transports: { http: { host: '127.0.0.1', port: 14000 } } }];
        handles.set(entry.name, next);
        plans['deployed-b']!.apps.push({ name: next.name, generation: next.generation });
        return next;
      },
      async retireInstalledPredecessor({ plan, operationId }) {
        if (!retirements.has(operationId)) {
          retirements.add(operationId);
          old.status = 'stopped';
          plans[plan.stack] = { ...plan, phase: 'stopped', revision: plan.revision + 1 };
          throw Error('lost retirement acknowledgement');
        }
        return { processes: 1, fingerprint: 'f'.repeat(64) };
      },
    },
  };
  const pair: HandoffRequest = {
    ...scope, nodeId: local.nodeId, definition: local.definition, source: { ...local.source }, target: { ...local.target },
    statics: { source: a.tree, target: b.tree }, route: source.id,
    membership: (await inspectInstalledHandoff(scope, host)).inventory,
    retention: { mode: 'applications-only', continuity: 'interrupted', owner: hostId, inventory,
      sourcePlacement: '4'.repeat(64), infrastructure: '5'.repeat(64), forward: '6'.repeat(64), rollback: '7'.repeat(64) },
  };
  const resolve = vi.fn<ResolveNativeHandoff>(async () => local);
  return { db, root, host, pair, local, resolve, retirements };
}

it('limits the ticket to the original review and refuses a revoked source before starting a listener', async () => {
  const { host, pair, resolve, retirements } = await fixture();
  const confirm = vi.fn(async () => {});
  const expiresAt = Date.now() + 30_000;
  host.sourceApproval = { expiresAt, confirm };
  const start = vi.spyOn(host.execution, 'startInstalledStandby');
  const receiver = await nativeReleaseHandoff(pair, host, resolve);
  const ticket = await receiver.review(pair);
  expect(ticket.expiresAt).toBe(expiresAt);
  confirm.mockRejectedValue(Error('source revoked'));
  const reopened = await nativeReleaseHandoff(pair, host, resolve, ticket);
  await expect(reopened.execute({ request: pair, ticket, review: handoffDeployment(pair, ticket).digest }))
    .rejects.toThrow('source revoked');
  expect(start).not.toHaveBeenCalled();
  expect(retirements.size).toBe(0);
  expect((await host.gateway.selected()).id).toBe(pair.route);
});

it('returns the route if permission is withdrawn while the original listeners drain', async () => {
  const { host, pair, resolve, retirements } = await fixture();
  const confirm = vi.fn(async () => {});
  host.sourceApproval = { expiresAt: Date.now() + 60_000, confirm };
  host.drain = async () => { confirm.mockRejectedValue(Error('source revoked')); };
  const receiver = await nativeReleaseHandoff(pair, host, resolve);
  const ticket = await receiver.review(pair);
  await expect(receiver.execute({ request: pair, ticket, review: handoffDeployment(pair, ticket).digest }))
    .rejects.toThrow('source revoked');
  expect(retirements.size).toBe(0);
  expect((await host.gateway.selected()).id).toBe(pair.route);
});

it('reopens the admitted source after publication and expiry without storing launch secrets or starting again', async () => {
  const { db, root, host, pair, resolve, retirements } = await fixture();
  const confirm = vi.fn(async () => {});
  host.sourceApproval = { expiresAt: Date.now() + 60_000, confirm };
  const receiver = await nativeReleaseHandoff(pair, host, resolve);
  expect(resolve).toHaveBeenCalledWith(scope, handoffRequestFingerprint(pair));
  const ticket = await receiver.review(pair);
  const submitted = { request: pair, ticket, review: handoffDeployment(pair, ticket).digest };
  const again = await nativeReleaseHandoff(pair, host, resolve);
  expect(await again.review(pair)).toEqual(ticket);
  await expect(again.execute(submitted)).rejects.toThrow('lost retirement acknowledgement');
  const records = (await db.kvKeys()).map(key => db.kvGetSync(key, { strict: true }));
  expect(JSON.stringify(records)).not.toContain('private-value');
  expect(JSON.stringify(records)).not.toContain(root);
  await db.dispose();
  host.gateway = new GatewayHandoff(root, scope);
  expect((await host.gateway.selected()).generation.slot).toBe('b');
  vi.spyOn(Date, 'now').mockReturnValue(ticket.expiresAt + 1);
  confirm.mockClear().mockRejectedValue(Error('source no longer running'));
  const reopened = await nativeReleaseHandoff(pair, host, resolve, ticket);
  const receipt = await reopened.execute(submitted);
  expect(receipt.from).toBe(pair.route);
  expect(receipt.to).toBe((await host.gateway.selected()).id);
  expect(receipt.operationId).toBe(ticket.operationId);
  expect(await reopened.execute(submitted)).toEqual(receipt);
  expect(host.drain).toHaveBeenCalledTimes(1);
  expect(confirm).not.toHaveBeenCalled();
  expect(retirements).toEqual(new Set([ticket.operationId]));
});

it('rejects another recipient, release, executable, operation or launch settings before a passive start', async () => {
  const { pair, local, host, resolve } = await fixture();
  for (const changed of [{ ...pair, project: 'another' }, { ...pair, nodeId: 'elsewhere' },
    { ...pair, definition: '8'.repeat(64) }, { ...pair, source: { ...pair.source, prepared: '7'.repeat(64) } },
    { ...pair, target: { ...pair.target, manifestSha256: '8'.repeat(64) } }])
    await expect(nativeReleaseHandoff(changed, host, resolve)).rejects.toThrow('locally installed handoff pair');
  const receiver = await nativeReleaseHandoff(pair, host, resolve);
  const ticket = await receiver.review(pair);
  await expect(nativeReleaseHandoff(pair, host, resolve, { ...ticket, expiresAt: ticket.expiresAt + 1 }))
    .rejects.toThrow('No matching native handoff');
  const app = local.apps[0]!;
  resolve.mockResolvedValueOnce({ ...local, apps: [{ ...app, artifactSha256: '1'.repeat(64) }] });
  await expect(nativeReleaseHandoff(pair, host, resolve, ticket)).rejects.toThrow('reviewed release or executable');
  resolve.mockResolvedValueOnce({ ...local, apps: [{ ...app, entry: { ...app.entry, bootstrap: 'other.js' } }] });
  await expect(nativeReleaseHandoff(pair, host, resolve, ticket)).rejects.toThrow('reviewed release or executable');
  app.entry.env = { ...app.entry.env, SAMPLE_VALUE: 'changed' };
  await expect(nativeReleaseHandoff(pair, host, resolve, ticket)).rejects.toThrow('changed since its admission');
  expect(host.drain).not.toHaveBeenCalled();
});
