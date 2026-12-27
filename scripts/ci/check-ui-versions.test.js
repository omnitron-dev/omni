import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { command, writeUiVersionReport } from '../../.xec/commands/check-ui-versions.js';
import { checkUiVersions } from '../../.xec/release/check-ui-versions.js';
import { registry } from '../../.xec/release/registry-reader.js';

const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
const sample = 'private-fixture-only';
const online = { managedRegistry: true };
const edge = (specifier, version) => ({ specifier, version });
const response = (url, body, init) => Object.defineProperty(new Response(body, init), 'url', { value: url.href });
const lumen = 'packages/lumen', prism = 'packages/prism';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'ui-versions-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const manifests = { '.': { devDependencies: { '@xec-sh/cli': '^0.13.2', unrelated: '*' } } };
  const patch = 'c'.repeat(64);
  const compiler = '@tools/compiler@2.0.1(patch_hash=' + patch + ')(view@3.1.0)';
  const graph = { lockfileVersion: '9.0', importers: {}, packages: {}, snapshots: {},
    patchedDependencies: { '@tools/compiler@2.0.1': patch } };
  for (const pkg of ['lumen', 'lumen-ast', 'lumen-migrate', 'lumen-ui', 'prism']) {
    manifests['packages/' + pkg] = { name: '@omnitron-dev/' + pkg, version: '1.1.0' };
    graph.importers['packages/' + pkg] = {};
  }
  manifests[lumen].dependencies = { '@omnitron-dev/prism': 'workspace:*', compiler: 'npm:@tools/compiler@^2.0.0' };
  manifests[prism].peerDependencies = { view: '^3.0.0' };
  manifests[prism].optionalDependencies = { extra: '^1.0.0' };
  graph.importers['.'] = { devDependencies: { '@xec-sh/cli': edge('0.13.2', '0.13.2') } };
  graph.importers[lumen].dependencies = {
    '@omnitron-dev/prism': edge('workspace:*', 'link:../prism'),
    compiler: edge('npm:@tools/compiler@^2.0.0', compiler),
  };
  graph.importers[prism] = {
    dependencies: { view: edge('^3.0.0', '3.1.0') },
    optionalDependencies: { extra: edge('^1.0.0', '1.0.0-beta.2') },
  };
  for (const id of ['@xec-sh/cli@0.13.2', compiler, 'view@3.1.0', 'extra@1.0.0-beta.2']) {
    graph.packages[id.split('(', 1)[0]] = {};
    graph.snapshots[id] = {};
  }
  const lock = path.join(root, 'pnpm-lock.yaml');
  const manager = { lockfileVersion: '9.0', importers: { '.': { packageManagerDependencies: { pnpm: { version: '12.16.1' } } } } };
  async function save() {
    for (const [name, body] of Object.entries(manifests)) {
      await fs.mkdir(path.join(root, name), { recursive: true });
      await fs.writeFile(path.join(root, name, 'package.json'), JSON.stringify(body));
    }
    await fs.writeFile(lock, [manager, graph].map(value => '---\n' + JSON.stringify(value) + '\n').join(''));
  }
  await save();
  const calls = { sessions: 0, names: [], active: 0 };
  const adapter = {
    root,
    async session(cwd, target, role) {
      calls.sessions++;
      assert.deepEqual([cwd, target, role], [root, registry, 'reader']);
      return sample;
    },
    async request(url, options) {
      assert.equal(++calls.active, 1);
      await Promise.resolve();
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.authorization, 'Bearer ' + sample);
      assert.ok(options.signal instanceof AbortSignal);
      const name = decodeURIComponent(url.pathname.slice(1));
      assert.equal(url.href, registry + name.replace('/', '%2f'));
      calls.names.push(name);
      const releases = {
        '@xec-sh/cli': ['0.13.2', '0.13.3'],
        '@tools/compiler': ['2.0.1', '2.1.0', '3.0.0', '4.0.0-beta.1'],
        view: ['3.1.0', '3.10.0', '3.2.0'],
        extra: ['1.0.0-beta.2'],
      }[name] ?? ['1.0.0'];
      const versions = Object.fromEntries(releases.map(v => [v, { dist: { tarball: 'https://unused.invalid/' } }]));
      calls.active--;
      return response(url, JSON.stringify({ name, versions, 'dist-tags': { latest: releases.at(-1) } }));
    },
  };
  return { adapter, graph, manifests, lock, save, calls };
}

