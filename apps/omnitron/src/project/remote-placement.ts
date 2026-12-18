import type { PlacementProvisionIntent, PlacementReceipt, PreparedRemoteReleaseSource, ReleasePreservation, StackLaunchConfirmation, StackStartReview, StackStopProgress } from '../shared/dto/project.js';
import type { StackExecutionScope } from '../shared/dto/stack-execution.js';
import { provisionedInventory, stackDefinitionFingerprint, type NodeStackStopInventory } from './node-stack-stop.js';
import { stackNodeKey } from './stack-placement.js';

export interface PlacementEndpoint { nodeId: string; host: string; port: number; pin: string }
export interface RemotePlacementSource extends PlacementEndpoint {
  release: string; prepared: string; manifestSha256: string;
}
export interface RemotePlacement {
  registration: string;
  origin: PlacementEndpoint;
  originCommit: string | null;
  from: PlacementEndpoint;
  sourceStop: StackStopProgress;
  activated: boolean;
  confirmation?: StackLaunchConfirmation;
  selected: RemotePlacementSource | null;
  receipt: PlacementReceipt;
}
const digest = /^[a-f0-9]{64}$/;
function fingerprint(value: unknown): value is string {
  return typeof value === 'string' && digest.test(value);
}
function sameRecipient(from: PlacementEndpoint, to: PlacementEndpoint) {
  return from.nodeId === to.nodeId && from.host === to.host && from.port === to.port && from.pin === to.pin;
}

/** Native review includes current process/container identity, mounts, configuration and static bytes.
 * Launch digests additionally cover each distinct release and its resolved environment. */
export function reviewReleasePreservation(scope: StackExecutionScope, selected: RemotePlacementSource, sourcePlacement: string,
  inventory: string | undefined, owner: string | undefined, forward: StackStartReview, rollback: StackStartReview): ReleasePreservation {
  function verifiedStart(review: StackStartReview) {
    const [target] = review.targets, evidence = target?.infrastructure;
    if (review.protocol !== 1 || review.infrastructure !== 'preserve' || !fingerprint(review.digest) ||
        review.project !== scope.project || review.stack !== scope.stack || review.selection?.nodeId !== selected.nodeId ||
        !fingerprint(review.selection.preparedSource) || !review.selection.release || review.selection.workingTree ||
        review.targets.length !== 1 || target?.node !== stackNodeKey(selected.host, selected.port) || target.applicationOnly ||
        target.reason || !evidence || evidence.protocol !== 1 || evidence.mode !== 'preserve' || !fingerprint(evidence.digest) ||
        evidence.scope?.project !== scope.project || evidence.scope.stack !== scope.stack ||
        !Array.isArray(evidence.checks) || evidence.checks.some(check => check.state !== 'pass') ||
        !Array.isArray(evidence.containers) || evidence.containers.some(item => !fingerprint(item.fingerprint)) ||
        provisionedInventory(evidence.containers) !== inventory)
      throw Error('Cannot verify the exact preserved launch and container inventory on the selected recipient');
    return { digest: review.digest, infrastructure: evidence.digest };
  }
  const next = verifiedStart(forward), prior = verifiedStart(rollback);
  if (!fingerprint(sourcePlacement) || !fingerprint(owner) || !fingerprint(inventory) ||
      next.infrastructure !== prior.infrastructure || next.digest === prior.digest ||
      rollback.selection?.release !== selected.release || rollback.selection.preparedSource !== selected.prepared ||
      forward.selection?.release === selected.release)
    throw Error('Both directions must preserve the same execution owner and infrastructure with the exact selected return source');
  return { mode: 'applications-only', continuity: 'interrupted', sourcePlacement, owner, inventory,
    infrastructure: next.infrastructure, forward: next.digest, rollback: prior.digest };
}

