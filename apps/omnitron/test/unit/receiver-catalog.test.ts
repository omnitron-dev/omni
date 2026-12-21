import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { create } from 'tar';
import { afterEach, expect, it } from 'vitest';
import { writePortableArchive } from '../../src/release/portable-archive.js';
import { listKernelBuilds, resolveKernelBuild } from '../../src/services/kernel-catalog.js';
import { importReceiverCatalog } from '../../src/services/receiver-catalog.js';
import { runtimeArtifactDigest } from '../../src/shared/runtime-artifact.js';
import { systemPairHandoffFixture } from './systemd-pair-plan.fixture.js';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const pretty = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const temporary: string[] = [];
afterEach(() => { for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true }); });

async function fixture(change: { stamp?: object; manifest?: object; altered?: boolean; noCli?: boolean } = {}) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'receiver-catalog-'));
  temporary.push(home);
  const dir = path.join(home, 'operator'), tree = path.join(home, 'runtime'), dist = path.join(tree, 'packages/0/dist');
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.mkdirSync(path.join(dist, 'cli'), { recursive: true, mode: 0o700 });
  const { raw } = systemPairHandoffFixture();
  const builds = [raw.ownerBaseline, raw.baseline, raw.candidate];
  const { platform, arch, node: nodeVersion } = raw.candidate;
  const commit = sha('new operator').slice(0, 40);
  fs.writeFileSync(path.join(dist, 'BUILD.json'), pretty({ commit, dirty: false, builtAt: '2026-01-01', ...change.stamp }));
  fs.writeFileSync(path.join(tree, 'node'), 'inert', { mode: 0o700 });
  fs.symlinkSync('packages/0', path.join(tree, 'app'));
  if (!change.noCli) fs.writeFileSync(path.join(dist, 'cli/omnitron.js'), 'throw Error("never execute")');
  const artifact = await runtimeArtifactDigest(tree);
  const manifest = { protocol: 1, sha256: artifact, platform, arch, nodeVersion, packages: 1, ...change.manifest };
  fs.writeFileSync(path.join(tree, 'RUNTIME.json'), JSON.stringify(manifest) + '\n');
  if (change.altered) fs.appendFileSync(path.join(tree, 'node'), '!');
  const tgz = path.join(dir, 'runtime.tgz');
  await writePortableArchive(tree, tgz, { preserveExecutableBits: true });
  const issue = () => {
    const bytes = fs.statSync(tgz).size, archive = sha(fs.readFileSync(tgz));
    const native = pretty({ schema: 1, commit, previous: raw.candidate.commit, runId: 42, attempt: 1,
      node: nodeVersion, runtime: artifact, platform, arch, archive, bytes });
    const proof = pretty({ schema: 2, intent: randomUUID(), workflow: commit, run: '43', attempt: '1',
      mixed: { stacks: 2, applications: 2, revisions: [2, 3, 4], hostReview: sha('a'), review: sha('b') },
      retained: { stacks: 3, applications: 3, revisions: [5, 5, 5], hostReview: sha('c'), review: sha('d') },
      finalRevision: 6, operator: commit, operatorDigest: artifact, builds, applied: true, restored: true, resultSha256: sha('result') });
    const operator = JSON.stringify({ schema: 1, kind: 'system-transition-operator', activationAuthorized: false,
      operator: commit, operatorDigest: artifact, nativeSha256: sha(native), archiveSha256: archive, bytes, proofSha256: sha(proof) });
    fs.writeFileSync(path.join(dir, 'operator.json'), operator, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'NATIVE.json'), native, { mode: 0o644 });
    fs.writeFileSync(path.join(dir, 'system-transition-proof.json'), proof, { mode: 0o644 });
    const entry = { commit, platform, arch, nodeVersion, artifact, archive, bytes };
    const catalogReview = sha(JSON.stringify(entry) + '\n');
    const submit = () => importReceiverCatalog(dir, sha(operator), catalogReview, home);
    return { submit, entry, catalogReview, operatorReview: sha(operator) };
  };
  return { ...issue(), home, dir, tgz, tree, issue };
}

// Vary the gzip timestamp without changing a single byte of the tar stream.
function changeHeader(tgz: string) {
  const bytes = fs.readFileSync(tgz);
  bytes[4] = bytes[4]! ^ 1;
  fs.writeFileSync(tgz, bytes);
}

it('atomically publishes exactly the reviewed gzip bytes and canonical LF receipt, even across concurrent imports', async () => {
  const f = await fixture();
  changeHeader(f.tgz);
  const { submit, entry, catalogReview } = f.issue();
  const [result, concurrent] = await Promise.all([submit(), submit()]);
  const { archive } = await resolveKernelBuild(entry.commit, entry, f.home);
  const slot = path.dirname(archive);
  expect(result).toEqual({ entry, catalogReview, catalogEntry: path.join(slot, 'build.json') });
  expect(concurrent).toEqual(result);
  expect(fs.readdirSync(slot).sort()).toEqual(['build.json', 'runtime.tgz']);
  expect(fs.readFileSync(archive)).toEqual(fs.readFileSync(f.tgz));
  expect(fs.statSync(archive).ino).not.toEqual(fs.statSync(f.tgz).ino);
  expect(fs.statSync(archive).mode & 0o7777).toBe(0o600);
  expect(sha(fs.readFileSync(result.catalogEntry))).toBe(catalogReview);
  expect(await listKernelBuilds(f.home)).toEqual([entry]);
});

