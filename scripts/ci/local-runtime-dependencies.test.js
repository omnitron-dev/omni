import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { releaseCommand } from '@xec-sh/ops/release';
import { withLocalDependencies } from '../../.xec/local-runtime-dependencies.js';
import { withLocalRuntime } from '../../.xec/local-runtime.js';
import { runtimeArtifactDigest, verifyRuntimeArtifact } from '../../apps/omnitron/src/shared/runtime-artifact.ts';

const supported = { skip: !['darwin', 'linux'].includes(process.platform) };
const missing = async file => assert.rejects(fs.lstat(file), { code: 'ENOENT' });
const json = value => JSON.stringify(value, null, 2);

async function fixture(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'local-runtime-dependencies-')));
  t.after(() => fs.rm(base, { force: true, recursive: true }));
  const tool = path.join(base, 'pnpm');
  await fs.writeFile(tool, 'local-test-binary', { mode: 0o700 });
  const env = { HOME: base, PATH: base, pnpm_config_offline: 'true' };
  const pkg = { name: 'workspace', packageManager: 'pnpm@12.16.1' };
  const files = { 'package.json': json(pkg), 'pnpm-workspace.yaml': 'nodeLinker: hoisted\npackages:\n  - apps/*\n',
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n", 'apps/cli/package.json': '{"name":"cli"}', 'patches/fix.patch': 'a' };
  const events = [];
  const modules = path.join(base, '.runtime-dependencies-v1', '0');
  const options = { installs: 0, files, env, tool, pkg, modules, events };
  options.prepare = async (build = async () => {}, signal = new AbortController().signal) => {
    const stage = path.join(base, randomUUID());
    const source = path.join(stage, 'source');
    for (const [name, bytes] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(source, name)), { recursive: true });
      await fs.writeFile(path.join(source, name), bytes);
    }
    await fs.writeFile(path.join(source, 'revision.txt'), stage);
    const command = async (cwd, exe, args) => {
      if (exe === 'git') {
        assert.equal(args[0], 'ls-files');
        return Object.keys(files).join('\0') + '\0';
      }
      assert.equal(exe, 'pnpm');
      if (args[0] === '--version') return '12.16.1';
      assert.deepEqual(args, ['install', '--frozen-lockfile']);
      options.installs++;
      const graph = path.join(cwd, 'node_modules');
      await missing(graph);
      await fs.mkdir(graph);
      await fs.writeFile(path.join(graph, 'lib.js'), 'abcd');
      await fs.link(path.join(graph, 'lib.js'), path.join(graph, 'binary'));
      await fs.symlink('../apps/cli', path.join(graph, 'cli'));
      if (options.binTarget) {
        await fs.mkdir(path.join(graph, '.bin'));
        await fs.symlink(options.binTarget, path.join(graph, '.bin/cli'));
      }
      if (options.redirectDist) await fs.symlink(base, path.join(cwd, 'apps/cli/dist'));
      await fs.writeFile(path.join(graph, '.pnpm-workspace-state-v1.json'), cwd);
      await fs.mkdir(path.join(cwd, 'apps/cli/node_modules'));
      await fs.writeFile(path.join(cwd, 'apps/cli/node_modules/native'), 'native');
    };
    return withLocalDependencies({ stage, base, env: { ...env }, command, signal, progress: text => events.push(text) }, async cwd => {
      const graph = path.join(cwd, 'node_modules');
      assert.equal(await fs.readFile(path.join(cwd, 'revision.txt'), 'utf8'), stage);
      assert.equal(await fs.readFile(path.join(graph, '.pnpm-workspace-state-v1.json'), 'utf8'), cwd);
      assert.equal(await fs.readFile(path.join(graph, 'lib.js'), 'utf8'), 'abcd');
      assert.equal(await fs.realpath(path.join(graph, 'cli')), path.join(cwd, 'apps/cli'));
      assert.equal(await fs.readFile(path.join(cwd, 'apps/cli/node_modules/native'), 'utf8'), 'native');
      return build(cwd, graph);
    });
  };
  return options;
}

