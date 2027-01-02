import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sealRuntimeArtifact, verifyRuntimeArtifact } from '../../apps/omnitron/src/shared/runtime-artifact.ts';
import { controllerEnvironment } from '../../.xec/controller-cli.js';
import { renewalDigest, renewalMembers } from '../../apps/omnitron/bin/source-renewal.js';
import { acceptedDevelopment, automaticReview, inspectDevelopment, synchronizeDevelopment, verifyDevelopment } from '../../.xec/local-auto.js';

const old = 'a'.repeat(40), revision = 'b'.repeat(40);
const id = letter => letter.repeat(64);
const digest = plan => createHash('sha256').update(JSON.stringify(plan)).digest('hex');
test('operator commands skip workspace shims while preserving user search order and build environment', () => {
  const workspace = path.resolve('node_modules/.bin'), parent = path.resolve('../node_modules/.bin/');
  const installed = path.resolve('/operator/bin'), other = path.resolve('/system/bin');
  const before = process.env.PATH;
  assert.deepEqual(controllerEnvironment([workspace, parent, '', '.', installed, workspace, installed, other].join(path.delimiter)),
    { PATH: [installed, other].join(path.delimiter) });
  assert.throws(() => controllerEnvironment([workspace, '..', ''].join(path.delimiter)), /installed Omnitron/);
  assert.equal(process.env.PATH, before);
});
const consumerRoot = await fs.realpath(os.tmpdir());
const sdk = { protocol: 1, registeredPath: consumerRoot, root: consumerRoot,
  revision: 'd'.repeat(40), tree: 'e'.repeat(40), framework: 'f'.repeat(40),
  transition: '6be854be-13b0-4a47-8109-aece34c4c732', stop: '55b2c90b-7f1d-4f54-ac3f-667620680394',
  review: id('2'), attemptSha256: id('3'), lock: id('4'), inputs: id('5'), release: id('6'), imports: 107 };
const fixture = ({ mixed = false, registry = false, candidate = id('2') } = {}) => {
  const plan = { protocol: 1, stackAdmissionProtocol: 1, target: { commit: old, artifact: id('1') }, before: { scope: 'user' },
    instance: '/dev-instance', consolePublication: { address: '127.0.0.1', port: 9999, containerId: id('4') },
    excluded: [], watches: [{ name: 'demo/dev/api', directory: '/source' }], backupOperations: [],
    configuration: { basis: 'retained-next-start', sha256: id('5') },
    infrastructure: { digest: id('6'), containers: [{ name: 'db', id: id('7') }], database: id('a'),
      runtimeRestartProtocol: 1, coldStackAdmissionProtocol: 1 },
    stacks: [{ project: 'demo', stack: 'dev', path: '/source', runtimeScope: { project: 'demo', stack: 'dev' },
      enabled: true, status: 'running', startReview: id('8'), selection: { kind: 'working-tree' },
      savedSelection: { kind: 'unreported' }, infrastructureMode: 'preserve', infrastructureReview: id('8'),
      apps: [{ handleKey: 'demo/dev/api', health: 'healthy', generation: 'first', status: 'online' }] }] };
  if (mixed) {
    plan.stacks.push({ ...structuredClone(plan.stacks[0]), project: 'second', stack: 'local', path: '/second/entry',
      runtimeScope: { project: 'import', stack: 'worker' }, startReview: id('b'),
      infrastructureMode: 'reconcile', infrastructureReview: null,
      apps: [{ handleKey: 'import/worker/mail', health: 'healthy', generation: 'second', status: 'online' }] });
    plan.infrastructure.containers.push({ name: 'queue', id: id('c') });
  }
  if (registry) Object.assign(plan.stacks[0], { path: consumerRoot, registrySdk: structuredClone(sdk) });
  const prepared = plan => ({ protocol: 1, digest: digest(plan), plan });
  const accept = (plan, artifact, ownerId, containerId) => ({
    ...prepared(plan), phase: 'accepted', acceptance: { backend: artifact, owner: artifact, guardian: artifact, ownerId,
      console: { artifact, containerId, commit: plan.target.commit }, watches: structuredClone(plan.watches),
      stacks: structuredClone(plan.stacks) } });
  const previous = accept(plan, id('1'), 'one', id('4'));
  const next = structuredClone(plan);
  if (registry) Object.assign(next.stacks[0].registrySdk, { revision: '1'.repeat(40), tree: '2'.repeat(40),
    stop: '49e1ad7c-d48c-44ee-bcec-d1c0f818b2e9' });
  next.target = { commit: revision, artifact: candidate };
  next.before = { scope: 'user', backend: id('1'), owner: id('1'), guardian: id('1'), console: id('1'),
    backendCommit: old, ownerCommit: old, consoleCommit: old, ownerId: 'one' };
  next.configuration.sha256 = id('a');
  const accepted = accept(next, candidate, 'two', id('3'));
  const input = prepared(next), calls = [];
  let status = { receipt: previous, prepared: input };
  const review = { head: async () => revision, progress: () => {}, ancestor: async (a, b) => assert.deepEqual([a,b], [old,revision]),
    async verify(receipt, fresh) {
      assert.equal(receipt.digest, accepted.digest);
      assert.equal(fresh, calls.filter(c => c.status).length === 3);
    },
    async sync(args) {
      calls.push(args);
      if (args.status) return status;
      if (!args.review) return input;
      assert.equal(args.review, input.digest);
      status = { receipt: accepted };
      throw Error('lost reply');
    } };
  return { previous, input, calls, review, accepted };
};

