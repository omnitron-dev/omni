import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { tsImport } from 'tsx/esm/api';
import { createRequire } from 'node:module';
import { command } from '../commands/update.js';
import { within } from '@xec-sh/core';
import { readCommandResult } from '../../apps/omnitron/src/shared/command-result.ts';
import { normalizeIngressApplication, normalizeIngressSettings } from '../../apps/omnitron/src/infrastructure/host-ingress-config.ts';
import { holdIngress, planIngressHold, planRehold, restoreIngress } from './ingress-maintenance.js';
import { deployOwner, ownerReleaseApproval } from './owner-deploy.js';

const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const lost = () => Object.assign(Error('Lost reply'), { code: 'ECONNRESET' });
const owner = { project: 'example', stack: 'live', app: 'public' };
const settings = normalizeIngressSettings({ image: 'example@sha256:' + 'c'.repeat(64),
  httpPort: 80, httpsPort: 443, controlPort: 8824, certificateRoot: '/certs',
  proxyPolicy: { mode: 'direct', trustedCidrs: [] } });
const generation = (sequence, applications) => sequence + '-' + hash({ settings, sequence, applications }).slice(0, 16);
const tls = { certificate: 'leaf.pem', privateKey: 'key.pem' };
function stored(input) {
  const app = normalizeIngressApplication(input);
  return { ...app, routes: app.routes.map(route => ({ ...route, certificateObject: hash(route.tls) })) };
}
function application(name, port) {
  const locations = [{ path: '/', upstream: { host: '127.0.0.1', port }, stripPrefix: false }];
  return stored({ owner: { ...owner, project: name }, reservedPorts: [port, port + 1],
    routes: [{ domains: [name + '.example', 'www.' + name + '.example'], maxBodyBytes: 1024, tls, locations },
      { domains: ['api.' + name + '.example'], tls, locations }] });
}