test('new sources get only previously sealed dependencies, including private package links and pnpm state', supported, async t => {
  const f = await fixture(t);
  const first = await f.prepare(async (cwd, graph) => {
    await fs.mkdir(path.join(graph, '.pnpm-task-run-state-v1'));
    await fs.mkdir(path.join(cwd, 'apps/cli/node_modules/.tmp'));
    await fs.writeFile(path.join(graph, '.pnpm-workspace-state-v1.json'), 'changed after pnpm exec');
    await fs.writeFile(path.join(cwd, 'untracked'), 'not reusable');
    return cwd;
  });
  await f.prepare(async (cwd, graph) => {
    assert.equal(cwd, first);
    await missing(path.join(cwd, 'untracked'));
    await missing(path.join(graph, '.pnpm-task-run-state-v1'));
    await missing(path.join(cwd, 'apps/cli/node_modules/.tmp'));
  });
  assert.equal(f.installs, 1);
  assert.ok(f.events.some(x => x.includes('Reusing verified locked dependencies')));
});

async function cliFixture(t) {
  const f = await fixture(t);
  f.files['apps/cli/package.json'] = json({ name: 'cli', bin: { cli: './dist/cli.js' } });
  f.binTarget = '../../apps/cli/dist/cli.js';
  return f;
}

test('a declared workspace bin can point to a clean checkout’s still missing dist on every hit', supported, async t => {
  const f = await cliFixture(t);
  for (const revision of ['first', 'second']) {
    await f.prepare(async (cwd, graph) => {
      const link = path.join(graph, '.bin/cli');
      const dist = path.join(cwd, 'apps/cli/dist');
      assert.equal(await fs.readlink(link), f.binTarget);
      await missing(dist);
      await assert.rejects(fs.stat(link), { code: 'ENOENT' });
      await fs.mkdir(dist);
      await fs.writeFile(path.join(dist, 'cli.js'), revision, { mode: 0o755 });
      assert.equal(await fs.readFile(link, 'utf8'), revision);
    });
  }
  assert.equal(f.installs, 1);
  assert.ok(f.events.some(x => x.includes('Reusing verified locked dependencies')));
});

test('a workspace bin declaration cannot authorize another missing target', supported, async t => {
  const f = await cliFixture(t);
  f.binTarget = '../../apps/cli/dist/other.js';
  await f.prepare();
  await f.prepare();
  assert.equal(f.installs, 2);
});

test('a missing workspace bin cannot traverse an intermediate symlink', supported, async t => {
  const f = await cliFixture(t);
  f.redirectDist = true;
  await f.prepare();
  await f.prepare();
  assert.equal(f.installs, 2);
});

test('any lockfile, manifest, policy, patch, tool, environment or config change invalidates the slot', supported, async t => {
  const f = await fixture(t);
  await f.prepare();
  for (const name of Object.keys(f.files)) {
    f.files[name] += ' ';
    await f.prepare();
  }
  f.env.pnpm_config_offline = 'false';
  await f.prepare();
  await fs.appendFile(f.tool, 'updated');
  await f.prepare();
  await fs.writeFile(path.join(f.env.HOME, '.npmrc'), 'ignore-scripts=true');
  await f.prepare();
  assert.equal(f.installs, Object.keys(f.files).length + 4);
  await f.prepare();
  assert.equal(f.installs, Object.keys(f.files).length + 4);
});

test('an install hook or file dependency cannot authorize a hit', supported, async t => {
  const f = await fixture(t);
  f.files['package.json'] = json({ ...f.pkg, scripts: { prepare: 'generate' } });
  await f.prepare(); await f.prepare();
  f.files['package.json'] = json(f.pkg);
  f.files['.pnpmfile.cjs'] = 'module.exports = {}';
  await f.prepare(); await f.prepare();
  delete f.files['.pnpmfile.cjs'];
  f.files['pnpm-lock.yaml'] += "  dependency: 'file:../shared'\n";
  await f.prepare(); await f.prepare();
  assert.equal(f.installs, 6);
});

test('mutated content, modes, unexpected files, and external links are retired before any build', supported, async t => {
  const f = await fixture(t);
  const file = path.join(f.modules, 'lib.js');
  await f.prepare();
  const info = await fs.stat(file);
  await fs.writeFile(file, 'dcba');
  await fs.utimes(file, info.atime, info.mtime);
  await f.prepare();
  await fs.chmod(file, 0o755);
  await f.prepare();
  await fs.writeFile(path.join(f.modules, 'extra'), 'unknown');
  await f.prepare();
  await fs.link(file, path.join(f.env.HOME, 'external'));
  await f.prepare();
  await fs.unlink(path.join(f.modules, 'cli'));
  await fs.symlink(f.env.HOME, path.join(f.modules, 'cli'));
  await f.prepare();
  assert.equal(f.installs, 6);
  await f.prepare(async (_cwd, graph) => fs.writeFile(path.join(graph, 'lib.js'), 'x'));
  await f.prepare();
  assert.equal(f.installs, 7);
});

