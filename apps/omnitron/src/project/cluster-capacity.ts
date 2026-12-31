import type { IEcosystemAppEntry } from '../config/types.js';
import type { IStackInfo } from '../shared/dto/project.js';
import type { CapacityReport, StackCapacity, TopologySpec, TopologyWorkspace } from '../shared/dto/topology.js';
import { isDraining } from './placement-admission.js';
import { stackNodeKey, type NodeApplicationPlacement } from './stack-placement.js';
import { topologyIssues } from './topology-plan.js';

type Node = TopologySpec['nodes'][number];
type Registry = TopologyWorkspace['availableNodes'];

function enrolled(node: Node, available: Registry): boolean {
  const matches = available.filter(
    (item) =>
      item.id === node.nodeId || (item.host.toLowerCase() === node.host.toLowerCase() && item.port === node.port)
  );
  return (
    matches.length === 1 &&
    !!node.nodeId &&
    matches[0]!.id === node.nodeId &&
    matches[0]!.host === node.host &&
    matches[0]!.port === node.port &&
    !matches[0]!.draining
  );
}

function positive(value: number, min: number, max: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw Error('Invalid cluster capacity field ' + field);
  return value;
}

/** Size one co-located group using simultaneous per-host measurements.
 * Use integer arithmetic for the headroom calculation at exact boundaries. */
export function capacityBudget(policy: StackCapacity) {
  if (
    !policy ||
    !Array.isArray(policy.apps) ||
    !policy.apps.length ||
    policy.apps.length > 500 ||
    policy.apps.some((name) => typeof name !== 'string' || !name.trim()) ||
    new Set(policy.apps).size !== policy.apps.length
  )
    throw Error('Capacity requires distinct application names');
  const margin = 100 + positive(policy.headroomPercent, 0, 1000, 'headroomPercent');
  const reserve = positive(policy.reserveNodes, 1, 63, 'reserveNodes');
  const hostsNeeded = (demand: number, perNode: number, field: string) =>
    Math.ceil((positive(demand, 0, 1e12, field) * margin) / (positive(perNode, 1, 1e12, field + ' per node') * 100));
  const byConnections = hostsNeeded(policy.peakConnections, policy.connectionsPerNode, 'connections');
  const byRequests = hostsNeeded(policy.peakRequestsPerSecond, policy.requestsPerSecondPerNode, 'requests');
  const serving = Math.max(1, byConnections, byRequests);
  const required = serving + reserve;
  const price = policy.monthlyCostPerHost;
  const budget = { serving, required, byConnections, byRequests };
  if (price === undefined) return budget;
  const cents = Math.round(price?.amount * 100);
  if (
    !price ||
    typeof price.currency !== 'string' ||
    !/^[A-Z]{3}$/.test(price.currency) ||
    !Number.isSafeInteger(cents * required) ||
    cents < 0 ||
    price.amount !== cents / 100
  )
    throw Error(
      'Monthly cost requires a three-letter currency and a nonnegative amount with at most two decimal places'
    );
  return { ...budget, monthlyCost: { currency: price.currency, minimum: (cents * required) / 100 } };
}

function groupNodes(policy: StackCapacity, spec: TopologySpec) {
  if (spec.type !== 'cluster' || policy.apps.some((app) => !spec.apps.includes(app)))
    throw Error('Capacity applies only to enabled applications in a cluster');
  const group = spec.nodes.filter((node) => policy.apps.some((app) => node.apps.includes(app)));
  if (group.some((node) => !policy.apps.every((app) => node.apps.includes(app))))
    throw Error('Capacity requires every replica to host the complete application group');
  return group;
}

function hosts(nodes: Node[]) {
  return new Set(nodes.map((node) => node.host.toLowerCase()));
}