test('UI version checks require one explicit mode, without registry or credential options', async () => {
  const program = new Command();
  command(program);
  assert.match(program.commands[0].description(), /Xec and Kysera/);
  for (const flags of [['--offline', '--managed-registry'], ['--registry', 'https://other.invalid/'], ['--offline', 'extra']]) {
    const cli = new Command().exitOverride().configureOutput({ writeOut() {}, writeErr() {} });
    command(cli);
    await assert.rejects(cli.parseAsync(['check-ui-versions', ...flags], { from: 'user' }), e => e.code?.startsWith('commander.'));
  }
  await assert.rejects(checkUiVersions({}), /Select either/);
});

test('incomplete inventories reach a slow pipe in full before the CLI reports failure', async () => {
  const report = { complete: false, rows: Array(2000).fill({ name: 'example', status: 'unavailable' }) };
  let received;
  const output = new Writable({
    highWaterMark: 1024,
    write(chunk, encoding, done) {
      setImmediate(() => {
        received = chunk.toString();
        done();
      });
    },
  });
  await assert.rejects(writeUiVersionReport(report, output), /Incomplete UI version check/);
  assert.equal(received, JSON.stringify(report) + '\n');
});

test('offline inventory uses the actual linked, aliased, peer and overridden selections without a session', async t => {
  const { adapter, graph, calls, save } = await fixture(t);
  const result = await checkUiVersions({ offline: true }, adapter);
  assert.equal(result.complete, true);
  assert.deepEqual(result.counts, { offline: 10 });
  assert.equal(result.packages, 9);
  assert.equal(result.rows.find(row => row.slot === '@omnitron-dev/prism').current, '1.1.0');
  const compiler = result.rows.find(row => row.slot === 'compiler');
  assert.deepEqual([compiler.name, compiler.current], ['@tools/compiler', '2.0.1']);
  const tool = result.rows.find(row => row.slot === '@xec-sh/cli');
  assert.deepEqual([tool.current, tool.range, tool.lockRange], ['0.13.2', '^0.13.2', '0.13.2']);
  delete graph.importers[prism].dependencies.view;
  await save();
  const partial = await checkUiVersions({ offline: true }, adapter);
  assert.equal(partial.complete, false);
  assert.equal(partial.counts['lock-missing'], 1);
  assert.deepEqual(calls, { sessions: 0, names: [], active: 0 });
});

test('one sequential reader pass separates stable releases, tags, local candidates and range constraints', async t => {
  const { adapter, calls, lock } = await fixture(t);
  const before = await fs.readFile(lock);
  const result = await checkUiVersions(online, adapter);
  assert.equal(result.complete, true);
  assert.deepEqual(result.counts, { 'local-ahead': 6, 'outside-range': 2, 'new-stable': 1, 'no-stable': 1 });
  const row = name => result.rows.find(item => item.name === name);
  assert.equal(row('view').latestStable, '3.10.0');
  assert.equal(row('@tools/compiler').latestStable, '3.0.0');
  assert.equal(row('@tools/compiler').latestTag, '4.0.0-beta.1');
  assert.equal(row('@tools/compiler').latestInRange, '2.1.0');
  assert.equal(row('@xec-sh/cli').latestInRange, '0.13.3');
  assert.equal(row('@xec-sh/cli').latestAllowed, '0.13.2');
  assert.equal(row('@omnitron-dev/prism').currentPublished, false);
  assert.equal(row('extra').latestStable, null);
  assert.equal(calls.sessions, 1);
  assert.deepEqual(calls.names, [...new Set(result.rows.map(item => item.name))].sort());
  assert.equal(JSON.stringify(result).includes(sample), false);
  assert.deepEqual(await fs.readFile(lock), before);
});

