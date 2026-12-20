import { isDeepStrictEqual } from 'node:util';
import type { ManagedHandoff } from '../config/managed-handoff.js';
import { assertExecutionCapabilities } from '../daemon/execution-capabilities.js';
import { gatewaySelection, type GatewayHandoff, type GatewaySelection } from '../infrastructure/gateway-handoff.js';
import { verifySelectedSockets } from '../infrastructure/gateway-listeners.js';
import { initialInventory, verifySourcePorts } from '../infrastructure/installed-handoff.js';
import type { OrchestratorControl } from '../orchestrator/execution-contract.js';
import { assertResidentApplicationRuntime } from '../services/host-upgrade.js';
import { stackExecutionKey, type StackExecutionScope } from '../shared/dto/stack-execution.js';
import { managedInstallationDigest, requireInitialOperationCoverage } from './managed-handoff.js';
import { initialWebSockets } from './initial-websocket.js';
import { stackDefinitionFingerprint } from './node-stack-stop.js';
import { topologyRevision } from './topology-plan.js';

type Observer = Pick<OrchestratorControl, 'inspectStackExecution' | 'getExecutionCapabilities' |
  'getApp' | 'getHandle' | 'refreshObservation' | 'getExecutionOwnerRuntime' | 'getExecutionOwnerPid'>;

export interface InitialRouteHost {
  execution: Observer;
  gateway: Pick<GatewayHandoff, 'adopt' | 'selected'>;
  confirm: () => Promise<void>;
}

/** Derive the listener map from the local port review. Application list
 * order is independent of both the proxy unit order and the launch order. */
export function incumbentRoute(scope: StackExecutionScope, policy: ManagedHandoff): GatewaySelection {
  stackExecutionKey(scope);
  const { initial, slots: { a, b }, sockets } = policy;
  const plan = initial?.source;
  if (policy.protocol !== 1 || !initial?.listeners?.length || !plan || plan.project !== scope.project ||
      plan.stack !== 'deployed' || plan.phase !== 'running' || !Number.isSafeInteger(plan.revision) || plan.revision < 0 ||
      a.identity.manifestSha256 === b.identity.manifestSha256 || a.identity.prepared === b.identity.prepared ||
      a.identity.release === b.identity.release || a.apps.length !== b.apps.length || !a.apps.length ||
      plan.apps.length !== a.apps.length || new Set(plan.apps.map(item => item.generation)).size !== a.apps.length ||
      new Set(a.apps.map(item => item.name)).size !== a.apps.length ||
      a.apps.some(item => !b.apps.some(next => next.name === item.name)) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(initial.operationId) ||
      !Number.isSafeInteger(initial.expiresAt)) throw Error('Invalid incumbent application review');
  const members = new Map(plan.apps.map(member => [member.name, member.generation]));
  const ports = new Map(initial.listeners.map(pin => [pin.port, pin]));
  if (members.size !== plan.apps.length || ports.size !== initial.listeners.length ||
      initial.listeners.some(pin => !members.has(pin.app)) ||
      a.apps.some(({ name }) => {
        const key = scope.project + '/deployed/' + name;
        return !members.get(key) || !initial.listeners!.some(pin => pin.app === key && pin.transport === 'http');
      })) throw Error('Incomplete incumbent application review');
  requireInitialOperationCoverage(scope.project, policy);
  const listeners = Object.fromEntries(Object.entries(sockets.ports).map(([role, port]) => {
    const binding = ports.get(port);
    const id = binding && members.get(binding.app);
    if (!id) throw Error('Gateway port has no reviewed owner');
    return [role, id];
  }));
  const selection = gatewaySelection(scope, { slot: 'a', owner: policy.owner, inventory: policy.inventory,
    build: a.build, tree: a.tree, manifestSha256: a.identity.manifestSha256, listeners });
  if (selection.id !== initial.route) throw Error('Initial route differs from its reviewed generation');
  return selection;
}

