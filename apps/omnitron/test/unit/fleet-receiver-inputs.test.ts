import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { sha } from '../../src/services/fleet-delivery-inputs.js';
import { importReceiver, initialNodePackage, loadReceiver, receiverRequest } from '../../src/services/fleet-receiver-inputs.js';
import { importKernelBuild, resolveKernelBuild } from '../../src/services/kernel-catalog.js';
import qualified from '../../src/shared/qualified-system-operator.json' with { type: 'json' };
import { runtimeArtifactDigest } from '../../src/shared/runtime-artifact.js';
import originalBuilds from '../fixtures/original-receiver-builds.json' with { type: 'json' };

// A new receiver can be qualified only after a separate pin rotation. Model
// that second revision without issuing an installation or changing the pin.
vi.mock('../../src/shared/qualified-system-operator.json', () => ({ default: {
  commit: 'a'.repeat(40), artifact: 'b'.repeat(64), nativeRun: 812, proofRun: 813, review: 'c'.repeat(64),
} }));
const originalReview = 'b607efd3cfdff75567fdb1a7964286d020d3b93b7b7efa53fa315a1770fe4fdc';

const compact = (value: unknown) => Buffer.from(JSON.stringify(value));
const pretty = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const pins = (file: string) => JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../../../../.xec/host-update', file), 'utf8'));
const release = pins('linux-fs.json');
const builds = pins('receiver-builds.json');
const verifier = { name: '@xec-sh/linux-fs', version: release.version, source: release.source, integrity: release.integrity,
  runId: release.runId, attempt: release.attempt, platform: 'linux', arch: 'x64', sha256: release.sha256['verify-tree-x64'] };
const temporary: string[] = [];
afterEach(() => { for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true }); });

