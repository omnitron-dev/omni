import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { artifactIntegrity, releaseCommand } from '@xec-sh/ops/release';
import { checkPackageArchives } from '../../.xec/release/packages.js';
import { command as packagesCommand } from '../../.xec/commands/check-packages.js';
import { command as buildCommand } from '../../.xec/commands/release-build.js';
import { command as reproduceCommand } from '../../.xec/commands/reproduce.js';

// macOS tar can add AppleDouble files outside the npm package/ tree.
const packFixture = (cwd, file) => releaseCommand(cwd, 'tar', ['-czf', file, 'package'], { env: { COPYFILE_DISABLE: '1' } });

test('release recipe commands use native strict argument schemas and generated help', async () => {
  const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
  for (const [register, name, invalid] of [
    [packagesCommand, 'check-packages', ['--archives', 'batch.json', '--revision', 'a'.repeat(40)]],
    [packagesCommand, 'check-packages', ['--qualification', 'build', '--revision', 'a'.repeat(40)]],
    [packagesCommand, 'check-packages', ['--archives', 'batch.json', '--qualification', 'build']],
    [buildCommand, 'release-build', ['--source', '/unused']],
    [reproduceCommand, 'reproduce', ['--revision']],
  ]) {
    const output = [];
    const program = () => {
      const cli = new Command().exitOverride().configureOutput({ writeOut: text => output.push(text), writeErr() {} });
      register(cli);
      return cli;
    };
    await assert.rejects(program().parseAsync([name, '--help'], { from: 'user' }), error => error.code === 'commander.helpDisplayed');
    assert.match(output.join(''), new RegExp('Usage:.*' + name));
    for (const args of [['--unknown'], invalid])
      await assert.rejects(program().parseAsync([name, ...args], { from: 'user' }), error => error.code?.startsWith('commander.'));
  }
});

async function fixture(t, exported = './index.js', packedFields = {}, nativeBuild = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'release-archive-check-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const metadata = { name: '@fixture/archive', version: '1.0.0', type: 'module', main: exported };
  await fs.mkdir(path.join(root, 'packages/example'), { recursive: true });
  await fs.mkdir(path.join(root, 'apps'));
  await fs.mkdir(path.join(root, 'package'));
  await fs.writeFile(path.join(root, 'packages/example/package.json'), JSON.stringify(metadata));
  await fs.writeFile(path.join(root, 'package/package.json'), JSON.stringify({ ...metadata, ...packedFields }));
  if (nativeBuild) await fs.writeFile(path.join(root, 'package/binding.gyp'), '{"targets":[]}');
  await fs.writeFile(path.join(root, 'package/index.js'), 'export const accepted = true;\n');
  const file = path.join(root, 'example.tgz');
  await packFixture(root, file);
  const bytes = await fs.readFile(file);
  return { root, bytes, artifact: { name: metadata.name, version: metadata.version, file, integrity: artifactIntegrity(bytes) } };
}

test('consumer export inspection reads the supplied real archive and never repacks the workspace', async t => {
  const { root, bytes, artifact } = await fixture(t);
  const commands = [];
  await checkPackageArchives(root, [artifact], { run(cwd, executable, args, options) {
    commands.push([executable, ...args]);
    assert.equal(executable, 'tar', 'export inspection must not build, install or pack');
    return releaseCommand(cwd, executable, args, options);
  } });
  assert.ok(commands.length > 0);
  assert.deepEqual(await fs.readFile(artifact.file), bytes);
});

test('Lumen must leave Vite’s platform-specific Windows dependency to the consumer', async t => {
  const { root, artifact } = await fixture(t);
  const name = '@omnitron-dev/lumen';
  for (const folder of ['packages/example', 'package']) {
    const file = path.join(root, folder, 'package.json');
    const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
    await fs.writeFile(file, JSON.stringify({ ...manifest, name }));
  }
  const native = path.join(root, 'package/node_modules/vite/node_modules/napi-windows-process-start-time');
  await fs.mkdir(native, { recursive: true });
  await fs.writeFile(path.join(native, 'index.js'), 'export {};\n');
  await packFixture(root, artifact.file);
  const integrity = artifactIntegrity(await fs.readFile(artifact.file));
  await assert.rejects(checkPackageArchives(root, [{ ...artifact, name, integrity }]), /Platform-specific dependencies/);
});

