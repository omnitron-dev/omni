import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { releaseCommand } from '@xec-sh/ops/release';
import semver from 'semver';
import { projectRegistry } from '../release-registry.js';

// SHA-256 for every file in the reviewed 4.0.7 distribution after applying the backport.
const distribution = {
  LICENSE: 'd0cd141b0c322fded5dfad1d4645bb2fedfc05b7321fe1009469638190d59ef9',
  'README.md': 'a69b87120fe2b9cb8f9057eaef6b9f9887f803e02185ca2f431e8162f6312220',
  'index.js': '02ae26406508e28f9ba0865be16cf77f0b33de6c4d4d49c212c4176df1d5625a',
  'lib/constants.js': 'c28f952d2758261fe5428a121add485cc25b03e0193633f649de903dc0e5e222',
  'lib/parse.js': '5c59ac7e1f7d43917b7f6419d79dfc7d62a9a53ecd2c67183180497455de0fd5',
  'lib/picomatch.js': 'fdd249d7ffff853f3bb1c77eafc8baa1a437bea85a94c35877b83c6a40d9ca94',
  'lib/scan.js': '6457a1764e5c2e543cc3a0c00ce12ebb3764097628868198370b64d4e642aaae',
  'lib/utils.js': 'f04604f70cd1a3f6ace80b84766468674ff38b4bb83818d2ef1d81fc6355f935',
  'package.json': '479b70b87aa7b44344d62c8a459ae7e53dd2bca6c61f1396bd55e63e9de73fc6',
  'posix.js': '5695ff5dfcd5a338a40630bd506056f2950bcb08fe1cc068519cbbfe60add480',
};
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const manifest = directory => read(path.join(directory, 'package.json'));
const inside = (root, file) => file === root || file.startsWith(root + path.sep);

function dependency(directory, name) {
  assert.match(name, /^(?:@[a-z0-9_.-]+\/)?[a-z0-9][a-z0-9_.-]*$/i, 'Invalid dependency name: ' + name);
  const from = manifest(directory);
  assert.ok(Object.hasOwn({ ...from.dependencies, ...from.devDependencies, ...from.optionalDependencies, ...from.peerDependencies }, name),
    'Undeclared dependency ' + name + ' of ' + from.name);
  const bases = createRequire(path.join(directory, 'package.json')).resolve.paths(name);
  const location = bases.map(base => path.join(base, name)).find(file => existsSync(path.join(file, 'package.json')));
  assert.ok(location, 'Missing installed dependency ' + name + ' of ' + directory);
  const real = realpathSync(location);
  assert.equal(manifest(real).name, name, 'Unexpected dependency identity at ' + real);
  return real;
}

function verifyFiles(directory) {
  const hashes = {};
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = path.join(entry.parentPath, entry.name);
    assert.ok(entry.isFile(), 'Unexpected dependency link: ' + file);
    hashes[path.relative(directory, file).split(path.sep).join('/')] = createHash('sha256').update(readFileSync(file)).digest('hex');
  }
  assert.deepEqual(hashes, distribution, 'Unreviewed picomatch distribution in ' + directory);
}

