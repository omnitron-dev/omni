import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { releaseCommand } from '@xec-sh/ops/release';
import { command } from '../../.xec/commands/update.js';
import { installationEvidence, placementFile, updateBranch, waitForAutomationInputs } from '../../.xec/release/stack-auto.js';
import { readDeployment, reviewSwitch } from '../../.xec/release/stack-handoff.js';
import { preservationFor } from '../../.xec/release/stack.js';
import { bindIssuer, buildRun, capacitySuccessor, issuerTemplate, servingSdkReceipt, snapshot, stagePublisher } from '../../.xec/release/stack-issuer.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const sdk = 'c'.repeat(40);
const scope = { project: 'sample', stack: 'prod', nodeId: 'recipient' };
const noop = () => {};
const app = 'api';

test('stack-auto CLI keeps activation flags out of preparation and accepts explicit full reconciliation', async () => {
  const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
  const parse = async (name, ...args) => {
    const program = new Command().exitOverride().configureOutput({ writeErr: noop });
    command(program);
    const sub = program.commands.find(c => c.name() === 'update').commands.find(c => c.name() === name);
    sub.action(noop);
    await program.parseAsync(['update', name, ...args], { from: 'user' });
    return sub.opts();
  };
  const auto = (...args) => parse('stack-auto', 'policy', ...args);
  const manual = (...args) => parse('stack', 'profile', 'release', ...args);
  assert.deepEqual(await auto('--until', 'build'), { until: 'build' });
  assert.deepEqual(await auto('--until', 'prepare', '--stage-direct-gateway'),
    { until: 'prepare', stageDirectGateway: true });
  assert.deepEqual(await auto('--until', 'prepare', '--stage-direct-gateway', '--stage-gateway-lua'),
    { until: 'prepare', stageDirectGateway: true, stageGatewayLua: true });
  await assert.rejects(auto('--stage-gateway-lua', '--dry-run'), /cannot be used with/);
  await assert.rejects(auto('--stage-gateway-lua', '--transition', 'preserve'), /cannot be used with/);
  for (const transition of ['preserve', 'seamless', 'reconcile']) {
    assert.equal((await auto('--transition', transition)).transition, transition);
    assert.deepEqual(await manual('--transition', transition, '--review', hash('plan')), { transition, review: hash('plan') });
    await assert.rejects(auto('--transition', transition, '--until', 'prepare'), /cannot be used with/);
  }
  for (const invoke of [auto, manual]) await assert.rejects(invoke('--transition', 'implicit'), /Allowed choices/);
});

async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'automatic-')));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const repository = join(directory, 'work');
  await mkdir(repository);
  const git = (...args) => releaseCommand(repository, 'git', args);
  await git('init', '-qb', 'main');
  await git('config', 'user.email', 'test@localhost');
  await git('config', 'user.name', 'Test');
  const profile = { schema: 1, ...scope, repository, console: 'http://localhost:9800',
    publication: { provider: 'git', remote: 'origin', branch: 'main', prefix: 'releases' } };
  const policy = { directory, profile, builder: { sdk }, destination: 'srv/.omnitron/releases' };
  const prepared = new Map(), starts = [], issued = [], copied = [];
  const add = async release => {
    await git('commit', '--allow-empty', '-qm', release);
    const commit = await git('rev-parse', 'HEAD');
    const doc = JSON.stringify({ id: release, project: { commit }, omni: { commit: sdk },
      artifacts: [{ app, sha256: hash(release) }] });
    const receipt = { ...scope, release, protocol: 1, commit, omniCommit: sdk, digest: hash(release + 'proof'),
      manifestSha256: hash(doc), declarationsSha256: hash('config') };
    prepared.set(release, { receipt, doc });
    return receipt;
  };
  const first = await add('one'), second = await add('two');
  const serving = (r, deploymentOperation) => {
    const selectedRelease = { id: r.release, manifestSha256: r.manifestSha256 };
    const generation = 'gen-' + r.release;
    const appInfo = { name: app, pid: 11, generation };
    const consumer = { app, releaseId: r.release, manifestSha256: r.manifestSha256 };
    return { selectedRelease, infrastructure: { ready: true }, deploymentOperation,
      apps: [{ ...appInfo, status: 'online', health: 'healthy', release: { ...consumer, consumer, state: 'confirmed',
        launchId: generation, artifactSha256: hash(r.release) } }],
      launchConfirmation: { ...selectedRelease, nodeId: scope.nodeId, apps: [appInfo] } };
  };
  let current = serving(first), measurement = 0;
  const ref = receipt => ({ release: receipt.release, prepared: receipt.digest });
  const plan = (next, back) => ({ ...scope, ...ref(next), rollback: ref(back),
    stop: { digest: hash('stop') }, digest: hash(next.release + back.release) });
  const forward = plan(second, first);
  const operation = (plan, phase) => ({ nodeId: scope.nodeId, phase, release: plan.release,
    manifestSha256: prepared.get(plan.release).receipt.manifestSha256, review: plan.digest, rollbackRelease: plan.rollback.release });
  const projects = {
    getStack: async () => current.deploymentOperation?.phase === 'confirmed' ? {
      ...current, launchConfirmation: { ...current.launchConfirmation, confirmedAt: new Date(0).toISOString() },
      health: { status: 'healthy', observedAt: new Date(++measurement * 5000).toISOString(),
        apps: [{ name: app, status: 'healthy' }] },
    } : current,
    getProject: async () => ({ name: scope.project, path: repository }),
    listRemoteReleasePreparations: async () => [...prepared.values()].map(({ receipt }) => ({
      ...scope, release: receipt.release, manifestSha256: receipt.manifestSha256, state: 'prepared',
      preparedDigest: receipt.digest, fileTransferId: 'files', producer: { gates: [{ status: 'passed' }] } })),
    checkRemoteReleaseSource: async ({ release }) => prepared.get(release).receipt,
    checkRelease: async ({ release }) => ({ ok: true, deployment: plan(prepared.get(release).receipt, first) }),
    deployReviewedRelease: async request => {
      starts.push(request);
      const r = prepared.get(request.release).receipt;
      current = serving(r, operation((await projects.checkRelease(request)).deployment, 'confirmed'));
    },
  };
  const options = {
    wait: async () => {},
    issue: async (_, __, ___, state) => {
      issued.push(state.commit);
      return { role: 'candidate', sdk, ...[...prepared.values()].find(s => s.receipt.commit === state.commit).receipt };
    },
    stage: async (_, next) => { copied.push(next.release); return next; },
  };
  return { policy, projects, first, second, starts, issued, copied, prepared, add, forward, plan, serving, operation,
    select: info => { current = info; },
    run: extra => updateBranch(policy, { projects }, { ...options, ...extra }) };
}

test('default activation preserves infrastructure across a lost reply with one immutable build and copy', async t => {
  const { run, starts, issued, copied, second, probes } = await retained(t);
  const preview = await run({ dryRun: true });
  assert.equal(preview.state, 'build-required');
  assert.equal(preview.transition, 'preserve');
  assert.equal(issued.length, 0);
  assert.equal((await run()).state, 'confirmed');
  assert.ok(probes() >= 3);
  assert.equal((await run()).state, 'current');
  assert.deepEqual(issued, [second.commit]);
  assert.deepEqual(copied, ['two']);
  assert.deepEqual(starts, ['two']);
});

test('build and prepare checkpoints never activate and the ordinary update reuses both', async t => {
  const { run, projects, issued, copied, starts, first, second } = await retained(t);
  const events = [];
  const check = projects.checkRelease;
  projects.checkRelease = () => assert.fail('unexpected switch review');
  await assert.rejects(run({ until: 'typo' }), /build or prepare/);
  await assert.rejects(run({ transition: 'typo' }), /activation only/);
  for (const until of ['build', 'prepare']) {
    for (const transition of ['preserve', 'reconcile', 'seamless'])
      await assert.rejects(run({ until, transition }), /activation only/);
  }
  assert.deepEqual(issued, []);
  const built = await run({ until: 'build', progress: event => events.push(event) });
  assert.equal(built.state, 'issued');
  assert.equal(built.manifestSha256, second.manifestSha256);
  assert.equal(built.serving, first.commit);
  assert.equal(built.release, second.release);
  assert.deepEqual(copied, []);
  assert.deepEqual(events.filter(e => e.durationMs >= 0).map(e => e.step), ['issue']);
  const prepared = await run({ until: 'prepare' });
  assert.equal(prepared.state, 'prepared');
  assert.equal(prepared.prepared, second.digest);
  assert.deepEqual(await run({ until: 'prepare' }), prepared);
  assert.deepEqual(starts, []);
  projects.checkRelease = check;
  const admission = await run({ dryRun: true });
  assert.equal(admission.transition, 'preserve');
  assert.equal(admission.preservation.mode, 'applications-only');
  assert.equal(admission.release, second.release);
  assert.equal(admission.rollback, first.release);
  assert.deepEqual(starts, []);
  assert.equal((await run()).state, 'confirmed');
  assert.deepEqual(issued, [second.commit]);
  assert.deepEqual(copied, [second.release]);
  assert.equal(starts.length, 1);
});

test('gateway staging accompanies preserve activation or a specifically requested preparation', async t => {
  const { run, starts, issued } = await fixture(t);
  const flags = [], lua = [];
  const stage = async (_, __, ___, services) => {
    flags.push(services.stageDirectGateway);
    lua.push(services.stageGatewayLua);
    throw Error('Observed before preparation');
  };
  for (const options of [{}, { until: 'build' }, { until: 'prepare', retryCapacity: 'run/step' }])
    await assert.rejects(run({ ...options, stageDirectGateway: true, stage }), /Gateway staging requires/);
  for (const options of [{}, { until: 'build', stageDirectGateway: true }, { until: 'prepare' },
    { transition: 'preserve' }, { until: 'prepare', stageDirectGateway: true, stageGatewayLua: false }])
    await assert.rejects(run({ stageGatewayLua: true, ...options, stage }), /Lua staging requires/);
  assert.deepEqual(issued, []);
  for (const options of [{}, { watch: true }, { transition: 'preserve' }, { transition: 'seamless' },
    { transition: 'reconcile' }, { until: 'prepare' }, { until: 'prepare', stageDirectGateway: true },
    { until: 'prepare', stageDirectGateway: true, stageGatewayLua: true }])
    await assert.rejects(run({ ...options, stage }), /Observed before preparation/);
  assert.deepEqual(flags, [true, true, true, undefined, undefined, undefined, true, true]);
  assert.deepEqual(lua, [...Array(7).fill(undefined), true]);
  assert.deepEqual(starts, []);
});

test('Lua preparation pins its own attempt and transfer and cannot reuse a prior ordinary checkpoint', async t => {
  const options = { until: 'prepare', stageDirectGateway: true, stageGatewayLua: true };
  const ordinary = await fixture(t);
  await ordinary.run({ until: 'prepare', stageDirectGateway: true });
  await assert.rejects(ordinary.run(options), /already prepared without gateway Lua/);
  assert.deepEqual(ordinary.copied, ['two']);
  const { run, projects, starts } = await fixture(t);
  const proof = { attemptId: randomUUID(), fileTransferId: randomUUID(), stageGatewayLua: true };
  const attempts = await projects.listRemoteReleasePreparations();
  projects.listRemoteReleasePreparations = async () => attempts;
  const stage = async (_, receipt) => ({ ...receipt, ...proof });
  await assert.rejects(run(options), /Missing gateway Lua preparation proof/);
  Object.assign(attempts[1], proof);
  assert.equal((await run({ ...options, stage })).state, 'prepared');
  for (const drift of [{ attemptId: randomUUID() }, { fileTransferId: randomUUID() }, { stageGatewayLua: undefined }]) {
    Object.assign(attempts[1], proof, drift);
    await assert.rejects(run(options), /confirmed Files transfer/);
  }
  Object.assign(attempts[1], proof);
  assert.equal((await run(options)).state, 'prepared');
  assert.deepEqual(starts, []);
});

test('a single deploy can perform full reconciliation only at its pinned project and SDK revision', async t => {
  const { policy, run, starts, issued, copied, second, add } = await fixture(t);
  policy.activation = { transition: 'reconcile', commit: second.commit, sdk };
  await assert.rejects(run({ transition: 'preserve' }), /exact activation/);
  await assert.rejects(run({ watch: true }), /exact activation/);
  await assert.rejects(run({ head: async () => 'e'.repeat(40) }), /approved activation commit/);
  policy.activation.sdk = 'e'.repeat(40);
  await assert.rejects(run(), /exact activation/);
  assert.deepEqual([issued, copied, starts], [[], [], []]);
  policy.activation.sdk = sdk;
  assert.equal((await run({ dryRun: true })).transition, 'reconcile');
  assert.equal((await run()).state, 'confirmed');
  assert.equal((await run()).state, 'current');
  const newer = await add('third');
  await assert.rejects(run({ head: async () => newer.commit }), /approved activation commit/);
  assert.deepEqual(issued, [second.commit]);
  assert.deepEqual(copied, ['two']);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].observeRefusal, true);
});

test('a full-stop plan without preservation proof cannot widen the default admission', async t => {
  const { projects, run, starts } = await fixture(t);
  const check = projects.checkRelease;
  const requests = [];
  projects.checkRelease = request => {
    requests.push(request.infrastructure);
    return check(request);
  };
  await assert.rejects(run(), /preservation proof/);
  assert.deepEqual(requests, ['preserve']);
  assert.deepEqual(starts, []);
  assert.equal((await run({ transition: 'reconcile' })).state, 'confirmed');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].observeRefusal, true);
  assert.ok(!Object.hasOwn(starts[0], 'infrastructure'));
});

async function refusedPublication(t, { gateway = false } = {}) {
  const { policy, projects, first, second, starts } = await fixture(t);
  const { directory } = policy, { release, commit } = second;
  const storeRoot = join(directory, 'qualified-' + release);
  const gates = [{ name: 'typecheck', status: 'passed' }];
  const manifest = JSON.stringify({ id: release, project: { commit }, omni: { commit: sdk }, gates,
    ...(gateway && { statics: { stack: scope.stack, files: 7 } }),
    artifacts: [{ app, sha256: hash('app'), closureSha256: hash('closure'), launch: { file: 'dist/app.js' },
      requestOnlyLaunch: { file: 'dist/requests.js' } }] });
  const manifestPath = join(storeRoot, release, 'manifest.json');
  await mkdir(join(storeRoot, release), { recursive: true });
  await writeFile(manifestPath, manifest);
  const manifestSha256 = hash(manifest);
  const declaration = JSON.stringify({ release, commit, manifestSha256 });
  Object.assign(second, { manifestSha256, declarationsSha256: hash(declaration) });
  const runId = randomUUID(), attemptId = randomUUID(), transfers = [], calls = [];
  const attempt = { ...scope, release, manifestSha256, attemptId, state: 'refused',
    startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:08.000Z',
    reason: 'The published applications could not be prepared on their registered recipient',
    ...(gateway && { stageGatewayLua: true, gatewayReviewable: true }), producer: { gates } };
  const progress = { project: scope.project, stack: scope.stack, releaseId: release, manifestSha256,
    app, operationId: attemptId, status: 'failed', progress: 0, at: '2026-01-01T00:00:04.000Z',
    message: 'ssh service@receiver.invalid: Requested archive differs from the admitted consumer and producer origin' };
  const files = {
    stat: async () => ({ version: hash('source') }),
    transfers: async () => transfers,
    copy: async request => {
      const row = { id: randomUUID(), state: 'completed', source: request.sources, destination: request.destination,
        archive: request.archive, totalFiles: 1, completedFiles: 1, bytes: 42, totalBytes: 42, publication: 'complete' };
      transfers.push(row);
      return row;
    },
    readText: async () => ({ content: declaration }),
  };
  const attempts = (await projects.listRemoteReleasePreparations()).filter(r => r.release === first.release);
  projects.listRemoteReleasePreparations = async () => attempts;
  projects.getDeployProgress = async () => [progress];
  let original;
  projects.prepareRemoteReleaseSource = async request => {
    original = request;
    calls.push('prepare');
    attempts.push(Object.assign(attempt, { fileTransferId: request.fileTransferId }));
    throw Error('refused');
  };
  projects.retryPublishedApplications = async request => {
    calls.push(request);
    delete attempt.gatewayReviewable;
    attempts.push({ ...attempt, predecessorAttemptId: attemptId, attemptId: randomUUID(), installationReview: request.review,
      ...(request.gatewayReview && { gatewayReview: request.gatewayReview }),
      state: 'prepared', preparedDigest: second.digest, startedAt: '2026-01-01T00:01:00.000Z',
      finishedAt: '2026-01-01T00:02:00.000Z', reason: undefined, retryableInstallation: undefined });
    throw Error('reply lost');
  };
  const services = { projects, files };
  const run = extra => updateBranch(policy, services, { until: 'prepare', ...extra });
  const issue = async (_profile, _builder, _pipelines, _state, save) => {
    await save({ runId, pipelineId: randomUUID(), revision: hash('pipeline') });
    return { release, commit, manifestSha256, declarationsSha256: second.declarationsSha256, sourceRoot: policy.profile.repository,
      role: 'candidate', sdk, buildRun: runId, storeRoot, gates: 1, apps: 1, statics: gateway ? 7 : 0 };
  };
  await assert.rejects(run({ issue, ...(gateway && { stageDirectGateway: true, stageGatewayLua: true }) }), /refused/);
  const file = join(directory, (await readdir(directory)).find(name => name.endsWith('.issuer.json')));
  const state = JSON.parse(await readFile(file, 'utf8'));
  const info = await projects.getStack();
  const inspect = () => installationEvidence(policy, services, state, first, { confirmed: true, apps: info.apps }, attemptId);
  return { run, inspect, projects, progress, info, file, attempt, second, calls, starts, transfers, manifestPath, state, original };
}