function fixture({ wrapperJournal = false } = {}) {
  const original = [application('example', 9020), application('other', 9030)];
  const before = generation(7, original);
  const intents = new Map(), calls = [], probes = [];
  const state = { sequence: 7, apps: structuredClone(original), pending: false };
  const f = {
    state, intents, calls, probes, original, owner, expectedGeneration: before,
    expectedOwnerRevision: hash(original[0]), effects: () => calls.filter(x => ['apply', 'restore'].includes(x)),
    claim(intent, create) {
      const prior = intents.get(intent.operation);
      if (prior) {
        assert.deepEqual(intent, prior);
        return 'existing';
      }
      if (!create) return 'absent';
      intents.set(intent.operation, structuredClone(intent));
      return 'new';
    },
    async invoke(operation, request) {
      const current = generation(state.sequence, state.apps);
      calls.push(operation);
      if (operation === 'status') return structuredClone({
        configured: true, generation: current, observedGeneration: current, recoveryPending: state.pending,
        applications: state.apps, settings, takeover: null,
        ownerRevisions: state.apps.map(app => ({ owner: app.owner, revision: hash(app) })),
      });
      assert.equal(request.expectedGeneration, current);
      assert.deepEqual(request.owner, owner);
      const restore = operation === 'restore';
      const next = restore ? original[0] : stored(request);
      const apps = [next, state.apps[1]];
      if (!restore) {
        assert.equal(request.preparedOwnerRevision, hash(next));
        const held = structuredClone(original[0]);
        for (const route of held.routes) route.locations = [{ path: '/', deny: 503 }];
        assert.deepEqual(next, held);
      }
      if (operation === 'validate') return { valid: true, generation: current,
        candidateGeneration: generation(state.sequence + 1, apps), owner,
        reservedPorts: next.reservedPorts, domains: next.routes.flatMap(route => route.domains),
        nativeConfigValidated: true, ownerRevision: hash(next) };
      assert.ok(['apply', 'restore'].includes(operation));
      if (!wrapperJournal) assert.deepEqual(intents.get(operation),
        { schema: 1, kind: 'ingress-maintenance', review: f.plan.review, operation });
      if (restore) assert.deepEqual(request, { owner, fromGeneration: generation(state.sequence - 1, original),
        expectedGeneration: current, expectedOwnerRevision: hash(state.apps[0]) });
      state.apps = structuredClone(apps);
      const nextGeneration = generation(++state.sequence, apps);
      return { generation: nextGeneration, previousGeneration: current, changed: true,
        observedGeneration: nextGeneration, owner, ownerRevision: hash(next) };
    },
    async probe(point) {
      probes.push(point);
      return { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' } };
    },
    async verifyReady() { return true; },
    async prepare() {
      f.plan = JSON.parse(JSON.stringify(await planIngressHold(f)));
      return f;
    },
  };
  return f;
}

test('holds only the approved owner and restores its historical routes after private readiness', async () => {
  const f = await fixture().prepare();
  assert.deepEqual(f.calls, ['status', 'validate']);
  assert.equal(JSON.stringify(f.plan).includes('other.example'), false);
  const held = await holdIngress(f);
  assert.equal(held.generation, f.plan.holdGeneration);
  assert.equal(held.held, true);
  assert.deepEqual(f.probes, ['api.example.example', 'example.example', 'www.example.example']
    .map(domain => ({ domain, path: '/' })));
  assert.deepEqual(f.state.apps[1], f.original[1]);
  assert.deepEqual(await holdIngress(f), held);
  f.verifyReady = () => { assert.equal(f.state.sequence, 8); return true; };
  const result = await restoreIngress(f);
  assert.equal(result.ownerRevision, f.expectedOwnerRevision);
  assert.equal(result.held, false);
  assert.equal(result.generation, f.plan.restoredGeneration);
  assert.deepEqual(f.state.apps, f.original);
  f.verifyReady = () => true;
  assert.deepEqual(await restoreIngress(f), result);
  await assert.rejects(holdIngress(f), /restore intent/);
  assert.deepEqual(f.effects(), ['apply', 'restore']);
});

test('rejects stale approvals, an ambiguous owner, pending publication and an unrelated observed generation', async () => {
  for (const change of [{ expectedOwnerRevision: 'f'.repeat(64) }, { expectedGeneration: '7-' + '0'.repeat(16) },
    { owner: { ...owner, app: 'absent' } }]) {
    const f = Object.assign(fixture(), change);
    await assert.rejects(f.prepare(), /changed|owner/);
    assert.deepEqual(f.calls, ['status']);
  }
  for (const change of [s => { s.recoveryPending = true; }, s => { s.observedGeneration = null; },
    s => { s.ownerRevisions.push(s.ownerRevisions[0]); }, s => { s.applications[0].routes[0].certificateObject = hash('new'); },
    s => { s.applications.push(s.applications[0]); }]) {
    const f = fixture(), invoke = f.invoke;
    f.invoke = async op => { const s = await invoke(op); change(s); return s; };
    await assert.rejects(f.prepare());
    assert.deepEqual(f.calls, ['status']);
  }
});

test('rejects TLS or candidate drift, incomplete native validation, and an altered plan', async () => {
  for (const change of [{ ownerRevision: hash('rotated') }, { candidateGeneration: '8-' + '0'.repeat(16) },
    { owner: { ...owner, project: 'other' } }, { nativeConfigValidated: false }, { domains: ['example.example'] }]) {
    const f = fixture(), invoke = f.invoke;
    f.invoke = async (operation, request) => ({ ...await invoke(operation, request),
      ...(operation === 'validate' && change) });
    await assert.rejects(f.prepare(), /validation/);
    assert.deepEqual(f.effects(), []);
  }
  const f = await fixture().prepare();
  f.plan.restoredGeneration = '9-' + '1'.repeat(16);
  await assert.rejects(holdIngress(f), /plan/);
  assert.deepEqual(f.effects(), []);
});

test('an explicit transport loss after either publication is resolved by the exact observed state', async () => {
  const f = await fixture().prepare(), invoke = f.invoke;
  f.invoke = async (...args) => {
    const reply = await invoke(...args);
    if (['apply', 'restore'].includes(args[0])) throw lost();
    return reply;
  };
  assert.equal((await holdIngress(f)).held, true);
  assert.equal((await restoreIngress(f)).held, false);
  assert.deepEqual(f.effects(), ['apply', 'restore']);
});

for (const operation of ['apply', 'restore']) {
  test(operation + ' is never repeated when the durable intent lacks a proven outcome', async () => {
    const f = await fixture().prepare(), invoke = f.invoke;
    if (operation === 'restore') await holdIngress(f);
    let dispatches = 0;
    f.invoke = async (...args) => {
      if (args[0] === operation) { dispatches++; throw lost(); }
      return invoke(...args);
    };
    const run = operation === 'apply' ? holdIngress : restoreIngress;
    await assert.rejects(run(f), /does not prove/);
    await assert.rejects(run(f), /intent/);
    assert.equal(dispatches, 1);
    if (operation === 'restore') await assert.rejects(holdIngress(f), /restore intent/);
  });

  test(operation + ' rejects a conflicting reply, missing intent, pending recovery, and a changed neighbour', async () => {
    for (const fault of ['receipt', 'unrelated', 'intent', 'pending', 'rejection']) {
      const f = await fixture().prepare(), invoke = f.invoke;
      if (operation === 'restore') await holdIngress(f);
      f.invoke = async (...args) => {
        const result = await invoke(...args);
        if (args[0] !== operation) return result;
        if (fault === 'receipt') return { ...result, ownerRevision: hash('wrong') };
        if (fault === 'rejection') throw Object.assign(lost(), { reply: { ok: false, code: 'CONFLICT' } });
        if (fault === 'intent') f.intents.delete(operation);
        if (fault === 'pending') f.state.pending = true;
        if (fault === 'unrelated') f.state.apps[1] = application('other', 9060);
        throw lost();
      };
      const run = operation === 'apply' ? holdIngress : restoreIngress;
      await assert.rejects(run(f));
      assert.equal(f.effects().filter(x => x === operation).length, 1);
      assert.equal(f.calls.includes('recover'), false);
    }
  });
}

test('traffic remains closed on invalid maintenance headers, private refusal or intervening publication', async () => {
  for (const fault of ['status', 'cache', 'delay', 'duplicate', 'ready', 'pending', 'drift']) {
    const f = await fixture().prepare();
    await holdIngress(f);
    const probe = f.probe;
    f.probe = async point => {
      const result = await probe(point);
      if (point.domain !== 'api.example.example') return result;
      if (fault === 'status') result.status = 200;
      if (fault === 'cache') result.headers['Cache-Control'] = 'public';
      if (fault === 'delay') delete result.headers['Retry-After'];
      if (fault === 'duplicate') result.headers['retry-after'] = '60';
      return result;
    };
    f.verifyReady = () => {
      if (fault === 'pending') f.state.pending = true;
      if (fault === 'drift') f.state.apps[1] = application('other', 9060);
      return fault !== 'ready';
    };
    await assert.rejects(restoreIngress(f));
    assert.deepEqual(f.effects(), ['apply']);
    assert.equal(f.intents.has('restore'), false);
  }
});

test('uses the native host ingress generations, TLS snapshots, nginx routes and CLI receipts', async t => {
  const { HostIngressService } = await tsImport('../../apps/omnitron/src/infrastructure/host-ingress.service.ts', import.meta.url);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ingress-contract-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source'), state = path.join(root, 'state');
  await fs.mkdir(source);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-out', path.join(source, tls.certificate), '-keyout', path.join(source, tls.privateKey),
    '-subj', '/CN=example.test', '-addext', 'subjectAltName=DNS:*.example.test'], { stdio: 'ignore' });
  // Fake container control only. The service itself persists its native
  // manifests, TLS objects, journal and current pointer in this test directory.
  let active = null;
  const runtime = {
    async inspect() { return { exists: active !== null, running: active !== null }; },
    async validate(_, candidate) { await fs.access(path.join(state, 'generations', candidate, 'nginx.conf')); },
    async activate() { active = path.basename(await fs.readlink(path.join(state, 'current'))); },
    async acknowledge(_, expected) { assert.equal(active, expected); },
    async observed() { return active; },
  };
  const service = new HostIngressService(state, runtime, async (_, run) => run());
  await service.configure({ ...settings, certificateRoot: source });
  // The target is neither the first nor last owner after native sorting.
  for (const [project, port] of [['zulu', 9810], ['example', 9820], ['alpha', 9830]]) {
    const locations = [{ path: '/private', deny: 403 },
      { path: '/', upstream: { host: '127.0.0.1', port }, stripPrefix: false }];
    await service.apply({ owner: { ...owner, project }, reservedPorts: [port + 1], expectedGeneration: active,
      routes: [project, project + '-api'].map(name => ({ domains: [name + '.example.test'], tls, locations })) });
  }
  const before = await service.status();
  assert.deepEqual(before.ownerRevisions[1].owner, owner);
  const effects = [], f = fixture();
  const context = {
    owner, expectedGeneration: active, expectedOwnerRevision: before.ownerRevisions[1].revision,
    claim: f.claim, verifyReady: f.verifyReady,
    async invoke(operation, input) {
      const method = operation === 'restore' ? 'restoreOwner' : operation;
      const reply = await service[method](input);
      if (operation === 'apply' || operation === 'restore') effects.push(operation);
      return readCommandResult(JSON.stringify({ ok: true, data: reply }), operation);
    },
    async probe({ domain, path: requestPath }) {
      assert.equal(requestPath, '/');
      const config = await fs.readFile(path.join(state, 'generations', active, 'nginx.conf'), 'utf8');
      const server = config.split('  server {').find(block =>
        block.includes('listen 443 ssl;') && block.includes('server_name ' + domain + ';'));
      const response = server.match(/location \^~ \/ \{ ([^}]+) \}/)[1];
      const headers = new Headers([...response.matchAll(/add_header ([\w-]+) "([^"]+)" always;/g)]
        .map(([, key, value]) => [key, value]));
      return new Response(null, { status: Number(response.match(/return (\d+);/)[1]), headers });
    },
  };
  context.plan = await planIngressHold(context);
  const held = await holdIngress(context);
  const during = await service.status();
  assert.equal(held.generation, during.observedGeneration);
  assert.equal(held.ownerRevision, during.ownerRevisions[1].revision);
  for (const i of [0, 2]) assert.deepEqual(during.applications[i], before.applications[i]);
  await fs.rename(source, source + '-offline');
  const restored = await restoreIngress(context);
  assert.equal(restored.generation, active);
  assert.equal(restored.ownerRevision, before.ownerRevisions[1].revision);
  assert.deepEqual((await service.status()).applications, before.applications);
  assert.deepEqual(effects, ['apply', 'restore']);
});

