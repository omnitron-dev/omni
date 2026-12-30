import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fleetTransitionTiming } from '../../src/shared/fleet-transition-timing.js';
import { observationFailure, pairObservationStages } from '../../src/shared/system-pair-observation.js';
import type { IStackInfo } from '../../src/shared/dto/project.js';
import type { RuntimeUpdateReceipt, SystemPairProject } from '../../src/shared/dto/runtime-update.js';
import { HostRecoveryPending, inventory } from '../../../../.xec/host-update/inventory.js';
import { compareStackReviews } from '../../../../.xec/host-update/stack-reviews.js';

const phases = ['draining', 'stopping', 'starting', 'verifying', 'failed', 'accepted',
  'stopping-candidate', 'restoring', 'rolled-back', 'aborted', 'recovery-required'];
const reasons = new Map([
  ['Application ownership is changing during native process observation', 'owner-busy'],
  ['Execution mutations have not settled', 'recovery-busy'],
  ['System backup admission did not return a confirmed reply', 'admission-unconfirmed'],
  ['The system pair or its inventory changed', 'identity-changed'],
  ['System pair operator declined the reviewed action', 'native-refusal'],
  ['The release or current generation changed before retirement', 'retirement-drift'],
  ['Infrastructure changed while preparing to retire the system pair', 'infrastructure-drift'],
  ['The prepared system pair restart changed on review', 'restart-drift'],
  ['System restart review does not match the current launch inventory', 'launch-drift'],
  ['Restart admission did not confirm the reviewed system configuration', 'configuration-drift'],
  ['The application stop review changed since host qualification', 'stop-drift'],
  ['Application process inventory or generation changed while preparing the runtime update', 'inventory-drift'],
  ['A completed resident publication cannot dispatch another owner start', 'publication-completed'],
  ['The resident pair review was already consumed', 'publication-consumed'],
  ['System restart configuration changed since review', 'restart-intent'],
  ['The private review differs from the reviewed execution inventory', 'inventory'],
  ['System stack definitions, selection or launch inventory changed', 'stack-definition'],
  ['The system pair did not start the reviewed owner and backend', 'roles'],
  ['The serving system pair changed or cannot attest its roles', 'identity'],
  ['The registered startup ecosystem differs from the serving watch configuration', 'startup-config'],
  ['Release declarations or infrastructure changed on startup', 'start-review'],
  ['Preservation policy changed during system pair update', 'preservation'],
  ['Retained infrastructure changed during replacement', 'infrastructure'],
  ['Retained release or launch inventory changed', 'release'],
  ['A reviewed application failed on startup', 'application'],
  ['Replacement generations remained unhealthy for at least 30 seconds', 'sustained-refusal'],
  ['Unconfirmed system pair observation', 'observation'],
  ...pairObservationStages.map((stage): [string, string] => [observationFailure(stage), 'observation-' + stage]),
]);

const applicationWaits = new Map([
  ['Waiting for healthy replacement generations', 'timeout-generations'],
  ['Waiting for reviewed application children', 'timeout-children'],
  ['Checking replacement health on unchanged generations', 'timeout-refusal-window'],
  ['Application ownership is changing during native process observation', 'timeout-owner-busy'],
  ['Application registry changed during native process observation', 'timeout-registry-busy'],
]);

/** Emit counts and presence only, never application data or arbitrary status fields. */
export function applicationSummary(status: unknown) {
  const { apps } = status as { apps?: Array<{ name?: unknown; status?: unknown }> };
  assert(Array.isArray(apps) && apps.length <= 3);
  const live = apps.filter(app => app.status === 'online');
  return { total: apps.length, online: live.length,
    original: live.some(app => app.name === 'transition-alpha/local/worker'),
    refusal: live.some(app => app.name === beta),
    imported: live.some(app => app.name === 'transition-import/local/worker') };
}

