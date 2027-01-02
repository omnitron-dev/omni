import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { RedisHealthIndicator } from '@omnitron-dev/titan-health';
import { register } from 'tsx/esm/api';
const loader = register({ namespace: 'runtime-update-test' });
const { runRuntimeUpdate, readRuntimeUpdateReceipt, readPreparedRuntimeUpdate, runtimeUpdateHealthRegression } = await loader.import('../../src/daemon/runtime-update.ts', import.meta.url);
const { reviewRuntimeInfrastructure, assertRetiringOwnerExited, assertLocalIdle, assertLocalReview, assertReviewedBoot, assertSameSavedSelection, registeredStackInventory, assertRegistryScope, assertRegistryInventory, assertRegistryServing, inspectRegistryGroup, assertLocalServiceTargets, assertRetainedRuntimeInfrastructure, assertRollbackStackScope, withServingRollbackAdmission, readRuntimeWatches } = await loader.import('../../src/daemon/runtime-update-host.ts', import.meta.url);
const { readRetiringRuntimeProcesses } = await loader.import('../../src/daemon/runtime-update-processes.ts', import.meta.url);
const { assertReviewableBackendActivity, retainReviewedBackups } = await loader.import('../../src/shared/backup-admission.ts', import.meta.url);
const { observeRuntimeUntil, RuntimeObservationPending, RuntimeObservationTimeout, RuntimeObservationUnconfirmed } = await loader.import('../../src/daemon/runtime-observation.ts', import.meta.url);
import { BACKEND_ACTIVITY_COUNTERS } from '../../src/shared/dto/backend.ts';

test('local and standalone fleet review distinguish missing, invalid and active operations', () => {
  const portable = runInNewContext('(' + assertReviewableBackendActivity.toString() + ')');
  for (const review of [assertReviewableBackendActivity, portable]) {
    const counters = Object.fromEntries(BACKEND_ACTIVITY_COUNTERS.map(name => [name, 0]));
    assert.throws(() => review(counters, BACKEND_ACTIVITY_COUNTERS), /omitted required activity counters: backupOperations$/);
    assert.throws(() => review({ ...counters, backupOperations: -1 }, BACKEND_ACTIVITY_COUNTERS), /invalid activity counter: backupOperations$/);
    assert.throws(() => review({ ...counters, backupOperations: 1, kernelRollouts: 2 }, BACKEND_ACTIVITY_COUNTERS), /active: kernelRollouts=2$/);
    assert.throws(() => review({ ...counters, backupOperations: 0, releasePreparations: 1 }, BACKEND_ACTIVITY_COUNTERS),
      /active: releasePreparations=1$/);
    assert.doesNotThrow(() => review({ ...counters, backupOperations: 1 }, BACKEND_ACTIVITY_COUNTERS));
  }
});

test('only boots with the exact native admission and unchanged desired state', () => {
  const reviewed = 'a'.repeat(64);
  const stack = { project: 'example', stack: 'dev', enabled: true, infrastructureMode: 'preserve', infrastructureReview: reviewed };
  assert.doesNotThrow(() => assertReviewedBoot(stack, reviewed));
  for (const change of [{ enabled: false }, { infrastructureMode: 'reconcile' }, { infrastructureReview: null }, { infrastructureReview: 'b'.repeat(64) }]) {
    assert.throws(() => assertReviewedBoot({ ...stack, ...change }, reviewed), /cannot prove/);
  }
});

test('rollback scope admits partial startup and refuses a new stack, application, binding or changed release', () => {
  const scope = { project: 'library', stack: 'dev' };
  const selection = { kind: 'release', id: 'v1', manifestSha256: 'a'.repeat(64) };
  const app = name => ({ handleKey: 'library/dev/' + name });
  const stack = { ...scope, enabled: true, path: '/fixture/library', runtimeScope: scope, selection,
    apps: [app('one'), app('two')], status: 'running' };
  const plan = { stacks: [{ ...stack, savedSelection: selection }] };
  const partial = { targets: [{ ...stack, apps: [app('one')], status: 'degraded' }], excluded: [] };
  assert.doesNotThrow(() => assertRollbackStackScope(plan, partial));
  assert.doesNotThrow(() => assertRollbackStackScope({ stacks: [] }, { targets: [], excluded: [{ ...scope, reason: 'disabled' }] }));
  assert.throws(() => assertRollbackStackScope({ stacks: [] }, partial), /membership changed/);
  for (const change of [{ path: '/other' }, { runtimeScope: { project: 'other', stack: 'dev' } },
    { apps: [app('new')] }, { selection: { ...selection, id: 'v2' } }])
    assert.throws(() => assertRollbackStackScope(plan, { targets: [{ ...partial.targets[0], ...change }], excluded: [] }));
  const savedStart = 'b'.repeat(64), currentStart = 'c'.repeat(64);
  const renewal = { stacks: [{ ...plan.stacks[0], infrastructureMode: 'preserve', infrastructureReview: savedStart,
    startReview: currentStart, preservationRenewal: { savedStart, currentStart } }] };
  const rollback = (infrastructureReview, infrastructureMode = 'preserve') =>
    assertRollbackStackScope(renewal, { targets: [{ ...partial.targets[0], infrastructureMode, infrastructureReview }], excluded: [] });
  for (const receipt of [savedStart, currentStart]) assert.doesNotThrow(() => rollback(receipt));
  for (const receipt of [null, 'd'.repeat(64)]) assert.throws(() => rollback(receipt), /Preservation authority changed/);
  assert.throws(() => rollback(savedStart, 'reconcile'), /Preservation authority changed/);
});

test('live rollback needs a private hold even with an empty plan and releases its exact attempt if native stop fails', async () => {
  const calls = [];
  const service = {
    runtimeRollbackHold: async input => { calls.push(['hold', input]); },
    runtimeRollbackRelease: async input => { calls.push(['release', input]); },
  };
  const stop = async () => { calls.push(['stop']); throw Error('Native stop failed'); };
  const digest = 'a'.repeat(64);
  await assert.rejects(withServingRollbackAdmission(service, undefined, digest, stop), /cannot hold the reviewed application inventory/);
  assert.deepEqual(calls, []);
  await assert.rejects(withServingRollbackAdmission(service, 1, digest, stop), /Native stop failed/);
  assert.deepEqual(calls.map(([name]) => name), ['hold', 'stop', 'release']);
  assert.equal(calls[0][1].callerPid, process.pid);
  assert.deepEqual(calls[2][1], { digest, attempt: calls[0][1].attempt });
});

test('a stale saved preserve review identifies both digests even with a capable restoring controller', () => {
  const saved = 'a'.repeat(64), current = 'b'.repeat(64);
  const stack = { project: 'example', stack: 'dev', enabled: true, infrastructureMode: 'preserve', infrastructureReview: saved };
  assert.throws(() => assertReviewedBoot(stack, current, 1), (error) => {
    assert.match(error.message, new RegExp('Saved preserve review ' + saved));
    assert.match(error.message, new RegExp('Current retained launch and infrastructure review ' + current));
    assert.match(error.message, /--dry-run --infrastructure preserve/);
    return true;
  });
  assert.doesNotThrow(() => assertReviewedBoot(stack, saved, 1));
});

test('one-shot admission requires a capable restoring controller and preserves native service and boot policy scope', () => {
  const digest = 'a'.repeat(64);
  const stack = { project: 'example', stack: 'dev', enabled: true, infrastructureMode: 'reconcile', infrastructureReview: null };
  for (const protocol of [undefined, 2])
    assert.throws(() => assertReviewedBoot(stack, digest, protocol), /restoring controller/);
  const protocol = 1;
  assert.doesNotThrow(() => assertReviewedBoot(stack, digest, protocol));
  for (const change of [{ enabled: false }, { infrastructureMode: 'preserve' }, { infrastructureReview: 'b'.repeat(64) }])
    assert.throws(() => assertReviewedBoot({ ...stack, ...change }, digest, protocol), /cannot prove/);
  const roles = { scope: 'user', owner: { label: 'dev.omnitron.owner' }, backend: { label: 'dev.omnitron.daemon' } };
  assert.doesNotThrow(() => assertLocalServiceTargets(roles));
  for (const changed of [null, { ...roles, scope: 'system' }, { ...roles, owner: { label: 'dev.omnitron.fixture.owner' } },
    { ...roles, backend: { label: 'dev.omnitron.fixture.backend' } }]) assert.throws(() => assertLocalServiceTargets(changed), /standard Omnitron/);
});

test('acceptance checks the same complete saved release even if the effective review still resolves to it', () => {
  const release = { kind: 'release', id: 'first', manifestSha256: 'a'.repeat(64) };
  const unreported = { kind: 'unreported' };
  const pinned = { project: 'example', stack: 'prod', selection: release, savedSelection: release };
  assert.doesNotThrow(() => assertSameSavedSelection(pinned, { selection: { ...release } }));
  for (const changed of [unreported, { kind: 'working-tree' }, { ...release, id: 'second' }, { ...release, manifestSha256: 'b'.repeat(64) }])
    assert.throws(() => assertSameSavedSelection(pinned, { selection: changed }), /Saved launch selection changed/);
  assert.throws(() => assertSameSavedSelection({ ...pinned, savedSelection: undefined }, { selection: release }), /no saved launch selection/);
  const inferred = { ...pinned, savedSelection: unreported };
  assert.doesNotThrow(() => assertSameSavedSelection(inferred, { selection: unreported }));
  assert.throws(() => assertSameSavedSelection(inferred, { selection: release }), /Saved launch selection changed/);
});