// Leave the journal, ingress CAS and state machine on their production path.
// The adapter substitutes the registered node and observes deterministic receipts.
async function deployment(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'owner-deploy-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'policy.json'), directory = path.join(root, 'journal');
  await fs.mkdir(directory, { mode: 0o700 });
  const f = fixture({ wrapperJournal: true });
  const plan = await planIngressHold(f);
  f.calls.length = 0;
  const scope = { requestId: randomUUID(), nodeId: randomUUID(), owner, approval: hash('reviewed pair') };
  const pair = { candidate: hash('candidate'), recovery: hash('previous') };
  const policy = { schema: 1, kind: 'owner', ...scope, directory, expectedGeneration: f.expectedGeneration,
    expectedOwnerRevision: f.expectedOwnerRevision, ...pair };
  await fs.writeFile(file, JSON.stringify(policy) + '\n', { mode: 0o600 });
  const sent = [], observed = [], ready = [], external = [];
  const expected = operation => ({
    ...scope, operation, review: pair[operation], ingress: plan.review,
    ...(operation === 'recovery' && { failure: hash('candidate failed') }),
  });
  const outcome = (operation, phase) => ({
    ...expected(operation), phase, evidence: hash(operation + ' ' + phase),
    ...(phase === 'failed' && { returnReview: pair.recovery }),
  });
  const adapter = {
    async authority(input) {
      assert.deepEqual(input, scope);
      return structuredClone(scope);
    },
    async preflight(input) {
      assert.deepEqual(input, policy);
      return { ...scope, ...pair, verified: true };
    },
    invoke: f.invoke, probe: f.probe,
    async dispatch(intent) {
      sent.push(structuredClone(intent));
      assert.deepEqual(intent, expected(intent.operation));
      assert.equal(f.state.sequence, 8);
      assert.deepEqual(f.effects(), ['apply']);
      assert.ok(f.probes.length >= 3);
      // A sender's response must never stand in for actual observation.
      return outcome(intent.operation, 'accepted');
    },
    async observe(intent) {
      observed.push(intent.operation);
      assert.deepEqual(intent, expected(intent.operation));
      return outcome(intent.operation, 'accepted');
    },
    async ready(proof) {
      ready.push(proof.operation);
      assert.deepEqual(proof, outcome(proof.operation, 'accepted'));
      return true;
    },
    async external(proof) {
      external.push(proof.operation);
      assert.deepEqual(proof, outcome(proof.operation, 'accepted'));
      assert.deepEqual(f.state.apps, f.original);
      return true;
    },
    async wait() {},
  };
  const approve = async releases => {
    policy.releases = releases;
    policy.approval = ownerReleaseApproval(policy);
    Object.assign(scope, { qualified: true, approval: policy.approval });
    await fs.writeFile(file, JSON.stringify(policy));
  };
  return { f, adapter, outcome, sent, observed, ready, external, directory, file, policy, approve,
    run: (dryRun = false) => within({ signal: t.signal }, () => deployOwner(file, { dryRun }, adapter)) };
}

