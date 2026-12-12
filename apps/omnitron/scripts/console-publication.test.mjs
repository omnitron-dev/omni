import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publishConsole, stampConsole } from './console-publication.mjs';
import { fs as opsFs } from '@xec-sh/ops';
import { buildConsole } from '../../../.xec/commands/build-console.js';

test('builds in a private stage with one deadline and exports only a verified Console', async t => {
  const { root } = fixture(t);
  const outDir = path.join(root, 'export');
  const runs = [];
  const copy = opsFs.cp.bind(opsFs);
  // Node's exclusive directory copy rejects an already reserved destination.
  t.mock.method(opsFs, 'cp', async (source, destination, options) => {
    assert.equal(fs.existsSync(destination), false, 'copy destination already exists');
    assert.equal(options.force, false);
    assert.equal(options.errorOnExist, true);
    return copy(source, destination, options);
  });
  let stage;
  await buildConsole({ outDir, execute: async command => {
    const [executable, ...args] = command.args;
    assert.equal(command.shell, false);
    assert.equal(command.command, process.execPath);
    assert.equal(command.signal.aborted, false);
    runs.push(command.timeout);
    if (runs.length === 1) assert.deepEqual(args, ['--noEmit', '--incremental', 'false']);
    if (runs.length === 2) {
      assert.match(executable, /vite\.js$/);
      stage = args[2];
      assert.equal(args[1], '--outDir');
      assert.notEqual(stage, outDir);
      fs.writeFileSync(path.join(stage, 'index.html'), '<head></head>');
      fs.mkdirSync(path.join(stage, 'assets'));
      fs.writeFileSync(path.join(stage, 'assets', 'main.js'), 'export default 1');
      fs.writeFileSync(path.join(stage, '.version'), 'visible to the exporter');
    }
    if (runs.length === 3) {
      assert.match(executable, /stamp-build\.mjs$/);
      assert.equal(args[0], stage);
      assert.ok(fs.existsSync(path.join(stage, 'console-version.json')));
      fs.writeFileSync(path.join(stage, 'BUILD.json'), '{}');
    }
    return { exitCode: 0 };
  } });
  assert.deepEqual(runs, [600_000, 1_200_000, 120_000]);
  assert.ok(fs.existsSync(path.join(outDir, 'BUILD.json')));
  assert.equal(fs.readFileSync(path.join(outDir, 'assets', 'main.js'), 'utf8'), 'export default 1');
  assert.equal(fs.readFileSync(path.join(outDir, '.version'), 'utf8'), 'visible to the exporter');
  assert.ok(!fs.existsSync(stage));
  await assert.rejects(buildConsole({ outDir }), /Output already exists/);
});

test('an output directory claimed during compilation is left intact', async t => {
  const { root } = fixture(t);
  const outDir = path.join(root, 'export');
  let stage;
  await assert.rejects(buildConsole({ outDir, execute: async command => {
    if (command.args[1] === 'build') {
      stage = command.args.at(-1);
      fs.writeFileSync(path.join(stage, 'index.html'), '<head></head>');
      fs.mkdirSync(outDir);
      fs.writeFileSync(path.join(outDir, 'index.html'), 'prior publication');
    }
    return { exitCode: 0 };
  } }), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(path.join(outDir, 'index.html'), 'utf8'), 'prior publication');
  assert.deepEqual(fs.readdirSync(outDir), ['index.html']);
  assert.ok(!fs.existsSync(stage));
});

test('a failed or cancelled Console build leaves no output and skips subsequent steps', async t => {
  const { root } = fixture(t);
  for (const fail of ['typecheck', 'bundle', 'stamp', 'cancel']) {
    const outDir = path.join(root, fail);
    let runs = 0, stage;
    const controller = new AbortController();
    const build = buildConsole({ outDir, signal: controller.signal, execute: async command => {
      runs++;
      if (runs === 2) {
        stage = command.args.at(-1);
        fs.writeFileSync(path.join(stage, 'index.html'), '<head></head>');
      }
      if (fail === 'cancel') controller.abort();
      if (fail === ['typecheck', 'bundle', 'stamp'][runs - 1]) return { exitCode: 1, stderr: 'fixture failure' };
      return { exitCode: 0 };
    } });
    await assert.rejects(build, fail === 'cancel' ? /abort/i : new RegExp('failed at ' + fail));
    assert.equal(runs, { typecheck: 1, bundle: 2, stamp: 3, cancel: 1 }[fail]);
    if (stage) assert.ok(!fs.existsSync(stage));
    assert.ok(!fs.existsSync(outDir));
  }
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'console-publication-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dest = path.join(root, 'served');
  const build = name => {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'assets', `${name}-12345678.js`), `import('./lazy-${name}-12345678.js')`);
    fs.writeFileSync(path.join(dir, 'assets', `lazy-${name}-12345678.js`), `export default '${name}'`);
    fs.writeFileSync(path.join(dir, 'index.html'), `<head><script type="module" src="/assets/${name}-12345678.js"></script></head>`);
    stampConsole(dir); return dir;
  };
  return { root, dest, build };
}

