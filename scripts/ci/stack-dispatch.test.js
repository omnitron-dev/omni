import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { handoff, reviewSwitch } from '../../.xec/release/stack-handoff.js';
import { assertDispatchOwner, claimDispatch, inspectDispatch } from '../../apps/omnitron/src/project/deployment-dispatch.ts';

const hash = s => createHash('sha256').update(s).digest('hex');
const scope = { project: 'test', stack: 'prod', nodeId: 'node' };
const profile = { ...scope, repository: process.cwd() };
const key = 'test/prod';
const review = hash('review');

function journal() {
  const rows = new Map();
  return { rows,
    kvGetSync(name, options) {
      assert.equal(options.strict, true);
      return rows.get(name) ?? null;
    },
    kvUpdateSync(name, apply) {
      const next = apply(rows.get(name) ?? null);
      rows.set(name, next);
      return next;
    } };
}

async function fixture() {
  const store = journal();
  const source = release => ({ ...scope, protocol: 1, release, digest: hash(release), commit: hash('commit/' + release).slice(0, 40),
    manifestSha256: hash('manifest/' + release), declarationsSha256: hash('declarations') });
  const from = source('before'), to = source('after');
  const deployment = { ...scope, digest: review, release: to.release, prepared: to.digest, stop: { digest: hash('stop') },
    rollback: { release: from.release, prepared: from.digest } };
  const serving = ({ release: id, manifestSha256 }) => {
    const app = { name: 'api', generation: id, pid: 10 };
    return { selectedRelease: { id, manifestSha256 }, infrastructure: { ready: true },
      launchConfirmation: { id, manifestSha256, nodeId: scope.nodeId, confirmedAt: new Date(0).toISOString(), apps: [app] },
      apps: [{ ...app, status: 'online', health: 'healthy', release: { state: 'confirmed', releaseId: id, manifestSha256,
        launchId: app.generation } }] };
  };
  const state = { current: serving(from), requests: [], stops: 0, store };
  let sample = 0;
  const projects = {
    getStack: async () => ({ ...state.current, health: { status: 'healthy', observedAt: new Date(++sample * 5000).toISOString(),
      apps: [{ name: 'api', status: 'healthy' }] } }),
    getProject: async () => ({ name: scope.project, path: profile.repository }),
    listRemoteReleasePreparations: async () => [{ ...scope, release: to.release, preparedDigest: to.digest,
      manifestSha256: to.manifestSha256, fileTransferId: 'file', state: 'prepared', producer: { gates: [{ status: 'passed' }] } }],
    checkRemoteReleaseSource: async () => to,
    checkRelease: async () => ({ ok: true, deployment, dispatch: inspectDispatch(store, key, review) }),
    deployReviewedRelease: async () => assert.fail('cannot downgrade to an unfenced RPC'),
    dispatchReviewedRelease: async request => {
      state.requests.push(request);
      assert.equal(request.observeRefusal, true);
      claimDispatch(store, key, review, request.dispatch);
      if (state.refuse) throw Error('refused before registration');
      assertDispatchOwner(store, key, request.dispatch);
      store.rows.set('release:deployment:' + key + ':' + review, { deployment });
      state.stops++;
      state.current = { ...serving(to), deploymentOperation: { review, nodeId: scope.nodeId, phase: 'confirmed',
        release: to.release, manifestSha256: to.manifestSha256, rollbackRelease: from.release } };
      throw Error('lost acknowledgement');
    },
  };
  state.intent = await reviewSwitch(projects, profile, from, to);
  state.run = () => handoff(profile, projects, state.intent, async (intent, submitted) => {
    state.intent = JSON.parse(JSON.stringify(intent));
    state.submitted = submitted;
    if (state.crash) throw Error('interrupted before send');
  }, () => {}, { admitted: state.submitted ? undefined : to,
    submitted: state.submitted, verify: async () => {}, stale: async () => !!state.stale, wait: async () => {} });
  return { state, projects };
}

test('the same invocation closes a transport gap before registration using only the unconsumed counter', async () => {
  const { state, projects } = await fixture();
  const send = projects.dispatchReviewedRelease;
  let delayed;
  projects.dispatchReviewedRelease = async request => {
    if (delayed) return send(request);
    delayed = request;
    throw Object.assign(Error('missing request'), { code: 'ECONNRESET' });
  };
  assert.equal((await state.run()).running.confirmed, true);
  assert.deepEqual(state.requests, [delayed]);
  assert.equal(state.stops, 1);
  await assert.rejects(send(delayed), /already consumed or registered/);
  assert.equal(state.stops, 1);
});

