import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { IEcosystemConfig } from '../config/types.js';
import type { GatewayGeneration } from '../infrastructure/gateway-handoff.js';
import { ensureStandbySockets, verifySelectedSockets } from '../infrastructure/gateway-listeners.js';
import { initialInventory, verifySourcePorts } from '../infrastructure/installed-handoff.js';
import { verifyGatewayWebSocket } from '../infrastructure/gateway-websocket.js';
import { initialWebSockets } from './initial-websocket.js';
import { initialPairDigest, observeInitialListeners, startInitialListeners, verifyInitialListeners, type InitialListeners, type InitialListenerHost,
  type InitialReceipt } from '../orchestrator/initial-handoff.js';
import { validRequestOnlyEntry } from '../release/origin.js';
import { assertResidentApplicationRuntime } from '../services/host-upgrade.js';
import { artifactDirOnNode } from '../services/remote-deployer.service.js';
import { admitInstalledApp } from './native-release-handoff.js';
import { requireInitialOperationCoverage, resolveManagedHandoff, type ManagedHandoff } from './managed-handoff.js';
import { stackDefinitionFingerprint } from './node-stack-stop.js';
import type { HandoffRequest } from './release-handoff.js';
import { topologyRevision } from './topology-plan.js';

type Binding = {
  request: HandoffRequest;
  policy: ManagedHandoff;
  generation: GatewayGeneration;
};

export function requestInstallations({ request, policy, generation }: Binding, config: IEcosystemConfig) {
  const pair = resolveManagedHandoff(request, policy, config);
  const initial = policy.initial;
  const { a, b } = policy.slots;
  const source = initial?.source;
  if (!initial || !source || request.route !== initial.route || generation.slot !== 'a' ||
      source.project !== pair.project || source.stack !== 'deployed' || source.phase !== 'running' ||
      source.apps.length !== pair.apps.length || new Set(source.apps.map(app => app.generation)).size !== pair.apps.length ||
      source.apps.some(app => !app.generation) || pair.gateway.slot !== 'b' || generation.build !== a.build ||
      generation.tree !== a.tree || generation.manifestSha256 !== pair.source.manifestSha256 ||
      generation.inventory !== policy.inventory || generation.owner !== policy.owner ||
      !isDeepStrictEqual(Object.keys(generation.listeners).sort(), Object.keys(policy.sockets.ports).sort()) ||
      Object.values(generation.listeners).some(id => !source.apps.some(app => app.generation === id)))
    throw Error('No matching initial listener allocation');
  const apps = pair.apps.map((item, index) => {
    const { name, requestOnly, file } = b.apps[index]!;
    if (!requestOnly || !validRequestOnlyEntry(requestOnly.file, file) ||
        requestOnly.profile.portOffset !== policy.sockets.offset ||
        !/^[a-f0-9]{64}$/.test(requestOnly.adapterSha256) ||
        !source.apps.some(app => app.name === pair.project + '/deployed/' + name) ||
        [...a.apps, ...b.apps].some(app => app.name === name && app.directory === requestOnly.directory))
      throw Error('The request-only group requires its own reviewed installation');
    const cwd = artifactDirOnNode(pair.project, name, requestOnly.directory);
    const entry = { ...item.entry, name: pair.project + '/requests/' + name,
      cwd, releaseRoot: cwd, bootstrap: join(cwd, requestOnly.file) };
    return { candidate: { ...item, entry }, requestOnly };
  });
  requireInitialOperationCoverage(pair.project, policy);
  return { pair, initial, apps };
}

export async function initialListenerInput(binding: Binding, host: InitialListenerHost): Promise<InitialListeners> {
  const { pair, initial, apps } = requestInstallations(binding, host.config);
  const owner = await host.execution.getExecutionOwnerRuntime?.();
  assertResidentApplicationRuntime(owner);
  if (stackDefinitionFingerprint(owner) !== binding.policy.owner)
    throw Error('Initial listener execution owner changed');
  const verified: InitialListeners['apps'][number][] = [];
  for (const { candidate, requestOnly } of apps) {
    const { installed, entry, operations } = await admitInstalledApp(candidate, pair, host, 'requests');
    const normal = pair.apps[verified.length]!;
    const active = await admitInstalledApp(normal, pair, host, 'applications');
    const ordinary = { entry: active.entry, installed: active.installed };
    const seals = await initialPairDigest(ordinary.entry, entry);
    verified.push({ installed, entry, ordinary, seals, operations, adapterSha256: requestOnly.adapterSha256,
      requestOnly: requestOnly.profile });
  }
  return { operationId: initial.operationId, expiresAt: initial.expiresAt, source: initial.source,
    sourceManifest: pair.source.manifestSha256, stack: pair.stack, owner, apps: verified };
}

