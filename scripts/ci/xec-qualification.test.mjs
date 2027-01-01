import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tsImport } from 'tsx/esm/api';
import { githubQualification } from '../../.xec/github-qualification.mjs';
import { baselineInput } from '../../.xec/native-baseline.js';
import { retainNativeRuntime } from '../../.xec/native-delivery.mjs';
import deliveryPolicy from '../../.xec/release-policy.mjs';
import { releaseCommand } from '@xec-sh/ops/release';
import { checkPackages } from '../../.xec/commands/check-packages.js';
import { qualifyRelease, verifyReleaseQualification } from '../../.xec/qualification.mjs';
import { runtimeArtifactDigest } from '../../apps/omnitron/src/shared/runtime-artifact.ts';
import './version-qualification.test.mjs';
const { assertReproducedFrameworkArchives: inspectArchives } = await tsImport(
  '../../apps/omnitron/src/release/registry-framework.ts', import.meta.url);

const commit = 'a'.repeat(40), previous = 'b'.repeat(40);
const policy = { repository: 'example/platform', branch: 'main', qualification: {
  provider: 'github', workflow: 'ci.yml', nativeWorkflow: 'native.yml',
  nodes: ['22.23.4', '24.10.0'], jobs: ['Build', 'Test'], pollMs: 1, timeoutMs: 1000,
} };
const completed = (extra = {}) => ({ id: 7, head_sha: commit, head_branch: 'main', path: '.github/workflows/ci.yml',
  event: 'push', status: 'completed', conclusion: 'success', run_attempt: 1, html_url: 'https://github.com/example/platform/actions/runs/7', ...extra });

test('native preflight names the unavailable attempt before any download or build', async () => {
  const pin = { commit, node: 'v22.23.4', runId: 7, attempt: 2 };
  const name = `native-${commit}-22.23.4-2`;
  const valid = { name, size_in_bytes: 512, expired: false, workflow_run: { id: 7, head_sha: commit } };
  let artifacts = [valid];
  const provider = githubQualification({ root: '.', policy, run: async (_root, command, args) => {
    assert.equal(command, 'gh');
    assert.deepEqual(args, ['api', 'repos/example/platform/actions/runs/7/artifacts?per_page=100']);
    return JSON.stringify({ artifacts });
  } });
  await provider.preflightNative(pin);
  for (artifacts of [[], [valid, valid], [{ ...valid, expired: true }], [{ ...valid, name: name.slice(0, -1) + '1' }],
    [{ ...valid, workflow_run: { id: 8, head_sha: commit } }], [{ ...valid, workflow_run: { id: 7, head_sha: previous } }]]) {
    await assert.rejects(provider.preflightNative(pin), new RegExp('run 7, ' + name));
  }
});

test('CI checks the exact latest push and every required job', async () => {
  let candidate = completed(), jobs = [{ name: 'Build', conclusion: 'success' }, { name: 'Test', conclusion: 'success' }];
  const driver = githubQualification({ root: '/unused', policy, progress() {}, run: async (_root, cmd, args) => {
    assert.equal(cmd, 'gh');
    const route = args[1];
    return JSON.stringify(route.includes('/jobs?') ? { jobs } : route.includes('workflows/')
      ? { workflow_runs: [completed({ id: 6 }), candidate] } : candidate);
  } });
  assert.equal((await driver.ci({ name: 'ci', commit, observeOnly: true })).id, 7);
  candidate = completed({ conclusion: 'failure' });
  await assert.rejects(driver.ci({ name: 'ci', commit }), /failed/);
  candidate = completed();
  jobs[1].conclusion = 'skipped';
  await assert.rejects(driver.ci({ name: 'ci', commit }), /required successful job/);
  candidate = completed({ head_sha: previous });
  await assert.rejects(driver.ci({ name: 'ci', commit }), /identity differs/);
});

test('qualification persists the exact retained receiver before a dispatch and rejects baseline drift', async () => {
  const baseline = '100:' + 'c'.repeat(40) + ':' + 'd'.repeat(64);
  const context = { name: 'native', node: '22.23.4', commit, previous, previousQualification: baseline };
  let saved, posts = 0;
  const driver = githubQualification({ root: '/unused', policy, run: async (_root, _cmd, args) => {
    if (args[1].includes('git/ref')) return JSON.stringify({ object: { sha: commit } });
    assert.ok(args[1].endsWith('/dispatches'));
    assert.equal(saved.baseline, baseline);
    assert.ok(args.includes('inputs[previous_qualification]=' + baseline));
    posts++;
    throw Error('ack lost');
  } });
  await assert.rejects(driver.native(context, undefined, record => { saved = record; }), /ack lost/);
  await assert.rejects(driver.native({ ...context, previousQualification: baseline.replace('100:', '101:') }, saved), /baseline changed/);
  assert.equal(posts, 1);
});

