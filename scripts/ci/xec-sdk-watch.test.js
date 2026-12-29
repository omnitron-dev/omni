import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import nativeFs from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { offlinePnpmWorkspace, packageManager } from '../../apps/omnitron/test/helpers/workspace-pnpm.js';

const require = createRequire(import.meta.url);
const sdk = new URL('../../apps/omnitron/bin/sdk.js', import.meta.url);

async function fixture() {
  const workspace = offlinePnpmWorkspace(['packages/*']);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'sdk-watch-')));
  const source = path.join(root, 'sdk'), consumer = path.join(root, 'consumer');
  const pkg = path.join(source, 'packages/probe');
  const records = path.join(root, 'builds.ndjson'), barrier = path.join(root, 'build-barrier');
  for (const directory of [source, consumer]) {
    await fs.mkdir(path.join(directory, 'node_modules/.bin'), { recursive: true });
    await fs.writeFile(path.join(directory, '.gitignore'), 'node_modules/\n.omnitron/\n.turbo/\ndist/\n');
    await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({
      name: path.basename(directory), private: true, type: 'module', packageManager,
      ...(directory === consumer && { dependencies: { '@omnitron-dev/probe': '1.0.0' } }),
    }));
    await fs.writeFile(path.join(directory, 'pnpm-workspace.yaml'), workspace);
    await fs.writeFile(path.join(directory, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  packages/probe: {}\n");
    await fs.writeFile(path.join(directory, 'turbo.json'), JSON.stringify({
      globalDependencies: ['tsconfig*.json', 'scripts/build-package.sh', 'tooling/**/*.js'],
      tasks: { build: { cache: false, outputs: ['dist/**'] } },
    }));
    await fs.symlink(path.join(path.dirname(require.resolve('turbo/package.json')), 'bin/turbo'), path.join(directory, 'node_modules/.bin/turbo'));
  }
  await fs.mkdir(path.join(pkg, 'src'), { recursive: true });
  await fs.mkdir(path.join(pkg, 'build'));
  await fs.mkdir(path.join(source, 'scripts'));
  await fs.writeFile(path.join(source, 'scripts/build-package.sh'), '# shared compiler script\n');
  await fs.mkdir(path.join(source, 'tooling'));
  await fs.writeFile(path.join(source, 'tooling/shared.js'), 'export const suffix = "";\n');
  const generator = path.join(pkg, 'build/render.js');
  const renderer = `import { suffix } from '../../../tooling/shared.js';
export const render = snapshot => 'export default ' + JSON.stringify(snapshot) + ';\\n' + suffix;\n`;
  await fs.writeFile(generator, renderer);
  await fs.mkdir(path.join(consumer, '.omnitron/dev-sdk'), { recursive: true });
  await fs.mkdir(path.join(consumer, 'node_modules/@omnitron-dev'), { recursive: true });
  await fs.symlink(pkg, path.join(consumer, 'node_modules/@omnitron-dev/probe'));
  await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({
    name: '@omnitron-dev/probe', version: '1.0.0', type: 'module', scripts: { build: 'node build.js' },
  }));
  await fs.writeFile(path.join(pkg, 'build.js'), `import fs from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {render} from './build/render.js';
const snapshot = {};
for (const name of (await fs.readdir('src')).sort()) snapshot[name] = await fs.readFile('src/' + name, 'utf8');
await fs.appendFile(${JSON.stringify(records)}, JSON.stringify(snapshot) + '\\n');
while (await fs.stat(${JSON.stringify(barrier)}).then(() => true, () => false)) await delay(25);
await fs.mkdir('dist', {recursive:true});
await fs.writeFile('dist/index.js', render(snapshot));
`);
  await fs.writeFile(path.join(pkg, 'src/index.js'), 'initial');
  const readBuilds = async () => (await fs.readFile(records, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return ''; throw error;
  })).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const output = async () => (await fs.readFile(path.join(pkg, 'dist/index.js'), 'utf8')).trim();
  return { root, source, consumer, pkg, records, barrier, generator, renderer, readBuilds, output,
    profile: { schema: 1, root: consumer, source, links: { '@omnitron-dev/probe': pkg } } };
}

