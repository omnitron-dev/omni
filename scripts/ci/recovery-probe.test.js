import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { releaseCommand } from '@xec-sh/ops/release';
import { snapshotRecoveryProbe } from '../../.xec/release/recovery-probe.js';

const policyPath = '.omnitron/recovery-qualification.json';
const sourcePath = '.xec/rehearse-post-write.ts';
const document = { protocol: 3, image: 'sha256:' + 'b'.repeat(64), recordSets: ['entries', 'requests'], replayRecordSet: 'requests' };
const program = 'const message: string = "probe must never execute while pinning"; throw new Error(message);\n';
const json = value => JSON.stringify(value, null, 2) + '\n';
const sha = data => createHash('sha256').update(data).digest('hex');

async function fixture(t, existing = false) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'probe-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = join(root, 'project'), scratch = join(root, 'scratch');
  const policy = join(scratch, 'policy.json'), source = join(scratch, 'probe.ts');
  const git = (...args) => releaseCommand(project, 'git', ['--no-optional-locks', ...args]);
  await fs.mkdir(project);
  await fs.mkdir(scratch, { mode: 0o700 });
  await fs.writeFile(policy, json(document), { mode: 0o600 });
  await fs.writeFile(source, program, { mode: 0o600 });
  await git('init', '--quiet', '--initial-branch=main');
  await fs.writeFile(join(project, 'app.ts'), 'export const version = 1;\n');
  if (existing) {
    await fs.mkdir(join(project, '.omnitron'));
    await fs.mkdir(join(project, '.xec'));
    await fs.writeFile(join(project, policyPath), json({ protocol: 2, image: document.image, recordSets: ['entries'] }));
    await fs.writeFile(join(project, sourcePath), 'export const previous = true;\n');
  }
  const author = ['-c', 'user.name=Unit', '-c', 'user.email=unit@example.invalid', '-c', 'commit.gpgsign=false'];
  await git('add', '--force', '.');
  await git(...author, 'commit', '--quiet', '-m', 'Candidate');
  const candidate = await git('rev-parse', 'HEAD');
  const sdk = 'refs/omnitron/recovery/' + candidate;
  const sdkCommit = await git(...author, 'commit-tree', 'HEAD^{tree}', '-p', candidate, '-m', 'Separate SDK snapshot');
  await git('update-ref', sdk, sdkCommit);
  const options = { project, candidate, policy, source, scratch };
  const preview = changes => snapshotRecoveryProbe({ ...options, dryRun: true, ...changes });
  const pin = review => snapshotRecoveryProbe({ ...options, review });
  const refs = () => git('for-each-ref', '--format=%(refname)', 'refs/omnitron/qualifications/');
  return { ...options, git, sdk, sdkCommit, preview, pin, refs };
}

for (const existing of [false, true]) {
  test('pin an isolated probe once over ' + (existing ? 'previous' : 'absent') + ' QA files', async t => {
    const { git, sdk, sdkCommit, candidate, preview, pin, refs, policy, source } = await fixture(t, existing);
    const index = await git('ls-files', '--stage');
    const plan = await preview();
    assert.equal(plan.state, 'reviewed');
    assert.equal(plan.candidate, candidate);
    assert.equal(plan.protocol, 3);
    assert.equal(plan.replayRecordSet, document.replayRecordSet);
    assert.equal(plan.policySha256, sha(json(document)));
    assert.equal(plan.sourceSha256, sha(program));
    assert.match(plan.review, /^[a-f0-9]{64}$/);
    assert.equal(plan.ref, 'refs/omnitron/qualifications/post-write-' + plan.review);
    assert.equal(await refs(), '');
    const pinned = await pin(plan.review);
    assert.equal(pinned.state, 'pinned');
    assert.deepEqual(await pin(plan.review), pinned);
    assert.equal(await refs(), plan.ref);
    assert.equal(await git('rev-parse', plan.ref), pinned.commit);
    assert.equal(await git('show', '-s', '--format=%T %P', pinned.commit), pinned.tree + ' ' + candidate);
    assert.deepEqual((await git('diff-tree', '--name-only', '-r', candidate, pinned.commit)).split('\n'), [policyPath, sourcePath]);
    for (const [file, input] of [[policyPath, policy], [sourcePath, source]])
      assert.equal(await git('rev-parse', pinned.commit + ':' + file), await git('hash-object', '--no-filters', input));
    assert.equal(await git('symbolic-ref', 'HEAD'), 'refs/heads/main');
    assert.equal(await git('rev-parse', 'HEAD'), candidate);
    assert.equal(await git('rev-parse', sdk), sdkCommit);
    assert.equal(await git('ls-files', '--stage'), index);
    assert.equal(await git('status', '--porcelain', '--ignored'), '');
  });
}

test('the reviewed digest binds both inputs and an existing conflicting ref is preserved', async t => {
  const { git, candidate, preview, pin, source, policy, refs } = await fixture(t);
  const { review, ref } = await preview();
  await fs.writeFile(source, program + '// revised\n');
  await assert.rejects(pin(review));
  await fs.writeFile(source, program);
  await fs.writeFile(policy, json({ ...document, replayRecordSet: 'entries' }));
  await assert.rejects(pin(review));
  assert.equal(await refs(), '');
  await fs.writeFile(policy, json(document));
  await git('update-ref', ref, candidate);
  await assert.rejects(pin(review));
  assert.equal(await git('rev-parse', ref), candidate);
});

test('require protocol 3, a protected replay group, regular inputs and a clean exact candidate', async t => {
  const { project, candidate, preview, pin, source, policy, refs } = await fixture(t);
  const { review } = await preview();
  await assert.rejects(preview({ candidate: candidate.slice(0, 12) }));
  await assert.rejects(preview({ candidate: '1'.repeat(40) }));
  for (const delta of [{ protocol: 2 }, { replayRecordSet: 'missing' }, { recordSets: ['requests', 'requests'] }]) {
    await fs.writeFile(policy, json({ ...document, ...delta }));
    await assert.rejects(preview());
  }
  await fs.writeFile(policy, json(document));
  for (const file of [policy, source]) {
    await fs.rename(file, file + '.real');
    await fs.symlink(file + '.real', file);
    await assert.rejects(preview());
    await fs.unlink(file);
    await fs.rename(file + '.real', file);
  }
  await fs.appendFile(join(project, 'app.ts'), '// local edit\n');
  await assert.rejects(preview());
  await assert.rejects(pin(review));
  assert.equal(await refs(), '');
});
