import assert from 'node:assert/strict';
import { localCleanup, scheduleAcceptedCleanup, scheduleLocalCleanup, workspaceOperationMs } from '../../.xec/local-runtime-cleanup.js';
import { acceptedCleanupStatus, collectAccepted, queueAcceptedCleanup } from '../../.xec/local-runtime-collector.js';
import { existsSync } from 'node:fs';
import { installedCopies, resolveLocalRuntime, verifyLocalRuntime, withLocalReader, withLocalRuntime } from '../../.xec/local-runtime.js';
import { ExecutionEngine, within } from '@xec-sh/core';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { releaseCommand, ReleaseCommandError } from '@xec-sh/ops/release';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { command as registerUpdate, receiverQualification } from '../../.xec/commands/update.js';
import { hostAuto } from '../../.xec/host-update/auto.js';
import { locateQualifiedLocalRuntime } from '../../.xec/qualification.mjs';
import { runtimeArtifactDigest, sealRuntimeArtifact, verifyRuntimeArtifact } from '../../apps/omnitron/src/shared/runtime-artifact.ts';

const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');

test('receiver qualification binds the published commit, installed roles and exact rollback runtime', () => {
  const baseline = { schema: 1, previous: 'c'.repeat(40), commit: 'a'.repeat(40), node: 'v22.23.4',
    runId: 342, runtime: 'b'.repeat(64), platform: 'linux', arch: 'x64' };
  const role = { pid: 44, commit: baseline.commit, dirty: false };
  const receiver = { nodeId: 'target', roles: { backend: role, guardian: role, owner: role }, build: role,
    execution: { phase: 'active', ownerRuntime: { node: baseline.node, arch: 'x64', platform: 'linux' } } };
  const release = { commit: 'e'.repeat(40) };
  const plan = receiverQualification(receiver, baseline, release);
  assert.equal(plan.previous, baseline.commit);
  assert.equal(plan.commit, release.commit);
  assert.equal(plan.node, '22.23.4');
  assert.equal(plan.previousQualification, '342:' + baseline.previous + ':' + baseline.runtime);
  for (const change of [{ runId: '1' }, { node: 'v24.10.0' }, { runtime: 'short' }, { arch: 'arm64' }])
    assert.throws(() => receiverQualification(receiver, { ...baseline, ...change }, release));
  for (const name of Object.keys(receiver.roles))
    assert.throws(() => receiverQualification({ ...receiver, roles: { ...receiver.roles, [name]: { ...role, dirty: true } } }, baseline, release));
  assert.throws(() => receiverQualification(receiver, baseline, baseline));
});

async function runUpdate(args, options = {}) {
  const program = new Command().exitOverride().configureOutput({ writeOut() {}, writeErr() {} });
  const outputs = [];
  registerUpdate(program, { ...options, progress(value) { outputs.push(value); options.progress?.(value); } });
  await program.parseAsync(['update', ...args], { from: 'user' });
  return outputs.length ? JSON.parse(outputs.at(-1)) : undefined;
}


async function hostFixture(t, direct = false, releases = []) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-auto-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { inventory } = await import('../../.xec/host-update/inventory.js');
  const policy = { schema: 1, nodeId: randomUUID(), inboxId: randomUUID(), revision: 91,
    manifest: 'a'.repeat(64), recipientReview: 'b'.repeat(64), hostReview: 'c'.repeat(64), targetCommit: 'd'.repeat(40) };
  const file = path.join(root, 'plan.json');
  await fs.writeFile(file, JSON.stringify(policy), { mode: 0o600 });
  const registration = { nodeId: policy.nodeId, endpointSha256: 'e'.repeat(64), sshFingerprint: 'SHA256:' + 'z'.repeat(43) };
  const initial = 'a'.repeat(40), serving = direct ? initial : policy.targetCommit;
  const status = (owner, backend, version, epoch) => {
    const role = (pid, commit) => ({ pid: pid + 100 * epoch, commit, version, dirty: false });
    const roles = { backend: role(1, backend), owner: role(2, owner), guardian: role(3, owner) };
    return { nodeId: policy.nodeId, target: 'sample', version, pid: roles.backend.pid, roles,
      build: roles.backend, errors: [], appsTotal: 1, appsOnline: 1,
      execution: { owner: { id: randomUUID(), pid: roles.owner.pid }, epoch, mode: 'resident', phase: 'active',
        handoffSupported: true, connection: { status: 'connected' }, observedAgeMs: 100, recovery: { status: 'ready' },
        supervision: { type: 'independent', guardianPid: roles.guardian.pid, ownerUnit: 'omnitron-owner.service',
          backendUnit: 'omnitron-daemon.service' },
        blockers: { backupOperations: 0, pipelineRuns: 0, fileTransfers: 0, releaseBuilds: 0, terminalSessions: 0 } },
      apps: [{ name: 'demo/main/app', critical: true, instances: 1, mode: 'classic', status: 'online', pid: epoch * 100 + 4,
        generation: randomUUID(), restarts: 0, release: { state: 'unreported' } }] };
  };
  const before = status(initial, serving, direct ? '1.0.0' : '1.0.2', 1);
  before.roles.owner.version = before.roles.guardian.version = '1.0.0';
  const after = status(policy.targetCommit, policy.targetCommit, '1.0.2', 2);
  const restored = status(initial, initial, '1.0.0', 3);
  for (const host of [before, after, restored]) {
    for (const { name, manifestSha256, artifactSha256, from, to } of releases) {
      const generation = randomUUID();
      host.apps.push({ ...host.apps[0], name, generation, pid: host.apps[0].pid + host.apps.length,
        release: { state: 'confirmed', basis: 'verified-launch', releaseId: 'bundle', launchId: generation,
          manifestSha256, artifactSha256, treeSha256: host === after ? to : from,
          consumer: { app: name.split('/').at(-1), releaseId: 'selected', manifestSha256: '7'.repeat(64) } } });
    }
    host.appsOnline = host.appsTotal = host.apps.length;
  }
  const source = inventory(before, policy.nodeId, initial, direct ? undefined : { commit: serving, version: before.version });
  const journal = { ...policy, ...registration, source, ownerCommit: initial, backendCommit: serving,
    phase: 'delivered', version: after.version };
  const review = '0'.repeat(64);
  const receipt = { hostReview: policy.hostReview, review, residentReview: '4'.repeat(64),
    nativeReview: '5'.repeat(64), stacks: source.stacks, applications: source.apps.length, containers: 2 };
  const mutations = [], state = { journal, before, after, restored, registration, mutations, file, policy, review, liveReads: 0 };
  const run = async (cwd, program, argv, options) => {
    assert.equal(cwd, root);
    assert.equal(program, 'omnitron');
    const ok = data => JSON.stringify({ ok: true, data });
    if (argv[1] === 'remote') {
      assert.deepEqual(argv, ['--json', 'remote', 'status', before.target, ...(direct ? ['--health'] : [])]);
      state.liveReads++;
      if (state.drop?.(state.liveReads)) throw Object.assign(Error('connection'), { code: 'ECONNRESET' });
      const status = journal.phase === 'accepted' ? after : journal.phase === 'rolled-back' ? restored : before;
      if (!direct) return ok(status);
      // The two dates are on the remote node. Its clock need not match the controller.
      const timestamp = 1_800_000_000_000 + state.liveReads * 2000;
      const apps = Object.fromEntries(status.apps.map(({ name, generation }) =>
        [name, { generation, status: 'healthy', checks: [{ name: 'heartbeat', status: 'pass' }] }]));
      const health = { timestamp, overall: 'healthy', apps,
        daemon: { status: 'healthy', indicators: [{ name: 'memory', status: 'pass' }] } };
      const live = structuredClone(status);
      live.execution.connection.observedAt = new Date(timestamp - live.execution.observedAgeMs).toISOString();
      live.health = health;
      state.probe?.(live, apps[status.apps[0].name]);
      return ok(live);
    }
    if (argv[3] === 'delivery-recipient') return ok(registration);
    const operation = argv[4];
    assert.deepEqual(argv, ['--json', 'fleet', 'rollout', 'system-transition', operation, policy.inboxId,
      '--manifest', policy.manifest, '--recipient-review', policy.recipientReview, '--revision', '91',
      ...(['apply', 'observe'].includes(operation) ? ['--review', review] : [])]);
    if (operation === 'observe' || operation === 'observe-prepare') {
      assert.equal(direct, true);
      assert.equal(operation, journal.pending === 'prepare' ? 'observe-prepare' : 'observe');
      state.observed = (state.observed ?? 0) + 1;
      return ok(state.onObserve?.(journal, receipt) ?? journal);
    }
    if (operation === 'status') {
      if (state.readFailure?.()) return JSON.stringify({ ok: false, code: state.readCode, error: 'controller unavailable' });
      if (journal.phase === 'unconfirmed') state.readBudgets?.push(options.timeoutMs);
      return ok(journal);
    }
    mutations.push(operation);
    assert.ok(['prepare', 'apply'].includes(operation));
    if (state.pending) {
      journal.phase = 'unconfirmed';
      journal.pending = operation;
    } else {
      journal.phase = operation === 'prepare' ? 'prepared' : state.terminal ?? 'accepted';
      journal.receipt = { ...receipt, phase: journal.phase };
    }
    if (state.dispatchFailure) throw state.dispatchFailure(operation);
    if (state.lost) throw Object.assign(Error('lost'), { code: 'ECONNRESET' });
    if (state.timeout) return JSON.stringify({ ok: false, error: 'lost RPC', code: 408 });
    if (direct && journal.phase === 'rolled-back')
      throw new ReleaseCommandError('omnitron', 1, ok(state.reply ?? journal.receipt), '');
    return ok(journal.receipt);
  };
  state.invoke = (...args) => runUpdate(['host-auto', file, ...args], { root, run,
    wait: async () => { state.onWait?.(); } });
  state.apply = () => state.invoke('--review', review);
  // Only deploy passes the reviewed trees. The standalone host-auto CLI gets no such option.
  state.withTrees = (releaseTrees, review) => hostAuto(file, { releaseTrees, review },
    async (args, timeoutMs) => JSON.parse(await run(root, 'omnitron', ['--json', ...args], { timeoutMs })).data,
    () => {}, undefined, async () => { state.onWait?.(); });
  return state;
}

