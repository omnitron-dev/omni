import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getExecutionSignal } from '@xec-sh/core';
import { releaseCommand } from '@xec-sh/ops/release';

const sha = data => createHash('sha256').update(data).digest('hex');
const blob = data => createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex');

// Bind the preview to every projected byte, including archive removals. Nothing
// supplied on the command line can specify a replacement file or destination ref.
export function recoverySnapshotDigest({ base, manifest, revision, lock }, changes) {
  const files = changes.map(([file, next, prior]) => [file, prior ? sha(prior) : null, next ? sha(next) : null]);
  return sha(JSON.stringify({ schema: 1, base, manifest, revision, lock, files }));
}

export function assertRecoveryCheckout() {
  assert.ok(!['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_REPLACE_REF_BASE', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE']
    .some(key => process.env[key] !== undefined), 'Use an explicit checkout for the return source');
}

// The normal issuer must still build this source and the controller must
// verify the two full trees before accepting the return.
export async function snapshotRecoverySource(root, directory, result, changes, clean) {
  const { base, recovery } = result;
  assertRecoveryCheckout();
  assert.match(base, /^[0-9a-f]{40}$/);
  assert.ok(recovery.changedArchives && recovery.snapshotDigest === recoverySnapshotDigest(result, changes),
    'Return source requires a distinct reviewed SDK');
  const ref = 'refs/omnitron/recovery/' + base;
  const message = 'Prepare SDK return source ' + recovery.snapshotDigest;
  return commitSnapshot(root, directory, base, changes.map(([file, next, prior]) => [file, next, prior && blob(prior)]),
    { ref, message, name: 'Omnitron SDK snapshot' }, clean);
}

// Keep the paths, ref namespace and parent fixed by the operation. A probe has
// no authority to add SDK inputs, replace a branch or choose its own Git ref.
export async function snapshotProbeSource(root, directory, base, policy, source, review, clean) {
  assertRecoveryCheckout();
  assert.match(base, /^[0-9a-f]{40}$/);
  const policySha256 = sha(policy), sourceSha256 = sha(source);
  const digest = sha(JSON.stringify({ operation: 'recovery-probe', protocol: 3, candidate: base, policySha256, sourceSha256 }));
  const ref = 'refs/omnitron/qualifications/post-write-' + digest;
  const plan = { candidate: base, review: digest, ref, policySha256, sourceSha256 };
  if (review !== undefined) assert.equal(review, digest, 'Probe inputs differ from the review');
  const files = new Map([['.omnitron/recovery-qualification.json', policy], ['.xec/rehearse-post-write.ts', source]]);
  const prior = new Map();
  const listing = await releaseCommand(root, 'git', ['--no-replace-objects', '--literal-pathspecs',
    'ls-tree', '-z', '--full-tree', base, '--', ...files.keys()], { signal: getExecutionSignal(), timeoutMs: 30000 });
  for (const line of listing.split('\0').filter(Boolean)) {
    const row = /^100644 blob ([0-9a-f]{40})\t(.+)$/.exec(line);
    assert.ok(row && files.has(row[2]), 'Expected regular candidate probe inputs');
    prior.set(row[2], row[1]);
  }
  const changes = [...files].filter(([file, next]) => prior.get(file) !== blob(next))
    .map(([file, next]) => [file, next, prior.get(file)]);
  assert.ok(changes.length, 'The candidate already contains this probe');
  await clean();
  if (review === undefined) return { ...plan, state: 'reviewed' };
  const snapshot = await commitSnapshot(root, directory, base, changes,
    { ref, message: 'Pin post-write qualification ' + digest, name: 'Omnitron QA snapshot' }, clean);
  return { ...plan, ...snapshot, state: 'pinned' };
}

// Same-SDK handler returns are disjoint from SDK swaps and QA probes.
export async function snapshotHandlerSource(root, directory, plan, changes, clean) {
  const { base, recovery: { snapshotDigest } } = plan;
  assertRecoveryCheckout();
  assert.match(base, /^[a-f0-9]{40}$/);
  assert.equal(recoverySnapshotDigest(plan, changes), snapshotDigest);
  const ref = 'refs/omnitron/recovery/handlers-' + snapshotDigest;
  const message = 'Prepare handler return source ' + snapshotDigest;
  return commitSnapshot(root, directory, base, changes.map(([file, next, prior]) => [file, next, blob(prior)]),
    { ref, message, name: 'Omnitron handler snapshot' }, clean);
}

// Only the reviewed operations above can supply a tree projection.
async function commitSnapshot(root, directory, base, changes, { ref, message, name }, clean) {
  const temp = await fs.mkdtemp(path.join(directory, 'return-source-'));
  try {
    const index = path.join(temp, 'index');
    const email = 'snapshot@omnitron.invalid';
    const run = (...args) => releaseCommand(root, 'git', ['--no-replace-objects', '--literal-pathspecs',
      '-c', 'core.splitIndex=false', '-c', 'core.fsmonitor=false', ...args], {
      signal: getExecutionSignal(), timeoutMs: 30000,
      env: { GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: name, GIT_COMMITTER_NAME: name,
        GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email },
    });
    assert.equal(await run('rev-parse', '--path-format=absolute', '--git-path', 'index'), index);
    await run('read-tree', base);
    const expected = new Map();
    for (const [file, next, prior] of changes) {
      assert.ok(!expected.has(file) && !/[\r\n\t]/.test(file), 'Ambiguous return path');
      const before = prior ? '100644 ' + prior + ' 0\t' + file + '\0' : '';
      assert.equal(await run('ls-files', '-s', '-z', '--', file), before, 'Unexpected source path: ' + file);
      if (!next) {
        await run('update-index', '--force-remove', '--', file);
        expected.set(file, null);
        continue;
      }
      const location = path.join(temp, String(expected.size));
      await fs.writeFile(location, next, { flag: 'wx', mode: 0o600 });
      const oid = await run('hash-object', '-w', '--no-filters', '--', location);
      assert.equal(oid, blob(next), 'Changed return content: ' + file);
      await run('update-index', '--add', '--cacheinfo', '100644', oid, file);
      expected.set(file, oid);
    }
    const tree = await run('write-tree');
    const delta = await run('diff-tree', '-r', '--no-renames', '--name-only', '-z', base, tree);
    assert.deepEqual(delta.split('\0').filter(Boolean).sort(), [...expected.keys()].sort());
    const listing = await run('ls-tree', '-rz', '--full-tree', tree, '--', ...expected.keys());
    const rows = [...expected].filter(([, oid]) => oid).map(([file, oid]) => '100644 blob ' + oid + '\t' + file);
    assert.deepEqual(listing.split('\0').filter(Boolean).sort(), rows.sort());
    const readRef = () => run('for-each-ref', '--format=%(objectname) %(refname) %(symref)', ref);
    const existing = await readRef();
    if (existing) assert.equal(existing, existing.slice(0, 40) + ' ' + ref, 'Expected a direct return ref');
    else {
      const target = await run('symbolic-ref', '--quiet', ref).catch(error => {
        if (error.status !== 1) throw error;
      });
      assert.equal(target, undefined, 'Refusing a symbolic return ref');
    }
    const commit = existing ? existing.split(' ')[0] : await run('commit-tree', tree, '-p', base, '-m', message);
    assert.match(commit, /^[a-f0-9]{40}$/);
    assert.equal(await run('show', '-s', '--format=%T %P %B', commit), [tree, base, message].join(' '),
      ref.startsWith('refs/omnitron/recovery/') ? 'A different return source is already pinned' : 'A different QA probe is already pinned');
    await clean();
    if (!existing) await run('update-ref', '--no-deref', ref, commit, '0'.repeat(40));
    assert.equal(await readRef(), commit + ' ' + ref, 'Unexpected return reference');
    return { ref, commit, tree };
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
}
