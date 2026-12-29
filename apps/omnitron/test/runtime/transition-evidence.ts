import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { SystemPairProject } from '../../src/shared/dto/runtime-update.js';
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
  ['Unconfirmed system pair observation', 'observation'],
]);

/** An isolated failure must not expose free-form messages or the private plan. */
export function receiptSummary(raw: string, digest: string) {
  const record = JSON.parse(raw);
  if (!/^[a-f0-9]{64}$/.test(digest) || record?.digest !== digest || record.protocol !== 1 ||
      !phases.includes(record.phase)) throw Error('Missing current transition receipt');
  const reason = (message: unknown) => typeof message === 'string' ? reasons.get(message) ?? 'other' : null;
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
const prior = publication('0.4.29', 'bd36e151b30d9d0345a30635c2522e699b2914fe',
  'a7cc16048051d168567c1eca0581d639e36023414e3bff8844064da11528ef25');
const next = publication('0.4.33', '3ac49820122cb240fd0542fda59d49d450c1571f',
  '94a03b588e50db02359ccd91271aab92429c3a2b585bbbc5d729e9a7416bdbd2');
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

/** Installation can invalidate the previous recovery snapshot. Only observe
 * status again if it explicitly reports pending for the same complete site. */
export async function readCertifiedInventory(site: Cli, nodeId: string, owner: string, backend?: typeof prior) {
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
  if (direct) {
    assert.deepEqual(b, a);
    assert.equal(imported, false);
  } else {
    assert.equal(b.commit, prior.commit);
    assert.equal(c.commit, next.commit);
  }
  const withRelease = Boolean(imported || direct);
  const nodeId = randomUUID();
  const read = async (onTarget: boolean, fixedBackend = imported) => {
    // The fixture has no remote controller. Bind its local status sample to one
    // run-scoped node ID, keeping every real native and application identity.
    const host = await readCertifiedInventory(site, nodeId, onTarget ? c.commit : a.commit,
      onTarget || direct ? undefined : fixedBackend ? next : prior);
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
        ...(direct ? { publication: publication(direct.version, c.commit, direct.archive) } :
          { ownerBaseline: a, backendPublication: prior, publication: next,
            backendQualification: { workflowCommit: b.commit, sourceRun: 50630114063, sourceAttempt: 1 } }),
        qualification: { workflowCommit: c.commit, sourceRun: direct?.sourceRun ?? 51607646619, sourceAttempt: 1 },
        pair: { ...pair, stackReviews, projects: bindings },
      };
      return { plan, revision, host, hostReview: hash(plan) };
    },
  };
}
