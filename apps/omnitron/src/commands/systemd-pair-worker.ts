import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { OMNITRON_HOME } from '../config/defaults.js';
import { RuntimeObservationUnconfirmed } from '../daemon/runtime-observation.js';
import { verifyRuntimeUpdateTarget } from '../daemon/runtime-update-host.js';
import { inspectDirectAcceptance, runSystemPairUpdate, type SystemPairOperator } from '../daemon/system-pair-update.js';
import { runForwardBoot } from '../daemon/system-pair-forward.js';
import type { IdleTarget } from './systemd-pair-driver.js';
import { readPreparedRuntimeUpdate, readRuntimeUpdateReceipt, runtimeUpdatePlanDigest } from '../daemon/runtime-update.js';
import type { RuntimeUpdateIdentity, RuntimeUpdatePlan, SystemPairProject } from '../shared/dto/runtime-update.js';
import type { PairPlan } from './systemd-pair-plan.js';
import { callRuntime } from './runtime-update.js';
import { confirmUnclaimedOwner, residentPairCommand, type ResidentPairRequest, type ResidentPairReview } from './service-resident-pair.js';

export type ForwardOperation = 'review-forward' | 'resume-forward' | 'verify-forward';
export type PairTask = {
  operation: 'prepare' | 'apply' | 'recover' | 'reconcile' | ForwardOperation;
  request: Omit<ResidentPairRequest, 'hostReview'>;
  instance: string;
  uid: number;
  gid: number;
  hostReview: string;
  review?: string;
  recoveryReview?: string;
  retirement?: import('../shared/runtime-retention.js').RuntimeRetention;
  resident?: ResidentPairReview;
  projects?: SystemPairProject[];
  classicParents?: string[];
  stackReviews: PairPlan['stackReviews'];
};
export type NativeRequest =
  | { method: 'idle' }
  | { method: 'forward'; plan: RuntimeUpdatePlan }
  | { method: 'bind'; resident: ResidentPairReview }
  | { method: 'validate'; plan: RuntimeUpdatePlan }
  | { method: 'attest' | 'stop' | 'stopped'; current: RuntimeUpdateIdentity }
  | { method: 'cold' | 'startOwner' | 'startGuardian'; direction: 'target' | 'previous' }
  | { method: 'unclaimed' }
  | { method: 'retireEmpty'; pid: number; lifetime: string }
  | { method: 'result'; digest: string; phase: string; plan: RuntimeUpdatePlan };

const sha = /^[0-9a-f]{64}$/;
export type IdleEvidence = IdleTarget & { replaced: { pid: number; lifetime: string }; operatorSha256: string };
export type PairReply = string | boolean | number | IdleEvidence | { pid: number; lifetime: string; retired: boolean };
type Invoke = (request: NativeRequest) => Promise<PairReply>;

/** A dedicated system service runs this side with the instance account and the same private mount view.
 * Only public plan evidence crosses the pipe. Selection, credentials, journals and live RPC stay here. */