test('published updates pin a descendant runner independently of the candidate and resume the same dispatch', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-qualification-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const change = async file => {
    await fs.mkdir(path.join(root, path.dirname(file)), { recursive: true });
    await fs.appendFile(path.join(root, file), 'change\n');
    git('add', file);
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const workflow = '.github/workflows/native.yml';
  const ancestor = await change('README.md');
  const candidate = await change(workflow);
  const runner = await change('apps/omnitron/test/runtime/other-program.js');
  const moved = await change('README.md');
  const context = { name: 'native', commit: candidate, node: '24.10.0', previous,
    previousQualification: '42:' + 'c'.repeat(40) + ':' + 'd'.repeat(64),
    publication: { commit: candidate, sha256: 'e'.repeat(64) } };
  let head = runner, artifactHead = runner, runId = 7, reported = runner, saved, record, posts = 0, downloads = 0;
  const save = value => { saved = structuredClone(value); };
  const driver = githubQualification({ root, policy, run: async (_root, cmd, args) => {
    if (cmd === 'git') return git(...args);
    assert.equal(cmd, 'gh');
    const route = args[1];
    if (args[0] === 'run') { downloads++; return; }
    if (route.includes('git/ref')) return JSON.stringify({ object: { sha: head } });
    if (route.endsWith('/dispatches')) {
      assert.equal(saved.workflowCommit, runner);
      assert.ok(args.includes('inputs[candidate]=' + candidate));
      assert.ok(args.includes('ref=main'));
      posts++;
      record = completed({ head_sha: runner, path: workflow, event: 'workflow_dispatch',
        display_title: 'Handoff ' + previous + ' → ' + candidate + ' · Node 24.10.0 · ' + saved.intent });
      throw Error('response lost');
    }
    if (route.includes('/artifacts?')) return JSON.stringify({ artifacts: [{
      name: 'native-' + candidate + '-24.10.0-1', size_in_bytes: 100, workflow_run: { id: runId, head_sha: artifactHead },
    }] });
    if (route.includes('/jobs?')) return JSON.stringify({ jobs: [{ name: 'systemd', conclusion: 'success' }] });
    if (route.includes('/workflows/')) return JSON.stringify({ workflow_runs: [record] });
    return JSON.stringify({ ...record, head_sha: reported });
  } });
  await assert.rejects(driver.native({ ...context, publication: undefined }, undefined, save), /reviewed commit/);
  head = ancestor;
  await assert.rejects(driver.native(context, undefined, save), /runner history/);
  head = runner;
  await assert.rejects(driver.native(context, undefined, save), /response lost/);
  head = moved;
  reported = moved;
  await assert.rejects(driver.native(context, saved, save), /identity differs/);
  reported = runner;
  const evidence = await driver.native(context, saved, save);
  assert.equal(evidence.commit, candidate);
  assert.equal(evidence.workflowCommit, runner);
  assert.equal(saved.runId, 7);
  await driver.downloadNative(context, evidence, root);
  runId = 12;
  await assert.rejects(driver.downloadNative(context, evidence, root), /artifact is missing/);
  runId = 7;
  artifactHead = candidate;
  await assert.rejects(driver.downloadNative(context, evidence, root), /artifact is missing/);
  await assert.rejects(driver.native(context, { ...saved, workflowCommit: moved }, save), /identity differs/);
  head = await change('.github/registry.js');
  await assert.rejects(driver.native(context, undefined, save), /workflow or harness differs/);
  await assert.rejects(driver.native(context, { ...saved, workflowCommit: head }, save), /workflow or harness differs/);
  assert.equal(posts, 1);
  assert.equal(downloads, 1);
});

