import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { artifactIntegrity } from '@xec-sh/ops/release';
import { command } from '../../.xec/commands/verify-xec-archives.js';
import { verifyXecArchives } from '../../.xec/release/verify-xec-archives.js';
import { registry } from '../../.xec/release/registry-reader.js';

const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
const tar = createRequire(new URL('../../apps/omnitron/package.json', import.meta.url))('tar');
const hash = data => createHash('sha256').update(data).digest('hex');
const root = '@xec-sh/cli@0.13.2', core = '@xec-sh/core@0.13.2', native = '@fixture/other-platform@1.0.0';

async function fixture(t, changeManifest, snapshots) {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'xec-archives-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const importer = 'tools/.xec';
  const values = { lockfile: path.join(dir, 'pnpm-lock.yaml'), importer, receipt: path.join(dir, 'receipt.json'),
    archives: path.join(dir, 'archives') };
  await fs.mkdir(values.archives);
  await fs.mkdir(path.join(dir, 'package'));
  const lock = {
    lockfileVersion: '9.0', packages: {},
    importers: { [importer]: { devDependencies: { '@xec-sh/cli': { specifier: '0.13.2', version: '0.13.2' } } } },
    snapshots: snapshots ?? {
      [root]: { dependencies: { '@xec-sh/core': '0.13.2' } },
      [core]: { optionalDependencies: { '@fixture/other-platform': '1.0.0' } },
      [native]: { optional: true },
    },
  };
  const receipt = { registry, importer, archives: [] }, files = {};
  let bytes = 0;
  for (const [id, edges] of Object.entries(lock.snapshots)) {
    const name = id.slice(0, id.lastIndexOf('@')), version = id.slice(id.lastIndexOf('@') + 1);
    const manifest = { name, version, ...edges, scripts: { install: 'must not run' } };
    changeManifest?.(manifest);
    await fs.writeFile(path.join(dir, 'package/package.json'), JSON.stringify(manifest));
    const file = path.join(dir, 'packed.tgz');
    await tar.create({ cwd: dir, file, gzip: true }, ['package/package.json']);
    const archive = await fs.readFile(file), integrity = artifactIntegrity(archive);
    bytes += archive.length;
    files[id] = path.join(values.archives, createHash('sha512').update(archive).digest('hex') + '.tgz');
    await fs.rename(file, files[id]);
    lock.packages[id] = { resolution: { integrity } };
    receipt.archives.push({ name, version, integrity });
  }
  const saveReceipt = async (body = JSON.stringify(receipt)) => {
    await fs.writeFile(values.receipt, body);
    values.receiptSha256 = hash(body);
  };
  const save = async () => {
    const tools = { lockfileVersion: '9.0', importers: { '.': { packageManagerDependencies: { pnpm: { version: '12.16.1' } } } } };
    const body = JSON.stringify(tools) + '\n---\n' + JSON.stringify(lock) + '\n';
    await fs.writeFile(values.lockfile, body);
    receipt.lockSha256 = hash(body);
    await saveReceipt();
  };
  await save();
  return { values, lock, receipt, files, save, saveReceipt, bytes };
}

test('native Xec command requires all evidence and offers no network or fallback flags', async () => {
  const program = () => {
    const cli = new Command().exitOverride().configureOutput({ writeOut() {}, writeErr() {} });
    command(cli);
    return cli;
  };
  const args = ['verify-xec-archives', '--lockfile', 'lock', '--importer', '.', '--archives', 'dir',
    '--receipt', 'file', '--receipt-sha256', 'a'.repeat(64)];
  for (const invalid of [args.slice(0, -2), [...args, '--managed-registry'], [...args, 'extra']])
    await assert.rejects(program().parseAsync(invalid, { from: 'user' }), e => e.code?.startsWith('commander.'));
});

test('offline proof includes transitive and foreign optional archives, excluding unrelated importers', async t => {
  const { values, receipt, lock, save, bytes } = await fixture(t);
  lock.importers['.'] = { dependencies: { other: { version: 'link:elsewhere' } } };
  lock.importers.elsewhere = {};
  await save();
  assert.deepEqual(await verifyXecArchives(values), {
    mode: 'offline', registry, importer: values.importer, xecVersion: '0.13.2', lockSha256: receipt.lockSha256,
    receiptSha256: values.receiptSha256, packages: 3, snapshots: 3, bytes,
  });
  await assert.rejects(verifyXecArchives({ ...values, importer: '.' }), /No reachable Xec/);
  await assert.rejects(verifyXecArchives(values, AbortSignal.abort()), { name: 'AbortError' });
});

