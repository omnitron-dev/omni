import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkDeliveryIdentity, checkRoundTrip, preflightBuilds, receiverEvidence, restoreBuild, reviewInputs } from './system-transition.js';
import { rehearsalBuilds, rehearsalInputs, usesReceiverChain } from './receiver-rehearsal.js';
import qualified from '../../apps/omnitron/src/shared/qualified-system-operator.json' with { type: 'json' };
import { runtimeArtifactDigest } from '../../apps/omnitron/src/shared/runtime-artifact.ts';
import { sha256 } from './tree-verifier.js';
import { writePortableArchive } from '../../apps/omnitron/src/release/portable-archive.ts';

const builds = JSON.parse(await fs.readFile(new URL('./system-transition-builds.json', import.meta.url), 'utf8'));
const operator = '1'.repeat(40);

test('qualifying an independent receiver operator never exercises or authorizes delivery', () => {
  const env = { OPERATOR: operator, GITHUB_SHA: operator, CHECK_DELIVERY: 'false',
    CHECK_FORWARD: 'false', DIRECT_BUILDS: '', RECEIVER_OPERATOR: 'true' };
  assert.equal(usesReceiverChain(env), true);
  assert.equal(usesReceiverChain({ ...env, RECEIVER_OPERATOR: 'false' }), false);
  assert.equal(usesReceiverChain({ ...env, RECEIVER_OPERATOR: 'false', CHECK_DELIVERY: 'true' }), true);
  assert.equal(rehearsalBuilds(usesReceiverChain(env))[2].commit, '224bc78031d34bff6daf142b48188060b6969e80');
  for (const changes of [{ GITHUB_SHA: '2'.repeat(40) }, { CHECK_FORWARD: 'true' }, { CHECK_DELIVERY: 'true' },
    { DIRECT_BUILDS: '[]' }, { CHECK_DELIVERY: undefined }, { CHECK_FORWARD: undefined }])
    assert.throws(() => usesReceiverChain({ ...env, ...changes }), /independent receiver operator/);
});

test('the passive delivery and ordinary rehearsals pin different complete chains and independent readers', async () => {
  const receiver = JSON.parse(await fs.readFile(new URL('./receiver-builds.json', import.meta.url), 'utf8'));
  assert.equal(sha256(JSON.stringify(receiver)), 'c69fbaea91a5c5b7d86dfeb199c5a89a1ce75a5e98b1671afd7c4b9959afb959');
  assert.notEqual(receiver[2].runtime, builds[2].runtime);
  for (const delivery of [true, false]) {
    const pins = delivery ? receiver : builds;
    reviewInputs(pins, operator, '24.10.0');
    assert.deepEqual(rehearsalBuilds(delivery), pins);
    assert.deepEqual(rehearsalInputs('/tmp', structuredClone(pins), delivery).inputs.map(e => e.pin), pins);
    assert.throws(() => rehearsalInputs('/tmp', delivery ? builds : receiver, delivery), /rehearsal chain/);
    const changed = structuredClone(pins);
    changed[2].attempt++;
    assert.throws(() => rehearsalInputs('/tmp', changed, delivery), /rehearsal chain/);
  }
  assert.throws(() => rehearsalInputs('/tmp', receiver.slice(1), true), /rehearsal chain/);
});

test('direct qualification restores the independent catalog reader outside the two-pin proof when necessary', () => {
  const tmp = '/runner/temp';
  const reader = builds[2];
  for (const pins of [builds, builds.slice(1)]) {
    const staged = rehearsalInputs(tmp, structuredClone(pins));
    assert.equal(staged.readerDirectory, tmp);
    assert.deepEqual(staged.inputs, pins.map(pin => ({ pin, directory: tmp })));
  }
  for (const pair of [builds.slice(0, 2), [builds[1], { ...reader, runId: reader.runId + 1 }]]) {
    const staged = rehearsalInputs(tmp, pair);
    assert.equal(staged.readerDirectory, path.join(tmp, 'inventory-reader'));
    assert.deepEqual(staged.inputs, [...pair.map(pin => ({ pin, directory: tmp })),
      { pin: reader, directory: staged.readerDirectory }]);
    assert.equal(pair.length, 2);
  }
});

