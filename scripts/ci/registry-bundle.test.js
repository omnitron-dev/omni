import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { releaseCommand } from '@xec-sh/ops/release';
import { prepareRegistryBundle, registryInputs } from '../../.xec/release/registry-bundle.js';
import { projectRegistry } from '../../.xec/release-registry.js';

const version = '12.21.0';
const manager = 'pnpm@' + version;
const tool = '@pnpm/exe.linux-x64@' + version;
const framework = '@omnitron-dev/omnitron@0.1.2';
const sri = value => 'sha512-' + createHash('sha512').update(value).digest('base64');
const pin = id => ({ resolution: { integrity: sri(id) } });
function documents() {
  return [
    { lockfileVersion: '9.0', importers: { '.': { packageManagerDependencies: { pnpm: { version } } } },
      packages: { [manager]: pin(manager), [tool]: pin(tool) } },
    { lockfileVersion: '9.0', packages: { [framework]: pin(framework), 'pkg@1.2.3': pin('pkg@1.2.3') },
      snapshots: { unused: { dependencies: { pkg: 'link:untrusted' } } }, overrides: { pkg: 'file:ignore' } },
  ];
}
const lockfile = docs => Buffer.from(docs.map(d => JSON.stringify(d)).join('\n---\n') + '\n');

test('projects exact pins, not executable workspace or resolver declarations', () => {
  const x = registryInputs(lockfile(documents()), manager, { minimumReleaseAgeExclude: ['pkg@1.2.2 || 1.2.3'] });
  assert.deepEqual(x.exclude, ['pkg@1.2.3']);
  assert.equal(x.archives.length, 1);
  assert.equal(x.native.integrity, sri(tool));
  assert.deepEqual(Object.keys(x.graph.packages), [framework, 'pkg@1.2.3']);
  assert.equal(x.native.name, '@pnpm/exe.linux-x64');
  assert.equal(JSON.stringify(x.graph).includes('untrusted'), false);
  assert.equal(x.graph.overrides, undefined);
  assert.equal(x.manifest.scripts, undefined);
});

