import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { ReleaseCommandError } from '@xec-sh/ops/release';
import { command as receiverCommand } from '../../.xec/commands/host-receiver-bind.js';
import { command } from '../../.xec/commands/update.js';
import { platformDeployment as platform } from '../../apps/omnitron/src/shared/host-deployment-policy.ts';
import { deploy, revalidateDeployment, sealDeployment, supersedeDeployment } from '../../.xec/host-update/deploy.js';
import { inventory } from '../../.xec/host-update/inventory.js';
import { originalPrepare, pairPreviewSource, revalidateDigest, sealDigest } from '../../apps/omnitron/src/shared/system-preview.ts';

import { fleetTransitionTiming } from '../../apps/omnitron/src/shared/fleet-transition-timing.ts';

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
    apps: p.stacks.map(k => ({ name: k + '/api', generation: randomUUID(), origin: { state: 'unreported' } })), stacks: p.stacks };
  const target = { nodeId: p.nodeId, name: sample.target, state: 'ready', ownerId: sample.ownerId,
    ownerPid: 17, previous: a.runtime, candidate: c.runtime, backupOperations: [] };
  const stage = { id: p.requestId, stage: true, state: 'planned', commit: c.commit, targets: [target] };
  const plan = { schema: 5, host: sample, publication: { commit: c.commit, version: p.version },
    pair: { stackReviews: { resources: { containers: [{}] } } } };
  const receipt = { review: h('9'), hostReview: h('b'), stacks: p.stacks, applications: 2, containers: 1 };
  const site = { activationAuthorized: false };
  unitReview({ p, site }, { ownerUnitSha256: p.ownerUnitSha256, guardianUnitSha256: p.guardianUnitSha256 });
  const actions = [], imports = new Map(), fault = {};
  let accepted = false;
  const services = { root, progress() {}, wait: async () => {}, preflight: async () => ({ sample, a, c, operatorBytes: 124_595_154 }),
    async stage(_policy, _builds, beforeStage) {
      await beforeStage();
      actions.push('stage');
      if (fault.lost) throw Error('timeout');
    },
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
      assert.equal(opts.stackReview.length, p.stacks.length * 2);
      assert.equal(version, p.version);
      assert.equal(opts.save, true);
      assert.equal(opts.check, undefined);
      assert.equal(opts.operatorDirectory, p.operatorDirectory);
      assert.equal(opts.operatorReview, p.operatorReview);
      actions.push('review');
      return { plan, mode: 'rechecked', digest: h(fault.changed ? '2' : 'b'),
        delivery: { sha256: h('8'), descriptor: { hostReview: h('b') } } };
    },
    async call(args) {
      const [, , kind, op, inboxId] = args;
      if (kind === 'delivery-recipient') {
        const { nodeId, endpointSha256, sshFingerprint } = p;
        return { nodeId, endpointSha256, sshFingerprint };
      }
      if (kind === 'status') return stage;
      if (kind === 'system-preview') {
        actions.push('preview');
        const project = args[args.indexOf('--project') + 1], stack = args[args.indexOf('--stack') + 1];
        const apps = sample.apps.filter(app => app.name.startsWith(project + '/' + stack + '/'));
        const { source } = pairPreviewSource({ project, stack }, apps);
        const boot = { protocol: 1, mode: 'preserve', savedStart: h('7'), currentStart: h('7'), source };
        return { revision: fault.drift ? actions.length : 4, reports: [{ digest: h('6') }, { digest: h('6') }],
          boot: fault.boot ? fault.boot(boot) : boot };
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
        unitReview({ p, site }, { ownerUnitSha256: h('a'), guardianUnitSha256: h('b') });
        if (fault.after) throw Error('lost after acceptance');
      }
      return { phase: 'accepted', stableObservations: fault.unstable ? 1 : 2, targetCommit: c.commit,
        acceptedUnits: await options.observeUnits(services.call) };
    },
  };
  return { p, file, actions, save, site, sample, fault, target, receipt, root, services, imports,
    run: (dryRun = false) => deploy(file, { dryRun }, services) };
}

function unitReview(ctx, changes = {}) {
  const { nodeId, sshFingerprint, endpointSha256, operatorReview, machineSha256, account, instance, state } = ctx.p;
  const recipient = { schema: 1, kind: 'system-delivery-recipient', activationAuthorized: false,
    nodeId, sshFingerprint, endpointSha256, operatorReview, machineSha256, account, uid: 1001, gid: 1002, group: 'service',
    instance, state, anchor: '1:42', ownerUnitSha256: h('6'), guardianUnitSha256: h('7'), ...changes };
  ctx.site.recipient = Object.fromEntries(Object.entries(recipient).reverse());
  ctx.site.review = createHash('sha256').update(JSON.stringify(recipient)).digest('hex');
  return ctx.site.review;
}

test('deploy pins only a changed unit pair before first delivery, including on lost replies and resume', async t => {
  const ctx = await setup(t), { p, fault } = ctx;
  const policy = await fs.readFile(ctx.file, 'utf8');
  const resume = review => deploy(ctx.file, { review }, ctx.services);
  const original = unitReview(ctx);
  await assert.rejects(resume(original), /unsent/);
  await assert.rejects(ctx.run(), /different site/);
  await assert.rejects(resume(h('a')), /different site/);
  await assert.rejects(deploy(ctx.file, { dryRun: true, review: original }, ctx.services), /unsent/);
  for (const changes of [
    { nodeId: randomUUID() }, { sshFingerprint: 'SHA256:' + 'Z'.repeat(43) }, { endpointSha256: h('a') },
    { operatorReview: h('a') }, { machineSha256: h('a') }, { account: 'other' }, { instance: '/other' },
    { state: '/other' }, { extra: true }, { uid: 0 }, { gid: -1 }, { group: '' }, { anchor: '' },
    { ownerUnitSha256: p.ownerUnitSha256 }, { guardianUnitSha256: p.guardianUnitSha256 }, { guardianUnitSha256: 'bad' },
  ]) await assert.rejects(resume(unitReview(ctx, changes)), /different site/);
  unitReview(ctx);
  ctx.site.recipient.uid++;
  await assert.rejects(resume(original), /different site/);
  assert.deepEqual(ctx.actions, ['stage']);

  fault.lost = fault.missing = true;
  await assert.rejects(resume(unitReview(ctx)), /no remote delivery/);
  await assert.rejects(ctx.run(), /original native unit/);
  await assert.rejects(resume(unitReview(ctx, { anchor: '1:43' })), /original native unit/);
  await assert.rejects(resume(original), /different site/);
  assert.deepEqual(ctx.actions, ['stage', 'operator']);
  fault.lost = fault.missing = false;
  fault.after = true;
  await assert.rejects(resume(unitReview(ctx)), /lost after acceptance/);
  await assert.rejects(ctx.run(), /original native unit/);
  await assert.rejects(resume(h('b')), /original native unit/);
  assert.equal((await resume(original)).phase, 'accepted');
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'review', 'plan', 'prepare', 'apply']);
  assert.equal(ctx.imports.size, 2);
  assert.equal(await fs.readFile(ctx.file, 'utf8'), policy);
});

test('unit review cannot replace an already requested operator or authorize other deployment kinds', async t => {
  const ctx = await setup(t);
  ctx.fault.lost = ctx.fault.missing = true;
  await assert.rejects(ctx.run(), /no remote delivery/);
  await assert.rejects(deploy(ctx.file, { review: unitReview(ctx) }, ctx.services), /unsent/);
  assert.deepEqual(ctx.actions, ['stage', 'operator']);
  for (const policy of [{ kind: 'owner' }, { schema: 1, profile: 'local', builder: 'build' }]) {
    await ctx.save(policy);
    const program = new Command().exitOverride();
    command(program, { root: ctx.root });
    await assert.rejects(program.parseAsync(['update', 'deploy', ctx.file, '--review', h('a')], { from: 'user' }), /platform/);
  }
});

test('deploy binds a separate handoff intent across preflight, combined review and resume', async t => {
  const ctx = await setup(t);
  const handoffIntent = randomUUID();
  const { preflight, plan, stage } = ctx.services;
  const seen = [], builds = [];
  let staged;
  ctx.services.stage = (p, inputs, beforeStage) => {
    staged = inputs;
    return stage(p, inputs, beforeStage);
  };
  ctx.services.preflight = async (p, services) => {
    seen.push(['preflight', p.handoffIntent]);
    return { ...await preflight(p, services), builds };
  };
  ctx.services.plan = async (version, opts, services) => {
    assert.equal(services.preflightBuilds, builds);
    seen.push(['review', opts.handoffIntent]);
    const result = await plan(version, opts, services);
    result.plan.qualification = { intent: handoffIntent, verifiedJob: 71 };
    return result;
  };
  await ctx.save({ ...ctx.p, handoffIntent: 'unbound' });
  await assert.rejects(ctx.run(true), /handoffIntent/);
  assert.deepEqual(seen, []);
  await ctx.save({ ...ctx.p, handoffIntent });
  assert.equal((await ctx.run(true)).phase, 'qualified');
  assert.deepEqual(ctx.actions, []);
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.equal(staged, builds);
  assert.deepEqual(seen, ['preflight', 'preflight', 'review'].map(step => [step, handoffIntent]));
  await ctx.save({ ...ctx.p, handoffIntent: randomUUID() });
  await assert.rejects(ctx.run(), /original deployment policy/);
});

test('deploy refuses a plan missing the reviewed handoff intent or restore job before delivery', async t => {
  for (const missing of ['intent', 'verifiedJob']) {
    const ctx = await setup(t), handoffIntent = randomUUID();
    await ctx.save({ ...ctx.p, handoffIntent });
    const { plan } = ctx.services;
    ctx.services.plan = async (...args) => {
      const result = await plan(...args);
      result.plan.qualification = { intent: handoffIntent, verifiedJob: 71 };
      delete result.plan.qualification[missing];
      return result;
    };
    await assert.rejects(ctx.run(), /independently rechecked deployment plan differs/);
    assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'review']);
  }
});