test('retained containers are verified against native identity when disabled stacks have no boot declarations', () => {
  const expected = { database: 'control', containers: [{ name: 'retained-postgres', id: 'first' }, { name: 'retained-redis', id: 'second' }] };
  const native = expected.containers.map(({ name, id }) => ({ name, containerId: id }));
  const boot = { ...expected, containers: [] };
  assert.doesNotThrow(() => assertRetainedRuntimeInfrastructure(expected, boot, native));
  assert.doesNotThrow(() => assertRetainedRuntimeInfrastructure(expected, expected, [...native, { name: 'independent', containerId: 'third' }]));
  assert.throws(() => assertRetainedRuntimeInfrastructure(expected, boot, native.slice(1)), /retained-postgres/);
  assert.throws(() => assertRetainedRuntimeInfrastructure(expected, boot, [{ ...native[0], containerId: 'replaced' }, native[1]]), /retained-postgres/);
  assert.throws(() => assertRetainedRuntimeInfrastructure(expected, { ...boot, database: 'replaced' }, native), /database identity/);
  assert.throws(() => assertRetainedRuntimeInfrastructure(expected, { ...boot, containers: [{ name: 'unreviewed', id: 'third' }] }, native), /Unreviewed/);
  assert.throws(() => assertRetainedRuntimeInfrastructure(expected, boot, [...native, native[0]]), /duplicate/);
});

const backup = {
  protocol: 1, id: '01234567-0000-4000-8000-000000000001', kind: 'backup', revision: 2, state: 'running',
  resources: [{ kind: 'database', name: 'fixture', project: 'sample', stack: 'dev' }], inputDigest: 'd'.repeat(64),
  createdAt: '2026-11-15T00:00:00Z', updatedAt: '2026-11-15T00:00:01Z',
  execution: { type: 'docker', operationId: '01234567-0000-4000-8000-000000000001', daemonId: 'fixture-daemon', id: 'owned-container' },
};

test('the reviewed backup may finish before apply without replacing its exact approved identity', async () => {
  const review = [structuredClone(backup)];
  assert.deepEqual(await retainReviewedBackups([backup], review, async () => assert.fail('active identity was already read')), review);
  for (const state of ['succeeded', 'failed', 'cancelled']) {
    const completed = { ...backup, state, revision: 4, updatedAt: '2026-11-15T00:00:02Z' };
    assert.deepEqual(await retainReviewedBackups([], review, async id => {
      assert.equal(id, backup.id);
      return completed;
    }), review, 'the stable review digest retains the original approval, not a substituted receipt');
  }
});

test('new attempts, unknown outcomes, changed intent and a different execution never inherit backup cancellation authority', async () => {
  const review = [backup];
  for (const current of [[{ ...backup, id: '01234567-0000-4000-8000-000000000002' }],
    [{ ...backup, revision: 3 }], [{ ...backup, state: 'unknown' }], [{ ...backup, kind: 'restore' }], [backup, backup]]) {
    await assert.rejects(retainReviewedBackups(current, review, async () => assert.fail('active state must be refused directly')));
  }
  const completed = { ...backup, state: 'succeeded', revision: 4 };
  for (const actual of [null, { ...completed, state: 'unknown' }, { ...completed, revision: 2 },
    { ...completed, inputDigest: 'e'.repeat(64) }, { ...completed, createdAt: '2026-11-15T00:00:02Z' },
    { ...completed, resources: [{ kind: 'database', name: 'another' }] },
    { ...completed, execution: { ...backup.execution, id: 'foreign-container' } }]) {
    await assert.rejects(retainReviewedBackups([], review, async () => actual), /completion is unconfirmed/);
  }
});

const native = ['darwin', 'linux'].includes(process.platform);
const previous = 'a'.repeat(64);
const target = 'b'.repeat(64);
const source = 'c'.repeat(40);

