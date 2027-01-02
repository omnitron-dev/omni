import { isGitOid } from '../shared/git-oid.js';
import { isDeepStrictEqual } from 'node:util';
import { reverseLuaPair, validLuaPair } from '../infrastructure/gateway-lua-pair.js';
import type { PlacementProvisionIntent, PlacementReceipt, PreparedRemoteReleaseSource, ReleaseOverlap, ReleasePreservation, StackLaunchConfirmation, StackStartReview, StackStopProgress } from '../shared/dto/project.js';
import { oppositeInstalledStack, type StackExecutionPlan, type StackExecutionScope } from '../shared/dto/stack-execution.js';
import { provisionedInventory, stackDefinitionFingerprint, type NodeStackStopInventory } from './node-stack-stop.js';
import { stackNodeKey } from './stack-placement.js';
import { topologyRevision } from './topology-plan.js';
import { gatewayStaticLinkName } from '../services/static-carry-forward.js';
import type { DirectGatewayPair } from '../shared/dto/project.js';

export interface PlacementEndpoint { nodeId: string; host: string; port: number; pin: string }
export interface RemotePlacementSource extends PlacementEndpoint {
  release: string; prepared: string; manifestSha256: string;
}
interface RemoteHandoff {
  source: RemotePlacementSource;
  review: string;
  operationId: string;
  overlap: ReleaseOverlap;
  /** The route observed after publication, including the new listener identities. */
  route: string;
  execution: StackExecutionPlan;
}
export interface RemoteHandoffEvidence extends RemoteHandoff {
  revision: number;
  registration: string;
  target: RemotePlacementSource;
  confirmation: StackLaunchConfirmation;
}
export interface RemotePlacement {
  registration: string;
  origin: PlacementEndpoint;
  originCommit: string | null;
  from: PlacementEndpoint;
  sourceStop: StackStopProgress;
  activated: boolean;
  confirmation?: StackLaunchConfirmation;
  /** sourceStop remains the historical stop. Only this proof selects a live replacement. */
  handoff?: RemoteHandoff;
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

function validPair(scope: StackExecutionScope, pair: DirectGatewayPair) {
  const build = (id: string) => typeof id === 'string' && /^[a-f0-9]{16}$/.test(id);
  return pair?.mode === 'direct' && pair.link === gatewayStaticLinkName(scope.project, scope.stack) &&
    build(pair.previous) && build(pair.digest) && pair.previous !== pair.digest &&
    fingerprint(pair.sourceGeneration) && fingerprint(pair.sourceTree) && fingerprint(pair.targetTree) && pair.sourceTree !== pair.targetTree;
}

function verifiedStart(scope: StackExecutionScope, selected: RemotePlacementSource, inventory: string | undefined, review: StackStartReview) {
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

/** A rejected configuration leaves the incumbent workers and build serving.
 * Re-admit the actual incumbent, never project a switch that did not occur. */
export function reviewUnchangedGatewayReturn(scope: StackExecutionScope, selected: RemotePlacementSource,
  sourcePlacement: string, inventory: string | undefined, owner: string | undefined, candidate: StackStartReview,
  refusal: import('./remote-release-deployment.js').RemoteDeploymentOperation): ReleasePreservation {
  const current = verifiedStart(scope, selected, inventory, candidate);
  const { review } = refusal, prior = review.preservation;
  const evidence = candidate.targets[0]!.infrastructure!;
  if (refusal.phase !== 'selected' || refusal.startRefusal !== 'gateway' || !fingerprint(review.digest) ||
      !fingerprint(sourcePlacement) || refusal.selectionDigest !== sourcePlacement || review.recoveryOf ||
      review.release !== selected.release || review.prepared !== selected.prepared ||
      review.rollback.release !== candidate.selection?.release || review.rollback.prepared !== candidate.selection.preparedSource ||
      prior?.mode !== 'applications-only' || prior.unchangedGateway !== undefined ||
      !prior.gatewayLua || !validLuaPair(prior.gatewayLua) || prior.gatewayLua.infrastructure !== prior.infrastructure ||
      prior.owner !== owner || !fingerprint(owner) || !fingerprint(inventory) || prior.inventory !== inventory ||
      prior.rollback !== current.digest || !fingerprint(prior.forward) || prior.forward === current.digest ||
      current.infrastructure !== prior.gatewayLua.previousInfrastructure || evidence.gateway || evidence.gatewayLua || evidence.gatewayPreview ||
      !evidence.containers.some(c => c.id === prior.gatewayLua!.container && c.fingerprint === prior.gatewayLua!.native))
    throw Error('Refused gateway did not retain the approved return source');
  return { mode: 'applications-only', continuity: 'interrupted', sourcePlacement, owner, inventory,
    infrastructure: current.infrastructure, forward: current.digest, rollback: prior.forward, unchangedGateway: review.digest };
}

/** Native review includes current process/container identity, mounts, configuration and static bytes.
 * Launch digests additionally cover each distinct release and its resolved environment. */
export function reviewReleasePreservation(scope: StackExecutionScope, selected: RemotePlacementSource, sourcePlacement: string,
  inventory: string | undefined, owner: string | undefined, forward: StackStartReview, rollback: StackStartReview,
  pair?: DirectGatewayPair): ReleasePreservation {
  const next = verifiedStart(scope, selected, inventory, forward), prior = verifiedStart(scope, selected, inventory, rollback);
  const preview = forward.targets[0]?.infrastructure?.gatewayPreview;
  const gatewayLua = forward.targets[0]?.infrastructure?.gatewayLua;
  if (rollback.targets[0]?.infrastructure?.gatewayLua !== undefined || (gatewayLua !== undefined &&
      (!validLuaPair(gatewayLua) || gatewayLua.previousInfrastructure !== prior.infrastructure ||
        gatewayLua.infrastructure !== next.infrastructure || [forward, rollback].some(review => {
          const evidence = review.targets[0]?.infrastructure;
          return evidence?.gateway || !evidence?.containers.some(c => c.id === gatewayLua.container && c.fingerprint === gatewayLua.native);
        }))))
    throw Error('The gateway module must bind both matching native inventories and infrastructure projections');
  if (rollback.targets[0]?.infrastructure?.gatewayPreview || (pair ?
    !validPair(scope, pair) || !preview || preview.sourceTree !== pair.sourceTree || preview.targetTree !== pair.targetTree ||
    preview.previousInfrastructure !== prior.infrastructure || preview.infrastructure !== next.infrastructure ||
    next.infrastructure === prior.infrastructure || forward.targets[0]?.infrastructure?.gateway || rollback.targets[0]?.infrastructure?.gateway
    : preview || (!gatewayLua && next.infrastructure !== prior.infrastructure)))
    throw Error('Both directions must preserve the same execution owner and infrastructure with the exact selected return source');
  if (!fingerprint(sourcePlacement) || !fingerprint(owner) || !fingerprint(inventory) ||
      next.digest === prior.digest ||
      rollback.selection?.release !== selected.release || rollback.selection.preparedSource !== selected.prepared ||
      forward.selection?.release === selected.release)
    throw Error('Both directions must preserve the same execution owner and infrastructure with the exact selected return source');
  return { mode: 'applications-only', continuity: 'interrupted', sourcePlacement, owner, inventory,
    infrastructure: next.infrastructure, forward: next.digest, rollback: prior.digest,
    ...(gatewayLua && { gatewayLua }),
    ...(pair && { direct: { ...pair, previousInfrastructure: prior.infrastructure } }) };
}

/** Both selectors were committed before the owner attempted an application start.
 * A stopped installation refusal and an accounted partial launch must invert
 * that same pair, even though only the former can reuse the old stop. */
export function inversePreservedLaunch(out: ReleasePreservation, back: ReleasePreservation): boolean {
  if (out.unchangedGateway || back.unchangedGateway || out.owner !== back.owner ||
      out.inventory !== back.inventory || out.forward !== back.rollback || out.rollback !== back.forward ||
      !reverseLuaPair(out.gatewayLua, back.gatewayLua) ||
      (out.gatewayLua && (out.gatewayLua.previousInfrastructure !== back.infrastructure ||
        back.gatewayLua?.previousInfrastructure !== out.infrastructure))) return false;
  if (!out.direct) return !back.direct && (!!out.gatewayLua || out.infrastructure === back.infrastructure);
  return !!back.direct && back.direct.sourceGeneration !== out.direct.sourceGeneration &&
    out.direct.link === back.direct.link && out.direct.previous === back.direct.digest && out.direct.digest === back.direct.previous &&
    out.direct.sourceTree === back.direct.targetTree && out.direct.targetTree === back.direct.sourceTree &&
    out.direct.previousInfrastructure === back.infrastructure && back.direct.previousInfrastructure === out.infrastructure;
}

function validPreservation(proof: ReleasePreservation, stop: StackStopProgress) {
  return proof.mode === 'applications-only' && proof.continuity === 'interrupted' &&
    (proof.unchangedGateway === undefined || (fingerprint(proof.unchangedGateway) && proof.unchangedGateway === stop.returnedFrom &&
      proof.direct === undefined && proof.gatewayLua === undefined)) &&
    [proof.sourcePlacement, proof.owner, proof.inventory, proof.infrastructure, proof.forward, proof.rollback, stop.deploymentReview].every(fingerprint) &&
    proof.forward !== proof.rollback && stop.keepInfrastructure === true && stop.nodes.length === 1 &&
    stop.nodes[0]?.retainedInventory === proof.inventory;
}
const name = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
function endpoint(value: PlacementEndpoint): boolean {
  return !!value && typeof value.nodeId === 'string' && name.test(value.nodeId) && typeof value.host === 'string' && !!value.host && !/[\s/\\\0]/.test(value.host) &&
    Number.isInteger(value.port) && value.port > 0 && value.port <= 65535 && digest.test(value.pin);
}
function releaseSource(value: RemotePlacementSource): boolean {
  return endpoint(value) && typeof value.release === 'string' && name.test(value.release) &&
    fingerprint(value.prepared) && fingerprint(value.manifestSha256);
}
function confirmedLaunch(source: RemotePlacementSource, proof: StackLaunchConfirmation) {
  return proof.id === source.release && proof.manifestSha256 === source.manifestSha256 &&
    proof.nodeId === source.nodeId && proof.node === stackNodeKey(source.host, source.port) &&
    typeof proof.confirmedAt === 'string' && Number.isFinite(Date.parse(proof.confirmedAt)) &&
    Array.isArray(proof.apps) && proof.apps.length > 0;
}
function handoffDigest(value: RemotePlacement) {
  // Journals can be attached to the same launch later without changing the placement.
  return topologyRevision(['omnitron/remote-placement/handoff/v1', {
    ...value, receipt: { ...value.receipt, digest: undefined },
    confirmation: { ...value.confirmation, journalRuns: undefined },
  }]);
}

function validateHandoff(value: RemotePlacement, scope: StackExecutionScope, handoff: RemoteHandoff) {
  const { receipt, sourceStop, selected, confirmation } = value;
  const { source, execution, overlap, route, operationId, review } = handoff;
  const baseline = receipt.migrationBaseline;
  if (!value.activated || !selected || !confirmation || !confirmedLaunch(selected, confirmation) ||
      typeof confirmation.observedAt !== 'string' || !Number.isFinite(Date.parse(confirmation.observedAt)) ||
      receipt.preservation || receipt.registrationChange || !baseline || !('release' in baseline) ||
      !releaseSource(source) || !sameRecipient(source, selected) || !sameRecipient(source, value.from) ||
      baseline.release !== source.release || baseline.manifestSha256 !== source.manifestSha256 ||
      source.release === selected.release || source.manifestSha256 === selected.manifestSha256 || source.prepared === selected.prepared ||
      sourceStop.phase !== 'stopped' || !sourceStop.intentCommitted || !sourceStop.completedAt ||
      typeof operationId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(operationId) ||
      overlap?.mode !== 'overlap' || overlap.continuity !== 'uninterrupted' ||
      ![overlap.sourcePlacement, overlap.owner, overlap.inventory, overlap.infrastructure, overlap.forward, overlap.rollback,
        overlap.sourceSelection, overlap.previousRoute, overlap.nextRoute, overlap.workerFence, review, route].every(fingerprint) ||
      overlap.forward === overlap.rollback || overlap.previousRoute === overlap.nextRoute || overlap.sourceSelection === route ||
      execution?.phase !== 'running' || execution.project !== scope.project ||
      !['deployed', 'deployed-b'].includes(execution.stack) || !Number.isSafeInteger(execution.revision) || execution.revision < 0 ||
      !Array.isArray(execution.apps) || execution.apps.length !== confirmation.apps.length ||
      receipt.digest !== handoffDigest(value))
    throw Error('Corrupt remote handoff placement or confirmation');
  const remaining = new Map(execution.apps.map(app => [app.name, app]));
  const pids = new Set<number>(), generations = new Set<string>();
  for (const { name: app, handle, generation, pid, health } of confirmation.apps) {
    const observed = remaining.get(handle);
    const binding = observed?.installed?.consumer ?? observed?.installed;
    if (!observed || typeof app !== 'string' || !name.test(app) || handle !== scope.project + '/' + execution.stack + '/' + app ||
        typeof generation !== 'string' || !generation || generations.has(generation) || observed.generation !== generation ||
        (binding && (binding.releaseId !== selected.release || binding.manifestSha256 !== selected.manifestSha256)) ||
        // Record the actual serving generation even when its health triggers an automatic return.
        !['healthy', 'degraded', 'unhealthy'].includes(health) || pid === null || !Number.isSafeInteger(pid) || pid < 1 || pids.has(pid))
      throw Error('Handoff launch differs from the confirmed running application generations');
    remaining.delete(handle);
    pids.add(pid);
    generations.add(generation);
  }
}

/** Bind an already witnessed traffic and worker transfer to the durable selection.
 * The target journal owns the revision CAS and the final synchronous recheck. */
export function confirmRemoteHandoff(scope: StackExecutionScope, prior: RemotePlacement, evidence: RemoteHandoffEvidence): RemotePlacement {
  validateRemotePlacement(prior, scope);
  const { revision, registration, source, target, overlap, route, confirmation, execution, operationId, review } = structuredClone(evidence);
  const previous = prior.handoff;
  if (!Number.isSafeInteger(revision) || revision < prior.receipt.generation || registration !== prior.registration ||
      !prior.activated || !prior.selected || !prior.confirmation || !confirmedLaunch(prior.selected, prior.confirmation) ||
      !isDeepStrictEqual(source, prior.selected) || overlap?.sourcePlacement !== prior.receipt.digest ||
      execution?.stack !== oppositeInstalledStack(previous?.execution.stack ?? 'deployed') ||
      (previous && (previous.route !== overlap.sourceSelection || previous.overlap.nextRoute !== overlap.previousRoute ||
        previous.operationId === operationId || previous.review === review)) ||
      !confirmation || !Array.isArray(confirmation.apps) || prior.confirmation.apps.length !== confirmation.apps.length ||
      prior.confirmation.apps.some(app => !confirmation.apps.some(next => next.name === app.name) ||
        confirmation.apps.some(next => next.generation === app.generation)))
    throw Error('Handoff no longer matches the confirmed source placement');
  const { nodeId, host, port, pin } = source;
  const result: RemotePlacement = {
    registration, origin: prior.origin, originCommit: prior.originCommit, from: { nodeId, host, port, pin },
    sourceStop: prior.sourceStop, activated: true, selected: target, confirmation,
    handoff: { source, review, operationId, overlap, route, execution },
    receipt: { project: scope.project, stack: scope.stack, generation: revision + 1, fromNodeId: nodeId, toNodeId: nodeId,
      stopId: prior.sourceStop.id, release: target.release, digest: '',
      migrationBaseline: { release: source.release, manifestSha256: source.manifestSha256 } },
  };
  result.receipt.digest = handoffDigest(result);
  validateRemotePlacement(result, scope);
  return result;
}

export function validateRemotePlacement(value: RemotePlacement, scope: StackExecutionScope): void {
  const change = value?.receipt?.registrationChange;
  const baseline = value?.receipt?.migrationBaseline;
  const preservation = value?.receipt?.preservation;
  if (preservation !== undefined || (!value?.handoff && value?.sourceStop?.keepInfrastructure)) {
    if (!preservation || !value.sourceStop || !validPreservation(preservation, value.sourceStop) ||
        (preservation.gatewayLua !== undefined && (!validLuaPair(preservation.gatewayLua) ||
          preservation.gatewayLua.infrastructure !== preservation.infrastructure ||
          (preservation.direct && preservation.direct.previousInfrastructure !== preservation.gatewayLua.previousInfrastructure))) ||
        (preservation.direct !== undefined && (!validPair(scope, preservation.direct) ||
          !fingerprint(preservation.direct.previousInfrastructure) || preservation.infrastructure === preservation.direct.previousInfrastructure)) ||
        !value.selected || !value.from || !sameRecipient(value.from, value.selected) || change || !baseline || !('release' in baseline) ||
        value.sourceStop.nodes[0]?.nodeId !== value.selected.nodeId)
      throw Error('Corrupt preserved remote stack placement');
  }
  if (baseline !== undefined && (!baseline || typeof baseline !== 'object' || ('registeredCommit' in baseline
    ? Object.keys(baseline).length !== 1 || !isGitOid(baseline.registeredCommit) || baseline.registeredCommit !== value.originCommit
    : Object.keys(baseline).length !== 2 || typeof baseline.release !== 'string' || !name.test(baseline.release) ||
      typeof baseline.manifestSha256 !== 'string' || !digest.test(baseline.manifestSha256))))
    throw Error('Corrupt remote placement migration baseline');
  if (change && (!digest.test(change.previous) || change.current !== value.registration || change.previous === change.current ||
      !isGitOid(change.previousDeclarationCommit) ||
      (value.originCommit !== null && value.originCommit?.length !== change.previousDeclarationCommit.length) ||
      (change.currentDeclarationCommit !== undefined && (!isGitOid(change.currentDeclarationCommit) ||
        change.currentDeclarationCommit.length !== change.previousDeclarationCommit.length)) ||
      !value.selected || value.from?.nodeId !== value.selected.nodeId || value.from.host !== value.selected.host ||
      value.from.port !== value.selected.port || value.from.pin !== value.selected.pin))
    throw Error('Corrupt remote placement registration change');
  if (!value || !value.receipt || !digest.test(value.registration) || !endpoint(value.origin) || !endpoint(value.from) ||
      (value.originCommit !== null && !isGitOid(value.originCommit)) || typeof value.activated !== 'boolean' ||
      !value.sourceStop || value.sourceStop.id !== value.receipt.stopId || value.from.nodeId !== value.receipt.fromNodeId ||
      (value.selected !== null && !releaseSource(value.selected)) ||
      !digest.test(value.receipt.digest) || value.receipt.project !== scope.project || value.receipt.stack !== scope.stack ||
      !Number.isSafeInteger(value.receipt.generation) || value.receipt.generation < 1 || !name.test(value.receipt.fromNodeId) ||
      value.receipt.toNodeId !== (value.selected ?? value.origin).nodeId || typeof value.receipt.stopId !== 'string' || !value.receipt.stopId ||
      value.receipt.release !== (value.selected?.release ?? null)) throw Error('Corrupt remote stack placement');
  if (value.handoff !== undefined) validateHandoff(value, scope, value.handoff);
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
