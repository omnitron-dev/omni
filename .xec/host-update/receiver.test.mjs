import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runtimeArtifactDigest } from '../../apps/omnitron/src/shared/runtime-artifact.ts';
import { checkCatalogEntry, describeReceiver, buildReceiverInventory, projectCatalogModes } from './receiver.js';
import { checkedTree, readInput, sha256, verifyTreeReply, withTreeVerifier } from './tree-verifier.js';
import pin from './linux-fs.json' with { type: 'json' };

const entry = { commit: 'a'.repeat(40), platform: 'linux', arch: 'x64', nodeVersion: 'v24.10.0',
  artifact: 'b'.repeat(64), archive: 'c'.repeat(64), bytes: 100 };
const tree = { schema: 1, sha256: 'd'.repeat(64), entries: 9, bytes: 32 };
const encode = value => Buffer.from(JSON.stringify(value) + '\n');
const receipt = encode(entry);

async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'receiver-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

async function fixture(t) {
  const root = await temporary(t);
  await fs.mkdir(path.join(root, 'packages/0/dist'), { recursive: true });
  await fs.writeFile(path.join(root, 'packages/0/dist/BUILD.json'), encode({ commit: entry.commit, dirty: false }));
  const artifact = await runtimeArtifactDigest(root);
  const manifest = encode({ protocol: 1, sha256: artifact, platform: entry.platform, arch: entry.arch,
    nodeVersion: entry.nodeVersion, packages: 1 });
  await fs.writeFile(path.join(root, 'RUNTIME.json'), manifest);
  return { root, manifest, row: { ...entry, artifact } };
}

test('controller umask cannot change target inventory or widen execute bits', async t => {
  const dir = await temporary(t), node = path.join(dir, 'node'), file = path.join(dir, 'manifest');
  await fs.writeFile(node, 'n', { mode: 0o700 });
  await fs.writeFile(file, 'm', { mode: 0o600 });
  await fs.symlink('node', path.join(dir, 'link'));
  const modes = () => Promise.all([dir, node, file].map(async p => (await fs.lstat(p)).mode & 0o777));
  await projectCatalogModes(dir);
  assert.deepEqual(await modes(), [0o755, 0o744, 0o644]);
  await projectCatalogModes(dir);
  assert.deepEqual(await modes(), [0o755, 0o744, 0o644]);
  await fs.link(node, path.join(dir, 'another'));
  await assert.rejects(projectCatalogModes(dir), /Unsafe/);
});

test('only one reviewed catalog row and an exact receiver are acceptable', () => {
  assert.deepEqual(checkCatalogEntry(receipt, sha256(receipt), entry.artifact), entry);
  assert.throws(() => checkCatalogEntry(receipt, sha256(receipt), entry.archive));
  assert.throws(() => checkCatalogEntry(receipt, entry.archive, entry.artifact));
  for (const change of [{ arch: 'ia32' }, { commit: 'main' }, { platform: 'darwin' }, { bytes: 0 },
    { nodeVersion: '24' }, { archive: 'tag' }, { extra: true }]) {
    const bytes = encode({ ...entry, ...change });
    assert.throws(() => checkCatalogEntry(bytes, sha256(bytes), entry.artifact));
  }
});

test('candidate cannot be its own reader or supply a catalog in another slot', async t => {
  const home = await temporary(t), catalogEntry = path.join(home, 'build.json');
  await fs.writeFile(catalogEntry, receipt);
  const values = { catalogEntry, catalogReview: sha256(receipt), readerArtifact: entry.artifact,
    receiverArtifact: entry.artifact, output: path.join(home, 'output') };
  await assert.rejects(buildReceiverInventory(home, values), /separate trusted/);
  await assert.rejects(buildReceiverInventory(home, { ...values, readerArtifact: entry.archive }), /outside/);
  assert.deepEqual(await fs.readdir(home), ['build.json']);
});

