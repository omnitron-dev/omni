import { describe, expect, it } from 'vitest';
import {
  capacityBudget,
  checkCapacity,
  assertRolloutCapacity,
  capacityReport,
  orderReplicaRepairs,
} from '../../src/project/cluster-capacity.js';
import { assertPlacementOpen, drainingEndpoints } from '../../src/project/placement-admission.js';
import { observeStackHealth } from '../../src/project/stack-health.js';
import { orderMigrationPlacements } from '../../src/services/migration-target.js';
import type { IStackInfo } from '../../src/shared/dto/project.js';
import type { TopologySpec, StackCapacity } from '../../src/shared/dto/topology.js';

const now = Date.now();
const when = new Date(now).toISOString();
const group = ['api', 'stream'];
const apps = group.map((name) => ({ name, script: name + '.js' }));
const policy: StackCapacity = {
  apps: group,
  peakConnections: 14400,
  peakRequestsPerSecond: 1500,
  connectionsPerNode: 6000,
  requestsPerSecondPerNode: 650,
  reserveNodes: 1,
  headroomPercent: 30,
};
const nodes = Array.from({ length: 5 }, (_, i) => ({
  nodeId: 'id-' + i,
  host: 'worker-' + i,
  port: 9700,
  role: 'app' as const,
  apps: group,
}));
const registry = nodes.map((n) => ({ id: n.nodeId, name: n.host, host: n.host, port: n.port }));
const spec: TopologySpec = { version: 1, type: 'cluster', nodes, apps: group };
const excluded = new Set<string>();
const first = nodes[0]!;
const key = (host: string) => host + ':9700';
function view() {
  const info = {
    type: 'cluster',
    apps,
    config: structuredClone(spec),
    placements: nodes.map((n) => ({
      nodeKey: key(n.host),
      host: n.host,
      port: n.port,
      appsObserved: true,
      infrastructureObserved: true,
      infrastructure: { ready: true, services: {} },
      observedAt: when,
      errors: [],
      apps: group.map((name) => ({
        name,
        expected: true,
        process: {
          name: 'demo/test/' + name,
          generation: n.nodeId + name,
          status: 'online',
        },
      })),
    })),
  } as unknown as IStackInfo;
  return observeStackHealth(
    info,
    new Map(
      nodes.map((n) => [
        key(n.host),
        Object.fromEntries(
          group.map((name) => ['demo/test/' + name, { generation: n.nodeId + name, status: 'healthy', checks: [] }])
        ),
      ])
    ),
    when
  );
}