async function privateInstance(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'xec-local-sync-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

async function ownerGeneration(t, directory, artifact) {
  const worker = path.join(directory, 'fixture-worker.mjs');
  await fs.writeFile(worker, `import { randomUUID } from 'node:crypto';
const observation = { artifact: process.argv[2], generation: randomUUID(), pid: process.pid };
process.on('message', action => {
  if (action === 'observe') process.send(observation);
  if (action === 'stop') process.disconnect();
});
process.send(observation);`);
  const child = fork(worker, [artifact], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const closed = once(child, 'exit');
  const neverSpoke = closed.then(() => { throw Error('Private fixture exited before reporting its identity'); });
  let stopped = false;
  const stop = async () => {
    if (!stopped) {
      stopped = true;
      if (child.connected) child.send('stop');
      await closed;
    }
  };
  t.after(stop);
  const [identity] = await Promise.race([once(child, 'message'), neverSpoke]);
  async function observe() {
    assert.ok(child.connected, 'acceptance must inspect the current generation');
    const reply = once(child, 'message');
    child.send('observe');
    const [value] = await reply;
    return value;
  }
  return { identity, observe, stop };
}

function planFor(directory, identity) {
  return { protocol: 1, instance: directory,
    target: { artifact: target, commit: source },
    before: { backend: previous, owner: previous, guardian: previous, console: null, consoleCommit: null, scope: 'user',
      ownerPid: identity.pid, backendPid: identity.pid, guardianPid: identity.pid, ownerId: identity.generation,
      ownerLifetime: identity.generation, retiredPids: [], revision: 1 },
    stacks: [], infrastructure: [], backupOperations: [],
  };
}

async function validateFixtureRestore(plan) {
  assert.equal(plan.before.console, null);
  assert.equal(plan.before.consoleCommit, null);
}

test('shutdown retries the original live process and preserves unknown process evidence', () => {
  const boot = '7744830c-bbb2-489d-8375-5b5311d2f792';
  const previous = { ownerPid: 31, ownerLifetime: boot + ':100' };
  assert.throws(() => assertRetiringOwnerExited(previous, { state: 'alive', identity: boot + '/100' }),
    error => error instanceof RuntimeObservationPending && error.details.pid === 31);
  assert.throws(() => assertRetiringOwnerExited(previous, { state: 'unknown' }), RuntimeObservationUnconfirmed);
  assert.throws(() => assertRetiringOwnerExited(previous, { state: 'alive', identity: 'unverified' }), RuntimeObservationUnconfirmed);
  assertRetiringOwnerExited(previous, { state: 'alive', identity: boot + ':101' });
  assertRetiringOwnerExited(previous, { state: 'dead' });
});

test('restore polling distinguishes a pending certificate from unavailable ownership evidence', () => {
  const blockers = { ...Object.fromEntries(BACKEND_ACTIVITY_COUNTERS.map(name => [name, 0])), backupOperations: 0 };
  const execution = { mode: 'resident', phase: 'active', connection: { status: 'connected' },
    supervision: { type: 'independent' }, owner: { id: 'restored' }, epoch: 1, blockers };
  const status = recovery => ({ pid: 31, execution: { ...execution, recovery } });
  assert.throws(() => assertLocalIdle(status({ status: 'pending', reason: 'opening journal' })),
    error => error instanceof RuntimeObservationPending && error.details.pid === 31);
  assert.throws(() => assertLocalIdle(status({ status: 'unavailable', reason: 'wrong owner' })),
    error => error instanceof RuntimeObservationUnconfirmed && error.message === 'wrong owner');
  assertLocalIdle(status({ status: 'ready' }));
});

test('an in-flight operation must be clear before a review can stop the private instance', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  const plan = planFor(directory, { pid: process.pid, generation: 'fixture-owner' });
  const blockers = { ...Object.fromEntries(BACKEND_ACTIVITY_COUNTERS.map(name => [name, 0])), backupOperations: 0 };
  const status = { execution: { mode: 'resident', phase: 'active', connection: { status: 'connected' },
    supervision: { type: 'independent' }, owner: { id: plan.before.ownerId },
    epoch: 1, recovery: { status: 'ready' }, blockers } };
  const actions = {
    async prepare() {
      assertLocalIdle(status);
      return plan;
    },
    async stop() { assert.fail('a busy instance cannot be stopped'); },
    async start() { assert.fail('a busy instance cannot be started'); },
  };
  const config = { actions, directory, progress() {} };
  const { digest } = await runRuntimeUpdate({ ...config, operation: 'prepare' });
  assert.match(digest, /^[a-f0-9]{64}$/);
  blockers.backupOperations = 1;
  assert.doesNotThrow(() => assertLocalReview(status), 'read-only review is not shutdown admission');
  await assert.rejects(runRuntimeUpdate({ ...config, operation: 'apply', digest }), /backupOperations=1/);
  delete blockers.backupOperations;
  await assert.rejects(runRuntimeUpdate({ ...config, operation: 'apply', digest }), /omitted required activity counters: backupOperations$/);
  blockers.backupOperations = 0;
  assert.equal((await runRuntimeUpdate({ ...config, operation: 'prepare' })).digest, digest);
});

async function registryReaders(t, projects = ['site', 'site-api', 'jobs']) {
  const directory = await fs.realpath(await privateInstance(t));
  const owner = { instance: directory, ownerId: 'serving' };
  const reads = [];
  for (const project of projects) {
    const registeredPath = path.join(directory, project), stop = project + '-stop';
    await fs.mkdir(registeredPath);
    const registrySdk = { root: registeredPath, registeredPath, stop, revision: source };
    reads.push({ registeredPath, stop, stack: { project, stack: 'dev', registrySdk } });
  }
  return { directory, owner, reads };
}

function watchReader() {
  const registration = { name: 'sample/dev/http', directory: '/workspace/sample/src', generation: 'serving', definitionRevision: 0 };
  const app = { handleKey: registration.name, generation: registration.generation };
  const stacks = [{ apps: [app, { handleKey: 'sample/dev/static', generation: 'other' }] }];
  const view = { enabled: true, watching: true, apps: [registration] };
  const current = { name: registration.name, online: true, registration: { ...registration },
    build: { state: 'stable', attempt: 3, accepted: 3 }, receipt: null, sameBinding: false };
  const reader = {
    getWatchStatus: async () => structuredClone(view),
    inspectSourceWatch: async ({ name }) => {
      assert.equal(name, registration.name);
      return structuredClone(current);
    },
  };
  return { app, view, current, registration, reader, stacks,
    read: (expected, verify = true) => readRuntimeWatches(stacks, reader, verify, expected) };
}

test('runtime review carries only verified active watch coordinates through each registry phase', async t => {
  const { read, registration } = watchReader();
  const { reads, owner } = await registryReaders(t, ['sample']);
  owner.watches = await read();
  assert.deepEqual(owner.watches, [{ name: registration.name, directory: registration.directory }]);
  for (const phase of ['prepare', 'admit', 'shutdown', 'start', 'restore', 'accept']) {
    const verified = await inspectRegistryGroup(reads, phase, owner, async (_root, stack, _stop, _signal, actual) => {
      assert.deepEqual(actual.watches, owner.watches);
      return stack.registrySdk;
    }, () => {});
    assert.deepEqual(verified, [reads[0].stack.registrySdk]);
  }
});

test('runtime review rejects stale generations, unfinished builds and changed registrations after the SDK scan', async () => {
  for (const change of [
    r => { r.current.online = false; },
    r => { r.current.name = 'other'; },
    r => { r.current.registration = null; },
    r => { r.current.registration.directory = '/another'; },
    r => { r.current.registration.generation = 'later'; },
    r => { r.current.registration.definitionRevision = 1; r.registration.definitionRevision = 1; },
    r => { r.registration.directory = '/another'; r.current.registration.directory = '/another'; },
    r => { r.view.apps = []; },
    r => { r.view.apps.push(r.registration); },
    r => { r.view.enabled = false; },
    r => { r.app.generation = 'restarted'; },
    r => { r.current.build.state = 'failed'; },
    r => { r.current.build.accepted = 2; },
  ]) {
    const r = watchReader(), expected = await r.read();
    change(r);
    await assert.rejects(r.read(expected), /watch|publication/);
  }
  const r = watchReader(), expected = await r.read();
  r.current.build.state = 'pending';
  await assert.rejects(r.read(expected), RuntimeObservationPending);
  // Scope checks on an incomplete candidate must still permit a rollback.
  assert.deepEqual(await r.read(expected, false), expected);
});

test('missing or expired watch evidence cannot confirm a new owner or authorize rollback', async () => {
  for (const build of [undefined, { state: 'stable', attempt: 0, accepted: 0 },
    { state: 'stable', attempt: 1.25, accepted: 1.25 }, { state: 'stable', attempt: 1 },
    { state: 'unknown', attempt: 1, accepted: 1 }]) {
    const r = watchReader(), expected = await r.read();
    r.current.build = build;
    await assert.rejects(r.read(expected), RuntimeObservationUnconfirmed);
  }
  const { reader, stacks, current, view, registration } = watchReader();
  const controller = new AbortController();
  const expired = new RuntimeObservationTimeout('deadline', 100);
  view.apps.push({ ...registration, name: 'sample/dev/static', generation: 'other' });
  const calls = [];
  reader.inspectSourceWatch = async ({ name }) => {
    calls.push(name);
    controller.abort(expired);
    return current;
  };
  await assert.rejects(readRuntimeWatches(stacks, reader, true, undefined, controller.signal), expired);
  assert.deepEqual(calls, [registration.name]);
});

test('registry SDK checks overlap three projects and keep plan order after reversed completion', async t => {
  const { reads, owner } = await registryReaders(t);
  const entered = [], completed = [], lines = [];
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const proofs = await inspectRegistryGroup(reads, 'prepare', owner, async (root, stack, stop, signal, observed) => {
    assert.equal(root, stack.registrySdk.root);
    assert.equal(stop, stack.registrySdk.stop);
    assert.equal(observed, owner);
    entered.push(stack.project);
    if (stack.project === 'site') await first.promise;
    if (stack.project === 'site-api') { await second.promise; first.resolve(); }
    if (stack.project === 'jobs') second.resolve();
    completed.push(stack.project);
    return stack.project === 'site-api' ? undefined : stack.registrySdk;
  }, line => lines.push(line));
  assert.deepEqual(entered, ['site', 'site-api', 'jobs']);
  assert.deepEqual(completed, ['jobs', 'site-api', 'site']);
  assert.deepEqual(proofs, [reads[0].stack.registrySdk, undefined, reads[2].stack.registrySdk]);
  assert.match(lines.at(-1), /^Registry SDK review \(prepare\) elapsedMs=\d+$/);
});

test('registry SDK checks refill the third slot while two slower projects are still reading', async t => {
  const { reads, owner } = await registryReaders(t, ['site', 'site-api', 'jobs', 'worker']);
  const slow = Promise.withResolvers(), last = Promise.withResolvers();
  let active = 0, peak = 0;
  const finished = [];
  const result = inspectRegistryGroup(reads, 'admit', owner, async (root, stack) => {
    peak = Math.max(peak, ++active);
    if (stack.project === 'site' || stack.project === 'site-api') await slow.promise;
    if (stack.project === 'jobs') await fs.realpath(root);
    if (stack.project === 'worker') last.resolve();
    finished.push(stack.project);
    active--;
    return stack.registrySdk;
  }, () => {});
  const timeout = new AbortController();
  try {
    await Promise.race([last.promise, result, delay(2000, null, { signal: timeout.signal })]);
    assert.deepEqual(finished, ['jobs', 'worker']);
  } finally {
    timeout.abort();
    slow.resolve();
    await result;
  }
  assert.equal(peak, 3);
  assert.deepEqual(await result, reads.map(read => read.stack.registrySdk));
});

test('registry SDK checks serialize physical aliases, nested roots and stacks of one project', async t => {
  const { reads, owner } = await registryReaders(t);
  const [first, second] = reads;
  const alias = path.join(owner.instance, 'alias'), nested = path.join(first.registeredPath, 'nested');
  await fs.symlink(first.registeredPath, alias, 'dir');
  await fs.mkdir(nested);
  for (const pair of [[first, { ...second, registeredPath: alias }], [{ ...second, registeredPath: nested }, first],
    [first, { ...second, stack: { ...second.stack, project: first.stack.project, stack: 'other' } }]]) {
    let active = 0;
    const proofs = await inspectRegistryGroup(pair, 'prepare', owner, async root => {
      assert.equal(++active, 1);
      const physical = await fs.realpath(root);
      active--;
      return { root: physical };
    }, () => {});
    assert.equal(proofs.length, 2);
  }
});

test('registry SDK checks refuse a moved alias while the other project finishes', async t => {
  const { reads, owner } = await registryReaders(t);
  const alias = path.join(owner.instance, 'alias');
  await fs.symlink(reads[0].registeredPath, alias, 'dir');
  reads[0].registeredPath = alias;
  reads[0].stack.registrySdk.registeredPath = alias;
  await assert.rejects(inspectRegistryGroup(reads, 'start', owner, async (root, stack) => {
    if (root === reads[1].registeredPath) {
      await fs.unlink(alias);
      await fs.symlink(root, alias, 'dir');
    }
    return stack.registrySdk;
  }, () => {}), /Registered project changed/);
});

test('registry SDK checks refuse a queued alias redirected into a peer before reading it', async t => {
  const { reads, owner } = await registryReaders(t, ['site', 'site-api', 'jobs', 'worker']);
  const queued = reads[3];
  const alias = path.join(owner.instance, 'queued');
  await fs.symlink(queued.registeredPath, alias, 'dir');
  queued.registeredPath = alias;
  queued.stack.registrySdk.registeredPath = alias;
  const entered = [];
  const moved = Promise.withResolvers();
  await assert.rejects(inspectRegistryGroup(reads, 'restore', owner, async (root, stack) => {
    entered.push(stack.project);
    if (stack.project === 'jobs') {
      try {
        await fs.unlink(alias);
        await fs.symlink(root, alias, 'dir');
      } finally { moved.resolve(); }
    } else await moved.promise;
    return stack.registrySdk;
  }, () => {}), /Registered project changed/);
  assert.deepEqual(entered, ['site', 'site-api', 'jobs']);
});

test('registry SDK checks drain both slower peers on failure or cancellation and issue no further reads', async t => {
  const { reads, owner } = await registryReaders(t, ['site', 'site-api', 'jobs', 'worker']);
  for (const cancel of [false, true]) {
    const controller = new AbortController(), failed = Error('SDK check failed');
    const entered = [];
    const release = Promise.withResolvers(), third = Promise.withResolvers();
    let finished = false;
    const check = () => inspectRegistryGroup(reads, 'accept', owner, async (_root, stack, _stop, signal) => {
      assert.equal(signal, controller.signal);
      entered.push(stack.project);
      if (stack.project === 'site' || stack.project === 'site-api') {
        await release.promise;
        return stack.registrySdk;
      }
      third.resolve();
      if (cancel) controller.abort(failed);
      else throw failed;
      return stack.registrySdk;
    }, () => {}, controller.signal);
    const result = assert.rejects(check().finally(() => { finished = true; }), error => error === failed);
    try {
      await Promise.race([third.promise, result]);
      await delay(0);
      assert.equal(finished, false);
    } finally { release.resolve(); }
    await result;
    if (cancel) await assert.rejects(check(), error => error === failed);
    assert.deepEqual(entered, ['site', 'site-api', 'jobs']);
  }
});

test('registry SDK checks read all three projects again after admission and refuse shutdown on drift', { skip: !native }, async t => {
  const { directory, reads, owner } = await registryReaders(t);
  const plan = planFor(directory, { pid: process.pid, generation: owner.ownerId });
  const events = [];
  const verify = phase => inspectRegistryGroup(reads, phase, owner, async (root, stack) => {
    events.push(phase + ':' + stack.project);
    const revision = await fs.readFile(path.join(root, 'revision'), 'utf8');
    return { ...stack.registrySdk, revision };
  }, () => {});
  for (const { registeredPath, stack } of reads) {
    await fs.writeFile(path.join(registeredPath, 'revision'), source);
    plan.stacks.push({ ...stack, apps: [{ handleKey: stack.project + '/dev/api', generation: 'one', status: 'online', health: 'healthy' }] });
  }
  const actions = {
    async prepare() { return plan; },
    async admit() {
      await verify('admit');
      await fs.writeFile(path.join(reads[2].registeredPath, 'revision'), 'changed');
    },
    async validateStop() { await verify('shutdown'); },
    async releaseAdmission() { events.push('release'); },
    async stop() { assert.fail('never stop a changed installation'); },
  };
  const { digest } = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'apply', digest }), /Registry SDK evidence changed/);
  assert.deepEqual(events, ['admit:site', 'admit:site-api', 'admit:jobs', 'shutdown:site', 'shutdown:site-api', 'shutdown:jobs', 'release']);
});

