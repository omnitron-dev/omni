import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { ChildProcess } from 'node:child_process';
import type { ControllerGrant, ExecutionOwnerIdentity, HandoffTicket } from '@omnitron-dev/titan-pm';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { nativeLoaded } from '../commands/service-registration.js';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DomainError } from '@omnitron-dev/titan/errors';
import { ProjectRegistry } from '../project/registry.js';
import { projectExecutionIdentity, isExecutionIdentityEvidence, compareExecutionIdentityEvidence, describeExecutionIdentityDrift, type ExecutionIdentityEvidence } from '../shared/execution-identity.js';
import { describeError } from '../shared/describe-error.js';
import type { InfrastructureHandoffState } from '../infrastructure/infrastructure.service.js';
import { RuntimeInstallation, type ColdRecoveryDecision, type RuntimeActivation, type RuntimeSelection } from './runtime-installation.js';
import { assertCleanManagedShutdown, withOwnerBootFence } from './owner-reconciliation.js';
import { readColdUserServices, verifyColdUserServicesStopped } from './user-service-recovery.js';
import { BACKEND_SHUTDOWN_INVALIDATION, BackendRecoveryJournal, type BackendRecoveryRecord } from './backend-recovery-journal.js';
import { RecoveryBusyError } from './recovery-state.js';
import { backendConfigurationDigest, readBackendBootRecord, checkpointInstanceHome, type BackendBootRecord } from './backend-handoff-types.js';
import { ExecutionClient } from './execution-client.js';
import { ExecutionJournal, writePrivateRecord } from './execution-journal.js';
import type { ExecutionSnapshot } from './execution-host.js';
import { executionDirectory } from './execution-launcher.js';
import { attestManagedOwnerRuntime } from './managed-owner-build.js';
import { readManagedRuntime, managedJobPid, verifyManagedIsolation, type ManagedRuntime } from './managed-runtime.js';
import { PidManager } from './pid-manager.js';
import { privateControlClient } from './private-control-client.js';
import type { BackendControlService } from './backend-control.js';
import { checkBackendAdoption, type BackendArtifact } from './backend-candidate.js';
import { spawnReplacement, stopFailedCandidate, completeRetiredBackend, type BackendReplacementResult } from './backend-upgrade.js';

/** Private reviewed intent. It acknowledges current state, not an invented
 * history of the execution delta since the original controller checkpoint. */
export interface ReviewedBackendRecoveryFence {
  protocol: 1;
  instanceHome: string;
  activation: RuntimeActivation;
  selection: RuntimeSelection;
  originalCheckpointSha256: string;
  certifiedRecoveryRecordSha256: string;
  registryDigest: string;
  owner: ExecutionOwnerIdentity;
  controller: ControllerGrant;
  pending: HandoffTicket | null;
  inventoryDigest: string;
  identity: ExecutionIdentityEvidence;
  ownerLifetime: string;
  ownerArtifact: string;
  managedOwnerSha256: string;
  retiredBackendLifetime: string | null;
  /** The previous writer exited before the owner ever granted the candidate control. */
  preparedSource?: true;
  preparedGenerationsSha256?: string;
  historicalExecutionDelta: 'unknown';
}

const HASH = /^[a-f0-9]{64}$/;
const digest = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const same = isDeepStrictEqual;
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 1024;
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const grant = (value: ControllerGrant | undefined): boolean => !!value && text(value.ownerId) && text(value.controllerId) && positive(value.epoch);

export function assertReviewedBackendRecoveryFence(value: unknown): asserts value is ReviewedBackendRecoveryFence {
  const v = value as ReviewedBackendRecoveryFence | undefined;
  const a = v?.activation, s = v?.selection, o = v?.owner, p = v?.pending;
  if (!v || v.protocol !== 1 || typeof v.instanceHome !== 'string' || !path.isAbsolute(v.instanceHome) ||
      !a || a.reviewedRecovery !== undefined || !HASH.test(a.candidate) || !HASH.test(a.previous) ||
      typeof a.checkpoint !== 'string' || !path.isAbsolute(a.checkpoint) || !Number.isFinite(Date.parse(a.startedAt)) ||
      !s || s.protocol !== 1 || !positive(s.revision) || !HASH.test(s.current) ||
      (s.previous !== null && !HASH.test(s.previous)) || (s.bootstrap !== null && !HASH.test(s.bootstrap)) || !Number.isFinite(Date.parse(s.selectedAt)) ||
      ![v.originalCheckpointSha256, v.certifiedRecoveryRecordSha256, v.registryDigest, v.inventoryDigest, v.ownerArtifact, v.managedOwnerSha256].every(x => typeof x === 'string' && HASH.test(x)) ||
      !o || !text(o.id) || !positive(o.pid) || !Number.isFinite(Date.parse(o.startedAt)) || !grant(v.controller) || v.controller.ownerId !== o.id ||
      (p !== null && (!p || !text(p.id) || p.ownerId !== o.id || !grant(p.from) || !grant(p.to) ||
        p.from.ownerId !== o.id || p.to.ownerId !== o.id || p.to.epoch !== p.from.epoch + 1 ||
        !same(v.preparedSource ? p.from : p.to, v.controller))) ||
      (v.preparedSource === undefined && v.preparedGenerationsSha256 !== undefined) ||
      (v.preparedSource !== undefined && (v.preparedSource !== true || !p || v.retiredBackendLifetime !== null ||
        !HASH.test(v.preparedGenerationsSha256 ?? '') ||
        p.from.controllerId === p.to.controllerId || a.previous !== s.current)) ||
      !text(v.ownerLifetime) || (v.retiredBackendLifetime !== null && !text(v.retiredBackendLifetime)) ||
      !isExecutionIdentityEvidence(v.identity) || v.identity.owner.id !== o.id || v.identity.owner.pid !== o.pid ||
      v.historicalExecutionDelta !== 'unknown') throw Error('Invalid reviewed backend recovery fence');
}

function activationIdentity(value: RuntimeActivation): RuntimeActivation {
  const { reviewedRecovery: _hold, ...original } = value;
  return original;
}

/** Preparation adds native container observations to a previously certified
 * state. Only that typed observation field may differ; desired ownership,
 * service definitions and failure history must still match exactly. */
function withoutNativeObservations(state: BackendRecoveryRecord['state']): BackendRecoveryRecord['state'] {
  const copy = structuredClone(state);
  const remove = (infra: InfrastructureHandoffState | null) => { if (infra?.nativeState) delete infra.nativeState.observations; };
  remove(copy.infrastructure);
  for (const stack of copy.projects.infrastructure) remove(stack.infrastructure);
  return copy;
}

// Docker reports RFC3339 timestamps with up to nanosecond precision. Reject
// local times and invalid calendar dates that Date.parse would roll forward.
function nativeTime(value?: string): number {
  if (typeof value !== 'string') return NaN;
  const day = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value)?.[1];
  if (!day || !Number.isFinite(Date.parse(day)) || !new Date(day).toISOString().startsWith(day)) return NaN;
  return Date.parse(value);
}

/** Compare private snapshots without exposing their contents. A prepared
 * source may have observed a timed-out probe while Docker remained healthy.
 * Only a later successful probe of that same incarnation can supersede it. */
