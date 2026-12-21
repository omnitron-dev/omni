import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import type { IEcosystemConfig } from '../config/types.js';
import { assertExecutionCapabilities, STANDBY_OWNER_CAPABILITIES } from '../daemon/execution-capabilities.js';
import { checkListenerOperations, GatewayHandoff, type GatewayWitness } from '../infrastructure/gateway-handoff.js';
import { gatewayProbe } from '../infrastructure/gateway-probe.js';
import { drainGatewaySockets, verifySelectedSockets } from '../infrastructure/gateway-listeners.js';
import { inventory, verifySourcePorts, type InstalledHandoffHost } from '../infrastructure/installed-handoff.js';
import { artifactDirOnNode } from '../services/remote-deployer.service.js';
import { GATEWAY_STATIC_ROOT } from '../services/static-carry-forward.js';
import { stackExecutionKey } from '../shared/dto/stack-execution.js';
import { nativeReleaseHandoff, type NativeHandoffApp, type NativeHandoffPair } from './native-release-handoff.js';
import { handoffRequestFingerprint, type HandoffRequest, type HandoffTicket } from './release-handoff.js';
import { topologyRevision } from './topology-plan.js';
import type { ManagedHandoff, Slot, SlotReview } from '../config/managed-handoff.js';
export type { ManagedHandoff } from '../config/managed-handoff.js';

export interface SealedMember {
  app: string;
  directory: string;
  requestDirectory?: string;
}

/** Only this commitment, never physical installation paths, crosses the mesh. */
export function installationDigest(identity: HandoffRequest['source'], sealed: readonly SealedMember[]) {
  if (!sealed.length || new Set(sealed.map(item => item.app)).size !== sealed.length ||
      sealed.some(item => !item.requestDirectory || item.directory === item.requestDirectory))
    throw Error('Incomplete paired installation');
  return topologyRevision(['omnitron/paired-installations/v1', identity,
    [...sealed].sort((a, b) => a.app < b.app ? -1 : a.app > b.app ? 1 : 0)]);
}

export function managedInstallationDigest(review: SlotReview) {
  return installationDigest(review.identity, review.apps.map(({ name: app, directory, requestOnly }) => ({
    app, directory, ...(requestOnly && { requestDirectory: requestOnly.directory }),
  })));
}

const operation = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,126}$/;
function validOperations(ops: readonly string[] | undefined): ops is readonly string[] {
  return Array.isArray(ops) && ops.length > 0 && ops.length <= 128 && new Set(ops).size === ops.length &&
    Array.from(ops).every(op => typeof op === 'string' && operation.test(op));
}

// An application can mark operations whose semantics must survive a change
// of release with "continuity.". A different endpoint cannot stand in for
// the one receiving retries. Other probes can still be release-specific.
function continuityOperations(side: SlotReview) {
  const required = new Map<string, Map<string, Set<string>>>();
  for (const app of side.apps) {
    const listeners = new Map<string, Set<string>>();
    for (const [process, ops] of Object.entries(app.operations)) {
      if (!validOperations(ops)) throw Error('Invalid managed listener operations');
      const names = ops.filter(op => op.startsWith('continuity.'));
      if (names.some(name => !operation.test(name.slice('continuity.'.length))))
        throw Error('Invalid continuity operation');
      if (names.length) listeners.set(process, new Set(names));
    }
    if (listeners.size) required.set(app.name, listeners);
  }
  return required;
}

/** The initial bridge retains the incumbent's listener mapping even during
 * rollback. A smaller readiness declaration must not silently drop a probe.
 * Keep each release's own probe order for the exact wire response. */
export function requireInitialOperationCoverage(project: string, policy: ManagedHandoff) {
  const { a, b } = policy.slots;
  const pins = policy.initial?.listeners;
  for (const app of a.apps) {
    const target = b.apps.find(item => item.name === app.name);
    const listeners = new Set(pins?.filter(pin => pin.app === project + '/deployed/' + app.name &&
      pin.transport === 'http').map(pin => pin.process));
    const before = app.operations, after = target?.operations;
    if (!listeners.size || !before || !after || Object.keys(before).length !== listeners.size ||
        Object.keys(after).length !== listeners.size || [...listeners].some(name => {
          if (!Object.hasOwn(before, name) || !Object.hasOwn(after, name)) return true;
          const prev = before[name], next = after[name];
          return !validOperations(prev) || !validOperations(next) || prev.length !== next.length || prev.some(op => !next.includes(op));
        })) throw Error('Incomplete initial listener operation coverage');
  }
}

