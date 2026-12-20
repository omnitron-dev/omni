import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { defineEcosystem } from '../../src/config/define-ecosystem.js';
import type { IEcosystemAppEntry } from '../../src/config/types.js';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { OWNER_CAPABILITIES } from '../../src/daemon/execution-capabilities.js';
import { GatewayHandoff, type GatewayGeneration } from '../../src/infrastructure/gateway-handoff.js';
import { applyInstalledHandoff, inspectInstalledHandoff, reviewInstalledHandoff, type InstalledHandoffHost,
  type InstalledHandoffInput } from '../../src/infrastructure/installed-handoff.js';
import { AppHandle } from '../../src/orchestrator/app-handle.js';
import { installedEntryRevision } from '../../src/orchestrator/installed-execution.js';
import type { StandbyPermit } from '../../src/orchestrator/standby-topology.js';
import { inspectEnrolledSlot, recordInstalledSlot } from '../../src/project/installed-slot.js';
import { handoffDeployment, InstalledReleaseHandoff, type HandoffRequest } from '../../src/project/release-handoff.js';
import type { InstalledReleaseReceipt } from '../../src/release/installed-origin.js';
import { RELEASE_RECEIPT, releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import { targetRuntime } from '../../src/release/target-runtime.js';
import { GATEWAY_STATIC_ROOT } from '../../src/services/static-carry-forward.js';
import type { StackExecutionPlan } from '../../src/shared/dto/stack-execution.js';

const scope = { project: 'sample', stack: 'public' };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'handoff-')));
  await chmod(root, 0o755);
  await mkdir(join(root, 'state'), { mode: 0o700 });
  const db = new DaemonStateStore(createNullLogger(), join(root, 'state/owner.db'));
  cleanup.push(async () => { await db.dispose(); await rm(root, { recursive: true, force: true }); });
  const handles = new Map<string, AppHandle>();
  const pids = new Map<string, number>();
  const config = defineEcosystem({ apps: [] });
  const admissions: StandbyPermit[] = [];
  const retired = new Set<string>();
  const gateway = new GatewayHandoff(root, scope);
  const ownerPackage = await realpath(join(import.meta.dirname, '../..'));
  const target = await targetRuntime();
  let nextPid = 100;

  async function build(slot: 'a' | 'b') {
    const stack = slot === 'a' ? 'deployed' : 'deployed-b';
    const build = slot.repeat(16), manifestSha256 = slot.repeat(64);
    const directory = join(root, build);
    await mkdir(directory, { mode: 0o755 });
    await chmod(directory, 0o755);
    await writeFile(join(directory, 'index.html'), slot);
    const generation: Omit<GatewayGeneration, 'listeners'> = {
      build, slot, manifestSha256, tree: await releaseTreeDigest(directory, true),
      inventory: 'e'.repeat(64), owner: 'd'.repeat(64),
    };
    const apps: InstalledHandoffInput['apps'][number][] = [];
    for (const app of ['web', 'assets']) {
      const cwd = join(root, stack + '-' + app);
      await mkdir(cwd);
      await writeFile(join(cwd, 'bootstrap.js'), 'export default {};');
      const entry = { name: 'sample/' + stack + '/' + app, cwd, releaseRoot: cwd, bootstrap: 'bootstrap.js',
        env: { OMNITRON_STACK: scope.stack, NODE_PATH: '', NODE_OPTIONS: '' } };
      const consumer = { app, manifestSha256, releaseId: 'release-' + slot };
      const receipt: InstalledReleaseReceipt = {
        root: cwd, version: 2, nodeOptions: '', target, ownerPackage,
        treeSha256: await releaseTreeDigest(cwd), installedFrameworkCommit: 'a'.repeat(40),
        frameworkContentUnchanged: true, artifactPayloadUnchanged: true,
        origin: { ...consumer, artifactBytes: 120, artifactSha256: (app === 'assets' ? '3' : '4').repeat(64),
          frameworkCommit: 'a'.repeat(40), runtimeOrigin: { projectCommit: manifestSha256.slice(0, 40),
            producerApp: app, consumer, entry: { relativeFile: 'bootstrap.js', mode: 'bootstrap' } } },
      };
      await writeFile(join(cwd, RELEASE_RECEIPT), JSON.stringify(receipt), { mode: 0o600 });
      apps.push({ entry, installed: { releaseId: consumer.releaseId, manifestSha256, consumer,
        artifactSha256: receipt.origin.artifactSha256, treeSha256: receipt.treeSha256,
        entrySha256: installedEntryRevision(entry, config, root) },
      processes: [{ name: 'http', module: './api.js', instances: 1, sideEffects: 'none', tasks: [], provides: [] }],
      operations: { http: ['catalog.read'] } });
    }
    return { apps, generation };
  }
  const a = await build('a'), b = await build('b');
  const plans: Record<string, StackExecutionPlan> = {
    deployed: { project: scope.project, stack: 'deployed', phase: 'running', revision: 3, apps: [] },
    'deployed-b': { project: scope.project, stack: 'deployed-b', phase: 'running', revision: 0, apps: [] },
  };
  function start(entry: IEcosystemAppEntry) {
    const handle = new AppHandle(entry, 'bootstrap');
    const { name, generation } = handle;
    const plan = plans[name.split('/')[1]!]!;
    const port = (name.endsWith('/web') ? 3010 : 3011) + (plan.stack === 'deployed-b' ? 10000 : 0);
    handle.topologyProcesses = [{ name: 'http', module: './api.js', transports: { http: { port, host: '127.0.0.1' } } }];
    handle.status = 'online';
    handles.set(name, handle);
    pids.set(name, nextPid++);
    if (plan.phase === 'stopped') plan.phase = 'standby';
    plan.apps = [...plan.apps.filter(app => app.name !== name), { name, generation }].sort((x, y) => x.name.localeCompare(y.name));
    return handle;
  }
  const listeners = Object.fromEntries(a.apps.map(app => [app.entry.name.split('/')[2]!, start(app.entry).generation]));
  const current = join(root, 'current-sample-public');
  await symlink(a.generation.build, current);
  const witness = vi.fn(async () => {});
  await gateway.adopt({ ...a.generation, listeners }, witness);
  const manifest = (name: string) => (name.includes('/deployed-b/') ? b : a).generation.manifestSha256;
  const host: InstalledHandoffHost = {
    config, cwd: root, gateway, gatewayRoot: root, witness, store: db,
    admit: vi.fn(async () => {}), drain: vi.fn(async () => {}),
    probe: async (name, _, challenge) => ({ challenge, pid: pids.get(name), manifestSha256: manifest(name), ready: ['catalog.read'] }),
    execution: {
      getExecutionCapabilities: () => OWNER_CAPABILITIES,
      getHandle: name => handles.get(name),
      getApp(name) {
        const handle = handles.get(name);
        if (!handle) return null;
        const { generation, status } = handle;
        const pid = pids.get(name)!;
        return { name, generation, status, pid, instances: 1, mode: 'bootstrap', cpu: 0, memory: 0, uptime: 1,
          port: null, critical: false, restarts: 0,
          processes: [{ name: 'http', type: 'server', pid, status: 'online', cpu: 0, memory: 0,
            uptime: 1, restarts: 0, instances: 1, declaredInstances: 1 }],
          release: { state: 'confirmed', releaseId: name.includes('/deployed-b/') ? 'release-b' : 'release-a',
            observedAt: new Date().toISOString(),
            artifactSha256: '1'.repeat(64), manifestSha256: manifest(name), basis: 'verified-launch', launchId: generation } };
      },
      inspectStackExecution: async ({ stack }) => structuredClone(plans[stack]!),
      async startInstalledStandby(entry, _, permit) {
        expect(permit.generation).toBe(handles.get(permit.source)?.generation);
        expect(permit.replaces).toBe(handles.get(entry.name)?.generation);
        admissions.push(permit);
        return start(entry);
      },
      async retireInstalledPredecessor({ plan, operationId }, candidate) {
        if (!retired.has(operationId)) {
          retired.add(operationId);
          for (const app of plan.apps) handles.get(app.name)!.status = 'stopped';
          plans[plan.stack] = { ...plan, phase: 'stopped', revision: plan.revision + 1 };
          if (candidate.phase === 'standby')
            plans[candidate.stack] = { ...candidate, phase: 'running', revision: candidate.revision + 1 };
        }
        return { fingerprint: '1'.repeat(64), processes: candidate.apps.length };
      },
    },
  };
  const request = async (): Promise<InstalledHandoffInput> => {
    const { generation: source } = await gateway.selected();
    const { generation, apps } = source.slot === 'a' ? b : a;
    return { ...scope, operationId: randomUUID(), source, target: generation, apps, offset: 10000, expiresAt: Date.now() + 60_000 };
  };
  return { root, host, admissions, retired, request, pids, current, handles, plans, db };
}