test('registry review reports the phase and exact drift without disclosing compared values', () => {
  const active = { name: 'web', handleKey: 'sample/dev/web', pid: 10, generation: 'original', health: 'healthy', status: 'online', release: null };
  const target = { project: 'sample', stack: 'dev', status: 'running', apps: [active], path: '/private/checkout' };
  const before = { ownerId: 'owner', targets: [target], excluded: [] };
  const changed = (after, field) => {
    assert.throws(() => assertRegistryInventory('shutdown', before, { ...before, ...after }),
      error => error.message.includes('(shutdown)') && error.message.endsWith(field) && !error.message.includes('private'));
  };
  assert.doesNotThrow(() => assertRegistryInventory('admit', before, structuredClone(before)));
  changed({ ownerId: 'private-owner' }, 'owner');
  changed({ excluded: [{ project: 'private' }] }, 'excluded stacks');
  changed({ targets: [] }, 'stack membership');
  changed({ targets: [{ ...target, status: 'degraded' }] }, '["sample","dev"] status');
  changed({ targets: [{ ...target, path: '/private/replaced' }] }, '["sample","dev"] path');
  changed({ targets: [{ ...target, apps: [] }] }, 'application membership');
  for (const [patch, expected] of [
    [{ generation: 'private-token', pid: 22, health: 'unknown' }, 'generation, pid, health'],
    [{ health: 'degraded' }, 'health'], [{ release: 'private-release' }, 'release'],
    [{ unexpected: 'private-future-field' }, 'metadata'],
  ]) changed({ targets: [{ ...target, apps: [{ ...active, ...patch }] }] }, 'application "web" ' + expected);
});

test('registry admission rejects a moved application and a degraded stack before scanning the SDK', () => {
  const app = { handleKey: 'sample/dev/app', generation: 'one', pid: null, status: 'online', health: 'healthy', release: null };
  const prior = { project: 'sample', stack: 'dev', status: 'running', apps: [app] };
  assert.doesNotThrow(() => assertRegistryServing(prior, structuredClone(prior), 'admit'));
  assert.throws(() => assertRegistryServing(prior, { ...prior, status: 'degraded' }, 'admit'), /not running/);
  assert.throws(() => assertRegistryServing(prior, { ...prior, apps: [] }, 'admit'), /membership/);
  for (const patch of [{ handleKey: 'other' }, { pid: 100 }, { generation: null }, { generation: 'two' }, { release: {} }])
    assert.throws(() => assertRegistryServing(prior, { ...prior, apps: [{ ...app, ...patch }] }, 'admit'), /identity/);
  for (const patch of [{ status: 'stopped' }, { health: 'unknown' }, { health: 'degraded' }])
    assert.throws(() => assertRegistryServing(prior, { ...prior, apps: [{ ...app, ...patch }] }, 'admit'), /not healthy/);
});

test('registry serving reports the phase and bounded status and health without other observation data', () => {
  const app = { handleKey: 'sample/dev/app', generation: 'private-generation', pid: 42, status: 'online', health: 'healthy', release: null };
  const prior = { project: 'sample', stack: 'dev', status: 'running', apps: [app] };
  const refused = (phase, status, health, detail) => {
    const observed = { ...app, status, health, checks: [{ message: 'private-detail' }] };
    assert.throws(() => assertRegistryServing(prior, { ...prior, apps: [observed] }, phase), {
      message: 'Registry SDK application is not healthy and online: "sample/dev/app" (' + detail + ')',
    });
  };
  for (const phase of ['prepare', 'admit', 'shutdown']) {
    assert.doesNotThrow(() => assertRegistryServing(prior, prior, phase));
    for (const health of ['absent', 'unknown', 'degraded', 'unhealthy'])
      refused(phase, 'online', health, 'phase=' + phase + ', status=online, health=' + health);
    for (const status of ['stopped', 'crashed', 'errored'])
      refused(phase, status, 'healthy', 'phase=' + phase + ', status=' + status + ', health=healthy');
  }
  const unsafe = { toString() { throw Error('do not coerce diagnostic fields'); } };
  refused('private-phase', 'private-status', 'private-health', 'phase=unknown, status=unknown, health=unknown');
  refused(unsafe, null, unsafe, 'phase=unknown, status=unknown, health=unknown');
});

test('the public registration owns the SDK while the imported stack owns its launch directory', () => {
  const root = '/workspace/app', directory = root + '/deploy/development';
  const runtimeScope = { project: 'sample-source', stack: 'worker' };
  const entry = { name: 'sample', path: root, totalStacks: 1, enabledStacks: ['local'],
    configurations: [{ name: 'imported', runtimeProject: runtimeScope.project, path: directory, stacks: { worker: 'local' } }] };
  const row = { project: 'sample', path: root, stacks: [{ name: 'local', type: 'local', runtimeScope, status: 'running',
    config: { type: 'local' }, apps: [], stopOperation: { id: 'retained' } }] };
  const observe = () => registeredStackInventory({ online: true, projects: [entry] }, [row],
    { execution: { connection: { status: 'connected' } }, appsTotal: 0, appsOnline: 0, apps: [] });
  const live = observe(), [target] = live.targets;
  assert.equal(target.path, directory);
  assert.equal(live.projectRootFor(target), root);
  assert.equal(live.stopFor(target).id, 'retained');
  assert.throws(() => live.projectRootFor({ ...target, project: runtimeScope.project }), /Missing project registration/);
  row.path = directory;
  assert.throws(observe, /mismatched registration/);
  row.path = root;
  entry.configurations[0].stacks.worker = 'other';
  assert.throws(observe, /unique configuration/);
});

test('SDK inspection remains bound to the live project, saved selection, scope and retained stop', () => {
  const path = '/workspace/registered';
  const scope = { project: 'sample', stack: 'dev' };
  const stop = randomUUID(), review = 'd'.repeat(64);
  const current = { ...scope, path, runtimeScope: scope, selection: { kind: 'unreported' }, enabled: true,
    infrastructureMode: 'preserve', infrastructureReview: review };
  const prior = { ...current, startReview: review, savedSelection: current.selection, selection: { kind: 'working-tree' },
    registrySdk: { registeredPath: path, stop } };
  assert.doesNotThrow(() => assertRegistryScope(prior, current, stop, path));
  for (const change of [{ enabled: false }, { path: '/workspace/another-link' }, { runtimeScope: { ...scope, stack: 'other' } },
    { project: 'different' }, { infrastructureMode: 'reconcile' }, { infrastructureReview: 'c'.repeat(64) },
    { selection: { kind: 'working-tree' } }])
    assert.throws(() => assertRegistryScope(prior, { ...current, ...change }, stop, path), /changed/);
  assert.throws(() => assertRegistryScope(prior, undefined, stop, path), /changed/);
  assert.throws(() => assertRegistryScope(prior, current, randomUUID(), path), /changed/);
  assert.throws(() => assertRegistryScope(prior, current, undefined, path), /changed/);
  const config = { path: path + '/deploy/development', runtimeScope: { project: 'sample-local', stack: 'worker' } };
  const imported = { ...prior, ...config }, live = { ...current, ...config };
  assert.doesNotThrow(() => assertRegistryScope(imported, live, stop, path));
  assert.throws(() => assertRegistryScope(imported, live, stop, config.path), /changed/);
  assert.throws(() => assertRegistryScope(imported, live, stop, '/workspace/other'), /changed/);
  assert.throws(() => assertRegistryScope(imported, { ...live, path }, stop, path), /changed/);
});

