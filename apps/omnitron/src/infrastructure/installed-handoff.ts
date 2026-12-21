import { lstat, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { IEcosystemAppEntry, IEcosystemConfig } from '../config/types.js';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import { assertExecutionCapabilities, STANDBY_OWNER_CAPABILITIES } from '../daemon/execution-capabilities.js';
import type { OrchestratorControl } from '../orchestrator/execution-contract.js';
import { installedEntryRevision, installedExecutable, requireInstalledBinding } from '../orchestrator/installed-execution.js';
import { reviewedTasks, standbyName, type StandbyPermit } from '../orchestrator/standby-topology.js';
import { topologyRevision } from '../project/topology-plan.js';
import { releaseTreeDigest, verifyLaunchRelease } from '../release/runtime-provenance.js';
import { GATEWAY_STATIC_ROOT, gatewayStaticLinkName } from '../services/static-carry-forward.js';
import { oppositeInstalledStack, stackExecutionKey, type InstalledAppBinding,
  type StackExecutionPlan, type StackExecutionScope } from '../shared/dto/stack-execution.js';
import type { GatewayGeneration, GatewayHandoff, GatewayWitness, InstalledGatewayTransfer } from './gateway-handoff.js';
import { verifyGatewayPorts, type GatewaySocketBinding } from './gateway-listeners.js';
import { gatewayProbe } from './gateway-probe.js';

/** Resolved on the recipient from verified installations and the process
 * review. Never accept entries, environment or operation lists from the wire. */
export interface InstalledHandoffInput {
  project: string;
  stack: string;
  operationId: string;
  source: GatewayGeneration;
  target: Omit<GatewayGeneration, 'listeners'>;
  apps: readonly {
    entry: IEcosystemAppEntry;
    installed: InstalledAppBinding;
    processes: StandbyPermit['processes'];
    operations: Readonly<Record<string, readonly string[]>>;
  }[];
  sockets?: GatewaySocketBinding;
  offset: number;
  expiresAt: number;
}

export interface InstalledHandoffHost {
  gateway: GatewayHandoff;
  gatewayRoot?: string;
  execution: Pick<OrchestratorControl, 'getExecutionCapabilities' | 'inspectStackExecution' | 'getApp' | 'getHandle' |
    'refreshObservation' | 'startInstalledStandby' | 'retireInstalledPredecessor'>;
  config: IEcosystemConfig;
  cwd: string;
  store: Pick<DaemonStateStore, 'kvGetSync' | 'kvUpdateSync'>;
  witness: GatewayWitness;
  /** Isolated gateway fixtures only. The native selector always probes its own listeners. */
  probe?: InstalledGatewayTransfer['probe'];
  drain: InstalledGatewayTransfer['drain'];
  /** Revalidate the receiver's authenticated owner, inventory and placement. */
  admit: InstalledGatewayTransfer['admit'];
  /** The original enrollment's live rollback evidence, local to the receiver. */
  sourceApproval?: { expiresAt: number; confirm: () => Promise<void> };
}

export interface InstalledHandoffReview {
  digest: string;
  from: string;
  inventory: string;
  plan: StackExecutionPlan;
  destination: StackExecutionPlan;
}

export interface InstalledHandoffReceipt {
  digest: string;
  from: string;
  to: string;
  plan: StackExecutionPlan;
  operationId: string;
}

type Checkpoint = { request: string; phase: 'starting' } | {
  request: string;
  phase: 'switching';
  candidate: StackExecutionPlan;
  listeners: InstalledGatewayTransfer['listeners'];
};

const hash = /^[a-f0-9]{64}$/;
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,126}$/;

