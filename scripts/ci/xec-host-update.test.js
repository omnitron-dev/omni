import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { command } from '../../.xec/commands/host-update.js';
import { publicationMarker } from '../../.xec/release/published.js';
import policy from '../../.xec/release-policy.mjs';
import { runtimeArtifactDigest } from '../../apps/omnitron/src/shared/runtime-artifact.ts';

const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
const version = '1.2.3', node = '22.23.4';
const write = (file, data) => fs.writeFile(file, JSON.stringify(data));

async function native(root, commit, previous, runId) {
  const dir = path.join(root, commit), runtime = path.join(dir, 'runtime');
  await fs.mkdir(path.join(runtime, 'packages/0/dist'), { recursive: true });
  await write(path.join(runtime, 'packages/0/dist/BUILD.json'), { commit, dirty: false });
  const sha256 = await runtimeArtifactDigest(runtime), platform = 'linux', arch = 'x64';
  await write(path.join(runtime, 'RUNTIME.json'), { protocol: 1, sha256, nodeVersion: 'v' + node, platform, arch, packages: 1 });
  const bytes = Buffer.from('archive ' + commit);
  await fs.writeFile(path.join(dir, 'runtime.tgz'), bytes);
  await write(path.join(dir, 'NATIVE.json'), { schema: 1, commit, previous, node: 'v' + node, platform, arch,
    runtime: sha256, archive: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, runId, attempt: 1 });
  return { commit, previous, dir, runtime: sha256, runId };
}

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-update-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const baseline = await native(root, 'a'.repeat(40), 'b'.repeat(40), 20);
  const candidate = await native(root, 'c'.repeat(40), baseline.commit, 21);
  const intent = randomUUID(), { commit } = candidate;
  await write(path.join(root, ['handoff', commit, baseline.commit, baseline.runtime, node].join('-') + '.json'),
    { intent, workflowCommit: commit, runId: candidate.runId, baseline: [baseline.runId, baseline.previous, baseline.runtime].join(':') });
  const name = '@omnitron-dev/omnitron', integrity = 'sha512-' + Buffer.alloc(64).toString('base64');
  const body = publicationMarker({ commit, version, artifacts: [{ name, version, integrity }] });
  const ci = { event: 'push', path: '.github/workflows/ci.yml', head_sha: commit, head_branch: 'main',
    run_attempt: 1, id: 22, status: 'completed', conclusion: 'success' };
  const handoff = { ...ci, id: candidate.runId, event: 'workflow_dispatch', path: '.github/workflows/qualify-managed-handoff.yml',
    display_title: 'Handoff ' + baseline.commit + ' → ' + commit + ' · Node ' + node + ' · ' + intent };
  const nodeId = randomUUID(), ownerId = randomUUID(), id = randomUUID(), target = 'linux-1';
  const role = pid => ({ pid, version: '1.2.2', commit: baseline.commit, dirty: false });
  const status = { nodeId, target, version: '1.2.2', pid: 11, build: role(11), errors: [], appsTotal: 1, appsOnline: 1,
    roles: { backend: role(11), owner: role(12), guardian: role(13) }, privateField: 'never export this',
    execution: { owner: { id: ownerId, pid: 12 }, epoch: 1, mode: 'resident', phase: 'active', handoffSupported: true,
      connection: { status: 'connected' }, observedAgeMs: 200, recovery: { status: 'ready' },
      ownerRuntime: { platform: 'linux', arch: 'x64', node: 'v' + node },
      supervision: { type: 'independent', guardianPid: 13, ownerUnit: 'omnitron-owner.service', backendUnit: 'omnitron-daemon.service' },
      blockers: { backupOperations: 0, pipelineRuns: 0, fileTransfers: 0, releaseBuilds: 0, terminalSessions: 0 } },
    apps: [{ name: 'sample/prod/worker', critical: false, generation: randomUUID(), mode: 'bootstrap', instances: 1,
      status: 'online', restarts: 0, pid: null, release: { state: 'unreported' },
      processes: [{ name: 'pool', type: 'worker', status: 'online', pid: 14, instances: 2, declaredInstances: 2, restarts: null }] }] };
  const stage = { id, stage: true, state: 'planned', commit, targets: [{ nodeId, name: target, state: 'ready', ownerId, ownerPid: 12,
    backupOperations: [], previous: baseline.runtime, candidate: candidate.runtime }] };
  const samples = [], fleetSamples = [];
  const run = async (_root, tool, args) => {
    if (tool === 'omnitron') {
      if (args.join(' ') === '--json fleet rollout status ' + id) return JSON.stringify({ ok: true, data: fleetSamples.shift() ?? stage });
      assert.deepEqual(args, ['--json', 'remote', 'status', target]);
      return JSON.stringify({ ok: true, data: samples.shift() ?? status });
    }
    if (tool === 'npm') {
      assert.equal(args[0], 'view');
      return JSON.stringify({ name, version, gitHead: commit, dist: { integrity } });
    }
    assert.equal(tool, 'gh');
    const [api, route] = args;
    if (api === 'release' && route === 'view') return JSON.stringify({ tagName: 'v' + version, isDraft: false,
      isPrerelease: false, publishedAt: '2026-01-01', body });
    assert.equal(api, 'api');
    if (route.includes('/commits/refs')) return commit;
    assert.equal(args.length, 2, 'read-only qualification');
    if (route.includes('/runs?event=push')) return JSON.stringify({ workflow_runs: [ci] });
    if (route.endsWith('/runs/' + ci.id)) return JSON.stringify(ci);
    if (route.endsWith('/runs/' + handoff.id)) return JSON.stringify(handoff);
    if (route.includes('/jobs?')) return JSON.stringify({ jobs: [...policy.qualification.jobs, 'systemd']
      .map(job => ({ name: job, conclusion: 'success' })) });
    assert.fail('Unexpected host command');
  };
  const invoke = async (scope, ...args) => {
    const program = new Command().exitOverride().configureOutput({ writeErr() {} });
    let report;
    command(program, { root, run, progress: value => { report = JSON.parse(value); } });
    await program.parseAsync(['host-update', version, '--node', target, '--scope', scope, '--baseline',
      path.join(baseline.dir, 'NATIVE.json'), '--runtime', path.join(candidate.dir, 'runtime'), '--rollout', id, ...args], { from: 'user' });
    return report;
  };
  return { invoke, status, stage, handoff, baseline, candidate, samples, fleetSamples, receipts: path.join(root, '.release-artifacts/host-update') };
}