it('inspects an enrolled pair by its durable assignment through promotion and a fresh return', async () => {
  const { host, request, plans, db, retired, admissions } = await fixture();
  const first = await request();
  const before = await inspectInstalledHandoff(scope, host);
  const definition = '1'.repeat(64);
  const policy = {
    nodeId: 'host', owner: first.source.owner, inventory: first.source.inventory,
    slots: {
      a: { ...first.source, apps: [], identity: { release: 'release-a', manifestSha256: first.source.manifestSha256, prepared: '2'.repeat(64) } },
      b: { ...first.target, apps: [], identity: { release: 'release-b', manifestSha256: first.target.manifestSha256, prepared: '3'.repeat(64) } },
    },
  };
  const initial = vi.fn(async () => {
    const current = await inspectInstalledHandoff(scope, host);
    if (current.id !== before.id) throw Error('Initial listeners changed');
    return current;
  });
  const inspect = () => inspectEnrolledSlot(scope, definition, policy, host, initial);
  expect(await inspect()).toEqual(before);
  const transfer = async (input: InstalledHandoffInput) => {
    const { id, inventory } = await inspect();
    const pair: HandoffRequest = {
      ...scope, definition, nodeId: policy.nodeId, route: id, membership: inventory,
      source: policy.slots[input.source.slot].identity, target: policy.slots[input.target.slot].identity,
      statics: { source: input.source.tree, target: input.target.tree },
      retention: { mode: 'applications-only', continuity: 'interrupted', sourcePlacement: '4'.repeat(64),
        owner: policy.owner, inventory: policy.inventory, infrastructure: '5'.repeat(64),
        forward: '6'.repeat(64), rollback: '7'.repeat(64) },
    };
    const receiver = new InstalledReleaseHandoff(pair, input, host);
    const ticket = await receiver.review(pair);
    const run = { request: pair, ticket, review: handoffDeployment(pair, ticket).digest };
    const result = await receiver.execute(run);
    return () => recordInstalledSlot(host.store, run, result);
  };

  const promote = await transfer(first);
  await expect(inspect()).rejects.toThrow('Initial listeners changed');
  const active = promote();
  await db.dispose();
  initial.mockClear();
  expect((await inspect()).plan).toEqual(active.plan);
  await expect(inspectEnrolledSlot(scope, '9'.repeat(64), policy, host, initial)).rejects.toThrow(/admission/);
  await expect(inspectEnrolledSlot(scope, definition, { ...policy, nodeId: 'elsewhere' }, host, initial)).rejects.toThrow(/admission/);
  const wrongTree = { ...policy.slots.a, tree: '8'.repeat(64) };
  await expect(inspectEnrolledSlot(scope, definition, { ...policy, slots: { ...policy.slots, a: wrongTree } }, host, initial))
    .rejects.toThrow(/assignment/);
  plans['deployed']!.revision++;
  await expect(inspect()).rejects.toThrow(/retired predecessor/);
  plans['deployed']!.revision--;
  const prior = host.execution.inspectStackExecution;
  let changed = false;
  host.execution.inspectStackExecution = async target => {
    const plan = await prior(target);
    if (!changed) {
      changed = true;
      db.kvDeleteSync('release:installed-slot:sample/public');
    }
    return plan;
  };
  await expect(inspect()).rejects.toThrow(/changed during inspection/);
  host.execution.inspectStackExecution = prior;
  promote();
  const restore = await transfer(await request());
  await expect(inspect()).rejects.toThrow(/assignment/);
  const returned = restore();
  const after = await inspect();
  expect(after.plan).toEqual(returned.plan);
  expect(after.id).not.toBe(before.id);
  expect(after.plan.stack).toBe('deployed');
  expect(after.plan.apps).not.toEqual(before.plan.apps);
  const slot = db.kvGetSync<{ execution: { ticket: { request: string } } }>('release:installed-slot:sample/public');
  db.kvDeleteSync('release:handoff:receiver:sample/public:' + slot!.execution.ticket.request);
  await expect(inspect()).rejects.toThrow(/admission/);
  expect(initial).not.toHaveBeenCalled();
  expect(retired.size).toBe(2);
  expect(admissions).toHaveLength(4);
});

