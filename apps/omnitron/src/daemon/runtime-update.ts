import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { withInstancePolicy } from '../config/saved.js';
import { readPrivateRecord, writePrivateRecord } from './execution-journal.js';
import { reviewedRuntimeConsole, RUNTIME_UPDATE_TERMINAL_PHASES } from '../shared/dto/runtime-update.js';
import { RuntimeObservationUnconfirmed } from './runtime-observation.js';
import { ConsoleReservation, type ConsoleReservationHost, type ConsoleReservationResult } from './console-reservation.js';
export type { ConsoleReservationResult } from './console-reservation.js';
import type {
  PreparedRuntimeUpdate, RuntimeUpdateAcceptance, RuntimeUpdateApplication, RuntimeUpdatePhase,
  RuntimeUpdatePlan, RuntimeUpdateReceipt, RuntimeUpdateReference, RuntimeUpdateRetiringIdentity,
} from '../shared/dto/runtime-update.js';

const hash = /^[a-f0-9]{64}$/;
const finished = new Set<RuntimeUpdatePhase>(RUNTIME_UPDATE_TERMINAL_PHASES);
const phases = new Set<RuntimeUpdatePhase>(['draining', 'aborted', 'stopping', 'starting', 'verifying', 'accepted', 'failed',
  'stopping-candidate', 'restoring', 'rolled-back', 'recovery-required']);

const healthRank = { unknown: 0, unhealthy: 1, degraded: 2, healthy: 3, absent: 0 };

/** Health describes a generation. The reviewed grade is the floor for accepting its replacement. */
export function runtimeUpdateHealthRegression(previous: Pick<RuntimeUpdateApplication, 'handleKey' | 'health'>,
  current: Pick<RuntimeUpdateApplication, 'handleKey' | 'health'>): string | undefined {
  if (current.handleKey !== previous.handleKey || !Object.hasOwn(healthRank, previous.health) || !Object.hasOwn(healthRank, current.health))
    throw Error('Invalid application health observation for ' + previous.handleKey);
  if (healthRank[current.health] < healthRank[previous.health])
    return 'Application health regressed for ' + previous.handleKey + ': ' + previous.health + ' -> ' + current.health;
  return undefined;
}

/** Reusing an accepted update requires the same live processes, not just the
 * same source inputs. Always compare against the post-start generations. */
export function sameRegistryGenerations(plan: RuntimeUpdatePlan, accepted?: RuntimeUpdateAcceptance, observed?: RuntimeUpdateAcceptance): boolean {
  return plan.stacks.every(stack => {
    if (!stack.registrySdk) return true;
    const rows = accepted?.stacks.filter(s => s.project === stack.project && s.stack === stack.stack);
    const live = observed?.stacks.filter(s => s.project === stack.project && s.stack === stack.stack) ?? [stack];
    if (rows?.length !== 1 || live.length !== 1 || (observed ? observed.ownerId : plan.before.ownerId) !== accepted?.ownerId ||
        !isDeepStrictEqual(stack.registrySdk, live[0]!.registrySdk) ||
        !isDeepStrictEqual(stack.registrySdk, rows[0]!.registrySdk)) return false;
    const current = new Map(live[0]!.apps.map(app => [app.handleKey, app.generation]));
    const apps = rows[0]!.apps;
    return current.size > 0 && current.size === stack.apps.length && current.size === live[0]!.apps.length &&
      stack.apps.every(a => current.has(a.handleKey)) && live[0]!.apps.every(a => a.health === 'healthy') && current.size === apps.length &&
      new Set(apps.map(a => a.handleKey)).size === apps.length &&
      apps.every(a => a.generation && current.get(a.handleKey) === a.generation && a.health === 'healthy');
  });
}

function confirmedReceipt(record: RuntimeUpdateReceipt, current: RuntimeUpdateAcceptance) {
  if (!sameRegistryGenerations(record.plan, record.acceptance, current))
    throw Error('Registry SDK owner or generations changed since acceptance');
  return record;
}