test('the owner Xec entry uses only its registered adapter and reuses the same operation on retry', async t => {
  const d = await deployment(t);
  const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
  const run = async (ownerAdapter, ...args) => {
    const program = new Command().option('--dry-run');
    command(program, { ownerAdapter });
    return within({ signal: t.signal }, () =>
      program.parseAsync([...args, 'update', 'deploy', d.file], { from: 'user' }));
  };
  await assert.rejects(run(undefined), /registered project/);
  const captured = t.mock.method(console, 'log', () => {});
  await run(d.adapter, '--dry-run');
  assert.equal(JSON.parse(captured.mock.calls[0].arguments[0]).state, 'reviewed');
  assert.deepEqual(d.sent, []);
  await run(d.adapter);
  await run(d.adapter);
  assert.equal(JSON.parse(captured.mock.calls[2].arguments[0]).state, 'accepted');
  assert.deepEqual(d.sent.map(entry => entry.operation), ['candidate']);
  assert.deepEqual(d.f.effects(), ['apply', 'restore']);
});

test('refuse an unbound release store before entering maintenance', async t => {
  const d = await deployment(t);
  const recipient = { nodeId: d.policy.nodeId, project: owner.project, stack: owner.stack };
  await d.approve({ candidate: { recipient }, recovery: { recipient } });
  d.adapter.recipient = async () => ({ nodeId: randomUUID(), project: owner.project, stack: owner.stack });
  await assert.rejects(d.run(), /not the registered owner/);
  d.adapter.recipient = async () => ({ nodeId: d.policy.nodeId, project: owner.project, stack: owner.stack });
  await assert.rejects(d.run(), /absolute store/);
  assert.deepEqual(d.sent, []);
  assert.deepEqual(d.f.effects(), []);
});

async function qualifiedDeployment(t) {
  const d = await deployment(t);
  const { writePortableArchive, sha256File } = await tsImport('../../apps/omnitron/src/release/portable-archive.ts', import.meta.url);
  const { releaseTreeDigest } = await tsImport('../../apps/omnitron/src/release/runtime-provenance.ts', import.meta.url);
  const target = { platform: 'linux', arch: 'x64', node: 'v24.10.0', abi: '137', executableSha256: hash('node'), libc: '2.39' };
  const recipient = { nodeId: d.policy.nodeId, project: owner.project, stack: owner.stack, ownerSha256: hash('running owner'), target };
  const base = path.dirname(d.file), storeRoot = path.join(base, 'releases'), sdk = 'e'.repeat(40);
  const pair = async role => {
    const save = async (id, artifact, imports) => {
      const root = path.join(storeRoot, id);
      await fs.mkdir(path.join(root, 'artifacts'), { recursive: true });
      await fs.copyFile(archive, path.join(root, 'artifacts', 'frontend-1.tar.gz'));
      const commit = hash(id).slice(0, 40);
      const raw = JSON.stringify({ id, project: { repo: 'suite', commit }, omni: { repo: 'sdk', commit: sdk },
        builtWith: { omnitron: '0.4.43', packages: [], target }, gates: [{ name: 'test', status: 'passed' }],
        testPlan: { mode: 'all', selected: ['test'], omitted: [] }, artifacts: [artifact], imports });
      const file = path.join(root, 'manifest.json');
      await fs.writeFile(file, raw);
      return { raw, pin: { id, commit, gates: ['test'], manifestSha256: await sha256File(file) } };
    };
    const payload = path.join(base, role), archive = payload + '.tgz', closure = path.join(payload, '.omnitron-closure.json');
    await fs.mkdir(payload);
    await fs.writeFile(path.join(payload, 'package.json'), '{"name":"frontend"}');
    await fs.writeFile(path.join(payload, 'index.html'), role);
    await fs.writeFile(closure, JSON.stringify({ protocol: 1, runtime: target, nodeOptions: '',
      payloadSha256: await releaseTreeDigest(payload, true) }));
    await writePortableArchive(payload, archive);
    const artifact = { app: 'frontend', version: '1', bytes: (await fs.stat(archive)).size, sha256: await sha256File(archive),
      closureSha256: await sha256File(closure), packageSource: { directory: 'web', manifestBlob: 'd'.repeat(40), migrations: {} } };
    const { raw, pin: producer } = await save(role + '-source', artifact);
    const origin = { app: artifact.app, release: producer.id, manifestSha256: producer.manifestSha256 };
    const { pin: consumer } = await save(role + '-target', { ...artifact, origin },
      [{ sha256: producer.manifestSha256, manifestJson: raw }]);
    return { storeRoot, recipient, sdk, producer, consumer, apps: [{ app: 'frontend', producerApp: 'frontend' }] };
  };
  await d.approve({ candidate: await pair('forward'), recovery: await pair('return') });
  d.adapter.recipient = async () => structuredClone(recipient);
  return d;
}