async function approvedStop(t, format = 'sha1') {
  const fixtureRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'local-auto-approval-')));
  t.after(() => fs.rm(fixtureRoot, { recursive: true, force: true }));
  const root = path.join(fixtureRoot, 'checkout'), registeredPath = path.join(fixtureRoot, 'linked');
  await fs.mkdir(root);
  await fs.symlink(root, registeredPath, 'dir');
  const git = async (...args) => (await promisify(execFile)('git', args, { cwd: root })).stdout.trim();
  const commit = async text => {
    await fs.writeFile(path.join(root, 'notes'), text);
    await git('add', 'notes');
    await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '--no-gpg-sign', '-qm', text, '--', '.gitignore', 'notes');
    return { revision: await git('rev-parse', 'HEAD'), tree: await git('rev-parse', 'HEAD^{tree}') };
  };
  await git('init', '-q', '--object-format=' + format);
  await fs.writeFile(path.join(root, '.gitignore'), 'nested\n');
  await git('add', '.gitignore');
  const original = await commit('old'), current = await commit('new');
  const f = fixture({ registry: true, mixed: true });
  const { previous, input, review, accepted } = f;
  const ownerId = '40007de3-96d1-47b9-8f16-9e967ab5ff93';
  previous.acceptance.ownerId = input.plan.before.ownerId = ownerId;
  for (const [receipt, pins, approval] of [[previous, original, id('d')], [input, current, id('e')]]) {
    const stack = receipt.plan.stacks[0];
    stack.path = registeredPath;
    stack.apps[0].name = 'api';
    Object.assign(stack.registrySdk, { root, registeredPath, ...pins,
      scopedReview: { startReview: stack.startReview, digest: approval } });
    receipt.digest = digest(receipt.plan);
    (receipt === previous ? previous : accepted).acceptance.stacks[0] = structuredClone(stack);
  }
  accepted.digest = input.digest;
  const { scopedReview, ...registrySdk } = structuredClone(input.plan.stacks[0].registrySdk);
  const status = { mode: 'registry', projectCommit: current.revision, frameworkCommit: sdk.framework,
    release: { sha256: sdk.release }, verifiedImports: sdk.imports,
    transition: { phase: 'committed', id: sdk.transition, review: sdk.review, launch: {
      stop: '8524f073-c719-4cd7-84e6-14bfbf2ad0b7', digest: id('1'), scope: { project: 'demo', stack: 'dev' },
      target: { project: 'demo', stack: 'dev', workingTree: true, infrastructure: 'preserve' } } },
    refresh: { stack: 'demo/dev', confirmed: ['api'], inactive: [], unaffected: [], optedOut: [],
      evidence: { kind: 'runtime-reattest', ownerId, epoch: 2, registrySdk, review: scopedReview.digest, updates: [previous.digest] } } };
  const reads = [];
  review.root = fixtureRoot;
  review.run = async (cwd, program, args, options) => {
    assert.deepEqual(options.env, controllerEnvironment());
    assert.equal(program, 'omnitron');
    assert.equal(cwd, fixtureRoot);
    assert.deepEqual(args, ['--json', 'sdk', 'status', '--project-dir', root, '--stack', 'dev',
      '--runtime-review', input.plan.stacks[0].registrySdk.scopedReview.digest]);
    reads.push(args);
    return JSON.stringify({ ok: true, data: status });
  };
  return { ...f, reads, status, root, registeredPath, git, commit };
}

function pinConsumer(f, pin) {
  const { input, accepted } = f;
  const stack = input.plan.stacks[0];
  stack.registrySdk = structuredClone(pin);
  accepted.acceptance.stacks[0] = structuredClone(stack);
  accepted.digest = input.digest = digest(input.plan);
}

for (const format of ['sha1', 'sha256']) {
  test('retained SDK accepts ongoing edits and a moving consumer HEAD without reading Git (' + format + ')', async t => {
    const f = await approvedStop(t, format);
    const { previous, review, calls, root, git, commit } = f;
    const retained = previous.plan.stacks[0].registrySdk;
    pinConsumer(f, retained);
    assert.notEqual(await git('rev-parse', 'HEAD'), retained.revision);
    const pending = path.join(root, 'private.txt');
    await fs.writeFile(pending, 'staged');
    await git('add', 'private.txt');
    await fs.writeFile(pending, 'unstaged');
    await fs.writeFile(path.join(root, 'scratch'), 'untracked');
    const changes = await git('status', '--porcelain');
    assert.match(changes, /AM private\.txt/);
    const events = [];
    review.progress = line => events.push(line);
    review.run = () => assert.fail('the retained decision requires no consumer Git or SDK command');
    const preview = await synchronizeDevelopment({ ...review, dryRun: true });
    assert.equal(preview.state, 'reviewed');
    calls.length = 0;
    const result = await synchronizeDevelopment({ ...review, expected: revision,
      async sync(args) {
        if (args.journal) await commit('another edit');
        return review.sync(args);
      },
    });
    assert.equal(result.state, 'accepted');
    assert.equal(result.digest, preview.digest);
    assert.deepEqual(calls, [{ status: true }, {}, { status: true, journal: true },
      { review: preview.digest }, { status: true }]);
    assert.ok(!events.join('').includes('private.txt'));
    assert.equal(await fs.readFile(pending, 'utf8'), 'unstaged');
    assert.equal(await fs.readFile(path.join(root, 'scratch'), 'utf8'), 'untracked');
    assert.equal(await git('status', '--porcelain'), changes);
    assert.equal(await git('log', '-1', '--format=%s'), 'another edit');
    assert.deepEqual(previous.plan.stacks[0].registrySdk, retained);
  });
}

test('a new stop on the same source revision still needs independent confirmation', async t => {
  const f = await approvedStop(t);
  const { previous, input, review, reads, status, calls } = f;
  const { revision, tree } = previous.plan.stacks[0].registrySdk;
  pinConsumer(f, { ...input.plan.stacks[0].registrySdk, revision, tree });
  status.projectCommit = revision;
  Object.assign(status.refresh.evidence.registrySdk, { revision, tree });
  assert.equal((await synchronizeDevelopment(review)).state, 'accepted');
  assert.equal(reads.length, 2);
  assert.equal(calls.filter(c => c.review).length, 1);
});

