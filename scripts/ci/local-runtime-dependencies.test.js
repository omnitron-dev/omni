import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { releaseCommand } from '@xec-sh/ops/release';
import { preparationTimer, withLocalDependencies } from '../../.xec/local-runtime-dependencies.js';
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
  const options = { installs: 0, files, env, tool, pkg, modules, events, probes: [], installers: [] };
  options.prepare = async (build = async () => {}, signal = new AbortController().signal) => {
    const stage = path.join(base, randomUUID());
    const source = path.join(stage, 'source');
    for (const [name, bytes] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(source, name)), { recursive: true });
      await fs.writeFile(path.join(source, name), bytes);
    }
    await fs.writeFile(path.join(source, 'revision.txt'), stage);
    const command = async (cwd, exe, args, _signal, childEnv) => {
      if (exe === 'git') {
        assert.equal(args[0], 'ls-files');
        return Object.keys(files).join('\0') + '\0';
      }
      assert.equal(exe, 'pnpm');
      if (args[0] === '--version') {
        options.probes.push({ ...childEnv });
        await options.duringProbe?.(cwd);
        return '12.16.1';
      }
      assert.deepEqual(args, ['install', '--frozen-lockfile']);
      options.installers.push({ ...childEnv });
      options.installs++;
      await options.duringInstall?.(cwd);
      const graph = path.join(cwd, 'node_modules');
      if (options.onRefresh && await fs.lstat(graph).catch(() => null)) return options.onRefresh(cwd, graph);
      await missing(graph);
      await fs.mkdir(graph);
      await fs.writeFile(path.join(graph, 'lib.js'), 'abcd');
      for (const [index, data] of (options.payloads ?? []).entries()) await fs.writeFile(path.join(graph, 'payload-' + index), data);
      await fs.link(path.join(graph, 'lib.js'), path.join(graph, 'binary'));
      await fs.symlink('../apps/cli', path.join(graph, 'cli'));
      if (options.nested) {
        const web = path.join(cwd, 'apps/cli/web/node_modules');
        await fs.mkdir(web);
        await fs.symlink(options.nested, path.join(web, 'cli'));
      }
      if (options.binTarget) {
        await fs.mkdir(path.join(graph, '.bin'));
        await fs.symlink(options.binTarget, path.join(graph, '.bin/cli'));
      }
      if (options.redirectDist) await fs.symlink(base, path.join(cwd, 'apps/cli/dist'));
      await fs.writeFile(path.join(graph, '.pnpm-workspace-state-v1.json'), cwd);
      await fs.mkdir(path.join(cwd, 'apps/cli/node_modules'));
      await fs.writeFile(path.join(cwd, 'apps/cli/node_modules/native'), 'native');
    };
    return withLocalDependencies({ stage, base, env: { ...env }, command, signal, history: options.history,
      progress: text => events.push(text) }, async (cwd, buildEnv) => {
      const graph = path.join(cwd, 'node_modules');
      assert.equal(await fs.readFile(path.join(cwd, 'revision.txt'), 'utf8'), stage);
      assert.equal(await fs.readFile(path.join(graph, '.pnpm-workspace-state-v1.json'), 'utf8'), cwd);
      assert.equal(await fs.readFile(path.join(graph, 'lib.js'), 'utf8'), 'abcd');
      assert.equal(await fs.realpath(path.join(graph, 'cli')), path.join(cwd, 'apps/cli'));
      assert.equal(await fs.readFile(path.join(cwd, 'apps/cli/node_modules/native'), 'utf8'), 'native');
      return build(cwd, graph, buildEnv);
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

test('dependency progress separates attachment and both walks without exposing paths or cache keys', supported, async t => {
  const f = await fixture(t);
  const root = await f.prepare(cwd => cwd);
  const receipts = () => fs.readFile(path.dirname(f.modules) + '.json', 'utf8').then(text => JSON.parse(text).receipt);
  const original = await receipts();
  const totals = () => f.events.filter(line => line.startsWith('Local preparation '))
    .map(line => line.replace(/ elapsedMs=\d+/, ''));
  const scan = [
    'Local preparation seal bytes done entries=7 files=4 bytes=' + (14 + Buffer.byteLength(root)),
    'Local preparation seal metadata done entries=7 total=7',
  ];
  assert.deepEqual(totals(), ['Local preparation dependency inputs done', 'Local preparation install done', ...scan]);
  f.events.length = 0;
  await f.prepare();
  assert.deepEqual(totals(), ['Local preparation dependency inputs done', 'Local preparation attach done roots=2', ...scan]);
  assert.equal(f.installs, 1);
  assert.deepEqual(await receipts(), original);
});

for (const outcome of ['success', 'error', 'cancel']) test('install progress stops on ' + outcome, supported, async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  const reports = () => f.events.filter(line => line.startsWith('Local preparation install '));
  const expected = ['Local preparation install running elapsedMs=30005', 'Local preparation install running elapsedMs=60001'];
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setInterval'] });
  f.duringInstall = () => {
    now = 29_999; t.mock.timers.tick(29_999);
    assert.deepEqual(reports(), []);
    // A small delay on the first tick must not suppress the next one.
    now = 30_005; t.mock.timers.tick(1);
    now = 60_001; t.mock.timers.tick(30_000);
    assert.deepEqual(reports(), expected);
    if (outcome === 'error') throw Error('fixture install failed');
    if (outcome === 'cancel') {
      controller.abort(Error('fixture install cancelled'));
      // The child can still be draining after cancellation.
      now = 90_001; t.mock.timers.tick(30_000);
      assert.deepEqual(reports(), expected);
    }
  };
  const prepared = f.prepare(undefined, controller.signal);
  if (outcome === 'success') {
    await prepared;
    expected.push('Local preparation install done elapsedMs=60001');
  } else {
    await assert.rejects(prepared, outcome === 'error' ? /fixture install failed/ : /fixture install cancelled/);
    assert.ok(!f.events.some(line => line.startsWith('Local preparation seal ')));
  }
  now += 60_000; t.mock.timers.tick(60_000);
  assert.deepEqual(reports(), expected);
});

test('preparation progress throttles intermediate counts and always reports completion', t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const lines = [];
  const report = preparationTimer(line => lines.push(line), 'seal bytes');
  now = 29_999; report(false);
  now = 30_000; report(false);
  now = 30_001; report(false);
  report();
  assert.deepEqual(lines, ['Local preparation seal bytes running elapsedMs=30000', 'Local preparation seal bytes done elapsedMs=30001']);
  assert.doesNotThrow(() => preparationTimer(() => { throw Error('observer failed'); }, 'attach')());
});

