import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { ReleaseCommandError } from '@xec-sh/ops/release';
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
  const services = { root, progress() {}, wait: async () => {}, preflight: async () => ({ sample, a, c }),
    async stage() { actions.push('stage'); if (fault.lost) throw Error('timeout'); },
    async prepareDelivery(nodeId, input) {
      imports.set(input.inboxId, input);
      const { inboxId, account, instance, state, receiverArtifact, operatorReview, planReview } = input;
      const directory = path.join(root, '.release-artifacts', 'host-delivery');
      const binding = path.join(directory, inboxId + '.json');
      const bytes = JSON.stringify({ schema: 1, inboxId, receiverArtifact, operatorReview,
        nodeId, sshFingerprint: p.sshFingerprint, endpointSha256: p.endpointSha256,
        account, instance, state, ...(planReview && { planReview }) }, null, 2) + '\n';
      await fs.mkdir(directory, { mode: 0o700, recursive: true });
      await fs.writeFile(binding, bytes, { mode: 0o600, flag: 'wx' });
      return { nodeId, inboxId, binding, phase: 'imported-locally', manifest: createHash('sha256').update(bytes).digest('hex'),
        activationAuthorized: false };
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
  return { p, file, actions, save, site, sample, fault, target, receipt, root, services, imports,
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
    throw Error('lost import');
  };
  await assert.rejects(ctx.run(), /lost import/);
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.equal(count, 2);
  assert.equal(ctx.actions.filter(x => x === 'operator').length, 1);
});

const interrupted = () => Object.assign(Error('interrupted'), { code: 'ECONNRESET' });
test('both local import replies can be lost in one command, each catalog is reviewed by its original digest', async t => {
  const ctx = await setup(t), { prepareDelivery, call } = ctx.services;
  const imports = new Map(), reviewed = [];
  ctx.services.prepareDelivery = async (node, opts) => {
    const receipt = await prepareDelivery(node, opts);
    imports.set(receipt.inboxId, receipt.manifest);
    throw opts.planReview ? new ReleaseCommandError('omnitron', 'EPIPE', '', '') : interrupted();
  };
  ctx.services.call = async args => {
    if (args[2] === 'delivery') {
      assert.equal(args[6], imports.get(args[4]));
      if (args[3] === 'review') reviewed.push(args[4]);
    }
    return call(args);
  };
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.equal(imports.size, 2);
  assert.deepEqual(reviewed, [...imports.keys()]);
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'save', 'check', 'plan', 'prepare', 'apply']);
});

test('the real local importer can lose a reply, but neither CLI import nor plan pass is repeated', async t => {
  const ctx = await setup(t), { plan } = ctx.services;
  const { nodeId, endpointSha256, sshFingerprint, requestId } = ctx.p;
  const calls = [];
  delete ctx.services.prepareDelivery;
  ctx.services.run = async (cwd, exe, args) => {
    assert.equal(cwd, ctx.root);
    assert.equal(exe, 'omnitron');
    assert.deepEqual(args.slice(0, 3), ['--json', 'fleet', 'rollout']);
    const op = args[3];
    calls.push(op);
    if (op === 'delivery-recipient' || op === 'status') {
      if (calls.indexOf(op) === calls.length - 1)
        throw new ReleaseCommandError('omnitron', 1, JSON.stringify({ ok: false, code: 'REQUEST_TIMEOUT' }), '');
      return JSON.stringify({ ok: true, data: { nodeId, endpointSha256, sshFingerprint } });
    }
    assert.equal(op, 'delivery-import');
    const bytes = await fs.readFile(args[4]), input = JSON.parse(bytes);
    ctx.imports.set(input.inboxId, { ...input, hostReview: input.planReview && h('b') });
    if (!input.planReview) throw new ReleaseCommandError('omnitron', 'EPIPE', '', '');
    return JSON.stringify({ ok: true, data: { inboxId: input.inboxId, activationAuthorized: false,
      manifest: createHash('sha256').update(bytes).digest('hex') } });
  };
  ctx.services.plan = async (version, opts, s) => {
    await s.run(ctx.root, 'omnitron', ['--json', 'fleet', 'rollout', 'status', requestId], { timeoutMs: 60_000 });
    return plan(version, opts);
  };
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.deepEqual(calls, ['delivery-recipient', 'delivery-recipient', 'delivery-import', 'status', 'status', 'status',
    'delivery-recipient', 'delivery-import', 'delivery-recipient']);
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'save', 'check', 'plan', 'prepare', 'apply']);
});

