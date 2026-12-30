import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { command } from '../../.xec/commands/host-update.js';
import { certifiedHost, requireHostHealth } from '../../.xec/host-update/inventory.js';
import { directInputs, hostPlan, qualificationSample, stagePublication } from '../../.xec/host-update/plan.js';
import { publicationMarker } from '../../.xec/release/published.js';
import policy from '../../.xec/release-policy.mjs';
import { runtimeArtifactDigest } from '../../apps/omnitron/src/shared/runtime-artifact.ts';

const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
const version = '1.2.3', node = '22.23.4';
const write = (file, data) => fs.writeFile(file, JSON.stringify(data));

async function native(root, commit, previous, runId, platformVersion) {
  const dir = path.join(root, commit), runtime = path.join(dir, 'runtime');
  await fs.mkdir(path.join(runtime, 'packages/0/dist'), { recursive: true });
  await write(path.join(runtime, 'packages/0/dist/BUILD.json'), { commit, dirty: false });
  if (platformVersion) await write(path.join(runtime, 'packages/0/package.json'),
    { name: '@omnitron-dev/omnitron', version: platformVersion });
  const sha256 = await runtimeArtifactDigest(runtime), platform = 'linux', arch = 'x64';
  await write(path.join(runtime, 'RUNTIME.json'), { protocol: 1, sha256, nodeVersion: 'v' + node, platform, arch, packages: 1 });
  const bytes = Buffer.from('archive ' + commit);
  await fs.writeFile(path.join(dir, 'runtime.tgz'), bytes);
  await write(path.join(dir, 'NATIVE.json'), { schema: 1, commit, previous, node: 'v' + node, platform, arch,
    runtime: sha256, archive: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length, runId, attempt: 1 });
  return { commit, previous, dir, runtime: sha256, runId };
}

async function fixture(t, intercept, byId = false) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-update-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const baseline = await native(root, 'a'.repeat(40), 'b'.repeat(40), 20, '1.2.2');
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
    const response = intercept?.(tool, args);
    if (response !== undefined) return response;
    if (tool === 'omnitron') {
      if (args.join(' ') === '--json fleet rollout status ' + id) return JSON.stringify({ ok: true, data: fleetSamples.shift() ?? stage });
      assert.deepEqual(args, ['--json', 'remote', 'status', byId ? nodeId : target]);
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
  return { root, run, intent, invoke, status, stage, handoff, baseline, candidate, samples, fleetSamples,
    receipts: path.join(root, '.release-artifacts/host-update') };
}

async function chainFixture(t, separate = false) {
  const name = '@omnitron-dev/omnitron', integrity = 'sha512-' + Buffer.alloc(64).toString('base64');
  const earlier = '1.2.2', backendIntent = randomUUID(), history = [];
  const f = await fixture(t, (tool, args) => {
    const [verb, route] = args;
    if (tool === 'omnitron' && args.join(' ') === '--json fleet rollout status ' + fleet.id)
      return JSON.stringify({ ok: true, data: history.shift() ?? fleet });
    if (tool === 'npm' && route === name + '@' + earlier)
      return JSON.stringify({ name, version: earlier, gitHead: baseline.commit, dist: { integrity } });
    if (tool !== 'gh') return;
    if (verb === 'release' && args[2] === 'v' + earlier) return JSON.stringify({ tagName: 'v' + earlier,
      isDraft: false, isPrerelease: false, publishedAt: '2026-01-01',
      body: publicationMarker({ commit: baseline.commit, version: earlier, artifacts: [{ name, version: earlier, integrity }] }) });
    if (route.endsWith(encodeURIComponent('refs/tags/v' + earlier))) return baseline.commit;
    if (route.includes('head_sha=' + baseline.commit)) return JSON.stringify({ workflow_runs: [ci] });
    if (route.endsWith('/runs/' + ci.id)) return JSON.stringify(ci);
    if (route.endsWith('/runs/' + baseline.runId)) return JSON.stringify(handoff);
    if (route.endsWith('/runs/' + candidate.runId + '/attempts/1/jobs?per_page=100'))
      return JSON.stringify({ total_count: 1, jobs: [job] });
    if (route.endsWith('/jobs/' + job.id + '/logs')) {
      assert.deepEqual(args.slice(2), ['--allow-escape-sequences']);
      return log.join('\r\n');
    }
  });
  const { root, baseline, candidate, status, stage, intent } = f;
  const owner = await native(root, baseline.previous, 'd'.repeat(40), 18);
  const request = (from, to) => path.join(root, ['handoff', to.commit, from.commit, from.runtime, node].join('-') + '.json');
  await write(request(owner, baseline), { workflowCommit: baseline.commit, intent: backendIntent, runId: baseline.runId,
    baseline: [owner.runId, owner.previous, owner.runtime].join(':') });
  if (separate) await fs.unlink(request(baseline, candidate));
  const ci = { ...f.handoff, id: 19, event: 'push', path: '.github/workflows/ci.yml', head_sha: baseline.commit };
  const handoff = { ...f.handoff, id: baseline.runId, head_sha: baseline.commit,
    display_title: 'Handoff ' + owner.commit + ' → ' + baseline.commit + ' · Node ' + node + ' · ' + backendIntent };
  const job = { id: 44, name: 'systemd', status: 'completed', conclusion: 'success', head_sha: candidate.commit,
    run_id: candidate.runId, run_attempt: 1, steps: [{ name: 'Verify the exact deployed receiver from its prior qualification',
      status: 'completed', conclusion: 'success' }] };
  const log = ['2026-01-02T00:00:00.000Z ##[group]Run pnpm exec xec restore-receiver',
    '  PREVIOUS_QUALIFICATION: ' + [baseline.runId, baseline.previous, baseline.runtime].join(':'),
    'Verified receiver ' + baseline.commit + ' ' + baseline.runtime + ' https://github.com/' + policy.repository +
      '/actions/runs/' + baseline.runId, 'unrelated private log line'];
  for (const role of [status.roles.owner, status.roles.guardian])
    Object.assign(role, { version: '1.2.1', commit: owner.commit });
  const stamp = { commit: owner.commit, dirty: false };
  Object.assign(status.execution, { ownerVersion: '1.2.1', ownerBuild: stamp });
  Object.assign(status.execution.supervision, { guardianVersion: '1.2.1', guardianBuild: stamp });
  Object.assign(stage, { reason: null, createdAt: '2026-01-01T03:00:00Z', updatedAt: '2026-01-01T03:03:00Z' });
  stage.targets[0].reason = null;
  const fleet = { ...stage, id: randomUUID(), state: 'succeeded', commit: baseline.commit,
    createdAt: '2026-01-01T02:00:00Z', updatedAt: '2026-01-01T02:03:00Z',
    targets: [{ ...stage.targets[0], state: 'succeeded', previous: owner.runtime, candidate: baseline.runtime }] };
  const args = ['--stack', 'sample/prod', '--owner-baseline', path.join(owner.dir, 'NATIVE.json'),
    '--backend-rollout', fleet.id, ...(separate ? ['--handoff-intent', intent] : [])];
  return { ...f, args, owner, fleet, history, job, log, request };
}

