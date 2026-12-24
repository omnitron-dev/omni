import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readOwnedServiceBytes } from '../commands/service-record.js';
import { isDeepStrictEqual as same } from 'node:util';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { confirmUnclaimedOwner } from '../commands/service-resident-pair.js';
import type { ForwardOperation, IdleEvidence } from '../commands/systemd-pair-worker.js';
import { withInstancePolicy } from '../config/saved.js';
import { readRestartConfiguration } from '../project/runtime-restart.js';
import type { ForwardBoot, RuntimeUpdatePlan, RuntimeUpdateReceipt } from '../shared/dto/runtime-update.js';
import type { BackendSupervisorService } from './backend-supervisor.js';
import { ExecutionJournal, type ExecutionJournalRecord, readPrivateRecord, writePrivateRecord } from './execution-journal.js';
import { managedSupervisorSocket, readManagedRuntime } from './managed-runtime.js';
import { privateControlClient } from './private-control-client.js';
import { RuntimeInstallation } from './runtime-installation.js';
import { readPreparedRuntimeUpdate, readRuntimeUpdateReceipt, runtimeUpdatePlanDigest } from './runtime-update.js';
import { assertSystemPairRestart } from './system-pair-admission.js';
import { withPairClaims } from './system-pair-claims.js';
import { verifyForwardInfrastructure } from './system-pair-handoff.js';
import { checkPairProjects } from './system-pair-projects.js';
import { verifyForwardReleases } from './system-pair-releases.js';
import { observeForwardBoot, type SystemPairUpdateOptions } from './system-pair-update.js';
import { assertNoSystemPairConsole, assertSystemPairAccount } from './system-pair-update-observation.js';

interface ForwardAuthority {
  idle(): Promise<IdleEvidence>;
  authorize(plan: RuntimeUpdatePlan): Promise<void>;
}

const hash = (value: string) => /^[a-f0-9]{64}$/.test(value);
export const forwardHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Construct the only allowed successor. Origin, releases, exclusions and restart
 * authority remain the original signed inputs. Only the new boot is consumable. */
export function forwardPlan(source: RuntimeUpdateReceipt, proof: ForwardBoot): RuntimeUpdatePlan {
  const { plan } = source;
  if (source.phase !== 'recovery-required' || source.digest !== runtimeUpdatePlanDigest(plan) ||
      !plan.systemPair || plan.systemPair.forwardBoot || !plan.configuration || !plan.before.processInventory ||
      source.acceptance || source.rollbackOwner || source.restoreAttempted || plan.before.backend !== plan.target.artifact ||
      proof.predecessor !== source.digest || proof.receiptSha256 !== forwardHash(source) ||
      ![proof.operatorSha256, proof.lifecycleSha256, proof.registrySha256, proof.fenceSha256].every(hash) ||
      ![proof.priorOwner.ownerId, proof.ownerId].every(id => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) ||
      new Set([proof.ownerId, proof.priorOwner.ownerId, plan.before.ownerId]).size !== 3 ||
      !Number.isSafeInteger(proof.unclaimedEpoch) || proof.unclaimedEpoch !== plan.before.processInventory.epoch + 3 ||
      proof.ownerPid === proof.priorOwner.ownerPid || proof.ownerPid === proof.guardianPid)
    throw Error('Cannot establish a single new generation after the original forward boot');
  return { ...plan, systemPair: { ...plan.systemPair, forwardBoot: proof } };
}

export function checkForwardReceipt(record: RuntimeUpdateReceipt, plan: RuntimeUpdatePlan) {
  const { phase, phaseEnteredAt: times, acceptance } = record;
  const expected = { protocol: 1, digest: runtimeUpdatePlanDigest(plan), plan, phase, updatedAt: times?.[phase],
    phaseEnteredAt: { starting: times?.starting, ...(phase === 'accepted' && { accepted: times?.accepted }) },
    ...(phase === 'accepted' && { acceptance }) };
  if (!plan.systemPair?.forwardBoot || !times?.starting || !['starting', 'accepted'].includes(phase) ||
      !same(record, expected) || (phase === 'accepted' && (!acceptance || !times.accepted || times.accepted < times.starting ||
        acceptance.ownerId !== plan.systemPair.forwardBoot.ownerId)) ||
      Object.values(times).some(value => !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value))
    throw Error('Forward receipt does not match its reviewed state');
}

async function guardian(plan: RuntimeUpdatePlan, expected: { ownerPid: number; guardianPid: number }, backend: number | null) {
  const config = await readManagedRuntime(plan.instance);
  if (!config || config.scope !== 'system' || config.backend.artifact !== plan.target.artifact ||
      config.owner.artifact !== plan.target.artifact) throw Error('The target system pair is not selected');
  const client = await privateControlClient<BackendSupervisorService>(managedSupervisorSocket(config), 'OmnitronSupervisor', 5000);
  try {
    const status = await client.service.status();
    if (status.pid !== expected.guardianPid || status.ownerPid !== expected.ownerPid ||
        status.state !== (backend === null ? 'blocked' : 'ready') || status.backendPid !== backend ||
        status.operationPending !== false || status.persistenceError || status.build?.dirty !== false ||
        status.build.commit !== plan.target.commit) throw Error('The reviewed guardian is not in the required state');
  } finally { await client.close(); }
}