/** An isolated failure must not expose free-form messages or the private plan. */
export function receiptSummary(raw: string, digest: string) {
  const record = JSON.parse(raw);
  if (!/^[a-f0-9]{64}$/.test(digest) || record?.digest !== digest || record.protocol !== 1 ||
      !phases.includes(record.phase)) throw Error('Missing current transition receipt');
  const reason = (message: unknown) => {
    if (typeof message !== 'string') return null;
    const prefix = 'System pair acceptance remains unconfirmed after ' + fleetTransitionTiming.observation + ' ms';
    if (message === prefix) return 'observation-timeout';
    if (message.startsWith(prefix + '. Last pending observation in ')) {
      const detail = message.slice((prefix + '. Last pending observation in ').length);
      if (detail.startsWith('applications — ')) return applicationWaits.get(detail.slice('applications — '.length)) ?? 'timeout-applications';
      for (const stage of ['controller', 'backup', 'applications', 'stability', 'health']) {
        if (detail.startsWith(stage + ' — ') || detail.startsWith(stage + ' (PID ')) return 'timeout-' + stage;
      }
    }
    return reasons.get(message) ?? 'other';
  };
  return { phase: record.phase, entered: phases.filter(name => Object.hasOwn(record.phaseEnteredAt ?? {}, name)),
    original: reason(record.error), recovery: reason(record.recoveryError),
    restoreAttempted: record.restoreAttempted === true, retirementRecorded: !!record.rollbackOwner };
}

/** The administrator records intent before the last admission check. An
 * incomplete entry does not establish whether the command was sent. */
export function nativeEffects(raw: string, review: string, hostReview: string) {
  if (Buffer.byteLength(raw) > 1024 * 1024) throw Error('Oversized native receipt');
  const record = JSON.parse(raw);
  if (![review, hostReview].every(id => /^[a-f0-9]{64}$/.test(id)) || record?.protocol !== 1 ||
      record.review !== review || record.hostReview !== hostReview || !Array.isArray(record.effects) ||
      record.effects.length > 20) throw Error('Missing current native receipt');
  const seen = new Set<string>();
  const effects: { step: string; completed: boolean }[] = [];
  for (const effect of record.effects) {
    const { action, direction, role } = effect?.intent ?? {};
    if (!['stop', 'replace', 'reload', 'start', 'retire-empty'].includes(action) ||
        !['owner', 'backend'].includes(role) || !['previous', 'target'].includes(direction) ||
        typeof effect.completed !== 'boolean') throw Error('Invalid native intent');
    const step = [direction, action, role].join('/');
    if (seen.has(step)) throw Error('Repeated native intent');
    seen.add(step);
    effects.push({ step, completed: effect.completed });
  }
  return effects;
}

export function assertNativeReturn(effects: ReturnType<typeof nativeEffects>) {
  assert(effects.every(item => item.completed), 'Unconfirmed native operation');
  assert.deepEqual(effects.map(item => item.step).filter(step => !/\/(replace|reload)\//.test(step)), [
    'previous/stop/backend', 'previous/stop/owner', 'target/start/owner', 'target/start/backend',
    'target/stop/backend', 'target/stop/owner', 'previous/start/owner', 'previous/start/backend',
  ]);
}

export interface Native {
  runtime: string;
  commit: string;
  node: string;
}
interface Cli {
  run(args: string[]): Promise<unknown>;
}
interface Status {
  ownerId: string;
  epoch: number;
  pids: { owner: number; backend: number; guardian: number };
  apps: Array<{ name: string; generation: string; pid: number | null; restarts: number }>;
  stacks: string[];
}

// Public release evidence bound by the two source workflows. No host identities,
// service credentials or production rollout IDs belong to this disposable site.
const publication = (version: string, commit: string, sha256: string) =>
  ({ version, commit, sources: ['registry', 'github'], packages: 35, sha256 });
const release = (version: string, commit: string, sha256: string, sourceRun: number) => ({
  publication: publication(version, commit, sha256),
  qualification: { workflowCommit: commit, sourceRun, sourceAttempt: 1 },
});
const transitionBackend = release('0.4.29', 'bd36e151b30d9d0345a30635c2522e699b2914fe',
  'a7cc16048051d168567c1eca0581d639e36023414e3bff8844064da11528ef25', 50630114063);
const transitionTarget = release('0.4.33', '3ac49820122cb240fd0542fda59d49d450c1571f',
  '94a03b588e50db02359ccd91271aab92429c3a2b585bbbc5d729e9a7416bdbd2', 51607646619);
const receiverTarget = release('0.4.43', '224bc78031d34bff6daf142b48188060b6969e80',
  'a0f7054fde1d6baf2fa6db4f2a51e99c7c3415d74065b52709eed1fce0c7be46', 52395484114);

