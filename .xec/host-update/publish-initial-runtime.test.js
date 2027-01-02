import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runtimeArtifactDigest } from '../../apps/omnitron/src/shared/runtime-artifact.ts';
import { command, publishInitialInputs, publishInitialRuntime } from '../commands/publish-initial-runtime.js';
import { sha256, withTreeVerifier } from './tree-verifier.js';
import pin from './linux-fs.json' with { type: 'json' };

const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
const revision = 'a'.repeat(40);
const readerArtifact = 'f'.repeat(64);
const variant = { platform: 'linux', arch: 'x64', nodeVersion: 'v24.10.0' };
const encode = obj => Buffer.from(JSON.stringify(obj));

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'initial-runtime-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'controller'), source = path.join(root, 'candidate');
  const linuxFs = path.join(root, 'wrong.tgz');
  const dist = path.join(source, 'packages/0/dist');
  await fs.mkdir(home, { mode: 0o700 });
  await fs.mkdir(path.join(dist, 'cli'), { mode: 0o700, recursive: true });
  await fs.writeFile(path.join(dist, 'BUILD.json'), encode({ commit: revision, dirty: false, builtAt: '2026-01-01T00:00:00Z' }));
  await fs.writeFile(path.join(dist, 'cli/omnitron.js'), 'throw Error("Never execute the candidate")');
  await fs.writeFile(path.join(source, 'node'), 'inert', { mode: 0o700 });
  const artifact = await runtimeArtifactDigest(source);
  const manifest = { protocol: 1, sha256: artifact, packages: 1, ...variant };
  await fs.writeFile(path.join(source, 'RUNTIME.json'), encode(manifest));
  await fs.writeFile(linuxFs, Buffer.alloc(pin.bytes));
  return { home, source, manifest, root, values: { source, linuxFs, artifact, readerArtifact } };
}

test('requires all release pins and a local publisher identity', async t => {
  const { home, values } = await fixture(t);
  const cli = new Command();
  command(cli);
  cli.commands[0].exitOverride().configureOutput({ writeErr() {} });
  await assert.rejects(cli.parseAsync(['publish-initial-runtime', revision, '--source', values.source,
    '--artifact', values.artifact, '--linux-fs', values.linuxFs], { from: 'user' }), /reader-artifact/);
  await assert.rejects(publishInitialRuntime(undefined, revision, values), /absolute/);
  await assert.rejects(publishInitialRuntime(home, revision, { ...values, readerArtifact: values.artifact }), /independent/);
  await assert.rejects(publishInitialRuntime(home, 'main', values), /exact release/);
  assert.deepEqual(await fs.readdir(home), []);
});

test('rejects a wrong verifier, build, platform or runtime version before changing the controller', async t => {
  const { home, manifest, source, values } = await fixture(t);
  await assert.rejects(publishInitialRuntime(home, revision, values), /pinned/);
  await assert.rejects(publishInitialRuntime(home, 'b'.repeat(40), values), /sealed Linux/);
  for (const delta of [{ arch: 'arm64' }, { platform: 'darwin' }, { nodeVersion: 'v24.10.1' },
    { sha256: readerArtifact }, { packages: 0 }]) {
    await fs.writeFile(path.join(source, 'RUNTIME.json'), encode({ ...manifest, ...delta }));
    await assert.rejects(publishInitialRuntime(home, revision, values), /sealed Linux/);
  }
  assert.deepEqual(await fs.readdir(home), []);
});

test('rejects linked or shared controller paths, an incomplete runtime and cancellation', async t => {
  const { root, home, source, values } = await fixture(t);
  const alias = path.join(root, 'alias');
  await fs.symlink(home, alias);
  await assert.rejects(publishInitialRuntime(alias, revision, values), /physical/);
  await fs.chmod(home, 0o770);
  await assert.rejects(publishInitialRuntime(home, revision, values), /Untrusted/);
  await fs.chmod(home, 0o700);
  await fs.chmod(path.join(source, 'node'), 0o600);
  await assert.rejects(publishInitialRuntime(home, revision, values), /Incomplete/);
  await assert.rejects(publishInitialInputs(home, revision, values.artifact, readerArtifact, alias, '', AbortSignal.abort()),
    { name: 'AbortError' });
  assert.deepEqual(await fs.readdir(home), []);
});

