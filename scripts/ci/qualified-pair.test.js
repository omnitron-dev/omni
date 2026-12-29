import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { tsImport } from 'tsx/esm/api';

import { verifyQualifiedPair, verifyQualifiedPairs } from '../../.xec/release/qualified-pair.js';
import { sdkReproduction } from '../../apps/omnitron/data/operations/sdk-reproduction.js';

const { writePortableArchive, releaseFileHashes } = await tsImport('../../apps/omnitron/src/release/portable-archive.ts', import.meta.url);
const { releaseTreeDigest } = await tsImport('../../apps/omnitron/src/release/runtime-provenance.ts', import.meta.url);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const target = { platform: 'linux', arch: 'x64', node: 'v24.10.0', abi: '137', executableSha256: hash('node'), libc: '2.39' };
const sdk = 'f'.repeat(40);
const issue = (id, commit, selected) => ({
  id, project: { repo: 'https://example.invalid/suite.git', commit: commit.repeat(40) },
  omni: { repo: 'https://example.invalid/framework.git', commit: sdk },
  builtWith: { omnitron: '0.4.43', packages: [], target: { ...target } },
  builtAt: '2026-12-01T10:00:00.000Z', builtBy: 'issuer',
  testPlan: { mode: 'all', selected, omitted: [] },
  gates: selected.map(name => ({ name, status: 'passed' })), artifacts: [],
});

async function fixture(t, edit = {}) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'qualified-pair-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const storeRoot = join(root, 'store'), marker = join(root, 'executed');
  const recipient = { nodeId: randomUUID(), project: 'suite', stack: 'live', ownerSha256: hash('owner'), target };
  const producer = issue(edit.producerId ?? 'producer-v1', 'a', ['build', 'test', 'test:native']);
  const apps = [{ app: 'worker', producerApp: 'processor' }, { app: 'assets', producerApp: 'site' }];
  const files = (id, app) => join(storeRoot, id, 'artifacts', app + '-1.tar.gz');
  await fs.mkdir(join(storeRoot, producer.id, 'artifacts'), { recursive: true });
  for (const { producerApp: app } of apps) {
    const payload = join(root, app);
    await fs.mkdir(join(payload, 'dist'), { recursive: true });
    await fs.writeFile(join(payload, 'package.json'), JSON.stringify({ name: app, type: 'module' }));
    const script = app === 'processor';
    if (script) {
      await fs.writeFile(join(payload, 'dist/main.js'), 'import fs from "node:fs"; fs.writeFileSync(' + JSON.stringify(marker) + ', "ran");');
      await fs.symlink('main.js', join(payload, 'dist/alias.js'));
    } else await fs.writeFile(join(payload, 'dist/index.html'), '<p>ok</p>');
    const closure = JSON.stringify({ protocol: 1, runtime: edit.runtime ?? target, nodeOptions: '',
      payloadSha256: await releaseTreeDigest(payload, true) });
    await fs.writeFile(join(payload, '.omnitron-closure.json'), closure);
    const file = files(producer.id, app);
    await writePortableArchive(payload, file);
    if (edit.invalidArchive) await fs.writeFile(file, 'not a tarball');
    producer.artifacts.push({ app, version: '1', sha256: hash(await fs.readFile(file)), bytes: (await fs.stat(file)).size,
      ...(script ? { launch: { file: 'dist/main.js', mode: 'script', closureSha256: hash(closure) } } : { closureSha256: hash(closure) }),
      packageSource: { directory: app, manifestBlob: 'd'.repeat(40), migrations: {} } });
  }
  const save = async manifest => {
    const raw = JSON.stringify(manifest, null, 2) + '\n';
    await fs.writeFile(join(storeRoot, manifest.id, 'manifest.json'), raw);
    return { raw, pin: { id: manifest.id, commit: manifest.project.commit, manifestSha256: hash(raw),
      gates: manifest.gates.map(gate => gate.name) } };
  };
  edit.producer?.(producer);
  const original = await save(producer);
  const consumer = async (id = 'consumer-v1') => {
    const c = issue(id, 'b', ['build:consumer', 'test:consumer']);
    await fs.mkdir(join(storeRoot, id, 'artifacts'), { recursive: true });
    c.imports = [{ sha256: original.pin.manifestSha256, manifestJson: original.raw }];
    for (const { app, producerApp } of apps) {
      const artifact = producer.artifacts.find(value => value.app === producerApp);
      c.artifacts.push({ ...structuredClone(artifact), app, origin: {
        release: producer.id, manifestSha256: original.pin.manifestSha256, app: producerApp } });
      await fs.copyFile(files(producer.id, producerApp), files(id, app));
    }
    edit.consumer?.(c);
    const { pin } = await save(c);
    return { storeRoot, sdk, producer: original.pin, consumer: pin, apps, recipient };
  };
  return { plan: await consumer(edit.consumerId), observed: structuredClone(recipient), consumer, marker, files };
}

