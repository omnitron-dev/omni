import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { compareProcessLifetimes } from '@omnitron-dev/common/process-identity';
import { ProjectRegistry } from '../project/registry.js';
import { readRestartConfiguration } from '../project/runtime-restart.js';
import { readColdBatch } from '../project/cold-stack-start.js';
import { stackExecutionKey } from '../shared/dto/stack-execution.js';
import type { RuntimeRestartConfiguration, RuntimeUpdatePlan } from '../shared/dto/runtime-update.js';
import { assertCertifiedBackendRecord, BackendRecoveryJournal, type BackendRecoveryState } from './backend-recovery-journal.js';
import { ExecutionJournal, type ExecutionJournalRecord } from './execution-journal.js';
import { executionDirectory } from './execution-launcher.js';
import { backendConfigurationDigest } from './backend-handoff-types.js';
import type { NativeEmptyRuntimeObservation } from './runtime-update-native.js';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hash = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const startup = 'Controller startup has not published a recovery snapshot';
const reasons = [startup, 'execution.configureReadiness', 'execution.setDevMode', 'execution.setWatchMode'];

export interface ColdControllerEvidence {
  authority: ExecutionJournalRecord;
  journal: Extract<BackendRecoveryState, { status: 'invalid' }>;
  retained: { registryDigest: string; inventoryDigest: string; ownerId: string; stacks: number; unclaimedBatch?: string };
  catalogue: { registryDigest: string; lifecycleDigest?: string; operationDigest?: string };
}

/** The previous owner may have run applications. Only the first grant of an
 * empty replacement, before any durable start claim, can use this proof. */
export function verifyUnstartedBatch(plan: RuntimeUpdatePlan, retained: RuntimeRestartConfiguration,
  journal: ColdControllerEvidence['journal'], batch: Awaited<ReturnType<typeof readColdBatch>>): string {
  const prior = journal.previous, inventory = plan.before.processInventory;
  if (!prior || !inventory || inventory.epoch !== prior.controller.epoch || inventory.digest !== retained.inventoryDigest ||
      !batch || batch.direction !== 'target' || !['verifying', 'failed', 'recovery-required', 'stopping-candidate'].includes(batch.phase) ||
      batch.digest !== digest(plan) || batch.configuration !== plan.configuration?.sha256 ||
      !isDeepStrictEqual(retained.watchConfig, prior.state.watchConfig) || !plan.stacks.length || retained.stacks.length !== plan.stacks.length)
    throw Error('Cannot prove the retained application inventory of the interrupted update');
  const handles = new Set<string>(), scopes = new Set<string>();
  for (const stack of plan.stacks) {
    const key = stackExecutionKey(stack.runtimeScope);
    const intent = retained.stacks.find(s => stackExecutionKey(s) === key);
    const previous = prior.state.projects.stacks.find(([name]) => name === key)?.[1];
    if (!intent || scopes.has(key) || !previous || stackExecutionKey(previous) !== key ||
        intent.path !== stack.path || intent.review.digest !== stack.startReview || !stack.enabled || stack.infrastructureMode !== 'preserve' ||
        !isDeepStrictEqual(stack.selection, intent.selection ? { kind: 'release', ...intent.selection } : { kind: 'working-tree' }) ||
        !stack.apps.length || !isDeepStrictEqual(stack.apps.map(a => a.name).sort(), intent.entries.map(a => a.name).sort()) ||
        !isDeepStrictEqual(stack.apps.map(a => a.handleKey).sort(), intent.launches.map(a => a.name).sort()))
      throw Error('Cannot verify a retained stack against the interrupted update');
    scopes.add(key);
    for (const app of stack.apps) {
      if (app.handleKey !== key + '/' + app.name || handles.has(app.handleKey) || !app.generation || app.status !== 'online' ||
          app.pid !== null && !plan.before.retiredPids.includes(app.pid)) throw Error('Cannot verify the retiring application inventory');
      handles.add(app.handleKey);
    }
  }
  for (const watch of plan.watches) {
    if (!handles.delete(watch.name) || !path.isAbsolute(watch.directory)) throw Error('Unverified source watch in the interrupted update');
  }
  return batch.digest;
}

