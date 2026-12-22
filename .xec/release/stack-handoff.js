import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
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
export async function reviewSwitch(projects, profile, current, next, recovery, pipelines, transition) {
  let admission, rehearsedManifest;
  try { admission = await admittedDeployment(projects, profile, next, recovery, transition); }
  catch (error) {
    if (transition || recovery || error.migrationHistory?.kind !== 'added-migrations' || !pipelines) throw error;
    // A previous qualification for exactly these bytes may already exist.
    // The workspace index is a hint only. The controller reopens the native
    // proof and every immutable source before it authorizes a switch.
    const { project, stack, nodeId } = profile;
    const { runs } = await pipelines.listWorkspace({ project, stack, activityOnly: true, limit: 100 });
    const matches = runs.filter(({ status, activity: a }) => status === 'success' && a?.kind === 'rehearsal' &&
      a.project === project && a.stack === stack && a.nodeId === nodeId && a.releaseId === next.release &&
      a.manifestSha256 === next.manifestSha256 && hash(a.recoveryManifestSha256));
    if (!matches.length || matches.some(({ activity: a }) => typeof a.probeCommit !== 'string' ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(a.probeCommit)) ||
        new Set(matches.map(({ activity: a }) =>
          a.recoveryReleaseId + '/' + a.recoveryManifestSha256 + '/' + a.probeCommit)).size !== 1) throw error;
    const [run] = matches;
    rehearsedManifest = run.activity.recoveryManifestSha256;
    recovery = { release: run.activity.recoveryReleaseId, runId: run.id, probeCommit: run.activity.probeCommit };
    admission = await admittedDeployment(projects, profile, next, recovery);
  }
  const { plan, phase } = admission;
  if (phase !== 'planned' || !hash(plan.stop?.digest) || plan.recoveryOf || plan.rollback.release === next.release)
    throw Error('Unexpected existing deployment or missing stop proof');
  let fallback = current;
  if (recovery) {
    if (plan.rollback.release === current.release || !matches(current, plan.postWriteRecovery?.incumbent) ||
        !hash(plan.postWriteRecovery.proofDigest))
      throw Error('Unexpected recovery proof or incumbent');
    fallback = await pinnedSource(projects, profile, plan.rollback);
    if (rehearsedManifest && fallback.manifestSha256 !== rehearsedManifest)
      throw Error('Prepared return manifest differs from the successful rehearsal');
  } else if (plan.postWriteRecovery || !matches(current, plan.rollback)) {
    throw Error('The return path must be the verified serving release');
  }
  return { review: plan.digest, stop: plan.stop.digest, target: identity(next), fallback: identity(fallback),
    ...preservationFor(plan, transition),
    ...(recovery && { recovery }) };
}

function preservationFor(plan, transition) {
  const p = plan.preservation;
  if (!transition && !p) return {};
  if (!transition || !p || plan.postWriteRecovery || p.forward === p.rollback ||
      ![p.sourcePlacement, p.owner, p.inventory, p.infrastructure, p.forward, p.rollback].every(hash))
    throw Error('Missing or incompatible infrastructure preservation proof');
  // A keep-containers review still stops applications. Never reinterpret
  // its receipt as permission for a traffic switch.
  if (transition === 'seamless') {
    if (p.mode !== 'overlap' || p.continuity !== 'uninterrupted' || !hash(p.previousRoute) ||
        !hash(p.nextRoute) || p.previousRoute === p.nextRoute || !hash(p.workerFence) ||
        !Array.isArray(plan.stop.applications) || plan.stop.applications.length !== 0 ||
        !Array.isArray(plan.stop.containers) || plan.stop.containers.length !== 0)
      throw Error('Controller has not admitted overlapping generations. The serving release is unchanged');
  } else if (transition !== 'preserve' || p.mode !== 'applications-only' || p.continuity !== 'interrupted') {
    throw Error('Unexpected preservation mode');
  }
  return { transition, preservation: p };
}

function owns(op, intent, profile) {
  return op?.review === intent.review && op.nodeId === profile.nodeId && op.release === intent.target.release &&
    op.rollbackRelease === intent.fallback.release;
}

