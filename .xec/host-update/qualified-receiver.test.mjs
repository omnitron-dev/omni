import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sealRuntimeArtifact } from '../../apps/omnitron/src/shared/runtime-artifact.ts';
import { command } from '../commands/host-receiver.js';
import { checkReceiverInventory, prepareQualifiedReceiver } from './receiver.js';
import { sha256 } from './tree-verifier.js';
import pin from './linux-fs.json' with { type: 'json' };

const { Command } = createRequire(import.meta.resolve('@xec-sh/cli'))('commander');
const archive = Buffer.from('inert bytes that cannot be unpacked or run');
const entry = { commit: 'a'.repeat(40), platform: 'linux', arch: 'x64', nodeVersion: 'v24.10.0',
  artifact: 'b'.repeat(64), archive: sha256(archive), bytes: archive.length };
const receipt = Buffer.from(JSON.stringify(entry) + '\n');
const catalogReview = sha256(receipt);
const verifier = { name: '@xec-sh/linux-fs', version: pin.version, source: pin.source,
  integrity: pin.integrity, runId: pin.runId, attempt: pin.attempt, platform: 'linux', arch: entry.arch,
  sha256: pin.sha256['verify-tree-x64'] };
const ci = { schema: 1, kind: 'receiver-inventory', activationAuthorized: false, readerArtifact: 'c'.repeat(64),
  catalogReview, entry, verifier, manifestSha256: 'e'.repeat(64),
  tree: { schema: 1, sha256: 'd'.repeat(64), entries: 7, bytes: 99 } };

test('installation requires the CI proof, the original catalog and the exact helper release', () => {
  checkReceiverInventory(structuredClone(ci), entry, catalogReview, verifier);
  for (const change of [{ schema: 2 }, { kind: 'other' }, { activationAuthorized: true },
    { readerArtifact: entry.artifact }, { catalogReview: ci.manifestSha256 }, { extra: true },
    { manifestSha256: '' }, { tree: { ...ci.tree, entries: 0 } },
    { verifier: { ...verifier, runId: verifier.runId + 1 } }, { verifier: { ...verifier, arch: 'arm64' } },
    ...[{ archive: entry.artifact }, { bytes: 99 }, { commit: 'd'.repeat(40) }, { nodeVersion: 'v22.0.0' },
      { arch: 'arm64' }, { platform: 'darwin' }].map(delta => ({ entry: { ...entry, ...delta } }))])
    assert.throws(() => checkReceiverInventory({ ...ci, ...change }, entry, catalogReview, verifier));
});

test('omitting any qualification input fails before touching the controller', async () => {
  const full = { operatorDirectory: '/operator', operatorReview: 'f'.repeat(64),
    qualification: '/proof', qualificationSha256: '1'.repeat(64) };
  for (const field of Object.keys(full)) {
    const values = { ...full };
    delete values[field];
    await assert.rejects(prepareQualifiedReceiver('/unused', values), /qualification/);
  }
  const cli = new Command();
  command(cli);
  cli.commands[0].exitOverride().configureOutput({ writeErr() {} });
  await assert.rejects(cli.parseAsync(['host-receiver', '/unused', '--reader-artifact', ci.readerArtifact,
    '--receiver-artifact', entry.artifact, '--catalog-entry', '/entry', '--catalog-review', catalogReview,
    '--linux-fs', '/linux-fs.tgz', '--output', '/output'], { from: 'user' }), /operator-directory/);
});