test('archive acceptance resolves maps inside bundled dependencies only from the pinned tarball', async t => {
  const { root, artifact } = await fixture(t);
  const relative = 'node_modules/@fixture/dependency';
  const dependency = path.join(root, 'package', relative);
  await fs.mkdir(path.join(dependency, 'dist'), { recursive: true });
  await fs.writeFile(path.join(dependency, 'dist/worker.js'), 'export {};\n//# sourceMappingURL=worker.js.map\n');
  await fs.writeFile(path.join(dependency, 'dist/worker.js.map'), JSON.stringify({
    version: 3, file: 'worker.js', sources: ['../worker.ts'], names: [], mappings: 'AAAA',
  }));
  const check = async () => {
    await packFixture(root, artifact.file);
    const integrity = artifactIntegrity(await fs.readFile(artifact.file));
    await checkPackageArchives(root, [{ ...artifact, integrity }]);
  };
  // Neither the package root nor a workspace dependency can supply this file.
  await fs.writeFile(path.join(root, 'package/worker.ts'), 'export {};\n');
  const local = path.join(root, 'packages/example', relative);
  await fs.mkdir(local, { recursive: true });
  await fs.writeFile(path.join(local, 'worker.ts'), 'export {};\n');
  await assert.rejects(check(), /@fixture\/archive@1\.0\.0: node_modules\/@fixture\/dependency\/dist\/worker\.js\.map: missing source/);
  await fs.writeFile(path.join(dependency, 'worker.ts'), 'export {};\n');
  await check();
});

test('Prism archive keeps utilities server-safe and React entry points client-only', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-boundaries-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'packages/prism');
  await fs.mkdir(path.join(source, 'test/runtime'), { recursive: true });
  await fs.mkdir(path.join(root, 'apps'));
  const { name, version, exports: declared } = JSON.parse(
    await fs.readFile(new URL('../../packages/prism/package.json', import.meta.url), 'utf8'));
  const server = ['./http', './update-monitor', './utils/format-crypto', './cli'];
  const client = ['.', './core/ltr'];
  const entries = [...server, ...client];
  const exports = Object.fromEntries(entries.map(key => [key, declared[key].import]));
  const metadata = JSON.stringify({ name, version, type: 'module', exports });
  await fs.writeFile(path.join(source, 'package.json'), metadata);
  await fs.writeFile(path.join(source, 'test/runtime/bundle-consumer.mjs'), `
    import { pathToFileURL } from 'node:url';
    for (const file of ${JSON.stringify(Object.values(exports))})
      await import(new URL(file, pathToFileURL(process.argv[2] + '/')));
  `);
  const file = path.join(root, 'prism.tgz');
  async function check(clientEntries) {
    for (const key of entries) {
      const target = path.join(root, 'package', exports[key]);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, (clientEntries.includes(key) ? "'use client';\n" : '') + 'export const value = 1;\n');
    }
    await fs.writeFile(path.join(root, 'package/package.json'), metadata);
    await packFixture(root, file);
    await checkPackageArchives(root, [{ name, version, file, integrity: artifactIntegrity(await fs.readFile(file)) }]);
  }
  await check(client);
  await assert.rejects(check(server), error => {
    assert.deepEqual(error.message.split('\n'), entries.map(key =>
      name + key.slice(1) + ': incorrect React boundary in ' + exports[key]));
    return true;
  });
});

