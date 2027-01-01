import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { create } from 'tar';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as framework from '../../src/release/registry-framework.js';
import { previousPrismLayout, readFrameworkLayout, readReleaseGraph } from '../../src/release/layout.js';
import { inspectPreviousRegistrySdk, inspectRegistrySdk } from '../../src/release/vendored-sdk.js';

const exec = promisify(execFile);
const name = '@omnitron-dev/prism', sibling = '@omnitron-dev/common', version = '1.2.3', selector = name + '@' + version;
const projectPatch = 'patches/display.patch', gitHead = 'a'.repeat(40);
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const js = 'dist/display.js', types = 'dist/ui/display.d.ts';
const source = 'first\nold\nmiddle\nlast\nend\n//# sourceMappingURL=display.js.map';
const updated = 'first\nnew\nnext\nmiddle\nfinal\nend\n//# sourceMappingURL=display.js.map';
const changes = [
  'diff --git a/' + js + ' b/' + js, '--- a/' + js, '+++ b/' + js,
  '@@ -1,3 +1,4 @@', ' first', '-old', '+new', '+next', ' middle',
  '@@ -4,2 +5,2 @@', '-last', '+final', ' end',
  'diff --git a/' + types + ' b/' + types, '--- a/' + types, '+++ b/' + types,
  '@@ -1 +1 @@', '-before', '+after', '',
].join('\n');

let dir: string;
beforeEach(async () => { dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'previous-registry-'))); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

async function fixture(text = changes, hashFormat = 'sha256', patched = true) {
  const root = path.join(dir, 'previous'), artifacts = path.join(dir, 'artifacts'), installed = path.join(dir, 'installed');
  const modules = path.join(installed, 'node_modules');
  const git = (...args: string[]) => exec('git', args, { cwd: root });
  const patch = { name: selector, source: path.join(root, projectPatch), digest: digest(text) };
  await fs.mkdir(path.dirname(patch.source), { recursive: true });
  await fs.writeFile(patch.source, text);
  await fs.writeFile(path.join(root, 'pnpm-workspace.yaml'), JSON.stringify({ patchedDependencies: { [selector]: projectPatch } }));
  await fs.mkdir(artifacts);
  const manifest = { dependencies: { [name]: version, [sibling]: version } };
  const ref = patched ? version + '(patch_hash=' + patch.digest + ')' : version;
  const packages: Record<string, { resolution: { integrity: string } }> = {}, archives = [];
  for (const key of [name, sibling]) {
    const entry = path.join(modules, key), cwd = path.join(dir, path.basename(key)), pkg = path.join(cwd, 'package');
    const file = encodeURIComponent(key) + '.tgz';
    await fs.mkdir(path.join(pkg, 'dist/ui'), { recursive: true });
    await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: key, version, gitHead }));
    await fs.writeFile(path.join(pkg, js), source);
    await fs.writeFile(path.join(pkg, types), 'before\n');
    await create({ cwd, gzip: true, file: path.join(artifacts, file), portable: true }, ['package']);
    const integrity = 'sha512-' + createHash('sha512').update(await fs.readFile(path.join(artifacts, file))).digest('base64');
    archives.push({ name: key, version, file, integrity });
    packages[key + '@' + version] = { resolution: { integrity } };
    await fs.cp(pkg, entry, { recursive: true });
    if (patched && key === name) {
      await fs.writeFile(path.join(entry, js), updated);
      await fs.writeFile(path.join(entry, types), 'after\n');
    }
  }
  const lock = {
    patchedDependencies: patched ? { [selector]: patch.digest } : undefined,
    importers: { '.': { dependencies: { [name]: { version: ref }, [sibling]: { version } } } },
    packages, snapshots: { [name + '@' + ref]: {}, [sibling + '@' + version]: {} },
  };
  const distribution = JSON.stringify(lock);
  await fs.writeFile(path.join(root, 'pnpm-lock.yaml'), distribution);
  await fs.writeFile(path.join(artifacts, 'release.json'), JSON.stringify({ schema: 1, commit: gitHead, version, artifacts: archives }));
  await git('init', '--quiet', '--object-format=' + hashFormat);
  await git('add', '.');
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Fixture');
  const revision = (await git('rev-parse', 'HEAD')).stdout.trim();
  const inspect = () => inspectPreviousRegistrySdk(root, distribution, revision, artifacts, patch);
  const verify = (proof: Pick<Awaited<ReturnType<typeof inspect>>, 'verifyInstallation'>) =>
    proof.verifyInstallation([{ directory: installed, manifest }], [modules], lock, installed);
  return { root, artifacts, modules, revision, distribution, patch, lock, git, inspect, verify };
}