it('reopens only the admitted handoff after losing the reply, even when the promoted service is degraded', async () => {
  const { host, root, admissions, request, retired } = await fixture();
  const input = await request();
  const { id, inventory } = await inspectInstalledHandoff(scope, host);
  const pair: HandoffRequest = {
    ...scope, nodeId: 'host', definition: '1'.repeat(64), route: id, membership: inventory,
    statics: { source: input.source.tree, target: input.target.tree },
    source: { release: 'release-a', manifestSha256: input.source.manifestSha256, prepared: '2'.repeat(64) },
    target: { release: 'release-b', manifestSha256: input.target.manifestSha256, prepared: '3'.repeat(64) },
    retention: { mode: 'applications-only', continuity: 'interrupted', sourcePlacement: '4'.repeat(64),
      owner: input.source.owner, inventory: input.source.inventory, infrastructure: '5'.repeat(64),
      forward: '6'.repeat(64), rollback: '7'.repeat(64) },
  };
  expect(() => new InstalledReleaseHandoff({
    ...pair, statics: { source: input.source.tree, target: '1'.repeat(64) },
  }, input, host)).toThrow(/prepared handoff/);
  const receiver = new InstalledReleaseHandoff(pair, input, host);
  const ticket = await receiver.review(pair);
  expect(await receiver.review(pair)).toEqual(ticket);
  const other = { ...ticket, operationId: randomUUID() };
  await expect(receiver.execute({ request: pair, ticket: other, review: handoffDeployment(pair, other).digest }))
    .rejects.toThrow('no matching installed handoff admission');
  expect(admissions).toHaveLength(0);
  const run = { request: pair, ticket, review: handoffDeployment(pair, ticket).digest };
  const retire = host.execution.retireInstalledPredecessor;
  host.execution.retireInstalledPredecessor = vi.fn(retire).mockImplementationOnce(async (...args) => {
    await retire(...args);
    throw Error('lost acknowledgement');
  });
  await expect(receiver.execute(run)).rejects.toThrow('lost acknowledgement');
  const probe = host.probe!;
  const degraded = vi.fn(async () => { throw Error('Business operation unavailable after promotion'); });
  host.probe = degraded;
  host.gateway = new GatewayHandoff(root, scope);
  const reopened = new InstalledReleaseHandoff(pair, input, host);
  const result = await reopened.execute(run);
  expect(result.operationId).toBe(ticket.operationId);
  expect(result.to).toBe((await host.gateway.selected()).id);
  expect(await reopened.execute(run)).toEqual(result);
  expect(degraded).not.toHaveBeenCalled();
  expect(admissions).toHaveLength(2);
  expect(retired.size).toBe(1);
  host.probe = probe;
  const live = await inspectInstalledHandoff(scope, host);
  const back = await request();
  const reverse: HandoffRequest = {
    ...pair, route: live.id, membership: live.inventory, source: pair.target, target: pair.source,
    statics: { source: back.source.tree, target: back.target.tree },
    retention: { ...pair.retention, forward: pair.retention.rollback, rollback: pair.retention.forward },
  };
  const returning = new InstalledReleaseHandoff(reverse, back, host);
  const permit = await returning.review(reverse);
  expect(permit.previousRoute).toBe(ticket.nextRoute);
  expect(permit.nextRoute).toBe(ticket.previousRoute);
  expect(reverse.route).not.toBe(ticket.nextRoute);
  const returned = await returning.execute({
    request: reverse, ticket: permit, review: handoffDeployment(reverse, permit).digest,
  });
  expect(returned.from).toBe(result.to);
  expect(returned.to).not.toBe(pair.route);
  expect(returned.plan.stack).toBe('deployed');
  expect(admissions).toHaveLength(4);
  expect(retired.size).toBe(2);
});