test('installed receiver replays only the selected earlier handoff, including a later compatible dispatch checkout', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'native-previous-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const change = async file => {
    await fs.mkdir(path.join(root, path.dirname(file)), { recursive: true });
    await fs.appendFile(path.join(root, file), 'fixture\n');
    git('add', file);
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const workflow = '.github/workflows/native.yml';
  const before = await change('README.md'), source = await change(workflow);
  const runner = await change('apps/omnitron/test/runtime/separate-check.js');
  const modified = await change(workflow), candidate = await change('README.md'), future = await change('README.md');
  const { context } = baselineInput({ PREVIOUS: source, CANDIDATE: candidate, TARGET_NODE: '24.10.0',
    PREVIOUS_QUALIFICATION: '7:' + before + ':' + '1'.repeat(64) });
  const original = completed({ path: workflow, head_sha: runner, event: 'workflow_dispatch',
    display_title: 'Handoff ' + before + ' → ' + source + ' · Node 24.10.0 · 03059191-e566-4544-8010-01ed6d32a034' });
  const artifact = { name: 'native-' + source + '-24.10.0-1', size_in_bytes: 123,
    workflow_run: { id: 7, head_sha: runner } };
  let record = original, second, downloads = 0;
  const driver = githubQualification({ root, policy, run: async (_root, cmd, args) => {
    if (cmd === 'git') return git(...args);
    assert.equal(cmd, 'gh');
    if (args[0] === 'run') { downloads++; return; }
    assert.equal(args[0], 'api');
    assert.equal(args.length, 2);
    if (args[1].includes('/artifacts?')) return JSON.stringify({ artifacts: [artifact] });
    if (args[1].includes('/jobs?')) return JSON.stringify({ jobs: [{ name: 'systemd', conclusion: 'success' }] });
    assert.ok(args[1].endsWith('/runs/7'));
    const response = record;
    record = second ?? record;
    return JSON.stringify(response);
  } });
  const replay = () => driver.native(context, { runId: 7 });
  const evidence = await replay();
  assert.equal(evidence.commit, source);
  assert.equal(evidence.workflowCommit, runner);
  await driver.downloadNative(context, evidence, root);
  await assert.rejects(driver.native({ ...context, receiver: undefined }, { runId: 7 }), /identity differs/);
  await assert.rejects(driver.native({ ...context, observeOnly: false }, { runId: 7 }), /read-only/);
  await assert.rejects(driver.native(context, { runId: 8 }), /read-only/);
  await assert.rejects(driver.native(context, { runId: 7, workflowCommit: source }), /identity differs/);
  for (const [patch, refusal] of [
    [{ head_sha: before }, /runner history/],
    [{ head_sha: modified }, /workflow or harness differs/],
    [{ head_sha: future }, /outside the candidate history/],
    [{ head_branch: 'branch' }, /identity differs/],
    [{ event: 'push' }, /identity differs/],
    [{ id: 8 }, /identity differs/],
    [{ path: '.github/workflows/other.yml' }, /identity differs/],
    [{ display_title: original.display_title.replace(source, runner) }, /identity differs/],
    [{ display_title: original.display_title.replace(before, source) }, /identity differs/],
    [{ display_title: original.display_title.replace('24.10.0', '22.23.4') }, /identity differs/],
  ]) {
    record = { ...original, ...patch };
    await assert.rejects(replay(), refusal);
  }
  record = original;
  second = { ...record, run_attempt: 2 };
  await assert.rejects(replay(), /attempt changed/);
  await assert.rejects(driver.downloadNative(context, evidence, root), /changed before download/);
  second = undefined;
  record = original;
  artifact.workflow_run.head_sha = source;
  await assert.rejects(driver.downloadNative(context, evidence, root), /artifact is missing/);
  artifact.workflow_run = { head_sha: runner };
  await assert.rejects(driver.downloadNative(context, evidence, root), /artifact is missing/);
  assert.equal(downloads, 1);
});

// Optional read-only acceptance against a retained installation. Only workflow
// metadata and git history are read. The archive under test is the local copy.
if (process.env.OMNITRON_RECEIVER_PROOF) test('observe retained native receiver', async () => {
  const file = process.env.OMNITRON_RECEIVER_PROOF;
  const proof = JSON.parse(await fs.readFile(file, 'utf8'));
  const { context, runId } = baselineInput({ PREVIOUS: proof.commit, CANDIDATE: process.env.OMNITRON_RECEIVER_TARGET,
    TARGET_NODE: proof.node.slice(1), PREVIOUS_QUALIFICATION: [proof.runId, proof.previous, proof.runtime].join(':') });
  const directory = path.dirname(file);
  let transfers = 0;
  const run = async (root, cmd, args, options) => {
    if (cmd === 'gh' && args[0] === 'run') {
      assert.deepEqual(args, ['run', 'download', String(runId), '--repo', deliveryPolicy.repository, '--name',
        'native-' + proof.commit + '-' + context.node + '-' + proof.attempt, '--dir', directory]);
      transfers++;
      return;
    }
    assert.ok(cmd === 'gh' && args[0] === 'api' && args.length === 2 ||
      cmd === 'git' && args[0] === '--no-replace-objects' && ['merge-base', 'diff-tree'].includes(args[1]));
    return releaseCommand(root, cmd, args, options);
  };
  const provider = githubQualification({ root: process.cwd(), policy: deliveryPolicy, run });
  await provider.ci(context);
  const evidence = await provider.native(context, { runId });
  assert.equal(evidence.id, runId);
  assert.equal(evidence.attempt, proof.attempt);
  assert.equal(evidence.commit, proof.commit);
  await provider.downloadNative(context, evidence, directory);
  assert.equal(transfers, 1);
  await retainNativeRuntime({ directory, context, evidence, observeOnly: true });
});

