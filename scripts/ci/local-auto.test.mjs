import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { acceptedDevelopment, automaticReview, synchronizeDevelopment } from '../../.xec/local-auto.js';

const old = 'a'.repeat(40), revision = 'b'.repeat(40);
const id = letter => letter.repeat(64);
const digest = plan => createHash('sha256').update(JSON.stringify(plan)).digest('hex');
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

test('reconciles the exact accepted receipt after lost acknowledgement, no repeated apply on the next call', async () => {
  const { review, calls } = fixture();
  assert.equal((await synchronizeDevelopment(review)).state, 'accepted');
  assert.equal((await synchronizeDevelopment(review)).state, 'current');
  assert.equal(calls.filter(call => call.review).length, 1);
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