test('gateway review admits only the reviewed static preparation without relying on deployment progress', async t => {
  const { run, projects, file, attempt, second, starts, transfers, calls, original } = await refusedPublication(t, { gateway: true });
  const gatewayReview = hash('verified installed pairs and gateway upload');
  const request = { ...original, predecessorAttemptId: attempt.attemptId, commit: second.commit };
  const reviews = [];
  projects.getDeployProgress = async () => assert.fail('volatile progress cannot prove a gateway refusal');
  projects.reviewGatewayPreparation = async data => {
    reviews.push(data);
    return { gatewayReview };
  };
  const review = { reviewInstallation: attempt.attemptId };
  const result = await run(review);
  assert.equal(result.state, 'installation-reviewed');
  assert.deepEqual(reviews, [request]);
  assert.equal(request.input.stageDirectGateway, true);
  assert.equal(request.input.stageGatewayLua, true);
  assert.deepEqual(calls, ['prepare']);
  const contents = await readFile(file + '.installation-review', 'utf8');
  const evidence = JSON.parse(contents);
  assert.equal(evidence.stageGatewayLua, true);
  assert.deepEqual(evidence.refusal, { category: 'gateway-static', gatewayReview });
  assert.equal(hash(JSON.stringify(evidence)), result.digest);
  projects.reviewGatewayPreparation = async () => ({ gatewayReview: hash('changed') });
  await assert.rejects(run(review), /review changed/);
  projects.reviewGatewayPreparation = async () => assert.fail('apply must use the original review');
  const retry = { retryInstallation: result.digest };
  delete attempt.gatewayReviewable;
  attempt.retryableInstallation = true;
  await assert.rejects(run(retry), /gateway staging refusal/);
  delete attempt.retryableInstallation;
  attempt.gatewayReviewable = true;
  const response = await run(retry);
  assert.equal(response.state, 'prepared');
  assert.equal(response.prepared, second.digest);
  const successor = (await projects.listRemoteReleasePreparations()).find(a => a.predecessorAttemptId === attempt.attemptId);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).target.luaPreparation,
    { attemptId: successor.attemptId, fileTransferId: attempt.fileTransferId });
  await assert.rejects(run(retry));
  assert.deepEqual(await run({}), response);
  assert.deepEqual(calls, ['prepare', { ...request, review: result.digest, gatewayReview }]);
  assert.equal(transfers.length, 2);
  assert.equal(await readFile(file + '.installation-review', 'utf8'), contents);
  assert.deepEqual(starts, []);
});

test('gateway review refuses ambiguous authority, changed gates, missing proof and failed physical checks', async t => {
  const { run, projects, file, attempt, calls, starts, state, inspect } = await refusedPublication(t, { gateway: true });
  projects.getDeployProgress = async () => assert.fail('gateway review never falls back to progress');
  projects.reviewGatewayPreparation = async () => assert.fail('invalid review inputs');
  attempt.retryableInstallation = true;
  await assert.rejects(inspect(), /gateway staging refusal/);
  delete attempt.retryableInstallation;
  attempt.producer.gates[0].name = 'changed';
  await assert.rejects(inspect(), /gateway staging refusal/);
  attempt.producer.gates[0].name = 'typecheck';
  state.issued.statics++;
  await assert.rejects(inspect(), /gateway staging refusal/);
  state.issued.statics--;
  const review = { reviewInstallation: attempt.attemptId };
  projects.reviewGatewayPreparation = async () => ({ gatewayReview: 'invalid' });
  await assert.rejects(run(review), /verified gateway preparation review/);
  projects.reviewGatewayPreparation = async () => { throw Error('changed application tree'); };
  await assert.rejects(run(review), /changed application tree/);
  await assert.rejects(readFile(file + '.installation-review'), { code: 'ENOENT' });
  assert.deepEqual(calls, ['prepare']);
  assert.deepEqual(starts, []);
});

test('installation review binds a specific refusal without recording connection details or granting a second retry', async t => {
  const { run, projects, file, attempt, second, starts, transfers, calls } = await refusedPublication(t);
  const review = { reviewInstallation: attempt.attemptId };
  const result = await run(review);
  assert.equal(result.state, 'installation-reviewed');
  const contents = await readFile(file + '.installation-review', 'utf8');
  assert.doesNotMatch(contents + JSON.stringify(result), /receiver\.invalid|service@|ssh |Requested archive/);
  const evidence = JSON.parse(contents);
  assert.deepEqual(evidence.refusal, { category: 'archive-origin-mismatch', app, at: '2026-01-01T00:00:04.000Z' });
  assert.equal(hash(JSON.stringify(evidence)), result.digest);
  assert.deepEqual(await run(review), result);
  const retry = { retryInstallation: result.digest };
  await assert.rejects(run({ retryInstallation: hash('foreign') }), /review digest/);
  await assert.rejects(run(retry), /not admitted/);
  projects.getDeployProgress = async () => assert.fail('the previous controller is no longer available');
  attempt.retryableInstallation = true;
  assert.deepEqual(calls, ['prepare']);
  const response = await run(retry);
  assert.equal(response.state, 'prepared');
  assert.equal(response.prepared, second.digest);
  await assert.rejects(run(retry));
  assert.deepEqual(await run({ watch: true }), response);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].predecessorAttemptId, attempt.attemptId);
  assert.equal(calls[1].fileTransferId, transfers[1].id);
  assert.equal(calls[1].commit, second.commit);
  assert.equal(calls[1].review, result.digest);
  assert.equal(transfers.length, 2);
  assert.equal(await readFile(file + '.installation-review', 'utf8'), contents);
  assert.deepEqual(starts, []);
});

test('only one exact origin mismatch within the refused attempt can be reviewed', async t => {
  const { inspect, projects, progress, calls, starts, manifestPath } = await refusedPublication(t);
  for (const rows of [[], [progress, progress], ...[
    { operationId: randomUUID() }, { project: 'other' }, { stack: 'other' }, { releaseId: 'other' },
    { manifestSha256: hash('other') }, { status: 'success' }, { progress: 1 }, { app: 'other' },
    { at: '2026-01-01T00:00:09.000Z' }, { at: '2025-12-31T23:59:59.000Z' }, { at: 'invalid' },
    { message: 'ssh example.invalid: timeout' }, { message: progress.message + ' (unverified)' },
  ].map(change => [{ ...progress, ...change }])]) {
    projects.getDeployProgress = async () => rows;
    await assert.rejects(inspect(), /refusal/);
  }
  projects.getDeployProgress = async () => [progress];
  await writeFile(manifestPath, '{}');
  await assert.rejects(inspect(), /manifest changed/);
  assert.deepEqual(calls, ['prepare']);
  assert.deepEqual(starts, []);
});

test('a changed issuer checkpoint or serving generation cancels installation recovery before mutation', async t => {
  const { run, info, file, state, attempt, calls, starts } = await refusedPublication(t);
  const review = { reviewInstallation: attempt.attemptId };
  const { digest } = await run(review);
  attempt.retryableInstallation = true;
  const retry = { retryInstallation: digest };
  for (const incompatible of [{ watch: true }, { dryRun: true }, { until: 'build' }, { until: undefined }, review])
    await assert.rejects(run({ ...retry, ...incompatible }), /single explicit/);
  await writeFile(file, JSON.stringify({ ...state, revision: hash('new revision') }));
  await assert.rejects(run(retry), /review changed/);
  await writeFile(file, JSON.stringify(state));
  info.apps[0].generation = info.launchConfirmation.apps[0].generation = 'new-generation';
  await assert.rejects(run(retry), /healthy serving generation/);
  info.apps[0].release.launchId = 'new-generation';
  await assert.rejects(run(retry), /review changed/);
  assert.deepEqual(calls, ['prepare']);
  assert.deepEqual(starts, []);
});

test('preparation follows the newest tip and a changed recipient blocks the later switch', async t => {
  const { run, projects, issued, starts, add, second, copied } = await fixture(t);
  let newer;
  const response = await run({ until: 'prepare', stage: async (_, receipt) => {
    if (!newer) newer = await add('three');
    copied.push(receipt.release);
    return receipt;
  } });
  assert.equal(response.commit, newer.commit);
  assert.deepEqual(issued, [second.commit, newer.commit]);
  assert.deepEqual(copied, ['two', 'three']);
  const check = projects.checkRemoteReleaseSource;
  projects.checkRemoteReleaseSource = async req => req.release === 'three' ? { ...newer, digest: hash('changed') } : check(req);
  await assert.rejects(run(), /changed/i);
  assert.deepEqual(starts, []);
});

test('unchanged release binds every launched artifact without inspecting a producer store over RPC', async t => {
  const { policy, prepared, projects, second, serving, select, run } = await fixture(t);
  policy.builder.store = join(policy.directory, 'store');
  const dir = join(policy.builder.store, 'qualified-two', 'two');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'manifest.json');
  await writeFile(path, prepared.get('two').doc);
  const info = serving(second);
  select(info);
  projects.checkRemoteReleaseSource = () => assert.fail('expensive admission');
  assert.equal((await run()).state, 'current');
  info.apps[0].release.launchId = 'stale';
  await assert.rejects(run(), /archives/);
  await writeFile(path, '{}');
  await assert.rejects(run(), /manifest digest/);
});

test('the same application commit does not attest a different or unknown publisher SDK', async t => {
  const { run, projects, policy, second, serving, select, issued, starts, prepared } = await retained(t);
  policy.builder.store = join(policy.directory, 'store');
  const dir = join(policy.builder.store, 'qualified-two', 'two');
  await mkdir(dir, { recursive: true });
  select(serving(second));
  assert.equal((await run()).state, 'current');
  await writeFile(join(dir, 'manifest.json'), prepared.get('two').doc);
  policy.builder.sdk = 'd'.repeat(40);
  assert.equal((await run({ dryRun: true })).state, 'build-required');
  await assert.rejects(run(), /unexpected source/);
  assert.deepEqual(issued, [second.commit]);
  assert.deepEqual(starts, []);
  await rm(join(dir, 'manifest.json'));
  projects.checkRemoteReleaseSource = async () => ({ ...second, omniCommit: undefined });
  await assert.rejects(run({ dryRun: true }), /serving SDK revision/);
  await assert.rejects(run(), /serving SDK revision/);
  assert.deepEqual(issued, [second.commit]);
});

test('an SDK-only change follows the full preserved deployment for the pinned project Git tree', async t => {
  const { run, projects, first, second, starts, issued, serving, select } = await retained(t);
  const old = { ...first, commit: second.commit, omniCommit: 'a'.repeat(40) };
  select(serving(old));
  projects.checkRemoteReleaseSource = async ({ release }) => release === old.release ? old : second;
  assert.equal((await run({ dryRun: true })).state, 'build-required');
  assert.equal((await run()).state, 'confirmed');
  assert.equal((await run()).state, 'current');
  assert.deepEqual(issued, [second.commit]);
  assert.deepEqual(starts, ['two']);
});

test('a receipt without a main PID requires the exact remote worker, handle and launch generation', async t => {
  const { projects, run, starts } = await retained(t);
  const read = projects.getStack;
  let drift;
  projects.getStack = async () => {
    const info = await read();
    const app = info.apps[0], handle = 'sample/deployed/api';
    Object.assign(app.release, { basis: 'verified-launch', observedAt: new Date(0).toISOString(),
      releaseId: 'shared-producer', manifestSha256: hash('producer') });
    app.pid = null;
    app.handleKey = handle;
    info.launchConfirmation.node = 'node';
    Object.assign(info.launchConfirmation.apps[0], { pid: null, handle });
    if (info.health) info.health.apps[0].node = 'node';
    const process = { ...structuredClone(app), name: handle };
    info.placements = [{ nodeKey: 'node', appsObserved: true, apps: [{ name: app.name, expected: true, process }] }];
    drift?.(info, process);
    return info;
  };
  assert.equal((await run()).state, 'confirmed');
  assert.equal((await run()).state, 'current');
  for (drift of [
    info => { info.placements[0].appsObserved = false; },
    info => { info.placements[0].apps[0].expected = false; },
    (_, owner) => { owner.pid = 1; },
    (_, owner) => { owner.generation = 'stale'; },
    (_, owner) => { owner.release.launchId = 'stale'; },
    info => { info.apps[0].release.consumer.app = 'other'; },
    info => { delete info.apps[0].release.consumer; },
    info => { info.apps[0].release.basis = 'stale'; },
    info => { info.launchConfirmation.apps[0].handle = 'wrong'; },
    info => { info.apps[0].pid = undefined; },
  ]) await assert.rejects(run(), /healthy serving generation/);
  assert.deepEqual(starts, ['two']);
});

test('stale branch after reconciliation admission is superseded before stopping, including a new local commit', async t => {
  const { add, run, projects, starts, first, plan, second } = await fixture(t);
  let newest;
  const review = projects.checkRelease;
  projects.checkRelease = async request => {
    if (request.release === second.release && !newest) newest = await add('three');
    return review(request);
  };
  const response = await run({ transition: 'reconcile' });
  assert.equal(response.commit, newest.commit);
  assert.deepEqual(starts.map(s => s.review), [plan(newest, first).digest]);
});

test('changed return, failed admission and issuer drift cannot stop the serving stack', async t => {
  const { projects, forward, run, starts, copied, issued } = await fixture(t);
  projects.checkRelease = async () => ({ ok: false, because: 'migration history' });
  await assert.rejects(run(), /migration history/);
  forward.rollback.prepared = hash('foreign');
  projects.checkRelease = async () => ({ ok: true, deployment: forward });
  await assert.rejects(run(), /return path/);
  projects.checkRemoteReleaseSource = async () => null;
  await assert.rejects(run(), /Preparation changed/);
  assert.equal(starts.length, 0);
  assert.equal(copied.length, 1);
  assert.equal(issued.length, 1);
});