for (const change of ['consumed', 'stale', 'different generation', 'repeated loss', 'denied']) {
  test('automatic dispatch reconciliation stops on ' + change, async () => {
    const { state, projects } = await fixture();
    projects.dispatchReviewedRelease = async request => {
      state.requests.push(request);
      if (change === 'consumed') claimDispatch(state.store, key, review, request.dispatch);
      if (change === 'stale') state.stale = true;
      if (change === 'different generation') state.current.apps[0].generation = 'external';
      throw Object.assign(Error('uncertain'), { code: change === 'denied' ? 403 : 'ECONNRESET' });
    };
    await assert.rejects(state.run(), /uncertain|not visible|branch changed|dispatch/i);
    assert.deepEqual(state.requests.map(r => r.dispatch.attempt), change === 'repeated loss' ? [0, 0] : [0]);
    assert.equal(state.stops, 0);
    assert.equal(state.submitted, review);
  });
}

test('a crash after saving submitted and before the RPC resumes once under the original review', async () => {
  const { state } = await fixture();
  state.crash = true;
  await assert.rejects(state.run(), /interrupted before send/);
  assert.equal(state.submitted, review);
  assert.equal(state.requests.length, 0);
  state.crash = false;
  assert.ok((await state.run()).running.confirmed);
  assert.equal(state.stops, 1);
  assert.equal(state.requests.length, 1);
  assert.equal(state.requests[0].dispatch.attempt, 0);
  assert.ok((await state.run()).running.confirmed);
  assert.equal(state.requests.length, 1);
});

test('a refused admission retires its attempt, a later command alone can consume the next counter', async () => {
  const { state } = await fixture();
  state.refuse = true;
  await assert.rejects(state.run(), /refused before registration/);
  assert.equal(state.requests.length, 1);
  assert.equal(state.stops, 0);
  assert.throws(() => claimDispatch(state.store, key, review, state.requests[0].dispatch), /already consumed/);
  state.refuse = false;
  assert.ok((await state.run()).running.confirmed);
  assert.deepEqual(state.requests.map(x => x.dispatch.attempt), [0, 1]);
  assert.equal(state.stops, 1);
  assert.equal(inspectDispatch(state.store, key, review), undefined);
});

test('a delayed first RPC, failover and the new command cannot register twice', () => {
  const store = journal();
  const first = inspectDispatch(store, key, review);
  const same = inspectDispatch(store, key, review);
  claimDispatch(store, key, review, same);
  assert.throws(() => claimDispatch(store, key, review, first), /already consumed/);
  const replacement = inspectDispatch(store, key, review);
  claimDispatch(store, key, review, replacement);
  assert.throws(() => assertDispatchOwner(store, key, first), /changed/);
  assertDispatchOwner(store, key, replacement);
  store.rows.set('release:handoff:' + key, { execution: { review } });
  assert.throws(() => assertDispatchOwner(store, key, replacement), /changed/);
  assert.equal(inspectDispatch(store, key, review), undefined);
  assert.throws(() => claimDispatch(store, key, review, { ...replacement, attempt: 2 }), /registered/);
});

for (const reason of ['legacy', 'different branch', 'different generation', 'missing owner evidence', 'changed review', 'counter jump',
  'different runtime scope', 'unready infrastructure', 'unhealthy app']) {
  test('a pending call remains fenced on ' + reason, async () => {
    const { state, projects } = await fixture();
    state.crash = true;
    await assert.rejects(state.run(), /interrupted before send/);
    state.crash = false;
    const admission = await projects.checkRelease();
    if (reason === 'legacy') delete state.intent.dispatch;
    if (reason === 'different branch') state.stale = true;
    if (reason === 'different generation') state.current.apps[0].generation = 'changed';
    if (reason === 'different runtime scope') state.current.runtimeScope = { project: scope.project, stack: 'changed' };
    if (reason === 'unready infrastructure') state.current.infrastructure.ready = false;
    if (reason === 'unhealthy app') state.current.apps[0].health = 'unhealthy';
    if (reason === 'missing owner evidence') delete admission.dispatch;
    if (reason === 'changed review') admission.dispatch.review = hash('other');
    if (reason === 'counter jump') admission.dispatch.attempt = 2;
    projects.checkRelease = async () => admission;
    await assert.rejects(state.run(), /not visible|Invalid deployment dispatch/);
    assert.equal(state.requests.length, 0);
    assert.equal(state.submitted, review);
    assert.equal(state.stops, 0);
  });
}
