import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { create } from 'tar';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installedGraph, materializeGraph } from '../../src/release/installed-graph.js';
import * as archive from '../../src/release/portable-archive.js';
import { inspectFrameworkArchive, verifiedFramework } from '../../src/release/registry-framework.js';
import { isolatedFrameworkPackages } from '../../src/release/vendored-sdk.js';

const name = '@omnitron-dev/kb', version = '0.3.1', commit = 'ab'.repeat(20);
let root: string, directory: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'bundled-framework-'));
  directory = path.join(root, 'package');
  const packages = [
    ['', { name, version, gitHead: commit, dependencies: { parser: '1.0.0', '@scope/scanner': '1.0.0' }, bundledDependencies: ['parser', '@scope/scanner'] }],
    ['node_modules/parser', { name: 'parser', version: '1.0.0', dependencies: { matcher: '1.0.0', '@scope/scanner': '1.0.0' } }],
    ['node_modules/parser/node_modules/matcher', { name: 'matcher', version: '1.0.0' }],
    ['node_modules/@scope/scanner', { name: '@scope/scanner', version: '1.0.0', dependencies: { matcher: '2.0.0', parser: '1.0.0' } }],
    ['node_modules/matcher', { name: 'matcher', version: '2.0.0' }],
  ] as const;
  for (const [folder, manifest] of packages) {
    const target = path.join(directory, folder);
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, 'package.json'), JSON.stringify(manifest));
    await fs.writeFile(path.join(target, 'index.js'), 'module.exports = ' + JSON.stringify(manifest.name + '@' + manifest.version) + ';\n');
  }
});
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

it('distinguishes a bundled dependency from the independent lock graph without trusting redirected files', async () => {
  const base = await fs.realpath(root);
  const modules = path.join(base, 'node_modules');
  const pkg = path.join(modules, name);
  await fs.mkdir(path.dirname(pkg), { recursive: true });
  await fs.rename(directory, pkg);
  const importer = { directory: base, manifest: { dependencies: { [name]: version } } };
  const key = name + '@' + version;
  const lock = {
    importers: { '.': { dependencies: { [name]: { version } } } },
    packages: { [key]: {}, 'parser@1.0.0': {}, 'matcher@2.0.0': {} },
    snapshots: {
      [key]: { dependencies: { parser: '1.0.0' } },
      'parser@1.0.0': { dependencies: { matcher: '2.0.0' } },
      'matcher@2.0.0': {},
    },
  };
  const check = () => isolatedFrameworkPackages(base, [importer], [modules], lock);
  await expect(check()).resolves.toMatchObject([{ root: pkg }]);
  const manifest = path.join(pkg, 'package.json');
  const original = await fs.readFile(manifest, 'utf8');
  await fs.writeFile(manifest, JSON.stringify({ name, version, dependencies: { parser: '1.0.0' } }));
  await expect(check()).rejects.toThrow(/matcher → 2.0.0/);
  await fs.writeFile(manifest, original);
  const nested = path.join(pkg, 'node_modules/parser/node_modules/matcher');
  const external = await fs.mkdtemp(path.join(os.tmpdir(), 'redirected-matcher-'));
  try {
    await fs.rename(nested, path.join(external, 'matcher'));
    await fs.symlink(path.join(external, 'matcher'), nested, 'dir');
    await expect(check()).rejects.toThrow('escapes the frozen checkouts');
  } finally { await fs.rm(external, { recursive: true, force: true }); }
});

