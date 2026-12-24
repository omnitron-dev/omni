import { isDeepStrictEqual } from 'node:util';
import { reviewExistingContainers, reviewPreservedInventory } from '../infrastructure/existing-containers.js';
import type { InfrastructureHandoffState } from '../infrastructure/infrastructure.service.js';
import { ownsStackInfrastructure } from '../project/infrastructure-ownership.js';
import { provisionedInventory } from '../project/node-stack-stop.js';
import { restartConfigurationDigest } from '../project/runtime-restart.js';
import type { ExistingInfrastructureReview } from '../shared/dto/project.js';
import type { ReviewedRuntimeUpdateStack, RuntimeRestartConfiguration, RuntimeRestartStack, RuntimeUpdatePlan } from '../shared/dto/runtime-update.js';
import { stackExecutionKey } from '../shared/dto/stack-execution.js';
import { infrastructureIntent } from './backend-handoff-types.js';
import { backendInfrastructureDigest, backendInfrastructureIntentDigest, previewColdInfrastructure } from './backend-infrastructure-preflight.js';
import { RuntimeObservationConflict } from './runtime-observation.js';

function requireEvidence(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new RuntimeObservationConflict('Retained infrastructure: ' + reason);
}

const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** Only project-owned groups on a node are eligible. Keep the exact wire format
 * so repeated keys or a missing managedDatabase flag cannot hide a difference. */
function groups(input: string, count: number, reviewed?: string) {
  const digest = backendInfrastructureIntentDigest(input);
  requireEvidence(reviewed === undefined || digest === reviewed, 'the original snapshot differs from the plan');
  const { infrastructure } = JSON.parse(input) as { infrastructure: InfrastructureHandoffState[] };
  requireEvidence(JSON.stringify({ protocol: 1, infrastructure, managedDatabase: false }) === input,
    'expected an exact node infrastructure snapshot');
  // backendInfrastructureInput places the optional daemon snapshot first.
  // It may not supply a project container or participate in the permutation.
  const global = infrastructure.length === count + 1 ? infrastructure.shift() : undefined;
  requireEvidence(global === undefined || Array.isArray(global.containers) && !global.containers.length &&
    global.nativeState?.protocol === 1 && !Object.keys(global.state.services).length &&
    global.needsControlPlaneDatabase === false && global.usingGlobalOmnitronPg === false &&
    !global.nativeState?.observations?.length && !global.preservation && !global.preservationPending,
  'unexpected daemon-level ownership');
  const owners = new Map<string, InfrastructureHandoffState>();
  for (const item of infrastructure) {
    const labels = item.containers[0]?.labels;
    const project = labels?.['omnitron.project'], stack = labels?.['omnitron.stack'];
    requireEvidence(project && stack, 'missing stack ownership labels');
    const key = stackExecutionKey({ project, stack });
    requireEvidence(!owners.has(key) && Array.isArray(item.containers) && item.monitoring === true && item.nativeState?.protocol === 1 &&
      item.needsControlPlaneDatabase === false && item.usingGlobalOmnitronPg === false &&
      !Object.hasOwn(item, 'containersObserved') && !Object.hasOwn(item, 'nativeProtocol') &&
      !Object.hasOwn(item, 'preservationPending') && Array.isArray(item.retiredStacks) && !item.retiredStacks.length,
    'expected a unique active stack owner');
    owners.set(key, item);
  }
  return { owners, global: global && JSON.stringify(infrastructureIntent(global)) };
}

/** The saved start review is authenticated by the private configuration digest.
 * Independently bind its native receipt to the complete original declaration. */
