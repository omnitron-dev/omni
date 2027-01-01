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

function userCase() {
  const abort = new AbortController();
  const userPairReview = 'd'.repeat(64);
  const user = { ...plan, userPairReview };
  const token = reviewColdOwnerUpdate(user);
  const calls = [];
  let state = { ...before };
  let commandId;
  const from = { owner: a, guardian: a, backend: b, record: '5'.repeat(64) };
  const to = { owner: b, guardian: b, backend: b, record: '6'.repeat(64) };
  const apply = async command => {
    assert.equal(command.review, token);
    assert.deepEqual(command.expected, state);
    calls.push(command.direction + ':' + command.action);
    if (command.action === 'start') state = { ...state, applications: command.id };
    else if (command.action === 'stop') state = { ...state, applications: null };
    else {
      commandId = command.id;
      const pid = state.ownerPid + 10;
      state = { ...state, owner: command.target, guardian: command.target, ownerId: command.id,
        ownerPid: pid, guardianPid: pid + 1, backendPid: pid + 2 };
    }
    return { id: command.id, outcome: 'applied', state };
  };
  const adapter = {
    async read() { return { state }; },
    async userPair(action) {
      calls.push('pair:' + action);
      return { scope: 'user', commandId, review: userPairReview, revision: before.revision, selectionRevision: before.revision,
        from, to, active: action === 'verify' ? to : from };
    },
    stop: apply, replace: apply, start: apply, restore: apply,
    async verify(c) { return c.direction === 'rollback'; },
  };
  return { user, token, abort, adapter, calls, run: () => runColdOwnerUpdate(user, token, adapter, abort.signal) };
}

test('user manager evidence must match the sealed pair before either stop and every restart', async () => {
  const f = userCase();
  const result = await f.run();
  assert.equal(result.status, 'rolled-back');
  assert.equal(result.restored.backend, b);
  assert.equal(result.restored.revision, before.revision);
  assert.deepEqual(f.calls, ['pair:review', 'forward:stop', 'forward:replace', 'pair:verify', 'forward:start',
    'pair:verify', 'rollback:stop', 'rollback:restore', 'pair:verify-restore', 'rollback:start']);
});

test('no downgrade to an unbound owner adapter and no stop on another manager, pair, revision, or cancellation', async () => {
  const missing = userCase();
  await assert.rejects(runColdOwnerUpdate(plan, review, missing.adapter));
  delete missing.adapter.userPair;
  await assert.rejects(missing.run());
  assert.deepEqual(missing.calls, []);
  for (const change of [{ scope: 'system' }, { review: 'e'.repeat(64) }, { selectionRevision: 10 }, { active: {} }]) {
    const f = userCase(), read = f.adapter.userPair;
    f.adapter.userPair = async a => ({ ...await read(a), ...change });
    await assert.rejects(f.run(), /differs/);
    assert.deepEqual(f.calls, ['pair:review']);
  }
  const f = userCase(), read = f.adapter.read;
  f.adapter.read = async () => { f.abort.abort(); return read(); };
  await assert.rejects(f.run(), { name: 'AbortError' });
  assert.deepEqual(f.calls, ['pair:review']);
  const cancelled = userCase();
  cancelled.abort.abort();
  await assert.rejects(cancelled.run(), { name: 'AbortError' });
  assert.deepEqual(cancelled.calls, []);
});

test('a partial publication cannot start applications or stop another pair', async () => {
  for (const failAt of [2, 3, 4]) {
    const f = userCase(), read = f.adapter.userPair;
    let count = 0;
    f.adapter.userPair = async a => {
      const response = await read(a);
      return ++count === failAt ? { ...response, ...(failAt === 2 ? { commandId: '0'.repeat(64) } :
        { active: { ...response.active, guardian: '7'.repeat(64) } }) } : response;
    };
    await assert.rejects(f.run(), /differs/);
    assert.equal(f.calls.at(-1), failAt === 4 ? 'pair:verify-restore' : 'pair:verify');
    assert.ok(!f.calls.includes('rollback:start'));
    if (failAt === 2) assert.ok(!f.calls.includes('forward:start'));
    if (failAt === 3) assert.ok(!f.calls.includes('rollback:stop'));
  }
});

test('cancellation after dispatch does not abandon an admitted rollback', async () => {
  const f = userCase(), stop = f.adapter.stop;
  f.adapter.stop = async command => { f.abort.abort(); return stop(command); };
  assert.equal((await f.run()).status, 'rolled-back');
  assert.equal(f.calls.at(-1), 'rollback:start');
});