it('never replaces a slot for the same tree in a different archive or trusts a changed original on retry', async () => {
  const f = await fixture();
  const result = await f.submit();
  changeHeader(f.tgz);
  await expect(f.submit()).rejects.toThrow('SHA-256');
  await expect(f.issue().submit()).rejects.toThrow('immutable build variant');
  const found = await resolveKernelBuild(result.entry.commit, result.entry, f.home);
  expect(found.entry).toEqual(result.entry);
  expect(fs.readdirSync(path.dirname(path.dirname(found.archive)))).toHaveLength(1);
});

it('checks both independent reviews, including the newline, and the exact proof before creating the slot', async () => {
  const f = await fixture();
  await expect(importReceiverCatalog(f.dir, f.operatorReview, sha(JSON.stringify(f.entry)), f.home)).rejects.toThrow('catalog review');
  await expect(importReceiverCatalog(f.dir, sha('other'), f.catalogReview, f.home)).rejects.toThrow('independent review');
  const proof = path.join(f.dir, 'system-transition-proof.json');
  fs.writeFileSync(proof, pretty({ ...JSON.parse(fs.readFileSync(proof, 'utf8')), attempt: '3' }));
  await expect(f.submit()).rejects.toThrow('does not bind');
  expect(await listKernelBuilds(f.home)).toEqual([]);
});

it('refuses a published slot with broadened modes, extra files or a reformatted receipt', async () => {
  const f = await fixture();
  const { catalogEntry } = await f.submit();
  const slot = path.dirname(catalogEntry), archive = path.join(slot, 'runtime.tgz');
  fs.chmodSync(archive, 0o700);
  await expect(f.submit()).rejects.toThrow('inventory or receipt');
  fs.chmodSync(archive, 0o600);
  fs.writeFileSync(path.join(slot, 'extra'), 'extra');
  await expect(f.submit()).rejects.toThrow('inventory or receipt');
  fs.unlinkSync(path.join(slot, 'extra'));
  fs.appendFileSync(catalogEntry, '\n');
  await expect(f.submit()).rejects.toThrow('inventory or receipt');
});

it('rejects a repeated manifest even with freshly reviewed archive bytes', async () => {
  const f = await fixture();
  await create({ file: f.tgz, cwd: f.tree, gzip: true, strict: true }, ['RUNTIME.json', 'RUNTIME.json']);
  await expect(f.issue().submit()).rejects.toThrow('Invalid packed runtime member');
  expect(await listKernelBuilds(f.home)).toEqual([]);
});

it.each([
  { stamp: { dirty: true } }, { stamp: { commit: 'b'.repeat(40) } }, { manifest: { packages: 2 } },
  { manifest: { arch: 'arm64' } }, { manifest: { nodeVersion: 'v22.23.4' } }, { manifest: { sha256: sha('other') } },
  { manifest: { protocol: 2 } }, { altered: true }, { noCli: true },
])('rejects a reissued archive with an invalid sealed tree %j', async change => {
  const f = await fixture(change);
  await expect(f.submit()).rejects.toThrow(/sealed build|build stamp/);
  expect(fs.readdirSync(path.join(f.home, 'kernel-catalog'))).toEqual([]);
});

it('rejects unsafe modes, aliases, extra files and a changed archive size', async () => {
  const f = await fixture();
  fs.chmodSync(f.tgz, 0o755);
  await expect(f.submit()).rejects.toThrow('mode');
  fs.chmodSync(f.tgz, 0o600);
  const other = path.join(f.home, 'other.tgz');
  fs.linkSync(f.tgz, other);
  await expect(f.submit()).rejects.toThrow('type');
  fs.unlinkSync(f.tgz);
  fs.symlinkSync(other, f.tgz);
  await expect(f.submit()).rejects.toThrow('physical');
  fs.unlinkSync(f.tgz);
  fs.renameSync(other, f.tgz);
  fs.writeFileSync(path.join(f.dir, 'extra'), 'extra');
  await expect(f.submit()).rejects.toThrow('four original files');
  fs.unlinkSync(path.join(f.dir, 'extra'));
  fs.appendFileSync(f.tgz, '!');
  await expect(f.submit()).rejects.toThrow('size');
  expect(await listKernelBuilds(f.home)).toEqual([]);
});

it('rejects an identical descriptor replaced after review but before publication', async () => {
  const f = await fixture();
  const descriptor = path.join(f.dir, 'operator.json');
  const pending = f.submit();
  fs.renameSync(descriptor, path.join(f.home, 'old'));
  fs.copyFileSync(path.join(f.home, 'old'), descriptor);
  await expect(pending).rejects.toThrow('changed during import');
  expect(await listKernelBuilds(f.home)).toEqual([]);
});