test('Prism imports its entire SDK chain from verified archives even when visited first', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'prism-archive-check-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'apps'));
  const chain = [
    ['a-prism', 'prism', 'common', "'use client';\nimport { value } from '@omnitron-dev/common'; export const result = 'prism/' + value;"],
    ['b-common', 'common', 'grand', "import { leaf } from '@omnitron-dev/grand'; export const value = 'common/' + leaf;"],
    ['c-grand', 'grand', null, "export const leaf = 'archive-only';"],
  ];
  const artifacts = [];
  for (const [folder, name, dependency, entry] of chain) {
    const source = path.join(root, 'packages', folder);
    const stage = path.join(root, name);
    const manifest = { name: '@omnitron-dev/' + name, version: '1.0.0', type: 'module' };
    const dependencies = spec => dependency ? { ['@omnitron-dev/' + dependency]: spec } : {};
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'package.json'), JSON.stringify({
      ...manifest, exports: { '.': './dist/index.js' }, dependencies: dependencies('workspace:*'),
    }));
    // Both hoisted and package-local links target unbuilt workspaces.
    for (const base of [root, ...chain.map(([directory]) => path.join(root, 'packages', directory))]) {
      const scope = path.join(base, 'node_modules/@omnitron-dev');
      await fs.mkdir(scope, { recursive: true });
      await fs.symlink(source, path.join(scope, name), 'dir');
    }
    await fs.mkdir(path.join(stage, 'package'), { recursive: true });
    await fs.writeFile(path.join(stage, 'package/package.json'), JSON.stringify({
      ...manifest, exports: { '.': './index.js' }, dependencies: dependencies('1.0.0'),
    }));
    await fs.writeFile(path.join(stage, 'package/index.js'), entry + '\n');
    const file = path.join(root, name + '.tgz');
    await packFixture(stage, file);
    artifacts.push({ name: manifest.name, version: manifest.version, file, integrity: artifactIntegrity(await fs.readFile(file)) });
  }
  const script = path.join(root, 'packages/a-prism/test/runtime/bundle-consumer.mjs');
  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.writeFile(script, `
    import { readFile } from 'node:fs/promises';
    import { pathToFileURL } from 'node:url';
    const base = pathToFileURL(process.argv[2] + '/');
    const manifest = JSON.parse(await readFile(new URL('package.json', base), 'utf8'));
    const { result } = await import(new URL(manifest.exports['.'], base));
    process.stdout.write(result);
  `);
  const observations = [];
  const run = async (cwd, executable, args, options) => {
    if (executable !== 'tar') {
      assert.equal(executable, process.execPath);
      assert.equal(args[0], script);
    }
    const output = await releaseCommand(cwd, executable, args, options);
    if (executable === process.execPath) observations.push(output);
    return output;
  };
  await checkPackageArchives(root, artifacts, { run });
  assert.deepEqual(observations, ['prism/common/archive-only']);
  const [prism, common, grand] = artifacts;
  await assert.rejects(checkPackageArchives(root, [prism, common, { ...grand, integrity: prism.integrity }], { run }),
    /archive changed/);
  // A valid tarball and digest still cannot satisfy a different transitive version.
  const metadata = path.join(root, 'common/package/package.json');
  const mismatched = JSON.parse(await fs.readFile(metadata, 'utf8'));
  mismatched.dependencies[grand.name] = '2.0.0';
  await fs.writeFile(metadata, JSON.stringify(mismatched));
  await packFixture(path.join(root, 'common'), common.file);
  const integrity = artifactIntegrity(await fs.readFile(common.file));
  await assert.rejects(checkPackageArchives(root, [prism, { ...common, integrity }, grand], { run }),
    /mismatched Prism SDK archive: @omnitron-dev\/grand/);
  assert.equal(observations.length, 1, 'an invalid transitive archive must fail before the Prism consumer starts');
});

test('changed bytes, missing exports and different inventories are rejected without substituting a fresh pack', async t => {
  const valid = await fixture(t);
  await fs.appendFile(valid.artifact.file, 'changed');
  await assert.rejects(checkPackageArchives(valid.root, [valid.artifact]), /archive changed/);
  const missing = await fixture(t, './missing.js');
  await assert.rejects(checkPackageArchives(missing.root, [missing.artifact]), /no exported entry/);
  const foreign = await fixture(t);
  await assert.rejects(checkPackageArchives(foreign.root, [{ ...foreign.artifact, version: '2.0.0' }]), /inventory differs/);
  await assert.rejects(checkPackageArchives(foreign.root, [foreign.artifact, foreign.artifact]), /Duplicate archive/);
});

