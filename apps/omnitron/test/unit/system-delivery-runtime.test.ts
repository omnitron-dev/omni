import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { installOperatorRuntime, verifyOperatorArchive, verifyOperatorRuntime } from '../../src/commands/system-delivery-runtime.js';
import { sha256File, writePortableArchive } from '../../src/release/portable-archive.js';
import { runtimeArtifactDigest } from '../../src/shared/runtime-artifact.js';

// Only simulate the administrative host gate. The archive, seal, physical
// ownership checks and native manifest verifier all use this worker's real OS.
const host = vi.hoisted(() => ({ platform: 'linux', arch: 'x64', uid: 0 }));
vi.mock('node:os', async original => ({
  ...await original<typeof import('node:os')>(),
  platform: () => host.platform, arch: () => host.arch, userInfo: () => ({ uid: host.uid }),
}));

const commit = 'a'.repeat(40);
const nodeVersion = 'v24.10.0';
const cli = 'packages/0/dist/cli/omnitron.js';
const nodeBytes = 'sealed interpreter fixture\n';
let temp: string, stage: string, archive: string;

beforeEach(async () => {
  Object.assign(host, { platform: 'linux', arch: 'x64', uid: 0 });
  temp = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'delivery-runtime-')));
  stage = path.join(temp, 'stage');
  await fs.mkdir(stage, { mode: 0o700 });
  await fs.mkdir(path.join(stage, 'private'), { mode: 0o700 });
  archive = path.join(stage, 'private/runtime.tgz');
});
afterEach(async () => { await fs.rm(temp, { recursive: true, force: true }); });

async function fixture(dirty = false, linkedCli = false) {
  const source = path.join(temp, 'source');
  await fs.mkdir(path.dirname(path.join(source, cli)), { recursive: true });
  await fs.writeFile(path.join(source, 'node'), nodeBytes, { mode: 0o500 });
  await fs.writeFile(path.join(source, 'packages/0/dist/BUILD.json'), JSON.stringify({ dirty, commit }));
  if (linkedCli) await fs.symlink('../BUILD.json', path.join(source, cli));
  else await fs.writeFile(path.join(source, cli), 'throw Error("must never run")');
  await fs.symlink('dist/cli', path.join(source, 'packages/0/bin'));
  const operatorDigest = await runtimeArtifactDigest(source);
  await fs.writeFile(path.join(source, 'RUNTIME.json'), JSON.stringify({
    protocol: 1, platform: process.platform, arch: process.arch, nodeVersion, sha256: operatorDigest, packages: 1,
  }));
  await writePortableArchive(source, archive, { preserveExecutableBits: true });
  await fs.chmod(archive, 0o600);
  return {
    operator: commit, operatorDigest, archiveSha256: await sha256File(archive), bytes: (await fs.stat(archive)).size,
    builds: [0, 1, 2].map(() => ({ node: nodeVersion, arch: 'x64' })),
  };
}

it.each([2, 3])('installs a physical shared Node with exact sealed bits for a %i-build route', async count => {
  const proof = await fixture();
  proof.builds.length = count;
  await installOperatorRuntime(stage, archive, proof);
  const root = path.join(stage, 'runtime');
  expect((await fs.stat(root)).mode & 0o7777).toBe(0o755);
  expect((await fs.stat(path.join(root, 'node'))).mode & 0o7777).toBe(0o744);
  expect((await fs.stat(path.join(stage, 'node'))).mode & 0o7777).toBe(0o755);
  expect(await fs.readFile(path.join(stage, 'node'), 'utf8')).toBe(nodeBytes);
  expect(await fs.readlink(path.join(root, 'packages/0/bin'))).toBe('dist/cli');
  expect(await sha256File(archive)).toBe(proof.archiveSha256);
  await verifyOperatorRuntime(stage, proof);
  await fs.chmod(stage, 0o755);
  await verifyOperatorRuntime(stage, proof);
});

it('reads sealed Node once per inspection and still independently opens the shared copy', async () => {
  const proof = await fixture();
  await installOperatorRuntime(stage, archive, proof);
  const open = vi.spyOn(fs, 'open'), list = vi.spyOn(fs, 'readdir');
  try {
    for (let i = 1; i <= 2; i++) {
      await verifyOperatorRuntime(stage, proof);
      for (const file of ['node', 'runtime/node'])
        expect(open.mock.calls.filter(([name]) => name === path.join(stage, file))).toHaveLength(i);
      expect(list.mock.calls.filter(([name]) => name === path.join(stage, 'runtime'))).toHaveLength(i * 2);
    }
  } finally {
    open.mockRestore();
    list.mockRestore();
  }
});

it('refuses an equal-sized Node replacement after the final inventory', async () => {
  const proof = await fixture();
  await installOperatorRuntime(stage, archive, proof);
  const node = path.join(stage, 'runtime/node');
  const real = fs.realpath.bind(fs);
  const paths = vi.spyOn(fs, 'realpath').mockImplementation(async name => {
    if (name === node) {
      await fs.rename(node, node + '.old');
      await fs.writeFile(node, nodeBytes, { mode: 0o744 });
      await fs.chmod(node, 0o744);
    }
    return real(name);
  });
  try {
    await expect(verifyOperatorRuntime(stage, proof)).rejects.toThrow('Node changed');
  } finally { paths.mockRestore(); }
});