test('bounded reads reproduce the v1 digest for empty files, chunk boundaries and aliases', supported, async t => {
  const f = await fixture(t);
  const size = 256 * 1024;
  // Cross the 16-way batch boundary and vary the tail of the multi-chunk file.
  f.payloads = [...Array.from({ length: 17 }, (_, i) => i), size - 1, size, size + 1, 3 * size + 7]
    .map((n, i) => Buffer.alloc(n, i + 1));
  f.payloads.at(-1).writeUInt32LE(123456, 3 * size);
  await f.prepare();
  // Independent whole-file reference for the fixture's two roots, in v1 breadth-first order.
  const graph = createHash('sha256');
  const roots = ['node_modules', 'apps/cli/node_modules'];
  const entries = roots.map((name, i) => [name, path.join(path.dirname(f.modules), String(i))]);
  for (const [name, file] of entries) {
    const stat = await fs.lstat(file);
    const row = [name, stat.mode];
    if (stat.isDirectory()) {
      for (const child of (await fs.readdir(file)).sort()) entries.push([path.join(name, child), path.join(file, child)]);
    } else if (stat.isSymbolicLink()) row.push(await fs.readlink(file));
    else row.push(createHash('sha256').update(await fs.readFile(file)).digest('hex'));
    graph.update(JSON.stringify(row)).update('\0');
  }
  graph.update(JSON.stringify([['node_modules/binary', 'node_modules/lib.js']]));
  const owner = JSON.parse(await fs.readFile(path.dirname(f.modules) + '.json', 'utf8'));
  assert.equal(owner.receipt.digest, graph.digest('hex'));
  await f.prepare();
  assert.equal(f.installs, 1);
  const changed = Buffer.from(f.payloads.at(-1));
  changed[changed.length - 1] ^= 1;
  await fs.writeFile(path.join(f.modules, 'payload-' + (f.payloads.length - 1)), changed);
  await f.prepare();
  assert.equal(f.installs, 2);
});

test('a slow dependency does not fence later batches and ordered reads each own a buffer', supported, async t => {
  const f = await fixture(t);
  // Creation order differs from lexical breadth-first order (1, 10, 100, ...).
  // More files than the old 1024-entry window expose the former drain barrier.
  f.payloads = Array.from({ length: 1040 }, (_, i) => Buffer.alloc(32, i % 256));
  await f.prepare();
  const open = fs.open, lstat = fs.lstat;
  const stats = new Map(), reads = [];
  t.mock.method(fs, 'lstat', async (file, ...args) => {
    const stat = await lstat(file, ...args);
    if (path.basename(file).startsWith('payload-')) stats.set(file, stat);
    return stat;
  });
  const busy = new Set();
  const gate = Promise.withResolvers();
  // Bound a deadlock from the first payload, excluding the separate tool
  // identity and workspace checks. The assertion below tests order, not speed.
  let deadline;
  t.after(() => clearTimeout(deadline));
  let started = 0, peak = 0, overlapping = false;
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (path.basename(file).startsWith('payload-')) reads.push(stats.get(file));
    const fd = await open(file, ...args);
    if (!path.basename(file).startsWith('payload-')) return fd;
    const read = fd.read.bind(fd);
    fd.read = async (buffer, ...rest) => {
      if (busy.has(buffer)) overlapping = true;
      busy.add(buffer);
      peak = Math.max(peak, busy.size);
      const position = ++started;
      if (position === f.payloads.length) gate.resolve(true);
      try {
        if (position === 1) {
          deadline = setTimeout(() => gate.resolve(false), 30_000);
          await gate.promise;
        }
        return await read(buffer, ...rest);
      } finally { busy.delete(buffer); }
    };
    return fd;
  });
  await f.prepare();
  assert.equal(await gate.promise, true);
  assert.equal(started, f.payloads.length);
  assert.equal(new Set(reads.map(stat => stat.ino)).size, f.payloads.length);
  assert.deepEqual(reads, [...reads].sort((a, b) => {
    if (process.platform === 'darwin' && a.mtimeNs !== b.mtimeNs) return a.mtimeNs < b.mtimeNs ? -1 : 1;
    return Number(a.ino - b.ino);
  }));
  assert.equal(overlapping, false);
  assert.ok(peak > 1 && peak <= 16);
  assert.equal(busy.size, 0);
  assert.equal(f.installs, 1);
});

test('Darwin reads clones by original write order and still hashes every byte on reuse', { skip: process.platform !== 'darwin' }, async t => {
  const f = await fixture(t);
  f.payloads = ['AAAA', 'BBBB', 'CCCC', 'DDDD'];
  await f.prepare();
  const payloads = await Promise.all(f.payloads.map(async (_, index) => {
    const file = path.join(f.modules, 'payload-' + index);
    return { file, ino: (await fs.lstat(file, { bigint: true })).ino };
  }));
  // An APFS clone gets a new inode while sharing the original data blocks.
  // Simulate a different import order, including equal timestamps.
  payloads.sort((a, b) => Number(a.ino - b.ino));
  const times = [3, 2, 2, 1].map(offset => 1700000000 + offset);
  for (const [i, item] of payloads.entries()) await fs.utimes(item.file, times[i], times[i]);
  const names = payloads.map(item => path.basename(item.file));
  const open = fs.open, reads = [];
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (names.includes(path.basename(file))) reads.push(path.basename(file));
    return open(file, ...args);
  });
  await f.prepare();
  assert.equal(f.installs, 1);
  assert.deepEqual(reads, [names[3], names[1], names[2], names[0]]);
  // Restoring length and modification time cannot turn altered bytes into a hit.
  await fs.writeFile(payloads[0].file, 'XXXX');
  await fs.utimes(payloads[0].file, times[0], times[0]);
  await f.prepare();
  assert.equal(f.installs, 2);
});

test('equal write times span discovery batches in inode order without changing the v1 digest', supported, async t => {
  const f = await fixture(t);
  // Model more than one discovery batch without creating thousands of files.
  // The second layout reverses allocation order but has identical names and bytes.
  const base = path.join(path.dirname(f.modules), 'source/node_modules');
  const count = 16 * 1024 + 1;
  const names = Array.from({ length: count }, (_, i) => 'part-' + String(i).padStart(5, '0'));
  const seed = await fs.lstat(f.tool, { bigint: true });
  const prefix = path.join(base, 'part-');
  let reverse = false;
  const info = index => Object.assign(Object.create(seed), {
    ino: 2n ** 60n + BigInt(reverse ? count - index : index), size: 4n,
  });
  const { readdir, lstat, open } = fs;
  const order = [];
  t.mock.method(fs, 'readdir', async (file, ...args) => {
    const entries = await readdir(file, ...args);
    return file === base ? entries.concat(names) : entries;
  });
  t.mock.method(fs, 'lstat', async (file, ...args) => typeof file === 'string' && file.startsWith(prefix)
    ? info(Number(file.slice(prefix.length))) : lstat(file, ...args));
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (typeof file !== 'string' || !file.startsWith(prefix)) return open(file, ...args);
    const index = Number(file.slice(prefix.length));
    order.push(index);
    return {
      stat: async () => info(index),
      read: async buffer => ({ bytesRead: buffer.writeUInt32LE(index) }),
      close: async () => {},
    };
  });
  await f.prepare();
  const ascending = names.map((_, i) => i);
  assert.deepEqual(order, ascending);
  order.length = 0;
  reverse = true;
  await f.prepare();
  assert.equal(f.installs, 1);
  assert.deepEqual(order, ascending.reverse());
});

test('replacing queued contents before open invalidates the slot even with the same bytes and mode', supported, async t => {
  const f = await fixture(t);
  f.payloads = ['unchanged'];
  await f.prepare();
  const open = fs.open;
  let replaced = false;
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (!replaced && file.endsWith('/node_modules/payload-0')) {
      replaced = true;
      await fs.writeFile(file + '.new', f.payloads[0]);
      await fs.rename(file + '.new', file);
    }
    return open(file, ...args);
  });
  await f.prepare();
  assert.equal(replaced, true);
  assert.equal(f.installs, 2);
});