async function proofFixture(t, binary) {
  const { home, root, values: { artifact } } = await fixture(t);
  const proof = path.join(root, 'verified');
  const kernel = path.join(home, 'kernel-catalog', revision + '-linux-x64-v24.10.0');
  const catalog = path.join(kernel, 'build.json');
  const parent = path.join(home, 'initial-node-catalog');
  const target = path.join(parent, artifact);
  await fs.mkdir(proof, { mode: 0o700 });
  await fs.mkdir(kernel, { recursive: true, mode: 0o700 });
  const archive = Buffer.from('inert local archive');
  const entry = { commit: revision, ...variant, artifact, archive: sha256(archive), bytes: archive.length };
  const row = Buffer.from(JSON.stringify(entry) + '\n');
  const verifier = { name: '@xec-sh/linux-fs', version: pin.version, source: pin.source, integrity: pin.integrity,
    runId: pin.runId, attempt: pin.attempt, platform: 'linux', arch: 'x64', sha256: pin.sha256['verify-tree-x64'] };
  const original = { schema: 1, kind: 'receiver-inventory', activationAuthorized: false,
    readerArtifact, catalogReview: sha256(row), entry, verifier, manifestSha256: 'c'.repeat(64),
    tree: { schema: 1, sha256: 'd'.repeat(64), entries: 12, bytes: 54 } };
  await fs.writeFile(catalog, row, { mode: 0o600 });
  await fs.writeFile(path.join(kernel, 'runtime.tgz'), archive, { mode: 0o600 });
  await fs.writeFile(path.join(proof, 'receiver.json'), encode(original), { mode: 0o600 });
  await fs.writeFile(path.join(proof, 'verify-tree'), binary, { mode: 0o600 });
  const publish = () => publishInitialInputs(home, revision, artifact, readerArtifact, proof, sha256(encode(original)));
  return { publish, catalog, parent, target, descriptor: original };
}

test('a substituted verifier cannot create even a partial slot', async t => {
  const { publish, parent } = await proofFixture(t, Buffer.from('wrong helper'));
  await assert.rejects(publish(), /verified inputs/);
  await assert.rejects(fs.lstat(parent), { code: 'ENOENT' });
});

// Use only genuine release bytes, including in offline publisher rehearsals.
const { XEC_LINUX_FS_ARCHIVE, XEC_LINUX_FS_VERIFIER } = process.env;
if (XEC_LINUX_FS_ARCHIVE || XEC_LINUX_FS_VERIFIER) {
  const helper = () => XEC_LINUX_FS_ARCHIVE
    ? withTreeVerifier(XEC_LINUX_FS_ARCHIVE, 'x64', ({ binary }) => binary)
    : fs.readFile(XEC_LINUX_FS_VERIFIER);

  test('concurrent publication installs a single private, immutable pair with the exact kernel receipt', async t => {
    const binary = await helper();
    const { publish, descriptor, target, parent } = await proofFixture(t, binary);
    const results = await Promise.all([publish(), publish()]);
    assert.deepEqual(results.map(r => r.published).sort(), [false, true]);
    assert.equal((await publish()).published, false);
    assert.deepEqual(await fs.readdir(parent), [descriptor.entry.artifact]);
    assert.deepEqual((await fs.readdir(target)).sort(), ['inventory.json', 'verify-tree']);
    for (const dir of [parent, target]) assert.equal((await fs.lstat(dir)).mode & 0o7777, 0o700);
    for (const [name, expected] of [['inventory.json', encode(descriptor)], ['verify-tree', binary]]) {
      const file = path.join(target, name);
      assert.equal((await fs.lstat(file)).mode & 0o7777, 0o600);
      assert.deepEqual(await fs.readFile(file), expected);
    }
    assert.equal(results[0].inventorySha256, sha256(encode(descriptor)));
    assert.equal(results[0].activationAuthorized, false);
  });

  test('preserves another slot, rejects linked storage and rechecks the original build receipt', async t => {
    const { publish, target, parent, catalog } = await proofFixture(t, await helper());
    await fs.mkdir(parent, { mode: 0o700 });
    await fs.symlink(path.dirname(catalog), target);
    await assert.rejects(publish(), /physical/);
    await fs.unlink(target);
    await fs.mkdir(target, { mode: 0o700 });
    await assert.rejects(publish(), /contents/);
    assert.deepEqual(await fs.readdir(target), []);
    await fs.appendFile(catalog, ' ');
    await assert.rejects(publish(), /Unexpected controller/);
    assert.deepEqual(await fs.readdir(parent), [path.basename(target)]);
  });
}
