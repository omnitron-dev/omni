import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewColdOwnerUpdate, runColdOwnerUpdate } from './cold-owner-update.js';

const a = 'a'.repeat(64), b = 'b'.repeat(64), first = '1'.repeat(64);
const before = { scope: 'isolated', owner: a, guardian: a, backend: b, revision: 9, ownerId: 'old',
  ownerPid: 11, guardianPid: 12, backendPid: 13, applications: first };
const plan = { scope: before.scope, before, target: b };
const review = reviewColdOwnerUpdate(plan);

function fixture(options = {}) {
  let state = { ...before }, receipt;
  const calls = [], ids = new Set(), recovered = [];
  const apply = async command => {
    assert.ok(Object.isFrozen(command.expected));
    assert.equal(command.review, review);
    assert.deepEqual(command.expected, state);
    assert.match(command.id, /^[0-9a-f]{64}$/);
    assert.ok(!ids.has(command.id));
    ids.add(command.id);
    const key = command.direction + ':' + command.action;
    calls.push(key);
    const returning = command.direction === 'rollback';
    const refused = options.refuse === key;
    assert.equal(command.target, returning ? a : b);
    if (!refused) {
      if (command.action === 'stop') state = { ...state, applications: null };
      else if (command.action === 'start') state = { ...state, applications: (returning ? '3' : '2').repeat(64) };
      else {
        assert.equal(state.applications, null);
        const base = returning ? 30 : 20;
        state = { ...state, owner: command.target, guardian: command.target, ownerId: 'owner-' + base,
          ownerPid: base + 1, guardianPid: base + 2, backendPid: base + 3 };
      }
    }
    Object.assign(state, options.after?.[key]);
    receipt = { id: command.id, state: { ...state }, outcome: refused ? 'refused' : 'applied' };
    if (options.lost === key) throw Error('response lost');
    return receipt;
  };
  const adapter = {
    async read(lost) {
      if (lost) {
        recovered.push(lost.id);
        return { state, receipt: options.recover ? options.recover(receipt) : receipt };
      }
      return { state };
    },
    stop: apply, replace: apply, start: apply, restore: apply,
    async verify(command) {
      assert.deepEqual(command.expected, state);
      calls.push(command.direction + ':verify');
      if (command.direction === 'rollback') return !options.rollbackFails;
      Object.assign(state, options.drift);
      return options.accept ?? false;
    },
  };
  return { calls, recovered, adapter, run: () => runColdOwnerUpdate(plan, review, adapter) };
}

const forward = ['forward:stop', 'forward:replace', 'forward:start', 'forward:verify'];
const rollback = ['rollback:stop', 'rollback:restore', 'rollback:start', 'rollback:verify'];
test('the reviewed target remains active on success', async () => {
  const f = fixture({ accept: true });
  const result = await f.run();
  assert.equal(result.status, 'verified');
  assert.equal(result.forward.owner, b);
  assert.deepEqual(f.calls, forward);
});

for (const lost of [...forward, ...rollback].filter(key => !key.endsWith(':verify'))) {
  test('negative verification automatically restores the pair, reconciling just one lost ' + lost, async () => {
    const f = fixture({ lost });
    const result = await f.run();
    assert.deepEqual(f.calls, [...forward, ...rollback]);
    assert.deepEqual(result.reconciled, [lost]);
    assert.equal(f.recovered.length, 1);
    assert.equal(result.status, 'rolled-back');
    assert.equal(result.reason, 'verification-failed');
    assert.equal(result.restored.owner, a);
    assert.equal(result.restored.backend, b);
    assert.equal(result.restored.revision, before.revision);
    assert.notEqual(result.restored.ownerId, before.ownerId);
    assert.notEqual(result.restored.applications, first);
  });
}

test('a definitive refusal of a stopped candidate restarts the original exactly once', async () => {
  for (const lost of [undefined, 'forward:start']) {
    const f = fixture({ refuse: 'forward:start', lost });
    const result = await f.run();
    assert.equal(result.reason, 'start-refused');
    assert.equal(result.forward.applications, null);
    assert.deepEqual(f.calls, [...forward.slice(0, 3), ...rollback.slice(1)]);
  }
  const f = fixture({ refuse: 'forward:replace' });
  assert.equal((await f.run()).reason, 'replace-refused');
  assert.deepEqual(f.calls, [...forward.slice(0, 2), ...rollback.slice(2)]);
});

test('uncertain start cannot trigger a retry or rollback even when the stack still appears stopped', async () => {
  for (const refuse of [undefined, 'forward:start']) {
    for (const recover of [() => undefined, r => ({ ...r, id: 'f'.repeat(64) }),
      r => ({ ...r, state: { ...r.state, ownerId: 'other' } })]) {
      const f = fixture({ lost: 'forward:start', refuse, recover });
      await assert.rejects(f.run(), /Unconfirmed|disagree/);
      assert.deepEqual(f.calls, forward.slice(0, 3));
    }
  }
});

test('an alternate plan, incomplete driver or drift before the first stop leaves applications untouched', async () => {
  const f = fixture();
  for (const changed of [{ scope: 'another' }, { target: a }, { before: { ...before, revision: 8 } },
    { before: { ...before, applications: null } }, { before: { ...before, guardian: b } }])
    await assert.rejects(runColdOwnerUpdate({ ...plan, ...changed }, review, f.adapter));
  await assert.rejects(runColdOwnerUpdate(plan, review, { ...f.adapter, restore: undefined }));
  f.adapter.read = async () => ({ state: { ...before, applications: 'd'.repeat(64) } });
  await assert.rejects(f.run(), /identity changed/);
  assert.deepEqual(f.calls, []);
});

test('a stale verification cannot stop a foreign owner, guardian or application generation', async () => {
  for (const drift of [{ ownerId: 'different' }, { guardianPid: 90 }, { backendPid: 90 }, { revision: 10 },
    { applications: '4'.repeat(64) }, { scope: 'other' }]) {
    const f = fixture({ drift });
    await assert.rejects(f.run(), /identity changed/);
    assert.deepEqual(f.calls, forward);
  }
});

test('partial stops, inconsistent refusals, owner reuse and mismatched returns fail closed', async () => {
  for (const [key, change, refuse] of [
    ['forward:stop', { applications: first }], ['forward:replace', { ownerId: before.ownerId }],
    ['forward:start', { applications: first }], ['forward:start', { ownerPid: 77 }, 'forward:start'],
    ['rollback:stop', { revision: 10 }], ['rollback:restore', { backend: a }],
    ['rollback:start', { applications: first }], ['rollback:start', {}, 'rollback:start'],
  ]) {
    const f = fixture({ after: { [key]: change }, refuse });
    await assert.rejects(f.run());
    assert.equal(f.calls.at(-1), key);
  }
  const f = fixture({ rollbackFails: true });
  await assert.rejects(f.run(), /Restored owner verification failed/);
  assert.deepEqual(f.calls, [...forward, ...rollback]);
});