test('owner approval distinguishes two valid pairs and both reviews before the first journal write', async t => {
  const d = await qualifiedDeployment(t);
  assert.equal((await d.run(true)).state, 'reviewed');
  const { candidate, recovery } = d.policy.releases;
  for (const change of [{ releases: { candidate: recovery, recovery: candidate } },
    { recovery: hash('other review') }, { expectedOwnerRevision: hash('other revision') }]) {
    await fs.writeFile(d.file, JSON.stringify({ ...d.policy, ...change }));
    await assert.rejects(d.run(), /selection differs/);
  }
  await fs.writeFile(d.file, JSON.stringify({ ...d.policy, releases: undefined }));
  d.adapter.authority = async () => ({ requestId: d.policy.requestId, nodeId: d.policy.nodeId, owner,
    approval: d.policy.approval, qualified: true });
  await assert.rejects(d.run(), /approval changed/);
  assert.deepEqual(d.f.effects(), []);
  assert.deepEqual(d.sent, []);
});

test('owner checks the machine again between holding ingress and issuing the candidate', async t => {
  const d = await qualifiedDeployment(t);
  const { recipient } = d.adapter;
  d.adapter.recipient = async () => ({ ...await recipient(), ...(d.f.state.sequence === 8 && { ownerSha256: hash('other') }) });
  await assert.rejects(d.run(), /not the registered owner/);
  assert.deepEqual(d.sent, []);
  assert.deepEqual(d.f.effects(), ['apply']);
  d.adapter.recipient = recipient;
  assert.equal((await d.run()).state, 'accepted');
  assert.deepEqual(d.sent.map(intent => [intent.qualified, intent.approval]), [[true, d.policy.approval]]);
  assert.deepEqual(d.f.effects(), ['apply', 'restore']);
});

test('resumed observation requires the same qualified owner and approval before restoring traffic', async t => {
  const d = await qualifiedDeployment(t);
  const { observe, recipient } = d.adapter;
  d.adapter.observe = async intent => ({ ...await observe(intent), approval: hash('foreign approval') });
  await assert.rejects(d.run(), /Unknown outcome/);
  d.adapter.observe = observe;
  d.adapter.recipient = async () => ({ ...await recipient(), ownerSha256: hash('different') });
  await assert.rejects(d.run(), /not the registered owner/);
  assert.deepEqual(d.f.effects(), ['apply']);
  d.adapter.recipient = recipient;
  assert.equal((await d.run()).state, 'accepted');
  assert.deepEqual(d.sent.map(intent => intent.operation), ['candidate']);
  assert.deepEqual(d.f.effects(), ['apply', 'restore']);
});

test('owner dry run checks native admission without dispatch or traffic changes', async t => {
  const d = await deployment(t);
  assert.equal((await d.run(true)).state, 'reviewed');
  assert.ok(d.f.calls.includes('validate'));
  assert.ok(d.f.calls.every(operation => ['status', 'validate'].includes(operation)));
  assert.deepEqual(d.sent, []);
  assert.deepEqual(d.observed, []);
  assert.deepEqual(d.f.probes, []);
  assert.deepEqual(await fs.readdir(d.directory), []);
  assert.deepEqual(d.f.state.apps, d.f.original);
});

test('a changed recovery review or node identity blocks owner dispatch', async t => {
  for (const fault of ['recovery', 'node']) {
    const d = await deployment(t);
    const { preflight, probe } = d.adapter;
    if (fault === 'recovery') d.adapter.preflight = async input =>
      ({ ...await preflight(input), recovery: hash('foreign recovery') });
    else d.adapter.probe = async query => {
      d.adapter.authority = async input => ({ ...input, nodeId: randomUUID() });
      return probe(query);
    };
    await assert.rejects(d.run(), /unconfirmed|changed/);
    assert.deepEqual(d.sent, []);
    assert.deepEqual(d.f.effects(), fault === 'node' ? ['apply'] : []);
  }
});

test('owner observes a lost candidate response and never submits a second candidate', async t => {
  const d = await deployment(t);
  const { dispatch, observe } = d.adapter;
  d.adapter.dispatch = async intent => { await dispatch(intent); throw lost(); };
  d.adapter.observe = async intent => {
    const result = await observe(intent);
    if (d.observed.length === 1) throw lost();
    return d.observed.length === 2 ? d.outcome('candidate', 'pending') : result;
  };
  assert.equal((await d.run()).state, 'accepted');
  assert.ok(d.observed.length >= 3);
  assert.ok(d.ready.includes('candidate'));
  assert.ok(d.external.includes('candidate'));
  assert.equal((await d.run()).state, 'accepted');
  assert.deepEqual(d.sent.map(x => x.operation), ['candidate']);
  assert.deepEqual(d.f.effects(), ['apply', 'restore']);
});