test('a lost dispatch response is reconciled without sending another workflow', async () => {
  let saved, record, posts = 0, writes = 0;
  const context = { name: 'native', node: '22.23.4', commit, previous };
  const driver = githubQualification({ root: '/unused', policy, progress() {}, run: async (_root, _cmd, args) => {
    const route = args[1];
    if (route.includes('git/ref')) return JSON.stringify({ object: { sha: commit } });
    if (route.endsWith('/dispatches')) {
      posts++;
      assert.ok(saved?.intent, 'intent must be durable before dispatch');
      record = completed({ path: '.github/workflows/native.yml', event: 'workflow_dispatch',
        display_title: 'Handoff ' + previous + ' → ' + commit + ' · Node 22.23.4 · ' + saved.intent });
      throw Error('response lost');
    }
    if (route.includes('/jobs?')) return JSON.stringify({ jobs: [{ name: 'systemd', conclusion: 'success' }] });
    return JSON.stringify(route.includes('workflows/') ? { workflow_runs: record ? [record] : [] } : record);
  } });
  const save = async value => { writes++; saved = structuredClone(value); };
  await assert.rejects(driver.native(context, undefined, save), /response lost/);
  assert.equal(posts, 1);
  assert.equal((await driver.native(context, saved, save)).id, 7);
  const before = writes;
  await driver.native({ ...context, observeOnly: true }, saved, save);
  assert.equal((await driver.native({ ...context, observeOnly: true }, { runId: 7 })).id, 7);
  await assert.rejects(driver.native({ ...context, previous: 'c'.repeat(40), observeOnly: true }, { runId: 7 }), /input identity differs/);
  await assert.rejects(driver.native({ ...context, observeOnly: true }, { runId: 8 }), /input identity differs/);
  assert.equal(writes, before);
  assert.equal(posts, 1);
  await assert.rejects(driver.native({ ...context, node: '24.10.0' }, saved, save), /input identity differs/);
});

test('the qualified artifact transfer uses the configured time budget and propagates cancellation', async () => {
  const context = { commit, node: '22.23.4', signal: new AbortController().signal };
  const name = 'native-' + commit + '-22.23.4-1';
  const artifact = { name, size_in_bytes: 116_000_000, workflow_run: { head_sha: commit } };
  const transfers = [];
  const driver = githubQualification({ root: '/unused', policy, progress() {}, run: async (_root, _cmd, args, options) => {
    if (args[0] === 'api') return JSON.stringify({ artifacts: [artifact] });
    transfers.push({ args, options });
  } });
  await driver.downloadNative(context, { id: 7, attempt: 1 }, '/receiver');
  assert.deepEqual(transfers, [{ args: ['run', 'download', '7', '--repo', policy.repository, '--name', name, '--dir', '/receiver'],
    options: { timeoutMs: policy.qualification.timeoutMs, signal: context.signal } }]);
  artifact.size_in_bytes = 0;
  await assert.rejects(driver.downloadNative(context, { id: 7, attempt: 1 }, '/receiver'), /Qualified artifact/);
  assert.equal(transfers.length, 1);
});

test('read-only inspection cannot dispatch a new native job', async () => {
  const driver = githubQualification({ root: '/unused', policy, progress() {}, run() { throw Error('unexpected API'); } });
  await assert.rejects(driver.native({ name: 'native', commit, previous, node: '22.23.4', observeOnly: true },
    undefined, async () => assert.fail('must not persist')), /has not been dispatched/);
});

test('a stalled run observation resumes only the pinned GET within its existing deadline', async () => {
  const context = { name: 'native', node: '22.23.4', commit, previous, observeOnly: true, waitForRun: true, timeoutMs: 30000 };
  const display_title = 'Handoff ' + previous + ' → ' + commit + ' · Node 22.23.4 · 416482af-f984-4924-9469-b7b2da16b80e';
  const simulate = async (reason, failures, extra = {}, completedId = 7) => {
    let calls = 0;
    const pauses = [];
    const driver = githubQualification({ root: '/unused', policy, poll: async ms => { pauses.push(ms); },
      run: async (_root, _cmd, args) => {
        assert.equal(args.length, 2);
        if (args[1].endsWith('/attempts/1/jobs?per_page=100'))
          return JSON.stringify({ jobs: [{ name: 'systemd', conclusion: 'success' }] });
        assert.ok(args[1].endsWith('/actions/runs/7'));
        if (calls++ > 0 && calls <= failures + 1) throw Error(reason);
        return JSON.stringify(completed({ id: calls === 1 ? 7 : completedId,
          path: '.github/workflows/native.yml', event: 'workflow_dispatch', display_title }));
      } });
    const result = await driver.native({ ...context, ...extra }, { runId: 7 }).catch(error => error.message);
    return { result: result.id ?? result, pauses, calls };
  };
  const timeout = 'gh failed (1): Get: net/http: TLS handshake timeout';
  assert.deepEqual(await simulate(timeout, 1), { result: 7, pauses: [1000], calls: 3 });
  assert.deepEqual(await simulate(timeout, 8), { result: timeout, pauses: [1000, 2000, 4000], calls: 5 });
  assert.deepEqual(await simulate('401', 1), { result: '401', pauses: [], calls: 2 });
  for (const extra of [{ waitForRun: false }, { timeoutMs: 50 }])
    assert.deepEqual(await simulate(timeout, 1, extra), { result: timeout, pauses: [], calls: 2 });
  assert.match((await simulate(timeout, 1, {}, 8)).result, /identity changed/);
});

