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
  const samples = [];
  const run = async (_root, tool, args) => {
    if (tool === 'omnitron') {
      if (args.join(' ') === '--json fleet rollout status ' + id) return JSON.stringify({ ok: true, data: stage });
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
  return { invoke, status, stage, handoff, baseline, samples, receipts: path.join(root, '.release-artifacts/host-update') };
}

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
