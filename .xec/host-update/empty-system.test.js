import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkedEmptyPairPreview, emptySystemIntent } from '../../apps/omnitron/src/shared/system-preview.ts';
import { deliveryRecipient, platformDeployment } from '../../apps/omnitron/src/shared/host-deployment-policy.ts';
import { BACKEND_ACTIVITY_COUNTERS } from '../../apps/omnitron/src/shared/dto/backend.ts';
import { deploy } from './deploy.js';
import { command } from '../commands/update.js';
import { consoleDeploy, initialConsolePolicy } from './console-deploy.js';
import { platformJournal } from '../../apps/omnitron/src/services/platform-update.ts';
import { readPrivateRecord as read, writePrivateRecord as write } from '../../apps/omnitron/src/daemon/execution-journal.ts';
import { inventory } from './inventory.js';
import { compareStackReviews } from './stack-reviews.js';

const sha = value => createHash('sha256').update(value).digest('hex');
test('the native Xec loader can resolve the complete update command before compilation', () => {
  assert.equal(typeof command, 'function');
});
const a = { commit: 'a'.repeat(40), runtime: sha('original') };
const c = { commit: 'c'.repeat(40), runtime: sha('candidate') };
const roles = ({ runtime }) => ({ owner: runtime, guardian: runtime, backend: runtime });
const pair = { stage: { updatedAt: '2026-01-01T00:00:00Z' }, restore: roles(a), target: roles(c) };
const targets = [a.runtime, c.runtime];
const preview = ({ ownerId, epoch }) => ({ revision: 7, reports: targets.map(target => ({
  kind: 'empty-system', checkedAt: '2026-01-01T00:00:01Z', ownerId, epoch,
  apps: [], stacks: [], projects: [], assignments: [], backupOperations: [],
  backupWindow: { target, minutes: 15, infrastructure: { digest: emptySystemIntent, schemaScope: 'node',
    database: null, containers: [], coldStackAdmissionProtocol: 1, runtimeRestartProtocol: 1 } },
})) });

test('vacancy requires both independent complete previews for the current owner and the direct stage', async () => {
  const host = { ownerId: randomUUID(), epoch: 4, apps: [], stacks: [] };
  const { reports } = preview(host);
  const verify = (observed, stage = pair, source = host) => compareStackReviews(source, stage, observed, a.runtime);
  const review = await verify(reports);
  assert.deepEqual(review.resources, { schemaScope: 'node', database: null, containers: [] });
  assert.deepEqual(review.runtimes, targets.map(runtime => ({ runtime, intent: emptySystemIntent })));
  assert.deepEqual(review.stacks, []);
  for (const field of ['apps', 'stacks', 'projects', 'assignments', 'backupOperations']) {
    for (const value of [undefined, null, [{}]]) {
      await assert.rejects(verify([reports[0], { ...reports[1], [field]: value }]), field);
    }
  }
  for (const change of [{ digest: sha('hidden resource') }, { database: sha('db') }, { containers: [{}] },
    { schemaScope: 'all' }, { runtimeRestartProtocol: undefined }, { coldStackAdmissionProtocol: undefined }]) {
    await assert.rejects(verify(reports.map(row => ({ ...row, backupWindow: { ...row.backupWindow,
      infrastructure: { ...row.backupWindow.infrastructure, ...change } } }))));
  }
  for (const changed of [[], reports.slice(1), reports.toReversed(), [reports[0], reports[0]],
    [reports[0], { ...reports[1], epoch: 5 }], preview({ ...host, ownerId: randomUUID() }).reports,
    preview({ ...host, epoch: 3 }).reports, [{ ...reports[0], checkedAt: '2025-12-31T23:59:59Z' }, reports[1]]])
    await assert.rejects(verify(changed));
  for (const change of [{ fleet: pair.stage }, { handoff: pair.stage }, { projects: [{}] },
    { restore: { ...pair.restore, backend: c.runtime } }]) await assert.rejects(verify(reports, { ...pair, ...change }));
  for (const change of [{ apps: [{}] }, { stacks: ['p/test'] }, { versions: {} }])
    await assert.rejects(verify(reports, pair, { ...host, ...change }));
  for (const response of [{ reports }, { revision: 0, reports }, { revision: 7, reports, boot: {} }])
    assert.throws(() => checkedEmptyPairPreview(response, targets));
});