test('fetch can wait for the same qualification without writing or dispatching', async () => {
  const context = { name: 'native', node: '22.23.4', commit, previous, observeOnly: true, waitForRun: true };
  const displayTitle = 'Handoff ' + previous + ' → ' + commit + ' · Node 22.23.4 · 416482af-f984-4924-9469-b7b2da16b80e';
  let finished = false;
  let completedId = 7;
  const driver = githubQualification({ root: '/unused', policy, progress() {}, poll: async () => { finished = true; },
    run: async (_root, _cmd, args) => {
      assert.equal(args.length, 2, 'fetch should only GET the reviewed run and its jobs');
      if (args[1].endsWith('/attempts/1/jobs?per_page=100'))
        return JSON.stringify({ jobs: [{ name: 'systemd', conclusion: 'success' }] });
      assert.ok(args[1].endsWith('/actions/runs/7'));
      return JSON.stringify(completed({ id: finished ? completedId : 7,
        path: '.github/workflows/native.yml', event: 'workflow_dispatch', display_title: displayTitle,
        status: finished ? 'completed' : 'in_progress', conclusion: finished ? 'success' : null }));
    } });
  await assert.rejects(driver.native({ ...context, waitForRun: false }, { runId: 7 }), /still running/);
  assert.equal((await driver.native(context, { runId: 7 })).id, 7);
  finished = false;
  completedId = 8;
  await assert.rejects(driver.native(context, { runId: 7 }), /CI run identity changed/);
  await assert.rejects(driver.native(context), /has not been dispatched/);
});

test('qualification uses one Xec pipeline, resumes a completed build and keeps both native receipts', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xec-release-qualification-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let builds = 0, ciPasses = false;
  const run = async (_root, executable, args) => {
    if (executable === 'git') return commit;
    if (executable === 'pnpm') return inventoryRead(root, args);
    assert.equal(executable, process.execPath);
    assert.ok(path.isAbsolute(args[0]));
    assert.equal(args[1], 'reproduce');
    assert.equal(args[args.indexOf('--first') + 1], path.join(root, '.release-artifacts/qualification', commit, 'preparation'));
    builds++;
    const directory = args.at(-1);
    await buildFixture(directory, process.version);
    await preparedFixture(root, directory);
    return '';
  };
  const provider = {
    async ci() { if (!ciPasses) throw Error('CI pending'); return { id: 1 }; },
    async native(ctx, saved, save) {
      if (!saved) { assert.ok(!ctx.observeOnly); await save({ intent: ctx.node, runId: ctx.node }); }
      return { node: ctx.node };
    },
  };
  const options = { policy, run, inspectArchives, provider, progress() {}, previous };
  await assert.rejects(qualifyRelease(root, '0.3.5', options), /CI pending/);
  await assert.rejects(verifyReleaseQualification(root, '0.3.5', options), /before runtime activation/);
  ciPasses = true;
  const result = await qualifyRelease(root, '0.3.5', options);
  assert.equal(builds, 1);
  const state = JSON.parse(await fs.readFile(result.receipt));
  assert.deepEqual(Object.keys(state.native).sort(), policy.qualification.nodes);
  const before = await fs.readFile(result.receipt, 'utf8');
  await verifyReleaseQualification(root, '0.3.5', options);
  assert.equal(await fs.readFile(result.receipt, 'utf8'), before);
  assert.equal(builds, 1);
  ciPasses = false;
  await assert.rejects(verifyReleaseQualification(root, '0.3.5', options), /CI pending/);
  await assert.rejects(verifyReleaseQualification(root, '0.3.6', options), /before runtime activation/);
});

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const encoded = value => JSON.stringify(value);
const json = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const writeJson = (file, value) => fs.writeFile(file, encoded(value));
const foreignNode = process.version === 'v24.13.0' ? 'v26.1.0' : 'v24.13.0';
const integrity = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64');
const packFixture = (directory, file) => execFileSync('tar', ['-czf', file, '-C', directory, 'package'],
  { env: { ...process.env, COPYFILE_DISABLE: '1' } });