test('archive acceptance checks for npm install hooks before starting a consumer', async t => {
  for (const [fields, native, reason] of [
    [{ scripts: { postinstall: 'echo fixture' } }, false, 'postinstall'],
    [{ scripts: { prepare: 'echo fixture' } }, false, 'prepare'],
    [{}, true, 'binding.gyp'],
  ]) {
    const { root, artifact } = await fixture(t, './index.js', fields, native);
    await assert.rejects(checkPackageArchives(root, [artifact]), error =>
      error.message.includes('npm installation hook') && error.message.includes(reason));
  }
  const inert = await fixture(t, './index.js', { gypfile: false, scripts: { test: 'echo fixture' } }, true);
  await checkPackageArchives(inert.root, [inert.artifact]);
});

test('pnpm packs exactly the declared Omnitron runtime data and CLI helpers, including SDK workers', async t => {
  const { root } = await fixture(t);
  const project = path.join(root, 'packages/example');
  const cli = JSON.parse(await fs.readFile(new URL('../../apps/omnitron/package.json', import.meta.url), 'utf8'));
  const metadata = { name: cli.name, version: '1.0.0', files: cli.files, main: './index.js' };
  await fs.writeFile(path.join(project, 'package.json'), JSON.stringify(metadata));
  await fs.writeFile(path.join(project, 'index.js'), 'export {};');
  const runtime = cli.files.filter(file => /^(data|bin)\//.test(file));
  assert.ok(runtime.includes('data/images/minio/Dockerfile'));
  assert.ok(runtime.includes('bin/sdk-image.js'));
  for (const file of [...runtime, 'bin/local.js', 'data/storage/example.sqlite', 'data/operations/local.env', 'data/operations/__pycache__/worker.pyc']) {
    await fs.mkdir(path.dirname(path.join(project, file)), { recursive: true });
    await fs.writeFile(path.join(project, file), 'synthetic fixture\n');
  }
  await releaseCommand(project, 'pnpm', ['pack', '--pack-destination', root]);
  const tarball = (await fs.readdir(root)).find(name => name.endsWith('.tgz') && name !== 'example.tgz');
  assert.ok(tarball);
  const file = path.join(root, tarball);
  const listing = (await releaseCommand(root, 'tar', ['-tzf', file])).split(/\r?\n/);
  assert.deepEqual(listing.filter(name => /^package\/(data|bin)\//.test(name) && !name.endsWith('/')).sort(),
    runtime.map(name => 'package/' + name).sort());
  const verify = async () => checkPackageArchives(root, [{ name: cli.name, version: metadata.version, file,
    integrity: artifactIntegrity(await fs.readFile(file)) }]);
  await verify();

  await releaseCommand(root, 'tar', ['-xzf', file, '-C', root]);
  // Worker URLs are not part of exports or the npm bin entry point.
  const worker = path.join(root, 'package/bin/sdk-image.js');
  await fs.unlink(worker);
  await packFixture(root, file);
  await assert.rejects(verify(), /bin\/sdk-image\.js/);
  await fs.copyFile(path.join(project, 'bin/sdk-image.js'), worker);
  const extra = path.join(root, 'package/bin/local.js');
  await fs.writeFile(extra, 'synthetic');
  await packFixture(root, file);
  await assert.rejects(verify(), /bin\/local\.js/);
  await fs.unlink(extra);
  const unwanted = 'package/data/storage/example.sqlite';
  await fs.mkdir(path.dirname(path.join(root, unwanted)), { recursive: true });
  await fs.writeFile(path.join(root, unwanted), 'synthetic');
  await packFixture(root, file);
  await assert.rejects(verify(), /individually declared runtime files/);
});