test('an aborted or failed build never publishes an incomplete graph', supported, async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  await assert.rejects(f.prepare(async () => controller.abort(Error('stop')), controller.signal), /stop/);
  await assert.rejects(f.prepare(async () => { throw Error('interrupted'); }), /interrupted/);
  await f.prepare();
  assert.equal(f.installs, 3);
});

test('a replaced slot cannot move someone else’s directory to the cleanup queue', supported, async t => {
  const f = await fixture(t);
  await f.prepare();
  const slot = path.dirname(f.modules);
  await fs.rename(slot, slot + '-detached');
  await fs.mkdir(slot, { mode: 0o700 });
  const keep = path.join(slot, 'keep');
  await fs.writeFile(keep, 'retained');
  await assert.rejects(f.prepare(), /Unrecognized local dependency workspace/);
  assert.equal(await fs.readFile(keep, 'utf8'), 'retained');
});

// Exercise the regular local producer, two clean commits and real pnpm workspace
// resolution. Only the costly compiler, application artifact and service are doubles.
test('local-runtime performs one real offline frozen install and two separate source checks and seals', supported, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'local-runtime-producer-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = path.join(root, 'cache');
  const repo = path.join(root, 'repo');
  await fs.mkdir(path.join(repo, 'packages/lib'), { recursive: true });
  const version = await releaseCommand(process.cwd(), 'pnpm', ['--version']);
  await fs.writeFile(path.join(repo, 'package.json'), json({ name: 'local', private: true, packageManager: 'pnpm@' + version,
    dependencies: { example: 'workspace:*' } }));
  await fs.writeFile(path.join(repo, 'pnpm-workspace.yaml'),
    'nodeLinker: hoisted\nverifyDepsBeforeRun: error\npackages:\n  - packages/*\n');
  await fs.writeFile(path.join(repo, '.gitignore'), 'node_modules/\n');
  await fs.writeFile(path.join(repo, 'packages/lib/package.json'), json({ name: 'example', version: '1.0.0', main: 'index.js' }));
  const env = { ...process.env, pnpm_config_offline: 'true', pnpm_config_store_dir: path.join(root, 'store') };
  await releaseCommand(repo, 'pnpm', ['install', '--lockfile-only', '--offline'], { env });
  const git = (...args) => releaseCommand(repo, 'git', args);
  await git('init', '--quiet');
  const events = [];
  let revision, contents;
  const run = async (cwd, exe, args, opts) => {
    if (exe === 'git' || exe === '/bin/rm') return releaseCommand(cwd, exe, args, opts);
    if (exe === 'pnpm') {
      if (args[0] === 'install') events.push(args[0]);
      const options = { ...opts, env: { ...opts.env, pnpm_config_offline: 'true', pnpm_config_store_dir: env.pnpm_config_store_dir } };
      if (args[0] === 'exec') {
        const actual = await releaseCommand(cwd, exe, ['exec', 'node', '-p', "require('example')"], options);
        assert.equal(actual, contents);
        return;
      }
      return releaseCommand(cwd, exe, args, options);
    }
    if (args[0] === '--conditions=omnitron-source') return JSON.stringify(await verifyRuntimeArtifact(args.at(-1)));
    if (args[2]?.includes('assertBuildDependencies')) events.push('check');
    if (args[0]?.endsWith('/freeze-backend.mjs')) {
      events.push('seal');
      const directory = args[2];
      for (const subpath of ['dist', 'webapp/dist']) {
        const output = path.join(directory, 'packages/0', subpath);
        await fs.mkdir(output, { recursive: true });
        await fs.writeFile(path.join(output, 'BUILD.json'), json({ commit: revision, dirty: false }));
      }
      await fs.writeFile(path.join(directory, 'RUNTIME.json'), json({ protocol: 1, platform: process.platform, arch: process.arch,
        nodeVersion: process.version, sha256: await runtimeArtifactDigest(directory) }));
    }
    return '';
  };
  for (contents of ['first', 'second']) {
    await fs.writeFile(path.join(repo, 'packages/lib/index.js'), 'module.exports = ' + json(contents));
    await git('add', '.');
    await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--no-gpg-sign', '--quiet', '-m', contents);
    revision = await git('rev-parse', 'HEAD');
    await withLocalRuntime(repo, cache, run, () => {}, async () => 'staged', { instance: path.join(root, 'instance') });
  }
  assert.deepEqual(events, ['install', 'check', 'seal', 'check', 'seal']);
});