test('a CLI without runtime review stops automatic activation without falling back to checkout status', async t => {
  const { review, calls, root, input } = await approvedStop(t);
  await fs.writeFile(path.join(root, 'notes'), 'pending changes');
  const commands = [];
  review.run = async (_cwd, command, args) => {
    commands.push([command, ...args]);
    throw Error('Unknown option --runtime-review. Private checkout details: ' + root);
  };
  await assert.rejects(synchronizeDevelopment({ ...review, expected: revision }), error => {
    assert.match(error.message, /scopedReview for demo\/dev.*xec update local-sync --review/);
    assert.doesNotMatch(error.message, /Private checkout|local-auto-approval/);
    return true;
  });
  assert.deepEqual(commands, [['omnitron', '--json', 'sdk', 'status', '--project-dir', root, '--stack', 'dev',
    '--runtime-review', input.plan.stacks[0].registrySdk.scopedReview.digest]]);
  assert.deepEqual(calls, [{ status: true }, {}]);
  assert.equal(await fs.readFile(path.join(root, 'notes'), 'utf8'), 'pending changes');
});

for (const format of ['sha1', 'sha256']) test('reopens the exact new stop twice during edits to a linked checkout (' + format + ')', async t => {
  const { previous, input, review, calls, reads, root, git, commit } = await approvedStop(t, format);
  const baseline = structuredClone(previous);
  const pending = path.join(root, 'pending.txt');
  await fs.writeFile(pending, 'staged');
  await git('add', 'pending.txt');
  await fs.writeFile(pending, 'edited');
  const changes = await git('status', '--porcelain');
  assert.match(changes, /AM pending\.txt/);
  assert.throws(() => automaticReview(previous, input, revision), /scopedReview/);
  assert.equal((await synchronizeDevelopment({ ...review, dryRun: true })).digest, input.digest);
  assert.equal(reads.length, 1);
  assert.deepEqual(calls, [{ status: true }, {}]);
  calls.length = 0;
  reads.length = 0;
  const result = await synchronizeDevelopment({ ...review, expected: revision,
    async sync(args) {
      if (args.journal) {
        assert.equal(reads.length, 1);
        const later = await commit('more work');
        assert.notEqual(later.revision, input.plan.stacks[0].registrySdk.revision);
      }
      if (args.review) assert.equal(reads.length, 2);
      return review.sync(args);
    },
  });
  assert.equal(result.state, 'accepted');
  assert.equal(reads.length, 2);
  assert.deepEqual(reads[0], reads[1]);
  assert.equal(await fs.readFile(pending, 'utf8'), 'edited');
  assert.equal(await git('status', '--porcelain'), changes);
  assert.deepEqual(previous, baseline);
  assert.deepEqual(calls.filter(call => call.review), [{ review: input.digest }]);
});

test('a scoped digest cannot be carried over a changed commit or stop during preparation', () => {
  const { previous, input } = fixture({ registry: true });
  const stack = previous.plan.stacks[0];
  stack.registrySdk.scopedReview = { startReview: stack.startReview, digest: id('d') };
  previous.acceptance.stacks[0] = structuredClone(stack);
  previous.digest = digest(previous.plan);
  const candidate = input.plan.stacks[0];
  const { revision: changed, tree, stop } = candidate.registrySdk;
  for (const edit of [{ revision: changed, tree }, { stop }, {}]) {
    candidate.registrySdk = { ...stack.registrySdk, ...edit };
    input.digest = digest(input.plan);
    if (Object.keys(edit).length)
      assert.throws(() => automaticReview(previous, input, revision), /retained scopedReview binding/);
    else assert.equal(automaticReview(previous, input, revision).digest, input.digest);
  }
});

test('a clean HEAD and a candidate pin never replace the original owner and stop approval', async t => {
  const { review, calls, status, previous } = await approvedStop(t);
  const saved = structuredClone(status);
  for (const change of [
    s => { s.mode = 'development'; },
    s => { s.projectCommit = old; },
    s => { s.transition.phase = 'preparing'; },
    s => { s.transition.launch.target.infrastructure = 'reconcile'; },
    s => { s.transition.launch.scope.stack = 'other'; },
    s => { s.transition.launch.stop = s.refresh.evidence.registrySdk.stop; },
    s => { s.transition.launch.digest = previous.plan.stacks[0].startReview; },
    s => { s.refresh.stack = 'elsewhere/dev'; },
    s => { s.refresh.unconfirmed = ['api']; },
    s => { s.refresh.confirmed = ['other']; },
    s => { s.refresh.evidence.kind = 'local-sync'; },
    s => { s.refresh.evidence.kind = 'stack-reattest'; },
    s => { s.refresh.evidence.extra = true; },
    s => { s.refresh.evidence.ownerId = '00000000-0000-4000-a000-000000000001'; },
    s => { s.refresh.evidence.updates = [id('c')]; },
    s => { s.refresh.evidence.review = id('d'); },
    s => { s.refresh.evidence.registrySdk.stop = previous.plan.stacks[0].registrySdk.stop; },
    s => { s.refresh.evidence.registrySdk.inputs = id('0'); },
    s => { s.refresh.evidence.registrySdk.tree = '5'.repeat(40); },
    s => { s.refresh.evidence.registrySdk.registeredPath = s.refresh.evidence.registrySdk.root; },
    s => { delete s.refresh.evidence; },
  ]) {
    Object.assign(status, structuredClone(saved));
    change(status);
    await assert.rejects(synchronizeDevelopment(review), /scopedReview for demo\/dev/);
  }
  assert.ok(!calls.some(call => call.review));
});

