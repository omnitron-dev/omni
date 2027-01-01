import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readCommandResult } from '../../apps/omnitron/src/shared/command-result.ts';
import { reviewUserBackend, ensureUserBackend } from './user-backend.js';
import { sha, site } from './user-deploy-site.fixture.js';

function fixture() {
  const { host, policy, tx } = site();
  host.execution.ownerRuntime = { platform: 'linux', arch: 'x64', node: 'v22.23.4' };
  const pin = { schema: 1, ...host.execution.ownerRuntime, bytes: 5000, attempt: 1 };
  const a = { ...pin, runId: 1, commit: policy.sourceCommit, previous: 'b'.repeat(40), runtime: sha('a'), archive: sha('A') };
  const c = { ...pin, runId: 2, commit: policy.targetCommit, previous: a.commit, runtime: sha('c'), archive: sha('C') };
  const request = { owner: a.runtime, guardian: a.runtime, backend: c.runtime, target: c.runtime, revision: 4 };
  const backend = { baseline: '/before/NATIVE.json', runtime: '/candidate/runtime', managedRegistry: false };
  const id = randomUUID();
  Object.assign(policy, { backend, requestId: id, request });
  host.version = host.roles.backend.version = host.roles.owner.version;
  host.build.commit = host.roles.backend.commit = policy.sourceCommit;
  const at = new Date().toISOString();
  const target = { state: 'ready', reason: null, nodeId: host.nodeId, name: host.target, previous: a.runtime, candidate: c.runtime,
    ownerId: host.execution.owner.id, ownerPid: host.roles.owner.pid, backupOperations: [], preflightSelectionRevision: 3 };
  const plan = { id, stage: true, commit: c.commit, createdAt: at, updatedAt: at, state: 'planned', reason: null, targets: [target] };
  const f = { claims: new Map(), effects: [], host, tx, plan, target, policy };
  const expected = { ...backend, requestId: id, nodeId: target.nodeId, targetCommit: c.commit, version: policy.version };
  const select = () => {
    host.execution.epoch++;
    host.build.commit = host.roles.backend.commit = c.commit;
    host.version = host.roles.backend.version = policy.version;
    host.pid = host.roles.backend.pid = 99;
    plan.state = target.state = 'succeeded';
    f.changed?.();
  };
  const services = {
    get signal() { return f.cancel?.signal; },
    async directInputs(p) {
      assert.deepEqual(p, expected);
      return (f.inputs = structuredClone([a, c]));
    },
    qualified(p, builds) {
      assert.deepEqual(p, policy);
      assert.deepEqual(builds, [a, c]);
    },
    async claim(intent, create) {
      const prior = f.claims.get(intent.operation);
      if (prior) {
        assert.deepEqual(prior, intent, 'changed claim');
        return 'existing';
      }
      if (!create) return 'absent';
      f.claims.set(intent.operation, structuredClone(intent));
      if (f.abortOn === intent.operation) f.cancel.abort();
      return 'new';
    },
    async stage(p, builds, before) {
      assert.deepEqual(p, expected);
      assert.equal(builds, f.inputs);
      f.beforeStage?.();
      await before();
      f.effects.push('stage');
      f.staged?.();
      throw Error('Stage acknowledgement lost');
    },
    async call(args) {
      if (args[0] === 'remote') {
        host.health.timestamp++;
        return structuredClone(host);
      }
      if (args[0] === 'stack') {
        if (['start', 'stop'].includes(args[1])) assert.ok(args.includes('--dry-run'));
        return structuredClone(tx[args[1]]);
      }
      const [, , op] = args;
      assert.deepEqual(args, ['fleet', 'rollout', op, id, ...(op === 'reconcile' ? [] : ['--wait'])]);
      if (op === 'status') {
        f.status?.();
        return readCommandResult(JSON.stringify({ ok: true, data: plan }), args.join(' '),
          plan.state === 'uncertain' || f.failStatus ? 1 : 0);
      }
      assert.ok(f.claims.has('backend-' + op));
      f.effects.push(op);
      if (op === 'apply') {
        if (f.uncertain) plan.state = target.state = 'uncertain';
        else if (!f.lostBeforeApply) select();
      } else {
        assert.equal(op, 'reconcile');
        assert.equal(plan.state, 'uncertain');
        if (!f.unconfirmed) {
          select();
          plan.reason = 'Confirmed by reconciliation';
          target.reason = 'Candidate confirmed by reconciliation';
        }
      }
      throw Error('Lost reply');
    },
  };
  f.prepare = () => reviewUserBackend(policy, services);
  f.ensure = ({ source, builds }) => ensureUserBackend(policy, source, services, builds);
  return f;
}