test('a direct rehearsal pins the catalog reader to the Node version of both endpoints', async () => {
  const tmp = '/runner/temp';
  const reader22 = JSON.parse(await fs.readFile(new URL('./direct-reader-22.json', import.meta.url), 'utf8'));
  assert.equal(sha256(JSON.stringify(reader22)), '7a1d27a8542e04e9becf1cd66c2cadef49a1c24f0d5d034d1951d8ab3a121818');
  for (const reader of [reader22, builds[2]]) {
    const pair = builds.slice(0, 2).map(pin => ({ ...pin, node: reader.node }));
    reviewInputs(pair, operator, reader.node.slice(1), true);
    assert.deepEqual(rehearsalInputs(tmp, pair).inputs.at(-1),
      { pin: reader, directory: path.join(tmp, 'inventory-reader') });
    const other = reader === reader22 ? builds[2] : reader22;
    for (const i of [0, 1]) {
      const mixed = pair.with(i, { ...pair[i], node: other.node });
      assert.throws(() => reviewInputs(mixed, operator, reader.node.slice(1), true), /consecutive/);
      assert.throws(() => rehearsalInputs(tmp, mixed), /single Node version/);
    }
    assert.throws(() => rehearsalInputs(tmp, pair, true), /rehearsal chain/);
  }
  const sameCommit = { ...reader22, runId: reader22.runId + 1, runtime: sha256('another run') };
  const target = { ...builds[2], previous: reader22.commit, node: reader22.node };
  assert.equal(rehearsalInputs(tmp, [reader22, target]).inputs.length, 2);
  assert.deepEqual(rehearsalInputs(tmp, [sameCommit, target]).inputs.map(entry => entry.pin), [sameCommit, target, reader22]);
  assert.throws(() => rehearsalInputs(tmp, [reader22, target].map(pin => ({ ...pin, node: 'v22.23.3' }))), /No reviewed/);
});

test('preflight checks both endpoints and the separate reader even when the old archive still exists', async () => {
  for (const node of ['22.23.4', '24.10.0']) {
    const pair = builds.slice(0, 2).map(pin => ({ ...pin, node: 'v' + node }));
    const { inputs } = rehearsalInputs('/runner/temp', pair);
    assert.equal(inputs.length, 3);
    const reader = inputs.at(-1).pin;
    const checked = [];
    let changed;
    const provider = {
      async native(context, saved) {
        const { pin } = inputs.find(entry => entry.pin.runId === saved.runId);
        assert.equal(context.observeOnly, true);
        assert.equal(context.previous, pin.previous);
        assert.equal(context.node, node);
        assert.deepEqual(context.receiver, { runId: pin.runId, digest: pin.runtime, candidate: operator });
        assert.equal(saved.workflowCommit, pin.commit);
        return { id: pin.runId, attempt: pin.attempt, commit: pin.commit, workflowCommit: pin.commit,
          ...(pin === reader && changed) };
      },
      async preflightNative(pin) { checked.push(pin); },
    };
    await assert.rejects(preflightBuilds(inputs, reader.commit, provider), /own inventory reader/);
    await preflightBuilds(inputs, operator, provider);
    assert.deepEqual(checked, [...pair, reader]);
    for (changed of [{ attempt: reader.attempt + 1 }, { id: pair[0].runId }, { workflowCommit: operator }])
      await assert.rejects(preflightBuilds(inputs, operator, provider), /revision or qualification attempt changed/);
  }
});

test('restore all native bytes without any executable reader in the candidate', async t => {
  const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'independent-reader-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const local = path.join(temp, 'candidate'), original = path.join(temp, 'original');
  for (const [dir, commit] of [[local, operator], [original, builds[0].commit]]) {
    await fs.mkdir(path.join(dir, 'packages/0/dist'), { recursive: true });
    await fs.writeFile(path.join(dir, 'packages/0/dist/BUILD.json'), JSON.stringify({ commit, dirty: false }));
    await fs.writeFile(path.join(dir, 'node'), 'inert fixture', { mode: 0o700 });
    await fs.writeFile(path.join(dir, 'RUNTIME.json'), JSON.stringify({ protocol: 1, sha256: await runtimeArtifactDigest(dir),
      platform: dir === local ? process.platform : 'linux', arch: dir === local ? process.arch : 'x64',
      nodeVersion: dir === local ? process.version : builds[0].node, packages: 1 }));
  }
  const tar = path.join(temp, 'fixture.tgz');
  await writePortableArchive(original, tar, { preserveExecutableBits: true });
  const payload = await fs.readFile(tar);
  const pin = { ...builds[0], runtime: await runtimeArtifactDigest(original), archive: sha256(payload), bytes: payload.length };
  await restoreBuild(pin, operator, local, temp, {
    native: async () => ({ id: pin.runId, attempt: pin.attempt, commit: pin.commit, workflowCommit: pin.commit }),
    async downloadNative(_context, _evidence, dir) {
      await fs.writeFile(path.join(dir, 'NATIVE.json'), JSON.stringify(pin));
      await fs.writeFile(path.join(dir, 'runtime.tgz'), payload);
    },
  });
  assert.equal(await runtimeArtifactDigest(path.join(temp, 'omnitron-handoff-' + pin.commit)), pin.runtime);
});