async function projectInputs(root, status, stage, preview) {
  const sha = data => createHash('sha256').update(data).digest('hex');
  const revision = '7'.repeat(40);
  const manifest = Buffer.from(JSON.stringify({ revision, files: { 'app.js': sha('app') } }) + '\n');
  await fs.writeFile(path.join(root, 'release.json'), manifest);
  const archive = path.join(root, 'app.tgz');
  execFileSync('tar', ['-czf', archive, '-C', root, 'release.json']);
  const artifact = sha(await fs.readFile(archive));
  const directory = '/srv/app/releases/' + revision + '-' + artifact.slice(0, 12);
  const registeredDirectory = directory + '/config';
  const report = { schema: 1, nodeId: status.nodeId, stack: 'sample/prod', path: '/srv/app/current/config',
    directory, registeredDirectory, deliverySchema: 2, revision, artifact, manifestSha256: sha(manifest),
    deliverySha256: sha('delivery'), checkedAt: preview.checkedAt, definitionSha256: preview.targets[0].definitionSha256,
    stackDigest: preview.digest, apps: status.apps.map(({ name, generation, pid }) => ({ name, generation, pid })) };
  const receipt = { node: status.target, at: stage.createdAt, artifact, website: revision,
    omnitron: 'b'.repeat(40), operator: 'c'.repeat(40), originHTTPS: 'passed', cloudflareHTTPS: 'passed' };
  const file = path.join(root, 'project.json'), accepted = path.join(root, 'acceptance.json');
  await write(file, report);
  await write(accepted, receipt);
  return { args: ['--project-review', file, '--project-acceptance', accepted, '--project-archive', archive],
    file, report, receipt, accepted, archive };
}

test('qualification for an already upgraded backend requires the exact completed Fleet handoff', async t => {
  const { root, status, owner, baseline, candidate, fleet } = await chainFixture(t);
  const options = { node: status.target, baseline: path.join(baseline.dir, 'NATIVE.json'),
    ownerBaseline: path.join(owner.dir, 'NATIVE.json'), backendRollout: fleet.id };
  const observe = (change = {}, stage = fleet) => qualificationSample(root, { ...options, ...change }, candidate, async args => {
    if (args[0] === 'remote') return status;
    assert.deepEqual(args, ['fleet', 'rollout', 'status', fleet.id]);
    return stage;
  });
  const sample = await observe();
  assert.equal(sample.context.previous, baseline.commit);
  assert.equal(sample.context.previousQualification, [baseline.runId, owner.commit, baseline.runtime].join(':'));
  assert.equal(sample.pair.restore.owner, owner.runtime);
  assert.equal(sample.pair.restore.backend, baseline.runtime);
  await assert.rejects(observe({ ownerBaseline: undefined }), /Supply both/);
  await assert.rejects(observe({ backendRollout: undefined }), /Supply both/);
  await assert.rejects(observe({ ownerBaseline: options.baseline }), /distinct owner/);
  await assert.rejects(observe({}, { ...fleet, state: 'planned' }), /successful Fleet/);
  await assert.rejects(observe({}, { ...fleet, targets: [{ ...fleet.targets[0], candidate: owner.runtime }] }), /hashes/);
  status.execution.supervision.guardianBuild = { commit: baseline.commit, dirty: false };
  await assert.rejects(observe(), /Independent owner/);
});

