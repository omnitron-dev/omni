import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { tsImport } from 'tsx/esm/api';
const { userPairPreparationReview } =
  await tsImport('../../apps/omnitron/src/commands/user-pair-preparation.ts', import.meta.url);
const { userPairBinding } =
  await tsImport('../../apps/omnitron/src/services/user-pair-binding.ts', import.meta.url);
const { userPairMaintenanceReview } =
  await tsImport('../../apps/omnitron/src/services/user-pair-maintenance-schema.ts', import.meta.url);
const { importReview } =
  await tsImport('../../apps/omnitron/src/services/user-pair-files.ts', import.meta.url);
import { fixture, sha } from './user-maintenance.fixture.js';
import { deployUser } from './user-deploy.js';

async function setup(t, backend) {
  const f = fixture();
  const { project, stack, runtimeScope, requestId, resources, binding: { request, ...identity } } = f;
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'user-transaction-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const generation = { ownerId: randomUUID(), epoch: 4, ownerPid: 21, guardianPid: 22, backendPid: 23 };
  const next = { ownerId: randomUUID(), epoch: 6, ownerPid: 41, guardianPid: 42, backendPid: 43 };
  const policy = { schema: 1, kind: 'user', requestId, project, stack, runtimeScope, sourceCommit: 'a'.repeat(40),
    targetCommit: 'c'.repeat(40), version: '1.0.1', release: { id: 'approved', manifestSha256: sha('manifest') },
    placement: { schema: 1, scope: 'user', ...identity, activationAuthorized: false,
      receiver: { inboxId: randomUUID(), manifest: sha('passive'), review: sha('recipient') } },
    request: { ...request, guardian: request.owner, backend: request.target, revision: 3 } };
  const file = path.join(root, 'policy.json');
  await fs.writeFile(file, JSON.stringify(policy), { mode: 0o600 });
  const before = { generation, resources, apps: ['web'], retained: sha('preserve'),
    stackReviews: [{ stack: 'sample/deployed', revision: 2, digest: sha('stop'), definitionSha256: sha('definition') }] };
  const actions = [], drop = new Set();
  const state = { broken: false, changed: false };
  let result;
  const services = { root, backend, qualified() { return 124_595_154; }, async site({ result: replacement }) {
    if (!replacement) return before;
    if (state.broken) throw Error('Unhealthy application');
    return { generation: next, resources };
  }, async call(args, timeout) {
    if (args[0] === 'stack') return f.invoke(args[4], args);
    assert.deepEqual(args.slice(0, 2), ['fleet', 'rollout']);
    const [, , action, item, , id] = args;
    if (action === 'delivery-recipient')
      return state.changed ? { ...identity.recipient, nodeId: randomUUID() } : identity.recipient;
    const key = action === 'user-pair' ? item : action + (args.includes('--inspect') ? '-inspect' : '');
    actions.push(key);
    if (action === 'user-operator') assert.equal(timeout, args.includes('--inspect') ? 3_060_000 : 10_906_000);
    const reply = data => {
      if (drop.delete(key)) throw Object.assign(Error('reply lost'), { code: 'ECONNRESET' });
      return data;
    };
    if (action === 'user-operator') return reply({ commandId: id, installed: true, activationAuthorized: false });
    if (action === 'user-pair-prepare') {
      const proposal = JSON.parse(await fs.readFile(item));
      const hostReview = userPairPreparationReview(proposal);
      assert.equal(hostReview, id);
      const review = sha('resident'), coldReview = sha('cold');
      const commandId = sha(JSON.stringify(['user-pair-apply@1', hostReview, review, coldReview]));
      const body = { scope: 'user', ...identity, activationAuthorized: true, maintenance: proposal.maintenance,
        request: { ...policy.request, hostReview }, intent: { ...generation, action: 'apply', commandId, hostReview, review, coldReview } };
      const binding = userPairBinding.parse({ ...body, maintenanceReview: userPairMaintenanceReview(body) });
      result = { action: 'apply', commandId, review, coldReview, generation: next };
      return reply({ binding, review: importReview(binding) });
    }
    if (action === 'user-pair-import') {
      assert.equal(importReview(JSON.parse(await fs.readFile(item))), id);
      return reply({ commandId: result.commandId, review: id, imported: true });
    }
    assert.equal(action, 'user-pair');
    assert.equal(result.commandId, id);
    return reply(result);
  } };
  const run = review => deployUser(file, { review }, services);
  const dir = path.join(root, '.release-artifacts', 'deployment', identity.recipient.nodeId, requestId);
  return { ...f, policy, file, dir, before, actions, drop, run, host: state };
}

