import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { getExecutionSignal } from '@xec-sh/core';
import { reverseLuaPair } from '../../apps/omnitron/src/infrastructure/gateway-lua-pair.ts';
import { admittedDeployment, matchesLaunchProcess, matchesLaunchRelease, preservationFor, runningRelease, verifiedPreparation } from './stack.js';

const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const identity = receipt => ({ release: receipt.release, prepared: receipt.digest });
const matches = (source, ref) => source.release === ref?.release && source.digest === ref.prepared;

// Netron reports a lost in-flight call as TransportLostError (503), not
// permission to send the request again. An application 503 is not equivalent.
function transportFailure(error) {
  let transient = false;
  for (let depth = 0; error && typeof error === 'object'; error = error.cause) {
    if (++depth > 8 || error.name === 'AbortError') return false;
    const { code, name } = error;
    if (code == null) continue;
    if ([408, 'REQUEST_TIMEOUT', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE'].includes(code) ||
        ([503, 'SERVICE_UNAVAILABLE'].includes(code) && ['TransportLostError', 'TransportError'].includes(name)))
      transient = true;
    else return false;
  }
  return transient;
}

// Bound the caller's wait without treating cancellation as a remote refusal.
// The original call can still settle, so a write must be reconciled by ID.
async function awaitReply(call, signal, remaining, expired) {
  signal?.throwIfAborted();
  if (remaining <= 0) throw expired();
  let timer, cancel;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(expired()), remaining);
      cancel = () => reject(signal.reason);
      signal?.addEventListener('abort', cancel, { once: true });
    });
    return await Promise.race([call(), timeout]);
  } finally {
    clearTimeout(timer);
    if (cancel) signal?.removeEventListener('abort', cancel);
  }
}

// Only pass observations here. Retained daemon service handles resolve the
// current peer on each invocation. Never repeat a Pipeline, Files or deploy RPC.
export async function readDeployment(query, { progress, signal, wait = delay => sleep(delay, undefined, { signal }),
  now = () => performance.now(), verify, until = Infinity }, interrupted) {
  // The daemon client also serves long-running builds. A first observation
  // must not inherit the builder's one-hour timeout or ignore cancellation.
  const started = now();
  const first = Math.min(started + 180_000, until);
  const deadline = Math.min(started + 30_000, until);
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      const remaining = (attempt ? deadline : first) - now();
      return await awaitReply(query, signal, remaining, () => Error('Deployment observation deadline expired'));
    } catch (error) {
      signal?.throwIfAborted();
      const delay = 2000 * 2 ** attempt;
      if (attempt >= 3 || !transportFailure(error) || now() + delay >= deadline) throw error;
      interrupted?.();
      progress({ phase: 'reconnect', attempt: attempt + 1 });
      await wait(delay);
      signal?.throwIfAborted();
      await verify?.();
    }
  }
}

export async function pinnedSource(projects, profile, ref) {
  const { receipt } = await verifiedPreparation(projects, profile, ref.release, ref.luaPreparation);
  if (!matches(receipt, ref)) throw Error('The original prepared source changed');
  return receipt;
}

export function requireServing(info, receipt, profile) {
  const running = runningRelease(info, receipt, profile.nodeId);
  const op = info.deploymentOperation;
  if (!running.confirmed || (info.status !== undefined && info.status !== 'running') ||
      (info.health && info.health.status !== 'healthy') || (op && (op.phase !== 'confirmed' || op.error || op.startRefusal)))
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
  if (phase !== 'planned' || !hash(plan.stop?.digest) || plan.recoveryOf !== undefined || plan.reuseStopId !== undefined || plan.rollback.release === next.release)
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
    ...(admission.dispatch && { dispatch: admission.dispatch }),
    ...(transition && { plan }),
    ...preservationFor(plan, transition),
    ...(recovery && { recovery }) };
}

function reversedInfrastructure(previous, back) {
  const outbound = previous.gatewayLua, inbound = back.gatewayLua;
  // preservationFor has bound this refusal to the original review and stop.
  if (back.unchangedGateway !== undefined)
    return outbound?.previousInfrastructure === back.infrastructure;
  if (!reverseLuaPair(outbound, inbound) || (outbound && (outbound.previousInfrastructure !== back.infrastructure ||
      inbound.previousInfrastructure !== previous.infrastructure))) return false;
  const a = previous.direct, b = back.direct;
  if (!a || !b)
    return a === undefined && b === undefined && (outbound !== undefined || previous.infrastructure === back.infrastructure);
  return a.link === b.link && a.sourceGeneration !== b.sourceGeneration && a.previous === b.digest && a.digest === b.previous &&
    a.sourceTree === b.targetTree && a.targetTree === b.sourceTree &&
    a.previousInfrastructure === back.infrastructure && b.previousInfrastructure === previous.infrastructure;
}