test('three retained releases bind the original pair, serving backend and next stage to one passive plan', async t => {
  const { args, invoke, fleet, stage, owner, baseline, candidate, history, fleetSamples, status, samples } = await chainFixture(t);
  await assert.rejects(invoke('system', ...args, '--save'), /three runtime previews/);
  const { inputs, reports } = await stackInputs(status, owner, [owner.runtime, baseline.runtime, candidate.runtime]);
  const flags = inputs.flatMap(file => ['--stack-review', file]);
  await assert.rejects(invoke('system', ...args, ...flags.slice(2)), /three runtime previews/);
  await write(inputs[1], { ...reports[1], checkedAt: fleet.updatedAt });
  await assert.rejects(invoke('system', ...args, ...flags), /outdated/);
  await write(inputs[1], reports[1]);
  await assert.rejects(invoke('system', ...args, ...flags, '--save'), /whole-stack project/);
  const project = await projectInputs(owner.dir, status, stage, reports[0]);
  args.unshift(...project.args);
  args.unshift(...flags);
  const { digest, plan } = await invoke('system', ...args, '--save');
  assert.equal(plan.schema, 3);
  assert.equal(plan.activationAuthorized, false);
  assert.equal(plan.pair.selectionVerified, false);
  assert.equal(plan.pair.recoveryVerified, false);
  assert.equal(plan.backendPublication.commit, baseline.commit);
  assert.equal(plan.backendQualification.sourceRun, 19);
  assert.equal(plan.ownerBaseline.commit, owner.commit);
  assert.equal(plan.pair.fleet.id, fleet.id);
  assert.equal(plan.pair.stage.id, stage.id);
  assert.deepEqual(plan.pair.stackReviews.runtimes.map(r => r.runtime), [owner.runtime, baseline.runtime, candidate.runtime]);
  assert.equal(plan.pair.projects[0].registeredDirectory, project.report.registeredDirectory);
  assert.equal(plan.pair.projects[0].definitionSha256, plan.pair.stackReviews.stacks[0].definitionSha256);
  assert.equal(plan.host.apps[0].origin.state, 'unreported');
  assert.equal(plan.pair.projects[0].acceptanceSha256,
    createHash('sha256').update(await fs.readFile(project.accepted)).digest('hex'));
  assert.deepEqual(plan.pair.restore, { owner: owner.runtime, guardian: owner.runtime, backend: baseline.runtime });
  assert.deepEqual(plan.pair.target, { owner: candidate.runtime, guardian: candidate.runtime, backend: candidate.runtime });
  const check = () => invoke('system', ...args, '--check', digest);
  assert.equal((await check()).mode, 'rechecked');
  for (const [change, reason] of [
    [{ nodeId: randomUUID() }, /observation/], [{ apps: [] }, /observation/],
    [{ checkedAt: stage.createdAt }, /observation/],
    [{ definitionSha256: '3'.repeat(64) }, /observation/],
    [{ registeredDirectory: project.report.directory + '-other/config' }, /registration/],
    [{ manifestSha256: '1'.repeat(64) }, /manifest differs/],
    [{ deliverySha256: '9'.repeat(64) }, /plan changed/],
  ]) {
    await write(project.file, { ...project.report, ...change });
    await assert.rejects(check(), reason);
  }
  await write(project.file, project.report);
  await write(project.accepted, { ...project.receipt, node: 'linux-2' });
  await assert.rejects(check(), /acceptance does not identify/);
  await write(project.accepted, project.receipt);
  const original = await fs.readFile(project.archive);
  await fs.appendFile(project.archive, 'changed');
  await assert.rejects(check(), /archive differs/);
  await fs.writeFile(project.archive, original);
  for (const [queue, value] of [[history, fleet], [fleetSamples, stage]]) {
    queue.push(value, { ...value, updatedAt: value.updatedAt.replace('03:00Z', '04:00Z') });
    await assert.rejects(check(), /inventory changed/);
  }
  const drift = structuredClone(status);
  drift.execution.epoch++;
  samples.push(status, drift);
  await assert.rejects(check(), /inventory changed/);
  await assert.rejects(invoke('user', ...args), /staged system/);
  await assert.rejects(invoke('system', ...args, '--after-backend'), /clean baseline for backend/);
  await assert.rejects(invoke('system', ...args.slice(0, -2)), /staged system/);
  await assert.rejects(invoke('system', ...args.slice(0, -1), stage.id), /staged system/);
  await assert.rejects(invoke('system', ...args, '--handoff-intent', randomUUID()), /intent differs/);
  await assert.rejects(invoke('system', ...args, '--stack-review', inputs[0]), /three runtime previews/);
  stage.createdAt = fleet.createdAt;
  await assert.rejects(check(), /idle stage/);
  fleet.targets[0].previous = baseline.runtime;
  await assert.rejects(check(), /hashes differ/);
});

async function completedChain(t, separate = false) {
  const f = await chainFixture(t, separate);
  const { status, args, owner, baseline, candidate, stage } = f;
  stage.state = stage.targets[0].state = 'succeeded';
  status.version = version;
  Object.assign(status.roles.backend, { version, commit: candidate.commit });
  status.build = { commit: candidate.commit, dirty: false };
  const { inputs, reports } = await stackInputs(status, owner, [owner.runtime, baseline.runtime, candidate.runtime]);
  const project = await projectInputs(owner.dir, status, stage, reports[0]);
  const reviews = inputs.flatMap(file => ['--stack-review', file]);
  const invoke = (...extra) => f.invoke('system', ...args, '--after-backend', ...reviews, ...project.args, ...extra);
  return { ...f, review: invoke, inputs, reports, project };
}

test('two completed Fleet handoffs bind A/A/C to C/C/C with independent B evidence and no activation', async t => {
  const { review, fleet, stage, owner, baseline, candidate, status, invoke, args, job } = await completedChain(t, true);
  const { plan, digest } = await review('--save');
  assert.equal(plan.schema, 4);
  assert.equal(plan.activationAuthorized, false);
  assert.equal(plan.pair.selectionVerified, false);
  assert.equal(plan.pair.recoveryVerified, false);
  assert.equal(plan.rollout, stage.id);
  assert.equal(plan.pair.fleet.id, fleet.id);
  assert.deepEqual(plan.pair.handoff, { id: stage.id, createdAt: stage.createdAt, updatedAt: stage.updatedAt });
  assert.ok(!Object.hasOwn(plan.pair, 'stage'));
  assert.equal(plan.host.version, version);
  assert.deepEqual(plan.host.versions, { backend: version, owner: '1.2.1', guardian: '1.2.1' });
  assert.equal(plan.backendPublication.version, '1.2.2');
  assert.equal(plan.backendPublication.commit, baseline.commit);
  assert.equal(plan.publication.commit, candidate.commit);
  assert.equal(plan.qualification.verifiedJob, job.id);
  assert.equal(plan.backendQualification.sourceRun, 19);
  assert.deepEqual(plan.pair.restore, { owner: owner.runtime, guardian: owner.runtime, backend: candidate.runtime });
  assert.deepEqual(plan.pair.target, { owner: candidate.runtime, guardian: candidate.runtime, backend: candidate.runtime });
  assert.deepEqual(plan.pair.stackReviews.runtimes.map(r => r.runtime), [owner.runtime, baseline.runtime, candidate.runtime]);
  assert.equal(plan.pair.projects[0].definitionSha256, plan.pair.stackReviews.stacks[0].definitionSha256);
  assert.equal((await review('--check', digest)).mode, 'rechecked');
  await assert.rejects(invoke('system', ...args), /clean baseline for backend/);
  await assert.rejects(invoke('system', ...args, '--after-backend', '--save'), /three runtime previews/);
  status.roles.backend.commit = baseline.commit;
  await assert.rejects(review('--check', digest), /clean baseline for backend/);
});