// The tiny reader fixture implements only the two installed SDK methods used
// by the controller. There is no extraction module, tree or runnable archive.
if (process.env.XEC_LINUX_FS_ARCHIVE) test('CLI rebinds only the CI reader and rejects archive and proof drift', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'qualified-receiver-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'controller'), reader = path.join(root, 'reader');
  const dist = path.join(reader, 'packages/0/dist'), services = path.join(dist, 'services');
  const slot = path.join(home, 'kernel-catalog', [entry.commit, entry.platform, entry.arch, entry.nodeVersion].join('-'));
  const op = path.join(root, 'operator'), proof = path.join(root, 'proof.json'), output = path.join(root, 'output');
  await fs.mkdir(services, { recursive: true });
  await fs.mkdir(slot, { recursive: true });
  await fs.mkdir(op);
  await fs.writeFile(proof, JSON.stringify(ci));
  await fs.writeFile(path.join(slot, 'build.json'), receipt);
  await fs.writeFile(path.join(slot, 'runtime.tgz'), archive);
  await fs.writeFile(path.join(dist, 'BUILD.json'), JSON.stringify({ commit: '3'.repeat(40), dirty: false }));
  await fs.writeFile(path.join(reader, 'package.json'), JSON.stringify({ type: 'module' }));
  const helper = `
    import { readFileSync } from 'node:fs';
    import { createHash } from 'node:crypto';
    const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
  `;
  await fs.writeFile(path.join(services, 'fleet-receiver-inputs.js'), helper + `
    export function receiverCatalogReview(dir, review, file, sha) {
      if (dir !== ${JSON.stringify(op)} || review !== '4'.repeat(64) || digest(file) !== sha) throw Error('proof drift');
      return JSON.parse(readFileSync(file, 'utf8'));
    }`);
  await fs.writeFile(path.join(services, 'kernel-catalog.js'), helper + `
    export function resolveKernelBuild(commit, entry, home) {
      const archive = home + '/kernel-catalog/' + [commit, entry.platform, entry.arch, entry.nodeVersion].join('-') + '/runtime.tgz';
      if (digest(archive) !== entry.archive) throw Error('archive drift');
      return { archive, entry };
    }`);
  const { sha256: readerArtifact } = await sealRuntimeArtifact(reader, 1);
  await fs.mkdir(path.join(home, 'runtime/releases'), { recursive: true });
  await fs.rename(reader, path.join(home, 'runtime/releases', readerArtifact));
  const invoke = async ({ sdk = readerArtifact, catalog = path.join(slot, 'build.json'),
    review = '4'.repeat(64), digest = sha256(JSON.stringify(ci)) } = {}) => {
    const cli = new Command();
    let result;
    command(cli, { progress: data => { result = JSON.parse(data); } });
    await cli.parseAsync(['host-receiver', home, '--reader-artifact', sdk, '--receiver-artifact', entry.artifact,
      '--catalog-entry', catalog, '--catalog-review', catalogReview, '--operator-directory', op,
      '--operator-review', review, '--qualification', proof, '--qualification-sha256', digest,
      '--linux-fs', process.env.XEC_LINUX_FS_ARCHIVE, '--output', output], { from: 'user' });
    return result;
  };
  const result = await invoke();
  const expected = { ...ci, readerArtifact };
  assert.deepEqual(result, { descriptor: expected, review: sha256(JSON.stringify(expected)), output });
  assert.equal(await fs.readFile(path.join(output, 'receiver.json'), 'utf8'), JSON.stringify(expected));
  assert.equal(sha256(await fs.readFile(path.join(output, 'verify-tree'))), verifier.sha256);
  await fs.rename(output, path.join(root, 'confirmed'));
  await fs.writeFile(path.join(home, 'build.json'), receipt);
  await assert.rejects(invoke({ catalog: path.join(home, 'build.json') }), /outside the selected controller slot/);
  await assert.rejects(invoke({ digest: '5'.repeat(64) }), /proof drift/);
  await assert.rejects(invoke({ review: '5'.repeat(64) }), /proof drift/);
  const partial = JSON.stringify({ ...ci, tree: undefined });
  await fs.writeFile(proof, partial);
  await assert.rejects(invoke({ digest: sha256(partial) }), /Invalid expected Linux tree/);
  await fs.writeFile(proof, JSON.stringify(ci));
  await fs.cp(path.join(home, 'runtime/releases', readerArtifact), reader, { recursive: true });
  await fs.unlink(path.join(reader, 'RUNTIME.json'));
  await fs.writeFile(path.join(services, 'fleet-receiver-inputs.js'), 'export {};');
  const old = await sealRuntimeArtifact(reader, 1);
  await fs.rename(reader, path.join(home, 'runtime/releases', old.sha256));
  await assert.rejects(invoke({ sdk: old.sha256 }), /SDK cannot verify/);
  await fs.writeFile(path.join(slot, 'runtime.tgz'), Buffer.alloc(entry.bytes));
  await assert.rejects(invoke(), /archive drift/);
  await fs.appendFile(proof, ' ');
  await assert.rejects(invoke(), /proof drift/);
  await assert.rejects(fs.stat(output), { code: 'ENOENT' });
});