function owns(op, intent, profile) {
  return op?.review === intent.review && op.nodeId === profile.nodeId && op.release === intent.target.release &&
    op.rollbackRelease === intent.fallback.release;
}

function refusedBeforeLaunch(info, intent, profile, target) {
  const op = info.deploymentOperation;
  if (!owns(op, intent, profile) || !op.startRefusal) return false;
  const stop = info.stopOperation;
  const kept = intent.transition === 'preserve';
  const gateway = op.startRefusal === 'gateway';
  if ((intent.transition && (!kept || (!gateway && op.startRefusal !== 'installation'))) ||
      (gateway && (!kept || intent.plan?.digest !== intent.review || !intent.preservation?.gatewayLua ||
        !isDeepStrictEqual(intent.plan.preservation, intent.preservation) || intent.recovery)) ||
      intent.returnOf || !op.stopId || info.launchConfirmation ||
      stop?.id !== op.stopId || stop.phase !== 'stopped' || stop.deploymentReview !== intent.review ||
      op.error || stop.error || stop.intentCommitted !== true || !stop.completedAt || stop.keepInfrastructure !== (kept ? true : undefined) || stop.supersededAt || stop.returnedFrom ||
      op.manifestSha256 !== target.manifestSha256 || info.selectedRelease?.id !== target.release ||
      info.selectedRelease.manifestSha256 !== target.manifestSha256 ||
      op.recoveryRunId !== intent.recovery?.runId ||
      !(op.phase === 'starting' && op.startRefusal === 'frontend' ||
        op.phase === 'selected' && (op.startRefusal === 'installation' || gateway)))
    throw Error('Conflicting pre-launch refusal. Inspect the recorded deployment');
  return { stopId: op.stopId, reason: op.startRefusal, completedAt: stop.completedAt };
}

function completeObservation(info, launch, target) {
  if (!info.apps.length || info.apps.length !== launch.apps.length ||
      new Set(info.apps.map(app => app.name)).size !== info.apps.length ||
      !info.apps.every(app => app.generation && app.release?.launchId === app.generation &&
        launch.apps.some(a => matchesLaunchProcess(info, app, a)) &&
        matchesLaunchRelease(app, target.release, target.manifestSha256) && app.status === 'online'))
    throw Error('The observed processes no longer match the accepted launch');
  const samples = info.health?.apps ?? [];
  return samples.length === info.apps.length && new Set(samples.map(s => s.name)).size === info.apps.length &&
    info.apps.every(a => samples.some(s => s.name === a.name && s.status === a.health && (!launch.node || s.node === launch.node)));
}

// A new stack read can repeat the same heartbeat. Count only increasing
// measurements of a single named probe in an unchanged launch.
function failedMeasurements(info) {
  const measurements = new Map();
  if (info.infrastructure?.ready !== true || info.health?.status !== 'unhealthy') return measurements;
  const launch = info.launchConfirmation;
  const launchedAt = Date.parse(launch?.observedAt ?? launch?.confirmedAt);
  const observed = Date.parse(info.health.observedAt);
  if (!Number.isFinite(launchedAt) || !Number.isFinite(observed)) return measurements;
  for (const app of info.health.apps) {
    if (app.status !== 'unhealthy' || !Array.isArray(app.failedProbes)) continue;
    for (const item of app.failedProbes) {
      const { probe, measuredAt } = item ?? {};
      if (typeof probe !== 'string' || !probe.trim()) continue;
      const key = JSON.stringify([app.name, probe]);
      measurements.set(key, measurements.has(key) || !Number.isSafeInteger(measuredAt) ||
        measuredAt <= 0 || measuredAt < launchedAt || measuredAt > observed ? null : measuredAt);
    }
  }
  return measurements;
}