it('shares only identical archive parses within one update, never the inventory or installed bytes', async () => {
  const f = await fixture(changes, 'sha256', false);
  const scope = {};
  const inspect = (update = scope) => inspectRegistrySdk(f.root, f.distribution, f.revision, f.artifacts, update);
  const parse = vi.spyOn(framework, 'inspectFrameworkArchive');
  try {
    const [a, b] = await Promise.all([inspect(), inspect()]);
    await f.verify(a);
    await f.verify(b);
    expect(parse).toHaveBeenCalledTimes(2); // two archives, two consumers
    await inspect({});
    expect(parse).toHaveBeenCalledTimes(4);
    const file = path.join(f.artifacts, encodeURIComponent(name) + '.tgz');
    const original = await fs.readFile(file);
    const damaged = Buffer.from(original);
    damaged[4] = damaged[4]! ^ 1;
    await fs.writeFile(file, damaged);
    await expect(inspect()).rejects.toThrow(/SHA-512/);
    await fs.writeFile(file, original);
    await fs.writeFile(path.join(f.modules, name, js), updated);
    await expect(f.verify(await inspect())).rejects.toThrow(/differs/);
    const inventory = path.join(f.artifacts, 'release.json');
    await fs.writeFile(inventory, (await fs.readFile(inventory, 'utf8')).replace(gitHead, 'e'.repeat(40)));
    await expect(inspect()).rejects.toThrow(/source revision differs/);
    expect(parse).toHaveBeenCalledTimes(4);
  } finally { parse.mockRestore(); }
});

it.each(['sha1', 'sha256'])('replays the exact archived files for an isolated %s predecessor only', async format => {
  const f = await fixture(changes, format);
  expect(() => readReleaseGraph(f.distribution)).toThrow(/patches/);
  expect(() => readFrameworkLayout(f.distribution, { requireCore: false })).toThrow(/patches/);
  await expect(inspectRegistrySdk(f.root, f.distribution, f.revision, f.artifacts)).rejects.toThrow(/patches/);
  const proof = await f.inspect();
  expect(proof.rollbackPatch).toEqual({
    selector, file: projectPatch, digest: digest(changes), blob: (await f.git('rev-parse', 'HEAD:' + projectPatch)).stdout.trim(),
    outputs: [
      { file: js, original: digest(source), applied: digest(updated) },
      { file: types, original: digest('before\n'), applied: digest('after\n') },
    ],
  });
  await f.verify(proof);
  await proof.verifyWorkingArchives();
  const altered = path.join(f.modules, name, js);
  await fs.writeFile(altered, source);
  await expect(f.verify(proof)).rejects.toThrow(/differs/);
  await fs.writeFile(altered, updated);
  await fs.appendFile(path.join(f.modules, sibling, types), 'unreviewed\n');
  await expect(f.verify(proof)).rejects.toThrow(/differs/);
  await fs.appendFile(f.patch.source, 'uncommitted');
  await expect(proof.verifyWorkingArchives()).rejects.toThrow(/Git/);
  await expect(f.inspect()).rejects.toThrow(/Git/);
});

it('refuses substitutes for the pinned patch, snapshots, Git files and release', async () => {
  const f = await fixture();
  const original = f.patch.digest;
  const inspect = (lock: object, selected = selector) => () => previousPrismLayout(JSON.stringify(lock), selected, original);
  expect(inspect({ ...f.lock, patchedDependencies: {} })).toThrow(/digest/);
  expect(inspect({ ...f.lock, patchedDependencies: { [selector]: 'f'.repeat(64) } })).toThrow(/patches/);
  expect(inspect({ ...f.lock, patchedDependencies: { [selector]: original, [sibling]: original } })).toThrow(/patches/);
  expect(inspect(f.lock, sibling + '@' + version)).toThrow(/selector/);
  expect(inspect({ ...f.lock, snapshots: { [selector]: {} } })).toThrow(/snapshots/);
  expect(inspect({ ...f.lock, snapshots: { ...f.lock.snapshots, [selector]: {} } })).toThrow(/snapshots/);
  const file = path.join(f.artifacts, encodeURIComponent(name) + '.tgz');
  const originalArchive = await fs.readFile(file);
  await fs.appendFile(file, Buffer.from([0]));
  await expect(f.inspect()).rejects.toThrow(/SHA-512/);
  await fs.writeFile(file, originalArchive);
  await fs.unlink(f.patch.source);
  await fs.writeFile(path.join(dir, 'other'), changes);
  await fs.symlink(path.join(dir, 'other'), f.patch.source);
  await expect(f.inspect()).rejects.toThrow(/regular input/);
});

it.each([
  changes.replace('-old', '-mismatch'),
  changes.replace('-1,3', '-2,3'),
  changes.replace('+5,2', '+4,2'),
  changes.replace('+1,4', '+1,5'),
  changes.replaceAll(js, '../outside.js'),
  changes.replaceAll(js, 'dist/node_modules/inside.js'),
  changes.replaceAll(js, 'package.json'),
  changes.replaceAll(types, 'dist/missing.d.ts'),
  changes + changes,
  changes.replace('--- a/', 'new file mode 100644\n--- a/'),
  changes.replace(' first', ' first\0'),
])('rejects unreviewable textual changes %#', async input => {
  const f = await fixture(input);
  await expect(f.inspect()).rejects.toThrow(/patch/);
});
