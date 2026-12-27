import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { getExecutionSignal } from '@xec-sh/core';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { recoveryInputs, reviewedReader, selectPackages } from './adopt-sdk.js';
import { assertRecoveryCheckout, recoverySnapshotDigest } from './recovery-source.js';
import { gitFor } from './stack.js';
import { checkReleaseCapacity } from './stack-issuer.js';
import { parseStrict } from '../../apps/omnitron/data/operations/recovery-observations.js';
import { checkRegistryReceipt, verifyRegistryProjection } from './recovery-handlers.js';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const inventory = 'vendor/framework-manifest.json', lock = 'pnpm-lock.yaml';
const exists = file => fs.lstat(file).then(() => true, error => {
  if (error.code !== 'ENOENT') throw error;
  return false;
});

// Reconstruct the reviewed byte projection from the two checkouts. A commit
// message alone cannot prove that a changed file belongs to the SDK swap.
async function verifyProjection(profile, root, receipt, delta) {
  const { base, revision, files, recovery, snapshot } = receipt;
  const before = await reviewedReader(profile.repository, gitFor(profile), base, [...files, inventory, lock]);
  const after = await reviewedReader(root, gitFor({ repository: root }), snapshot.commit, [...files, inventory, lock]);
  const current = JSON.parse(await before(inventory)), selected = JSON.parse(await after(inventory));
  assert.deepEqual(selectPackages(current, selected), selected);
  assert.equal(selected.length, receipt.packages);
  const archives = new Map();
  for (const [rows, sdk, kind] of [[current, recovery.previousSdk, 'D'], [selected, revision, 'A']]) {
    for (const row of rows) {
      assert.equal(row.sourceRevision, sdk);
      assert.equal(row.sourceDirty, false);
      archives.set(kind + ' vendor/' + row.filename, row.sha256);
    }
  }
  const metadata = new Map(), changes = [];
  for (const file of files) {
    const kind = delta.get(file);
    const next = kind === 'D' ? undefined : await after(file);
    const prior = kind === 'A' ? undefined : await before(file);
    if (kind === 'M') {
      assert.ok([inventory, lock, 'pnpm-workspace.yaml'].includes(file) || /^(?:[^/]+\/)*package\.json$/.test(file),
        'Unexpected return metadata');
      metadata.set(file, [prior, next]);
    } else assert.equal(archives.get(kind + ' ' + file), hash(next ?? prior), 'Unexpected return archive');
    changes.push([file, next, prior]);
  }
  for (const file of [inventory, lock]) if (!metadata.has(file)) metadata.set(file, [await before(file), await after(file)]);
  assert.equal(hash(metadata.get(lock)[1]), receipt.lock);
  const { snapshotDigest, ...prior } = recovery;
  assert.deepEqual(await recoveryInputs(current, selected, revision, metadata), prior);
  assert.equal(recoverySnapshotDigest(receipt, changes), snapshotDigest, 'Return projection differs from the review');
}