function validPreservation(proof: ReleasePreservation, stop: StackStopProgress) {
  return proof.mode === 'applications-only' && proof.continuity === 'interrupted' &&
    [proof.sourcePlacement, proof.owner, proof.inventory, proof.infrastructure, proof.forward, proof.rollback, stop.deploymentReview].every(fingerprint) &&
    proof.forward !== proof.rollback && stop.keepInfrastructure === true && stop.nodes.length === 1 &&
    stop.nodes[0]?.retainedInventory === proof.inventory;
}
const name = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
function endpoint(value: PlacementEndpoint): boolean {
  return !!value && typeof value.nodeId === 'string' && name.test(value.nodeId) && typeof value.host === 'string' && !!value.host && !/[\s/\\\0]/.test(value.host) &&
    Number.isInteger(value.port) && value.port > 0 && value.port <= 65535 && digest.test(value.pin);
}
export function validateRemotePlacement(value: RemotePlacement, scope: StackExecutionScope): void {
  const change = value?.receipt?.registrationChange;
  const baseline = value?.receipt?.migrationBaseline;
  const preservation = value?.receipt?.preservation;
  if (preservation !== undefined || value?.sourceStop?.keepInfrastructure) {
    if (!preservation || !value.sourceStop || !validPreservation(preservation, value.sourceStop) ||
        !value.selected || !value.from || !sameRecipient(value.from, value.selected) || change || !baseline || !('release' in baseline) ||
        value.sourceStop.nodes[0]?.nodeId !== value.selected.nodeId)
      throw Error('Corrupt preserved remote stack placement');
  }
  if (baseline !== undefined && (!baseline || typeof baseline !== 'object' || ('registeredCommit' in baseline
    ? Object.keys(baseline).length !== 1 || !/^[a-f0-9]{40}$/.test(baseline.registeredCommit) || baseline.registeredCommit !== value.originCommit
    : Object.keys(baseline).length !== 2 || typeof baseline.release !== 'string' || !name.test(baseline.release) ||
      typeof baseline.manifestSha256 !== 'string' || !digest.test(baseline.manifestSha256))))
    throw Error('Corrupt remote placement migration baseline');
  if (change && (!digest.test(change.previous) || change.current !== value.registration || change.previous === change.current ||
      !/^[a-f0-9]{40}$/.test(change.previousDeclarationCommit) ||
      (change.currentDeclarationCommit !== undefined && !/^[a-f0-9]{40}$/.test(change.currentDeclarationCommit)) ||
      !value.selected || value.from?.nodeId !== value.selected.nodeId || value.from.host !== value.selected.host ||
      value.from.port !== value.selected.port || value.from.pin !== value.selected.pin))
    throw Error('Corrupt remote placement registration change');
  if (!value || !value.receipt || !digest.test(value.registration) || !endpoint(value.origin) || !endpoint(value.from) ||
      (value.originCommit !== null && (typeof value.originCommit !== 'string' || !/^[0-9a-f]{40}$/.test(value.originCommit))) || typeof value.activated !== 'boolean' ||
      !value.sourceStop || value.sourceStop.id !== value.receipt.stopId || value.from.nodeId !== value.receipt.fromNodeId ||
      (value.selected !== null && (!endpoint(value.selected) || typeof value.selected.release !== 'string' || !name.test(value.selected.release) ||
        !digest.test(value.selected.prepared) || !digest.test(value.selected.manifestSha256))) ||
      !digest.test(value.receipt.digest) || value.receipt.project !== scope.project || value.receipt.stack !== scope.stack ||
      !Number.isSafeInteger(value.receipt.generation) || value.receipt.generation < 1 || !name.test(value.receipt.fromNodeId) ||
      value.receipt.toNodeId !== (value.selected ?? value.origin).nodeId || typeof value.receipt.stopId !== 'string' || !value.receipt.stopId ||
      value.receipt.release !== (value.selected?.release ?? null)) throw Error('Corrupt remote stack placement');
}
export function remotePlacementReview(scope: StackExecutionScope, generation: number, registration: string, originCommit: string | null, from: PlacementEndpoint,
  to: PlacementEndpoint, prepared: PreparedRemoteReleaseSource | null, stop: StackStopProgress | null, observed: NodeStackStopInventory,
  migrationBaseline: NonNullable<PlacementReceipt['migrationBaseline']>,
  registrationChange?: PlacementReceipt['registrationChange'], preservation?: ReleasePreservation): PlacementReceipt {
  if (preservation && (!prepared || prepared.nodeId !== from.nodeId || !sameRecipient(from, to) || registrationChange ||
      !('release' in migrationBaseline) || prepared.release === migrationBaseline.release))
    throw Error('Preservation requires a different release on the same pinned recipient and registration');
  const { acknowledgement, execution, confirmed } = confirmStoppedPlacement(scope, from, stop, observed, undefined, preservation);
  const contents = [scope.project, scope.stack, generation, registration, originCommit, from, to, prepared, confirmed.id, confirmed.completedAt,
    acknowledgement.operationId, observed.definition, execution.project, execution.stack, execution.revision, execution.apps.map(app => [app.name, app.generation])];
  return { project: scope.project, stack: scope.stack, generation: generation + 1, fromNodeId: from.nodeId, toNodeId: to.nodeId, migrationBaseline,
    ...(registrationChange && { registrationChange }), stopId: confirmed.id, release: prepared?.release ?? null,
    ...(preservation && { preservation }),
    digest: stackDefinitionFingerprint(preservation
      ? ['omnitron/remote-placement/preserve/v1', contents, migrationBaseline, confirmed.deploymentReview, preservation]
      : ['omnitron/remote-placement/v2', contents, migrationBaseline, ...(registrationChange ? [registrationChange] : [])]) };
}

