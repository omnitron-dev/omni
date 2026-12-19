import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { GatewayHandoff, type GatewayGeneration } from '../../src/infrastructure/gateway-handoff.js';
import { effectiveStopDefinition, recordInstalledSlot } from '../../src/project/installed-slot.js';
import { NodeStackStop } from '../../src/project/node-stack-stop.js';
import { handoffDeployment, type HandoffRequest } from '../../src/project/release-handoff.js';
import { topologyRevision } from '../../src/project/topology-plan.js';
import { releaseTreeDigest } from '../../src/release/runtime-provenance.js';
import type { StackExecutionPlan, StackExecutionScope, StackExecutionStop } from '../../src/shared/dto/stack-execution.js';

const origin = { project: 'sample', stack: 'prod' };
const request = { ...origin, applications: true };
const registration = { project: 'sample', stack: 'deployed' };
const definition = { runtime: registration, fingerprint: '1'.repeat(64) };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'installed-slot-')));
  await chmod(root, 0o755);
  await mkdir(join(root, 'state'), { mode: 0o700 });
  const store = new DaemonStateStore(createNullLogger(), join(root, 'state/slots.db'));
  cleanup.push(async () => { await store.dispose(); await rm(root, { recursive: true, force: true }); });
  const gateway = new GatewayHandoff(root, origin);
  const witness = vi.fn(async () => {});
  const plans: Record<string, StackExecutionPlan> = {
    deployed: { ...registration, phase: 'running', revision: 2, apps: [{ name: 'sample/deployed/api', generation: 'initial' }] },
    'deployed-b': { project: 'sample', stack: 'deployed-b', phase: 'running', revision: 0, apps: [] },
  };
  const execution = {
    inspectStackExecution: async (scope: StackExecutionScope) => structuredClone(plans[scope.stack]!),
    stopStackExecution: vi.fn(async ({ plan, operationId }: StackExecutionStop) => {
      expect(plan).toEqual(plans[plan.stack]);
      plans[plan.stack] = { ...plan, phase: 'stopped', revision: plan.revision + 1 };
      return { project: plan.project, stack: plan.stack, operationId, revision: plan.revision + 1,
        stopped: plan.apps.map(app => app.name), observedAt: new Date().toISOString() };
    }),
  };
  const host = { store, execution, gatewayRoot: root };
  const ports = { execution, definition: () => effectiveStopDefinition(request, definition, host),
    containers: async () => [], disableResume: vi.fn(), forgetInfrastructureHold: vi.fn(),
    retireInfrastructure: vi.fn(async () => {}), removeContainer: vi.fn(async () => {}) };
  const stops = new NodeStackStop(store, ports);
  const build = async (slot: 'a' | 'b'): Promise<Omit<GatewayGeneration, 'listeners'>> => {
    const build = slot.repeat(16), directory = join(root, build);
    await mkdir(directory);
    await chmod(directory, 0o755);
    await writeFile(join(directory, 'index.html'), slot);
    return { slot, build, tree: await releaseTreeDigest(directory, true), owner: 'c'.repeat(64),
      inventory: 'd'.repeat(64), manifestSha256: slot.repeat(64) };
  };
  const a = await build('a'), b = await build('b');
  await symlink(a.build, join(root, 'current-sample-prod'));
  await gateway.adopt({ ...a, listeners: { api: 'initial' } }, witness);
  const identity = (generation: Omit<GatewayGeneration, 'listeners'>) => ({
    release: 'r-' + generation.slot, manifestSha256: generation.manifestSha256,
    prepared: (generation.slot === 'a' ? '2' : '3').repeat(64),
  });
  const exchange = async () => {
    const current = await gateway.selected();
    const target = current.generation.slot === 'a' ? b : a;
    const source = current.generation.slot === 'a' ? 'deployed' : 'deployed-b';
    const stack = target.slot === 'a' ? 'deployed' : 'deployed-b';
    const pair: HandoffRequest = { ...origin, definition: definition.fingerprint, membership: '4'.repeat(64),
      route: current.id, nodeId: 'node', source: identity(current.generation), target: identity(target),
      retention: { owner: a.owner, inventory: a.inventory, mode: 'applications-only', continuity: 'interrupted',
        sourcePlacement: '5'.repeat(64), infrastructure: '6'.repeat(64), forward: '7'.repeat(64), rollback: '8'.repeat(64) } };
    const ticket = { request: topologyRevision(['omnitron/installed-handoff/request/v1', pair]),
      digest: '9'.repeat(64), operationId: randomUUID(), expiresAt: Date.now() + 60_000,
      previousRoute: '7'.repeat(64), nextRoute: topologyRevision(target) };
    const admission = { request: pair, ticket, review: handoffDeployment(pair, ticket).digest };
    const generation = randomUUID();
    const selected = await gateway.switch(current.id, { ...target, listeners: { api: generation } }, witness);
    const plan = plans[stack]!;
    if (plan.phase === 'stopped') plan.revision++;
    plan.phase = 'running';
    plan.apps = [{ name: 'sample/' + stack + '/api', generation }];
    plans[source]!.phase = 'stopped';
    plans[source]!.revision++;
    const receipt = { operationId: ticket.operationId, digest: ticket.digest, from: current.id, to: selected.id,
      plan: structuredClone(plan) };
    return { receipt, record: () => recordInstalledSlot(store, admission, receipt) };
  };
  return { root, store, stops, exchange, host, ports, plans };
}

