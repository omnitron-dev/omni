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