export function rehearsalPublications(backend: Native, target: Native) {
  const receiver = target.commit === receiverTarget.publication.commit;
  const prior = receiver ? transitionTarget : transitionBackend;
  const next = receiver ? receiverTarget : transitionTarget;
  assert.equal(backend.commit, prior.publication.commit);
  assert.equal(target.commit, next.publication.commit);
  return { backendPublication: prior.publication, backendQualification: prior.qualification, ...next };
}

const hash = (plan: unknown) => createHash('sha256').update(JSON.stringify(plan)).digest('hex');

export function assertChangedSite(before: Status, after: Status) {
  assert.notEqual(before.ownerId, after.ownerId, 'Execution owner did not change');
  assert.deepEqual(before.stacks, after.stacks, 'The retained stack scope changed');
  assert.deepEqual(before.apps.map(app => app.name), after.apps.map(app => app.name));
  const retired = new Set([...Object.values(before.pids), ...before.apps.map(app => app.pid)]);
  const generations = new Set(before.apps.map(app => app.generation));
  for (const pid of Object.values(after.pids)) assert(!retired.has(pid), 'An old native process survived');
  for (const app of after.apps) {
    assert(app.pid && !retired.has(app.pid), 'An old application process survived');
    assert(!generations.has(app.generation), 'An old application generation survived');
    assert.equal(app.restarts, 0);
  }
}

export function assertHotHandoff(before: Status, after: Status) {
  assert.equal(after.ownerId, before.ownerId);
  assert.equal(after.pids.guardian, before.pids.guardian);
  assert.equal(after.pids.owner, before.pids.owner);
  assert.notEqual(after.pids.backend, before.pids.backend);
  assert(after.epoch > before.epoch);
  assert.deepEqual(after.stacks, before.stacks);
  assert.deepEqual(after.apps, before.apps);
}

type SiteReading = { host: Status; revision: number };
const beta = 'transition-beta/local/worker';

/** An online PID alone cannot establish a negative health observation. Count
 * separate, fresh reports that the serving owner attributes to the same launch. */
export function refusalSample(info: IStackInfo, review: string) {
  const app = info.apps[0], health = info.health, sample = health?.apps[0];
  assert(info.type === 'local' && info.name === 'local' && ['running', 'degraded'].includes(info.status));
  assert(info.apps.length === 1 && app?.handleKey === beta && app.pid && app.generation &&
    app.status === 'online' && app.restarts === 0 && app.health === 'unhealthy');
  assert(health?.status === 'unhealthy' && health.apps.length === 1 && sample?.status === 'unhealthy');
  const failures = sample.checks.filter(check => check.status !== 'pass');
  assert(failures.length === 1 && failures[0]?.name === 'cycle: refusal ' + review && failures[0].status === 'fail');
  const report = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}):(\d{13})$/.exec(failures[0].message ?? '');
  assert(report && report[1]);
  const timestamp = Number(report[2]);
  assert(sample.checks.some(row => row.name === 'cycle: project input' && row.status === 'pass'));
  assert(sample.checks.some(row => row.name === 'cycle: freshness' && row.status === 'pass' &&
    row.message?.includes(new Date(timestamp).toISOString())));
  if (sample.failedProbes) assert.deepEqual(sample.failedProbes, [{ probe: 'cycle', measuredAt: timestamp }]);
  return { generation: app.generation, pid: app.pid, runId: report[1], timestamp };
}

/** Poll only while the independent operator runs. Never issue recover here. */
export async function observeRefusal(site: Cli & { receipt(): Promise<string> }, review: string,
  read: () => Promise<SiteReading>, finished: () => boolean) {
  const samples: ReturnType<typeof refusalSample>[] = [];
  const deadline = performance.now() + fleetTransitionTiming.operator;
  while (!finished() && performance.now() < deadline) {
    await delay(samples.length ? 1500 : 1000);
    const record = await site.receipt().catch(() => null);
    if (!record || JSON.parse(record).digest !== review || receiptSummary(record, review).phase !== 'verifying') {
      assert(!samples.length, 'Verification stopped before three distinct failed probes');
      continue;
    }
    // Beta may boot before the imported application. Start the independent
    // witness only once all three are online and recovery has settled.
    if (!samples.length) {
      const status = await site.run(['status']).catch(() => null) as {
        appsTotal: number; appsOnline: number; execution?: { recovery?: { status: string } };
      } | null;
      if (status?.appsTotal !== 3 || status.appsOnline !== 3 || status.execution?.recovery?.status !== 'ready') continue;
    }
    // Once observed, loss of a sample is fatal.
    const info = await site.run(['stack', 'status', 'transition-beta', 'local']).catch(() => null) as IStackInfo | null;
    if (!samples.length && !info?.health?.apps[0]?.checks.some(row => row.name === 'cycle: refusal ' + review)) continue;
    assert(info);
    const next = refusalSample(info, review);
    if (samples.at(-1)?.timestamp === next.timestamp) {
      assert.deepEqual(next, samples.at(-1));
      continue;
    }
    samples.push(next);
    if (samples.length === 3) return { failed: await read(), samples };
  }
  throw Error('The independent operator did not expose three distinct failed heartbeats');
}