test('only a current SDK launch can require registry evidence from historical attempts', async t => {
  const { inspectRuntimeRegistrySdk } = await import('../../bin/sdk.js');
  const directory = await fs.realpath(await privateInstance(t));
  const root = path.join(directory, 'project'), alias = path.join(directory, 'registered');
  await assert.rejects(inspectRuntimeRegistrySdk(root, {}, undefined, AbortSignal.abort()), { name: 'AbortError' });
  await assert.rejects(inspectRuntimeRegistrySdk('./relative', {}), /absolute registered project/);
  await fs.mkdir(root, { mode: 0o700 });
  await fs.symlink(root, alias, 'dir');
  const sourceRoot = path.join(root, 'old'), id = randomUUID(), snapshot = path.join(root, 'sdk-transitions', id);
  const state = path.join(root, '.omnitron', 'dev-sdk'), target = { project: 'sample', stack: 'dev' };
  for (const dir of [snapshot, state]) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const write = (file, data) => fs.writeFile(file, JSON.stringify(data), { mode: 0o600 });
  const proof = { schema: 1, root, source: sourceRoot, id, roots: [{ path: root }, { path: sourceRoot }], entries: [], guards: [] };
  await write(path.join(snapshot, 'proof.json'), proof);
  const transition = { schema: 1, root, id, cache: root, snapshot, source: sourceRoot, phase: 'committed',
    proof: createHash('sha256').update(JSON.stringify(proof)).digest('hex') };
  const journal = path.join(state, 'transition.json');
  await write(path.join(state, 'start-attempts.json'), { 'sample/dev': { mode: 'registry', transition: randomUUID() } });
  const nested = path.join(root, 'deploy/development');
  await fs.mkdir(nested, { recursive: true });
  const imported = (directory = path.join(alias, 'deploy/development')) =>
    inspectRuntimeRegistrySdk(alias, { ...target, path: directory });
  await write(journal, { ...transition, launch: { target } });
  // Both spellings of an imported configuration must see the active project
  // journal, even though there is no journal in the configuration directory.
  await assert.rejects(imported(), /no matching distribution/);
  await assert.rejects(imported(nested), /no matching distribution/);
  await assert.rejects(imported(directory), /registration or configuration changed/);
  await fs.symlink(nested, path.join(root, 'redirect'));
  await assert.rejects(imported(path.join(alias, 'redirect')), /registration or configuration changed/);
  for (const name of ['deploy/node_modules', 'deploy/development/.omnitron/dev-sdk', 'deploy/pnpm-lock.yaml',
    'deploy/.pnpmfile.js', 'deploy/development/package.json']) {
    const shadow = path.join(root, name);
    await fs.mkdir(path.dirname(shadow), { recursive: true });
    await fs.symlink(path.join(root, 'missing'), shadow);
    await assert.rejects(imported(), /separate dependency binding/);
    await fs.unlink(shadow);
  }
  const anchored = { ...target, path: nested, registrySdk: { registeredPath: alias, root } };
  await fs.unlink(alias);
  await fs.symlink(directory, alias, 'dir');
  await assert.rejects(inspectRuntimeRegistrySdk(alias, anchored), /Registered project changed/);
  await fs.unlink(alias);
  await fs.symlink(root, alias, 'dir');
  await assert.rejects(inspectRuntimeRegistrySdk(directory, { ...target, path: root }), /different registered project/);
  for (const registeredPath of [root, alias]) {
    const inspect = () => inspectRuntimeRegistrySdk(registeredPath, { ...target, path: registeredPath });
    await write(journal, transition);
    assert.equal(await inspect(), undefined);
    await write(path.join(state, 'active.json'), { schema: 1, root, source: sourceRoot });
    assert.equal(await inspect(), undefined);
    await write(journal, { ...transition, launch: { target } });
    await assert.rejects(inspect(), /conflicts with the launch/);
    await fs.unlink(path.join(state, 'active.json'));
    await assert.rejects(inspect(), /no matching distribution/);
    await write(journal, { ...transition, phase: 'mutating' });
    await assert.rejects(inspect(), /unfinished/);
  }
  await write(journal, transition);
  const moved = path.join(directory, 'redirected-state');
  await fs.rename(state, moved);
  await fs.symlink(moved, state, 'dir');
  for (const registeredPath of [root, alias]) {
    await assert.rejects(inspectRuntimeRegistrySdk(registeredPath, { ...target, path: registeredPath }), /owned, protected path/);
  }
});

test('registry review rejects degraded apps and recovery rechecks the checkout before recording any launch', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  const plan = planFor(directory, { pid: process.pid, generation: 'fixture-owner' });
  const app = { handleKey: 'sample/dev/worker', status: 'online', health: 'degraded', generation: 'first', pid: process.pid };
  plan.stacks.push({ project: 'sample', stack: 'dev', registrySdk: { protocol: 1 }, apps: [app] });
  let checks = 0;
  const actions = { async prepare() { return plan; }, async canRestore() { return true; },
    async validateRestore() { if (++checks > 1) throw Error('Registry SDK drift'); },
    async start() { assert.fail('must not start a changed checkout'); } };
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'prepare' }), /healthy online generations/);
  app.health = 'healthy';
  const prepared = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  await fs.writeFile(path.join(directory, 'current.json'), JSON.stringify({ ...prepared, phase: 'failed',
    updatedAt: new Date().toISOString() }), { mode: 0o600 });
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'recover', digest: prepared.digest }), /Registry SDK drift/);
  const receipt = await readRuntimeUpdateReceipt(directory);
  assert.equal(receipt.phase, 'recovery-required');
  assert.equal(receipt.restoreAttempted, undefined);
  assert.equal(receipt.acceptance, undefined);
});

test('recovery checks an older cold controller before any candidate retirement or new start', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  const plan = planFor(directory, { pid: process.pid, generation: 'fixture-owner' });
  const actions = { async prepare() { return plan; }, async validateRestore() { throw Error('Legacy controller cannot restore this Console'); },
    async canRestore() { assert.fail('recovery must refuse before inspecting retirement'); },
    async stop() { assert.fail('recovery must preserve the candidate'); }, async start() { assert.fail('cannot start an unqualified controller'); } };
  const prepared = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  await fs.writeFile(path.join(directory, 'current.json'), JSON.stringify({ ...prepared, phase: 'failed',
    updatedAt: new Date().toISOString() }), { mode: 0o600 });
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'recover', digest: prepared.digest }), /Legacy controller/);
  const receipt = await readRuntimeUpdateReceipt(directory);
  assert.equal(receipt.phase, 'recovery-required');
  assert.deepEqual(receipt.plan, plan);
  assert.equal(receipt.restoreAttempted, undefined);
});

test('an accepted host stays available for a fresh plan when the rollback footprint changes before shutdown', { skip: !native }, async t => {
  const directory = await privateInstance(t), plan = planFor(directory, { pid: process.pid, generation: 'old' });
  const candidate = { ...plan.before, backend: plan.target.artifact, ownerId: 'candidate' };
  let validates = 0, changed = false;
  const actions = { async prepare() { return plan; }, validateRestore: validateFixtureRestore,
    async canRestore() { return false; }, async captureForRollback() { return candidate; },
    async validateStop(owner, _forward, rollback) {
      assert.deepEqual(rollback, plan); assert.deepEqual(owner, candidate); validates++;
      if (changed) throw Error('A previously excluded stack acquired a generation');
    }, async stop() { assert.fail('must preserve the running owner'); } };
  const preview = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  await fs.writeFile(path.join(directory, 'current.json'), JSON.stringify({ ...preview, phase: 'accepted', updatedAt: new Date().toISOString() }), { mode: 0o600 });
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation:'recover', digest:preview.digest,
    progress: phase => { if (phase === 'stopping-candidate') changed = true; } }), /refused before retirement/);
  const receipt = await readRuntimeUpdateReceipt(directory);
  assert.equal(validates, 2); assert.equal(receipt.phase, 'accepted'); assert.equal(receipt.rollbackOwner, undefined);
  assert.equal(receipt.restoreAttempted, undefined); assert.match(receipt.recoveryError, /excluded stack/);
  assert.equal((await runRuntimeUpdate({ actions, directory, operation:'prepare' })).digest, preview.digest);
});

test('a pending review holds the native instance lock and a concurrent operation exits before preparation', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  const plan = planFor(directory, { pid: process.pid, generation: 'fixture-owner' });
  const entered = Promise.withResolvers();
  const paused = Promise.withResolvers();
  const first = runRuntimeUpdate({ directory, operation: 'prepare', actions: { async prepare() {
    entered.resolve();
    await paused.promise;
    return plan;
  } } });
  await Promise.race([entered.promise, first]);
  const other = { directory, actions: { async prepare() { assert.fail('a second review acquired the instance lock'); } } };
  try {
    await assert.rejects(runRuntimeUpdate({ ...other, operation: 'prepare' }), /lock was not acquired/);
  } finally {
    paused.resolve();
    await first;
  }
  assert.ok((await runRuntimeUpdate({ directory, operation: 'prepare', actions: { async prepare() { return plan; } } })).digest);
});

test('changing a reviewed owner generation invalidates the review before any process is stopped', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  let observed = { pid: process.pid, generation: 'first-generation' };
  const actions = {
    async prepare() { return planFor(directory, observed); },
    async stop() { assert.fail('a replaced generation cannot be retired with the prior review'); },
  };
  const config = { actions, directory };
  const reviewed = await runRuntimeUpdate({ ...config, operation: 'prepare' });
  observed = { ...observed, generation: 'second-generation' };
  const replacement = await runRuntimeUpdate({ ...config, operation: 'prepare' });
  assert.notEqual(replacement.digest, reviewed.digest);
  await assert.rejects(runRuntimeUpdate({ ...config, operation: 'apply', digest: reviewed.digest }), error => error.message.includes(replacement.digest));
});