it('reviews the whole release deterministically, joins a lost retirement reply and returns with fresh generations', async () => {
  const { host, root, admissions, request, retired } = await fixture();
  const before = await inspectInstalledHandoff(scope, host);
  const input = await request();
  const review = await reviewInstalledHandoff(input, host);
  expect(await reviewInstalledHandoff(input, host)).toEqual(review);
  expect(JSON.stringify(review)).not.toContain(root);
  expect(review.from).toEqual(before.id);
  const forward = await applyInstalledHandoff(input, host, review);
  expect(await applyInstalledHandoff(input, host, review)).toEqual(forward);
  expect(forward.plan.stack).toBe('deployed-b');
  const reused = { ...await request(), operationId: input.operationId };
  await expect(applyInstalledHandoff(reused, host, await reviewInstalledHandoff(reused, host)))
    .rejects.toThrow('already admitted');
  expect(admissions).toHaveLength(2);
  const back = await request(), reverse = await reviewInstalledHandoff(back, host);
  const retire = host.execution.retireInstalledPredecessor;
  host.execution.retireInstalledPredecessor = vi.fn(retire).mockImplementationOnce(async (...args) => {
    await retire(...args);
    throw Error('lost owner reply');
  });
  await expect(applyInstalledHandoff(back, host, reverse)).rejects.toThrow('lost owner reply');
  host.gateway = new GatewayHandoff(root, scope);
  const restored = await applyInstalledHandoff(back, host, reverse);
  expect(restored.plan.stack).toBe('deployed');
  expect(restored.to).not.toBe(before.id);
  expect(restored.plan.revision).toBe(before.plan.revision + 2);
  expect(retired.size).toBe(2);
  expect(admissions.map(p => p.portOffset)).toEqual([10000, 10000, 0, 0]);
  const again = await request();
  const next = await applyInstalledHandoff(again, host, await reviewInstalledHandoff(again, host));
  expect(next.to).not.toBe(forward.to);
  expect(admissions.slice(4).every(permit => permit.replaces)).toBe(true);
});