function retainReviewedHealth(observed: RuntimeUpdatePlan, reviewed: RuntimeUpdatePlan,
  preflightHealth: NonNullable<RuntimeUpdateReceipt['preflightHealth']>): RuntimeUpdatePlan {
  return { ...observed, stacks: observed.stacks.map(stack => {
    const prior = reviewed.stacks.find(value => value.project === stack.project && value.stack === stack.stack);
    return { ...stack, apps: stack.apps.map(app => {
      const baseline = prior?.apps.find(value => value.handleKey === app.handleKey);
      if (!baseline) return app;
      const regression = runtimeUpdateHealthRegression(baseline, app);
      if (app.status !== baseline.status || app.generation !== baseline.generation || app.pid !== baseline.pid)
        return app; // A different process must change the plan digest.
      if (regression) {
        if (app.status !== 'online' || !app.generation || app.health === 'unknown' || app.health === 'absent') throw Error(regression);
        preflightHealth.push({ handleKey: app.handleKey, reviewed: baseline.health, observed: app.health });
      }
      return { ...app, health: baseline.health };
    }) };
  }) };
}

export interface RuntimeUpdateRestoration {
  guardian(): RuntimeUpdateReceipt['restoreGuardian'];
  recordGuardian(reference: NonNullable<RuntimeUpdateReceipt['restoreGuardian']>): Promise<void>;
}

function assertGuardianReference(plan: RuntimeUpdatePlan, reference: NonNullable<RuntimeUpdateReceipt['restoreGuardian']>) {
  if (!plan.configuration || typeof reference.file !== 'string' || !path.isAbsolute(reference.file) ||
      path.dirname(reference.file) !== path.join(plan.instance, 'runtime') ||
      !/^supervisor-transition-[0-9a-f-]{36}\.json$/.test(path.basename(reference.file)) || !hash.test(reference.intentSha256))
    throw Error('Invalid runtime restoration guardian reference');
}

export interface RuntimeUpdateActions {
  readonly consoleReservation?: ConsoleReservationHost;
  retiredConsoleAbsent?(prior: RuntimeUpdatePlan, creation: string): Promise<boolean>;
  prepare(reviewed?: RuntimeUpdatePlan): Promise<RuntimeUpdatePlan>;
  /** Allocate the selected Console before admission or retirement of the serving processes. */
  prepareConsole(plan: RuntimeUpdatePlan, direction: 'target' | 'previous',
    issue?: { creation: string; observeOnly: boolean }): Promise<void>;
  /** After process retirement, release only the exact native predecessor for the selected Console. */
  retireConsole(plan: RuntimeUpdatePlan, direction: 'target' | 'previous'): Promise<void>;
  /** Quiesce only the reviewed backup attempts, then obtain the strict certificate. */
  admit(plan: RuntimeUpdatePlan, digest: string): Promise<void>;
  /** Release only this plan's admission; never stop or restore application processes. */
  releaseAdmission(plan: RuntimeUpdatePlan, digest: string, requested: boolean, defer?: { creation?: string },
    expectedCreation?: string): Promise<void | string>;
  validateStop(previous: RuntimeUpdateRetiringIdentity, plan?: RuntimeUpdatePlan, rollbackPlan?: RuntimeUpdatePlan, verifyAllocation?: boolean): Promise<void>;
  stop(previous: RuntimeUpdateRetiringIdentity): Promise<unknown>;
  /** Hold the checked inventory and journal writers until native retirement is issued. */
  withRollbackAdmission(plan: RuntimeUpdatePlan, retiring: RuntimeUpdateRetiringIdentity, stop: () => Promise<unknown>): Promise<unknown>;
  assertStopped(previous: RuntimeUpdateRetiringIdentity): Promise<unknown>;
  canRestore(previous: RuntimeUpdateRetiringIdentity): Promise<boolean>;
  /** Verify the reviewed cold starter before retiring a candidate that may still be serving. */
  validateRestore(plan: RuntimeUpdatePlan): Promise<void>;
  /** Prove the original roles, processes and retained intent still serve after a refused stop. */
  isPreviousServing?(plan: RuntimeUpdatePlan): Promise<boolean>;
  captureForRollback(plan: RuntimeUpdatePlan): Promise<RuntimeUpdateRetiringIdentity>;
  start(destination: RuntimeUpdateReference | RuntimeUpdatePlan['before'], plan: RuntimeUpdatePlan, restoration?: RuntimeUpdateRestoration): Promise<void>;
  /** Finish only observed restoration stages; never starts a second owner or stack attempt. */
  completeRestore?(plan: RuntimeUpdatePlan, restoration: RuntimeUpdateRestoration): Promise<void>;
  accept(plan: RuntimeUpdatePlan, direction: 'target' | 'previous', inspectOnly?: boolean): Promise<RuntimeUpdateAcceptance>;
}