for (const failure of ['absent', 'binding drift', 'different bytes', 'registration drift', 'missing catalog', 'denied', 'contradiction', 'abort']) {
  test('a lost import does not authorize delivery on ' + failure, async t => {
    const ctx = await setup(t), { prepareDelivery, call } = ctx.services;
    const controller = new AbortController();
    ctx.services.signal = controller.signal;
    let count = 0, reviews = 0;
    ctx.services.prepareDelivery = async (node, opts) => {
      count++;
      const { binding } = await prepareDelivery(node, opts);
      if (failure === 'absent') await fs.unlink(binding);
      if (failure === 'binding drift') await fs.writeFile(binding, JSON.stringify({ ...JSON.parse(await fs.readFile(binding)), nodeId: randomUUID() }, null, 2) + '\n');
      if (failure === 'different bytes') await fs.appendFile(binding, ' ');
      if (failure === 'abort') controller.abort();
      if (failure === 'denied') throw Object.assign(Error('refused'), { code: 'DENIED' });
      if (failure === 'contradiction') throw new ReleaseCommandError('omnitron', 'EPIPE',
        JSON.stringify({ ok: false, code: 'REQUEST_TIMEOUT', error: 'refused', data: { inboxId: randomUUID() } }), '');
      throw interrupted();
    };
    ctx.services.call = async args => {
      if (args[2] === 'delivery-recipient' && count && failure === 'registration drift') return { ...await call(args), endpointSha256: h('c') };
      if (args[3] === 'review') {
        reviews++;
        if (failure === 'missing catalog') throw Error('No matching catalog');
      }
      return call(args);
    };
    await assert.rejects(ctx.run(), /interrupted|import|registration|catalog|refused|aborted/);
    assert.equal(count, 1);
    assert.equal(reviews, failure === 'missing catalog' ? 1 : 0);
    assert.deepEqual(ctx.actions, ['stage']);
  });
}

test('interruptions retry only the exact read, without restarting preflight, preview or Fleet stage', async t => {
  const ctx = await setup(t), { call, preflight } = ctx.services;
  const failures = new Map(), waits = [];
  let starts = 0;
  ctx.services.wait = async ms => waits.push(ms);
  ctx.services.preflight = async (policy, s) => {
    starts++;
    await s.call(['remote', 'status', policy.nodeId], 60_000);
    return preflight();
  };
  ctx.services.call = async (args, timeout) => {
    const key = JSON.stringify(args);
    if (!failures.has(key) && (args[0] === 'remote' || ['delivery-recipient', 'status', 'system-preview'].includes(args[2]) ||
        ['review', 'inspect'].includes(args[3]))) {
      failures.set(key, timeout);
      throw interrupted();
    }
    if (failures.has(key)) assert.ok(timeout > 0 && timeout <= failures.get(key));
    return args[0] === 'remote' ? {} : call(args);
  };
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.equal(starts, 1);
  assert.equal(failures.size, 9);
  assert.deepEqual(waits, Array(9).fill(1000));
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'save', 'check', 'plan', 'prepare', 'apply']);
});