// An offline app yields no failed probe. Accept only a positive observation of
// the same crashed handle on the pinned owner. An absent process, an explicit
// stop or a surviving child does not establish this condition.
function launchSample(info, launch, target) {
  if (!info.apps.some(app => app.status === 'crashed')) {
    const complete = completeObservation(info, launch, target);
    return { complete, stamp: Date.parse(info.health?.observedAt),
      measurements: complete ? failedMeasurements(info) : new Map() };
  }
  const [owner] = info.placements ?? [];
  const stop = info.stopOperation, op = info.deploymentOperation;
  const reject = () => { throw Error('The owner did not confirm a crash of the accepted launch'); };
  if (info.type !== 'remote' || info.status !== 'degraded' || !launch.node || info.placements?.length !== 1 || owner?.nodeKey !== launch.node ||
      owner.appsObserved !== true || owner.infrastructureObserved !== true || owner.errors?.length !== 0 ||
      owner.infrastructure?.ready !== true || info.infrastructure?.ready !== true ||
      !op.stopId || stop?.id !== op.stopId || stop.deploymentReview !== op.review || stop.phase !== 'stopped' ||
      !stop.completedAt || stop.intentCommitted !== true || stop.error || !['not-running', 'unhealthy'].includes(info.health?.status) ||
      [owner.apps, info.health.apps, launch.apps].some(rows => rows?.length !== info.apps.length) ||
      new Set(info.apps.map(a => a.name)).size !== info.apps.length) reject();
  const crashed = [];
  for (const app of info.apps) {
    const original = launch.apps.find(a => a.name === app.name);
    const row = owner.apps.find(a => a.name === app.name), process = row?.process;
    const sample = info.health.apps.find(a => a.name === app.name && a.node === launch.node);
    if (!app.generation || !app.handleKey || original?.generation !== app.generation || original.handle !== app.handleKey ||
        row?.expected !== true || process?.name !== app.handleKey || process.generation !== app.generation ||
        process.status !== app.status || process.pid !== app.pid || !isDeepStrictEqual(process.release, app.release) ||
        app.release?.launchId !== app.generation || !matchesLaunchRelease(app, target.release, target.manifestSha256) ||
        !sample || sample.status !== app.health) reject();
    if (app.status === 'online' && app.health === 'healthy' && matchesLaunchProcess(info, app, original)) continue;
    if (app.status !== 'crashed' || app.pid !== null || app.health !== 'not-running' ||
        !Number.isSafeInteger(process.restarts) || process.restarts < 0 || process.restarts !== app.restarts ||
        process.processes?.some(p => p.pid !== null || !['stopped', 'errored', 'crashed'].includes(p.status))) reject();
    crashed.push([app.name, app.generation, app.restarts]);
  }
  const stamp = Date.parse(owner.observedAt);
  if (!(stamp > Date.parse(launch.confirmedAt))) reject();
  const key = JSON.stringify(['owner-crash', op.stopId, crashed]);
  return { complete: true, crashed: true, stamp, measurements: new Map([[key, stamp]]) };
}

function requireFailedLaunch(info, failure, intent, profile, target) {
  const op = info.deploymentOperation;
  if (!owns(op, intent, profile) || op.phase !== 'confirmed' || op.error || op.startRefusal || op.manifestSha256 !== target.manifestSha256 ||
      op.recoveryRunId !== intent.recovery?.runId || op.stopId !== failure.stopId ||
      !isDeepStrictEqual(failure.runtimeScope, info.runtimeScope) ||
      info.selectedRelease?.id !== target.release || info.selectedRelease.manifestSha256 !== target.manifestSha256 ||
      !isDeepStrictEqual(failure.launch, info.launchConfirmation))
    throw Error('The failed generation is no longer unhealthy or its health evidence changed');
  const { stamp, measurements, complete, crashed } = launchSample(info, failure.launch, target);
  if (!complete || crashed !== failure.crashed || !(stamp >= failure.stamp) ||
      !failure.failed.some(({ key, measuredAt, count }) => count >= 3 && measurements.get(key) >= measuredAt))
    throw Error('The failed generation is no longer unhealthy or its health evidence changed');
}