export function recoveryStateMismatch(before: BackendRecoveryRecord['state'], after: BackendRecoveryRecord['state'],
  preparedSource = false): 'readiness' | 'probe-identity' | 'probe-time' | 'state' | null {
  const previous = withoutNativeObservations(before);
  const next = withoutNativeObservations(after);
  if (!preparedSource) return same(previous, next) ? null : 'state';
  const advanced = (a: string, b: string) => Number.isFinite(Date.parse(a)) && Date.parse(b) >= Date.parse(a);
  const compare = (a: InfrastructureHandoffState | null, b: InfrastructureHandoffState | null): ReturnType<typeof recoveryStateMismatch> => {
    if (!a || !b) return a === b ? null : 'state';
    const prior = a.state, fresh = b.state;
    for (const state of [prior, fresh]) {
      if (state.ready !== true || (state.preservationIssues !== undefined && !same(state.preservationIssues, []))) return 'readiness';
      delete state.preservationIssues;
    }
    for (const [name, service] of Object.entries(prior.services)) {
      const current = fresh.services[name];
      const old = service.healthCheck, observed = current?.healthCheck;
      if (old?.exitCode === -1 && observed?.exitCode === 0) {
        if (!current || !text(name) || service.name !== name || current.name !== name ||
            typeof service.containerId !== 'string' || !HASH.test(service.containerId) || service.containerId !== current.containerId ||
            service.startedAt !== current.startedAt || service.status !== 'running' || current.status !== 'running' ||
            service.health !== 'healthy' || current.health !== 'healthy') return 'probe-identity';
        const completed = nativeTime(old.completedAt);
        if (!(completed >= nativeTime(service.startedAt) && nativeTime(observed.completedAt) > completed &&
              nativeTime(fresh.lastReconciled) > nativeTime(prior.lastReconciled))) return 'probe-time';
        old.exitCode = 0;
        old.completedAt = observed.completedAt;
      } else if (old?.exitCode === 0 && observed?.exitCode === 0 && advanced(old.completedAt, observed.completedAt)) {
        old.completedAt = observed.completedAt;
      }
    }
    if (prior.lastReconciled && fresh.lastReconciled && advanced(prior.lastReconciled, fresh.lastReconciled))
      prior.lastReconciled = fresh.lastReconciled;
    return null;
  };
  const host = compare(previous.infrastructure, next.infrastructure);
  if (host) return host;
  for (const [i, scope] of previous.projects.infrastructure.entries()) {
    const mismatch = compare(scope.infrastructure, next.projects.infrastructure[i]?.infrastructure ?? null);
    if (mismatch) return mismatch;
  }
  return same(previous, next) ? null : 'state';
}

function sameRecoveryState(before: BackendRecoveryRecord['state'], after: BackendRecoveryRecord['state'], preparedSource = false) {
  return recoveryStateMismatch(before, after, preparedSource) === null;
}

/** Fields admitted by a reviewed handoff, shared by live verification and offline inspection. */
function matchesAdmittedWriter(candidate: BackendRecoveryRecord, fence: ReviewedBackendRecoveryFence,
  admitted: BackendBootRecord, pid: number, entry: string): boolean {
  const { ticket, ...state } = admitted.state;
  return candidate.protocol === 1 && positive(pid) && candidate.previousPid === pid && candidate.previousEntry === entry &&
    candidate.runtimeHash === fence.activation.previous && same(candidate.controller, ticket.to) &&
    candidate.registryDigest === fence.registryDigest && candidate.state.executionInventory === fence.inventoryDigest &&
    sameRecoveryState(state, candidate.state, fence.preparedSource) &&
    same(candidate.daemonConfig, admitted.daemonConfig) && candidate.cwd === admitted.cwd;
}

function reviewedCheckpointOrigin(fence: ReviewedBackendRecoveryFence, planId: string, intentDigest: string) {
  return { protocol: 1, planId, intentDigest, originalCheckpoint: fence.activation.checkpoint,
    originalCheckpointSha256: fence.originalCheckpointSha256, certifiedRecoveryRecordSha256: fence.certifiedRecoveryRecordSha256,
    acceptedInventoryDigest: fence.inventoryDigest, historicalExecutionDelta: fence.historicalExecutionDelta };
}

async function checkpoint(file: string): Promise<{ record: BackendBootRecord; sha256: string }> {
  if ((await fs.lstat(file)).size > 16 * 1024 * 1024) throw Error('Backend checkpoint exceeds its size limit');
  const record = await readBackendBootRecord(file);
  const bytes = await fs.readFile(file);
  if (!same(JSON.parse(bytes.toString('utf8')), record)) throw Error('Backend checkpoint changed while reading');
  return { record, sha256: createHash('sha256').update(bytes).digest('hex') };
}

async function originalActivation(file: string, home: string) {
  const original = await checkpoint(file);
  const record = original.record;
  const directory = executionDirectory(record.daemonConfig);
  if (checkpointInstanceHome(record) !== home || path.dirname(file) !== directory) throw Error('Recovery checkpoint belongs to a different instance');
  const installation = await RuntimeInstallation.openReadOnly(home);
  if (!installation) throw Error('Reviewed recovery requires an existing runtime installation');
  let activation: RuntimeActivation | null, selection: RuntimeSelection | null;
  try { activation = installation.activation(); selection = installation.selection(); }
  finally { await installation.close(); }
  if (!activation || activation.checkpoint !== file || !selection || selection.current !== activation.previous)
    throw Error('Original activation and selected previous runtime do not match');
  return { ...original, activation, selection, directory };
}

function restoredBoot(original: BackendBootRecord, fence: ReviewedBackendRecoveryFence, ticket: HandoffTicket, createdAt: string) {
  const boot: BackendBootRecord = { ...original, createdAt,
    state: { ...original.state, ticket, executionInventory: fence.inventoryDigest } };
  if (fence.preparedSource) boot.configuration = {
    registryDigest: fence.registryDigest, sha256: backendConfigurationDigest(boot, fence.registryDigest),
  };
  return boot;
}

/** Inspect durable evidence only. Even a current certificate is never permission to start a writer. */
export async function inspectHeldBackendRecovery(installation: RuntimeInstallation, options: { forColdReview?: boolean } = {}) {
  return (await readHeldBackendRecovery(installation, options)).report;
}