export function runtimeUpdatePlanDigest(plan: RuntimeUpdatePlan): string {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

function assertPrepared(record: PreparedRuntimeUpdate): void {
  if (record.protocol !== 1 || record.plan?.protocol !== 1 || !hash.test(record.digest) ||
      record.digest !== runtimeUpdatePlanDigest(record.plan)) throw Error('The local update record does not match its reviewed plan');
}

/** No other path may release the update lock while the create outcome is unknown. */
function preAdmissionOnly(receipt: RuntimeUpdateReceipt, allowReady = false) {
  return Boolean(receipt.plan.consolePublication && receipt.consoleAllocation?.target?.startedAt &&
    (allowReady || !receipt.consoleAllocation.target.readyAt) && !receipt.consoleAllocation.previous &&
    receipt.admissionRequestedAt === undefined && !receipt.acceptance && !receipt.rollbackOwner && !receipt.restoreAttempted &&
    receipt.phaseEnteredAt?.draining && Object.keys(receipt.phaseEnteredAt).every(phase => phase === 'draining' || phase === 'aborted'));
}

export async function readRuntimeUpdateReceipt(directory: string, digest?: string): Promise<RuntimeUpdateReceipt | null> {
  if (digest !== undefined && !hash.test(digest)) throw Error('Use the full SHA-256 of the local update plan');
  let receipt = await readPrivateRecord<RuntimeUpdateReceipt>(path.join(directory, 'current.json'));
  if (digest && receipt?.digest !== digest) receipt = await readPrivateRecord<RuntimeUpdateReceipt>(path.join(directory, digest + '.json'));
  return validateRuntimeUpdateReceipt(receipt, digest);
}

function validateRuntimeUpdateReceipt(receipt: RuntimeUpdateReceipt | null, digest?: string) {
  if (receipt) {
    assertPrepared(receipt);
    if (receipt.restoreGuardian) assertGuardianReference(receipt.plan, receipt.restoreGuardian);
    if (receipt.consoleCleanup && (receipt.phase !== 'aborted' || !preAdmissionOnly(receipt) ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(receipt.consoleCleanup.creation)))
      throw Error('Invalid deferred Console cleanup receipt');
    if (!phases.has(receipt.phase) || typeof receipt.updatedAt !== 'string' || digest && receipt.digest !== digest)
      throw Error('Invalid local update receipt');
  }
  return receipt;
}

export async function readPreparedRuntimeUpdate(directory: string): Promise<PreparedRuntimeUpdate | null> {
  const prepared = await readPrivateRecord<PreparedRuntimeUpdate>(path.join(directory, 'prepared.json'));
  if (prepared) assertPrepared(prepared);
  return prepared;
}

interface UpdateOptions {
  actions: RuntimeUpdateActions;
  directory: string;
  digest?: string;
  progress?: (phase: RuntimeUpdatePhase) => void;
}
type ReviewOperation = 'prepare' | 'apply' | 'recover' | 'reconcile';
type ReservationOperation = 'reserve' | 'discard';

/** Persist intent before each native operation. Interrupted updates require explicit recovery. */
export function runRuntimeUpdate(options: UpdateOptions & { operation: ReservationOperation }): Promise<ConsoleReservationResult>;
export function runRuntimeUpdate(options: UpdateOptions & { operation: ReviewOperation }): Promise<PreparedRuntimeUpdate | RuntimeUpdateReceipt>;
export async function runRuntimeUpdate({ actions, directory, operation, digest: review, progress = () => {} }:
  UpdateOptions & { operation: ReviewOperation | ReservationOperation }): Promise<PreparedRuntimeUpdate | RuntimeUpdateReceipt | ConsoleReservationResult> {
  const reviewed = operation === 'apply' || operation === 'recover' || operation === 'reconcile';
  if (reviewed ? !review || !hash.test(review) : review !== undefined || !['prepare', 'reserve', 'discard'].includes(operation))
    throw Error('Use the full SHA-256 of the local update plan with apply or recover');
  await fs.mkdir(directory, { mode: 0o700, recursive: true });
  return withKernelFileLock(path.join(directory, 'update.lock'), async () => {
    let record = await readRuntimeUpdateReceipt(directory);
    // An interrupted CLI may only resume observing the target before any daemon
    // admission, release or retirement. Recovery and aborted attempts stay terminal
    // for this purpose, even when Docker eventually reports a matching creation.
    const resumeAllocation = operation === 'apply' && record?.phase === 'draining' && record.digest === review &&
      preAdmissionOnly(record, true) && !Object.hasOwn(record.phaseEnteredAt!, 'aborted') &&
      record.error === undefined && record.recoveryError === undefined && !record.restoreGuardian &&
      path.join(record.plan.instance, 'runtime/local-updates') === directory &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(record.consoleAllocation?.target?.creation ?? '');
    const save = async (phase: RuntimeUpdatePhase, details: Partial<RuntimeUpdateReceipt> = {}) => {
      if (!record) throw Error('No local update intent exists');
      const next = { ...record, ...details, phase, updatedAt: new Date().toISOString() };
      if (phase !== record.phase && !next.phaseEnteredAt?.[phase]) {
        next.phaseEnteredAt = { ...next.phaseEnteredAt, [phase]: next.updatedAt };
      }
      await writePrivateRecord(path.join(directory, 'current.json'), next);
      record = next;
      progress(phase);
      return next;
    };
    const restoration: RuntimeUpdateRestoration = {
      guardian: () => record?.restoreGuardian,
      async recordGuardian(reference) {
        if (!record?.restoreAttempted || !['restoring', 'recovery-required'].includes(record.phase))
          throw Error('No runtime restoration owns this guardian plan');
        assertGuardianReference(record.plan, reference);
        if (record.restoreGuardian && (record.restoreGuardian.file !== reference.file || record.restoreGuardian.intentSha256 !== reference.intentSha256))
          throw Error('Runtime restoration already owns another guardian plan');
        await save('restoring', { restoreGuardian: reference });
      },
    };
    const prepareConsole = async (plan: RuntimeUpdatePlan, direction: 'target' | 'previous') => {
      if (!plan.consolePublication || !record) return;
      const timing = record.consoleAllocation?.[direction] ?? { startedAt: new Date().toISOString(),
        ...(direction === 'target' && { creation: plan.consoleReservation?.creation ?? randomUUID() }) };
      const allocating = { consoleAllocation: { ...record.consoleAllocation, [direction]: timing } };
      // An accepted candidate is still serving. Fence manual Console operations
      // before preparing its rollback, using a phase understood by old controllers.
      if (direction === 'previous' && record.phase === 'accepted') await withInstancePolicy(plan.instance, () => save('stopping-candidate', allocating));
      else await save(record.phase, allocating);
      if (direction === 'target' && !timing.creation) throw Error('Missing Console creation identity');
      await actions.prepareConsole(plan, direction, direction === 'target' && timing.creation
        ? { creation: timing.creation, observeOnly: resumeAllocation } : undefined);
      if (!timing.readyAt) await save(record.phase, { consoleAllocation: {
        ...record.consoleAllocation, [direction]: { ...timing, readyAt: new Date().toISOString() },
      } });
    };
    const releaseAdmission = async (error?: string) => {
      if (!record || record.phase !== 'draining') throw Error('No runtime update admission is pending');
      try {
        const defer = preAdmissionOnly(record) && operation === 'recover';
        const creation = await actions.releaseAdmission(record.plan, record.digest,
          !record.plan.consolePublication || record.admissionRequestedAt !== undefined, defer ? {} : undefined,
          record.consoleAllocation?.target?.creation);
        if (creation && !defer) throw Error('Console cleanup cannot be deferred after admission');
        delete record.recoveryError;
        return await save('aborted', { ...(error && { error }), ...(creation && { consoleCleanup: { creation } }) });
      } catch (cause) {
        const recoveryError = cause instanceof Error ? cause.message : String(cause);
        await save('draining', { ...(error && { error }), recoveryError });
        throw Error('Runtime admission release is unconfirmed; inspect and recover this plan: ' + recoveryError, { cause });
      }
    };
    const retired = new Map<string, RuntimeUpdatePlan>();
    // Sweep only verified pre-admission tombstones. Never try create or start
    // here. A delayed stopped container remains bound to the original nonce.
    const finishCleanup = async (prior: RuntimeUpdateReceipt) => {
      const cleanup = prior.consoleCleanup;
      if (!cleanup || cleanup.completedAt) return;
      if (path.join(prior.plan.instance, 'runtime/local-updates') !== directory)
        throw Error('Deferred Console cleanup belongs to another instance');
      const pending = await actions.releaseAdmission(prior.plan, prior.digest, false, { creation: cleanup.creation });
      if (pending) {
        if (pending !== cleanup.creation) throw Error('Deferred Console cleanup identity changed');
        if (operation === 'reserve') {
          // A withdrawn archive can still produce a late stopped container.
          // Keep its cleanup live. Only pre-issuance-format archives from a
          // different publication can be isolated from the reviewed request.
          if (!record || prior.digest === record.digest || prior.phase !== 'aborted' ||
              !preAdmissionOnly(prior) || prior.consoleAllocation?.target?.creation !== undefined ||
              prior.plan.consoleReservation !== undefined || retired.has(pending))
            throw Error('A previous Console creation still awaits cleanup');
          retired.set(pending, prior.plan);
        }
        return;
      }
      const consoleCleanup = { ...cleanup, completedAt: new Date().toISOString() };
      if (prior === record) await save('aborted', { consoleCleanup });
      else await writePrivateRecord(path.join(directory, prior.digest + '.json'), { ...prior, consoleCleanup });
    };
    const recover = async () => {
      if (!record) throw Error('No local update is available for recovery');
      // Admission precedes every process effect. Losing its acknowledgement
      // requires releasing this exact quiesce, never an application restart.
      if (record.phase === 'aborted') { await finishCleanup(record); return record; }
      if (record.phase === 'draining') return releaseAdmission(record.error);
      const plan = record.plan;
      const accepted = record.phase === 'accepted' ||
        (record.phase === 'stopping-candidate' && !record.rollbackOwner && record.consoleAllocation?.previous && record.acceptance) ? record : null;
      let retirementIssued = false;
      try {
        if (!record.restoreAttempted && !record.rollbackOwner &&
            ['stopping', 'failed', 'recovery-required'].includes(record.phase) && await actions.isPreviousServing?.(plan)) {
          // The stop may have refused before any effect. Reconcile its original
          // identity instead of attempting to retire a candidate that never ran.
          await save('draining');
          return await releaseAdmission(record.error);
        }
        if (record.restoreAttempted || record.phase === 'restoring') {
          if (record.phase !== 'restoring') await save('restoring');
          await actions.completeRestore?.(plan, restoration);
          const acceptance = await actions.accept(plan, 'previous', true);
          return await save('rolled-back', { acceptance });
        }
        await actions.validateRestore(plan);
        await prepareConsole(plan, 'previous');
        if (!(await actions.canRestore(record.rollbackOwner ?? plan.before))) {
          const live = record.rollbackOwner ?? await actions.captureForRollback(plan);
          const claimedStartup = live.backendPid === null && live.startupEvidence !== undefined;
          if (!claimedStartup) await actions.validateStop(live, undefined, plan);
          await save('stopping-candidate', { rollbackOwner: live });
          // A retry must retain the original evidence, even if the prior stop
          // failed. Recheck it after the durable receipt and before any signal.
          await actions.validateStop(live, undefined, plan);
          const stop = () => { retirementIssued = true; return actions.stop(live); };
          await actions.withRollbackAdmission(plan, live, stop);
          await actions.assertStopped(live);
        }
        if (plan.stacks.some(stack => stack.registrySdk)) await actions.validateRestore(plan);
        if (plan.consolePublication) await actions.retireConsole(plan, 'previous');
        await save('restoring', { restoreAttempted: true });
        await actions.start(plan.before, plan, restoration);
        const acceptance = await actions.accept(plan, 'previous');
        return await save('rolled-back', { acceptance });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (accepted && !retirementIssued && !record.restoreAttempted) {
          record = { ...accepted, ...(record.phaseEnteredAt && { phaseEnteredAt: record.phaseEnteredAt }),
            ...(record.consoleAllocation && { consoleAllocation: record.consoleAllocation }) };
          await save('accepted', { recoveryError: message });
          throw Error('Local rollback refused before retirement: ' + message, { cause: error });
        }
        await save('recovery-required', { recoveryError: message });
        throw Error('Local recovery requires inspection: ' + message, { cause: error });
      }
    };
    if (operation === 'reconcile') {
      if (!record || record.digest !== review) throw Error('The requested local update is not the current receipt');
      if (record.restoreAttempted || record.rollbackOwner || !['starting', 'verifying', 'failed', 'recovery-required', 'accepted'].includes(record.phase))
        throw Error('Only a candidate which has started and has not entered restoration can be reconciled');
      // Observation cannot stop, start, release admission or replay a failed
      // action. Accept only the exact serving roles, stacks and infrastructure.
      const acceptance = await actions.accept(record.plan, 'target', true);
      if (record.phase === 'accepted') return confirmedReceipt(record, acceptance);
      delete record.recoveryError;
      return save('accepted', { acceptance });
    }
    if (operation === 'recover') {
      if (!record || record.digest !== review) throw Error('The requested local update is not the current receipt');
      if (record.phase === 'rolled-back') { await actions.accept(record.plan, 'previous', true); return record; }
      return recover();
    }
    if (record && !finished.has(record.phase) && !resumeAllocation) throw Error('A local update is unfinished (' + record.phase + '). Inspect its status and recover its exact plan ' + record.digest);
    if (operation === 'prepare' || operation === 'reserve') {
      if (record) await finishCleanup(record);
      for (const file of await fs.readdir(directory)) {
        if (!/^[a-f0-9]{64}\.json$/.test(file) || file === record?.digest + '.json') continue;
        const prior = await readPrivateRecord<RuntimeUpdateReceipt>(path.join(directory, file));
        if (!prior?.consoleCleanup || prior.consoleCleanup.completedAt) continue;
        validateRuntimeUpdateReceipt(prior, file.slice(0, -5));
        await finishCleanup(prior);
      }
    }
    const reservations = new ConsoleReservation(directory);
    const pending = await reservations.pending(record, async creation => {
      if (!record || await actions.releaseAdmission(record.plan, record.digest, false, undefined, creation))
        throw Error('Console reservation cleanup is unconfirmed');
    });
    if (operation === 'reserve' || operation === 'discard') {
      if (!actions.consoleReservation) throw Error('This host cannot reserve a stopped Console');
      if (operation === 'discard') return reservations.discard(actions.consoleReservation, pending);
      const plan = await actions.prepare();
      for (const [creation, prior] of retired) {
        const previous = reviewedRuntimeConsole(prior, 'previous');
        const incumbent = reviewedRuntimeConsole(plan, 'previous');
        if (!previous || !incumbent || !plan.consolePublication ||
            prior.instance !== plan.instance || prior.consolePublication?.containerId === plan.consolePublication.containerId ||
            [plan.target, incumbent].some(current => [prior.target, previous].some(old =>
              current.artifact === old.artifact || current.commit === old.commit)) ||
            await actions.retiredConsoleAbsent?.(prior, creation) !== true)
          throw Error('A previous Console creation still awaits cleanup');
      }
      return reservations.reserve(actions.consoleReservation, plan, pending, new Set(retired.keys()));
    }
    if (record?.phase === 'accepted' && review === record.digest) {
      return confirmedReceipt(record, await actions.accept(record.plan, 'target', true));
    }
    if (review && record?.phase === 'rolled-back' && review === record.digest) throw Error('This attempt was rolled back. Prepare a fresh plan');
    let prepared: PreparedRuntimeUpdate | null = null;
    if (operation === 'apply') {
      prepared = await readPreparedRuntimeUpdate(directory);
      if (prepared?.digest !== review) throw Error('The requested local update is not the prepared plan' + (prepared ? '. Current plan ' + prepared.digest : ''));
      if (resumeAllocation && !isDeepStrictEqual(prepared?.plan, record?.plan))
        throw Error('The interrupted Console review changed. Recover the original local update');
    }
    const observed = await actions.prepare(prepared?.plan);
    for (const stack of observed.stacks) {
      if (stack.registrySdk && (!stack.apps.length || stack.apps.some(a => !a.generation || a.health !== 'healthy' || a.status !== 'online')))
        throw Error('Registry SDK review requires healthy online generations for ' + stack.project + '/' + stack.stack);
    }
    const preflightHealth: NonNullable<RuntimeUpdateReceipt['preflightHealth']> = [];
    let plan = reservations.attach(prepared ? retainReviewedHealth(observed, prepared.plan, preflightHealth) : observed, pending);
    // A repeated review of unchanged inputs must never reuse a retired Docker name.
    if (plan.consolePublication) {
      const attempted = new Set<string>();
      for (;;) {
        const key = runtimeUpdatePlanDigest(plan);
        const prior = await readRuntimeUpdateReceipt(directory, key);
        if (!prior?.consoleCleanup && !(prior?.phase === 'aborted' && prior.consoleAllocation?.target?.creation)) break;
        if (attempted.has(key)) throw Error('Cyclic Console allocation history');
        attempted.add(key);
        plan = { ...plan, retryAfter: key };
      }
    }
    if (operation === 'prepare' && record?.phase === 'accepted' && record.plan.target.artifact === plan.target.artifact &&
        plan.before.backend === plan.target.artifact && plan.before.owner === plan.target.artifact && plan.before.guardian === plan.target.artifact) {
      const declarations = (snapshot: RuntimeUpdatePlan) => snapshot.stacks.map(({ project, stack, enabled, startReview, selection, savedSelection, registrySdk }) =>
        [project, stack, enabled, startReview, selection, savedSelection, registrySdk]);
      if (sameRegistryGenerations(plan, record.acceptance) && JSON.stringify(declarations(plan)) === JSON.stringify(declarations(record.plan)) &&
          JSON.stringify(plan.excluded) === JSON.stringify(record.plan.excluded)) {
        const current = await actions.accept(record.plan, 'target', true);
        if (!sameRegistryGenerations(plan, current)) throw Error('Registry SDK generations changed during local inspection');
        return record;
      }
    }
    const digest = runtimeUpdatePlanDigest(plan);
    if (operation === 'prepare') {
      const preview: PreparedRuntimeUpdate = { protocol: 1, digest, plan };
      await writePrivateRecord(path.join(directory, 'prepared.json'), preview);
      return preview;
    }
    if (review !== digest) {
      if (resumeAllocation) throw Error('Local update plan changed before Console admission. Recover the original local update');
      const changed = (Object.keys(plan) as Array<keyof RuntimeUpdatePlan>)
        .filter(key => !isDeepStrictEqual(prepared?.plan[key], plan[key]));
      await writePrivateRecord(path.join(directory, 'prepared.json'), { protocol: 1, digest, plan });
      throw Error('Local update plan changed (' + changed.join(', ') + '). No processes were stopped. Inspect the current plan ' + digest);
    }
    if (resumeAllocation) {
      // A missing or contradictory observation cannot issue a create, discard
      // anything or release the admission fence. Leave the original recovery path.
      await prepareConsole(plan, 'target');
    } else {
      if (record) await writePrivateRecord(path.join(directory, record.digest + '.json'), record);
      const startedAt = new Date().toISOString();
      record = { protocol: 1, digest, plan, phase: 'draining', updatedAt: startedAt, phaseEnteredAt: { draining: startedAt },
        ...(preflightHealth.length > 0 && { preflightHealth }) };
      // Prior operator mutations finish before this receipt excludes new ones. Release before calling the daemon.
      await withInstancePolicy(plan.instance, () => save('draining'));
    }
    try {
      if (plan.consolePublication) {
        if (!resumeAllocation) await prepareConsole(plan, 'target');
        await save('draining', { admissionRequestedAt: new Date().toISOString(),
          ...(resumeAllocation && { preflightHealth }) });
      }
      await actions.admit(plan, digest);
      await actions.validateStop(plan.before, plan);
    } catch (error) {
      await releaseAdmission(error instanceof Error ? error.message : String(error));
      throw error;
    }
    await save('stopping');
    try {
      await actions.stop(plan.before);
      await actions.assertStopped(plan.before);
      if (plan.consolePublication) await actions.retireConsole(plan, 'target');
      await save('starting');
      await actions.start(plan.target, plan);
      await save('verifying');
      const acceptance = await actions.accept(plan, 'target');
      return await save('accepted', { acceptance });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof RuntimeObservationUnconfirmed) {
        await save('recovery-required', { error: message });
        throw error;
      }
      await save('failed', { error: message });
      const result = await recover();
      throw Error('Local update failed and was ' + result.phase + ': ' + message, { cause: error });
    }
  }, 0);
}