test('an interrupted full stop retains its original review and requires explicit reconciliation even as main moves', async t => {
  const { projects, policy, run, select, serving, first, second, forward, operation, add, starts, issued } = await fixture(t);
  const activate = projects.deployReviewedRelease;
  let disconnected = true;
  const observe = projects.getStack;
  projects.getStack = async () => { if (!disconnected) throw Error('offline'); return observe(); };
  projects.deployReviewedRelease = async () => {
    disconnected = false;
    select({ ...serving(first), deploymentOperation: operation(forward, 'stopping'), launchConfirmation: undefined });
    throw Error('disconnected');
  };
  await assert.rejects(run({ transition: 'reconcile' }), /offline/);
  const original = await readFile(placementFile(policy), 'utf8');
  assert.ok(!Object.hasOwn(JSON.parse(original).intent, 'transition'));
  const pending = await run({ dryRun: true });
  assert.equal(pending.state, 'pending');
  assert.equal(pending.transition, 'reconcile');
  await assert.rejects(run(), /original transition/);
  await assert.rejects(run({ transition: 'seamless' }), /original transition/);
  for (const until of ['build', 'prepare']) await assert.rejects(run({ until }), /pending deployment/);
  assert.equal(await readFile(placementFile(policy), 'utf8'), original);
  projects.getStack = observe;
  projects.deployReviewedRelease = activate;
  const newest = await add('three');
  projects.checkRelease = async r => ({ ok: true, deployment: r.release === second.release ? forward :
    { ...forward, digest: hash('new'), release: newest.release, prepared: newest.digest,
      rollback: { release: second.release, prepared: second.digest } } });
  assert.equal((await run({ transition: 'reconcile' })).commit, newest.commit);
  assert.deepEqual(starts.map(s => s.release), ['two', 'three']);
  assert.ok(starts.every(s => !Object.hasOwn(s, 'infrastructure') && s.observeRefusal));
  assert.deepEqual(issued, [second.commit, newest.commit]);
});

test('automatic return requires the controller to bind the failed launch, with no retry loop', async t => {
  const { projects, forward, first, second, plan, serving, select, run, operation } = await fixture(t);
  const reverse = { ...plan(first, second), recoveryOf: forward.digest };
  projects.checkRelease = async r => ({ ok: true, deployment: r.release === 'one' ? reverse : forward });
  const invocations = [];
  projects.deployReviewedRelease = async r => {
    invocations.push(r.review);
    if (r.review === reverse.digest) return select(serving(first, operation(reverse, 'confirmed')));
    select({ ...serving(second), launchConfirmation: null, deploymentOperation: operation(forward, 'starting') });
    throw Error('launch refused');
  };
  await assert.rejects(run({ transition: 'reconcile' }), /rollback confirmed/);
  await assert.rejects(run(), /already rolled back/);
  assert.equal(invocations.filter(r => r === reverse.digest).length, 1);
  assert.equal(invocations.at(-1), reverse.digest);
});

test('a full reconciliation without migrations also monitors the initial success and verifies the return', async t => {
  const { projects, forward, first, second, plan, serving, select, run, operation, starts } = await fixture(t);
  const reverse = plan(first, second);
  projects.checkRelease = async r => ({ ok: true, deployment: r.release === first.release ? reverse : forward });
  const probes = observeLaunch(projects, (info, i) =>
    info.selectedRelease.id === second.release && i > 1 ? { status: 'unhealthy' } : {});
  projects.deployReviewedRelease = async r => {
    starts.push(r.release);
    const returning = r.release === first.release;
    select(serving(returning ? first : second, operation(returning ? reverse : forward, 'confirmed')));
  };
  await assert.rejects(run({ transition: 'reconcile' }), /rollback confirmed: one/);
  assert.ok(probes() >= 8);
  assert.deepEqual(starts, ['two', 'one']);
});

function observeLaunch(projects, sample) {
  const get = projects.getStack;
  let i = 0;
  projects.getStack = async () => {
    const info = structuredClone(await get());
    if (info.deploymentOperation?.phase === 'confirmed') {
      info.launchConfirmation.observedAt = new Date(0).toISOString();
      const reading = { status: 'healthy', time: ++i, ...sample?.(info, i) };
      info.apps[0].health = reading.status;
      const failedProbes = Object.hasOwn(reading, 'failedProbes') ? reading.failedProbes :
        reading.status === 'unhealthy' ? [{ probe: 'http', measuredAt: reading.time * 5000 }] : undefined;
      info.health = { status: reading.status, observedAt: new Date(reading.time * 5000).toISOString(),
        apps: [{ name: app, status: reading.status, checks: [], ...(failedProbes && { failedProbes }) }] };
    }
    return info;
  };
  return () => i;
}

async function retained(t, sample, transition = 'preserve') {
  const f = await fixture(t);
  const { first, second, projects, plan, forward, starts, serving, select, operation } = f;
  const proof = { mode: 'applications-only', continuity: 'interrupted', owner: hash('owner'), inventory: hash('inventory'),
    sourcePlacement: hash('source'), infrastructure: hash('infra'), forward: hash('target'), rollback: hash('previous') };
  forward.preservation = proof;
  const reverse = { ...plan(first, second), preservation: { ...proof,
    sourcePlacement: hash('changed'), forward: proof.rollback, rollback: proof.forward } };
  for (const sample of [forward, reverse])
    Object.assign(sample.stop, { applications: [app], containers: [], retainedContainers: ['gateway', 'database'] });
  projects.checkRelease = async r => {
    assert.equal(r.infrastructure, transition);
    return { ok: true, deployment: r.release === first.release ? reverse : forward };
  };
  const probes = observeLaunch(projects, sample);
  projects.deployReviewedRelease = async r => {
    assert.equal(r.infrastructure, transition);
    starts.push(r.release);
    const next = r.release === first.release ? first : second;
    select(serving(next, operation(next === first ? reverse : forward, 'confirmed')));
    throw Error('lost response');
  };
  return { ...f, reverse, probes };
}

async function crashedLaunch(t) {
  const f = await retained(t);
  f.reverse.recoveryOf = f.forward.digest;
  const get = f.projects.getStack;
  f.projects.getStack = async request => {
    const info = await get(request);
    if (info.deploymentOperation?.review !== f.forward.digest) return info;
    const node = 'host:9700', handle = 'sample/deployed/api';
    info.type = 'remote';
    info.status = 'degraded';
    info.deploymentOperation.stopId = 'owned-stop';
    info.stopOperation = { id: 'owned-stop', deploymentReview: f.forward.digest, phase: 'stopped',
      intentCommitted: true, completedAt: new Date(0).toISOString() };
    info.launchConfirmation.node = node;
    info.launchConfirmation.apps[0].handle = handle;
    const [app] = info.apps;
    Object.assign(app, { status: 'crashed', pid: null, restarts: 2, handleKey: handle, health: 'not-running' });
    const process = { name: handle, generation: app.generation, pid: null, status: app.status, restarts: app.restarts, release: app.release };
    const owner = { nodeKey: node, appsObserved: true, infrastructureObserved: true, errors: [], infrastructure: { ready: true },
      observedAt: info.health.observedAt, apps: [{ name: app.name, expected: true, process }] };
    info.placements = [owner];
    info.health = { observedAt: null, status: 'not-running', apps: [{ name: app.name, node, status: 'not-running' }] };
    f.change?.(info, owner, process);
    return info;
  };
  return f;
}

test('a confirmed generation observed crashed on its owner can return only on an explicit inverse review', async t => {
  const f = await crashedLaunch(t);
  delete f.reverse.recoveryOf;
  await assert.rejects(f.run(), /No verified return/);
  assert.deepEqual(f.starts, ['two']);
  f.reverse.recoveryOf = f.forward.digest;
  await assert.rejects(f.run(), /rollback confirmed: one/);
  assert.deepEqual(f.starts, ['two', 'one']);
  assert.deepEqual(f.copied, ['two']);
  assert.ok(f.probes() >= 12);
});

test('a crash needs fresh owner inventory without a changed generation, missing row, stop or live child', async t => {
  const f = await crashedLaunch(t);
  f.change = (_, owner) => { owner.observedAt = new Date(5000).toISOString(); };
  await assert.rejects(f.run(), /Insufficient stable/);
  for (f.change of [
    (_, owner) => { owner.appsObserved = false; },
    (_, owner) => { owner.apps[0].process = null; },
    (_, owner) => { owner.nodeKey = 'replaced'; },
    (_, owner, process) => { process.generation = 'replaced'; },
    (_, owner, process) => { process.processes = [{ status: 'online', pid: 22 }]; },
    (info, owner, process) => { info.apps[0].status = process.status = 'stopped'; },
    info => { info.status = 'stopping'; },
    info => { info.stopOperation.id = 'different'; },
  ]) await assert.rejects(f.run(), /did not confirm a crash|no longer match/);
  assert.deepEqual(f.starts, ['two']);
});

test('the saved return cannot stop a recovered process or a different crash', async t => {
  const f = await crashedLaunch(t);
  await interruptSavedReturn(f);
  f.change = (info, owner, process) => { info.apps[0].restarts = process.restarts = 3; };
  await assert.rejects(f.run(), /health evidence changed/);
  f.change = (info, owner, process) => {
    info.apps[0].pid = process.pid = info.launchConfirmation.apps[0].pid;
    info.apps[0].status = process.status = 'online';
    info.health.status = info.health.apps[0].status = info.apps[0].health = 'healthy';
    info.health.observedAt = owner.observedAt;
  };
  await assert.rejects(f.run(), /health evidence changed/);
  assert.deepEqual(f.starts, ['two']);
});

test('a preserved partial launch returns through a fresh application stop on the same owner', async t => {
  const { projects, forward, reverse, first, second, serving, select, run, operation, starts } = await retained(t);
  reverse.recoveryOf = forward.digest;
  const check = projects.checkRelease;
  projects.checkRelease = async request => ({ ...await check(request),
    ...(starts.length && request.release === second.release ? { deploymentPhase: 'starting' } : {}) });
  projects.deployReviewedRelease = async request => {
    assert.equal(request.infrastructure, 'preserve');
    starts.push(request.review);
    if (request.review === reverse.digest) return select(serving(first, operation(reverse, 'confirmed')));
    select({ ...serving(second), launchConfirmation: null, deploymentOperation: operation(forward, 'starting') });
    throw Error('Partial application start');
  };
  await assert.rejects(run(), /rollback confirmed/);
  assert.deepEqual(starts, [forward.digest, reverse.digest]);
  await assert.rejects(run(), /already rolled back/);
});

async function postWrite(t, sample) {
  const f = await fixture(t);
  const { first, second, projects, policy, plan, starts, serving, select, operation } = f;
  const back = await f.add('back');
  const recovery = { release: back.release, runId: randomUUID(), probeCommit: second.commit };
  policy.recoveries = { [second.commit]: recovery };
  const forward = { ...plan(second, back), postWriteRecovery: { ...recovery, proofDigest: hash('proof'),
    incumbent: { release: first.release, prepared: first.digest } } };
  const reverse = plan(back, second);
  const probes = observeLaunch(projects, sample);
  projects.checkRelease = async r => {
    assert.equal(r.infrastructure, undefined);
    assert.ok([back.release, second.release].includes(r.release));
    assert.deepEqual(r.recovery, r.release === second.release ? recovery : undefined);
    return { ok: true, deployment: r.release === second.release ? forward : reverse };
  };
  projects.deployReviewedRelease = async r => {
    starts.push(r.release);
    const next = r.release === second.release ? second : back;
    const proof = (await projects.checkRelease(r)).deployment;
    assert.equal(r.review, proof.digest);
    select(serving(next, { ...operation(proof, 'confirmed'), recoveryRunId: r.recovery?.runId }));
    throw Error('lost response');
  };
  return { ...f, forward, probes, reverse, recovery,
    run: () => f.run({ transition: 'reconcile', head: async () => second.commit }) };
}

async function retainedRefusal(t, transition = 'preserve') {
  const f = await retained(t, undefined, transition);
  const { projects, starts, forward, reverse, second, serving, select, operation } = f;
  const stopId = randomUUID();
  reverse.recoveryOf = forward.digest;
  reverse.reuseStopId = stopId;
  const stopped = { ...serving(second), apps: [{ name: app, status: 'stopped' }], launchConfirmation: null,
    stopOperation: { id: stopId, phase: 'stopped', deploymentReview: forward.digest, keepInfrastructure: true,
      intentCommitted: true, completedAt: '2026-01-01T00:00:05.000Z' },
    deploymentOperation: { ...operation(forward, 'selected'), stopId, startRefusal: 'installation' } };
  const submit = projects.deployReviewedRelease;
  const requests = [];
  projects.deployReviewedRelease = async request => {
    requests.push(request);
    if (request.release !== second.release) return submit(request);
    starts.push(request.release);
    select(stopped);
    throw Error('Installation response lost');
  };
  return { ...f, stopped, requests };
}

// Interrupt the real checkpoint path after its atomic rename, before the
// first reverse request. A second update must reconstruct authority from disk.
async function interruptSavedReturn({ projects, policy, forward, reverse, run, starts }) {
  const file = placementFile(policy);
  const get = projects.getStack;
  projects.getStack = async request => {
    const info = await get(request);
    if (info.deploymentOperation?.review !== forward.digest) return info;
    const entry = JSON.parse(await readFile(file, 'utf8'));
    if (entry.intent.returnOf === forward.digest && entry.intent.review === reverse.digest)
      throw Error('Interrupted after saving return');
    info.name = scope.stack;
    info.status ??= info.stopOperation ? 'stopped' : 'running';
    info.apps[0].env = { PRIVATE: 'fixture-sensitive-value' };
    if (info.health) info.health.apps[0].checks = [{ name: 'http', status: 'fail', message: 'fixture-sensitive-value' }];
    return info;
  };
  try {
    await assert.rejects(run(), /Interrupted after saving return/);
  } finally {
    projects.getStack = get;
  }
  const raw = await readFile(file, 'utf8');
  assert.doesNotMatch(raw, /fixture-sensitive-value/);
  const { state, intent } = JSON.parse(raw);
  assert.equal(state, 'deploying');
  assert.equal(intent.cause.plan.digest, forward.digest);
  assert.equal(intent.plan.digest, reverse.digest);
  assert.equal(intent.cause.status.name, scope.stack);
  assert.equal(intent.cause.status.apps[0].name, app);
  assert.ok(!Object.hasOwn(intent.cause.status.apps[0], 'env'));
  assert.ok(!Object.hasOwn(intent.cause.status, 'ok'));
  assert.deepEqual(starts, ['two']);
}

test('a superseded installation stop cannot authorize the saved return after restart', async t => {
  const f = await retainedRefusal(t);
  await interruptSavedReturn(f);
  f.stopped.stopOperation.supersededAt = '2026-01-01T00:00:06.000Z';
  await assert.rejects(f.run(), /recorded refusal changed|Conflicting pre-launch refusal/);
  assert.deepEqual(f.starts, ['two']);
});

test('a preserved installation refusal returns on the original stop once after lost replies', async t => {
  const { projects, run, starts, requests, first, forward, reverse } = await retainedRefusal(t);
  const check = projects.checkRelease;
  projects.checkRelease = async request => {
    if (request.release === first.release) throw Error('lost return review');
    return check(request);
  };
  await assert.rejects(run(), /lost return review/);
  assert.deepEqual(starts, ['two']);
  projects.checkRelease = check;
  await assert.rejects(run({ transition: 'preserve' }), /rollback confirmed: one/);
  await assert.rejects(run(), /already rolled back/);
  assert.deepEqual(starts, ['two', 'one']);
  assert.deepEqual(requests.map(r => r.review), [forward.digest, reverse.digest]);
  assert.ok(requests.every(r => r.infrastructure === 'preserve' && !Object.hasOwn(r, 'observeRefusal')));
});