async function readHeldBackendRecovery(installation: RuntimeInstallation, options: { forColdReview?: boolean } = {}) {
  const { readSupervisorTransition, supervisorTransitionIntentDigest } = await import('./supervisor-transition.js');
  const activation = installation.activation();
  const hold = activation?.reviewedRecovery;
  if (hold?.phase !== 'unconfirmed' || !activation || !hold.checkpoint)
    throw Error('Inspection requires an unconfirmed reviewed recovery with an admitted checkpoint');
  const plan = await readSupervisorTransition(hold.planFile);
  const fence = plan.recovery;
  if (!fence || plan.phase !== 'started' || plan.id !== hold.planId || plan.before.instanceHome !== installation.home ||
      supervisorTransitionIntentDigest(plan) !== hold.planSha256 || !same(activationIdentity(activation), fence.activation) ||
      !same(installation.selection(), fence.selection))
    throw Error('Held activation, selected runtime or reviewed plan no longer match');
  const original = await checkpoint(activation.checkpoint);
  const directory = executionDirectory(original.record.daemonConfig);
  if (checkpointInstanceHome(original.record) !== installation.home || path.dirname(activation.checkpoint) !== directory ||
      original.sha256 !== fence.originalCheckpointSha256 || !same(original.record.state.ticket, fence.pending) ||
      !same(fence.preparedSource ? original.record.state.ticket.from : original.record.state.ticket.to, fence.controller) ||
      path.dirname(hold.checkpoint) !== directory)
    throw Error('Original checkpoint differs from the reviewed instance, grant or digest');
  const admitted = await checkpoint(hold.checkpoint);
  const ticket = admitted.record.state.ticket;
  if (hold.checkpoint !== path.join(directory, `handoff-${ticket.id}.json`) || !same(ticket.from, fence.controller) ||
      ticket.ownerId !== fence.owner.id || !grant(ticket.to) || ticket.to.ownerId !== ticket.ownerId ||
      ticket.to.controllerId === ticket.from.controllerId || ticket.to.epoch !== ticket.from.epoch + 1 ||
      !Number.isFinite(Date.parse(admitted.record.createdAt)) ||
      (fence.preparedSource && hold.controllerId !== ticket.to.controllerId) ||
      !same(admitted.record, { ...restoredBoot(original.record, fence, ticket, admitted.record.createdAt),
        reviewedRecovery: reviewedCheckpointOrigin(fence, plan.id, hold.planSha256) }))
    throw Error('Admitted checkpoint differs from the reviewed handoff');

  const journal = new BackendRecoveryJournal(directory, { readOnly: true });
  try {
    const receipt = journal.read();
    const writer = receipt?.status === 'ready' ? receipt.record : receipt?.previous;
    const authority = new ExecutionJournal(path.join(directory, 'controller.json'));
    const owner = await authority.read();
    const registryFile = path.join(installation.home, 'data/daemon-state.db');
    const catalogue = () => ProjectRegistry.withRecoveryCatalogue(registryFile, { lifecycle: true }, v => v);
    const { registryDigest, lifecycleDigest } = catalogue();
    const writerMatches = writer ? matchesAdmittedWriter(writer, fence, admitted.record, writer.previousPid, original.record.previousEntry) : false;
    // Diagnostics are independent. A state mismatch must not be reported
    // as an environment change when the environment never changed.
    const environmentMatches = !!writer && same(writer.environment, admitted.record.environment);
    const { ticket: _admittedTicket, ...state } = admitted.record.state;
    const stateMismatch = writer ? recoveryStateMismatch(state, writer.state, fence.preparedSource) : 'missing';
    const writerPid = writerMatches && writer ? writer.previousPid : null;
    const durableGrantMatches = same(owner?.owner, fence.owner) && same(owner?.grant, ticket.to);
    const registryMatches = registryDigest === fence.registryDigest;
    const observedAt = new Date().toISOString();
    const writerPidState = writerPid === null ? null : readProcessLifetime(writerPid).state;
    const recoveryReceiptSha256 = receipt ? digest(receipt) : null;
    let userServices;
    if (options.forColdReview) {
      const managed = await readManagedRuntime(installation.home);
      if (!managed || !same(managed, plan.after)) throw Error('The managed instance differs from the reviewed guardian transition');
      userServices = await readColdUserServices(managed, plan);
    }
    const nativeVerified = process.platform !== 'linux' || plan.after.scope !== 'user' || !!userServices;
    const currentStateReview = nativeVerified && writerMatches && environmentMatches && durableGrantMatches && registryMatches &&
      receipt && writerPidState === 'dead'
      ? digest({ instance: installation.home, intent: hold.planSha256, original: original.sha256, admitted: admitted.sha256,
        selection: fence.selection, authority: owner, recoveryReceiptSha256, registryDigest, lifecycleDigest,
        ...(userServices && { userServiceBinding: userServices.binding }) })
      : null;
    const result = {
      observedAt, planId: plan.id, originalCheckpointSha256: original.sha256, admittedCheckpointSha256: admitted.sha256,
      admittedEpoch: ticket.to.epoch, durableEpoch: owner?.grant.epoch ?? null,
      durableGrantMatches, registryDigest, registryMatches,
      certificate: receipt?.status ?? 'missing', certificateAt: receipt?.at ?? null,
      previousCertifiedAt: receipt?.status === 'invalid' ? receipt.previousCertifiedAt ?? null : null,
      recoveryReceiptSha256, currentStateReview, lifecycleDigest,
      ...(userServices && { userServiceBinding: userServices.binding }),
      writerMatches, writerPid, writerPidState, environmentMatches, stateMismatch,
      projectState: receipt?.status === 'ready' && writerMatches && environmentMatches && durableGrantMatches && registryMatches
        ? 'certified' as const : 'unconfirmed' as const,
      invalidation: receipt?.status === 'invalid' ? { reason: receipt.reason, reasons: receipt.reasons ?? [receipt.reason],
        history: receipt.reasons === undefined ? 'first-reason-only' : receipt.additionalReasons ? 'partial' : 'distinct-reasons' } : null,
    };
    // Reads span three independent stores. Discard the observation if any input moved while collecting it.
    if (!same(installation.activation(), activation) || !same(installation.selection(), fence.selection) ||
        !same(journal.read(), receipt) || !same(await authority.read(), owner) || !same(catalogue(), { registryDigest, lifecycleDigest }) ||
        (await checkpoint(activation.checkpoint)).sha256 !== original.sha256 || (await checkpoint(hold.checkpoint)).sha256 !== admitted.sha256 ||
        !same(await readSupervisorTransition(hold.planFile), plan))
      throw Error('Recovery evidence changed during inspection');
    return { report: result, activation, fence, original, admitted, receipt, plan, owner, registryFile, userServices };
  } finally { await journal.close(); }
}

/** A previous release can reach public readiness and publish a complete
 * certificate before its guardian refuses final confirmation. Keep that
 * failed attempt intact. Only the resident guardian can start a successor. */
async function certifiedSourceEvidence(installation: RuntimeInstallation) {
  const facts = await readHeldBackendRecovery(installation);
  const { fence, report, receipt, plan, admitted, original, activation } = facts;
  if (process.platform !== 'darwin' || plan.after.scope !== 'user' || !fence.preparedSource ||
      !fence.preparedGenerationsSha256 || receipt?.status !== 'ready' || !report.currentStateReview ||
      report.projectState !== 'certified' || report.writerPidState !== 'dead' ||
      readProcessLifetime(original.record.previousPid).state !== 'dead' ||
      receipt.record.previousPid === original.record.previousPid ||
      !(Date.parse(receipt.at) >= Date.parse(admitted.record.createdAt)))
    throw Error('Certified source requires a ready, matching certificate and two proven exited backend processes');
  const writer = receipt.record;
  const directory = executionDirectory(writer.daemonConfig);
  const marker = new PidManager(writer.daemonConfig.pidFile).readPid();
  if (marker !== null && marker !== writer.previousPid) throw Error('Unexpected daemon marker during certified source inspection');
  const { snapshot, config, native, observedGuardian } = await observeOwner(installation.home, directory);
  if (!same(config, plan.after) || native.lifetime !== fence.ownerLifetime ||
      !same(snapshot.status.controller, writer.controller) || !same(snapshot.status.owner, fence.owner) ||
      !same(snapshot.status.pending, admitted.record.state.ticket) ||
      generationDigest(snapshot) !== fence.preparedGenerationsSha256)
    throw Error('The resident owner, admitted ticket, application generations or watches changed');
  const guardianPid = await managedJobPid(config, 'backend');
  const guardian = readProcessLifetime(guardianPid);
  if (guardian.state !== 'alive' || guardianPid === plan.guardianPid || guardianPid !== observedGuardian)
    throw Error('Cannot identify the replacement guardian lifetime');
  const identity = projectExecutionIdentity(snapshot);
  const drift = compareExecutionIdentityEvidence(fence.identity, identity);
  // A bounded pool may have recycled between attempts. Require the same
  // applications and exact membership counts. Pin every new worker in this
  // review and require the full live digest again at consumption.
  const topology = (value: ExecutionIdentityEvidence) => value.groups.map(group =>
    group.kind === 'pool' ? { ...group, digest: null } : group);
  if (!identity || drift.kind !== 'compared' || drift.ownerChanged || drift.apps.length || drift.omittedPools ||
      identity.workerCount !== fence.identity.workerCount || !same(topology(identity), topology(fence.identity)) ||
      (snapshot.inventoryDigest !== fence.inventoryDigest && (!drift.pools.length || !drift.workersChanged)))
    throw Error('Certified source inventory changed outside a stable worker pool');
  const applications = snapshot.apps.map(({ info }) => ({ name: info.name, pid: info.pid, generation: info.generation }));
  const workers = snapshot.workers.map(worker => worker.pid);
  if (workers.some(pid => !positive(pid)) || new Set(workers).size !== workers.length)
    throw Error('Incomplete resident worker identities');
  const proof = { protocol: 1, source: report.currentStateReview, plan: activation.reviewedRecovery!.planSha256,
    owner: native.lifetime, guardianPid, guardian: guardian.identity, marker, inventory: snapshot.inventoryDigest,
    identity, generations: fence.preparedGenerationsSha256, activation, selection: fence.selection };
  const review = { review: digest(proof), planId: report.planId, epoch: report.admittedEpoch, ownerPid: fence.owner.pid,
    guardianPid, runtime: activation.previous, inventory: snapshot.inventoryDigest, applications, workers, changedPools: drift.pools };
  return { facts, proof, review, directory, writer };
}

type CertifiedSourceEvidence = Awaited<ReturnType<typeof certifiedSourceEvidence>>;

function certifiedSourceInput(source: CertifiedSourceEvidence, createdAt: string): BackendBootRecord {
  const { writer, facts, review } = source;
  const { state, protocol, previousEntry, previousPid, daemonConfig, cwd, environment } = writer;
  const boot: BackendBootRecord = { protocol, createdAt, previousEntry, previousPid, daemonConfig, cwd, environment,
    state: { ...state, ticket: facts.admitted.record.state.ticket, executionInventory: review.inventory } };
  boot.configuration = { registryDigest: writer.registryDigest, sha256: backendConfigurationDigest(boot, writer.registryDigest) };
  return boot;
}