test('second handoff requires ordered successes, the original owner and fresh B and C observations', async t => {
  const { review, fleet, stage, baseline, reports, inputs, project, history, fleetSamples, status, samples } = await completedChain(t);
  const { digest } = await review('--save');
  const check = () => review('--check', digest);
  for (const [object, key, value, reason] of [
    [fleet, 'state', 'planned', /successful Fleet/], [stage, 'state', 'uncertain', /successful Fleet/],
    [stage, 'createdAt', fleet.createdAt, /idle stage/], [stage, 'reason', 'partial', /completed Fleet/],
    [stage.targets[0], 'ownerPid', 77, /execution owner/], [fleet.targets[0], 'nodeId', randomUUID(), /execution owner/],
    [stage.targets[0], 'previous', stage.targets[0].candidate, /runtime hashes/],
    [stage.targets[0], 'backupOperations', ['busy'], /pending backup/],
    [status, 'version', '1.2.2', /clean baseline/], [status.build, 'dirty', true, /Running backend/],
  ]) {
    const was = object[key];
    object[key] = value;
    await assert.rejects(check(), reason);
    object[key] = was;
  }
  for (const [queue, value] of [[history, fleet], [fleetSamples, stage]]) {
    queue.push(value, { ...value, updatedAt: value.updatedAt.replace('03:00Z', '04:00Z') });
    await assert.rejects(check(), /inventory changed/);
  }
  samples.push(status, { ...status, pid: 55, roles: { ...status.roles, backend: { ...status.roles.backend, pid: 55 } } });
  await assert.rejects(check(), /inventory changed/);
  await write(inputs[1], { ...reports[1], checkedAt: stage.createdAt });
  await assert.rejects(check(), /outdated/);
  await write(inputs[1], reports[0]);
  await assert.rejects(check(), /conflicting stack review/);
  await write(inputs[1], reports[1]);
  const conflict = structuredClone(reports[2]);
  conflict.backupWindow.infrastructure.digest = '9'.repeat(64);
  await write(inputs[2], conflict);
  await assert.rejects(check(), /infrastructure intents/);
  await write(inputs[2], reports[2]);
  await write(project.file, { ...project.report, checkedAt: stage.createdAt });
  await assert.rejects(check(), /Project observation/);
  await write(project.file, project.report);
  await write(path.join(baseline.dir, 'runtime/packages/0/package.json'),
    { name: '@omnitron-dev/omnitron', version });
  await assert.rejects(check(), /distinct intermediate/);
});

test('independent dispatch needs the successful restore job, exact input, output and intent, never a synthetic receipt', async t => {
  const { args, invoke, job, log, baseline, candidate, request } = await chainFixture(t, true);
  const run = () => invoke('system', ...args);
  await assert.rejects(invoke('system', ...args.slice(0, -2)), /Missing handoff/);
  const result = await run();
  assert.equal(result.plan.qualification.verifiedJob, job.id);
  assert.equal(JSON.stringify(result).includes('private log line'), false);
  await assert.rejects(fs.stat(request(baseline, candidate)), { code: 'ENOENT' });
  await assert.rejects(invoke('system', ...args.slice(0, -1), randomUUID()), /input identity/);
  job.run_attempt++;
  await assert.rejects(run(), /unique successful/);
  job.run_attempt--;
  job.steps[0].conclusion = 'skipped';
  await assert.rejects(run(), /unique successful/);
  job.steps[0].conclusion = 'success';
  log.push(log[2]);
  await assert.rejects(run(), /ambiguous/);
  log.pop();
  log.push(log[1].replace(baseline.runtime, candidate.runtime));
  await assert.rejects(run(), /different receiver qualification/);
  log.pop();
  log[2] = log[2].replace(baseline.runtime, candidate.runtime);
  await assert.rejects(run(), /different receiver/);
});

test('direct preflight verifies a separate Linux handoff before staging and preserves local evidence', async t => {
  const { root, run, baseline, candidate, intent, job, log, request } = await chainFixture(t, true);
  const file = request(baseline, candidate);
  const verify = handoffIntent => directInputs({ version, targetCommit: candidate.commit, handoffIntent,
    baseline: path.join(baseline.dir, 'NATIVE.json'), runtime: path.join(candidate.dir, 'runtime') },
  { root, run: (cwd, tool, args, options) => {
    assert.ok(['gh', 'npm'].includes(tool), 'no receiver commands before successful qualification');
    return run(cwd, tool, args, options);
  } });
  await assert.rejects(verify(undefined), /Missing handoff/);
  await assert.rejects(verify('unbound'), /intent UUID/);
  await assert.rejects(verify(randomUUID()), /input identity/);
  const pins = await verify(intent);
  assert.deepEqual(pins.map(p => p.runtime), [baseline.runtime, candidate.runtime]);
  assert.ok(!JSON.stringify(pins).includes('private log line'));
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  job.conclusion = 'failure';
  await assert.rejects(verify(intent), /unique successful/);
  job.conclusion = 'success';
  job.run_attempt++;
  await assert.rejects(verify(intent), /unique successful/);
  job.run_attempt--;
  const output = log.splice(2, 1);
  await assert.rejects(verify(intent), /Incomplete or ambiguous/);
  log.splice(2, 0, ...output);
  const conflict = { intent: randomUUID(), workflowCommit: candidate.commit, runId: candidate.runId,
    baseline: [baseline.runId, baseline.previous, baseline.runtime].join(':') };
  await write(file, conflict);
  await assert.rejects(verify(intent), /intent differs/);
  assert.deepEqual(JSON.parse(await fs.readFile(file)), conflict);
  const matching = { ...conflict, intent };
  await write(file, matching);
  assert.deepEqual(await verify(intent), pins);
  job.steps[0].conclusion = 'skipped';
  await assert.rejects(verify(intent), /unique successful/);
  assert.deepEqual(await verify(undefined), pins);
  assert.deepEqual(JSON.parse(await fs.readFile(file)), matching);
});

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
async function stackInputs(status, baseline, runtimes) {
  const { tsImport } = await import('tsx/esm/api');
  const { stackStopReview } = await tsImport('../../apps/omnitron/src/project/stack-stop-review.ts', import.meta.url);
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
    for (const target of runtimes) {
      reports.push({ ...review, checkedAt: '2026-01-02T00:00:00.000Z', privateValue: 'omit from plan',
        backupWindow: { minutes: 15, target, infrastructure: { schemaScope: 'node',
          digest: runtimes.length === 3 && target === runtimes[1] ? runtimes[2] : target,
          database, containers: [redis] } } });
    }
  }
  const inputs = reports.map((_, i) => path.join(baseline.dir, 'stack-preview-' + i + '.json'));
  for (const [i, file] of inputs.entries()) await write(file, reports[i]);
  return { inputs, reports, redis, database };
}