function refusedBeforeLaunch(info, intent, profile, target) {
  const op = info.deploymentOperation;
  if (!owns(op, intent, profile) || !op.startRefusal) return false;
  const stop = info.stopOperation;
  if (intent.transition || intent.returnOf || !op.stopId || info.launchConfirmation ||
      stop?.id !== op.stopId || stop.phase !== 'stopped' || stop.deploymentReview !== intent.review ||
      !stop.intentCommitted || !stop.completedAt || stop.keepInfrastructure || stop.supersededAt ||
      op.manifestSha256 !== target.manifestSha256 || info.selectedRelease?.id !== target.release ||
      info.selectedRelease.manifestSha256 !== target.manifestSha256 ||
      op.recoveryRunId !== intent.recovery?.runId ||
      !(op.phase === 'starting' && op.startRefusal === 'frontend' ||
        op.phase === 'selected' && op.startRefusal === 'installation'))
    throw Error('Conflicting pre-launch refusal. Inspect the recorded deployment');
  return { stopId: op.stopId, reason: op.startRefusal, completedAt: stop.completedAt };
}

function completeObservation(info, launch, target) {
  if (!info.apps.length || info.apps.length !== launch.apps.length ||
      new Set(info.apps.map(app => app.name)).size !== info.apps.length ||
      !info.apps.every(app => app.generation && app.release?.launchId === app.generation &&
        Number.isSafeInteger(app.pid) && app.pid > 0 && launch.apps.some(a => a.name === app.name && a.generation === app.generation &&
        a.pid === app.pid) && app.release?.state === 'confirmed' && app.release.releaseId === target.release &&
        app.release.manifestSha256 === target.manifestSha256 && app.status === 'online'))
    throw Error('The observed processes no longer match the accepted launch');
  const samples = info.health?.apps ?? [];
  return samples.length === info.apps.length && new Set(samples.map(s => s.name)).size === info.apps.length &&
    info.apps.every(a => samples.some(s => s.name === a.name && s.status === a.health && (!launch.node || s.node === launch.node)));
}

function unhealthy(info) {
  return info.infrastructure?.ready === true && info.health?.status === 'unhealthy'
    ? info.apps.filter(a => a.health === 'unhealthy').map(a => a.name) : [];
}

function requireFailedLaunch(info, failure, intent, profile, target) {
  const op = info.deploymentOperation;
  if (!owns(op, intent, profile) || op.phase !== 'confirmed' || op.manifestSha256 !== target.manifestSha256 ||
      (intent.recovery && op.recoveryRunId !== intent.recovery.runId) ||
      info.selectedRelease?.id !== target.release || info.selectedRelease.manifestSha256 !== target.manifestSha256 ||
      !isDeepStrictEqual(failure.launch, info.launchConfirmation) ||
      !(Date.parse(info.health?.observedAt) >= failure.stamp) || !completeObservation(info, failure.launch, target) ||
      !unhealthy(info).some(name => failure.failed.includes(name)))
    throw Error('The failed generation is no longer unhealthy or its health evidence changed');
}