test('one qualified rollback survives a lost return reply and reopens only the recovered release', async t => {
  const d = await deployment(t);
  const { dispatch, observe } = d.adapter;
  d.adapter.dispatch = async intent => {
    const result = await dispatch(intent);
    if (intent.operation === 'recovery') throw lost();
    return result;
  };
  d.adapter.observe = async intent => {
    const result = await observe(intent);
    return intent.operation === 'candidate' ? d.outcome('candidate', 'failed') : result;
  };
  await assert.rejects(d.run(), /rollback confirmed/i);
  await assert.rejects(d.run(), /rollback confirmed/i);
  assert.deepEqual(d.sent.map(x => x.operation), ['candidate', 'recovery']);
  assert.equal(d.sent[1].failure, hash('candidate failed'));
  assert.ok(d.observed.includes('recovery'));
  assert.ok(d.ready.includes('recovery'));
  assert.ok(d.external.includes('recovery'));
  assert.equal(d.external.includes('candidate'), false);
  assert.deepEqual(d.f.effects(), ['apply', 'restore']);
});

test('pending owner outcome keeps maintenance and resumes through observation alone', async t => {
  const d = await deployment(t);
  const { observe } = d.adapter;
  d.adapter.observe = async () => d.outcome('candidate', 'pending');
  d.adapter.wait = async () => { throw Error('Interrupted polling'); };
  await assert.rejects(d.run(), /Interrupted polling/);
  assert.deepEqual(d.sent.map(x => x.operation), ['candidate']);
  assert.deepEqual(d.f.effects(), ['apply']);
  assert.deepEqual(d.external, []);
  d.adapter.observe = observe;
  d.adapter.wait = async () => {};
  assert.equal((await d.run()).state, 'accepted');
  assert.deepEqual(d.sent.map(x => x.operation), ['candidate']);
  assert.deepEqual(d.f.effects(), ['apply', 'restore']);
});

test('an unconfirmed public response can be rechecked without deploying or reopening twice', async t => {
  const d = await deployment(t);
  const { external } = d.adapter;
  d.adapter.external = async () => false;
  await assert.rejects(d.run(), error => /Public owner acceptance is unconfirmed/.test(error.message) &&
    error.ingress.state === 'open' && error.ingress.generation === generation(9, d.f.original));
  assert.equal((await d.run(true)).state, 'pending');
  d.adapter.external = external;
  assert.equal((await d.run()).state, 'accepted');
  assert.deepEqual(d.sent.map(x => x.operation), ['candidate']);
  assert.deepEqual(d.f.effects(), ['apply', 'restore']);
});

test('lost ingress receipts and transient probes converge in one invocation without replaying writes', async t => {
  const d = await deployment(t);
  const { invoke, probe, external } = d.adapter;
  let statusLost = false, first = true, checks = 0, waits = 0;
  d.adapter.invoke = async (operation, request) => {
    const reply = await invoke(operation, request);
    if (operation === 'apply' || operation === 'restore') {
      statusLost = true;
      throw lost();
    }
    if (operation === 'status' && statusLost) {
      statusLost = false;
      throw lost();
    }
    return reply;
  };
  d.adapter.probe = async query => {
    if (first) { first = false; throw lost(); }
    return probe(query);
  };
  d.adapter.external = async outcome => {
    if (++checks === 1) throw lost();
    return checks > 2 && external(outcome);
  };
  d.adapter.wait = async () => { waits++; };
  assert.equal((await d.run()).state, 'accepted');
  assert.equal(checks, 3);
  assert.equal(waits, 5);
  assert.deepEqual(d.sent.map(x => x.operation), ['candidate']);
  assert.deepEqual(d.f.effects(), ['apply', 'restore']);
});

test('public retries must still prove the restored routes and the accepted release', async t => {
  for (const fault of ['pending', 'changed', 'contradiction', 'refused']) {
    const d = await deployment(t);
    let checks = 0, waits = 0;
    d.adapter.external = async () => {
      checks++;
      if (fault === 'contradiction') throw Object.assign(lost(), { reply: { ok: false, code: 'CONFLICT' } });
      return fault !== 'refused' && checks > 1;
    };
    d.adapter.wait = async () => {
      waits++;
      if (fault === 'pending') d.f.state.pending = true;
      if (fault === 'changed') d.adapter.observe = async () => d.outcome('candidate', 'failed');
    };
    await assert.rejects(d.run());
    assert.equal((await d.run(true)).state, 'pending');
    assert.equal(checks, fault === 'refused' ? 5 : 1);
    assert.equal(waits, fault === 'refused' ? 4 : fault === 'contradiction' ? 0 : 1);
    assert.deepEqual(d.f.effects(), ['apply', 'restore']);
    assert.deepEqual(d.sent.map(x => x.operation), ['candidate']);
  }
});

test('a saved failure is rechecked before the first recovery dispatch on resume', async t => {
  const d = await deployment(t);
  const { observe, probe } = d.adapter;
  let blocked = false;
  d.adapter.observe = async intent => {
    await observe(intent);
    blocked = true;
    return d.outcome('candidate', 'failed');
  };
  d.adapter.probe = async query => {
    if (blocked) throw Error('Interrupted before recovery');
    return probe(query);
  };
  await assert.rejects(d.run(), /Interrupted before recovery/);
  d.adapter.probe = probe;
  d.adapter.observe = observe;
  const observations = d.observed.length;
  await assert.rejects(d.run(), error => !/rollback confirmed/i.test(error.message));
  assert.equal(d.observed[observations], 'candidate');
  assert.deepEqual(d.sent.map(x => x.operation), ['candidate']);
  assert.deepEqual(d.f.effects(), ['apply']);
});