interface Evidence {
  source: RuntimeUpdateReceipt;
  prepared: unknown;
  grant: ExecutionJournalRecord;
}

function verify(target: string, value: unknown) {
  const bytes = readOwnedServiceBytes(target, process.getuid!(), 4 * 1024 * 1024, true);
  const actual: unknown = JSON.parse(bytes.toString('utf8'));
  if (!same(actual, value) || forwardHash(actual) !== forwardHash(value)) throw Error('Forward receipt changed during admission');
  return bytes;
}

function verifyDecision(directory: string, prior: RuntimeUpdateReceipt, evidence: Evidence) {
  verify(path.join(directory, evidence.source.digest + '.json'), evidence.source);
  verify(path.join(directory, 'prepared.json'), evidence.prepared);
  verify(path.join(prior.plan.instance, 'execution/controller.json'), evidence.grant);
  verify(path.join(directory, 'current.json'), prior);
}

/** The kernel update lock serializes all successor attempts. While the instance,
 * selection and catalogue are fenced, replace the exact private receipt atomically.
 * In particular there is no interval where a normal, unrestricted boot is allowed. */
async function publish(directory: string, prior: RuntimeUpdateReceipt, next: RuntimeUpdateReceipt,
  evidence: Evidence,
  guard: (publishNow: () => void) => void) {
  const file = path.join(directory, 'current.json');
  const staged = path.join(directory, '.forward-' + randomUUID());
  const bytes = JSON.stringify(next);
  await writePrivateRecord(staged, next);
  try {
    guard(() => {
      verifyDecision(directory, prior, evidence);
      if (verify(staged, next).toString('utf8') !== bytes) throw Error('The proposed receipt changed');
      fs.renameSync(staged, file);
      const fd = fs.openSync(directory, 'r');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    });
  } finally { fs.rmSync(staged, { force: true }); }
}

async function withSelection<T>(plan: RuntimeUpdatePlan, action: () => Promise<T>) {
  return withInstancePolicy(plan.instance, async () => {
    const installation = await RuntimeInstallation.open(plan.instance, { existing: true });
    if (!installation) throw Error('Missing system installation');
    try {
      return await installation.exclusive(async () => {
        const selected = installation.selection();
        if (installation.activation() || selected?.current !== plan.target.artifact || selected.revision !== plan.before.revision)
          throw Error('The reviewed system selection changed');
        return action();
      });
    } finally { await installation.close(); }
  });
}

