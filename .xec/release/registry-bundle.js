import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { getExecutionSignal } from '@xec-sh/core';
import { releaseCommand } from '@xec-sh/ops/release';
import { authenticatedRegistryCommand, controllerSession, projectRegistry } from '../release-registry.js';
import { gitFor } from './stack.js';
import { reviewBundleReuse, archivePath } from './registry-reuse.js';

const platform = path.resolve(import.meta.dirname, '../..');
const yaml = createRequire(new URL('../../apps/omnitron/package.json', import.meta.url))('yaml');
const sum = data => createHash('sha256').update(data).digest('hex');
const coordinate = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)@(\d+\.\d+\.\d+(?:-[0-9a-zA-Z.-]+)?(?:\+[0-9a-zA-Z.-]+)?)$/;
const sri = /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/;

async function committed(git, root, revision, file) {
  const location = path.join(root, file);
  assert.ok((await lstat(location)).isFile() && await realpath(location) === location, 'Expected a regular committed input');
  const bytes = await readFile(location);
  const object = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
  assert.equal(await git('rev-parse', '--verify', revision + ':' + file), object, 'Changed input ' + file);
  return bytes;
}

// The reader only sees a generated list of independent, exact archive requests.
// Never copy a workspace, resolver hooks, overrides, lifecycle scripts or user URLs.
// The issuer checks the original lock and evaluates its full graph independently.
export function registryInputs(lock, manager, policy, bootstrap = false) {
  assert.match(manager, /^pnpm@12\.\d+\.\d+$/);
  const docs = yaml.parseAllDocuments(lock.toString());
  assert.ok(docs.length === 2 && docs.every(d => !d.errors.length), 'Expected a pnpm 12 lock');
  const [tools, project] = docs.map(d => d.toJS({ maxAliasCount: 0 }));
  const pnpm = manager.slice(5);
  assert.equal(tools.importers['.'].packageManagerDependencies.pnpm.version, pnpm);
  const pins = new Map(), local = [];
  for (const doc of [tools, project]) {
    assert.equal(doc.lockfileVersion, '9.0');
    for (const [id, pkg] of Object.entries(doc.packages)) {
      const resolution = pkg.resolution;
      assert.ok(typeof resolution?.integrity === 'string' && sri.test(resolution.integrity), 'Missing SHA-512');
      const at = id.lastIndexOf('@file:');
      if (at > 0 && doc === project) {
        const file = id.slice(at + 6);
        assert.ok(!id.startsWith('@omnitron-dev/') && resolution.tarball === 'file:' + file &&
          file.endsWith('.tgz') && file.split('/').every(x => /^[\w@-][\w.@-]*$/.test(x)), 'Invalid local dependency');
        local.push({ file, integrity: resolution.integrity });
        continue;
      }
      const match = coordinate.exec(id);
      assert.ok(match && Object.keys(resolution).length === 1, 'Expected a registry version without alternate locations');
      assert.ok(!pins.has(id) || pins.get(id).integrity === resolution.integrity, 'Conflicting archive');
      pins.set(id, { name: match[1], version: match[2], integrity: resolution.integrity });
    }
  }
  const native = pins.get('@pnpm/exe.linux-x64@' + pnpm);
  assert.ok(native && pins.has(manager), 'Missing pinned Linux package manager');
  const archives = [...pins.values()].filter(p => p.name.startsWith('@omnitron-dev/'));
  if (bootstrap) assert.equal(archives.length, 0, 'Framework bootstrap must use local workspace packages');
  else assert.ok(archives.some(p => p.name === '@omnitron-dev/omnitron'), 'No registry framework');
  const exclude = (policy.minimumReleaseAgeExclude ?? []).flatMap(rule => {
    const [first, ...rest] = rule.split(/\s+\|\|\s+/);
    const name = first.slice(0, first.lastIndexOf('@'));
    return [first, ...rest.map(version => name + '@' + version)];
  });
  assert.ok(Array.isArray(exclude) && exclude.every(p => typeof p === 'string' && coordinate.test(p)), 'Expected exact release age exclusions');
  const manifest = { name: 'registry-inputs', private: true, dependencies: {} };
  const importer = { dependencies: {} };
  const packages = {}, snapshots = {}, unneeded = [];
  const matches = (list, target) => !list || (Array.isArray(list) && !list.includes('!' + target) &&
    (list.includes(target) || list.includes('any') || list.every(item => item.startsWith('!'))));
  let index = 0;
  for (const [id, pin] of pins) {
    const row = project.packages[id];
    if (!row) continue; // pnpm itself is provided separately, pinned by the first document
    const alias = 'archive-' + index++;
    // pnpm may resolve both libc variants on Linux even when --libc is set.
    // Keep every ABI for the target OS and CPU, including optional binaries.
    if (!matches(row.os, 'linux') || !matches(row.cpu, 'x64'))
      unneeded.push({ alias, id });
    const specifier = 'npm:' + id;
    manifest.dependencies[alias] = specifier;
    importer.dependencies[alias] = { specifier, version: id };
    packages[id] = { resolution: { integrity: pin.integrity } };
    snapshots[id] = {};
  }
  const graph = { lockfileVersion: '9.0', settings: { autoInstallPeers: true, excludeLinksFromLockfile: false },
    importers: { '.': importer }, packages, snapshots };
  return { manifest, graph, pnpm, archives, native, local, unneeded, exclude: exclude.filter(p => pins.has(p)) };
}