// A failed read, repeated cached data and a warning are not proof of a failed
// application. Require consecutive fresh answers for the same frozen launch.
async function settle(observe, profile, intent, target, initial, wait, now) {
  const { nodeId } = profile;
  let info = initial, healthy = 0, failures = new Map();
  const launch = initial.launchConfirmation;
  let last = Date.parse(launch?.observedAt ?? launch?.confirmedAt);
  const deadline = now() + 180_000;
  for (let i = 0; i <= 36 && now() <= deadline; i++) {
    const op = info.deploymentOperation;
    if (!owns(op, intent, profile) || op.phase !== 'confirmed' || op.error || op.startRefusal ||
        !isDeepStrictEqual(info.runtimeScope, initial.runtimeScope) || op.manifestSha256 !== target.manifestSha256 ||
        op.recoveryRunId !== intent.recovery?.runId || op.stopId !== initial.deploymentOperation.stopId ||
        info.selectedRelease?.id !== target.release || info.selectedRelease.manifestSha256 !== target.manifestSha256 ||
        !launch || !isDeepStrictEqual(info.launchConfirmation, launch) || launch.id !== target.release ||
        launch.manifestSha256 !== target.manifestSha256 || launch.nodeId !== nodeId)
      throw Error('Deployment changed during verification');
    // Check identity and completeness even on a cached or early reading.
    // Only the increment of a streak depends on the sampling interval.
    const { complete, stamp, measurements, crashed } = launchSample(info, launch, target);
    if (crashed && intent.transition === 'seamless') throw Error('A live handoff cannot reverse a partial allocation');
    const running = runningRelease(info, target, nodeId);
    // A full stop with unchanged migrations needs the same stability window
    // as a preserved update. The first healthy reading may precede a failure.
    if (Number.isFinite(stamp) && stamp - last >= 5000) {
      last = stamp;
      healthy = complete && running.confirmed && info.health.status === 'healthy' ? healthy + 1 : 0;
      if (healthy >= 3) return { running };
      const next = new Map();
      for (const [key, measuredAt] of measurements) {
        const prior = failures.get(key);
        if (measuredAt === null) continue;
        if (!prior) next.set(key, { key, measuredAt, count: 1 });
        else if (measuredAt > prior.measuredAt) next.set(key, { key, measuredAt, count: prior.count + 1 });
        else if (measuredAt === prior.measuredAt) next.set(key, prior);
      }
      failures = next;
      const failed = [...failures.values()].filter(item => item.count >= 3);
      if (!intent.returnOf && failed.length) return { failure: { launch, stamp, failed,
        runtimeScope: info.runtimeScope, stopId: op.stopId, ...(crashed && { crashed }) } };
    } else {
      if (!complete || !running.confirmed || !Number.isFinite(stamp) || stamp < last || info.health.status !== 'healthy') healthy = 0;
      if (!complete || !Number.isFinite(stamp) || stamp < last) failures.clear();
      else {
        for (const [key, prior] of failures) if (!(measurements.get(key) >= prior.measuredAt)) failures.delete(key);
      }
    }
    if (i === 36 || now() >= deadline) break;
    await wait();
    if (now() > deadline) break;
    info = await observe(deadline, () => {
      // A gap cannot connect two streaks of successes or failures.
      healthy = 0;
      failures.clear();
    });
  }
  throw Error('Insufficient stable health evidence. Retaining the controller confirmation');
}

// The return replaces the previous operation in the owner journal. Capture
// only the facts needed to audit it, in the same durable write as the return.
// No process arguments, environment, health messages or node connections.
const pick = (value, names) => value && Object.fromEntries(names.split(' ')
  .filter(name => value[name] !== undefined).map(name => [name, value[name]]));

function processEvidence(app) {
  return app && {
    ...pick(app, 'name handleKey status pid generation'),
    release: app.release && {
      ...pick(app.release, 'state releaseId launchId manifestSha256 artifactSha256 treeSha256'),
      consumer: pick(app.release.consumer, 'app releaseId manifestSha256'),
    },
    processes: app.processes?.map(child => pick(child, 'status pid')),
  };
}

function infrastructureEvidence(info) {
  return info && {
    ready: info.ready, preservationIssues: info.preservationIssues?.map(() => true),
    services: Object.fromEntries(Object.entries(info.services ?? {}).map(([name, item]) =>
      [name, pick(item, 'service containerName nodeKey status nativeStatus health containerId image')])),
  };
}