async function inspectSource({ profile, builder }, bytes, signal) {
  assertRecoveryCheckout();
  const digest = hash(bytes);
  const receipt = parseStrict(bytes);
  const registry = receipt.kind === 'registry-handlers';
  const { base, revision, files, recovery, snapshot } = receipt;
  const { ref, commit, tree } = snapshot;
  for (const pin of [base, commit, tree, revision]) assert.match(pin, /^[a-f0-9]{40}$/);
  for (const pin of [receipt.manifest, receipt.lock, recovery.snapshotDigest]) assert.match(pin, /^[a-f0-9]{64}$/);
  assert.equal(receipt.applied, false);
  assert.equal(recovery.previousSdk, builder.sdk, 'Candidate SDK differs from issuer policy');
  if (registry) {
    assert.equal(revision, builder.sdk, 'Handler returns require the exact candidate SDK');
    assert.equal(receipt.state, 'pinned');
    assert.equal(ref, 'refs/omnitron/recovery/handlers-' + recovery.snapshotDigest);
  } else {
    assert.ok(revision !== builder.sdk && recovery.changedArchives > 0);
    assert.equal(ref, 'refs/omnitron/recovery/' + base);
  }
  const git = gitFor(profile), branch = 'refs/heads/' + profile.publication.branch;
  const sourceRoot = join(builder.store, 'return-source-' + commit);
  const bundle = join(builder.input, commit + '.bundle');
  const head = commit + ' ' + ref;
  const check = async () => {
    signal?.throwIfAborted();
    await checkReleaseCapacity(builder, commit);
    assert.equal(await git('rev-parse', '--show-toplevel'), profile.repository);
    for (const location of [builder.store, builder.input])
      assert.ok(location !== profile.repository && !location.startsWith(profile.repository + '/'));
    assert.equal(await git('symbolic-ref', 'HEAD'), branch);
    assert.equal(await git('rev-parse', 'HEAD'), base, 'Candidate moved');
    assert.equal(await git('--no-optional-locks', 'status', '--porcelain'), '', 'Expected a clean candidate');
    assert.equal(await git('for-each-ref', '--format=%(objectname) %(refname) %(symref)', ref), head, 'Expected the direct return ref');
    assert.equal(await git('show', '-s', '--format=%T %P %B', commit),
      tree + ' ' + base + ' Prepare ' + (registry ? 'handler' : 'SDK') + ' return source ' + recovery.snapshotDigest,
      'Unexpected return lineage');
  };
  await check();
  const rows = (await git('diff-tree', '-r', '--no-renames', '--name-status', '-z', base, commit)).split('\0');
  const delta = new Map();
  for (let i = 0; i < rows.length - 1; i += 2) {
    assert.ok(['A', 'D', 'M'].includes(rows[i]));
    delta.set(rows[i + 1], rows[i]);
  }
  assert.deepEqual(files.toSorted(), [...delta.keys()].sort(), 'Return paths differ from the review');
  const pin = { role: 'return', issued: false, review: digest, base, ref, commit, tree, sdk: revision, sourceRoot, bundle,
    ...(registry && { kind: receipt.kind }) };
  const readBundle = async file => {
    const stat = await fs.lstat(file);
    assert.ok(stat.isFile() && !(stat.mode & 0o222) && await fs.realpath(file) === file, 'Expected immutable issuer input');
    assert.equal(await git('bundle', 'list-heads', file), head, 'Wrong return bundle head');
    const content = await fs.readFile(file);
    const end = content.indexOf('\n\n');
    assert.ok(end > 0, 'Missing return bundle header');
    const prerequisites = content.toString('utf8', 0, end).split('\n').filter(line => line.startsWith('-'));
    assert.deepEqual(prerequisites.map(line => line.split(' ')[0]), ['-' + base], 'Expected only the candidate prerequisite');
    return hash(content);
  };
  const project = registry ? verifyRegistryProjection : verifyProjection;
  if (registry) await checkRegistryReceipt(profile, git, receipt, delta);
  return { pin, git, branch, head, check, readBundle, project: target => project(profile, target, receipt, delta) };
}

export async function verifyRecoveryExport(policy, bytes, staged) {
  const { pin, git, readBundle, check, project } = await inspectSource(policy, bytes, getExecutionSignal());
  const { sourceRoot, commit, tree, bundle } = pin;
  assert.deepEqual(staged, { ...pin, state: 'staged', bundleSha256: await readBundle(bundle) }, 'Return export changed');
  assert.equal(await fs.realpath(sourceRoot), sourceRoot);
  assert.ok((await fs.lstat(join(sourceRoot, '.git'))).isDirectory());
  assert.ok(!await exists(join(sourceRoot, '.git/objects/info/alternates')));
  const run = (...args) => git('-C', sourceRoot, '--no-optional-locks', ...args);
  assert.equal(await run('rev-parse', '--show-toplevel'), sourceRoot);
  assert.equal((await fs.readFile(join(sourceRoot, '.git/HEAD'), 'utf8')).trim(), commit);
  assert.equal(await run('rev-parse', 'HEAD^{tree}'), tree);
  const entries = (await run('ls-files', '-v', '-z')).split('\0').filter(Boolean);
  assert.ok(entries.length && entries.every(line => line.startsWith('H ')), 'Expected a fully visible return index');
  assert.equal(await run('status', '--porcelain', '--ignored'), '', 'Return checkout changed');
  await project(sourceRoot);
  await check();
}