test('owner refuses unrelated evidence or a failure lacking the exact approved return', async t => {
  for (const change of [{ nodeId: randomUUID() }, { ingress: hash('different plan') }, { evidence: '' },
    { phase: 'failed' }, { phase: 'failed', returnReview: hash('unapproved rollback') }]) {
    const d = await deployment(t);
    d.adapter.observe = async () => ({ ...d.outcome('candidate', 'accepted'), ...change });
    await assert.rejects(d.run(), /Unknown outcome|unqualified/);
    assert.deepEqual(d.sent.map(x => x.operation), ['candidate']);
    assert.deepEqual(d.f.effects(), ['apply']);
    assert.deepEqual(d.external, []);
  }
});

test('owner refuses to lift maintenance on an unproved rollback or failed private readiness', async t => {
  for (const fault of ['return', 'ready', 'recheck']) {
    const d = await deployment(t);
    if (fault === 'return') d.adapter.observe = async intent => intent.operation === 'candidate'
      ? d.outcome('candidate', 'failed')
      : { ...d.outcome('recovery', 'accepted'), failure: hash('foreign failure') };
    if (fault === 'ready') d.adapter.ready = async () => false;
    if (fault === 'recheck') {
      const { observe } = d.adapter;
      d.adapter.observe = async intent => {
        const reply = await observe(intent);
        return d.observed.length > 1 ? { ...reply, evidence: hash('changed') } : reply;
      };
    }
    await assert.rejects(d.run(), /Unknown outcome|unqualified|readiness/);
    assert.deepEqual(d.sent.map(x => x.operation), fault === 'return' ? ['candidate', 'recovery'] : ['candidate']);
    assert.deepEqual(d.f.effects(), ['apply']);
    assert.deepEqual(d.external, []);
  }
});

test('pending recovery resumes on the recovery receipt alone', async t => {
  const d = await deployment(t);
  const { observe } = d.adapter;
  d.adapter.observe = async intent => d.outcome(intent.operation, intent.operation === 'candidate' ? 'failed' : 'pending');
  d.adapter.wait = async () => { throw Error('Interrupted during recovery'); };
  await assert.rejects(d.run(), /Interrupted during recovery/);
  assert.deepEqual(d.sent.map(x => x.operation), ['candidate', 'recovery']);
  assert.deepEqual(d.f.effects(), ['apply']);
  d.adapter.observe = async intent => {
    assert.equal(intent.operation, 'recovery');
    return observe(intent);
  };
  await assert.rejects(d.run(), /rollback confirmed/i);
  assert.deepEqual(d.sent.map(x => x.operation), ['candidate', 'recovery']);
  assert.deepEqual(d.f.effects(), ['apply', 'restore']);
});

test('a nonzero candidate exit only permits return on independent confirmation', async t => {
  for (const phase of ['failed', 'pending']) {
    const d = await deployment(t);
    const { dispatch, observe } = d.adapter;
    d.adapter.dispatch = async intent => {
      await dispatch(intent);
      if (intent.operation === 'candidate') throw Error('Command exited with status 1');
    };
    d.adapter.observe = async intent => intent.operation === 'candidate'
      ? d.outcome('candidate', phase) : observe(intent);
    d.adapter.wait = async () => { throw Error('Still pending'); };
    if (phase === 'failed') {
      await assert.rejects(d.run(), /rollback confirmed/i);
      assert.deepEqual(d.sent.map(x => x.operation), ['candidate', 'recovery']);
      assert.deepEqual(d.f.effects(), ['apply', 'restore']);
    } else {
      await assert.rejects(d.run(), /Still pending/);
      assert.deepEqual(d.sent.map(x => x.operation), ['candidate']);
      assert.deepEqual(d.f.effects(), ['apply']);
    }
  }
});

test('rehold uses a fresh CAS and journal on precisely the restored routes, even after a lost reply', async () => {
  const f = await fixture({ wrapperJournal: true }).prepare();
  await holdIngress(f);
  await restoreIngress(f);
  const plan = await planRehold(f);
  assert.equal(plan.expectedGeneration, f.plan.restoredGeneration);
  assert.equal(plan.expectedOwnerRevision, f.plan.expectedOwnerRevision);
  assert.equal(plan.holdOwnerRevision, f.plan.holdOwnerRevision);
  assert.equal(plan.fence, f.plan.fence);
  assert.notEqual(plan.review, f.plan.review);
  assert.deepEqual(f.effects(), ['apply', 'restore']);
  await assert.rejects(holdIngress({ ...f, plan }));
  const next = fixture();
  const invoke = async (operation, request) => {
    const value = await f.invoke(operation, request);
    if (operation === 'apply') throw lost();
    return value;
  };
  const scoped = { plan, invoke, claim: next.claim, probe: f.probe };
  const result = await holdIngress(scoped);
  assert.equal(result.generation, plan.holdGeneration);
  assert.deepEqual(await holdIngress(scoped), result);
  assert.equal(next.intents.get('apply').review, plan.review);
  assert.equal(f.intents.get('apply').review, f.plan.review);
  assert.deepEqual(f.effects(), ['apply', 'restore', 'apply']);
  assert.deepEqual(f.state.apps[1], f.original[1]);
});

