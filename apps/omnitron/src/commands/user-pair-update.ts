import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { OMNITRON_HOME } from '../config/defaults.js';
import { RuntimeObservationUnconfirmed } from '../daemon/runtime-observation.js';
import { readPreparedRuntimeUpdate, readRuntimeUpdateReceipt, runRuntimeUpdate, runtimeUpdatePlanDigest } from '../daemon/runtime-update.js';
import { verifyRuntimeUpdateTarget } from '../daemon/runtime-update-host.js';
import { userPairUpdateActions, type SystemPairOperator, type SystemPairUpdateOptions } from '../daemon/system-pair-update.js';
import { assertSystemPairAccount } from '../daemon/system-pair-update-observation.js';
import type { UserPairProposal } from '../services/user-pair-binding.js';
import type { PreparedRuntimeUpdate, RuntimeUpdateIdentity, RuntimeUpdatePlan } from '../shared/dto/runtime-update.js';
import { callRuntime } from './runtime-update.js';
import type { ResidentPairRequest } from './service-resident-pair.js';
import { userLifecycleJournal, type UserLifecycleLease, type UserLifecycleResult } from './user-pair-journal.js';
import { prepareUserPairLifecycle, readUserPairLifecycle } from './user-pair-lifecycle.js';
import { captureUserPair, type UserPairGeneration } from './user-pair-native.js';
import { retireInterruptedCopy } from './user-installation-retention.js';
import { prepareUserPairReceiver, type UserPairLease } from './user-pair-receiver.js';

type Stops = SystemPairUpdateOptions['stackReviews'];
type Journal = ReturnType<typeof userLifecycleJournal>;
const directory = path.join(OMNITRON_HOME, 'runtime/local-updates');

function assertRoles(now: RuntimeUpdateIdentity, expected: UserPairGeneration, request: ResidentPairRequest, resident: string) {
  if (now.scope !== 'user' || now.owner !== resident || now.guardian !== resident || now.backend !== request.target ||
      now.revision !== request.revision || now.applicationChildren?.length || now.ownerId !== expected.ownerId ||
      now.ownerPid !== expected.ownerPid || now.guardianPid !== expected.guardianPid || now.backendPid !== expected.backendPid ||
      now.processInventory?.epoch !== expected.epoch)
    throw Error('The user release or execution generations changed');
}

function stopBindings(input: UserPairProposal['stackReviews'] | Stops): Stops {
  const list = input.map(({ stack, revision, digest, definitionSha256, managed }) =>
    ({ stack, revision, digest, definitionSha256, ...(managed && { managed: structuredClone(managed) }) }));
  if (!same(list, input) || list.some(s => typeof s.stack !== 'string' || s.stack.split('/').length !== 2))
    throw Error('Invalid user release stop identity');
  return list;
}

/** One shared Linux review, infrastructure, release and acceptance pipeline.
 * User scope only rotates the resident pair over the selected backend. */
async function actions(request: ResidentPairRequest, review: string, stackReviews: Stops, signal: AbortSignal,
  operator: SystemPairOperator, operation: 'prepare' | 'apply' | 'recover', check: () => void) {
  check();
  const instance = OMNITRON_HOME;
  await assertSystemPairAccount(instance);
  const { owner, target, hostReview, revision } = request;
  const runtime = await verifyRuntimeUpdateTarget(path.join(instance, 'runtime/releases', target), target);
  const nativeReview = createHash('sha256').update(JSON.stringify([
    'linux-user-release-v1', hostReview, review, owner, target, revision, stackReviews,
  ])).digest('hex');
  check();
  return userPairUpdateActions({ operation, instance, target, hostReview, residentReview: review, nativeReview, stackReviews,
    native: operator, call(argv, options) {
      check();
      return callRuntime(runtime, argv, options?.timeoutMs, options?.signal ? AbortSignal.any([options.signal, signal]) : signal);
    } });
}

/** Private preparation under separate host and application stop reviews.
 * Retain the definitions for both directions, never publish any service. */