test('a preserved installation refusal binds the same retained stop and both proofs before return', async t => {
  const { projects, run, starts, stopped, forward, reverse, first } = await retainedRefusal(t);
  const check = projects.checkRelease;
  const stop = stopped.stopOperation, op = stopped.deploymentOperation;
  forward.reuseStopId = stop.id;
  await assert.rejects(run(), /Unexpected existing deployment/);
  assert.deepEqual(starts, []);
  delete forward.reuseStopId;
  const conflict = /Conflicting pre-launch refusal/;
  const changedStop = /does not match the confirmed application stop/;
  for (const [record, delta, reason] of [
    [stop, { keepInfrastructure: undefined }, conflict], [stop, { keepInfrastructure: 'true' }, conflict],
    [stop, { deploymentReview: hash('foreign') }, conflict],
    [stop, { returnedFrom: hash('another') }, conflict], [op, { stopId: randomUUID() }, conflict],
    [op, { phase: 'starting', startRefusal: 'frontend' }, conflict],
    [reverse, { recoveryOf: hash('other') }, /No verified return/],
    [reverse, { reuseStopId: undefined }, changedStop], [reverse, { reuseStopId: randomUUID() }, changedStop],
    [reverse.preservation, { owner: hash('other') }, /reviewed owner/],
    [reverse.preservation, { inventory: hash('other') }, /reviewed owner/],
    [reverse.stop, { containers: ['gateway'] }, /Unexpected preservation mode/],
  ]) {
    const before = { ...record };
    Object.assign(record, delta);
    await assert.rejects(run(), reason);
    for (const key of Object.keys(delta)) if (!Object.hasOwn(before, key)) delete record[key];
    Object.assign(record, before);
    assert.deepEqual(starts, ['two']);
  }
  projects.checkRelease = async request => {
    if (request.release === first.release) stop.supersededAt = '2026-01-01T00:00:06.000Z';
    return check(request);
  };
  await assert.rejects(run(), conflict);
  assert.deepEqual(starts, ['two']);
});

for (const [phase, startRefusal] of [['starting', 'frontend'], ['selected', 'installation']]) {
  test('a settled ' + startRefusal + ' refusal returns once after a full stop, including across a lost reply', async t => {
    const f = await postWrite(t);
    const { projects, starts, forward, reverse, run, select, serving, second, operation, recovery } = f;
    reverse.recoveryOf = forward.digest;
    const deploy = projects.deployReviewedRelease;
    let paused = true;
    const check = projects.checkRelease;
    projects.checkRelease = async request => {
      if (request.release === 'back' && paused) throw Error('controller disconnected');
      return check(request);
    };
    projects.deployReviewedRelease = async request => {
      if (request.release === 'back') return deploy(request);
      assert.equal(request.observeRefusal, true);
      starts.push(request.release);
      select({ ...serving(second), apps: [{ name: app, status: 'stopped' }], launchConfirmation: null,
        stopOperation: { id: 'fenced', phase: 'stopped', deploymentReview: forward.digest,
          intentCommitted: true, completedAt: '2026-01-01T00:00:05.000Z' },
        deploymentOperation: { ...operation(forward, phase), recoveryRunId: recovery.runId, stopId: 'fenced', startRefusal } });
      throw Error('RPC response lost');
    };
    await assert.rejects(run(), /controller disconnected/);
    assert.deepEqual(starts, ['two']);
    paused = false;
    await assert.rejects(run(), /rollback confirmed: back/);
    await assert.rejects(run(), /already rolled back/);
    assert.deepEqual(starts, ['two', 'back']);
  });
}

for (const change of ['superseded stop', 'withdrawn refusal']) {
  test('a ' + change + ' during review invalidates the stopped return', async t => {
    const { projects, starts, forward, reverse, run, select, serving, second, operation, recovery } = await postWrite(t);
    reverse.recoveryOf = forward.digest;
    const stopped = { ...serving(second), apps: [], launchConfirmation: null,
      stopOperation: { id: 'fenced', phase: 'stopped', deploymentReview: forward.digest,
        intentCommitted: true, completedAt: '2026-01-01T00:00:05.000Z' },
      deploymentOperation: { ...operation(forward, 'selected'), recoveryRunId: recovery.runId,
        stopId: 'fenced', startRefusal: 'installation' } };
    projects.deployReviewedRelease = async request => {
      starts.push(request.release);
      select(stopped);
      throw Error('reply lost');
    };
    const check = projects.checkRelease;
    projects.checkRelease = async request => {
      if (request.release === 'back') {
        if (change === 'superseded stop') stopped.stopOperation.supersededAt = '2026-01-01T00:00:06.000Z';
        else delete stopped.deploymentOperation.startRefusal;
      }
      return check(request);
    };
    await assert.rejects(run(), /Conflicting pre-launch refusal|recorded refusal changed/);
    assert.deepEqual(starts, ['two']);
  });
}

test('stopped apps and a plausible error alone do not authorize a return', async t => {
  const { projects, starts, forward, run, select, serving, second, operation, recovery } = await postWrite(t);
  projects.deployReviewedRelease = async request => {
    starts.push(request.release);
    select({ ...serving(second), apps: [], launchConfirmation: null,
      deploymentOperation: { ...operation(forward, 'starting'), recoveryRunId: recovery.runId, stopId: 'fenced' } });
    throw Error('The frontend could not be delivered');
  };
  await assert.rejects(run(), /No verified return/);
  assert.ok(starts.length && starts.every(value => value === 'two'));
});

test('post-write recovery observes a late failure and verifies the qualified return exactly once', async t => {
  const { run, starts, probes } = await postWrite(t, (info, i) =>
    info.selectedRelease.id === 'two' && i > 1 ? { status: 'unhealthy' } : {});
  await assert.rejects(run(), /rollback confirmed: back/);
  assert.ok(probes() >= 8);
  await assert.rejects(run(), /already rolled back/);
  assert.deepEqual(starts, ['two', 'back']);
});

test('post-write verification can resume after cached samples without redeploying', async t => {
  let cached = true;
  const { run, starts, probes } = await postWrite(t, () => cached ? { time: 1 } : {});
  await assert.rejects(run(), /stable health/);
  cached = false;
  const before = probes();
  await run();
  assert.ok(probes() >= before + 3);
  assert.deepEqual(starts, ['two']);
});

test('a recovered post-write launch or a mismatched return plan blocks reversal', async t => {
  const transient = await postWrite(t, (_, i) => i <= 3 ? { status: 'unhealthy' } : {});
  await assert.rejects(transient.run(), /no longer unhealthy/);
  await transient.run();
  assert.deepEqual(transient.starts, ['two']);
  const mismatch = await postWrite(t, () => ({ status: 'unhealthy' }));
  mismatch.reverse.rollback.prepared = hash('other');
  await assert.rejects(mismatch.run(), /No verified return/);
  assert.deepEqual(mismatch.starts, ['two']);
});

test('post-write recovery rejects a changed rehearsal, a different process or recovery during review', async t => {
  for (const change of [
    info => { info.deploymentOperation.recoveryRunId = randomUUID(); },
    info => { info.apps[0].pid++; },
    info => { info.infrastructure.ready = false; },
  ]) {
    const { run, starts } = await postWrite(t, (info, i) => {
      if (i === 5) change(info);
      return { status: 'unhealthy' };
    });
    await assert.rejects(run(), /no longer unhealthy|observed processes/);
    assert.deepEqual(starts, ['two']);
  }
  const recovered = await postWrite(t, (_, i) => i < 5 ? { status: 'unhealthy' } : {});
  await assert.rejects(recovered.run(), /no longer unhealthy/);
  assert.deepEqual(recovered.starts, ['two']);
});

test('a cached post-write return waits for fresh confirmation and never bounces to the candidate', async t => {
  let cached = true;
  const { run, starts } = await postWrite(t, info =>
    info.selectedRelease.id === 'two' ? { status: 'unhealthy' } : cached ? { time: 1 } : {});
  await assert.rejects(run(), /stable health/);
  cached = false;
  await assert.rejects(run(), /rollback confirmed: back/);
  assert.deepEqual(starts, ['two', 'back']);
});

test('a preserved start must never authorize a request for uninterrupted service', async t => {
  const { run, starts } = await retained(t, undefined, 'seamless');
  await assert.rejects(run({ transition: 'seamless' }), /overlapping generations/);
  const interrupted = await retained(t);
  delete interrupted.forward.preservation;
  await assert.rejects(interrupted.run({ transition: 'preserve' }), /preservation proof/);
  assert.deepEqual(interrupted.starts, []);
  assert.deepEqual(starts, []);
});

test('preserve requires an application stop, a retained inventory and zero container stops in both directions', async t => {
  const { run, starts, forward, reverse } = await retained(t, () => ({ status: 'unhealthy' }));
  const stop = structuredClone(forward.stop);
  for (const change of [{ applications: [] }, { applications: [app, app] }, { applications: undefined },
    { containers: ['database'] }, { containers: undefined }, { retainedContainers: [] },
    { retainedContainers: undefined }, { retainedContainers: ['gateway', 'gateway'] }]) {
    forward.stop = { ...stop, ...change };
    await assert.rejects(run(), /Unexpected preservation mode/);
    assert.deepEqual(starts, []);
  }
  forward.stop = stop;
  reverse.stop.containers = ['gateway'];
  await assert.rejects(run(), /Unexpected preservation mode/);
  assert.deepEqual(starts, ['two']);
});

function directPair(a, b) {
  const link = 'current-' + scope.project + '-' + scope.stack;
  a.direct = { mode: 'direct', link, previous: hash('a').slice(0, 16), digest: hash('b').slice(0, 16),
    sourceGeneration: hash('generation-a'), sourceTree: hash('tree-a'), targetTree: hash('tree-b'), previousInfrastructure: b.infrastructure };
  b.direct = { mode: 'direct', link, previous: a.direct.digest, digest: a.direct.previous,
    sourceGeneration: hash('generation-b'), sourceTree: a.direct.targetTree, targetTree: a.direct.sourceTree, previousInfrastructure: a.infrastructure };
}

function gatewayPair(a, b) {
  a.gatewayLua = { file: 'lua/rule.lua', container: hash('gateway'), native: hash('native'), generation: hash('first'),
    from: hash('old'), to: hash('new'), infrastructure: a.infrastructure, previousInfrastructure: b.infrastructure };
  b.gatewayLua = { ...a.gatewayLua, generation: hash('second'), from: hash('new'), to: hash('old'),
    infrastructure: b.infrastructure, previousInfrastructure: a.infrastructure };
}

async function refusedGateway(t) {
  const f = await retainedRefusal(t);
  const a = f.forward.preservation, b = f.reverse.preservation;
  b.infrastructure = hash('unchanged');
  directPair(a, b);
  gatewayPair(a, b);
  delete b.direct;
  delete b.gatewayLua;
  b.unchangedGateway = f.forward.digest;
  f.stopped.deploymentOperation.startRefusal = 'gateway';
  return f;
}

test('a confirmed gateway refusal can resume a return on its original stop without switching either selector', async t => {
  const f = await refusedGateway(t);
  const { forward, reverse, run, starts, requests, stopped } = f;
  await interruptSavedReturn(f);
  stopped.deploymentOperation.startRefusal = 'installation';
  await assert.rejects(run(), /recorded refusal changed/);
  assert.deepEqual(starts, ['two']);
  stopped.deploymentOperation.startRefusal = 'gateway';
  await assert.rejects(run(), /rollback confirmed: one/);
  await assert.rejects(run(), /already rolled back/);
  assert.deepEqual(starts, ['two', 'one']);
  assert.deepEqual(requests.map(r => r.review), [forward.digest, reverse.digest]);
});

test('no ordinary update or installation refusal grants an unchanged gateway return', async t => {
  const { forward, reverse, stopped, run, starts } = await refusedGateway(t);
  forward.preservation.unchangedGateway = hash('other');
  await assert.rejects(run(), /Unexpected unchanged gateway/);
  assert.deepEqual(starts, []);
  delete forward.preservation.unchangedGateway;
  stopped.deploymentOperation.startRefusal = 'installation';
  await assert.rejects(run(), /Unexpected unchanged gateway/);
  assert.throws(() => preservationFor(reverse, 'preserve'), /Unexpected unchanged gateway/);
  assert.deepEqual(starts, ['two']);
});

test('an unchanged gateway return requires the original preserved Lua review, inventory, stop and release pair', async t => {
  const { run, forward, reverse, stopped, starts } = await refusedGateway(t);
  const p = reverse.preservation;
  const conflict = /Conflicting pre-launch refusal/;
  const wrongGateway = /unchanged gateway/;
  for (const [record, key, value, error] of [
    [stopped.deploymentOperation, 'phase', 'starting', conflict],
    [stopped.stopOperation, 'keepInfrastructure', undefined, conflict],
    [reverse, 'recoveryOf', undefined, /No verified return/],
    [reverse, 'reuseStopId', randomUUID(), /confirmed application stop/],
    [p, 'unchangedGateway', undefined, wrongGateway],
    [p, 'unchangedGateway', hash('other'), wrongGateway],
    [p, 'infrastructure', hash('other'), wrongGateway],
    [p, 'owner', hash('other'), wrongGateway],
    [p, 'inventory', hash('other'), wrongGateway],
    [p, 'forward', hash('other'), wrongGateway],
    [p, 'rollback', hash('other'), wrongGateway],
    [p, 'direct', forward.preservation.direct, wrongGateway],
    [p, 'gatewayLua', forward.preservation.gatewayLua, wrongGateway],
  ]) {
    const before = record[key];
    record[key] = value;
    await assert.rejects(run(), error);
    if (before === undefined) delete record[key];
    else record[key] = before;
    assert.deepEqual(starts, ['two']);
  }
  await assert.rejects(run(), /rollback confirmed: one/);
  assert.deepEqual(starts, ['two', 'one']);
});

test('an ordinary preservation cannot be classified as a gateway refusal', async t => {
  const { run, starts, stopped } = await retainedRefusal(t);
  stopped.deploymentOperation.startRefusal = 'gateway';
  await assert.rejects(run(), /Conflicting pre-launch refusal/);
  assert.deepEqual(starts, ['two']);
});

test('Lua review binds both infrastructure proofs and rejects unrecognized data or overlap', async t => {
  const { forward, reverse } = await retained(t);
  const a = forward.preservation, b = reverse.preservation;
  b.infrastructure = hash('original');
  directPair(a, b);
  gatewayPair(a, b);
  const pair = a.gatewayLua;
  for (const drift of [{ container: 'bad' }, { from: pair.to }, { contents: 'unexpected' }, { file: '../rule.lua' },
    { infrastructure: hash('other') }, { previousInfrastructure: hash('other') }]) {
    a.gatewayLua = { ...pair, ...drift };
    assert.throws(() => preservationFor(forward, 'preserve'), /gateway Lua pair/);
  }
  a.gatewayLua = null;
  assert.throws(() => preservationFor(forward, 'preserve'), /gateway Lua pair/);
  a.gatewayLua = pair;
  delete a.direct;
  Object.assign(a, { mode: 'overlap', continuity: 'uninterrupted', previousRoute: hash('before'), nextRoute: hash('after'),
    workerFence: hash('workers') });
  forward.stop.applications = [];
  assert.throws(() => preservationFor(forward, 'seamless'), /overlapping generations/);
  delete a.gatewayLua;
  assert.equal(preservationFor(forward, 'seamless').transition, 'seamless');
});

for (const direct of [false, true]) {
  test('rollback requires reversed Lua and infrastructure' + (direct ? ' with statics' : ' without statics'), async t => {
    const { forward, reverse, run, starts } = await retained(t, info =>
      info.selectedRelease.id === 'two' ? { status: 'unhealthy' } : {});
    const a = forward.preservation, b = reverse.preservation;
    b.infrastructure = hash('original');
    if (direct) directPair(a, b);
    gatewayPair(a, b);
    const back = b.gatewayLua;
    delete b.gatewayLua;
    await assert.rejects(run(), /reviewed owner/);
    for (const drift of [{ native: hash('other') }, { container: hash('other') }, { generation: a.gatewayLua.generation },
      { from: hash('other') }, { to: hash('other') }, { file: 'lua/other.lua' }, { previousInfrastructure: hash('other') }]) {
      b.gatewayLua = { ...back, ...drift };
      await assert.rejects(run(), /reviewed owner|gateway Lua pair/);
    }
    assert.deepEqual(starts, ['two']);
    b.gatewayLua = back;
    await assert.rejects(run(), /rollback confirmed/);
    assert.deepEqual(starts, ['two', 'one']);
  });
}