test('an accepted checkout cannot replace the planned digest, launch or watches', async t => {
  const { review, calls, input } = await approvedStop(t);
  const plan = structuredClone(input.plan);
  const unconfirmed = /scopedReview for demo\/dev.*xec update local-sync --review/;
  for (const [change, reason] of [
    [s => { s.registrySdk.scopedReview.digest = id('1'); }, unconfirmed],
    [s => { s.registrySdk.revision = '1'.repeat(40); }, unconfirmed],
    [s => { s.registrySdk.stop = sdk.stop; }, unconfirmed],
    [s => { s.apps[0].name = 'replacement'; }, /stopped at approved stack applications/],
    [s => { s.startReview = s.infrastructureReview = id('3'); }, /stopped at stacks/],
    [() => { input.plan.watches = []; }, /stopped at watches/],
  ]) {
    input.plan = structuredClone(plan);
    change(input.plan.stacks[0]);
    input.digest = digest(input.plan);
    await assert.rejects(synchronizeDevelopment(review), reason);
  }
  assert.ok(!calls.some(call => call.review));
});

test('rejects changed static inputs and a redirected nested configuration before dispatch', async t => {
  const { review, previous, reads, calls, root, registeredPath, status } = await approvedStop(t);
  const stack = previous.plan.stacks[0];
  status.refresh.evidence.registrySdk.lock = id('0');
  await assert.rejects(synchronizeDevelopment(review), /scopedReview/);
  status.refresh.evidence.registrySdk.lock = sdk.lock;
  stack.path = path.join(registeredPath, 'nested');
  await fs.symlink(review.root, path.join(root, 'nested'), 'dir');
  previous.digest = digest(previous.plan);
  status.refresh.evidence.updates = [previous.digest];
  calls.length = 0;
  await assert.rejects(synchronizeDevelopment(review), /registry SDK registration/);
  assert.equal(reads.length, 1);
  assert.deepEqual(calls, [{ status: true }]);
});

for (const mode of ['approval', 'owner', 'alias', 'unavailable', 'checkout evidence']) {
  test('rechecks independent admission before dispatch on changed ' + mode, async t => {
    const { review, calls, status, registeredPath } = await approvedStop(t);
    const sync = review.sync;
    review.sync = async args => {
      const result = await sync(args);
      if (args.journal) {
        if (mode === 'approval') status.refresh.evidence.review = id('f');
        if (mode === 'owner') status.refresh.evidence.epoch++;
        if (mode === 'checkout evidence') status.refresh.evidence.kind = 'stack-reattest';
        if (mode === 'alias') {
          await fs.unlink(registeredPath);
          await fs.symlink(review.root, registeredPath, 'dir');
        }
        if (mode === 'unavailable') review.run = async () => { throw Error('private detail'); };
      }
      return result;
    };
    await assert.rejects(synchronizeDevelopment(review), error => {
      assert.match(error.message, /scopedReview|registry SDK launch approvals|registry SDK registration/);
      assert.doesNotMatch(error.message, /private|local-auto-approval|[a-f0-9]{64}/);
      return true;
    });
    assert.ok(!calls.some(call => call.review));
  });
}

for (const mode of ['missing', 'alias', 'configuration', 'cancelled', 'owner']) {
  test('a retained approval still fences ' + mode + ' before issuing a restart', async t => {
    const f = await approvedStop(t);
    const { review, calls, previous, root, registeredPath } = f;
    const stack = previous.plan.stacks[0];
    const controller = new AbortController();
    if (mode === 'configuration') {
      stack.path = path.join(registeredPath, 'nested');
      await fs.mkdir(stack.path);
      f.input.plan.stacks[0].path = stack.path;
      previous.digest = digest(previous.plan);
    }
    pinConsumer(f, stack.registrySdk);
    await assert.rejects(synchronizeDevelopment({ ...review, signal: controller.signal,
      async sync(args) {
        const state = structuredClone(await review.sync(args));
        if (!args.journal) return state;
        if (mode === 'owner') state.receipt.acceptance.ownerId = 'another';
        if (mode === 'cancelled') controller.abort(Error('cancelled'));
        if (mode === 'configuration') {
          await fs.rmdir(stack.path);
          await fs.symlink(review.root, path.join(root, 'nested'), 'dir');
        }
        if (mode === 'missing' || mode === 'alias') await fs.unlink(registeredPath);
        if (mode === 'alias') await fs.symlink(review.root, registeredPath, 'dir');
        return state;
      },
    }), error => {
      assert.match(error.message, /registry SDK registration for demo\/dev|cancelled|accepted owner receipt/);
      assert.doesNotMatch(error.message, /local-auto-approval|[a-f0-9]{64}/);
      return true;
    });
    assert.deepEqual(calls, [{ status: true }, {}, { status: true, journal: true }]);
    assert.equal(f.reads.length, 0);
  });
}

test('allows only contiguous Docker renewals by the serving owner and same registrations', () => {
  const { previous, input } = fixture({ registry: true });
  const stack = input.plan.stacks[0];
  stack.registrySdk.stop = sdk.stop;
  stack.apps[0].pid = 9021;
  const review = () => automaticReview(acceptedDevelopment(previous), { ...input, digest: digest(input.plan) }, revision);
  stack.sourceRenewals = [];
  for (let i = 0; i < 2; i++) {
    const prior = stack.sourceRenewals.at(-1);
    const link = { ...stack.runtimeScope, registration: id('a'), stop: sdk.stop, previous: prior?.current ?? id('b'),
      current: digest(['next', i]), savedStart: stack.startReview, currentStart: digest(['start', i]),
      ownerId: input.plan.before.ownerId, epoch: 1, group: id('3'), members: renewalMembers(stack.apps),
      attempts: [['demo/dev/api', 11]], parent: prior?.digest ?? null };
    stack.sourceRenewals.push({ ...link, digest: renewalDigest(link) });
    stack.infrastructureReview = stack.startReview = link.currentStart;
  }
  assert.equal(review().to, revision);
  const last = stack.sourceRenewals[1];
  for (const change of [{ ownerId: 'elsewhere' }, { registration: id('f') }, { previous: id('f') }]) {
    const broken = { ...last, ...change };
    stack.sourceRenewals[1] = { ...broken, digest: renewalDigest(broken) };
    assert.throws(review);
  }
  stack.sourceRenewals = [last];
  assert.throws(review);
});