test('an apply mismatch saves the exact fresh review and reports the changed fields without stopping processes', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  const plan = planFor(directory, { pid: process.pid, generation: 'first-generation' });
  const actions = { async prepare() { return structuredClone(plan); },
    async admit() { assert.fail('changed plans cannot acquire shutdown authority'); },
    async stop() { assert.fail('changed plans cannot stop processes'); } };
  const reviewed = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  plan.infrastructure = { digest: '9'.repeat(64) };
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'apply', digest: reviewed.digest }), /changed \(infrastructure\).*No processes were stopped/);
  const current = await readPreparedRuntimeUpdate(directory);
  assert.deepEqual(current.plan, plan);
  assert.notEqual(current.digest, reviewed.digest);
  assert.equal(await readRuntimeUpdateReceipt(directory), null);
});

test('review and apply wait for admitted work and reject inventory changes even with identical PIDs', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  const owner = { id: 'original', pid: 101, startedAt: '2026-01-01T00:00:00Z' };
  const status = { pid: 103, execution: { owner, epoch: 1 }, apps: [] };
  const snapshot = { protocol: 1, apps: [], workers: [], inventoryDigest: '1'.repeat(64),
    status: { owner, phase: 'active', inFlight: 1, controller: { ownerId: owner.id, controllerId: 'serving', epoch: 1 } } };
  let reads = 0, admissions = 0, changeInventory = false;
  const actions = {
    async prepare() {
      const plan = planFor(directory, { pid: owner.pid, generation: owner.id });
      const processes = await readRetiringRuntimeProcesses(async () => { reads++; return snapshot; }, status, 102,
        'prepare', () => {
          snapshot.status.inFlight = 0;
          if (changeInventory) snapshot.inventoryDigest = '2'.repeat(64);
        });
      Object.assign(plan.before, processes);
      return plan;
    },
    async admit() { admissions++; },
    async validateStop() { throw Error('fixture ends before shutdown'); },
    async releaseAdmission() {},
    async stop() { assert.fail('the fixture never stops the instance'); },
  };
  const { digest } = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  assert.equal(reads, 2);
  snapshot.status.inFlight = 1;
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'apply', digest }), /fixture ends before shutdown/);
  assert.equal(reads, 4);
  assert.equal(admissions, 1);
  assert.equal((await readPreparedRuntimeUpdate(directory)).digest, digest);
  snapshot.status.inFlight = 1;
  changeInventory = true;
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'apply', digest }), { code: 'RUNTIME_OBSERVATION_CONFLICT' });
  assert.equal(reads, 6);
  assert.equal(admissions, 1);
  assert.equal((await readRuntimeUpdateReceipt(directory)).phase, 'aborted');
});

test('health recovery preserves the reviewed acceptance floor without changing shutdown authority', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  const plan = planFor(directory, { pid: process.pid, generation: 'original' });
  plan.stacks = [{ project: 'sample', stack: 'dev', apps: [{ handleKey: 'sample/dev/worker', status: 'online', health: 'degraded', generation: 'first', pid: process.pid }] }];
  let observed = structuredClone(plan), admitted = 0;
  const actions = {
    async prepare() { return structuredClone(observed); },
    async admit(approved) { admitted++; assert.deepEqual(approved, plan); },
    async validateStop() { throw Error('fixture stops before any process effect'); },
    async releaseAdmission() {},
    async stop() { assert.fail('the fixture does not stop processes'); },
  };
  const { digest } = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  observed.stacks[0].apps[0].health = 'healthy';
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'apply', digest }), /fixture stops/);
  assert.equal(admitted, 1);
  assert.deepEqual((await readRuntimeUpdateReceipt(directory)).plan, plan);
  assert.equal((await readRuntimeUpdateReceipt(directory)).phase, 'aborted');

  // Health drift cannot authorize replacement of a process.
  observed.stacks[0].apps[0].generation = 'replaced';
  observed.stacks[0].apps[0].health = 'unhealthy';
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'apply', digest }), /plan changed \(stacks\)/);
  assert.equal(admitted, 1);
});

test('a missing or invalid health observation on the reviewed running process refuses before admission', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  const plan = planFor(directory, { pid: process.pid, generation: 'original' });
  plan.stacks = [{ project: 'sample', stack: 'dev', apps: [{ handleKey: 'sample/dev/worker', health: 'healthy', status: 'online', generation: 'worker-1', pid: process.pid }] }];
  const actions = {
    async prepare() { return structuredClone(plan); },
    async admit() { assert.fail('missing evidence cannot acquire shutdown authority'); },
    async stop() { assert.fail('missing evidence cannot stop processes'); },
  };
  const reviewed = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  for (const health of ['unknown', 'absent', 'invalid']) {
    plan.stacks[0].apps[0].health = health;
    await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'apply', digest: reviewed.digest }),
      /Application health regressed|Invalid application health/);
    assert.deepEqual(await readPreparedRuntimeUpdate(directory), reviewed);
    assert.equal(await readRuntimeUpdateReceipt(directory), null);
  }
});

test('a shutdown admission refusal preserves the original owner without starting recovery', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  const owner = await ownerGeneration(t, directory, previous);
  const plan = planFor(directory, owner.identity);
  const phases = [];
  let refusal;
  const config = {
    directory,
    progress: phase => phases.push(phase),
    actions: {
      async prepare() { return structuredClone(plan); },
      async admit() {},
      async releaseAdmission(reviewed) { assert.deepEqual(reviewed, plan); },
      async validateStop(before, reviewed) {
        assert.deepEqual(before, plan.before);
        assert.deepEqual(reviewed, plan);
        throw refusal;
      },
      async stop() { assert.fail('admission refused before shutdown'); },
      validateRestore: validateFixtureRestore,
      async canRestore() { assert.fail('an admission refusal cannot start recovery'); },
    },
  };
  const review = await runRuntimeUpdate({ ...config, operation: 'prepare' });
  for (const reason of ['source changed', 'worker rotation', 'infrastructure changed']) {
    refusal = new Error(reason);
    await assert.rejects(runRuntimeUpdate({ ...config, operation: 'apply', digest: review.digest }), error => error === refusal);
    assert.equal((await readRuntimeUpdateReceipt(directory)).phase, 'aborted');
    assert.deepEqual(await owner.observe(), owner.identity);
    assert.equal((await runRuntimeUpdate({ ...config, operation: 'prepare' })).digest, review.digest);
  }
  assert.deepEqual(phases, ['draining', 'aborted', 'draining', 'aborted', 'draining', 'aborted']);
});

test('a lost drain acknowledgement retains durable admission intent and recovery only releases that intent', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  const plan = planFor(directory, { pid: process.pid, generation: 'original' });
  plan.backupOperations = [backup];
  let prepared;
  let releaseConfirmed = false;
  let admitted = 0, released = 0;
  const actions = {
    async prepare(reviewed) {
      if (prepared) assert.deepEqual(reviewed, prepared.plan);
      return plan;
    },
    async admit(reviewed, digest) {
      admitted++;
      const durable = await readRuntimeUpdateReceipt(directory);
      assert.equal(durable.phase, 'draining');
      assert.equal(durable.digest, digest);
      assert.deepEqual(durable.plan, reviewed);
      throw Error('drain reply lost');
    },
    async releaseAdmission(reviewed, digest) {
      released++;
      assert.equal(digest, prepared.digest);
      assert.deepEqual(reviewed, plan);
      if (!releaseConfirmed) throw Error('release reply lost');
    },
    async validateStop() { assert.fail('unknown admission cannot authorize shutdown'); },
    async stop() { assert.fail('recovery of admission cannot stop a process'); },
    validateRestore: validateFixtureRestore,
    async canRestore() { assert.fail('recovery of admission cannot enter owner restoration'); },
  };
  prepared = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'apply', digest: prepared.digest }), /release is unconfirmed/);
  const interrupted = await readRuntimeUpdateReceipt(directory);
  assert.equal(interrupted.phase, 'draining');
  assert.equal(interrupted.error, 'drain reply lost');
  assert.equal(interrupted.recoveryError, 'release reply lost');
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'apply', digest: prepared.digest }), /unfinished/);
  releaseConfirmed = true;
  const recovered = await runRuntimeUpdate({ actions, directory, operation: 'recover', digest: prepared.digest });
  assert.equal(recovered.phase, 'aborted');
  assert.equal(recovered.recoveryError, undefined);
  assert.equal(admitted, 1);
  assert.equal(released, 2);
  assert.deepEqual(await runRuntimeUpdate({ actions, directory, operation: 'recover', digest: prepared.digest }), recovered);
  assert.equal(released, 2, 'a confirmed release is not replayed');
});