test('delivery binds all five operator fields to the checkout and excludes the receiver', () => {
  const receiver = { commit: operator, artifact: sha256('receiver'), run: 321 };
  assert.deepEqual(Object.keys(qualified).sort(), ['artifact', 'commit', 'nativeRun', 'proofRun', 'review']);
  assert.equal(checkDeliveryIdentity({ ...qualified }, receiver), qualified.review);
  for (const field of Object.keys(qualified)) {
    const incomplete = { ...qualified };
    delete incomplete[field];
    assert.throws(() => checkDeliveryIdentity(incomplete, receiver), /pinned independent/);
  }
  for (const change of [{ commit: 'a'.repeat(40) }, { artifact: sha256('other') }, { review: sha256('other') },
    { nativeRun: qualified.proofRun }, { proofRun: qualified.nativeRun }, { nativeRun: String(qualified.nativeRun) },
    { nativeRun: qualified.proofRun, proofRun: qualified.nativeRun }, { command: 'other' }])
    assert.throws(() => checkDeliveryIdentity({ ...qualified, ...change }, receiver), /pinned independent/);
  for (const change of [{ commit: qualified.commit }, { artifact: qualified.artifact },
    { run: qualified.nativeRun }, { run: qualified.proofRun }])
    assert.throws(() => checkDeliveryIdentity(qualified, { ...receiver, ...change }), /pinned independent/);
});

test('initial inventory, repeat and installed receiver require different evidence', () => {
  const record = (h, r) => ({ hostReview: h.repeat(64), review: r.repeat(64), stacks: 3, applications: 3, revisions: [5, 5, 5] });
  const first = { mixed: record('1', '2'), retained: record('3', '4'), confirmations: ['source'], additional: [] };
  const full = { ...first, delivery: qualified.review,
    confirmations: ['source', 'source', 'installed'], additional: [record('5', '6'), record('7', '8')] };
  assert.equal(receiverEvidence(first, 'false').mode, 'first-execution');
  assert.equal(receiverEvidence(full, 'true').selected, false);
  assert.throws(() => receiverEvidence(full, 'false'));
  assert.throws(() => receiverEvidence(first, 'true'));
  for (const delta of [{ delivery: 'd'.repeat(64) }, { confirmations: ['source', 'source'] },
    { additional: [full.additional[0], full.additional[0]] }, { additional: [first.retained, full.additional[1]] }])
    assert.throws(() => receiverEvidence({ ...full, ...delta }, 'true'));
});

test('qualify the exact mixed chain with an independent operator', () => {
  reviewInputs(builds, operator, '24.10.0');
  assert.throws(() => reviewInputs(builds, builds[2].commit, '24.10.0'), /separate operator/);
  for (const change of [{ previous: builds[0].previous }, { arch: 'arm64' }, { platform: 'darwin' },
    { runtime: builds[0].runtime }, { runId: builds[0].runId }, { archive: builds[2].archive },
    { attempt: 0 }, { node: 'v22.23.4' }, { bytes: -1 }, { bytes: 2 * 1024 ** 3 + 1 }, { extra: true }]) {
    const mismatched = [builds[0], { ...builds[1], ...change }, builds[2]];
    assert.throws(() => reviewInputs(mismatched, operator, '24.10.0'), /consecutive/);
  }
});

test('the reviewed job attempt and all receipt fields are bound before extraction', async t => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'system-rehearsal-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const operatorRoot = path.join(temp, 'reader');
  const [pin] = builds;
  let attempt = pin.attempt, receipt = pin, downloaded = 0, extracted = 0;
  const provider = {
    async preflightNative(input) { assert.equal(input, pin); },
    async native(context, saved) {
      assert.equal(context.observeOnly, true);
      assert.equal(context.receiver.digest, pin.runtime);
      assert.deepEqual(saved, { runId: pin.runId, workflowCommit: pin.commit });
      return { id: pin.runId, commit: pin.commit, workflowCommit: pin.commit, attempt };
    },
    async downloadNative(_context, _evidence, dir) {
      downloaded++;
      await fs.writeFile(path.join(dir, 'NATIVE.json'), JSON.stringify(receipt));
    },
  };
  const run = () => restoreBuild(pin, operator, operatorRoot, temp, provider, async options => {
    assert.equal(options.localRuntime, operatorRoot);
    assert.equal(options.readerCommit, operator);
    assert.equal(options.checkoutReader, true);
    await fs.mkdir(options.directory);
    await options.download(options.directory);
    extracted++;
    const runtime = path.join(options.directory, 'runtime');
    await fs.mkdir(runtime);
    return runtime;
  });
  await preflightBuilds([{ pin }], operator, provider);
  attempt++;
  await assert.rejects(run(), /attempt changed/);
  assert.equal(downloaded, 0);
  attempt--;
  receipt = { ...pin, archive: builds[1].archive };
  await assert.rejects(run(), /NATIVE.json differs/);
  assert.equal(extracted, 0);
  receipt = pin;
  await run();
  assert.equal(extracted, 1);
  const root = path.join(temp, 'omnitron-handoff-' + pin.commit);
  assert.equal((await fs.stat(root)).isDirectory(), true);
  assert.deepEqual(JSON.parse(await fs.readFile(root + '.json', 'utf8')), pin);
});