export async function executePairTask(task: PairTask, invoke: Invoke) {
  const { operation, hostReview, review, instance } = task;
  const request = { ...task.request, hostReview };
  if (process.platform !== 'linux' || task.uid !== process.getuid?.() || task.gid !== process.getgid?.() ||
      !task.uid || !task.gid || instance !== OMNITRON_HOME || !sha.test(hostReview) ||
      (request.backend === request.target) !== (request.previousBackend !== undefined) ||
      !['prepare', 'apply', 'recover', 'reconcile', 'review-forward', 'resume-forward', 'verify-forward'].includes(operation) ||
      (operation === 'resume-forward' || operation === 'verify-forward'
        ? !sha.test(task.recoveryReview ?? '') || task.recoveryReview === review : task.recoveryReview !== undefined) ||
      (operation === 'prepare' ? review !== undefined || task.resident : !sha.test(review ?? '') || !task.resident))
    throw Error('Unbound system pair task');
  const forward = operation === 'review-forward' || operation === 'resume-forward' || operation === 'verify-forward';
  const reconcile = operation === 'reconcile' || forward;
  const resident = operation === 'recover' || reconcile || task.retirement ? task.resident! : await residentPairCommand('review', request);
  if (task.resident && !isDeepStrictEqual(resident, task.resident)) throw Error('The resident review changed');
  const nativeReview = await invoke({ method: 'bind', resident });
  if (typeof nativeReview !== 'string' || !sha.test(nativeReview)) throw Error('Missing native system pair binding');
  const runtime = await verifyRuntimeUpdateTarget(path.join(instance, 'runtime/releases', request.target), request.target);
  const check = async (direction: 'target' | 'previous') => {
    if (reconcile && direction !== 'target') throw Error('Reconciliation requires the reviewed target');
    const observed = await residentPairCommand(direction === 'target' ? 'verify' : 'verify-restore', request, resident.review);
    if (!isDeepStrictEqual(observed.active, direction === 'target' ? resident.to : resident.from) ||
        (reconcile && !isDeepStrictEqual(observed, { ...resident, active: resident.to })))
      throw Error('Incorrect resident selection after publication');
    return observed;
  };
  const native: SystemPairOperator = {
    async attest(current) {
      const direction = current.owner === request.target ? 'target' : 'previous';
      const snapshot = await check(direction);
      if (current.revision !== snapshot.selectionRevision) throw Error('Unexpected live selection revision');
      await invoke({ method: 'attest', current });
    },
    async validateRestore(plan) {
      if (plan.systemPair?.residentReview !== resident.review || plan.systemPair.hostReview !== hostReview ||
          plan.systemPair.nativeReview !== nativeReview || plan.before.revision !== request.revision ||
          plan.before.backend !== request.backend || plan.before.guardian !== request.guardian ||
          plan.before.owner !== request.owner || plan.target.artifact !== request.target)
        throw Error('Reviewed system pair binding changed');
      await invoke({ method: 'validate', plan });
    },
    async stop(current) {
      if (reconcile) throw Error('Reconciliation cannot retire a service');
      await invoke({ method: 'stop', current });
    },
    async stopped(current) { return (await invoke({ method: 'stopped', current })) === true; },
    async retireUnclaimed(current) {
      if (reconcile) throw Error('Reconciliation cannot retire an owner');
      const proof = await invoke({ method: 'unclaimed' });
      if (!proof || typeof proof !== 'object' || !('retired' in proof)) return null;
      const { pid, lifetime, retired } = proof;
      if (!retired) {
        await check('target');
        const idle = await confirmUnclaimedOwner(pid, runtime.commit);
        if (idle.ownerLifetime !== lifetime || idle.ownerId === current.ownerId || current.ownerPid === pid)
          throw Error('Empty owner identity does not match this transition');
        await invoke({ method: 'retireEmpty', pid, lifetime });
      }
      return { pid, lifetime };
    },
    async start(plan, direction) {
      if (reconcile) throw Error('Reconciliation cannot publish a selection or start a service');
      const receipt = await readRuntimeUpdateReceipt(path.join(instance, 'runtime/local-updates'));
      if (operation === 'prepare' || !review || !receipt || runtimeUpdatePlanDigest(plan) !== review ||
          receipt.digest !== review || receipt.phase !== (direction === 'target' ? 'starting' : 'restoring') ||
          !isDeepStrictEqual(receipt.plan, plan))
        throw Error('Publication requires the active cold-start receipt');
      await native.validateRestore(plan);
      await invoke({ method: 'cold', direction });
      await residentPairCommand(direction === 'target' ? 'apply' : 'restore', request, resident.review, async () => {
        const pid = await invoke({ method: 'startOwner', direction });
        if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) throw Error('Missing systemd owner PID');
        return pid;
      });
      await check(direction);
      // The guardian starts a backend which needs the selection lock. Recheck only from the
      // bounded acceptance observer once its startup lease settles.
      await invoke({ method: 'startGuardian', direction });
    },
  };
  if (forward) {
    if (!request.previousBackend || !review) throw Error('Forward boot requires the retained backend handoff');
    const plan = await runForwardBoot(operation, review, task.recoveryReview, {
      operation: 'reconcile', instance, target: request.target, hostReview, nativeReview, residentReview: resident.review,
      native, previousBackend: request.previousBackend, stackReviews: task.stackReviews,
      ...(task.classicParents && { classicParents: task.classicParents }), ...(task.projects && { projects: task.projects }),
      call: (args, options) => callRuntime(runtime, args, options?.timeoutMs, options?.signal),
    }, {
      async idle() {
        await check('target');
        const result = await invoke({ method: 'idle' });
        if (!result || typeof result !== 'object' || !('replaced' in result)) throw Error('Missing idle system pair evidence');
        return result;
      },
      async authorize(candidate) {
        if (await invoke({ method: 'forward', plan: candidate }) !== runtimeUpdatePlanDigest(candidate))
          throw Error('Forward boot has no independent operator confirmation');
      },
    });
    await invoke({ method: 'result', digest: runtimeUpdatePlanDigest(plan), plan,
      phase: operation === 'review-forward' ? 'forward-prepared' : 'accepted' });
    return;
  }
  if (task.retirement) {
    if (operation !== 'apply' || request.previousBackend || !review || task.retirement.review !== review ||
        task.retirement.scope !== 'system') throw Error('Unexpected runtime retirement');
    const { retireSupersededRuntime } = await import('./controller-retention.js');
    const current = await readRuntimeUpdateReceipt(path.join(instance, 'runtime/local-updates'));
    if (!current || current.digest !== review) throw Error('Missing current acceptance');
    await retireSupersededRuntime(instance, task.retirement, async receipt => {
      await inspectDirectAcceptance({ operation, digest: review, instance, target: request.target,
        hostReview, nativeReview, residentReview: resident.review, native, stackReviews: task.stackReviews,
        ...(task.projects && { projects: task.projects }), ...(task.classicParents && { classicParents: task.classicParents }),
        call: (args, options) => callRuntime(runtime, args, options?.timeoutMs, options?.signal) }, receipt);
    }, async () => {
      if (await invoke({ method: 'bind', resident }) !== nativeReview) throw Error('Lost runtime retirement grant');
    });
    await invoke({ method: 'result', digest: review, phase: 'retired', plan: current.plan });
    return;
  }
  if (reconcile) {
    // A renewed resident review would describe the replacement. Bind both
    // original instance records to the administrator's journal before observing it.
    const directory = path.join(instance, 'runtime/local-updates');
    const prepared = await readPreparedRuntimeUpdate(directory);
    const current = await readRuntimeUpdateReceipt(directory);
    if (!prepared || !current || !request.previousBackend || prepared.digest !== review || current.digest !== review ||
        !isDeepStrictEqual(prepared.plan, current.plan))
      throw Error('Reconciliation requires the original retained plan and current receipt');
    await native.validateRestore(current.plan);
  }
  const result = await runSystemPairUpdate({ operation, ...(review && { digest: review }), instance,
    target: request.target, hostReview, nativeReview, residentReview: resident.review, native,
    ...(request.previousBackend && { previousBackend: request.previousBackend }),
    ...(task.classicParents && { classicParents: task.classicParents }),
    stackReviews: task.stackReviews, ...(task.projects && { projects: task.projects }),
    call: (args, options) => callRuntime(runtime, args, options?.timeoutMs, options?.signal) }).catch(async error => {
    // The shared transaction intentionally throws after automatic rollback. Preserve that terminal
    // outcome for the independent operator, which checks the private journal again.
    if (!review || operation !== 'apply') throw error;
    const observed = await readRuntimeUpdateReceipt(path.join(instance, 'runtime/local-updates'));
    if (!observed || observed.digest !== review || !['rolled-back', 'aborted'].includes(observed.phase)) throw error;
    return observed;
  });
  await invoke({ method: 'result', digest: result.digest, plan: result.plan, phase: 'phase' in result ? result.phase : 'prepared' });
}