test('direct gateway rollback binds both routes, trees and infrastructure before dispatch', async t => {
  const { forward, reverse, run, starts } = await retained(t, info =>
    info.selectedRelease.id === 'two' ? { status: 'unhealthy' } : {});
  const a = forward.preservation, b = reverse.preservation;
  b.infrastructure = hash('original');
  directPair(a, b);
  const back = b.direct;
  b.direct = { ...back, link: 'current-other-production' };
  await assert.rejects(run(), /direct gateway pair/);
  for (const mismatch of [{ previous: hash('c').slice(0, 16) }, { targetTree: hash('foreign') },
    { previousInfrastructure: hash('different') }, { sourceGeneration: a.direct.sourceGeneration }]) {
    b.direct = { ...back, ...mismatch };
    await assert.rejects(run(), /reviewed owner/);
  }
  assert.deepEqual(starts, ['two']);
  b.direct = back;
  await assert.rejects(run(), /rollback confirmed/);
  assert.deepEqual(starts, ['two', 'one']);
});

test('a preserved launch that recovers during the return review stays in service', async t => {
  let recovered = false;
  const { run, projects, starts, first } = await retained(t, () => recovered ? {} : { status: 'unhealthy' });
  const check = projects.checkRelease;
  projects.checkRelease = request => {
    if (request.release === first.release) recovered = true;
    return check(request);
  };
  await assert.rejects(run(), /no longer unhealthy/);
  assert.equal((await run()).state, 'confirmed');
  assert.deepEqual(starts, ['two']);
});

for (const change of ['recovered', 'replaced']) {
  test('a ' + change + ' launch cannot authorize the saved unhealthy return after restart', async t => {
    let resumed = false;
    const f = await retained(t, info => {
      if (info.selectedRelease.id !== 'two' || resumed && change === 'recovered') return {};
      if (resumed) {
        const replacement = { generation: 'new-generation', pid: 77 };
        Object.assign(info.apps[0], replacement);
        info.apps[0].release.launchId = replacement.generation;
        Object.assign(info.launchConfirmation.apps[0], replacement);
      }
      return { status: 'unhealthy' };
    });
    await interruptSavedReturn(f);
    resumed = true;
    await assert.rejects(f.run(), /no longer unhealthy|health evidence|return evidence/);
    assert.deepEqual(f.starts, ['two']);
  });
}

test('fresh observation times cannot turn cached, unknown, alternating or duplicate probe IDs into a failure', async t => {
  let sample;
  const { run, starts } = await retained(t, (_, i) => ({ status: 'unhealthy', failedProbes: sample(i) }));
  for (sample of [
    () => [{ probe: 'http', measuredAt: 5000 }],
    i => [{ probe: 'http', measuredAt: i * 5000 + 1 }],
    () => undefined,
    i => i % 3 === 0 ? undefined : [{ probe: 'http', measuredAt: i * 5000 }],
    i => [{ probe: i % 2 ? 'http' : 'rpc', measuredAt: i * 5000 }],
    i => [{ probe: 'http', measuredAt: i * 5000 - 1 }, { probe: 'http', measuredAt: i * 5000 }],
  ]) {
    await assert.rejects(run(), /stable health|health evidence|probe/i);
    assert.deepEqual(starts, ['two']);
  }
});

function enableOverlap(forward, reverse) {
  const a = hash('previous'), b = hash('candidate');
  for (const plan of [forward, reverse]) {
    Object.assign(plan.stop, { applications: [], containers: [] });
    Object.assign(plan.preservation, { mode: 'overlap', continuity: 'uninterrupted',
      previousRoute: plan === forward ? a : b, nextRoute: plan === forward ? b : a, workerFence: hash('workers') });
  }
}

test('a preserved installation refusal never authorizes a seamless return on a stopped release', async t => {
  const { run, forward, reverse, starts } = await retainedRefusal(t, 'seamless');
  enableOverlap(forward, reverse);
  await assert.rejects(run({ transition: 'seamless' }), /Conflicting pre-launch refusal/);
  assert.deepEqual(starts, ['two']);
});

test('seamless stays explicit through admission, lost replies and automatic return', async t => {
  const { run, forward, reverse, starts } = await retained(t, (info) =>
    info.selectedRelease.id === 'two' ? { status: 'unhealthy' } : {}, 'seamless');
  enableOverlap(forward, reverse);
  forward.stop.applications = ['catalog'];
  await assert.rejects(run({ transition: 'seamless' }), /overlapping generations/);
  assert.deepEqual(starts, []);
  forward.stop.applications = [];
  await assert.rejects(run({ transition: 'seamless' }), /rollback confirmed/);
  assert.deepEqual(starts, ['two', 'one']);
});

test('the original launch must yield three different healthy observations after a lost reply', async t => {
  const { run, starts, probes } = await retained(t, (_, i) => i < 4 ? { status: 'unhealthy', time: 1 } :
    i === 4 ? { status: 'degraded' } : {});
  await run({ transition: 'preserve' });
  assert.ok(probes() >= 7);
  assert.deepEqual(starts, ['two']);
});

test('the first stalled observation honours cancellation and its own deadline without reissuing', async () => {
  let reads = 0;
  const stalled = () => { reads++; return new Promise(() => {}); };
  const controller = new AbortController();
  const pending = readDeployment(stalled, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  let elapsed = 0;
  await assert.rejects(readDeployment(stalled, { now: () => (elapsed++ ? 179_999 : 0) }), /observation deadline/);
  assert.equal(reads, 2);
});

test('deployment read retries require transport codes and stop at the deadline or cancellation', async () => {
  const timeout = Object.assign(Error('lost'), { code: 408 });
  const cycle = Error('cycle');
  cycle.cause = cycle;
  for (const error of [
    Error('ECONNRESET connection lost timed out after 1s'), cycle,
    Object.assign(Error('denied', { cause: timeout }), { code: 403 }),
    Object.assign(Error('ECONNRESET'), { code: 503 }),
    Object.assign(Error('timeout'), { code: 'ETIMEDOUT', cause: { code: 'UNAUTHORIZED' } }),
    Object.assign(Error('timeout'), { name: 'AbortError', code: 'ETIMEDOUT' }),
  ]) {
    let calls = 0;
    await assert.rejects(readDeployment(async () => { calls++; throw error; },
      { wait: () => assert.fail('unexpected retry'), progress: noop }), err => err === error);
    assert.equal(calls, 1);
  }
  let calls = 0, elapsed = 0;
  const read = async () => { calls++; throw timeout; };
  const delays = [];
  await assert.rejects(readDeployment(read, { now: () => elapsed, wait: ms => delays.push(ms), progress: noop }), timeout);
  assert.equal(calls, 4);
  assert.deepEqual(delays, [2000, 4000, 8000]);
  await assert.rejects(readDeployment(read, { now: () => elapsed, wait: () => { elapsed += 30_000; }, progress: noop }),
    /observation deadline/);
  assert.equal(calls, 5);
  const controller = new AbortController();
  await assert.rejects(readDeployment(read, { signal: controller.signal, wait: () => controller.abort(), progress: noop }),
    { name: 'AbortError' });
  assert.equal(calls, 6);
});

test('lost deploy and observation replies recover by reading the frozen launch without a second dispatch', async t => {
  const { projects, run, starts, issued, copied, probes, second } = await retained(t);
  const observe = projects.getStack;
  let interrupted = 0;
  projects.getStack = async request => {
    if (starts.length && probes() === 2 && interrupted++ < 2) {
      const cause = interrupted === 1 ? { name: 'TransportLostError', code: 503 } : { code: 'ECONNRESET' };
      throw Error('wrapper', { cause });
    }
    return observe(request);
  };
  const events = [];
  assert.equal((await run({ progress: event => events.push(event) })).state, 'confirmed');
  assert.deepEqual(events.filter(e => e.phase === 'reconnect').map(e => e.attempt), [1, 2]);
  assert.equal(probes(), 5);
  assert.deepEqual(starts, ['two']);
  assert.deepEqual(issued, [second.commit]);
  assert.deepEqual(copied, ['two']);
});

test('a transient disconnect breaks a failure streak and cached health can recover after one minute', async t => {
  const { projects, run, starts, probes } = await retained(t, (_, i) =>
    i <= 3 ? { status: 'unhealthy' } : i <= 16 ? { status: 'degraded' } : {});
  const observe = projects.getStack;
  let interrupted = false;
  projects.getStack = async request => {
    if (!interrupted && probes() === 2) {
      interrupted = true;
      throw Object.assign(Error('read failed'), { code: 'REQUEST_TIMEOUT' });
    }
    return observe(request);
  };
  assert.equal((await run()).state, 'confirmed');
  assert.equal(probes(), 19);
  assert.deepEqual(starts, ['two']);
});

for (const phase of ['confirmed', 'starting']) {
  test('a stalled deployment reply follows the journal without a second launch or return in ' + phase, async t => {
    const { projects, run, starts, forward, second, serving, select, operation, policy } = await retained(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    projects.deployReviewedRelease = async request => {
      starts.push(request.review);
      const next = serving(second, operation(forward, phase));
      if (phase === 'starting') next.launchConfirmation = null;
      select(next);
      queueMicrotask(() => t.mock.timers.tick(180_000));
      return new Promise(() => {});
    };
    projects.checkRelease = async () => ({ ok: true, deployment: forward,
      ...(starts.length && { deploymentPhase: phase }) });
    if (phase === 'confirmed') assert.equal((await run()).state, 'confirmed');
    else {
      await assert.rejects(run(), /reply overdue/);
      assert.equal(JSON.parse(await readFile(placementFile(policy), 'utf8')).submitted, forward.digest);
    }
    assert.deepEqual(starts, [forward.digest]);
  });
}

test('a delayed deployment journal can catch up after a timeout without repeating the mutation', async t => {
  const { projects, run, starts, policy, forward, operation, select, serving, second } = await retained(t);
  const observe = projects.getStack;
  let polls = 0;
  projects.deployReviewedRelease = async request => {
    starts.push(request.review);
    assert.equal(JSON.parse(await readFile(placementFile(policy), 'utf8')).submitted, forward.digest);
    throw Object.assign(Error('missing reply'), { code: 408 });
  };
  projects.getStack = async request => {
    if (starts.length && ++polls === 2) select(serving(second, operation(forward, 'confirmed')));
    return observe(request);
  };
  assert.equal((await run()).state, 'confirmed');
  assert.deepEqual(starts, [forward.digest]);
});

test('an in-flight reviewed launch is observed to completion without reissuing the deployment', async t => {
  const { projects, run, starts, forward, second, serving, select, operation } = await retained(t);
  const get = projects.getStack;
  let polls = 0;
  projects.deployReviewedRelease = async request => {
    starts.push(request.review);
    select({ ...serving(second, operation(forward, 'starting')), launchConfirmation: null });
    throw Object.assign(Error('busy'), { code: 408 });
  };
  projects.checkRelease = async () => ({ ok: true, deployment: forward, ...(starts.length && { deploymentPhase: 'starting' }) });
  projects.getStack = async request => {
    if (starts.length && ++polls === 3) select(serving(second, operation(forward, 'confirmed')));
    return get(request);
  };
  assert.equal((await run()).state, 'confirmed');
  assert.deepEqual(starts, [forward.digest]);
});

for (const returning of [false, true]) {
  test('a lost acknowledgement rejoins the controller-owned ' + (returning ? 'return' : 'start') + ' in one invocation', async t => {
    const f = await retained(t, info => returning && info.selectedRelease.id === 'two' ? { status: 'unhealthy' } : {});
    const { projects, first, second, forward, reverse, run, starts, select, serving, operation, issued, copied } = f;
    const affected = returning ? first : second;
    const pending = returning ? reverse : forward;
    const admission = projects.checkRelease;
    projects.checkRelease = async r => {
      const result = await admission(r);
      if (r.release !== affected.release) return result;
      return starts.includes(affected.release) ? { ...result, deploymentPhase: 'starting' } :
        { ...result, dispatch: { protocol: 1, review: pending.digest, attempt: 0 } };
    };
    projects.dispatchReviewedRelease = async r => {
      assert.deepEqual(r.dispatch, { protocol: 1, review: pending.digest, attempt: 0 });
      starts.push(r.release);
      select({ ...serving(affected, operation(pending, 'starting')), launchConfirmation: null });
      throw Object.assign(Error('lost during acknowledgement'), { code: 'EPIPE' });
    };
    const launch = projects.deployReviewedRelease;
    let joins = 0;
    projects.deployReviewedRelease = async r => {
      if (r.release !== affected.release) return launch(r);
      assert.equal(r.review, pending.digest);
      assert.equal(r.infrastructure, 'preserve');
      assert.equal(r.dispatch, undefined);
      joins++;
      select(serving(affected, operation(pending, 'confirmed')));
    };
    if (returning) await assert.rejects(run(), /rollback confirmed: one/);
    else assert.equal((await run()).state, 'confirmed');
    assert.equal(joins, 1);
    assert.deepEqual(starts, returning ? ['two', 'one'] : ['two']);
    assert.deepEqual(issued, [second.commit]);
    assert.deepEqual(copied, ['two']);
  });
}

test('a lost reply for the reviewed return is observed without a second return or deployment', async t => {
  const { projects, run, starts, forward, reverse, requests } = await retainedRefusal(t);
  const get = projects.getStack;
  let interrupted = false;
  projects.getStack = async request => {
    if (!interrupted && starts.length === 2) {
      interrupted = true;
      throw Object.assign(Error('read failed'), { code: 408 });
    }
    return get(request);
  };
  await assert.rejects(run(), /rollback confirmed: one/);
  assert.equal(interrupted, true);
  assert.deepEqual(requests.map(request => request.review), [forward.digest, reverse.digest]);
  assert.deepEqual(starts, ['two', 'one']);
});

test('a deadline or denied read after dispatch retains the journal and cannot authorize rollback', async t => {
  const { projects, run, policy, starts } = await retained(t);
  const get = projects.getStack;
  let reads = 0, clock = 0;
  const denied = Object.assign(Error('ETIMEDOUT'), { code: 403, cause: { code: 'EPIPE' } });
  projects.getStack = async request => {
    if (starts.length) {
      if (++reads === 1) throw Object.assign(Error('no reply'), { code: 'ETIMEDOUT' });
      throw denied;
    }
    return get(request);
  };
  await assert.rejects(run({ wait: () => { clock += 31_000; }, now: () => clock }), /observation deadline/);
  const file = placementFile(policy);
  const pending = await readFile(file, 'utf8');
  assert.equal(JSON.parse(pending).state, 'deploying');
  await assert.rejects(run(), err => err === denied);
  assert.equal(reads, 2);
  assert.equal(await readFile(file, 'utf8'), pending);
  projects.getStack = get;
  assert.equal((await run()).state, 'confirmed');
  assert.deepEqual(starts, ['two']);
});

test('unknown dispatch remains pending on a later invocation even when the local branch has moved', async t => {
  const { projects, run, starts, policy, add, second, issued, copied } = await retained(t);
  projects.deployReviewedRelease = async request => {
    starts.push(request.release);
    throw Object.assign(Error('uncertain'), { code: 'ETIMEDOUT' });
  };
  await assert.rejects(run(), /uncertain/);
  const file = placementFile(policy), pending = await readFile(file, 'utf8');
  assert.equal(JSON.parse(pending).state, 'deploying');
  await add('three');
  await assert.rejects(run(), /submitted deployment is not visible/);
  assert.equal(await readFile(file, 'utf8'), pending);
  assert.deepEqual(starts, ['two']);
  assert.deepEqual(issued, [second.commit]);
  assert.deepEqual(copied, ['two']);
});

test('a different journal during reconnect cannot be overwritten by a late confirmation', async t => {
  const { projects, run, starts, policy } = await retained(t);
  const file = placementFile(policy), get = projects.getStack;
  let interrupted = false;
  projects.getStack = async request => {
    if (!interrupted && starts.length) {
      interrupted = true;
      throw Object.assign(Error('transport'), { code: 'EPIPE' });
    }
    return get(request);
  };
  let other;
  await assert.rejects(run({ wait: async () => {
    other = JSON.parse(await readFile(file, 'utf8'));
    other.intent.review = hash('another operation');
    await writeFile(file, JSON.stringify(other));
  } }), /recorded deployment changed/);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), other);
  await assert.rejects(run(), /Dispatch differs/);
  assert.deepEqual(starts, ['two']);
});