test('live inspection works without building or preparing another revision and never infers the source is current', async () => {
  const { review, calls, previous } = fixture();
  const result = await inspectDevelopment(review.sync, async (receipt, fresh) => {
    assert.equal(fresh, false);
    assert.equal(receipt.digest, previous.digest);
    return { commit: receipt.plan.target.commit };
  });
  assert.deepEqual(result, { state: 'verified', digest: previous.digest, live: { commit: old } });
  assert.deepEqual(calls, [{ status: true }]);
});

test('reconciles the exact accepted receipt after lost acknowledgement, no repeated apply on the next call', async () => {
  const { review, calls, accepted } = fixture();
  let passes = 0;
  review.afterAccepted = (receipt, digest) => {
    passes++;
    assert.equal(receipt, accepted);
    assert.equal(digest, accepted.digest);
    assert.equal(calls.at(-1).status, true);
    return { state: 'deferred' };
  };
  const result = await synchronizeDevelopment(review);
  assert.equal(result.state, 'accepted');
  assert.equal(result.cleanup.state, 'deferred');
  assert.equal((await synchronizeDevelopment(review)).state, 'current');
  assert.equal(passes, 1);
  assert.equal(calls.filter(call => call.review).length, 1);
});

test('no acceptance cleanup on dry run, changed head or failed live verification', async () => {
  for (const mode of ['preview', 'superseded', 'stale']) {
    const { review } = fixture();
    let current = revision;
    review.head = async () => current;
    review.afterAccepted = () => assert.fail('unexpected cleanup');
    review.verify = () => {
      if (mode === 'stale') throw Error('unconfirmed');
      current = old;
    };
    if (mode === 'stale') await assert.rejects(synchronizeDevelopment(review), /unconfirmed/);
    else assert.equal((await synchronizeDevelopment({ ...review, dryRun: mode === 'preview' })).state,
      mode === 'preview' ? 'reviewed' : 'superseded');
  }
});

test('unchanged mixed policies retain the same one-shot preserve review across a lost acknowledgement', async () => {
  const { review, calls, input } = fixture({ mixed: true });
  const before = structuredClone(input);
  const preview = await synchronizeDevelopment({ ...review, dryRun: true });
  assert.equal(preview.state, 'reviewed');
  assert.equal(preview.stacks.length, 2);
  assert.equal(preview.containers, 2);
  assert.equal(calls.filter(call => call.review).length, 0);
  calls.length = 0;
  assert.equal((await synchronizeDevelopment(review)).state, 'accepted');
  assert.equal((await synchronizeDevelopment(review)).state, 'current');
  assert.deepEqual(calls.filter(call => call.review), [{ review: before.digest }]);
  assert.deepEqual(input, before);
});

function installedPreview(candidate) {
  const f = fixture({ mixed: true, registry: true, candidate });
  for (const [i, stack] of f.input.plan.stacks.entries()) stack.apps[0].pid = i ? null : 900;
  f.input.digest = f.accepted.digest = digest(f.input.plan);
  const target = f.input.plan.target;
  const directory = path.join(f.input.plan.instance, 'runtime/releases', target.artifact);
  const runtime = { ...target, directory, platform: process.platform, arch: process.arch, nodeVersion: process.version };
  const saved = { directory, artifact: target.artifact };
  const groups = f.input.plan.stacks.map(s => ({ project: s.project,
    stacks: [{ name: s.stack, status: s.status, apps: structuredClone(s.apps) }] }));
  const commands = f.review.sync;
  const counts = { prepare: 0, full: 0, journal: 0, live: 0, apply: 0 };
  Object.assign(f.review, {
    expected: revision,
    async lookup(commit) { assert.equal(commit, revision); return saved; },
    async listStacks() { counts.live++; return groups; },
    async sync(args) {
      if (args.status) counts[args.journal ? 'journal' : 'full']++;
      else counts[args.review ? 'apply' : 'prepare']++;
      const result = await commands(args);
      return args.status && !args.journal ? { ...result, runtime } : result;
    },
  });
  return { ...f, counts, saved, runtime, groups };
}

test('pinned preview then apply prepares once, consults only the journal between full status checks, and never replays', async () => {
  const { review, counts, calls } = installedPreview();
  const preview = await synchronizeDevelopment({ ...review, dryRun: true });
  assert.deepEqual(counts, { prepare: 1, full: 1, journal: 0, live: 0, apply: 0 });
  calls.length = 0;
  const result = await synchronizeDevelopment(review);
  assert.equal(result.state, 'accepted');
  assert.equal(result.digest, preview.digest);
  assert.deepEqual(counts, { prepare: 1, full: 3, journal: 1, live: 1, apply: 1 });
  assert.deepEqual(calls, [{ status: true }, { status: true, journal: true }, { review: preview.digest }, { status: true }]);
  assert.equal((await synchronizeDevelopment(review)).state, 'current');
  assert.equal(counts.apply, 1);
});