test('verified Fleet replies need no extra inspection and a conflicting reply stops deployment', async t => {
  for (const conflict of [null, 'operator', 'plan']) {
    const ctx = await setup(t), { call } = ctx.services, writes = [];
    ctx.services.call = async args => {
      const reply = await call(args);
      if (args[2] === 'delivery' && args[3] !== 'review') {
        writes.push(args[3]);
        if (args[3] === conflict) return { ...reply, inboxId: randomUUID() };
      }
      return reply;
    };
    if (conflict) {
      await assert.rejects(ctx.run(), /Unconfirmed .* delivery/);
      assert.ok(!ctx.actions.includes('prepare'));
    } else assert.equal((await ctx.run()).phase, 'accepted');
    assert.deepEqual(writes, conflict === 'operator' ? ['operator'] : ['operator', 'plan']);
  }
});

test('direct deployment checks all archive and tree pins before any write, including unchanged apps', async t => {
  const ctx = await setup(t);
  const rows = ctx.p.stacks.map((key, i) => ({ name: key + '/api', manifestSha256: h('d'), artifactSha256: h('c'),
    from: h('a'), to: h(i ? 'a' : 'b') }));
  ctx.sample.apps = rows.map(({ name, manifestSha256, artifactSha256, from }) => ({
    name, generation: randomUUID(), origin: { state: 'confirmed', releaseId: 'old', manifestSha256, artifactSha256, treeSha256: from },
  }));
  for (const releaseTrees of [[], [rows[1]], [rows[0], rows[0]], [...rows].reverse(),
    [{ ...rows[0], name: 'outside' }], [{ ...rows[0], extra: true }], [{ ...rows[0], from: 'x' }]])
    assert.throws(() => platform.parse({ ...ctx.p, releaseTrees }));
  for (const releaseTrees of [rows.slice(0, 1), ...['manifestSha256', 'artifactSha256', 'from'].map(k =>
    [{ ...rows[0], [k]: h('f') }, rows[1]])]) {
    await ctx.save({ ...ctx.p, releaseTrees });
    await assert.rejects(ctx.run(), /release tree review|Release tree review/);
    assert.deepEqual(ctx.actions, []);
  }
  const received = [], follow = ctx.services.hostAuto;
  ctx.services.hostAuto = async (file, options) => {
    received.push(options.releaseTrees);
    return follow(file, options);
  };
  await ctx.save({ ...ctx.p, releaseTrees: rows });
  await ctx.run(true);
  assert.deepEqual(ctx.actions, []);
  await ctx.run();
  assert.deepEqual(received, [rows, rows]);
  await ctx.save({ ...ctx.p, releaseTrees: [{ ...rows[0], to: h('e') }, rows[1]] });
  await assert.rejects(ctx.run());
  assert.deepEqual(received, [rows, rows]);
});

for (const [failure, mutate] of [
  ['legacy operator', () => undefined],
  ['missing preserved approval', boot => ({ ...boot, savedStart: null })],
  ['relocated release', boot => ({ ...boot, currentStart: h('8') })],
  ['different source', boot => ({ ...boot, source: h('5') })],
  ['reconcile with preserve approval', boot => ({ ...boot, mode: 'reconcile' })],
  ['unapproved output', boot => ({ ...boot, details: 'private-only' })],
]) test('refuses ' + failure + ' before planning or issuing a preparation', async t => {
  const ctx = await setup(t);
  ctx.fault.boot = mutate;
  await assert.rejects(ctx.run(), /rollback preview|saved start|rollback review|launch source/);
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview']);
  if (failure === 'relocated release') {
    const file = path.join(ctx.root, '.release-artifacts/deployment', ctx.p.nodeId, ctx.p.requestId, 'boot-0.json');
    const result = JSON.parse(await fs.readFile(file));
    assert.equal(result.savedStart, h('7'));
    assert.equal(result.currentStart, h('8'));
    assert.equal(result.stop, h('6'));
  }
});

test('deploy previews without a write and observes a completed request on the next call', async t => {
  const ctx = await setup(t);
  assert.equal((await ctx.run(true)).phase, 'qualified');
  assert.deepEqual(await fs.readdir(ctx.root), ['policy.json']);
  assert.deepEqual(ctx.actions, []);
  ctx.fault.lost = true;
  for (let i = 0; i < 2; i++) assert.equal((await ctx.run()).phase, 'accepted');
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'review', 'plan', 'prepare', 'apply']);
});
function directSite({ p, sample }, epoch, commit = 'a'.repeat(40), version = '1.0.0') {
  const role = n => ({ version, commit, pid: 10 * epoch + n, dirty: false });
  const roles = { backend: role(6), owner: role(7), guardian: role(8) };
  return { nodeId: p.nodeId, target: sample.target, version, roles, pid: roles.backend.pid, build: roles.backend,
    errors: [], appsTotal: 2, appsOnline: 2,
    apps: p.stacks.map((key, i) => ({ name: key + '/api', mode: 'classic', pid: epoch * 10 + i, generation: randomUUID(),
      status: 'online', critical: true, restarts: 0, instances: 1, release: { state: 'unreported' } })),
    execution: { mode: 'resident', handoffSupported: true, phase: 'active', recovery: { status: 'ready' },
      owner: { id: epoch === 1 ? sample.ownerId : randomUUID(), pid: roles.owner.pid }, epoch,
      observedAgeMs: 0, connection: { status: 'connected' },
      supervision: { type: 'independent', guardianPid: roles.guardian.pid, ownerUnit: 'omnitron-owner.service',
        backendUnit: 'omnitron-daemon.service' },
      blockers: { backupOperations: 0, pipelineRuns: 0, fileTransfers: 0, releaseBuilds: 0, terminalSessions: 0 } } };
}

function healthy(site, timestamp) {
  const live = structuredClone(site);
  live.execution.connection.observedAt = new Date(timestamp).toISOString();
  live.health = { timestamp, overall: 'healthy', daemon: { status: 'healthy', indicators: [{ name: 'memory', status: 'pass' }] },
    apps: Object.fromEntries(live.apps.map(app => [app.name, { status: 'healthy', generation: app.generation,
      checks: [{ name: 'db', status: 'pass' }] }])) };
  return live;
}

const deploymentEvidence = async ({ root, p }) => JSON.parse(await fs.readFile(path.join(root,
  '.release-artifacts', 'deployment', p.nodeId, p.requestId, 'operation.json')));

async function historicalDelivery(t) {
  const ctx = await setup(t);
  const { root, p, sample, site, services, receipt } = ctx;
  const source = directSite(ctx, 1), commit = source.roles.owner.commit;
  Object.assign(sample, inventory(source, p.nodeId, commit));
  const { plan: makePlan, call } = services;
  const host = { schema: 5, host: sample, publication: { commit: p.targetCommit, version: p.version },
    rollout: p.requestId, baseline: { commit }, candidate: { commit: p.targetCommit },
    pair: { stage: { id: p.requestId }, stackReviews: { resources: { containers: [{}] } } } };
  const descriptor = { schema: 1, kind: 'system-transition-plan', activationAuthorized: false,
    operator: 'd'.repeat(40), operatorDigest: h('d'), hostReview: sha(host), planSha256: sha(host) };
  const planReview = sha(descriptor);
  receipt.hostReview = descriptor.hostReview;
  services.home = root;
  services.plan = async (...args) => ({ ...await makePlan(...args), plan: host, digest: descriptor.hostReview,
    delivery: { descriptor, sha256: planReview } });
  services.hostAuto = async () => { throw Error('unconfirmed preparation'); };
  const review = unitReview(ctx);
  const resume = () => deploy(ctx.file, { review }, services);
  await assert.rejects(ctx.run(), /different site/);
  await assert.rejects(resume(), /unconfirmed preparation/);
  const history = await deploymentEvidence(ctx);
  const { inboxId, manifest } = history.plan;
  const save = (file, value) => fs.writeFile(file, JSON.stringify(value), { mode: 0o600 });
  const historyFile = path.join(root, '.release-artifacts/deployment', p.nodeId, p.requestId, 'operation.json');
  assert.equal(history.operator.unitsReviewed, true);
  delete history.plan.sourceUnits;
  await save(historyFile, history);
  const dir = path.join(root, 'system-delivery-inputs', inboxId);
  await fs.mkdir(dir, { mode: 0o700, recursive: true });
  const verified = { request: { operation: 'plan', inboxId, manifest, review },
    inbox: { ...site, phase: 'inbox-ready', inboxId, planReview },
    observed: { ...site, phase: 'plan-verified', inboxId, planReview, hostReview: descriptor.hostReview,
      operator: descriptor.operator, operatorDigest: descriptor.operatorDigest, planSha256: descriptor.planSha256 } };
  const file = path.join(dir, 'verified.json');
  await fs.copyFile(path.join(root, '.release-artifacts/host-delivery', inboxId + '.json'), path.join(dir, 'manifest.json'));
  await save(path.join(dir, 'plan.json'), descriptor);
  await save(path.join(dir, 'host.json'), host);
  await save(file, verified);
  delete services.hostAuto;
  const journal = { schema: 1, source: sample, phase: 'unconfirmed', pending: 'prepare', nodeId: p.nodeId,
    targetCommit: p.targetCommit, endpointSha256: p.endpointSha256, sshFingerprint: p.sshFingerprint, version: p.version,
    ownerCommit: commit, backendCommit: commit, revision: 4, hostReview: receipt.hostReview, inboxId, manifest,
    recipientReview: review };
  const after = directSite(ctx, 2, p.targetCommit, p.version), steps = [];
  let timestamp = 1_800_000_000_000;
  services.call = async args => {
    if (args[0] === 'remote') return healthy(journal.phase === 'accepted' ? after : source, timestamp += 2000);
    if (args[2] !== 'system-transition') return call(args);
    const op = args[3];
    if (op === 'status') return structuredClone(journal);
    steps.push(op);
    assert.ok(['observe-prepare', 'apply'].includes(op));
    assert.equal(args[4], inboxId);
    assert.equal(args[6], manifest);
    assert.equal(args[8], review);
    delete journal.pending;
    journal.phase = op === 'observe-prepare' ? 'prepared' : 'accepted';
    journal.receipt = { ...receipt, phase: journal.phase, nativeReview: h('1'), residentReview: h('2') };
    if (op === 'observe-prepare') return structuredClone(journal);
    unitReview(ctx, { ownerUnitSha256: h('a'), guardianUnitSha256: h('b') });
    return journal.receipt;
  };
  return { ctx, resume, journal, file, dir, verified, save, steps, history };
}