/** Resolve roles by the source application's full name, never by incidental
 * process order. HTTP and websocket roles may belong to the same member. */
export function initialRoute(binding: Binding, receipt: InitialReceipt): GatewayGeneration {
  const { policy, request, generation } = binding;
  const { source } = policy.initial!;
  const { plan } = receipt;
  const { build, tree, identity } = policy.slots.b;
  if (plan.project !== request.project || plan.stack !== 'requests' || plan.phase !== 'running' ||
      source.apps.length !== plan.apps.length || new Set(plan.apps.map(app => app.generation)).size !== plan.apps.length ||
      source.apps.some(app => !plan.apps.some(next =>
        next.name === app.name.replace('/deployed/', '/requests/') && next.generation &&
        !source.apps.some(old => old.generation === next.generation))))
    throw Error('Unexpected request-only listener membership');
  const listeners = Object.fromEntries(Object.entries(generation.listeners).map(([role, id]) => {
    const member = source.apps.find(app => app.generation === id);
    const next = plan.apps.find(app => app.name === member?.name.replace('/deployed/', '/requests/'));
    if (!next) throw Error('Missing request-only listener');
    return [role, next.generation];
  }));
  return { slot: 'b', build, tree, manifestSha256: identity.manifestSha256, inventory: policy.inventory,
    owner: policy.owner, listeners };
}

export function requestSocketBindings(policy: ManagedHandoff, receipt: InitialReceipt) {
  const pins = policy.initial?.listeners;
  if (!pins?.length) throw Error('Missing initial listener review');
  const oldPids = new Set(pins.map(pin => pin.pid));
  return pins.map(pin => {
    const app = pin.app.replace('/deployed/', '/requests/');
    const [member, duplicate] = receipt.listeners.filter(item => item.app === app && item.process === pin.process);
    const port = pin.port + policy.sockets.offset;
    if (app === pin.app || !member || duplicate || !Number.isSafeInteger(member.pid) || member.pid < 1 ||
        oldPids.has(member.pid) ||
        !Number.isSafeInteger(port) || port <= pin.port || port > 65535)
      throw Error('Missing or ambiguous request-only listener binding');
    return { ...pin, app, pid: member.pid, host: '127.0.0.1' as const, port };
  });
}

/** Bring up only the independently sealed listener role. No communication
 * failure, including a lost reply from startApp, authorizes stopping the source. */
export async function prepareInitialGroup(binding: Binding, host: InitialListenerHost, confirm: () => Promise<void>) {
  const { request, policy, generation } = binding;
  const input = await initialListenerInput(binding, host);
  const scope = request.project + '-' + request.stack;
  const roles = Object.keys(generation.listeners);
  await verifySelectedSockets(scope, roles, policy.sockets, 'a', confirm, undefined, policy.initial?.listeners);
  const receipt = await startInitialListeners(input, { ...host, confirm });
  const target = initialRoute(binding, receipt);
  const pins = requestSocketBindings(policy, receipt);
  const webSockets = initialWebSockets(host.execution);
  const recheck = async () => {
    await confirm();
    await observeInitialListeners(input, host, receipt);
    const declared = await webSockets(receipt.plan, target.manifestSha256, pins);
    const members = initialInventory(host, receipt.plan, target.manifestSha256, pins, declared);
    verifySourcePorts({ source: target, offset: policy.sockets.offset, sockets: policy.sockets }, members);
    if (topologyRevision(input) !== receipt.digest) throw Error('Request-only allocation differs from its initial review');
  };
  await recheck();
  await ensureStandbySockets(scope, roles, policy.sockets, recheck);
  await verifySelectedSockets(scope, roles, policy.sockets, 'b', recheck, undefined, pins);
  const declared = await webSockets(receipt.plan, target.manifestSha256, pins);
  for (const [port, path] of declared) await verifyGatewayWebSocket(port, path);
  if (declared.size) await verifySelectedSockets(scope, roles, policy.sockets, 'b', recheck, undefined, pins);
  await verifyInitialListeners(input, host, receipt);
  await confirm();
  return { target, receipt };
}
