import { describe, expect, it } from 'vitest';
import { nodePlacement, observeStack } from '../../src/project/stack-observation.js';
import { observeStackHealth } from '../../src/project/stack-health.js';
import type { IStackInfo } from '../../src/shared/dto/project.js';
import type { ProcessInfoDto } from '../../src/config/types.js';

const base: IStackInfo = {
  name: 'prod',
  type: 'cluster',
  status: 'running',
  config: {
    type: 'cluster',
    apps: ['api'],
    nodes: [
      { host: 'a', role: 'app' },
      { host: 'b', role: 'app' },
    ],
  },
  nodes: [],
  apps: [
    {
      name: 'api',
      handleKey: 'sample/prod/api',
      status: 'stopped',
      pid: null,
      instances: 0,
      uptime: 0,
      restarts: 0,
      cpu: 0,
      memory: 0,
      port: null,
    },
  ],
  infrastructure: { ready: false, services: {} },
  portRange: null,
  startedAt: null,
  attachedAt: null,
  uptime: 0,
};
const process = (name = 'sample/deployed/api', pid = 10): ProcessInfoDto => ({
  name,
  pid,
  status: 'online',
  instances: 1,
  uptime: 1000,
  restarts: 2,
  cpu: 3,
  memory: 100,
  port: 8080,
  mode: 'bootstrap',
  critical: false,
});
const infra = {
  ready: true,
  services: { redis: { status: 'running' as const, containerName: 'sample-prod-redis', port: 6379 } },
};
const at = '2026-10-31T12:00:00.000Z';
const node = (index: number, processes: ProcessInfoDto[] | null) =>
  nodePlacement('sample', base, base.config.nodes![index]!, processes, infra, at);

