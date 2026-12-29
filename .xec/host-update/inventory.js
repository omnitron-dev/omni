import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import semver from 'semver';
import { BACKEND_ACTIVITY_COUNTERS } from '../../apps/omnitron/src/shared/dto/backend.ts';
import { validReleaseConsumer } from '../../apps/omnitron/src/shared/release-consumer.ts';

export const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export const component = value => typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const ownerFreshMs = 5000;
const byName = (a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

function unique(items, kind) {
  if (new Set(items).size !== items.length) throw Error('Duplicate ' + kind + ' in the host inventory');
}

function application(app) {
  if (!app || app.processes !== undefined && !Array.isArray(app.processes))
    throw Error('Incomplete application process inventory');
  const { name, generation, pid, instances, critical, release } = app;
  const parts = typeof name === 'string' ? name.split('/') : [];
  if (parts.length !== 3 || !parts.every(component) || !uuid(generation) || !positive(instances) ||
      typeof critical !== 'boolean' || app.status !== 'online')
    throw Error('Expected an online project/stack/app with a stable generation');
  const children = (app.processes ?? []).map(child => {
    if (!child) throw Error('Incomplete child processes for ' + name);
    // Pool entries report the PID of one live member, never a made-up restart count.
    const restarts = child.instances > 1 && child.restarts === null ||
      Number.isSafeInteger(child.restarts) && child.restarts >= 0;
    if (!component(child.name) || !component(child.type) || !positive(child.pid) || child.status !== 'online' ||
        !positive(child.instances) || child.instances !== child.declaredInstances ||
        !restarts)
      throw Error('Incomplete child processes for ' + name);
    return { name: child.name, type: child.type, pid: child.pid, instances: child.instances,
      restarts: child.restarts, sampled: child.instances > 1 };
  }).sort(byName);
  unique(children.map(child => child.name), 'child process');
  unique(children.map(child => child.pid), 'child PID');
  if (!['classic', 'bootstrap'].includes(app.mode) || app.mode === 'bootstrap' && !children.length ||
      !(positive(pid) || pid === null && children.length) || !Number.isSafeInteger(app.restarts) || app.restarts < 0)
    throw Error('Missing process evidence for ' + name);
  let origin = { state: 'unreported' };
  if (release?.state === 'confirmed') {
    if (!component(release.releaseId) || !digest(release.manifestSha256) || !digest(release.artifactSha256) ||
        !digest(release.treeSha256) || release.launchId !== generation)
      throw Error('Release evidence does not match the serving generation of ' + name);
    const { consumer } = release;
    if (consumer !== undefined && !validReleaseConsumer(consumer, name))
      throw Error('Invalid release consumer for ' + name);
    origin = { state: 'confirmed', releaseId: release.releaseId, manifestSha256: release.manifestSha256,
      artifactSha256: release.artifactSha256, treeSha256: release.treeSha256,
      ...(consumer && { consumer: { app: consumer.app, releaseId: consumer.releaseId, manifestSha256: consumer.manifestSha256 } }) };
  } else if (release?.state !== 'unreported') throw Error('Unverified installed release for ' + name);
  return { name, generation, pid, instances, critical, mode: app.mode, restarts: app.restarts, children, origin };
}

/** A pending certificate is a refusal, never a usable plan. The observer
 * can compare subsequent identities without exposing the unfinished sample. */
export class HostRecoveryPending extends Error {
  #sample;
  constructor(sample) {
    super('Waiting for the recovery certificate of the observed Linux service pair');
    this.#sample = sample;
  }
  matches(next) {
    return isDeepStrictEqual(this.#sample, next instanceof HostRecoveryPending ? next.#sample : next);
  }
}

/** Public status is a PID sample. Multi-worker pools still need an owner stop review. */
export function inventory(status, node, previous, servingBackend) {
  const { sample, recovery } = inspect(status, node, previous, servingBackend);
  if (recovery === 'pending') throw new HostRecoveryPending(sample);
  return sample;
}

function inspect(status, node, previous, servingBackend) {
  if (!status) throw Error('No registered receiver status');
  const { execution, roles, nodeId, target } = status;
  if (!uuid(nodeId) || !component(target) || (uuid(node) ? node !== nodeId : node !== target) ||
      !Array.isArray(status.errors) || status.errors.length) throw Error('Incomplete or different registered receiver');
  const owner = execution?.owner, supervision = execution?.supervision;
  if (execution?.mode !== 'resident' || execution.handoffSupported !== true || execution.phase !== 'active' ||
      execution.connection?.status !== 'connected' ||
      !uuid(owner?.id) || !positive(execution.epoch) || supervision?.type !== 'independent' ||
      supervision.ownerUnit !== 'omnitron-owner.service' || supervision.backendUnit !== 'omnitron-daemon.service')
    throw Error('A connected active owner and independent Linux service pair are required');
  if (!Number.isFinite(execution.observedAgeMs) || execution.observedAgeMs < 0 || execution.observedAgeMs > ownerFreshMs)
    throw Error('A fresh active owner observation is required');
  const recovery = execution.recovery?.status;
  if (recovery !== 'ready' && recovery !== 'pending') throw Error('The recovery certificate is unavailable');
  const counters = execution.blockers;
  for (const key of new Set([...BACKEND_ACTIVITY_COUNTERS, 'backupOperations', ...Object.keys(counters ?? {})]))
    if (counters?.[key] !== 0) throw Error('Receiver activity is busy or unknown: ' + key);
  const version = status.version;
  if (!semver.valid(version) || roles?.backend?.pid !== status.pid || roles?.owner?.pid !== owner.pid ||
      roles?.guardian?.pid !== supervision.guardianPid)
    throw Error('The three serving PIDs disagree with native supervision');
  const pids = {};
  const versions = {};
  for (const name of ['backend', 'owner', 'guardian']) {
    const role = roles[name];
    const expected = name === 'backend' && servingBackend ? servingBackend.commit : previous;
    const expectedVersion = servingBackend && name !== 'backend' ? roles.owner?.version : version;
    if (!positive(role?.pid) || !semver.valid(expectedVersion) || role.version !== expectedVersion ||
        role.commit !== expected || role.dirty !== false)
      throw Error('Expected a clean baseline for ' + name);
    pids[name] = role.pid;
    versions[name] = role.version;
  }
  if (servingBackend && (version !== servingBackend.version || status.build?.commit !== servingBackend.commit ||
      status.build.dirty !== false || servingBackend.commit === previous))
    throw Error('Running backend differs from the published candidate');
  if (!Array.isArray(status.apps) || status.appsTotal !== status.apps.length || status.appsOnline !== status.appsTotal)
    throw Error('Every application must be accounted for and online before preparing the host plan');
  const apps = status.apps.map(application).sort(byName);
  unique(apps.map(app => app.name), 'application');
  unique(apps.map(app => app.generation), 'generation');
  unique([...Object.values(pids), ...apps.flatMap(app => [...new Set([app.pid, ...app.children.map(p => p.pid)].filter(Boolean))])], 'PID');
  const stacks = [...new Set(apps.map(app => app.name.slice(0, app.name.lastIndexOf('/'))))].sort();
  const sample = { nodeId, target, ownerId: owner.id, epoch: execution.epoch, version, pids, stacks, apps,
    ...(servingBackend && { versions }) };
  return { sample, recovery };
}

class RecentDaemonStall extends Error {
  code = 'HOST_HEALTH_UNCONFIRMED';
}

// Both clocks belong to the same daemon. The timestamp dates its aggregate
// report. Individual readiness checks may be cached by application policy.
// Never put a changing timestamp in the immutable plan or inventory digest.
export function requireHostHealth(status, sample, after = 0) {
  const { health, execution } = status;
  const at = execution.connection.observedAt;
  const observed = Date.parse(at);
  const pass = checks => Array.isArray(checks) && checks.length > 0 && checks.every(check =>
    typeof check?.name === 'string' && check.name.trim() && check.status === 'pass');
  const refuse = reason => {
    const error = Error('Host health unconfirmed: ' + reason);
    error.code = 'HOST_HEALTH_UNCONFIRMED';
    throw error;
  };
  if (!positive(health?.timestamp) || health.timestamp <= after ||
      !Number.isFinite(observed) || new Date(observed).toISOString() !== at || !Number.isFinite(execution.observedAgeMs) ||
      Math.abs(observed + execution.observedAgeMs - health.timestamp) > ownerFreshMs)
    refuse('missing, stale or repeated daemon report');
  if (!health.apps || typeof health.apps !== 'object' || Array.isArray(health.apps) ||
      Object.keys(health.apps).length !== sample.apps.length) refuse('application inventory');
  for (const { name, generation } of sample.apps) {
    const app = health.apps[name];
    if (!Object.hasOwn(health.apps, name) || app?.generation !== generation ||
        app.status !== 'healthy' || !pass(app.checks)) refuse(name);
  }
  const indicators = health.daemon?.indicators;
  if (health.overall !== 'healthy' || health.daemon?.status !== 'healthy' || !pass(indicators)) {
    // The daemon keeps this retrospective warning for five minutes. Only
    // this exact warning with every other check passing may wait for expiry.
    if (health.overall === 'degraded' && health.daemon?.status === 'degraded' && Array.isArray(indicators) &&
        indicators.filter(i => i?.name === 'event-loop-stalls').length === 1 &&
        indicators.some(i => i?.name === 'event-loop-stalls' && i.status === 'warn') &&
        pass(indicators.filter(i => i?.name !== 'event-loop-stalls')))
      throw new RecentDaemonStall('Host health unconfirmed: recent daemon event-loop stall');
    refuse('daemon or overall verdict');
  }
  return health.timestamp;
}

function drift(previous, current) {
  if (previous.nodeId !== current.nodeId || previous.target !== current.target) return 'registered receiver';
  if (previous.ownerId !== current.ownerId) return 'owner identity';
  if (previous.epoch !== current.epoch) return 'owner epoch';
  if (previous.version !== current.version || !isDeepStrictEqual(previous.versions, current.versions) ||
      !isDeepStrictEqual(previous.pids, current.pids)) return 'service roles';
  if (previous.apps?.some((app, i) => app.generation !== current.apps[i]?.generation)) return 'running generations';
  if (!isDeepStrictEqual(previous, current)) return 'application inventory';
}

// Both callbacks must be read-only. Validate even a pending sample before
// waiting so a changing site cannot become the new implicit baseline.
export async function certifiedHost(read, validate, expected, signal,
    { now = () => performance.now(), wait = delay, onStall = () => {} } = {}) {
  let first, deadline, stallDeadline, lastReport = 0;
  const budget = () => {
    signal?.throwIfAborted();
    const current = now();
    const remaining = deadline === undefined ? 60_000 : Math.ceil(deadline - current);
    if (remaining <= 0) {
      const error = Error('HOST_RECOVERY_PENDING: no ready certificate confirmed within 30s. Inspect remote status and the existing operation. Retry only the same observation.');
      error.code = 'HOST_RECOVERY_PENDING';
      throw error;
    }
    if (stallDeadline === undefined) return remaining;
    if (current >= stallDeadline) throw new RecentDaemonStall('Host health unconfirmed after the daemon warning window');
    return Math.min(remaining, Math.ceil(stallDeadline - current));
  };
  for (;;) {
    budget();
    const input = await read(budget);
    signal?.throwIfAborted();
    const { sample, recovery } = inspect(input.status, input.node, input.previous, input.serving);
    let result, stalled = false;
    try { result = await validate(input, sample); }
    catch (error) {
      if (!(error instanceof RecentDaemonStall)) throw error;
      stalled = true;
    }
    if (first && !isDeepStrictEqual(first.receipts, input.receipts))
      throw Error('Fleet receipts changed while awaiting receiver recovery');
    const changed = first && drift(first.host, sample);
    if (changed) throw Error('Receiver ' + changed + ' changed while awaiting recovery');
    const mismatch = expected && drift(expected, sample);
    if (mismatch) throw Error('Host plan changed because the receiver inventory changed during qualification: ' + mismatch);
    budget();
    if (recovery === 'ready' && (stalled || stallDeadline !== undefined)) {
      if (!positive(input.status.health?.timestamp) || input.status.health.timestamp <= lastReport)
        throw new RecentDaemonStall('Host health unconfirmed: repeated or missing report');
      lastReport = input.status.health.timestamp;
    }
    if (recovery === 'ready' && !stalled) return result;
    first ??= { host: sample, receipts: input.receipts };
    if (recovery !== 'ready') deadline ??= now() + 30_000;
    else deadline = undefined;
    if (stalled && stallDeadline === undefined) {
      stallDeadline = now() + 315_000;
      onStall();
    }
    await wait(Math.min(stalled && recovery === 'ready' ? 10_000 : 1000, budget()), undefined, { signal });
  }
}

export function verifyStage(rollout, id, host, previous, candidate, afterBackend = false) {
  if (rollout?.id !== id || rollout.stage !== true || rollout.state !== (afterBackend ? 'succeeded' : 'planned') ||
      rollout.commit !== candidate.commit || !Array.isArray(rollout.targets) || rollout.targets.length !== 1)
    throw Error(afterBackend ? 'Select one successful Fleet rollout for this exact release' :
      'Select one planned, staged Fleet rollout for this exact release');
  const [target] = rollout.targets;
  if (!target || target.nodeId !== host.nodeId || target.name !== host.target ||
      target.state !== (afterBackend ? 'succeeded' : 'ready') || target.supersession !== undefined ||
      target.ownerId !== host.ownerId || target.ownerPid !== host.pids.owner)
    throw Error('Fleet did not confirm this receiver and execution owner');
  if (target.previous !== previous.runtime || target.candidate !== candidate.runtime || target.candidate === target.previous)
    throw Error('Fleet runtime hashes differ from the retained baseline or qualified candidate');
  if (!Array.isArray(target.backupOperations) || target.backupOperations.length)
    throw Error('An idle Fleet plan with no pending backup cancellation is required');
  if (afterBackend && (rollout.reason !== null || target.reason !== null ||
      !Number.isFinite(Date.parse(rollout.updatedAt)) || !Number.isFinite(Date.parse(rollout.createdAt)) ||
      Date.parse(rollout.updatedAt) < Date.parse(rollout.createdAt)))
    throw Error('Expected a completed Fleet receipt without an unresolved operation');
}