test('replays both runtime previews against all serving generations without authorizing a stop', async t => {
  const { invoke, status, baseline, candidate } = await mixedFixture(t);
  const { inputs, reports, redis, database } = await stackInputs(status, baseline, [baseline.runtime, candidate.runtime]);
  const args = inputs.flatMap(file => ['--stack-review', file]);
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

test('ordinary qualification detects a different serving inventory around CI even for the same revision', async t => {
  const { root, baseline, candidate, status } = await fixture(t);
  const observe = async sample => qualificationSample(root, { node: status.target, baseline: path.join(baseline.dir, 'NATIVE.json') },
    candidate, async args => {
      assert.deepEqual(args, ['remote', 'status', status.target]);
      return sample;
    });
  const before = await observe(status);
  assert.doesNotMatch(JSON.stringify(before), /never export/);
  status.execution.observedAgeMs++;
  assert.deepEqual(await observe(status), before);
  for (const change of [
    value => { value.execution.owner.id = randomUUID(); },
    value => { value.execution.epoch++; },
    value => { value.apps[0].generation = randomUUID(); },
    value => { value.apps[0].restarts++; },
    value => { value.apps[0].processes[0].pid++; },
  ]) {
    const next = structuredClone(status);
    change(next);
    assert.notDeepEqual(await observe(next), before);
  }
});

test('a fully observed target stops repeated qualification and host planning without claiming acceptance', async t => {
  const { invoke, root, candidate, status, baseline, receipts } = await fixture(t);
  const { commit } = candidate;
  status.version = version;
  for (const role of [status.build, ...Object.values(status.roles)]) Object.assign(role, { version, commit });
  const expected = { code: 'HOST_TARGET_OBSERVED' };
  await assert.rejects(qualificationSample(root, { node: status.target, baseline: path.join(baseline.dir, 'NATIVE.json') },
    { version, commit }, async () => status), expected);
  await assert.rejects(invoke('system', ...stack, '--save'), expected);
  await assert.rejects(fs.access(receipts), { code: 'ENOENT' });
  status.roles.guardian.dirty = true;
  await assert.rejects(invoke('system', '--dry-run'), /clean baseline/);
});

test('a transient pending certificate replays only the Fleet and status reads on the same saved plan', async t => {
  const calls = [];
  const { invoke, status, samples } = await fixture(t, (tool, args) => { calls.push([tool, args[0], args[1]].join(' ')); });
  const saved = await invoke('system', ...stack, '--save');
  const normal = calls.splice(0);
  const pending = structuredClone(status);
  pending.execution.recovery.status = 'pending';
  pending.execution.observedAgeMs++;
  samples.push(pending, status, pending, status);
  const report = await invoke('system', ...stack, '--check', saved.digest);
  assert.equal(report.mode, 'rechecked');
  assert.equal(report.digest, saved.digest);
  assert.deepEqual(report.plan, saved.plan);
  assert.equal(report.plan.activationAuthorized, false);
  assert.equal(samples.length, 0);
  assert.deepEqual(calls.filter(c => !c.startsWith('omnitron ')), normal.filter(c => !c.startsWith('omnitron ')));
  assert.deepEqual(calls.filter(c => c.startsWith('omnitron ')), Array(4).fill(['omnitron --json fleet', 'omnitron --json remote']).flat());
  const changed = structuredClone(pending);
  changed.execution.epoch++;
  samples.push(changed);
  await assert.rejects(invoke('system', ...stack, '--check', saved.digest), /plan changed.*owner epoch/);
});

test('only pending on an idle, valid and unchanged receiver is retryable', async t => {
  const { status, baseline, stage, invoke, samples, fleetSamples, receipts } = await fixture(t);
  const pending = structuredClone(status);
  pending.execution.recovery.status = 'pending';
  const invalid = structuredClone(stage);
  invalid.targets[0].candidate = baseline.runtime;
  fleetSamples.push(invalid);
  samples.push(pending);
  await assert.rejects(invoke('system', ...stack, '--save'), /runtime hashes differ/);
  const input = { status: pending, node: status.target, previous: baseline.commit, receipts: { stage } };
  const ready = { ...input, status };
  const expected = await certifiedHost(async () => ready, (_, sample) => sample);
  for (const initial of [input, ready]) {
    const changed = structuredClone(initial);
    changed.status.execution.epoch++;
    await assert.rejects(certifiedHost(async () => changed, (_, sample) => sample, expected, undefined, {
      wait: async () => assert.fail('known drift must not be retried'),
    }), /receiver inventory changed.*owner epoch/);
  }
  for (const [change, message] of [
    [value => { value.status.execution.epoch++; }, /owner epoch changed/],
    [value => { value.status.apps[0].restarts++; }, /application inventory changed/],
    [value => { value.receipts.stage.updatedAt = '2026-12-31'; }, /Fleet receipts changed/],
    [value => { value.status.execution.blockers.fileTransfers = 1; }, /busy or unknown/],
    [value => { value.status.execution.recovery.status = 'unavailable'; }, /certificate is unavailable/],
    [value => { value.status.roles.owner.dirty = true; }, /clean baseline for owner/],
  ]) {
    const next = structuredClone(input);
    next.status.execution.recovery.status = 'ready';
    change(next);
    const queue = [input, next];
    await assert.rejects(certifiedHost(async () => queue.shift(), () => {}, undefined, undefined, { wait: async () => {} }), message);
    assert.equal(queue.length, 0);
  }
  await assert.rejects(fs.access(receipts), { code: 'ENOENT' });
});

test('only an isolated retrospective stall can await a new healthy report on the same owner', async t => {
  const { status, baseline } = await fixture(t);
  const validate = ({ status }, sample) => requireHostHealth(status, sample);
  const epoch = 1_800_000_000_000;
  let ms, samples;
  const probe = hook => {
    ms = samples = 0;
    return certifiedHost(async () => {
      ++samples;
      const s = structuredClone(status), timestamp = epoch + ms;
      s.execution.connection.observedAt = new Date(timestamp - s.execution.observedAgeMs).toISOString();
      s.health = { timestamp, overall: 'degraded', daemon: { status: 'degraded',
        indicators: [{ name: 'memory', status: 'pass' }, { name: 'event-loop-stalls', status: 'warn' }] },
        apps: Object.fromEntries(s.apps.map(a => [a.name, { generation: a.generation, status: 'healthy',
          checks: [{ name: 'ready', status: 'pass' }] }])) };
      hook(s);
      return { status: s, node: s.target, previous: baseline.commit };
    }, validate, undefined, undefined, { now: () => ms, wait: async n => { ms += n; } });
  };
  assert.equal(await probe(s => {
    if (ms >= 300_000) {
      s.health.overall = s.health.daemon.status = 'healthy';
      s.health.daemon.indicators[1].status = 'pass';
    }
  }), epoch + 300_000);
  assert.equal(samples, 31);
  await assert.rejects(probe(() => {}), { code: 'HOST_HEALTH_UNCONFIRMED' });
  assert.equal(ms, 315_000);
  await assert.rejects(probe(s => { if (samples === 2) s.execution.epoch++; }), /epoch changed/);
  assert.equal(samples, 2);
  for (const change of [
    s => s.health.daemon.indicators[0].status = 'warn',
    s => s.health.daemon.indicators[1].name = 'other',
    s => s.health.apps[s.apps[0].name].generation = randomUUID(),
  ]) {
    await assert.rejects(probe(change), { code: 'HOST_HEALTH_UNCONFIRMED' });
    assert.equal(samples, 1);
  }
});

test('pending recovery has a monotonic deadline with capped read timeouts and cancellation', async t => {
  const { status, baseline, stage } = await fixture(t);
  status.execution.recovery.status = 'pending';
  const input = { status, node: status.target, previous: baseline.commit, receipts: { stage } };
  const budgets = [];
  const read = async budget => {
    budgets.push(budget());
    return input;
  };
  let time = 0;
  await assert.rejects(certifiedHost(read, () => {}, undefined, undefined,
    { now: () => time, wait: async ms => { time += ms; } }), { code: 'HOST_RECOVERY_PENDING' });
  assert.equal(time, 30_000);
  assert.equal(budgets.length, 30);
  assert.deepEqual([budgets[0], budgets[1], budgets.at(-1)], [60_000, 29_000, 1000]);
  time = 0;
  const late = structuredClone(input);
  late.status.execution.recovery.status = 'ready';
  await assert.rejects(certifiedHost(async () => {
    if (!time) return input;
    time += 29_000;
    return late;
  }, () => {}, undefined, undefined, { now: () => time, wait: async ms => { time += ms; } }),
  { code: 'HOST_RECOVERY_PENDING' });
  const controller = new AbortController();
  await assert.rejects(certifiedHost(read, () => {}, undefined, controller.signal, {
    wait: async () => controller.abort(),
  }), { name: 'AbortError' });
  assert.equal(budgets.length, 31);
  await assert.rejects(certifiedHost(async () => { throw Error('lost status reply'); }, () => {}, undefined, undefined, {
    wait: async () => assert.fail('uncertain read cannot be retried'),
  }), /lost status reply/);
});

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

async function directFixture(t, byId = false) {
  const f = await fixture(t, undefined, byId);
  Object.assign(f.stage, { reason: null, createdAt: '2026-01-01T03:00:00Z', updatedAt: '2026-01-01T03:03:00Z' });
  f.stage.targets[0].reason = null;
  const { reports, inputs } = await stackInputs(f.status, f.baseline, [f.baseline.runtime, f.candidate.runtime]);
  // Both builds must intend to retain exactly the same infrastructure.
  reports[0].backupWindow.infrastructure.digest = reports[1].backupWindow.infrastructure.digest;
  await write(inputs[0], reports[0]);
  const args = ['--direct', '--stack', 'sample/prod'];
  const previews = inputs.flatMap(file => ['--stack-review', file]);
  return { ...f, args, previews, inputs, reports };
}

test('one passive Fleet stage binds A/A/A to C/C/C, the original project and the receiver parser', async t => {
  const { root, invoke, status, stage, baseline, candidate, reports, args, previews } = await directFixture(t);
  const project = await projectInputs(root, status, stage, reports[0]);
  const save = (...extra) => invoke('system', ...args, ...extra, '--save');
  await assert.rejects(save(), /both runtime reviews/);
  await assert.rejects(save(...previews.slice(2)), /both runtime previews/);
  await assert.rejects(save(...previews), /complete application origins/);
  const result = await save(...previews, ...project.args);
  const { plan, digest } = result;
  assert.equal(result.operatorBuilds.state, 'requires-direct-rehearsal');
  assert.equal(plan.schema, 5);
  assert.equal(plan.activationAuthorized, false);
  assert.equal(plan.pair.stage.id, stage.id);
  assert.equal(plan.pair.fleet, undefined);
  assert.equal(plan.pair.handoff, undefined);
  assert.equal(plan.ownerBaseline, undefined);
  assert.equal(plan.backendQualification, undefined);
  assert.equal(plan.backendPublication, undefined);
  const roles = runtime => ({ owner: runtime, guardian: runtime, backend: runtime });
  assert.deepEqual(plan.pair.restore, roles(baseline.runtime));
  assert.deepEqual(plan.pair.target, roles(candidate.runtime));
  assert.deepEqual(plan.pair.stackReviews.runtimes.map(r => r.runtime), [baseline.runtime, candidate.runtime]);
  assert.equal(plan.pair.stackReviews.stacks[0].definitionSha256, project.report.definitionSha256);
  assert.equal(plan.pair.projects[0].artifact, project.report.artifact);
  const { tsImport } = await import('tsx/esm/api');
  const { parsePairPlan } = await tsImport('../../apps/omnitron/src/commands/systemd-pair-plan.ts', import.meta.url);
  const parsed = parsePairPlan(plan, digest);
  assert.deepEqual(parsed.request, { ...roles(baseline.runtime), target: candidate.runtime });
  assert.equal(parsed.previousBackend, undefined);
  const check = () => invoke('system', ...args, ...previews, ...project.args, '--check', digest);
  assert.equal((await check()).mode, 'rechecked');
  await write(project.file, { ...project.report, apps: [] });
  await assert.rejects(check(), /Project observation differs/);
});

test('direct stages reject mixed handoffs, partial stack evidence, resource drift and new generations', async t => {
  const { invoke, status, stage, baseline, args, previews, inputs, reports } = await directFixture(t);
  await assert.rejects(invoke('user', ...args), /unmixed/);
  await assert.rejects(invoke('system', ...args, '--after-backend'), /unmixed/);
  await assert.rejects(invoke('system', ...args, '--owner-baseline', path.join(baseline.dir, 'NATIVE.json')), /unmixed/);
  const [app] = status.apps;
  app.release = { state: 'confirmed', launchId: app.generation, releaseId: 'r', artifactSha256: '1'.repeat(64),
    manifestSha256: '2'.repeat(64), treeSha256: '3'.repeat(64) };
  const review = (...extra) => invoke('system', ...args, ...previews, ...extra);
  stage.reason = 'not idle';
  await assert.rejects(review(), /idle qualified/);
  stage.reason = null;
  stage.state = 'succeeded';
  await assert.rejects(review(), /planned, staged/);
  stage.state = 'planned';
  const { plan, digest } = await review('--save');
  assert.equal(plan.pair.projects, undefined);
  const check = () => review('--check', digest);
  assert.equal((await check()).mode, 'rechecked');
  for (const [change, reason] of [
    [r => { r.backupWindow.infrastructure.digest = baseline.runtime; }, /infrastructure intents differ/],
    [r => { r.backupWindow.infrastructure.database = null; }, /infrastructure differs/],
    [r => { r.backupWindow.infrastructure.containers[0].action = 'replace'; }, /Ambiguous retained/],
    [r => { r.backupWindow.target = baseline.runtime; }, /conflicting/],
    [r => { r.checkedAt = stage.createdAt; }, /outdated/],
  ]) {
    const report = structuredClone(reports[1]);
    change(report);
    await write(inputs[1], report);
    await assert.rejects(check(), reason);
  }
  await write(inputs[1], reports[1]);
  app.release.launchId = app.generation = randomUUID();
  await assert.rejects(check(), /running generations/);
});

async function directOperator(root, builds) {
  const sha = value => createHash('sha256').update(value).digest('hex');
  const encode = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const directory = path.join(root, 'independent-operator');
  await fs.mkdir(directory);
  const operator = 'e'.repeat(40), operatorDigest = sha('operator'), archive = Buffer.from('test archive');
  const native = encode({ ...builds[1], commit: operator, previous: builds[1].commit, runtime: operatorDigest, runId: 34,
    archive: sha(archive), bytes: archive.length });
  const proof = encode({ schema: 3, intent: randomUUID(), workflow: operator, run: '35', attempt: '1',
    automaticReturn: { hostReview: sha('failed-host'), review: sha('failed-plan'), stacks: 3, applications: 3,
      revisions: [1, 2, 3], phase: 'rolled-back', unhealthyMs: 30_000, observations: 3, failedGenerationSha256: sha('failed') },
    direct: { hostReview: sha('host'), review: sha('plan'), stacks: 3, applications: 3, revisions: [3, 4, 5] },
    finalRevision: 5, operator, operatorDigest, builds, applied: true, restored: true, resultSha256: sha('result') });
  const descriptor = Buffer.from(JSON.stringify({ schema: 1, kind: 'system-transition-operator', activationAuthorized: false,
    operator, operatorDigest, nativeSha256: sha(native), archiveSha256: sha(archive), bytes: archive.length, proofSha256: sha(proof) }));
  for (const [name, data] of [['operator.json', descriptor], ['NATIVE.json', native], ['runtime.tgz', archive],
    ['system-transition-proof.json', proof]]) await fs.writeFile(path.join(directory, name), data);
  return { directory, descriptor, native, proof };
}

test('one live deployment consumes preflight only once, then a separate check revalidates every input', async t => {
  const { root, run, status, stage, baseline, candidate, inputs, receipts, fleetSamples } = await directFixture(t, true);
  const app = status.apps[0];
  app.release = { state: 'confirmed', launchId: app.generation, releaseId: 'r', artifactSha256: '1'.repeat(64),
    manifestSha256: '2'.repeat(64), treeSha256: '3'.repeat(64) };
  const p = { version, baseline: path.join(baseline.dir, 'NATIVE.json'), runtime: path.join(candidate.dir, 'runtime'),
    targetCommit: candidate.commit, nodeId: status.nodeId, requestId: stage.id };
  const plan = { ...p, direct: true, scope: 'system', node: p.nodeId, rollout: p.requestId,
    stack: ['sample/prod'], stackReview: inputs };
  const calls = [];
  const services = { root, run: (cwd, tool, args, options) => {
    calls.push(tool === 'omnitron' ? args[1] : tool);
    return run(cwd, tool, args, options);
  } };
  const preflightBuilds = await directInputs(p, services);
  const { directory, descriptor } = await directOperator(root, preflightBuilds);
  const save = { ...plan, save: true, operatorDirectory: directory, operatorReview: createHash('sha256').update(descriptor).digest('hex') };
  const draft = builds => hostPlan(version, save, { ...services, preflightBuilds: builds });
  const input = { node: [p.nodeId], runtime: [p.runtime], requestId: p.requestId, managedRegistry: p.managedRegistry };
  const prepare = builds => stagePublication(builds, root, version, input);
  assert.equal(calls.filter(tool => tool === 'npm').length, 1);
  calls.length = 0;
  const release = await prepare(preflightBuilds);
  assert.deepEqual(calls, []);
  await assert.rejects(prepare(preflightBuilds), /preflight/);
  await assert.rejects(prepare(structuredClone(preflightBuilds)), /preflight/);
  const saved = await draft(preflightBuilds);
  assert.deepEqual(saved.plan.publication, release);
  assert.deepEqual(calls, ['fleet', 'remote', 'fleet', 'remote']);
  assert.equal(saved.mode, 'rechecked');
  assert.equal(saved.delivery.descriptor.hostReview, saved.digest);
  await assert.rejects(hostPlan(version, save, services), /only.*--check/);
  assert.equal(saved.plan.activationAuthorized, false);
  await assert.rejects(draft(preflightBuilds), /preflight/);
  await assert.rejects(draft(structuredClone(preflightBuilds)), /preflight/);
  const check = () => hostPlan(version, { ...plan, check: saved.digest }, services);
  assert.equal((await check()).mode, 'rechecked');
  assert.equal(calls.filter(tool => tool === 'npm').length, 1);
  assert.ok(calls.includes('gh'));
  const descriptorFile = path.join(receipts, saved.delivery.sha256 + '.plan.json');
  await fs.unlink(descriptorFile);
  fleetSamples.push(stage, { ...stage, updatedAt: '2026-01-01T03:04:00Z' });
  await assert.rejects(draft(await directInputs(p, services)), /changed during qualification/);
  await assert.rejects(fs.access(descriptorFile), { code: 'ENOENT' });
  const rename = fs.rename;
  const tamper = t.mock.method(fs, 'rename', async (src, dest) => {
    await rename(src, dest);
    if (dest === path.join(receipts, saved.digest + '.json')) await fs.appendFile(dest, ' ');
  });
  try { await assert.rejects(draft(await directInputs(p, services)), /Saved plan differs/); }
  finally { tamper.mock.restore(); }
  await assert.rejects(fs.access(descriptorFile), { code: 'ENOENT' });
  for (const change of [{ node: [randomUUID()] }, { node: [p.nodeId, randomUUID()] }, { runtime: [p.baseline] },
    { requestId: randomUUID() }, { managedRegistry: true }])
    await assert.rejects(stagePublication(await directInputs(p, services), root, version, { ...input, ...change }), /preflight/);
  await assert.rejects(stagePublication(await directInputs(p, services), root, version + '-rc.1', input), /preflight/);
  const fresh = await directInputs(p, services);
  await assert.rejects(hostPlan(version, { ...plan, check: saved.digest },
    { ...services, preflightBuilds: fresh }), /preflight/);
  const another = await directInputs(p, services);
  await assert.rejects(hostPlan(version, { ...save, managedRegistry: true },
    { ...services, preflightBuilds: another }), /preflight/);
  const stale = await directInputs(p, services);
  const file = path.join(candidate.dir, 'NATIVE.json');
  await write(file, { ...stale[1], attempt: 2 });
  await assert.rejects(prepare(stale), /preflight/);
  await assert.rejects(draft(stale), /preflight/);
  await write(file, stale[1]);
  await fs.appendFile(path.join(p.runtime, 'packages/0/dist/BUILD.json'), ' ');
  await assert.rejects(check(), /runtime tree digest differs/);
  await assert.rejects(directInputs(p, services), /runtime tree digest differs/);
  await fs.appendFile(path.join(baseline.dir, 'runtime.tgz'), '?');
  await assert.rejects(check(), /archive checksum differs/);
  await assert.rejects(directInputs(p, services), /archive checksum differs/);
});

test('direct qualification and the delivered plan cover the same two builds and current stack generations', async t => {
  const { root, run, status, stage, baseline, candidate, reports, inputs, receipts } = await directFixture(t, true);
  const p = { version, baseline: path.join(baseline.dir, 'NATIVE.json'), nodeId: status.nodeId, requestId: stage.id,
    targetCommit: candidate.commit, runtime: path.join(candidate.dir, 'runtime') };
  const preflight = overrides => directInputs({ ...p, ...overrides }, { root, run: (cwd, command, args, options) => {
    assert.notEqual(command, 'omnitron', 'qualification precedes the first stage or receiver request');
    return run(cwd, command, args, options);
  } });
  const builds = await preflight();
  assert.deepEqual(builds.map(b => b.runtime), [baseline.runtime, candidate.runtime]);
  await assert.rejects(preflight({ targetCommit: baseline.commit }), /selected direct update/);
  await assert.rejects(preflight({ baseline: path.join(root, 'other.json') }), /physical native/);

  const project = await projectInputs(root, status, stage, reports[0]);
  // A pinned project identifies deployed bytes, never a past launch.
  project.report.apps[0].generation = randomUUID();
  await write(project.file, project.report);
  const sha = value => createHash('sha256').update(value).digest('hex');
  const pin = { reportDigest: sha(JSON.stringify(project.report)), acceptanceDigest: sha(await fs.readFile(project.accepted)) };
  const review = (overrides, preflightBuilds) => hostPlan(version, { ...p, node: status.nodeId, scope: 'system', direct: true,
    rollout: stage.id, stack: ['sample/prod'], stackReview: inputs, projectReview: [project.file],
    projectAcceptance: [project.accepted], projectArchive: [project.archive], projectPins: [pin], ...overrides }, { root, run, preflightBuilds });
  await assert.rejects(review({ projectPins: undefined }), /Project observation differs/);
  await assert.rejects(review({ projectPins: [{ ...pin, reportDigest: sha('old') }] }), /Project observation differs/);
  await assert.rejects(review({ projectPins: [{ ...pin, acceptanceDigest: sha('old') }] }), /Pinned project acceptance/);
  const { digest, plan } = await review({ save: true });
  assert.equal(plan.host.apps[0].generation, status.apps[0].generation);
  assert.equal(plan.pair.stackReviews.stacks[0].digest, reports[0].digest);

  const { directory, descriptor, native, proof } = await directOperator(root, builds);
  const operator = { operatorDirectory: directory, operatorReview: sha(descriptor) };
  const reads = t.mock.method(fs, 'readFile');
  const combined = await review({ save: true, ...operator }, builds);
  reads.mock.restore();
  for (const file of [project.file, project.accepted, ...inputs])
    assert.equal(reads.mock.calls.filter(call => call.arguments[0] === file).length, 1);
  const check = () => review({ check: digest, ...operator });
  const { operatorBuilds, delivery } = await check();
  assert.deepEqual(combined.delivery, delivery);
  assert.deepEqual(combined.plan, plan);
  assert.equal(operatorBuilds.state, 'matched');
  const { tsImport } = await import('tsx/esm/api');
  const { verifyOperatorInputs, verifyPlanInputs } =
    await tsImport('../../apps/omnitron/src/commands/system-delivery-inputs.ts', import.meta.url);
  const op = verifyOperatorInputs(descriptor, sha(descriptor), native, proof);
  const result = verifyPlanInputs(await fs.readFile(path.join(receipts, delivery.sha256 + '.plan.json')),
    delivery.sha256, await fs.readFile(path.join(receipts, digest + '.json')), status.nodeId, op);
  assert.equal(result.hostReview, digest);
  await fs.appendFile(path.join(directory, 'runtime.tgz'), '?');
  await assert.rejects(check(), /rehearsed operator differ/);
});

test('a status alias that equals the requested UUID cannot substitute for the registered node', async t => {
  const { status, baseline } = await fixture(t);
  const node = randomUUID();
  status.target = node;
  await assert.rejects(certifiedHost(async () => ({ status, node, previous: baseline.commit }),
    (_, sample) => sample), /different registered receiver/);
});