test('recover a legacy reviewed source from its verified delivery and observe an existing prepare without dispatch', async t => {
  const { ctx, journal, resume, steps, history } = await historicalDelivery(t);
  await assert.rejects(ctx.run(), /original native unit/);
  journal.version = '1.0.3';
  await assert.rejects(resume(), /approved platform version/);
  journal.version = ctx.p.version;
  assert.deepEqual(await deploymentEvidence(ctx), history);
  assert.deepEqual(steps, []);
  const result = await resume();
  assert.equal(result.phase, 'accepted');
  assert.deepEqual(result.acceptedUnits, { nodeId: ctx.p.nodeId, targetCommit: ctx.p.targetCommit,
    version: ctx.p.version, recipientReview: ctx.site.review, ownerUnitSha256: h('a'), guardianUnitSha256: h('b') });
  assert.deepEqual((await resume()).acceptedUnits, result.acceptedUnits);
  assert.deepEqual(steps, ['observe-prepare', 'apply']);
});

test('legacy evidence cannot be replaced by a different, incomplete, duplicated or non-private delivery', async t => {
  const { ctx, resume, file, verified, steps, save, dir, history } = await historicalDelivery(t);
  for (const change of [
    v => { v.request.manifest = h('0'); }, v => { v.request.inboxId = randomUUID(); },
    v => { v.inbox.recipient.anchor = '9:42'; }, v => { v.observed.recipient.uid++; },
    v => { v.observed.recipient.ownerUnitSha256 = ctx.p.ownerUnitSha256; },
    v => { v.observed.hostReview = h('1'); }, v => { v.observed.phase = 'operator-verified'; },
    v => { v.observed.planReview = h('1'); }, v => { v.observed.operator = 'a'.repeat(40); },
    v => { v.observed.activationAuthorized = true; }, v => { delete v.inbox; },
  ]) {
    const copy = structuredClone(verified);
    change(copy);
    await save(file, copy);
    await assert.rejects(resume(), /Unconfirmed original service/);
  }
  await fs.writeFile(file, '{"request":null,' + JSON.stringify(verified).slice(1));
  await assert.rejects(resume(), /Duplicate JSON key/);
  await save(file, verified);
  await fs.chmod(file, 0o644);
  await assert.rejects(resume(), /mode/);
  await fs.chmod(file, 0o600);
  await fs.link(file, file + '.copy');
  await assert.rejects(resume(), /mode/);
  await fs.unlink(file);
  await fs.symlink(file + '.copy', file);
  await assert.rejects(resume(), { code: 'ELOOP' });
  await fs.unlink(file);
  await assert.rejects(resume(), { code: 'ENOENT' });
  await fs.rename(file + '.copy', file);
  await fs.appendFile(path.join(dir, 'host.json'), ' ');
  await assert.rejects(resume(), /reviewed digest/);
  assert.deepEqual(await deploymentEvidence(ctx), history);
  assert.deepEqual(steps, []);
});

test('legacy confirmation rechecks the original bytes before allowing apply', async t => {
  const { ctx, file, verified, save, resume, steps } = await historicalDelivery(t);
  const call = ctx.services.call;
  ctx.services.call = async args => {
    const result = await call(args);
    if (args[3] === 'observe-prepare') await save(file, { ...verified, observed: { ...verified.observed, review: h('a') } });
    return result;
  };
  await assert.rejects(resume(), /Unconfirmed original service/);
  assert.deepEqual(steps, ['observe-prepare']);
  assert.equal((await deploymentEvidence(ctx)).acceptedUnits, undefined);
});

test('direct deploy refuses a stale serving binary version even when all three reported roles agree', async t => {
  const { ctx, resume, steps } = await historicalDelivery(t);
  const call = ctx.services.call;
  ctx.services.call = async args => {
    const response = await call(args);
    if (args[0] === 'remote') response.build = { ...response.build, version: '1.0.6' };
    return response;
  };
  await assert.rejects(resume(), /backend build version/);
  assert.deepEqual(steps, ['observe-prepare']);
  assert.equal((await deploymentEvidence(ctx)).acceptedUnits, undefined);
});

test('direct deploy brackets the installed unit receipt with healthy observations and resumes only reads', async t => {
  const ctx = await setup(t), { p, sample, services } = ctx;
  const { call } = services;
  delete services.hostAuto;
  const commit = 'a'.repeat(40), before = directSite(ctx, 1), after = directSite(ctx, 2, p.targetCommit, p.version);
  Object.assign(sample, inventory(before, p.nodeId, commit));
  const journal = { schema: 1, source: sample, phase: 'delivered', nodeId: p.nodeId, targetCommit: p.targetCommit,
    endpointSha256: p.endpointSha256, sshFingerprint: p.sshFingerprint, version: '1.0.3',
    ownerCommit: commit, backendCommit: commit, revision: 4, hostReview: ctx.receipt.hostReview };
  const sequence = [];
  let timestamp = 1_800_000_000_000, unavailable = true, disconnect = true;
  services.call = async args => {
    if (args[0] === 'remote') {
      if (journal.phase === 'accepted') sequence.push('health');
      return healthy(journal.phase === 'accepted' ? after : before, timestamp += 2000);
    }
    if (journal.phase === 'accepted' && args[2] === 'delivery') {
      assert.deepEqual(args, ['fleet', 'rollout', 'delivery', 'review', journal.inboxId, '--manifest', journal.manifest]);
      sequence.push('units');
      if (unavailable) throw Error('post-activation observation unavailable');
      if (disconnect) { disconnect = false; throw interrupted(); }
    }
    if (args[2] !== 'system-transition') return call(args);
    const [, , , op, inboxId, , manifest, , recipientReview] = args;
    if (!journal.inboxId) Object.assign(journal, { inboxId, manifest, recipientReview });
    if (op === 'status') return structuredClone(journal);
    ctx.actions.push(op);
    journal.phase = op === 'prepare' ? 'prepared' : 'accepted';
    journal.receipt = { ...ctx.receipt, phase: journal.phase, nativeReview: h('1'), residentReview: h('2') };
    if (op === 'apply') unitReview(ctx, { ownerUnitSha256: h('a'), guardianUnitSha256: h('b') });
    return journal.receipt;
  };
  await assert.rejects(ctx.run(), /approved platform version/);
  assert.equal(ctx.actions.includes('prepare'), false);
  journal.version = p.version;
  await assert.rejects(ctx.run(), /observation unavailable/);
  assert.equal((await deploymentEvidence(ctx)).terminal, undefined);
  unavailable = false;
  sequence.length = 0;
  const expected = { nodeId: p.nodeId, version: p.version, targetCommit: p.targetCommit, recipientReview: ctx.site.review,
    ownerUnitSha256: h('a'), guardianUnitSha256: h('b') };
  assert.deepEqual((await ctx.run()).acceptedUnits, expected);
  assert.deepEqual(sequence, ['health', 'units', 'units', 'health', 'health', 'units', 'health']);
  sequence.length = 0;
  assert.deepEqual((await ctx.run()).acceptedUnits, expected);
  assert.deepEqual(sequence, ['health', 'units', 'health']);
  const history = await deploymentEvidence(ctx);
  assert.equal(history.terminal, 'accepted');
  assert.deepEqual(history.acceptedUnits, expected);
  assert.deepEqual(history.plan.sourceUnits, { ownerUnitSha256: p.ownerUnitSha256, guardianUnitSha256: p.guardianUnitSha256 });
  unitReview(ctx);
  await assert.rejects(ctx.run(), /saved acceptance/);
  assert.deepEqual(await deploymentEvidence(ctx), history);
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'review', 'plan', 'prepare', 'apply']);
});

test('installed unit evidence refuses recipient drift, stale or exchanged units and altered replies', async t => {
  const ctx = await setup(t), { p, site } = ctx;
  ctx.fault.after = true;
  await assert.rejects(ctx.run(), /lost after acceptance/);
  for (const changes of [
    { nodeId: randomUUID() }, { endpointSha256: h('a') }, { sshFingerprint: 'SHA256:' + 'Y'.repeat(43) },
    { account: 'other' }, { machineSha256: h('5') }, { state: '/other' }, { instance: '/other' },
    { operatorReview: h('4') }, { uid: 1003 }, { gid: 1004 }, { group: 'different' }, { anchor: '9:42' },
    { ownerUnitSha256: p.ownerUnitSha256 }, { guardianUnitSha256: p.guardianUnitSha256 },
    { ownerUnitSha256: p.guardianUnitSha256, guardianUnitSha256: p.ownerUnitSha256 },
    { ownerUnitSha256: h('7') }, { ownerUnitSha256: 'bad' }, { extra: true },
  ]) {
    unitReview(ctx, changes);
    await assert.rejects(ctx.run(), /Installed service/);
  }
  unitReview(ctx);
  site.review = h('0');
  await assert.rejects(ctx.run(), /Installed service/);
  unitReview(ctx);
  site.activationAuthorized = true;
  await assert.rejects(ctx.run(), /Installed service/);
  assert.equal((await deploymentEvidence(ctx)).acceptedUnits, undefined);
  site.activationAuthorized = false;
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.equal(ctx.actions.filter(x => x === 'apply').length, 1);
});

