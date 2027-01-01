import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { runtimeUpdateActions, verifyRuntimeUpdateTarget } from '../../src/daemon/runtime-update-host.js';
import { sealRuntimeArtifact } from '../../src/shared/runtime-artifact.js';

const commit = 'a'.repeat(40);
const homes: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const home of homes.splice(0)) await fs.rm(home, { recursive: true, force: true });
});

async function fixture(webCommit = commit) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-target-')));
  homes.push(home);
  const parent = path.join(home, 'entry'), root = path.join(parent, 'runtime');
  const cli = path.join(root, 'packages/0/dist/cli/omnitron.js'), node = path.join(root, 'node');
  const backend = path.join(root, 'packages/0/dist/BUILD.json'), web = path.join(root, 'packages/0/webapp/dist/BUILD.json');
  const dependency = path.join(root, 'dependency.js');
  await fs.mkdir(path.dirname(cli), { recursive: true });
  await fs.mkdir(path.dirname(web), { recursive: true });
  await fs.writeFile(cli, 'cli');
  await fs.writeFile(node, 'node');
  await fs.writeFile(dependency, 'first');
  await fs.writeFile(backend, JSON.stringify({ commit, dirty: false }));
  await fs.writeFile(web, JSON.stringify({ commit: webCommit, dirty: false }));
  const fixed = new Date('2020-01-01T00:00:00Z');
  for (const file of [dependency, backend, web]) await fs.utimes(file, fixed, fixed);
  const { sha256 } = await sealRuntimeArtifact(root, 1);
  return { home, parent, root, sha256, cli, node, backend, web, dependency };
}

it('covers the entry point and stamp checks in the final metadata walk', async () => {
  const f = await fixture();
  const stat = vi.spyOn(fs, 'lstat'), open = vi.spyOn(fs, 'open');
  const target = await verifyRuntimeUpdateTarget(f.root, f.sha256);
  expect(target).toMatchObject({ artifact: f.sha256, commit, directory: f.root, node: f.node, cli: f.cli });
  for (const file of [f.node, f.cli, f.dependency, f.web, f.backend]) {
    expect(open.mock.calls.filter(([name]) => name === file)).toHaveLength(1);
    expect(stat.mock.calls.filter(([name]) => name === file)).toHaveLength(2);
  }
  await fs.writeFile(f.dependency, 'other');
  const unexpected = async () => { throw Error('Unexpected command'); };
  await expect(runtimeUpdateActions({ runtime: target, instance: f.home, call: unexpected, run: unexpected }))
    .rejects.toThrow(/changed after verification/);
});

it.each(['dependency', 'backend', 'web'] as const)('rejects a same-size change to %s after reading both stamps', async field => {
  const f = await fixture();
  const read = fs.readFile.bind(fs);
  const previous = await read(f[field], 'utf8');
  const { atime, mtime } = await fs.stat(f[field]);
  let changed = false;
  vi.spyOn(fs, 'readFile').mockImplementation(async (...args) => {
    const data = await read(...args);
    if (args[0] === f.web) {
      await fs.writeFile(f[field], field === 'dependency' ? 'other' : previous.replace(commit, 'b'.repeat(40)));
      await fs.utimes(f[field], atime, mtime);
      changed = true;
    }
    return data;
  });
  await expect(verifyRuntimeUpdateTarget(f.root, f.sha256)).rejects.toThrow(/changed after verification/);
  expect(changed).toBe(true);
});

it('rejects redirection of a parent even if every entry in the tree still has the same identity', async () => {
  const f = await fixture(), moved = path.join(f.home, 'moved');
  const resolve = fs.realpath.bind(fs);
  let changed = false;
  vi.spyOn(fs, 'realpath').mockImplementation(async (...args) => {
    const result = await resolve(...args);
    if (!changed && args[0] === f.cli) {
      await fs.rename(f.parent, moved);
      await fs.symlink(moved, f.parent, 'dir');
      changed = true;
    }
    return result;
  });
  await expect(verifyRuntimeUpdateTarget(f.root, f.sha256)).rejects.toThrow(/directory changed/);
  expect(changed).toBe(true);
});

it('rejects different backend and Console revisions even when the entire artifact is sealed', async () => {
  const f = await fixture('b'.repeat(40));
  await expect(verifyRuntimeUpdateTarget(f.root, f.sha256)).rejects.toThrow(/different source revisions/);
});

it('does not interpret stamps from a tree with an invalid digest', async () => {
  const f = await fixture();
  await fs.writeFile(f.backend, 'invalid');
  const read = vi.spyOn(fs, 'readFile');
  await expect(verifyRuntimeUpdateTarget(f.root, f.sha256)).rejects.toThrow(/changed after sealing/);
  expect(read.mock.calls.some(([file]) => file === f.backend || file === f.web)).toBe(false);
});