test('host-auto observes a pinned journal, dispatches once, and verifies two stable replacement samples', async t => {
  const ctx = await hostFixture(t);
  assert.equal((await ctx.invoke('--dry-run')).phase, 'delivered');
  await assert.rejects(ctx.apply(), /prepared/);
  assert.deepEqual(ctx.mutations, []);
  assert.equal((await ctx.invoke()).phase, 'prepared');
  assert.equal((await ctx.invoke()).phase, 'prepared');
  await assert.rejects(ctx.invoke('--review', 'd'.repeat(64)), /prepared/);
  const response = await ctx.apply();
  assert.equal(response.stableObservations, 2);
  assert.equal(response.current.generations[0].generation, ctx.after.apps[0].generation);
  assert.deepEqual(await ctx.apply(), response);
  assert.equal(ctx.liveReads, 6);
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

test('host-auto recovers a lost command response from the same durable result with no duplicate mutation', async t => {
  const ctx = await hostFixture(t);
  ctx.lost = true;
  await ctx.invoke();
  assert.equal((await ctx.apply()).phase, 'accepted');
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

test('host-auto recognizes Xec process transport statuses before reads and after either durable dispatch', async t => {
  const ctx = await hostFixture(t, true);
  let interrupted = 0;
  ctx.readFailure = () => {
    if (!interrupted++) throw new ReleaseCommandError('omnitron', 'ETIMEDOUT', '', '');
  };
  ctx.dispatchFailure = op => new ReleaseCommandError('omnitron', op === 'prepare' ? 'EPIPE' : 'ECONNRESET', '', 'transport');
  assert.equal((await ctx.invoke()).phase, 'prepared');
  assert.equal((await ctx.apply()).stableObservations, 2);
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
  assert.equal(ctx.observed, undefined);
});

for (const [kind, reply] of [
  ['successful receipt', { ok: true, data: { phase: 'accepted' }, code: 'EPIPE' }],
  ['refusal with a receipt', { ok: false, data: { phase: 'accepted' }, code: 'EPIPE' }],
  ['authorization refusal', { ok: false, code: 'DENIED' }],
  ['truncated receipt', '{"ok":true'],
]) test('host-auto rejects contradictory evidence behind a transport status: ' + kind, async t => {
  const ctx = await hostFixture(t, true);
  ctx.pending = true;
  ctx.dispatchFailure = () => new ReleaseCommandError('omnitron', 'EPIPE',
    typeof reply === 'string' ? reply : JSON.stringify(reply), '');
  ctx.onObserve = (journal, receipt) => {
    journal.phase = 'prepared';
    journal.receipt = { ...receipt, phase: 'prepared' };
    delete journal.pending;
  };
  await assert.rejects(ctx.invoke(), /command failed/);
  assert.deepEqual(ctx.mutations, ['prepare']);
});

test('host-auto permits an explicit resume of the same delivered inbox after refusal before dispatch', async t => {
  const ctx = await hostFixture(t, true);
  ctx.pending = true;
  ctx.dispatchFailure = () => {
    ctx.journal.phase = 'delivered';
    delete ctx.journal.pending;
    return new ReleaseCommandError('omnitron', 1,
      JSON.stringify({ ok: false, error: 'System transition refused before dispatch' }), '');
  };
  await assert.rejects(ctx.invoke(), /refused before dispatch[\s\S]*ended in delivered/);
  assert.equal((await ctx.invoke('--dry-run')).phase, 'delivered');
  assert.deepEqual(ctx.mutations, ['prepare']);
  ctx.pending = false;
  ctx.dispatchFailure = undefined;
  assert.equal((await ctx.invoke()).phase, 'prepared');
  assert.deepEqual(ctx.mutations, ['prepare', 'prepare']);
  assert.equal(ctx.observed, undefined);
});

test('host-auto reports the original prepare failure alongside a refused observation without reissuing', async t => {
  const ctx = await hostFixture(t, true);
  ctx.pending = true;
  const refused = error => new ReleaseCommandError('omnitron', 1, JSON.stringify({ ok: false, error }), 'private stderr');
  ctx.dispatchFailure = () => refused('Operator requires a supported systemd-run');
  ctx.onObserve = () => { throw refused('No independent acknowledgement'); };
  await assert.rejects(ctx.invoke(), error => {
    assert.match(error.message, /systemd-run[\s\S]*No independent acknowledgement/);
    assert.ok(error.message.includes(ctx.policy.inboxId));
    assert.doesNotMatch(error.message, /private stderr/);
    assert.match(error.cause.message, /systemd-run/);
    return true;
  });
  assert.equal((await ctx.invoke('--dry-run')).pending, 'prepare');
  await assert.rejects(ctx.invoke(), /No independent acknowledgement/);
  assert.deepEqual(ctx.mutations, ['prepare']);
});

test('host-auto reports a lost prepare transport without exposing raw process output', async t => {
  const ctx = await hostFixture(t, true);
  ctx.pending = true;
  ctx.dispatchFailure = () => new ReleaseCommandError('omnitron', 'EPIPE', '', 'private stderr');
  ctx.onObserve = () => { throw Error('No acknowledgement'); };
  await assert.rejects(ctx.invoke(), error => {
    assert.match(error.message, /EPIPE[\s\S]*No acknowledgement/);
    assert.doesNotMatch(error.message, /private stderr/);
    return true;
  });
  assert.deepEqual(ctx.mutations, ['prepare']);
});

test('host-auto accepts an exact remote acknowledgement after an unconfirmed Fleet command', async t => {
  const ctx = await hostFixture(t, true);
  ctx.pending = true;
  ctx.dispatchFailure = () => new ReleaseCommandError('omnitron', 1, '',
    JSON.stringify({ ok: false, error: 'Transition unconfirmed' }));
  ctx.onObserve = (journal, receipt) => {
    journal.phase = 'prepared';
    journal.receipt = { ...receipt, phase: 'prepared' };
    delete journal.pending;
  };
  assert.equal((await ctx.invoke()).phase, 'prepared');
  assert.deepEqual(ctx.mutations, ['prepare']);
});

for (const phase of ['aborted', 'rolled-back']) test('host-auto confirms the actual Fleet refusal envelope for ' + phase, async t => {
  const ctx = await hostFixture(t, true);
  await ctx.invoke();
  ctx.terminal = phase;
  // emitJson(result, summary) writes a refusal with data to stdout and exits 1.
  ctx.dispatchFailure = () => new ReleaseCommandError('omnitron', 1,
    JSON.stringify({ ok: false, data: ctx.journal.receipt, error: 'System transition apply returned ' + phase }), '');
  await assert.rejects(ctx.apply(), { code: phase === 'aborted' ? 'HOST_ABORT_VERIFIED' : 'HOST_ROLLBACK_VERIFIED' });
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

test('host-auto confirms a direct A/A/A to C/C/C transition across interrupted replies and stable replay', async t => {
  const ctx = await hostFixture(t, true);
  assert.equal(ctx.journal.source.versions, undefined);
  assert.equal(ctx.journal.backendCommit, ctx.journal.ownerCommit);
  assert.notEqual(ctx.journal.version, ctx.journal.source.version);
  ctx.lost = true;
  const prepared = await ctx.invoke();
  assert.equal(prepared.phase, 'prepared');
  const result = await ctx.apply();
  assert.equal(result.phase, 'accepted');
  assert.equal(result.stableObservations, 2);
  assert.equal(result.current.ownerId, ctx.after.execution.owner.id);
  assert.equal(result.current.generations[0].generation, ctx.after.apps[0].generation);
  assert.deepEqual(await ctx.invoke(), result);
  assert.deepEqual(await ctx.apply(), result);
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

const releaseTrees = [
  { name: 'demo/main/api', manifestSha256: '1'.repeat(64), artifactSha256: '2'.repeat(64),
    from: '3'.repeat(64), to: '4'.repeat(64) },
  { name: 'demo/main/worker', manifestSha256: '1'.repeat(64), artifactSha256: '5'.repeat(64),
    from: '6'.repeat(64), to: '6'.repeat(64) },
];

test('host-auto requires a direct transition and an exact review of every confirmed source tree', async t => {
  const mixed = await hostFixture(t, false, releaseTrees);
  await assert.rejects(mixed.withTrees(releaseTrees), /direct transition/);
  assert.deepEqual(mixed.mutations, []);
  const ctx = await hostFixture(t, true, releaseTrees);
  const [api, worker] = releaseTrees;
  for (const invalid of [[], [worker, api], [api, api], [{ ...api, to: api.from }, worker]])
    await assert.rejects(ctx.withTrees(invalid), { name: 'ZodError' });
  await assert.rejects(ctx.withTrees([api]), /Incomplete release tree/);
  for (const change of [{ name: 'demo/main/app' }, { manifestSha256: api.to }, { artifactSha256: worker.artifactSha256 },
    { from: worker.from }])
    await assert.rejects(ctx.withTrees([{ ...api, ...change }, worker]), /differs from the source/);
  ctx.before.apps[2].release.basis = 'unverified';
  await assert.rejects(ctx.withTrees(releaseTrees), /verified launch/);
  assert.deepEqual(ctx.mutations, []);
});

test('host-auto accepts only the reviewed physical relocation and rechecks verified launches on replay', async t => {
  const ctx = await hostFixture(t, true, releaseTrees);
  assert.equal((await ctx.withTrees(releaseTrees)).phase, 'prepared');
  ctx.before.apps[1].release.treeSha256 = releaseTrees[0].to;
  await assert.rejects(ctx.withTrees(releaseTrees, ctx.review), /inventory changed/);
  assert.deepEqual(ctx.mutations, ['prepare']);
  ctx.before.apps[1].release.treeSha256 = releaseTrees[0].from;
  ctx.lost = true;
  const result = await ctx.withTrees(releaseTrees, ctx.review);
  assert.equal(result.phase, 'accepted');
  assert.equal(result.stableObservations, 2);
  assert.deepEqual(await ctx.withTrees(releaseTrees), result);
  await assert.rejects(ctx.invoke(), /release for demo\/main\/api/);
  const [, api, worker] = ctx.after.apps;
  const original = api.release;
  for (const change of [{ treeSha256: releaseTrees[0].from }, { releaseId: 'other' },
    { manifestSha256: 'b'.repeat(64) }, { artifactSha256: 'c'.repeat(64) },
    { consumer: { ...original.consumer, releaseId: 'other' } }, { launchId: randomUUID() }, { basis: undefined }]) {
    api.release = { ...original, ...change };
    await assert.rejects(ctx.withTrees(releaseTrees), /release for|serving generation|verified launch/);
  }
  api.release = original;
  ctx.onWait = () => { worker.release.treeSha256 = releaseTrees[0].to; };
  await assert.rejects(ctx.withTrees(releaseTrees), /release for demo\/main\/worker/);
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

test('host-auto requires original verified release trees on return, including after a lost reply', async t => {
  const ctx = await hostFixture(t, true, releaseTrees);
  await ctx.withTrees(releaseTrees);
  ctx.terminal = 'rolled-back';
  ctx.lost = true;
  await assert.rejects(ctx.withTrees(releaseTrees, ctx.review), { code: 'HOST_ROLLBACK_VERIFIED' });
  ctx.restored.apps[1].release.treeSha256 = releaseTrees[0].to;
  await assert.rejects(ctx.withTrees(releaseTrees), /release for demo\/main\/api/);
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

for (const response of ['failed command', 'lost reply']) test('host-auto certifies direct rollback after a ' + response, async t => {
  const ctx = await hostFixture(t, true);
  await ctx.invoke();
  ctx.terminal = 'rolled-back';
  ctx.lost = response === 'lost reply';
  for (const follow of [ctx.apply, ctx.invoke, ctx.apply]) {
    const reads = ctx.liveReads;
    await assert.rejects(follow(), { code: 'HOST_ROLLBACK_VERIFIED', message: new RegExp(ctx.journal.ownerCommit) });
    assert.equal(ctx.liveReads - reads, reads === 1 ? 3 : 2);
  }
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
  assert.equal((await ctx.invoke('--dry-run')).phase, 'rolled-back');
});

test('host-auto does not promote a contradictory direct CLI receipt or stale baseline to verified rollback', async t => {
  const ctx = await hostFixture(t, true);
  await ctx.invoke();
  ctx.terminal = 'rolled-back';
  ctx.reply = { ...ctx.journal.receipt, phase: 'accepted' };
  await assert.rejects(ctx.apply(), /command failed/);
  const generation = ctx.restored.apps[0].generation;
  ctx.restored.apps[0].generation = ctx.before.apps[0].generation;
  await assert.rejects(ctx.invoke(), /generation/);
  ctx.restored.apps[0].generation = generation;
  ctx.restored.roles.guardian.commit = ctx.policy.targetCommit;
  await assert.rejects(ctx.invoke(), /guardian/);
  ctx.restored.roles.guardian.commit = ctx.journal.ownerCommit;
  ctx.onWait = () => { ctx.registration.sshFingerprint = 'SHA256:' + 'b'.repeat(43); };
  await assert.rejects(ctx.invoke(), /registration/);
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

test('host-auto refuses direct preparation and apply without exact healthy generations', async t => {
  const ctx = await hostFixture(t, true);
  const unconfirmed = { code: 'HOST_HEALTH_UNCONFIRMED' };
  for (const corrupt of [
    live => delete live.health,
    live => delete live.health.timestamp,
    live => delete live.execution.connection.observedAt,
    live => live.health.timestamp -= 5001,
    live => live.health.timestamp += 5001,
    live => live.health.overall = 'degraded',
    live => live.health.daemon.status = 'unhealthy',
    live => live.health.daemon.indicators[0].status = 'warn',
    live => live.health.apps = {},
    (live, app) => live.health.apps.extra = app,
    (live, app) => live.health.apps = { renamed: app },
    (_, app) => delete app.generation,
    (_, app) => app.generation = randomUUID(),
    (_, app) => app.checks = [],
    (_, app) => app.checks[0].status = 'fail',
  ]) {
    ctx.probe = corrupt;
    await assert.rejects(ctx.invoke(), unconfirmed);
  }
  assert.deepEqual(ctx.mutations, []);
  ctx.probe = undefined;
  await ctx.invoke();
  ctx.probe = (_, app) => app.status = 'degraded';
  await assert.rejects(ctx.apply(), unconfirmed);
  assert.deepEqual(ctx.mutations, ['prepare']);
});

for (const phase of ['accepted', 'rolled-back', 'aborted']) test('host-auto requires fresh health after direct ' + phase, async t => {
  const ctx = await hostFixture(t, true);
  await ctx.invoke();
  ctx.terminal = phase;
  let readings = 0;
  ctx.probe = (_, app) => {
    if (ctx.journal.phase === phase && ++readings === 2) app.status = 'unhealthy';
  };
  await assert.rejects(ctx.apply(), { code: 'HOST_HEALTH_UNCONFIRMED' });
  assert.equal(readings, 2);
  let first;
  ctx.probe = live => {
    first ??= live.health.timestamp;
    live.health.timestamp = first;
  };
  await assert.rejects(ctx.invoke(), /repeated daemon/);
  ctx.probe = undefined;
  if (phase === 'accepted') assert.equal((await ctx.invoke()).stableObservations, 2);
  else await assert.rejects(ctx.invoke(), { code: phase === 'aborted' ? 'HOST_ABORT_VERIFIED' : 'HOST_ROLLBACK_VERIFIED' });
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

test('host-auto refuses direct plan and pin drift, including a conflicting build beside valid baseline roles', async t => {
  const ctx = await hostFixture(t, true);
  const fingerprint = ctx.registration.sshFingerprint;
  ctx.registration.sshFingerprint = ctx.journal.sshFingerprint = 'invalid';
  await assert.rejects(ctx.invoke(), /journal/);
  ctx.registration.sshFingerprint = ctx.journal.sshFingerprint = fingerprint;
  ctx.journal.source.versions = { owner: ctx.before.version, guardian: ctx.before.version, backend: ctx.before.version };
  await assert.rejects(ctx.invoke(), /journal/);
  delete ctx.journal.source.versions;
  ctx.before.build = { ...ctx.before.roles.backend, dirty: true };
  await assert.rejects(ctx.invoke(), /backend build/);
  ctx.before.build = ctx.before.roles.backend;
  await ctx.invoke();
  ctx.registration.endpointSha256 = '6'.repeat(64);
  await assert.rejects(ctx.apply(), /registration/);
  assert.deepEqual(ctx.mutations, ['prepare']);
});

test('host-auto follows a lost preparation on the original node before dispatching exactly one apply', async t => {
  const ctx = await hostFixture(t, true);
  ctx.pending = ctx.lost = true;
  ctx.onObserve = (journal, receipt) => {
    if (ctx.observed === 1) return;
    journal.receipt = { ...receipt, phase: 'prepared' };
    journal.phase = 'prepared';
    delete journal.pending;
  };
  assert.equal((await ctx.invoke()).receipt.review, ctx.review);
  assert.equal(ctx.observed, 2);
  ctx.pending = ctx.lost = false;
  assert.equal((await ctx.apply()).stableObservations, 2);
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

test('host-auto will not advance on another operation or a preparation absent from its controller', async t => {
  const ctx = await hostFixture(t, true);
  ctx.pending = ctx.lost = true;
  const status = phase => (journal, receipt) => ({ ...journal, pending: undefined, phase, receipt: { ...receipt, phase } });
  ctx.onObserve = status('accepted');
  await assert.rejects(ctx.invoke(), /Different remote operation/);
  ctx.onObserve = status('prepared');
  await assert.rejects(ctx.invoke(), /absent from the controller/);
  assert.deepEqual(ctx.mutations, ['prepare']);
});

test('host-auto follows a consumed direct selection without dispatching apply or recovery again', async t => {
  const ctx = await hostFixture(t, true);
  await ctx.invoke();
  ctx.pending = ctx.lost = true;
  await assert.rejects(ctx.apply(), /Unconfirmed apply/);
  await assert.rejects(ctx.invoke(), /Unconfirmed apply/);
  await assert.rejects(ctx.apply(), /Unconfirmed apply/);
  ctx.journal.receipt.phase = 'accepted';
  await assert.rejects(ctx.apply(), /Unconfirmed transition result/);
  ctx.journal.receipt.phase = 'prepared';
  ctx.onWait = () => {
    ctx.journal.phase = ctx.journal.receipt.phase = 'accepted';
    delete ctx.journal.pending;
  };
  assert.equal((await ctx.apply()).stableObservations, 2);
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

for (const outcome of ['accepted', 'rolled-back', 'aborted']) test('observes a detached direct ' + outcome + ' after losing SSH', async t => {
  const ctx = await hostFixture(t, true);
  await ctx.invoke();
  ctx.pending = ctx.lost = true;
  ctx.onObserve = journal => {
    if (ctx.observed < 2) return;
    journal.phase = journal.receipt.phase = outcome;
    delete journal.pending;
  };
  if (outcome === 'accepted') assert.equal((await ctx.apply()).stableObservations, 2);
  else await assert.rejects(ctx.apply(), { code: outcome === 'aborted' ? 'HOST_ABORT_VERIFIED' : 'HOST_ROLLBACK_VERIFIED' });
  assert.equal(ctx.observed, 2);
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});
test('cannot use a different remote result or a result missing from the controller', async t => {
  const ctx = await hostFixture(t, true);
  await ctx.invoke();
  ctx.pending = ctx.lost = true;
  ctx.onObserve = journal => ({ ...journal, revision: journal.revision + 1 });
  await assert.rejects(ctx.apply(), /Controller journal/);
  ctx.onObserve = journal => ({ ...journal, receipt: { ...journal.receipt, review: '6'.repeat(64) } });
  await assert.rejects(ctx.apply(), /Different remote/);
  ctx.onObserve = ({ pending, ...journal }) => ({ ...journal, phase: 'accepted', receipt: { ...journal.receipt, phase: 'accepted' } });
  await assert.rejects(ctx.apply(), /absent from the controller/);
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

test('host-auto repeats only interrupted reads and requires two uninterrupted current samples', async t => {
  const ctx = await hostFixture(t);
  await ctx.invoke();
  let interrupted = false;
  ctx.lost = true;
  ctx.readCode = 408;
  ctx.readFailure = () => {
    if (ctx.journal.phase !== 'accepted' || interrupted) return false;
    interrupted = true;
    return true;
  };
  ctx.drop = n => n === 4;
  assert.equal((await ctx.apply()).stableObservations, 2);
  assert.equal(ctx.liveReads, 7);
  assert.equal(interrupted, true);
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

test('host-auto stops on persistent observation loss or a semantic refusal without issuing a command', async t => {
  const ctx = await hostFixture(t);
  let reads = 0;
  ctx.readFailure = () => ++reads;
  ctx.readCode = 'DENIED';
  await assert.rejects(ctx.invoke(), /controller unavailable/);
  assert.equal(reads, 1);
  ctx.readCode = 408;
  await assert.rejects(ctx.invoke(), /controller unavailable/);
  assert.equal(reads, 5);
  assert.deepEqual(ctx.mutations, []);
});

test('host-auto handles a structured CLI timeout without repeating the native command', async t => {
  const ctx = await hostFixture(t);
  ctx.timeout = true;
  await ctx.invoke();
  assert.equal((await ctx.apply()).phase, 'accepted');
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

test('a top-level Xec dry run never issues a platform or project update', async t => {
  const ctx = await hostFixture(t);
  for (const args of [['host-auto', ctx.file, '--review', ctx.review], ['stack-auto', ctx.file, '--until', 'prepare']]) {
    const cmd = new Command().option('--dry-run').exitOverride();
    registerUpdate(cmd, { run() { throw Error('unexpected dispatch'); } });
    await assert.rejects(cmd.parseAsync(['--dry-run', 'update', ...args], { from: 'user' }), /dry run cannot/);
  }
});

test('host-auto does not convert pending to permission to issue, even on a later invocation', async t => {
  const ctx = await hostFixture(t);
  await ctx.invoke();
  ctx.pending = ctx.lost = true;
  ctx.readBudgets = [];
  await assert.rejects(ctx.apply(), /Unconfirmed apply/);
  assert.ok(ctx.readBudgets.length > 1);
  assert.ok(ctx.readBudgets.every((ms, i, list) => ms > 0 && ms <= (i ? list[i - 1] : 20_000)));
  assert.equal((await ctx.invoke('--dry-run')).pending, 'apply');
  await assert.rejects(ctx.apply(), /Unconfirmed apply/);
  ctx.journal.pending = 'recover';
  await assert.rejects(ctx.apply(), /recovery/);
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

test('host-auto refuses a different controller, source generation, registration or policy before dispatch', async t => {
  const ctx = await hostFixture(t);
  await ctx.invoke();
  const saved = ctx.before.apps[0].generation;
  ctx.before.apps[0].generation = randomUUID();
  await assert.rejects(ctx.apply(), /changed/);
  ctx.before.apps[0].generation = saved;
  ctx.journal.hostReview = '5'.repeat(64);
  await assert.rejects(ctx.apply(), /journal/);
  ctx.journal.hostReview = ctx.policy.hostReview;
  ctx.registration.endpointSha256 = '4'.repeat(64);
  await assert.rejects(ctx.apply(), /registration/);
  await fs.chmod(ctx.file, 0o644);
  await assert.rejects(ctx.apply(), /owner-only/);
  assert.deepEqual(ctx.mutations, ['prepare']);
});

for (const terminal of ['aborted', 'rolled-back']) test('host-auto preserves ' + terminal + ' without a fresh dispatch', async t => {
  const ctx = await hostFixture(t);
  await ctx.invoke();
  ctx.terminal = terminal;
  await assert.rejects(ctx.apply(), new RegExp(terminal));
  await assert.rejects(ctx.apply(), new RegExp(terminal));
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

test('host-auto rejects stale acceptance, restart, owner drift and a return during the stability window', async t => {
  const ctx = await hostFixture(t);
  await ctx.invoke();
  const app = ctx.after.apps[0], generation = app.generation;
  app.generation = ctx.before.apps[0].generation;
  await assert.rejects(ctx.apply(), /generation/);
  app.generation = generation;
  app.restarts++;
  await assert.rejects(ctx.apply(), /restart/);
  app.restarts = 0;
  ctx.onWait = () => { ctx.after.execution.owner.id = randomUUID(); };
  await assert.rejects(ctx.apply(), /changed/);
  ctx.onWait = () => { ctx.journal.phase = ctx.journal.receipt.phase = 'rolled-back'; };
  await assert.rejects(ctx.apply(), /changed/);
  assert.deepEqual(ctx.mutations, ['prepare', 'apply']);
});

test('update help and validation are owned by the registered native command tree', async () => {
  const output = [];
  const program = new Command().exitOverride().configureOutput({ writeOut: text => output.push(text), writeErr() {} });
  registerUpdate(program, { run() { throw Error('Help must not execute'); } });
  await assert.rejects(program.parseAsync(['update', 'local-sync', '--help'], { from: 'user' }),
    error => error.code === 'commander.helpDisplayed' && error.exitCode === 0);
  assert.match(output.join(''), /Usage:.*update local-sync/);
  assert.match(output.join(''), /--review <sha256>/);
  assert.match(output.join(''), /--reserve-console/);
  assert.match(output.join(''), /--discard-console/);
  let calls = 0;
  await assert.rejects(runUpdate(['fetch', 'a'.repeat(40), '--previous', 'b'.repeat(40), '--node-version', '22.23.4', '--run', '1/other'],
    { run() { calls++; } }), /workflow|run ID/);
  for (const args of [
    ['plan', 'a'.repeat(40)], ['unknown'], ['status', 'one', 'two'],
    ['local-sync', 'unexpected'], ['local-apply', '--review', 'a'.repeat(64)],
    ['local-sync', '--status', '--cache-dir', '/never-build'], ['local-sync', '--review'],
  ]) await assert.rejects(runUpdate(args, { run() { calls++; throw Error('Parser must reject before effects'); } }),
    error => error.code?.startsWith('commander.'));
  assert.equal(calls, 0);
});

test('Console reservations cannot request another action, a different CLI or a dry run', async () => {
  const options = { run: () => assert.fail('Invalid Console options must fail before effects') };
  const parserFailure = error => error.code?.startsWith('commander.');
  for (const flag of ['--reserve-console', '--discard-console']) {
    for (const other of [['--status'], ['--review', 'b'.repeat(64)], ['--reconcile'], ['--rollback'],
      ['--apply'], ['--cli', 'another-cli'], ['--dry-run'], ['/another/candidate']]) {
      await assert.rejects(runUpdate(['local-sync', flag, ...other], options), parserFailure);
    }
    await assert.rejects(runUpdate(['local-auto', '--dry-run', flag], options), parserFailure);
  }
  await assert.rejects(runUpdate(['local-sync', '--discard-console', '--reserve-console'], options), parserFailure);
  const program = new Command().exitOverride().option('--dry-run');
  registerUpdate(program, options);
  await assert.rejects(program.parseAsync(['--dry-run', 'update', 'local-sync', '--reserve-console'], { from: 'user' }), /dry run cannot/);
});

function legacyRecovery() {
  const plan = { protocol: 1, target: { artifact: 'a'.repeat(64), commit: 'c'.repeat(40) } };
  const digest = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  return { digest, plan, phase: 'recovery-required' };
}

test('legacy recovery retains the selected public CLI after inspecting the exact journal without a build', async () => {
  const receipt = legacyRecovery(), { digest } = receipt;
  const calls = [], journals = [];
  const status = { prepared: null, receipt, runtime: receipt.plan.target };
  const options = { progress() {}, run: async (_root, command, args) => {
    if (command === process.execPath) {
      assert.equal(args[0], '--conditions=omnitron-source');
      journals.push(args.slice(-6));
    } else {
      assert.equal(command, '/operator/omnitron');
      calls.push(args);
    }
    return JSON.stringify({ ok: true, data: status });
  } };
  assert.deepEqual(await runUpdate(['local-sync', '--status', '--cli', '/operator/omnitron'], options), status);
  await runUpdate(['local-sync', '--review', digest, '--rollback', '--cli', '/operator/omnitron'], options);
  await runUpdate(['local-sync', '--review', digest, '--reconcile', '--cli', '/operator/omnitron'], options);
  assert.deepEqual(calls, [
    ['--json', 'runtime', 'update', 'status'], ['--json', 'runtime', 'update', 'recover', digest],
    ['--json', 'runtime', 'update', 'reconcile', digest],
  ]);
  assert.deepEqual(journals, Array(2).fill(['--json', 'runtime', 'update', 'status', digest, '--journal']));
  await assert.rejects(runUpdate(['local-sync', '--status', '--review', digest], options), /cannot be used with option/);
  await assert.rejects(runUpdate(['local-apply', '--review', digest], options), /unknown option/);
  await assert.rejects(runUpdate(['local-sync', '--reconcile', '--rollback', '--review', digest], options), /cannot be used with option/);
  await assert.rejects(runUpdate(['local-sync', '--reconcile'], options), /requires the exact/);
  assert.equal(calls.length, 3);
});

test('local recovery streams native progress before completion and preserves a structured refusal', async () => {
  const receipt = legacyRecovery();
  const progress = [];
  const chunks = ['{"event":"runtime.update.progress","message":"checking', ' ownership"}\n',
    '{"event":"runtime.update.progress","message":"restoring"}\n'];
  const reason = 'controller ownership changed';
  const terminal = JSON.stringify({ ok: false, code: 'RUNTIME_OBSERVATION_CONFLICT', error: reason });
  const run = async (_root, exe, args, options) => {
    if (args.includes('--journal')) return JSON.stringify({ ok: true, data: { receipt } });
    assert.equal(options.env.OMNITRON_UPDATE_PROGRESS, '1');
    const output = (stream, text) => options.onEvent({ type: 'command-output', executable: exe, at: 0, stream, text });
    // A successful JSON reply may contain a field that happens to look like a progress frame.
    await output('stdout', '{"event":"runtime.update.progress","message":"not progress"}\n');
    for (const chunk of chunks) await output('stderr', chunk);
    assert.deepEqual(progress, ['checking ownership', 'restoring']);
    throw new ReleaseCommandError(exe, 1, '', chunks.join('') + terminal + '\n');
  };
  await assert.rejects(runUpdate(['local-sync', '--review', receipt.digest, '--rollback', '--cli', '/operator/omnitron'],
    { run, onProgress: message => progress.push(message) }), error => error.message === reason);
  assert.deepEqual(progress, ['checking ownership', 'restoring']);
});

function reservedRecovery() {
  const target = { artifact: 'b'.repeat(64), commit: 'c'.repeat(40) };
  const instance = '/private/instance with spaces';
  const directory = path.join(instance, 'runtime/releases', target.artifact);
  const runtime = { ...target, directory, node: path.join(directory, 'node'), cli: path.join(directory, 'packages/0/dist/cli/omnitron.js') };
  const consoleReservation = { reservation: '5'.repeat(64), creation: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', containerId: '6'.repeat(64) };
  const plan = { protocol: 1, instance, target, consoleReservation };
  const digest = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  // Admission and target allocation need not have happened before the interruption.
  const receipt = { protocol: 1, digest, plan, phase: 'draining' };
  const state = { journal: { receipt }, status: structuredClone({ receipt, runtime }), calls: [], reads: [] };
  const run = async (_root, exe, args) => {
    if (exe === process.execPath) {
      assert.deepEqual(args.slice(0, 3), ['--conditions=omnitron-source', '--import=tsx/esm',
        path.join(process.cwd(), 'apps/omnitron/src/cli/omnitron.ts')]);
      assert.deepEqual(args.slice(3, 8), ['--json', 'runtime', 'update', 'status', digest]);
      const journal = args[8] === '--journal';
      state.reads.push(journal ? 'journal' : 'verified');
      if (!journal && state.refusal) throw state.refusal;
      return JSON.stringify({ ok: true, data: journal ? state.journal : state.status });
    }
    assert.equal(exe, runtime.node, 'only the installed candidate may run, without Git, a cache or the global CLI');
    assert.equal(args[0], runtime.cli);
    state.calls.push(args.slice(1));
    return JSON.stringify({ ok: true, data: { ...receipt, phase: args[4] === 'recover' ? 'aborted' : 'accepted', ...state.reply } });
  };
  const act = (flag, ...extra) => runUpdate(['local-sync', '--review', digest, flag, ...extra], { run });
  return { state, digest, act };
}

test('reserved Console recovery and reconciliation use only the reviewed candidate, independent of the checkout and CLI', async () => {
  for (const [flag, action, phase] of [['--rollback', 'recover', 'aborted'], ['--reconcile', 'reconcile', 'accepted']]) {
    for (const options of [[], ['--cli', '/old/omnitron']]) {
      const { state, digest, act } = reservedRecovery();
      if (flag === '--reconcile') state.journal.receipt.phase = state.status.receipt.phase = 'verifying';
      assert.equal((await act(flag, ...options)).phase, phase);
      assert.deepEqual(state.reads, ['journal', 'verified']);
      assert.deepEqual(state.calls, [['--json', 'runtime', 'update', action, digest]]);
    }
  }
});

test('reserved Console recovery fails closed on an absent receipt, changed reservation or unverified installation', async () => {
  for (const change of [
    s => { s.journal.prepared = s.journal.receipt; s.journal.receipt = null; },
    s => { s.journal.receipt.digest = '1'.repeat(64); },
    s => { delete s.journal.receipt.plan.consoleReservation; },
    s => { s.status.prepared = s.status.receipt; s.status.receipt = null; },
    s => { s.status.receipt.digest = '2'.repeat(64); },
    s => { delete s.status.receipt.plan.consoleReservation; },
    s => { s.status.receipt.plan.consoleReservation.containerId = 'a'.repeat(64); },
    s => { s.status.runtime = null; },
    s => { s.status.runtime.artifact = 'a'.repeat(64); },
    s => { s.status.runtime.commit = 'a'.repeat(40); },
    s => { s.status.runtime.directory = '/other/release'; },
    s => { s.status.runtime.node = '/other/node'; },
    s => { s.status.runtime.cli = '/other/cli'; },
    s => { s.refusal = Error('Cannot verify installation'); },
  ]) {
    const { state, act } = reservedRecovery();
    change(state);
    await assert.rejects(act('--rollback', '--cli', '/old/omnitron'), /matching local update receipt|verified installation|reviewed installation|Cannot verify/);
    assert.deepEqual(state.calls, []);
  }
});

test('reserved Console recovery requires confirmation of the reviewed plan without a second dispatch', async () => {
  for (const reply of [{ digest: 'b'.repeat(64) }, { plan: {} }, { phase: 'accepted' }]) {
    const { state, act } = reservedRecovery();
    state.reply = reply;
    await assert.rejects(act('--rollback'), /did not confirm/);
    assert.equal(state.calls.length, 1);
  }
});

async function stageFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xec-managed-update-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  t.mock.property(process, 'env', { ...process.env, OMNITRON_SOCKET: path.join(root, 'daemon.sock') });
  const commit = 'a'.repeat(40), id = '12345678-1234-1234-1234-123456789abc';
  const runtime = path.join(root, 'runtime with spaces');
  await fs.mkdir(path.join(runtime, 'packages/0/dist'), { recursive: true });
  await fs.writeFile(path.join(runtime, 'packages/0/dist/BUILD.json'), JSON.stringify({ commit, dirty: false }));
  return { root, commit, id, runtime };
}

test('two nodes can import together but only one Fleet stage holds the controller', { timeout: 5000 }, async t => {
  const { root, commit, runtime } = await stageFixture(t);
  const both = Promise.withResolvers(), stages = [];
  let imports = 0, active = false;
  const options = { root, published: async () => ({ commit }), run: async (_, tool, args) => {
    assert.equal(tool, 'omnitron');
    if (args[3] === 'import') {
      if (++imports === 2) both.resolve();
      await both.promise;
      return JSON.stringify({ ok: true, data: [] });
    }
    assert.equal(args[3], 'plan');
    stages.push(args.at(-1));
    if (active) throw Error('Another kernel rollout holds the controller');
    active = true;
    await new Promise(resolve => setImmediate(resolve));
    active = false;
    if (stages.length === 1) throw Error('Stage reply lost');
    return JSON.stringify({ ok: true, data: { id: args.at(-1), commit, state: 'planned' } });
  } };
  const ids = [randomUUID(), randomUUID()];
  const results = await Promise.allSettled(ids.map((id, i) => runUpdate(['plan', '1.0.0', '--runtime', runtime, '--node', 'node-' + i,
    '--request-id', id], options)));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /Stage reply lost/);
  assert.deepEqual(stages.sort(), ids.sort());
});

test('Xec stages a reviewed candidate through Omnitron without activating or using SSH', async t => {
  const { root, commit, id, runtime } = await stageFixture(t);
  const calls = [];
  const options = { root, progress() {}, published: async (_root, version) =>
    ({ version, commit: version === '1.0.0' ? commit : 'b'.repeat(40), sha256: 'e'.repeat(64) }),
    run: async (_root, executable, args) => {
    assert.equal(executable, 'omnitron');
    calls.push(args);
    assert.ok(!args.includes('--apply'));
    return JSON.stringify({ ok: true, data: args.includes('plan') ? { id, commit, state: 'planned' } : [] });
  } };
  const plan = await runUpdate(['plan', '1.0.0', '--runtime', runtime, '--node', 'worker-a', '--request-id', id], options);
  assert.equal(plan.publication.commit, commit);
  assert.deepEqual(calls[0], ['--json', 'fleet', 'rollout', 'import', runtime]);
  assert.deepEqual(calls[1], ['--json', 'fleet', 'rollout', 'plan', commit, 'worker-a', '--stage', '--wait', '--request-id', id]);
  const count = calls.length;
  await assert.rejects(runUpdate(['plan', '1.0.0', '--runtime', runtime, '--node=--apply'], options), /not command options/);
  await assert.rejects(runUpdate(['plan', '2.0.0', '--runtime', runtime, '--node', 'worker-a'], options), /Runtime source differs/);
  await assert.rejects(runUpdate(['plan', commit, '--runtime', runtime, '--node', 'worker-a'],
    { ...options, published: undefined }), /canonical semver/);
  assert.equal(calls.length, count);
});

test('activation and reconciliation delegate exactly once; local check cannot imply apply', async () => {
  const id = '12345678-1234-1234-1234-123456789abc';
  const calls = [];
  const commit = 'a'.repeat(40);
  const options = { progress() {}, published: async () => ({ commit }), run: async (_root, command, args) => {
    if (args[0] === '--conditions=omnitron-source') return '{}';
    if (args.includes('backend')) assert.equal(command, '/private/runtime/node');
    else assert.equal(command, 'omnitron');
    calls.push(args);
    return JSON.stringify({ ok: true, data: { id, commit, state: 'planned' } });
  } };
  const apply = ['apply', id, '--release', '1.0.0'];
  await runUpdate(apply, options);
  await runUpdate(['reconcile', id], options);
  await runUpdate(['reconcile', id, '--superseded-by', commit], options);
  await assert.rejects(runUpdate(['reconcile', id, '--superseded-by', 'main'], options), /installed replacement commit/);
  await runUpdate(['local-check', '/private/runtime/packages/0/dist'], options);
  assert.deepEqual(calls, [
    ['--json', 'fleet', 'rollout', 'status', id],
    ['--json', 'fleet', 'rollout', 'apply', id, '--wait'],
    ['--json', 'fleet', 'rollout', 'reconcile', id],
    ['--json', 'fleet', 'rollout', 'reconcile', id, '--superseded-by', commit],
    ['/private/runtime/packages/0/dist/cli/omnitron.js', '--json', 'backend', 'upgrade', '/private/runtime/packages/0/dist', '--check'],
  ]);
  await assert.rejects(runUpdate(['apply', '--apply'], options));
  const failed = { ...options, run: async () => { throw Error('connection lost'); } };
  await assert.rejects(runUpdate(apply, failed), /connection lost/);
  await assert.rejects(runUpdate(['apply', id], options), /required/);
  await assert.rejects(runUpdate(apply, { ...options, published: async () => ({ commit: 'b'.repeat(40) }) }), /different commits/);
  await assert.rejects(runUpdate(apply, { ...options, run: async () =>
    JSON.stringify({ ok: true, data: { id, commit, state: 'running' } }) }), /pending plan/);
  assert.equal(calls.filter(args => args.includes('apply')).length, 1);
});

test('local staging needs no serving backend and cannot select or activate the candidate', async () => {
  const calls = [];
  const options = { progress() {}, run: async (_root, executable, args) => {
    if (args[0] === '--conditions=omnitron-source') return '{}';
    assert.equal(executable, '/private/runtime/node');
    calls.push(args);
    return JSON.stringify({ ok: true, data: { id: 'a'.repeat(64), directory: '/installed' } });
  } };
  const installed = await runUpdate(['local-stage', '/private/runtime/packages/0/dist'], options);
  assert.equal(installed.id, 'a'.repeat(64));
  assert.deepEqual(calls, [['/private/runtime/packages/0/dist/cli/omnitron.js', '--json', 'backend', 'install', '/private/runtime']]);
});


test('controller refusals preserve structured receipts, nonzero status and the actual reason', async () => {
  const id = '12345678-1234-1234-1234-123456789abc';
  const receipt = { id, state: 'blocked', reason: 'Migration sets differ', targets: [{ name: 'worker-a', state: 'blocked' }] };
  const output = [], calls = [];
  let reply = { ok: true, data: receipt };
  const options = { progress: message => output.push(message), run: async (_root, _cmd, args) => {
    if (args[0] === '--conditions=omnitron-source') return '{}';
    calls.push(args);
    throw new ReleaseCommandError('omnitron', reply.ok ? 1 : 7, reply.ok ? JSON.stringify(reply) : '', reply.ok ? '' : JSON.stringify(reply));
  } };
  await assert.rejects(runUpdate(['status', id], options), error =>
    error.isUserError && error.exitCode === 1 && error.message === receipt.reason);
  assert.deepEqual(JSON.parse(output[0]), receipt);
  reply = { ok: false, error: 'Prepare a compatible database transition' };
  await assert.rejects(runUpdate(['local-check', '/private/runtime/packages/0/dist'], options), error =>
    error.isUserError && error.exitCode === 7 && error.message === reply.error);
  assert.equal(calls.length, 2, 'a refusal cannot replay an operation');
  await assert.rejects(runUpdate(['local-check', '/private/runtime/packages/0/dist', '--cli', '/old/omnitron'], options), /its own CLI/);
  assert.equal(calls.length, 2);
  const transport = new ReleaseCommandError('omnitron', 2, 'incomplete response', 'connection lost');
  await assert.rejects(runUpdate(['apply', id, '--release', '1.0.0'], { ...options, run: async () => { throw transport; } }), error => error === transport);
});

test('target-specific preparation refusals survive Xec with their complete review', async () => {
  const review = { digest: null, targets: [{ node: 'local', reason: 'Pinned declarations changed' }] };
  const output = [];
  let calls = 0;
  await assert.rejects(runUpdate(['local-sync', '--status', '--cli', '/operator/omnitron'], {
    progress: value => output.push(value),
    run: async () => { calls++; throw new ReleaseCommandError('omnitron', 1, JSON.stringify({ ok: true, data: review }), ''); },
  }), error => error.isUserError && error.exitCode === 1 && error.message === 'local: Pinned declarations changed');
  assert.deepEqual(JSON.parse(output[0]), review);
  assert.equal(calls, 1);
});

test('the Xec verifier resolves its source export without root SDK links, a build or candidate code', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xec-source-reader-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const app = 'apps/omnitron';
  await fs.mkdir(path.join(root, app, 'src/shared'), { recursive: true });
  for (const file of ['package.json', 'src/shared/runtime-artifact.ts'])
    await fs.copyFile(new URL('../../' + app + '/' + file, import.meta.url), path.join(root, app, file));
  await fs.mkdir(path.join(root, 'node_modules'));
  const tsx = createRequire(import.meta.url).resolve('tsx/package.json');
  await fs.symlink(path.dirname(tsx), path.join(root, 'node_modules/tsx'), 'dir');
  const runtime = path.join(root, 'candidate');
  await fs.mkdir(runtime, { mode: 0o700 });
  const file = path.join(runtime, 'node');
  await fs.writeFile(file, 'never execute this');
  const sealed = await sealRuntimeArtifact(runtime, 1);
  assert.deepEqual(await verifyLocalRuntime(root, 'candidate', releaseCommand), sealed);
  await fs.appendFile(file, ' altered');
  await assert.rejects(verifyLocalRuntime(root, runtime, releaseCommand), /changed after sealing/);
});

test('check builds one isolated local revision and apply consumes the same verified bytes', { skip: !['linux', 'darwin'].includes(process.platform) }, async t => {
  const cache = await fs.mkdtemp(path.join(os.tmpdir(), 'xec-development-'));
  t.after(() => fs.rm(cache, { recursive: true, force: true }));
  const commit = 'b'.repeat(40), events = [];
  let dist, dirty = false;
  const options = { progress() {}, run: async (_root, executable, args) => {
    events.push([executable, ...args]);
    if (executable === '/bin/rm') return releaseCommand(_root, executable, args);
    if (args[0] === '--conditions=omnitron-source' && args.includes('status')) {
      const directory = path.resolve(dist, '../../..');
      const { sha256: artifact } = await verifyRuntimeArtifact(directory);
      const target = { artifact, commit };
      return JSON.stringify({ ok: true, data: { prepared: { digest: args.at(-1), plan: { target } },
        receipt: null, runtime: { ...target, directory } } });
    }
    if (args[0] === '--conditions=omnitron-source') return JSON.stringify(await verifyRuntimeArtifact(args.at(-1)));
    if (args[0] === 'rev-parse') return commit;
    if (args[0] === 'status') return dirty ? ' M pkg.ts' : '';
    if (args[0]?.endsWith('/freeze-backend.mjs')) {
      const directory = args[2];
      // Match freeze-backend's private root even with the runner's default umask.
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      for (const dir of ['dist', 'webapp/dist']) {
        const target = path.join(directory, 'packages/0', dir);
        await fs.mkdir(target, { recursive: true });
        await fs.writeFile(path.join(target, 'BUILD.json'), JSON.stringify({ commit, dirty: false }));
      }
      await fs.writeFile(path.join(directory, 'RUNTIME.json'), JSON.stringify({ protocol: 1, platform: process.platform,
        arch: process.arch, nodeVersion: process.version, sha256: await runtimeArtifactDigest(directory) }));
    }
    if (args.includes('update')) return JSON.stringify({ ok: true, data: { digest: 'a'.repeat(64) } });
    if (args.includes('upgrade')) { dist = args[args.indexOf('upgrade') + 1]; return '{"ok":true,"data":{}}'; }
    return '';
  } };
  await runUpdate(['local-check', '--cache-dir', cache], options);
  assert.deepEqual((await localCleanup(cache, { status: true })).jobs.map(job => job.state), ['cleaned']);
  await runUpdate(['local-apply', '--cache-dir', cache], options);
  assert.deepEqual(events.filter(([command]) => command === 'pnpm'), [
    ['pnpm', 'install', '--frozen-lockfile'],
    ['pnpm', 'exec', 'turbo', 'run', 'build', '--filter=@omnitron-dev/omnitron', '--filter=@omnitron/console'],
  ]);
  assert.equal(events.filter(call => call.includes('upgrade')).length, 2);
  assert.ok(!events.some(call => call.includes('test') || call.includes('publish')));
  const produced = path.resolve(dist, '../../..');
  await fs.chmod(produced, 0o755);
  await assert.rejects(runUpdate(['local-sync', '--cache-dir', cache], options), /Invalid local runtime cache entry/);
  assert.equal(events.filter(call => call.includes('update')).length, 0);
  await fs.chmod(produced, 0o700);
  await runUpdate(['local-sync', '--cache-dir', cache], options);
  await runUpdate(['local-sync', '--cache-dir', cache, '--review', 'a'.repeat(64)], options);
  assert.deepEqual(events.filter(call => call.includes('update')).map(call => call.slice(-4)), [
    ['runtime', 'update', 'prepare', path.resolve(dist, '../../..')], ['runtime', 'update', 'status', 'a'.repeat(64)],
    ['runtime', 'update', 'apply', 'a'.repeat(64)],
  ]);
  assert.equal(events.filter(([command, arg]) => command === 'pnpm' && arg === 'install').length, 1);
  dirty = true;
  await assert.rejects(runUpdate(['local-apply', '--cache-dir', cache], options), /Commit the local changes/);
  dirty = false;
  await fs.appendFile(path.join(dist, 'BUILD.json'), ' ');
  await assert.rejects(runUpdate(['local-apply', '--cache-dir', cache], options), /changed after sealing/);
  assert.equal(events.filter(call => call.includes('upgrade')).length, 2);
});

test('a reviewed update uses its installed producer with an empty cache and refuses a changed checkout or receipt', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xec-reviewed-installation-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const digest = 'd'.repeat(64), target = { artifact: 'b'.repeat(64), commit: 'a'.repeat(40) };
  const directory = path.join(root, 'releases', target.artifact);
  const dist = path.join(directory, 'packages/0/dist'), cache = path.join(root, 'empty-cache');
  await fs.mkdir(dist, { recursive: true });
  await fs.writeFile(path.join(dist, 'BUILD.json'), JSON.stringify({ commit: target.commit, dirty: false }));
  const status = { receipt: null, prepared: { digest, plan: { target } }, runtime: { ...target, directory, nodeVersion: 'v22.0.0' } };
  let head = target.commit, dirty = false, applies = 0;
  const options = { root, run: async (_root, executable, args) => {
    if (args[0] === 'rev-parse') return head;
    if (args[0] === 'status') return dirty ? ' M src/index.ts' : '';
    if (args.includes('status')) {
      assert.equal(executable, process.execPath);
      assert.deepEqual(args.slice(-5), ['--json', 'runtime', 'update', 'status', digest]);
      return JSON.stringify({ ok: true, data: status });
    }
    assert.equal(executable, path.join(directory, 'node'));
    assert.deepEqual(args, [path.join(dist, 'cli/omnitron.js'), '--json', 'runtime', 'update', 'apply', digest]);
    applies++;
    return JSON.stringify({ ok: true, data: { digest, phase: 'accepted' } });
  } };
  const apply = () => runUpdate(['local-sync', '--cache-dir', cache, '--review', digest], options);
  const result = await apply();
  assert.equal(result.phase, 'accepted');
  assert.equal(result.cleanup.reason, 'acceptance-unconfirmed');
  await assert.rejects(fs.stat(cache), { code: 'ENOENT' });
  head = 'c'.repeat(40);
  await assert.rejects(apply(), /checkout changed/);
  head = target.commit; dirty = true;
  await assert.rejects(apply(), /checkout changed/);
  dirty = false; status.prepared.digest = 'e'.repeat(64);
  await assert.rejects(apply(), /no matching verified installation/);
  status.prepared.digest = digest; status.runtime.artifact = 'f'.repeat(64);
  await assert.rejects(apply(), /no matching verified installation/);
  assert.equal(applies, 1);
});

test('local sync consumes the completed native release build without another build, copy or CI lookup',
  { skip: !['linux', 'darwin'].includes(process.platform) }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xec-qualified-local-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const commit = 'c'.repeat(40), cache = path.join(root, 'development');
    const identity = { schema: 1, commit, version: '0.4.8', node: process.version };
    const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const selection = path.join(root, '.release-artifacts/qualification', commit);
    const directory = path.join(selection, key), build = path.join(directory, 'build');
    const runtime = path.join(build, 'runtime');
    for (const subpath of ['dist', 'webapp/dist']) {
      const target = path.join(runtime, 'packages/0', subpath);
      await fs.mkdir(target, { recursive: true });
      await fs.writeFile(path.join(target, 'BUILD.json'), JSON.stringify({ commit, dirty: false }));
    }
    const sha256 = await runtimeArtifactDigest(runtime);
    const producer = { nodeVersion: process.version, platform: process.platform, arch: process.arch };
    await fs.writeFile(path.join(runtime, 'RUNTIME.json'), JSON.stringify({ protocol: 1, ...producer, sha256 }));
    await fs.writeFile(path.join(build, 'QUALIFICATION.json'), JSON.stringify({
      revision: commit, independentBuilds: 2, node: process.version, sha256,
    }));
    await fs.writeFile(path.join(directory, 'qualification.json'), JSON.stringify({
      identity, completedAt: '2026-11-14T10:00:00Z',
    }));
    await fs.writeFile(path.join(selection, 'selected.json'), JSON.stringify({ identity, key }));
    const calls = [], progress = [];
    const options = { root, progress: message => progress.push(message), run: async (_root, executable, args) => {
      calls.push([executable, ...args]);
      if (args[0] === 'rev-parse') return commit;
      if (args[0] === 'status') return '';
      if (args[0] === '--conditions=omnitron-source') return JSON.stringify(await verifyRuntimeArtifact(args.at(-1)));
      assert.equal(executable, path.join(runtime, 'node'), 'only the verified native candidate may run');
      assert.deepEqual(args.slice(-4), ['runtime', 'update', 'prepare', runtime]);
      return '{"ok":true,"data":{"prepared":true}}';
    } };
    await runUpdate(['local-sync', '--cache-dir', cache], options);
    assert.equal(calls.filter(call => call.includes('--conditions=omnitron-source')).length, 1);
    assert(progress.includes('Using qualified local runtime ' + commit));
    assert(!(await fs.readdir(cache)).some(entry => entry === [commit, process.platform, process.arch, process.version].join('-')));
    assert.equal(await locateQualifiedLocalRuntime(root, commit, { ...producer, nodeVersion: 'v0.0.0' }), null);
    assert.equal(await locateQualifiedLocalRuntime(root, commit, { ...producer, arch: 'foreign' }), null);
    const count = calls.filter(call => call.includes('prepare')).length;
    await fs.appendFile(path.join(runtime, 'packages/0/dist/BUILD.json'), ' ');
    await assert.rejects(runUpdate(['local-sync', '--cache-dir', cache], options), /changed after sealing/);
    assert.equal(calls.filter(call => call.includes('prepare')).length, count);
    assert(!calls.some(([command]) => command === 'pnpm' || command === 'gh'), 'neither rebuilding nor CI is required');
    await fs.writeFile(path.join(selection, 'selected.json'), JSON.stringify({ identity, key: '../elsewhere' }));
    await assert.rejects(locateQualifiedLocalRuntime(root, commit, producer), /Invalid selected local qualification/);
  });

async function finalizationFixture(t, hooks = {}) {
  const cache = await fs.mkdtemp(path.join(os.tmpdir(), 'xec-runtime-finalization-'));
  t.after(() => fs.rm(cache, { recursive: true, force: true }));
  const commit = hooks.commit ?? 'd'.repeat(40);
  const run = async (root, executable, args, options) => {
    if (executable === '/bin/rm') {
      assert.deepEqual(args.slice(0, -1), ['-rf', process.platform === 'darwin' ? '-x' : '--one-file-system', '--']);
      await hooks.cleanup?.(options, args.at(-1));
      await fs.rm(args.at(-1), { recursive: true, force: true });
      return '';
    }
    if (args.includes('--json')) {
      const command = args.slice(args.indexOf('--json') + 1);
      return JSON.stringify({ ok: true, data: await hooks.native?.(command) ?? { command } });
    }
    if (args[0] === 'rev-parse') return commit;
    if (args[0] === 'status') return '';
    if (executable === 'pnpm' && args[0] === 'install') await hooks.build?.(options);
    if (executable === process.execPath && args[0] === '--input-type=module' && args[2]?.includes('assertStandaloneNodeConfiguration')) {
      await hooks.producer?.();
    }
    if (args[0] === '--conditions=omnitron-source') {
      const manifest = await verifyRuntimeArtifact(args.at(-1));
      await hooks.verified?.(options, args.at(-1));
      return JSON.stringify(manifest);
    }
    if (args[0]?.endsWith('/freeze-backend.mjs')) {
      const directory = args[2];
      await fs.mkdir(directory, { mode: 0o700, recursive: true });
      for (const subpath of ['dist', 'webapp/dist']) {
        const out = path.join(directory, 'packages/0', subpath);
        await fs.mkdir(out, { recursive: true });
        await fs.writeFile(path.join(out, 'BUILD.json'), JSON.stringify({ commit, dirty: false }));
      }
      await fs.writeFile(path.join(directory, 'RUNTIME.json'), JSON.stringify({ protocol: 1,
        sha256: await runtimeArtifactDigest(directory), platform: process.platform, arch: process.arch, nodeVersion: process.version }));
    }
    return '';
  };
  return { cache, run, directory: path.join(cache, [commit, process.platform, process.arch, process.version].join('-')) };
}

async function installFixture(source, instance, artifact) {
  const releases = path.join(instance, 'runtime/releases');
  await fs.mkdir(releases, { recursive: true, mode: 0o700 }); // readers.lock needs a private runtime directory.
  const target = path.join(releases, artifact);
  await fs.cp(source, target, { recursive: true });
  return target;
}

const finalizationOptions = { skip: !['linux', 'darwin'].includes(process.platform), timeout: 10_000 };
test('local sync skips stale Turbo and freeze work without losing the verified graph on retry', finalizationOptions, async t => {
  // This test drives three successive fake HEADs and checks the exact build
  // calls. Keep host image enumeration out of each fake checkout.
  withoutHostImages(t);
  const first = 'a'.repeat(40), second = 'b'.repeat(40), latest = 'c'.repeat(40);
  const { cache, run } = await finalizationFixture(t, { commit: latest });
  const root = await fs.realpath(cache), instance = path.join(root, 'independent');
  const inherited = process.env;
  process.env = { HOME: root, PATH: [root, '/usr/bin', '/bin'].join(path.delimiter) };
  t.after(() => { process.env = inherited; });
  await fs.writeFile(path.join(root, 'pnpm'), 'test binary', { mode: 0o700 });
  const files = { 'package.json': '{"packageManager":"pnpm@12.16.1"}', 'pnpm-workspace.yaml': 'nodeLinker: hoisted\n',
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" };
  let head = first, checkedOut;
  const events = [], progress = [];
  const execute = async (cwd, exe, args, options) => {
    if (exe === 'git' && args[0] === 'rev-parse') {
      assert.equal(cwd, root); // The detached build tree cannot tell us whether HEAD moved.
      return head;
    }
    if (args[0] === 'checkout') {
      checkedOut = args.at(-1);
      for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(cwd, name), content);
    }
    if (args[0] === 'ls-files') return Object.keys(files).join('\0') + '\0';
    if (exe === 'pnpm') {
      if (args[0] === '--version') return '12.16.1';
      if (args[0] === 'install') {
        events.push('install');
        await fs.mkdir(path.join(cwd, 'node_modules'));
        await fs.writeFile(path.join(cwd, 'node_modules/example'), 'checked');
      } else {
        assert.equal(args[1], 'turbo');
        assert.notEqual(checkedOut, first, 'ran Turbo after HEAD moved during dependency validation');
        events.push('turbo');
        head = latest;
      }
      return '';
    }
    if (args[2]?.includes('assertBuildDependencies')) {
      assert.equal(await fs.readFile(path.join(cwd, 'node_modules/example'), 'utf8'), 'checked');
      if (head === first) head = second;
    }
    if (args[0]?.endsWith('/freeze-backend.mjs')) {
      assert.equal(checkedOut, latest, 'froze a superseded checkout');
      events.push('freeze');
    }
    return run(cwd, exe, args, options);
  };
  const prepare = () => withLocalRuntime(root, cache, execute, line => progress.push(line), async dist => {
    events.push('prepare');
    const source = path.resolve(dist, '../../..');
    const { sha256: artifact } = await verifyRuntimeArtifact(source);
    await installFixture(source, instance, artifact);
    return { plan: { instance, target: { commit: latest, artifact } } };
  }, { ...defer, prepareInWorkspace: true, instance });
  for (const commit of [first, second]) {
    await assert.rejects(prepare(), /checkout changed during runtime preparation/);
    assert.equal(await resolveLocalRuntime(root, commit, instance), null);
    assert.deepEqual(events, commit === first ? ['install'] : ['install', 'turbo']);
  }
  assert.equal((await prepare()).plan.target.commit, latest);
  assert.deepEqual(events, ['install', 'turbo', 'turbo', 'freeze', 'prepare']);
  assert.equal(progress.filter(line => line.startsWith('Reusing verified locked dependencies')).length, 2);
});

test('local sync leaves superseded output in the cleanup job when HEAD advances during seal or verification', finalizationOptions, async t => {
  for (const phase of ['seal', 'verification']) {
    const commit = 'd'.repeat(40), next = 'e'.repeat(40);
    let head = commit, verified = 0, output;
    const { cache, directory, run } = await finalizationFixture(t, { commit, verified() {
      verified++;
      head = next;
    } });
    const execute = async (cwd, exe, args, options) => {
      if (args[0] === 'rev-parse') return head;
      const result = await run(cwd, exe, args, options);
      if (args[0]?.endsWith('/freeze-backend.mjs')) {
        output = args[2];
        if (phase === 'seal') head = next;
      }
      return result;
    };
    const prepare = () => withLocalRuntime(cache, cache, execute, () => {}, () => assert.fail('handed off stale output'),
      { ...defer, prepareInWorkspace: true });
    await assert.rejects(prepare(), /checkout changed during runtime preparation/);
    assert.equal(verified, phase === 'seal' ? 0 : 1);
    assert.ok((await fs.stat(output)).isDirectory());
    await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
    await assert.rejects(fs.stat(directory + '.installed.json'), { code: 'ENOENT' });
    await localCleanup(cache, { run });
    await assert.rejects(fs.stat(output), { code: 'ENOENT' });
  }
});

test('local sync keeps a sealed candidate if HEAD moves after handoff and the response is lost', finalizationOptions, async t => {
  const commit = 'd'.repeat(40);
  let head = commit;
  const { cache, directory, run } = await finalizationFixture(t, { commit });
  const execute = (cwd, exe, args, options) => args[0] === 'rev-parse' ? head : run(cwd, exe, args, options);
  const lost = Object.assign(Error('response lost'), { code: 'ECONNRESET' });
  const prepare = () => withLocalRuntime(cache, cache, execute, () => {}, () => {
    head = 'e'.repeat(40);
    throw lost;
  }, { ...defer, prepareInWorkspace: true });
  await assert.rejects(prepare(), error => error === lost);
  await localCleanup(cache, { run });
  await verifyRuntimeArtifact(directory);
  await assert.rejects(fs.stat(directory + '.installed.json'), { code: 'ENOENT' });
});

test('local sync detects a stale waiting producer and preserves cancellation during a HEAD probe', finalizationOptions, async t => {
  const { cache, run } = await finalizationFixture(t);
  const controller = new AbortController();
  let head = 'd'.repeat(40), cancel = false;
  const execute = async (cwd, exe, args, options) => {
    if (args[0] === 'rev-parse') {
      if (cancel && head !== 'd'.repeat(40)) controller.abort(Error('cancelled during HEAD probe'));
      return head;
    }
    if (!cancel && args[0] === 'status') head = 'a'.repeat(40);
    if (!cancel && exe !== 'git') assert.fail('started an outdated producer');
    if (exe === 'pnpm' && args[0] === 'exec') head = 'b'.repeat(40);
    if (args[0]?.endsWith('/freeze-backend.mjs')) assert.fail('sealed stale work');
    return run(cwd, exe, args, options);
  };
  const prepare = () => withLocalRuntime(cache, cache, execute, () => {}, () => assert.fail('installed stale work'),
    { ...defer, prepareInWorkspace: true });
  await assert.rejects(prepare(), /checkout changed during runtime preparation/);
  head = 'd'.repeat(40);
  cancel = true;
  await assert.rejects(within({ signal: controller.signal }, prepare), /cancelled during HEAD probe/);
});

test('a pinned reader still requires primary main when consuming a completed build', finalizationOptions, async t => {
  const readerCommit = 'd'.repeat(40);
  const { cache, run } = await finalizationFixture(t, { commit: readerCommit });
  const root = await fs.realpath(cache);
  let head = readerCommit;
  const execute = async (cwd, exe, args, options) => {
    if (args[0] === 'branch') return 'main';
    if (args[0] === 'rev-parse') return args.includes('--absolute-git-dir') ? path.join(root, '.git') : head;
    if (exe === 'pnpm' && args[0] === 'exec') head = 'e'.repeat(40);
    return run(cwd, exe, args, options);
  };
  const read = () => withLocalRuntime(root, cache, execute, () => {}, () => 'used', { ...defer, readerCommit });
  await assert.rejects(read(), /reader must be the current primary main/);
  assert.ok(await resolveLocalRuntime(root, readerCommit));
  head = readerCommit;
  assert.equal(await read(), 'used');
});

test('full local verification budgets both passes and cancellation fences cached and fresh runtimes', finalizationOptions, async t => {
  const controller = new AbortController();
  const cached = new AbortController();
  let output, builds = 0;
  const { cache, directory, run } = await finalizationFixture(t, {
    build() { builds++; },
    verified({ timeoutMs, signal }, target) {
      assert.equal(timeoutMs, 2 * workspaceOperationMs);
      assert.ok(signal instanceof AbortSignal);
      if (signal === cached.signal) cached.abort(Error('cancelled cached verification'));
      if (signal === controller.signal) {
        output = target;
        // Even if the child returns a valid receipt, cancellation wins.
        controller.abort(Error('cancelled during verification'));
      }
    },
  });
  const prepare = () => withLocalRuntime(process.cwd(), cache, run, () => {}, async () => assert.fail('unexpected install'), defer);
  await assert.rejects(within({ signal: controller.signal }, prepare), /cancelled during verification/);
  assert.ok(output);
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  await assert.rejects(fs.stat(directory + '.installed.json'), { code: 'ENOENT' });
  await localCleanup(cache, { run });
  await assert.rejects(fs.stat(output), { code: 'ENOENT' });
  const stage = () => withLocalRuntime(process.cwd(), cache, run, () => {}, async () => 'prepared', defer);
  assert.equal(await stage(), 'prepared');
  await assert.rejects(within({ signal: cached.signal }, prepare), /cancelled cached verification/);
  await verifyRuntimeArtifact(directory);
  assert.equal(await stage(), 'prepared');
  assert.equal(builds, 2);
});

test('a slow seal retains the workspace lock through termination and only a complete retry can publish', finalizationOptions, async t => {
  const sealing = Promise.withResolvers(), exit = Promise.withResolvers();
  t.after(() => exit.resolve());
  const { cache, directory, run } = await finalizationFixture(t);
  let attempts = 0, published = 0;
  const execute = async (cwd, executable, args, options) => {
    if (executable === 'pnpm') assert.equal(options.timeoutMs, workspaceOperationMs);
    if (args[0]?.endsWith('/freeze-backend.mjs')) {
      assert.equal(options.timeoutMs, 3 * workspaceOperationMs);
      assert.ok(options.signal instanceof AbortSignal);
      if (++attempts === 1) {
        // A manifest can already exist before the producer exits.
        await run(cwd, executable, args, options);
        sealing.resolve();
        await exit.promise;
        throw Error('seal expired');
      }
    }
    return run(cwd, executable, args, options);
  };
  const stage = () => withLocalRuntime(process.cwd(), cache, execute, () => {}, () => ++published, defer);
  const first = stage();
  await sealing.promise;
  const [active] = (await localCleanup(cache, { run })).jobs;
  assert.equal(active.state, 'building');
  assert.equal(active.attempts, 0);
  exit.resolve();
  await assert.rejects(first, /seal expired/);
  assert.equal(published, 0);
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  assert.equal((await localCleanup(cache, { run })).jobs[0].state, 'cleaned');
  assert.equal(await stage(), 1);
  assert.equal(attempts, 2);
  await verifyRuntimeArtifact(directory);
});

test('installed cleanup is opt-in and cannot fall through to workspace removal', async () => {
  const review = '7'.repeat(64);
  for (const argv of [['--installed'], ['--installed', '--status', '--review', review],
    ['--installed', '--status', '--cache-dir', '/nowhere'], ['--review', review]]) {
    await assert.rejects(runUpdate(['local-cleanup', ...argv], {}), /--installed/);
  }
});

test('a prepared installation replaces the private build copy and remains a verified native reader', finalizationOptions, async t => {
  const commit = 'c'.repeat(40);
  let builds = 0, prepares = 0;
  const { directory, cache, run } = await finalizationFixture(t, { commit, build: () => { builds++; } });
  const instance = path.join(cache, 'independent');
  let installed, original;
  const sync = () => withLocalRuntime(process.cwd(), cache, run, () => {}, async candidate => {
    const source = path.resolve(candidate, '../../..');
    const { sha256: artifact } = await verifyRuntimeArtifact(source);
    const target = { commit, artifact };
    if (++prepares === 1) {
      original = source;
      installed = await installFixture(source, instance, artifact);
    } else {
      assert.equal(source, installed);
      await assert.rejects(withKernelFileLock(path.join(instance, 'runtime/readers.lock'),
        () => assert.fail('runtime retirement raced a reader'), 0), /Kernel lock was not acquired/);
    }
    return { plan: { instance, target } };
  }, { prepareInWorkspace: true, instance });
  const { plan } = await sync();
  await assert.rejects(fs.stat(original), { code: 'ENOENT' });
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  assert.deepEqual(await resolveLocalRuntime(cache, commit, instance), { directory: installed, artifact: plan.target.artifact });
  await sync();
  assert.equal(builds, 1);
  await fs.appendFile(path.join(installed, 'packages/0/webapp/dist/BUILD.json'), ' ');
  await assert.rejects(sync(), /changed after sealing/);
  assert.equal(prepares, 2);
  await fs.rename(installed, installed + '.retired');
  assert.equal(await resolveLocalRuntime(cache, commit, instance), null);
  await fs.writeFile(directory + '.installed.json', JSON.stringify({ protocol: 1, commit, artifact: '../other' }));
  await assert.rejects(resolveLocalRuntime(cache, commit, instance), /Invalid local installation reference/);
});

test('a refused plan keeps the sealed build and never releases an unrelated installation', finalizationOptions, async t => {
  const { directory, cache, run } = await finalizationFixture(t);
  const instance = path.join(cache, 'independent');
  const prepare = () => withLocalRuntime(process.cwd(), cache, run, () => {}, async () => {
    throw Error('preflight refused');
  }, { prepareInWorkspace: true, instance });
  await assert.rejects(prepare(), /preflight refused/);
  await verifyRuntimeArtifact(directory);
  await assert.rejects(fs.stat(directory + '.installed.json'), { code: 'ENOENT' });
  await assert.rejects(prepare(), /preflight refused/);
  assert.equal((await localCleanup(cache, { status: true })).jobs.length, 1);
});

test('a staged candidate runs subsequent preflights from the verified installation under both locks', finalizationOptions, async t => {
  const commit = 'a'.repeat(40);
  const { cache, directory, run } = await finalizationFixture(t, { commit });
  const instance = path.join(cache, 'independent');
  await withLocalRuntime(process.cwd(), cache, run, () => {}, async () => 'staged', defer);
  const { sha256: artifact } = await verifyRuntimeArtifact(directory);
  const installed = await installFixture(directory, instance, artifact);
  const sync = use => withLocalRuntime(process.cwd(), cache, run, () => {}, async dist => {
    assert.equal(dist, path.join(installed, 'packages/0/dist'));
    for (const lock of [directory + '.reader.lock', path.join(instance, 'runtime/readers.lock')])
      await assert.rejects(withKernelFileLock(lock, () => assert.fail('unlocked'), 0), /Kernel lock was not acquired/);
    return use();
  }, { ...defer, instance, prepareInWorkspace: true });
  await assert.rejects(sync(() => { throw Error('busy'); }), /busy/);
  await verifyRuntimeArtifact(directory, artifact);
  const marker = directory + '.installed.json';
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  for (const root of [installed, directory]) {
    const file = path.join(root, 'packages/0/dist/BUILD.json');
    const original = await fs.readFile(file);
    await fs.appendFile(file, ' ');
    await assert.rejects(sync(() => assert.fail('changed copy was used')), /changed after sealing/);
    await fs.writeFile(file, original);
  }
  const manifest = path.join(installed, 'RUNTIME.json');
  const original = await fs.readFile(manifest);
  await fs.appendFile(manifest, ' ');
  await assert.rejects(sync(() => assert.fail('unmatched manifests')), /Runtime seals differ/);
  await fs.writeFile(manifest, original);
  const plan = { instance, target: { commit, artifact } };
  await assert.rejects(sync(() => ({ plan: { ...plan, instance: cache } })), /does not identify/);
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  assert.deepEqual(await sync(() => ({ plan })), { plan });
  assert.deepEqual(await resolveLocalRuntime(cache, commit, instance), { directory: installed, artifact });
});

test('staged preflight reads both payloads once and fences their stamps before and after launch', finalizationOptions, async t => {
  const commit = 'a'.repeat(40);
  const { cache, directory, run } = await finalizationFixture(t, { commit });
  const instance = path.join(cache, 'independent');
  await withLocalRuntime(process.cwd(), cache, run, () => {}, async () => 'staged', defer);
  const { sha256: artifact } = await verifyRuntimeArtifact(directory);
  const installed = await installFixture(directory, instance, artifact);
  const files = [installed, directory].map(root => path.join(root, 'packages/0/webapp/dist/BUILD.json'));
  const names = [0, 0], bytes = [0, 0];
  for (const [operation, counts] of [['lstat', names], ['open', bytes]]) {
    const original = fs[operation].bind(fs);
    t.mock.method(fs, operation, (file, ...args) => {
      const index = files.indexOf(file);
      if (index !== -1) counts[index]++;
      return original(file, ...args);
    });
  }
  const plan = { instance, target: { commit, artifact } };
  const result = await withLocalRuntime(process.cwd(), cache, run, () => {}, async () => {
    assert.deepEqual(bytes, [1, 1]);
    assert.deepEqual(names, [2, 2]); // Inventory, then one full paired freshness check.
    return { plan };
  }, { ...defer, instance, prepareInWorkspace: true });
  assert.deepEqual(result, { plan });
  assert.deepEqual(bytes, [1, 1]);
  assert.deepEqual(names, [3, 3]); // Neither proof may outlive its final check.
});

test('a completed stamp read is still protected during the other copy audit', finalizationOptions, async t => {
  const commit = 'c'.repeat(40);
  const { cache, directory, run } = await finalizationFixture(t, { commit });
  const instance = path.join(cache, 'independent');
  await withLocalRuntime(process.cwd(), cache, run, () => {}, async () => 'staged', defer);
  const { sha256: artifact } = await verifyRuntimeArtifact(directory);
  const installed = await installFixture(directory, instance, artifact);
  const [first, second] = [installed, directory].map(root => path.join(root, 'packages/0/webapp/dist/BUILD.json'));
  const readFile = fs.readFile.bind(fs), observed = Promise.withResolvers();
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    const data = await readFile(file, ...args);
    if (file === first) observed.resolve();
    if (file === second) {
      await observed.promise;
      await fs.appendFile(first, ' ');
    }
    return data;
  });
  await assert.rejects(withLocalRuntime(process.cwd(), cache, run, () => {}, () => assert.fail('changed copy was used'),
    { ...defer, instance, prepareInWorkspace: true }), /changed after verification/);
  await assert.rejects(fs.stat(directory + '.installed.json'), { code: 'ENOENT' });
  await verifyRuntimeArtifact(directory, artifact);
});

test('staged preflight retains its build on cancellation, marker drift or loss of either proof', finalizationOptions, async t => {
  const commit = 'b'.repeat(40);
  const { cache, directory, run } = await finalizationFixture(t, { commit });
  const instance = path.join(cache, 'independent');
  await withLocalRuntime(process.cwd(), cache, run, () => {}, async () => 'staged', defer);
  const { sha256: artifact } = await verifyRuntimeArtifact(directory);
  const installed = await installFixture(directory, instance, artifact);
  const marker = directory + '.installed.json';
  const foreign = JSON.stringify({ protocol: 1, commit, artifact: 'e'.repeat(64) });
  const plan = { instance, target: { commit, artifact } };
  let calls = 0;
  const sync = mutate => withLocalRuntime(process.cwd(), cache, run, () => {}, async dist => {
    calls++;
    assert.equal(dist, path.join(installed, 'packages/0/dist'));
    await mutate();
    return { plan };
  }, { ...defer, instance, prepareInWorkspace: true });
  const abort = new AbortController();
  await assert.rejects(within({ signal: abort.signal }, () => sync(() => abort.abort(Error('stop preflight')))), /stop preflight/);
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  await assert.rejects(sync(() => fs.writeFile(marker, foreign, { mode: 0o600 })), /reference changed/);
  assert.equal(await fs.readFile(marker, 'utf8'), foreign);
  await fs.unlink(marker);
  for (const root of [installed, directory]) {
    const file = path.join(root, 'RUNTIME.json'), original = await fs.readFile(file);
    await assert.rejects(sync(() => fs.appendFile(file, ' ')), /changed after verification/);
    await fs.writeFile(file, original);
    await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  }
  const rename = fs.rename.bind(fs);
  // Simulate disappearance after publication of the marker. Do not
  // enqueue the last regular cache entry without the durable reference.
  t.mock.method(fs, 'rename', async (from, to) => {
    await rename(from, to);
    if (to === marker) await fs.unlink(marker);
  });
  assert.deepEqual(await sync(async () => {}), { plan });
  assert.equal(calls, 5);
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  assert.deepEqual(await resolveLocalRuntime(cache, commit, instance), { directory });
  await verifyRuntimeArtifact(directory, artifact);
});

test('reader lock handoff rejects a cache tree replacing the selected installed marker', finalizationOptions, async t => {
  const commit = 'c'.repeat(40);
  const { cache, directory, run } = await finalizationFixture(t, { commit });
  const instance = path.join(cache, 'independent');
  await withLocalRuntime(process.cwd(), cache, run, () => {}, async dist => {
    const source = path.resolve(dist, '../../..');
    const { sha256: artifact } = await verifyRuntimeArtifact(source);
    await installFixture(source, instance, artifact);
    return { plan: { instance, target: { commit, artifact } } };
  }, { ...defer, instance, prepareInWorkspace: true });
  await assert.rejects(withLocalRuntime(process.cwd(), cache, run, () => {},
    () => assert.fail('unverified replacement used'), {
      instance, prepareInWorkspace: true, deferCleanup: true,
      schedule: async () => fs.mkdir(directory, { mode: 0o700 }),
    }), /changed before acquiring reader lock/);
});

test('successful retry releases the refused build only after the matching installation is independently sealed', finalizationOptions, async t => {
  const commit = 'e'.repeat(40);
  let builds = 0, installed;
  const { directory, cache, run } = await finalizationFixture(t, { commit, build: () => { builds++; } });
  const instance = path.join(cache, 'independent');
  const prepare = action => withLocalRuntime(process.cwd(), cache, run, () => {}, async dist => {
    const source = path.resolve(dist, '../../..');
    const { sha256: artifact } = await verifyRuntimeArtifact(source);
    if (action === 'refuse') throw Error('busy');
    if (action === 'retry') {
      assert.equal(source, directory);
      installed = await installFixture(source, instance, artifact);
    } else assert.equal(source, installed);
    return { plan: { instance, target: { commit, artifact } } };
  }, { prepareInWorkspace: true, instance });
  await assert.rejects(prepare('refuse'), /busy/);
  const { plan } = await prepare('retry');
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
  assert.deepEqual(await resolveLocalRuntime(cache, commit, instance), { directory: installed, artifact: plan.target.artifact });
  await prepare('again');
  assert.equal(builds, 1);
  assert.deepEqual((await localCleanup(cache, { status: true })).jobs.map(job => job.state), ['cleaned', 'cleaned']);
});

test('local sync overlaps both runtime byte audits and holds both locks until a failed pair drains', finalizationOptions, async t => {
  const commit = 'c'.repeat(40);
  const { directory, cache, run } = await finalizationFixture(t, { commit });
  const instance = path.join(cache, 'independent');
  await withLocalRuntime(process.cwd(), cache, run, () => {}, async () => 'staged');
  const { jobs } = await localCleanup(cache, { status: true });
  const { sha256: artifact } = await verifyRuntimeArtifact(directory);
  const target = await installFixture(directory, instance, artifact);
  const stamp = root => path.join(root, 'packages/0/dist/BUILD.json');
  const open = fs.open.bind(fs);
  const cached = Promise.withResolvers(), failed = Promise.withResolvers(), release = Promise.withResolvers();
  const abort = new AbortController();
  let overlap = true, active = 0;
  t.after(() => { cached.resolve(); release.resolve(); });
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (file === stamp(directory)) {
      if (overlap) {
        active++;
        cached.resolve();
        await release.promise;
        active--;
      } else abort.abort(Error('cancelled during duplicate audit'));
    } else if (overlap && file === stamp(target)) {
      await cached.promise;
      failed.resolve();
      throw Error('injected installed read failure');
    }
    return open(file, ...args);
  });
  const collect = () => installedCopies(cache, jobs, { instance, progress() {}, signal: abort.signal });
  const pending = collect();
  await failed.promise;
  try {
    for (const lock of [directory + '.reader.lock', path.join(instance, 'runtime/readers.lock')])
      await assert.rejects(withKernelFileLock(lock, () => assert.fail('released before drain'), 0), /Kernel lock was not acquired/);
  } finally { release.resolve(); }
  assert.match((await pending)[0].reason, /injected installed read failure/);
  assert.equal(active, 0);
  overlap = false;
  await assert.rejects(collect(), /cancelled during duplicate audit/);
  await assert.rejects(fs.stat(directory + '.installed.json'), { code: 'ENOENT' });
  assert.equal((await localCleanup(cache, { status: true })).jobs.length, jobs.length);
  assert.deepEqual(await resolveLocalRuntime(cache, commit, instance), { directory });
});

test('cleanup previews only independently verified copies and never races a native reader', finalizationOptions, async t => {
  const commit = 'f'.repeat(40);
  const { directory, cache, run } = await finalizationFixture(t, { commit });
  const instance = path.join(cache, 'independent');
  await withLocalRuntime(process.cwd(), cache, run, () => {}, async () => 'staged');
  const { jobs } = await localCleanup(cache, { status: true });
  const collect = status => installedCopies(cache, jobs, { status, instance, progress() {} });
  assert.deepEqual(await collect(false), []);
  const { sha256: artifact } = await verifyRuntimeArtifact(directory);
  const target = await installFixture(directory, instance, artifact);
  assert.deepEqual(await installedCopies(cache, [], { instance }), []);
  const [retained] = await installedCopies(cache, jobs, { instance, confirm: () => { throw Error('owner changed'); } });
  assert.equal(retained.state, 'retained');
  assert.match(retained.reason, /owner changed/);
  assert.deepEqual(await collect(true), [{ revision: commit, artifact, state: 'verified' }]);
  await assert.rejects(fs.stat(directory + '.installed.json'), { code: 'ENOENT' });
  await withLocalReader(cache, commit, async reader => {
    assert.equal(reader.directory, directory);
    assert.equal((await collect(false))[0].state, 'retained');
    await verifyRuntimeArtifact(directory);
  }, instance);
  await fs.appendFile(path.join(target, 'RUNTIME.json'), ' ');
  assert.match((await collect(false))[0].reason, /seals differ/);
  await fs.copyFile(path.join(directory, 'RUNTIME.json'), path.join(target, 'RUNTIME.json'));
  await fs.appendFile(path.join(target, 'packages/0/dist/BUILD.json'), ' ');
  assert.match((await collect(false))[0].reason, /changed after sealing/);
  await fs.copyFile(path.join(directory, 'packages/0/dist/BUILD.json'), path.join(target, 'packages/0/dist/BUILD.json'));
  // Change a checked file after both byte walks, while comparing the seals.
  const stamp = 'packages/0/webapp/dist/BUILD.json', read = fs.readFile.bind(fs);
  let observed = 0;
  const check = t.mock.method(fs, 'readFile', async (file, ...args) => {
    if (file === path.join(target, 'RUNTIME.json') && ++observed === 2) await fs.appendFile(path.join(directory, stamp), ' ');
    return read(file, ...args);
  });
  assert.match((await collect(false))[0].reason, /changed after verification/);
  check.mock.restore();
  await assert.rejects(fs.stat(directory + '.installed.json'), { code: 'ENOENT' });
  await fs.copyFile(path.join(target, stamp), path.join(directory, stamp));
  assert.deepEqual(await collect(false), [{ revision: commit, artifact, state: 'queued' }]);
  assert.deepEqual(await collect(false), []);
  assert.deepEqual(await resolveLocalRuntime(cache, commit, instance), { directory: target, artifact });
  assert.deepEqual((await localCleanup(cache, { run })).jobs.map(j => j.state), ['cleaned', 'cleaned']);
  await verifyRuntimeArtifact(target, artifact);
});

test('refuses an unsuitable Node producer before creating a checkout or installing dependencies', finalizationOptions, async t => {
  const fixture = await finalizationFixture(t, {
    producer: () => { throw Error('Standalone Node required'); },
    build: () => assert.fail('Started installing dependencies'),
    cleanup: () => assert.fail('Created a build workspace'),
  });
  await assert.rejects(withLocalRuntime(process.cwd(), fixture.cache, fixture.run, () => {}, () => assert.fail('Prepared a runtime')),
    /Standalone Node required/);
  assert.deepEqual((await localCleanup(fixture.cache, { status: true })).jobs, []);
});

const pending = cache => localCleanup(cache, { status: true });
const defer = { deferCleanup: true, schedule: async () => {} };
const fixtureOptions = fixture => ({ root: process.cwd(), run: fixture.run, scheduleCleanup: defer.schedule });
const cleanupOptions = { ...finalizationOptions, timeout: 30_000 };

const GiB = 1024 ** 3;
function simulateSpace(t, bytes) {
  t.mock.method(fs, 'statfs', async (directory, options) => {
    assert.equal(options.bigint, true);
    return { blocks: 16n * BigInt(GiB), bsize: 1n, bavail: BigInt(bytes(directory)) };
  });
}

async function consoleFixture(t) {
  simulateSpace(t, () => 8 * GiB);
  const commit = 'd'.repeat(40);
  const state = { branch: 'main', gitDir: path.join(process.cwd(), '.git'), dirty: false, commit, calls: [], builds: 0 };
  const fixture = await finalizationFixture(t, {
    commit, build() { state.builds++; },
    verified() { state.afterVerification?.(); },
    async native(command) {
      state.calls.push(command);
      const { sha256 } = await verifyRuntimeArtifact(fixture.directory);
      const receipt = { protocol: 1, reservation: 'f'.repeat(64), target: { commit, artifact: sha256 },
        ...(command[2] === 'reserve' ? { phase: 'reserved', containerId: '1'.repeat(64) } : { phase: 'discarded' }) };
      return state.replace ? state.replace(receipt) : receipt;
    },
  });
  const options = { ...fixtureOptions(fixture), async run(root, executable, args, settings) {
    if (executable === 'git') {
      if (args[0] === 'branch') return state.branch;
      if (args[1] === '--absolute-git-dir') return state.gitDir;
      if (args[0] === 'rev-parse') return state.commit;
      if (args[0] === 'status' && root === process.cwd() && state.dirty) return ' M source.js';
    }
    if (args.includes('--json')) {
      assert.equal(executable, path.join(fixture.directory, 'node'));
      assert.equal(args[0], path.join(fixture.directory, 'packages/0/dist/cli/omnitron.js'));
    }
    return fixture.run(root, executable, args, settings);
  } };
  const act = name => runUpdate(['local-sync', '--cache-dir', fixture.cache, '--' + name + '-console'], options);
  return { state, act, directory: fixture.directory };
}

test('Console reserve and discard use the sealed candidate directory once each without preparing or applying a plan', finalizationOptions, async t => {
  const { state, act, directory } = await consoleFixture(t);
  const reserved = await act('reserve');
  const target = { commit: state.commit, artifact: (await verifyRuntimeArtifact(directory)).sha256 };
  assert.deepEqual(reserved, { protocol: 1, phase: 'reserved', reservation: 'f'.repeat(64), target, containerId: '1'.repeat(64) });
  assert.deepEqual(await act('discard'), { protocol: 1, phase: 'discarded', reservation: reserved.reservation, target });
  assert.deepEqual(state.calls, [['runtime', 'update', 'reserve', directory], ['runtime', 'update', 'discard', directory]]);
  assert.equal(state.builds, 1);
  await fs.appendFile(path.join(directory, 'packages/0/webapp/dist/BUILD.json'), ' ');
  await assert.rejects(act('discard'), /changed after sealing/);
  assert.equal(state.calls.length, 2);
});

test('Console reservations require a clean primary main at entry and again before executing the candidate', finalizationOptions, async t => {
  const { state, act } = await consoleFixture(t);
  const original = { branch: state.branch, gitDir: state.gitDir, dirty: state.dirty, commit: state.commit };
  for (const change of [{ branch: 'topic' }, { gitDir: '/other/.git' }, { dirty: true }]) {
    Object.assign(state, original, change);
    await assert.rejects(act('reserve'), /primary main|Commit the local changes/);
  }
  assert.equal(state.builds, 0);
  for (const change of [{ branch: '' }, { gitDir: '/other/.git' }, { dirty: true }, { commit: 'a'.repeat(40) }]) {
    Object.assign(state, original);
    state.afterVerification = () => Object.assign(state, change);
    await assert.rejects(act('discard'), /primary main|changed after runtime preparation/);
  }
  assert.deepEqual(state.calls, []);
});

test('Console reservation rejects a mismatched or malformed receipt without retrying', finalizationOptions, async t => {
  const { state, act } = await consoleFixture(t);
  for (const replace of [
    () => ({ digest: 'a'.repeat(64) }), result => ({ ...result, protocol: 2 }),
    result => ({ ...result, phase: 'discarded' }), result => ({ ...result, reservation: '1' }),
    result => ({ ...result, target: { ...result.target, artifact: 'a'.repeat(64) } }),
    result => ({ ...result, target: { ...result.target, commit: 'a'.repeat(40) } }),
    result => ({ ...result, containerId: undefined }), result => ({ ...result, containerId: '1' }),
  ]) {
    state.replace = replace;
    const before = state.calls.length;
    await assert.rejects(act('reserve'), /reservation receipt/);
    assert.equal(state.calls.length, before + 1);
  }
  await assert.rejects(act('discard'), /reservation receipt/);
});

test('Console discard can release a valid older reservation once main has advanced', finalizationOptions, async t => {
  const { state, act } = await consoleFixture(t);
  const target = { commit: 'a'.repeat(40), artifact: '2'.repeat(64) };
  state.replace = receipt => ({ ...receipt, target, containerId: '3'.repeat(64) });
  assert.deepEqual((await act('discard')).target, target);
  for (const invalid of [{ ...target, commit: 'unverified' }, { ...target, artifact: 'invalid' }]) {
    state.replace = receipt => ({ ...receipt, target: invalid });
    await assert.rejects(act('discard'), /reservation receipt/);
  }
});

async function buildCacheFixture(t) {
  const fixture = await finalizationFixture(t);
  const cache = path.join(fixture.cache, 'turbo');
  await fs.mkdir(cache, { mode: 0o700 });
  const env = ['TURBO_CACHE_DIR', 'OMNITRON_DEV_CACHE_BACKING'];
  for (const key of env) {
    const original = process.env[key];
    delete process.env[key];
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  }
  const create = async (digit, changes = {}) => {
    const hash = digit.repeat(16);
    const files = ['.tar.zst', '-meta.json', '-manifest.json'].map(ext => path.join(cache, hash + ext));
    await fs.writeFile(files[0], Buffer.from('28b52ffd2000010000', 'hex'));
    await fs.writeFile(files[1], JSON.stringify({ hash, sha: '1'.repeat(40), duration: 20, dirty_hash: null, ...changes }));
    await fs.writeFile(files[2], JSON.stringify({ version: 1, files: { 'dist/entry.js': { size: 100 } } }));
    const old = new Date(Date.now() - 8 * 86400000);
    for (const file of files) await fs.utimes(file, old, old);
    return files;
  };
  return { ...fixture, create, stage: () => runUpdate(['local-stage', '--cache-dir', fixture.cache], fixtureOptions(fixture)) };
}

test('local build space reclaims only old complete Turbo entries from its private cache', cleanupOptions, async t => {
  const f = await buildCacheFixture(t);
  const old = await f.create('1'), recent = await f.create('2'), shared = await f.create('3');
  const dirty = await f.create('4', { dirty_hash: 'not-clean' }), linked = await f.create('5');
  const current = await f.create('6', { sha: 'd'.repeat(40) }), wrong = await f.create('7', { hash: 'other' });
  const incomplete = await f.create('8');
  await fs.unlink(incomplete.pop());
  await fs.utimes(recent[0], new Date(), new Date());
  await fs.link(shared[0], path.join(f.cache, 'other'));
  await fs.unlink(linked[0]);
  await fs.symlink(shared[0], linked[0]);
  simulateSpace(t, () => 3 * GiB + 1);
  await runUpdate(['local-cleanup', '--status', '--cache-dir', f.cache], fixtureOptions(f));
  for (const path of old) await fs.access(path);
  await f.stage();
  for (const path of old) await assert.rejects(fs.lstat(path), { code: 'ENOENT' });
  for (const path of [...recent, ...shared, ...dirty, ...linked, ...current, ...wrong, ...incomplete]) await fs.access(path);
});

test('Turbo cleanup is bounded by real space and leaves custom caches alone', cleanupOptions, async t => {
  const f = await buildCacheFixture(t);
  const old = await f.create('1');
  let free = 4 * GiB;
  simulateSpace(t, () => free);
  await f.stage();
  for (const file of old) await fs.access(file);
  free = 3 * GiB - 1;
  const next = await finalizationFixture(t, { commit: 'e'.repeat(40), build: () => assert.fail('Build without space') });
  const stage = () => runUpdate(['local-stage', '--cache-dir', f.cache], fixtureOptions(next));
  process.env.TURBO_CACHE_DIR = path.join(f.cache, 'custom');
  await assert.rejects(stage(), /Insufficient space/);
  for (const file of old) await fs.access(file);
  delete process.env.TURBO_CACHE_DIR;
  await assert.rejects(stage(), /Insufficient space/);
  for (const file of old) await assert.rejects(fs.lstat(file), { code: 'ENOENT' });
});

test('Turbo cleanup ignores malformed groups and stops once the volume has enough space', cleanupOptions, async t => {
  const f = await buildCacheFixture(t);
  const older = await f.create('a'), newer = await f.create('b');
  const invalid = await f.create('0'), unknown = await f.create('c');
  for (const [file, data] of [[invalid[1], 'null'], [unknown[0], 'unrelated']]) {
    await fs.writeFile(file, data);
    await fs.utimes(file, 100, 100);
  }
  await fs.utimes(older[0], 200, 200);
  simulateSpace(t, () => existsSync(older[0]) ? 3 * GiB - 1 : 4 * GiB);
  await f.stage();
  for (const file of older) await assert.rejects(fs.lstat(file), { code: 'ENOENT' });
  for (const file of [...invalid, ...unknown, ...newer]) await fs.access(file);
});

test('Turbo cleanup cannot follow a cache directory link', cleanupOptions, async t => {
  const f = await buildCacheFixture(t);
  const files = await f.create('3');
  const original = path.dirname(files[0]);
  await fs.rename(original, original + '-other');
  await fs.symlink(original + '-other', original, 'dir');
  simulateSpace(t, () => 3 * GiB + 1);
  await f.stage();
  for (const file of files) await fs.access(file);
});

// These fixtures specify their entire disk topology. An image hosting TMPDIR
// must not inject an additional physical device into their simulated budgets.
// Automatic backing discovery is exercised in local-runtime-space.test.mjs.
function withoutHostImages(t) {
  const execute = ExecutionEngine.prototype.execute;
  t.mock.method(ExecutionEngine.prototype, 'execute', function (command, ...rest) {
    if (command.command !== '/usr/bin/hdiutil') return execute.call(this, command, ...rest);
    assert.deepEqual(command.args, ['info', '-plist']);
    return { stdout: '<plist version="1.0"><dict><key>images</key><array/></dict></plist>', stderr: '', exitCode: 0 };
  });
}

test('low space retries only registered scratch and admits the next commit after remeasuring actual free space', cleanupOptions, async t => {
  withoutHostImages(t);
  const inherited = process.env.OMNITRON_DEV_CACHE_BACKING;
  delete process.env.OMNITRON_DEV_CACHE_BACKING;
  t.after(() => {
    if (inherited !== undefined) process.env.OMNITRON_DEV_CACHE_BACKING = inherited;
  });
  const prior = await finalizationFixture(t);
  const stage = ['local-stage', '--cache-dir', prior.cache];
  await runUpdate(stage, fixtureOptions(prior));
  const legacy = path.join(prior.cache, '.build-unregistered');
  await fs.mkdir(legacy);
  let free = 3 * GiB - 1;
  const actions = [];
  simulateSpace(t, () => free);
  const next = await finalizationFixture(t, {
    commit: 'e'.repeat(40),
    cleanup: () => { actions.push('clean'); free++; },
    build: () => actions.push('build'),
  });
  const status = await runUpdate(['local-cleanup', '--cache-dir', prior.cache, '--status'], fixtureOptions(next));
  const observedAt = new Date(status.space.observedAt).toISOString();
  const dev = String((await fs.lstat(prior.cache)).dev);
  assert.deepEqual(status.space, { observedAt,
    filesystems: [{ dev, roles: ['cache'], capacityBytes: 16 * GiB, freeBytes: free, reserveBytes: GiB }],
    cacheFreeBytes: free, freeBytes: free, reserveBytes: GiB, requiredBytes: 3 * GiB, sufficient: false });
  assert.equal(status.jobs[0].state, 'queued');
  assert.deepEqual(actions, []);
  await runUpdate(stage, fixtureOptions(next));
  assert.deepEqual(actions, ['clean', 'build']);
  assert.equal((await pending(prior.cache)).jobs.find(job => job.id === status.jobs[0].id).state, 'cleaned');
  await verifyRuntimeArtifact(prior.directory);
  assert((await fs.stat(legacy)).isDirectory());
});

test('a successful cleanup with no reclaimed blocks cannot authorize another install, but verified cache hits remain usable', cleanupOptions, async t => {
  const prior = await finalizationFixture(t);
  const stage = ['local-stage', '--cache-dir', prior.cache];
  await runUpdate(stage, fixtureOptions(prior));
  simulateSpace(t, () => GiB);
  const next = await finalizationFixture(t, { commit: 'e'.repeat(40), build: () => assert.fail('installed under pressure') });
  await assert.rejects(runUpdate(stage, fixtureOptions(next)), /Insufficient space.*checkout.*1024 MiB available.*3072 MiB required/);
  assert.deepEqual((await pending(prior.cache)).jobs.map(job => job.state), ['cleaned']);
  assert.deepEqual((await runUpdate(stage, fixtureOptions(prior))).command, ['backend', 'install', prior.directory]);
});

test('a new checkout can wait for an active cleanup without deleting the same tree twice', cleanupOptions, async t => {
  let free = 4 * GiB;
  simulateSpace(t, () => free);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  let attempts = 0;
  const first = await finalizationFixture(t, { cleanup: async () => {
    attempts++;
    entered.resolve();
    await release.promise;
    free = 4 * GiB;
  } });
  const next = await finalizationFixture(t, {
    commit: 'e'.repeat(40),
    build: () => assert.equal(free, 4 * GiB),
    cleanup: () => assert.fail('duplicate removal'),
  });
  const stage = ['local-stage', '--cache-dir', first.cache];
  await runUpdate(stage, fixtureOptions(first));
  const { jobs: [previous] } = await pending(first.cache);
  free = GiB;
  const worker = localCleanup(first.cache, { run: first.run });
  await entered.promise;
  await runUpdate(stage, { ...fixtureOptions(next), progress: text => {
    if (text.includes('Waiting for the active cleanup')) release.resolve();
  } });
  assert.equal((await worker).jobs.find(job => job.id === previous.id).state, 'cleaned');
  assert.equal((await pending(first.cache)).jobs.find(job => job.id !== previous.id).state, 'queued');
  assert.equal(attempts, 1);
});

test('only one new commit can spend the free space and the active workspace remains locked', cleanupOptions, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const first = await finalizationFixture(t, { build: async () => { entered.resolve(); await release.promise; } });
  const second = await finalizationFixture(t, { commit: 'e'.repeat(40), build: () => assert.fail('second install started') });
  const stage = ['local-stage', '--cache-dir', first.cache];
  const started = runUpdate(stage, fixtureOptions(first));
  await entered.promise;
  try {
    await assert.rejects(runUpdate(stage, fixtureOptions(second)), /Another local runtime is building/);
    assert.deepEqual((await pending(first.cache)).jobs.map(job => job.state), ['building']);
  } finally { release.resolve(); }
  await started;
  await runUpdate(stage, fixtureOptions(first));
});

test('a long installation stops on reserve exhaustion and never publishes or installs its incomplete runtime', cleanupOptions, async t => {
  let free = 4 * GiB, settled = false;
  simulateSpace(t, () => free);
  const fixture = await finalizationFixture(t, {
    build: async ({ signal }) => {
      free = GiB - 1;
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      settled = true;
    },
    native: () => assert.fail('attempted to install a cancelled build'),
  });
  await assert.rejects(runUpdate(['local-stage', '--cache-dir', fixture.cache], fixtureOptions(fixture)), /Insufficient space.*install/);
  assert.equal(settled, true);
  assert.deepEqual((await pending(fixture.cache)).jobs.map(job => job.state), ['queued']);
  await assert.rejects(fs.stat(fixture.directory), { code: 'ENOENT' });
});

test('a smaller backing filesystem can refuse the build without touching a checkout', cleanupOptions, async t => {
  withoutHostImages(t);
  const fixture = await finalizationFixture(t, { build: () => assert.fail('build on a full backing disk') });
  const backing = await fs.realpath(os.tmpdir());
  const saved = process.env.OMNITRON_DEV_CACHE_BACKING;
  process.env.OMNITRON_DEV_CACHE_BACKING = backing;
  t.after(() => {
    if (saved === undefined) delete process.env.OMNITRON_DEV_CACHE_BACKING;
    else process.env.OMNITRON_DEV_CACHE_BACKING = saved;
  });
  simulateSpace(t, directory => directory === backing ? 2 * GiB : 8 * GiB);
  await assert.rejects(runUpdate(['local-stage', '--cache-dir', fixture.cache], fixtureOptions(fixture)),
    error => error.message.includes('on ' + backing) && error.message.includes('2048 MiB available'));
  const status = await pending(fixture.cache);
  assert.equal(status.space.cacheFreeBytes, 8 * GiB);
  assert.equal(status.space.backingFreeBytes, 2 * GiB);
  assert.deepEqual(status.jobs, []);
});

test('pressure cleanup leaves a linked receipt, a non-private tree and unrelated cache contents intact', cleanupOptions, async t => {
  const first = await finalizationFixture(t);
  const stage = ['local-stage', '--cache-dir', first.cache];
  await runUpdate(stage, fixtureOptions(first));
  const { jobs: [job] } = await pending(first.cache);
  const root = path.join(first.cache, '.runtime-workspaces', job.id);
  const file = path.join(root, 'job.json'), tree = path.join(root, 'tree');
  const linked = path.join(first.cache, 'preserve.json');
  await fs.link(file, linked);
  const next = await finalizationFixture(t, {
    commit: 'e'.repeat(40),
    cleanup: () => assert.fail('unsafe cleanup requested'),
    build: () => assert.fail('unsafe admission'),
  });
  simulateSpace(t, () => GiB);
  await assert.rejects(runUpdate(stage, fixtureOptions(next)), /Insufficient space/);
  assert.equal((await pending(first.cache)).jobs[0].state, 'invalid');
  assert.deepEqual(JSON.parse(await fs.readFile(linked, 'utf8')), job);
  await fs.unlink(linked);
  await fs.chmod(tree, 0o755);
  await assert.rejects(runUpdate(stage, fixtureOptions(next)), /Insufficient space/);
  assert.match((await pending(first.cache)).jobs[0].error, /replaced/);
  assert((await fs.stat(tree)).isDirectory());
  await verifyRuntimeArtifact(first.directory);
});

test('space lost between short commands blocks sealing and publication before native delivery', cleanupOptions, async t => {
  let free = 4 * GiB;
  simulateSpace(t, () => free);
  for (const phase of ['seal', 'publish']) {
    free = 4 * GiB;
    const fixture = await finalizationFixture(t, { native: () => assert.fail('unsafe native delivery') });
    const options = fixtureOptions(fixture);
    const sealed = [];
    options.run = async (cwd, executable, args, execution) => {
      const output = await fixture.run(cwd, executable, args, execution);
      if (phase === 'seal' && executable === 'pnpm' && args.includes('turbo')) free = GiB;
      if (args[0]?.endsWith('/freeze-backend.mjs')) { sealed.push(phase); free = GiB - 1; }
      return output;
    };
    await assert.rejects(runUpdate(['local-stage', '--cache-dir', fixture.cache], options), new RegExp('Insufficient space.*' + phase));
    assert.deepEqual(sealed, phase === 'seal' ? [] : ['publish']);
    await assert.rejects(fs.stat(fixture.directory), { code: 'ENOENT' });
  }
});

test('public stage and sync deliver the verified bytes and release the revision lock while recursive removal is blocked', cleanupOptions, async t => {
  let builds = 0, installations = 0;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const installing = Promise.withResolvers(), finishInstall = Promise.withResolvers();
  t.after(() => { release.resolve(); finishInstall.resolve(); });
  const fixture = await finalizationFixture(t, {
    build: () => { builds++; },
    cleanup: async (_options, tree) => { entered.resolve(tree); await release.promise; },
    native: async command => {
      if (command.includes('install')) { installations++; installing.resolve(); await finishInstall.promise; }
      return { command };
    },
  });
  let removing;
  const options = { ...fixtureOptions(fixture), scheduleCleanup: async base => {
    removing ??= localCleanup(base, { run: fixture.run });
    await entered.promise;
  } };
  const staging = runUpdate(['local-stage', '--cache-dir', fixture.cache], options);
  await installing.promise;
  assert.equal((await pending(fixture.cache)).jobs[0].state, 'removing');
  const sync = await runUpdate(['local-sync', '--cache-dir', fixture.cache], options);
  assert.deepEqual(sync.command, ['runtime', 'update', 'prepare', fixture.directory]);
  finishInstall.resolve();
  assert.deepEqual((await staging).command, ['backend', 'install', fixture.directory]);
  assert.equal(builds, 1); assert.equal(installations, 1);
  await verifyRuntimeArtifact(fixture.directory);
  const concurrent = await localCleanup(fixture.cache, { run: fixture.run });
  assert.equal(concurrent.busy, true);
  release.resolve();
  assert.equal((await removing).jobs[0].state, 'cleaned');
});

test('partial removal and an expired deadline retain a separate cleanup receipt and retry without another build or install', cleanupOptions, async t => {
  let builds = 0, calls = 0, removals = 0;
  const fixture = await finalizationFixture(t, {
    build: () => { builds++; },
    native: () => ({ installed: ++calls }),
    cleanup: async ({ timeoutMs }, tree) => {
      assert.equal(timeoutMs, 30 * 60_000);
      if (++removals === 1) { await fs.rm(path.join(tree, 'source'), { recursive: true }); throw Error('native timeout after ' + timeoutMs + 'ms'); }
    },
  });
  const options = fixtureOptions(fixture), cleanup = ['local-cleanup', '--cache-dir', fixture.cache];
  assert.deepEqual(await runUpdate(['local-stage', '--cache-dir', fixture.cache], options), { installed: 1 });
  await assert.rejects(runUpdate(cleanup, options), /still require cleanup/);
  const failed = (await runUpdate([...cleanup, '--status'], options)).jobs[0];
  assert.equal(failed.state, 'failed'); assert.equal(failed.attempts, 1); assert.match(failed.error, /1800000ms/);
  assert.equal((await verifyRuntimeArtifact(fixture.directory)).sha256.length, 64);
  const retried = (await runUpdate(cleanup, options)).jobs[0];
  assert.equal(retried.state, 'cleaned'); assert.equal(retried.id, failed.id); assert.equal(retried.attempts, 2);
  await runUpdate(cleanup, options);
  assert.equal(builds, 1); assert.equal(calls, 1); assert.equal(removals, 2);
});

test('a live producer is never collected and an interrupted worker can resume from its receipt', cleanupOptions, async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const fixture = await finalizationFixture(t, { build: async () => { entered.resolve(); await release.promise; } });
  const building = withLocalRuntime(process.cwd(), fixture.cache, fixture.run, () => {}, async () => 'staged', defer);
  await entered.promise;
  const active = (await runUpdate(['local-cleanup', '--cache-dir', fixture.cache], fixtureOptions(fixture))).jobs[0];
  assert.equal(active.state, 'building'); assert.equal(active.attempts, 0);
  release.resolve(); assert.equal(await building, 'staged');
  const file = path.join(fixture.cache, '.runtime-workspaces', active.id, 'job.json');
  await fs.writeFile(file, JSON.stringify({ ...active, state: 'removing', attempts: 1 }));
  const retry = (await localCleanup(fixture.cache, { run: fixture.run })).jobs[0];
  assert.equal(retry.state, 'cleaned'); assert.equal(retry.attempts, 2);
});

test('a cache hit recovers a dead producer and confirms a completed native removal after a worker crash', cleanupOptions, async t => {
  let builds = 0, removals = 0;
  const fixture = await finalizationFixture(t, { build: () => { builds++; }, cleanup: () => { removals++; } });
  const options = fixtureOptions(fixture), stage = ['local-stage', '--cache-dir', fixture.cache];
  await runUpdate(stage, options);
  const [job] = (await pending(fixture.cache)).jobs;
  const file = path.join(fixture.cache, '.runtime-workspaces', job.id, 'job.json');
  await fs.writeFile(file, JSON.stringify({ ...job, state: 'building' }));
  let draining;
  await runUpdate(stage, { ...options, scheduleCleanup: base => { draining = localCleanup(base, { run: fixture.run }); } });
  assert.equal((await draining).jobs[0].state, 'cleaned');
  await fs.writeFile(file, JSON.stringify({ ...job, state: 'removing', attempts: 1 }));
  assert.equal((await localCleanup(fixture.cache, { run: fixture.run })).jobs[0].state, 'cleaned');
  assert.equal(builds, 1); assert.equal(removals, 1);
});

test('cleanup refuses a substituted tree and leaves unrelated, unregistered and legacy files untouched', cleanupOptions, async t => {
  const fixture = await finalizationFixture(t);
  await withLocalRuntime(process.cwd(), fixture.cache, fixture.run, () => {}, async () => 'staged', defer);
  const [job] = (await pending(fixture.cache)).jobs;
  const tree = path.join(fixture.cache, '.runtime-workspaces', job.id, 'tree'), original = tree + '-held';
  const legacy = path.join(fixture.cache, '.build-existing');
  await fs.mkdir(legacy); await fs.writeFile(path.join(legacy, 'keep'), 'retained');
  await fs.rename(tree, original); await fs.symlink(legacy, tree);
  assert.equal((await localCleanup(fixture.cache, { run: fixture.run })).jobs[0].state, 'failed');
  assert.equal(await fs.readFile(path.join(legacy, 'keep'), 'utf8'), 'retained');
  await fs.unlink(tree); await fs.mkdir(tree);
  assert.match((await localCleanup(fixture.cache, { run: fixture.run })).jobs[0].error, /replaced/);
  await fs.rmdir(tree); await fs.rename(original, tree);
  assert.equal((await localCleanup(fixture.cache, { run: fixture.run })).jobs[0].state, 'cleaned');
  assert.equal(await fs.readFile(path.join(legacy, 'keep'), 'utf8'), 'retained');
  await verifyRuntimeArtifact(fixture.directory);
});

test('public status reports an invalid receipt while another registered checkout can still be reclaimed', cleanupOptions, async t => {
  const fixture = await finalizationFixture(t);
  await runUpdate(['local-stage', '--cache-dir', fixture.cache], fixtureOptions(fixture));
  const [job] = (await pending(fixture.cache)).jobs;
  const invalid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const directory = path.join(fixture.cache, '.runtime-workspaces', invalid);
  await fs.mkdir(directory, { mode: 0o700 });
  await fs.writeFile(path.join(directory, 'job.json'), '{', { mode: 0o600 });
  await fs.mkdir(path.join(directory, 'tree'));
  const args = ['local-cleanup', '--cache-dir', fixture.cache], options = fixtureOptions(fixture);
  await assert.rejects(runUpdate(args, options), /still require cleanup/);
  const status = await runUpdate([...args, '--status'], options);
  assert.equal(status.jobs.find(record => record.id === job.id).state, 'cleaned');
  assert.equal(status.jobs.find(record => record.id === invalid).state, 'invalid');
  assert((await fs.stat(path.join(directory, 'tree'))).isDirectory());
});

test('delivery, build and cancellation keep their own outcome when cleanup is a separate job', cleanupOptions, async t => {
  const fixture = await finalizationFixture(t);
  await assert.rejects(withLocalRuntime(process.cwd(), fixture.cache, fixture.run, () => {}, async () => { throw Error('installation rejected'); }, defer), /installation rejected/);
  const controller = new AbortController();
  await assert.rejects(within({ signal: controller.signal }, () => withLocalRuntime(process.cwd(), fixture.cache, fixture.run, () => {}, async (_dist, signal) => {
    assert.equal(signal, controller.signal); controller.abort(Error('operator cancelled')); return 'unobserved';
  }, defer)), /operator cancelled/);
  const broken = await finalizationFixture(t, { build: () => { throw Error('build rejected'); } });
  await assert.rejects(withLocalRuntime(process.cwd(), broken.cache, broken.run, () => {}, async () => assert.fail('unbuilt runtime'), defer), /build rejected/);
  assert.equal((await pending(broken.cache)).jobs[0].state, 'queued');
  await assert.rejects(fs.stat(broken.directory), { code: 'ENOENT' });
});

test('blocking activation still refuses a failed cleanup while stage reports an unavailable worker separately', cleanupOptions, async t => {
  const fixture = await finalizationFixture(t, { cleanup: async () => { throw Error('native permission failure'); } });
  await assert.rejects(withLocalRuntime(process.cwd(), fixture.cache, fixture.run, () => {}, async () => assert.fail('activation must wait')), /native permission failure/);
  const calls = []; const clean = await finalizationFixture(t);
  const stage = await withLocalRuntime(process.cwd(), clean.cache, clean.run, message => calls.push(message), async () => 'staged',
    { deferCleanup: true, schedule: async () => { throw Error('worker unavailable'); } });
  assert.equal(stage, 'staged'); assert(calls.some(message => message.includes('worker unavailable')));
  assert.equal((await pending(clean.cache)).jobs[0].state, 'queued');
});

test('the independent worker reclaims a registered checkout after the staging process returns', cleanupOptions, async t => {
  const fixture = await finalizationFixture(t);
  await withLocalRuntime(process.cwd(), fixture.cache, fixture.run, () => {}, async () => 'staged', defer);
  const [job] = (await pending(fixture.cache)).jobs;
  await scheduleLocalCleanup(fixture.cache, job.id);
  const until = Date.now() + 20_000;
  while (!(await pending(fixture.cache)).jobs.some(job => job.state === 'cleaned')) {
    if (Date.now() >= until) assert.fail('independent worker did not finish');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await verifyRuntimeArtifact(fixture.directory);
});

async function collectorFixture(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-collector-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const cache = path.join(home, 'cache');
  const put = async (name, row) => {
    const file = path.join(home, name);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, JSON.stringify(row), { mode: 0o600 });
  };
  const artifact = 'a'.repeat(64);
  const plan = { protocol: 1, instance: home, before: { scope: 'user' }, target: { artifact, commit: 'b'.repeat(40) } };
  const review = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  const receipt = { protocol: 1, phase: 'accepted', digest: review, plan, acceptance: {
    ownerId: 'active', backend: artifact, owner: artifact, guardian: artifact } };
  const grant = epoch => put('execution/controller.json', { protocol: 1,
    owner: { id: 'active', pid: 123, startedAt: new Date(0).toISOString() },
    grant: { ownerId: 'active', controllerId: 'controller', epoch } });
  await grant(1);
  await put('runtime/local-updates/current.json', receipt);
  const schedule = callback => queueAcceptedCleanup(home, receipt, review, cache, undefined, callback);
  const commands = [];
  const run = async (root, program, args) => {
    commands.push(program);
    if (program === 'git') return args[0] === 'branch' ? 'main' : path.join(root, '.git');
    assert.equal(program, 'omnitron');
    assert.deepEqual(args, ['--json', 'status']);
    return JSON.stringify({ ok: true, data: { execution: { phase: 'active', owner: { id: 'active' },
      connection: { status: 'connected' }, observedAgeMs: 1 } } });
  };
  return { home, cache, put, grant, receipt, schedule, run, commands };
}

test('automatic cleanup status reads legacy counters and only complete public retention summaries', cleanupOptions, async t => {
  const { home, put, receipt } = await collectorFixture(t);
  const legacy = { state: 'complete', retired: 1, protected: 2 };
  const show = async extra => {
    await put('runtime/accepted-cleanup.json', { protocol: 1, id: randomUUID(), queuedAt: Date.now(),
      review: receipt.digest, state: 'complete', installed: { ...legacy, ...extra } });
    return (await acceptedCleanupStatus(home)).installed;
  };
  assert.deepEqual(await show({}), legacy);
  const policy = { keepNewest: 5, minAgeDays: 7 };
  const reasons = { current: 1, previous: 1, newest: 2, recent: 2 };
  assert.deepEqual(await show({ policy: { ...policy, path: home }, reasons, private: home }),
    { ...legacy, policy, reasons });
  for (const invalid of [{ [home]: 1 }, { [receipt.digest]: 1 }, { newest: 3 }, { recent: -1 },
    { current: '1' }, { inUse: 0.5 }, { constructor: 1 }])
    assert.deepEqual(await show({ policy, reasons: { ...reasons, ...invalid } }), legacy);
  assert.deepEqual(await show({ policy, reasons: { recent: 1 } }), legacy);
  assert.deepEqual(await show({ policy: { ...policy, minAgeDays: home }, reasons }), legacy);
});

test('the acceptance handoff does not wait for a scan or invoke an operator', cleanupOptions, async t => {
  const { home, cache, schedule, run, commands } = await collectorFixture(t);
  const queue = path.join(cache, '.runtime-workspaces');
  await fs.mkdir(queue, { recursive: true, mode: 0o700 });
  for (let n = 0; n < 40; n++)
    await fs.mkdir(path.join(home, 'runtime/releases', n.toString(16).padStart(64, '0')), { recursive: true, mode: 0o700 });
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const readdir = fs.readdir;
  let scans = 0;
  t.mock.method(fs, 'readdir', async (file, ...args) => {
    if (file === queue || file === path.join(home, 'runtime/releases')) {
      scans++;
      entered.resolve();
      await resume.promise;
    }
    return readdir(file, ...args);
  });
  let scheduled;
  const job = await schedule((id, base) => { scheduled = { id, base }; });
  assert.deepEqual(scheduled, { id: job.id, base: cache });
  assert.equal(job.state, 'queued');
  assert.equal(scans, 0);
  assert.deepEqual(commands, []);
  const worker = collectAccepted(home, job.id, cache, run);
  await Promise.race([entered.promise, worker.then(() => assert.fail('no scan'))]);
  try {
    assert.deepEqual(commands, ['git', 'git', 'omnitron']);
    assert.equal((await acceptedCleanupStatus(home)).state, 'started');
    assert.equal(await collectAccepted(home, job.id, cache, run), undefined);
  } finally { resume.resolve(); }
  const result = await worker;
  assert.equal(result.cache.state, 'complete');
  assert.equal(result.installed.state, 'deferred'); // no real registry
  assert.equal((await acceptedCleanupStatus(home)).state, 'deferred');
  assert.deepEqual(commands, ['git', 'git', 'omnitron']);
});

test('the worker refuses a changed grant, cache, receipt or live owner before collection', cleanupOptions, async t => {
  for (const change of ['grant', 'cache', 'receipt', 'live']) {
    const { home, cache, grant, put, receipt, schedule, run, commands } = await collectorFixture(t);
    const queued = await schedule(() => {});
    if (change === 'grant') await grant(2);
    if (change === 'receipt') await put('runtime/local-updates/current.json', { ...receipt, updatedAt: 'later' });
    const call = (root, program, args) => change === 'live' && program === 'omnitron'
      ? JSON.stringify({ ok: true, data: { execution: { phase: 'active', owner: { id: 'changed' },
        connection: { status: 'connected' }, observedAgeMs: 1 } } }) : run(root, program, args);
    const result = await collectAccepted(home, queued.id, change === 'cache' ? cache + '-new' : cache, call);
    assert.equal(result.reason, 'acceptance-unconfirmed');
    assert.deepEqual(commands, change === 'live' ? ['git', 'git'] : []);
    assert.equal((await acceptedCleanupStatus(home)).state, 'deferred');
  }
});

test('a superseded or unavailable worker cannot report success or replay an update', cleanupOptions, async t => {
  const { home, cache, schedule, run, commands } = await collectorFixture(t);
  const old = await schedule(() => {});
  const failed = await schedule(() => { throw Error('private process details'); });
  assert.equal(failed.state, 'deferred');
  assert.equal(await collectAccepted(home, old.id, cache, run), undefined);
  const latest = await acceptedCleanupStatus(home);
  assert.equal(latest.state, 'deferred');
  assert.notEqual(latest.id, old.id);
  assert.doesNotMatch(JSON.stringify(latest), /private|pin|ownerId/);
  assert.deepEqual(commands, []);
});

test('the independent acceptance worker observes a replaced receipt without issuing commands', cleanupOptions, async t => {
  const { home, put, receipt, schedule } = await collectorFixture(t);
  t.mock.property(process, 'env', { ...process.env, OMNITRON_HOME: home });
  const queued = await schedule(async (id, cache) => {
    await put('runtime/local-updates/current.json', { ...receipt, phase: 'stopping' });
    await scheduleAcceptedCleanup(id, cache);
  });
  assert.equal(queued.state, 'queued');
  const until = Date.now() + 20_000;
  while ((await acceptedCleanupStatus(home)).state !== 'deferred') {
    if (Date.now() >= until) assert.fail('independent acceptance worker did not finish');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const final = await acceptedCleanupStatus(home);
  assert.equal(final.id, queued.id);
  assert.equal(final.cache, undefined);
  assert.equal(final.installed, undefined);
});