for (const fault of ['transport', 'semantic', 'cancel', 'pin']) {
  test('status retry stops on ' + fault + ' without repeating stage', async t => {
    const ctx = await setup(t), { call } = ctx.services, waits = [];
    const controller = new AbortController();
    ctx.services.signal = controller.signal;
    ctx.services.wait = async ms => {
      waits.push(ms);
      if (fault === 'cancel') controller.abort();
      if (fault === 'pin') await ctx.save({ ...ctx.p, account: 'changed' });
    };
    let reads = 0;
    ctx.services.call = async args => {
      if (args[2] === 'status') {
        reads++;
        if (fault === 'semantic') throw Error('ECONNRESET denied');
        throw interrupted();
      }
      return call(args);
    };
    await assert.rejects(ctx.run(), /interrupted|denied|aborted|authorization/);
    assert.equal(reads, fault === 'transport' ? 4 : 1);
    assert.deepEqual(waits, fault === 'transport' ? [1000, 2000, 4000] : fault === 'semantic' ? [] : [1000]);
    assert.deepEqual(ctx.actions, ['stage']);
  });
}

for (const kind of ['stage', 'operator', 'plan']) test('a pre-dispatch refusal leaves ' + kind + ' resumable', async t => {
  const ctx = await setup(t), { call } = ctx.services;
  const history = path.join(ctx.root, '.release-artifacts', 'deployment', ctx.p.nodeId, ctx.p.requestId, 'operation.json');
  let before;
  ctx.services.call = async args => {
    if (!before && args[2] === 'delivery-recipient') {
      const bytes = await fs.readFile(history).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (bytes && JSON.parse(bytes).phase === kind + '-requested') {
        before = JSON.parse(bytes);
        await ctx.save({ ...ctx.p, account: 'changed' });
      }
    }
    return call(args);
  };
  await assert.rejects(ctx.run(), /authorization/);
  assert.ok(before);
  assert.equal(ctx.actions.includes(kind), false);
  const saved = JSON.parse(await fs.readFile(history));
  assert.equal(saved.phase, kind + '-not-dispatched');
  const owner = JSON.parse(await fs.readFile(path.join(ctx.root, '.release-artifacts', 'deployment', ctx.p.nodeId + '.json')));
  assert.equal(owner.terminal, kind === 'stage' ? 'not-dispatched' : undefined);
  assert.equal(saved.operator.inboxId, before.operator.inboxId);
  assert.equal(saved.plan.inboxId, before.plan.inboxId);
  assert.equal(kind === 'stage' ? saved.stageRequested : saved[kind].review, undefined);
  await ctx.save();
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'save', 'check', 'plan', 'prepare', 'apply']);
});

test('a refused first stage frees the node for a newly authorized deployment', async t => {
  const ctx = await setup(t), { call } = ctx.services;
  const history = path.join(ctx.root, '.release-artifacts', 'deployment', ctx.p.nodeId, ctx.p.requestId, 'operation.json');
  ctx.services.call = async args => {
    const registered = await call(args);
    if (args[2] === 'delivery-recipient') {
      const bytes = await fs.readFile(history).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (bytes && JSON.parse(bytes).stageRequested) return { ...registered, endpointSha256: h('9') };
    }
    return registered;
  };
  await assert.rejects(ctx.run(), /registration/);
  assert.deepEqual(ctx.actions, []);
  ctx.services.call = call;
  const requestId = randomUUID();
  await ctx.save({ ...ctx.p, requestId });
  assert.equal((await ctx.run(true)).requestId, requestId);
});

test('a lost plan dispatch still owns the node until an exact inspection succeeds', async t => {
  const ctx = await setup(t), { call } = ctx.services;
  let unavailable = true;
  ctx.services.call = async args => {
    if (args[3] === 'inspect' && ctx.imports.get(args[4])?.planReview && unavailable) throw interrupted();
    const result = await call(args);
    if (args[3] === 'plan') throw interrupted();
    return result;
  };
  await assert.rejects(ctx.run(), /interrupted/);
  await ctx.save({ ...ctx.p, requestId: randomUUID() });
  await assert.rejects(ctx.run(), /unfinished/);
  await ctx.save();
  unavailable = false;
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'save', 'check', 'plan', 'prepare', 'apply']);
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