export async function exportRecovery(policy, bytes, { dryRun, review }, signal = getExecutionSignal()) {
  assert.ok(dryRun === true ? review === undefined : review === hash(bytes), 'Choose --dry-run or the exact reviewed snapshot digest');
  const { profile, directory, builder } = policy;
  const { pin, git, branch, head, check, readBundle, project } = await inspectSource(policy, bytes, signal);
  const { commit, base, tree, ref, sourceRoot, bundle } = pin;
  if (dryRun) return { ...pin, state: 'reviewed' };

  // Import into an empty repository with only the candidate as shallow base.
  // No candidate branch, alternate object directory or issuer job is created.
  return withKernelFileLock(join(directory, 'return-' + commit + '.lock'), async () => {
    await check();
    const scratch = await fs.mkdtemp(join(builder.store, '.return-'));
    let staging;
    try {
      const root = join(scratch, 'checkout');
      const run = (...args) => git('-C', root, ...args);
      const reuse = await exists(bundle);
      let input = bundle;
      if (!reuse) {
        staging = await fs.mkdtemp(join(builder.input, '.return-'));
        input = join(staging, 'delta.bundle');
        await git('bundle', 'create', input, ref, '^' + base);
        await fs.chmod(input, 0o444);
      }
      const bundleSha256 = await readBundle(input);
      await git('init', '--quiet', root);
      const anchor = 'refs/omnitron/issuer-base';
      await run('fetch', '--no-tags', '--no-recurse-submodules', '--depth=1', '--', profile.repository, branch + ':' + anchor);
      assert.equal(await run('rev-parse', anchor), base, 'Candidate moved during import');
      await run('bundle', 'verify', input);
      assert.equal(await run('bundle', 'unbundle', input), head);
      await run('checkout', '-q', '--detach', commit);
      const existing = await exists(sourceRoot);
      const target = existing ? sourceRoot : root;
      assert.equal(await fs.realpath(target), target);
      assert.ok((await fs.lstat(join(target, '.git'))).isDirectory());
      assert.ok(!await exists(join(target, '.git/objects/info/alternates')), 'Expected independent return objects');
      assert.equal(await git('-C', target, 'rev-parse', '--show-toplevel'), target);
      assert.equal((await fs.readFile(join(target, '.git/HEAD'), 'utf8')).trim(), commit);
      assert.equal(await git('-C', target, 'rev-parse', 'HEAD^{tree}'), tree);
      // Use the clean import's index, even on replay. A local index can mark
      // tracked files assume-unchanged or skip-worktree and hide edits.
      assert.equal(await run('--work-tree=' + target, '--no-optional-locks', 'status', '--porcelain', '--ignored'), '', 'Return checkout changed');
      if (existing) assert.equal(await git('-C', target, 'diff-index', '--cached', '--name-only', commit), '', 'Changed return index');
      await project(target);
      await check();
      if (!existing) await fs.rename(root, sourceRoot);
      if (!reuse) await fs.link(input, bundle);
      assert.equal(await readBundle(bundle), bundleSha256, 'Changed return input');
      await check();
      return { ...pin, state: 'staged', bundleSha256 };
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
      if (staging) await fs.rm(staging, { recursive: true, force: true });
    }
  });
}
