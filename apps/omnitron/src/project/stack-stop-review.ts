import type { StackStopReview } from '../shared/dto/project.js';
import type { StackExecutionScope } from '../shared/dto/stack-execution.js';
import type { ISeedProject, IStackConfig } from '../config/types.js';
import { provisionedInventory, stackDefinitionFingerprint, type NodeStackStopInventory } from './node-stack-stop.js';

export type StopReviewTarget = { node: string; inventory: NodeStackStopInventory } | { node: string; reason: string };

/** A cold stop can retain membership, never certify application settings,
 * database credentials, the loaded gateway module or an earlier lifetime. */
export function coldGatewayDefinition(scope: StackExecutionScope, registration: ISeedProject | null, stack: IStackConfig) {
  if (!registration?.registeredAt || !registration.path || registration.name !== scope.project ||
      (registration.configuration && !Object.hasOwn(registration.configuration.stacks, scope.stack)))
    throw Error('Missing registered checkout for a cold gateway stop');
  return stackDefinitionFingerprint(['omnitron/cold-gateway-definition/v1', scope.project, scope.stack,
    registration.registeredAt, registration.path, registration.configuration ?? null, stack]);
}

export function retainedGatewayDigest(definition: string, stop: string, revision: number,
  containers: readonly { id: string; name: string }[]) {
  const inventory = provisionedInventory(containers);
  if (!inventory || !Number.isSafeInteger(revision) || revision < 1) throw Error('Unconfirmed retained gateway inventory');
  return stackDefinitionFingerprint(['omnitron/cold-gateway-stop/v1', definition, stop, revision, inventory]);
}

/** Bind a human review to the same generations, definition and resources used by execution.
 * Node-issued nonces and their deadlines belong to execution and change on a fresh preparation. */
export function stackStopReview(scope: StackExecutionScope, targets: StopReviewTarget[], keepInfrastructure = false): StackStopReview {
  const evidence: unknown[] = [];
  const observations = targets.map(target => {
    if ('reason' in target) return target;
    const { inventory, node } = target;
    const { execution, containers, audience } = inventory;
    evidence.push([node, inventory.project, inventory.stack, inventory.applications, inventory.definition,
      audience ? [audience.clusterId, audience.nodeId] : null,
      execution ? [execution.project, execution.stack, execution.phase, execution.revision, execution.apps.map(a => [a.name, a.generation])] : null,
      containers.map(c => [c.id, c.name])]);
    const retained = keepInfrastructure && provisionedInventory(containers);
    return { node, ...(retained && { inventorySha256: retained }),
      ...(retained && node === 'local' && inventory.coldGateway && { coldGateway: true as const }),
      ...(/^[a-f0-9]{64}$/.test(inventory.definition) && { definitionSha256: inventory.definition }),
      ...(execution && { runtime: { project: execution.project, stack: execution.stack,
        ...(Number.isSafeInteger(execution.revision) && execution.revision >= 0 && { revision: execution.revision }),
        ...(['running', 'stopping', 'stopped', 'starting'].includes(execution.phase) && { phase: execution.phase }) } }),
      applications: execution?.apps.map(app => app.name) ?? [], containers: containers.map(container => container.name) };
  });
  const digest = targets.length && evidence.length === targets.length
    ? stackDefinitionFingerprint([keepInfrastructure ? 'omnitron/stack.stop.keep-infrastructure.review/v1' : 'omnitron/stack.stop.review/v1', scope.project, scope.stack, evidence]) : null;
  return { ...scope, ...(keepInfrastructure && { keepInfrastructure: true }), checkedAt: new Date().toISOString(), digest, targets: observations };
}