it('validates both trees and all applications before dispatching the first launch', async () => {
  const { host, admissions, request, pids, root } = await fixture();
  const input = await request(), review = await reviewInstalledHandoff(input, host);
  const active = 'sample/deployed/web', pid = pids.get(active)!;
  pids.set(active, pid + 1);
  await expect(applyInstalledHandoff(input, host, review)).rejects.toThrow('stale');
  pids.set(active, pid);
  const portal = join(root, input.target.build, 'index.html');
  await writeFile(portal, 'changed');
  await expect(applyInstalledHandoff(input, host, review)).rejects.toThrow('gateway build changed');
  await writeFile(portal, 'b');
  await writeFile(join(input.apps[1]!.entry.cwd!, 'bootstrap.js'), 'changed');
  await expect(applyInstalledHandoff(input, host, review)).rejects.toThrow('changed after delivery');
  expect(admissions).toEqual([]);
});

it('refuses old owners and a direct static link without secretly adopting it', async () => {
  const { host, current, request } = await fixture();
  const input = await request();
  host.execution.getExecutionCapabilities = () => ({ ...OWNER_CAPABILITIES, installedStandby: 1 });
  await expect(inspectInstalledHandoff(scope, host)).rejects.toThrow('installedStandby@2');
  host.execution.getExecutionCapabilities = () => OWNER_CAPABILITIES;
  await unlink(current);
  await symlink(input.source.build, current);
  await expect(inspectInstalledHandoff(scope, host)).rejects.toThrow('static selector');
  await expect(reviewInstalledHandoff(input, host)).rejects.toThrow('static selector');
});