async function fixture(commit = sha('supervisor').slice(0, 40), controller?: string, builds = pins('receiver-builds.json')) {
  const work = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'receiver-inputs-'));
  temporary.push(work);
  const home = controller ?? work;
  const write = (file: string, bytes: Buffer, mode = 0o600) => fs.writeFileSync(file, bytes, { mode });
  const inventoryDirectory = path.join(work, 'inventory'), operatorDirectory = path.join(work, 'operator');
  const source = path.join(work, 'runtime'), dist = path.join(source, 'packages/0/dist');
  for (const dir of [inventoryDirectory, operatorDirectory, dist]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  write(path.join(dist, 'BUILD.json'), pretty({ commit, dirty: false, builtAt: '2026-01-01' }));
  write(path.join(source, 'node'), Buffer.from('inert'), 0o700);
  const runtime = pretty({ protocol: 1, sha256: await runtimeArtifactDigest(source), platform: 'linux', arch: 'x64',
    nodeVersion: builds[2].node, packages: 1 });
  write(path.join(source, 'RUNTIME.json'), runtime);
  const entry = await importKernelBuild(source, home);
  const { archive } = await resolveKernelBuild(commit, entry, home);
  const catalog = path.join(path.dirname(archive), 'build.json');
  const operatorArchive = path.join(operatorDirectory, 'runtime.tgz');
  fs.copyFileSync(archive, operatorArchive);
  const descriptor = { schema: 1, kind: 'receiver-inventory', activationAuthorized: false,
    readerArtifact: sha('separate local reader'), catalogReview: sha(fs.readFileSync(catalog)), entry, verifier: { ...verifier },
    manifestSha256: sha(runtime), tree: { schema: 1, sha256: sha('tree'), entries: 7, bytes: 512 } };
  const ci = { ...structuredClone(descriptor), readerArtifact: builds[2].runtime };
  const trip = (name: string, count = 3, revisions = [5, 5, 5]) => ({
    hostReview: sha(name + '-host'), review: sha(name), stacks: count, applications: count, revisions,
  });
  const mixed = trip('mixed', 2, [2, 3, 4]), retained = trip('retained');
  const evidence = { mode: 'passive-install', confirmations: ['source', 'source', 'installed'], selected: false,
    operatorReview: qualified.review,
    repeat: trip('repeat'), delivered: trip('delivered') };
  const inboxId = randomUUID(), nodeId = randomUUID();
  const binding = path.join(work, 'binding.json'), qualification = path.join(work, 'receiver-proof.json');
  const binary = path.join(inventoryDirectory, 'verify-tree');
  write(binary, Buffer.from('unqualified helper'));
  const native = { schema: 1, commit, previous: builds[2].commit, runId: 111, attempt: 2, node: entry.nodeVersion,
    runtime: entry.artifact, platform: entry.platform, arch: entry.arch, archive: entry.archive, bytes: entry.bytes };
  const issue = (change: { proof?: object; qualification?: object; binding?: object } = {}) => {
    const review = sha(compact(ci));
    const result = { schema: 2, operator: entry.artifact, owner: builds[0].runtime, backend: builds[1].runtime,
      target: builds[2].runtime, applied: true, restored: true, mixed, retained, finalRevision: 6,
      delivery: evidence.operatorReview, receiverReview: review, additional: [evidence.repeat, evidence.delivered],
      confirmations: evidence.confirmations };
    const proof = pretty({ schema: 2, intent: randomUUID(), workflow: commit, run: '222', attempt: '1',
      mixed, retained, finalRevision: 6, operator: commit, operatorDigest: entry.artifact, builds, applied: true, restored: true,
      resultSha256: sha(compact(result)), ...change.proof });
    const operator = compact({ schema: 1, kind: 'system-transition-operator', activationAuthorized: false, operator: commit,
      operatorDigest: entry.artifact, nativeSha256: sha(pretty(native)), archiveSha256: native.archive, bytes: native.bytes,
      proofSha256: sha(proof) });
    const receiver = pretty({ schema: 1, activationAuthorized: false, review, descriptor: ci, evidence,
      systemProofSha256: sha(proof), ...change.qualification });
    write(path.join(operatorDirectory, 'NATIVE.json'), pretty(native), 0o644);
    write(path.join(operatorDirectory, 'system-transition-proof.json'), proof, 0o644);
    write(path.join(operatorDirectory, 'operator.json'), operator);
    write(path.join(inventoryDirectory, 'receiver.json'), compact(descriptor));
    write(qualification, receiver, 0o644);
    write(binding, pretty({ schema: 1, inboxId, nodeId, sshFingerprint: 'SHA256:' + 'a'.repeat(43),
      endpointSha256: sha('endpoint'), receiverReview: sha(compact(descriptor)), qualificationSha256: sha(receiver),
      operatorReview: sha(operator), ...change.binding }));
  };
  issue();
  const submit = () => importReceiver(binding, { inventoryDirectory, qualification, operatorDirectory }, home);
  return { home, inboxId, nodeId, descriptor, ci, evidence, native, submit, issue, binary, binding, qualification,
    inventoryDirectory, operatorDirectory, catalog, archive, operatorArchive };
}

it('accepts only a local receipt, with a review for installation and inspection', () => {
  const request = { operation: 'review', inboxId: randomUUID(), manifest: sha('receipt') };
  const review = sha('review');
  expect(receiverRequest.parse(request)).toEqual(request);
  for (const operation of ['install', 'inspect']) {
    expect(receiverRequest.parse({ ...request, operation, review }).operation).toBe(operation);
    expect(() => receiverRequest.parse({ ...request, operation })).toThrow();
  }
  for (const patch of [{ review }, { operation: 'apply' }, { inboxId: '../other' }, { manifest: 'invalid' },
    { nodeId: randomUUID() }, { archive: '/tmp/example' }, { activationAuthorized: true }])
    expect(() => receiverRequest.parse({ ...request, ...patch })).toThrow();
});

it('checks all proofs before rejecting an unqualified helper and leaves the UUID unpublished', async () => {
  const f = await fixture();
  await expect(f.submit()).rejects.toThrow('Unexpected receiver verifier binary');
  expect(fs.existsSync(path.join(f.home, 'system-receiver-inputs', f.inboxId))).toBe(false);
});