async function fixedArchive(pin, file, token, signal) {
  const name = pin.name.split('/').at(-1);
  const url = new URL(pin.name + '/-/' + name + '-' + pin.version + '.tgz', projectRegistry);
  const timeout = AbortSignal.timeout(120000);
  const response = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { authorization: 'Bearer ' + token, 'accept-encoding': 'identity' } });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error('Registry archive unavailable: HTTP ' + response.status + ' for ' + pin.name);
  }
  let received = 0;
  const hash = createHash('sha512');
  await pipeline(response.body, new Transform({ transform(chunk, _, done) {
    received += chunk.length;
    if (received > 512 * 1024 * 1024) return done(Error('Archive too large'));
    hash.update(chunk);
    done(null, chunk);
  } }), createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
  assert.equal('sha512-' + hash.digest('base64'), pin.integrity, 'Registry archive differs from lock');
}

// This process never executes project code. Authenticated subprocesses run only
// in a private staging area. Publish the data after the reader scope has ended.
async function acquire(input, stage, data, signal, { session, run, download, bin, reuse }) {
  const store = path.join(data, 'store'), cache = path.join(data, 'cache');
  const options = { signal, timeoutMs: 30 * 60_000, envMode: 'replace', env: {
    PATH: bin ? bin + path.delimiter + process.env.PATH : process.env.PATH, HOME: stage, XDG_CACHE_HOME: cache, PNPM_CONFIG_CACHE_DIR: path.join(cache, 'pnpm'),
    PNPM_CONFIG_REGISTRY: projectRegistry, NPM_CONFIG_REGISTRY: projectRegistry,
    PNPM_HOME: path.join(stage, '.pnpm'),
    ...(reuse && { COREPACK_ENABLE_NETWORK: '0', PNPM_CONFIG_OFFLINE: 'true' }),
  } };
  await writeFile(path.join(stage, 'package.json'), JSON.stringify(input.manifest));
  await writeFile(path.join(stage, 'pnpm-lock.yaml'), yaml.stringify(input.graph));
  await writeFile(path.join(stage, 'pnpm-workspace.yaml'), yaml.stringify({
    packages: ['.'], minimumReleaseAgeExclude: input.exclude,
    registries: { [projectRegistry]: { scopes: ['@', ...new Set(Object.keys(input.graph.packages)
      .filter(id => id.startsWith('@')).map(id => id.split('/')[0]))] } },
  }));
  assert.equal(await run(stage, 'pnpm', ['--version'], options), input.pnpm, 'Install the pinned pnpm on the controller first');
  let read = run;
  if (reuse) {
    await reuse.copy(data, signal);
  } else {
    await mkdir(cache);
    await mkdir(store);
    await mkdir(path.join(data, 'archives'));
    const token = await session(platform, projectRegistry, 'reader', undefined, { bundleReader: true, signal });
    assert.ok(token, 'No managed registry reader');
    read = authenticatedRegistryCommand(token, run);
    for (const pin of [input.native, ...input.archives]) {
      signal?.throwIfAborted();
      await download(pin, path.join(data, archivePath(input, pin)), token, signal);
    }
  }
  const install = extra => read(stage, 'pnpm', ['install', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile',
    ...(reuse ? ['--offline', '--verify-store-integrity'] : []),
    '--os', 'linux', '--cpu', 'x64', '--libc', 'glibc', '--store-dir', store, '--registry', projectRegistry, ...extra], options);
  try {
    if (input.unneeded.length) {
      // The original supply-chain policy still consults the metadata for other
      // targets. Fetch it, but don't store gigabytes of foreign binaries.
      await install(['--lockfile-only']);
      for (const { alias, id } of input.unneeded) {
        delete input.manifest.dependencies[alias];
        delete input.graph.importers['.'].dependencies[alias];
        delete input.graph.packages[id];
        delete input.graph.snapshots[id];
      }
      await writeFile(path.join(stage, 'package.json'), JSON.stringify(input.manifest));
      await writeFile(path.join(stage, 'pnpm-lock.yaml'), yaml.stringify(input.graph));
    }
    await install([]);
  } catch (error) {
    const code = (String(error.stderr ?? '') + String(error.stdout ?? '')).match(/ERR_PNPM_[A-Z0-9_]+/);
    throw Error('Registry prefetch failed' + (code ? ' (' + code[0] + ')' : ''));
  }
}