test('review is passive and pins the source, target, site and recipient before dispatch', async t => {
  const f = await setup(t);
  const { review } = await f.run();
  f.host.changed = true;
  await assert.rejects(f.run(review), /recipient changed/);
  f.host.changed = false;
  f.before.stackReviews[0].revision++;
  await assert.rejects(f.run(review), /exact user deployment review/);
  assert.deepEqual(f.actions, []);
  assert.deepEqual(f.effects(), []);
});

test('reconciles lost transfers, execution and gateway replies under the original IDs', async t => {
  const f = await setup(t);
  const { review } = await f.run();
  for (const key of ['user-operator', 'user-pair-import', 'execute']) f.drop.add(key);
  f.state.lost.push('hold', 'release');
  const first = await f.run(review);
  assert.equal(first.phase, 'accepted');
  assert.deepEqual(await f.run(review), first);
  assert.deepEqual(f.actions, ['user-operator', 'user-operator-inspect', 'user-pair-prepare', 'user-pair-import',
    'user-pair-import-inspect', 'execute', 'observe']);
  assert.deepEqual(f.effects(), ['hold', 'release']);
});

test('a different deployment cannot inherit the pending maintenance plan or observe an unrelated command', async t => {
  const f = await setup(t);
  const { review } = await f.run();
  f.drop.add('user-pair-prepare');
  await assert.rejects(f.run(review), /reply lost/);
  const file = path.join(f.dir, 'user-hold-plan.json');
  const saved = JSON.parse(await fs.readFile(file));
  saved.origin.remote.stack = 'different';
  await fs.writeFile(file, JSON.stringify(saved));
  await assert.rejects(f.run(review), /maintenance plan changed/);
  assert.deepEqual(f.effects(), ['hold']);
  assert.deepEqual(f.actions, ['user-operator', 'user-pair-prepare']);
});

test('unconfirmed operator placement and mismatched policy never reach maintenance', async t => {
  const f = await setup(t);
  const { review } = await f.run();
  f.drop.add('user-operator');
  f.drop.add('user-operator-inspect');
  await assert.rejects(f.run(review), /reply lost/);
  await fs.writeFile(f.file, JSON.stringify({ ...f.policy, request: { ...f.policy.request, revision: 77 } }));
  await assert.rejects(f.run(review), /original user deployment/);
  assert.deepEqual(f.effects(), []);
  assert.deepEqual(f.actions, ['user-operator', 'user-operator-inspect']);
});

test('a full update resumes from its sealed backend handoff without restaging the operator or the backend', async t => {
  const history = [];
  const retained = sha('preserve');
  const backend = {
    async reviewUserBackend(policy) {
      assert.equal(policy.backend.managedRegistry, true);
      const site = { ...f.before, generation: { ...f.before.generation, backendPid: 20 } };
      return { source: { host: { release: policy.release }, site }, builds: ['a', 'c'] };
    },
    async ensureUserBackend(policy, source, { claim }, builds) {
      assert.deepEqual(f.actions, ['user-operator']);
      assert.deepEqual(f.effects(), []);
      assert.equal(source.site.retained, retained);
      assert.deepEqual(builds, ['a', 'c']);
      const intent = { operation: 'backend-apply', id: policy.requestId, review: sha('apply') };
      assert.equal(await claim(intent, true), 'new');
      history.push('apply');
      return f.before;
    },
  };
  const f = await setup(t, backend);
  f.policy.backend = { baseline: path.join(f.dir, 'NATIVE.json'), runtime: path.join(f.dir, 'runtime'), managedRegistry: true };
  await fs.writeFile(f.file, JSON.stringify(f.policy));
  const { review } = await f.run();
  f.drop.add('user-pair-prepare');
  await assert.rejects(f.run(review), /reply lost/);
  assert.equal((await f.run(review)).phase, 'accepted');
  assert.equal((await f.run(review)).phase, 'accepted');
  assert.deepEqual(history, ['apply']);
  assert.deepEqual(f.effects(), ['hold', 'release']);
  assert.deepEqual(f.actions, ['user-operator', 'user-pair-prepare', 'user-pair-prepare', 'user-pair-import', 'execute']);
});

test('a second interruption retains the hold and resumes only observation', async t => {
  const f = await setup(t);
  const { review } = await f.run();
  f.drop.add('execute');
  f.drop.add('observe');
  await assert.rejects(f.run(review), /reply lost/);
  assert.deepEqual(f.effects(), ['hold']);
  f.host.broken = true;
  await assert.rejects(f.run(review), /Unhealthy/);
  assert.deepEqual(f.effects(), ['hold']);
  f.host.broken = false;
  assert.equal((await f.run(review)).phase, 'accepted');
  assert.deepEqual(f.effects(), ['hold', 'release']);
  assert.deepEqual(f.actions.slice(-3), ['execute', 'observe', 'observe']);
});