test('publishes into the same mounted directory and preserves lazy chunks across updates', t => {
  const { dest, build } = fixture(t);
  publishConsole(build('first'), dest);
  const inode = fs.statSync(dest).ino;
  const next = publishConsole(build('next'), dest);
  assert.equal(fs.statSync(dest).ino, inode);
  assert.match(fs.readFileSync(path.join(dest, 'index.html'), 'utf8'), /next-12345678/);
  assert.equal(fs.readFileSync(path.join(dest, 'assets/lazy-first-12345678.js'), 'utf8'), "export default 'first'");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dest, 'console-version.json'))).version, next.version);
});

test('refuses an immutable URL collision before changing the live HTML', t => {
  const { dest, build } = fixture(t); const first = build('first'); publishConsole(first, dest);
  const before = fs.readFileSync(path.join(dest, 'index.html'), 'utf8');
  fs.writeFileSync(path.join(first, 'assets/first-12345678.js'), 'changed without renaming');
  assert.throws(() => publishConsole(first, dest), /Immutable Console URL changed/);
  assert.equal(fs.readFileSync(path.join(dest, 'index.html'), 'utf8'), before);
});

test('a failed HTML switch leaves the old page usable and publication can resume', t => {
  const { dest, build } = fixture(t);
  publishConsole(build('working'), dest);
  const next = build('next');
  const before = fs.readFileSync(path.join(dest, 'index.html'));
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === path.join(dest, 'index.html')) throw Object.assign(new Error('simulated I/O failure'), { code: 'EIO' });
    return rename(from, to);
  };
  try { assert.throws(() => publishConsole(next, dest), /simulated I\/O failure/); }
  finally { fs.renameSync = rename; }
  assert.deepEqual(fs.readFileSync(path.join(dest, 'index.html')), before);
  assert.ok(fs.existsSync(path.join(dest, 'assets/lazy-working-12345678.js')));
  assert.equal(fs.existsSync(dest + '.publish-lock'), false);
  publishConsole(next, dest);
  assert.match(fs.readFileSync(path.join(dest, 'index.html'), 'utf8'), /next-12345678/);
  assert.ok(fs.existsSync(path.join(dest, 'assets/lazy-working-12345678.js')));
});

test('retains a grace period and the newest builds; prunes only owned, unchanged files', t => {
  const { dest, build } = fixture(t);
  for (const name of ['one', 'two', 'three']) publishConsole(build(name), dest, { now: 1000, keep: 2, graceMs: 5000 });
  assert.ok(fs.existsSync(path.join(dest, 'assets/one-12345678.js')));
  fs.writeFileSync(path.join(dest, 'assets/unmanaged.js'), 'keep');
  fs.writeFileSync(path.join(dest, 'assets/lazy-one-12345678.js'), 'externally changed');
  const result = publishConsole(build('four'), dest, { now: 7000, keep: 2, graceMs: 5000 });
  assert.equal(result.generations, 2);
  assert.equal(fs.existsSync(path.join(dest, 'assets/one-12345678.js')), false);
  assert.ok(fs.existsSync(path.join(dest, 'assets/three-12345678.js')));
  assert.ok(fs.existsSync(path.join(dest, 'assets/unmanaged.js')));
  assert.equal(fs.readFileSync(path.join(dest, 'assets/lazy-one-12345678.js'), 'utf8'), 'externally changed');
});

test('supports pre-ledger deployments and never steals a publication lock', t => {
  const { dest, build } = fixture(t);
  fs.cpSync(build('legacy'), dest, { recursive: true });
  const next = build('next');
  fs.mkdirSync(dest + '.publish-lock');
  assert.throws(() => publishConsole(next, dest), /locked/);
  fs.rmdirSync(dest + '.publish-lock');
  publishConsole(next, dest);
  assert.ok(fs.existsSync(path.join(dest, 'assets/lazy-legacy-12345678.js')));
});

test('refuses incomplete output and source symlinks while the live build remains usable', t => {
  const { dest, build } = fixture(t); publishConsole(build('working'), dest);
  const invalid = build('incomplete');
  fs.unlinkSync(path.join(invalid, 'assets/incomplete-12345678.js'));
  assert.throws(() => publishConsole(invalid, dest), /missing assets/);
  const linked = build('linked');
  fs.symlinkSync('/etc/passwd', path.join(linked, 'assets/extra.js'));
  assert.throws(() => publishConsole(linked, dest), /Not a regular file/);
  assert.match(fs.readFileSync(path.join(dest, 'index.html'), 'utf8'), /working-12345678/);
});

test('freezing rejects a Console directory whose build was omitted from the package', t => {
  const { root } = fixture(t), source = path.join(root, 'package'), output = path.join(root, 'sealed');
  fs.mkdirSync(path.join(source, 'webapp'), { recursive: true });
  assert.throws(() => execFileSync(process.execPath, [new URL('./freeze-backend.mjs', import.meta.url).pathname, source, output], { encoding: 'utf8', stdio: 'pipe' }),
    error => /Console package is incomplete/.test(error.stderr));
  assert.equal(fs.existsSync(output), false, 'An incomplete candidate must not be frozen');
});