// Inventory package slots independently of package-lock. npm bundles can contain
// dependency copies of their own, and an npm alias can hide a package's real name.
export function inspectMatchers(root, workspaces = []) {
  root = realpathSync(root);
  const visited = new Set(), found = new Set(), expected = new Set();
  const owners = new Map();
  const sdkNames = ['@omnitron-dev/kb', '@omnitron-dev/lumen'];
  function scan(directory) {
    if (!existsSync(directory)) return;
    const real = realpathSync(directory);
    assert.ok(inside(root, real), 'Dependency link outside installation: ' + directory);
    if (visited.has(real)) return;
    visited.add(real);
    for (const entry of readdirSync(real, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
      const file = path.join(real, entry.name);
      if (entry.name.startsWith('@')) { scan(file); continue; }
      if (!existsSync(path.join(file, 'package.json'))) continue;
      const pkg = realpathSync(file);
      assert.ok(inside(root, pkg), 'Package outside installation: ' + file);
      const name = manifest(pkg).name;
      if (entry.name === 'picomatch') assert.equal(name, 'picomatch');
      if (name === 'picomatch') found.add(pkg);
      if (sdkNames.includes(name)) owners.set(pkg, name);
      scan(path.join(pkg, 'node_modules'));
    }
  }
  for (const directory of [root, ...workspaces]) scan(path.join(directory, 'node_modules'));
  // Each acceptance profile installs its qualified SDK archives as direct file
  // dependencies. A nested or aliased second copy needs its own qualification.
  const declared = manifest(root).dependencies ?? {};
  const declaredOwners = workspaces.length
    ? workspaces.filter(directory => sdkNames.includes(manifest(directory).name))
    : sdkNames.filter(name => Object.hasOwn(declared, name)).map(name => dependency(root, name));
  assert.deepEqual(new Set(owners.keys()), new Set(declaredOwners), 'Unexpected installed SDK matcher owner');


  function matchers(directory, names, owner) {
    for (const name of names) {
      directory = dependency(directory, name);
      if (owner) assert.ok(inside(path.join(owner, 'node_modules'), directory), 'Dependency outside SDK archive: ' + directory);
    }
    expected.add(directory);
  }
  function glob(owner, prefix, boundary) {
    matchers(owner, [...prefix, 'picomatch'], boundary);
    matchers(owner, [...prefix, 'fdir', 'picomatch'], boundary);
  }
  function vite(owner, boundary) {
    matchers(owner, ['vite', 'picomatch'], boundary);
    glob(owner, ['vite', 'tinyglobby'], boundary);
  }
  for (const [owner, name] of owners) {
    const boundary = workspaces.length ? undefined : owner;
    if (name === '@omnitron-dev/lumen') vite(owner, boundary);
    else glob(owner, ['ts-morph', '@ts-morph/common', 'tinyglobby'], boundary);
  }
  for (const directory of workspaces) {
    const pkg = manifest(directory);
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps.vite) vite(directory);
    if (deps.vitest) matchers(directory, ['vitest', 'picomatch']);
  }
  assert.deepEqual(found, expected, 'Unaccounted installed picomatch copies');
  for (const directory of found) verifyFiles(directory);
  return found;
}

// The private registry has no upstream audit service. Check the complete lock
// independently of the installed platform, then bind matcher paths to the
// reviewed on-disk distribution above. Send only npm package names and versions.
const isObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const isIntegrity = /^sha512-[A-Za-z0-9+/]{86}==$/;