export function placementProvisionIntent(placement: RemotePlacement): PlacementProvisionIntent | undefined {
  const { from, selected, sourceStop, receipt } = placement;
  const stopOperationId = sourceStop.nodes[0]?.operationId;
  if (placement.activated || receipt.preservation || sourceStop.keepInfrastructure || !selected || !stopOperationId ||
      !sameRecipient(from, selected)) return undefined;
  return { placementDigest: receipt.digest, stopOperationId };
}

export function confirmStoppedPlacement(scope: StackExecutionScope, from: PlacementEndpoint, stop: StackStopProgress | null,
  observed: NodeStackStopInventory, resume?: PlacementProvisionIntent, preservation?: ReleasePreservation) {
  const acknowledgement = stop?.nodes[0];
  if (!stop || stop.phase !== 'stopped' || !stop.intentCommitted || Boolean(stop.keepInfrastructure) !== !!preservation || stop.supersededAt ||
      !stop.completedAt || stop.nodes.length !== 1 || acknowledgement?.outcome !== 'stopped' || !acknowledgement.operationId ||
      !acknowledgement.observedAt || !acknowledgement.execution || !digest.test(acknowledgement.definition ?? '') ||
      acknowledgement.node !== stackNodeKey(from.host, from.port) || (acknowledgement.nodeId && acknowledgement.nodeId !== from.nodeId))
    throw Error('A completed full stop with the source execution revision and released infrastructure is required');
  const execution = observed.execution;
  const provisioned = observed.provisioned;
  const resumed = resume && provisioned && resume.stopOperationId === acknowledgement.operationId &&
    provisioned.placementDigest === resume.placementDigest && provisioned.stopOperationId === resume.stopOperationId &&
    digest.test(provisioned.inventory) && provisioned.inventory === provisionedInventory(observed.containers);
  if (!execution || execution.phase !== 'stopped' || !Number.isSafeInteger(execution.revision) || execution.revision < 0 ||
      observed.protocol !== 1 || observed.project !== scope.project || observed.stack !== scope.stack || !observed.applications ||
      Boolean(observed.keepInfrastructure) !== !!preservation || observed.definition !== acknowledgement.definition ||
      execution.project !== acknowledgement.execution.project || execution.stack !== acknowledgement.execution.stack ||
      execution.revision !== acknowledgement.execution.revision)
    throw Error('The pinned source no longer confirms the stopped execution generation or its allocation');
  if (preservation) {
    if (!validPreservation(preservation, stop) || acknowledgement.nodeId !== from.nodeId || resume || provisioned ||
        observed.keepInfrastructure !== true || provisionedInventory(observed.containers) !== preservation.inventory)
      throw Error('The recipient no longer confirms the retained inventory of the reviewed application stop');
  } else if ((observed.containers.length || (resume && provisioned)) && !resumed)
    throw Error('The pinned source does not confirm an empty container inventory or a matching receipt for this placement. Review a full stop before selecting the release again.');
  return { acknowledgement, execution, confirmed: stop };
}