function approved(stack: ReviewedRuntimeUpdateStack, original: RuntimeRestartStack, before: InfrastructureHandoffState) {
  const key = stackExecutionKey(stack);
  const { review, definition, selection } = original;
  const target = review.targets[0];
  const native = target?.infrastructure;
  requireEvidence(stack.enabled === true && stack.status === 'running' && !Object.hasOwn(stack, 'preservationRenewal') &&
    stackExecutionKey(stack.runtimeScope) === key && stackExecutionKey(original) === key && stackExecutionKey(review) === key &&
    original.path === stack.path && definition.type === 'local' && !definition.managedOrigin && !definition.installedHandoff &&
    ownsStackInfrastructure(definition) &&
    isDeepStrictEqual(stack.selection, stack.savedSelection) &&
    isDeepStrictEqual(stack.selection, selection ? { kind: 'release', ...selection } : { kind: 'working-tree' }) &&
    isDeepStrictEqual(review.selection, selection ? { release: selection.id } : { workingTree: true }) &&
    review.protocol === 1 && review.infrastructure === 'preserve' && hash(review.digest) && review.digest === stack.startReview &&
    review.targets.length === 1 && target?.node === 'local' && !target.reason && !target.applicationOnly && !target.refreshDeclarations &&
    native && hash(native.digest) && !native.hostServices && !native.gateway,
  'the stack has no matching reviewed local start');
  const scope = { project: stack.project, stack: stack.stack };
  reviewPreservedInventory(scope, before.containers, native);
  requireEvidence(new Set(before.containers.map(item => item.name)).size === native.containers.length,
    'the reviewed declaration has duplicate containers');
  return native;
}

/** The v1 handoff ticket can also carry display IDs. They cannot substitute
 * for the complete ID in state.services, the native review and the plan. */
function observations(snapshot: InfrastructureHandoffState, review: ExistingInfrastructureReview) {
  const ids = new Map(review.containers.map(({ name, id }) => [name, id]));
  const services = Object.entries(snapshot.state.services);
  requireEvidence(!Array.isArray(snapshot.state.services) && services.length === ids.size && services.every(([name, service]) =>
    service.name === name && ids.has(name) && service.containerId === ids.get(name)),
  'the complete observed container identities are required');
  const frozen = snapshot.nativeState?.observations;
  if (frozen !== undefined) {
    requireEvidence(Array.isArray(frozen) && frozen.length === ids.size &&
      new Set(frozen.map(item => item.name)).size === ids.size && frozen.every(({ name, containerId }) => {
        const id = ids.get(name);
        return id && (containerId === id || !snapshot.preservation && containerId === id.slice(0, 12));
      }), 'the frozen observations disagree with the container identities');
  }
  return infrastructureIntent(snapshot)!;
}

/** Both pre-start admission and live acceptance use the same private source.
 * No post-start data is used to reconstruct the original intent hash. */