it('requires Linux x64 administrative staging and a checked private archive before creating any destination', async () => {
  const proof = await fixture();
  for (const change of [{ uid: 10 }, { arch: 'arm64' }, { platform: 'darwin' }]) {
    Object.assign(host, change);
    await expect(installOperatorRuntime(stage, archive, proof)).rejects.toThrow(/administrator/);
    Object.assign(host, { platform: 'linux', arch: 'x64', uid: 0 });
  }
  for (const change of [{ bytes: proof.bytes + 1 }, { archiveSha256: 'c'.repeat(64) }])
    await expect(installOperatorRuntime(stage, archive, { ...proof, ...change })).rejects.toThrow(/archive differs/);
  await fs.chmod(stage, 0o755);
  await expect(installOperatorRuntime(stage, archive, proof)).rejects.toThrow(/staging/);
  await fs.chmod(stage, 0o700);
  await fs.chmod(archive, 0o644);
  await expect(installOperatorRuntime(stage, archive, proof)).rejects.toThrow(/permissions/);
  await fs.chmod(archive, 0o600);
  const link = archive + '.link';
  await fs.symlink(archive, link);
  await expect(installOperatorRuntime(stage, link, proof)).rejects.toThrow();
  expect(await fs.readdir(stage)).toEqual(['private']);
});

it.each(['runtime', 'node'])('never replaces an existing %s or follows its symlink', async name => {
  const proof = await fixture();
  const dest = path.join(stage, name);
  await fs.symlink(archive, dest);
  await expect(installOperatorRuntime(stage, archive, proof)).rejects.toThrow();
  expect(await fs.readlink(dest)).toBe(archive);
  expect(await sha256File(archive)).toBe(proof.archiveSha256);
});

it.each(['dirty', 'linked', 'digest', 'commit', 'version', 'arch'])('refuses a mismatched %s before copying Node', async fault => {
  const proof = await fixture(fault === 'dirty', fault === 'linked');
  if (fault === 'digest') proof.operatorDigest = 'c'.repeat(64);
  if (fault === 'commit') proof.operator = 'b'.repeat(40);
  if (fault === 'version') proof.builds[1]!.node = 'v24.9.9';
  if (fault === 'arch') proof.builds[2]!.arch = 'arm64';
  await expect(installOperatorRuntime(stage, archive, proof)).rejects.toThrow();
  await expect(fs.lstat(path.join(stage, 'node'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each(['bytes', 'node-mode', 'hardlink', 'symlink', 'escape', 'directory', 'special', 'unreadable',
  'execute', 'cli', 'manifest-mode', 'manifest'])(
  'rechecks %s without performing repairs', async fault => {
    const proof = await fixture();
    await installOperatorRuntime(stage, archive, proof);
    const node = path.join(stage, 'node'), root = path.join(stage, 'runtime'), file = path.join(root, cli);
    if (fault === 'bytes') await fs.writeFile(node, 'X' + nodeBytes.slice(1));
    if (fault === 'node-mode') await fs.chmod(node, 0o744);
    if (fault === 'hardlink') await fs.link(file, path.join(temp, 'extra'));
    if (fault === 'symlink') {
      await fs.unlink(node);
      await fs.symlink('runtime/node', node);
    }
    if (fault === 'escape') await fs.symlink('../node', path.join(root, 'external'));
    if (fault === 'directory') await fs.chmod(path.dirname(file), 0o777);
    if (fault === 'special') await fs.chmod(file, 0o1644);
    if (fault === 'unreadable') await fs.chmod(file, 0o600);
    if (fault === 'execute') await fs.chmod(file, 0o755);
    if (fault === 'cli') await fs.writeFile(file, 'changed');
    if (fault === 'manifest-mode') await fs.chmod(path.join(root, 'RUNTIME.json'), 0o755);
    if (fault === 'manifest') {
      const manifest = path.join(root, 'RUNTIME.json');
      const original = JSON.parse(await fs.readFile(manifest, 'utf8'));
      await fs.writeFile(manifest, JSON.stringify({ ...original, nodeVersion: 'v22.2.0' }));
    }
    await expect(verifyOperatorRuntime(stage, proof)).rejects.toThrow();
    await expect(verifyOperatorRuntime(stage, proof)).rejects.toThrow();
  });

it('does not authorize a substituted copy, shared inode or changed upload for retention', async () => {
  const proof = await fixture();
  const check = () => verifyOperatorArchive(archive, proof, process.getuid!());
  const assertSame = await check();
  const saved = archive + '.saved';
  await fs.rename(archive, saved);
  await fs.copyFile(saved, archive);
  expect(assertSame).toThrow('archive changed');
  await fs.link(archive, archive + '.link');
  await expect(check()).rejects.toThrow('operator file');
  await fs.unlink(archive + '.link');
  await fs.writeFile(archive, Buffer.alloc(proof.bytes));
  await expect(check()).rejects.toThrow('archive differs');
  expect(await sha256File(saved)).toBe(proof.archiveSha256);
});
