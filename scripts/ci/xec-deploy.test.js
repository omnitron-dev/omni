import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { command } from '../../.xec/commands/update.js';
import { platformDeployment as platform } from '../../apps/omnitron/src/shared/host-deployment-policy.ts';
import { deploy } from '../../.xec/host-update/deploy.js';

const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
const h = c => c.repeat(64);
async function setup(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'deployment-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'policy.json');
  const p = { schema: 1, kind: 'platform', requestId: randomUUID(), nodeId: randomUUID(),
    version: '1.0.2', targetCommit: 'c'.repeat(40), baseline: '/sealed/a/NATIVE.json', runtime: '/sealed/c/runtime',
    operatorDirectory: '/sealed/d', operatorReview: h('d'), receiverArtifact: h('e'), account: 'owner',
    instance: '/instance', state: '/state', endpointSha256: h('0'), sshFingerprint: 'SHA256:' + 'X'.repeat(43),
    machineSha256: h('1'), ownerUnitSha256: h('2'), guardianUnitSha256: h('3'), managedRegistry: true,
    stacks: ['one/dev', 'two/dev'], projects: [] };
  const save = (value = p) => fs.writeFile(file, JSON.stringify(value), { mode: 0o600 });
  await save();
  const a = { commit: 'a'.repeat(40), runtime: h('a') }, c = { commit: p.targetCommit, runtime: h('c') };
  const sample = { nodeId: p.nodeId, target: 'alpha', ownerId: randomUUID(), pids: { owner: 17 },
    apps: [{}, {}], stacks: p.stacks };
  const target = { nodeId: p.nodeId, name: sample.target, state: 'ready', ownerId: sample.ownerId,
    ownerPid: 17, previous: a.runtime, candidate: c.runtime, backupOperations: [] };
  const stage = { id: p.requestId, stage: true, state: 'planned', commit: c.commit, targets: [target] };
  const plan = { schema: 5, host: sample, publication: { commit: c.commit, version: p.version },
    pair: { stackReviews: { resources: { containers: [{}] } } } };
  const receipt = { review: h('9'), hostReview: h('b'), stacks: p.stacks, applications: 2, containers: 1 };
  const site = { review: h('f'), recipient: { ...p }, activationAuthorized: false };
  const actions = [], imports = new Map(), fault = {};
  let accepted = false;
  const services = { root, progress() {}, preflight: async () => ({ sample, a, c }),
    async stage() { actions.push('stage'); if (fault.lost) throw Error('timeout'); },
    async prepareDelivery(nodeId, input) {
      imports.set(input.inboxId, input);
      return { nodeId, inboxId: input.inboxId, phase: 'imported-locally', manifest: h('4'), activationAuthorized: false };
    },
    async plan(version, opts) {
      assert.equal(opts.direct, true);
      assert.equal(opts.stackReview.length, 4);
      assert.equal(version, p.version);
      actions.push(opts.check ? 'check' : 'save');
      return { plan, mode: opts.check ? 'rechecked' : 'saved', digest: h(opts.check && fault.changed ? '2' : 'b'),
        delivery: { sha256: h('8') } };
    },
    async call([, , kind, op, inboxId]) {
      if (kind === 'delivery-recipient') {
        const { nodeId, endpointSha256, sshFingerprint } = p;
        return { nodeId, endpointSha256, sshFingerprint };
      }
      if (kind === 'status') return stage;
      if (kind === 'system-preview') {
        actions.push('preview');
        return { revision: fault.drift ? actions.length : 4, reports: [{}, {}] };
      }
      assert.equal(kind, 'delivery');
      if (op === 'review') return { ...site, phase: 'reviewed' };
      const { planReview, hostReview } = imports.get(inboxId);
      if (op !== 'inspect') {
        actions.push(op);
        if (fault.lost) throw Error('timeout');
      }
      if (op === 'inspect' && fault.missing) throw Error('no remote delivery');
      return { ...site, phase: planReview ? 'plan-verified' : 'operator-verified', inboxId, planReview, hostReview };
    },
    async hostAuto(file, options) {
      const binding = JSON.parse(await fs.readFile(file));
      assert.equal(binding.revision, 4);
      assert.ok(imports.get(binding.inboxId).planReview);
      if (!accepted && !options.review) {
        actions.push('prepare');
        return { phase: 'prepared', receipt };
      }
      if (!accepted) {
        assert.equal(options.review, receipt.review);
        actions.push('apply');
        accepted = true;
        if (fault.after) throw Error('lost after acceptance');
      }
      return { phase: 'accepted', stableObservations: fault.unstable ? 1 : 2, targetCommit: c.commit };
    },
  };
  return { p, file, actions, save, site, sample, fault, target, receipt, root, services,
    run: (dryRun = false) => deploy(file, { dryRun }, services) };
}