for (const change of ['generation', 'offline', 'error', 'scope', 'missing sample', 'unready']) {
  test('an early observation cannot hide a change in ' + change + ' during verification', async t => {
    const { projects, run, starts } = await retained(t);
    const get = projects.getStack;
    let samples = 0;
    projects.getStack = async request => {
      const info = await get(request);
      if (!starts.length) return info;
      info.health.observedAt = new Date([5000, 7000, 10000, 15000, 20000][samples++]).toISOString();
      if (samples === 2) {
        if (change === 'generation') info.apps[0].generation = 'unrelated';
        if (change === 'offline') info.apps[0].status = 'stopped';
        if (change === 'error') info.deploymentOperation.error = 'refused';
        if (change === 'scope') info.runtimeScope = { project: scope.project, stack: 'changed' };
        if (change === 'missing sample') info.health.apps = [];
        if (change === 'unready') info.infrastructure.ready = false;
      }
      return info;
    };
    if (change === 'missing sample' || change === 'unready') {
      assert.equal((await run()).state, 'confirmed');
      assert.equal(samples, 5);
    } else {
      await assert.rejects(run(), /changed during verification|no longer match/);
      assert.equal(samples, 2);
    }
    assert.deepEqual(starts, ['two']);
  });
}

test('a policy replacement after review cannot authorize the original stop', async t => {
  const { run, policy, projects, starts } = await retained(t);
  const policyFile = join(policy.directory, 'policy.json');
  await writeFile(policyFile, JSON.stringify(policy), { mode: 0o600 });
  const check = projects.checkRelease;
  projects.checkRelease = async request => {
    const result = await check(request);
    await writeFile(policyFile, JSON.stringify({ ...policy, destination: 'other/.omnitron/releases' }));
    return result;
  };
  await assert.rejects(run({ policyFile }), /Policy changed/);
  assert.deepEqual(starts, []);
});

test('a policy replaced during issue cannot authorize delivery', async t => {
  const { run, policy, second, starts, copied } = await retained(t);
  const policyFile = join(policy.directory, 'policy.json');
  await writeFile(policyFile, JSON.stringify(policy), { mode: 0o600 });
  await assert.rejects(run({ policyFile, issue: async () => {
    await writeFile(policyFile, JSON.stringify({ ...policy, destination: 'other/.omnitron/releases' }));
    return { ...second, role: 'candidate', sdk };
  } }), /Policy changed/);
  assert.deepEqual(copied, []);
  assert.deepEqual(starts, []);
});

test('an unsubmitted saved review still requires the original healthy placement after a restart', async t => {
  const { projects, first, run, serving, select, starts, policy } = await retained(t);
  const check = projects.checkRelease, get = projects.getStack;
  let interrupt = true;
  projects.checkRelease = async request => {
    const result = await check(request);
    projects.getStack = async scope => {
      if (interrupt) throw Error('interrupted before stop');
      return get(scope);
    };
    return result;
  };
  await assert.rejects(run(), /interrupted before stop/);
  const file = placementFile(policy), saved = await readFile(file, 'utf8');
  assert.equal(JSON.parse(saved).submitted, undefined);
  interrupt = false;
  for (const change of ['generation', 'scope', 'unready', 'unhealthy']) {
    const current = serving(first);
    if (change === 'generation') current.apps[0].pid = current.launchConfirmation.apps[0].pid = 22;
    if (change === 'scope') current.runtimeScope = { project: scope.project, stack: 'changed' };
    if (change === 'unready') current.infrastructure.ready = false;
    if (change === 'unhealthy') current.apps[0].health = 'unhealthy';
    select(current);
    await assert.rejects(run(), /serving generation/);
    assert.equal(await readFile(file, 'utf8'), saved);
    assert.deepEqual(starts, []);
  }
  select(serving(first));
  assert.equal((await run()).state, 'confirmed');
  assert.deepEqual(starts, ['two']);
});

test('a different serving generation after admission blocks the first stop', async t => {
  const { projects, first, run, serving, select, starts } = await retained(t);
  const check = projects.checkRelease;
  projects.checkRelease = async request => {
    const result = await check(request), changed = serving(first);
    changed.apps[0].pid++;
    changed.launchConfirmation.apps[0].pid++;
    select(changed);
    return result;
  };
  await assert.rejects(run(), /serving generation changed/);
  assert.deepEqual(starts, []);
});

test('a lost admission read repeats only the review and a changed recovery cannot resume the stop', async t => {
  const { projects, run, issued, copied, starts, select, serving, forward, first, second, operation } = await retained(t);
  const check = projects.checkRelease;
  let reviews = 0;
  projects.checkRelease = async request => {
    if (!reviews++) throw Object.assign(Error('lost'), { code: 'ECONNREFUSED' });
    return check(request);
  };
  projects.deployReviewedRelease = async request => {
    starts.push(request.review);
    select(serving(first, { ...operation(forward, 'stopping'), recoveryRunId: randomUUID() }));
    throw Object.assign(Error('lost'), { code: 'ECONNRESET' });
  };
  await assert.rejects(run(), /different release evidence/);
  await assert.rejects(run(), /different release evidence/);
  select(serving(first, operation(forward, 'unknown')));
  await assert.rejects(run(), /different release evidence/);
  select(serving(first, { ...operation(forward, 'stopping'), error: 'stop failed' }));
  await assert.rejects(run(), /failed stop/);
  assert.equal(reviews, 2);
  assert.deepEqual(issued, [second.commit]);
  assert.deepEqual(copied, [second.release]);
  assert.deepEqual(starts, [forward.digest]);
});

test('update deploy follows the project branch through one build, one delivery and a verified return', async t => {
  const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
  const { policy, run, starts, issued, copied, second } =
    await retained(t, info => info.selectedRelease.id === 'two' ? { status: 'unhealthy' } : {});
  const file = join(policy.directory, 'project.json');
  const document = { ...policy, schema: 1 };
  await writeFile(file, JSON.stringify(document), { mode: 0o600 });
  const invoke = async () => {
    const program = new Command();
    command(program, { root: policy.directory, stackAuto: async (path, values) => {
      assert.equal(path, file);
      assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), document);
      assert.deepEqual(values, { dryRun: false });
      return run(values);
    } });
    return program.parseAsync(['update', 'deploy', 'project.json'], { from: 'user' });
  };
  await assert.rejects(invoke(), /rollback confirmed/);
  await assert.rejects(invoke(), /already rolled back/);
  assert.deepEqual(starts, ['two', 'one']);
  assert.deepEqual(issued, [second.commit]);
  assert.deepEqual(copied, ['two']);
});

test('a confirmed but repeatedly unhealthy generation returns once on the exact preserved pair', async t => {
  const { run, starts } = await retained(t, info => info.selectedRelease.id === 'two' ? { status: 'unhealthy' } : {});
  await assert.rejects(run({ transition: 'preserve' }), /rollback confirmed/);
  await assert.rejects(run({ transition: 'preserve' }), /already rolled back/);
  assert.deepEqual(starts, ['two', 'one']);
});

test('a submitted start only rejoins the retained controller operation after a disconnect', async t => {
  const { projects, forward, second, select, serving, operation, starts, run } = await retained(t);
  const confirm = projects.deployReviewedRelease;
  projects.deployReviewedRelease = async request => {
    select({ ...serving(second, operation(forward, 'starting')), launchConfirmation: null });
    projects.deployReviewedRelease = confirm;
    assert.equal(request.review, forward.digest);
    throw Error('connection lost');
  };
  await assert.rejects(run({ transition: 'preserve' }), /did not retain/);
  assert.deepEqual(starts, []);
  projects.checkRelease = async () => ({ ok: true, deployment: forward, deploymentPhase: 'starting' });
  await run({ transition: 'preserve' });
  assert.deepEqual(starts, ['two']);
});

test('cached observations, a different mode and a changed owner cannot trigger a second deployment', async t => {
  let stale = true;
  const { run, starts, reverse } = await retained(t, () => ({ status: 'unhealthy', ...stale && { time: 1 } }));
  await assert.rejects(run({ transition: 'preserve' }), /stable health/);
  await assert.rejects(run({ transition: 'reconcile' }), /original transition/);
  stale = false;
  reverse.preservation.owner = hash('other');
  await assert.rejects(run(), /reviewed owner/);
  assert.deepEqual(starts, ['two']);
});

test('no automatic restart for stopped or unrelated work', async t => {
  const { run, select, first, serving, issued } = await fixture(t);
  select({ ...serving(first), launchConfirmation: null });
  await assert.rejects(run(), /serving placement/);
  select({ ...serving(first), deploymentOperation: { phase: 'starting' } });
  await assert.rejects(run(), /healthy serving/);
  assert.equal(issued.length, 0);
});

test('only an unambiguous exact rehearsal can authorize an added migration and a different return', async t => {
  const { first, second, plan, add, projects, policy, starts } = await fixture(t);
  const fallback = await add('back');
  const probeCommit = (await add('probe')).commit;
  const run = { status: 'success', id: randomUUID(), activity: { ...scope, kind: 'rehearsal',
    releaseId: second.release, manifestSha256: second.manifestSha256, recoveryReleaseId: fallback.release,
    recoveryManifestSha256: fallback.manifestSha256, probeCommit } };
  let runs = [{ ...run, activity: { ...run.activity, manifestSha256: hash('different') } }];
  const pipelines = { listWorkspace: async () => ({ runs }) };
  projects.checkRelease = async ({ recovery }) => {
    if (!recovery) return { ok: false, because: 'new migration', migrationHistory: { kind: 'added-migrations' } };
    assert.deepEqual(recovery, { runId: run.id, probeCommit, release: fallback.release });
    return { ok: true, deployment: { ...plan(second, fallback), postWriteRecovery: { ...recovery,
      incumbent: { release: first.release, prepared: first.digest }, proofDigest: hash('proof') } } };
  };
  const check = () => reviewSwitch(projects, policy.profile, first, second, undefined, pipelines);
  await assert.rejects(check(), /new migration/);
  runs = [run, { ...run, activity: { ...run.activity, recoveryReleaseId: 'other' } }];
  await assert.rejects(check(), /new migration/);
  runs = [run];
  const intent = await check();
  assert.equal(intent.fallback.release, fallback.release);
  assert.equal(intent.recovery.probeCommit, probeCommit);
  runs = [run, { ...run, id: randomUUID(), activity: { ...run.activity, probeCommit: second.commit } }];
  await assert.rejects(check(), /new migration/);
  for (const bad of [undefined, 'HEAD', 'a'.repeat(39)]) {
    runs = [{ ...run, activity: { ...run.activity, probeCommit: bad } }];
    await assert.rejects(check(), /new migration/);
  }
  runs = [{ ...run, activity: { ...run.activity, recoveryManifestSha256: hash('wrong manifest') } }];
  await assert.rejects(check(), /return manifest/);
  const unsafe = { release: first.release, runId: run.id, probeCommit: second.commit };
  projects.checkRelease = async () => ({ ok: true, deployment: { ...plan(second, first), postWriteRecovery: {
    ...unsafe, incumbent: { release: first.release, prepared: first.digest }, proofDigest: hash('proof'),
  } } });
  await assert.rejects(reviewSwitch(projects, policy.profile, first, second, unsafe), /recovery proof or incumbent/);
  assert.equal(starts.length, 0);
});

async function snapshotBuilder(policy, base) {
  const input = join(policy.directory, 'input'), store = join(policy.directory, 'store');
  await Promise.all([mkdir(input), mkdir(store), writeFile(join(policy.directory, 'STORE.json'), 'marker')]);
  return { store, input, base,
    issuer: { kind: 'lima', exchange: policy.directory, backing: policy.directory, markerSha256: hash('marker') } };
}

test('issuer snapshot really transports only the branch update and never pushes Git', async t => {
  const { first, second, policy } = await fixture(t);
  const builder = await snapshotBuilder(policy, first.commit);
  const pin = await snapshot(policy.profile, builder, second.commit);
  assert.equal((await readFile(join(builder.input, second.commit + '.bundle'), 'utf8')).includes('-' + first.commit), true);
  assert.deepEqual(await snapshot(policy.profile, builder, second.commit), pin);
  await assert.rejects(snapshot(policy.profile, { ...builder, base: second.commit }, second.commit), /mounted/);
});

// A private file transport exercises both advertised and tracking refs. The
// registered checkout stays on its earlier main throughout the operation.
async function publishedSource(policy, localCommit, commit) {
  const { profile, directory, builder } = policy;
  const remote = join(directory, 'upstream.git');
  const git = (...args) => releaseCommand(profile.repository, 'git', args, { env: { GIT_ALLOW_PROTOCOL: 'file' } });
  await git('clone', '--quiet', '--bare', '--no-local', '--', profile.repository, remote);
  await git('branch', '-m', 'published');
  await git('checkout', '-qb', 'main', localCommit);
  await git('remote', 'add', 'origin', remote);
  await git('fetch', '--quiet', '--no-tags', 'origin');
  const tracking = 'refs/remotes/origin/main';
  assert.equal(await git('rev-parse', tracking), commit);
  builder.publishedSource = { localCommit, commit, remoteSha256: hash(remote) };
  return { git, remote, tracking,
    moveRemote: () => git('-C', remote, 'update-ref', 'refs/heads/main', localCommit, commit) };
}

test('published snapshot carries the advertised main without switching the serving checkout', async t => {
  const { policy, second, add } = await fixture(t);
  const { profile, builder } = policy;
  const path = join(profile.repository, 'published.txt');
  await writeFile(path, 'candidate');
  await releaseCommand(profile.repository, 'git', ['add', '--', 'published.txt']);
  const { commit } = await add('three');
  const { git, tracking, moveRemote } = await publishedSource(policy, second.commit, commit);
  Object.assign(builder, await snapshotBuilder(policy, second.commit));
  const refs = await git('show-ref', '--head');
  const capture = () => snapshot(profile, builder, commit);
  const pin = await capture();
  assert.equal(await readFile(join(pin.sourceRoot, 'published.txt'), 'utf8'), 'candidate');
  assert.equal(pin.tree, await git('rev-parse', commit + '^{tree}'));
  assert.equal(await git('bundle', 'list-heads', join(builder.input, commit + '.bundle')), commit + ' refs/heads/main');
  assert.deepEqual(await capture(), pin);
  assert.equal(await git('symbolic-ref', 'HEAD'), 'refs/heads/main');
  assert.equal(await git('rev-parse', 'HEAD'), second.commit);
  assert.equal(await git('show-ref', '--head'), refs);
  assert.equal(await git('status', '--porcelain'), '');
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  // Even a complete prior capture cannot authorize a different selection.
  await assert.rejects(snapshot(profile, builder, second.commit), /published source/i);
  await writeFile(join(pin.sourceRoot, 'published.txt'), 'changed');
  await assert.rejects(capture(), /immutable controller source/i);
  await writeFile(join(pin.sourceRoot, 'published.txt'), 'candidate');
  await git('update-ref', tracking, second.commit, commit);
  await assert.rejects(capture(), /published source/i);
  await git('update-ref', tracking, commit, second.commit);
  await moveRemote();
  await assert.rejects(capture(), /published source/i);
});