it('rejects fresh bindings that substitute any reviewed digest or name another input', async () => {
  const f = await fixture();
  for (const field of ['receiverReview', 'qualificationSha256', 'operatorReview', 'endpoint', 'command']) {
    f.issue({ binding: { [field]: sha('other') } });
    await expect(f.submit()).rejects.toThrow();
  }
  f.issue();
  fs.writeFileSync(f.binding, fs.readFileSync(f.binding, 'utf8').replace('{', '{"schema":0,'));
  await expect(f.submit()).rejects.toThrow('encoding');
});

it('pins release provenance, helper integrity, architecture, platform and manifest even for reissued proofs', async () => {
  const f = await fixture();
  for (const change of [{ version: release.version + '-different' }, { source: 'a'.repeat(40) }, { runId: release.runId + 1 }, { attempt: release.attempt + 1 },
    { integrity: 'sha512-other' }, { platform: 'darwin' }, { arch: 'arm64' }, { sha256: sha('unqualified helper') }]) {
    f.descriptor.verifier = f.ci.verifier = { ...verifier, ...change };
    f.issue();
    await expect(f.submit()).rejects.toThrow(/Invalid input|Unrecognized/);
  }
  f.descriptor.verifier = f.ci.verifier = verifier;
  f.descriptor.manifestSha256 = sha('other');
  f.issue();
  await expect(f.submit()).rejects.toThrow('inventory differs');
});

it('requires the CI reader from the qualified build and rejects a local self-reader or mismatched inventory', async () => {
  const f = await fixture();
  const original = structuredClone(f.descriptor);
  for (const change of [{ readerArtifact: f.descriptor.entry.artifact }, { catalogReview: sha('other') },
    { tree: { ...original.tree, bytes: 513 } }, { entry: { ...original.entry, archive: sha('other') } }]) {
    Object.assign(f.descriptor, original, change);
    f.issue();
    await expect(f.submit()).rejects.toThrow('inventory differs');
  }
  Object.assign(f.descriptor, original);
  f.ci.readerArtifact = original.readerArtifact;
  f.issue();
  await expect(f.submit()).rejects.toThrow('inventory differs');
});

it('rejects a partial rehearsal, selection, reused returns and an unrelated proof even with renewed reviews', async () => {
  const f = await fixture();
  const original = structuredClone(f.evidence);
  for (const change of [{ mode: 'first-execution' }, { selected: true }, { operatorReview: sha('unqualified') },
    { confirmations: ['source'] }, { extra: true }]) {
    f.issue({ qualification: { evidence: { ...original, ...change } } });
    await expect(f.submit()).rejects.toThrow(/Invalid input|Unrecognized|Too small/);
  }
  f.issue({ qualification: { systemProofSha256: sha('other') } });
  await expect(f.submit()).rejects.toThrow('inventory differs');
  f.issue({ proof: { resultSha256: sha('other') } });
  await expect(f.submit()).rejects.toThrow('independent receiver returns');
  f.evidence.delivered = f.evidence.repeat;
  f.issue();
  await expect(f.submit()).rejects.toThrow('independent receiver returns');
  f.evidence.delivered = { ...original.delivered, revisions: [5, 5, 6] };
  f.issue();
  await expect(f.submit()).rejects.toThrow('independent receiver returns');
});

it('refuses the delivered operator as its own receiver even with reissued receipts', async () => {
  const sameCommit = await fixture(qualified.commit);
  await expect(sameCommit.submit()).rejects.toThrow('independent receiver');
  const f = await fixture();
  f.native.runtime = f.descriptor.entry.artifact = f.ci.entry.artifact = qualified.artifact;
  f.ci.catalogReview = sha(JSON.stringify(f.ci.entry) + '\n');
  f.issue();
  await expect(f.submit()).rejects.toThrow('independent receiver');
});