test('a direct qualification can identify the inspected installation only on a cache miss for the same producer', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'local-auto-qualified-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const identity = { schema: 1, commit: revision, node: process.version };
  const key = digest(identity), selection = path.join(root, '.release-artifacts/qualification', revision);
  const directory = path.join(selection, key), build = path.join(directory, 'build');
  const output = path.join(build, 'runtime');
  await fs.mkdir(output, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(output, 'entry.js'), 'export default 1;');
  const manifest = await sealRuntimeArtifact(output, 1);
  const proof = { revision, independentBuilds: 2, node: process.version, sha256: manifest.sha256 };
  const write = (base, file, value) => fs.writeFile(path.join(base, file), JSON.stringify(value));
  await write(selection, 'selected.json', { identity, key });
  await write(directory, 'qualification.json', { identity, completedAt: new Date().toISOString() });
  await write(build, 'QUALIFICATION.json', proof);
  const { review, counts, calls } = installedPreview(manifest.sha256);
  const input = { ...review, root, lookup: async () => null };
  const preview = await synchronizeDevelopment({ ...input, dryRun: true });
  calls.length = 0;
  assert.equal((await synchronizeDevelopment(input)).digest, preview.digest);
  assert.deepEqual(counts, { prepare: 1, full: 3, journal: 1, live: 1, apply: 1 });

  const refused = async (reason, artifact = manifest.sha256, saved = null) => {
    const f = installedPreview(artifact);
    const sync = args => {
      if (!args.status && !args.review) throw Error('fresh preparation required');
      return f.review.sync(args);
    };
    await assert.rejects(synchronizeDevelopment({ ...f.review, root, sync, lookup: async () => saved }), reason);
    assert.equal(f.counts.apply, 0);
  };
  await refused(/fresh preparation required/, id('e'));
  await refused(/fresh preparation required/, manifest.sha256, { artifact: id('e'), directory: output });
  await write(output, 'RUNTIME.json', { ...manifest, arch: 'foreign' });
  await refused(/fresh preparation required/);
  await write(output, 'RUNTIME.json', manifest);
  await write(build, 'QUALIFICATION.json', { ...proof, independentBuilds: 1 });
  await refused(/differs from its completed build evidence/);
  await write(directory, 'qualification.json', { identity });
  await refused(/qualification is incomplete/);
});

test('a changed producer, cache reference, generation, PID or health requires a fresh preflight before any activation', async () => {
  for (const change of [
    f => { delete f.review.expected; },
    f => { f.runtime.nodeVersion = 'v0.0.1'; },
    f => { f.runtime.arch = 'other'; },
    f => { f.runtime.platform = 'other'; },
    f => { f.runtime.commit = old; },
    f => { f.runtime.directory = '/elsewhere'; },
    f => { f.runtime.artifact = id('a'); },
    f => { delete f.saved.artifact; },
    f => { f.saved.artifact = id('b'); },
    f => { f.review.lookup = async () => null; },
    f => { f.groups.pop(); },
    f => { f.groups.push(f.groups[0]); },
    f => { f.groups[0].stacks[0].apps[0].generation = 'replacement'; },
    f => { f.groups[1].stacks[0].apps[0].pid = 123; },
    f => { f.groups[1].stacks[0].apps[0].health = 'degraded'; },
    f => { f.groups[0].stacks[0].apps[0].status = 'starting'; },
    f => { f.groups[0].stacks[0].status = 'stopped'; },
    f => { f.input.plan.configuration.sha256 = id('7'); },
  ]) {
    const f = installedPreview();
    change(f);
    const sync = async args => {
      if (!args.status && !args.review) throw Error('fresh preparation required');
      return f.review.sync(args);
    };
    await assert.rejects(synchronizeDevelopment({ ...f.review, sync }), /fresh preparation required/);
    assert.equal(f.counts.apply, 0);
  }
});

test('reusing an installed preview still fences a raced journal, source revision and refused native verifier', async () => {
  for (const mode of ['owner', 'prepared', 'content', 'source', 'verifier']) {
    const { review, counts } = installedPreview();
    const sync = async args => {
      if (args.review && mode === 'verifier') throw Error('native artifact changed');
      const current = await review.sync(args);
      if (args.journal) {
        if (mode === 'owner') current.receipt.phase = 'draining';
        if (mode === 'prepared') current.prepared.digest = id('e');
        if (mode === 'content') current.prepared.plan.before.ownerId = 'elsewhere';
      }
      return current;
    };
    await assert.rejects(synchronizeDevelopment({ ...review, sync, head: async () =>
      mode === 'source' && counts.journal ? old : revision }), /receipt|prepared|source revision|native artifact changed/);
    assert.equal(counts.prepare, 0);
    assert.equal(counts.apply, 0);
  }
});

test('unavailable full status, live stacks or journal never authorizes a cached restart', async () => {
  for (const unavailable of ['status', 'stacks', 'journal']) {
    const { review, counts } = installedPreview();
    const interrupted = async () => { throw Error('observation unavailable'); };
    const sync = args => args.status && (args.journal ? 'journal' : 'status') === unavailable
      ? interrupted() : review.sync(args);
    await assert.rejects(synchronizeDevelopment({ ...review, sync,
      listStacks: unavailable === 'stacks' ? interrupted : review.listStacks }), /observation unavailable/);
    assert.equal(counts.prepare, 0);
    assert.equal(counts.apply, 0);
  }
});

test('the journal cannot mask changed bytes after preview or between the full read and activation', async t => {
  for (const change of ['after preview', 'after status']) {
    const { review, counts, saved, runtime, input } = installedPreview();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-auto-bytes-'));
    t.after(() => fs.rm(dir, { force: true, recursive: true }));
    const dependency = path.join(dir, 'dependency.js');
    await fs.writeFile(dependency, 'export default 1;');
    const { sha256 } = await sealRuntimeArtifact(dir, 1);
    saved.artifact = runtime.artifact = input.plan.target.artifact = sha256;
    saved.directory = runtime.directory = path.join(input.plan.instance, 'runtime/releases', sha256);
    input.digest = digest(input.plan);
    const replace = () => fs.writeFile(dependency, 'export default 2;');
    const sync = async args => {
      if (args.journal && change === 'after status') await replace();
      if ((args.status && !args.journal) || args.review) await verifyRuntimeArtifact(dir, sha256);
      return review.sync(args);
    };
    await synchronizeDevelopment({ ...review, sync, dryRun: true });
    if (change === 'after preview') await replace();
    await assert.rejects(synchronizeDevelopment({ ...review, sync }), /changed after sealing/);
    assert.equal(counts.prepare, 1);
    assert.equal(counts.apply, 0);
  }
});