it('rejects wildcard listeners, colliding offsets and swapped application roles before launching', async () => {
  const { host, admissions, handles, request } = await fixture();
  const input = await request();
  const { gatewayRoot: _, ...native } = host;
  await expect(reviewInstalledHandoff(input, native)).rejects.toThrow('requires reviewed socket bindings');
  const sockets = { container: '4'.repeat(64), volume: 'slots', offset: input.offset, ports: { web: 3011, assets: 3010 } };
  await expect(reviewInstalledHandoff({ ...input, sockets }, native)).rejects.toThrow('Gateway root differs');
  await expect(reviewInstalledHandoff({ ...input, sockets }, {
    ...native, gateway: new GatewayHandoff(GATEWAY_STATIC_ROOT, scope),
  })).rejects.toThrow('cannot substitute');
  const web = handles.get('sample/deployed/web')!.topologyProcesses![0]!.transports!.http!;
  web.host = '0.0.0.0';
  await expect(inspectInstalledHandoff(scope, host)).rejects.toThrow('listener');
  web.host = '127.0.0.1';
  await expect(reviewInstalledHandoff({ ...input, offset: 1 }, host)).rejects.toThrow('Overlapping');
  await expect(reviewInstalledHandoff({ ...input, sockets }, host)).rejects.toThrow('Gateway role');
  expect(admissions).toHaveLength(0);
});

it('does not relaunch after an uncertain start and leaves the original route serving', async () => {
  const { host, admissions, retired, request } = await fixture();
  const input = await request(), review = await reviewInstalledHandoff(input, host);
  const start = host.execution.startInstalledStandby;
  host.execution.startInstalledStandby = async (...args) => {
    const child = await start(...args);
    if (admissions.length === 2) throw Error('reply lost');
    return child;
  };
  await expect(applyInstalledHandoff(input, host, review)).rejects.toThrow('reply lost');
  await expect(applyInstalledHandoff(input, host, review)).rejects.toThrow('Reconcile');
  expect(admissions).toHaveLength(2);
  expect((await host.gateway.selected()).id).toBe(review.from);
  expect(retired.size).toBe(0);
});

it('restores the exact prior route before delegation if draining fails', async () => {
  const { host, admissions, retired, request } = await fixture();
  const input = await request(), review = await reviewInstalledHandoff(input, host);
  host.drain = async () => { throw Error('drain failed'); };
  await expect(applyInstalledHandoff(input, host, review)).rejects.toThrow('drain failed');
  expect((await host.gateway.selected()).id).toBe(review.from);
  await expect(applyInstalledHandoff(input, host, review)).rejects.toThrow('already rolled back');
  expect(admissions).toHaveLength(2);
  expect(retired.size).toBe(0);
});

it('returns to the source while an expired admission is still reversible', async () => {
  const { host, request, retired } = await fixture();
  const input = await request(), review = await reviewInstalledHandoff(input, host);
  const clock = vi.spyOn(Date, 'now');
  host.drain = async () => { clock.mockReturnValue(input.expiresAt); };
  try {
    await expect(applyInstalledHandoff(input, host, review)).rejects.toThrow('expired');
  } finally { clock.mockRestore(); }
  expect((await host.gateway.selected()).id).toBe(review.from);
  expect(retired.size).toBe(0);
});