async function mixedFixture(t) {
  const f = await fixture(t);
  const { status, stage, candidate } = f;
  Object.assign(stage, { state: 'succeeded', reason: null, createdAt: '2026-01-01T02:00:00Z', updatedAt: '2026-01-01T02:03:00Z' });
  Object.assign(stage.targets[0], { state: 'succeeded', reason: null });
  const { owner, guardian } = status.roles;
  const stamp = role => ({ commit: role.commit, dirty: role.dirty });
  Object.assign(status.execution, { ownerVersion: owner.version, ownerBuild: stamp(owner) });
  Object.assign(status.execution.supervision, { guardianVersion: guardian.version, guardianBuild: stamp(guardian) });
  status.version = version;
  status.roles.backend = { pid: status.pid, version, commit: candidate.commit, dirty: false };
  status.build = stamp(status.roles.backend);
  status.apps.push({ name: 'other/dev/api', critical: true, generation: randomUUID(), mode: 'classic', instances: 1,
    status: 'online', restarts: 0, pid: 15, release: { state: 'unreported' } });
  status.appsTotal = status.appsOnline = 2;
  return f;
}

const mixed = ['--after-backend', '--stack', 'sample/prod', '--stack', 'other/dev'];
test('replays both runtime previews against all serving generations without authorizing a stop', async t => {
  const { tsImport } = await import('tsx/esm/api');
  const { stackStopReview } = await tsImport('../../apps/omnitron/src/project/stack-stop-review.ts', import.meta.url);
  const { invoke, status, baseline, candidate } = await mixedFixture(t);
  const redis = { name: 'sample-cache', id: '3'.repeat(64) };
  const database = '4'.repeat(64);
  const reports = [];
  for (const app of status.apps) {
    const [project, stack] = app.name.split('/');
    const scope = { project, stack };
    const containers = project === 'sample' ? [redis] : [];
    const review = stackStopReview(scope, [{ node: 'local', inventory: {
      ...scope, protocol: 1, definition: '5'.repeat(64), applications: true, keepInfrastructure: true, containers,
      execution: { ...scope, revision: 12, phase: 'running', apps: [{ name: app.name, generation: app.generation }] },
    } }], true);
    for (const target of [baseline.runtime, candidate.runtime]) {
      reports.push({ ...review, checkedAt: '2026-01-02T00:00:00.000Z', privateValue: 'omit from plan',
        backupWindow: { minutes: 15, target, infrastructure: { schemaScope: 'node', digest: target,
          database, containers: [redis] } } });
    }
  }
  const inputs = reports.map((_, i) => path.join(baseline.dir, 'stack-preview-' + i + '.json'));
  const args = inputs.flatMap(file => ['--stack-review', file]);
  for (const [i, file] of inputs.entries()) await write(file, reports[i]);
  await assert.rejects(invoke('system', ...args), /require --after-backend/);
  await assert.rejects(invoke('system', ...mixed, ...args.slice(2)), /both runtime previews/);
  const saved = await invoke('system', ...mixed, ...args, '--save');
  const { pair } = saved.plan;
  assert.equal(saved.plan.activationAuthorized, false);
  assert.equal(pair.recoveryVerified, false);
  assert.equal(pair.selectionVerified, false);
  assert.deepEqual(pair.stackReviews.resources, { schemaScope: 'node', containers: [redis], database });
  assert.deepEqual(pair.stackReviews.stacks.map(item => item.stack), ['other/dev', 'sample/prod']);
  assert.equal(JSON.stringify(saved).includes('omit from plan'), false);
  const check = () => invoke('system', ...mixed, ...args, '--check', saved.digest);
  assert.equal((await check()).mode, 'rechecked');
  for (const [change, reason] of [
    [r => { r.digest = null; }, /conflicting/],
    [r => { r.backupWindow.target = candidate.runtime; }, /conflicting/],
    [r => { r.checkedAt = '2025-01-01T00:00:00Z'; }, /outdated/],
    [r => { r.targets[0].reason = 'unknown'; }, /complete local/],
    [r => { r.targets[0].node = 'unbound'; }, /complete local/],
    [r => { r.targets[0].applications = []; }, /running generations/],
    [r => { r.targets[0].runtime.phase = 'stopped'; }, /running generations/],
    [r => { r.backupWindow.infrastructure.database = null; }, /infrastructure differs/],
    [r => { r.backupWindow.infrastructure.containers[0].id = 'a'.repeat(64); }, /running generations/],
    [r => { r.backupWindow.infrastructure.containers.push(redis); }, /Ambiguous retained/],
  ]) {
    const changed = structuredClone(reports[0]);
    change(changed);
    await write(inputs[0], changed);
    await assert.rejects(check(), reason);
  }
  await write(inputs[0], reports[0]);
  status.apps[0].generation = randomUUID();
  await assert.rejects(check(), /running generations/);
});