// A failed read, repeated cached data and a warning are not proof of a failed
// application. Require consecutive fresh answers for the same frozen launch.
async function settle(projects, profile, intent, target, initial, wait) {
  const { project, stack, nodeId } = profile;
  const monitor = intent.transition || intent.recovery || intent.postWriteReturn;
  let info = initial, healthy = 0, failures = new Map();
  const launch = initial.launchConfirmation;
  let last = Date.parse(launch?.observedAt ?? launch?.confirmedAt);
  for (let i = 0; i <= 12; i++) {
    const op = info.deploymentOperation;
    if (!owns(op, intent, profile) || op.phase !== 'confirmed' || op.manifestSha256 !== target.manifestSha256 ||
        (intent.recovery && op.recoveryRunId !== intent.recovery.runId) ||
        info.selectedRelease?.id !== target.release || info.selectedRelease.manifestSha256 !== target.manifestSha256 ||
        !launch || !isDeepStrictEqual(info.launchConfirmation, launch) || launch.id !== target.release ||
        launch.manifestSha256 !== target.manifestSha256 || launch.nodeId !== nodeId)
      throw Error('Deployment changed during verification');
    const running = runningRelease(info, target, nodeId);
    if (!monitor && running.confirmed) return { running };
    const stamp = Date.parse(info.health?.observedAt);
    if (monitor && Number.isFinite(stamp) && stamp - last >= 5000) {
      last = stamp;
      const complete = completeObservation(info, launch, target);
      healthy = complete && running.confirmed && info.health.status === 'healthy' ? healthy + 1 : 0;
      if (healthy >= 3) return { running };
      failures = new Map((complete ? unhealthy(info) : []).map(name => [name, 1 + (failures.get(name) ?? 0)]));
      const failed = [...failures.keys()].filter(name => failures.get(name) >= 3);
      if (!intent.returnOf && failed.length) return { failure: { launch, stamp, failed } };
    }
    if (i === 12) break;
    await wait();
    info = await projects.getStack({ project, stack });
  }
  throw Error('Insufficient stable health evidence. Retaining the controller confirmation');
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
      ...(!intent.transition && { observeRefusal: true }),
      ...(intent.transition && { infrastructure: intent.transition }),
      ...(intent.recovery && { recovery: intent.recovery }) });
  };
  let lastError, failure, refusal;
  for (let attempt = 0; attempt < 4; attempt++) {
    const info = await projects.getStack(scope);
    refusal = refusedBeforeLaunch(info, intent, profile, target);
    if (refusal) break;
    if (owns(info.deploymentOperation, intent, profile) && info.deploymentOperation.phase === 'confirmed') {
      const result = await settle(projects, profile, intent, target, info, wait);
      const { running } = result;
      if (running) return { running, receipt: target, rolledBack: !!intent.returnOf };
      failure = result.failure;
      break;
    }
    // The initial caller has just obtained the complete controller admission.
    // After interruption, re-read the exact stored operation before continuing.
    if (!options.admitted || attempt > 0) {
      const { plan, phase } = await admittedDeployment(projects, profile, target, intent.recovery, intent.transition);
      if (intent.transition && owns(info.deploymentOperation, intent, profile) &&
          info.deploymentOperation.phase === 'starting' && !['starting', 'confirmed'].includes(phase))
        throw Error('The controller did not retain its submitted start');
      if (plan.digest !== intent.review || plan.stop?.digest !== intent.stop ||
          !isDeepStrictEqual(preservationFor(plan, intent.transition).preservation, intent.preservation) ||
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
    refusal = refusedBeforeLaunch(after, intent, profile, target);
    if (refusal) break;
    if (op.phase === 'confirmed') {
      const result = await settle(projects, profile, intent, target, after, wait);
      const { running } = result;
      if (running) return { running, receipt: target, rolledBack: !!intent.returnOf };
      failure = result.failure;
      break;
    }
    await wait();
  }
  const latest = await projects.getStack(scope);
  const op = latest.deploymentOperation;
  if (intent.returnOf) throw lastError ?? Error('Cannot reverse a return');
  const observed = refusedBeforeLaunch(latest, intent, profile, target);
  if (refusal && !isDeepStrictEqual(refusal, observed)) throw Error('The recorded refusal changed before return');
  if (failure) requireFailedLaunch(latest, failure, intent, profile, target);
  else if (!observed &&
      (!owns(op, intent, profile) || op.phase !== 'starting' || op.manifestSha256 !== target.manifestSha256 ||
       op.recoveryRunId !== intent.recovery?.runId ||
       latest.selectedRelease?.id !== target.release || latest.selectedRelease.manifestSha256 !== target.manifestSha256))
    throw lastError ?? Error('Cannot prove a failed launch owned by this operation');
  const fallback = await pinnedSource(projects, profile, intent.fallback);
  const { plan, phase } = await admittedDeployment(projects, profile, fallback, undefined, intent.transition);
  if (phase !== 'planned' || (plan.recoveryOf !== intent.review && (!failure || plan.recoveryOf !== undefined)) || !matches(target, plan.rollback) ||
      plan.postWriteRecovery || !hash(plan.stop?.digest)) throw Error('No verified return from this failed launch');
  const reverseProof = preservationFor(plan, intent.transition);
  const previous = intent.preservation, back = reverseProof.preservation;
  if (previous && (previous.owner !== back.owner || previous.inventory !== back.inventory ||
      previous.infrastructure !== back.infrastructure || previous.forward !== back.rollback || previous.rollback !== back.forward ||
      previous.nextRoute !== back.previousRoute || previous.previousRoute !== back.nextRoute))
    throw Error('The return no longer matches the reviewed owner, infrastructure or release pair');
  // A fresh review can outlast a transient incident.
  if (failure && intent.recovery) requireFailedLaunch(await projects.getStack(scope), failure, intent, profile, target);
  if (observed && !isDeepStrictEqual(observed, refusedBeforeLaunch(await projects.getStack(scope), intent, profile, target)))
    throw Error('The recorded refusal changed during return review');
  // Carry the observation policy through a restart without submitting the
  // forward migration authority as part of the return request.
  const reverse = { review: plan.digest, stop: plan.stop.digest, target: intent.fallback,
    ...(intent.recovery && { postWriteReturn: true }),
    fallback: intent.target, returnOf: intent.review, ...reverseProof };
  await save(reverse);
  return handoff(profile, projects, reverse, save, progress, { ...options, admitted: fallback });
}
