/**
 * node test/runtime/storage-bootstrap.js <built-package-dist> [expected-commit]
 * Exercise the package export and the sealed launch with a dependency-free
 * fixture. All storage effects and lease decisions are private to this test.
 */
import assert from 'node:assert/strict';
import { exec } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const dist = await fs.realpath(path.resolve(process.argv[2] ?? 'dist'));
const ownerPackage = path.dirname(dist);
const build = JSON.parse(await fs.readFile(path.join(dist, 'BUILD.json'), 'utf8'));
assert.match(build.commit, /^[a-f0-9]{40}$/);
assert.equal(build.dirty, false);
if (process.argv[3] !== undefined) assert.equal(build.commit, process.argv[3]);
const load = file => import(pathToFileURL(path.join(dist, file + '.js')).href);
const { writePortableArchive, sha256File, releaseFileHashes } = await load('release/portable-archive');
const { extractFrozenArchive } = await load('release/frozen-installation');
const { releaseArtifactOrigins } = await load('release/origin');
const { sealReleaseArtifactCommand, verifyLaunchRelease } = await load('release/runtime-provenance');
const temp = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'storage-bootstrap-')));

try {
  // Resolve the public subpaths as an external ESM consumer. In particular,
  // no direct import of bootstrap-process or the attachment registry is allowed.
  const scope = path.join(temp, 'node_modules/@omnitron-dev');
  await fs.mkdir(scope, { recursive: true });
  await fs.symlink(ownerPackage, path.join(scope, 'omnitron'), 'dir');
  await fs.writeFile(path.join(temp, 'package.json'), '{"type":"module"}');
  const consumer = path.join(temp, 'consumer.js');
  await fs.writeFile(consumer, `
    export * as api from '@omnitron-dev/omnitron/storage-bootstrap';
    export { readStorageHeadroom } from '@omnitron-dev/omnitron/storage-batch';
    export { verifyInstalledRuntime } from '@omnitron-dev/omnitron/runtime';
    export const resolved = import.meta.resolve('@omnitron-dev/omnitron/storage-bootstrap');
  `);
  const { api, readStorageHeadroom, verifyInstalledRuntime, resolved } = await import(pathToFileURL(consumer).href);
  assert.equal(resolved, pathToFileURL(path.join(dist, 'orchestrator/storage-bootstrap.js')).href);
  assert.deepEqual(Object.keys(api), ['startStorageBootstrap']);
  // The consumer and its owner must agree on compiled snapshot and debt encoding.
  const { StorageAdmission } = await load('infrastructure/storage-admission');
  const GiB = 1024 ** 3;
  const policy = { project: 'shop', stack: 'test', job: 'catalog', expectedOwner: 'owner',
    destinations: [], maxScratchBytes: GiB };
  const admission = new StorageAdmission({ kvGetSync: () => null }, async () => {
    const now = Date.now(), measuredAt = new Date(now).toISOString();
    return { id: 'sample-1', owner: policy.expectedOwner, measuredAt, expiresAt: new Date(now + 30_000).toISOString(),
      volumes: [], gaps: [], writeVerified: false, host: [{ role: 'scratch', device: '100', observedAt: measuredAt,
        totalBytes: 512 * GiB, availableBytes: 12 * GiB }] };
  }, () => policy.expectedOwner);
  const view = await readStorageHeadroom({ storageStatus: async query => admission.status(query) },
    policy, await admission.observe());
  assert.equal(view.state, 'observed');
  assert.equal(view.minimumMarginBytes, 4 * GiB);
  assert.equal(view.writeVerified, false);

  const source = path.join(temp, 'source'), root = path.join(temp, 'installed');
  await fs.mkdir(path.join(source, 'dist'), { recursive: true });
  await fs.writeFile(path.join(source, 'package.json'), JSON.stringify({
    name: 'catalog', type: 'module', version: '1.0.0',
  }));
  await fs.writeFile(path.join(source, 'dist/bootstrap.js'), `
    import { events } from './pair.js';
    export default { name: 'catalog', version: '1.0.0', processes: [{
      name: 'reader', module: './reader.js', hooks: {
        async afterCreate(app, Root) {
          if (arguments.length !== 2 || !await Root.consume(app)) throw Error('Unconfirmed pair');
        },
        async afterStart() { events.push('started'); },
        async beforeStop() { events.push('stopping'); },
        async afterStop() { events.push('stopped'); }
      }
    }] };
  `);
  await fs.writeFile(path.join(source, 'dist/reader.js'), `
    import { consume } from './pair.js';
    export default class Reader {
      name = 'reader';
      static consume(app) { return consume(app, Reader); }
    }
  `);
  await fs.writeFile(path.join(source, 'dist/pair.js'), `
    const pending = new WeakMap();
    export const events = [];
    export const consume = async (app, root) => pending.get(app)?.(root) ?? false;
    export function open(expected, id, failClose) {
      return {
        async prepareAttachment(app, root, approval, recoveryId) {
          if (approval !== expected || recoveryId !== id || pending.has(app)) throw Error('Unexpected approval');
          events.push('staged');
          const { resolve, promise } = Promise.withResolvers();
          pending.set(app, actual => {
            if (actual !== root || !pending.delete(app)) return false;
            events.push('attached');
            resolve(true);
            return true;
          });
          return { staged: true, attached: promise, cancel() {
            events.push('cancel');
            if (!pending.delete(app)) return false;
            resolve(false);
            return true;
          }};
        },
        close() {
          events.push('closed');
          if (failClose) throw Error('Secondary close failure');
        }
      };
    }
  `);

  const archive = path.join(temp, 'catalog.tar.gz');
  const files = await releaseFileHashes(source);
  await writePortableArchive(source, archive, { exclusive: true });
  const artifactSha256 = await sha256File(archive), artifactBytes = (await fs.stat(archive)).size;
  const entry = { mode: 'bootstrap', relativeFile: 'dist/bootstrap.js' };
  const approval = Object.freeze({ cursor: 'reviewed' });
  const recoveryId = 'original-id';
  async function install(directory, app) {
    // Release names belong to the manifest, independently of the name inside the bundle.
    const manifest = {
      id: 'storage-fixture', project: { repo: 'fixture-project', commit: 'a'.repeat(40) },
      omni: { repo: 'fixture-framework', commit: build.commit },
      artifacts: [{ app, version: '1.0.0', sha256: artifactSha256, bytes: artifactBytes,
        launch: { mode: entry.mode, file: entry.relativeFile } }],
    };
    const manifestSha256 = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
    const [{ origin }] = releaseArtifactOrigins(manifest, manifestSha256);
    await fs.mkdir(directory, { mode: 0o700 });
    await extractFrozenArchive(archive, directory);
    assert.deepEqual(await releaseFileHashes(directory), files);
    assert.equal(await sha256File(archive), artifactSha256);
    const seal = sealReleaseArtifactCommand(directory, origin, build.commit, true, true, {
      nodeOptions: '', executable: process.execPath, ownerPackage,
    });
    await promisify(exec)(seal, { cwd: temp, timeout: 30000,
      env: { PATH: '/usr/bin:/bin', HOME: temp, TMPDIR: temp, NODE_DISABLE_COMPILE_CACHE: '1' } });
    const bootstrapPath = path.join(directory, entry.relativeFile);
    const reader = path.join(directory, 'dist/reader.js'), pair = path.join(directory, 'dist/pair.js');
    const verify = () => verifyLaunchRelease({ name: app, releaseRoot: directory, bootstrap: bootstrapPath },
      'fixture-launch', [reader, pair]);
    const evidence = await verify();
    assert.equal(evidence.state, 'confirmed');
    const runtime = await verifyInstalledRuntime(pathToFileURL(bootstrapPath));
    assert.equal(runtime.state, 'verified');
    assert.equal(runtime.payloadSha256, evidence.treeSha256);
    assert.equal(runtime.producer.artifactSha256, artifactSha256);
    assert.equal(runtime.producer.frameworkCommit, build.commit);
    assert.equal(runtime.consumer.manifestSha256, manifestSha256);
    assert.equal(runtime.consumer.app, app);
    const { default: Reader } = await import(pathToFileURL(reader).href);
    const { open, events } = await import(pathToFileURL(pair).href);
    const base = { bootstrapPath, processName: 'reader', root: Reader, runtime, approval, recoveryId };
    const work = () => ({ ...base, executor: open(approval, recoveryId), current: () => true });
    return { base, work, open, events, reader, evidence, verify };
  }
  const { base, work, open, events, reader, evidence, verify } = await install(root, 'catalog');
  const active = await api.startStorageBootstrap(work());
  const startup = ['staged', 'attached', 'cancel', 'started'];
  try {
    assert.equal(active.attached, true);
    assert.deepEqual(events, startup);
  } finally {
    await Promise.all([active.shutdown(), active.shutdown()]);
  }
  const lifecycle = [...startup, 'stopping', 'stopped', 'closed'];
  assert.deepEqual(events.splice(0), lifecycle);

  const expired = Error('Lease revoked after start');
  await assert.rejects(api.startStorageBootstrap({
    ...base, executor: open(approval, recoveryId, true),
    current() {
      if (events.includes('started')) throw expired;
      return true;
    },
  }), error => error === expired);
  assert.deepEqual(events.splice(0), lifecycle);
  assert.equal((await verify()).state, 'confirmed');

  const alias = await install(path.join(temp, 'alias'), 'shop-reader');
  assert.equal(alias.evidence.treeSha256, evidence.treeSha256);
  await assert.rejects(api.startStorageBootstrap(alias.work()), /application or process/);
  await assert.rejects(api.startStorageBootstrap({ ...alias.work(), definitionName: 'shop-reader' }), /application or process/);
  const reviewed = alias.base.runtime;
  await assert.rejects(api.startStorageBootstrap({ ...alias.work(), definitionName: 'catalog',
    runtime: { ...reviewed, consumer: { ...reviewed.consumer, app: 'catalog' } } }), /runtime changed/);
  assert.deepEqual(alias.events.splice(0), ['closed', 'closed', 'closed']);
  const renamed = await api.startStorageBootstrap({ ...alias.work(), definitionName: 'catalog' });
  try { assert.equal(renamed.attached, true); }
  finally { await renamed.shutdown(); }
  assert.deepEqual(alias.events, lifecycle);
  assert.deepEqual(events, []);

  // A cached ESM namespace must not authorize the next launch on changed bytes.
  await fs.appendFile(reader, '\n// changed after review\n');
  assert.equal((await verify()).state, 'modified');
  await assert.rejects(api.startStorageBootstrap(work()), /payload changed/);
  assert.deepEqual(events, ['closed']);
  console.log(JSON.stringify({ test: 'installed-storage-bootstrap', commit: build.commit, artifactSha256,
    treeSha256: evidence.treeSha256, confirmed: true, explicitAlias: true,
    revokedAfterStart: true, rejectedChangedBytes: true }));
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}