const prior = 'src/database/migrations/059_history.migration.ts', latest = 'migrations/060_view.sql';
const approved = { [prior]: hash('original source'), [latest]: hash('latest source') };

async function migrationPairs(t, first, second, directory = 'processor') {
  const consumer = c => { c.migrations = Object.fromEntries(Object.entries(approved).map(([file, sum]) => ['processor/' + file, sum])); };
  const { plan, observed } = await fixture(t, { consumer, producer: p => { p.artifacts[0].packageSource.migrations = first; } });
  const { plan: rollback } = await fixture(t, { consumer, producerId: 'return-source', consumerId: 'return-target',
    producer: p => Object.assign(p.artifacts[0].packageSource, { directory, migrations: second }) });
  for (const { id } of [rollback.producer, rollback.consumer])
    await fs.cp(join(rollback.storeRoot, id), join(plan.storeRoot, id), { recursive: true });
  return { plans: [plan, { ...rollback, storeRoot: plan.storeRoot, recipient: observed }], observed };
}

test('two independent producers require the full externally approved migration filenames and exact Git digests', async t => {
  const { plans, observed } = await migrationPairs(t, approved, approved);
  for (const other of [undefined, null, [], {}, { [latest]: approved[latest] },
    { ...approved, [prior]: hash('different') }, { ...approved, 'migrations/061.sql': hash('extra') }]) {
    for (const plan of plans) {
      if (other !== undefined) plan.apps[0].migrations = other;
    }
    await assert.rejects(verifyQualifiedPairs(plans, observed), /approved history/);
  }
  for (const plan of plans) plan.apps[0].migrations = { [latest]: approved[latest], [prior]: approved[prior] };
  const evidence = await verifyQualifiedPairs(plans, observed);
  for (const pair of evidence.pairs) assert.deepEqual(pair.artifacts[0].migrations, approved);
});

test('an identical omission on both sides cannot use the consumer workspace as migration history', async t => {
  for (const missing of [{ [latest]: approved[latest] }, {}]) {
    const { plans, observed } = await migrationPairs(t, missing, missing);
    for (const plan of plans) plan.apps[0].migrations = approved;
    await assert.rejects(verifyQualifiedPairs(plans, observed), /approved history/);
  }
});

test('individually matching histories must agree across pairs on both package owner and files', async t => {
  for (const [files, directory] of [[{ [latest]: approved[latest] }, 'processor'], [approved, 'different-package'], [{}, 'processor']]) {
    const { plans, observed } = await migrationPairs(t, approved, files, directory);
    plans[0].apps[0].migrations = approved;
    plans[1].apps[0].migrations = files;
    await assert.rejects(verifyQualifiedPairs(plans, observed), /different migration owners/);
  }
});