export function automaticReturnEvidence(input: { review: string; hostReview: string; original: Native; candidate: Native;
  before: SiteReading; restored: SiteReading; receipt: string; refusal: string } & Awaited<ReturnType<typeof observeRefusal>>) {
  const { review, hostReview, original, candidate, before, failed, restored, samples } = input;
  assertChangedSite(before.host, failed.host);
  assertChangedSite(failed.host, restored.host);
  assertChangedSite(before.host, restored.host);
  const summary = receiptSummary(input.receipt, review);
  assert(summary.phase === 'rolled-back' && summary.original === 'sustained-refusal' && !summary.recovery &&
    summary.restoreAttempted && summary.retirementRecorded && !summary.entered.includes('accepted'));
  assert.deepEqual(summary.entered, ['draining', 'stopping', 'starting', 'verifying', 'failed',
    'stopping-candidate', 'restoring', 'rolled-back']);
  const record: RuntimeUpdateReceipt = JSON.parse(input.receipt);
  assert(record.plan.systemPair?.direct && record.plan.systemPair.hostReview === hostReview);
  const revision = before.revision;
  assert(failed.revision === revision + 1 && restored.revision === revision + 2);
  assert(record.rollbackOwner && record.acceptance);
  for (const [reading, identity, build] of [[before, record.plan.before, original],
    [failed, record.rollbackOwner, candidate]] as const) {
    assert(identity.revision === reading.revision && identity.ownerId === reading.host.ownerId &&
      identity.ownerPid === reading.host.pids.owner && identity.guardianPid === reading.host.pids.guardian &&
      identity.backendPid === reading.host.pids.backend && identity.ownerCommit === build.commit &&
      identity.backendCommit === build.commit && identity.owner === build.runtime &&
      identity.guardian === build.runtime && identity.backend === build.runtime);
  }
  const accepted = record.acceptance;
  assert(accepted.ownerId === restored.host.ownerId && accepted.owner === original.runtime &&
    accepted.guardian === original.runtime && accepted.backend === original.runtime);
  const apps = accepted.stacks.flatMap(stack => stack.apps);
  assert(accepted.stacks.length === 3 && apps.length === 3 && restored.host.apps.length === 3 &&
    restored.host.apps.every(app => apps.some(now => now.handleKey === app.name &&
      now.health === 'healthy' && now.generation === app.generation)));
  assert(Buffer.byteLength(input.refusal) <= 1024);
  const report = JSON.parse(input.refusal);
  const app = failed.host.apps.find(item => item.name === beta);
  assert(app && report.pid === app.pid && report.review === review && samples.length >= 3);
  assert(Number.isSafeInteger(report.since) && Number.isSafeInteger(report.timestamp));
  assert(samples.every((sample, index) => sample.generation === app.generation && sample.pid === app.pid &&
    sample.runId === report.runId && sample.timestamp >= report.since && sample.timestamp <= report.timestamp &&
    (!index || sample.timestamp > samples[index - 1]!.timestamp)));
  const unhealthyMs = report.timestamp - report.since;
  assert(unhealthyMs >= 30_000 && Date.parse(record.phaseEnteredAt!.failed!) -
    Date.parse(record.phaseEnteredAt!.verifying!) >= 30_000);
  return { phase: 'rolled-back' as const, unhealthyMs, observations: samples.length,
    failedGenerationSha256: createHash('sha256').update(app.generation).digest('hex') };
}

/** Installation can invalidate the previous recovery snapshot. Only observe
 * status again if it explicitly reports pending for the same complete site. */
