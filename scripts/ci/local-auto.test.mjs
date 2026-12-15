import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { controllerEnvironment } from '../../.xec/controller-cli.js';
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
const fixture = () => {
  const plan = { protocol: 1, target: { commit: old, artifact: id('1') }, before: { scope: 'user' },
    instance: '/dev-instance', consolePublication: { address: '127.0.0.1', port: 9999, containerId: id('4') },
    excluded: [], watches: [{ name: 'demo/dev/api', directory: '/source' }], backupOperations: [],
    configuration: { basis: 'retained-next-start', sha256: id('5') },
    infrastructure: { digest: id('6'), containers: [{ name: 'db', id: id('7') }] },
    stacks: [{ project: 'demo', stack: 'dev', path: '/source', runtimeScope: { project: 'demo', stack: 'dev' },
      enabled: true, status: 'running', startReview: id('8'), selection: { kind: 'working-tree' },
      infrastructureMode: 'preserve', apps: [{ handleKey: 'demo/dev/api', health: 'healthy', generation: 'first', status: 'online' }] }] };
  const prepared = plan => ({ protocol: 1, digest: digest(plan), plan });
  const accept = (plan, artifact, ownerId, containerId) => ({
    ...prepared(plan), phase: 'accepted', acceptance: { backend: artifact, owner: artifact, guardian: artifact, ownerId,
      console: { artifact, containerId, commit: plan.target.commit }, watches: structuredClone(plan.watches),
      stacks: structuredClone(plan.stacks) } });
  const previous = accept(plan, id('1'), 'one', id('4'));
  const next = structuredClone(plan);
  next.target = { commit: revision, artifact: id('2') };
  next.before = { scope: 'user', backend: id('1'), owner: id('1'), guardian: id('1'), console: id('1'),
    backendCommit: old, ownerCommit: old, consoleCommit: old, ownerId: 'one' };
  next.configuration.sha256 = id('a');
  const accepted = accept(next, id('2'), 'two', id('3'));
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
  const { review, calls } = fixture();
  assert.equal((await synchronizeDevelopment(review)).state, 'accepted');
  assert.equal((await synchronizeDevelopment(review)).state, 'current');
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