test('reads both sealed archives and the imported static payload without writes or evaluation', async t => {
  const { plan, observed, marker } = await fixture(t);
  const before = await releaseFileHashes(plan.storeRoot);
  const pending = verifyQualifiedPair(plan, observed);
  plan.consumer.id = 'changed-after-call';
  const result = await pending;
  assert.equal(result.activationAuthorized, false);
  assert.equal(result.consumer.id, 'consumer-v1');
  assert.deepEqual(result.recipient, observed);
  assert.deepEqual(result.artifacts.map(({ app, producerApp }) => ({ app, producerApp })), plan.apps);
  assert.equal(result.artifacts[0].origin.runtimeOrigin.consumer.releaseId, result.consumer.id);
  assert.equal(result.artifacts[1].origin.manifestSha256, plan.producer.manifestSha256);
  assert.equal(JSON.stringify(result).includes(plan.storeRoot), false);
  assert.deepEqual(await releaseFileHashes(plan.storeRoot), before);
  await assert.rejects(fs.lstat(marker), { code: 'ENOENT' });
});

test('plans multiple pairs together and refuses a mixed or incomplete second pair', async t => {
  const { plan, observed, consumer, files } = await fixture(t);
  const second = await consumer('consumer-v2');
  const result = await verifyQualifiedPairs([plan, second], observed);
  assert.equal(result.pairs.length, 2);
  await assert.rejects(verifyQualifiedPairs([plan, plan], observed), /repeated consumer/);
  await assert.rejects(verifyQualifiedPairs([plan, { ...second, sdk: 'e'.repeat(40) }], observed), /Different stores/);
  await assert.rejects(verifyQualifiedPairs([plan, { ...second, producer: { ...plan.producer, commit: 'e'.repeat(40) } }], observed), /Conflicting/);
  await fs.unlink(files(second.consumer.id, 'assets'));
  await assert.rejects(verifyQualifiedPairs([plan, second], observed), /not there/);
});