function validate(input: InstalledHandoffInput, host: InstalledHandoffHost) {
  const { source, target, offset, apps, sockets } = input;
  stackExecutionKey(input);
  const root = resolve(host.gatewayRoot ?? GATEWAY_STATIC_ROOT);
  if (!sockets && root === GATEWAY_STATIC_ROOT)
    throw Error('Native installed handoff requires reviewed socket bindings');
  host.gateway.assertRoot(root);
  if (root === GATEWAY_STATIC_ROOT && host.probe !== undefined)
    throw Error('Native installed handoff cannot substitute its readiness probe');
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(input.operationId) || !Number.isSafeInteger(input.expiresAt) ||
      !isAbsolute(host.cwd) || !Number.isSafeInteger(offset) || offset < 1 || offset > 65534 ||
      !Array.isArray(apps) || !apps.length || apps.length > 128 ||
      ![source.manifestSha256, target.manifestSha256, target.tree].every(value => hash.test(value)) ||
      !/^[a-f0-9]{16}$/.test(target.build) || source.manifestSha256 === target.manifestSha256 ||
      source.owner !== target.owner || source.inventory !== target.inventory ||
      !['a', 'b'].includes(source.slot) || target.slot !== (source.slot === 'a' ? 'b' : 'a') ||
      (sockets && (sockets.offset !== offset ||
        !isDeepStrictEqual(Object.keys(sockets.ports).sort(), Object.keys(source.listeners).sort()))))
    throw Error('Invalid installed handoff scope or gateway pair');
  assertExecutionCapabilities(host.execution.getExecutionCapabilities(), STANDBY_OWNER_CAPABILITIES, 'Installed handoff');
  return root === GATEWAY_STATIC_ROOT ? undefined : host.probe;
}

async function verifyStatic(root: string, generation: InstalledHandoffInput['target']) {
  const path = join(root, generation.build);
  const info = await lstat(path);
  if (!info.isDirectory() || (info.mode & 0o022) || !(info.mode & 0o001) || await realpath(path) !== path ||
      (info.uid !== 0 && info.uid !== process.getuid?.()) ||
      await releaseTreeDigest(path, true, false, [], undefined, info.uid === 0 ? 'administrator' : 'service') !== generation.tree)
    throw Error('Installed gateway build changed');
  return path;
}

function permits(input: InstalledHandoffInput, plan: StackExecutionPlan, destination: StackExecutionPlan) {
  const { project, apps, source, target } = input;
  const from = source.slot === 'a' ? 'deployed' : 'deployed-b';
  const to = oppositeInstalledStack(from);
  const first = destination.phase === 'running' && !destination.apps.length && source.slot === 'a';
  if (plan.project !== project || plan.stack !== from || plan.phase !== 'running' || plan.apps.length !== apps.length ||
      destination.project !== project || destination.stack !== to ||
      (!first && (destination.phase !== 'stopped' || destination.apps.length !== apps.length)) ||
      new Set(apps.map(app => app.entry.name)).size !== apps.length ||
      Object.values(source.listeners).some(id => !plan.apps.some(app => app.generation === id)))
    throw Error('Incomplete or incompatible handoff inventories');
  return apps.map(({ entry, installed, processes, operations }): StandbyPermit => {
    const index = plan.apps.findIndex(app => app.name.replace('/' + from + '/', '/' + to + '/') === entry.name);
    const active = plan.apps[index], prior = destination.apps[index];
    if (!active || (!first && (!prior || prior.name !== entry.name)) ||
        !entry.releaseRoot || !entry.bootstrap || entry.watch || entry.script || entry.env?.['OMNITRON_STACK'] !== input.stack ||
        (installed.consumer ?? installed).manifestSha256 !== target.manifestSha256 ||
        !processes.length || new Set(processes.map(p => p.name)).size !== processes.length ||
        !Object.keys(operations).length || Object.entries(operations).some(([name, ops]) =>
          !processes.some(p => p.name === name) || !Array.isArray(ops) || !ops.length || ops.length > 128 ||
          new Set(ops).size !== ops.length || ops.some(op => typeof op !== 'string' || !identifier.test(op))))
      throw Error('Invalid installed application or listener review');
    for (const process of processes) reviewedTasks(process.tasks);
    const permit: StandbyPermit = { source: active.name, generation: active.generation, sourceManifest: source.manifestSha256,
      ...(prior && { replaces: prior.generation }), installed, processes, expiresAt: input.expiresAt,
      portOffset: target.slot === 'b' ? input.offset : 0 };
    if (standbyName(permit) !== entry.name) throw Error('Standby application identity changed');
    return permit;
  });
}

type InitialListenerBinding = import('../config/managed-handoff.js').InitialListenerBinding;
type InventoryHost = { execution: Pick<OrchestratorControl, 'getApp' | 'getHandle'> };