test('mixed policies require full evidence on both sides and cannot change saved boot authority', async () => {
  for (const side of ['previous', 'candidate']) {
    for (const change of [
      p => { delete p.stackAdmissionProtocol; },
      p => { delete p.infrastructure.runtimeRestartProtocol; },
      p => { delete p.infrastructure.coldStackAdmissionProtocol; },
      p => { p.stacks[1].infrastructureReview = p.stacks[1].startReview; },
      p => { delete p.stacks[1].infrastructureReview; },
      p => { p.stacks[1].infrastructureMode = null; },
      p => { p.stacks[1].infrastructureMode = 'preserve'; p.stacks[1].infrastructureReview = p.stacks[1].startReview; },
      p => { p.stacks[0].infrastructureMode = 'reconcile'; p.stacks[0].infrastructureReview = null; },
      p => { p.stacks[0].infrastructureReview = id('9'); },
      p => { p.stacks[1].startReview = id('9'); },
      p => { p.stacks[1].registrySdk = {}; },
      p => { p.stacks[1].preservationRenewal = {}; },
      p => { p.stacks[1].savedSelection = { kind: 'release' }; },
      p => { p.stacks[1].savedSelection = { kind: 'working-tree' }; },
      p => { p.infrastructure.database = id('9'); },
      p => { p.infrastructure.containers[1].id = id('7'); },
      p => { p.infrastructure.containers[1].name = 'db'; },
    ]) {
      const { previous, input, calls, review } = fixture({ mixed: true });
      const subject = side === 'previous' ? previous : input;
      change(subject.plan);
      subject.digest = digest(subject.plan);
      await assert.rejects(synchronizeDevelopment(review));
      assert.equal(calls.filter(call => call.review).length, 0);
    }
  }
});

test('names a changed scoped launch approval without dispatching or printing private evidence', async () => {
  for (const mode of ['new', 'replaced', 'removed']) {
    const { review, previous, input, calls } = fixture({ registry: true, mixed: true });
    if (mode !== 'new') {
      const pin = { startReview: id('8'), digest: id('d') };
      previous.plan.stacks[0].registrySdk.scopedReview = pin;
      previous.acceptance.stacks[0].registrySdk.scopedReview = pin;
      previous.digest = digest(previous.plan);
    }
    if (mode !== 'removed') input.plan.stacks[0].registrySdk.scopedReview = { startReview: id('8'), digest: id('f') };
    input.digest = digest(input.plan);
    await assert.rejects(synchronizeDevelopment(review), error => {
      assert.match(error.message, /(?:stopped at stacks.*demo\/dev.*scopedReview|scopedReview for demo\/dev).*xec update local-sync --status/);
      assert.doesNotMatch(error.message, /\/source|\/physical|[a-f0-9]{64}/);
      return true;
    });
    assert.deepEqual(calls, [{ status: true }, {}]);
  }
});

test('names the public stack of a changed watch without disclosing its path or issuing a restart', async () => {
  for (const mode of ['added', 'changed', 'removed']) {
    const { review, previous, input, calls } = fixture({ mixed: true });
    const name = 'import/worker/mail';
    if (mode !== 'added') {
      previous.plan.watches.push({ name, directory: '/private/original' });
      previous.acceptance.watches = structuredClone(previous.plan.watches);
      previous.digest = digest(previous.plan);
    }
    if (mode !== 'removed') input.plan.watches.push({ name, directory: '/private/new' });
    input.digest = digest(input.plan);
    await assert.rejects(synchronizeDevelopment(review), error => {
      assert.match(error.message, /stopped at watches.*second\/local.*source watch.*xec update local-sync --status/);
      assert.doesNotMatch(error.message, /\/private|import\/worker|demo\/dev/);
      return true;
    });
    assert.deepEqual(calls, [{ status: true }, {}]);
  }
});

test('accepts a re-attested checkout and retained migration stop on the same registry installation', async () => {
  const { review, calls, input, previous } = fixture({ mixed: true, registry: true });
  const prior = previous.plan.stacks[0].registrySdk, next = input.plan.stacks[0].registrySdk;
  for (const field of ['revision', 'tree', 'stop']) assert.notEqual(prior[field], next[field]);
  assert.equal((await synchronizeDevelopment(review)).state, 'accepted');
  assert.deepEqual(calls.filter(call => call.review), [{ review: input.digest }]);
});

test('preserves SHA-256 consumer pins through automatic review and recovery after a lost reply', async () => {
  const { review, calls, input, previous, accepted } = fixture({ mixed: true, registry: true });
  Object.assign(previous.plan.stacks[0].registrySdk, { revision: id('9'), tree: id('7') });
  Object.assign(input.plan.stacks[0].registrySdk, { revision: id('1'), tree: id('2') });
  for (const receipt of [previous, accepted]) {
    receipt.acceptance.stacks = structuredClone(receipt.plan.stacks);
    receipt.digest = digest(receipt.plan);
  }
  input.digest = digest(input.plan);
  assert.equal((await synchronizeDevelopment(review)).state, 'accepted');
  assert.deepEqual(calls.filter(call => call.review), [{ review: input.digest }]);
});

test('cannot drop, add, replace or incompletely re-attest a registry SDK during automatic review', async () => {
  for (const side of ['previous', 'candidate']) {
    for (const change of [
      stack => { delete stack.registrySdk; },
      stack => { stack.registrySdk = null; },
      stack => { stack.registrySdk = {}; },
      stack => { stack.registrySdk.protocol = 2; },
      stack => { stack.registrySdk.registeredPath = '/elsewhere'; },
      stack => { stack.registrySdk.root = '/physical/other'; },
      stack => { stack.registrySdk.transition = 'cfbe4fa8-e4dd-4829-9a28-d565e6001949'; },
      stack => { stack.registrySdk.framework = '3'.repeat(40); },
      stack => { stack.registrySdk.framework = id('3'); },
      stack => { stack.registrySdk.tree = id('2'); },
      stack => { Object.assign(stack.registrySdk, { revision: id('1'), tree: id('2') }); },
      stack => { stack.registrySdk.imports++; },
      ...['review', 'attemptSha256', 'lock', 'inputs', 'release'].map(key => stack => { stack.registrySdk[key] = id('9'); }),
      ...['stop', 'revision', 'tree'].map(key => stack => { delete stack.registrySdk[key]; }),
      stack => { stack.registrySdk.stop = 'unknown'; },
      stack => { stack.registrySdk.revision = side === 'previous' ? '1'.repeat(40) : sdk.revision; },
    ]) {
      const { review, calls, input, previous } = fixture({ mixed: true, registry: true });
      const subject = side === 'previous' ? previous : input;
      change(subject.plan.stacks[0]);
      if (subject === previous) subject.acceptance.stacks = structuredClone(subject.plan.stacks);
      subject.digest = digest(subject.plan);
      await assert.rejects(synchronizeDevelopment(review), /registry SDK|stacks/);
      assert.equal(calls.filter(call => call.review).length, 0);
    }
  }
});