export async function prepareUserPairUpdate(
  lease: UserPairLease, input: ResidentPairRequest, stops: UserPairProposal['stackReviews'],
): Promise<PreparedRuntimeUpdate> {
  const { signal } = lease;
  const intent = structuredClone(lease.current());
  const request = Object.freeze({ ...input });
  const stackReviews = stopBindings(stops);
  const check = () => {
    signal.throwIfAborted();
    if (lease.signal !== signal || intent.action !== 'review' || !same(intent, lease.current()))
      throw Error('User review authorization changed');
  };
  check();
  const { result } = await prepareUserPairReceiver(lease, request);
  const refuse = async (): Promise<never> => { throw Error('A review cannot issue a native effect'); };
  const prepare = await actions(request, result.review, stackReviews, signal, {
    async attest(live) { check(); assertRoles(live, intent, request, request.owner); },
    async validateRestore(plan) {
      check();
      assertRoles(plan.before, intent, request, request.owner);
      if (!same((await prepareUserPairReceiver(lease, request)).result, result)) throw Error('User registration changed during review');
    },
    stop: refuse, stopped: refuse, start: refuse,
  }, 'prepare', check);
  const prepared = await runRuntimeUpdate({ operation: 'prepare', directory, actions: prepare });
  check();
  if ('phase' in prepared) throw Error('Expected a fresh user release plan');
  return prepared;
}

function confirmed(plan: RuntimeUpdatePlan, j: Journal) {
  j.check();
  const { request, intent } = j;
  const pair = plan.systemPair;
  const { before } = plan;
  if (runtimeUpdatePlanDigest(plan) !== intent.coldReview || plan.instance !== OMNITRON_HOME ||
      before.owner !== request.owner || before.guardian !== request.owner || before.backend !== request.target ||
      before.scope !== 'user' || before.revision !== request.revision || plan.target.artifact !== request.target ||
      !pair?.userStops?.length || pair.hostReview !== request.hostReview || pair.residentReview !== intent.review ||
      pair.projects || pair.forwardBoot || pair.direct || !plan.configuration)
    throw Error('No matching cold user release plan');
  if (intent.action === 'apply') assertRoles(before, intent, request, request.owner);
  return stopBindings(pair.userStops);
}

async function worker(lease: UserLifecycleLease, j: Journal, stops: Stops, observe: boolean) {
  const { intent, request, check } = j;
  const applying = intent.action === 'apply';
  const previous = applying ? request.owner : request.target;
  const next = applying ? request.target : request.owner;
  const direction = applying ? 'target' : 'previous';
  const operation = applying ? 'apply' : 'recover';
  let replacement = observe ? await readUserPairLifecycle(lease, request) : undefined;
  let prepared: Awaited<ReturnType<typeof prepareUserPairLifecycle>> | undefined;
  const active = (live: RuntimeUpdateIdentity) => {
    check();
    if (replacement) assertRoles(live, replacement.generation, request, next);
    else assertRoles(live, intent, request, previous);
  };
  const bound = async (plan: RuntimeUpdatePlan) => {
    confirmed(plan, j);
    const { result } = await prepareUserPairReceiver({ signal: lease.signal, current() {
      check();
      return intent.action === 'apply' ? { ...intent, action: 'review' } :
        { ...intent, action: 'verify', commandId: intent.applyCommandId };
    } }, request);
    if (result.review !== intent.review) throw Error('The approved resident user pair changed');
  };
  const hooks = await actions(request, intent.review, stops, lease.signal, {
    async attest(live) { active(live); },
    validateRestore: bound,
    async stop(live) {
      if (observe || prepared || replacement) throw Error('No second user retirement is authorized');
      active(live);
      prepared = await prepareUserPairLifecycle(lease, request);
      await prepared.stop();
    },
    async stopped(live) {
      check();
      if (!prepared) return false;
      active(live);
      await prepared.assertStopped();
      return true;
    },
    async start(plan, selected) {
      if (observe || selected !== direction || !prepared || replacement) throw Error('Unauthorized user start');
      confirmed(plan, j);
      replacement = await prepared.start();
    },
  }, operation, check);
  const { admit, withRollbackAdmission, accept } = hooks;
  hooks.admit = async (plan, digest) => {
    check(true);
    await admit(plan, digest);
    check(true);
    const { indexManagedRestart } = await import('../release/managed-restart.js');
    await indexManagedRestart(plan, digest);
  };
  hooks.withRollbackAdmission = (plan, retiring, stop) => {
    check(true);
    return withRollbackAdmission(plan, retiring, stop);
  };
  hooks.accept = async (plan, selected, inspectOnly) => {
    // A separate operator command and its exact predecessor are mandatory
    // for return, including when an application did not become healthy.
    try {
      if (selected !== direction || !replacement) throw Error('No confirmed native generation');
      confirmed(plan, j);
      const evidence = await accept(plan, selected, inspectOnly);
      if (!same(await readUserPairLifecycle(lease, request), replacement) || evidence.ownerId !== replacement.generation.ownerId)
        throw Error('User lifecycle and application receipts disagree');
      return evidence;
    } catch (error) { throw new RuntimeObservationUnconfirmed('User release acceptance is unconfirmed', error); }
  };
  if (applying || observe) hooks.validateRestore = async () => { throw Error('A return needs a separate reviewed command'); };
  return { hooks, direction, operation } as const;
}