test('deploy retains the original request until the actual host-auto confirms healthy rollback', async t => {
  const ctx = await setup(t), { p, sample, services } = ctx;
  const { call } = services;
  delete services.hostAuto;
  const commit = 'a'.repeat(40);
  const before = directSite(ctx, 1), restored = directSite(ctx, 3);
  Object.assign(sample, inventory(before, p.nodeId, commit));
  const journal = { schema: 1, source: sample, phase: 'delivered', nodeId: p.nodeId, targetCommit: p.targetCommit,
    endpointSha256: p.endpointSha256, sshFingerprint: p.sshFingerprint, version: p.version,
    ownerCommit: commit, backendCommit: commit, revision: 4, hostReview: ctx.receipt.hostReview };
  let timestamp = 1_800_000_000_000, failed = true;
  services.call = async args => {
    if (args[0] === 'remote') {
      assert.deepEqual(args, ['remote', 'status', sample.target, '--health']);
      const live = healthy(journal.phase === 'rolled-back' ? restored : before, timestamp += 2000);
      if (failed && journal.phase === 'rolled-back') live.health.apps[live.apps[1].name].status = 'degraded';
      return live;
    }
    if (args[2] !== 'system-transition') return call(args);
    const [, , , op, inboxId, , manifest, , recipientReview] = args;
    if (!journal.inboxId) Object.assign(journal, { inboxId, manifest, recipientReview });
    if (op === 'status') return structuredClone(journal);
    ctx.actions.push(op);
    journal.phase = op === 'prepare' ? 'prepared' : 'rolled-back';
    journal.receipt = { ...ctx.receipt, phase: journal.phase, nativeReview: h('1'), residentReview: h('2') };
    if (op === 'apply') throw interrupted();
    return journal.receipt;
  };
  await assert.rejects(ctx.run(), { code: 'HOST_HEALTH_UNCONFIRMED' });
  await ctx.save({ ...p, requestId: randomUUID() });
  await assert.rejects(ctx.run(), /unfinished/);
  await ctx.save();
  failed = false;
  await assert.rejects(ctx.run(), { code: 'HOST_ROLLBACK_VERIFIED' });
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'review', 'plan', 'prepare', 'apply']);
  const active = path.join(ctx.root, '.release-artifacts', 'deployment', p.nodeId + '.json');
  assert.equal(JSON.parse(await fs.readFile(active)).terminal, 'rolled-back');
  assert.equal((await deploymentEvidence(ctx)).acceptedUnits, undefined);
});

const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function supersession(t, { changed = {}, delay = 1, relocated = false, single = false, operatorReview } = {}) {
  const ctx = await setup(t);
  const { p, sample, services, root } = ctx;
  if (single) {
    if (operatorReview) p.operatorReview = operatorReview;
    p.stacks.pop();
    await ctx.save();
  }
  const commit = 'a'.repeat(40);
  const source = directSite(ctx, 1);
  if (single) source.appsTotal = source.appsOnline = 1;
  const seal = (host, tree, at) => {
    for (const [i, app] of host.apps.entries()) {
      app.name = p.stacks[i] + '/app' + i;
      app.release = { state: 'confirmed', releaseId: 'build', manifestSha256: h('a'),
        artifactSha256: h('b'), treeSha256: i ? h('e') : tree, launchId: app.generation,
        observedAt: new Date(at).toISOString(), basis: 'verified-launch' };
    }
  };
  if (relocated) seal(source, h('5'), 100);
  Object.assign(sample, inventory(source, p.nodeId, commit));
  unitReview(ctx, { ownerUnitSha256: p.ownerUnitSha256, guardianUnitSha256: p.guardianUnitSha256 });
  const plan = (id, time) => ({ schema: 5, rollout: id, host: sample, baseline: { commit }, candidate: { commit: p.targetCommit },
    publication: { commit: p.targetCommit, version: p.version },
    pair: { stage: { id, updatedAt: new Date(time).toISOString(), createdAt: new Date(time).toISOString() },
      stackReviews: { resources: { containers: [{ name: 'shared', id: h('5') }] } } } });
  const initial = plan(p.requestId, 1000), replacement = plan(randomUUID(), 1000 + delay);
  const originalPlan = services.plan;
  services.plan = async (...args) => {
    const result = await originalPlan(...args);
    result.plan = initial;
    result.digest = result.delivery.descriptor.hostReview = sha(initial);
    return result;
  };
  services.hostAuto = async () => { throw Error('prepare unconfirmed'); };
  await assert.rejects(ctx.run(), /prepare unconfirmed/);
  const base = path.join(root, '.release-artifacts', 'deployment');
  const active = path.join(base, p.nodeId + '.json');
  const history = path.join(base, p.nodeId, p.requestId, 'operation.json');
  const read = async file => JSON.parse(await fs.readFile(file));
  const save = (file, value) => fs.writeFile(file, JSON.stringify(value), { mode: 0o600 });
  const old = await read(path.join(path.dirname(history), 'transition.json'));
  const journal = async (binding, host, site) => {
    const dir = path.join(root, 'system-delivery-inputs', binding.inboxId);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await save(path.join(dir, 'host.json'), host);
    await save(path.join(dir, 'verified.json'), { observed: { ...site, phase: 'plan-verified',
      inboxId: binding.inboxId, hostReview: binding.hostReview, planReview: h('8') } });
    return { ...binding, source: sample, version: p.version, ownerCommit: commit, backendCommit: commit,
      endpointSha256: p.endpointSha256, sshFingerprint: p.sshFingerprint };
  };
  const before = { ...await journal(old, initial, ctx.site), phase: 'unconfirmed', pending: 'prepare' };
  const next = { ...old, inboxId: randomUUID(), manifest: h('7'), hostReview: sha(replacement),
    recipientReview: unitReview(ctx, { ownerUnitSha256: p.ownerUnitSha256, guardianUnitSha256: p.guardianUnitSha256,
      operatorReview: h('8'), ...changed }) };
  const accepted = path.join(root, 'accepted.json');
  await save(accepted, next);
  const after = { ...await journal(next, replacement, ctx.site), phase: 'accepted', receipt: {
    ...ctx.receipt, hostReview: next.hostReview, phase: 'accepted', nativeReview: h('1'), residentReview: h('2') } };
  const live = directSite(ctx, 2, p.targetCommit, p.version);
  if (relocated) seal(live, h('6'), 400);
  const seen = [];
  const call = async args => {
    seen.push(args);
    if (args[0] === 'remote') {
      assert.deepEqual(args, ['remote', 'status', p.nodeId, '--health']);
      return healthy(live, 1_800_000_000_000 + seen.length * 2000);
    }
    if (args[2] === 'delivery-recipient') return services.call(args);
    assert.deepEqual(args.slice(0, 4), ['fleet', 'rollout', 'system-transition', 'status']);
    assert.ok([old.inboxId, next.inboxId].includes(args[4]));
    return structuredClone(args[4] === old.inboxId ? before : after);
  };
  const options = { ...services, call, home: root };
  const reconcile = review => supersedeDeployment(p.nodeId, p.requestId, accepted, { review }, options);
  return { ...ctx, source, active, history, read, before, after, options, live, seen, next, saveFile: save, reconcile };
}

async function unresolvedPrepare(t, operators) {
  const ctx = await supersession(t, { single: true, relocated: true, operatorReview: operators?.[0].review });
  const { p, before, options, root } = ctx;
  const pins = { operatorInbox: randomUUID(), operatorManifest: h('0'), operatorRecipient: h('6'),
    priorReview: h('2'), priorHostReview: h('3'), priorNativeReview: h('4'), priorResidentReview: h('5') };
  if (operators) Object.assign(pins, await bindOperator(ctx, operators[1], 'operator'));
  const file = path.join(root, 'pins.json');
  await ctx.saveFile(file, pins);
  const { inboxId, manifest, recipientReview, revision, hostReview } = before;
  const { source } = pairPreviewSource({ project: 'one', stack: 'dev' }, before.source.apps);
  const evidence = { requestId: p.requestId, nodeId: p.nodeId, inboxId, manifest, recipientReview, revision, hostReview,
    ...pins, sourceUnits: { ownerUnitSha256: p.ownerUnitSha256, guardianUnitSha256: p.guardianUnitSha256 },
    attemptSha256: sha(originalPrepare(before)), stateSha256: h('8'),
    boot: { protocol: 1, mode: 'preserve', source, savedStart: h('0'), currentStart: h('1') } };
  const calls = [], fault = {};
  const call = async (argv, timeout) => {
    if (argv[2] !== 'system-seal') return options.call(argv, timeout);
    const op = argv[3];
    calls.push(op);
    const sealReview = sealDigest(evidence);
    assert.deepEqual(argv, ['fleet', 'rollout', 'system-seal', op, inboxId, '--manifest', manifest,
      '--recipient-review', recipientReview, '--revision', String(revision), '--host-review', hostReview,
      '--operator-inbox', pins.operatorInbox, '--operator-manifest', pins.operatorManifest,
      '--operator-recipient', pins.operatorRecipient, ...(op === 'review' ? [] : ['--seal-review', sealReview])]);
    if (op === 'seal' && fault.lost) throw Error('lost seal response');
    return { schema: 1, phase: op === 'review' ? 'reviewed' : 'sealed', evidence: structuredClone(evidence), sealReview };
  };
  const seal = (review, observe = false) =>
    sealDeployment(p.nodeId, p.requestId, file, { review, observe }, { ...options, call });
  return { ...ctx, pins, evidence, calls, fault, seal };
}

test('deploy seals only an independently observed blocked prepare under its original deployment lock', async t => {
  const ctx = await unresolvedPrepare(t);
  const { review, phase } = await ctx.seal();
  assert.equal(phase, 'reviewed');
  assert.equal((await ctx.read(ctx.active)).terminal, undefined);
  assert.equal((await ctx.seal(review)).phase, 'sealed');
  assert.deepEqual(ctx.calls, ['review', 'review', 'seal', 'observe']);
  assert.equal((await ctx.read(ctx.active)).terminal, 'sealed');
  assert.equal((await ctx.read(ctx.history)).sealed.proof.sealReview, review);
  await assert.rejects(ctx.run(), /cannot be resumed/);
  await assert.rejects(ctx.seal(review));
  assert.equal((await ctx.seal(review, true)).phase, 'sealed');
  assert.equal(ctx.calls.filter(x => x === 'seal').length, 1);
});