test('published source rejects watch, changed pins, ambiguous remotes and dirty input before issue', async t => {
  const { policy, first, second, run, issued, starts } = await fixture(t);
  const { git, remote } = await publishedSource(policy, first.commit, second.commit);
  const pin = policy.builder.publishedSource;
  const build = () => run({ until: 'build' });
  await assert.rejects(run({ watch: true, until: 'prepare' }), /published source/i);
  await assert.rejects(run({ head: async () => second.commit, until: 'build' }), /published source/i);
  policy.builder.publishedSource = { ...pin, commit: first.commit };
  await assert.rejects(build(), /published source/i);
  policy.builder.publishedSource = { ...pin, remoteSha256: hash('other') };
  await assert.rejects(build(), /published source/i);
  policy.builder.publishedSource = pin;
  await git('remote', 'set-url', '--push', 'origin', policy.profile.repository);
  await assert.rejects(build(), /published source/i);
  await git('config', '--unset-all', 'remote.origin.pushurl');
  await git('config', '--add', 'remote.origin.pushurl', remote);
  await git('config', '--add', 'remote.origin.pushurl', remote);
  await assert.rejects(build(), /published source/i);
  await git('config', '--unset-all', 'remote.origin.pushurl');
  await git('config', '--add', 'remote.origin.url', remote);
  await assert.rejects(build(), /published source/i);
  await git('config', '--replace-all', 'remote.origin.url', remote);
  await writeFile(join(policy.profile.repository, 'untracked'), 'unexpected');
  await assert.rejects(build(), /clean registered checkout|published source/i);
  assert.deepEqual(issued, []);
  assert.deepEqual(starts, []);
});

test('the published commit must descend from the exact serving main', async t => {
  const { policy, first, second, run, issued, add } = await fixture(t);
  await publishedSource(policy, first.commit, second.commit);
  const divergent = await add('local-only');
  await assert.rejects(run({ until: 'build' }), /published source|clean registered checkout/i);
  policy.builder.publishedSource.localCommit = divergent.commit;
  await assert.rejects(run({ until: 'build' }));
  assert.deepEqual(issued, []);
});

test('a changed remote after preparation prevents a reviewed deployment before the first stop', async t => {
  const { policy, first, second, projects, run, issued, copied, starts } = await retained(t);
  const { git, tracking, moveRemote } = await publishedSource(policy, first.commit, second.commit);
  const candidate = await run({ until: 'prepare', stageDirectGateway: true });
  assert.equal(candidate.state, 'prepared');
  assert.equal(candidate.commit, second.commit);
  assert.equal((await run({ dryRun: true })).release, second.release);
  const check = projects.checkRelease;
  let moved = false;
  projects.checkRelease = async request => {
    const review = await check(request);
    if (!moved) { await moveRemote(); moved = true; }
    return review;
  };
  await assert.rejects(run(), /published source/i);
  assert.ok(moved);
  assert.equal(await git('rev-parse', tracking), second.commit);
  assert.equal(await git('rev-parse', 'HEAD'), first.commit);
  assert.deepEqual(issued, [second.commit]);
  assert.deepEqual(copied, [second.release]);
  assert.deepEqual(starts, []);
});

test('published drift after journaling but before first dispatch leaves no pending deployment', async t => {
  const { policy, first, second, projects, run, starts } = await retained(t);
  const { moveRemote } = await publishedSource(policy, first.commit, second.commit);
  const observe = projects.getStack;
  const journal = placementFile(policy);
  let moved = false;
  projects.getStack = async request => {
    if (!moved && (await readdir(policy.directory)).includes(basename(journal))) {
      assert.equal(JSON.parse(await readFile(journal, 'utf8')).state, 'deploying');
      await moveRemote();
      moved = true;
    }
    return observe(request);
  };
  await assert.rejects(run(), /Remote branch differs from the published source pin/);
  assert.equal(moved, true);
  assert.equal(JSON.parse(await readFile(journal, 'utf8')).state, 'superseded');
  delete policy.builder.publishedSource;
  assert.equal((await run()).state, 'current');
  assert.deepEqual(starts, []);
});

test('published drift cannot retire a pending dispatch with an unknown outcome', async t => {
  const { policy, first, second, projects, run } = await retained(t);
  const { moveRemote } = await publishedSource(policy, first.commit, second.commit);
  let dispatches = 0;
  projects.deployReviewedRelease = async () => {
    dispatches++;
    await moveRemote();
    throw Error('lost response');
  };
  await assert.rejects(run(), /lost response/);
  const journal = placementFile(policy);
  const pending = await readFile(journal, 'utf8');
  assert.equal(JSON.parse(pending).state, 'deploying');
  await assert.rejects(run(), /Remote branch differs from the published source pin/);
  assert.equal(await readFile(journal, 'utf8'), pending);
  delete policy.builder.publishedSource;
  await assert.rejects(run(), /Policy changed during a deployment/);
  assert.equal(dispatches, 1);
});

for (const outcome of ['confirmed', 'resumed', 'rolled-back']) {
  test('published deployment reconciles a lost reply after remote drift: ' + outcome, async t => {
    const { policy, first, second, projects, run, starts } = await retained(t, info =>
      outcome === 'rolled-back' && info.selectedRelease.id === 'two' ? { status: 'unhealthy' } : {});
    const { moveRemote } = await publishedSource(policy, first.commit, second.commit);
    const deploy = projects.deployReviewedRelease;
    const observe = projects.getStack;
    let offline = false;
    projects.getStack = async request => {
      if (offline) throw Error('offline');
      return observe(request);
    };
    projects.deployReviewedRelease = async request => {
      if (request.release === second.release) {
        await moveRemote();
        offline = outcome === 'resumed';
      }
      return deploy(request);
    };
    if (outcome === 'resumed') {
      await assert.rejects(run(), /offline/);
      assert.equal((await run({ dryRun: true })).state, 'pending');
      offline = false;
    }
    if (outcome === 'rolled-back') {
      await assert.rejects(run(), /rollback confirmed: one/);
      assert.deepEqual(starts, ['two', 'one']);
    } else {
      const result = await run();
      assert.equal(result.state, 'confirmed');
      assert.equal(result.commit, second.commit);
      assert.deepEqual(starts, ['two']);
    }
    const record = JSON.parse(await readFile(placementFile(policy), 'utf8'));
    assert.equal(record.state, outcome === 'rolled-back' ? 'rolled-back' : 'confirmed');
  });
}

test('watch waits for a missing volume and rechecks pinned input before opening the controller', async t => {
  const { policy } = await fixture(t);
  const builder = { template: join(policy.directory, 'mounted.json'), sha256: hash('approved') };
  const read = () => issuerTemplate(builder);
  const events = [], delays = [];
  const restored = await waitForAutomationInputs(read, event => events.push(event), undefined, async ms => {
    delays.push(ms);
    if (delays.length === 6) await writeFile(builder.template, 'approved');
  });
  assert.equal(restored, 'approved');
  assert.deepEqual(delays, [2000, 4000, 8000, 16000, 30000, 30000]);
  assert.deepEqual(events, [{ phase: 'waiting-for-inputs', code: 'ENOENT' }, { phase: 'inputs-restored' }]);
  await rm(builder.template);
  await assert.rejects(waitForAutomationInputs(read, noop, undefined, () => writeFile(builder.template, 'changed')),
    /approved issuer template changed/);
  const abort = new AbortController();
  const disconnected = () => { throw Object.assign(Error('unmounted'), { code: 'ENXIO' }); };
  await assert.rejects(waitForAutomationInputs(disconnected, () => abort.abort(), abort.signal), { name: 'AbortError' });
});

test('a pinned Linux publisher is staged once, independent of the application SDK', async t => {
  const { policy } = await fixture(t);
  const directory = policy.directory, input = join(directory, 'input');
  const publisher = { directory, archive: hash('native'), commit: 'b'.repeat(40), runtime: hash('runtime'), cli: hash('cli') };
  const builder = { input, publisher, sdk };
  const receipt = { ...publisher, bytes: 6, schema: 1, platform: 'linux' };
  const target = join(input, 'issuer-' + publisher.archive + '.tgz');
  await mkdir(input);
  const dist = join(directory, 'runtime/packages/0/dist');
  await mkdir(join(dist, 'cli'), { recursive: true });
  await writeFile(join(directory, 'runtime/RUNTIME.json'), JSON.stringify({ protocol: 1, platform: 'linux', sha256: publisher.runtime }));
  await writeFile(join(dist, 'BUILD.json'), JSON.stringify({ commit: publisher.commit, dirty: false }));
  await writeFile(join(dist, 'cli/omnitron.js'), 'cli');
  await writeFile(join(directory, 'NATIVE.json'), JSON.stringify(receipt));
  await writeFile(join(directory, 'runtime.tgz'), 'broken');
  await assert.rejects(stagePublisher(builder), /reviewed archive/);
  await assert.rejects(readFile(target), { code: 'ENOENT' });
  await writeFile(join(directory, 'runtime.tgz'), 'native');
  await assert.rejects(stagePublisher({ ...builder, publisher: { ...publisher, commit: sdk } }), /Native receipt/);
  await Promise.all([stagePublisher(builder), stagePublisher(builder)]);
  assert.equal(await readFile(target, 'utf8'), 'native');
  await assert.rejects(stagePublisher({ ...builder, publisher: { ...publisher, cli: hash('previous') } }), /Publisher CLI/);
  await rm(target);
  await writeFile(target, 'changed');
  await assert.rejects(stagePublisher(builder), /reviewed archive/);
  assert.equal(await readFile(target, 'utf8'), 'changed');
});

test('only an accepted serving manifest supplies a cold SDK reproduction', async t => {
  const { first, policy } = await fixture(t);
  const builder = { store: policy.directory, sdk };
  const dir = join(builder.store, 'qualified-one', 'one');
  const file = join(dir, 'manifest.json');
  const target = { platform: 'linux', arch: 'x64', abi: '127', node: 'v22.23.4', libc: '2.43', executableSha256: hash('node') };
  const pkg = name => ({ name, version: '1.0.0', file: name + '.tgz',
    integrity: 'sha512-' + createHash('sha512').update(name).digest('base64') });
  const omni = { repo: 'file:///source', commit: sdk, ref: 'refs/heads/main',
    reproduced: { tree: 'd'.repeat(40), packages: [pkg('core'), pkg('api')] } };
  const doc = { id: 'one', project: { commit: first.commit }, gates: [{ status: 'passed' }], omni, builtWith: { target } };
  const save = async () => {
    const bytes = JSON.stringify(doc);
    await writeFile(file, bytes);
    return { ...first, manifestSha256: hash(bytes) };
  };
  assert.equal(await servingSdkReceipt(builder, first), 'reproduce');
  await mkdir(dir, { recursive: true });
  const admitted = await save();
  const receipt = await servingSdkReceipt(builder, admitted);
  assert.equal(receipt.slice(0, 64), admitted.manifestSha256);
  assert.equal(receipt.length, 129);
  assert.equal(await servingSdkReceipt({ ...builder, sdk: 'f'.repeat(40) }, admitted), 'reproduce');
  omni.reproduced.packages.push(pkg('core'));
  await assert.rejects(servingSdkReceipt(builder, await save()), /inventory/);
  await assert.rejects(servingSdkReceipt(builder, admitted), /digest changed/);
  doc.gates[0].status = 'failed';
  await assert.rejects(servingSdkReceipt(builder, await save()), /admitted release/);
});

test('one isolated successor after a capacity refusal retains the failed run and rejects ambiguous effects', () => {
  const steps = [{ kind: 'build-issuer', name: 'check', target: { project: 'sample' } },
    { kind: 'xec', name: 'capacity' }, { kind: 'xec', name: 'issue' }];
  const state = { runId: randomUUID(), revision: hash('rev'), pipelineId: randomUUID() };
  const run = { id: state.runId, status: 'failed', pipelineId: state.pipelineId, completedAt: 'finished',
    recovery: { blocked: ['capacity'], pending: ['check', 'issue'], digest: hash('blocked') },
    review: { definitionRevision: state.revision, protocol: 1, parameterNames: [], digest: hash('review'), projects: ['sample'] },
    steps: steps.map((s, i) => ({ name: s.name, kind: s.kind, sourceHash: hash(JSON.stringify(s)), ...[
      { status: 'success', exitCode: 0 }, { status: 'failed', attempts: 1, exitCode: 1, completedAt: 'end',
        output: '{"phase":"staging-capacity","available":23,"required":24}\n' },
      { status: 'skipped', attempts: 0 },
    ][i] })) };
  const next = capacitySuccessor({ steps }, state, run, 'capacity');
  assert.notEqual(next.runId, state.runId);
  assert.equal(next.capacityPredecessor.runId, state.runId);
  assert.equal(next.pipelineId, undefined);
  assert.throws(() => capacitySuccessor({ steps }, { ...state, capacityPredecessor: {} }, run, 'capacity'));
  for (const mutate of [v => v.steps[2].attempts++, v => v.steps[1].outputTruncated = true, v => v.status = 'interrupted',
    v => v.steps[0].sourceHash = hash('changed'), v => v.steps[2].deployment = {}, v => v.steps[1].output += '{}',
    v => v.steps[1].output = '{"phase":"staging-capacity","available":24,"required":24}']) {
    const changed = structuredClone(run);
    mutate(changed);
    assert.throws(() => capacitySuccessor({ steps }, state, changed, 'capacity'));
  }
});