describe('node-qualified stack observations', () => {
  it('leaves conflicting aliases on one node unknown regardless of order', () => {
    const stopped = { ...process('sample/prod/api'), status: 'stopped' as const };
    const active = process('sample/deployed/api', 20);
    for (const inventory of [[stopped, active], [active, stopped]]) {
      const placement = node(0, inventory);
      expect(placement).toMatchObject({
        appsObserved: false, apps: [{ name: 'api', expected: true, process: null }],
        errors: ['Ambiguous process inventory for api'],
      });
      const observed = observeStack(base, [placement]);
      expect(observed.apps[0]).toMatchObject({ status: 'unknown', pid: null });
      const health = new Map([[placement.nodeKey, { [active.name]: { status: 'healthy', checks: [] } }]]);
      expect(observeStackHealth(observed, health, at).health?.status).toBe('unknown');
    }
  });

  it('rejects duplicate records even in an explicitly selected slot, but counts a single deployed alias once', () => {
    const deployed = { ...base, name: 'deployed' };
    const target = base.config.nodes![0]!;
    const active = process();
    expect(nodePlacement('sample', deployed, target, [active], infra, at)).toMatchObject({
      appsObserved: true, apps: [{ name: 'api', process: active }], errors: [],
    });
    expect(nodePlacement('sample', base, target, [active, process(active.name, 20)], infra, at, 'deployed'))
      .toMatchObject({ appsObserved: false, apps: [{ process: null }], errors: ['Ambiguous process inventory for api'] });
  });

  it.each(['deployed', 'deployed-b'] as const)('reads the serving %s slot without counting the other slot or public alias', slot => {
    const other = slot === 'deployed' ? 'deployed-b' : 'deployed';
    const selected = { ...process('sample/' + slot + '/api', 42), generation: 'active' };
    const retired = { ...process('sample/' + other + '/api', 41), generation: 'previous' };
    const unrelated = [retired, process('sample/' + other + '/old-worker'), process('sample/prod/api')];
    const placement = (processes: ProcessInfoDto[] | null) =>
      nodePlacement('sample', base, base.config.nodes![0]!, processes, infra, at, slot);
    const active = placement([...unrelated, selected]);
    expect(active.apps).toEqual([{ name: 'api', expected: true, process: selected }]);
    expect(active.errors).toEqual([]);
    const live = observeStack(base, [active]);
    expect(live.apps).toMatchObject([{ handleKey: selected.name, generation: selected.generation, pid: 42, instances: 1 }]);
    const healthy = { status: 'healthy', generation: selected.generation, checks: [] };
    const observe = (info: IStackInfo, answers: Record<string, typeof healthy>) =>
      observeStackHealth(info, new Map([[active.nodeKey, answers]]), at);
    expect(observe(live, { [selected.name]: healthy }).health?.status).toBe('healthy');
    expect(observe(live, { [retired.name]: healthy }).health?.status).toBe('unknown');
    expect(observe(live, { [selected.name]: { ...healthy, generation: retired.generation } }).health?.status).toBe('unknown');
    const missing = observe(observeStack(live, [placement(unrelated)]), { [retired.name]: healthy });
    expect(missing.placements![0]!.apps).toEqual([{ name: 'api', expected: true, process: null }]);
    expect(missing.apps[0]).toMatchObject({ status: 'stopped', pid: null, instances: 0, health: 'not-running' });
    expect(missing.apps[0]!.generation).toBeUndefined();
    expect(observe(observeStack(live, [placement(null)]), { [retired.name]: healthy }).health?.status).toBe('unknown');
  });

  it('reports preserved infrastructure drift on its node while the application stays online', () => {
    const issue = { code: 'infrastructure.preservation-drift', state: 'blocked' as const, resource: 'sample-prod-queue',
      message: 'Container identity differs from the preservation review.', scope: { project: 'sample', stack: 'prod' } };
    const changed = nodePlacement('sample', base, base.config.nodes![0]!, [process()], { ...infra, ready: false, preservationIssues: [issue] }, at);
    const result = observeStack(base, [changed, node(1, [process()])]);
    expect(result).toMatchObject({ status: 'degraded', apps: [{ status: 'online' }],
      infrastructure: { ready: false, preservationIssues: [issue] },
      placements: [{ errors: [issue.resource + ': ' + issue.message] }, { errors: [] }] });
    expect(observeStack(result, [node(0, [process()]), node(1, [process()])])).toMatchObject({ status: 'running', infrastructure: { ready: true } });
  });

  it('keeps launch identity on physical replicas and never carries a stale aggregate receipt', () => {
    const release = { state: 'confirmed' as const, releaseId: 'sample-release', manifestSha256: 'a'.repeat(64),
      artifactSha256: 'b'.repeat(64), launchId: 'launch-1', observedAt: at, basis: 'verified-launch' as const };
    const worker = { ...process(), pid: null, generation: 'launch-1', release };
    const single = observeStack(base, [node(0, [worker])]);
    expect(single.apps[0]).toMatchObject({ generation: 'launch-1', release });
    const multiple = observeStack(single, [node(0, [worker]), node(1, [
      { ...worker, generation: 'launch-2', release: { ...release, launchId: 'launch-2' } },
    ])]);
    expect(multiple.apps[0]!.generation).toBeUndefined();
    expect(multiple.apps[0]!.release).toBeUndefined();
    expect(multiple.placements!.map(p => p.apps[0]!.process!.generation)).toEqual(['launch-1', 'launch-2']);
    const missing = observeStack(single, [node(0, null)]);
    expect(missing.apps[0]!.generation).toBeUndefined();
    expect(missing.apps[0]!.release).toBeUndefined();
  });

  it('retains two replicas with identical names and independent infrastructure on both nodes', () => {
    const result = observeStack(base, [node(0, [process()]), node(1, [process(undefined, 20)])]);
    expect(result.apps[0]).toMatchObject({ status: 'online', instances: 2, cpu: 6, memory: 200, pid: null });
    expect(result.placements!.map((p) => p.apps[0]!.process!.pid)).toEqual([10, 20]);
    expect(Object.keys(result.infrastructure.services)).toEqual(['a:9700/redis', 'b:9700/redis']);
  });
  it('never assigns another project or another stack by app basename', () => {
    const result = observeStack(base, [
      node(0, [process('foreign/deployed/api'), process('sample/dev/api')]),
      node(1, []),
    ]);
    expect(result.apps[0]).toMatchObject({ status: 'stopped', pid: null });
  });
  it('does not let one healthy replica hide an unreachable node', () => {
    const result = observeStack(base, [node(0, [process()]), node(1, null)]);
    expect(result.status).toBe('degraded');
    expect(result.apps[0]!.status).toBe('degraded');
    expect(result.placements![1]).toMatchObject({ appsObserved: false, apps: [{ process: null, expected: true }] });
  });
  it('distinguishes absent from unobserved, including a completely disconnected stack', () => {
    expect(observeStack(base, [node(0, []), node(1, [])]).status).toBe('stopped');
    const disconnected = observeStack(base, [node(0, null), node(1, null)]);
    expect(disconnected.status).toBe('unknown');
    expect(disconnected.apps[0]!.status).toBe('unknown');
  });
  it('allows an infrastructure-only node without inventing application replicas', () => {
    const onlyServices = nodePlacement('sample', base, { host: 'db', role: 'database' }, [], infra, at);
    const result = observeStack(base, [node(0, [process()]), onlyServices]);
    expect(result.apps[0]).toMatchObject({ status: 'online', instances: 1 });
    expect(onlyServices.apps).toEqual([]);
    const explicit = nodePlacement('sample', base, { host: 'db', role: 'database', apps: ['api'] }, [], infra, at);
    expect(explicit.apps).toEqual([{ name: 'api', expected: true, process: null }]);
  });
  it('reports unexpected replicas instead of silently counting them as desired', () => {
    const misplaced = nodePlacement('sample', base, { host: 'db', role: 'database', apps: [] }, [process()], infra, at);
    expect(observeStack(base, [node(0, [process()]), misplaced]).status).toBe('degraded');
    expect(misplaced.errors).toContain('Applications are running outside their configured placement');
  });
});