test('a lost seal reply permits only observation, never a second dispatch or another deploy', async t => {
  const ctx = await unresolvedPrepare(t);
  const { review } = await ctx.seal();
  ctx.fault.lost = true;
  await assert.rejects(ctx.seal(review), /lost seal/);
  await assert.rejects(ctx.run(), /cannot be resumed/);
  await assert.rejects(ctx.reconcile(), /pending preparation seal/);
  await assert.rejects(ctx.seal(review), /Observe/);
  await assert.rejects(ctx.seal(h('3'), true), /Observe/);
  assert.equal((await ctx.read(ctx.active)).terminal, undefined);
  assert.equal((await ctx.seal(review, true)).phase, 'sealed');
  assert.deepEqual(ctx.calls, ['review', 'review', 'seal', 'observe']);
});

test('a different prior acceptance, state, or pending operation cannot retire a deployment', async t => {
  const ctx = await unresolvedPrepare(t);
  const { review } = await ctx.seal();
  ctx.evidence.priorReview = h('b');
  await assert.rejects(ctx.seal(review), /Different host/);
  ctx.evidence.priorReview = ctx.pins.priorReview;
  ctx.evidence.stateSha256 = h('9');
  await assert.rejects(ctx.seal(review), /Different preparation seal/);
  ctx.before.pending = 'apply';
  await assert.rejects(ctx.seal(review));
  assert.deepEqual(ctx.calls, ['review', 'review', 'review']);
  assert.equal((await ctx.read(ctx.active)).terminal, undefined);
});

async function relocatedDelivery(t) {
  const ctx = await supersession(t, { relocated: true });
  const { root, next, source, live, after, saveFile, options, p } = ctx;
  after.externalReview = after.receipt.review;
  const pin = async (name, data) => {
    const file = path.join(root, name + '.json');
    await saveFile(file, data);
    return { file, sha256: sha(data) };
  };
  const status = (host, at) => pin(String(at), { ok: true, data: healthy(host, at) });
  const declaration = { schema: 1, kind: 'historical-relocation', externalReview: after.externalReview,
    hostReview: next.hostReview, nodeId: p.nodeId, inboxId: next.inboxId, revision: next.revision,
    before: [await status(source, 200), await status(source, 300)],
    after: [await status(live, 500), await status(live, 600)],
    comparison: await pin('comparison', { pairs: { app0: [h('5'), h('6')], app1: [h('e'), h('e')] },
      links: [3, 0], diff: [0, 0],
      source: 'service receipts and diff -qr --no-dereference excluding only .omnitron-release.json' }) };
  const file = path.join(root, 'witness.json');
  await saveFile(file, declaration);
  const close = review => supersedeDeployment(p.nodeId, p.requestId, path.join(root, 'accepted.json'),
    { review, relocationEvidence: file }, options);
  return { ...ctx, close, declaration, file, pin };
}

test('historical supersession requires named original and accepted launches and binds their files to review', async t => {
  const ctx = await relocatedDelivery(t);
  await assert.rejects(ctx.reconcile(), /Unexpected application/);
  const { review } = await ctx.close();
  assert.equal((await ctx.close(review)).phase, 'superseded');
  const proof = (await ctx.read(ctx.history)).supersession;
  assert.match(proof.relocation, /^[0-9a-f]{64}$/);
  assert.equal((await ctx.close(review)).review, review);
  assert.equal(ctx.seen.filter(argv => argv[0] === 'remote').length, 7);
});

test('no unobserved tree, launch, label, receipt, evidence path or file replacement can close a prepare', async t => {
  const ctx = await relocatedDelivery(t);
  const { close, after, live, declaration, active, history, read, file, saveFile, pin } = ctx;
  const prior = await read(active), record = await read(history);
  const { review } = await close();
  for (const change of [
    c => { delete c.after.externalReview; },
    c => { c.after.externalReview = h('b'); },
    c => { c.live.apps[0].release.basis = 'unknown'; },
    c => { c.live.apps[0].release.treeSha256 = h('1'); },
    c => { c.live.apps[0].release.artifactSha256 = h('9'); },
    c => { c.live.apps[0].release.observedAt = new Date(450).toISOString(); },
    c => { c.live.apps[0].release.launchId = c.live.apps[0].generation = randomUUID(); },
    c => { c.live.apps[0].name = 'one/dev/app2'; },
  ]) {
    const saved = structuredClone({ after, live });
    change(ctx);
    await assert.rejects(close(review));
    Object.assign(after, saved.after);
    Object.assign(live, saved.live);
  }
  const old = await read(declaration.comparison.file);
  const changed = { ...declaration, comparison: await pin('alternate', old) };
  await saveFile(file, changed);
  await assert.rejects(close(review), /differs from the reviewed/);
  old.pairs.app0.reverse();
  await saveFile(file, { ...declaration, comparison: await pin('wrong', old) });
  await assert.rejects(close(), /historical release/);
  await saveFile(file, declaration);
  ctx.options.wait = async () => fs.appendFile(declaration.after[1].file, ' ');
  await assert.rejects(close(), /historical release/);
  assert.deepEqual(await read(active), prior);
  assert.deepEqual(await read(history), record);
});

test('only the reviewed, independently accepted replacement retires an unconfirmed prepare without any dispatch', async t => {
  const ctx = await supersession(t);
  const { active, history, read, reconcile } = ctx;
  const prior = await read(history), pending = await read(active);
  const preview = await reconcile();
  assert.equal(preview.phase, 'reviewed');
  assert.equal(ctx.seen.filter(args => args[0] === 'remote').length, 2);
  assert.deepEqual(await read(active), pending);
  assert.deepEqual(await read(history), prior);
  await assert.rejects(reconcile(h('0')), /reviewed replacement/);
  const result = await reconcile(preview.review);
  assert.equal(result.phase, 'superseded');
  assert.equal(result.original, 'unconfirmed');
  assert.deepEqual(await read(active), { ...pending, terminal: 'superseded', review: preview.review });
  const { terminal, supersession: proof, ...preserved } = await read(history);
  assert.deepEqual(preserved, prior);
  assert.equal(terminal, 'superseded');
  assert.equal(proof.acceptance, sha(ctx.after));
  assert.deepEqual(await reconcile(preview.review), result);
  await assert.rejects(ctx.run(), /cannot be resumed/);
  await ctx.save({ ...ctx.p, requestId: randomUUID() });
  assert.equal((await ctx.run(true)).phase, 'qualified');
  await ctx.saveFile(history, { ...prior, terminal, supersession: { ...proof, current: h('0') } });
  await assert.rejects(ctx.run(true), /Supersession differs/);
});

test('a crash between retirement records retains the fence until the same reviewed evidence is verified', async t => {
  const ctx = await supersession(t);
  const { reconcile, options, active, history, read } = ctx;
  const { review } = await reconcile(), pending = await read(active);
  const { call } = options;
  options.call = async argv => {
    if ((await read(history)).terminal) throw Error('lost after first write');
    return call(argv);
  };
  await assert.rejects(reconcile(review), /lost after first write/);
  assert.deepEqual(await read(active), pending);
  assert.equal((await read(history)).terminal, 'superseded');
  await assert.rejects(ctx.run(), /cannot be resumed/);
  await ctx.save({ ...ctx.p, requestId: randomUUID() });
  await assert.rejects(ctx.run(true), /unfinished/);
  options.call = call;
  await assert.rejects(reconcile(h('2')), /reviewed replacement/);
  assert.equal((await reconcile(review)).phase, 'superseded');
});

for (const [description, fault] of [
  ['apply in doubt', ctx => { ctx.before.pending = 'apply'; }],
  ['recovery in doubt', ctx => { ctx.before.pending = 'recover'; }],
  ['only a delivery', ctx => { ctx.after.phase = 'delivered'; delete ctx.after.receipt; }],
  ['different native review', ctx => { ctx.after.receipt.nativeReview = h('6'); }],
  ['new generation', ctx => { ctx.live.apps[0].generation = randomUUID(); }],
  ['new process with same generation', ctx => { ctx.live.apps[0].pid += 500; }],
  ['registration drift', ctx => { ctx.p.endpointSha256 = h('b'); }],
  ['activity', ctx => { ctx.live.execution.blockers.backupOperations = 1; }],
  ['journal advances during health window', ctx => { ctx.options.wait = async () => { ctx.before.pending = 'apply'; }; }],
]) test('no supersession on ' + description, async t => {
  const ctx = await supersession(t);
  const { active, history, read, reconcile } = ctx;
  const prior = await read(history), pending = await read(active);
  const { review } = await reconcile();
  fault(ctx);
  await assert.rejects(reconcile(review));
  assert.deepEqual(await read(active), pending);
  assert.deepEqual(await read(history), prior);
});

test('a newer process cannot vouch for a different instance or an earlier handoff', async t => {
  for (const change of [{ delay: -1 }, { changed: { machineSha256: h('7') } }, { changed: { anchor: '2:10' } }]) {
    const ctx = await supersession(t, change);
    await assert.rejects(ctx.reconcile(), /later replacement/);
    assert.equal(ctx.seen.some(argv => argv[0] === 'remote'), false);
    assert.equal((await ctx.read(ctx.active)).terminal, undefined);
  }
});

test('a global dry run cannot commit a supersession even with explicit review', async t => {
  const ctx = await setup(t);
  const program = new Command().option('--dry-run').exitOverride();
  command(program, { root: ctx.root, run: () => assert.fail('No command allowed') });
  await assert.rejects(program.parseAsync(['--dry-run', 'update', 'supersede-deploy', ctx.p.nodeId, ctx.p.requestId,
    '--accepted', ctx.file, '--review', h('a')], { from: 'user' }), /either a preview or its review/);
});