export async function runForwardBoot(operation: ForwardOperation, predecessor: string, review: string | undefined,
  options: SystemPairUpdateOptions, authority: ForwardAuthority): Promise<RuntimeUpdatePlan> {
  const home = options.instance;
  await assertSystemPairAccount(home);
  const directory = path.join(home, 'runtime/local-updates');
  const archive = path.join(directory, predecessor + '.json');
  if (!hash(predecessor) || !options.previousBackend || options.operation !== 'reconcile' ||
      (operation === 'review-forward' ? review !== undefined : !review || review === predecessor || !hash(review)))
    throw Error('Missing independent forward recovery admission');
  const previous = options.previousBackend;
  return withKernelFileLock(path.join(directory, 'update.lock'), async () => {
    const prepared = await readPreparedRuntimeUpdate(directory);
    const current = await readRuntimeUpdateReceipt(directory);
    const verifying = operation === 'verify-forward';
    const source = verifying ? await readRuntimeUpdateReceipt(directory, predecessor) : current;
    if (!prepared || !current || !source?.plan.configuration || source.digest !== predecessor ||
        prepared.digest !== predecessor || !same(prepared.plan, source.plan) || source.plan.instance !== home ||
        source.plan.target.artifact !== options.target || source.plan.systemPair?.hostReview !== options.hostReview ||
        source.plan.systemPair.nativeReview !== options.nativeReview || source.plan.systemPair.residentReview !== options.residentReview ||
        source.phase !== 'recovery-required' || (verifying && current.digest !== review))
      throw Error('Retained forward recovery requires the original prepared and refused pair');
    const { plan } = source;
    await assertNoSystemPairConsole(home);
    await assertSystemPairRestart(plan);
    await checkPairProjects(plan);
    const launch = await readRestartConfiguration(home, source.plan.configuration.sha256);
    const journal = new ExecutionJournal(path.join(home, 'execution/controller.json'));
    let issued = current;
    let candidate: RuntimeUpdatePlan;
    if (verifying) {
      const proof = current.plan.systemPair?.forwardBoot;
      if (!proof) throw Error('Missing previously issued forward boot');
      candidate = forwardPlan(source, proof);
      checkForwardReceipt(current, candidate);
      await authority.authorize(candidate);
    } else {
      const idle = await authority.idle();
      const examined = await confirmUnclaimedOwner(idle.ownerPid, plan.target.commit);
      if (examined.ownerLifetime !== idle.ownerLifetime) throw Error('A different owner holds the release tree');
      await verifyForwardReleases(plan, { ...examined, ownerPid: idle.ownerPid });
      await verifyForwardInfrastructure(plan, previous);
      candidate = await withSelection(plan, async () => {
        const owner = await confirmUnclaimedOwner(idle.ownerPid, plan.target.commit);
        const grant = await journal.read();
        if (!same(owner, examined) || grant?.owner.id !== owner.ownerId ||
            grant.owner.pid !== idle.ownerPid || grant.grant.controllerId !== 'unclaimed')
          throw Error('The new execution owner has already served a controller');
        await guardian(plan, idle, null);
        const prior = { ownerPid: idle.replaced.pid, ownerLifetime: idle.replaced.lifetime };
        const successor = withPairClaims(plan, prior, predecessor, launch.registryDigest, (lifecycleSha256, ownerId) =>
          forwardPlan(source, { ...owner, ownerPid: idle.ownerPid, guardianPid: idle.guardianPid,
            guardianLifetime: idle.guardianLifetime, fenceSha256: idle.fenceSha256, operatorSha256: idle.operatorSha256,
            priorOwner: { ...prior, ownerId }, unclaimedEpoch: grant.grant.epoch, registrySha256: launch.registryDigest,
            lifecycleSha256, predecessor, receiptSha256: forwardHash(source) }));
        if (review && runtimeUpdatePlanDigest(successor) !== review) throw Error('The forward boot review changed');
        const archived = await readPrivateRecord<RuntimeUpdateReceipt>(archive);
        if (archived && (!same(archived, source) || forwardHash(archived) !== forwardHash(source)))
          throw Error('Different predecessor is already archived');
        if (operation === 'resume-forward' && !archived) await writePrivateRecord(archive, source);
        if (!same(grant, await journal.read()) || !same(prepared, await readPreparedRuntimeUpdate(directory)))
          throw Error('Execution grant or original review moved');
        if (source.updatedAt > new Date().toISOString()) throw Error('The refused operation is in the future');
        await authority.authorize(successor);
        if (operation === 'resume-forward') {
          const now = new Date().toISOString();
          issued = { protocol: 1, plan: successor, digest: runtimeUpdatePlanDigest(successor),
            phase: 'starting', updatedAt: now, phaseEnteredAt: { starting: now } };
          const proof = successor.systemPair!.forwardBoot!;
          await publish(directory, source, issued, { source, prepared, grant }, commit => withPairClaims(plan, proof.priorOwner, predecessor,
            launch.registryDigest, lifecycle => {
              if (lifecycle !== proof.lifecycleSha256) throw Error('Lifecycle changed after the forward review');
              commit();
            }));
        }
        return successor;
      });
      if (operation === 'review-forward') return candidate;
    }
    // Never redispatch on timeout. verify-forward may subsequently finish only this observation.
    const proof = candidate.systemPair!.forwardBoot!;
    const digest = runtimeUpdatePlanDigest(candidate);
    if (!issued.phaseEnteredAt?.starting || issued.phaseEnteredAt.starting < source.updatedAt)
      throw Error('Forward boot predates its predecessor');
    const accepted = await observeForwardBoot({ ...options, digest, native: { ...options.native, async attest(serving) {
      if (serving.ownerId !== proof.ownerId || serving.processInventory?.epoch !== proof.unclaimedEpoch + 1)
        throw Error('Unexpected execution authority after forward boot');
      await options.native.attest(serving);
      await guardian(candidate, proof, serving.backendPid);
    } } }, candidate);
    const active = await readRuntimeUpdateReceipt(directory);
    if (!active || !same(issued, active) || forwardHash(active) !== forwardHash(issued) ||
        accepted.ownerId !== proof.ownerId || !same(source, await readPrivateRecord(archive)))
      throw Error('Forward boot acceptance evidence disappeared');
    checkForwardReceipt(active, candidate);
    const grant = await journal.read();
    if (!grant || grant.owner.id !== proof.ownerId || grant.owner.pid !== proof.ownerPid ||
        grant.grant.epoch !== proof.unclaimedEpoch + 1 || grant.grant.controllerId === 'unclaimed')
      throw Error('Forward boot requires the first controller of the new owner');
    return withSelection(candidate, async () => {
      const check = (use: () => void) => withPairClaims(candidate, proof, digest, launch.registryDigest, use);
      if (active.phase === 'accepted') {
        if (!same(accepted, active.acceptance)) throw Error('Serving forward acceptance changed');
        check(() => verifyDecision(directory, active, { source, prepared, grant }));
      } else {
        const now = new Date().toISOString();
        if (!active.phaseEnteredAt?.starting || now < active.phaseEnteredAt.starting)
          throw Error('Acceptance predates the forward boot');
        await publish(directory, active, { ...active, phase: 'accepted', updatedAt: now, acceptance: accepted,
          phaseEnteredAt: { ...active.phaseEnteredAt, accepted: now } }, { source, prepared, grant }, check);
      }
      return candidate;
    });
  }, 120);
}