async function verifyCertifiedSource(installation: RuntimeInstallation, expected?: string) {
  const source = await certifiedSourceEvidence(installation);
  if (expected !== undefined && source.review.review !== expected) throw Error('Certified source review changed');
  const artifact = await installation.artifact(source.review.runtime);
  if (artifact.entry !== source.writer.previousEntry) throw Error('Certified backend entry changed');
  // Verify the original native observations before using the writer's
  // certified state. The live monitor omits handoff-only observation arrays.
  await checkBackendAdoption(artifact, source.facts.admitted.record);
  await checkBackendAdoption(artifact, certifiedSourceInput(source, source.writer.createdAt));
  const confirmed = await certifiedSourceEvidence(installation);
  if (source.review.review !== confirmed.review.review) throw Error('Certified source changed during native adoption');
  return confirmed;
}

export async function inspectCertifiedSource(installation: RuntimeInstallation) {
  return (await verifyCertifiedSource(installation)).review;
}

/** One durable decision, no CLI-owned children or replayed controller RPCs.
 * The managed supervisor handles this as normal same-release recovery.
 * Its own pre-spawn and post-readiness inventory checks remain mandatory. */
export async function resumeCertifiedSource(installation: RuntimeInstallation, review: string) {
  if (!HASH.test(review)) throw Error('A complete certified source review is required');
  return installation.exclusive(async () => {
    const source = await verifyCertifiedSource(installation, review);
    const { facts, directory, proof } = source;
    const { plan, activation, original, admitted, receipt, owner, report, fence, registryFile } = facts;
    const file = path.join(directory, `source-${randomUUID()}.json`);
    const decision = { source: 'certified-resident-owner' as const, review, acceptedAt: new Date().toISOString(),
      checkpoint: file, epoch: report.admittedEpoch, planId: plan.id, ownerPid: fence.owner.pid };
    const record = certifiedSourceInput(source, decision.acceptedAt);
    await writePrivateRecord(file, record);
    await installation.artifact(source.review.runtime);
    if (!same((await checkpoint(file)).record, record) || (await certifiedSourceEvidence(installation)).review.review !== review)
      throw Error('Certified source changed before admission');
    ProjectRegistry.withRecoveryCatalogue(registryFile, { lifecycle: true, lockWriters: true }, catalogue => {
      if (catalogue.registryDigest !== report.registryDigest || catalogue.lifecycleDigest !== report.lifecycleDigest)
        throw Error('Source catalogue changed before recovery');
      installation.continueCertifiedSource(activation, fence.selection, decision, {
        plan, proof, original: original.record, admitted: admitted.record, receipt, authority: owner, report, record,
      });
    });
    return decision;
  });
}

/** A deliberate cold start from persisted intent. Never grants a second live writer or invents a final snapshot. */
export async function acceptColdBackendRecovery(installation: RuntimeInstallation, review: string): Promise<ColdRecoveryDecision> {
  if (!HASH.test(review)) throw Error('A complete current-state review SHA-256 is required');
  return installation.exclusive(async () => {
    const completed = installation.coldRecoveryDecision(review);
    if (completed) return completed;
    const config = await readManagedRuntime(installation.home);
    if (!config) throw Error('Cold recovery requires the existing managed instance');
    return withOwnerBootFence(config, async () => {
      const facts = await readHeldBackendRecovery(installation, { forColdReview: true });
      const { report, fence, plan, activation, receipt, original, admitted, owner, registryFile } = facts;
      if (report.currentStateReview !== review || !report.writerPid || !receipt || !same(config, plan.after))
        throw Error('Current-state review differs from the recorded activation, receipt, managed instance or catalogue');
      await assertCleanManagedShutdown(config, { pid: fence.owner.pid, lifetime: fence.ownerLifetime },
        [plan.guardianPid, original.record.previousPid, report.writerPid], undefined, facts.userServices);
      const observed = await readHeldBackendRecovery(installation, { forColdReview: true });
      if (observed.report.currentStateReview !== review || !same(await readManagedRuntime(installation.home), config))
        throw Error('Current-state evidence changed before cold recovery');
      if (observed.userServices) verifyColdUserServicesStopped(observed.userServices);
      const decision: ColdRecoveryDecision = { review, planId: plan.id, acceptedAt: new Date().toISOString(),
        epoch: report.admittedEpoch, previousCertifiedAt: receipt.status === 'ready' ? receipt.at : receipt.previousCertifiedAt ?? null,
        receiptAt: receipt.at, historicalState: 'unverified', source: 'current-local-registration-and-lifecycle' };
      ProjectRegistry.withRecoveryCatalogue(registryFile, { lifecycle: true, lockWriters: true }, catalogue => {
        if (catalogue.registryDigest !== report.registryDigest || catalogue.lifecycleDigest !== report.lifecycleDigest)
          throw Error('Current-state catalogue changed before cold recovery');
        installation.settleColdRecovery(activation, fence.selection, decision, { plan, original: original.record, admitted: admitted.record,
          receipt, authority: owner, report });
      });
      return decision;
    });
  });
}

/** A candidate can publish its own complete certificate before the coordinator's
 * last inventory comparison fails. The preceding writer is then no longer the
 * journal head. Inspect the actual grant and configuration without retiring anyone. */
async function candidateEvidence(file: string, home: string) {
  const facts = await originalActivation(file, home);
  const { record, activation, selection, directory } = facts;
  if (activation.reviewedRecovery || activation.previous === activation.candidate)
    throw Error('Expected a pending replacement without a reviewed recovery hold');
  if (new PidManager(record.daemonConfig.pidFile).isRunning()) throw Error('A backend still owns the daemon marker');
  const journal = new BackendRecoveryJournal(directory, { readOnly: true });
  let saved;
  try { saved = journal.read(); } finally { await journal.close(); }
  if (saved?.status !== 'ready') throw Error('A ready candidate recovery certificate is required');
  const candidate = saved.record;
  const { ticket } = record.state;
  const registry = ProjectRegistry.readRecoveryDigest(path.join(home, 'data/daemon-state.db'));
  const entry = (hash: string) => path.join(home, 'runtime/releases', hash, 'packages/0/dist/daemon/daemon-entry.js');
  if (!HASH.test(activation.previous) || !HASH.test(activation.candidate) || record.previousEntry !== entry(activation.previous) ||
      candidate.previousEntry !== entry(activation.candidate) || ticket.to.epoch !== ticket.from.epoch + 1 ||
      ticket.from.ownerId !== ticket.ownerId || ticket.to.ownerId !== ticket.ownerId ||
      Date.parse(saved.at) < Date.parse(activation.startedAt)) throw Error('Unexpected release, grant or candidate publication order');
  if (candidate.runtimeHash !== activation.candidate || !same(candidate.controller, ticket.to) ||
      candidate.previousPid === record.previousPid || readProcessLifetime(candidate.previousPid).state !== 'dead' ||
      candidate.registryDigest !== registry || record.configuration?.registryDigest !== registry ||
      record.configuration.sha256 !== backendConfigurationDigest(record, registry) ||
      !same(candidate.state.projects.projects, record.state.projects.projects) ||
      backendConfigurationDigest({ ...candidate, state: { ...candidate.state, executionInventory: record.state.executionInventory } }, registry) !== record.configuration.sha256)
    throw Error('Candidate certificate does not prove the failed activation, writer exit, configuration and registry');
  const retired = await retiredBackend(record);
  const observed = await observeOwner(home, directory);
  const { snapshot, native } = observed;
  if (!same(snapshot.status.controller, candidate.controller) || !same(snapshot.status.pending, ticket) ||
      snapshot.status.owner.id !== ticket.ownerId) throw Error('Owner no longer holds the certified candidate grant');
  const identity = projectExecutionIdentity(snapshot);
  if (!identity) throw Error('Current execution identity evidence is unavailable');
  const applications = snapshot.apps.map(({ info }) => ({ name: info.name, pid: info.pid, status: info.status }));
  const proof = { activation, selection, applications, original: facts.sha256, certificate: digest(saved), registry,
    retired, owner: snapshot.status.owner, lifetime: native.lifetime, inventory: snapshot.inventoryDigest,
    managed: managedOwnerDigest(observed.config) };
  const review = { previous: activation.previous, candidate: activation.candidate, owner: proof.owner,
    epoch: candidate.controller.epoch, certifiedAt: saved.at, previousPid: record.previousPid, failedPid: candidate.previousPid,
    originalInventory: record.state.executionInventory, certifiedInventory: candidate.state.executionInventory,
    inventory: proof.inventory, registry, applications,
    sha256: digest(proof) };
  return { facts, identity, review };
}