export async function readColdControllerEvidence(home: string, directory: string, plan: RuntimeUpdatePlan): Promise<ColdControllerEvidence> {
  if (plan.instance !== home || plan.configuration?.basis !== 'retained-next-start' ||
      (!plan.stacks.length && plan.watches.length) || plan.backupOperations.length)
    throw Error('Cold controller retirement requires the retained update plan');
  const recovery = new BackendRecoveryJournal(directory, { readOnly: true });
  try {
    const journal = recovery.read();
    if (journal?.status !== 'invalid' || !journal.previousCertifiedAt) throw Error('No previous recovery certificate');
    const authority = await new ExecutionJournal(path.join(directory, 'controller.json')).read();
    if (!authority) throw Error('No durable execution grant');
    const retained = await readRestartConfiguration(home, plan.configuration.sha256);
    const proof = plan.stacks.length ? { unclaimedBatch: verifyUnstartedBatch(plan, retained, journal, await readColdBatch(home)) } : {};
    const catalogue = ProjectRegistry.withRecoveryCatalogue(path.join(home, 'data/daemon-state.db'),
      { lifecycle: true, operationsCertifiedAt: journal.previousCertifiedAt, ...proof }, value => value);
    return { authority, journal, catalogue, retained: { registryDigest: retained.registryDigest,
      inventoryDigest: retained.inventoryDigest, ownerId: retained.ownerId, stacks: retained.stacks.length, ...proof } };
  } finally { await recovery.close(); }
}

/** The first grant committed by an otherwise empty candidate owner. All
 * observations prove only that this exact owner can be retired during rollback. */