const inventoryRead = (root, args) => {
  assert.deepEqual(args, ['--config.lockfile=false', '--config.ignore-pnpmfile=true', '--recursive', 'list', '--depth', '-1', '--json']);
  return encoded([{ path: root }]);
};

async function preparedFixture(root, build) {
  const directory = path.join(root, '.release-artifacts/0.3.5', commit);
  await fs.mkdir(directory, { recursive: true });
  await writeJson(path.join(root, 'package.json'), { name: '@fixture/qualified', version: '0.3.5' });
  const bytes = await fs.readFile(path.join(build, 'prepared.tgz'));
  await fs.writeFile(path.join(directory, 'fixture.tgz'), bytes);
  await writeJson(path.join(directory, 'release.json'), { schema: 1, commit, version: '0.3.5',
    artifacts: [{ name: '@fixture/qualified', version: '0.3.5', file: 'fixture.tgz', integrity: integrity(bytes) }] });
}

/** A small sealed filesystem exercises the real runtime digest verifier. It is
 * producer evidence for this test, not a claim to be a runnable Node image. */
async function buildFixture(directory, producerNode, revision = commit) {
  const runtime = path.join(directory, 'runtime'), sdk = path.join(directory, 'sdk');
  const shared = path.join(runtime, 'packages/0/dist/shared');
  await fs.mkdir(shared, { recursive: true });
  await fs.mkdir(sdk, { recursive: true });
  await writeJson(path.join(runtime, 'package.json'), { type: 'module' });
  const verifier = path.join(shared, 'runtime-artifact.js');
  await fs.writeFile(verifier, stripTypeScriptTypes(await fs.readFile(
    new URL('../../apps/omnitron/src/shared/runtime-artifact.ts', import.meta.url), 'utf8')));
  await writeJson(path.join(runtime, 'packages/0/dist/BUILD.json'), { commit: revision, dirty: false });
  await fs.writeFile(path.join(runtime, 'node'), 'fixture producer bytes: ' + producerNode);
  const hash = await runtimeArtifactDigest(runtime);
  await writeJson(path.join(runtime, 'RUNTIME.json'), { protocol: 1, sha256: hash,
    nodeVersion: producerNode, platform: process.platform, arch: process.arch, packages: 1 });
  const pack = path.join(directory, 'pack-source');
  await fs.mkdir(path.join(pack, 'package/dist'), { recursive: true });
  const pkg = { name: '@fixture/qualified', version: '0.3.5', main: 'dist/index.js' };
  await writeJson(path.join(pack, 'package/package.json'), pkg);
  await fs.writeFile(path.join(pack, 'package/dist/index.js'), 'export const value = 1;');
  packFixture(pack, path.join(sdk, 'fixture.tgz'));
  await writeJson(path.join(pack, 'package/package.json'), { ...pkg, gitHead: revision });
  packFixture(pack, path.join(directory, 'prepared.tgz'));
  const archive = await fs.readFile(path.join(sdk, 'fixture.tgz'));
  const inventory = encoded([{ name: pkg.name, version: pkg.version, filename: 'fixture.tgz', sourceRevision: revision,
    sourceDirty: false, sha256: sha256(archive), integrity: integrity(archive) }]);
  await fs.writeFile(path.join(sdk, 'framework-manifest.json'), inventory);
  const proof = { revision, node: producerNode, independentBuilds: 2, sha256: hash,
    sdk: { packages: 1, manifestSha256: sha256(inventory) } };
  await writeJson(path.join(directory, 'QUALIFICATION.json'), proof);
  return proof;
}

test('CI consumes the qualified archives for HEAD without a workspace build or a fallback pack', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qualified-consumer-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  await fs.mkdir(path.join(root, 'apps'));
  await fs.mkdir(path.join(root, 'packages/example'), { recursive: true });
  await writeJson(path.join(root, 'packages/example/package.json'), { name: '@fixture/qualified', version: '0.3.5' });
  git('add', 'packages');
  git('commit', '--quiet', '-m', 'fixture');
  const qualification = path.join(root, 'build');
  await buildFixture(qualification, process.version, git('rev-parse', 'HEAD'));
  const file = path.join(qualification, 'sdk/fixture.tgz');
  const original = await fs.readFile(file);
  await assert.rejects(checkPackages(root, { qualification: '' }), /Empty package verification source/);
  await checkPackages(root, { qualification });
  assert.deepEqual(await fs.readFile(file), original);
  await fs.appendFile(file, 'different');
  await assert.rejects(checkPackages(root, { qualification }), /SDK archive changed/);
  await fs.rename(file, file + '.saved');
  await fs.writeFile(file + '.saved', original);
  await fs.symlink('fixture.tgz.saved', file);
  await assert.rejects(checkPackages(root, { qualification }), /regular file/);
  git('commit', '--quiet', '--allow-empty', '-m', 'new source');
  await assert.rejects(checkPackages(root, { qualification }), /Independent build evidence differs/);
});

