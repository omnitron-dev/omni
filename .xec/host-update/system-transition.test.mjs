import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkRoundTrip, receiverEvidence, restoreBuild, reviewInputs } from './system-transition.js';
import { runtimeArtifactDigest } from '../../apps/omnitron/src/shared/runtime-artifact.ts';
import { sha256 } from './tree-verifier.js';
import { writePortableArchive } from '../../apps/omnitron/src/release/portable-archive.ts';

const builds = JSON.parse(await fs.readFile(new URL('./system-transition-builds.json', import.meta.url), 'utf8'));
const operator = '1'.repeat(40);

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

test('initial inventory, repeat and installed receiver require different evidence', () => {
  const record = (h, r) => ({ hostReview: h.repeat(64), review: r.repeat(64), stacks: 3, applications: 3, revisions: [5, 5, 5] });
  const first = { mixed: record('1', '2'), retained: record('3', '4'), confirmations: ['source'], additional: [] };
  const full = { ...first, delivery: '30b3ae9ef71b34f789c25f8bd3f8ca913b8253502e236dab68d026ed99b12436',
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
    { attempt: 0 }, { node: 'v22.23.4' }, { bytes: -1 }]) {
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