test('cancellation retires all admitted readers before returning the workspace', supported, async t => {
  const f = await fixture(t);
  f.payloads = Array.from({ length: 48 }, () => 'data');
  await f.prepare();
  const open = fs.open;
  const controller = new AbortController();
  const held = Promise.withResolvers();
  const deadline = setTimeout(() => held.resolve(), 5000);
  t.after(() => clearTimeout(deadline));
  let started = 0, closed = 0, reading = 0;
  t.mock.method(fs, 'open', async (file, ...args) => {
    const fd = await open(file, ...args);
    if (!path.basename(file).startsWith('payload-')) return fd;
    started++;
    const read = fd.read.bind(fd);
    const close = fd.close.bind(fd);
    fd.read = async (...input) => {
      if (++reading === 8) {
        controller.abort(Error('cancel active readers'));
        setImmediate(held.resolve);
      }
      await held.promise;
      return read(...input);
    };
    fd.close = async () => { await close(); closed++; };
    return fd;
  });
  await assert.rejects(f.prepare(() => assert.fail('aborted preparation built'), controller.signal), /cancel active readers/);
  assert.ok(started >= 8 && started <= 16);
  assert.equal(closed, started);
  assert.equal(f.installs, 1);
});

test('a short dependency read continues, but early EOF, excess data or cancellation cannot authorize reuse', supported, async t => {
  const f = await fixture(t);
  await f.prepare();
  const open = fs.open;
  const controller = new AbortController();
  let action = 'short', calls = 0;
  t.mock.method(fs, 'open', async (file, ...args) => {
    const fd = await open(file, ...args);
    if (action && file.endsWith('/apps/cli/node_modules/native')) {
      const read = fd.read.bind(fd);
      const fault = action;
      action = undefined;
      fd.read = async (buffer, offset, length, position) => {
        calls++;
        if (fault === 'eof') return { bytesRead: 0 };
        if (fault === 'extra') return { bytesRead: length };
        if (fault === 'cancel') controller.abort(Error('cancel read'));
        return read(buffer, offset, Math.min(length, 2), position);
      };
    }
    return fd;
  });
  await f.prepare();
  assert.equal(calls, 3);
  assert.equal(f.installs, 1);
  for (const fault of ['eof', 'extra']) {
    action = fault;
    const installs = f.installs;
    await f.prepare();
    assert.equal(f.installs, installs + 1);
  }
  action = 'cancel';
  await assert.rejects(f.prepare(() => assert.fail('cancelled dependency read reached build'), controller.signal), /cancel read/);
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

test('rejects a known bad link graph before reading its payload, still reads every replacement and every valid hit', supported, async t => {
  for (const mode of ['missing', 'redirected', 'external hard link', 'valid']) {
    const f = await fixture(t);
    f.payloads = Array.from({ length: 32 }, (_, i) => Buffer.alloc(48, i));
    f.files['package.json'] = json({ ...f.pkg, devDependencies: { cli: 'workspace:*' } });
    const manifest = { name: 'cli', files: ['dist'] };
    f.files['apps/cli/package.json'] = json(manifest);
    await f.prepare();
    if (mode === 'external hard link') await fs.link(path.join(f.modules, 'lib.js'), path.join(f.env.HOME, 'alias'));
    if (mode === 'missing' || mode === 'redirected') {
      const link = path.join(f.modules, 'cli');
      await fs.unlink(link);
      if (mode === 'redirected') await fs.symlink('../apps', link);
    }
    manifest.files.push('bin/worker.js');
    f.files['apps/cli/package.json'] = json(manifest);
    const open = fs.open, reads = [0, 0];
    const mock = t.mock.method(fs, 'open', async (name, ...args) => {
      const fd = await open(name, ...args);
      if (path.basename(name).startsWith('payload-')) {
        const read = fd.read.bind(fd);
        fd.read = async (...input) => {
          const result = await read(...input);
          reads[f.installs - 1] += result.bytesRead;
          return result;
        };
      }
      return fd;
    });
    await f.prepare();
    mock.mock.restore();
    assert.equal(f.installs, mode === 'valid' ? 1 : 2, mode);
    assert.deepEqual(reads, mode === 'valid' ? [32 * 48, 0] : [0, 32 * 48], mode);
  }
});

test('only the pack list of a direct, linked workspace may differ across verified installs', supported, async t => {
  const f = await fixture(t);
  f.files['package.json'] = json({ ...f.pkg, devDependencies: { cli: 'workspace:*' } });
  const manifest = { name: 'cli', files: ['dist'], scripts: { build: 'compile' } };
  const save = () => { f.files['apps/cli/package.json'] = json(manifest); };
  save();
  await f.prepare();
  manifest.files.push('bin/worker.js');
  save();
  await f.prepare(async cwd => assert.deepEqual(JSON.parse(await fs.readFile(path.join(cwd, 'node_modules/cli/package.json'))), manifest));
  assert.equal(f.installs, 1);
  for (const change of [
    () => { manifest.scripts.build = 'other'; },
    () => { manifest.dependencies = { dependency: '1.0.0' }; },
    () => { f.env.pnpm_config_offline = 'false'; },
    () => { f.files['pnpm-lock.yaml'] += 'settings: {}\n'; },
    () => { manifest.scripts.preinstall = 'install'; },
    () => {},
  ]) {
    const before = f.installs;
    change();
    manifest.files.push('file-' + before);
    save();
    await f.prepare();
    assert.equal(f.installs, before + 1);
  }
});

test('the files shortcut requires actual workspace links and refuses injection and malformed declarations', supported, async t => {
  for (const mode of ['mismatch', 'metadata', 'config', 'environment', 'unlinked', 'tamper', 'format']) {
    const f = await fixture(t);
    f.files['package.json'] = json({ ...f.pkg, dependencies: mode === 'unlinked' ? {} : { cli: 'workspace:*' },
      ...(mode === 'metadata' && { dependenciesMeta: { cli: { injected: true } } }) });
    if (mode === 'config') f.files['.npmrc'] = 'inject-workspace-packages=true\n';
    if (mode === 'environment') f.env.npm_config_inject_workspace_packages = 'true';
    const file = mode === 'mismatch' ? 'other/package.json' : 'apps/cli/package.json';
    if (mode === 'mismatch') f.files['apps/cli/package.json'] = json({ name: 'another' });
    const set = item => { f.files[file] = json({ name: 'cli', files: [item] }) + (mode === 'format' ? ' ' : ''); };
    set('dist');
    await f.prepare();
    if (mode === 'tamper') await fs.writeFile(path.join(f.modules, 'lib.js'), 'evil');
    set('bin/worker.js');
    await f.prepare();
    assert.equal(f.installs, 2, mode);
  }
});

const extra = { types: './dist/api/extra.d.ts', default: './dist/api/extra.js' };
const publicEntry = { types: './dist/index.d.ts', default: './dist/index.js' };

test('one new named export is distinct from a replacement or removal, even on a later attachment', supported, async t => {
  const f = await fixture(t);
  f.nested = '../..';
  f.files['pnpm-workspace.yaml'] += '  - apps/cli/web\nverifyDepsBeforeRun: error\n';
  f.files['apps/cli/web/package.json'] = json({ name: 'web', devDependencies: { cli: 'workspace:*' } });
  const prepare = async entries => {
    f.files['apps/cli/package.json'] = json({ name: 'cli', files: ['dist'],
      exports: { '.': publicEntry, './one': publicEntry, ...entries, './last': publicEntry } });
    await f.prepare();
  };
  await prepare({});
  await prepare({ './extra': extra });
  await prepare({ './extra': extra });
  assert.equal(f.installs, 1);
  await prepare({});
  assert.equal(f.installs, 2);
  await prepare({ './extra': extra });
  await prepare({ './extra': publicEntry });
  assert.equal(f.installs, 3);
});

test('an export cannot excuse changed links, scripts, policy, fields or injected workspace copies', supported, async t => {
  for (const mode of ['missing', 'wrong', 'tamper', 'postinstall', 'field', 'metadata', 'injection', 'verify',
    'target', 'wildcard', 'two', 'optional']) {
    const f = await fixture(t);
    f.nested = mode === 'missing' ? null : mode === 'wrong' ? '..' : '../..';
    f.files['pnpm-workspace.yaml'] += '  - apps/cli/web\nverifyDepsBeforeRun: error\n';
    f.files['apps/cli/web/package.json'] = json({ name: 'web', devDependencies: { cli: 'workspace:*' },
      ...(mode === 'metadata' && { dependenciesMeta: { cli: { injected: true } } }) });
    if (mode === 'injection') f.env.pnpm_config_inject_workspace_packages = 'true';
    if (mode === 'verify') f.env.pnpm_config_verify_deps_before_run = 'false';
    if (mode === 'optional') f.files['pnpm-workspace.yaml'] = f.files['pnpm-workspace.yaml'].replace('error', 'warn');
    const manifest = { name: 'cli', files: ['dist'], exports: { '.': publicEntry } };
    if (mode === 'postinstall') manifest.scripts = { postinstall: 'node prepare.js' };
    if (mode === 'wildcard') manifest.exports['./*'] = './dist/*.js';
    f.files['apps/cli/package.json'] = json(manifest);
    await f.prepare();
    if (mode === 'tamper') {
      const link = path.join(path.dirname(f.modules), '2/cli');
      await fs.unlink(link);
      await fs.symlink('../../.', link);
    }
    if (mode === 'field') manifest.files.push('bin/helper.js');
    if (mode === 'two') manifest.exports['./other'] = publicEntry;
    manifest.exports['./extra'] = mode === 'target' ? { ...extra, default: './src/extra.js' } : extra;
    f.files['apps/cli/package.json'] = json(manifest);
    await f.prepare();
    assert.equal(f.installs, 2, mode);
  }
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

async function patchRelease(t, mode) {
  const f = await fixture(t);
  f.files['package.json'] = json({ ...f.pkg, private: true });
  f.files['pnpm-workspace.yaml'] += '  - apps/cli/web\nverifyDepsBeforeRun: error\n';
  f.files['apps/cli/web/package.json'] = json({ name: 'web', private: true,
    devDependencies: { cli: mode === 'range' ? 'workspace:^' : 'workspace:*' } });
  f.nested = mode === 'missing' ? null : mode === 'wrong' ? '..' : '../..';
  if (mode === 'injection') f.env.pnpm_config_inject_workspace_packages = 'true';
  if (mode === 'verify') f.env.pnpm_config_verify_deps_before_run = 'false';
  const manifest = { name: 'cli', files: ['dist'], version: '1.0.1' };
  if (mode === 'hook') manifest.scripts = { postinstall: 'node prepare.js' };
  f.files['apps/cli/package.json'] = json(manifest);
  await f.prepare();
  if (mode === 'field') manifest.description = 'new';
  if (mode === 'lock') f.files['pnpm-lock.yaml'] += 'settings: {}\n';
  if (mode === 'data') await fs.writeFile(path.join(f.modules, 'lib.js'), 'zzzz');
  if (mode === 'link') {
    const target = path.join(path.dirname(f.modules), '2/cli');
    await fs.unlink(target);
    await fs.symlink('..', target);
  }
  manifest.version = mode === 'downgrade' ? '1.0.0' : mode === 'jump' ? '1.0.3' : '1.0.2';
  f.files['apps/cli/package.json'] = json(manifest);
  return f;
}

test('a coordinated patch can seed only the next frozen install with proved direct workspace links', supported, async t => {
  for (const mode of ['missing', 'wrong', 'link', 'data', 'field', 'lock', 'range', 'verify', 'injection', 'hook', 'downgrade', 'jump']) {
    const f = await patchRelease(t, mode);
    // The regular fixture installer refuses a non-empty graph.
    await f.prepare();
    assert.equal(f.installs, 2, mode);
  }
});

test('a failed workspace refresh never builds, publishes or repeats an install', supported, async t => {
  for (const mode of ['failure', 'data', 'extra', 'state', 'stale', 'link', 'cancel']) {
    const f = await patchRelease(t);
    const controller = new AbortController();
    f.onRefresh = async (cwd, graph) => {
      if (mode === 'failure') throw Error('package manager failed');
      if (mode !== 'stale') await fs.writeFile(path.join(graph, '.pnpm-workspace-state-v1.json'), 'updated state');
      if (mode === 'data') await fs.writeFile(path.join(graph, 'lib.js'), 'zzzz');
      if (mode === 'extra') await fs.writeFile(path.join(graph, 'unexpected'), 'file');
      if (mode === 'state') await fs.unlink(path.join(graph, '.pnpm-workspace-state-v1.json'));
      if (mode === 'link') {
        const file = path.join(cwd, 'apps/cli/web/node_modules/cli');
        await fs.unlink(file);
        await fs.symlink('..', file);
      }
      if (mode === 'cancel') controller.abort(Error('cancelled refresh'));
    };
    let built = false;
    const expected = { failure: /package manager failed/, cancel: /cancelled refresh/, stale: /Stale workspace state/,
      link: /direct workspace dependency link/ };
    await assert.rejects(f.prepare(() => { built = true; }, controller.signal),
      expected[mode] ?? /Locked dependencies changed during release refresh/, mode);
    assert.equal(built, false, mode);
    assert.equal(f.installs, 2, mode);
    assert.equal(JSON.parse(await fs.readFile(path.dirname(f.modules) + '.json')).receipt, undefined, mode);
  }
});

test('dependency input comparison preserves legacy receipts and the complete installation key', supported, async t => {
  const f = await fixture(t);
  const file = path.dirname(f.modules) + '.json';
  const read = async () => JSON.parse(await fs.readFile(file, 'utf8')).receipt;
  f.env.NPM_TOKEN = 'fixture-private';
  await f.prepare();
  const legacy = await read();
  assert(!Object.hasOwn(legacy, 'diagnostic'));
  let calls = 0;
  f.history = { revision: 'a'.repeat(40), diff() { calls++; return ''; } };
  await f.prepare();
  const { diagnostic, ...receipt } = await read();
  assert.deepEqual(receipt, legacy);
  assert.deepEqual(Object.keys(diagnostic).sort(), ['protocol', 'revision', 'toolchain']);
  assert.equal(f.installs, 1);
  f.history.revision = 'b'.repeat(40);
  await f.prepare();
  assert.equal((await read()).diagnostic.revision, f.history.revision);
  assert.equal(f.installs, 1);
  await fs.writeFile(path.join(f.modules, 'lib.js'), 'changed');
  await f.prepare();
  assert.equal(f.installs, 2);
  assert.equal(calls, 0);
  assert.ok(f.events.includes('Installed dependency tree could not be verified'));
  const same = (await read()).diagnostic;
  f.env.NPM_TOKEN = 'other-private';
  await f.prepare();
  assert.equal(f.installs, 3);
  assert.deepEqual((await read()).diagnostic, same);
  assert.equal(calls, 0);
  assert.deepEqual(f.events.filter(line => line.startsWith('Dependency input comparison')),
    ['Dependency input comparison groups=1 (environment, settings or local inputs)']);
  assert.doesNotMatch(JSON.stringify(await read()) + f.events.join(' '), /NPM_TOKEN|fixture-private|other-private/);
});

test('dependency input comparison reports only fixed groups, independently of order and private settings', supported, async t => {
  const f = await fixture(t);
  const names = ['private/name.patch', 'private/pkg/package.json', 'pnpm-lock.yaml', '.npmrc', 'second/private.tgz'];
  const events = () => f.events.filter(line => line.startsWith('Dependency input comparison'));
  let calls = 0;
  f.history = { revision: '1'.repeat(40), diff(args) {
    calls++;
    assert.equal(args[0], '--no-lazy-fetch');
    assert.ok(args.includes('--name-only') && args.includes('--no-ext-diff') && args.includes('--no-textconv'));
    assert.deepEqual(args.slice(args.indexOf('--') - 2, args.indexOf('--')), [String(calls).repeat(40), f.history.revision]);
    return names.reverse().join('\0') + '\0';
  } };
  await f.prepare();
  for (const id of ['2', '3']) {
    f.files['package.json'] += ' ';
    f.files['pnpm-lock.yaml'] += '\n';
    f.files['.npmrc'] = '//registry.invalid/:_authToken=private-' + id;
    f.files['private/name.patch'] = id;
    f.history.revision = id.repeat(40);
    await fs.appendFile(f.tool, id);
    await f.prepare();
    await f.prepare();
  }
  const detail = 'Dependency input comparison groups=5 (lockfiles / manifests / patches or archives / project configuration / toolchain)';
  assert.deepEqual(events(), [detail, detail]);
  assert.equal(calls, 2);
  assert.equal(f.installs, 3);
  f.history.revision = '4'.repeat(40);
  f.history.diff = () => { throw Error('private-failure'); };
  f.env.NODE_OPTIONS = 'private-value';
  await f.prepare();
  assert.equal(events().at(-1), 'Dependency input comparison groups=1 (history unavailable)');
  assert.equal(f.installs, 4);
  const file = path.dirname(f.modules) + '.json';
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.doesNotMatch(JSON.stringify(raw) + f.events.join(' '), /private|NODE_OPTIONS|registry\.invalid/);
  raw.receipt.diagnostic = { protocol: 1, revision: '--private-input', toolchain: 'a'.repeat(64) };
  await fs.writeFile(file, JSON.stringify(raw));
  f.history.diff = () => { calls++; };
  f.env.NODE_OPTIONS = 'private-altered';
  await f.prepare();
  assert.equal(calls, 2);
  assert.equal(events().length, 3);
  assert.equal(f.installs, 5);
});

test('operator sessions share a frozen graph only when pnpm receives the same effective inputs', supported, async t => {
  const f = await fixture(t);
  const transient = ['CODEX_TOOL_CALL_ID', 'CODEX_THREAD_ID', 'TERM_SESSION_ID', 'SSH_CONNECTION', 'OLDPWD', 'SHLVL', '_'];
  const preserved = ['APP_SESSION_ID', 'APP_TOOL_CALL_ID', 'NPM_TOKEN', 'pnpm_config_store_dir', 'SSH_AUTH_SOCK', 'CC', 'CFLAGS', 'NODE_OPTIONS'];
  for (const key of preserved) f.env[key] = 'fixture-private-input';
  f.env.NPM_CONFIG_USERCONFIG = path.join(f.env.HOME, 'userconfig');
  f.env.pnpm_config_globalconfig = path.join(f.env.HOME, 'globalconfig');
  for (const session of ['first', 'second']) {
    for (const key of transient) f.env[key] = session;
    await f.prepare();
    // Enumeration order of the launcher's settings can change across invocations.
    const file = f.env.NPM_CONFIG_USERCONFIG;
    delete f.env.NPM_CONFIG_USERCONFIG;
    f.env.NPM_CONFIG_USERCONFIG = file;
  }
  assert.equal(f.installs, 1);
  assert.deepEqual(f.probes, [f.installers[0], f.installers[0]]);
  for (const key of transient) assert.equal(Object.hasOwn(f.installers[0], key), false);
  for (const key of preserved) {
    assert.equal(f.installers[0][key], 'fixture-private-input');
    f.env[key] += '-changed';
    await f.prepare();
    assert.deepEqual(f.installers.at(-1), f.probes.at(-1));
  }
  assert.equal(f.installs, preserved.length + 1);
  const receipt = await fs.readFile(path.dirname(f.modules) + '.json', 'utf8');
  assert.doesNotMatch(receipt + f.events.join('\n'), /fixture-private-input|NPM_TOKEN|APP_SESSION_ID/);
});

test('the external pnpm executable stays byte-bound even when its path, version and size are unchanged', supported, async t => {
  const f = await fixture(t);
  await f.prepare();
  await f.prepare();
  assert.equal(f.installs, 1);
  const original = await fs.readFile(f.tool);
  original[0] ^= 1;
  await fs.writeFile(f.tool, original);
  await f.prepare();
  assert.equal(f.installs, 2);
  assert.deepEqual(f.probes[2], f.probes[0]);
  assert.ok(f.events.includes('Locked dependency inputs changed'));
});

test('independent operator shells share only a sealed graph and never share scratch files', supported, async t => {
  const f = await fixture(t);
  f.files['package.json'] = json({ ...f.pkg, devDependencies: { cli: 'workspace:*' } });
  f.files['apps/cli/package.json'] = json({ name: 'cli', files: ['dist'] });
  const labels = ['EXPECTED', 'RELEASE_DIR', 'OPERATOR_NOTE'];
  const dirs = ['TMP', 'TEMP', 'TMPDIR', 'PWD', 'INIT_CWD'];
  for (const revision of ['a', 'b', 'c']) {
    if (revision === 'c') f.files['apps/cli/package.json'] = json({ name: 'cli', files: ['bin'] });
    for (const key of [...labels, ...dirs]) f.env[key] = path.join(f.env.HOME, 'launch-private-' + revision);
    const tmp = await f.prepare(async (cwd, _graph, child) => {
      for (const key of labels) assert(!Object.hasOwn(child, key));
      assert.deepEqual(child, f.probes.at(-1));
      assert.deepEqual(child, f.installers[0]);
      assert.equal(child.PWD, cwd);
      assert.equal(child.INIT_CWD, cwd);
      assert.equal(child.TMP, child.TMPDIR);
      assert.equal(child.TEMP, child.TMPDIR);
      assert.equal(path.dirname(child.TMPDIR), path.dirname(cwd));
      assert.equal((await fs.lstat(child.TMPDIR)).mode & 0o777, 0o700);
      await fs.writeFile(path.join(child.TMPDIR, 'only-this-build'), 'fixture', { flag: 'wx' });
      return child.TMPDIR;
    });
    await missing(tmp);
  }
  assert.equal(f.installs, 1);
  assert.equal(f.events.filter(line => line.includes('seal bytes done')).length, 3);
  assert.equal(f.events.filter(line => line.includes('seal metadata done')).length, 3);
  const receipt = await fs.readFile(path.dirname(f.modules) + '.json', 'utf8');
  assert.doesNotMatch(receipt + f.events.join('\n'), /launch-private|OPERATOR_NOTE/);
  await fs.writeFile(path.join(f.modules, 'lib.js'), 'dcba');
  await f.prepare();
  assert.equal(f.installs, 2);
});

test('declared config, native tools and hooks retain even unusual environment inputs', supported, async t => {
  const f = await fixture(t);
  f.files['.npmrc'] = 'store-dir=${RELEASE_DIR}/store\n';
  f.files['pnpm-workspace.yaml'] += 'cacheDir: ${TMPDIR:-fallback}/cache\n';
  await fs.writeFile(path.join(f.env.HOME, '.npmrc'), '//fixture.invalid/:_authToken=${PRIVATE_MIRROR}\n');
  f.env.OMNITRON_DEV_BUILD_ENV = 'PRIVATE_COMPILER, AUX_INPUT';
  const names = ['RELEASE_DIR', 'TMPDIR', 'PRIVATE_MIRROR', 'SOURCE_DATE_EPOCH', 'TARGET_ARCH', 'SDKROOT',
    'npm_config_platform', 'PRIVATE_COMPILER', 'AUX_INPUT'];
  for (const key of names) f.env[key] = 'fixture-one';
  await f.prepare();
  for (const key of names) {
    assert.equal(f.installers.at(-1)[key], 'fixture-one');
    f.env[key] = 'fixture-two';
    await f.prepare();
    assert.equal(f.installers.at(-1)[key], 'fixture-two');
  }
  assert.equal(f.installs, names.length + 1);
  f.env.OPERATOR_NOTE = 'hook-input';
  f.files['package.json'] = json({ ...f.pkg, scripts: { prepare: 'generate' } });
  await f.prepare();
  await f.prepare();
  assert.equal(f.installs, names.length + 3);
  assert.equal(f.installers.at(-1).OPERATOR_NOTE, 'hook-input');
});

test('installer references keep real overrides and the absence of fallback variables significant', supported, async t => {
  const f = await fixture(t);
  f.files['.npmrc'] = 'store-dir=${TMP:-fallback}/store\n';
  f.env.npm_config_cache = '${RUN_CACHE}/npm';
  f.env.RUN_CACHE = 'one';
  await f.prepare();
  assert(!Object.hasOwn(f.installers[0], 'TMP'));
  assert.equal(f.installers[0].RUN_CACHE, 'one');
  f.env.TMP = 'declared';
  await f.prepare();
  assert.equal(f.installers[1].TMP, 'declared');
  f.env.RUN_CACHE = 'two';
  await f.prepare();
  assert.equal(f.installers[2].RUN_CACHE, 'two');
});

test('interpolations and external pnpm hooks prevent silently reusing a different configuration', supported, async t => {
  const f = await fixture(t);
  f.files['.npmrc'] = 'store-dir=${OLDPWD}/store\n';
  const config = path.join(f.env.HOME, '.config/pnpm');
  await fs.mkdir(config, { recursive: true });
  await fs.writeFile(path.join(config, 'auth.ini'), '//mirror.invalid/:_authToken=${TERM_SESSION_ID:-fallback}\n');
  f.env.OLDPWD = 'directory-one';
  f.env.TERM_SESSION_ID = 'token-one';
  await f.prepare();
  assert.equal(f.installers[0].OLDPWD, 'directory-one');
  assert.equal(f.installers[0].TERM_SESSION_ID, 'token-one');
  f.env.OLDPWD = 'directory-two';
  await f.prepare();
  f.env.TERM_SESSION_ID = 'token-two';
  await f.prepare();
  await f.prepare();
  assert.equal(f.installs, 3);
  await fs.appendFile(path.join(config, 'auth.ini'), '# change\n');
  await f.prepare();
  assert.equal(f.installs, 4);
  await fs.writeFile(path.join(config, 'config.yaml'), 'globalPnpmfile: /external/hook.cjs\n');
  await f.prepare(); await f.prepare();
  await fs.unlink(path.join(config, 'config.yaml'));
  f.env.npm_config_global_pnpmfile = '/external/other.cjs';
  await f.prepare(); await f.prepare();
  assert.equal(f.installs, 8);
  assert.equal(f.installers.at(-1).npm_config_global_pnpmfile, '/external/other.cjs');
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

test('changing an input during a probe or install prevents build and publication', supported, async t => {
  const f = await fixture(t);
  const changed = /Locked dependency inputs changed during preparation/;
  const unexpected = () => assert.fail('must not build from an obsolete input snapshot');
  f.duringInstall = () => fs.writeFile(path.join(f.env.HOME, '.npmrc'), 'offline=true');
  await assert.rejects(f.prepare(unexpected), changed);
  delete f.duringInstall;
  await f.prepare();
  f.duringProbe = cwd => fs.appendFile(path.join(cwd, 'patches/fix.patch'), 'changed');
  await assert.rejects(f.prepare(unexpected), changed);
  delete f.duringProbe;
  await f.prepare();
  await f.prepare();
  assert.equal(f.installs, 3);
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

test('real offline pnpm refreshes a coordinated patch on the sealed graph and validates the new versions', supported, async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'local-runtime-versions-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const env = { ...process.env, HOME: base, XDG_CONFIG_HOME: path.join(base, 'config'),
    pnpm_config_offline: 'true', pnpm_config_store_dir: path.join(base, 'store') };
  for (const key of Object.keys(env)) if (/^p?npm_config_verify_deps_before_run$/i.test(key)) delete env[key];
  const { packageManager } = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url)));
  const [manager] = (await fs.readFile(new URL('../../pnpm-lock.yaml', import.meta.url), 'utf8')).split('\n---\n');
  const run = (cwd, exe, args, childEnv = env) => releaseCommand(cwd, exe, args, { env: childEnv, envMode: 'replace' });
  const state = path.join('node_modules', '.pnpm-workspace-state-v1.json');
  const installs = [], progress = [];
  const open = fs.open;
  let reads = 0;
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (path.basename(file) === '.modules.yaml') reads++;
    return open(file, ...args);
  });
  let lock;
  const command = async (cwd, exe, args, signal, childEnv) => {
    if (exe !== 'pnpm' || args[0] !== 'install') return run(cwd, exe, args, childEnv);
    assert.deepEqual(args, ['install', '--frozen-lockfile']);
    const file = path.join(cwd, 'node_modules/.modules.yaml');
    const old = await fs.lstat(file).catch(() => null);
    installs.push(old ? 'refresh' : 'cold');
    if (old) {
      // The real verifier must reject stale workspace project versions.
      await assert.rejects(run(cwd, 'pnpm', ['exec', process.execPath, '--version']), /ERR_PNPM_VERIFY_DEPS_BEFORE_RUN/);
    }
    await run(cwd, exe, args, childEnv);
    if (old) assert.equal((await fs.lstat(file)).ino, old.ino);
  };
  for (const [version, leaf] of [['1.0.1'], ['1.0.2'], ['1.0.2'], ['1.0.3'], ['1.0.4', '1.0.3']]) {
    const stage = path.join(base, randomUUID()), source = path.join(stage, 'source');
    const write = (file, value) => fs.writeFile(path.join(source, file), value);
    for (const dir of ['apps/api/web', 'packages/core', 'packages/leaf'])
      await fs.mkdir(path.join(source, dir), { recursive: true });
    await write('package.json', json({ name: 'local', private: true, packageManager }));
    await write('pnpm-workspace.yaml',
      'nodeLinker: hoisted\nverifyDepsBeforeRun: error\npackages:\n  - apps/*\n  - apps/api/web\n  - packages/*\n');
    await write('apps/api/package.json', json({ name: '@example/api', version, files: ['dist'],
      dependencies: { '@example/core': 'workspace:*' } }));
    await write('packages/core/package.json', json({ name: '@example/core', version, files: ['dist'] }));
    await write('packages/leaf/package.json', json({ name: '@example/leaf', version: leaf ?? version, files: ['dist'] }));
    await write('apps/api/web/package.json', json({ name: 'web', private: true, devDependencies: { '@example/api': 'workspace:*' } }));
    await write('apps/api/web/read.cjs', "console.log(require('@example/api/package.json').version)");
    if (!lock) {
      await write('pnpm-lock.yaml', manager + "\n---\nlockfileVersion: '9.0'\n");
      await run(source, 'pnpm', ['install', '--lockfile-only', '--offline', '--no-frozen-lockfile']);
      lock = await fs.readFile(path.join(source, 'pnpm-lock.yaml'), 'utf8');
    } else await write('pnpm-lock.yaml', lock);
    await run(source, 'git', ['init', '--quiet']);
    await run(source, 'git', ['add', '.']);
    const prior = reads;
    await withLocalDependencies({ base, stage, command, env: { ...env }, signal: new AbortController().signal,
      progress: line => progress.push(line) }, async (cwd, buildEnv) => {
      assert.equal(reads - prior, 1, 'unchanged payload is read exactly once in this preparation');
      const info = JSON.parse(await fs.readFile(path.join(cwd, state)));
      assert.equal(info.projects[path.join(cwd, 'apps/api')].version, version);
      assert.equal(info.projects[path.join(cwd, 'packages/leaf')].version, leaf ?? version);
      assert.equal(await run(cwd, 'pnpm', ['exec', process.execPath, 'apps/api/web/read.cjs'], buildEnv), version);
    });
  }
  assert.deepEqual(installs, ['cold', 'refresh', 'refresh', 'cold']);
  assert.equal(progress.filter(line => line.startsWith('Refreshing workspace versions')).length, 2);
  assert.equal(progress.filter(line => line.startsWith('Reusing verified')).length, 1);
});

test('real pnpm verifies one new subpath through a nested workspace importer without installing twice', supported, async t => {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'local-runtime-export-')));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const env = { ...process.env, HOME: base, XDG_CONFIG_HOME: path.join(base, 'config'),
    pnpm_config_offline: 'true', pnpm_config_store_dir: path.join(base, 'store') };
  // This fixture calls the producer directly. Inheriting the outer test
  // launcher's pnpm exec flags models a different invocation, tested below.
  for (const key of Object.keys(env)) if (/^p?npm_config_verify_deps_before_run$/i.test(key)) delete env[key];
  const { packageManager } = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url)));
  const [manager] = (await fs.readFile(new URL('../../pnpm-lock.yaml', import.meta.url), 'utf8')).split('\n---\n');
  const run = (cwd, exe, args, childEnv = env) => releaseCommand(cwd, exe, args, { env: childEnv, envMode: 'replace' });
  let lock, installs = 0;
  const progress = [];
  const command = (cwd, exe, args, _signal, childEnv) => {
    if (exe === 'pnpm' && args[0] === 'install') installs++;
    return run(cwd, exe, args, childEnv);
  };
  for (const [added, hook, expected] of [[false, false, 1], [true, false, 1], [true, false, 1],
    [false, false, 2], [false, true, 3], [true, true, 4]]) {
    const stage = path.join(base, randomUUID());
    const source = path.join(stage, 'source');
    const write = (file, value) => fs.writeFile(path.join(source, file), value);
    await fs.mkdir(path.join(source, 'apps/api/web'), { recursive: true });
    await write('package.json', json({ name: 'local', private: true, packageManager }));
    await write('pnpm-workspace.yaml', 'nodeLinker: hoisted\nverifyDepsBeforeRun: error\npackages:\n  - apps/*\n  - apps/api/web\n');
    if (hook) await write('apps/api/record.cjs',
      "require('node:fs').writeFileSync('../../node_modules/marker', String('./extra' in require('./package.json').exports))");
    await write('apps/api/package.json', json({ name: '@example/api', version: '1.0.0', files: ['dist'],
      ...(hook && { scripts: { postinstall: 'node record.cjs' } }),
      exports: { '.': publicEntry, ...(added && { './extra': extra }) } }));
    await write('apps/api/web/package.json', json({ name: 'web', devDependencies: { '@example/api': 'workspace:*' } }));
    await write('apps/api/web/read.cjs', "try { console.log(require('@example/api/extra')) } catch (error) { console.log(error.code) }");
    if (!lock) {
      await write('pnpm-lock.yaml', manager + "\n---\nlockfileVersion: '9.0'\n");
      await run(source, 'pnpm', ['install', '--lockfile-only', '--offline', '--no-frozen-lockfile']);
      lock = await fs.readFile(path.join(source, 'pnpm-lock.yaml'), 'utf8');
      assert.match(lock, /'@example\/api':\s+specifier: workspace:\*\s+version: link:\.\./);
    } else await write('pnpm-lock.yaml', lock);
    await run(source, 'git', ['init', '--quiet']);
    await run(source, 'git', ['add', '.']);
    await withLocalDependencies({ base, stage, command, env: { ...env }, signal: new AbortController().signal,
      progress: line => progress.push(line) }, async (cwd, buildEnv) => {
      if (hook) assert.equal(await fs.readFile(path.join(cwd, 'node_modules/marker'), 'utf8'), String(added));
      for (const dir of ['.', 'apps/api/web'])
        assert.equal(await fs.realpath(path.join(cwd, dir, 'node_modules/@example/api')), path.join(cwd, 'apps/api'));
      await fs.mkdir(path.join(cwd, 'apps/api/dist/api'), { recursive: true });
      await fs.writeFile(path.join(cwd, 'apps/api/dist/api/extra.js'), "module.exports = 'new'");
      assert.equal(await run(cwd, 'pnpm', ['exec', 'node', 'apps/api/web/read.cjs'], buildEnv), added ? 'new' : 'ERR_PACKAGE_PATH_NOT_EXPORTED');
    });
    assert.equal(installs, expected);
  }
  assert.equal(progress.filter(line => line.startsWith('Reusing verified')).length, 2);
  assert.equal(progress.filter(line => line.includes('seal bytes done')).length, 4);
});