test('matches the exact new registry attestation even after a lost apply response', async () => {
  const { review, calls, accepted } = fixture({ mixed: true, registry: true });
  accepted.acceptance.stacks[0].registrySdk = structuredClone(sdk);
  await assert.rejects(synchronizeDevelopment(review), /accepted registry SDK/);
  assert.equal(calls.filter(call => call.review).length, 1);
});

test('an accepted receipt alone never proves the live CLI, roles, generations or served Console', async () => {
  const { accepted, review, calls } = fixture();
  const build = { commit: revision, dirty: false };
  const status = { cli: build, build, execution: { phase: 'active', owner: { id: 'two' }, observedAgeMs: 200,
    connection: { status: 'connected' }, ownerBuild: build, supervision: { guardianBuild: build } },
    apps: [{ name: 'demo/dev/api', status: 'online', generation: 'first' }] };
  const read = async url => { assert.equal(url, 'http://127.0.0.1:9999/BUILD.json'); return build; };
  assert.equal((await verifyDevelopment(accepted, status, read, true)).online, 1);
  for (const change of [s => { s.cli = undefined; }, s => { s.build = { ...build, dirty: true }; },
    s => { s.execution.ownerBuild = { ...build, commit: old }; }, s => { s.execution.supervision = null; },
    s => { s.execution.observedAgeMs = 5001; }, s => { s.execution.owner.id = 'other'; },
    s => { s.apps[0].status = 'stopped'; }, s => s.apps.pop()]) {
    const next = structuredClone(status);
    change(next);
    await assert.rejects(verifyDevelopment(accepted, next, read, false));
  }
  status.apps[0].generation = 'hot-reload';
  await assert.rejects(verifyDevelopment(accepted, status, read, true));
  await verifyDevelopment(accepted, status, read, false);
  review.verify = (receipt, fresh) => verifyDevelopment(receipt, status, async () => ({ ...build, commit: old }), fresh);
  await assert.rejects(synchronizeDevelopment(review), /console differs/);
  await assert.rejects(synchronizeDevelopment(review), /console differs/);
  assert.equal(calls.filter(c => c.review).length, 1);
});

test('dry run withholds a plan when HEAD changes during preparation', async () => {
  const { review, calls } = fixture();
  const shown = [];
  await assert.rejects(synchronizeDevelopment({
    ...review, dryRun: true, progress: line => shown.push(line),
    head: async () => calls.some(call => !call.status) ? old : revision,
  }), /source revision/);
  assert.deepEqual(calls, [{ status: true }, {}]);
  assert.deepEqual(shown, []);
});

test('review never applies after a changed head, parallel plan or dry run', async () => {
  for (const mode of ['head', 'plan', 'dry', 'non-descendant', 'stale approval']) {
    const { review, calls, input } = fixture();
    if (mode === 'dry') assert.equal((await synchronizeDevelopment({ ...review, dryRun: true })).state, 'reviewed');
    else {
      if (mode === 'head') review.head = async () => calls.length ? old : revision;
      if (mode === 'plan') review.progress = () => { input.digest = id('d'); };
      if (mode === 'non-descendant') review.ancestor = async () => { throw Error('not a descendant'); };
      if (mode === 'stale approval') review.expected = old;
      await assert.rejects(synchronizeDevelopment(review));
    }
    assert.equal(calls.filter(call => call.review).length, 0);
  }
});

test('never treats a pending, rolled back or partially healthy result as accepted', async () => {
  for (const change of [r => { r.phase = 'verifying'; }, r => { r.phase = 'rolled-back'; },
    r => { r.acceptance.guardian = id('e'); }, r => { r.acceptance.console.commit = old; },
    r => { r.acceptance.stacks[0].apps[0].health = 'unhealthy'; }, r => { r.acceptance.watches = []; }]) {
    const { accepted, review, calls } = fixture();
    change(accepted);
    await assert.rejects(synchronizeDevelopment(review));
    assert.equal(calls.filter(call => call.review).length, 1);
  }
});

test('rejects changed scopes even with freshly computed native digests', () => {
  for (const change of [p => p.backupOperations.push({}), p => { p.before.ownerId = 'other'; },
    p => { p.before.console = id('9'); }, p => { p.consolePublication.port++; }, p => { p.before.scope = 'system'; },
    p => { p.stacks[0].selection = { kind: 'release' }; }, p => { p.stacks[0].apps[0].status = 'stopped'; },
    p => { p.stacks[0].infrastructureMode = 'reconcile'; }, p => { p.stacks[0].startReview = id('9'); },
    p => { p.stacks[0].preservationRenewal = {}; }, p => { p.stacks[0].apps[0].handleKey = 'extra'; },
    p => { p.infrastructure.containers[0].id = id('d'); }, p => { p.watches[0].directory = '/other'; },
    p => p.excluded.push({ project: 'new' })]) {
    const { previous, input } = fixture();
    change(input.plan);
    input.digest = digest(input.plan);
    assert.throws(() => automaticReview(acceptedDevelopment(previous), input, revision));
  }
});
