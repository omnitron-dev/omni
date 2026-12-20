import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import type { ManagedHandoff } from '../config/managed-handoff.js';
import { GatewayHandoff, gatewaySelection, type GatewaySelection } from '../infrastructure/gateway-handoff.js';
import { inspectInstalledHandoff, type InstalledHandoffHost, type InstalledHandoffReceipt } from '../infrastructure/installed-handoff.js';
import type { OrchestratorControl } from '../orchestrator/execution-contract.js';
import { GATEWAY_STATIC_ROOT } from '../services/static-carry-forward.js';
import { oppositeInstalledStack, stackExecutionKey, type StackExecutionScope } from '../shared/dto/stack-execution.js';
import type { NodeStackStopRequest, NodeStopDefinition } from './node-stack-stop.js';
import { installedHandoffAdmission, verifyHandoffReceipt, type HandoffExecution } from './release-handoff.js';
import { topologyRevision } from './topology-plan.js';

interface InstalledSlot {
  execution: HandoffExecution;
  receipt: InstalledHandoffReceipt;
  digest: string;
}

const slotKey = (scope: StackExecutionScope) => 'release:installed-slot:' + stackExecutionKey(scope);
const slotDigest = (execution: HandoffExecution, receipt: InstalledHandoffReceipt) =>
  topologyRevision(['omnitron/installed-slot/v1', execution, receipt]);

function verifySlot(slot: InstalledSlot, scope: StackExecutionScope) {
  const { execution, receipt } = slot;
  const { plan } = verifyHandoffReceipt(execution, receipt);
  if (slot.digest !== slotDigest(execution, receipt) || stackExecutionKey(execution.request) !== stackExecutionKey(scope) ||
      !Number.isSafeInteger(plan.revision) || plan.revision < 0 ||
      plan.apps.some(app => !app.name.startsWith(stackExecutionKey(plan) + '/') || !app.generation) ||
      new Set(plan.apps.map(app => app.name)).size !== plan.apps.length ||
      new Set(plan.apps.map(app => app.generation)).size !== plan.apps.length)
    throw Error('Invalid installed slot receipt');
}

/** Record the recipient's exact result before replying to the controller.
 * Replaying an acknowledged operation may recover this record, never replace a later assignment. */
export function recordInstalledSlot(store: Pick<DaemonStateStore, 'kvUpdateSync'>, execution: HandoffExecution,
  receipt: InstalledHandoffReceipt): InstalledHandoffReceipt {
  const scope = execution.request;
  const next = { execution, receipt, digest: slotDigest(execution, receipt) };
  verifySlot(next, scope);
  return store.kvUpdateSync<InstalledSlot>(slotKey(scope), current => {
    if (current) {
      verifySlot(current, scope);
      if (current.digest === next.digest) return current;
      const prior = current.execution.request;
      if (receipt.from !== current.receipt.to || receipt.operationId === current.receipt.operationId ||
          scope.definition !== prior.definition || scope.nodeId !== prior.nodeId || !isDeepStrictEqual(scope.source, prior.target))
        throw Error('Installed handoff source changed');
    }
    if (receipt.plan.stack !== oppositeInstalledStack(current?.receipt.plan.stack ?? 'deployed'))
      throw Error('Installed handoff did not change the serving slot');
    return next;
  }).receipt;
}

interface SlotHost {
  store: Pick<DaemonStateStore, 'kvGetSync'>;
  execution: Pick<OrchestratorControl, 'inspectStackExecution'>;
  gatewayRoot?: string;
  requireRoute?: boolean;
}

type SlotObservation = GatewaySelection & Pick<Awaited<ReturnType<typeof inspectInstalledHandoff>>, 'inventory' | 'plan'>;

/** Enrollment describes the original processes only. Once work has moved,
 * follow the recipient's durable assignment through both directions. A live
 * link without the matching assignment cannot authorize that change. */