type LocalHost = Pick<InstalledHandoffHost, 'config' | 'execution' | 'cwd' | 'store' | 'admit'> & {
  confirmInitial?: () => Promise<void>;
};
const component = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;

function installedApps(project: string, stack: string, slot: Slot, review: SlotReview, config: IEcosystemConfig): NativeHandoffApp[] {
  const namespace = project + '/' + (slot === 'a' ? 'deployed' : 'deployed-b') + '/';
  const names = new Set(config.apps.map(app => app.name));
  if (names.size !== config.apps.length || !names.size || review.apps.length !== names.size)
    throw Error('Incomplete managed handoff deployment');
  return review.apps.map(({ name, directory, file, artifactSha256, processes, operations, requestOnly }) => {
    const app = config.apps.find(item => item.name === name);
    if (!app || !names.delete(name) || !component.test(name) || typeof directory !== 'string' || !component.test(directory) ||
        typeof file !== 'string' || file.length > 4096 || !file.split('/').every(part => component.test(part)) ||
        !/\.[cm]?js$/.test(file) || !/^[a-f0-9]{64}$/.test(artifactSha256) ||
        (requestOnly && (file.toLowerCase() === requestOnly.file.toLowerCase() || directory === requestOnly.directory)) ||
        !app.releaseRoot || app.releaseRoot !== app.cwd || !app.bootstrap || app.watch || app.script ||
        app.releaseFrom || app.releaseEntry || app.requestOnlyEntry || app.enabled === false)
      throw Error('Invalid managed application installation');
    const root = artifactDirOnNode(project, name, directory);
    const entry = { ...app, name: namespace + name, releaseRoot: root, cwd: root, bootstrap: join(root, file),
      env: { ...app.env, OMNITRON_STACK: stack } };
    return { entry, artifactSha256, processes, operations };
  });
}

/** Resolve a direction by both sealed identities. Reversing a transition
 * requires the actual opposite artifact, entry, tasks and operation review. */
export function resolveManagedHandoff(request: HandoffRequest, policy: ManagedHandoff, config: IEcosystemConfig): NativeHandoffPair {
  handoffRequestFingerprint(request);
  const { project, stack, definition } = request;
  const { nodeId, owner, inventory: retained, slots, sockets } = policy;
  const slot = isDeepStrictEqual(request.target, slots.b.identity) ? 'b' : 'a';
  const target = slots[slot];
  const source = slots[slot === 'a' ? 'b' : 'a'];
  if (policy.protocol !== 1 || nodeId !== request.nodeId || owner !== request.retention.owner ||
      retained !== request.retention.inventory || !isDeepStrictEqual(target.identity, request.target) ||
      !isDeepStrictEqual(source.identity, request.source) || (request.statics ?
        request.statics.source !== source.tree || request.statics.target !== target.tree : source.tree !== target.tree))
    throw Error('Recipient review does not bind this release pair');
  const apps = installedApps(project, stack, slot, target, config);
  const previous = installedApps(project, stack, slot === 'a' ? 'b' : 'a', source, config);
  if (previous.some(app => apps.some(next => next.entry.releaseRoot === app.entry.releaseRoot)))
    throw Error('A handoff cannot reuse the serving installation');
  if (!isDeepStrictEqual(continuityOperations(source), continuityOperations(target)))
    throw Error('Incomplete managed listener operation coverage for the return path');
  return { project, stack, nodeId, definition, source: source.identity, target: target.identity, apps, sockets,
    gateway: { manifestSha256: target.identity.manifestSha256, slot, owner, inventory: retained, build: target.build, tree: target.tree } };
}