test('different requests cannot displace a pending deployment or retry an unconfirmed upload', async t => {
  const ctx = await setup(t);
  ctx.fault.missing = ctx.fault.lost = true;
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

// Use the real binder and the original receiver manifest. The receiver's
// operator is independent from the transition operator delivered later.
async function withReceiver(t, override = {}) {
  const ctx = await setup(t);
  const { root, p, services, actions, fault } = ctx;
  const pin = { nodeId: p.nodeId, sshFingerprint: p.sshFingerprint, endpointSha256: p.endpointSha256, ...override };
  const inboxId = randomUUID(), previous = { inboxId: randomUUID(), manifest: h('1'), review: h('2'), artifact: h('3') };
  services.home = root;
  const dir = path.join(root, 'system-receiver-inputs', inboxId);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const raw = JSON.stringify({ entry: { artifact: p.receiverArtifact, bytes: 124_595_154 } });
  await fs.writeFile(path.join(dir, 'receiver.json'), raw, { mode: 0o600 });
  const receiverReview = createHash('sha256').update(raw).digest('hex');
  const binding = { schema: 1, inboxId, ...pin, receiverReview, qualificationSha256: h('5'),
    operatorReview: h('6'), previous };
  const file = path.join(root, '.release-artifacts', 'host-delivery', inboxId + '.json');
  const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
  const manifest = sha256(JSON.stringify(binding, null, 2) + '\n');
  const review = sha256(JSON.stringify({ schema: 1, kind: 'passive-receiver-install', binding, manifest,
    receiverArtifact: p.receiverArtifact, activationAuthorized: false }));
  const pins = { inboxId, manifest, review, previousArtifact: previous.artifact };
  const program = new Command();
  const local = [];
  let imported;
  receiverCommand(program, {
    root, progress: line => { imported = JSON.parse(line); },
    async run(cwd, executable, args) {
      assert.equal(cwd, root);
      assert.equal(executable, 'omnitron');
      assert.deepEqual(args.slice(0, 3), ['--json', 'fleet', 'rollout']);
      local.push(args[3]);
      if (args[3] === 'delivery-recipient') {
        assert.equal(args[4], pin.nodeId);
        return JSON.stringify({ ok: true, data: pin });
      }
      assert.deepEqual(args.slice(3), ['import-receiver', file, '--inventory-directory', '/inputs/inventory',
        '--operator-directory', '/inputs/operator', '--qualification', '/inputs/receiver-proof.json']);
      assert.equal(sha256(await fs.readFile(file)), manifest);
      return JSON.stringify({ ok: true, data: { inboxId, manifest, activationAuthorized: false,
        receiverArtifact: p.receiverArtifact, previousArtifact: previous.artifact } });
    },
  });
  await program.parseAsync(['host-receiver-bind', pin.nodeId, '--inbox-id', inboxId,
    '--operator-directory', '/inputs/operator', '--operator-review', binding.operatorReview,
    '--receiver-artifact', p.receiverArtifact, '--inventory-directory', '/inputs/inventory',
    '--receiver-review', binding.receiverReview, '--qualification', '/inputs/receiver-proof.json',
    '--qualification-sha256', binding.qualificationSha256, '--previous-inbox-id', previous.inboxId,
    '--previous-manifest', previous.manifest, '--previous-review', previous.review, '--previous-artifact', previous.artifact],
  { from: 'user' });
  assert.deepEqual(local, ['delivery-recipient', 'import-receiver', 'delivery-recipient']);
  assert.equal(imported.binding, file);
  assert.equal(imported.manifest, manifest);
  p.receiverInstall = pins;
  await ctx.save();
  const call = services.call;
  const requests = [];
  const history = path.join(root, '.release-artifacts', 'deployment', p.nodeId, p.requestId, 'operation.json');
  services.call = async (args, timeout) => {
    if (args[2] !== 'receiver') return call(args, timeout);
    const operation = args[3];
    requests.push({ args, timeout });
    actions.push('receiver:' + operation);
    if (operation === 'install' && fault.lostInstall || operation === 'inspect' && fault.lostInspect) throw interrupted();
    return { phase: operation === 'review' ? 'reviewed' : 'installed', activationAuthorized: false, selected: false,
      inboxId, review, receiverArtifact: p.receiverArtifact, previousArtifact: previous.artifact, ...fault[operation] };
  };
  const check = () => {
    assert.ok(requests.filter(({ args }) => args[3] === 'install').length <= 1);
    for (const { args, timeout } of requests) {
      if (args[3] === 'install') assert.equal(timeout, 9_646_000);
      else assert.ok(timeout > 0 && timeout <= 1_800_000);
      assert.deepEqual(args, ['fleet', 'rollout', 'receiver', args[3], inboxId, '--manifest', manifest,
        ...(args[3] === 'review' ? [] : ['--review', review])]);
    }
  };
  return { ...ctx, pins, binding, receiverFile: file, history, check };
}

test('reserves both transfer windows for the operator archive, without extending plan delivery', async t => {
  const ctx = await setup(t);
  const call = ctx.services.call, writes = [];
  ctx.services.call = async (args, timeout) => {
    if (args[2] === 'delivery' && ['operator', 'plan'].includes(args[3])) writes.push([args[3], timeout]);
    return call(args, timeout);
  };
  await ctx.run();
  assert.deepEqual(writes, [['operator', 9_526_000], ['plan', 1_800_000]]);
});

test('rejects a different receiver archive budget before the first delivery intent', async t => {
  const ctx = await withReceiver(t);
  const file = path.join(ctx.root, 'system-receiver-inputs', ctx.pins.inboxId, 'receiver.json');
  await fs.writeFile(file, JSON.stringify({ entry: { artifact: ctx.p.receiverArtifact, bytes: 1 } }));
  await assert.rejects(ctx.run(), /Receiver inventory/);
  assert.deepEqual(ctx.actions, []);
});

test('dry-run reviews a bound passive receiver without installing, staging or recording an intent', async t => {
  const ctx = await withReceiver(t);
  const result = await ctx.run(true);
  assert.equal(result.phase, 'qualified');
  assert.equal(result.dryRun, true);
  assert.deepEqual(ctx.actions, ['receiver:review']);
  assert.deepEqual(await fs.readdir(path.join(ctx.root, '.release-artifacts')), ['host-delivery']);
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.deepEqual(ctx.actions, ['receiver:review', 'receiver:review', 'receiver:install',
    'stage', 'operator', 'preview', 'preview', 'review', 'plan', 'prepare', 'apply']);
  assert.equal(JSON.parse(await fs.readFile(ctx.history)).receiverVerified, true);
  ctx.check();
});

for (const delta of [{ nodeId: randomUUID() }, { endpointSha256: h('7') }, { sshFingerprint: 'SHA256:' + 'Y'.repeat(43) }])
  test('reject a valid receiver binding for another ' + Object.keys(delta)[0] + ' before receiver RPC', async t => {
    const ctx = await withReceiver(t, delta);
    await assert.rejects(ctx.run(), /authorized node/);
    assert.deepEqual(ctx.actions, []);
  });

test('bind the exact previous and incoming trees and original installation review before any receiver RPC', async t => {
  const ctx = await withReceiver(t);
  for (const change of [{ review: h('7') }, { manifest: h('8') }, { previousArtifact: h('9') }]) {
    await ctx.save({ ...ctx.p, receiverInstall: { ...ctx.pins, ...change } });
    await assert.rejects(ctx.run(), /authorized node/);
  }
  for (const change of [{ inboxId: ctx.p.requestId }, { previousArtifact: ctx.p.receiverArtifact }, { extra: true }])
    assert.throws(() => platform.parse({ ...ctx.p, receiverInstall: { ...ctx.pins, ...change } }));
  await ctx.save();
  ctx.binding.previous.review = h('f');
  await fs.writeFile(ctx.receiverFile, JSON.stringify(ctx.binding, null, 2) + '\n');
  await assert.rejects(ctx.run(), /authorized node/);
  assert.deepEqual(ctx.actions, []);
});

for (const operation of ['review', 'install', 'inspect']) {
  for (const delta of [{ selected: true }, { activationAuthorized: true }, { previousArtifact: h('0') },
    { receiverArtifact: h('3') }, { review: h('9') }, { inboxId: randomUUID() }, { phase: 'unverified' }]) {
    test('refuse receiver ' + operation + ' with contradictory ' + Object.keys(delta)[0], async t => {
      const ctx = await withReceiver(t);
      ctx.fault[operation] = delta;
      if (operation === 'inspect') ctx.fault.lostInstall = true;
      await assert.rejects(ctx.run(), /passive receiver/);
      if (operation === 'install') {
        delete ctx.fault.install;
        await assert.rejects(ctx.run(), /Conflicting receiver installation/);
        assert.deepEqual(ctx.actions, ['receiver:review', 'receiver:install']);
      }
      assert.equal(ctx.actions.includes('stage'), false);
      assert.equal(ctx.actions.includes('receiver:install'), operation !== 'review');
      ctx.check();
    });
  }
}

for (const message of [
  'Runtime reserve refusal confirmed before copy. Release slot vacant. Do not repeat install.',
  'Release slot vacant. Original installation outcome unknown. Do not repeat install.',
]) {
  test('a vacant passive receiver never authorizes staging or another install: ' + message, async t => {
    const ctx = await withReceiver(t), { call } = ctx.services;
    ctx.fault.lostInstall = true;
    ctx.services.call = async (args, timeout) => {
      const value = await call(args, timeout);
      if (args[2] === 'receiver' && args[3] === 'inspect') throw Error(message);
      return value;
    };
    await assert.rejects(ctx.run(), { message });
    const intent = await fs.readFile(ctx.history);
    assert.equal(JSON.parse(intent).phase, 'receiver-requested');
    for (const dryRun of [true, false]) {
      await assert.rejects(ctx.run(dryRun), { message });
      assert.deepEqual(await fs.readFile(ctx.history), intent);
    }
    assert.deepEqual(ctx.actions, ['receiver:review', 'receiver:install',
      'receiver:inspect', 'receiver:inspect', 'receiver:inspect']);
    ctx.check();
  });
}

test('a lost passive install reply is resolved by inspecting both original trees before stage', async t => {
  const ctx = await withReceiver(t);
  ctx.fault.lostInstall = true;
  ctx.fault.inspect = { previousArtifact: undefined };
  await assert.rejects(ctx.run(), /passive receiver/);
  assert.deepEqual(ctx.actions, ['receiver:review', 'receiver:install', 'receiver:inspect']);
  delete ctx.fault.inspect;
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.deepEqual(ctx.actions.slice(3, 5), ['receiver:inspect', 'stage']);
  ctx.check();
});

test('a lost install reply with a verified inspection proceeds in the same request', async t => {
  const ctx = await withReceiver(t);
  ctx.fault.lostInstall = true;
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.deepEqual(ctx.actions.slice(0, 4), ['receiver:review', 'receiver:install', 'receiver:inspect', 'stage']);
  ctx.check();
});

test('a pre-stage refusal after passive installation keeps the original request as sole owner', async t => {
  const ctx = await withReceiver(t), { call } = ctx.services;
  ctx.services.call = async (args, timeout) => {
    const reply = await call(args, timeout);
    if (args[2] === 'delivery-recipient' && ctx.actions.includes('receiver:install') &&
        JSON.parse(await fs.readFile(ctx.history)).stageRequested)
      return { ...reply, nodeId: randomUUID() };
    return reply;
  };
  await assert.rejects(ctx.run(), /registration/);
  assert.deepEqual(ctx.actions, ['receiver:review', 'receiver:install']);
  const intent = JSON.parse(await fs.readFile(ctx.history));
  assert.equal(intent.receiverVerified, true);
  assert.equal(intent.phase, 'stage-not-dispatched');
  ctx.services.call = call;
  await ctx.save({ ...ctx.p, requestId: randomUUID() });
  await assert.rejects(ctx.run(), /unfinished/);
  await ctx.save();
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.deepEqual(ctx.actions.slice(2, 4), ['receiver:inspect', 'stage']);
  ctx.check();
});

test('a disconnected installer keeps its node and resumes only inspection, including on dry-run', async t => {
  const ctx = await withReceiver(t);
  ctx.fault.lostInstall = ctx.fault.lostInspect = true;
  await assert.rejects(ctx.run(), /interrupted/);
  const intent = await fs.readFile(ctx.history);
  assert.equal(JSON.parse(intent).phase, 'receiver-requested');
  assert.equal(ctx.actions.includes('stage'), false);
  await ctx.save({ ...ctx.p, requestId: randomUUID() });
  await assert.rejects(ctx.run(), /unfinished/);
  await ctx.save();
  ctx.fault.lostInspect = false;
  assert.equal((await ctx.run(true)).phase, 'receiver-requested');
  assert.deepEqual(await fs.readFile(ctx.history), intent);
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.equal(ctx.actions.filter(value => value === 'receiver:review').length, 1);
  assert.deepEqual(ctx.actions.slice(ctx.actions.indexOf('stage') - 2, ctx.actions.indexOf('stage')),
    ['receiver:inspect', 'receiver:inspect']);
  ctx.check();
});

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
  assert.deepEqual(reviewed, [...imports.keys(), [...imports.keys()].at(-1)]);
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'review', 'plan', 'prepare', 'apply']);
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
  assert.deepEqual(calls, ['delivery-recipient', 'delivery-recipient', 'delivery-import', 'status', 'status',
    'delivery-recipient', 'delivery-import', 'delivery-recipient']);
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'review', 'plan', 'prepare', 'apply']);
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
  ctx.fault.lost = true;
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
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'review', 'plan', 'prepare', 'apply']);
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