test('review A/A/A without writes and resume a lost Fleet acknowledgement with the same owner and serving generations', async () => {
  for (const uncertain of [false, true]) {
    const f = fixture();
    f.uncertain = uncertain;
    const input = await f.prepare();
    assert.deepEqual(f.effects, []);
    assert.equal(f.claims.size, 0);
    const before = input.source.site;
    const result = await f.ensure(input);
    assert.deepEqual(result, { ...before, generation: { ...before.generation, epoch: 4, backendPid: 99 } });
    assert.deepEqual(await f.ensure({ source: structuredClone(input.source) }), result);
    assert.deepEqual(f.effects, uncertain ? ['stage', 'apply', 'reconcile'] : ['stage', 'apply']);
  }
});

test('refuse before stage or activation on changed source, role, candidate, recipient or selection', async () => {
  const mismatch = fixture();
  mismatch.host.execution.ownerRuntime.node = 'v24.10.0';
  await assert.rejects(mismatch.prepare());
  const changed = fixture();
  const prepared = await changed.prepare();
  changed.beforeStage = () => { changed.tx.start.preservation.matches = false; };
  await assert.rejects(changed.ensure(prepared));
  assert.deepEqual(changed.effects, []);
  for (const mutate of [
    f => { f.target.preflightSelectionRevision++; },
    f => { delete f.target.preflightSelectionRevision; },
    f => { f.target.ownerId = randomUUID(); },
    f => { f.target.nodeId = randomUUID(); },
    f => { f.target.candidate = sha('other'); },
    f => { f.target.backupOperations = [{}]; },
    f => { f.plan.id = randomUUID(); },
    f => { f.plan.state = f.target.state = 'succeeded'; },
    f => { f.host.apps[0].restarts++; },
    f => { f.tx.stop.digest = sha('other'); },
  ]) {
    const f = fixture(), input = await f.prepare();
    f.staged = () => mutate(f);
    await assert.rejects(f.ensure(input));
    assert.deepEqual(f.effects, ['stage']);
  }
});

test('lost answers never redispatch the original request or reconcile a different plan', async () => {
  for (const uncertain of [false, true]) {
    const f = fixture(), input = await f.prepare();
    f.lostBeforeApply = f.unconfirmed = true;
    f.uncertain = uncertain;
    await assert.rejects(f.ensure(input), /no replay/);
    await assert.rejects(f.ensure(input), /no replay/);
    assert.deepEqual(f.effects, uncertain ? ['stage', 'apply', 'reconcile'] : ['stage', 'apply']);
  }
  for (const mutate of [
    f => { f.host.execution.epoch++; },
    f => { f.host.apps[0].restarts++; },
    f => { f.host.pid = f.host.roles.backend.pid = 11; },
    f => { f.target.reason = 'Different result'; },
    f => { f.failStatus = true; },
    f => { f.target.ownerId = randomUUID(); },
    f => { f.target.preflightSelectionRevision++; },
    f => { f.plan.createdAt = new Date(Date.parse(f.plan.createdAt) - 1).toISOString(); },
    f => { Object.values(f.tx.status.infrastructure.services)[0].startedAt = new Date().toISOString(); },
  ]) {
    const f = fixture(), input = await f.prepare();
    f.changed = () => mutate(f);
    await assert.rejects(f.ensure(input));
    assert.deepEqual(f.effects, ['stage', 'apply']);
  }
});

test('cancellation after a durable apply claim cannot issue or retry the handoff', async () => {
  const f = fixture(), input = await f.prepare();
  f.cancel = new AbortController();
  f.abortOn = 'backend-apply';
  await assert.rejects(f.ensure(input), { name: 'AbortError' });
  f.cancel = new AbortController();
  await assert.rejects(f.ensure({ source: input.source }), /no replay/);
  assert.deepEqual(f.effects, ['stage']);
});