test('both native protocol and the original manifest remain bound around the Xec walk', async t => {
  const { root, manifest, row } = await fixture(t);
  assert.deepEqual(await describeReceiver(root, row, async () => tree), { manifestSha256: sha256(manifest), tree });
  for (const patch of [{ commit: 'f'.repeat(40) }, { arch: 'arm64' }, { platform: 'darwin' },
    { artifact: entry.artifact }, { nodeVersion: 'v22.0.0' }])
    await assert.rejects(describeReceiver(root, { ...row, ...patch }, async () => tree), /differs/);
  await assert.rejects(describeReceiver(root, row, async () => {
    await fs.appendFile(path.join(root, 'RUNTIME.json'), ' ');
    return tree;
  }), /manifest changed/);
  await assert.rejects(describeReceiver(root, row, async () => {
    await fs.writeFile(path.join(root, 'unexpected'), 'x');
    return tree;
  }), /differs/);
});

test('reject altered packages, symlinks, hard links and unsupported targets before extraction', async t => {
  const directory = await temporary(t), file = path.join(directory, 'input.tgz');
  await fs.writeFile(file, Buffer.alloc(pin.bytes));
  await assert.rejects(withTreeVerifier(file, 'arm64', assert.fail), /qualified archive/);
  await assert.rejects(withTreeVerifier(file, 'riscv64', assert.fail), /architecture/);
  await fs.symlink(file, file + '-link');
  await assert.rejects(readInput(file + '-link', pin.bytes), /physical/);
  await fs.link(file, file + '-hardlink');
  await assert.rejects(readInput(file, pin.bytes), /Invalid/);
  await assert.rejects(withTreeVerifier(file, 'x64', assert.fail, AbortSignal.abort()), { name: 'AbortError' });
});

test('require exactly one complete matching tree report and a clean process exit', () => {
  const success = { ok: true, exitCode: 0, stdout: encode(tree).toString(), stderr: '' };
  assert.deepEqual(verifyTreeReply(tree, success), tree);
  for (const change of [{ exitCode: 1 }, { exitCode: null }, { ok: false }, { signal: 'SIGKILL' },
    { aborted: true }, { stderr: 'warning' },
    { stdout: '' }, { stdout: success.stdout.trim() }, { stdout: success.stdout.repeat(2) }])
    assert.throws(() => verifyTreeReply(tree, { ...success, ...change }));
  assert.throws(() => verifyTreeReply(tree, undefined));
  for (const change of [{ schema: 2 }, { sha256: entry.archive }, { entries: 10 }, { bytes: 33 }, { extra: true }])
    assert.throws(() => verifyTreeReply(tree, { ...success, stdout: encode({ ...tree, ...change }).toString() }));
  for (const change of [{ schema: 2 }, { sha256: 'xyz' }, { entries: 0 }, { bytes: -1 }, { bytes: 1.1 }, { extra: true }])
    assert.throws(() => checkedTree({ ...tree, ...change }));
});

// CI or the release operator supplies the actual private archive, never a local rebuild.
if (process.env.XEC_LINUX_FS_ARCHIVE) for (const arch of ['x64', 'arm64']) {
  test('released Xec package selects the exact ' + arch + ' helper and inventories a runtime', async t => {
    const { root, row } = await fixture(t);
    let workdir;
    await withTreeVerifier(process.env.XEC_LINUX_FS_ARCHIVE, arch, async ({ work, verifier, binary, describe }) => {
      workdir = work;
      assert.equal(verifier.arch, arch);
      assert.equal(sha256(binary), pin.sha256['verify-tree-' + arch]);
      const { tree } = await describeReceiver(root, row, describe);
      assert.equal(tree.entries, 6);
      await fs.mkdir(path.join(root, 'empty'));
      assert.notEqual((await describe(root)).sha256, tree.sha256);
      await fs.link(path.join(root, 'RUNTIME.json'), path.join(root, 'extra'));
      await assert.rejects(describe(root), /Hard links/);
    });
    await assert.rejects(fs.lstat(workdir), { code: 'ENOENT' });
  });
}
