import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { resolveAppPath } from '../config/app-path.js';
import type { InfrastructureHandoffState } from '../infrastructure/infrastructure.service.js';
import { reviewPreservedInventory } from '../infrastructure/existing-containers.js';
import type { RuntimePreservationRenewal, RuntimeRestartStack, RuntimeUpdateInfrastructure, RuntimeUpdateStack } from '../shared/dto/runtime-update.js';
import { ownsStackInfrastructure } from './infrastructure-ownership.js';
import { stackDefinitionFingerprint } from './node-stack-stop.js';

type Launch = Pick<RuntimeRestartStack, 'project' | 'stack' | 'path' | 'registeredAt' | 'entries' | 'definition' | 'declarations' | 'environment'>;

/** Preserve the v1 byte order: an incumbent's approval must be reproducible
 * with only the native observation replaced, including the actual scripts. */
export function preservedLaunchMaterial(source: Launch, manifest: string | null, remote?: string,
  executableEntries = source.entries) {
  const launch = source.definition.type === 'local' ? executableEntries.map(entry => {
    const script = entry.bootstrap ?? entry.script;
    return script ? [entry.name, createHash('sha256').update(readFileSync(resolveAppPath(source.path, entry, script))).digest('hex')] : [entry.name];
  }) : [];
  return [
    'omnitron/stack-start/preserve/v1', { project: source.project, stack: source.stack }, source.registeredAt,
    source.definition, source.entries, source.declarations, source.environment, manifest, launch,
    ...(remote !== undefined ? ['prepared remote replacement', remote] : []),
  ];
}

/** A prior backend may lack the renewal RPC. Its private handoff observation
 * and its separate retained-start review still have to prove both receipts.
 * Never put the host configuration, environment or script paths in the plan. */
export function reviewRuntimePreservation(stack: RuntimeUpdateStack, source: RuntimeRestartStack,
  monitor: InfrastructureHandoffState | undefined): RuntimePreservationRenewal {
  const scope = stack.runtimeScope;
  const { definition, review } = source;
  const [target] = review.targets;
  const native = target?.infrastructure;
  const savedStart = stack.infrastructureReview;
  if (!stack.enabled || stack.infrastructureMode !== 'preserve' || !savedStart || !review.digest ||
      stack.path !== source.path || source.project !== scope.project || source.stack !== scope.stack ||
      review.protocol !== 1 || review.project !== scope.project || review.stack !== scope.stack || review.infrastructure !== 'preserve' ||
      definition.type !== 'local' || definition.managedOrigin || !ownsStackInfrastructure(definition) ||
      review.targets.length !== 1 || target?.node !== 'local' || target.applicationOnly || !native?.digest ||
      !monitor?.monitoring || monitor.preservationPending || monitor.retiredStacks?.includes(scope.project + '/' + scope.stack))
    throw Error('A preserved local allocation and both native reviews are required to renew infrastructure');
  const previous = reviewPreservedInventory(scope, monitor.containers, monitor.preservation, native);
  const material = preservedLaunchMaterial(source, source.selection?.manifestSha256 ?? null);
  const digest = (observation: string) => stackDefinitionFingerprint([...material, [['local', observation]]]);
  if (savedStart !== digest(previous.digest) || review.digest !== digest(native.digest) || previous.digest === native.digest)
    throw Error('The saved and current launches differ beyond the native restart. Review the application start separately.');
  const fingerprints = new Map(previous.containers.map(item => [item.id, item.fingerprint]));
  const containers = native.containers.map(({ name, id, fingerprint }) => ({ name, id, changed: fingerprints.get(id) !== fingerprint }));
  if (!containers.some(item => item.changed)) throw Error('No container generation changed');
  return { previous: previous.digest, current: native.digest, savedStart, currentStart: review.digest, containers };
}

/** The independent cold preview must also have selected retain for each exact container. */
export function assertRenewalAuthority(stack: RuntimeUpdateStack, start: string, renewal: RuntimePreservationRenewal, infra: RuntimeUpdateInfrastructure) {
  const sha = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (!stack.enabled || stack.infrastructureMode !== 'preserve' || !sha(renewal.savedStart) || !sha(start) ||
      stack.infrastructureReview !== renewal.savedStart || start !== renewal.currentStart ||
      renewal.savedStart === start || !sha(renewal.previous) || !sha(renewal.current) || renewal.previous === renewal.current ||
      !Array.isArray(infra.containers) || !Array.isArray(renewal.containers) || !renewal.containers.some(item => item.changed === true) ||
      renewal.containers.some(item => !sha(item.id) || !item.name || typeof item.changed !== 'boolean' ||
        infra.containers.filter(value => value.id === item.id || value.name === item.name).length !== 1 ||
        !infra.containers.some(value => value.id === item.id && value.name === item.name)) ||
      new Set(renewal.containers.map(item => item.id)).size !== renewal.containers.length)
    throw Error('Invalid reviewed native restart authority');
}

export function assertRenewalReceipt(renewal: RuntimePreservationRenewal, review: RuntimeRestartStack['review'], previousStart: string | undefined) {
  const target = review.targets[0];
  const native = target?.infrastructure;
  const ids = (items: Array<{ name: string; id: string }>) => items.map(({ name, id }) => [name, id]);
  if (previousStart !== renewal.savedStart || review.digest !== renewal.currentStart || review.targets.length !== 1 ||
      target?.node !== 'local' || !native?.digest || native.digest !== renewal.current ||
      !isDeepStrictEqual(ids(native.containers), ids(renewal.containers)))
    throw Error('The approved native restart no longer describes this launch');
}