test('deploy previews without a write and observes a completed request on the next call', async t => {
  const ctx = await setup(t);
  assert.equal((await ctx.run(true)).phase, 'qualified');
  assert.deepEqual(await fs.readdir(ctx.root), ['policy.json']);
  assert.deepEqual(ctx.actions, []);
  ctx.fault.lost = true;
  for (let i = 0; i < 2; i++) assert.equal((await ctx.run()).phase, 'accepted');
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'save', 'check', 'plan', 'prepare', 'apply']);
});
test('different requests cannot displace a pending deployment or retry an unconfirmed upload', async t => {
  const ctx = await setup(t);
  ctx.fault.missing = true;
  await assert.rejects(ctx.run(), /no remote/);
  await ctx.save({ ...ctx.p, requestId: randomUUID() });
  await assert.rejects(ctx.run(), /unfinished/);
  await ctx.save({ ...ctx.p, targetCommit: 'a'.repeat(40) });
  await assert.rejects(ctx.run(), /original/);
  await ctx.save();
  await assert.rejects(ctx.run(), /no remote/);
  assert.deepEqual(ctx.actions, ['stage', 'operator']);
  ctx.fault.missing = false;
  ctx.fault.after = true;
  await assert.rejects(ctx.run(), /lost after/);
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.equal(ctx.actions.filter(x => x === 'apply').length, 1);
});
for (const [title, before, message] of [
  ['unknown resource', c => c.target.backupOperations.push('pending'), /backup/],
  ['wrong machine', c => c.site.recipient.machineSha256 = h('2'), /site/],
  ['wrong unit', c => c.site.recipient.guardianUnitSha256 = h('5'), /site/],
  ['different selection', c => c.fault.drift = true, /selection/],
  ['different plan', c => c.fault.changed = true, /rechecked/],
  ['dropped app', c => c.receipt.applications--, /workload/],
  ['unexpected container', c => c.receipt.containers++, /workload/],
  ['extra stack', c => c.receipt.stacks = [...c.p.stacks, 'other/dev'], /workload/],
]) test('no activation on ' + title, async t => {
  const ctx = await setup(t);
  before(ctx);
  await assert.rejects(ctx.run(), message);
  assert.equal(ctx.actions.includes('apply'), false);
});
test('lost local import receipt is checked against the same sealed inbox without another upload', async t => {
  const ctx = await setup(t), original = ctx.services.prepareDelivery;
  let count = 0;
  ctx.services.prepareDelivery = async (nodeId, opts) => {
    const result = await original(nodeId, opts);
    if (++count !== 1) return result;
    const { account, instance, state, endpointSha256, sshFingerprint, receiverArtifact, operatorReview } = ctx.p;
    const directory = path.join(ctx.root, '.release-artifacts', 'host-delivery');
    await fs.mkdir(directory, { mode: 0o700 });
    await fs.writeFile(path.join(directory, opts.inboxId + '.json'), JSON.stringify({ schema: 1,
      inboxId: opts.inboxId, account, instance, state, endpointSha256, sshFingerprint,
      receiverArtifact, operatorReview, nodeId }, null, 2) + '\n', { mode: 0o600 });
    throw Error('lost import');
  };
  await assert.rejects(ctx.run(), /lost import/);
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.equal(count, 2);
  assert.equal(ctx.actions.filter(x => x === 'operator').length, 1);
});

test('one sample cannot complete the deployment', async t => {
  const ctx = await setup(t);
  ctx.fault.unstable = true;
  await assert.rejects(ctx.run(), /stable acceptance/);
  ctx.fault.unstable = false;
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.equal(ctx.actions.filter(x => x === 'apply').length, 1);
});
test('the same Xec command routes an existing project policy with global dry-run', async t => {
  const ctx = await setup(t);
  for (const patch of [{ extra: 1 }, { account: '-bad' }, { stacks: ['p/s', 'p/s'] },
    { projects: [{}] }, { instance: 'relative' }, { operatorReview: 'unsigned' }])
    assert.throws(() => platform.parse({ ...ctx.p, ...patch }));
  await ctx.save({ schema: 1, profile: {}, builder: {} });
  const program = new Command().option('--dry-run');
  let result;
  command(program, { root: ctx.root, stackAuto: (...args) => { result = args; } });
  await program.parseAsync(['--dry-run', 'update', 'deploy', ctx.file], { from: 'user' });
  assert.deepEqual(result, [ctx.file, { dryRun: true }]);
});