export function managedWitness(request: HandoffRequest, policy: ManagedHandoff, local: LocalHost): GatewayWitness {
  const { execution } = local;
  const scope = request.project + '-' + request.stack;
  const sockets = policy.sockets;
  return async ({ generation }, phase) => {
    const { slot, manifestSha256, listeners } = generation;
    const side = policy.slots[slot];
    if (side.identity.manifestSha256 !== manifestSha256 || side.tree !== generation.tree || side.build !== generation.build ||
        policy.owner !== generation.owner || policy.inventory !== generation.inventory ||
        !isDeepStrictEqual(Object.keys(sockets.ports).sort(), Object.keys(listeners).sort()))
      throw Error('Gateway does not match the registered installation');
    const project = request.project;
    const stack = slot === 'a' ? 'deployed' : 'deployed-b';
    const expected = installedApps(project, request.stack, slot, side, local.config);
    const observe = async () => {
      await local.admit();
      await execution.refreshObservation?.();
      assertExecutionCapabilities(execution.getExecutionCapabilities(), STANDBY_OWNER_CAPABILITIES, 'Gateway owner');
      const plan = await execution.inspectStackExecution({ project, stack });
      if (plan.project !== project || plan.stack !== stack || plan.apps.length !== expected.length ||
          (plan.phase !== 'running' && plan.phase !== 'standby') ||
          (plan.phase === 'standby' && (phase === 'return' || manifestSha256 === request.source.manifestSha256)))
        throw Error('Gateway execution scope changed');
      const active = inventory(local, plan, manifestSha256);
      verifySourcePorts({ source: generation, sockets, offset: sockets.offset }, active);
      const remaining = new Set(expected);
      const bindings = active.flatMap(app => {
        const review = expected.find(item => item.entry.name === app.name);
        const entry = execution.getHandle(app.name)?.entry;
        const servers = app.processes.filter(process => process.type === 'server');
        if (!review || !remaining.delete(review) || app.artifact !== review.artifactSha256 ||
            !entry || entry.releaseRoot !== review.entry.releaseRoot || entry.cwd !== review.entry.cwd ||
            entry.bootstrap !== review.entry.bootstrap || entry.script || entry.watch ||
            app.releaseId !== side.identity.release || servers.length !== Object.keys(review.operations).length)
          throw Error('Gateway application changed');
        return servers.map(({ pid, name }) => {
          const operations = review.operations[name];
          if (!operations || !pid) throw Error('Missing gateway process binding');
          return { app: app.name, process: name, pid, operations };
        });
      });
      return { plan, active, bindings };
    };
    const initial = structuredClone(await observe());
    const confirm = async () => {
      if (!isDeepStrictEqual(await observe(), initial)) throw Error('Gateway changed during verification');
    };
    // A degraded incumbent must still be replaceable by its qualified return.
    // A return before delegation needs its own fresh functional evidence.
    const probe = phase === 'return' ? async () => {
      await checkListenerOperations(execution, initial.plan, manifestSha256, initial.bindings,
        gatewayProbe(execution, initial.plan, manifestSha256, initial.bindings));
    } : undefined;
    await verifySelectedSockets(scope, Object.keys(listeners), sockets, slot, confirm, undefined, undefined, probe);
  };
}

export async function managedReleaseHandoff(request: HandoffRequest, ticket: HandoffTicket | undefined,
  policy: ManagedHandoff, local: LocalHost) {
  const pair = structuredClone(request);
  const review = structuredClone(policy);
  const resolved = resolveManagedHandoff(pair, review, local.config);
  // A return to slot A has new generations and a different route. The
  // original enrollment can authorize only its own running generation.
  const initial = review.initial?.route === pair.route ? review.initial : undefined;
  const sourceApproval = initial && local.confirmInitial && { expiresAt: initial.expiresAt, confirm: local.confirmInitial };
  if (initial && (!sourceApproval || resolved.gateway.slot !== 'b' || !Number.isSafeInteger(initial.expiresAt)))
    throw Error('Missing initial source approval');
  const gateway = new GatewayHandoff(GATEWAY_STATIC_ROOT, pair, review);
  const witness = managedWitness(pair, review, local);
  return nativeReleaseHandoff(pair, {
    ...local, gateway, witness,
    ...(sourceApproval && { sourceApproval }),
    drain: async prior => {
      const selected = await gateway.selected();
      if (prior.id !== pair.route || selected.id === prior.id || selected.generation.slot !== resolved.gateway.slot ||
          selected.generation.manifestSha256 !== pair.target.manifestSha256) throw Error('Gateway drain is not bound to the transfer');
      await drainGatewaySockets(pair.project + '-' + pair.stack, Object.keys(prior.generation.listeners),
        review.sockets, prior.generation.slot, async () => {
          await local.admit();
          if ((await gateway.selected()).id !== selected.id) throw Error('Gateway changed during drain');
        });
    },
  }, async (scope, fingerprint) => {
    if (stackExecutionKey(scope) !== stackExecutionKey(pair) || fingerprint !== handoffRequestFingerprint(pair))
      throw Error('Unexpected handoff pair lookup');
    return resolved;
  }, ticket);
}