test('only the selected SDK peer snapshot supplies the five transitive Xec roots', async t => {
  const version = '0.13.3', sdk = '@omnitron-dev/omnitron@0.4.30';
  const names = ['core', 'kit', 'loader', 'ops', 'ssh'].map(name => '@xec-sh/' + name);
  const { values, receipt, lock, save, bytes, files } = await fixture(t, undefined, {
    ...Object.fromEntries(names.map(name => [name + '@' + version, {}])),
    ['@xec-sh/loader@' + version]: { optionalDependencies: { binary: 'npm:' + native } },
    [native]: { optional: true },
  });
  values.importer = receipt.importer = '.';
  lock.importers = {
    '.': { dependencies: {
      // Reach this snapshot outside Xec first. It still needs an archive below.
      external: { version: native }, sdk: { version: sdk + '(peer@1.0.0)' },
    } },
    other: { dependencies: { sdk: { version: sdk + '(peer@2.0.0)' } } },
  };
  lock.snapshots[sdk + '(peer@1.0.0)'] = { dependencies: Object.fromEntries(names.map(name => [name, version])) };
  lock.snapshots[sdk + '(peer@2.0.0)'] = { dependencies: { '@xec-sh/core': '0.13.2' } };
  lock.snapshots[core] = {};
  lock.packages[core] = { resolution: { integrity: artifactIntegrity(Buffer.from('unreachable')) } };
  await save();
  assert.deepEqual(await verifyXecArchives(values), {
    mode: 'offline', registry, importer: '.', xecVersion: version, lockSha256: receipt.lockSha256,
    receiptSha256: values.receiptSha256, packages: 6, snapshots: 6, bytes,
  });
  receipt.archives.push({ name: '@xec-sh/core', version: '0.13.2', integrity: lock.packages[core].resolution.integrity });
  await save();
  await assert.rejects(verifyXecArchives(values), /Unexpected/);
  receipt.archives.pop();
  await save();
  await fs.unlink(files[native]);
  await assert.rejects(verifyXecArchives(values), /Missing.*other-platform/);
});

test('relative importer cycles terminate and aliases keep the selected package identity', async t => {
  const { values, lock, save } = await fixture(t);
  lock.importers[values.importer] = { dependencies: { shared: { version: 'link:../shared' } } };
  lock.importers['tools/shared'] = {
    dependencies: { back: { version: 'link:../.xec' }, tool: { version: 'npm:' + root } },
    devDependencies: { '@xec-sh/cli': { version: '0.13.3' } },
  };
  await save();
  assert.equal((await verifyXecArchives(values)).packages, 3);
  lock.importers['tools/shared'].dependencies.back.version = 'link:../../../outside';
  await save();
  await assert.rejects(verifyXecArchives(values), /escapes/);
  lock.importers['tools/shared'].dependencies.back.version = 'link:../absent';
  await save();
  await assert.rejects(verifyXecArchives(values), /Missing linked importer/);
  lock.importers['tools/shared'].dependencies.back.version = 'link:../.xec';
  lock.snapshots[root].dependencies['@xec-sh/core'] = 'link:../shared';
  await save();
  await assert.rejects(verifyXecArchives(values), /Workspace link in the Xec/);
});

test('shared archive bytes must satisfy every reachable peer context', async t => {
  const { values, lock, save } = await fixture(t);
  lock.importers[values.importer] = { dependencies: {
    toolA: { version: root + '(peer@1.0.0)' }, toolB: { version: root + '(peer@2.0.0)' },
  } };
  lock.snapshots[root + '(peer@1.0.0)'] = lock.snapshots[root];
  lock.snapshots[root + '(peer@2.0.0)'] = lock.snapshots[root];
  await save();
  const result = await verifyXecArchives(values);
  assert.equal(result.packages, 3);
  assert.equal(result.snapshots, 4);
  lock.snapshots[root + '(peer@2.0.0)'] = {};
  await save();
  await assert.rejects(verifyXecArchives(values), /dependency absent/);
});