export function inventory(host: InventoryHost, plan: StackExecutionPlan, manifest: string) {
  return collectInventory(host, plan, manifest);
}

/** The first enrollment additionally pins all listener PIDs. Only the
 * original serving slot may have pre-existing wildcard bindings. */
export function initialInventory(host: InventoryHost, plan: StackExecutionPlan, manifest: string,
  bindings: readonly InitialListenerBinding[], declared: ReadonlyMap<number, string>) {
  if ((plan.stack !== 'deployed' && plan.stack !== 'requests') ||
      (plan.stack === 'requests' && bindings.some(pin => pin.host !== '127.0.0.1')) ||
      plan.phase !== 'running' || !bindings.length || bindings.length > 256 ||
      new Set(bindings.map(item => item.port)).size !== bindings.length)
    throw Error('Invalid initial socket inventory');
  const reviewed = new Map(bindings.map(item => [item.port, item]));
  const active = collectInventory(host, plan, manifest, reviewed, declared);
  if (reviewed.size) throw Error('Incomplete initial socket inventory');
  return active;
}

function collectInventory(host: InventoryHost, plan: StackExecutionPlan, manifest: string,
  initial?: Map<number, InitialListenerBinding>, declared?: ReadonlyMap<number, string>) {
  const ports = new Set<number>();
  return plan.apps.map(({ name, generation }) => {
    const info = host.execution.getApp(name);
    const handle = host.execution.getHandle(name);
    const release = info?.release;
    if (!info || info.name !== name || info.generation !== generation || info.status !== 'online' ||
        release?.state !== 'confirmed' || release.launchId !== generation ||
        (release.consumer ?? release).manifestSha256 !== manifest || !info.processes?.length ||
        !handle?.topologyProcesses?.length || handle.name !== name || handle.status !== 'online')
      throw Error('Installed process or release changed');
    const processes = info.processes.map(({ name: process, type, pid, status, instances, declaredInstances }) => {
      if (status !== 'online' || instances !== declaredInstances || !instances ||
          (type === 'server' && (!pid || instances !== 1))) throw Error('Incomplete installed process inventory');
      return { name: process, type, pid, instances };
    });
    const topology = handle.topologyProcesses.map(({ name: process, instances, transports }) => {
      if (initial && declared && transports?.http && !transports.websocket) {
        const pin = [...initial.values()].find(item => item.app === name && item.process === process &&
          item.transport === 'websocket' && declared.has(item.port));
        if (pin) transports = { ...transports, websocket: { host: pin.host, port: pin.port, path: declared.get(pin.port)! } };
      }
      return { name: process, instances: instances ?? 1, ...(transports && { transports }) };
    });
    if (topology.length !== processes.length || new Set(processes.map(p => p.name)).size !== topology.length ||
        !topology.some(child => child.transports?.http))
      throw Error('Incomplete installed topology');
    for (const child of topology) {
      const process = processes.find(p => p.name === child.name);
      if (!process || child.instances !== process.instances || (process.type === 'server') !== !!child.transports)
        throw Error('Installed process differs from topology');
      for (const transport of ['http', 'websocket'] as const) {
        const listener = child.transports?.[transport];
        if (!listener) continue;
        if (initial) {
          const pin = initial.get(listener.port);
          if (!pin || !initial.delete(listener.port) || pin.host !== listener.host ||
              pin.app !== name || pin.process !== child.name || pin.transport !== transport ||
              pin.pid !== process.pid || !Number.isSafeInteger(pin.pid) || pin.pid < 1)
            throw Error('Initial listener differs from the resident process');
        }
        if ((listener.host !== '127.0.0.1' && !(initial && listener.host === '0.0.0.0')) || !Number.isSafeInteger(listener.port) ||
            listener.port < 1 || listener.port > 65535 || ports.has(listener.port))
          throw Error('Unsafe installed listener address');
        ports.add(listener.port);
      }
    }
    return { name, generation, processes, topology,
      releaseId: (release.consumer ?? release).releaseId, artifact: release.artifactSha256 };
  });
}