it('requires an independent native archive from the exact chain of qualified builds', async () => {
  const mixed = await fixture(undefined, undefined, pins('system-transition-builds.json'));
  await expect(mixed.submit()).rejects.toThrow('inventory differs');
  const historical = await fixture(undefined, undefined, originalBuilds);
  await expect(historical.submit()).rejects.toThrow('inventory differs');
  const f = await fixture();
  f.issue({ proof: { builds: [{ ...builds[0], attempt: builds[0].attempt + 1 }, ...builds.slice(1)] } });
  await expect(f.submit()).rejects.toThrow('inventory differs');
  const originalRun = f.native.runId;
  for (const run of [qualified.nativeRun, qualified.proofRun]) {
    f.issue({ proof: { run: String(run) } });
    await expect(f.submit()).rejects.toThrow('independent receiver');
    f.native.runId = run;
    f.issue();
    await expect(f.submit()).rejects.toThrow('independent receiver');
    f.native.runId = originalRun;
  }
  f.native.archive = sha('other');
  f.issue();
  await expect(f.submit()).rejects.toThrow('independent receiver');
});

it('rejects unsafe, aliased, executable or oversized inputs before publication', async () => {
  const f = await fixture();
  fs.chmodSync(f.binary, 0o700);
  await expect(f.submit()).rejects.toThrow('mode');
  fs.chmodSync(f.binary, 0o600);
  fs.truncateSync(f.binary, 1024 ** 2 + 1);
  await expect(f.submit()).rejects.toThrow('size');
  fs.writeFileSync(f.binary, 'x');
  fs.linkSync(f.binary, f.binary + '-link');
  await expect(f.submit()).rejects.toThrow('type');
  fs.unlinkSync(f.binary);
  fs.symlinkSync(f.binary + '-link', f.binary);
  await expect(f.submit()).rejects.toThrow('physical');
});

it.each([true, false])('a confirmed original attempt requires its own native chain (matching=%s)', async matching => {
  const f = await fixture(undefined, undefined, matching ? originalBuilds : builds);
  f.evidence.operatorReview = originalReview;
  f.issue();
  const manifest = sha(fs.readFileSync(f.binding));
  const dir = path.join(f.home, 'system-receiver-inputs', f.inboxId);
  const request = { operation: 'inspect' as const, inboxId: f.inboxId, manifest, review: sha('approved') };
  await expect(f.submit()).rejects.toThrow('requires an existing installation');
  fs.mkdirSync(dir, { mode: 0o700 });
  for (const [source, name] of [[f.binding, 'manifest.json'], [f.qualification, 'receiver-proof.json'],
    ...['NATIVE.json', 'operator.json', 'system-transition-proof.json'].map(name => [path.join(f.operatorDirectory, name), name]),
    ...['receiver.json', 'verify-tree'].map(name => [path.join(f.inventoryDirectory, name), name])])
    fs.writeFileSync(path.join(dir, name!), fs.readFileSync(source!), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'attempt.json'), compact({ ...request, operation: 'install' }), { mode: 0o600 });
  await expect(loadReceiver({ ...request, operation: 'install' }, f.home)).rejects.toThrow('requires an existing installation');
  await expect(loadReceiver({ ...request, review: sha('another') }, f.home)).rejects.toThrow('requires an existing installation');
  // Without the real helper even an exact historical match must still refuse.
  await expect(loadReceiver(request, f.home)).rejects.toThrow(matching ? 'Unexpected receiver verifier binary' : 'inventory differs');
});

// Provide the qualified x64 helper for end-to-end controller admission. Never execute it in this suite.
const supplied = process.env['XEC_LINUX_FS_VERIFIER'];