test('an import or stage lock refusal leaves the same request resumable without polling an absent plan', async t => {
  const ctx = await setup(t), { root, p } = ctx, { call } = ctx.services;
  const history = path.join(root, '.release-artifacts', 'deployment', p.nodeId, p.requestId, 'operation.json');
  const runtime = path.join(root, 'runtime'), locks = path.join(root, '.xec-locks');
  t.mock.property(process, 'env', { ...process.env, OMNITRON_SOCKET: path.join(root, 'daemon.sock') });
  await fs.mkdir(path.join(runtime, 'packages/0/dist'), { recursive: true });
  await fs.writeFile(path.join(runtime, 'packages/0/dist/BUILD.json'), JSON.stringify({ commit: p.targetCommit, dirty: false }));
  const events = [];
  ctx.services.call = args => {
    if (args[2] === 'status') events.push('status');
    return call(args);
  };
  ctx.services.stage = async (_policy, _builds, beforeStage) => {
    const program = new Command().exitOverride();
    command(program, { root, beforeStage, progress() {}, published: async () => ({ commit: p.targetCommit }),
      run: async (_, tool, args) => {
        assert.equal(tool, 'omnitron');
        events.push(args[3]);
        if (events.length === 1) throw Error('catalog unavailable');
        if (args[3] === 'plan') throw Error('reply lost');
        return JSON.stringify({ ok: true, data: [] });
      } });
    await program.parseAsync(['update', 'plan', p.version, '--runtime', runtime, '--node', p.nodeId,
      '--request-id', p.requestId], { from: 'user' });
  };
  await assert.rejects(ctx.run(), /catalog unavailable/);
  await fs.writeFile(locks, 'occupied');
  await assert.rejects(ctx.run(), /EEXIST/);
  assert.equal(JSON.parse(await fs.readFile(history)).stageRequested, undefined);
  assert.deepEqual(events, ['import', 'import']);
  await fs.unlink(locks);
  assert.equal((await ctx.run()).phase, 'accepted');
  assert.deepEqual(events, ['import', 'import', 'import', 'plan', 'status']);
});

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
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'review', 'plan', 'prepare', 'apply']);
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
  assert.deepEqual(ctx.actions, ['stage', 'operator', 'preview', 'preview', 'review', 'plan', 'prepare', 'apply']);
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

// Generate the same two-build receipts consumed by verifyOperatorInputs.
function directOperator(index, vary = {}) {
  const pretty = value => JSON.stringify(value, null, 2) + '\n';
  const hash = text => createHash('sha256').update(text).digest('hex');
  const build = (commit, previous, n) => ({ schema: 1, commit: commit.repeat(40), previous: previous.repeat(40),
    platform: 'linux', arch: 'x64', node: 'v22.23.4', runtime: sha([n]), runId: n, attempt: 1, archive: sha(n), bytes: 12 });
  const native = build(String(index), 'c', 10 + index);
  const builds = [build('a', '0', 7), { ...build('c', 'a', 8), ...vary }];
  const proof = pretty({ schema: 3, builds, workflow: native.commit, operator: native.commit,
    operatorDigest: native.runtime, intent: randomUUID(), run: '50', attempt: '1',
    applied: true, restored: true, resultSha256: h('5'), finalRevision: 5,
    automaticReturn: { phase: 'rolled-back', stacks: 3, applications: 3, revisions: [1, 2, 3],
      hostReview: h('1'), review: h('2'), failedGenerationSha256: h('6'), observations: 3, unhealthyMs: 30000 },
    direct: { stacks: 3, applications: 3, revisions: [3, 4, 5], hostReview: h('3'), review: h('4') } });
  const descriptor = { schema: 1, kind: 'system-transition-operator', activationAuthorized: false,
    operator: native.commit, operatorDigest: native.runtime, nativeSha256: sha(native),
    archiveSha256: native.archive, bytes: native.bytes, proofSha256: hash(proof) };
  return { native, proof, descriptor, review: sha(descriptor) };
}

async function bindOperator(ctx, data, kind, { recipient = {}, receiverArtifact = ctx.p.receiverArtifact } = {}) {
  const { root, p, before, saveFile } = ctx;
  const { nodeId, sshFingerprint, endpointSha256, instance, account, state } = p;
  const plan = kind === 'plan', operatorReview = data.review;
  const inboxId = plan ? before.inboxId : randomUUID();
  const site = {};
  const review = unitReview({ p, site }, { operatorReview, ownerUnitSha256: p.ownerUnitSha256,
    guardianUnitSha256: p.guardianUnitSha256, ...recipient });
  const binding = { schema: 1, inboxId, receiverArtifact, operatorReview, nodeId, sshFingerprint, endpointSha256,
    account, instance, state };
  const raw = plan ? await fs.readFile(path.join(root, '.release-artifacts/host-delivery', inboxId + '.json'), 'utf8') :
    JSON.stringify(binding, null, 2) + '\n';
  const manifest = createHash('sha256').update(raw).digest('hex');
  const operation = plan ? 'plan' : 'operator';
  const dir = path.join(root, 'system-delivery-inputs', inboxId);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const request = { operation, inboxId, manifest, review };
  const common = { ...site, inboxId, activationAuthorized: false, ...(plan && { planReview: h('8') }) };
  const observed = { ...common, phase: operation + '-verified', operator: data.native.commit,
    operatorDigest: data.native.runtime, ...(plan && { hostReview: before.hostReview }) };
  await saveFile(path.join(dir, 'verified.json'), { request, observed, inbox: { ...common, phase: 'inbox-ready' } });
  await saveFile(path.join(dir, 'attempt.json'), request);
  await saveFile(path.join(dir, 'operator.json'), data.descriptor);
  await saveFile(path.join(dir, 'NATIVE.json'), data.native);
  await fs.writeFile(path.join(dir, 'system-transition-proof.json'), data.proof, { mode: 0o600 });
  await fs.writeFile(path.join(dir, 'manifest.json'), raw, { mode: 0o600 });
  return { [kind + 'Inbox']: inboxId, [kind + 'Manifest']: manifest, [kind + 'Recipient']: review };
}