test('rejects invalid package locations, digests and mixed manager versions before acquisition', () => {
  for (const change of [
    docs => { docs[1].packages[framework].resolution.tarball = 'https://other.invalid/a'; },
    docs => { docs[0].packages[tool].resolution.integrity = 'bad'; },
    docs => { docs[0].packages[framework] = pin('different'); },
    docs => { docs[1].packages['pkg@file:../pkg.tgz'] = pin('file'); },
    docs => { docs[1].packages['@group/../other@1.0.0'] = pin('url'); },
    docs => { docs[0].importers['.'].packageManagerDependencies.pnpm.version = '13.0.0'; },
  ]) {
    const docs = documents();
    change(docs);
    assert.throws(() => registryInputs(lockfile(docs), manager, {}));
  }
});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'registry-bundle-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const directory = path.join(project, 'demo');
  await fs.mkdir(directory, { recursive: true });
  const git = (...args) => releaseCommand(project, 'git', args);
  await git('init', '-q');
  await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ packageManager: manager, scripts: { install: 'must not run' } }));
  await fs.writeFile(path.join(directory, 'pnpm-workspace.yaml'), 'packages: ["."]\n');
  await fs.writeFile(path.join(directory, 'pnpm-lock.yaml'), lockfile(documents()));
  await fs.writeFile(path.join(directory, '.pnpmfile.cjs'), 'throw Error("no hooks");');
  await fs.writeFile(path.join(directory, '.npmrc'), 'registry=https://other.invalid/');
  await git('add', 'demo');
  await git('-c', 'user.email=tests@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'inputs');
  const values = { project, workspace: 'demo', revision: await git('rev-parse', 'HEAD'), frameworkCommit: 'b'.repeat(40),
    output: path.join(root, 'out'), managedRegistry: true };
  const reader = 'synthetic-ephemeral-test-only';
  let authFile;
  const adapter = {
    session: async (_, origin, role) => {
      assert.equal(role, 'reader');
      assert.equal(origin, projectRegistry);
      return reader;
    },
    download: async (p, file) => fs.writeFile(file, p.name + '@' + p.version),
    run: async (cwd, command, args, { env, envMode }) => {
      assert.equal(command, 'pnpm');
      assert.equal(envMode, 'replace');
      assert.deepEqual((await fs.readdir(cwd)).sort(), ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']);
      assert.equal(JSON.parse(await fs.readFile(path.join(cwd, 'package.json'))).scripts, undefined);
      assert.equal(JSON.stringify(env).includes(reader), false);
      if (args[0] === '--version') {
        assert.equal(env.NPM_CONFIG_USERCONFIG, undefined);
        return version;
      }
      for (const flag of ['--ignore-scripts', '--ignore-pnpmfile', '--frozen-lockfile']) assert.ok(args.includes(flag));
      authFile = env.NPM_CONFIG_USERCONFIG;
      assert.equal((await fs.stat(authFile)).mode & 0o777, 0o600);
      assert.equal(args[args.indexOf('--registry') + 1], projectRegistry);
    },
  };
  return { adapter, values, reader, auth: () => authFile };
}

test('nested workspace receipt covers the exact lock bytes and excludes the reader session', async t => {
  const { adapter, values, auth, reader } = await fixture(t);
  const result = await prepareRegistryBundle(values, adapter);
  const manifest = await fs.readFile(path.join(result.directory, 'bundle.json'));
  assert.equal(createHash('sha256').update(manifest).digest('hex'), result.sha256);
  assert.equal(JSON.parse(manifest).lockSha256, createHash('sha256').update(lockfile(documents())).digest('hex'));
  assert.equal(JSON.parse(manifest).workspace, values.workspace);
  assert.equal(manifest.toString().includes(reader), false);
  assert.deepEqual(await fs.readdir(values.output), ['bundle']);
  assert.ok(auth());
  await assert.rejects(fs.stat(auth()), { code: 'ENOENT' });
  await assert.rejects(prepareRegistryBundle(values, adapter), { code: 'EEXIST' });
  await fs.stat(result.directory);
});

test('dirty lock and failed reader cannot leave a candidate behind', async t => {
  const { adapter, values } = await fixture(t);
  let opened = false;
  adapter.session = async () => { opened = true; throw Error('HTTP 401'); };
  await assert.rejects(prepareRegistryBundle(values, adapter), /HTTP 401/);
  assert.ok(opened);
  await assert.rejects(fs.stat(values.output), { code: 'ENOENT' });
  opened = false;
  await fs.appendFile(path.join(values.project, values.workspace, 'pnpm-lock.yaml'), '\n');
  await assert.rejects(prepareRegistryBundle(values, adapter), /Changed input/);
  assert.equal(opened, false);
});

test('pnpm failure closes the temporary reader file and redacts child output', async t => {
  const { adapter, values, auth, reader } = await fixture(t);
  const run = adapter.run;
  adapter.run = async (...args) => {
    const answer = await run(...args);
    if (auth()) throw Object.assign(Error(reader), { stderr: 'ERR_PNPM_FETCH_401 ' + reader });
    return answer;
  };
  await assert.rejects(prepareRegistryBundle(values, adapter), { message: 'Registry prefetch failed (ERR_PNPM_FETCH_401)' });
  assert.ok(auth());
  await assert.rejects(fs.stat(auth()), { code: 'ENOENT' });
  await assert.rejects(fs.stat(values.output), { code: 'ENOENT' });
});

async function reuseFixture(t) {
  const { values, adapter } = await fixture(t);
  const prior = await prepareRegistryBundle(values, adapter);
  const root = await fs.realpath(prior.directory);
  await fs.writeFile(path.join(root, 'store', 'mark'), 'original');
  const git = (...args) => releaseCommand(values.project, 'git', args);
  const change = async (file, content) => {
    const target = path.join(values.project, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
    await git('add', file);
    await git('-c', 'user.email=tests@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'candidate');
    return git('rev-parse', 'HEAD');
  };
  const next = { ...values, revision: await change('demo/index.ts', 'export const value = 1;'),
    output: values.output + '-next', reuseDirectory: root, reuseSha256: prior.sha256 };
  const reject = () => assert.fail('No registry access allowed during offline reuse');
  const offline = { session: reject, download: reject, run: async (cwd, cmd, args, options) => {
    assert.equal(cmd, 'pnpm');
    assert.equal(options.envMode, 'replace');
    assert.equal(options.env.NPM_CONFIG_USERCONFIG, undefined);
    assert.equal(options.env.COREPACK_ENABLE_NETWORK, '0');
    if (args[0] === '--version') return version;
    for (const flag of ['--offline', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile', '--verify-store-integrity'])
      assert.ok(args.includes(flag));
    const store = args[args.indexOf('--store-dir') + 1];
    assert.equal(store, path.join(next.output, 'pending/store'));
    assert.equal(await fs.readFile(path.join(store, 'mark'), 'utf8'), 'original');
    await fs.writeFile(path.join(store, 'mark'), 'changed');
  } };
  return { prior, root, values, next, offline, change };
}

test('offline reuse binds a new receipt to unchanged inputs without modifying the old store or requesting a reader', async t => {
  const { values, prior, root, next, offline } = await reuseFixture(t);
  const receipt = dir => fs.readFile(path.join(dir, 'bundle.json'));
  const previous = await receipt(root);
  const result = await prepareRegistryBundle(next, offline);
  assert.deepEqual(result.reusedFrom, { projectCommit: values.revision, sha256: prior.sha256 });
  assert.notEqual(result.sha256, prior.sha256);
  const bytes = await receipt(result.directory);
  assert.equal(result.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(JSON.parse(bytes), { ...JSON.parse(previous), projectCommit: next.revision });
  assert.deepEqual(await receipt(root), previous);
  assert.equal(await fs.readFile(path.join(root, 'store/mark'), 'utf8'), 'original');
  assert.equal(await fs.readFile(path.join(result.directory, 'store/mark'), 'utf8'), 'changed');
});

function objectName(data, executable = false) {
  const hash = createHash('sha512').update(data).digest('hex');
  return 'store/v11/files/' + hash.slice(0, 2) + '/' + hash.slice(2) + (executable ? '-exec' : '');
}

test('pnpm staging links, local clone caches and prior policy decisions stay behind on reuse', async t => {
  const { next, root, offline } = await reuseFixture(t);
  const stale = ['store/v11/projects/old', 'store/v11/dir-clone-cache/old', 'cache/pnpm/lockfile-verified.jsonl'];
  const kept = [objectName('data'), 'cache/pnpm/v12/metadata'];
  for (const file of [...stale, ...kept])
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
  const oldProject = path.join(root, stale[0]);
  await fs.symlink(path.join(root, '../deleted-stage'), oldProject);
  for (const file of [...stale.slice(1), ...kept])
    await fs.writeFile(path.join(root, file), 'data');
  const { directory } = await prepareRegistryBundle(next, offline);
  for (const file of stale)
    await assert.rejects(fs.lstat(path.join(directory, file)), { code: 'ENOENT' });
  for (const file of kept)
    assert.equal(await fs.readFile(path.join(directory, file), 'utf8'), 'data');
  assert.equal((await fs.lstat(oldProject)).isSymbolicLink(), true);
});

test('private pnpm objects support empty files and executables without sharing writes', async t => {
  const { next, root, offline } = await reuseFixture(t);
  const blobs = ['', 'executable', 'x'.repeat(1024 * 1024 + 1)];
  const entries = blobs.map((data, i) => objectName(data, i === 1));
  for (const [index, file] of entries.entries()) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), blobs[index], { mode: index === 1 ? 0o755 : 0o644 });
  }
  const { directory } = await prepareRegistryBundle(next, offline);
  for (const [index, file] of entries.entries()) {
    const dest = path.join(directory, file);
    assert.equal((await fs.stat(dest)).nlink, 1);
    if (index === 1) assert.ok((await fs.stat(dest)).mode & 0o100);
    assert.equal(await fs.readFile(dest, 'utf8'), blobs[index]);
    await fs.writeFile(dest, 'private');
    assert.equal(await fs.readFile(path.join(root, file), 'utf8'), blobs[index]);
  }
});

test('offline reuse refuses an equal-size content change with the old timestamp and refuses links', async t => {
  const { next, root, offline } = await reuseFixture(t);
  const blob = path.join(root, objectName('data'));
  await fs.mkdir(path.dirname(blob), { recursive: true });
  await fs.writeFile(blob, 'data');
  const old = await fs.stat(blob);
  await fs.writeFile(blob, 'edit');
  await fs.utimes(blob, old.atime, old.mtime);
  let installs = 0;
  const run = async (...args) => {
    if (args[2][0] === 'install') installs++;
    return offline.run(...args);
  };
  await assert.rejects(prepareRegistryBundle(next, { ...offline, run }), /content differs from its digest/);
  await fs.unlink(blob);
  await fs.symlink(path.join(root, 'pnpm.tgz'), blob);
  await assert.rejects(prepareRegistryBundle(next, { ...offline, run }), /Invalid pnpm content object/);
  assert.equal(installs, 0);
  await assert.rejects(fs.stat(next.output), { code: 'ENOENT' });
});

test('reuse rejects a missing pin, mismatched SDK, stale tool, wrong target and altered receipt', async t => {
  const { root, next, offline } = await reuseFixture(t);
  for (const fields of [{ reuseSha256: undefined }, { reuseDirectory: undefined }, { reuseSha256: '0'.repeat(64) },
    { frameworkCommit: 'a'.repeat(40) }, { output: path.join(root, 'nested') }])
    await assert.rejects(prepareRegistryBundle({ ...next, ...fields }, offline));
  await assert.rejects(prepareRegistryBundle(next, { ...offline, run: async () => '12.20.0' }), /pinned pnpm/);
  const file = path.join(root, 'bundle.json');
  const parsed = JSON.parse(await fs.readFile(file));
  for (const fields of [{ arch: 'arm64' }, { platform: 'darwin' }, { workspace: '.' }, { pnpm: '12.22.0' },
    { archives: [] }, { protocol: 'toolchain-1' }]) {
    const changed = JSON.stringify({ ...parsed, ...fields });
    await fs.writeFile(file, changed);
    await assert.rejects(prepareRegistryBundle({ ...next, reuseSha256: createHash('sha256').update(changed).digest('hex') },
      offline), /Prior bundle inputs differ/);
  }
  await assert.rejects(fs.stat(next.output), { code: 'ENOENT' });
});

test('reuse rejects changed workspace policy, hooks, patches or nested manifests even with the original lock', async t => {
  const { next, change, offline } = await reuseFixture(t);
  for (const [file, content] of [['demo/pnpm-workspace.yaml', 'packages: [".", "lib"]\n'],
    ['demo/.pnpmfile.cjs', 'export default {};'], ['demo/.npmrc', 'offline=true'],
    ['demo/patches/lib.patch', 'changed'], ['demo/lib/package.json', '{}']]) {
    const pathToFile = path.join(next.project, file);
    const previous = await fs.readFile(pathToFile).catch(() => null);
    const revision = await change(file, content);
    await assert.rejects(prepareRegistryBundle({ ...next, revision }, offline), /Dependency inputs changed/);
    if (previous) await change(file, previous);
    else {
      const git = (...args) => releaseCommand(next.project, 'git', args);
      await git('rm', '--', file);
      await git('-c', 'user.email=tests@example.invalid', '-c', 'user.name=Test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'restore');
    }
  }
  await assert.rejects(fs.stat(next.output), { code: 'ENOENT' });
});

test('reuse rejects uncommitted resolver inputs before and during the offline pass', async t => {
  const { next, offline } = await reuseFixture(t);
  const policy = path.join(next.project, 'demo/.npmrc');
  const original = await fs.readFile(policy);
  await fs.appendFile(policy, 'offline=true\n');
  await assert.rejects(prepareRegistryBundle(next, offline), /changed in checkout/);
  await fs.writeFile(policy, original);
  const run = async (...args) => {
    const answer = await offline.run(...args);
    if (args[2][0] === 'install') await fs.writeFile(path.join(next.project, '.pnpmfile.cjs'), 'throw Error()');
    return answer;
  };
  await assert.rejects(prepareRegistryBundle(next, { ...offline, run }), /changed in checkout/);
  await assert.rejects(fs.stat(next.output), { code: 'ENOENT' });
});

test('reuse requires the previous commit in the target history and a private physical source', async t => {
  const { next, root, values, change, offline } = await reuseFixture(t);
  await fs.chmod(root, 0o755);
  await assert.rejects(prepareRegistryBundle(next, offline), /private registry bundle/);
  await fs.chmod(root, 0o700);
  await fs.symlink(root, root + '-link');
  await assert.rejects(prepareRegistryBundle({ ...next, reuseDirectory: root + '-link' }, offline), /physical prior bundle/);
  const git = (...args) => releaseCommand(values.project, 'git', args);
  await git('checkout', '-q', '--orphan', 'different');
  const revision = await change('demo/index.ts', 'export const value = 3;');
  let started = false;
  await assert.rejects(prepareRegistryBundle({ ...next, revision }, { ...offline,
    run: async () => { started = true; return version; } }));
  assert.equal(started, false);
  await assert.rejects(fs.stat(next.output), { code: 'ENOENT' });
});

test('offline reuse checks both archive sets and fails closed when the store is incomplete or linked', async t => {
  const { root, next, offline } = await reuseFixture(t);
  const sdk = path.join(root, 'archives', (await fs.readdir(path.join(root, 'archives')))[0]);
  await fs.writeFile(sdk + '.extra', 'unexpected');
  await assert.rejects(prepareRegistryBundle(next, offline), /Unexpected SDK archive inventory/);
  await fs.unlink(sdk + '.extra');
  for (const file of [sdk, path.join(root, 'pnpm.tgz')]) {
    const bytes = await fs.readFile(file);
    await fs.writeFile(file, 'wrong');
    await assert.rejects(prepareRegistryBundle(next, offline), /archive differs/);
    await fs.writeFile(file, bytes);
  }
  const run = async (...args) => {
    if (args[2][0] === '--version') return version;
    throw Object.assign(Error('private data'), { stderr: 'ERR_PNPM_NO_OFFLINE_TARBALL' });
  };
  await assert.rejects(prepareRegistryBundle(next, { ...offline, run }), { message: 'Registry prefetch failed (ERR_PNPM_NO_OFFLINE_TARBALL)' });
  await fs.symlink(sdk, path.join(root, 'store/bad'));
  await assert.rejects(prepareRegistryBundle(next, offline), /Unexpected link/);
  await assert.rejects(fs.stat(next.output), { code: 'ENOENT' });
});

test('reuse rechecks both the published bytes and the committed calculation inputs after offline install', async t => {
  const { next, offline } = await reuseFixture(t);
  for (const file of [path.join(next.output, 'pending/pnpm.tgz'), path.join(next.project, 'demo/pnpm-workspace.yaml')]) {
    const run = async (...args) => {
      const answer = await offline.run(...args);
      if (args[2][0] === 'install') await fs.appendFile(file, '\n');
      return answer;
    };
    await assert.rejects(prepareRegistryBundle(next, { ...offline, run }), /archive differs|Changed input/);
    await assert.rejects(fs.stat(next.output), { code: 'ENOENT' });
  }
});

test('bootstrap uses its own protocol and only local framework sources', async t => {
  const docs = documents();
  delete docs[1].packages[framework];
  assert.throws(() => registryInputs(lockfile(docs), manager, {}), /No registry framework/);
  assert.throws(() => registryInputs(lockfile(documents()), manager, {}, true), /local workspace/);
  const own = registryInputs(lockfile(docs), manager, {}, true);
  assert.deepEqual(Object.keys(own.graph.packages), ['pkg@1.2.3']);
  assert.equal(own.native.integrity, sri(tool));
  const { adapter, values } = await fixture(t);
  await assert.rejects(prepareRegistryBundle({ ...values, bootstrap: true }, adapter), /exact framework checkout/);
});

test('controller never requests foreign binaries as Linux install targets', () => {
  const docs = documents();
  for (const [id, filters] of [
    ['native@1.2.3', { os: ['linux'], cpu: ['x64'], libc: ['glibc'] }],
    ['foreign@1.2.3', { os: ['darwin'] }],
    ['other@1.2.3', { cpu: ['arm64'] }],
    ['musl@1.2.3', { libc: ['musl'] }],
    ['excluded@1.2.3', { os: ['!linux'] }],
  ]) docs[1].packages[id] = { ...pin(id), ...filters };
  const input = registryInputs(lockfile(docs), manager, {});
  assert.deepEqual(input.unneeded.map(p => p.id), ['foreign@1.2.3', 'other@1.2.3', 'excluded@1.2.3']);
  assert.equal(input.graph.packages['musl@1.2.3'].resolution.integrity, sri('musl@1.2.3'));
  assert.equal(Object.keys(input.graph.packages).length, 7);
});
