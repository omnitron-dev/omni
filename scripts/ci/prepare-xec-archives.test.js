import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { artifactIntegrity } from '@xec-sh/ops/release';
import { command } from '../../.xec/commands/prepare-xec-archives.js';
import { prepareXecArchives } from '../../.xec/release/prepare-xec-archives.js';
import { registry } from '../../.xec/release/registry-reader.js';
import { verifyXecArchives } from '../../.xec/release/verify-xec-archives.js';

const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
const tar = createRequire(new URL('../../apps/omnitron/package.json', import.meta.url))('tar');
const hash = data => createHash('sha256').update(data).digest('hex');
const sample = 'ephemeral-transport-test-only';
const core = '@xec-sh/core@0.13.3', extra = 'fixture@1.0.0';
const response = (url, body, init) => Object.defineProperty(new Response(body, init), 'url', { value: url.href });

async function fixture(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'prepare-xec-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const output = path.join(dir, 'data'), lockfile = path.join(dir, 'pnpm-lock.yaml');
  const values = { output, importer: '.', lockfile, managedRegistry: true };
  await fs.mkdir(output, { mode: 0o700 });
  await fs.mkdir(path.join(dir, 'package'));
  const lock = {
    lockfileVersion: '9.0', packages: {}, importers: { '.': { dependencies: { '@xec-sh/core': { version: '0.13.3' } } } },
    snapshots: { [core]: { optionalDependencies: { fixture: '1.0.0' } }, [extra]: { optional: true } },
  };
  const objects = new Map(), files = {};
  for (const [id, manifest] of Object.entries(lock.snapshots)) {
    const name = id.slice(0, id.lastIndexOf('@')), version = id.slice(id.lastIndexOf('@') + 1);
    await fs.writeFile(path.join(dir, 'package/package.json'), JSON.stringify({ name, version, ...manifest }));
    const file = path.join(dir, 'packed.tgz');
    await tar.create({ cwd: dir, file, gzip: true }, ['package/package.json']);
    const content = await fs.readFile(file);
    objects.set(registry + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz', content);
    files[id] = path.join(output, createHash('sha512').update(content).digest('hex') + '.tgz');
    lock.packages[id] = { resolution: { integrity: artifactIntegrity(content) } };
  }
  async function save() {
    const body = JSON.stringify(lock);
    values.lockSha256 = hash(body);
    await fs.writeFile(lockfile, body);
  }
  await save();
  const calls = { reader: 0, urls: [] };
  const adapter = {
    async session(_root, target, role) {
      calls.reader++;
      assert.equal(target, registry);
      assert.equal(role, 'reader');
      return sample;
    },
    async request(url, options) {
      calls.urls.push(url.href);
      assert.equal(options.headers.authorization, 'Bearer ' + sample);
      assert.equal(options.headers['accept-encoding'], 'identity');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      assert.ok(objects.has(url.href));
      return response(url, objects.get(url.href));
    },
  };
  return { values, output, lock, save, objects, files, adapter, calls };
}

test('Xec acquisition requires explicit managed reader and reviewed lock, with no alternate registry flag', async () => {
  const args = ['prepare-xec-archives', '--lockfile', 'lock', '--importer', '.', '--output', 'data',
    '--lock-sha256', '1'.repeat(64), '--managed-registry'];
  for (const invalid of [args.slice(0, -1), [...args, '--registry', 'https://other.invalid/'], [...args, 'extra']]) {
    const cli = new Command().exitOverride().configureOutput({ writeOut() {}, writeErr() {} });
    command(cli);
    await assert.rejects(cli.parseAsync(invalid, { from: 'user' }), e => e.code?.startsWith('commander.'));
  }
});

test('canonical managed reads emit a sanitized receipt verifiable offline, with explicit exact and cross-lock reuse', async t => {
  const { values, output, adapter, calls, objects, lock, save } = await fixture(t);
  const result = await prepareXecArchives(values, adapter);
  assert.deepEqual(calls.urls, [...objects.keys()]);
  assert.equal(calls.reader, 1);
  assert.equal(result.downloaded, 2);
  const receipt = path.join(output, result.receiptSha256 + '.json');
  assert.equal(hash(await fs.readFile(receipt)), result.receiptSha256);
  assert.equal((await fs.readdir(output)).length, 3);
  for (const file of await fs.readdir(output)) {
    assert.equal((await fs.stat(path.join(output, file))).mode & 0o777, 0o600);
    assert.equal((await fs.readFile(path.join(output, file))).includes(sample), false);
  }
  const offline = await verifyXecArchives({ ...values, archives: output, receipt, receiptSha256: result.receiptSha256 });
  assert.equal(offline.bytes, result.bytes);
  assert.equal(offline.packages, 2);
  await assert.rejects(prepareXecArchives(values, adapter), /Existing archive/);
  values.reuseSha256 = [result.receiptSha256];
  const reused = await prepareXecArchives(values, adapter);
  assert.equal(reused.receiptSha256, result.receiptSha256);
  assert.equal(reused.reused, 2);
  lock.importers.other = {};
  await save();
  const next = await prepareXecArchives(values, adapter);
  assert.notEqual(next.receiptSha256, result.receiptSha256);
  assert.equal(next.downloaded, 0);
  assert.equal(calls.reader, 1);
  assert.equal(calls.urls.length, 2);
  assert.equal((await fs.readdir(output)).length, 4);
});

test('a changed lock, non-private directory or alternate tarball fails before opening the reader', async t => {
  const { values, output, lock, save, adapter, calls } = await fixture(t);
  await assert.rejects(prepareXecArchives({ ...values, lockSha256: '0'.repeat(64) }, adapter), /lockfile differs/);
  await fs.chmod(output, 0o755);
  await assert.rejects(prepareXecArchives(values, adapter), /private output/);
  await fs.chmod(output, 0o700);
  lock.packages[extra].resolution.tarball = 'https://other.invalid/fixture.tgz';
  await save();
  await assert.rejects(prepareXecArchives(values, adapter), /alternate locations/);
  assert.equal(calls.reader, 0);
  assert.deepEqual(await fs.readdir(output), []);
});

test('session and transport failures cannot disclose tokens or commit a partial collection', async t => {
  const { values, output, adapter } = await fixture(t);
  const fail = async () => { throw Error(sample); };
  await assert.rejects(prepareXecArchives(values, { ...adapter, session: fail }), { message: 'Managed registry reader unavailable' });
  for (const bad of [
    fail,
    url => response(url, sample, { status: 302 }),
    () => response(new URL('https://other.invalid/'), sample),
    url => response(url, sample, { headers: { 'content-length': String(64 * 1024 ** 2 + 1) } }),
    url => response(url, sample, { headers: { 'content-encoding': 'gzip' } }),
    url => response(url, 'incorrect data'),
  ]) {
    const request = (url, options) => url.pathname.startsWith('/fixture/') ? bad(url) : adapter.request(url, options);
    await assert.rejects(prepareXecArchives(values, { ...adapter, request }), error =>
      /unavailable or invalid|SHA-512 mismatch/.test(error.message) && !String(error.stack).includes(sample));
    assert.deepEqual(await fs.readdir(output), []);
  }
});

test('cancellation, overlapping writers and a late path collision preserve existing data', async t => {
  const { values, output, files, adapter } = await fixture(t);
  const abort = new AbortController();
  await assert.rejects(prepareXecArchives(values, {
    ...adapter, signal: abort.signal, request(url, options) {
      abort.abort();
      return adapter.request(url, options);
    },
  }), { name: 'AbortError' });
  assert.deepEqual(await fs.readdir(output), []);
  const request = async (url, options) => {
    if (url.pathname.startsWith('/fixture/')) {
      await assert.rejects(prepareXecArchives(values, adapter), { code: 'EEXIST' });
      await fs.writeFile(files[extra], 'unrelated');
    }
    return adapter.request(url, options);
  };
  await assert.rejects(prepareXecArchives(values, { ...adapter, request }), { code: 'EEXIST' });
  assert.deepEqual(await fs.readdir(output), [path.basename(files[extra])]);
  assert.equal(await fs.readFile(files[extra], 'utf8'), 'unrelated');
});

test('reuse never falls back to a live download for modified original evidence', async t => {
  const { values, files, adapter, calls } = await fixture(t);
  const { receiptSha256 } = await prepareXecArchives(values, adapter);
  await fs.appendFile(files[extra], 'modified');
  await assert.rejects(prepareXecArchives({ ...values, reuseSha256: [receiptSha256] }, adapter), /SHA-512/);
  assert.equal(calls.reader, 1);
});

test('a lockfile change during acquisition invalidates the entire new batch', async t => {
  const { values, output, adapter } = await fixture(t);
  const request = async (url, options) => {
    if (url.pathname.startsWith('/fixture/')) await fs.appendFile(values.lockfile, '\n');
    return adapter.request(url, options);
  };
  await assert.rejects(prepareXecArchives(values, { ...adapter, request }), /Lockfile changed/);
  assert.deepEqual(await fs.readdir(output), []);
});