test('system review binds the original pair and the already selected backend without authorizing activation', async t => {
  const { invoke, stage, status, baseline, candidate, receipts } = await mixedFixture(t);
  await assert.rejects(invoke('system', '--dry-run'), /baseline for backend/);
  await assert.rejects(invoke('user', ...mixed), /system scope/);
  await assert.rejects(invoke('system', '--after-backend', '--stack', 'sample/prod', '--save'), /Unlisted: other/);
  const dry = await invoke('system', ...mixed);
  assert.equal(dry.mode, 'dry-run');
  assert.deepEqual(dry.plan.host.stacks, ['other/dev', 'sample/prod']);
  assert.deepEqual(dry.unreported, ['other/dev/api', 'sample/prod/worker']);
  assert.equal(dry.plan.activationAuthorized, false);
  assert.equal(dry.plan.schema, 2);
  assert.deepEqual(dry.plan.host.versions, { owner: '1.2.2', guardian: '1.2.2', backend: version });
  const a = baseline.runtime, b = candidate.runtime;
  assert.deepEqual(dry.plan.pair, {
    fleet: { id: stage.id, createdAt: stage.createdAt, updatedAt: stage.updatedAt },
    restore: { owner: a, guardian: a, backend: b }, target: { owner: b, guardian: b, backend: b },
    selectionVerified: false, recoveryVerified: false,
  });
  await assert.rejects(fs.access(receipts), { code: 'ENOENT' });
  const saved = await invoke('system', ...mixed, '--save');
  assert.equal(saved.digest, dry.digest);
  const verify = () => invoke('system', ...mixed, '--check', saved.digest);
  assert.equal((await verify()).mode, 'rechecked');
  status.apps[1].generation = randomUUID();
  await assert.rejects(verify(), /plan changed/);
});