test('rehold rejects another generation, owner revision, takeover or maintenance revision before validation', async () => {
  const f = await fixture().prepare();
  await holdIngress(f);
  await assert.rejects(planRehold(f), /does not prove/);
  await restoreIngress(f);
  const body = { ...f.plan };
  delete body.review;
  const calls = f.calls.length;
  for (const change of [{ expectedOwnerRevision: hash('different owner') }, { holdOwnerRevision: hash('other routes') }]) {
    const changed = { ...body, ...change };
    await assert.rejects(planRehold({ invoke: f.invoke, plan: { ...changed, review: hash(changed) } }),
      /does not prove|routes changed/);
  }
  const invoke = async op => ({ ...await f.invoke(op), takeover: { generation: 'another' } });
  await assert.rejects(planRehold({ invoke, plan: f.plan }), /does not prove/);
  f.state.sequence++;
  await assert.rejects(planRehold(f), /does not prove/);
  assert.deepEqual(f.calls.slice(calls), ['status', 'status', 'status', 'status']);
});

test('lost failure proof before or after rehold reports the last confirmed route and only reads current state', async t => {
  for (const held of [false, true]) for (const drift of [false, true]) {
    const d = await publicRejection(t);
    const { observeFailure } = d.adapter;
    let calls = 0;
    d.adapter.observeFailure = async proof => {
      if (++calls !== (held ? 3 : 2)) return observeFailure(proof);
      d.f.state.pending = drift;
      return null;
    };
    await assert.rejects(d.run(), error => {
      assert.match(error.message, /not independently confirmed/);
      const lastConfirmed = { state: held ? 'held' : 'open', generation: generation(held ? 10 : 9, d.f.state.apps) };
      assert.deepEqual(error.ingress, { ...(drift ? { state: 'unknown', generation: null } : lastConfirmed),
        lastConfirmed, reconciliationRequired: true });
      return true;
    });
    assert.deepEqual(d.f.effects(), ['apply', 'restore', ...(held ? ['apply'] : [])]);
    assert.deepEqual(d.sent.map(x => x.operation), ['candidate']);
  }
});

async function publicRejection(t, fault) {
  const d = await qualifiedDeployment(t);
  const { dispatch, observe, ready, invoke } = d.adapter;
  const proofs = new Map();
  d.adapter.invoke = async (operation, data) => {
    const reply = await invoke(operation, data);
    if (fault === 'lost' && d.f.state.sequence === 10 && operation === 'apply') throw lost();
    return reply;
  };
  d.adapter.dispatch = async intent => {
    if (intent.operation === 'candidate') return dispatch(intent);
    d.sent.push(intent);
    if (fault === 'lost') throw lost();
  };
  d.adapter.observe = async intent => {
    if (intent.operation === 'candidate') return observe(intent);
    assert.deepEqual(intent, d.sent[1]);
    return { ...intent, phase: 'accepted', evidence: hash('new recovery success') };
  };
  d.adapter.ready = async receipt => receipt.operation === 'candidate'
    ? ready(receipt) : receipt.evidence === hash('new recovery success');
  d.adapter.external = async outcome => {
    if (outcome.operation === 'recovery' && fault !== 'both') return true;
    const proof = { ...outcome, acceptedEvidence: outcome.evidence, evidence: hash(outcome.operation + ' public failed'),
      phase: 'failed', observedGeneration: generation(d.f.state.sequence, d.f.original),
      ownerRevision: d.policy.expectedOwnerRevision,
      ...(outcome.operation === 'candidate' && { returnReview: d.policy.recovery }) };
    proofs.set(outcome.operation, structuredClone(proof));
    if (fault === 'wrong-generation') proof.observedGeneration = d.policy.expectedGeneration;
    return proof;
  };
  let readings = 0;
  d.adapter.observeFailure = async proof => {
    if (fault === 'stale' && ++readings === 2) return null;
    return proofs.get(proof.operation);
  };
  return d;
}

test('a proven public failure holds the restored route before exactly one compatible return', async t => {
  for (const fault of ['lost', 'both']) {
    const d = await publicRejection(t, fault);
    for (let run = 0; run < 2; run++) {
      await assert.rejects(d.run(), error => fault === 'both'
        ? error.ingress?.state === 'held' && /Public recovery failed/.test(error.message)
        : error.ingress?.state === 'open' && /rollback confirmed/.test(error.message));
      assert.deepEqual(d.f.effects(), ['apply', 'restore', 'apply', 'restore', ...(fault === 'both' ? ['apply'] : [])]);
      assert.deepEqual(d.sent.map(x => x.operation), ['candidate', 'recovery']);
      assert.notEqual(d.sent[0].ingress, d.sent[1].ingress);
      assert.equal(d.sent[1].failure, hash('candidate public failed'));
      assert.deepEqual(d.f.state.apps[1], d.f.original[1]);
    }
  }
});

test('a stale public failure or a different restored generation cannot cause a second hold', async t => {
  for (const fault of ['stale', 'wrong-generation']) {
    const d = await publicRejection(t, fault);
    await assert.rejects(d.run(), /not independently confirmed/);
    assert.deepEqual(d.f.effects(), ['apply', 'restore']);
    assert.deepEqual(d.sent.map(x => x.operation), ['candidate']);
  }
});