// Only the transport and artifact catalog are simulated. Exercise deploy's
// private evidence files, approval, live health, transition journal and resume.
async function dedicated(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'empty-system-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'policy.json');
  const pin = { nodeId: randomUUID(), sshFingerprint: 'SHA256:' + 'X'.repeat(43), endpointSha256: sha('endpoint') };
  const site = { ...pin, machineSha256: sha('machine'), operatorReview: sha('operator'), account: 'service',
    instance: '/instance', state: '/state', ownerUnitSha256: sha('owner'), guardianUnitSha256: sha('guardian') };
  const p = { schema: 1, kind: 'platform', requestId: randomUUID(), version: '1.0.2', targetCommit: c.commit, ...site,
    receiverArtifact: sha('receiver'), baseline: '/sealed/a/NATIVE.json', runtime: '/sealed/c/runtime',
    operatorDirectory: '/sealed/d', managedRegistry: true, stacks: [], projects: [] };
  await fs.writeFile(file, JSON.stringify(p), { mode: 0o600 });
  const owners = [randomUUID(), randomUUID()], actions = [], imports = new Map(), fault = {};
  let journal, timestamp = Date.now();
  const status = applied => {
    const version = applied ? p.version : '1.0.1';
    const role = id => ({ pid: (applied ? 200 : 100) + id, commit: (applied ? c : a).commit, version, dirty: false });
    const observedAt = new Date(++timestamp).toISOString();
    return { ...pin, target: 'dedicated', version, pid: role(1).pid, build: role(1), errors: [], apps: [], appsTotal: 0, appsOnline: 0,
      roles: { backend: role(1), owner: role(2), guardian: role(3) },
      execution: { owner: { id: owners[Number(applied)], pid: role(2).pid }, epoch: applied ? 5 : 4,
        mode: 'resident', phase: 'active', handoffSupported: true, connection: { status: 'connected', observedAt },
        observedAgeMs: 0, recovery: { status: 'ready' }, supervision: { type: 'independent',
          guardianPid: role(3).pid, ownerUnit: 'omnitron-owner.service', backendUnit: 'omnitron-daemon.service' },
        blockers: Object.fromEntries([...BACKEND_ACTIVITY_COUNTERS, 'backupOperations'].map(key => [key, 0])) },
      health: { timestamp, overall: 'healthy', apps: {}, daemon: { status: 'healthy', indicators: [{ name: 'loop', status: 'pass' }] } } };
  };
  const source = inventory(status(false), p.nodeId, a.commit);
  const observed = preview(source);
  const services = { root, progress() {}, wait: async () => {},
    preflight: async () => ({ sample: source, a, c, builds: [a, c], operatorBytes: 124_595_154 }),
    async stage(_policy, _builds, before) { await before(); actions.push('stage'); },
    async prepareDelivery(nodeId, input) {
      const { inboxId, receiverArtifact, operatorReview, account, instance, state, planReview } = input;
      imports.set(inboxId, input);
      const binding = path.join(root, '.release-artifacts', 'host-delivery', inboxId + '.json');
      const bytes = JSON.stringify({ schema: 1, inboxId, receiverArtifact, operatorReview, ...pin, account, instance, state,
        ...(planReview && { planReview }) }, null, 2) + '\n';
      await fs.mkdir(path.dirname(binding), { recursive: true, mode: 0o700 });
      await fs.writeFile(binding, bytes, { mode: 0o600, flag: 'wx' });
      return { inboxId, nodeId, binding, manifest: sha(bytes), phase: 'imported-locally', activationAuthorized: false };
    },
    async plan(version, opts) {
      assert.equal(opts.direct, true);
      assert.deepEqual(opts.stack, []);
      const reports = await Promise.all(opts.stackReview.map(async filename => JSON.parse(await fs.readFile(filename, 'utf8'))));
      const stackReviews = await compareStackReviews(source, pair, reports, a.runtime);
      const host = fault.changed ? { ...source, epoch: 5 } : source;
      return { mode: 'rechecked', digest: sha('host'), delivery: { sha256: sha('plan'), descriptor: { hostReview: sha('host') } },
        plan: { schema: 5, host, publication: { commit: c.commit, version }, pair: { ...pair, stackReviews } } };
    },
    async call(args) {
      const [, , kind, op, inboxId] = args;
      const applied = journal?.phase === 'accepted';
      if (args[0] === 'remote') {
        assert.deepEqual(args, ['remote', 'status', source.target, '--health']);
        const result = status(applied);
        if (applied && fault.busy) result.execution.blockers.backupOperations = 1;
        return result;
      }
      if (kind === 'delivery-recipient') return pin;
      if (kind === 'status') return { id: p.requestId, stage: true, state: 'planned', commit: c.commit, targets: [
        { nodeId: p.nodeId, name: source.target, state: 'ready', ownerId: source.ownerId, ownerPid: source.pids.owner,
          previous: a.runtime, candidate: c.runtime, backupOperations: [] }] };
      if (kind === 'system-preview') {
        actions.push('preview');
        assert.equal(args.at(-1), '--empty');
        assert.ok(!args.includes('--project') && !args.includes('--stack'));
        return observed;
      }
      if (kind === 'system-transition') {
        if (!journal) {
          const transition = path.join(root, '.release-artifacts', 'deployment', p.nodeId, p.requestId, 'transition.json');
          const binding = JSON.parse(await fs.readFile(transition, 'utf8'));
          assert.equal(binding.revision, observed.revision);
          journal = { ...binding, ...pin, phase: 'delivered', source, version: p.version, ownerCommit: a.commit, backendCommit: a.commit };
        }
        if (op === 'status') return structuredClone(journal);
        assert.equal(op, journal.phase === 'delivered' ? 'prepare' : 'apply');
        actions.push(op);
        journal.phase = op === 'prepare' ? 'prepared' : 'accepted';
        journal.receipt = { phase: journal.phase, hostReview: sha('host'), nativeReview: sha('native'),
          residentReview: sha('resident'), review: sha('transition'), applications: 0, containers: fault.container ? 1 : 0, stacks: [] };
        return journal.receipt;
      }
      assert.equal(kind, 'delivery');
      const recipient = deliveryRecipient.parse({ ...site, schema: 1, kind: 'system-delivery-recipient',
        activationAuthorized: false, uid: 1001, gid: 1002, group: 'service', anchor: '1:42',
        ...(applied && { ownerUnitSha256: sha('owner2'), guardianUnitSha256: sha('guardian2') }) });
      const base = { ...recipient, activationAuthorized: false };
      if (op === 'review') return { ...base, phase: 'reviewed' };
      actions.push(op);
      const { planReview, hostReview } = imports.get(inboxId);
      return { ...base, phase: op + '-verified', inboxId, planReview, hostReview };
    },
  };
  return { p, pin, root, file, services, actions, observed, fault, run: () => deploy(file, {}, services) };
}