test('a refused stop reconciles the unchanged original owner without restarting or restoring it', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  const owner = await ownerGeneration(t, directory, previous);
  const plan = planFor(directory, owner.identity);
  let released = 0;
  let confirmed = false;
  const actions = {
    async prepare() { return plan; }, async admit() {}, async validateStop() {},
    async stop() { throw Error('child command refused before its action'); },
    async isPreviousServing(reviewed) {
      assert.deepEqual(reviewed, plan);
      assert.deepEqual(await owner.observe(), owner.identity);
      return confirmed;
    },
    async releaseAdmission() { released++; },
    validateRestore: validateFixtureRestore,
    async canRestore() { return false; },
    async captureForRollback() { throw Error('candidate never served'); },
    async start() { assert.fail('the original owner must never be restarted'); },
  };
  const review = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'apply', digest: review.digest }), /candidate never served/);
  assert.equal((await readRuntimeUpdateReceipt(directory)).phase, 'recovery-required');
  assert.equal(released, 0, 'unknown ownership cannot release admission');
  confirmed = true;
  const result = await runRuntimeUpdate({ actions, directory, operation: 'recover', digest: review.digest });
  assert.equal(result.phase, 'aborted');
  assert.equal(result.error, 'child command refused before its action');
  assert.equal(result.recoveryError, undefined);
  assert.equal(released, 1);
  assert.deepEqual(await owner.observe(), owner.identity);
});

test('a slow Redis reply allows a reviewed handoff, verifies the replacement and starts it once', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  let owner = await ownerGeneration(t, directory, previous);
  const original = owner.identity;
  const plan = planFor(directory, original);
  const worker = { handleKey: 'sample/dev/worker', status: 'online', health: 'healthy', pid: original.pid, generation: original.generation };
  plan.stacks = [{ project: 'sample', stack: 'dev', apps: [worker] }];
  const slowRedis = new RedisHealthIndicator({ ping: () => delay(600, 'PONG') });
  const events = [];
  const actions = {
    async prepare(reviewed) {
      const current = structuredClone(plan);
      if (reviewed) {
        const observation = await slowRedis.check();
        assert.ok(observation.details.latency >= observation.details.threshold.unhealthy);
        current.stacks[0].apps[0].health = observation.status;
      }
      return current;
    },
    async admit() {},
    async releaseAdmission() {},
    async validateStop(before) {
      assert.equal(before.ownerId, owner.identity.generation);
    },
    async stop(before) {
      assert.equal(before.ownerId, owner.identity.generation);
      events.push('stop');
      await owner.stop();
    },
    async assertStopped(before) {
      assert.throws(() => process.kill(before.ownerPid, 0), { code: 'ESRCH' });
    },
    async start(selection) {
      events.push('start');
      owner = await ownerGeneration(t, directory, selection.artifact ?? selection.owner);
    },
    async accept(reviewed, which) {
      assert.deepEqual(reviewed, plan);
      const identity = await owner.observe();
      assert.equal(identity.artifact, which === 'target' ? target : previous);
      assert.notEqual(identity.generation, original.generation);
      assert.notEqual(identity.pid, original.pid);
      events.push('accept');
      return identity;
    },
    validateRestore: validateFixtureRestore,
    async canRestore() { return false; },
    async captureForRollback() {
      const identity = await owner.observe();
      assert.equal(identity.artifact, target);
      return planFor(directory, identity).before;
    },
    async withRollbackAdmission(_plan, identity, stop) { assert.equal(identity.ownerId, owner.identity.generation); return stop(); },
  };
  const config = { actions, directory, progress() {} };
  const preview = await runRuntimeUpdate({ ...config, operation: 'prepare' });
  assert.deepEqual(events, []);
  const receipt = await runRuntimeUpdate({ ...config, operation: 'apply', digest: preview.digest });
  const admitted = await owner.observe();
  assert.deepEqual(receipt.acceptance, admitted);
  assert.equal(receipt.phase, 'accepted');
  assert.deepEqual(receipt.preflightHealth, [{ handleKey: worker.handleKey, reviewed: 'healthy', observed: 'unhealthy' }]);
  const baseline = receipt.plan.stacks[0].apps[0];
  assert.match(runtimeUpdateHealthRegression(baseline, { ...worker, health: 'degraded' }), /healthy -> degraded/);
  assert.equal(runtimeUpdateHealthRegression(baseline, { ...worker, generation: admitted.generation }), undefined);
  const firstAcceptance = events.filter(event => event === 'accept').length;
  assert.ok(firstAcceptance > 0);
  assert.deepEqual(await runRuntimeUpdate({ ...config, operation: 'apply', digest: preview.digest }), receipt);
  assert.deepEqual(await owner.observe(), admitted);
  assert.deepEqual(events.filter(event => event !== 'accept'), ['stop', 'start']);
  assert.ok(events.filter(event => event === 'accept').length > firstAcceptance);

  const rollback = await runRuntimeUpdate({ ...config, operation: 'recover', digest: preview.digest });
  assert.equal(rollback.phase, 'rolled-back');
  assert.equal(rollback.acceptance.artifact, original.artifact);
  assert.notEqual(rollback.acceptance.generation, admitted.generation);
  assert.notEqual(rollback.acceptance.pid, admitted.pid);
  assert.deepEqual(await runRuntimeUpdate({ ...config, operation: 'recover', digest: preview.digest }), rollback);
  assert.deepEqual(await readRuntimeUpdateReceipt(directory), rollback);
  assert.deepEqual(events.filter(event => event !== 'accept'), ['stop', 'start', 'stop', 'start']);
});

test('native recovery records backend absence before stopping and resumes a lost stop acknowledgement without repeating effects', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  const plan = planFor(directory, { pid: process.pid, generation: 'old-owner' });
  const retired = { observation: 'native-empty-owner', backend: target, owner: target, guardian: target,
    backendPid: null, backendCommit: null, ownerCommit: source, ownerPid: 201, guardianPid: 202,
    ownerId: 'candidate-owner', ownerLifetime: 'candidate-life', guardianLifetime: 'guardian-life',
    scope: 'user', revision: 2, retiredPids: [202],
    native: { platform: 'darwin', domain: 'gui/501', bootSession: '01234567-0000-4000-8000-000000000001', processGroups: [201, 202] } };
  let stops = 0, starts = 0, captures = 0, candidateStopped = false;
  const actions = {
    async prepare() { return plan; }, async admit() {}, async releaseAdmission() {},
    async validateStop(identity) { assert.ok(identity.ownerId === plan.before.ownerId || identity.ownerId === retired.ownerId); },
    async stop(identity) {
      stops++;
      if (identity.ownerId === plan.before.ownerId) return;
      const durable = await readRuntimeUpdateReceipt(directory);
      assert.equal(durable.phase, 'stopping-candidate');
      assert.deepEqual(durable.rollbackOwner, retired, 'native owner evidence must reach the journal before any stop effect');
      candidateStopped = true;
      throw Error('stop acknowledgement lost');
    },
    async assertStopped() {},
    async start(destination) {
      starts++;
      if (!destination.artifact) {
        const durable = await readRuntimeUpdateReceipt(directory);
        assert.equal(durable.restoreAttempted, true);
        assert.equal(durable.phase, 'restoring');
        assert.deepEqual(destination, plan.before);
      }
    },
    async accept(_plan, direction) {
      if (direction === 'target') throw new RuntimeObservationUnconfirmed('backend never became ready');
      return { ownerId: 'restored-owner' };
    },
    async isPreviousServing() { return false; },
    validateRestore: validateFixtureRestore,
    async canRestore(identity) { return identity.ownerId === retired.ownerId && candidateStopped; },
    async captureForRollback() { captures++; return retired; },
    async withRollbackAdmission(_plan, identity, stop) { assert.equal(identity.observation, 'native-empty-owner'); return stop(); },
  };
  const review = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'apply', digest: review.digest }), /never became ready/);
  assert.equal((await readRuntimeUpdateReceipt(directory)).phase, 'recovery-required');
  assert.equal(captures, 0, 'an unconfirmed read cannot authorize automatic rollback');
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'recover', digest: review.digest }), /acknowledgement lost/);
  assert.deepEqual((await readRuntimeUpdateReceipt(directory)).rollbackOwner, retired);
  const recovered = await runRuntimeUpdate({ actions, directory, operation: 'recover', digest: review.digest });
  assert.equal(recovered.phase, 'rolled-back');
  assert.equal(captures, 1, 'a clean native shutdown reuses its durable identity');
  const timings = recovered.phaseEnteredAt;
  for (const phase of ['draining', 'stopping', 'starting', 'verifying', 'recovery-required', 'restoring', 'rolled-back']) {
    assert.ok(Number.isFinite(Date.parse(timings[phase])), 'missing first observation for ' + phase);
  }
  assert.equal(timings.accepted, undefined);
  assert.equal(timings['rolled-back'], recovered.updatedAt);
  assert.equal(stops, 2, 'original and candidate each stopped once');
  assert.equal(starts, 2, 'candidate and restoration each started once');
  assert.deepEqual(await runRuntimeUpdate({ actions, directory, operation: 'recover', digest: review.digest }), recovered);
  assert.equal(starts, 2);
});