/** Single outstanding request per direction. A disconnected operator never authorizes the next action. */
export async function* pairFrames(input: AsyncIterable<Buffer>) {
  let frame = '';
  for await (const bytes of input) {
    const text = bytes.toString('latin1');
    for (const chunk of text.split(/(?<=\n)/)) {
      frame += chunk;
      if (frame.length > 4 * 1024 * 1024) throw Error('Oversize system pair envelope');
      if (frame.endsWith('\n')) {
        let value: unknown;
        try { value = JSON.parse(Buffer.from(frame, 'latin1').toString('utf8')); }
        catch { throw Error('Invalid system pair envelope'); }
        yield value;
        frame = '';
      }
    }
  }
  if (frame) throw Error('Incomplete system pair envelope');
}

export async function servePairWorker() {
  const input = pairFrames(process.stdin);
  const first = await input.next();
  if (first.done) throw Error('A system pair task is required');
  let sequence = 0;
  await executePairTask(first.value as PairTask, async request => {
    process.stdout.write(JSON.stringify({ sequence: ++sequence, request }) + '\n');
    const response = await input.next();
    const reply = response.value as { sequence: number; result?: PairReply; failed?: boolean };
    if (response.done || reply?.sequence !== sequence) throw new RuntimeObservationUnconfirmed('System pair operator disconnected');
    if (reply.failed) throw Error('System pair operator declined the reviewed action');
    if (reply.result === undefined) throw new RuntimeObservationUnconfirmed('Missing system pair acknowledgement');
    return reply.result;
  });
}