async function evidence() {
  const file = path.join(root, 'archive.tgz');
  await create({ cwd: root, file, gzip: true, portable: true, noMtime: true }, ['package']);
  const bytes = await fs.readFile(file);
  return inspectFrameworkArchive({ name, version, integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64') }, Readable.from(bytes));
}

it('verifies hoisted, nested, scoped and cyclic bundles before and after portable graph materialization', async () => {
  const packed = await evidence();
  expect(packed.files.size).toBe(10);
  const framework = verifiedFramework({ repo: 'fixture', commit, onRemote: false }, new Map([[name, packed]]));
  await framework.verifyPackage(name, directory);
  const installed = path.join(root, 'consumer/node_modules', name);
  await fs.cp(directory, installed, { recursive: true });
  const graph = await installedGraph(installed);
  expect(graph).toHaveLength(5);
  const destinations = graph.map((_, index) => path.join(root, 'sealed', String(index)));
  await materializeGraph(graph, destinations);
  await framework.verifyPackage(name, destinations[0]!);
  const matcher = graph.findIndex(pkg => pkg.metadata.name === 'matcher' && pkg.metadata.version === '2.0.0');
  const file = path.join(destinations[matcher]!, 'index.js');
  const original = await fs.readFile(file);
  await fs.writeFile(file, 'module.exports = "tampered";\n');
  await expect(framework.verifyPackage(name, destinations[0]!)).rejects.toThrow(/differs/);
  await fs.writeFile(file, original);
  await fs.writeFile(path.join(destinations[matcher]!, 'injected.js'), 'extra');
  await expect(framework.verifyPackage(name, destinations[0]!)).rejects.toThrow(/differs/);
  await fs.rm(path.join(destinations[matcher]!, 'injected.js'));
  await fs.rm(file);
  await expect(framework.verifyPackage(name, destinations[0]!)).rejects.toThrow(/missing/);
});

it('shares a bounded hash budget across package trees and drains admitted reads on failure', async () => {
  for (let i = 0; i < 24; i++) await fs.writeFile(path.join(directory, i + '.js'), String(i));
  const packed = await evidence();
  const framework = verifiedFramework({ repo: 'fixture', commit, onRemote: false }, new Map([[name, packed]]));
  const verify = () => framework.verifyPackage(name, directory);
  const hash = archive.sha256File;
  let active = 0, maximum = 0, completed = 0;
  const reader = vi.spyOn(archive, 'sha256File').mockImplementation(async file => {
    active++; maximum = Math.max(maximum, active);
    try { return await hash(file); }
    finally { active--; completed++; }
  });
  await Promise.all([verify(), verify(), verify()]);
  expect(completed).toBe(packed.files.size * 3);
  expect(maximum).toBeGreaterThan(1);
  expect(maximum).toBeLessThanOrEqual(8);

  let fail!: (error: Error) => void;
  reader.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
    .mockImplementationOnce(async file => {
      active++;
      try {
        fail(Error('injected hash failure'));
        await new Promise<void>(resolve => setImmediate(resolve));
        return await hash(file);
      } finally { active--; }
    });
  await expect(verify()).rejects.toThrow('injected hash failure');
  expect(active).toBe(0);
  await verify();
});

it('copies independent packages concurrently with stable identities and complete dependency links', async () => {
  const graph = await installedGraph(directory), destinations = graph.map((_, id) => path.join(root, 'parallel', String(id)));
  const copy = fs.cp.bind(fs);
  let active = 0, maximum = 0;
  vi.spyOn(fs, 'cp').mockImplementation(async (...args) => {
    active++; maximum = Math.max(maximum, active);
    try { await new Promise<void>(resolve => setImmediate(resolve)); await copy(...args); }
    finally { active--; }
  });
  await materializeGraph(graph, destinations);
  expect(active).toBe(0); expect(maximum).toBeGreaterThan(1); expect(maximum).toBeLessThanOrEqual(4);
  for (const [id, pkg] of graph.entries()) {
    expect(JSON.parse(await fs.readFile(path.join(destinations[id]!, 'package.json'), 'utf8')).name).toBe(pkg.metadata.name);
    for (const [dependency, child] of pkg.dependencies)
      expect(await fs.realpath(path.join(destinations[id]!, 'node_modules', dependency))).toBe(await fs.realpath(destinations[child]!));
  }
});

it('fills a free copy slot while the first package is busy but defers every dependency link', async () => {
  const graph = await installedGraph(directory);
  const destinations = graph.map((_, id) => path.join(root, 'streaming', String(id)));
  const copy = fs.cp.bind(fs), link = vi.spyOn(fs, 'symlink');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let held = false, fifthCopied = false;
  vi.spyOn(fs, 'cp').mockImplementation(async (...args) => {
    if (args[0] === path.join(graph[0]!.root, 'package.json')) {
      held = true;
      await gate;
      held = false;
    }
    await copy(...args);
    if (args[0] === graph[4]!.root) fifthCopied = true;
  });
  const pending = materializeGraph(graph, destinations);
  try {
    await vi.waitFor(() => expect(held && fifthCopied).toBe(true));
    expect(link).not.toHaveBeenCalled();
  } finally {
    release();
    await pending;
  }
  expect(link).toHaveBeenCalledTimes(graph.reduce((sum, item) => sum + item.dependencies.size, 0));
});

it('drains admitted copies before failure without publishing links or starting a new package', async () => {
  const graph = await installedGraph(directory), destinations = graph.map((_, id) => path.join(root, 'failed', String(id)));
  const copy = fs.cp.bind(fs), started: string[] = [];
  let active = 0;
  vi.spyOn(fs, 'cp').mockImplementation(async (...args) => {
    active++; started.push(String(args[0]));
    try {
      if (started.length === 1) throw Error('injected copy failure');
      await new Promise<void>(resolve => setImmediate(resolve));
      await copy(...args);
    } finally { active--; }
  });
  await expect(materializeGraph(graph, destinations)).rejects.toThrow('injected copy failure');
  expect(active).toBe(0);
  expect(started.some(source => source === graph[4]!.root || source.startsWith(graph[4]!.root + path.sep))).toBe(false);
  for (const [id, pkg] of graph.entries()) for (const [dependency] of pkg.dependencies)
    await expect(fs.lstat(path.join(destinations[id]!, 'node_modules', dependency))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('reports failures in graph order even if the second copy fails first', async () => {
  const graph = await installedGraph(directory);
  const destinations = graph.map((_, id) => path.join(root, 'multi-failure', String(id)));
  const failures = [Error('root failure'), Error('dependency failure')];
  const copy = fs.cp.bind(fs);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(fs, 'cp').mockImplementation(async (...args) => {
    if (args[0] === graph[1]!.root) {
      setImmediate(release);
      throw failures[1];
    }
    await gate;
    if (args[0] === path.join(graph[0]!.root, 'package.json')) throw failures[0];
    await copy(...args);
  });
  await expect(materializeGraph(graph, destinations)).rejects.toMatchObject({
    name: 'AggregateError', errors: failures,
  });
});

it('supports an application root containing its isolated dependency graph', async () => {
  const packed = await evidence(), installed = path.join(root, 'consumer/node_modules', name);
  await fs.cp(directory, installed, { recursive: true });
  const graph = await installedGraph(installed), output = path.join(root, 'application');
  const destinations = graph.map((_, id) => id ? path.join(output, 'node_modules/.omnitron', String(id)) : output);
  await materializeGraph(graph, destinations, { application: true });
  await verifiedFramework({ repo: 'fixture', commit, onRemote: false }, new Map([[name, packed]])).verifyPackage(name, output);
});

it('rejects overlapping package destinations before any copy', async () => {
  const graph = await installedGraph(directory), destinations = graph.map((_, id) => path.join(root, 'overlap', String(id)));
  destinations[1] = path.join(destinations[0]!, 'dist');
  const copy = vi.spyOn(fs, 'cp');
  await expect(materializeGraph(graph, destinations)).rejects.toThrow('must be disjoint');
  expect(copy).not.toHaveBeenCalled();
});

it('rejects bundles not authorized by the root manifest', async () => {
  const file = path.join(directory, 'package.json');
  const metadata = JSON.parse(await fs.readFile(file, 'utf8'));
  delete metadata.bundledDependencies;
  await fs.writeFile(file, JSON.stringify(metadata));
  await expect(evidence()).rejects.toThrow(/undeclared bundled/);
});

it('rejects missing declared bundles and packages with a forged path identity', async () => {
  const file = path.join(directory, 'node_modules/parser/package.json');
  const metadata = JSON.parse(await fs.readFile(file, 'utf8'));
  await fs.writeFile(file, JSON.stringify({ ...metadata, name: 'impostor' }));
  await expect(evidence()).rejects.toThrow(/identity differs/);
  await fs.rm(path.join(directory, 'node_modules/parser'), { recursive: true });
  await expect(evidence()).rejects.toThrow(/bundled dependency is missing/);
});

it('rejects unreferenced bundled packages and dependency trees hidden in code directories', async () => {
  const orphan = path.join(directory, 'node_modules/orphan');
  await fs.mkdir(orphan);
  await fs.writeFile(path.join(orphan, 'package.json'), JSON.stringify({ name: 'orphan', version: '1.0.0' }));
  await expect(evidence()).rejects.toThrow(/undeclared bundled/);
  await fs.rm(orphan, { recursive: true });
  const hidden = path.join(directory, 'dist/node_modules/hidden');
  await fs.mkdir(hidden, { recursive: true });
  await fs.writeFile(path.join(hidden, 'index.js'), 'hidden');
  await expect(evidence()).rejects.toThrow(/Invalid bundled package surface/);
});

it('keeps the prohibition on archive symlinks inside declared bundles', async () => {
  await fs.symlink('../../../../outside', path.join(directory, 'node_modules/parser/link'));
  await expect(evidence()).rejects.toThrow(/Unexpected or duplicate npm archive entry/);
});