export async function readCertifiedInventory(site: Cli, nodeId: string, owner: string, backend?: ReturnType<typeof publication>) {
  const deadline = performance.now() + 90_000;
  let first: HostRecoveryPending | undefined;
  for (;;) {
    if (first && performance.now() >= deadline) throw first;
    const status = await site.run(['status']) as { target: string; nodeId: string; via: string };
    assert.equal(status.nodeId, 'local');
    assert.equal(status.via, 'unix');
    if (first && performance.now() >= deadline) throw first;
    try {
      const host = inventory({ ...status, nodeId }, nodeId, owner, backend);
      assert(!first || first.matches(host), 'Host changed before recovery certification');
      return host;
    } catch (error) {
      if (!(error instanceof HostRecoveryPending)) throw error;
      if (!first) first = error;
      else assert(first.matches(error), 'Host changed while awaiting recovery certification');
      await delay(Math.min(1000, Math.max(0, deadline - performance.now())));
    }
  }
}

export function observeTransitionSite(site: Cli, a: Native, b: Native, c: Native, imported = false,
  direct?: { version: string; sourceRun: number; archive: string }) {
  const mixed = direct ? undefined : rehearsalPublications(b, c);
  if (direct) {
    assert.deepEqual(b, a);
    assert.equal(imported, false);
  }
  const withRelease = Boolean(imported || direct);
  const nodeId = randomUUID();
  const read = async (onTarget: boolean, fixedBackend = imported) => {
    // The fixture has no remote controller. Bind its local status sample to one
    // run-scoped node ID, keeping every real native and application identity.
    const host = await readCertifiedInventory(site, nodeId, onTarget ? c.commit : a.commit,
      onTarget || !mixed ? undefined : fixedBackend ? mixed.publication : mixed.backendPublication);
    assert.equal(host.apps.length, withRelease ? 3 : 2);
    assert.equal(host.stacks.length, withRelease ? 3 : 2);
    const installed = await site.run(['backend', 'installation']) as {
      activation: unknown; selection: { current: string; bootstrap: string; revision: number; previous: string };
    };
    assert.equal(installed.activation, null);
    assert.equal(installed.selection.current, onTarget || fixedBackend ? c.runtime : b.runtime);
    assert.equal(installed.selection.bootstrap, fixedBackend ? c.runtime : b.runtime);
    if (fixedBackend) assert.equal(installed.selection.previous, b.runtime);
    assert(Number.isSafeInteger(installed.selection.revision) && installed.selection.revision > 0);
    return { host, revision: installed.selection.revision };
  };
  return {
    read,
    async plan(projects: Omit<SystemPairProject, 'definitionSha256'>[], started: string) {
      const observed = await read(false);
      const { host, revision } = observed;
      const now = new Date().toISOString();
      const second = { id: randomUUID(), createdAt: now, updatedAt: now };
      const pair = {
        ...(!direct && { fleet: { id: randomUUID(), createdAt: started, updatedAt: now } }),
        ...(imported ? { handoff: second } : { stage: second }),
        restore: { owner: a.runtime, guardian: a.runtime, backend: imported ? c.runtime : b.runtime },
        target: { owner: c.runtime, guardian: c.runtime, backend: c.runtime },
        selectionVerified: false, recoveryVerified: false,
      };
      const reports = [];
      for (const build of direct ? [a, c] : [a, b, c]) for (const stack of host.stacks) {
        reports.push(await site.run(['stack', 'stop', ...stack.split('/'), '--keep-infrastructure',
          '--for-runtime', build.runtime, '--dry-run']));
      }
      const stackReviews = await compareStackReviews(host, pair, reports, b.runtime);
      assert.deepEqual(await read(false), observed, 'The process inventory moved during stack reviews');
      const bindings = projects.map(project => {
        const review = stackReviews.stacks.find((row: { stack: string }) => row.stack === project.stack);
        assert(review?.definitionSha256);
        return { ...project, definitionSha256: review.definitionSha256 };
      });
      const plan = {
        schema: direct ? 5 : imported ? 4 : 3, kind: 'linux-host-readiness', requestedScope: 'system', activationAuthorized: false,
        baseline: b, candidate: c, host, rollout: second.id,
        ...(direct ? release(direct.version, c.commit, direct.archive, direct.sourceRun) : { ownerBaseline: a, ...mixed }),
        pair: { ...pair, stackReviews, projects: bindings },
      };
      return { plan, revision, host, hostReview: hash(plan) };
    },
  };
}