test('a dedicated system replaces all three roles and observes the same acceptance without redispatch', async t => {
  const { p, run, actions } = await dedicated(t);
  assert.throws(() => platformDeployment.parse({ ...p, projects: [{ report: '/a', reportDigest: sha('1'),
    acceptance: '/b', acceptanceDigest: sha('2'), archive: '/c' }] }));
  assert.throws(() => platformDeployment.parse({ ...p, releaseTrees: [{ name: 'p/test/app', manifestSha256: sha('1'),
    artifactSha256: sha('2'), from: sha('3'), to: sha('4') }] }));
  const result = await run();
  assert.equal(result.phase, 'accepted');
  assert.equal(result.stableObservations, 2);
  assert.deepEqual(result.current.generations, []);
  assert.equal(result.current.epoch, 5);
  assert.equal((await run()).phase, 'accepted');
  assert.deepEqual(actions, ['stage', 'operator', 'preview', 'plan', 'prepare', 'apply']);
});

test('a changed owner or unexpected container stops the operation before application', async t => {
  const drift = await dedicated(t);
  drift.fault.changed = true;
  await assert.rejects(drift.run(), /empty system changed/);
  assert.deepEqual(drift.actions, ['stage', 'operator', 'preview']);
  const extra = await dedicated(t);
  extra.fault.container = true;
  await assert.rejects(extra.run(), /workload inventory/);
  assert.equal(extra.actions.at(-1), 'prepare');
});