test('a partial, failed or substituted rehearsal cannot produce a round-trip proof', () => {
  const hash = '2'.repeat(64);
  const valid = { schema: 2, owner: builds[0].runtime, backend: builds[1].runtime, target: builds[2].runtime,
    mixed: { hostReview: '3'.repeat(64), review: '4'.repeat(64), stacks: 2, applications: 2, revisions: [3, 4, 5] },
    retained: { hostReview: '5'.repeat(64), review: '6'.repeat(64), stacks: 3, applications: 3, revisions: [6, 6, 6] },
    finalRevision: 7,
    operator: hash, applied: true, restored: true };
  checkRoundTrip(valid, builds, hash);
  for (const change of [{ schema: 1 }, { applied: false }, { restored: false }, { owner: valid.backend },
    { mixed: null }, { retained: undefined }, { finalRevision: 6 },
    { retained: { ...valid.retained, revisions: [6, 7, 8] } }, { retained: { ...valid.retained, applications: 2 } },
    { retained: { ...valid.retained, review: valid.mixed.review } }, { mixed: { ...valid.mixed, revisions: [3, 4, 4] } },
    { backend: valid.owner }, { target: valid.operator }, { operator: valid.target }])
    assert.throws(() => checkRoundTrip({ ...valid, ...change }, builds, hash), /verified system transition/);
});

test('direct qualification takes two consecutive pins and independently rehearses all three roles', () => {
  const pair = builds.slice(1);
  const [source, target] = pair;
  const node = source.node.slice(1);
  reviewInputs(pair, operator, node, true);
  assert.throws(() => reviewInputs(pair, operator, node), /consecutive/);
  assert.throws(() => reviewInputs(builds, operator, node, true), /consecutive/);
  for (const pin of pair) assert.throws(() => reviewInputs(pair, pin.commit, node, true), /separate operator/);
  for (const change of [{ previous: source.previous }, { runId: source.runId }, { runtime: source.runtime },
    { archive: source.archive }, { node: 'v22.23.4' }, { arch: 'arm64' }, { platform: 'darwin' }, { attempt: 0 }])
    assert.throws(() => reviewInputs([source, { ...target, ...change }], operator, node, true), /consecutive/);

  const hash = sha256('separate operator');
  const automaticReturn = { hostReview: sha256('failed-host'), review: sha256('failed-plan'), stacks: 3, applications: 3,
      revisions: [1, 2, 3], phase: 'rolled-back', unhealthyMs: 30_000, observations: 3, failedGenerationSha256: sha256('failed') };
  const direct = { hostReview: sha256('host'), review: sha256('plan'), stacks: 3, applications: 3, revisions: [3, 4, 5] };
  const valid = { schema: 3, owner: source.runtime, backend: source.runtime, target: target.runtime,
    automaticReturn, direct, finalRevision: 5, operator: hash, applied: true, restored: true };
  checkRoundTrip(valid, pair, hash);
  assert.throws(() => checkRoundTrip(valid, builds, hash), /verified system transition/);
  for (const change of [{ schema: 2 }, { owner: target.runtime }, { backend: target.runtime },
    { target: source.runtime }, { applied: false }, { restored: false }, { finalRevision: 2 },
    { direct: null }, { operator: sha256('other') }, { automaticReturn: undefined },
    ...[{ phase: 'accepted' }, { observations: 2 }, { observations: 3.5 }, { unhealthyMs: 29_999 },
      { failedGenerationSha256: 'unknown' }, { hostReview: direct.review }, { review: direct.hostReview },
      { revisions: [2, 3, 4] }, { revisions: [1, 1, 3] }, { stacks: 2 }, { applications: 2 },
      { recoveryRequested: true }].map(delta => ({ automaticReturn: { ...automaticReturn, ...delta } })),
    ...[{ applications: 2 }, { stacks: 2 }, { revisions: [1, 2, 2] }, { revisions: [1, 3, 4] },
      { review: direct.hostReview }].map(delta => ({ direct: { ...direct, ...delta } }))])
    assert.throws(() => checkRoundTrip({ ...valid, ...change }, pair, hash), /verified return/);
  for (const { runtime } of pair)
    assert.throws(() => checkRoundTrip({ ...valid, operator: runtime }, pair, runtime), /verified return/);
});
