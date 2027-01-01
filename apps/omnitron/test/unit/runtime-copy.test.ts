import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { copyRuntimeTree } from '../../src/daemon/runtime-copy.js';
import { sealRuntimeArtifact, verifyRuntimeArtifact } from '../../src/shared/runtime-artifact.js';

const temporary: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of temporary.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-copy-')));
  temporary.push(dir);
  const source = path.join(dir, 'src'), staging = path.join(dir, 'dst');
  const packages = path.join(source, 'packages');
  for (let i = 0; i < 9; i++) {
    const pkg = path.join(packages, String(i));
    await fs.mkdir(pkg, { recursive: true });
    await fs.writeFile(path.join(pkg, 'run'), String(i), { mode: 0o700 });
  }
  await fs.symlink('../1', path.join(packages, '0/link'));
  const node = path.join(source, 'node');
  await fs.writeFile(node, 'runtime', { mode: 0o500 });
  const seal = await sealRuntimeArtifact(source, 9);
  return { source, staging, node, packages, seal };
}

it.each([true, false])('retains the full seal, executable and verbatim links with prefilled Node=%s', async prefilled => {
  const { source, staging, node, seal } = await fixture();
  if (prefilled) {
    await fs.mkdir(staging);
    await fs.copyFile(node, path.join(staging, 'node'));
  }
  const copy = vi.spyOn(fs, 'cp');
  await copyRuntimeTree(source, staging, prefilled ? node : undefined);
  if (prefilled) {
    expect(copy.mock.calls.some(([src, dst]) => src === node || dst === staging || dst === path.join(staging, 'node'))).toBe(false);
    expect(copy.mock.calls.every(([, , options]) => options?.errorOnExist && !options.force)).toBe(true);
  }
  expect(await fs.readlink(path.join(staging, 'packages/0/link'))).toBe('../1');
  expect(await verifyRuntimeArtifact(staging, seal.sha256)).toEqual(seal);
  await fs.writeFile(path.join(staging, 'packages/1/run'), 'x');
  await expect(verifyRuntimeArtifact(staging, seal.sha256)).rejects.toThrow('changed after sealing');
  await verifyRuntimeArtifact(source, seal.sha256);
});

it('rejects unexpected prefilled entries before copying and never adopts a link as the cloned Node', async () => {
  const { source, staging, node } = await fixture();
  await fs.mkdir(staging);
  const staged = path.join(staging, 'node');
  const foreign = path.join(staging, 'packages');
  await fs.symlink(node, staged);
  await fs.writeFile(foreign, 'unrelated');
  const copy = vi.spyOn(fs, 'cp');
  await expect(copyRuntimeTree(source, staging, node)).rejects.toThrow(/prefilled/);
  expect(await fs.readFile(foreign, 'utf8')).toBe('unrelated');
  await fs.unlink(foreign);
  await expect(copyRuntimeTree(source, staging, node)).rejects.toThrow(/independent/);
  await fs.unlink(staged);
  await fs.link(node, staged);
  await expect(copyRuntimeTree(source, staging, node)).rejects.toThrow(/independent/);
  expect(copy).not.toHaveBeenCalled();
});

it('copies a read-only package parent in one pass without changing permissions', async () => {
  const { source, packages, staging } = await fixture();
  const destination = path.join(staging, 'packages');
  const copy = vi.spyOn(fs, 'cp');
  await fs.chmod(packages, 0o555);
  try {
    await copyRuntimeTree(source, staging);
    expect(copy).toHaveBeenCalledTimes(1);
    expect((await fs.lstat(destination)).mode & 0o777).toBe(0o555);
    expect(await fs.readFile(path.join(destination, '0/link/run'), 'utf8')).toBe('1');
  } finally {
    await fs.chmod(packages, 0o700);
    await fs.chmod(destination, 0o700);
  }
});

it('bounds package writers, stops issuing on error and drains every started copy', async () => {
  const { source, staging, packages } = await fixture();
  const copy = fs.cp.bind(fs);
  let calls = 0, active = 0, waitingOnFailure = 0;
  vi.spyOn(fs, 'cp').mockImplementation(async (...args) => {
    if (path.dirname(String(args[0])) !== packages) return copy(...args);
    if (++calls === 4) { waitingOnFailure = active; throw Error('package write failed'); }
    active++;
    try { await new Promise<void>(resolve => setImmediate(resolve)); await copy(...args); }
    finally { active--; }
  });
  await expect(copyRuntimeTree(source, staging)).rejects.toThrow('package write failed');
  expect(waitingOnFailure).toBe(3);
  expect(active).toBe(0);
  expect(calls).toBe(4);
});
