import { describe, expect, it, vi } from 'vitest';
import type { ProcessInfoDto } from '../../src/config/types.js';
import { gatewayExecution, stoppedGatewayExecution } from '../../src/project/gateway-execution.js';
import { NodeStackStop } from '../../src/project/node-stack-stop.js';
import type { StackExecutionPlan } from '../../src/shared/dto/stack-execution.js';

const scope = { project: 'sample', stack: 'dev' };
const name = 'sample/dev/api', generation = 'first';

function fixture() {
  const owner = { mode: 'resident' as const, protocol: 1 as const, ownerId: 'owner', pid: 44, epoch: 3, lifetime: 'birth' };
  const plan: StackExecutionPlan = { ...scope, revision: 4, phase: 'running', apps: [{ name, generation }] };
  const app: ProcessInfoDto = { name, generation, pid: 12, status: 'online', cpu: 0, memory: 0, uptime: 1, restarts: 0,
    instances: 1, port: null, mode: 'bootstrap', critical: false, processes: [
      { name: 'http', type: 'server', pid: 14, status: 'online', cpu: 0, memory: 0, uptime: 1,
        instances: 1, declaredInstances: 1, restarts: 0 },
    ] };
  const watch = { name, generation, definitionRevision: 0, directory: '/app/src' };
  const workers = new Map([['one', 14], ['two', 15]]);
  const health = { generation, status: 'healthy' as const, checks: [{ name: 'http', status: 'pass' as const }], timestamp: 1 };
  const execution = {
    inspectStackExecution: vi.fn(async () => structuredClone(plan)),
    getExecutionOwnerRuntime: async () => ({ root: '/runtime', executable: '/runtime/node', commit: 'a'.repeat(40), execution: { ...owner } }),
    getExecutionOwnerPid: () => owner.pid,
    getExecutionCapabilities: () => ({ stackControl: 1 }),
    refreshObservation: vi.fn(async () => {}),
    getApp: () => app,
    getHandle: () => ({ topologyPools: new Map([['http', { getWorkerIds: () => [...workers.keys()] }]]) }),
    getWorkerHandle: (id: string) => ({ pid: workers.get(id)!, serviceName: 'http', serviceVersion: '1' }),
    getWatchedApps: () => [watch, { ...watch, name: 'other/dev/api' }],
    getHealth: vi.fn(async (_name?: string) => ({ [name]: health })),
    stopStackExecution: vi.fn(async () => { throw Error('Unexpected stop'); }),
  };
  const read = () => gatewayExecution(execution, scope, ['api']);
  return { owner, plan, app, watch, health, workers, execution, read };
}