/** A single machine with two ports must not count as two independent replicas. */
export function checkCapacity(policy: StackCapacity, spec: TopologySpec, available: Registry) {
  const budget = capacityBudget(policy);
  const group = groupNodes(policy, spec);
  const pins = group.flatMap((node) => (node.nodeId ? [node.nodeId] : []));
  const pool = hosts(group);
  const count = pool.size;
  if (
    new Set(pins).size !== group.length ||
    count !== group.length ||
    spec.nodes.some(
      (node) =>
        !group.includes(node) && (pool.has(node.host.toLowerCase()) || (!!node.nodeId && pins.includes(node.nodeId)))
    )
  )
    throw Error('Capacity requires distinct pinned recipients on separate hosts');
  if (group.some((node) => !enrolled(node, available)))
    throw Error('Capacity requires exact, available fleet registrations');
  if (count < budget.required)
    throw Error('Capacity requires ' + budget.required + ' distinct hosts including reserve, found ' + count);
  return budget;
}

/** Once a replica has been touched, the next step must see it back in
 * service, even when surplus capacity would hide a failed installation. */
export function assertRestoredReplicas(
  policy: StackCapacity,
  spec: TopologySpec,
  observed: IStackInfo,
  registry: Registry,
  excluded: ReadonlySet<string>,
  now: number,
  completed: ReadonlySet<string>
) {
  if (!completed.size) return;
  const ready = new Set(
    readyReplicas(policy, spec, observed, registry, excluded, now).map((node) => stackNodeKey(node.host, node.port))
  );
  for (const node of groupNodes(policy, spec)) {
    const key = stackNodeKey(node.host, node.port);
    if (completed.has(key) && !ready.has(key)) {
      throw Error('Rollout paused: readiness after deployment is unconfirmed for ' + key);
    }
  }
}

/** Compare owner-bound observations, never logical process counts or a prior generation. */
export function readyReplicas(
  policy: StackCapacity,
  spec: TopologySpec,
  observed: IStackInfo,
  available: Registry,
  excluded: ReadonlySet<string>,
  now: number,
  omitHost?: string
) {
  const fresh = (when?: string | null) => {
    const age = now - Date.parse(when ?? '');
    return age >= 0 && age <= 30_000;
  };
  if (!fresh(observed.health?.observedAt)) return [];
  return groupNodes(policy, spec).filter((node) => {
    if (!enrolled(node, available) || node.host.toLowerCase() === omitHost?.toLowerCase() || isDraining(excluded, node))
      return false;
    if (
      !observed.config.nodes?.some(
        (n) => n.nodeId === node.nodeId && n.host === node.host && (n.port ?? 9700) === node.port
      )
    )
      return false;
    const key = stackNodeKey(node.host, node.port);
    const placements = observed.placements?.filter((p) => p.nodeKey === key);
    if (placements?.length !== 1) return false;
    const p = placements[0]!;
    if (
      !p.appsObserved ||
      !p.infrastructureObserved ||
      !p.infrastructure?.ready ||
      p.errors.length ||
      !fresh(p.observedAt)
    )
      return false;
    return policy.apps.every((name) => {
      const processes = p.apps.filter((app) => app.expected && app.name === name);
      const samples = observed.health?.apps.filter((app) => app.node === key && app.name === name);
      const process = processes[0]?.process;
      return (
        processes.length === 1 &&
        process?.status === 'online' &&
        !!process.generation &&
        samples?.length === 1 &&
        samples[0]?.status === 'healthy' &&
        samples[0].generation === process.generation
      );
    });
  });
}

export function capacityReport(
  policy: StackCapacity,
  configured: TopologySpec,
  target: TopologySpec,
  observed: IStackInfo,
  available: TopologyWorkspace['availableNodes'],
  excluded: ReadonlySet<string>,
  entries: IEcosystemAppEntry[]
): CapacityReport {
  const budget = capacityBudget(policy);
  const members = groupNodes(policy, target).filter((n) => enrolled(n, available) && !isDraining(excluded, n));
  const occupied = hosts(members);
  const planned = occupied.size;
  const suggested = structuredClone(target);
  // Only fill empty app slots deliberately provided in the target. Never
  // allocate unselected fleet members or implicitly copy unrelated jobs.
  for (const node of suggested.nodes) {
    if (occupied.size >= budget.required) break;
    if (
      node.role !== 'app' ||
      node.apps.length ||
      isDraining(excluded, node) ||
      occupied.has(node.host.toLowerCase()) ||
      !enrolled(node, available)
    )
      continue;
    node.apps = [...policy.apps];
    occupied.add(node.host.toLowerCase());
  }
  const candidate =
    planned === members.length &&
    members.length === groupNodes(policy, target).length &&
    !suggested.nodes.some((node) => isDraining(excluded, node)) &&
    occupied.size > planned &&
    occupied.size >= budget.required &&
    !topologyIssues(suggested, entries).some((item) => item.severity === 'error');
  return {
    ...budget,
    apps: [...policy.apps],
    planned,
    configured: hosts(groupNodes(policy, configured)).size,
    ready: hosts(readyReplicas(policy, configured, observed, available, excluded, Date.now())).size,
    remaining: Math.max(0, budget.required - planned),
    ...(candidate && { suggested }),
  };
}