export function coldControllerEvidenceDigest(home: string, plan: RuntimeUpdatePlan | undefined, observed: NativeEmptyRuntimeObservation): string {
  const { config, selection, owner, guardian, native, markerPid, startupEvidence: evidence } = observed;
  if (!plan || !evidence || plan.instance !== home || plan.configuration?.basis !== 'retained-next-start' ||
      !hash.test(plan.configuration.sha256) || plan.backupOperations.length ||
      (plan.stacks.length ? evidence.retained.unclaimedBatch !== digest(plan) : plan.watches.length || evidence.retained.unclaimedBatch !== undefined))
    throw Error('Cannot retire a claimed owner without proof of the unstarted update plan');
  const { authority, journal, retained, catalogue } = evidence;
  const before = plan.before, prior = journal.previous, status = owner.status, ticket = status.pending;
  if (!prior || journal.status !== 'invalid' || journal.reason !== startup || journal.additionalReasons !== undefined ||
      !Array.isArray(journal.reasons) || journal.reasons[0] !== startup ||
      !isDeepStrictEqual([...journal.reasons].sort(), [...reasons].sort()))
    throw Error('Cannot retire a controller with incomplete or additional startup mutations');
  assertCertifiedBackendRecord(prior);
  if (!Array.isArray(prior.state.watchConfig?.apps) || !Array.isArray(prior.state.projects?.projects) ||
      !Array.isArray(prior.state.projects.stacks) || !Array.isArray(prior.state.projects.infrastructure) ||
      !Array.isArray(prior.state.projects.resumeBackoff) || typeof prior.state.projects.reconciling !== 'boolean')
    throw Error('Cannot retire a controller with incomplete previous ownership evidence');
  if (before.scope !== config.scope || before.backend !== before.owner || before.backend !== before.guardian || before.backend === plan.target.artifact ||
      selection.current !== plan.target.artifact || selection.previous !== before.backend || selection.revision !== before.revision + 1 ||
      prior.protocol !== 1 || prior.state?.protocol !== 1 || prior.runtimeHash !== before.backend || prior.previousPid !== before.backendPid ||
      prior.previousEntry !== path.join(home, 'runtime/releases', before.backend, 'packages/0/dist/daemon/daemon-entry.js') ||
      !prior.daemonConfig?.executionHost?.enabled || executionDirectory(prior.daemonConfig) !== config.directory ||
      prior.controller?.ownerId !== before.ownerId || retained.ownerId !== before.ownerId || retained.stacks !== plan.stacks.length ||
      prior.registryDigest !== retained.registryDigest || prior.registryDigest !== catalogue.registryDigest ||
      !hash.test(catalogue.lifecycleDigest ?? '') || !hash.test(catalogue.operationDigest ?? '') ||
      prior.state.executionInventory !== retained.inventoryDigest)
    throw Error('Cannot retire a controller whose previous certificate, selection or catalogue differs from the update');
  // Validate the retained certificate with the same configuration projection used in live handoff.
  backendConfigurationDigest(prior, catalogue.registryDigest);
  if (!Number.isSafeInteger(prior.controller.epoch) || prior.controller.epoch < 1 || !uuid.test(prior.controller.controllerId) ||
      !ticket || !uuid.test(ticket.id) || ticket.ownerId !== status.owner.id || ticket.from.ownerId !== status.owner.id ||
      ticket.from.controllerId !== 'unclaimed' || ticket.from.epoch !== prior.controller.epoch + 1 ||
      ticket.to.epoch !== ticket.from.epoch + 1 || !uuid.test(ticket.to.controllerId) || ticket.to.controllerId === prior.controller.controllerId ||
      !isDeepStrictEqual(ticket.to, status.controller) || authority.protocol !== 1 ||
      !isDeepStrictEqual(authority.owner, status.owner) || !isDeepStrictEqual(authority.grant, ticket.to) || before.ownerId === status.owner.id)
    throw Error('Cannot retire a controller without the durable first grant of the candidate owner');
  if (typeof owner.devMode !== 'boolean' || typeof owner.watchEnabled !== 'boolean' || owner.lastEvent !== 0 || owner.acknowledgedEvent !== 0 || owner.droppedEvents !== 0 || !Array.isArray(owner.events) || owner.events.length ||
      owner.inventoryDigest !== digest({ apps: [], workers: [] }) ||
      !Number.isSafeInteger(guardian.backendPid) || !guardian.backendPid || markerPid !== null && markerPid !== guardian.backendPid ||
      !isDeepStrictEqual(before.retiredPids, [...new Set([before.guardianPid, before.backendPid,
        ...(plan.stacks.length ? before.retiredPids : [])])].sort((a, b) => a - b)))
    throw Error('Cannot retire a controller with application history or unconfirmed backend ownership');
  const oldPids = [before.ownerPid, ...before.retiredPids];
  if (before.guardianPid === before.backendPid || oldPids.some(pid => !Number.isSafeInteger(pid) || pid < 1) ||
      new Set([...oldPids, status.owner.pid, guardian.pid, guardian.backendPid]).size !== oldPids.length + 3 || oldPids.some(pid =>
    !native.processes.some(row => row.pid === pid && !row.unknown && row.lifetime === null)) ||
      native.sockets.some(socket => ![path.join(config.directory, 'owner.sock'), path.join(config.directory, 'supervisor.sock')].includes(socket)))
    throw Error('Cannot retire a controller with remaining processes or private backend sockets');
  const lifetimes = [before.ownerLifetime, ...native.cohort.map(row => row.lifetime)];
  if (native.native.bootSession !== native.bootId.slice(7) || lifetimes.some(life => !life.startsWith(native.bootId + ':utc:') ||
      compareProcessLifetimes(life, life) !== 'same'))
    throw Error('Cannot retire a controller with unconfirmed boot or process lifetimes');
  const times = [prior.createdAt, journal.previousCertifiedAt, selection.selectedAt, status.owner.startedAt, journal.at].map(s => Date.parse(s ?? ''));
  if (times.some((t, i) => !Number.isFinite(t) || i > 0 && t < times[i - 1]!))
    throw Error('Cannot retire a controller with inconsistent certificate chronology');
  return digest({ plan, authority, journal, retained, catalogue, selection, ticket, compiler: observed.compiler, guardianBackendPid: guardian.backendPid, guardianReason: guardian.reason,
    markerPid, devMode: owner.devMode, watchEnabled: owner.watchEnabled, native: native.native });
}