async function waitFor(check, message, budget = 12_000) {
  const until = Date.now() + budget;
  do { if (await check()) return; await delay(25); } while (Date.now() < until);
  assert.fail(message);
}

async function startWatcher(t) {
  const f = await fixture();
  const controller = new AbortController(), messages = [], errors = [], spawned = [];
  let failure, running;
  // Never let this disposable SDK contact a developer's running installation.
  const { OMNITRON_HOME, OMNITRON_SOCKET } = process.env;
  process.env.OMNITRON_HOME = path.join(f.root, 'no-owner');
  delete process.env.OMNITRON_SOCKET;
  t.after(async () => {
    controller.abort();
    try {
      await fs.rm(f.barrier, { force: true });
      await running;
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      for (const [key, value] of Object.entries({ OMNITRON_HOME, OMNITRON_SOCKET })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(f.root, { recursive: true, force: true });
    }
  });

  // Native subscriptions succeed but lose every notification. Keep the
  // actual polling, task graph, pnpm processes and filesystem changes.
  t.mock.method(nativeFs, 'watch', () => Object.assign(new EventEmitter(), { close() {} }));
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (...args) => { spawned.push(args); return spawn(...args); });
  syncBuiltinESMExports();
  const { watchSdk } = await import(sdk.href);
  await import('node:sqlite');
  await delay(0);
  t.mock.method(console, 'log', (...args) => messages.push(args.join(' ')));
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  running = watchSdk(f.profile, undefined, controller.signal).catch(error => { failure = error; });
  const completed = () => messages.filter(message => /^Development SDK build /.test(message)).length;
  const assertHealthy = () => { assert.equal(failure, undefined); assert.deepEqual(errors, []); };
  let expected = 0;
  const expectBuild = async message => {
    expected++;
    await waitFor(() => completed() === expected || failure || errors.length, message);
    assertHealthy();
  };
  await expectBuild('initial SDK build did not finish');
  return { f, spawned, expectBuild, controller, running, completed, errors, assertHealthy, failed: () => failure };
}

test('the SDK watcher coalesces edits and ignores unrelated changes without native notifications', { timeout: 60_000 }, async t => {
  const { f, spawned, expectBuild } = await startWatcher(t);
  // Allow initial filesystem notifications to settle before measuring idleness.
  await delay(1800);
  const idleProcesses = spawned.length;
  await delay(1400);
  assert.equal(spawned.length, idleProcesses, 'idle filesystem polling must not launch pnpm or Turbo');

  nativeFs.writeFileSync(path.join(f.pkg, 'src/index.js'), 'changed');
  nativeFs.writeFileSync(path.join(f.pkg, 'src/new.css'), '.new { color: red; }');
  await expectBuild('lost native events left the SDK stale');
  assert.equal((await f.readBuilds()).length, 2, 'one edit burst must create one build');
  assert.match(await f.output(), /changed/);
  assert.match(await f.output(), /new\.css/);

  await fs.writeFile(path.join(f.pkg, 'replacement.tmp'), 'atomic replacement');
  nativeFs.renameSync(path.join(f.pkg, 'replacement.tmp'), path.join(f.pkg, 'src/index.js'));
  nativeFs.rmSync(path.join(f.pkg, 'src/new.css'));
  await expectBuild('atomic replacement and deletion were not rebuilt');
  assert.deepEqual((await f.readBuilds()).at(-1), { 'index.js': 'atomic replacement' });

  // Root config matters; generated output, dependencies, unrelated packages
  // and unrelated root files are not SDK source inputs.
  await fs.mkdir(path.join(f.pkg, 'node_modules/ignored'), { recursive: true });
  await fs.mkdir(path.join(f.source, 'packages/unselected/src'), { recursive: true });
  await fs.writeFile(path.join(f.pkg, 'node_modules/ignored/index.js'), 'ignored');
  await fs.writeFile(path.join(f.pkg, 'dist/ignored.js'), 'ignored');
  await fs.writeFile(path.join(f.source, 'packages/unselected/src/index.js'), 'ignored');
  await fs.writeFile(path.join(f.source, 'README.md'), 'ignored');
  await delay(1800);
  assert.equal((await f.readBuilds()).length, 3, 'generated and unselected paths must not trigger builds');
});