test('a busy replacement cannot receive final acceptance', async t => {
  const ctx = await dedicated(t);
  ctx.fault.busy = true;
  await assert.rejects(ctx.run(), /busy or unknown/);
  assert.equal(ctx.actions.at(-1), 'apply');
});

async function consoleRun(t, changed) {
  const { pin, root, file, p, services, actions } = await dedicated(t);
  const queue = platformJournal(root, { read, write });
  const receiverOps = [];
  if (changed === 'receiver') {
    await fs.writeFile(file, JSON.stringify({ ...p, initialReceiver: true, receiverArtifact: c.runtime }));
    const call = services.call, preflight = services.preflight;
    services.preflight = async () => ({ ...await preflight(), c: { ...c, bytes: 100_000_000 } });
    services.call = async (args, timeout) => {
      if (args[2] !== 'initial-receiver') return call(args, timeout);
      const op = args[3];
      receiverOps.push(op);
      assert.deepEqual(args.slice(4), [pin.nodeId, '--request-id', p.requestId, '--previous-commit', a.commit,
        '--previous-artifact', a.runtime, '--target-commit', c.commit, '--receiver-artifact', c.runtime,
        '--endpoint', pin.endpointSha256, '--fingerprint', pin.sshFingerprint]);
      const target = { id: p.requestId, from: a.commit, commit: c.commit, previousArtifact: a.runtime, receiverArtifact: c.runtime };
      if (op === 'install') {
        await queue.authorizeReceiver(pin, target);
        for (const key of Object.keys(target)) await assert.rejects(queue.authorizeReceiver(pin, { ...target, [key]: sha('bad') }));
        throw Error('lost install reply');
      }
      if (receiverOps.length === 1) await assert.rejects(queue.authorizeReceiver(pin, target));
      return { phase: op === 'review' ? 'reviewed' : 'installed', nodeId: p.nodeId, requestId: p.requestId,
        previousCommit: a.commit, previousArtifact: a.runtime, targetCommit: c.commit, receiverArtifact: c.runtime,
        activationAuthorized: false };
    };
  }
  let request, audits = 0;
  const audit = async () => { ++audits; };
  const wait = async () => {
    const offer = await queue.get(pin);
    if (offer.phase !== 'ready') return;
    const { nodeId, id, review } = offer;
    request = { nodeId, id, review };
    assert.deepEqual(actions, []);
    assert.equal(offer.commit, c.commit);
    assert.equal(offer.from, a.commit);
    for (const field of ['endpointSha256', 'sshFingerprint', 'account', 'policy', 'source'])
      assert.equal(field in offer, false);
    await assert.rejects(queue.get({ ...pin, endpointSha256: sha('elsewhere') }));
    await assert.rejects(queue.start(pin, { ...request, id: randomUUID() }, audit));
    await assert.rejects(queue.start(pin, { ...request, review: sha('other') }, audit));
    await assert.rejects(queue.start(pin, request, async () => { throw Error('audit unavailable'); }));
    assert.equal((await queue.get(pin)).phase, 'ready');
    const late = platformJournal(root, { read, write }, () => Date.parse(offer.expiresAt));
    await assert.rejects(late.start(pin, request, audit));
    assert.equal((await late.get(pin)).phase, 'expired');
    await queue.start(pin, request, audit);
    assert.equal((await queue.start(pin, request, audit)).phase, 'requested');
    await assert.rejects(queue.advance(pin, review, 'accepted'));
    if (changed === 'policy')
      await fs.writeFile(file, JSON.stringify({ ...p, requestId: randomUUID() }));
    if (changed === 'source') {
      const input = await services.preflight();
      input.sample.epoch++;
    }
  };
  const run = () => consoleDeploy(file, { console: true }, { ...services, home: root, wait });
  if (changed && changed !== 'receiver') {
    await assert.rejects(run(), /changed/);
    assert.deepEqual(actions, []);
    assert.equal((await queue.get(pin)).phase, 'unconfirmed');
  } else {
    assert.equal((await run()).phase, 'accepted');
    assert.equal((await queue.start(pin, request, audit)).phase, 'accepted');
    await assert.rejects(run());
    assert.deepEqual(actions, ['stage', 'operator', 'preview', 'plan', 'prepare', 'apply']);
  }
  assert.equal(audits, 1);
  if (changed === 'receiver') assert.deepEqual(receiverOps, ['review', 'review', 'install', 'inspect']);
}