/** Bind roles to the application which actually serves the port. Checking
 * only membership of the port set would accept two swapped routes. */
export function verifySourcePorts(input: Pick<InstalledHandoffInput, 'source' | 'offset' | 'sockets'>, active: ReturnType<typeof inventory>) {
  const serving = new Map<number, string>();
  const shift = input.source.slot === 'a' ? 0 : input.offset;
  for (const app of active) for (const child of app.topology) {
    for (const listener of [child.transports?.http, child.transports?.websocket]) {
      if (!listener) continue;
      const port = listener.port - shift;
      if (port < 1 || port + input.offset > 65535 || serving.has(port + input.offset) || serving.has(port - input.offset))
        throw Error('Overlapping installed listener addresses');
      serving.set(port, app.generation);
    }
  }
  for (const [role, port] of Object.entries(input.sockets?.ports ?? {})) {
    if (!Number.isSafeInteger(port) || serving.get(port) !== input.source.listeners[role])
      throw Error('Gateway role is bound to a different application');
  }
}

type InspectionHost = Pick<InstalledHandoffHost, 'gateway' | 'gatewayRoot' | 'execution'>;

async function live(scope: StackExecutionScope, host: InspectionHost) {
  const { project, stack: publicStack } = scope;
  stackExecutionKey(scope);
  await host.execution.refreshObservation?.();
  assertExecutionCapabilities(host.execution.getExecutionCapabilities(), STANDBY_OWNER_CAPABILITIES, 'Installed handoff');
  const root = host.gatewayRoot ?? GATEWAY_STATIC_ROOT;
  const selected = await host.gateway.selected();
  const source = selected.generation;
  if (await readlink(join(root, gatewayStaticLinkName(project, publicStack))) !== 'live-' + project + '-' + publicStack + '/portal' ||
      await host.gateway.preservationId(join(root, source.build), source.tree) !== selected.id)
    throw Error('The reviewed gateway is not live');
  const stack = source.slot === 'a' ? 'deployed' : 'deployed-b';
  const plan = await host.execution.inspectStackExecution({ project, stack });
  const destination = await host.execution.inspectStackExecution({ project, stack: oppositeInstalledStack(stack) });
  if (plan.project !== project || plan.stack !== stack || plan.phase !== 'running' || !plan.apps.length ||
      destination.project !== project || destination.stack !== oppositeInstalledStack(stack) ||
      plan.apps.some(app => !app.name.startsWith(project + '/' + stack + '/')) ||
      Object.values(source.listeners).some(id => !plan.apps.some(app => app.generation === id)))
    throw Error('Gateway listeners differ from the serving execution plan');
  const active = inventory(host, plan, source.manifestSha256);
  return { selected, plan, destination, active };
}

/** Receiver-only read. It cannot authorize an application start or convert
 * a legacy static link. Both process membership and the live portal must agree. */
export async function inspectInstalledHandoff(scope: StackExecutionScope, host: InspectionHost) {
  const { selected, plan, destination, active } = await live(scope, host);
  const first = selected.generation.slot === 'a' && destination.phase === 'running' && !destination.apps.length;
  if (!first && (destination.phase !== 'stopped' || destination.apps.length !== plan.apps.length ||
      destination.apps.some((app, i) => app.name !== plan.apps[i]?.name.replace('/' + plan.stack + '/', '/' + destination.stack + '/'))))
    throw Error('The inactive gateway slot cannot accept a new generation');
  await verifyStatic(host.gatewayRoot ?? GATEWAY_STATIC_ROOT, selected.generation);
  if (!isDeepStrictEqual(await live(scope, host), { selected, plan, destination, active }))
    throw Error('Installed gateway changed during inspection');
  return { ...selected, plan, destination, inventory: topologyRevision(active) };
}

async function confirmRunningSource(input: InstalledHandoffInput, host: InstalledHandoffHost) {
  const approval = host.sourceApproval;
  if (!approval) return;
  const deadline = Math.min(approval.expiresAt, input.expiresAt);
  if (!Number.isSafeInteger(deadline) || Date.now() >= deadline) throw Error('Initial source approval expired');
  await approval.confirm();
  if (Date.now() >= deadline) throw Error('Initial source approval expired');
}

