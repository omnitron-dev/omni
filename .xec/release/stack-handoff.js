import { setTimeout as sleep } from 'node:timers/promises';
import { getExecutionSignal } from '@xec-sh/core';
import { admittedDeployment, runningRelease, verifiedPreparation } from './stack.js';

const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const identity = receipt => ({ release: receipt.release, prepared: receipt.digest });
const matches = (source, ref) => source.release === ref?.release && source.digest === ref.prepared;

export async function pinnedSource(projects, profile, ref) {
  const { receipt } = await verifiedPreparation(projects, profile, ref.release);
  if (!matches(receipt, ref)) throw Error('The original prepared source changed');
  return receipt;
}

export function requireServing(info, receipt, profile) {
  const running = runningRelease(info, receipt, profile.nodeId);
  if (!running.confirmed || (info.deploymentOperation && info.deploymentOperation.phase !== 'confirmed'))
    throw Error('A healthy serving generation is required. A stopped or unrelated deployment will not be restarted');
  return running;
}

// Only the controller can authorize the reverse route. A new schema needs a
// qualified post-write return. Matching release names alone grant no authority.
export async function reviewSwitch(projects, profile, current, next, recovery, pipelines) {
  let admission;
  try { admission = await admittedDeployment(projects, profile, next, recovery); }
  catch (error) {
    if (recovery || error.migrationHistory?.kind !== 'added-migrations' || !pipelines) throw error;
    // A previous qualification for exactly these bytes may already exist.
    // The workspace index is a hint only. The controller reopens the native
    // proof and every immutable source before it authorizes a switch.
    const { project, stack, nodeId } = profile;
    const { runs } = await pipelines.listWorkspace({ project, stack, activityOnly: true, limit: 100 });
    const matches = runs.filter(({ status, activity: a }) => status === 'success' && a?.kind === 'rehearsal' &&
      a.project === project && a.stack === stack && a.nodeId === nodeId && a.releaseId === next.release &&
      a.manifestSha256 === next.manifestSha256 && hash(a.recoveryManifestSha256));
    if (!matches.length || new Set(matches.map(({ activity: a }) =>
      a.recoveryReleaseId + '/' + a.recoveryManifestSha256)).size !== 1) throw error;
    const [run] = matches;
    recovery = { release: run.activity.recoveryReleaseId, runId: run.id, probeCommit: next.commit };
    admission = await admittedDeployment(projects, profile, next, recovery);
  }
  const { plan, phase } = admission;
  if (phase !== 'planned' || !hash(plan.stop?.digest) || plan.recoveryOf || plan.rollback.release === next.release)
    throw Error('Unexpected existing deployment or missing stop proof');
  let fallback = current;
  if (recovery) {
    if (!matches(current, plan.postWriteRecovery?.incumbent) || !hash(plan.postWriteRecovery.proofDigest))
      throw Error('Unexpected recovery proof or incumbent');
    fallback = await pinnedSource(projects, profile, plan.rollback);
  } else if (plan.postWriteRecovery || !matches(current, plan.rollback)) {
    throw Error('The return path must be the verified serving release');
  }
  return { review: plan.digest, stop: plan.stop.digest, target: identity(next), fallback: identity(fallback),
    ...(recovery && { recovery }) };
}

function owns(op, intent, profile) {
  return op?.review === intent.review && op.nodeId === profile.nodeId && op.release === intent.target.release &&
    op.rollbackRelease === intent.fallback.release;
}

// A controller acknowledgement can be lost after any phase. Reuse only the
// original review; its native journal joins in-flight work, and observes a
// submitted start without starting it twice.
export async function handoff(profile, projects, intent, save, progress, options = {}) {
  const { project, stack, nodeId } = profile;
  const scope = { project, stack };
  const signal = getExecutionSignal();
  const wait = options.wait ?? (() => sleep(5000, undefined, { signal }));
  const target = options.admitted ?? await pinnedSource(projects, profile, intent.target);
  if (!matches(target, intent.target)) throw Error('Deployment source changed');
  const submit = async () => {
    signal?.throwIfAborted();
    progress({ phase: intent.returnOf ? 'rollback' : 'deploy', release: target.release, review: intent.review });
    await projects.deployReviewedRelease({ ...scope, release: target.release, review: intent.review,
      ...(intent.recovery && { recovery: intent.recovery }) });
  };
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    const info = await projects.getStack(scope);
    const running = runningRelease(info, target, nodeId);
    if (running.confirmed && owns(info.deploymentOperation, intent, profile) && info.deploymentOperation.phase === 'confirmed')
      return { running, receipt: target, rolledBack: !!intent.returnOf };
    // The initial caller has just obtained the complete controller admission.
    // After interruption, re-read the exact stored operation before continuing.
    if (!options.admitted || attempt > 0) {
      const { plan } = await admittedDeployment(projects, profile, target, intent.recovery);
      if (plan.digest !== intent.review || plan.stop?.digest !== intent.stop ||
          plan.rollback.release !== intent.fallback.release || plan.rollback.prepared !== intent.fallback.prepared)
        throw Error('The saved deployment review was superseded');
    }
    // Re-read the branch after the final admission, immediately before the
    // first mutation. Once the stop is recorded we always finish that operation.
    if (!intent.returnOf && !owns(info.deploymentOperation, intent, profile) && options.stale && await options.stale())
      return { superseded: true };
    try { await submit(); } catch (error) { lastError = error; }
    signal?.throwIfAborted();
    const after = await projects.getStack(scope);
    const op = after.deploymentOperation;
    if (!owns(op, intent, profile)) throw lastError ?? Error('Another operation owns this placement');
    const observed = runningRelease(after, target, nodeId);
    if (observed.confirmed && op.phase === 'confirmed') return { running: observed, receipt: target, rolledBack: !!intent.returnOf };
    if (op.phase === 'confirmed') {
      // A transient health sample after acceptance must not trigger a rollback.
      for (let i = 0; i < 12; i++) {
        await wait();
        const fresh = await projects.getStack(scope);
        if (!owns(fresh.deploymentOperation, intent, profile)) throw Error('Deployment changed during verification');
        const healthy = runningRelease(fresh, target, nodeId);
        if (healthy.confirmed) return { running: healthy, receipt: target, rolledBack: !!intent.returnOf };
      }
      throw Error('Accepted release has not stabilised. Retaining the controller confirmation');
    }
    await wait();
  }
  const latest = await projects.getStack(scope);
  const op = latest.deploymentOperation;
  if (intent.returnOf || !owns(op, intent, profile) || op.phase !== 'starting' || op.manifestSha256 !== target.manifestSha256 ||
      latest.selectedRelease?.id !== target.release || latest.selectedRelease.manifestSha256 !== target.manifestSha256)
    throw lastError ?? Error('Cannot prove a failed launch owned by this operation');
  const fallback = await pinnedSource(projects, profile, intent.fallback);
  const { plan, phase } = await admittedDeployment(projects, profile, fallback);
  if (phase !== 'planned' || plan.recoveryOf !== intent.review || !matches(target, plan.rollback) ||
      plan.postWriteRecovery || !hash(plan.stop?.digest)) throw Error('No verified return from this partial launch');
  const reverse = { review: plan.digest, stop: plan.stop.digest, target: intent.fallback,
    fallback: intent.target, returnOf: intent.review };
  await save(reverse);
  return handoff(profile, projects, reverse, save, progress, { ...options, admitted: fallback });
}