test('cancellation prevents issuance of any receipt', async t => {
  const { plan, observed } = await fixture(t);
  const controller = new AbortController();
  const pending = verifyQualifiedPair(plan, observed, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('checks the registered Linux owner and all target fields independently of the qualified store', async t => {
  const { plan, observed } = await fixture(t);
  for (const changed of [null, { nodeId: randomUUID() }, { ownerSha256: hash('other') }, { stack: 'other' }, { project: 'other' },
    ...Object.keys(target).map(key => ({ target: { ...target, [key]: 'changed' } }))]) {
    await assert.rejects(verifyQualifiedPair(plan, changed && { ...observed, ...changed }), /recipient/);
  }
  const other = { ...observed, target: { ...target, executableSha256: hash('different') } };
  await assert.rejects(verifyQualifiedPair({ ...plan, recipient: other }, other), /Execution owner/);
  const wrong = { ...observed, target: { ...target, platform: 'darwin' } };
  await assert.rejects(verifyQualifiedPair({ ...plan, recipient: wrong }, wrong), /recipient/);
});

test('does not infer missing pins, gate names, app mappings or alternative archives from the store', async t => {
  const { plan, observed } = await fixture(t);
  const bad = next => assert.rejects(verifyQualifiedPair({ ...plan, ...next }, observed));
  await bad({ sdk: '9'.repeat(40) });
  await bad({ sdk: sdk.slice(0, 8) });
  await bad({ apps: plan.apps.slice(0, 1) });
  await bad({ apps: [plan.apps[0], plan.apps[0]] });
  await bad({ apps: [plan.apps[0], { ...plan.apps[1], producerApp: 'processor' }] });
  for (const key of ['producer', 'consumer']) {
    for (const change of [{ id: '../release' }, { id: 'a-valid-but-absent-id' }, { commit: 'c'.repeat(40) },
      { manifestSha256: hash('different') }, { gates: [] }, { gates: ['build'] }, { gates: ['build', 'build'] }])
      await bad({ [key]: { ...plan[key], ...change } });
  }
});

for (const [name, edit, pattern] of [
  ['missing test plan', { producer: p => delete p.testPlan }, /gate set/],
  ['omitted tests', { consumer: c => Object.assign(c.testPlan, { mode: 'none', omitted: ['test:full'] }) }, /gate set/],
  ['failed producer gate', { producer: p => { p.gates[1].status = 'failed'; } }, /qualification failed/],
  ['consumer gate skipped', { consumer: c => { c.gates[1].status = 'not-run'; } }, /qualification failed/],
  ['archive failure', { producer: p => { p.artifactFailures = [{ app: 'missing', error: 'failed' }]; } }, /artifact failures/],
  ['different consumer SDK', { consumer: c => { c.omni.commit = 'c'.repeat(40); } }, /SDK commit/],
  ['different issuer target', { producer: p => { p.builtWith.target.abi = '99'; } }, /Execution owner/],
  ['incomplete registry', { consumer: c => { c.omni.registry = { packages: [] }; } }, /registry/],
  ['consumer-owned bytes', { consumer: c => delete c.artifacts[0].origin }, /qualification failed/],
  ['relabeled entry', { consumer: c => { c.artifacts[0].launch.file = 'dist/other.js'; } }, /metadata differs/],
  ['producer unbound', { consumer: c => { c.artifacts[0].origin.release = 'other'; } }, /Missing pinned producer/],
  ['embedded bytes changed', { consumer: c => { c.imports[0].manifestJson += ' '; } }, /pinned digest/],
  ['malformed archive with matching outer digest', { invalidArchive: true }, /header|compression|gzip|zlib/i],
  ['closure mismatch', { producer: p => { p.artifacts[1].closureSha256 = hash('other'); } }, /closure digest/],
  ['missing launch', { producer: p => { p.artifacts[0].launch.file = 'dist/missing.js'; } }, /Incomplete frozen/],
  ['unmatched runtime inside closure', { runtime: { ...target, arch: 'arm64' } }, /Execution owner/],
]) test('refuses newly pinned but inconsistent evidence: ' + name, async t => {
  const { plan, observed } = await fixture(t, edit);
  await assert.rejects(verifyQualifiedPair(plan, observed), pattern);
});

test('reproduced SDK reuse needs the corresponding independent receipt', async t => {
  const prior = hash('prior');
  const upstream = { tree: 'd'.repeat(40), verifiedManifestSha256: prior,
    packages: [{ name: 'core', file: 'core.tgz', version: '1', integrity: 'sha512-' + Buffer.alloc(64, 1).toString('base64') }] };
  const { plan, observed } = await fixture(t, { producer: p => { p.omni.reproduced = upstream; } });
  await assert.rejects(verifyQualifiedPair(plan, observed), /receipt/);
  plan.producer.sdkReceipt = sdkReproduction(prior, { ...issue('p', 'a', []).omni, reproduced: upstream }, target);
  await verifyQualifiedPair(plan, observed);
});

test('rejects extra archives, symlinks and same-size changes on either side', async t => {
  const { plan, observed, files } = await fixture(t);
  for (const [id, name] of [[plan.producer.id, 'processor'], [plan.consumer.id, 'assets']]) {
    const file = files(id, name), extra = file + '.copy';
    await fs.copyFile(file, extra);
    await assert.rejects(verifyQualifiedPair(plan, observed), /archive inventory/);
    const old = join(plan.storeRoot, name + '.saved');
    await fs.rename(extra, old);
    await fs.unlink(file);
    await fs.symlink(old, file);
    await assert.rejects(verifyQualifiedPair(plan, observed), /physical/);
    await fs.unlink(file);
    await fs.writeFile(file, Buffer.alloc((await fs.stat(old)).size));
    await assert.rejects(verifyQualifiedPair(plan, observed), /hashes to/);
    await fs.rename(old, file);
  }
});

test('requires independent full static hashes even when the manifest counts still match', async t => {
  const { plan, observed } = await fixture(t, { consumer: c => {
    c.statics = { stack: 'live', dir: 'dist', files: 1, bytes: 2 };
  } });
  const dir = join(plan.storeRoot, plan.consumer.id, 'statics');
  await fs.mkdir(dir);
  await fs.writeFile(join(dir, 'index.html'), 'ok');
  await assert.rejects(verifyQualifiedPair(plan, observed), /pinned static/);
  plan.consumer.staticsSha256 = hash(JSON.stringify([['index.html', hash('ok')]]));
  await verifyQualifiedPair(plan, observed);
  await fs.writeFile(join(dir, 'index.html'), 'no');
  await assert.rejects(verifyQualifiedPair(plan, observed), /Static inventory/);
});