test('tracks release siblings without reading their unrelated dependencies or private workspaces', async t => {
  const { adapter, manifests, graph, save, calls } = await fixture(t);
  manifests['apps/example'] = { name: '@omnitron-dev/example', version: '1.0.0', dependencies: { unrelated: '*' } };
  manifests['tools/local'] = { name: '@omnitron-dev/local', version: '1.0.0', private: true };
  graph.importers['apps/example'] = {};
  graph.importers['tools/local'] = {};
  await save();
  const report = await checkUiVersions(online, adapter);
  assert.equal(report.rows.filter(r => r.section === 'package').length, 6);
  assert.equal(report.rows.find(r => r.name === '@omnitron-dev/example').status, 'current');
  assert(!calls.names.includes('unrelated'));
  assert(!calls.names.includes('@omnitron-dev/local'));
});

test('inventories direct, optional, peer and aliased Kysera declarations across workspaces exactly once per package', async t => {
  const { adapter, manifests, graph, save, calls } = await fixture(t);
  const importer = 'packages/database';
  const core = '@kysera/core', dal = '@kysera/dal';
  const ref = '0.10.2(kysely@0.29.8)';
  manifests[importer] = { name: '@omnitron-dev/database', version: '1.1.0',
    dependencies: { [core]: '^0.10.2', unrelated: '*' }, optionalDependencies: { [dal]: '^0.10.2' },
    peerDependencies: { [core]: '^0.10.0' } };
  graph.importers[importer] = {
    dependencies: { [core]: edge('^0.10.2', ref) },
    optionalDependencies: { [dal]: edge('^0.10.2', ref) },
  };
  manifests['.'].devDependencies.database = 'npm:@kysera/core@^0.10.2';
  graph.importers['.'].devDependencies.database = edge('npm:@kysera/core@^0.10.2', core + '@' + ref);
  for (const name of [core, dal]) {
    graph.packages[name + '@0.10.2'] = {};
    graph.snapshots[name + '@' + ref] = {};
  }
  await save();
  const rows = report => report.rows.filter(row => row.name.startsWith('@kysera/'));
  const local = await checkUiVersions({ offline: true }, adapter);
  assert.equal(local.complete, true);
  assert.equal(calls.sessions, 0);
  assert.deepEqual(rows(local).map(row => row.section).sort(), ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']);
  assert(rows(local).every(row => row.current === '0.10.2'));
  const report = await checkUiVersions(online, { ...adapter, request: async (url, options) => {
    const fallback = await adapter.request(url, options);
    const name = decodeURIComponent(url.pathname.slice(1));
    if (name !== core && name !== dal) return fallback;
    return response(url, JSON.stringify({ name, versions: { '0.10.2': {}, '0.10.4': {}, '0.10.5-rc.1': {} } }));
  } });
  assert(rows(report).every(row => row.status === 'new-stable' && row.latestAllowed === '0.10.4'));
  assert.deepEqual(calls.names.filter(name => name.startsWith('@kysera/')), [core, dal]);
  assert(!calls.names.includes('unrelated'));
  delete graph.importers[importer].optionalDependencies[dal];
  await save();
  assert.equal((await checkUiVersions({ offline: true }, adapter)).counts['lock-missing'], 1);
});

test('protected Xec and Kysera names cannot be redirected by either manifest or lockfile aliases', async t => {
  const { adapter, manifests, graph, save, calls } = await fixture(t);
  for (const slot of ['@kysera/core', '@xec-sh/cli']) {
    const declared = manifests['.'].devDependencies;
    const selected = graph.importers['.'].devDependencies;
    const foreign = 'npm:@other/substitute@^1.0.0';
    declared[slot] = foreign;
    await save();
    await assert.rejects(checkUiVersions(online, adapter), /Unsupported declaration/);
    declared[slot] = '^1.0.0';
    selected[slot] = edge(foreign, '1.0.0');
    await save();
    await assert.rejects(checkUiVersions(online, adapter), /Unsupported declaration/);
    delete declared[slot];
    delete selected[slot];
  }
  assert.equal(calls.sessions, 0);
});

test('flags exact lock patches and a candidate requiring a different direct peer', async t => {
  const { adapter, graph, manifests, save, calls } = await fixture(t);
  const hash = 'a'.repeat(64);
  graph.patchedDependencies['view@3.1.0'] = hash;
  const ref = '3.1.0(patch_hash=' + hash + ')';
  graph.importers[prism].dependencies.view.version = ref;
  graph.snapshots['view@' + ref] = {};
  manifests[prism].devDependencies = { runner: '2.0.0' };
  graph.importers[prism].devDependencies = { runner: edge('2.0.0', '2.0.0') };
  graph.packages['runner@2.0.0'] = {};
  graph.snapshots['runner@2.0.0'] = {};
  await save();
  const result = await checkUiVersions(online, { ...adapter, request: (url, options) => {
    if (url.pathname !== '/view') return adapter.request(url, options);
    return response(url, JSON.stringify({ name: 'view', versions: {
      '3.1.0': {}, '3.2.0': { peerDependencies: { runner: '2.1.0', unrelated: '^1' } },
    } }));
  } });
  const view = result.rows.find(r => r.name === 'view');
  assert.equal(view.patchHash, hash);
  assert.deepEqual(view.peerConflicts, [{ name: 'runner', current: '2.0.0', required: '2.1.0' }]);
  assert(!calls.names.includes('unrelated'));
  graph.patchedDependencies['view@3.1.0'] = 'b'.repeat(64);
  await save();
  await assert.rejects(checkUiVersions({ offline: true }, adapter), /patch context/);
  delete graph.patchedDependencies['view@3.1.0'];
  await save();
  await assert.rejects(checkUiVersions({ offline: true }, adapter), /patch context/);
});

test('absent packages differ from failed, redirected, oversized or invalid responses and no secrets escape', async t => {
  const { adapter } = await fixture(t);
  const result = await checkUiVersions(online, { ...adapter, request: async url => {
    if (url.pathname === '/view') return response(url, sample, { status: 404 });
    if (url.pathname === '/extra') throw Error(sample);
    if (url.pathname.endsWith('cli')) return response(url, sample, { headers: { 'content-length': '50000000' } });
    if (url.pathname.endsWith('compiler')) return response(new URL('https://other.invalid/'), sample);
    return response(url, JSON.stringify({ name: sample, versions: {} }));
  } });
  assert.equal(result.complete, false);
  assert.deepEqual(result.counts, { unavailable: 9, 'not-found': 1 });
  assert.equal(JSON.stringify(result).includes(sample), false);
  await assert.rejects(checkUiVersions(online, { ...adapter, session: async () => { throw Error(sample); } }),
    { message: 'Managed registry reader unavailable' });
});

test('malformed aliases, links and missing peer contexts fail before the reader opens', async t => {
  const { adapter, calls, manifests, graph, save } = await fixture(t);
  const deps = manifests[lumen].dependencies;
  const original = deps.compiler;
  deps.compiler = 'npm:@scope/../secret@^2.0.0';
  await save();
  await assert.rejects(checkUiVersions(online, adapter), /Unsupported declaration/);
  deps.compiler = original;
  const links = graph.importers[lumen].dependencies;
  links['@omnitron-dev/prism'].version = 'link:../lumen';
  await save();
  await assert.rejects(checkUiVersions(online, adapter), /Invalid workspace link/);
  links['@omnitron-dev/prism'].version = 'link:../prism';
  links.compiler.version = '@tools/compiler@2.0.1(view@3.0.0)';
  await save();
  await assert.rejects(checkUiVersions(online, adapter), /Invalid locked package/);
  assert.equal(calls.sessions, 0);
});