export function auditInventory(root, manager) {
  const versions = new Map();
  function add(name, version) {
    assert.match(name, /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_][a-z0-9_.-]*$/i);
    assert.ok(typeof version === 'string' && semver.valid(version), 'Missing exact version for ' + name);
    if (name === 'picomatch') assert.equal(version, '4.0.7', 'Unreviewed matcher in lockfile');
    versions.set(name + '@' + version, { package: { ecosystem: 'npm', name }, version });
  }
  if (manager === 'pnpm') {
    // pnpm 12 locks the package manager and its dependencies in a separate document.
    const { parseAllDocuments } = createRequire(new URL('../../apps/omnitron/package.json', import.meta.url))('yaml');
    for (const doc of parseAllDocuments(readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8'))) {
      if (doc.errors.length) throw doc.errors[0];
      const data = doc.toJS();
      assert.ok(isObject(data?.packages) && Object.keys(data.packages).length, 'Missing pnpm inventory');
      for (const [key, pkg] of Object.entries(data.packages)) {
        const pos = key.lastIndexOf('@');
        assert.ok(pos > 0 && !pkg.resolution?.tarball && isIntegrity.test(pkg.resolution?.integrity), 'Unverified registry entry ' + key);
        add(key.slice(0, pos), key.slice(pos + 1));
      }
    }
  } else {
    assert.equal(manager, 'npm');
    const lock = read(path.join(root, 'package-lock.json'));
    assert.ok([2, 3].includes(lock.lockfileVersion) && isObject(lock.packages) && isObject(lock.packages['']), 'Missing npm inventory');
    for (const [slot, pkg] of Object.entries(lock.packages)) {
      if (!slot) continue;
      assert.ok(slot.startsWith('node_modules/') && !slot.split('/').includes('..') && !pkg.link, 'Invalid npm package slot');
      const name = pkg.name ?? slot.slice(slot.lastIndexOf('node_modules/') + 'node_modules/'.length);
      // checkPackageArchives supplies the exact local SDK archives and verifies their bytes.
      if (pkg.resolved?.startsWith('file:')) {
        assert.ok(name.startsWith('@omnitron-dev/') && /^file:(?:\.\/)?archives\/[^/]+\.tgz$/.test(pkg.resolved), 'Unexpected local dependency');
      } else if (!pkg.inBundle || pkg.resolved) {
        const target = new URL(pkg.resolved);
        assert.ok(target.origin === new URL(projectRegistry).origin && !target.username && !target.password &&
          isIntegrity.test(pkg.integrity), 'Unapproved npm archive for ' + name);
      }
      add(name, pkg.version);
    }
  }
  assert.ok(versions.size, 'Empty audit inventory');
  return [...versions.values()];
}

export async function auditDependencies(root, manager, { run = releaseCommand, signal, env, request = fetch } = {}) {
  root = realpathSync(root);
  assert.ok(manager === 'npm' || manager === 'pnpm');
  const options = { env, envMode: env ? 'replace' : undefined, signal, timeoutMs: 5 * 60_000, outputLimit: 8 * 1024 * 1024 };
  const workspace = manager === 'pnpm';
  const workspaces = workspace ? JSON.parse(await run(root, 'pnpm', ['list', '-r', '--depth', '-1', '--json'], options)).map(pkg => realpathSync(pkg.path)) : [];
  assert.ok(!workspace || workspaces.includes(root), 'Incomplete pnpm workspace inventory');
  const copies = inspectMatchers(root, workspaces);
  const versions = auditInventory(root, manager);
  assert.equal(versions.some(q => q.package.name === 'picomatch'), copies.size > 0, 'Lockfile and installed matchers differ');
  const findings = new Set();
  for (let first = 0; first < versions.length; first += 200) {
    signal?.throwIfAborted();
    const queries = versions.slice(first, first + 200);
    const timeout = AbortSignal.timeout(45_000);
    const response = await request('https://api.osv.dev/v1/querybatch', {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ queries }),
    });
    if (!response.ok) throw Error('OSV request failed with HTTP ' + response.status);
    const report = await response.json();
    assert.ok(isObject(report) && Array.isArray(report.results) && report.results.length === queries.length, 'Incomplete OSV response');
    for (const [i, result] of report.results.entries()) {
      assert.ok(isObject(result) && Object.keys(result).every(key => key === 'vulns') &&
        (!Object.hasOwn(result, 'vulns') || Array.isArray(result.vulns)), 'Invalid or paginated OSV response');
      for (const issue of result.vulns ?? []) {
        assert.ok(typeof issue?.id === 'string' && /^[a-z0-9_.-]+$/i.test(issue.id), 'Invalid OSV advisory ID');
        const q = queries[i];
        // The only accepted backport was verified file by file at every resolved location.
        if (issue.id === 'GHSA-fc5q-39xc-vjpf' && q.package.name === 'picomatch' && q.version === '4.0.7' && copies.size) continue;
        findings.add(q.package.name + '@' + q.version + ' ' + issue.id);
      }
    }
  }
  if (findings.size) throw Error('Unreviewed OSV findings\n' + [...findings].sort().join('\n'));
  console.log('OSV verified ' + versions.length + ' locked versions and ' + copies.size + ' reviewed picomatch distributions');
}