export async function inspectEnrolledSlot(scope: StackExecutionScope, definition: string,
  policy: Pick<ManagedHandoff, 'nodeId' | 'owner' | 'inventory' | 'slots'>,
  host: Pick<InstalledHandoffHost, 'store' | 'gateway' | 'gatewayRoot' | 'execution'>,
  initial: () => Promise<SlotObservation>): Promise<SlotObservation> {
  const read = () => host.store.kvGetSync<InstalledSlot>(slotKey(scope), { strict: true });
  const saved = read();
  if (saved === null) {
    const observed = await initial();
    if (read() !== null) throw Error('Installed assignment changed during enrollment');
    return observed;
  }

  verifySlot(saved, scope);
  const { execution: { request, ticket }, receipt } = saved;
  const admission = installedHandoffAdmission(request, host.store);
  if (!admission || !isDeepStrictEqual(ticket, admission.ticket) || request.definition !== definition ||
      request.nodeId !== policy.nodeId || request.retention.owner !== policy.owner ||
      request.retention.inventory !== policy.inventory || gatewaySelection(scope, admission.source).id !== receipt.from)
    throw Error('The installed assignment differs from its admission');
  const live = await inspectInstalledHandoff(scope, host);
  const { listeners: _listeners, ...route } = live.generation;
  const target = policy.slots[route.slot];
  const source = policy.slots[route.slot === 'a' ? 'b' : 'a'];
  const prior = admission.verified.plan;
  if (!isDeepStrictEqual(request.source, source.identity) || !isDeepStrictEqual(request.target, target.identity) ||
      admission.source.slot === route.slot || admission.source.tree !== source.tree || admission.source.build !== source.build ||
      admission.source.owner !== policy.owner || admission.source.inventory !== policy.inventory ||
      route.owner !== policy.owner || route.inventory !== policy.inventory || route.tree !== target.tree ||
      route.build !== target.build || route.manifestSha256 !== target.identity.manifestSha256 ||
      topologyRevision(route) !== ticket.nextRoute || live.id !== receipt.to || !isDeepStrictEqual(live.plan, receipt.plan) ||
      prior.phase !== 'running' || prior.revision < 0 || !Number.isSafeInteger(prior.revision + 1) ||
      !isDeepStrictEqual(live.destination, { ...prior, phase: 'stopped', revision: prior.revision + 1 }) ||
      !isDeepStrictEqual(saved, read()) || !isDeepStrictEqual(admission, installedHandoffAdmission(request, host.store)))
    throw Error('The installed assignment or its retired predecessor changed during inspection');
  return live;
}

/** Resolve stop authority only on the recipient, after its unique managedOrigin
 * registration was checked. A published link alone may still be awaiting the
 * worker transfer. A missing receipt never grants permission to stop the other slot. */
export async function effectiveStopDefinition(scope: NodeStackStopRequest, base: NodeStopDefinition,
  host: SlotHost): Promise<NodeStopDefinition> {
  if (!base.runtime || !scope.applications) return base;
  const key = slotKey(scope);
  const saved = host.store.kvGetSync<InstalledSlot>(key, { strict: true });
  if (saved) verifySlot(saved, scope);
  const canonical = base.runtime.project === scope.project && base.runtime.stack === 'deployed';
  if (!canonical) {
    if (!saved && host.requireRoute === false) return base;
    throw Error('An installed handoff requires the canonical managed allocation');
  }
  const root = host.gatewayRoot ?? GATEWAY_STATIC_ROOT;
  const gateway = new GatewayHandoff(root, scope);
  // A backend restart can remove the launcher. It cannot revoke a durable
  // assignment, or make an unconfirmed selection safe to stop as slot A.
  if (!saved && host.requireRoute === false && !await gateway.hasSelectionState()) return base;
  const { id, generation } = await gateway.selected();
  const { listeners, ...route } = generation;
  const stack = route.slot === 'a' ? 'deployed' : 'deployed-b';
  const runtime = { project: scope.project, stack };
  const opposite = { project: scope.project, stack: oppositeInstalledStack(stack) };
  const plan = await host.execution.inspectStackExecution(runtime);
  const other = await host.execution.inspectStackExecution(opposite);
  if (stackExecutionKey(plan) !== stackExecutionKey(runtime) || stackExecutionKey(other) !== stackExecutionKey(opposite) ||
      !plan.apps.length || !['running', 'stopping', 'stopped'].includes(plan.phase) ||
      Object.values(listeners).some(listener => !plan.apps.some(app => app.generation === listener)))
    throw Error('Gateway and execution slot disagree');
  if (saved) {
    const { execution, receipt } = saved;
    const { request, ticket } = execution;
    const expected = receipt.plan;
    // The same plan must still identify the retained applications after stop,
    // including when recovering a lost stop acknowledgement.
    if (request.definition !== base.fingerprint || id !== receipt.to || topologyRevision(route) !== ticket.nextRoute ||
        route.manifestSha256 !== request.target.manifestSha256 || route.owner !== request.retention.owner ||
        route.inventory !== request.retention.inventory || expected.stack !== stack ||
        !isDeepStrictEqual(plan.apps, expected.apps) || plan.revision !== expected.revision + (plan.phase === 'running' ? 0 : 1) ||
        other.phase !== 'stopped' || other.apps.length !== plan.apps.length ||
        plan.apps.some((app, i) => other.apps[i]?.name !== app.name.replace('/' + stack + '/', '/' + opposite.stack + '/')))
      throw Error('The installed slot or its retired predecessor changed');
  } else if (stack !== 'deployed' || other.phase !== 'running' || other.apps.length) {
    throw Error('Reconcile the installed slot receipt before stopping');
  }
  if (await gateway.preservationId(join(root, route.build), route.tree) !== id ||
      !isDeepStrictEqual(saved, host.store.kvGetSync<InstalledSlot>(key, { strict: true })))
    throw Error('The gateway changed during stop inspection');
  return { runtime, installed: { registration: base.runtime, plan },
    fingerprint: topologyRevision(['omnitron/installed-stop/v1', base.fingerprint, id, saved?.digest]) };
}