test('reconciliation confirms a serving candidate after a lost result without replaying lifecycle actions', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  let owner = await ownerGeneration(t, directory, previous);
  const original = owner.identity;
  const plan = planFor(directory, original);
  let starts = 0, stops = 0, observed = false;
  const actions = {
    async prepare() { return plan; }, async admit() {}, async validateStop() {},
    async stop() { stops++; await owner.stop(); }, async assertStopped() {},
    async start() { starts++; owner = await ownerGeneration(t, directory, target); throw Error('Console reply lost'); },
    validateRestore: validateFixtureRestore,
    async canRestore() { return false; },
    async captureForRollback() { throw Error('owner startup observation pending'); },
    async accept(reviewed, direction, inspectOnly) {
      assert.deepEqual(reviewed, plan);
      assert.equal(direction, 'target');
      assert.equal(inspectOnly, true);
      if (!observed) throw Error('target not fully observed');
      const actual = await owner.observe();
      assert.equal(actual.artifact, target);
      assert.notEqual(actual.generation, original.generation);
      return actual;
    },
  };
  const review = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'apply', digest: review.digest }), /startup observation pending/);
  const pending = await readRuntimeUpdateReceipt(directory);
  assert.equal(pending.phase, 'recovery-required');
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'reconcile', digest: review.digest }), /not fully observed/);
  assert.deepEqual(await readRuntimeUpdateReceipt(directory), pending, 'a refused observation cannot rewrite the receipt');
  observed = true;
  const accepted = await runRuntimeUpdate({ actions, directory, operation: 'reconcile', digest: review.digest });
  assert.equal(accepted.phase, 'accepted');
  assert.equal(accepted.error, 'Console reply lost', 'the original failure remains auditable');
  assert.equal(accepted.recoveryError, undefined, 'confirmed acceptance resolves the failed recovery observation');
  assert.deepEqual(accepted.acceptance, await owner.observe());
  assert.deepEqual(await runRuntimeUpdate({ actions, directory, operation: 'reconcile', digest: review.digest }), accepted);
  assert.equal(starts, 1); assert.equal(stops, 1);
  await fs.writeFile(path.join(directory, 'current.json'), JSON.stringify({ ...pending, restoreAttempted: true }));
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'reconcile', digest: review.digest }), /entered restoration/);
  assert.equal(starts, 1); assert.equal(stops, 1);
});

function retainedPreview(pending) {
  const containers = ['example-api', 'example-db', 'example-gateway'].map((name, index) => ({
    name, id: String(index + 1).repeat(64),
    ...(pending ? { action: 'unknown', issue: 'probe-pending' } : { action: 'retain' }),
  }));
  return { checked: true, candidate: target, current: target, schemaScope: 'all',
    infrastructure: { coverage: 'reviewed-declarations', intentDigest: 'd'.repeat(64), containers,
      controlPlaneDatabase: { action: 'retain', id: 'e'.repeat(64) } } };
}

test('post-start admission waits for all fresh native probes without repeating the start', async t => {
  const directory = await privateInstance(t);
  const plan = planFor(directory, { pid: process.pid, generation: 'original' });
  const { infrastructure } = await reviewRuntimeInfrastructure(target, async () => retainedPreview(false));
  plan.infrastructure = infrastructure;
  let stops = 0, starts = 0, reads = 0;
  const actions = {
    async prepare() { return plan; }, async admit() {}, async validateStop() {},
    async stop() { stops++; }, async assertStopped() {}, async start() { starts++; },
    validateRestore: validateFixtureRestore,
    async accept() {
      return observeRuntimeUntil(async () => {
        const reviewed = await reviewRuntimeInfrastructure(target, async args => {
          assert.deepEqual(args, ['backend', 'select', target, '--check']);
          return retainedPreview(++reads < 3);
        }, { started: infrastructure });
        assert.deepEqual(reviewed.infrastructure, infrastructure);
        return { ownerId: 'replacement' };
      }, 1000, 'native admission', 1);
    },
  };
  const { digest } = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  const result = await runRuntimeUpdate({ actions, directory, operation: 'apply', digest });
  assert.equal(result.phase, 'accepted');
  assert.deepEqual([stops, starts, reads], [1, 1, 3]);
});

test('only the exact live allocation can wait, within the original post-start deadline', async () => {
  const { infrastructure: started } = await reviewRuntimeInfrastructure(target, async () => retainedPreview(false));
  const pending = async () => retainedPreview(true);
  await assert.rejects(reviewRuntimeInfrastructure(target, pending), /Cold start requires retained/);
  await assert.rejects(observeRuntimeUntil(() => reviewRuntimeInfrastructure(target, pending, { started }), 40, 'native admission', 1),
    error => error instanceof RuntimeObservationTimeout && error.details.lastObservation.stage === 'infrastructure');
  for (const change of [
    p => { p.current = previous; },
    p => { p.infrastructure.coverage = 'certified-declarations'; },
    p => { p.infrastructure.intentDigest = 'c'.repeat(64); },
    p => { p.infrastructure.controlPlaneDatabase.action = 'move-network'; },
    p => { p.infrastructure.containers.pop(); },
    p => { p.infrastructure.containers[0].changed = ['healthCheck']; },
    p => { p.infrastructure.containers[0].id = '9'.repeat(64); },
    p => { delete p.infrastructure.containers[0].id; },
    p => { delete p.infrastructure.containers[0].issue; },
    p => { p.infrastructure.containers[0].issue = 'unhealthy'; },
    p => { p.infrastructure.containers[0].issue = 'probe-unverified'; },
    p => { p.infrastructure.containers[0].action = 'replace'; },
  ]) {
    const preview = retainedPreview(true);
    change(preview);
    await assert.rejects(reviewRuntimeInfrastructure(target, async () => preview, { started }), /Cold start requires retained/);
  }
});

for (const error of [
  new RuntimeObservationTimeout('Acceptance remains unconfirmed', 1000,
    new RuntimeObservationPending('console', 'Waiting for the serving Console', 73)),
  new RuntimeObservationUnconfirmed('RPC result lost'),
])
test(`${error.code} retains the serving candidate without starting an automatic rollback`, async t => {
  const directory = await privateInstance(t);
  const plan = planFor(directory, { pid: process.pid, generation: 'original' });
  let stops = 0, starts = 0, ready = false;
  const actions = {
    async prepare() { return plan; }, async admit() {}, async validateStop() {},
    async stop() { stops++; }, async assertStopped() {}, async start() { starts++; },
    validateRestore: validateFixtureRestore,
    async canRestore() { assert.fail('expiry is not evidence for rollback'); },
    async captureForRollback() { assert.fail('expiry cannot retire a serving candidate'); },
    async accept() {
      if (!ready) throw error;
      return { ownerId: 'replacement' };
    },
  };
  const review = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'apply', digest: review.digest }), cause => cause === error);
  const receipt = await readRuntimeUpdateReceipt(directory);
  assert.equal(receipt.phase, 'recovery-required');
  assert.equal(receipt.error, error.message);
  assert.equal(stops, 1); assert.equal(starts, 1);
  ready = true;
  assert.equal((await runRuntimeUpdate({ actions, directory, operation: 'reconcile', digest: review.digest })).phase, 'accepted');
  assert.equal(stops, 1); assert.equal(starts, 1);
});

test('a lost rollback acknowledgement is inspected without a second cold start', { skip: !native }, async t => {
  const directory = await privateInstance(t);
  const plan = planFor(directory, { pid: process.pid, generation: 'original' });
  plan.configuration = { sha256: 'f'.repeat(64), basis: 'retained-next-start' };
  const guardian = { file: path.join(directory, 'runtime/supervisor-transition-01234567-0000-0000-0000-000000000001.json'), intentSha256: 'e'.repeat(64) };
  let starts = 0;
  let restored = false;
  let completed = false;
  let inspectOnly;
  const actions = {
    async prepare() { return plan; },
    async admit() {},
    async releaseAdmission() {},
    async validateStop() {},
    async stop() {},
    async assertStopped() {},
    validateRestore: validateFixtureRestore,
    async canRestore() { return true; },
    async start(destination, _plan, restoration) {
      starts++;
      if ('artifact' in destination) throw Error('candidate refused');
      restored = true;
      await restoration.recordGuardian(guardian);
      assert.deepEqual((await readRuntimeUpdateReceipt(directory)).restoreGuardian, guardian, 'the reference is durable before guardian effects');
      throw Error('restored but acknowledgement was lost');
    },
    async completeRestore(reviewed, restoration) {
      assert.deepEqual(reviewed, plan);
      assert.equal(restored, true);
      assert.equal(starts, 2);
      assert.deepEqual(restoration.guardian(), guardian);
      await assert.rejects(restoration.recordGuardian({ ...guardian, intentSha256: 'd'.repeat(64) }), /another guardian plan/);
      await assert.rejects(restoration.recordGuardian({ ...guardian, file: '/different/instance/plan.json' }), /Invalid runtime restoration/);
      completed = true;
    },
    async accept(reviewed, direction, inspect) {
      assert.deepEqual(reviewed, plan);
      assert.equal(direction, 'previous');
      assert.equal(restored, true);
      assert.equal(completed, true);
      inspectOnly = inspect;
      return { restored: true };
    },
    async captureForRollback() { assert.fail('restoration cannot retire its already restored owner'); },
  };
  const prepared = await runRuntimeUpdate({ actions, directory, operation: 'prepare' });
  await assert.rejects(runRuntimeUpdate({ actions, directory, operation: 'apply', digest: prepared.digest }), /acknowledgement was lost/);
  const interrupted = await readRuntimeUpdateReceipt(directory);
  assert.equal(interrupted.phase, 'recovery-required');
  assert.equal(interrupted.restoreAttempted, true);
  assert.deepEqual(interrupted.restoreGuardian, guardian);
  assert.equal(starts, 2);
  assert.equal(completed, false);
  const recovered = await runRuntimeUpdate({ actions, directory, operation: 'recover', digest: prepared.digest });
  assert.equal(recovered.phase, 'rolled-back');
  assert.equal(inspectOnly, true);
  assert.equal(recovered.phaseEnteredAt.restoring, interrupted.phaseEnteredAt.restoring);
  assert.equal(completed, true);
  assert.equal(starts, 2);
  assert.deepEqual(await readRuntimeUpdateReceipt(directory, prepared.digest), recovered);
});