export async function inspectCandidateRollback(file: string, home: string) {
  return (await candidateEvidence(file, home)).review;
}

type CandidateEvidence = Awaited<ReturnType<typeof candidateEvidence>>;

function rollbackInput({ facts, review }: CandidateEvidence, createdAt: string) {
  const record: BackendBootRecord = { ...facts.record, createdAt,
    state: { ...facts.record.state, executionInventory: review.inventory } };
  record.configuration = { registryDigest: review.registry, sha256: backendConfigurationDigest(record, review.registry) };
  return { ...record, certifiedRollback: { protocol: 1, review,
    originalCheckpoint: facts.activation.checkpoint, originalCheckpointSha256: facts.sha256, historicalExecutionDelta: 'unknown' } };
}

/** Re-check inside the guardian's installation lease. Only the owner can mint
 * the next ticket. A concurrent handoff must never be aborted by this path. */
export async function prepareCertifiedRollback(input: BackendBootRecord, installation: RuntimeInstallation) {
  const activation = installation.activation();
  if (!activation || activation.reviewedRecovery) throw Error('Certified rollback requires its pending activation');
  const evidence = await candidateEvidence(activation.checkpoint, installation.home);
  if (!same(input, rollbackInput(evidence, input.createdAt)))
    throw Error('Certified rollback input changed before guardian admission');
  const { facts, review, identity } = evidence;
  const original = facts.record.state.ticket;
  const client = new ExecutionClient(path.join(facts.directory, 'owner.sock'), createNullLogger());
  const expected = { owner: review.owner, controller: original.to, pending: original, inventoryDigest: review.inventory };
  try {
    assertObserved(await client.connect(), expected, () => identity, 'active');
    const { ticket, snapshot } = await client.prepareReviewedReplacement(original.to, randomUUID());
    try {
      if (!same(ticket.from, original.to) || ticket.ownerId !== review.owner.id)
        throw Error('Rollback ticket belongs to another controller');
      assertObserved(snapshot, { ...expected, pending: ticket }, () => identity, 'prepared');
      const file = path.join(facts.directory, `handoff-${ticket.id}.json`);
      const record = { ...input, state: { ...input.state, ticket } };
      await writePrivateRecord(file, record);
      return { file, record };
    } catch (error) {
      await client.cancelReplacement(ticket);
      throw error;
    }
  } finally { await client.close(); }
}

/** Submit a new, reviewed recovery input through the resident guardian. It
 * takes the installation lease, compares the live inventory again, obtains
 * the next ticket from the owner and verifies the replacement before select.
 * Neither the original checkpoint nor the journal is rewritten by the CLI. */
export async function rollbackCertifiedCandidate(file: string, home: string, sha256: string) {
  if (!HASH.test(sha256)) throw Error('A full certified rollback review is required');
  const installation = await RuntimeInstallation.open(home, { existing: true });
  if (!installation) throw Error('No runtime installation exists');
  let source: string;
  try {
    source = await installation.exclusive(async () => {
      const activation = installation.activation();
      if (!activation || activation.checkpoint !== file || activation.reviewedRecovery)
        throw Error('The failed activation is no longer available for rollback');
      const artifact = await installation.artifact(activation.previous);
      const evidence = await candidateEvidence(file, home);
      if (evidence.review.sha256 !== sha256 || artifact.entry !== evidence.facts.record.previousEntry)
        throw Error('Certified rollback review changed; inspect the current state again');
      const input = path.join(evidence.facts.directory, `rollback-${randomUUID()}.json`);
      await writePrivateRecord(input, rollbackInput(evidence, new Date().toISOString()));
      return input;
    });
  } finally { await installation.close(); }
  const { recoverBackend } = await import('./backend-upgrade.js');
  return recoverBackend(source);
}

async function lineage(file: string, home: string, preparedSource = false) {
  const facts = await originalActivation(file, home);
  const { record, activation, directory } = facts;
  const journal = new BackendRecoveryJournal(directory, { readOnly: true });
  let certified: BackendRecoveryRecord | undefined;
  try {
    const receipt = journal.read();
    if (preparedSource && (receipt?.status !== 'invalid' || !receipt.previousCertifiedAt ||
        receipt.reason !== BACKEND_SHUTDOWN_INVALIDATION || receipt.additionalReasons ||
        !same(receipt.reasons, [BACKEND_SHUTDOWN_INVALIDATION])))
      throw Error('Prepared source has no isolated shutdown invalidation for the original certificate');
    certified = receipt?.status === 'ready' ? receipt.record : receipt?.previous;
  }
  finally { await journal.close(); }
  if (!certified || certified.protocol !== 1 || certified.state?.protocol !== 1 || !HASH.test(certified.registryDigest) ||
      certified.runtimeHash !== activation.previous || !same(certified.controller, record.state.ticket.from) ||
      certified.previousEntry !== record.previousEntry || certified.previousPid !== record.previousPid ||
      certified.state.executionInventory !== record.state.executionInventory ||
      !same(certified.daemonConfig, record.daemonConfig) || !same(certified.environment, record.environment) || certified.cwd !== record.cwd) {
    throw Error('Original checkpoint has no matching certified controller and registry lineage');
  }
  const { ticket: _ticket, ...state } = record.state;
  if (preparedSource && (record.configuration?.registryDigest !== certified.registryDigest ||
      backendConfigurationDigest(record, certified.registryDigest) !== record.configuration.sha256 ||
      backendConfigurationDigest(certified, certified.registryDigest) !== record.configuration.sha256))
    throw Error('Prepared source has no matching certified configuration and registry admission');
  if (!sameRecoveryState(certified.state, state, preparedSource))
    throw Error('Certified project/configuration ownership differs from the prepared checkpoint');
  const registryDigest = ProjectRegistry.readRecoveryDigest(path.join(home, 'data/daemon-state.db'));
  if (registryDigest !== certified.registryDigest) throw Error('Project registry changed since the certified checkpoint');
  return { ...facts, certifiedRecoveryRecordSha256: digest(certified), registryDigest };
}

/** A lost reply before the recovery checkpoint was saved is still observable
 * by the original grant and the controller ID persisted under the lease.
 * These classifications never authorize resubmission. */
async function inspectPendingPreparation(facts: Awaited<ReturnType<typeof originalActivation>>, snapshot: ExecutionSnapshot) {
  const { activation, selection, record, sha256 } = facts;
  const hold = activation.reviewedRecovery;
  if (!hold || hold.checkpoint || !hold.controllerId) return undefined;
  const { readSupervisorTransition, supervisorTransitionIntentDigest } = await import('./supervisor-transition.js');
  const plan = await readSupervisorTransition(hold.planFile);
  const fence = plan.recovery;
  if (!fence?.preparedSource || plan.id !== hold.planId || plan.phase !== 'started' ||
      supervisorTransitionIntentDigest(plan) !== hold.planSha256 || sha256 !== fence.originalCheckpointSha256 ||
      !same(activationIdentity(activation), fence.activation) || !same(selection, fence.selection) ||
      !same(record.state.ticket, fence.pending)) throw Error('Interrupted preparation differs from the reviewed plan');
  const { owner, controller, phase, pending } = snapshot.status;
  const next = { ...fence.controller, controllerId: hold.controllerId, epoch: fence.controller.epoch + 1 };
  if (!same(owner, fence.owner) || !same(controller, fence.controller)) return 'unconfirmed';
  if (phase === 'active' && !pending) return 'source-active';
  if (phase === 'prepared' && same(pending, fence.pending)) return 'original-prepared';
  if (phase === 'prepared' && pending && pending.ownerId === owner.id && pending.id !== fence.pending?.id &&
      same(pending.from, controller) && same(pending.to, next)) return 'replacement-prepared';
  return 'unconfirmed';
}