async function inspect(input: InstalledHandoffInput, host: InstalledHandoffHost) {
  await host.admit();
  await confirmRunningSource(input, host);
  const { selected, plan, destination, active } = await live(input, host);
  if (!isDeepStrictEqual(selected.generation, input.source)) throw Error('Serving gateway changed');
  verifySourcePorts(input, active);
  const from = selected.id;
  const digest = topologyRevision({ input, from, plan, destination, active });
  return { review: { digest, from, inventory: topologyRevision(active), plan, destination }, active };
}

/** Verify the entire pair before starting even the first passive process. */
export async function reviewInstalledHandoff(input: InstalledHandoffInput, host: InstalledHandoffHost): Promise<InstalledHandoffReview> {
  input = structuredClone(input);
  validate(input, host);
  const { review } = await inspect(input, host);
  permits(input, review.plan, review.destination);
  const root = host.gatewayRoot ?? GATEWAY_STATIC_ROOT;
  await verifyStatic(root, input.source);
  await verifyStatic(root, input.target);
  for (const { entry, installed } of input.apps) {
    const evidence = await verifyLaunchRelease(entry, input.operationId, [installedExecutable(entry, host.cwd)]);
    requireInstalledBinding(evidence, installedEntryRevision(entry, host.config, host.cwd), installed);
  }
  await host.witness(await host.gateway.selected(), 'serving');
  if ((await inspect(input, host)).review.digest !== review.digest)
    throw Error('Serving inventory changed during installed handoff review');
  return review;
}

function route(input: InstalledHandoffInput, plan: StackExecutionPlan, candidate: StackExecutionPlan): GatewayGeneration {
  const roles = Object.entries(input.source.listeners).map(([role, previous]) => {
    const index = plan.apps.findIndex(app => app.generation === previous);
    const replacement = candidate.apps[index];
    if (!replacement) throw Error('Gateway role has no replacement listener');
    return [role, replacement.generation] as const;
  });
  return { ...input.target, listeners: Object.fromEntries(roles) };
}

async function prepare(input: InstalledHandoffInput, host: InstalledHandoffHost, review: InstalledHandoffReview,
  key: string, request: string): Promise<Extract<Checkpoint, { phase: 'switching' }>> {
  if (!isDeepStrictEqual(await reviewInstalledHandoff(input, host), review))
    throw Error('Installed handoff review is stale');
  const { plan, destination } = review;
  const approved = permits(input, plan, destination);
  const started = new Map<string, string>();
  host.store.kvUpdateSync<string>('installed-retirement:' + stackExecutionKey(input) + ':' + input.operationId, previous => {
    if (previous !== null && previous !== request) throw Error('Worker operation was already admitted for another handoff');
    return request;
  });
  // One source selector admits at most one series of launches. A lost reply
  // without confirmed generation evidence cannot authorize another start.
  host.store.kvUpdateSync<Checkpoint>(key, previous => {
    if (previous) throw Error('An installed handoff is already recorded');
    return { request, phase: 'starting' };
  });
  const observed = async () => {
    const { review: current, active } = await inspect(input, host);
    if (topologyRevision({ input, from: current.from, plan: current.plan, destination, active }) !== review.digest ||
        input.expiresAt <= Date.now()) throw Error('Serving deployment changed before handoff');
    const target = current.destination;
    const pending = destination.apps.filter(a => !started.has(a.name));
    if (target.revision !== destination.revision || target.apps.length !== pending.length + started.size ||
        pending.some(app => !target.apps.some(other => isDeepStrictEqual(app, other))) ||
        [...started].some(([name, generation]) => !target.apps.some(app => app.name === name && app.generation === generation)) ||
        target.phase !== (started.size && destination.phase === 'stopped' ? 'standby' : destination.phase))
      throw Error('Passive deployment changed during startup');
    return { candidate: target, active };
  };
  for (const [i, { entry }] of input.apps.entries()) {
    await observed();
    const child = await host.execution.startInstalledStandby(entry, host.config, approved[i]!);
    if (child.name !== entry.name || child.status !== 'online' || !child.generation)
      throw Error('Unconfirmed passive application');
    started.set(child.name, child.generation);
  }
  const { candidate, active } = await observed();
  const passive = inventory(host, candidate, input.target.manifestSha256);
  if (input.sockets) {
    const [base, shifted] = input.target.slot === 'b' ? [active, passive] : [passive, active];
    verifyGatewayPorts(input.sockets, base.map(a => a.topology), shifted.map(a => a.topology));
  }
  const listeners = passive.flatMap(app => {
    const reviewed = input.apps.find(item => item.entry.name === app.name);
    const servers = app.processes.filter(process => process.type === 'server');
    if (!reviewed || !servers.length || servers.length !== Object.keys(reviewed.operations).length)
      throw Error('Unreviewed standby listener');
    return servers.map(({ name, pid }) => {
      const operations = reviewed.operations[name];
      if (!pid || !operations) throw Error('Missing standby operation');
      return { app: app.name, process: name, pid, operations };
    });
  });
  // Persist the *original* passive plan and listener PIDs, including before
  // an RPC timeout. After activation a reused slot reports another revision.
  const checkpoint = { request, phase: 'switching', candidate, listeners } as const;
  host.store.kvUpdateSync<Checkpoint>(key, prior => {
    if (prior?.phase !== 'starting' || prior.request !== request) throw Error('Installed handoff reservation changed');
    return checkpoint;
  });
  return checkpoint;
}