test('a finished backend rollout cannot substitute for a staged rollout or hide a changed supervisor', async t => {
  const { invoke, stage, status, baseline, candidate, samples, fleetSamples, receipts } = await mixedFixture(t);
  const target = stage.targets[0];
  const attempt = () => invoke('system', ...mixed, '--save');
  const { execution, roles } = status;
  for (const [object, key, value, reason] of [
    [stage, 'stage', false, /successful Fleet/], [stage, 'state', 'planned', /successful Fleet/],
    [stage, 'state', 'uncertain', /successful Fleet/], [stage, 'commit', baseline.commit, /successful Fleet/],
    [stage, 'targets', [target, target], /successful Fleet/], [stage, 'updatedAt', null, /completed Fleet/],
    [target, 'state', 'ready', /execution owner/], [target, 'state', 'rolled-back', /execution owner/],
    [target, 'supersession', {}, /execution owner/], [target, 'ownerPid', 900, /execution owner/],
    [target, 'backupOperations', [{}], /pending backup/], [target, 'reason', 'unknown', /completed Fleet/],
    [target, 'previous', 'd'.repeat(64), /runtime hashes/], [target, 'candidate', 'e'.repeat(64), /runtime hashes/],
    [status.build, 'commit', baseline.commit, /published candidate/], [status.build, 'dirty', true, /published candidate/],
    [roles.owner, 'commit', candidate.commit, /baseline for owner/], [roles.guardian, 'version', version, /baseline for guardian/],
    [roles.backend, 'commit', baseline.commit, /baseline for backend/],
    [execution.ownerBuild, 'dirty', true, /Independent owner/], [execution, 'ownerVersion', version, /Independent owner/],
    [execution.supervision.guardianBuild, 'commit', candidate.commit, /Independent owner/],
    [execution.ownerRuntime, 'node', 'v99.0.0', /Independent owner/],
  ]) {
    const old = object[key];
    object[key] = value;
    await assert.rejects(attempt(), reason);
    object[key] = old;
  }
  const changed = structuredClone(status);
  changed.pid = changed.roles.backend.pid = 99;
  samples.push(status, changed);
  await assert.rejects(attempt(), /changed during qualification/);
  fleetSamples.push(stage, { ...stage, updatedAt: '2026-01-01T02:04:00Z' });
  await assert.rejects(attempt(), /changed during qualification/);
  await assert.rejects(fs.access(receipts), { code: 'ENOENT' });
});

const stack = ['--stack', 'sample/prod'];
for (const scope of ['system', 'user']) test('host plan for ' + scope + ' is repeatable and read only', async t => {
  const { invoke, receipts, status } = await fixture(t);
  const app = status.apps[0];
  if (scope === 'user') app.release = { state: 'confirmed', releaseId: 'v123', launchId: app.generation,
    manifestSha256: 'd'.repeat(64), artifactSha256: 'e'.repeat(64), treeSha256: 'f'.repeat(64) };
  const dry = await invoke(scope, '--dry-run');
  assert.equal(dry.plan.activationAuthorized, false);
  assert.equal(dry.plan.host.apps[0].children[0].sampled, true);
  assert.equal(dry.plan.host.apps[0].children[0].restarts, null);
  assert.deepEqual(dry.unlisted, ['sample/prod']);
  assert.deepEqual(dry.unreported, scope === 'user' ? [] : [app.name]);
  await assert.rejects(fs.access(receipts), { code: 'ENOENT' });
  await assert.rejects(invoke(scope, '--save'), /Unlisted: sample/);
  const saved = await invoke(scope, ...stack, '--save');
  assert.equal(dry.digest, saved.digest);
  const file = path.join(receipts, saved.digest + '.json');
  assert.doesNotMatch(await fs.readFile(file, 'utf8'), /never export/);
  status.execution.observedAgeMs++;
  const verify = [...stack, '--check', saved.digest];
  assert.equal((await invoke(scope, ...verify)).mode, 'rechecked');
  await assert.rejects(invoke(scope === 'user' ? 'system' : 'user', ...verify), /plan changed/);
  app.processes[0].pid++;
  await assert.rejects(invoke(scope, ...verify), /plan changed/);
  await write(file, {});
  await assert.rejects(invoke(scope, ...verify), /digest differs/);
});