test('legacy names outside Xec retain their case without becoming registry requests', async t => {
  const { values, lock, save } = await fixture(t);
  lock.importers[values.importer] = { dependencies: { Runner: { version: 'LegacyTool@1.0.0' } } };
  lock.snapshots['LegacyTool@1.0.0'] = { dependencies: { toolA: root } };
  lock.snapshots['legacytool@1.0.0'] = { dependencies: { toolA: '@xec-sh/cli@0.13.3' } };
  await save();
  assert.equal((await verifyXecArchives(values)).packages, 3);
  lock.snapshots[core].dependencies = { extra: 'LegacyTool@1.0.0' };
  await save();
  await assert.rejects(verifyXecArchives(values), /canonical registry package name/);
});

test('rejects untrusted, stale, ambiguous, unsanitized and incomplete evidence', async t => {
  const { values, receipt, saveReceipt } = await fixture(t);
  await assert.rejects(verifyXecArchives({ ...values, receiptSha256: '0'.repeat(64) }), /Trusted receipt/);
  const archives = receipt.archives;
  for (const changes of [
    { registry: 'https://other.invalid/' }, { importer: '.' }, { lockSha256: 'b'.repeat(64) },
    { archives: archives.slice(0, -1) }, { archives: [...archives, archives[0]] },
    { archives: [{ ...archives[0], integrity: archives[1].integrity }, ...archives.slice(1)] },
    { archives: [{ ...archives[0], file: '../unsafe' }, ...archives.slice(1)] },
  ]) {
    await saveReceipt(JSON.stringify({ ...receipt, ...changes }));
    await assert.rejects(verifyXecArchives(values), /receipt/i);
  }
  await saveReceipt('{"registry":"https://other.invalid/",' + JSON.stringify(receipt).slice(1));
  await assert.rejects(verifyXecArchives(values), /ambiguous JSON/);
});

test('a trusted metadata receipt cannot replace absent, linked, unpacked or modified archives', async t => {
  const { values, files } = await fixture(t);
  const original = files[native] + '.original';
  await fs.rename(files[native], original);
  await assert.rejects(verifyXecArchives(values), /Missing.*other-platform/);
  await fs.symlink(original, files[native]);
  await assert.rejects(verifyXecArchives(values), /invalid original archive/);
  await fs.unlink(files[native]);
  await fs.writeFile(files[native], '{}');
  await assert.rejects(verifyXecArchives(values), /SHA-512/);
  await fs.copyFile(original, files[native]);
  await fs.appendFile(files[native], 'changed');
  await assert.rejects(verifyXecArchives(values), /SHA-512/);
});

test('exact snapshot traversal refuses alternate sources and missing edges even with a fresh digest', async t => {
  const { values, lock, receipt, save } = await fixture(t);
  lock.packages[native].resolution.tarball = 'file:alternate.tgz';
  await save();
  await assert.rejects(verifyXecArchives(values), /alternate locations/);
  delete lock.packages[native].resolution.tarball;
  lock.snapshots[root].dependencies['@xec-sh/core'] = '0.13.3';
  await save();
  await assert.rejects(verifyXecArchives(values), /Mixed Xec/);
  lock.snapshots[root].dependencies['@xec-sh/core'] = '0.13.2(peer@1.0.0)';
  await save();
  await assert.rejects(verifyXecArchives(values), /Missing locked snapshot/);
  lock.snapshots[root].dependencies['@xec-sh/core'] = '0.13.2';
  delete lock.snapshots[core].optionalDependencies;
  delete lock.snapshots[native];
  delete lock.packages[native];
  receipt.archives.pop();
  await save();
  await assert.rejects(verifyXecArchives(values), /dependency absent/);
});

test('manifest identity and dependencies are checked inside the original gzip archive', async t => {
  const swapped = await fixture(t, manifest => { if (manifest.name === '@xec-sh/core') manifest.version = '0.13.3'; });
  await assert.rejects(verifyXecArchives(swapped.values), /identity mismatch/);
  const missing = await fixture(t, manifest => {
    if (manifest.name === '@xec-sh/core') manifest.dependencies = { undeclared: '1.0.0' };
  });
  await assert.rejects(verifyXecArchives(missing.values), /dependency absent/);
});