/** First enrollment uses only the old owner's read-only execution inventory.
 * It cannot grant a standby permit or perform a worker transfer. */
export async function reviewInitialRoute(scope: StackExecutionScope, policy: ManagedHandoff, host: InitialRouteHost) {
  const selected = incumbentRoute(scope, policy);
  const { execution } = host;
  const initial = policy.initial!;
  const { source } = initial;
  const { a, b } = policy.slots;
  const installations = managedInstallationDigest(b);
  const webSockets = initialWebSockets(execution);
  const observe = async () => {
    await host.confirm();
    if (initial.expiresAt <= Date.now()) throw Error('Initial gateway review expired');
    assertExecutionCapabilities(execution.getExecutionCapabilities(), {
      stackControl: 1, installedStackStart: 1, stoppedStackReconciliation: 1, executionScopes: 1, applicationRuntimeResolution: 2,
    }, 'Initial route');
    const owner = await execution.getExecutionOwnerRuntime?.();
    assertResidentApplicationRuntime(owner);
    if (!owner.execution?.lifetime || execution.getExecutionOwnerPid?.() !== owner.execution.pid ||
        stackDefinitionFingerprint(owner) !== policy.owner) throw Error('Initial gateway execution owner changed');
    await execution.refreshObservation?.();
    const plan = await execution.inspectStackExecution({ project: scope.project, stack: 'deployed' });
    const other = await execution.inspectStackExecution({ project: scope.project, stack: 'deployed-b' });
    if (!isDeepStrictEqual(plan, source) || other.project !== scope.project || other.stack !== 'deployed-b' ||
        other.phase !== 'running' || other.apps.length || other.revision !== 0)
      throw Error('Initial gateway execution scope changed');
    const declared = await webSockets(plan, selected.generation.manifestSha256, initial.listeners!);
    const active = initialInventory(host, plan, selected.generation.manifestSha256, initial.listeners!, declared);
    verifySourcePorts({ source: selected.generation, offset: policy.sockets.offset, sockets: policy.sockets }, active);
    for (const app of active) {
      const reviewed = a.apps.find(item => app.name === scope.project + '/deployed/' + item.name);
      if (!reviewed || reviewed.artifactSha256 !== app.artifact || app.releaseId !== a.identity.release)
        throw Error('Incumbent artifact changed');
    }
    return topologyRevision(active);
  };
  const inventory = await observe();
  const confirm = async () => {
    if (await observe() !== inventory) throw Error('Incumbent process changed during inspection');
  };
  await verifySelectedSockets(scope.project + '-' + scope.stack, Object.keys(selected.generation.listeners),
    policy.sockets, 'a', confirm, undefined, initial.listeners);
  const digest = topologyRevision(['omnitron/initial-route/v1', scope.project, scope.stack, policy, inventory]);
  return { ...selected, inventory, digest, installations, plan: source };
}

/** Publication may be interrupted between the live and current links.
 * Reopening the exact review is safe. No executable, path or listener
 * spec crosses the management RPC. */
export async function adoptInitialRoute(scope: StackExecutionScope, policy: ManagedHandoff, host: InitialRouteHost,
  digest: string) {
  const review = await reviewInitialRoute(scope, policy, host);
  if (review.digest !== digest) throw Error('Initial gateway approval changed');
  const witness = async (selection: Readonly<GatewaySelection>) => {
    if (selection.id !== review.id || !isDeepStrictEqual(selection.generation, review.generation) ||
        !isDeepStrictEqual(await reviewInitialRoute(scope, policy, host), review))
      throw Error('Initial gateway changed during adoption');
  };
  const adopted = await host.gateway.adopt(review.generation, witness, digest);
  await witness(adopted);
  if (!isDeepStrictEqual(await host.gateway.selected(), adopted)) throw Error('Initial gateway was not retained');
  return adopted.id;
}