/** Observe the private owner while the public backend is unavailable. This
 * report is diagnostic only. It issues neither authority nor a review token. */
export async function inspectInterruptedActivation(file: string, home: string) {
  const facts = await originalActivation(file, home);
  const { record, directory, activation, selection, sha256 } = facts;
  const { ticket, executionInventory } = record.state;
  const client = new ExecutionClient(path.join(directory, 'owner.sock'), createNullLogger());
  try {
    const snapshot = await client.connect();
    const { status } = snapshot;
    if (status.owner.id !== ticket.ownerId) throw Error('Execution owner differs from the activation checkpoint');
    const journal = await new ExecutionJournal(path.join(directory, 'controller.json')).read();
    const durable = same(journal?.owner, status.owner) && same(journal?.grant, status.controller);
    const writer = same(status.controller, ticket.from) ? 'previous' : same(status.controller, ticket.to) ? 'candidate' : 'other';
    const source = new BackendRecoveryJournal(directory, { readOnly: true });
    let saved;
    try { saved = source.read(); } finally { await source.close(); }
    const certificate = saved?.status === 'ready' ? saved.record : saved?.previous;
    const registry = ProjectRegistry.readRecoveryDigest(path.join(home, 'data/daemon-state.db'));
    const { ticket: _ticket, ...state } = record.state;
    const preparationOutcome = durable ? await inspectPendingPreparation(facts, snapshot) : undefined;
    const after = await originalActivation(file, home);
    if (after.sha256 !== sha256 || !same(activation, after.activation) || !same(selection, after.selection))
      throw Error('Activation changed during inspection');
    return {
      previous: activation.previous, candidate: activation.candidate, revision: selection.revision,
      previousProcess: readProcessLifetime(record.previousPid).state, markedPid: new PidManager(record.daemonConfig.pidFile).readPid(),
      held: !!activation.reviewedRecovery, ownerPid: status.owner.pid, epoch: status.controller.epoch, phase: status.phase,
      writer, durable, preparationOutcome, originalTicket: same(status.pending, ticket), inFlight: status.inFlight,
      inventoryMatches: snapshot.inventoryDigest === executionInventory, inventory: snapshot.inventoryDigest,
      certificate: saved?.status ?? 'missing', certifiedAt: saved?.status === 'ready' ? saved.at : saved?.previousCertifiedAt,
      matches: {
        controller: same(certificate?.controller, ticket.from), runtime: certificate?.runtimeHash === activation.previous,
        backend: certificate?.previousPid === record.previousPid && certificate.previousEntry === record.previousEntry,
        configuration: same(certificate?.daemonConfig, record.daemonConfig) && same(certificate?.environment, record.environment) && certificate?.cwd === record.cwd,
        registry: certificate?.registryDigest === registry && record.configuration?.registryDigest === registry,
        checkpoint: record.configuration?.sha256 === backendConfigurationDigest(record, registry),
        certifiedInventory: certificate?.state.executionInventory === executionInventory,
        certifiedState: !!certificate && sameRecoveryState(certificate.state, state, status.phase === 'prepared'),
        certifiedConfiguration: !!certificate && record.configuration?.sha256 === backendConfigurationDigest(certificate, registry),
      },
      applications: snapshot.apps.map(({ info }) => ({ name: info.name, generation: info.generation, pid: info.pid, status: info.status })),
      workers: snapshot.workers.map(worker => worker.pid ?? null),
    };
  } finally { await client.close(); }
}

function managedOwnerDigest(config: ManagedRuntime): string {
  const { backend: _backend, ...owner } = config;
  return digest(owner);
}

type ReviewedObservation = Pick<ReviewedBackendRecoveryFence, 'owner' | 'controller' | 'pending' | 'inventoryDigest' | 'preparedGenerationsSha256'>;

// The legacy owner inventory includes worker identities but omits application
// generations and watch registrations. Review those independently as well.
function generationDigest(snapshot: ExecutionSnapshot) {
  const apps = snapshot.apps.map(({ info }) => {
    if (!text(info.generation) || info.status !== 'online') throw Error('Prepared recovery requires online applications with known generations');
    return [info.name, info.generation];
  });
  return digest({ apps, devMode: snapshot.devMode, watchEnabled: snapshot.watchEnabled, watches: snapshot.watchedApps });
}

function assertObserved(snapshot: ExecutionSnapshot, expected: ReviewedObservation, identity: () => ExecutionIdentityEvidence | null,
  phase: 'active' | 'prepared' = 'active'): void {
  const { status } = snapshot;
  if (!same(status.owner, expected.owner)) throw Error('Reviewed execution owner changed');
  if (!same(status.controller, expected.controller)) throw Error('Reviewed controller grant changed');
  if (!same(status.pending, expected.pending)) throw Error('Reviewed handoff ticket changed');
  if (status.phase !== phase) throw Error(`Expected an execution owner in phase ${phase}, observed ${status.phase}`);
  if (expected.preparedGenerationsSha256 && generationDigest(snapshot) !== expected.preparedGenerationsSha256)
    throw Error('Reviewed application generation or watch registration changed');
  if (snapshot.inventoryDigest !== expected.inventoryDigest) {
    const drift = compareExecutionIdentityEvidence(identity(), projectExecutionIdentity(snapshot));
    throw Error('Reviewed execution inventory changed. ' + describeExecutionIdentityDrift(drift));
  }
  if (!Number.isSafeInteger(status.inFlight) || status.inFlight < 0) throw Error('Execution owner reported an invalid in-flight operation count');
  if (status.inFlight > 0) throw new RecoveryBusyError(`Execution owner has ${status.inFlight} operations in flight`);
}

interface UnloadedGuardian { pid: number; file: string; body: string }

/** Only the gap between the two user jobs can lack a guardian. A failed
 * lookup, an idle loaded job, or a reused PID cannot prove this gap. */
export function assertGuardianUnloaded(config: ManagedRuntime, unloaded: UnloadedGuardian): void {
  if (process.platform !== 'darwin' || config.scope !== 'user' ||
      readProcessLifetime(unloaded.pid).state !== 'dead' ||
      nativeLoaded({ scope: config.scope, name: config.backend.label, file: unloaded.file, body: unloaded.body }) !== false)
    throw Error('The original guardian process and launchd job must both be absent');
}

async function observeOwner(home: string, directory: string, phase: 'active' | 'prepared' | 'original' = 'active',
  reviewed?: { observation: ReviewedObservation; identity: ExecutionIdentityEvidence; unloaded?: UnloadedGuardian }) {
  const config = await readManagedRuntime(home);
  if (!config || config.directory !== directory) throw Error('Reviewed recovery requires the existing managed instance');
  const client = new ExecutionClient(path.join(directory, 'owner.sock'), createNullLogger());
  try {
    const snapshot = await client.connect();
    const expected = reviewed?.observation ?? { ...snapshot.status, inventoryDigest: snapshot.inventoryDigest };
    const identity = () => reviewed?.identity ?? projectExecutionIdentity(snapshot);
    const expectedPhase = phase === 'original' ? snapshot.status.phase === 'prepared' ? 'prepared' : 'active' : phase;
    assertObserved(snapshot, expected, identity, expectedPhase);
    const journal = await new ExecutionJournal(path.join(directory, 'controller.json')).read();
    if (!journal || !same(journal.owner, snapshot.status.owner) || !same(journal.grant, snapshot.status.controller))
      throw Error('Execution journal disagrees with the current owner grant');
    const ownerPid = new PidManager(path.join(directory, 'owner.pid')).getPid();
    if (ownerPid !== snapshot.status.owner.pid) throw Error('Owner marker differs from the current owner');
    const observedGuardian = reviewed?.unloaded ? undefined : await managedJobPid(config, 'backend');
    if (reviewed?.unloaded) {
      if (phase !== 'prepared' || ownerPid === reviewed.unloaded.pid || await managedJobPid(config, 'owner') !== ownerPid)
        throw Error('Resident owner changed while the guardian was unloaded');
      assertGuardianUnloaded(config, reviewed.unloaded);
    } else {
      await verifyManagedIsolation(config, ownerPid, observedGuardian!);
    }
    const native = await attestManagedOwnerRuntime(home, snapshot.status.owner);
    assertObserved(await client.recoverySnapshot(), expected, identity, expectedPhase);
    if (reviewed?.unloaded) assertGuardianUnloaded(config, reviewed.unloaded);
    return { snapshot, config, native, observedGuardian };
  } finally { await client.close(); }
}