function reviewedSources(before: string, plan: RuntimeUpdatePlan, original: RuntimeRestartConfiguration) {
  try {
    const { infrastructure, systemPair, configuration } = plan;
    requireEvidence(plan.protocol === 1 && plan.before.scope === 'system' && plan.stackAdmissionProtocol === 1 &&
      !plan.consolePublication && !plan.consoleReservation && !plan.backupOperations.length && !plan.watches.length &&
      plan.before.console === null && plan.before.consoleCommit === null &&
      plan.before.backend === plan.target.artifact && plan.before.backendCommit === plan.target.commit &&
      plan.before.owner !== plan.target.artifact && plan.before.owner === plan.before.guardian &&
      configuration?.basis === 'retained-next-start' && configuration.sha256 === systemPair?.restartSha256 &&
      configuration.sha256 === restartConfigurationDigest(original) && original.protocol === 1 &&
      original.ownerId && original.ownerId === plan.before.ownerId && hash(original.registryDigest) &&
      hash(original.inventoryDigest) && original.inventoryDigest === plan.before.processInventory?.digest &&
      infrastructure.coldStackAdmissionProtocol === 1 && infrastructure.runtimeRestartProtocol === 1 &&
      (infrastructure.schemaScope === 'node' || infrastructure.schemaScope === 'enrolled-node') &&
      infrastructure.database === null && hash(infrastructure.digest), 'missing retained system pair review');
    const prior = groups(before, plan.stacks.length, infrastructure.digest);
    requireEvidence(prior.owners.size === plan.stacks.length && original.stacks.length === prior.owners.size,
      'local ownership changed');

    const all: Array<{ name: string; id: string }> = [];
    let transitions = 0;
    const sources = plan.stacks.map((stack, index) => {
      const key = stackExecutionKey(stack);
      const old = prior.owners.get(key);
      requireEvidence(old, 'missing or repeated stack owner');
      prior.owners.delete(key);
      const native = approved(stack, original.stacks[index]!, old);
      all.push(...native.containers);
      const previous = observations(old, native);
      if (stack.infrastructureMode === 'reconcile') {
        transitions++;
        const network = stack.project + '-' + stack.stack + '_default';
        requireEvidence(stack.infrastructureReview === null && !Object.hasOwn(old, 'preservation') &&
          (isDeepStrictEqual(old.janitorNetworks, []) || isDeepStrictEqual(old.janitorNetworks, [network])),
        'unexpected reconciliation authority');
      } else {
        requireEvidence(stack.infrastructureMode === 'preserve' && stack.infrastructureReview === stack.startReview &&
          JSON.stringify(old.preservation) === JSON.stringify(native) && isDeepStrictEqual(old.janitorNetworks, []),
        'the existing preservation receipt differs from the reviewed start');
      }

      // ownershipSnapshot inserts preservation first in the intent. A cold
      // preserve stops the janitor. Every other declaration byte stays fixed.
      const retained = stack.infrastructureMode === 'reconcile'
        ? { preservation: native, ...previous, janitorNetworks: [] } : previous;
      return { key, old, native, retained };
    });
    const inventory = provisionedInventory(all);
    requireEvidence(transitions === 1 && inventory && inventory === provisionedInventory(infrastructure.containers),
      'expected one transition covering the exact plan inventory');
    return { sources, inventory, global: prior.global };
  } catch (error) {
    if (error instanceof RuntimeObservationConflict) throw error;
    // Parsing and validation errors can include private configuration bytes.
    throw new RuntimeObservationConflict('Retained infrastructure: invalid private evidence');
  }
}

/** Inspect existing resources only. A retain preview alone permits a new
 * generation under the same ID. Prove its original physical fingerprint too. */
export async function verifyPreservedSources(before: string, plan: RuntimeUpdatePlan, original: RuntimeRestartConfiguration) {
  const { sources, inventory } = reviewedSources(before, plan, original);
  const preview = await previewColdInfrastructure(Buffer.from(before));
  requireEvidence(preview.protocol === 1 && preview.digest === backendInfrastructureDigest(before) &&
    !Object.hasOwn(preview, 'controlPlaneDatabase') && preview.containers.every(item => item.action === 'retain') &&
    provisionedInventory(preview.containers.map(({ name, id }) => ({ name, id: id ?? '' }))) === inventory,
  'cold preview does not retain the exact native inventory');
  for (const { old, native } of sources) {
    const scope = native.scope!;
    const current = await reviewExistingContainers(old.containers, undefined, scope);
    reviewPreservedInventory(scope, old.containers, native, current);
    requireEvidence(!current.gateway && !current.hostServices && current.digest === native.digest,
      'native preservation fingerprint changed');
  }
}

/** Prove precisely one reviewed, read-only cold start from reconcile. The
 * caller still verifies the live preview, boot receipts and installed payloads. */
export function assertReviewedPreservation(before: string, after: string, plan: RuntimeUpdatePlan,
  original: RuntimeRestartConfiguration): void {
  try {
    const { sources, global } = reviewedSources(before, plan, original);
    const current = groups(after, plan.stacks.length);
    requireEvidence(global === current.global && current.owners.size === sources.length, 'daemon intent or local ownership changed');
    for (const { key, native, retained } of sources) {
      const next = current.owners.get(key);
      requireEvidence(next, 'missing or repeated stack owner');
      const observed = observations(next, native);
      const expected = { ...retained, containersObserved: observed.containersObserved };
      requireEvidence(JSON.stringify(expected) === JSON.stringify(observed), 'the reviewed declaration changed');
    }
  } catch (error) {
    if (error instanceof RuntimeObservationConflict) throw error;
    throw new RuntimeObservationConflict('Retained infrastructure: invalid private evidence');
  }
}