function returnStatus(info) {
  const { stopOperation: stop, deploymentOperation: operation } = info;
  return {
    ...pick(info, 'name status infrastructureMode'),
    runtimeScope: pick(info.runtimeScope, 'project stack'),
    selectedRelease: pick(info.selectedRelease, 'id manifestSha256'),
    deploymentOperation: pick(operation, 'review phase nodeId release rollbackRelease recoveryRunId stopId startRefusal manifestSha256'),
    stopOperation: stop && {
      ...pick(stop, 'id phase deploymentReview returnedFrom retainedDatabaseSha256 keepInfrastructure intentCommitted supersededAt startedAt completedAt'),
      backupWindow: pick(stop.backupWindow, 'id target expiresAt'),
      nodes: stop.nodes?.map(node => ({
        ...pick(node, 'node nodeId outcome operationId observedAt definition retainedInventory'),
        execution: pick(node.execution, 'project stack revision'),
        authority: pick(node.authority, 'clusterId nodeId epoch'),
      })),
    },
    apps: info.apps?.map(processEvidence),
    infrastructure: infrastructureEvidence(info.infrastructure),
    placements: info.placements?.map(node => ({
      ...pick(node, 'nodeKey observedAt appsObserved infrastructureObserved'),
      errors: node.errors?.map(() => true),
      apps: node.apps?.map(app => ({ name: app.name, expected: app.expected, process: processEvidence(app.process) })),
      infrastructure: infrastructureEvidence(node.infrastructure),
    })),
  };
}

// Revalidate before the first reverse dispatch, including a resume after
// save(). Once the reverse owns the placement its own journal takes over.
function requireReturnCause(info, intent, profile) {
  const { cause } = intent;
  if (!cause || !hash(cause.manifestSha256) || (cause.plan && cause.plan.digest !== intent.returnOf))
    throw Error('Missing return evidence. Inspect the recorded deployment');
  const forward = { review: intent.returnOf, transition: intent.transition, target: intent.fallback, fallback: intent.target,
    plan: cause.plan, preservation: cause.plan?.preservation,
    recovery: cause.recoveryRunId ? { runId: cause.recoveryRunId } : undefined };
  const target = { release: forward.target.release, manifestSha256: cause.manifestSha256 };
  if (cause.failure) return requireFailedLaunch(info, cause.failure, forward, profile, target);
  if (cause.refusal) {
    if (!isDeepStrictEqual(cause.refusal, refusedBeforeLaunch(info, forward, profile, target)))
      throw Error('The recorded refusal changed before return');
    return;
  }
  // Only the owner can classify a partial start through a bound recovery
  // review. A lost acknowledgement in isolation grants no such authority.
  const op = info.deploymentOperation;
  if (cause.partial !== true || intent.plan?.recoveryOf !== intent.returnOf || !owns(op, forward, profile) ||
      op.phase !== 'starting' || op.startRefusal || op.recoveryRunId !== cause.recoveryRunId ||
      info.launchConfirmation || op.manifestSha256 !== target.manifestSha256 ||
      info.selectedRelease?.id !== target.release || info.selectedRelease.manifestSha256 !== target.manifestSha256)
    throw Error('The owner no longer confirms the partial launch');
}

function placementIdentity(info) {
  return structuredClone({
    runtimeScope: pick(info.runtimeScope, 'project stack'),
    ready: info.infrastructure?.ready, health: info.health?.status,
    selection: info.selectedRelease, launch: info.launchConfirmation,
    stop: pick(info.stopOperation, 'id phase deploymentReview supersededAt'),
    operation: info.deploymentOperation,
    apps: info.apps?.map(app => pick(app, 'name status pid generation health')),
  });
}