it.runIf(supplied)('requires an independent reader, immutable catalog and original verifier for a first install', async () => {
  const { home, archive, descriptor } = await fixture();
  const { artifact, commit } = descriptor.entry;
  const slot = path.join(home, 'initial-node-catalog', artifact);
  fs.mkdirSync(slot, { recursive: true, mode: 0o700 });
  const binary = path.join(slot, 'verify-tree');
  const record = path.join(slot, 'inventory.json');
  fs.writeFileSync(binary, fs.readFileSync(supplied!), { mode: 0o600 });
  fs.writeFileSync(record, compact(descriptor), { mode: 0o600 });
  await expect(initialNodePackage(commit, home)).resolves.toEqual({ descriptor, archive, binary });
  await expect(initialNodePackage('d'.repeat(40), home)).rejects.toThrow('Missing controller');
  fs.writeFileSync(record, compact({ ...descriptor, readerArtifact: artifact }));
  await expect(initialNodePackage(commit, home)).rejects.toThrow('Unconfirmed');
  fs.writeFileSync(record, compact(descriptor));
  fs.writeFileSync(binary, 'replacement');
  await expect(initialNodePackage(commit, home)).rejects.toThrow('Unconfirmed');
  fs.writeFileSync(binary, fs.readFileSync(supplied!));
  fs.writeFileSync(archive, Buffer.alloc(descriptor.entry.bytes));
  await expect(initialNodePackage(commit, home)).rejects.toThrow('SHA-256');
});
it('refuses a partial or self-referential predecessor before publishing any inputs', async () => {
  const f = await fixture();
  const pin = { inboxId: randomUUID(), artifact: sha('older'), manifest: sha('binding'), review: sha('approval') };
  for (const change of [{ inboxId: f.inboxId }, { extra: 1 }, ...Object.keys(pin).map(k => ({ [k]: undefined }))]) {
    f.issue({ binding: { previous: { ...pin, ...change } } });
    await expect(f.submit()).rejects.toThrow(/Invalid input|Unrecognized|independent binding/);
  }
});

it.runIf(supplied)('rechecks a single previous installation and refuses a changed registration or catalog', async () => {
  const prior = await fixture(undefined, undefined, originalBuilds);
  const current = await fixture(sha('successor').slice(0, 40), prior.home);
  for (const f of [prior, current]) fs.writeFileSync(f.binary, fs.readFileSync(supplied!));
  // Reproduce the original verified controller directory. Its archive pin
  // is valid only for the retained reader with the same x64 verifier bytes.
  const original = { ...verifier, version: '0.13.4', source: '9e731db982457fb948730e9cd38ac08705a2b6cb',
    integrity: 'sha512-vhzeuVXom/mbKjG9rxZ7XdTLKO64ae8Ar6h1QJRv6Yo5d42j4oQ6f7BMQNzsvHTefnTu/19DZBKCWz7N0PnU0Q==',
    runId: 50798186759 };
  prior.ci.verifier = prior.descriptor.verifier = original;
  prior.evidence.operatorReview = originalReview;
  prior.issue();
  await expect(prior.submit()).rejects.toThrow(/Invalid input/);
  const dir = path.join(prior.home, 'system-receiver-inputs', prior.inboxId);
  fs.mkdirSync(dir, { mode: 0o700 });
  for (const [source, name] of [[prior.binding, 'manifest.json'], [prior.qualification, 'receiver-proof.json'],
    ...['NATIVE.json', 'operator.json', 'system-transition-proof.json'].map(name => [path.join(prior.operatorDirectory, name), name]),
    ...['receiver.json', 'verify-tree'].map(name => [path.join(prior.inventoryDirectory, name), name])])
    fs.writeFileSync(path.join(dir, name!), fs.readFileSync(source!), { mode: 0o600 });
  const previous = { inboxId: prior.inboxId, manifest: sha(fs.readFileSync(prior.binding)),
    review: sha('approved'), artifact: prior.descriptor.entry.artifact };
  const inspect = { operation: 'inspect' as const, inboxId: prior.inboxId, manifest: previous.manifest, review: previous.review };
  await expect(loadReceiver(inspect, current.home)).rejects.toMatchObject({ code: 'ENOENT' });
  fs.writeFileSync(path.join(dir, 'attempt.json'), compact({ ...inspect, operation: 'install' }), { mode: 0o600 });
  expect((await loadReceiver(inspect, current.home)).descriptor).toEqual(prior.descriptor);
  await expect(loadReceiver({ ...inspect, review: sha('other') }, current.home)).rejects.toThrow(/Invalid input/);
  const nodeId = prior.nodeId;
  for (const change of [{ nodeId: randomUUID() }, { endpointSha256: sha('elsewhere') },
    { previous: { ...previous, manifest: sha('other') } }, { previous: { ...previous, artifact: sha('other') } },
    { previous: { ...previous, artifact: current.descriptor.entry.artifact } }]) {
    current.issue({ binding: { nodeId, previous, ...change } });
    await expect(current.submit()).rejects.toThrow(/previous receiver/i);
  }
  current.issue({ binding: { nodeId, previous } });
  const receipt = await current.submit();
  expect(receipt.previousArtifact).toBe(previous.artifact);
  const load = () => loadReceiver({ operation: 'review', inboxId: receipt.inboxId, manifest: receipt.manifest }, current.home);
  expect((await load()).previous).toEqual({ ...previous, dir, descriptor: prior.descriptor,
    b: JSON.parse(fs.readFileSync(prior.binding, 'utf8')) });
  fs.appendFileSync(prior.catalog, '\n');
  await expect(load()).rejects.toThrow('catalog entry changed');
});