test('Console consumes one pinned and audited request through complete acceptance', t => consoleRun(t));
test('Console refuses a different policy after approval', t => consoleRun(t, 'policy'));
test('Console refuses a new owner epoch after approval', t => consoleRun(t, 'source'));
test('Console upgrades the initial receiver once and inspects a lost acknowledgement', t => consoleRun(t, 'receiver'));

test('initial Console enrollment reads the exact registered units and rejects drift', async t => {
  const { pin, root, p } = await dedicated(t);
  const baseline = path.join(root, 'NATIVE.json'), runtime = path.join(root, 'next', 'runtime');
  await fs.mkdir(runtime, { recursive: true });
  const native = { schema: 1, arch: 'x64', platform: 'linux', node: 'v24.10.0' };
  await fs.writeFile(baseline, JSON.stringify({ ...native, ...a }));
  await fs.writeFile(path.join(root, 'next', 'NATIVE.json'), JSON.stringify({ ...native, ...c, previous: a.commit }));
  const spec = { baseline, runtime, operatorDirectory: '/operator', operatorReview: p.operatorReview, version: p.version };
  let site, change = false;
  const services = { root, async prepareDelivery(node, fields) {
    assert.equal(node, pin.nodeId);
    assert.equal(fields.receiverArtifact, a.runtime);
    const { account, instance, state, operatorReview, inboxId } = fields;
    site = deliveryRecipient.parse({ schema: 1, kind: 'system-delivery-recipient', ...pin, activationAuthorized: false,
      account, instance, state, uid: 1001, gid: 1002, group: account, anchor: '1:42', operatorReview,
      machineSha256: p.machineSha256, ownerUnitSha256: p.ownerUnitSha256, guardianUnitSha256: p.guardianUnitSha256 });
    return { inboxId, manifest: sha('import') };
  }, async call(args) {
    if (args[2] === 'delivery-recipient') return change ? { ...pin, endpointSha256: sha('move') } : pin;
    assert.deepEqual(args.slice(0, 4), ['fleet', 'rollout', 'delivery', 'review']);
    return { ...site, activationAuthorized: false, phase: 'reviewed' };
  } };
  const file = await initialConsolePolicy(pin.nodeId, spec, services);
  const saved = platformDeployment.parse(await read(file));
  assert.equal(Object.hasOwn(saved, 'handoffIntent'), false);
  const handoffIntent = randomUUID();
  const exact = await initialConsolePolicy(pin.nodeId, { ...spec, handoffIntent }, services);
  assert.equal(platformDeployment.parse(await read(exact)).handoffIntent, handoffIntent);
  for (const invalid of ['', 'malformed'])
    await assert.rejects(initialConsolePolicy(pin.nodeId, { ...spec, handoffIntent: invalid }, {}), /handoff intent UUID/);
  assert.equal(saved.initialReceiver, true);
  assert.equal(saved.receiverArtifact, c.runtime);
  assert.equal(saved.ownerUnitSha256, p.ownerUnitSha256);
  assert.equal(saved.guardianUnitSha256, p.guardianUnitSha256);
  change = true;
  await assert.rejects(initialConsolePolicy(pin.nodeId, spec, services), /registered Console installation/);
});