// A controller acknowledgement can be lost after any phase. Reuse only the
// original review; its native journal joins in-flight work, and observes a
// submitted start without starting it twice.
export async function handoff(profile, projects, intent, save, progress, options = {}) {
  const { project, stack } = profile;
  const scope = { project, stack };
  const signal = getExecutionSignal();
  const wait = options.wait ?? ((delay = 5000) => sleep(delay, undefined, { signal }));
  const now = options.now ?? (() => performance.now());
  const read = (query, until, interrupted) => readDeployment(query,
    { progress, signal, wait, now, verify: options.verify, until }, interrupted);
  const observe = (until, interrupted) => read(() => projects.getStack(scope), until, interrupted);
  const target = options.admitted ?? await read(() => pinnedSource(projects, profile, intent.target));
  if (!matches(target, intent.target)) throw Error('Deployment source changed');
  let dispatch, checkpoint;
  const submit = async () => {
    signal?.throwIfAborted();
    progress({ phase: intent.returnOf ? 'rollback' : 'deploy', release: target.release, review: intent.review });
    const request = { ...scope, release: target.release, review: intent.review,
      ...(!intent.transition && { observeRefusal: true }),
      ...(intent.transition && { infrastructure: intent.transition }),
      ...(intent.recovery && { recovery: intent.recovery }) };
    if (dispatch) await projects.dispatchReviewedRelease({ ...request, dispatch });
    else await projects.deployReviewedRelease(request);
  };
  let lastError, failure, refusal, submitted, deadline;
  // After observation alone cannot settle a lost reply, re-open exactly one
  // fenced submission per direction. An unregistered request may compete only
  // for its still-unused counter. A registered request joins the same owner.
  const following = options.follow?.review === intent.review;
  const follow = async registered => {
    if (!checkpoint || following || !transportFailure(lastError)) throw lastError;
    signal?.throwIfAborted();
    await options.verify();
    progress({ phase: 'reconcile-dispatch', review: intent.review, registered });
    return handoff(profile, projects, checkpoint, save, progress, {
      ...options, admitted: undefined, submitted: intent.review, follow: { review: intent.review, registered },
    });
  };
  for (let attempt = 0; ; attempt++) {
    const info = await observe(deadline);
    const owned = owns(info.deploymentOperation, intent, profile);
    if (submitted && !owned) {
      // The first reply may be lost before the operation becomes observable.
      // Wait only while the previous placement is still exactly the same.
      if (transportFailure(lastError) && now() < deadline &&
          isDeepStrictEqual(submitted, placementIdentity(info))) {
        if (attempt >= 4) return follow(false);
        await wait();
        continue;
      }
      throw lastError ?? Error('Another operation owns this placement');
    }
    refusal = refusedBeforeLaunch(info, intent, profile, target);
    if (refusal) break;
    if (owned && (!['stopping', 'stopped', 'selecting', 'selected', 'starting', 'confirmed'].includes(info.deploymentOperation.phase) ||
        info.deploymentOperation.error || info.deploymentOperation.recoveryRunId !== intent.recovery?.runId ||
        (info.deploymentOperation.manifestSha256 !== undefined && info.deploymentOperation.manifestSha256 !== target.manifestSha256)))
      throw Error('The controller reported a failed stop or different release evidence');
    if (owned && info.deploymentOperation.phase === 'confirmed') {
      const result = await settle(observe, profile, intent, target, info, wait, now);
      const { running } = result;
      if (running) return { running, receipt: target, rolledBack: !!intent.returnOf };
      failure = result.failure;
      break;
    }
    // The initial caller has just obtained the complete controller admission.
    // After interruption, re-read the exact stored operation before continuing.
    let eligible = options.admitted && !options.submitted ? intent.dispatch : undefined;
    if (!options.admitted || submitted || (options.submitted && !owned)) {
      const { plan, phase, dispatch: next } = await read(() => admittedDeployment(projects, profile, target, intent.recovery, intent.transition), deadline);
      if (phase === 'planned') eligible = next;
      if (following && !submitted && (owned ? phase !== info.deploymentOperation.phase :
          options.follow.registered || !isDeepStrictEqual(next, intent.dispatch)))
        throw Error('The deployment dispatch changed during reconciliation');
      if (intent.transition && owned &&
          info.deploymentOperation.phase === 'starting' && !['starting', 'confirmed'].includes(phase))
        throw Error('The controller did not retain its submitted start');
      if (plan.digest !== intent.review || plan.stop?.digest !== intent.stop ||
          (intent.returnOf && !owned &&
           (plan.recoveryOf !== intent.plan?.recoveryOf || plan.reuseStopId !== intent.plan?.reuseStopId)) ||
          !isDeepStrictEqual(preservationFor(plan, intent.transition, intent.returnOf ? intent.cause : undefined).preservation, intent.preservation) ||
          plan.rollback.release !== intent.fallback.release || plan.rollback.prepared !== intent.fallback.prepared)
        throw Error('The saved deployment review was superseded');
    }
    if (submitted) {
      if (attempt >= 4) {
        if (transportFailure(lastError)) return follow(true);
        break;
      }
      await wait();
      continue;
    }
    // Re-read the branch after the final admission, immediately before the
    // first mutation. Once the stop is recorded we always finish that operation.
    // Only a controller that fenced the *original* call can authorize
    // continuation without a visible owner. Never infer non-submission
    // from an empty status, elapsed time or a planned check alone.
    const placement = createHash('sha256').update(JSON.stringify(placementIdentity(info))).digest('hex');
    if (!owned && options.submitted && (!eligible || intent.dispatch?.protocol !== 1 ||
        intent.dispatch.review !== intent.review || intent.placement !== placement ||
        ![intent.dispatch.attempt, intent.dispatch.attempt + 1].includes(eligible.attempt))) {
      if (!intent.returnOf) await options.stale?.(attempt);
      throw Error('The submitted deployment is not visible. Retaining its original review');
    }
    if (!owned && intent.dispatch && !eligible)
      throw Error('The controller no longer admits a fenced deployment');
    if (!intent.returnOf && !owned) {
      options.verifyServing?.(info);
      if (options.stale && await options.stale(attempt)) {
        if (options.submitted) throw Error('The submitted deployment is not visible and its branch changed');
        return { superseded: true };
      }
    }
    if (intent.returnOf && !owned) {
      const current = !options.admitted || attempt > 0 ? await observe() : info;
      if (owns(current.deploymentOperation, intent, profile)) {
        if (attempt >= 4) throw Error('The return owner changed repeatedly before dispatch');
        continue;
      }
      requireReturnCause(current, intent, profile);
    }
    // Fence the call before sending. Persist the counter and exact placement
    // so a delayed RPC and its continuation cannot both register.
    submitted = placementIdentity(info);
    signal?.throwIfAborted();
    if (!owned && eligible && intent.dispatch) {
      dispatch = eligible;
      checkpoint = { ...intent, dispatch, placement };
      await save(checkpoint, intent.review);
    } else if (options.submitted) await options.verify();
    else await save(intent, intent.review);
    try {
      await awaitReply(submit, signal, 180_000, () => Object.assign(
        Error('Deployment reply overdue. Retaining the original review for observation.'), { code: 'ETIMEDOUT' }));
    } catch (error) { lastError = error; }
    signal?.throwIfAborted();
    deadline = now() + 30_000;
  }
  const latest = await observe();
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
  const fallback = await read(() => pinnedSource(projects, profile, intent.fallback));
  const { plan, phase, dispatch: returnDispatch } = await read(() => admittedDeployment(projects, profile, fallback, undefined, intent.transition));
  if (phase !== 'planned' || (plan.recoveryOf !== intent.review && (!failure || failure.crashed || plan.recoveryOf !== undefined)) || !matches(target, plan.rollback) ||
      plan.postWriteRecovery || !hash(plan.stop?.digest)) throw Error('No verified return from this failed launch');
  if (plan.reuseStopId !== (observed && intent.transition === 'preserve' ? observed.stopId : undefined))
    throw Error('The return does not match the confirmed application stop');
  const reverseProof = preservationFor(plan, intent.transition, { plan: intent.plan, refusal: observed });
  const previous = intent.preservation, back = reverseProof.preservation;
  if (!!previous !== !!back || previous && (previous.owner !== back.owner || previous.inventory !== back.inventory ||
      !reversedInfrastructure(previous, back) || previous.forward !== back.rollback || previous.rollback !== back.forward ||
      previous.nextRoute !== back.previousRoute || previous.previousRoute !== back.nextRoute))
    throw Error('The return no longer matches the reviewed owner, infrastructure or release pair');
  // A fresh review can outlast a transient incident.
  const current = await observe();
  const cause = { manifestSha256: target.manifestSha256, recoveryRunId: intent.recovery?.runId,
    plan: intent.plan, status: returnStatus(current),
    ...(failure ? { failure } : observed ? { refusal: observed } : { partial: true }) };
  // Keep the forward migration authority out of the return request.
  const reverse = { review: plan.digest, stop: plan.stop.digest, target: intent.fallback, plan, cause,
    ...(returnDispatch && { dispatch: returnDispatch }),
    fallback: intent.target, returnOf: intent.review, ...reverseProof };
  requireReturnCause(current, reverse, profile);
  await save(reverse);
  return handoff(profile, projects, reverse, save, progress, { ...options, submitted: undefined, admitted: fallback });
}
