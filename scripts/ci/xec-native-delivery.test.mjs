import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { retainNativeHandoff, retainNativeRuntime } from '../../.xec/native-delivery.mjs';
import { runtimeArtifactDigest } from '../../apps/omnitron/src/shared/runtime-artifact.ts';
import './xec-host-update.test.js';
import '../../.xec/native-transfer.test.js';

async function seal(root, nodeVersion, platform = process.platform, arch = process.arch) {
  const sha256 = await runtimeArtifactDigest(root);
  await fs.writeFile(path.join(root, 'RUNTIME.json'), JSON.stringify({ protocol: 1, sha256, nodeVersion, platform, arch, packages: 1 }));
  return sha256;
}

async function handoffFixture(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'xec-handoff-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const commit = 'a'.repeat(40), previous = 'b'.repeat(40), readerCommit = 'c'.repeat(40);
  const node = '22.23.4', bytes = Buffer.from('synthetic archive'), fixture = path.join(home, 'fixture');
  const local = path.join(home, 'reader'), dist = path.join(local, 'packages/0/dist');
  await fs.mkdir(path.join(fixture, 'packages/0/dist'), { recursive: true });
  await fs.writeFile(path.join(fixture, 'packages/0/dist/BUILD.json'), JSON.stringify({ commit, dirty: false }));
  const runtime = await seal(fixture, 'v' + node, 'linux', 'x64');
  const proof = { schema: 1, commit, previous, node: 'v' + node, runId: 7, attempt: 2, runtime,
    platform: 'linux', arch: 'x64', archive: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  await fs.mkdir(path.join(dist, 'release'), { recursive: true });
  await fs.writeFile(path.join(local, 'package.json'), '{"type":"module"}');
  await fs.writeFile(path.join(dist, 'BUILD.json'), JSON.stringify({ commit: readerCommit, dirty: false }));
  await fs.writeFile(path.join(dist, 'release/frozen-installation.js'),
    "import fs from 'node:fs/promises'; export async function extractFrozenArchive(archive, root) {" +
    "if ((await fs.readFile(archive, 'utf8')) !== 'synthetic archive') throw Error('unexpected input');" +
    "await fs.cp(" + JSON.stringify(fixture) + ",root,{recursive:true}); }");
  const artifact = await seal(local, process.version);
  const steps = [];
  const options = { repository: 'sample/project', context: { commit, previous, node }, readerCommit,
    evidence: { commit, workflowCommit: commit, id: 7, attempt: 2 }, directory: path.join(home, 'release'),
    download: async destination => {
      steps.push('download');
      await fs.writeFile(path.join(destination, 'NATIVE.json'), JSON.stringify(proof));
      await fs.writeFile(path.join(destination, 'runtime.tgz'), bytes);
    },
    withReader: read => { steps.push('reader'); return read({ directory: local, artifact }); } };
  return { home, bytes, proof, steps, options };
}

test('native handoff verifies the archive outside the reader and resumes after lock contention and extraction failure', async t => {
  const { options, steps, bytes, proof } = await handoffFixture(t);
  const cache = options.directory + '.archive';
  await assert.rejects(retainNativeHandoff({ ...options, withReader: async () => {
    steps.push('busy');
    assert.deepEqual(await fs.readFile(path.join(cache, 'runtime.tgz')), bytes);
    throw Error('Kernel lock was not acquired (exit 75)');
  } }), /exit 75/);
  assert.deepEqual(steps, ['download', 'busy']);
  await assert.rejects(retainNativeHandoff({ ...options, context: { ...options.context, previousQualification: 'another baseline' } }), /cached native/i);
  await assert.rejects(retainNativeHandoff({ ...options, evidence: { ...options.evidence, workflowCommit: options.readerCommit } }), /cached native/i);
  await assert.rejects(retainNativeHandoff({ ...options, evidence: { ...options.evidence, attempt: 3 } }), /qualified transition/);
  const archive = path.join(cache, 'runtime.tgz');
  await fs.writeFile(archive, Buffer.alloc(bytes.length));
  await assert.rejects(retainNativeHandoff(options), /checksum/);
  await fs.writeFile(archive, bytes);
  const receipt = path.join(cache, 'NATIVE.json');
  await fs.writeFile(receipt, JSON.stringify({ ...proof, runtime: 'd'.repeat(64) }));
  await assert.rejects(retainNativeHandoff(options), /qualified transition/);
  await fs.writeFile(receipt, JSON.stringify(proof));
  assert.deepEqual(steps, ['download', 'busy']);
  const fixture = path.join(path.dirname(cache), 'fixture');
  await fs.rename(fixture, fixture + '.offline');
  await assert.rejects(retainNativeHandoff(options));
  await fs.rename(fixture + '.offline', fixture);
  assert.equal(await retainNativeHandoff(options), path.join(options.directory, 'runtime'));
  await assert.rejects(fs.access(cache), { code: 'ENOENT' });
  await retainNativeHandoff(options);
  assert.deepEqual(steps, ['download', 'busy', 'reader', 'reader']);
});

test('native handoff discards an incomplete or unproven transfer before acquiring the reader', async t => {
  const { options, steps, home } = await handoffFixture(t);
  for (const name of ['runtime.tgz', 'unexpected']) {
    await assert.rejects(retainNativeHandoff({ ...options, download: async destination => {
      await options.download(destination);
      await fs.writeFile(path.join(destination, name), 'wrong');
    } }), /checksum|inventory/);
    assert.deepEqual((await fs.readdir(home)).sort(), ['fixture', 'reader']);
  }
  assert.deepEqual(steps, ['download', 'download']);
});

test('native handoff accepts only an exact reviewed baseline catalog slot without a network fallback', async t => {
  const { home, proof, bytes, options, steps } = await handoffFixture(t);
  const { commit, platform, arch, node: nodeVersion, runtime: artifact, archive, bytes: size } = proof;
  const entry = { commit, platform, arch, nodeVersion, artifact, archive, bytes: size };
  const slot = path.join(home, 'kernel-catalog', [commit, platform, arch, nodeVersion].join('-'));
  await fs.mkdir(slot, { recursive: true, mode: 0o700 });
  const file = path.join(slot, 'runtime.tgz'), build = path.join(slot, 'build.json'), receipt = path.join(home, 'NATIVE.json');
  await fs.writeFile(receipt, JSON.stringify(proof));
  await fs.writeFile(file, bytes, { mode: 0o600 });
  const retain = updates => retainNativeHandoff({ ...options, catalog: { home, receipt }, ...updates });
  for (const key of [...Object.keys(entry), 'extra']) {
    await fs.writeFile(build, JSON.stringify({ ...entry, [key]: 'other' }) + '\n', { mode: 0o600 });
    await assert.rejects(retain(), /catalog differs/);
  }
  await fs.writeFile(build, JSON.stringify(entry) + '\n');
  await assert.rejects(retain({ evidence: { ...options.evidence, id: 9 } }), /qualified transition/);
  await fs.writeFile(file, Buffer.alloc(size));
  await assert.rejects(retain(), /checksum/);
  await fs.writeFile(file, bytes);
  await fs.link(file, path.join(home, 'hardlink'));
  await assert.rejects(retain(), /private physical/);
  await fs.unlink(path.join(home, 'hardlink'));
  assert.deepEqual(steps, []);
  await assert.rejects(retain({ withReader: async read => {
    await fs.writeFile(build, JSON.stringify({ ...entry, bytes: size + 1 }) + '\n');
    return options.withReader(read);
  } }), /catalog differs/);
  await fs.writeFile(build, JSON.stringify(entry) + '\n');
  await assert.rejects(retain({ withReader: async read => {
    await fs.writeFile(file, Buffer.alloc(size));
    return options.withReader(read);
  } }), /checksum/);
  await fs.writeFile(file, bytes);
  assert.equal(await retain(), path.join(options.directory, 'runtime'));
  assert.deepEqual(await fs.readFile(path.join(options.directory, 'runtime.tgz')), bytes);
  assert.deepEqual(await fs.readFile(file), bytes);
  assert.deepEqual(steps, ['reader', 'reader', 'reader']);
});

test('native delivery binds the run and verifies bytes before calling the trusted extractor', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xec-native-delivery-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const local = path.join(root, 'trusted'), directory = path.join(root, 'retained'), extracted = path.join(root, 'extracted');
  const commit = 'a'.repeat(40), previous = 'b'.repeat(40);
  const bytes = Buffer.from('native archive fixture');
  await fs.mkdir(path.join(extracted, 'packages/0/dist'), { recursive: true });
  await fs.writeFile(path.join(extracted, 'packages/0/dist/BUILD.json'), JSON.stringify({ commit, dirty: false }));
  await fs.writeFile(path.join(extracted, 'node'), 'retained native fixture bytes');
  await fs.chmod(path.join(extracted, 'node'), 0o751);
  const runtime = await seal(extracted, 'v22.23.4', 'linux', 'x64');
  const proof = { schema: 1, commit, previous, runId: 7, attempt: 2, node: 'v22.23.4',
    runtime, platform: 'linux', arch: 'x64', archive: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
  const module = path.join(local, 'packages/0/dist');
  await fs.mkdir(path.join(module, 'shared'), { recursive: true });
  await fs.mkdir(path.join(module, 'release'));
  await fs.writeFile(path.join(local, 'package.json'), '{"type":"module"}');
  // Trusted source checks real bytes. The artifact's own verifier module must
  // never execute, even when inspecting an already retained native runtime.
  await fs.writeFile(path.join(module, 'shared/runtime-artifact.js'),
    "throw Error('Artifact verifier must never execute');");
  const readerCommit = 'c'.repeat(40);
  await fs.writeFile(path.join(module, 'BUILD.json'), JSON.stringify({ commit: readerCommit, dirty: false }));
  await fs.writeFile(path.join(module, 'release/frozen-installation.js'),
    "import fs from 'node:fs/promises'; export async function extractFrozenArchive(_archive, root) {" +
    "await fs.cp(" + JSON.stringify(extracted) + ",root,{recursive:true});" +
    "await fs.unlink(root+'/node'); await fs.writeFile(root+'/node','retained native fixture bytes',{mode:0o751}); }");
  await seal(local, process.version);
  let downloads = 0, corrupt = true;
  const options = { directory, localRuntime: local, readerCommit, evidence: { id: 7, attempt: 2 }, context: { commit, previous, node: '22.23.4' },
    download: async destination => {
      downloads++;
      await fs.writeFile(path.join(destination, 'NATIVE.json'), JSON.stringify(proof));
      await fs.writeFile(path.join(destination, 'runtime.tgz'), corrupt ? 'wrong bytes' : bytes);
    } };
  await assert.rejects(retainNativeRuntime({ ...options, readerCommit: commit }), /Archive reader differs/);
  assert.equal(downloads, 0);
  await assert.rejects(retainNativeRuntime(options), /checksum differs/);
  await assert.rejects(fs.access(directory), { code: 'ENOENT' });
  corrupt = false;
  const cancel = new AbortController();
  const aborted = { ...options, context: { ...options.context, signal: cancel.signal },
    download: async destination => {
      await options.download(destination);
      cancel.abort(Error('Cancelled before extraction'));
    } };
  await assert.rejects(retainNativeRuntime(aborted), /Cancelled before extraction/);
  await assert.rejects(retainNativeRuntime(aborted), /Cancelled before extraction/);
  assert.equal(downloads, 2, 'an already cancelled operation must not download again');
  assert.equal((await fs.readdir(root)).some(file => file.startsWith('.native-')), false);
  await assert.rejects(fs.access(directory), { code: 'ENOENT' });
  const originalMask = process.umask(0o077);
  try {
    assert.equal(await retainNativeRuntime(options), path.join(directory, 'runtime'));
    assert.equal(process.umask(), 0o077);
    assert.equal((await fs.stat(path.join(directory, 'runtime/node'))).mode & 0o777, 0o711);
  } finally { process.umask(originalMask); }
  assert.equal(downloads, 3);
  await retainNativeRuntime({ ...options, observeOnly: true });
  assert.equal(downloads, 3);
  await assert.rejects(retainNativeRuntime({ ...options, evidence: { id: 8, attempt: 2 } }), /qualified transition/);
  await fs.writeFile(path.join(directory, 'runtime.tgz'), 'changed');
  await assert.rejects(retainNativeRuntime(options), /checksum differs/);
  assert.equal(downloads, 3, 'corruption must not be hidden by replacement');
});

test('native delivery refuses a changed local extractor before import or download', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xec-native-untrusted-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const local = path.join(root, 'local'), release = path.join(local, 'packages/0/dist/release');
  await fs.mkdir(release, { recursive: true });
  await fs.writeFile(path.join(local, 'package.json'), '{"type":"module"}');
  const extractor = path.join(release, 'frozen-installation.js');
  await fs.writeFile(extractor, 'export async function extractFrozenArchive() {}');
  await seal(local, process.version);
  const marker = path.join(root, 'untrusted-extractor-executed');
  await fs.writeFile(extractor, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'executed');`);
  let downloads = 0;
  await assert.rejects(retainNativeRuntime({ directory: path.join(root, 'retained'), localRuntime: local,
    evidence: { id: 7, attempt: 1 }, context: { commit: 'a'.repeat(40), previous: 'b'.repeat(40), node: '22.23.4' },
    download: async () => { downloads++; }, observeOnly: false }), /changed after sealing/);
  assert.equal(downloads, 0);
  await assert.rejects(fs.access(marker), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(root, 'retained')), { code: 'ENOENT' });
});
