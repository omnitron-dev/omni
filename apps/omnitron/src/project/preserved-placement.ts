import { isDeepStrictEqual } from 'node:util';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import type { PreparedRemoteReleaseSource, StackLaunchConfirmation } from '../shared/dto/project.js';
import { confirmStoppedPlacement, remotePlacementReview, type RemotePlacement } from './remote-placement.js';
import { stackNodeKey } from './stack-placement.js';
import { StackTargets } from './stack-targets.js';
import type { RetainedStop } from './preserved-owner.js';
import type { MigrationCommand, MigrationReceipt, PreservedMigrationReview } from './preserved-migration.js';

export function matchesMigrationGenerations(confirmed: StackLaunchConfirmation,
  actual: readonly { name: string; generation: string }[]) {
  const handles = new Map(confirmed.apps.map(a => [a.handle, a.generation]));
  return handles.size === confirmed.apps.length && actual.length === handles.size &&
    new Set(actual.map(a => a.name)).size === actual.length &&
    actual.every(a => handles.has(a.name) && handles.get(a.name) === a.generation);
}

/** Record the observed launch and selection in one transaction. Both claims
 * remain in place until the recipient can observe this committed decision. */
export function publishPreservedPlacement(store: DaemonStateStore, prior: RemotePlacement, revision: number,
  plan: PreservedMigrationReview, command: MigrationCommand, checked: MigrationReceipt,
  target: PreparedRemoteReleaseSource, original: RetainedStop, confirmation: StackLaunchConfirmation,
  recheck: () => void) {
  const { layout, qualification: q } = plan;
  const { project, stack, nodeId } = q;
  const source = prior.selected;
  const { stop, observed, infrastructure } = original;
  const pin = q[command.target];
  const serving = checked.after.serving;
  if (!source || !prior.activated || prior.handoff || prior.receipt.digest !== q.selection ||
      infrastructure !== layout.infrastructure || revision !== q.revision || !prior.confirmation || !observed.execution ||
      !matchesMigrationGenerations(prior.confirmation, observed.execution.apps) ||
      !isDeepStrictEqual(q.generations, Object.fromEntries(prior.confirmation.apps.map(a => [a.name, a.generation]))) ||
      source.nodeId !== nodeId || source.manifestSha256 !== q.incumbent.manifestSha256 ||
      source.prepared !== q.incumbent.prepared || source.release !== q.incumbent.id ||
      command.step !== 'check-' + command.target || checked.outcome !== 'confirmed' || checked.key !== command.key ||
      target.project !== project || target.stack !== stack || target.nodeId !== nodeId ||
      target.manifestSha256 !== pin.manifestSha256 || target.release !== pin.id || target.digest !== pin.prepared ||
      command.review !== plan.digest || stop.deploymentReview !== plan.digest || stop.id !== command.operationId ||
      !serving || serving.launch !== layout.launches[command.target] || serving.manifestSha256 !== pin.manifestSha256 ||
      confirmation.id !== pin.id || confirmation.manifestSha256 !== pin.manifestSha256 ||
      confirmation.node !== stackNodeKey(source.host, source.port) || confirmation.nodeId !== nodeId ||
      !confirmation.observedAt || !Number.isFinite(Date.parse(confirmation.observedAt)) ||
      confirmation.apps.length !== layout.applications.length ||
      !isDeepStrictEqual(Object.fromEntries(confirmation.apps.map(a => [a.name, a.generation])), serving.generations) ||
      confirmation.apps.some(a => a.health !== 'healthy' || prior.confirmation?.apps.some(old => old.generation === a.generation)))
    throw Error('Migration confirmation does not identify the selected source, stop and new application generations');
  const scope = { project, stack };
  const { host, port, pin: recipient } = source;
  const endpoint = { nodeId, host, port, pin: recipient };
  const changed = command.target !== 'incumbent';
  const preservation = {
    mode: 'applications-only' as const, continuity: 'interrupted' as const, sourcePlacement: q.selection,
    owner: layout.owner, inventory: layout.inventory, infrastructure,
    forward: layout.launches[command.target], rollback: layout.launches[command.target === 'recovery' ? 'candidate' : 'recovery'],
  };
  confirmStoppedPlacement(scope, endpoint, stop, observed, undefined, preservation);
  // journal.append owns the FULL immediate transaction. Reuse the ordinary
  // target CAS and its validation without attempting a second transaction.
  if (!store.initSync().inTransaction) throw Error('A migration journal transaction is required');
  const targets = new StackTargets({
    kvGetSync: store.kvGetSync.bind(store),
    kvUpdateSync<T>(key: string, update: (current: T | null) => T) {
      const next = update(store.kvGetSync<T>(key, { strict: true }));
      store.kvSetSync(key, next);
      return next;
    },
  });
  const selected = { ...endpoint, release: pin.id, prepared: pin.prepared, manifestSha256: pin.manifestSha256 };
  const receipt = changed && remotePlacementReview(scope, revision, prior.registration, prior.originCommit, endpoint, endpoint,
    target, stop, observed, { release: source.release, manifestSha256: source.manifestSha256 }, undefined, preservation);
  recheck();
  const state = targets.inspect(scope);
  if (state.revision !== revision || !isDeepStrictEqual(state.placement, prior))
    throw Error('The previous selection changed before migration confirmation');
  if (receipt) {
    targets.select(scope, revision, {
      registration: prior.registration, origin: prior.origin, originCommit: prior.originCommit, from: endpoint,
      receipt, sourceStop: stop, selected, activated: true, confirmation,
    }, recheck);
  } else {
    targets.confirmRelaunch(scope, revision, q.selection, confirmation);
  }
}