async function retiredBackend(record: BackendBootRecord, expected?: string | null, afterGuardianStop = false): Promise<string | null> {
  const observed = readProcessLifetime(record.previousPid);
  if (observed.state === 'dead') return null;
  if (observed.state !== 'alive' || afterGuardianStop || expected === null || expected !== undefined && observed.identity !== expected)
    throw Error('Original backend lifetime changed or its absence is unconfirmed');
  const control = await privateControlClient<BackendControlService>(path.join(executionDirectory(record.daemonConfig), `c-${record.state.ticket.from.controllerId}.sock`), 'OmnitronBackendControl');
  try {
    const status = await control.service.status();
    if (!status.retired || status.pid !== record.previousPid || status.ticketId !== record.state.ticket.id || status.entry !== record.previousEntry)
      throw Error('Original backend has not retired on the original checkpoint');
  } finally { await control.close(); }
  const after = readProcessLifetime(record.previousPid);
  if (after.state !== 'alive' || after.identity !== observed.identity) throw Error('Retired backend changed during observation');
  return observed.identity;
}

/** A missing marker alone cannot establish that the previous process exited.
 * A stale, malformed or inaccessible marker also bars this path. */
async function assertSourceExited(record: BackendBootRecord) {
  if (readProcessLifetime(record.previousPid).state !== 'dead')
    throw Error('Prepared source backend exit is unconfirmed');
  try { await fs.lstat(record.daemonConfig.pidFile); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  throw Error('Prepared source backend still has a daemon marker');
}

/** Read-only preparation for the existing guardian-transition plan. */
export async function prepareReviewedBackendRecovery(file: string, instanceHome: string): Promise<ReviewedBackendRecoveryFence> {
  const initial = await originalActivation(file, instanceHome);
  if (initial.activation.reviewedRecovery) throw Error('A reviewed recovery already holds this activation');
  if (new PidManager(initial.record.daemonConfig.pidFile).isRunning()) throw Error('A backend still owns the daemon marker');
  const observed = await observeOwner(instanceHome, initial.directory, 'original');
  const preparedSource = observed.snapshot.status.phase === 'prepared';
  const facts = await lineage(file, instanceHome, preparedSource);
  if (facts.sha256 !== initial.sha256 || !same(initial.activation, facts.activation) || !same(initial.selection, facts.selection))
    throw Error('Activation changed during recovery preparation');
  const ticket = facts.record.state.ticket;
  if (observed.snapshot.status.owner.id !== ticket.ownerId || !same(observed.snapshot.status.pending, ticket) ||
      !same(observed.snapshot.status.controller, preparedSource ? ticket.from : ticket.to))
    throw Error('Only the original activation candidate grant or its exact uncommitted ticket can be reconciled by this checkpoint');
  if (preparedSource) await assertSourceExited(facts.record);
  const identity = projectExecutionIdentity(observed.snapshot);
  if (!identity) throw Error('Current execution identity evidence is unavailable');
  const fence: ReviewedBackendRecoveryFence = { protocol: 1, instanceHome,
    activation: activationIdentity(facts.activation), selection: facts.selection, originalCheckpointSha256: facts.sha256,
    certifiedRecoveryRecordSha256: facts.certifiedRecoveryRecordSha256, registryDigest: facts.registryDigest,
    owner: observed.snapshot.status.owner, controller: observed.snapshot.status.controller, pending: observed.snapshot.status.pending,
    inventoryDigest: observed.snapshot.inventoryDigest, identity, ownerLifetime: observed.native.lifetime,
    ownerArtifact: observed.config.owner.artifact, managedOwnerSha256: managedOwnerDigest(observed.config),
    ...(preparedSource && { preparedSource: true, preparedGenerationsSha256: generationDigest(observed.snapshot) }),
    retiredBackendLifetime: await retiredBackend(facts.record), historicalExecutionDelta: 'unknown' };
  assertReviewedBackendRecoveryFence(fence);
  await checkReviewedBackendRecovery(fence);
  return fence;
}

async function checkStatic(fence: ReviewedBackendRecoveryFence, certificate = true) {
  const facts = await originalActivation(fence.activation.checkpoint, fence.instanceHome);
  if (!same(activationIdentity(facts.activation), fence.activation) || !same(facts.selection, fence.selection) ||
      facts.sha256 !== fence.originalCheckpointSha256 || ProjectRegistry.readRecoveryDigest(path.join(fence.instanceHome, 'data/daemon-state.db')) !== fence.registryDigest ||
      facts.record.state.ticket.ownerId !== fence.owner.id || !same(facts.record.state.ticket, fence.pending) ||
      !same(fence.preparedSource ? facts.record.state.ticket.from : facts.record.state.ticket.to, fence.controller))
    throw Error('Reviewed checkpoint, activation, selection, original grant or registry changed');
  if (certificate && fence.preparedSource) await assertSourceExited(facts.record);
  if (certificate && (await lineage(fence.activation.checkpoint, fence.instanceHome, fence.preparedSource)).certifiedRecoveryRecordSha256 !== fence.certifiedRecoveryRecordSha256)
    throw Error('Reviewed recovery certificate changed before admission');
  return facts;
}

async function assertRestoredCertificate(directory: string, fence: ReviewedBackendRecoveryFence,
  admitted: BackendBootRecord, pid: number, entry: string, until: number): Promise<void> {
  let reason = 'No recovery certificate has been published';
  while (true) {
    const journal = new BackendRecoveryJournal(directory, { readOnly: true });
    let state;
    try { state = journal.read(); } finally { await journal.close(); }
    const candidate = state?.status === 'ready' ? state.record : state?.previous;
    if (candidate) {
      const expected = matchesAdmittedWriter(candidate, fence, admitted, pid, entry) &&
        (!fence.preparedSource || same(candidate.environment, admitted.environment));
      // Startup may retain the old certificate while its new writer is pending.
      // A different writer or contradictory new certificate is never a wait condition.
      if (!expected && !(state?.status === 'invalid' && digest(candidate) === fence.certifiedRecoveryRecordSha256))
        throw Error('Restored recovery certificate belongs to a different writer, registry, runtime, execution inventory or configuration');
      if (state?.status === 'ready' && expected) return;
    }
    if (state?.status === 'invalid') reason = state.reason.slice(0, 1024);
    if (!PidManager.isProcessAlive(pid)) throw Error('Restored backend exited before certifying recovery');
    if (Date.now() >= until) throw Error(`Restored backend recovery certificate remained unavailable for 15 seconds: ${reason}`);
    await delay(Math.min(250, until - Date.now()));
  }
}

async function checkOwner(fence: ReviewedBackendRecoveryFence, directory: string,
  expected: ReviewedObservation = fence,
  phase: 'active' | 'prepared' = 'active', unloaded?: UnloadedGuardian): Promise<void> {
  const observed = await observeOwner(fence.instanceHome, directory, phase, { observation: expected, identity: fence.identity, ...(unloaded && { unloaded }) });
  if (observed.native.lifetime !== fence.ownerLifetime || observed.config.owner.artifact !== fence.ownerArtifact ||
      managedOwnerDigest(observed.config) !== fence.managedOwnerSha256) throw Error('Reviewed native owner or instance configuration changed');
}

export async function checkReviewedBackendRecovery(fence: ReviewedBackendRecoveryFence, options: { afterGuardianStop?: boolean; unloaded?: UnloadedGuardian } = {}): Promise<void> {
  assertReviewedBackendRecoveryFence(fence);
  if (options.unloaded && (!fence.preparedSource || !options.afterGuardianStop))
    throw Error('Only a prepared source may be checked between guardian jobs');
  const facts = await checkStatic(fence);
  if (new PidManager(facts.record.daemonConfig.pidFile).isRunning()) throw Error('A backend still owns the daemon marker');
  await retiredBackend(facts.record, fence.retiredBackendLifetime, options.afterGuardianStop);
  await checkOwner(fence, facts.directory, fence, fence.preparedSource ? 'prepared' : 'active', options.unloaded);
  await checkStatic(fence);
}

/** Check the original writer's adoption logic on its frozen infrastructure
 * before any holder may withdraw the pending ticket. Never validate the
 * failed candidate in place of the backend being restored. */
export async function checkPreparedSourceAdoption(fence: ReviewedBackendRecoveryFence, artifact: BackendArtifact, unloaded?: UnloadedGuardian): Promise<void> {
  assertReviewedBackendRecoveryFence(fence);
  const { record } = await checkStatic(fence);
  if (!fence.preparedSource || artifact.runtimeHash !== fence.activation.previous || artifact.entry !== record.previousEntry)
    throw Error('Expected the original prepared source backend for infrastructure verification');
  const options = unloaded ? { afterGuardianStop: true, unloaded } : undefined;
  if (unloaded) await checkReviewedBackendRecovery(fence, options);
  await checkBackendAdoption(artifact, record);
  await checkReviewedBackendRecovery(fence, options);
}

/** Only the new guardian executes this operation, under both its command guard
 * and the existing installation lease. An older recover endpoint cannot admit it. */
export async function recoverReviewedBackend(config: ManagedRuntime, input: { plan: string; sha256: string }): Promise<BackendReplacementResult> {
  const { readSupervisorTransition, supervisorTransitionIntentDigest } = await import('./supervisor-transition.js');
  const plan = await readSupervisorTransition(input.plan);
  if (!HASH.test(input.sha256) || supervisorTransitionIntentDigest(plan) !== input.sha256 || !plan.recovery || plan.phase !== 'started' ||
      !same(plan.after, config) || await managedJobPid(config, 'backend') !== process.pid)
    throw Error('Reviewed recovery requires the exact started native transition and its current guardian');
  const fence = plan.recovery;
  assertReviewedBackendRecoveryFence(fence);
  const installation = await RuntimeInstallation.open(config.instanceHome, { existing: true });
  if (!installation) throw Error('No runtime installation exists');
  try { return await installation.exclusive(async () => {
    let hold = installation.activation()?.reviewedRecovery;
    if (!hold || hold.phase !== 'held' || hold.planId !== plan.id || hold.planFile !== input.plan || hold.planSha256 !== input.sha256)
      throw Error('Reviewed recovery is not held by this exact plan, or an earlier attempt is unresolved');
    await checkReviewedBackendRecovery(fence, { afterGuardianStop: true });
    const artifact = await installation.artifact(fence.activation.previous);
    if (fence.preparedSource) await checkPreparedSourceAdoption(fence, artifact);
    else await checkReviewedBackendRecovery(fence, { afterGuardianStop: true });
    const currentPlan = await readSupervisorTransition(input.plan);
    if (currentPlan.phase !== 'started' || supervisorTransitionIntentDigest(currentPlan) !== input.sha256)
      throw Error('Reviewed transition changed before recovery admission');
    const candidateId = randomUUID();
    hold = installation.advanceReviewedRecovery(hold, { phase: 'applying', ...(fence.preparedSource && { controllerId: candidateId }) });
    const owner = new ExecutionClient(path.join(config.directory, 'owner.sock'), createNullLogger());
    let candidate: ChildProcess | null = null, ticket: HandoffTicket | undefined;
    let spawned = false;
    try {
      assertObserved(await owner.connect(), fence, () => fence.identity, fence.preparedSource ? 'prepared' : 'active');
      if (fence.preparedSource) {
        // This owner never granted the candidate control. The original writer
        // is dead. Abort only its reviewed, still-pending ticket under the
        // one-shot hold. A lost reply must never result in a second attempt.
        const source = (await checkStatic(fence)).record.state.ticket;
        await owner.cancelReplacement(source);
        assertObserved(await owner.recoverySnapshot(), { ...fence, pending: null }, () => fence.identity);
        await checkStatic(fence);
      }
      const prepared = await owner.prepareReviewedReplacement(fence.controller, candidateId);
      const issued = prepared.ticket;
      if (!text(issued.id) || !same(issued.from, fence.controller) || issued.ownerId !== fence.owner.id ||
          issued.id === fence.pending?.id || candidateId === fence.pending?.to.controllerId ||
          !same(issued.to, { ownerId: fence.owner.id, controllerId: candidateId, epoch: fence.controller.epoch + 1 }))
        throw Error('Reviewed recovery ticket came from a different controller or owner, or reused an earlier ticket');
      // Only an authenticated reply for this exact request may be cancelled on failure.
      ticket = issued;
      assertObserved(prepared.snapshot, { ...fence, pending: ticket }, () => fence.identity, 'prepared');
      const original = (await checkStatic(fence)).record;
      const file = path.join(config.directory, `handoff-${ticket.id}.json`);
      const boot = restoredBoot(original, fence, ticket, new Date().toISOString());
      await writePrivateRecord(file, { ...boot, reviewedRecovery: reviewedCheckpointOrigin(fence, plan.id, input.sha256) });
      hold = installation.advanceReviewedRecovery(hold, { phase: 'applying', checkpoint: file });
      const result = await spawnReplacement(artifact, file, boot, child => { candidate = child; spawned = true; }, async () => {
        await checkStatic(fence);
        await checkOwner(fence, config.directory, { ...fence, controller: ticket!.from, pending: ticket! }, 'prepared');
        const fresh = await readSupervisorTransition(input.plan);
        if (fresh.phase !== 'started' || supervisorTransitionIntentDigest(fresh) !== input.sha256)
          throw Error('Reviewed transition changed before spawning the backend');
      });
      const confirm = async () => {
        // The newly admitted controller legitimately replaces the recovery
        // certificate. Its new receipt must be proven, not compared to the old writer's bytes.
        const certificateDeadline = Date.now() + 15_000;
        let ownerDeadline: number | undefined;
        for (;;) {
          await assertRestoredCertificate(config.directory, fence, boot, result.pid, artifact.entry, ownerDeadline ?? certificateDeadline);
          await checkStatic(fence, false);
          try {
            await checkOwner(fence, config.directory, { ...fence, controller: ticket!.to, pending: ticket! });
            break;
          } catch (error) {
            // A live backend can be processing ordinary owner operations already.
            // Re-read its certificate and every fence before accepting a quiet sample.
            if (!(error instanceof RecoveryBusyError)) throw error;
            // Certificate publication and the first full integrity check can consume
            // the entire certificate window before the owner is sampled for the first time.
            ownerDeadline ??= Date.now() + 15_000;
            const remaining = ownerDeadline - Date.now();
            if (remaining <= 0) throw error;
            await delay(Math.min(250, remaining));
          }
        }
        const fresh = await readSupervisorTransition(input.plan);
        if (fresh.phase !== 'started' || supervisorTransitionIntentDigest(fresh) !== input.sha256)
          throw Error('Reviewed transition changed while restoring the backend');
      };
      await confirm();
      await completeRetiredBackend(original);
      await installation.select(artifact.runtimeHash, fence.selection.revision, false,
        { hold, selection: fence.selection, activation: fence.activation, beforeCommit: confirm });
      return result;
    } catch (error) {
      const failures: unknown[] = [error];
      try { await stopFailedCandidate(candidate); } catch (cleanup) { failures.push(cleanup); }
      if (ticket && !spawned) {
        try { await owner.cancelReplacement(ticket); } catch (cancel) { failures.push(cancel); }
      }
      try { installation.advanceReviewedRecovery(hold, { phase: 'unconfirmed' }); } catch (persistence) { failures.push(persistence); }
      const reasons = failures.map(failure => describeError(failure));
      throw new DomainError({ domainCode: 'REVIEWED_RECOVERY_FAILED',
        message: 'Reviewed backend recovery failed; its held activation requires explicit reconciliation. ' + reasons.join('; '),
        details: { planId: plan.id, originalCheckpoint: fence.activation.checkpoint, checkpoint: hold.checkpoint ?? null,
          outcome: 'unconfirmed', failures: reasons }, cause: new AggregateError(failures, 'Reviewed recovery and settlement failures') });
    } finally { await owner.close(); }
  }); } finally { await installation.close(); }
}