it.runIf(supplied)('reloads only the controller catalog bytes and refuses a changed archive, receipt or helper', async () => {
  const f = await fixture();
  fs.writeFileSync(f.binary, fs.readFileSync(supplied!));
  const original = fs.readFileSync(f.archive);
  const altered = Buffer.alloc(original.length);
  fs.writeFileSync(f.operatorArchive, altered);
  await expect(f.submit()).rejects.toThrow('native archive');
  fs.writeFileSync(f.operatorArchive, original);
  const result = await f.submit();
  expect(result).toEqual({ inboxId: f.inboxId, manifest: sha(fs.readFileSync(f.binding)),
    receiverArtifact: f.descriptor.entry.artifact, activationAuthorized: false });
  const request = { operation: 'review' as const, inboxId: result.inboxId, manifest: result.manifest };
  await expect(f.submit()).rejects.toMatchObject({ code: 'EEXIST' });
  fs.unlinkSync(f.operatorArchive);
  fs.unlinkSync(f.binary);
  const load = () => loadReceiver(request, f.home);
  const input = await load();
  expect(input.descriptor).toEqual(f.descriptor);
  expect(input.archive).toBe(f.archive);
  expect(fs.statSync(input.binary).mode & 0o7777).toBe(0o600);
  expect(fs.existsSync(path.join(input.dir, 'runtime.tgz'))).toBe(false);
  await expect(loadReceiver({ ...request, manifest: sha('other') }, f.home)).rejects.toThrow('binding changed');
  fs.writeFileSync(f.archive, altered);
  await expect(load()).rejects.toThrow('SHA-256');
  fs.writeFileSync(f.archive, original);
  const receipt = fs.readFileSync(f.catalog);
  fs.appendFileSync(f.catalog, '\n');
  await expect(load()).rejects.toThrow('catalog entry changed');
  fs.writeFileSync(f.catalog, receipt);
  fs.writeFileSync(input.binary, 'changed');
  await expect(load()).rejects.toThrow('verifier binary');
  fs.writeFileSync(input.binary, fs.readFileSync(supplied!));
  const install = { ...request, operation: 'install' as const, review: sha('approved') };
  fs.writeFileSync(path.join(input.dir, 'attempt.json'), compact(install), { mode: 0o600 });
  await expect(loadReceiver(install, f.home)).rejects.toThrow('Use inspect');
  await expect(load()).rejects.toThrow('Use inspect');
  await expect(loadReceiver({ ...install, operation: 'inspect' }, f.home)).resolves.toMatchObject({ dir: input.dir });
});