describe('cluster capacity', () => {
  it.each([
    [1200, 125, 2],
    [6000, 625, 3],
    [14400, 1500, 5],
    [28800, 3000, 8],
    [0, 2000, 5],
  ])(
    'sizes %i connections and %i requests/s with a full reserve',
    (peakConnections, peakRequestsPerSecond, required) => {
      expect(capacityBudget({ ...policy, peakConnections, peakRequestsPerSecond })).toMatchObject({
        serving: required - 1,
        required,
      });
    }
  );
  it('explains the bottleneck and prices the full reserve without rounding down', () => {
    const price = (amount: number) => capacityBudget({ ...policy, monthlyCostPerHost: { amount, currency: 'EUR' } });
    expect(price(49.99)).toMatchObject({
      byConnections: 4,
      byRequests: 3,
      monthlyCost: { currency: 'EUR', minimum: 249.95 },
    });
    for (const invalid of [NaN, Infinity, -1, 0.001]) expect(() => price(invalid)).toThrow(/cost/);
    expect(capacityBudget({ ...policy, peakConnections: 0 })).toEqual({
      byConnections: 0,
      byRequests: 3,
      serving: 3,
      required: 4,
    });
  });
  it('refuses invalid limits, implicit recipients and co-located ports', () => {
    for (const n of [NaN, Infinity, 0, -1, 0.5])
      expect(() => capacityBudget({ ...policy, connectionsPerNode: n })).toThrow();
    expect(() => checkCapacity(policy, { ...spec, nodes: nodes.slice(1) }, registry)).toThrow(/requires 5/);
    expect(() => checkCapacity(policy, spec, registry.slice(1))).toThrow(/exact/);
    const same = { ...first, host: nodes[1]!.host, port: 9710 };
    expect(() => checkCapacity(policy, { ...spec, nodes: [same, ...nodes.slice(1)] }, registry)).toThrow(/distinct/);
    expect(() => checkCapacity(policy, { ...spec, nodes: [...nodes, { ...same, apps: [] }] }, registry)).toThrow(
      /distinct/
    );
    expect(() => checkCapacity(policy, { ...spec, nodes: [...nodes, { ...same, apps: ['api'] }] }, registry)).toThrow(
      /complete/
    );
  });
  it('proposes complete additions only on enrolled empty app hosts without changing the source', () => {
    const draft = { ...spec, nodes: [{ ...first, apps: [] }, ...nodes.slice(1)] };
    const report = capacityReport(policy, spec, draft, view(), registry, excluded, apps);
    expect(report).toMatchObject({ required: 5, planned: 4, remaining: 1, ready: 5, suggested: spec });
    expect(draft.nodes[0]!.apps).toEqual([]);
    for (const available of [
      registry.slice(1),
      registry.slice(0, -1),
      registry.map((r) => ({ ...r, draining: true })),
    ]) {
      expect(capacityReport(policy, spec, draft, view(), available, excluded, apps).suggested).toBeUndefined();
    }
    const dep = [{ ...apps[0]!, dependsOn: ['other'] }, apps[1]!];
    expect(capacityReport(policy, spec, draft, view(), registry, excluded, dep)).toMatchObject({ remaining: 1 });
    expect(capacityReport(policy, spec, draft, view(), registry, excluded, dep).suggested).toBeUndefined();
  });
  it('will not begin the next step on a heartbeat, stale health or partial inventory', () => {
    const admit = (v: IStackInfo, time = now, drain = excluded) =>
      assertRolloutCapacity(policy, spec, first, v, registry, drain, time);
    expect(() => admit(view())).not.toThrow();
    expect(() => admit(view(), now + 30001)).toThrow(/paused/);
    expect(() => admit(view(), now - 1)).toThrow(/paused/);
    expect(() => admit(view(), now, new Set([key(nodes[1]!.host)]))).toThrow(/3 confirmed/);
    for (const breakObservation of [
      (v: IStackInfo) => {
        v.placements![1]!.infrastructure!.ready = false;
      },
      (v: IStackInfo) => {
        v.health!.apps[2]!.generation = 'prior';
      },
      (v: IStackInfo) => {
        v.placements![1]!.appsObserved = false;
      },
      (v: IStackInfo) => {
        v.config.nodes![1]!.nodeId = 'other';
      },
      (v: IStackInfo) => {
        v.placements![1]!.apps.pop();
      },
      (v: IStackInfo) => {
        v.health!.apps.push(v.health!.apps[2]!);
      },
    ]) {
      const v = view();
      breakObservation(v);
      expect(() => admit(v)).toThrow(/paused/);
    }
  });
  it('can fill a positively observed stopped slot during repair, never an unknown slot', () => {
    const v = view();
    v.health!.apps = [];
    v.placements![0]!.apps.forEach((a) => {
      a.process = null;
    });
    expect(() => assertRolloutCapacity(policy, spec, first, v, registry, excluded, now)).not.toThrow();
    v.placements![0]!.errors.push('Ambiguous inventory');
    expect(() => assertRolloutCapacity(policy, spec, first, v, registry, excluded, now)).toThrow(/paused/);
    v.placements![0]!.errors = [];
    v.placements![0]!.appsObserved = false;
    expect(() => assertRolloutCapacity(policy, spec, first, v, registry, excluded, now)).toThrow(/paused/);
  });
  it('guards legacy migrations only when declaring a shared cluster pool', () => {
    const migration = {
      mode: 'script' as const,
      app: 'api',
      service: 'sql',
      database: 'api',
      source: 'src/migrate.ts',
      release: 'dist/migrate.js',
    };
    const placements = [{ apps }, { apps }];
    expect(orderMigrationPlacements([migration], placements)).toEqual(placements);
    expect(() => orderMigrationPlacements([migration], placements, true)).toThrow(/exactly one/);
  });
  it('keeps a live co-located migration owner first even if this delays the rollout', () => {
    const requests = [
      {
        app: 'migrator',
        service: 'sql',
        database: 'api',
        mode: 'config' as const,
        source: 'src/migrate.ts',
        release: 'dist/migrate.js',
      },
    ];
    const live = { node: first, apps: [...apps, { name: 'migrator', script: 'migrate.js' }] };
    const spare = { node: nodes[1]!, apps };
    const placements = orderMigrationPlacements(requests, [spare, live], true);
    const v = view();
    v.placements![1]!.apps.forEach((app) => {
      app.process = null;
    });
    const ordered = orderReplicaRepairs(policy, placements, v, now, requests);
    expect(ordered).toEqual([live, spare]);
    expect(() => assertRolloutCapacity(policy, spec, ordered[0]!.node, v, registry, excluded, now)).toThrow(/paused/);
  });
  it('fills all three vacancies on a five-to-eight host expansion before rolling a serving host', () => {
    const v = view();
    const larger = { ...policy, peakConnections: 28800, peakRequestsPerSecond: 3000 };
    const added = ['5', '6', '7'].map((i) => ({ ...first, host: 'worker-' + i, nodeId: 'id-' + i }));
    const all = [...nodes, ...added];
    const enrolled = all.map((n) => ({ id: n.nodeId, name: n.host, host: n.host, port: n.port }));
    const target = { ...spec, nodes: all };
    v.config.nodes = all;
    for (const n of added) {
      const p = structuredClone(v.placements![0]!);
      p.host = n.host;
      p.nodeKey = key(n.host);
      p.apps.forEach((app) => {
        app.process = null;
      });
      v.placements!.push(p);
    }
    const steps = all.map((node) => ({ node, apps }));
    const order = orderReplicaRepairs(larger, steps, v, now);
    expect(order.map((p) => p.node)).toEqual([...added, ...nodes]);
    expect(steps.map((p) => p.node)).toEqual(all);
    expect(() => assertRolloutCapacity(larger, target, first, v, enrolled, excluded, now)).toThrow(/4 confirmed/);
    expect(() => assertRolloutCapacity(larger, target, order[0]!.node, v, enrolled, excluded, now)).not.toThrow();
    expect(orderReplicaRepairs(larger, steps, v, now + 30001)).toEqual(steps);
  });
  it('observes the administrative address separately from registration IDs and fails on read error', async () => {
    const fleet = { listDrainingEndpoints: async () => [{ address: first.host.toUpperCase(), port: 9700 }] };
    expect(await drainingEndpoints(fleet)).toEqual(new Set([key(first.host)]));
    await expect(assertPlacementOpen(fleet, [first])).rejects.toThrow(/draining/);
    await expect(assertPlacementOpen(fleet, [{ ...first, port: 9800 }])).resolves.toBeUndefined();
    await expect(
      assertPlacementOpen(
        {
          listDrainingEndpoints: async () => {
            throw Error('unavailable');
          },
        },
        nodes
      )
    ).rejects.toThrow(/unavailable/);
  });
});