test('host review pins both the original build and the release that reused it', async t => {
  const { invoke, status } = await fixture(t);
  const app = status.apps[0];
  const consumer = { app: 'worker', releaseId: 'v124', manifestSha256: 'a'.repeat(64) };
  const producer = { state: 'confirmed', releaseId: 'v123', launchId: app.generation,
    manifestSha256: 'd'.repeat(64), artifactSha256: 'e'.repeat(64), treeSha256: 'f'.repeat(64) };
  app.release = { ...producer, consumer };
  const save = () => invoke('system', ...stack, '--save');
  const saved = await save();
  const check = () => invoke('system', ...stack, '--check', saved.digest);
  assert.equal(saved.plan.host.apps[0].origin.releaseId, producer.releaseId);
  assert.deepEqual(saved.plan.host.apps[0].origin.consumer, consumer);
  assert.equal((await check()).mode, 'rechecked');
  for (const selection of [undefined, { ...consumer, releaseId: 'v125' }, { ...consumer, manifestSha256: 'b'.repeat(64) }]) {
    app.release = { ...producer, consumer: selection };
    await assert.rejects(check(), /plan changed/);
  }
  for (const selection of [null, { ...consumer, app: 'other' }, { ...consumer, releaseId: '..' },
    { ...consumer, manifestSha256: 'bad' }, { ...consumer, extra: true }]) {
    app.release = { ...producer, consumer: selection };
    await assert.rejects(save(), /consumer/i);
  }
});

test('host readiness refuses inconsistent supervision, stage, activity, drift, CI and rollback', async t => {
  const { invoke, status, stage, samples, handoff, baseline } = await fixture(t);
  const attempt = () => invoke('user', ...stack, '--save');
  for (const [object, key, value, reason] of [
    [stage, 'state', 'applying', /staged Fleet/],
    [stage.targets[0], 'previous', stage.targets[0].candidate, /runtime hashes/],
    [stage.targets[0], 'ownerId', randomUUID(), /execution owner/],
    [stage.targets[0], 'backupOperations', ['running'], /pending backup/],
    [status.roles.guardian, 'commit', 'e'.repeat(40), /baseline for guardian/],
    [status.execution, 'observedAgeMs', 5001, /fresh active/],
    [status.execution.blockers, 'fileTransfers', 1, /fileTransfers/],
    [status.apps[0].processes[0], 'instances', 1, /Incomplete child/],
    [status.apps[0], 'release', { state: 'confirmed' }, /serving generation/],
    [handoff, 'run_attempt', 2, /attempt changed/],
    [handoff, 'conclusion', 'failure', /Native handoff failed/],
  ]) {
    const old = object[key];
    object[key] = value;
    await assert.rejects(attempt(), reason);
    object[key] = old;
  }
  const changed = structuredClone(status);
  changed.execution.epoch++;
  samples.push(status, changed);
  await assert.rejects(attempt(), /changed during qualification/);
  await fs.writeFile(path.join(baseline.dir, 'runtime.tgz'), 'changed');
  await assert.rejects(attempt(), /checksum differs/);
  await assert.rejects(invoke('system', '--save', '--dry-run'), { code: 'commander.conflictingOption' });
  await assert.rejects(invoke('system', '--review', 'd'.repeat(64)), { code: 'commander.unknownOption' });
});