export async function prepareRegistryBundle(values,
  { session = controllerSession, run = releaseCommand, download = fixedArchive } = {}) {
  const { revision, workspace, frameworkCommit, managedRegistry } = values;
  assert.equal(managedRegistry, true, 'Select --managed-registry');
  assert.match(revision, /^[a-f0-9]{40}$/);
  assert.match(frameworkCommit, /^[a-f0-9]{40}$/);
  assert.ok(workspace === '.' || workspace.split('/').every(part => /^[\w-][\w.-]*$/.test(part)), 'Invalid workspace');
  const project = await realpath(values.project);
  const bin = values.pnpmDirectory && await realpath(values.pnpmDirectory);
  if (bin) {
    const executable = await realpath(path.join(bin, 'pnpm'));
    assert.ok(path.isAbsolute(values.pnpmDirectory) && !executable.startsWith(project + path.sep) &&
      (await lstat(executable)).isFile(), 'Use a trusted pnpm outside the project');
  }
  if (values.bootstrap) assert.ok(project === platform && workspace === '.' && frameworkCommit === revision,
    'Bootstrap requires the exact framework checkout and commit');
  const git = gitFor({ repository: project });
  assert.equal(await git('rev-parse', '--show-toplevel'), project);
  assert.equal(await git('rev-parse', 'HEAD'), revision, 'Checkout moved');
  const read = file => committed(git, project, revision, path.posix.join(workspace, file));
  const lock = await read('pnpm-lock.yaml');
  const manager = JSON.parse(await read('package.json')).packageManager;
  const input = registryInputs(lock, manager, yaml.parse((await read('pnpm-workspace.yaml')).toString(), { maxAliasCount: 0 }), values.bootstrap);
  for (const pin of input.local)
    assert.equal('sha512-' + createHash('sha512').update(await read(pin.file)).digest('base64'), pin.integrity, 'Changed local archive');
  const output = path.resolve(values.output), parent = await realpath(path.dirname(output));
  assert.equal(parent, path.dirname(output), 'Expected a physical destination');
  for (const root of [project, platform])
    assert.ok(parent !== root && !parent.startsWith(root + path.sep), 'Keep artifacts outside source trees');
  const signal = getExecutionSignal();
  signal?.throwIfAborted();
  const manifest = { protocol: values.bootstrap ? 'toolchain-1' : 1, projectCommit: revision, workspace, lockSha256: sum(lock), frameworkCommit,
    platform: 'linux', arch: 'x64', pnpm: input.pnpm, archives: input.archives };
  const reuse = await reviewBundleReuse(values, { git, project, platform, output, input, manifest });
  await mkdir(output, { mode: 0o700 });
  let committedData = false;
  try {
    const stage = await mkdtemp(path.join(output, 'prepare-'));
    const data = path.join(output, 'pending');
    await mkdir(data, { mode: 0o700 });
    await acquire(input, stage, data, signal, { session, run, download, bin, reuse });
    await rm(stage, { recursive: true, force: true });
    signal?.throwIfAborted();
    if (reuse) {
      for (const file of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', ...input.local.map(pin => pin.file)])
        await read(file);
      await reuse.recheck(data);
      signal?.throwIfAborted();
    }
    assert.equal(await git('rev-parse', 'HEAD'), revision, 'Checkout moved during acquisition');
    const body = JSON.stringify(manifest) + '\n';
    await writeFile(path.join(data, 'bundle.json'), body, { flag: 'wx' });
    const directory = path.join(output, 'bundle');
    await rename(data, directory);
    committedData = true;
    return { directory, sha256: sum(body), packages: Object.keys(input.graph.packages).length, archives: input.archives.length,
      ...(reuse && { reusedFrom: reuse.source }) };
  } finally {
    if (!committedData) await rm(output, { recursive: true, force: true });
  }
}