async function sealedDeployment(t, changes = {}) {
  const operators = [directOperator(1), directOperator(2), directOperator(changes.duplicate ? 2 : 3, changes.build)];
  const ctx = await unresolvedPrepare(t, operators);
  const { p, root, before, pins, options, history, saveFile, read, fault } = ctx;
  await bindOperator(ctx, operators[0], 'plan');
  const { review: sealReview } = await ctx.seal();
  await ctx.seal(sealReview);
  const seal = (await read(history)).sealed.proof;
  const { inboxId, manifest, recipientReview, revision, hostReview } = before;
  const dir = path.join(root, 'system-delivery-inputs', inboxId);
  const original = { inboxId, manifest, recipientReview, revision, hostReview, operatorInbox: pins.operatorInbox,
    operatorManifest: pins.operatorManifest, operatorRecipient: pins.operatorRecipient, sealReview };
  await saveFile(path.join(dir, 'transition-prepare-attempt.json'), originalPrepare(before));
  await saveFile(path.join(dir, 'transition-seal-attempt.json'), { ...original, operation: 'seal' });
  await saveFile(path.join(dir, 'transition-seal-confirmed.json'), seal);
  const next = await bindOperator(ctx, operators[2], 'renewal', changes);
  const file = path.join(root, 'renewal.json');
  await saveFile(file, { sealReview, ...next });
  const scope = { project: 'one', stack: 'dev' };
  const evidence = { ...next, seal, renewal: { protocol: 1, scope, runtime: scope, previous: h('1'), current: h('2'),
    savedStart: h('0'), currentStart: h('1'), launch: 'renew', digest: h('6'), applied: false,
    containers: [{ name: 'shared', id: h('5'), changed: true }] } };
  const review = revalidateDigest(evidence);
  const dispatched = [];
  const call = async (argv, timeout) => {
    if (argv[2] !== 'system-revalidate') return options.call(argv, timeout);
    assert.equal(timeout, fleetTransitionTiming.client);
    const op = argv[3];
    assert.ok(['review', 'apply', 'observe'].includes(op));
    assert.deepEqual(argv, ['fleet', 'rollout', 'system-revalidate', op, inboxId, '--manifest', manifest,
      '--recipient-review', recipientReview, '--revision', String(revision), '--host-review', hostReview,
      '--operator-inbox', pins.operatorInbox, '--operator-manifest', pins.operatorManifest,
      '--operator-recipient', pins.operatorRecipient, '--seal-review', sealReview, '--renewal-inbox', next.renewalInbox,
      '--renewal-manifest', next.renewalManifest, '--renewal-recipient', next.renewalRecipient,
      ...(op === 'review' ? [] : ['--revalidation-review', review])]);
    dispatched.push(op);
    await fault.onCall?.(op);
    const reply = { schema: 1, phase: op === 'review' ? 'reviewed' : 'confirmed',
      evidence: structuredClone(evidence), revalidationReview: revalidateDigest(evidence) };
    if (op === 'apply') {
      await saveFile(path.join(dir, 'transition-revalidate-attempt.json'), { ...original, ...next,
        operation: 'apply', revalidationReview: review });
      if (fault.lost) throw Error('lost response');
    }
    if (op !== 'review' && !fault.unconfirmed)
      await saveFile(path.join(dir, 'transition-revalidate-confirmed.json'), reply);
    return fault.reply?.(op, reply) ?? reply;
  };
  const renew = (review, observe = false) => revalidateDeployment(p.nodeId, p.requestId, path.join(root, 'pins.json'),
    file, { review, observe }, { ...options, call });
  return { ...ctx, dir, sealReview, next, file, proof: evidence, review, dispatched, renew };
}

test('revalidation checks each sealed delivery and records an independently observed result without reopening prepare', async t => {
  const ctx = await sealedDeployment(t);
  const { renew, read, active, history, review, dispatched } = ctx;
  const sealed = await read(history);
  assert.equal((await renew()).review, review);
  assert.equal((await read(active)).revalidation, undefined);
  assert.equal((await renew(review)).phase, 'confirmed');
  assert.deepEqual(dispatched, ['review', 'review', 'apply', 'observe']);
  assert.deepEqual(await read(history), sealed);
  assert.equal((await read(active)).revalidation.confirmed, review);
  await assert.rejects(renew(review), /Observe/);
  assert.equal((await renew(review, true)).phase, 'confirmed');
  assert.equal(dispatched.filter(x => x === 'apply').length, 1);
  await assert.rejects(ctx.run(), /cannot be resumed/);
});

test('lost revalidation permits only the pinned observation and blocks new deployments until confirmation', async t => {
  const ctx = await sealedDeployment(t);
  const { renew, active, review, dispatched, p, services, read, fault, file } = ctx;
  const later = path.join(ctx.root, 'later.json');
  await ctx.saveFile(later, { ...p, requestId: randomUUID() });
  const next = () => deploy(later, { dryRun: true }, { ...services, home: ctx.root });
  fault.lost = true;
  await assert.rejects(renew(review), /lost response/);
  assert.equal((await read(active)).revalidation.pending, review);
  await assert.rejects(next(), /Observe the original revalidation/);
  await assert.rejects(renew(), /Observe/);
  await assert.rejects(renew(review), /Observe/);
  await assert.rejects(renew(h('0'), true), /Observe/);
  await assert.rejects(ctx.seal(ctx.sealReview, true));
  fault.unconfirmed = true;
  await assert.rejects(renew(review, true), /controller revalidation/);
  assert.equal((await read(active)).revalidation.pending, review);
  fault.unconfirmed = false;
  assert.equal((await renew(review, true)).phase, 'confirmed');
  assert.deepEqual(dispatched, ['review', 'apply', 'observe', 'observe']);
  const receipt = path.join(path.dirname(ctx.history), 'revalidation.json');
  const original = await read(receipt);
  await ctx.saveFile(receipt, { ...original, revalidationReview: h('0') });
  await assert.rejects(next());
  await ctx.saveFile(receipt, original);
  const allowed = await next();
  assert.equal(allowed.nodeId, p.nodeId);
  await ctx.saveFile(path.join(ctx.dir, 'transition-revalidate-confirmed.json'), { ...original, phase: 'reviewed' });
  await assert.rejects(next(), /Different sealed/);
  assert.equal((await read(file)).sealReview, ctx.sealReview);
});

test('revalidation refuses mismatched local seal, duplicate pins, different scope, replay and changed resources', async t => {
  const ctx = await sealedDeployment(t);
  const { renew, file, read, dir, review, proof, dispatched } = ctx;
  const input = await read(file);
  await ctx.saveFile(file, { ...input, sealReview: h('4') });
  await assert.rejects(renew(), /exact seal/);
  await fs.writeFile(file, '{"sealReview":"' + input.sealReview + '",' + JSON.stringify(input).slice(1));
  await assert.rejects(renew());
  await ctx.saveFile(file, { ...input, renewalInbox: ctx.pins.operatorInbox });
  await assert.rejects(renew());
  await ctx.saveFile(file, input);
  const record = path.join(dir, 'transition-seal-confirmed.json');
  const original = await read(record);
  await ctx.saveFile(record, { ...original, phase: 'reviewed' });
  await assert.rejects(renew(), /controller seal/);
  await ctx.saveFile(record, original);
  assert.equal(dispatched.length, 0);
  await assert.rejects(renew(h('f')), /differs/);
  proof.renewal.scope.stack = 'elsewhere';
  await assert.rejects(renew(), /differs/);
  proof.renewal.scope.stack = 'dev';
  proof.renewal.containers[0].id = h('7');
  await assert.rejects(renew(), /differs/);
  proof.renewal.containers[0].id = h('5');
  proof.renewal.containers[0].changed = false;
  await assert.rejects(renew());
  proof.renewal.containers[0].changed = true;
  await ctx.saveFile(path.join(dir, 'transition-revalidate-attempt.json'), { operation: 'apply' });
  await assert.rejects(renew(review), /controller revalidation/);
  assert.ok(dispatched.every(action => action === 'review'));
});

test('revalidation independently checks native builds, receiver, enrolled recipient and operator identity', async t => {
  for (const changes of [{ build: { runId: 28 } }, { receiverArtifact: h('b') },
    { recipient: { machineSha256: h('4') } }, { duplicate: true }]) {
    const ctx = await sealedDeployment(t, changes);
    await assert.rejects(ctx.renew(ctx.review));
    assert.deepEqual(ctx.dispatched, []);
  }
});

test('revalidation detects raced inputs, changed replies and vanished confirmations without replay', async t => {
  const ctx = await sealedDeployment(t);
  const { review, renew, file, fault, dispatched, read } = ctx;
  const raw = await read(file);
  fault.onCall = () => ctx.saveFile(file, { ...raw, renewalRecipient: h('5') });
  await assert.rejects(renew(review), /inputs or receipt changed/);
  await ctx.saveFile(file, raw);
  delete fault.onCall;
  fault.reply = (op, result) => op === 'observe' ? { ...result, phase: 'reviewed' } : undefined;
  await assert.rejects(renew(review), /differs/);
  await assert.rejects(renew(review), /Observe/);
  assert.deepEqual(dispatched, ['review', 'review', 'apply', 'observe']);
  delete fault.reply;
  await renew(review, true);
  await fs.unlink(path.join(ctx.dir, 'transition-revalidate-confirmed.json'));
  await assert.rejects(renew(review, true), /controller revalidation/);
  assert.equal(dispatched.filter(op => op === 'apply').length, 1);
});

test('revalidate-deploy rejects global dry runs with reviews and observation without approval before any CLI call', async () => {
  let calls = 0;
  const run = async flags => {
    const program = new Command().option('--dry-run').exitOverride();
    command(program, { run: async () => { calls++; } });
    await program.parseAsync(['node', 'xec', 'update', 'revalidate-deploy', randomUUID(), randomUUID(),
      '--pins', 'prior.json', '--renewal', 'new.json', ...flags]);
  };
  await assert.rejects(run(['--dry-run', '--review', h('5')]), /one review mode/);
  await assert.rejects(run(['--observe']), /one review mode/);
  assert.equal(calls, 0);
});