describe('retained local gateway evidence', () => {
  it('requires a durable stopped revision and a stable owner even without handles', async () => {
    const f = fixture();
    const execution = { ...f.execution, list: () => [], getWatchedApps: () => [] };
    const read = () => stoppedGatewayExecution(execution, scope, ['api']);
    f.plan.phase = 'stopped';
    f.plan.apps = [];
    expect(await read()).toMatchObject({ revision: 4, digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    execution.refreshObservation.mockImplementationOnce(async () => { f.owner.epoch++; });
    await expect(read()).rejects.toThrow(/unchanged/);
    f.plan.revision = 0;
    await expect(read()).rejects.toThrow(/unchanged/);
    expect(f.execution.getHealth).not.toHaveBeenCalled();
  });
  it('refuses a running plan, watch, online child, process or stale generation', async () => {
    const { execution, app, plan } = fixture();
    const read = () => stoppedGatewayExecution({ ...execution, list: () => [app] }, scope, ['api']);
    await expect(read()).rejects.toThrow(/unchanged/);
    plan.phase = 'stopped';
    await expect(read()).rejects.toThrow(/unchanged/);
    execution.getWatchedApps = () => [];
    await expect(read()).rejects.toThrow(/unchanged/);
    app.status = 'stopped';
    app.pid = null;
    await expect(read()).rejects.toThrow(/unchanged/);
    app.processes = [];
    execution.getHandle = () => ({ topologyPools: new Map() });
    await expect(read()).resolves.toMatchObject({ revision: 4 });
    app.generation = 'second';
    await expect(read()).rejects.toThrow(/unchanged/);
  });
});

describe('application evidence for a running gateway', () => {
  it('probes only the declared stack and excludes volatile counters and health timestamps', async () => {
    const { read, execution, health, app, watch, owner } = fixture();
    const digest = await read();
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(execution.getHealth.mock.calls).toEqual([[name]]);
    expect(execution.refreshObservation).toHaveBeenCalledTimes(2);
    health.timestamp++;
    app.uptime++;
    expect(await read()).toBe(digest);
    watch.definitionRevision++;
    const redefined = await read();
    expect(redefined).not.toBe(digest);
    owner.epoch++;
    expect(await read()).not.toBe(redefined);
  });

  it('rejects an unproved owner, a different scope or an incomplete declaration before probing', async () => {
    const { read, execution, plan, owner } = fixture();
    await expect(gatewayExecution(execution, scope, ['api', 'api'])).rejects.toThrow(/distinct/);
    await expect(gatewayExecution(execution, scope, ['api', 'jobs'])).rejects.toThrow(/complete running/);
    plan.project = 'other';
    await expect(read()).rejects.toThrow(/complete running/);
    owner.lifetime = '';
    await expect(read()).rejects.toThrow(/authenticated/);
    expect(execution.getHealth).not.toHaveBeenCalled();
  });

  it('refuses stale readiness, watch drift and a missing worker', async () => {
    const { read, health, watch, app } = fixture();
    health.generation = 'old';
    await expect(read()).rejects.toThrow(/health/);
    health.generation = generation;
    watch.generation = 'old';
    await expect(read()).rejects.toThrow(/watch/);
    watch.generation = generation;
    app.processes![0]!.instances = 0;
    await expect(read()).rejects.toThrow(/membership/);
  });

  it('rejects a replacement child during the owner probe even if the app generation stayed online', async () => {
    const { read, app, execution, health } = fixture();
    execution.getHealth.mockImplementationOnce(async () => {
      app.processes![0]!.pid = 55;
      return { [name]: health };
    });
    await expect(read()).rejects.toThrow(/changed during health/);
  });

  it('binds every worker behind a single process row and refuses missing members', async () => {
    const { read, app, workers } = fixture();
    Object.assign(app.processes![0]!, { instances: 2, declaredInstances: 2 });
    const first = await read();
    workers.set('two', 16);
    expect(await read()).not.toBe(first);
    workers.delete('two');
    await expect(read()).rejects.toThrow(/Incomplete/);
  });
});

function reservation() {
  const { execution, plan } = fixture();
  let journal: unknown = null;
  const service = new NodeStackStop({
    kvGetSync: <T>() => journal as T | null,
    kvUpdateSync: <T>(_key: string, update: (current: T | null) => T) => (journal = update(journal as T | null)),
  }, {
    execution, definition: async () => ({ runtime: scope, fingerprint: 'one' }), containers: async () => [],
    disableResume: vi.fn(), forgetInfrastructureHold: vi.fn(), retireInfrastructure: vi.fn(), removeContainer: vi.fn(),
  });
  return { service, plan, execution };
}

describe('running gateway reservation', () => {
  it('excludes provisioning, stop and competing changes before the first await and releases on failure', async () => {
    const { service, execution } = reservation();
    const work = vi.fn(async () => 'ok');
    const operation = service.withLocalGateway(scope, 'running', async () => {
      await expect(service.prepare({ ...scope, applications: true })).rejects.toThrow(/Gateway change/);
      await expect(service.execute({ ...scope, operationId: 'unrelated' })).rejects.toThrow(/Gateway change/);
      await expect(service.withLocalGateway(scope, 'running', work)).rejects.toThrow(/gateway transition/);
      await expect(service.withLocalGateway(scope, 'stopped', work)).rejects.toThrow(/gateway transition/);
      await expect(service.withStoppedGateway(scope, 'stop', 'id', 'inventory', work)).rejects.toThrow(/gateway transition/);
      throw Error('Lost reply');
    });
    expect(service.busy).toBe(true);
    expect(() => service.assertMutable(scope)).toThrow(/gateway transition/);
    expect(() => service.assertMutable()).toThrow(/gateway transition/);
    expect(() => service.assertMutable({ ...scope, stack: 'other' })).not.toThrow();
    await expect(operation).rejects.toThrow('Lost reply');
    expect(service.busy).toBe(false);
    expect(work).not.toHaveBeenCalled();
    await expect(service.withLocalGateway(scope, 'running', work)).resolves.toBe('ok');
    expect(execution.stopStackExecution).not.toHaveBeenCalled();
  });

  it('does not authorize a stopped allocation or consume an outstanding stop review', async () => {
    const { service, plan } = reservation();
    const work = vi.fn(async () => 'ok');
    plan.phase = 'stopped';
    await expect(service.withLocalGateway(scope, 'running', work)).rejects.toThrow(/running stack/);
    plan.phase = 'running';
    const review = service.prepare({ ...scope, applications: true });
    await expect(service.withLocalGateway(scope, 'running', work)).rejects.toThrow(/stop review/);
    await review;
    await expect(service.withLocalGateway(scope, 'running', work)).rejects.toThrow(/pending stop/);
    expect(work).not.toHaveBeenCalled();
    expect(service.busy).toBe(false);
  });
});