/** The same operation implements both directions. Once the gateway may
 * have dispatched retirement, only its exact durable request can be retried.
 * Returning to a retired release requires a new review and passive processes. */
export async function applyInstalledHandoff(input: InstalledHandoffInput, host: InstalledHandoffHost,
  review: InstalledHandoffReview): Promise<InstalledHandoffReceipt> {
  input = structuredClone(input);
  review = structuredClone(review);
  const fixtureProbe = validate(input, host);
  if (!hash.test(review.from) || !hash.test(review.digest)) throw Error('Invalid installed handoff review');
  const key = 'installed-handoff:' + stackExecutionKey(input) + ':' + review.from;
  const request = topologyRevision({ input, review, bindings: input.apps.map(({ entry }) =>
    installedEntryRevision(entry, host.config, host.cwd)) });
  const previous = host.store.kvGetSync<Checkpoint>(key, { strict: true });
  if (previous && (previous.request !== request || previous.phase !== 'switching'))
    throw Error('Reconcile the recorded installed handoff before attempting a new start');
  const { candidate, listeners } = previous ?? await prepare(input, host, review, key, request);
  const { operationId } = input;
  const admit = async () => {
    await host.admit();
    await host.execution.refreshObservation?.();
    const { project, stack } = review.plan;
    const original = await host.execution.inspectStackExecution({ project, stack });
    // An acknowledged or in-flight stop is only recoverable by rejoining
    // its original operation. Never treat it as a fresh dispatch.
    if (original.phase !== 'running') {
      if (!previous || !['stopping', 'stopped'].includes(original.phase))
        throw Error('Unexpected predecessor retirement');
      return;
    }
    await confirmRunningSource(input, host);
    if (!isDeepStrictEqual(original, review.plan) ||
        topologyRevision(inventory(host, original, input.source.manifestSha256)) !== review.inventory ||
        input.expiresAt <= Date.now()) throw Error('Installed admission expired or predecessor changed');
  };
  const selected = await host.gateway.switch(review.from, route(input, review.plan, candidate), host.witness, {
    execution: host.execution, stop: { operationId, plan: review.plan }, candidate, listeners,
    probe: fixtureProbe ?? gatewayProbe(host.execution, candidate, input.target.manifestSha256, listeners),
    admit, drain: host.drain, ...(input.sockets && { sockets: input.sockets }),
  });
  const { plan, destination, selected: current } = await live(input, host);
  const revision = candidate.revision + (candidate.phase === 'standby' ? 1 : 0);
  if (selected.id !== current.id || !isDeepStrictEqual(plan, { ...candidate, phase: 'running', revision }) ||
      !isDeepStrictEqual(destination, { ...review.plan, phase: 'stopped', revision: review.plan.revision + 1 }))
    throw Error('The owner did not confirm the installed gateway assignment');
  return { digest: review.digest, from: review.from, to: selected.id, plan, operationId };
}