// Exercise the regular local producer, two clean commits and real pnpm workspace
// resolution. Only the costly compiler, application artifact and service are doubles.
test('local-runtime performs one real offline frozen install across two pnpm exec checkouts and seals both', supported,
  t => checkProducer(t, 'files'));
test('local-runtime restores mandatory pnpm validation for an added export under a pnpm exec launcher', supported,
  t => checkProducer(t, 'exports'));
test('local-runtime refreshes a patch version and restores strict verification under a pnpm exec launcher', supported,
  t => checkProducer(t, 'version'));

async function checkProducer(t, change) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'local-runtime-producer-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const inherited = process.env;
  process.env = { ...inherited, HOME: root, XDG_CONFIG_HOME: path.join(root, 'config'),
    pnpm_config_offline: 'true', pnpm_config_store_dir: path.join(root, 'store') };
  t.after(() => { process.env = inherited; });
  const cache = path.join(root, 'cache');
  let repo = path.join(root, 'repo');
  await fs.mkdir(path.join(repo, 'packages/lib'), { recursive: true });
  const { packageManager } = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url)));
  await fs.writeFile(path.join(repo, 'package.json'), json({ name: 'local', private: true, packageManager,
    dependencies: { example: 'workspace:*' } }));
  await fs.writeFile(path.join(repo, 'pnpm-workspace.yaml'),
    'nodeLinker: hoisted\nverifyDepsBeforeRun: error\npackages:\n  - packages/*\n');
  await fs.writeFile(path.join(repo, '.gitignore'), 'node_modules/\n');
  const pkg = { name: 'example', version: '1.0.0', main: 'index.js', files: ['index.js', 'dist'], exports: { '.': './index.js' } };
  await fs.writeFile(path.join(repo, 'packages/lib/package.json'), json(pkg));
  // Pin the manager even on a fresh machine with no registry metadata.
  const lock = await fs.readFile(new URL('../../pnpm-lock.yaml', import.meta.url), 'utf8');
  const [manager, dependencies] = lock.replaceAll('\r\n', '\n').split('\n---\n');
  assert.ok(dependencies && manager.includes('packageManagerDependencies:'));
  await fs.writeFile(path.join(repo, 'pnpm-lock.yaml'), manager + "\n---\nlockfileVersion: '9.0'\n");
  await releaseCommand(repo, 'pnpm', ['install', '--lockfile-only', '--offline', '--no-frozen-lockfile'],
    { env: process.env, envMode: 'replace' });
  const git = (...args) => releaseCommand(repo, 'git', args);
  await git('init', '--quiet');
  const external = path.join(root, 'operator', 'node_modules/.bin');
  const launchPath = [external, process.env.PATH].join(path.delimiter);
  const events = [], progress = [];
  let revision, contents, expectedPath;
  const run = async (cwd, exe, args, opts) => {
    if (opts?.envMode === 'replace') assert.equal(opts.env.PATH, expectedPath);
    if (exe === 'git' || exe === '/bin/rm') return releaseCommand(cwd, exe, args, opts);
    if (exe === 'pnpm') {
      if (args[0] === 'install') {
        if (contents === 'second' && change === 'version') {
          assert.equal(await fs.realpath(path.join(cwd, 'node_modules/example')), path.join(cwd, 'packages/lib'));
          events.push('refresh');
        } else events.push(args[0]);
      }
      assert.equal(opts.envMode, 'replace');
      assert.equal(opts.env.pnpm_config_store_dir, path.join(root, 'store'));
      assert.equal(Object.hasOwn(opts.env, 'CODEX_THREAD_ID'), false);
      if (args[0] === 'exec') {
        if (contents === 'second' && change !== 'files') {
          assert.equal(opts.env.pnpm_config_verify_deps_before_run, 'error');
          // A stale importer must stop pnpm before it runs the requested program.
          const rootManifest = path.join(cwd, 'package.json');
          const original = await fs.readFile(rootManifest, 'utf8');
          await fs.writeFile(rootManifest, original.replace('workspace:*', 'workspace:^'));
          await assert.rejects(releaseCommand(cwd, exe, ['exec', 'node', '--version'], opts), /ERR_PNPM_VERIFY_DEPS_BEFORE_RUN/);
          await fs.writeFile(rootManifest, original);
        }
        const actual = await releaseCommand(cwd, exe, ['exec', 'node', '-p', "require('example')"], opts);
        assert.equal(actual, contents);
        return;
      }
      return releaseCommand(cwd, exe, args, opts);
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
  for (contents of ['first', 'second', 'explicit-bin']) {
    if (contents === 'second') {
      const next = path.join(root, 'other');
      await git('clone', '--quiet', '--local', repo, next);
      repo = next;
      if (change === 'files') pkg.files.push('bin/helper.js');
      else if (change === 'version') pkg.version = '1.0.1';
      else pkg.exports['./extra'] = extra;
      await fs.writeFile(path.join(repo, 'packages/lib/package.json'), json(pkg));
    }
    process.env.CODEX_THREAD_ID = 'launcher-' + contents;
    await fs.writeFile(path.join(repo, 'packages/lib/index.js'), 'module.exports = ' + json(contents));
    await git('add', '.');
    await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--no-gpg-sign', '--quiet', '-m', contents);
    revision = await git('rev-parse', 'HEAD');
    // Observe the workspace manager's real launcher variables. This outer
    // checkout intentionally has no installation; the producer owns it.
    const bin = path.join(repo, 'node_modules/.bin');
    const userPath = contents === 'explicit-bin' ? bin + path.delimiter + launchPath : launchPath;
    expectedPath = path.dirname(process.execPath) + path.delimiter + userPath;
    const launcher = JSON.parse(await releaseCommand(repo, 'pnpm', ['exec', 'node', '-p',
      "JSON.stringify(Object.fromEntries(['PATH','INIT_CWD','PNPM_PACKAGE_NAME','npm_command','npm_config_user_agent','pnpm_config_verify_deps_before_run','npm_config_verify_deps_before_run'].map(k=>[k,process.env[k]])))"],
    { env: { ...process.env, PATH: userPath, npm_config_verify_deps_before_run: 'false', pnpm_config_verify_deps_before_run: 'false' }, envMode: 'replace' }));
    assert.deepEqual(launcher.PATH.split(path.delimiter).slice(0, 2), [bin, bin]);
    Object.assign(process.env, launcher);
    await withLocalRuntime(repo, cache, run, line => progress.push(line), async () => 'staged', { instance: path.join(root, 'instance') });
    assert.equal(process.env.PATH, launcher.PATH);
    assert.equal(process.env.pnpm_config_verify_deps_before_run, 'false');
    if (contents === 'second') assert.deepEqual(events, ['install', 'check', 'seal',
      ...(change === 'version' ? ['refresh'] : []), 'check', 'seal']);
  }
  assert.deepEqual(events.slice(change === 'version' ? 6 : 5), ['install', 'check', 'seal']);
  assert.ok(progress.some(line => line.includes('ambiguous launcher path')));
  const expected = change === 'version' ? 'Refreshing workspace versions' : 'Reusing verified locked dependencies';
  assert.equal(progress.filter(line => line.startsWith(expected)).length, 1);
  assert.equal(progress.filter(line => line.includes('seal bytes done')).length, change === 'version' ? 3 : 2);
  assert.equal(progress.filter(line => /^Local preparation checkout done elapsedMs=\d+$/.test(line)).length, 3);
}