/** A previously saved terminal receipt is not by itself a live observation. */
export async function readUserPairUpdate(lease: UserLifecycleLease, input: ResidentPairRequest): Promise<UserLifecycleResult> {
  const j = userLifecycleJournal(lease, input);
  const receipt = await readRuntimeUpdateReceipt(directory);
  const phase = j.intent.action === 'apply' ? 'accepted' : 'rolled-back';
  if (receipt?.phase !== phase || receipt.digest !== j.intent.coldReview || !receipt.acceptance)
    throw Error('The user cold start has no confirmed acceptance');
  const { hooks, direction } = await worker(lease, j, confirmed(receipt.plan, j), true);
  const observed = await hooks.accept(receipt.plan, direction, true);
  if (!same(observed, receipt.acceptance) || !same(receipt, await readRuntimeUpdateReceipt(directory)))
    throw Error('The accepted cold application generations changed');
  return j.terminal();
}

export async function runUserPairUpdate(lease: UserLifecycleLease, input: ResidentPairRequest): Promise<UserLifecycleResult> {
  const j = userLifecycleJournal(lease, input);
  const { intent } = j;
  const applying = intent.action === 'apply';
  const phase = applying ? 'accepted' : 'rolled-back';
  const current = await readRuntimeUpdateReceipt(directory);
  if (current?.digest === intent.coldReview && current.phase === phase) return readUserPairUpdate(lease, input);
  const source = applying ? await readPreparedRuntimeUpdate(directory) : current;
  if (!source || source.digest !== intent.coldReview || !applying && (!current || current.restoreAttempted ||
      current.rollbackOwner || !['accepted', 'recovery-required'].includes(current.phase)))
    throw Error('No eligible prepared command or reviewed return');
  const { hooks, operation } = await worker(lease, j, confirmed(source.plan, j), false);
  j.check();
  const result = await runRuntimeUpdate({ operation, directory, actions: hooks, digest: intent.coldReview });
  if (!('phase' in result) || result.phase !== phase || !result.acceptance || result.digest !== intent.coldReview ||
      !same(result.plan, source.plan) || result.acceptance.ownerId !== j.terminal().generation.ownerId)
    throw Error('No confirmed acceptance of the reviewed cold user command');
  // Only on the original forward dispatch, after durable host acceptance.
  // A skipped or interrupted duplicate cleanup never reissues that command.
  const { target, owner, revision } = j.request;
  if (applying && !result.restoreAttempted && !result.rollbackOwner && !result.error && !result.recoveryError &&
      result.acceptance.owner === target && result.acceptance.guardian === target && result.acceptance.backend === target) {
    const terminal = j.terminal();
    const until = performance.now() + 120_000;
    await withKernelFileLock(path.join(directory, 'update.lock'), () => j.locked(async () => {
      const confirm = async (fresh: boolean) => {
        if (performance.now() >= until) throw Error('Interrupted copy inspection timed out');
        if (fresh) {
          const observed = await captureUserPair(terminal.generation, target, target);
          observed.inspect(false);
        }
        j.check(fresh);
        if (!same(j.terminal(), terminal) || !same(await readRuntimeUpdateReceipt(directory), result))
          throw Error('Changed user acceptance');
      };
      await retireInterruptedCopy(OMNITRON_HOME, target, owner, revision, confirm);
    }), 0).catch(() => { /* Keep the existing host receipt. No implicit retry. */ });
  }
  return j.terminal();
}