it('recognizes a delegated slot after a backend restart without the original installer', async () => {
  const { host, exchange, root } = await fixture();
  const restarted = { ...host, requireRoute: false };
  await expect(effectiveStopDefinition({ ...request, stack: 'other' }, definition, restarted)).resolves.toEqual(definition);
  const forward = await exchange();
  await expect(effectiveStopDefinition(request, definition, restarted)).rejects.toThrow(/receipt/);
  forward.record();
  await expect(effectiveStopDefinition(request, definition, restarted)).resolves.toMatchObject({
    runtime: { stack: 'deployed-b' }, installed: { plan: forward.receipt.plan },
  });
  await rm(join(root, 'live-sample-prod'));
  await expect(effectiveStopDefinition(request, definition, restarted)).rejects.toThrow();
});

it('requires publication and an exact local receipt, rejects a stale stop, and follows a reviewed return', async () => {
  const { store, stops, exchange, ports, plans } = await fixture();
  const old = await stops.prepare(request);
  expect(old.execution?.stack).toBe('deployed');
  const forward = await exchange();
  await expect(stops.inspect(request)).rejects.toThrow(/receipt/);
  expect(forward.record()).toEqual(forward.receipt);
  await store.dispose();
  expect(forward.record()).toEqual(forward.receipt);
  await expect(stops.execute(old)).rejects.toThrow(/allocation changed/);
  expect(ports.disableResume).not.toHaveBeenCalled();
  expect(ports.execution.stopStackExecution).not.toHaveBeenCalled();
  const serving = await stops.inspect(request);
  expect(serving.execution).toEqual(plans['deployed-b']);
  expect(serving.definition).not.toBe(old.definition);
  const reverse = await exchange();
  await expect(stops.inspect(request)).rejects.toThrow(/slot/);
  reverse.record();
  expect(() => forward.record()).toThrow(/source changed/);
  const returned = await stops.inspect(request);
  expect(returned.execution).toEqual(plans['deployed']);
  expect(returned.definition).not.toBe(old.definition);
});

it('retires only B, disables the original resume policy and recovers its exact acknowledgement', async () => {
  const { stops, exchange, ports, store } = await fixture();
  const { record, receipt } = await exchange();
  record();
  const plan = await stops.prepare(request);
  expect(plan.execution).toEqual(receipt.plan);
  const stopped = await stops.execute(plan);
  expect(stopped.applications).toMatchObject({ stack: 'deployed-b', stopped: ['sample/deployed-b/api'] });
  expect(ports.disableResume).toHaveBeenCalledWith(registration, undefined);
  expect(ports.forgetInfrastructureHold).toHaveBeenCalledWith(registration);
  await store.dispose();
  const reopened = new NodeStackStop(store, ports);
  await expect(reopened.prepare(request)).rejects.toThrow(/existing installed slot stop/);
  expect(await reopened.execute(plan)).toEqual(stopped);
  expect(ports.execution.stopStackExecution).toHaveBeenCalledTimes(1);
  expect((await reopened.inspect(request)).execution).toMatchObject({ phase: 'stopped', stack: 'deployed-b' });
});

it('refuses ambiguous slot authority, changed generations, altered registration and an unsettled route', async () => {
  const { stops, exchange, plans, root, host } = await fixture();
  const { record, receipt } = await exchange();
  record();
  plans['deployed']!.phase = 'running';
  await expect(stops.inspect(request)).rejects.toThrow(/predecessor/);
  plans['deployed']!.phase = 'stopped';
  plans['deployed-b']!.apps[0]!.generation = 'another';
  await expect(stops.inspect(request)).rejects.toThrow(/disagree/);
  plans['deployed-b'] = receipt.plan;
  await expect(effectiveStopDefinition(request, { ...definition, fingerprint: '5'.repeat(64) }, host)).rejects.toThrow(/slot/);
  await writeFile(join(root, '.live-sample-prod.json'), JSON.stringify({
    from: receipt.from, to: receipt.to, state: 'delegating', work: 'a'.repeat(64),
  }));
  await expect(stops.inspect(request)).rejects.toThrow(/reconciliation/);
});