function vacant(policy: StackCapacity, key: string, observed: IStackInfo, now: number): boolean {
  const current = observed.placements?.filter((p) => p.nodeKey === key);
  const snapshot = current?.length === 1 ? current[0] : undefined;
  const age = now - Date.parse(snapshot?.observedAt ?? '');
  return (
    !!snapshot?.appsObserved &&
    snapshot.errors.length === 0 &&
    age >= 0 &&
    age <= 30_000 &&
    policy.apps.every((name) => {
      const entries = snapshot.apps.filter((a) => a.name === name);
      return (
        entries.length === 1 &&
        entries[0]!.expected &&
        (entries[0]!.process === null || entries[0]!.process?.status === 'stopped')
      );
    })
  );
}

/** Add capacity before disturbing serving replicas. Retain the position of
 * infrastructure, migration owners and unrelated workers. Each step still
 * needs fresh admission under its lease, independent of this ordering. */
export function orderReplicaRepairs(
  policy: StackCapacity,
  placements: NodeApplicationPlacement[],
  observed: IStackInfo,
  now: number,
  migrations: readonly { app: string }[] = []
) {
  // A separate migration program may share a host with a live replica.
  // Moving that host would let consumers start before its migration runs.
  const owners = new Set(migrations.map((request) => request.app));
  const members = placements.filter(
    (p) =>
      !p.apps.some((app) => owners.has(app.name)) &&
      policy.apps.every((name) => p.apps.some((app) => app.name === name))
  );
  const empty = new Set(members.filter((p) => vacant(policy, stackNodeKey(p.node.host, p.node.port), observed, now)));
  if (!empty.size) return placements;
  const ordered = [...empty, ...members.filter((p) => !empty.has(p))];
  let next = 0;
  return placements.map((p) => (members.includes(p) ? ordered[next++]! : p));
}

/** The next host may disappear from traffic while the deployment holds its gateway.
 * Require the rest of the pool to carry the budget, retaining any extra spares.
 * An observed empty/stopped slot can be filled even during bootstrap or repair. */
export function assertRolloutCapacity(
  policy: StackCapacity,
  spec: TopologySpec,
  target: { host: string; port?: number },
  observed: IStackInfo,
  registry: Registry,
  excluded: ReadonlySet<string>,
  now: number
) {
  const { required } = checkCapacity(policy, spec, registry);
  const key = stackNodeKey(target.host, target.port);
  const member = groupNodes(policy, spec).find((node) => stackNodeKey(node.host, node.port) === key);
  if (!member) return;
  if (
    isDraining(excluded, member) ||
    !observed.config.nodes?.some(
      (n) => n.nodeId === member.nodeId && n.host === member.host && (n.port ?? 9700) === member.port
    )
  )
    throw Error('Rollout paused: the observed recipient is draining or no longer matches its configured identity');
  if (vacant(policy, key, observed, now)) return;
  const remaining = readyReplicas(policy, spec, observed, registry, excluded, now, target.host).length;
  if (remaining < required - 1) {
    throw Error(
      'Rollout paused before ' +
        key +
        ': ' +
        remaining +
        ' confirmed serving hosts would remain, ' +
        (required - 1) +
        ' required. Restore capacity and review the deployment before retrying.'
    );
  }
}
