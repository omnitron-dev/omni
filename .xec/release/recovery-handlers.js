import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseStrict } from '../../apps/omnitron/data/operations/recovery-observations.js';
import { reviewedReader } from './adopt-sdk.js';
import { checkSyntax, pinReviewedSource, privateInput } from './recovery-probe.js';
import { assertRecoveryCheckout, recoverySnapshotDigest, snapshotHandlerSource } from './recovery-source.js';
import { gitFor } from './stack.js';

const hash = data => createHash('sha256').update(data).digest('hex');
const lock = 'pnpm-lock.yaml';
const kind = 'registry-handlers';
const blob = bytes => createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
const requirePath = file => {
  assert.ok(typeof file === 'string' && file.length <= 512 &&
    /^(?:[\w-]+\/)+src\/(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)*\.ts$/.test(file) &&
    !/(?:^|\/)(?:migrations?|node_modules|vendor|dist)\/|\/migrate\.ts$|\.d\.ts$/.test(file),
  'Only existing TypeScript handlers outside migration inputs may be replaced');
};

// This projection is independently reconstructed for export, issuer admission
// and intake. Handler approval also checks the compiled dependency graph.
function reviewedPlan(base, revision, lockBytes, changes) {
  assert.match(base, /^[a-f0-9]{40}$/);
  assert.match(revision, /^[a-f0-9]{40}$/);
  assert.ok(changes.length >= 1 && changes.length <= 256);
  const files = changes.map(([file, next, previous], i) => {
    requirePath(file);
    assert.ok(!i || changes[i - 1][0] < file, 'Duplicate or unordered registry paths');
    assert.ok(!next.equals(previous), 'Expected a changed handler');
    return file;
  });
  const hashes = changes.map(([file, next, prior]) => ({
    file, candidateSha256: hash(prior), recoverySha256: hash(next), recoveryBlob: blob(next),
  }));
  const manifest = hash(JSON.stringify({ kind, hashes }));
  const plan = { kind, base, revision, applied: false, lock: hash(lockBytes), manifest, files, hashes };
  const snapshotDigest = recoverySnapshotDigest(plan, changes);
  return { ...plan, recovery: { previousSdk: revision, snapshotDigest }, review: snapshotDigest };
}

export async function checkRegistryReceipt(profile, git, receipt, delta) {
  const { base, revision, snapshot, files, hashes } = receipt;
  assert.ok(Array.isArray(files) && files.length > 0 && files.length <= 256 && files.length === delta.size);
  for (const file of files) requirePath(file);
  const current = await reviewedReader(profile.repository, git, base, [...files, lock]);
  assert.equal(hash(await current(lock)), receipt.lock);
  assert.equal(hashes.length, files.length);
  const rows = await git('--literal-pathspecs', 'ls-tree', '-rz', '--full-tree', snapshot.commit, '--', ...files);
  const expected = [];
  for (const [i, file] of files.entries()) {
    const input = hashes[i];
    assert.equal(input.file, file);
    assert.ok(!i || files[i - 1] < file);
    assert.equal(input.candidateSha256, hash(await current(file)));
    assert.match(input.recoverySha256, /^[a-f0-9]{64}$/);
    assert.match(input.recoveryBlob, /^[a-f0-9]{40}$/);
    assert.notEqual(input.recoverySha256, input.candidateSha256);
    assert.equal(delta.get(file), 'M');
    expected.push('100644 blob ' + input.recoveryBlob + '\t' + file);
  }
  assert.deepEqual(rows.split('\0').filter(Boolean).sort(), expected.sort());
  const manifest = hash(JSON.stringify({ kind, hashes }));
  const digest = hash(JSON.stringify({ schema: 1, base, manifest, revision, lock: receipt.lock,
    files: hashes.map(h => [h.file, h.candidateSha256, h.recoverySha256]) }));
  assert.equal(receipt.manifest, manifest);
  assert.equal(receipt.review, digest);
  assert.equal(receipt.recovery.snapshotDigest, digest);
}

export async function verifyRegistryProjection(profile, root, receipt, delta) {
  const { base, revision, files, snapshot } = receipt;
  assert.ok(Array.isArray(files) && files.length === delta.size && files.length <= 256);
  for (const file of files) {
    requirePath(file);
    assert.equal(delta.get(file), 'M', 'Handler return cannot add or delete inputs');
  }
  const before = await reviewedReader(profile.repository, gitFor(profile), base, [...files, lock]);
  const after = await reviewedReader(root, gitFor({ repository: root }), snapshot.commit, [...files, lock]);
  const original = await before(lock);
  assert.ok(original.equals(await after(lock)), 'Handler return changed the lock');
  const changes = [];
  for (const file of files) {
    const next = await after(file);
    await checkSyntax(next);
    changes.push([file, next, await before(file)]);
  }
  const result = reviewedPlan(base, revision, original, changes);
  assert.deepEqual(receipt, { ...result, state: 'pinned',
    snapshot: { ref: 'refs/omnitron/recovery/handlers-' + result.review, commit: snapshot.commit, tree: snapshot.tree } },
  'Registry handler return differs from the review');
}

export async function snapshotRecoveryHandlers({ project, candidate, sdk, scratch, changes, dryRun, review }) {
  assertRecoveryCheckout();
  assert.match(candidate, /^[a-f0-9]{40}$/);
  assert.match(sdk, /^[a-f0-9]{40}$/);
  assert.ok(dryRun === true ? review === undefined :
    !dryRun && typeof review === 'string' && /^[a-f0-9]{64}$/.test(review), 'Choose --dry-run or --review');
  const root = path.resolve(project), directory = path.resolve(scratch);
  assert.ok(root !== directory && !directory.startsWith(root + path.sep) && !root.startsWith(directory + path.sep),
    'Use private scratch outside the checkout');
  const read = async () => {
    const info = await fs.lstat(directory);
    assert.ok(await fs.realpath(directory) === directory && info.isDirectory() &&
      info.uid === process.getuid() && (info.mode & 0o7777) === 0o700, 'Expected a private scratch directory');
    const entries = parseStrict(await privateInput(directory, path.resolve(changes)));
    assert.ok(Array.isArray(entries) && entries.length >= 1 && entries.length <= 256, 'Expected a bounded handler list');
    const files = new Map();
    for (const entry of entries) {
      assert.equal(Object.keys(entry).sort().join(','), 'file,source');
      const { file, source } = entry;
      requirePath(file);
      assert.ok(!files.has(file) && typeof source === 'string' && /^[\w-]+(?:\.[\w-]+)*\.ts$/.test(source),
        'Expected a unique handler and private source filename');
      files.set(file, await privateInput(directory, path.join(directory, source)));
    }
    return files;
  };
  const replacements = await read();
  for (const bytes of replacements.values()) await checkSyntax(bytes);
  return pinReviewedSource({ root, directory, candidate, dryRun,
    async verify() { assert.deepEqual(await read(), replacements, 'Handler inputs changed'); },
    async pin(clean) {
      const files = [...replacements.keys()].sort();
      const committed = await reviewedReader(root, gitFor({ repository: root }), candidate, [...files, lock]);
      const edits = [];
      for (const file of files) edits.push([file, replacements.get(file), await committed(file)]);
      const plan = reviewedPlan(candidate, sdk, await committed(lock), edits);
      if (dryRun) return { ...plan, state: 'reviewed' };
      assert.equal(plan.review, review, 'Registry handler bytes differ from the review');
      const snapshot = await snapshotHandlerSource(root, directory, plan, edits, clean);
      return { ...plan, state: 'pinned', snapshot };
    },
  });
}
