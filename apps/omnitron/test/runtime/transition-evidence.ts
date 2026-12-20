import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { SystemPairProject } from '../../src/shared/dto/runtime-update.js';
import { inventory } from '../../../../.xec/host-update/inventory.js';
import { compareStackReviews } from '../../../../.xec/host-update/stack-reviews.js';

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
const next = publication('0.4.30', '8632fdf3b8fd014e27e063ab5a2f1a30125ce3f7',
  '87e95a07579e4ea763a44c2d6168e40c69ced37217662c8347f0be05708e51d9');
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

export function observeTransitionSite(site: Cli, a: Native, b: Native, c: Native) {
  assert.equal(b.commit, prior.commit);
  assert.equal(c.commit, next.commit);
  const nodeId = randomUUID();
  const read = async (onTarget: boolean) => {
    // The fixture has no remote controller. Bind its local status sample to one
    // run-scoped node ID, keeping every real native and application identity.
    const status = await site.run(['status']) as { target: string; nodeId: string; via: string };
    assert.equal(status.nodeId, 'local');
    assert.equal(status.via, 'unix');
    const host = inventory({ ...status, nodeId }, nodeId, onTarget ? c.commit : a.commit, onTarget ? undefined : prior);
    assert.equal(host.apps.length, 2);
    assert.equal(host.stacks.length, 2);
    const installed = await site.run(['backend', 'installation']) as {
      activation: unknown; selection: { current: string; bootstrap: string; revision: number };
    };
    assert.equal(installed.activation, null);
    assert.equal(installed.selection.current, onTarget ? c.runtime : b.runtime);
    assert.equal(installed.selection.bootstrap, b.runtime, 'The installed launcher must stay bound to the initial backend');
    assert(Number.isSafeInteger(installed.selection.revision) && installed.selection.revision > 0);
    return { host, revision: installed.selection.revision };
  };
  return {
    read,
    async plan(projects: Omit<SystemPairProject, 'definitionSha256'>[], started: string) {
      let observed: Awaited<ReturnType<typeof read>>;
      const deadline = Date.now() + 90_000;
      for (;;) {
        try { observed = await read(false); break; }
        catch (error) { if (Date.now() >= deadline) throw error; await delay(1000); }
      }
      const { host, revision } = observed;
      const now = new Date().toISOString();
      const pair = {
        fleet: { id: randomUUID(), createdAt: started, updatedAt: now },
        stage: { id: randomUUID(), createdAt: now, updatedAt: now },
        restore: { owner: a.runtime, guardian: a.runtime, backend: b.runtime },
        target: { owner: c.runtime, guardian: c.runtime, backend: c.runtime },
        selectionVerified: false, recoveryVerified: false,
      };
      const reports = [];
      for (const build of [a, b, c]) for (const stack of host.stacks) {
        reports.push(await site.run(['stack', 'stop', ...stack.split('/'), '--keep-infrastructure',
          '--for-runtime', build.runtime, '--dry-run']));
      }
      const stackReviews = await compareStackReviews(host, pair, reports);
      assert.deepEqual(await read(false), observed, 'The process inventory moved during six stack reviews');
      const bindings = projects.map(project => {
        const review = stackReviews.stacks.find((row: { stack: string }) => row.stack === project.stack);
        assert(review?.definitionSha256);
        return { ...project, definitionSha256: review.definitionSha256 };
      });
      const plan = {
        schema: 3, kind: 'linux-host-readiness', requestedScope: 'system', activationAuthorized: false,
        ownerBaseline: a, baseline: b, candidate: c, host, rollout: pair.stage.id,
        backendPublication: prior, publication: next,
        backendQualification: { workflowCommit: b.commit, sourceRun: 50630114063, sourceAttempt: 1 },
        qualification: { workflowCommit: c.commit, sourceRun: 50670453497, sourceAttempt: 2 },
        pair: { ...pair, stackReviews, projects: bindings },
      };
      return { plan, revision, host, hostReview: hash(plan) };
    },
  };
}