test('a physical reserve refusal requires the entire read-only history and two undispatched steps', async t => {
  const { policy, projects, first, add, starts } = await fixture(t);
  const { directory } = policy;
  const { repository } = policy.profile;
  const { commit } = await add('physical');
  const tree = await releaseCommand(repository, 'git', ['rev-parse', 'HEAD^{tree}']);
  const input = join(directory, 'input'), store = join(directory, 'store');
  const sourceRoot = join(store, 'source-' + commit);
  await Promise.all([mkdir(input), mkdir(store), writeFile(join(directory, 'STORE.json'), 'marker')]);
  await releaseCommand(directory, 'git', ['clone', '--quiet', repository, sourceRoot]);
  await writeFile(join(input, commit + '.bundle'), 'source');
  const target = { ...scope, issuer: 'vm', host: '127.0.0.1', fingerprint: 'fixed',
    projectCommit: '{{commit}}', omniCommit: sdk };
  const name = 'prepare-external-workspace';
  const names = ['check-build-issuer', 'restore-isolated-fixtures', name, 'verify-sources', 'build-candidate'];
  const template = JSON.stringify({ name: 'issue', description: 'immutable', triggers: [{ type: 'manual', config: {} }],
    steps: names.map((step, i) => i === 0 ? { kind: 'build-issuer', name: step, target } :
      { name: step, kind: 'xec', retries: 0, nodeId: 'local', dependsOn: [names[i - 1]],
        run: i === 4 ? '{{tree}} {{bundle}} {{bundleSha256}} {{commit}} {{attempt}}' : step }) });
  const builder = Object.assign(policy.builder, { input, store, issuer: { instance: target.issuer, kind: 'lima',
    exchange: directory, backing: directory, markerSha256: hash('marker') },
    step: names.at(-1), base: first.commit, template: join(directory, 'pinned.json'), sha256: hash(template) });
  await writeFile(builder.template, template);
  const runId = randomUUID(), pipelineId = randomUUID(), revision = hash('issuer');
  const pin = hash(JSON.stringify(policy));
  const file = join(directory, hash(JSON.stringify([pin, commit])) + '.issuer.json');
  const state = { commit, tree, pin, sourceRoot, bundleSha256: hash('source'), runId, pipelineId, revision };
  await writeFile(file, JSON.stringify(state));
  const definition = { id: pipelineId, revision,
    ...bindIssuer(template, scope, builder, { ...state, attempt: runId.replaceAll('-', '') }) };
  const reserve = 4 * 1024 ** 3;
  const proof = { phase: 'physical-capacity', remaining: 1024, required: reserve + 1024,
    ready: false, available: [reserve * 3, reserve] };
  function failure(alter = noop) {
    const samples = [{ phase: 'reviewed-issuer-inputs', checked: 1, mode: 'read-only' },
      structuredClone(proof), structuredClone(proof)];
    const run = { id: runId, pipelineId, status: 'failed', completedAt: 'end', params: {},
      activity: { kind: 'build-workflow', project: scope.project, stack: scope.stack, issuer: target.issuer,
        nodeId: 'local', projectCommit: commit, omniCommit: sdk },
      review: { definitionRevision: revision, protocol: 1, projects: [scope.project], parameterNames: [], digest: hash('review') },
      recovery: { blocked: [name], completed: [names[1]], pending: [names[0], names[3], names[4]] },
      steps: definition.steps.map((s, i) => ({ kind: s.kind, name: s.name, nodeId: 'local',
        sourceHash: hash(JSON.stringify(s)), completedAt: 'end', outputTruncated: false,
        ...i <= 2 && { startedAt: 'start', attempts: 1 },
        ...i < 2 ? { status: 'success', exitCode: 0 } : i === 2 ?
          { status: 'failed', exitCode: 1, error: 'Command exited with code 1',
            stderr: 'AssertionError [ERR_ASSERTION]: Issuer storage has not reached the required physical reserve\n' } :
          { status: 'skipped', exitCode: -1, duration: 0, output: '', stderr: '', error: 'Skipped due to dependency failure' } })) };
    alter(run, samples);
    run.steps[2].output = samples.map(v => JSON.stringify(v)).join('\n') + '\n';
    run.recovery.digest = hash(JSON.stringify([runId, run.status, run.steps]));
    return run;
  }
  const successor = attempt => capacitySuccessor(definition, state, attempt, name);
  assert.deepEqual(successor(failure()).capacityPredecessor.available, proof.available);
  const other = failure((_, samples) => samples[2].available.reverse());
  assert.deepEqual(successor(other).capacityPredecessor.available, [...proof.available].reverse());
  other.recovery.digest = hash('different');
  assert.throws(() => successor(other));
  for (const mutate of [
    (v, s) => s[1].ready = true, (v, s) => s[0].mode = 'write', (v, s) => s[2].available.pop(),
    (v, s) => s[1].remaining++, (v, s) => s[2].required--, (v, s) => s[2].available[0] = -1,
    (v, s) => s[2].available[1] = s[2].required, (v, s) => s[2].available[1] = 1.5,
    v => v.steps[3].startedAt = 'start', v => v.steps[4].attempts = 1, v => v.steps[4].output = 'unexpected',
    v => v.steps[2].stderr = 'another failure', v => v.steps[1].nodeId = 'remote',
    v => v.recovery.completed.push(names[3]), v => v.activity.projectCommit = first.commit,
    v => v.deployment = {}, v => v.steps[4].executions = [{}], v => v.steps[2].outputTruncated = true,
  ]) assert.throws(() => successor(failure(mutate)));
  let observed = failure((_, samples) => {
    for (const sample of samples.slice(1)) {
      sample.required = Number.MAX_SAFE_INTEGER;
      sample.remaining = sample.required - reserve;
    }
  });
  const queue = (options = { retryCapacity: runId + '/' + name }) => updateBranch(policy, { projects, pipelines: {
    getPipeline: async () => definition, getRunStatus: async () => observed,
  } }, { until: 'prepare', ...options });
  const events = [], issued = [];
  const watch = { watch: true, progress: event => events.push(event), issue: async (_profile, _builder, _pipelines, next) => {
    issued.push(structuredClone(next));
    throw Error('Stop before dispatch in the fixture');
  } };
  await assert.rejects(queue(watch), /Insufficient release capacity/);
  await assert.rejects(queue(), /Insufficient release capacity/);
  assert.deepEqual(JSON.parse(await readFile(file)), state);
  assert.deepEqual(issued, []);
  observed = failure(v => v.steps[4].attempts = 1);
  await assert.rejects(queue(watch), /capacity refusal/);
  assert.deepEqual(JSON.parse(await readFile(file)), state);
  observed = failure();
  const queued = await queue();
  const saved = JSON.parse(await readFile(file));
  assert.equal(queued.state, 'queued');
  assert.equal(queued.runId, saved.runId);
  assert.notEqual(queued.runId, runId);
  assert.equal(saved.capacityPredecessor.remaining, proof.remaining);
  assert.deepEqual(saved.capacityPredecessor.available, proof.available);
  assert.equal(saved.pipelineId, undefined);
  await assert.rejects(queue(), /attempt changed/);
  await writeFile(file, JSON.stringify(state));
  await assert.rejects(queue(watch), /Stop before dispatch/);
  const renewed = JSON.parse(await readFile(file));
  assert.equal(renewed.capacityPredecessor.runId, runId);
  assert.notEqual(renewed.runId, runId);
  assert.deepEqual(issued, [renewed]);
  await assert.rejects(queue(watch), /Stop before dispatch/);
  assert.deepEqual(issued, [renewed, renewed]);
  assert.deepEqual(events.filter(event => event.phase === 'capacity-restored'),
    [{ phase: 'capacity-restored', predecessor: runId, runId: renewed.runId, commit }]);
  assert.deepEqual(starts, []);
});

test('a cancelled verification may queue exactly one isolated preflight, without dispatching the publisher', async t => {
  const { policy, projects, first, add, starts } = await fixture(t);
  const { repository } = policy.profile;
  const { directory } = policy;
  await writeFile(join(repository, 'pnpm-lock.yaml'), 'dependencies');
  await releaseCommand(repository, 'git', ['add', 'pnpm-lock.yaml']);
  const { commit } = await add('three');
  const tree = await releaseCommand(repository, 'git', ['rev-parse', 'HEAD^{tree}']);
  const sourceRoot = join(directory, 'source-' + commit);
  await releaseCommand(directory, 'git', ['clone', '--quiet', repository, sourceRoot]);
  await writeFile(join(directory, commit + '.bundle'), 'source');
  const target = { project: scope.project, stack: scope.stack, issuer: 'local-vm', host: '127.0.0.1',
    fingerprint: 'fixed', projectCommit: '{{commit}}', omniCommit: sdk };
  const template = JSON.stringify({ name: 'build', description: 'pinned', triggers: [{ type: 'manual', config: {} }],
    steps: [{ kind: 'build-issuer', name: 'check-build-issuer', target },
      { kind: 'xec', name: 'setup', nodeId: 'local', retries: 0, dependsOn: ['check-build-issuer'], run: 'setup' },
      { kind: 'xec', name: 'verify-sources', nodeId: 'local', retries: 0, dependsOn: ['setup'], run: '{{tree}} {{bundle}} {{bundleSha256}}' },
      { kind: 'xec', name: 'build-candidate', nodeId: 'local', retries: 0, dependsOn: ['verify-sources'], run: '{{commit}} {{attempt}}' }] });
  const builder = Object.assign(policy.builder, { input: directory, store: directory, issuer: { instance: target.issuer },
    step: 'build-candidate', base: first.commit, template: join(directory, 'pinned.json'), sha256: hash(template) });
  await writeFile(builder.template, template);
  const runId = randomUUID(), pipelineId = randomUUID(), revision = hash('reviewed');
  const pin = hash(JSON.stringify(policy));
  const file = join(directory, hash(JSON.stringify([pin, commit])) + '.issuer.json');
  const state = { commit, tree, pin, sourceRoot, bundleSha256: hash('source'), runId, pipelineId, revision };
  await writeFile(file, JSON.stringify(state));
  const stored = { id: pipelineId, revision,
    ...bindIssuer(template, scope, builder, { ...state, attempt: runId.replaceAll('-', '') }) };
  const source = { phase: 'source-verified', role: 'candidate', commit, tree, baseline: builder.base, lock: hash('dependencies') };
  const error = 'Connection terminated unexpectedly';
  const original = { id: runId, pipelineId, status: 'failed', completedAt: 'end', params: {},
    activity: { kind: 'build-workflow', project: scope.project, stack: scope.stack, issuer: target.issuer,
      nodeId: 'local', projectCommit: commit, omniCommit: sdk },
    review: { definitionRevision: revision, protocol: 1, projects: [scope.project], parameterNames: [], digest: hash('admission') },
    recovery: { pending: ['check-build-issuer', 'build-candidate'], completed: ['setup'], blocked: ['verify-sources'] },
    steps: stored.steps.map((s, i) => ({ kind: s.kind, name: s.name, nodeId: 'local', sourceHash: hash(JSON.stringify(s)),
      ...i < 3 && { startedAt: 'start', completedAt: 'end', attempts: 1 },
      ...i < 2 ? { status: 'success', exitCode: 0 } : i === 2
        ? { status: 'cancelled', error, exitCode: -1, output: JSON.stringify(source) + '\n', outputTruncated: false }
        : { status: 'failed', error: 'Error: ' + error, duration: 0 } })) };
  let observed;
  const pipelines = { getPipeline: async () => stored, getRunStatus: async () => observed };
  const queue = async (mutate = noop, options = {}) => {
    observed = structuredClone(original);
    mutate(observed);
    observed.recovery.digest = hash(JSON.stringify([runId, observed.status, observed.steps]));
    return updateBranch(policy, { projects, pipelines },
      { until: 'prepare', retryPreflight: runId + '/' + observed.recovery.digest, ...options });
  };
  for (const options of [{ until: undefined }, { dryRun: true }, { retryCapacity: 'other' },
    { retryPreflight: runId + '/' + hash('stale') }, { retryPreflight: randomUUID() + '/' + hash('wrong') }])
    await assert.rejects(queue(noop, options));
  for (const mutate of [v => v.status = 'running', v => v.activity.omniCommit = 'a'.repeat(40),
    v => v.steps[1].sourceHash = hash('changed'), v => v.steps[1].exitCode = 1, v => v.steps[2].attempts++,
    v => v.steps[2].outputTruncated = true, v => v.steps[2].status = 'failed', v => v.steps[2].error = 'Cancelled',
    v => v.steps[2].output = JSON.stringify({ ...source, lock: hash('changed') }), v => v.recovery.completed = [],
    v => v.recovery.blocked.push('build-candidate'), v => v.steps[3].startedAt = 'now', v => v.steps[3].exitCode = 0,
    v => v.steps[3].attempts = 1, v => v.steps[3].releaseBuild = {}, v => v.steps[3].output = 'issued'])
    await assert.rejects(queue(mutate), /preflight disconnect|Source verification/);
  assert.deepEqual(JSON.parse(await readFile(file)), state);
  const queued = await queue();
  const saved = JSON.parse(await readFile(file));
  assert.notEqual(saved.runId, runId);
  assert.equal(saved.runId, queued.runId);
  assert.equal(queued.state, 'queued');
  assert.equal(saved.pipelineId, undefined);
  assert.equal(saved.revision, undefined);
  assert.equal(saved.preflightPredecessor.runId, runId);
  assert.equal(saved.preflightPredecessor.recovery, observed.recovery.digest);
  assert.deepEqual(saved.preflightPredecessor.source, source);
  await assert.rejects(queue(), /attempt changed/);
  assert.deepEqual(starts, []);
});

test('pipeline admission is bound before starting and a lost reply is observed by the same run ID', async () => {
  const builder = { sdk, issuer: { instance: 'builder' }, step: 'produce' };
  const state = { commit: 'a'.repeat(40), tree: 'b'.repeat(40), runId: randomUUID(), bundleSha256: hash('file') };
  const template = JSON.stringify({ name: 'build', description: 'pinned',
    steps: [{ kind: 'build-issuer', name: 'check-build-issuer', target: { project: scope.project, stack: scope.stack,
      host: '127.0.0.1', issuer: 'builder', projectCommit: '{{commit}}', omniCommit: sdk, fingerprint: 'fixed' } },
    { name: 'produce', kind: 'xec', retries: 0, nodeId: 'local', dependsOn: ['check-build-issuer'],
      run: '{{tree}} {{bundle}} {{attempt}} {{bundleSha256}}' }], triggers: [{ type: 'manual', config: {} }] });
  const pin = { ...state, attempt: state.runId.replaceAll('-', '') };
  const definition = bindIssuer(template, scope, builder, pin);
  const withPublisher = { ...builder, publisher: { directory: '/native', commit: 'b'.repeat(40), archive: hash('tar'), runtime: hash('tree'), cli: hash('cli') } };
  assert.throws(() => bindIssuer(template, scope, withPublisher, pin), /ordered build policy/);
  const legacy = template.replace('{{bundle}}', '{{bundle}} {{publisherArchive}} {{publisherCommit}} {{publisherRuntime}}');
  assert.throws(() => bindIssuer(legacy, scope, withPublisher, pin), /ordered build policy/);
  const using = legacy.replace('{{publisherRuntime}}', '{{publisherRuntime}} {{publisherCli}}');
  const bound = bindIssuer(using, scope, withPublisher, pin);
  assert.equal(bound.steps[0].target.omniCommit, sdk);
  assert.ok(bound.steps[1].run.includes(withPublisher.publisher.archive));
  assert.ok(bound.steps[1].run.includes(withPublisher.publisher.cli));
  const receipt = hash('manifest') + '.' + hash('sdk');
  const warm = template.replace('{{bundle}}', '{{bundle}} {{sdkReceipt}}');
  assert.ok(bindIssuer(warm, scope, builder, { ...pin, sdkReceipt: receipt }).steps[1].run.includes(receipt));
  assert.throws(() => bindIssuer(warm, scope, builder, { ...pin, sdkReceipt: receipt + ' extra' }), /SDK receipt/);
  assert.throws(() => bindIssuer(template, { ...scope, stack: 'other' }, builder, pin), /ordered build policy/);
  const requests = [];
  let observed;
  const review = { protocol: 1, projects: [scope.project], definitionRevision: hash('pipeline'), digest: hash('request'), parameterNames: [] };
  const pipelines = {
    createPipeline: async def => ({ ...def, revision: review.definitionRevision, id: 'pipeline' }),
    getRunStatus: async () => observed,
    prepareRun: async ({ runId, id }) => ({ id: runId, pipelineId: id, status: 'awaiting-review', review }),
    startRun: async req => {
      requests.push(req);
      observed = { id: req.runId, pipelineId: 'pipeline', status: 'success', review };
      throw Error('lost');
    },
  };
  const run = () => buildRun(pipelines, definition, state, async fields => Object.assign(state, fields), noop);
  await run();
  await run();
  assert.deepEqual(requests, [{ runId: state.runId, expectedDigest: review.digest }]);
  const recovery = { digest: hash('checkpoint'), blocked: [], pending: definition.steps.map(s => s.name), completed: [] };
  observed = { ...observed, status: 'interrupted', recovery,
    steps: definition.steps.map(({ name, kind }) => ({ name, kind, status: 'skipped', attempts: 0 })) };
  const resumed = [];
  pipelines.resumeRun = async request => {
    assert.equal(state.resumeDigest, request.expectedDigest);
    resumed.push(request);
    observed = { ...observed, status: 'success', recovery: undefined };
    throw Error('lost resume reply');
  };
  observed.recovery.blocked = [observed.steps[1].name];
  await assert.rejects(run(), /requires reconciliation/);
  observed.recovery.blocked = [];
  observed.steps[1].attempts = 1;
  await assert.rejects(run(), /interrupted/);
  assert.equal(resumed.length, 0);
  observed.steps[1].attempts = 0;
  await run();
  await run();
  assert.deepEqual(resumed, [{ runId: state.runId, expectedDigest: recovery.digest }]);
  observed = { ...observed, status: 'failed', recovery: { ...recovery, digest: hash('different') } };
  await assert.rejects(run(), /failed/);
  assert.equal(resumed.length, 1);
  observed.review = { ...review, projects: ['unrelated'] };
  await assert.rejects(run(), /admission/);
});