test('the SDK watcher follows compiler inputs, shared tools and new glob matches', { timeout: 60_000 }, async t => {
  const { f, expectBuild } = await startWatcher(t);
  await fs.writeFile(path.join(f.source, 'tsconfig.base.json'), '{"compilerOptions":{}}\n');
  await expectBuild('SDK root configuration was not rebuilt');
  await fs.writeFile(path.join(f.pkg, 'tsconfig.build.json'), '{"compilerOptions":{}}\n');
  await expectBuild('package configuration was not rebuilt');
  await fs.writeFile(path.join(f.source, 'scripts/build-package.sh'), '# changed shared compiler script\n');
  await expectBuild('shared compiler script was not rebuilt');
  await fs.writeFile(f.generator, f.renderer.replace(' + suffix;', ' + suffix + "export const generator = 2;\\n";'));
  await expectBuild('package-local generator was not rebuilt');
  assert.match(await f.output(), /export const generator = 2/);
  await fs.writeFile(path.join(f.source, 'tooling/shared.js'), 'export const suffix = "export const shared = 3;\\n";\n');
  await expectBuild('declared shared script was not rebuilt');
  assert.match(await f.output(), /export const shared = 3/);
  await fs.mkdir(path.join(f.source, 'tooling/new-directory'));
  await fs.writeFile(path.join(f.source, 'tooling/new-directory/first.js'), 'export const first = true;\n');
  await expectBuild('first input in a new glob-matching directory was not rebuilt');
  await fs.mkdir(path.join(f.pkg, 'dist-source'));
  await fs.writeFile(path.join(f.pkg, 'dist-source/input.js'), 'export const input = true;\n');
  await expectBuild('an output exclusion hid a similarly named source directory');
});

test('the SDK watcher replaces an interrupted generation and closes on abort', { timeout: 60_000 }, async t => {
  const { f, completed, controller, running, failed, errors, assertHealthy } = await startWatcher(t);
  // Edits arriving while a real build is blocked must survive its completion.
  await fs.writeFile(f.barrier, 'hold only this fixture build');
  await fs.writeFile(path.join(f.pkg, 'src/index.js'), 'first generation');
  await waitFor(async () => (await f.readBuilds()).length === 2 || failed() || errors.length, 'fixture build did not reach its barrier');
  assertHealthy();
  nativeFs.writeFileSync(path.join(f.pkg, 'src/index.js'), 'second generation');
  nativeFs.writeFileSync(path.join(f.pkg, 'src/last.json'), '{"complete":true}');
  await delay(1400);
  await fs.rm(f.barrier);
  await waitFor(() => completed() === 2 || failed() || errors.length > 1, 'a source edit was lost during the previous build');
  assert.equal(errors.length, 1, 'the interrupted input generation must not receive a successful checkpoint');
  assert.match(errors.pop(), /SDK build inputs changed/);
  assertHealthy();
  assert.equal((await f.readBuilds()).length, 3, 'the stale build must be replaced by one build of the queued inputs');
  assert.deepEqual((await f.readBuilds()).at(-1), { 'index.js': 'second generation', 'last.json': '{"complete":true}' });
  assert.match(await f.output(), /second generation/);

  controller.abort();
  await running;
  assertHealthy();
  const count = (await f.readBuilds()).length;
  await fs.writeFile(path.join(f.pkg, 'src/index.js'), 'after shutdown');
  await delay(1400);
  assert.equal((await f.readBuilds()).length, count, 'abort must close watchers and stop all scheduled builds');
});