async function selectedFixture(t, producerNode = foreignNode) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xec-selected-qualification-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const identity = { schema: 1, commit, version: '0.3.5', previous, policy, node: producerNode };
  const key = sha256(encoded(identity));
  const directory = path.join(root, '.release-artifacts/qualification', commit, key);
  const build = path.join(directory, 'build');
  await buildFixture(build, identity.node);
  await preparedFixture(root, build);
  const receipt = path.join(directory, 'qualification.json');
  const selection = path.join(directory, '../selected.json');
  await writeJson(receipt, { identity, stages: {}, native: Object.fromEntries(policy.qualification.nodes.map(node => [node, { intent: node, runId: node }])) });
  await writeJson(selection, { identity, key });
  let observations = 0;
  const provider = {
    async ci(ctx) { assert.equal(ctx.observeOnly, true); assert.equal(ctx.commit, commit); observations++; return { id: 1 }; },
    async native(ctx, saved) {
      assert.equal(ctx.observeOnly, true); assert.equal(ctx.previous, previous);
      assert.equal(saved?.intent, ctx.node); observations++; return { node: ctx.node };
    },
  };
  const run = async (_root, executable, args) => {
    if (executable === 'pnpm') return inventoryRead(root, args);
    assert.equal(executable, 'git', 'Read-only verification must never build, download or dispatch');
    assert.deepEqual(args, ['rev-parse', 'HEAD']);
    return commit;
  };
  return { root, identity, directory, build, receipt, selection,
    options: { policy, provider, run, inspectArchives, progress() {} }, observations: () => observations };
}

async function treeSnapshot(root) {
  const entries = (await fs.readdir(root, { recursive: true })).sort();
  return Promise.all(entries.map(async name => {
    const file = path.join(root, name), stat = await fs.lstat(file);
    return { name, mode: stat.mode, mtime: stat.mtimeMs, ...(stat.isFile() && { sha256: sha256(await fs.readFile(file)) }) };
  }));
}

test('read-only verification uses the selected producer Node and never creates another qualification', async t => {
  const f = await selectedFixture(t), before = await treeSnapshot(f.root);
  assert.notEqual(f.identity.node, process.version);
  const proof = await verifyReleaseQualification(f.root, '0.3.5', f.options);
  assert.equal(proof.receipt, f.receipt);
  assert.equal(proof.stages.reproducibility.node, f.identity.node);
  assert.equal(proof.stages.archiveEquivalence.packages, 1);
  assert.equal(f.observations(), policy.qualification.nodes.length + 1);
  assert.deepEqual(await treeSnapshot(f.root), before);
});

test('new qualification still records and verifies the current build Node', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xec-current-qualification-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let builds = 0;
  const result = await qualifyRelease(root, '0.3.5', { policy, previous, inspectArchives, progress() {},
    run: async (_root, executable, args) => {
      if (executable === 'git') return commit;
      if (executable === 'pnpm') return inventoryRead(root, args);
      assert.equal(executable, process.execPath); builds++;
      await buildFixture(args.at(-1), process.version);
      await preparedFixture(root, args.at(-1));
      return '';
    }, provider: {
      ci: async () => ({ id: 1 }),
      native: async (ctx, _saved, save) => { assert.equal(ctx.observeOnly, false); await save({ intent: ctx.node }); return { node: ctx.node }; },
    },
  });
  const state = await json(result.receipt);
  assert.equal(builds, 1);
  assert.equal(state.identity.node, process.version);
  assert.equal(state.stages.reproducibility.node, process.version);
});

test('read-only inspection rejects changed selection, receipt identity and current policy before provider effects', async t => {
  for (const kind of ['key', 'version', 'commit', 'schema', 'node', 'receipt', 'policy', 'missing']) await t.test(kind, async sub => {
    const f = await selectedFixture(sub);
    const selected = await json(f.selection);
    if (kind === 'key') selected.key = '0'.repeat(64);
    if (['version', 'commit', 'schema', 'node'].includes(kind)) selected.identity[kind] = 'changed';
    if (kind === 'receipt') { const state = await json(f.receipt); state.identity.node = process.version; await writeJson(f.receipt, state); }
    if (kind === 'policy') f.options.policy = { ...policy, branch: 'different' };
    if (kind === 'missing') await fs.unlink(f.receipt);
    await writeJson(f.selection, selected);
    const before = await treeSnapshot(f.root);
    await assert.rejects(verifyReleaseQualification(f.root, '0.3.5', f.options), /before runtime activation|identity.*differs|receipt is missing/);
    assert.equal(f.observations(), 0);
    assert.deepEqual(await treeSnapshot(f.root), before);
  });
});

test('producer metadata and content hashes remain authoritative across publisher Node versions', async t => {
  for (const kind of ['proof-node', 'manifest-node', 'proof-commit', 'missing-clean-stamp', 'runtime-digest', 'runtime-bytes', 'sdk-inventory', 'sdk-archive']) await t.test(kind, async sub => {
    const f = await selectedFixture(sub), proofFile = path.join(f.build, 'QUALIFICATION.json');
    const proof = await json(proofFile), manifestFile = path.join(f.build, 'runtime/RUNTIME.json'), manifest = await json(manifestFile);
    if (kind === 'proof-node') proof.node = process.version;
    if (kind === 'proof-commit') proof.revision = previous;
    if (kind === 'manifest-node') manifest.nodeVersion = process.version;
    if (kind === 'missing-clean-stamp') await writeJson(path.join(f.build, 'runtime/packages/0/dist/BUILD.json'), { commit });
    if (kind === 'runtime-digest') manifest.sha256 = '0'.repeat(64);
    if (kind === 'runtime-bytes') await fs.appendFile(path.join(f.build, 'runtime/node'), 'changed');
    if (kind === 'sdk-inventory') await fs.appendFile(path.join(f.build, 'sdk/framework-manifest.json'), ' ');
    if (kind === 'sdk-archive') await fs.appendFile(path.join(f.build, 'sdk/fixture.tgz'), 'changed');
    await writeJson(proofFile, proof); await writeJson(manifestFile, manifest);
    const before = await treeSnapshot(f.root);
    await assert.rejects(verifyReleaseQualification(f.root, '0.3.5', f.options), /build evidence differs|Runtime differs|runtime source differs|changed after sealing|SDK inventory changed|SDK archive changed/);
    assert.deepEqual(await treeSnapshot(f.root), before);
  });
});

test('observe-only refuses missing build proof and a provider persistence callback without writing', async t => {
  for (const kind of ['missing-build', 'persist']) await t.test(kind, async sub => {
    const f = await selectedFixture(sub);
    if (kind === 'missing-build') await fs.unlink(path.join(f.build, 'QUALIFICATION.json'));
    else f.options.provider.native = async (_ctx, _saved, save) => { await save({ intent: 'must-not-write' }); };
    const before = await treeSnapshot(f.root);
    await assert.rejects(verifyReleaseQualification(f.root, '0.3.5', f.options), /builds have not completed|cannot persist evidence/);
    assert.deepEqual(await treeSnapshot(f.root), before);
  });
});

test('tampered runtime verifier is rejected before any of its code can execute', async t => {
  const f = await selectedFixture(t, process.version);
  const marker = path.join(f.root, 'untrusted-verifier-executed');
  // Do not import this payload in the fixture: a cached earlier module would
  // mask the import-before-verification defect this test must detect.
  await fs.writeFile(path.join(f.build, 'runtime/packages/0/dist/shared/runtime-artifact.js'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'executed'); export async function verifyRuntimeArtifact() {}`);
  const before = await treeSnapshot(f.root);
  await assert.rejects(verifyReleaseQualification(f.root, '0.3.5', f.options), /changed after sealing/);
  await assert.rejects(fs.access(marker), { code: 'ENOENT' });
  assert.deepEqual(await treeSnapshot(f.root), before);
});

test('native artifact packaging also rejects a tampered runtime verifier before executing payload code', async t => {
  const f = await selectedFixture(t, process.version);
  const marker = path.join(f.root, 'native-verifier-executed');
  await fs.writeFile(path.join(f.build, 'runtime/packages/0/dist/shared/runtime-artifact.js'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'executed'); export async function verifyRuntimeArtifact() {}`);
  const destination = path.join(f.root, 'native-output'), before = await treeSnapshot(f.root);
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../../.xec/native-artifact.mjs', import.meta.url)),
    path.join(f.build, 'runtime'), destination], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /changed after sealing/);
  await assert.rejects(fs.access(marker), { code: 'ENOENT' });
  await assert.rejects(fs.access(destination), { code: 'ENOENT' });
  assert.deepEqual(await treeSnapshot(f.root), before);
});

test('a newly rehashed prepared archive with different code cannot pass reproduced SDK comparison', async t => {
  const f = await selectedFixture(t);
  const pack = path.join(f.build, 'pack-source');
  await fs.writeFile(path.join(pack, 'package/dist/index.js'), 'export const value = 2;');
  packFixture(pack, path.join(f.build, 'prepared.tgz'));
  await preparedFixture(f.root, f.build);
  const before = await treeSnapshot(f.root);
  await assert.rejects(verifyReleaseQualification(f.root, '0.3.5', f.options), /differs|differ/);
  assert.deepEqual(await treeSnapshot(f.root), before);
});
