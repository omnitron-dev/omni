/**
 * node test/runtime/storage-bootstrap.js <built-package-dist> [expected-commit] [--require-journal]
 * Exercise the package export and the sealed launch with a dependency-free
 * fixture. All storage effects and lease decisions are private to this test.
 */
import assert from 'node:assert/strict';
import { exec } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const dist = await fs.realpath(path.resolve(process.argv[2] ?? 'dist'));
const ownerPackage = path.dirname(dist);
const build = JSON.parse(await fs.readFile(path.join(dist, 'BUILD.json'), 'utf8'));
assert.match(build.commit, /^[a-f0-9]{40}$/);
assert.equal(build.dirty, false);
const args = process.argv.slice(3);
const requireJournal = args.at(-1) === '--require-journal';
if (requireJournal) args.pop();
assert(args.length <= 1);
if (args.length) assert.equal(build.commit, args[0]);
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
    export * as batches from '@omnitron-dev/omnitron/storage-batch';
    export const storage = import.meta.resolve('@omnitron-dev/omnitron/storage-batch');
    export { verifyInstalledRuntime } from '@omnitron-dev/omnitron/runtime';
    export const resolved = import.meta.resolve('@omnitron-dev/omnitron/storage-bootstrap');
  `);
  const { api, storage, batches, verifyInstalledRuntime, resolved } =
    await import(pathToFileURL(consumer).href);
  const { readStorageHeadroom, storageSuccessor } = batches;
  assert.equal(resolved, pathToFileURL(path.join(dist, 'orchestrator/storage-bootstrap.js')).href);
  assert.equal(storage, pathToFileURL(path.join(dist, 'shared/storage-batch.js')).href);
  assert.deepEqual(Object.keys(api), ['startStorageBootstrap']);
  const grant = epoch => [randomUUID(), randomUUID(), epoch, 'a'.repeat(64)].join('/');
  assert.equal(storageSuccessor(grant(1), grant(2)), 2);
  assert.equal(storageSuccessor(grant(2), grant(2)), undefined);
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
  const { journal, claimDispatches, recovery, retained } = await verifyStorageJobs(StorageAdmission, batches, grant);
  if (requireJournal) assert.equal(journal, 'verified');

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
    revokedAfterStart: true, rejectedChangedBytes: true, peakBoundary: true, journal, claimDispatches, recovery, retained }));
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}

async function verifyStorageJobs(StorageAdmission, batches, grant) {
  const { readStorageHeadroom, openStorageJournal, bindStorageJob } = batches;
  const { InfrastructureRpcService } = await load('services/infrastructure.rpc-service');
  const GiB = 1024 ** 3;
  const scope = { project: 'shop', stack: 'test', job: 'catalog' };
  const expectedOwner = 'owner';
  const startedAt = new Date().toISOString();
  const pins = ['postgres-data', 'postgres-wal', 'minio-data'].map((role, i) => ({
    service: i === 2 ? 'store' : 'db', role, containerId: (i === 2 ? 'b' : 'a').repeat(64),
    startedAt, mount: '/' + role,
  }));
  const policy = { ...scope, expectedOwner, maxScratchBytes: 8,
    destinations: pins.slice(0, 2).map(pin => ({ ...pin, maxBytes: 100 })) };
  const peak = { scratchBytes: 8, volumes: policy.destinations.map(({ service, role }, i) =>
    ({ service, role, bytes: i ? 42 : 75 })) };
  const unknown = { state: 'unknown', unit: 'byte', writeVerified: false };
  // One TiB shared by PG and MinIO. Even a PG-only job must preserve MinIO's floor.
  const floor = Math.floor(1024 * GiB / 100) + 2 * GiB + 1;
  let short, ledger = null, writes = 0;
  const db = {
    kvGetSync: () => structuredClone(ledger),
    kvUpdateSync(_key, update) {
      const next = update(structuredClone(ledger));
      ledger = structuredClone(next);
      writes++;
      return next;
    },
  };
  async function collect(identity) {
    const now = Date.now(), measuredAt = new Date(now).toISOString();
    const reading = (resource, margin, reserve = 8 * GiB) => ({
      observedAt: measuredAt, totalBytes: (resource === 'data' ? 1024 : 512) * GiB,
      availableBytes: reserve + 10 + margin - Number(short === resource),
    });
    function volume(device, room, indices) {
      return { engine: 'local', device, filesystemId: device, ...room,
        uses: indices.map(i => ({ project: scope.project, stack: scope.stack, ...pins[i],
          container: pins[i].service, ...room })) };
    }
    const volumes = [volume('100', reading('data', 125, floor), [0, 2])];
    if (short !== 'missing-wal') volumes.push(volume('101', reading('wal', 50), [1]));
    return { id: randomUUID(), owner: identity, measuredAt, expiresAt: new Date(now + 30_000).toISOString(),
      gaps: [], writeVerified: false, volumes, host: ['vm', 'scratch', 'backing'].map(role =>
        ({ role, device: role === 'backing' ? '2' : '1', ...reading(role, 125) })) };
  }
  function owner(store = db, identity = expectedOwner) {
    const rpc = new InfrastructureRpcService(() => null);
    rpc.setStorageAdmission(new StorageAdmission(store, () => collect(identity), () => identity));
    return rpc;
  }
  const authority = owner();
  const before = await authority.observeStorage();
  assert.equal((await readStorageHeadroom(authority, policy, before, peak)).fitsPeak, true);
  // A second admission instance changes the same ledger without superseding
  // the first instance's snapshot. Only a debt check can detect this race.
  const peer = owner();
  const hold = await peer.reserveStorage({ ...scope, job: 'other', expectedOwner, batch: 'held',
    revision: 0, snapshot: (await peer.observeStorage()).id, volumes: [], scratchBytes: 10 });
  assert.equal(hold.state, 'reserved');
  const baseline = writes;
  assert.deepEqual(await readStorageHeadroom(authority, policy, before, peak), unknown);
  for (short of ['missing-wal', 'data', 'wal', 'vm', 'backing', undefined]) {
    const sample = await authority.observeStorage();
    const view = await readStorageHeadroom(authority, policy, sample, peak);
    if (short === 'missing-wal') {
      assert.deepEqual(view, unknown);
      continue;
    }
    assert.equal(view.state, 'observed');
    assert.equal(view.writeVerified, false);
    assert.equal(view.fitsPeak, short === undefined);
    assert.equal(view.volumes[0].reserveBytes, floor);
    assert.deepEqual([...view.volumes, ...view.host].map(limit =>
      [limit.requiredBytes, limit.heldBytes, limit.deficitBytes]), ['data', 'wal', 'vm', 'backing'].map(pool =>
      [pool === 'wal' ? 50 : 125, 10, Number(short === pool)]));
  }
  assert.equal(writes, baseline);

  const id = 'page-1';
  const request = { ...scope, declineId: id };
  assert.deepEqual((await authority.storageStatus(request)).declineCheck, { id, released: false, sampledAfterMs: 0 });
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (typeof process.getuid !== 'function' || !sqlite?.DatabaseSync?.prototype.enableDefensive ||
      !sqlite.StatementSync?.prototype.iterate) {
    assert.throws(() => openStorageJournal({}), /requires POSIX and node:sqlite with defensive mode/);
    return { journal: 'unsupported' };
  }
  const digest = item => createHash('sha256').update(JSON.stringify(item)).digest('hex');
  const approvalFor = (target, batchId = id, revision = 0) => ({
    id: batchId, revision, subjectHash: digest('reader'), cursorHash: digest('start'),
    intentHash: digest({ policy: target, peak }), sourceHash: digest('catalog'),
    scratchBytes: peak.scratchBytes, volumes: peak.volumes.map((item, i) => ({ ...pins[i], bytes: item.bytes })),
    evidence: { proofSha256: digest(peak), review: digest(target) },
  });
  const approval = approvalFor(policy);
  const options = { file: path.join(temp, 'job.sqlite'), integrityKey: randomBytes(32), policy,
    async execute() { assert.fail('Decline must not dispatch'); }, async readReceipt() { return undefined; } };
  const writer = openStorageJournal({ ...options, create: true });
  let key;
  try {
    const intent = { key: writer.unapprovedKey(approval), attemptId: randomUUID() };
    await authority.guardStorageDecline({ ...intent, action: 'acquire', snapshot: (await authority.observeStorage()).id });
    const { declineGuard } = await authority.storageStatus(scope);
    assert(declineGuard);
    key = writer.approve(approval);
    assert.equal(writer.declineUnapproved(approval), undefined);
    const result = 'approval-won';
    await delay(2); // Release requires a sample strictly after acquisition.
    await authority.guardStorageDecline({ ...intent, action: 'release', guardId: declineGuard.guardId, result,
      receiptDigest: digest({ intent, declineGuard, key, result }), snapshot: (await authority.observeStorage()).id });
  } finally { writer.close(); }
  const reader = openStorageJournal(options);
  try {
    const { lastDeclineGuard, declineAfterMs, declineCheck } = await authority.storageStatus(request);
    assert.equal(lastDeclineGuard.result, 'approval-won');
    assert.deepEqual(declineCheck, { id, released: true, sampledAfterMs: declineAfterMs });
    const withdrawal = { authority, approval, key };
    await delay(2);
    assert.equal(await reader.declineReady(withdrawal), false);
    assert.equal((await reader.journal.resolve(id)).state, 'ready');
    assert.equal(await reader.declineReady({ ...withdrawal, release: { lastDeclineGuard, declineAfterMs } }), true);
    assert.equal((await reader.journal.resolve(id)).state, 'withdrawn');
    assert.equal((await authority.storageStatus(request)).revision, 1);
  } finally { reader.close(); }

  // A lost executor response must survive reopening. Only an independent
  // business receipt can finish the batch, and no retry may dispatch it.
  const batch = 'page-2', next = { ...approval, id: batch, revision: 1 };
  const pending = { state: 'reconcile', batch }, done = { state: 'committed', batch };
  let dispatches = 0, receipt, deadlineMs;
  const job = { ...options,
    async execute() { dispatches++; throw Error('Lost response'); },
    async readReceipt() { return receipt; } };
  const first = openStorageJournal(job);
  try {
    key = first.approve(next);
    assert.equal(first.readClaim(key, next), undefined);
    await delay(2); // The new observation must postdate the preceding withdrawal.
    assert.deepEqual(await bindStorageJob(authority, policy, first.journal).run(batch), pending);
    const { outstanding, submitted } = await authority.storageStatus(scope);
    assert(submitted && outstanding?.batch === batch);
    deadlineMs = Date.parse(outstanding.expiresAt);
    assert.deepEqual(first.readClaim(key, next), { deadlineMs, dispatched: true });
  } finally { first.close(); }
  const reopened = openStorageJournal(job);
  try {
    const retry = bindStorageJob(authority, policy, reopened.journal);
    const bytes = await fs.readFile(job.file);
    assert.equal(reopened.readClaim(key, { ...next, evidence: { ...next.evidence, review: digest('other') } }), undefined);
    assert.deepEqual(reopened.readClaim(key, next), { deadlineMs, dispatched: true });
    assert.deepEqual(await retry.run(batch), pending);
    assert.deepEqual(await retry.reconcile(batch), pending);
    assert.deepEqual(await fs.readFile(job.file), bytes);
    receipt = { ...key, outcome: 'committed' };
    assert.deepEqual(await retry.reconcile(batch), done);
    assert.deepEqual(await retry.run(batch), done);
    assert.deepEqual(reopened.readClaim(key, next), { deadlineMs, dispatched: true });
    assert.equal(dispatches, 1);
  } finally { reopened.close(); }
  const recovery = await verifyAssignedRecovery({ batches, owner, grant, scope, policy, approvalFor, digest });
  const retained = await verifyRetainedCommit({ batches, owner, grant, policy, approvalFor });
  return { journal: 'verified', claimDispatches: dispatches, recovery, retained };
}

// Exercise the published journal with an older, already settled receipt.
// Losing its reply must not force a second write or invalidate the next page.
async function verifyRetainedCommit({ batches, owner, grant, policy, approvalFor }) {
  const { DaemonStateStore } = await load('daemon/daemon-state-store.service');
  const { mock } = await import('node:test');
  const previous = grant(10), successor = grant(11);
  const pinned = { ...policy, expectedOwner: previous, retainCommit: true };
  const approval = approvalFor(pinned);
  const effects = new Map();
  const options = { file: path.join(temp, 'retained.sqlite'), policy: pinned, integrityKey: randomBytes(32),
    async execute(key) {
      assert(!effects.has(key.id));
      effects.set(key.id, { ...key, outcome: 'committed' });
    },
    async readReceipt(key) { return effects.get(key.id); } };
  const database = path.join(temp, 'retained-owner.sqlite');
  let ledger, journal, settlements = 0;
  async function reopen(identity, create = false) {
    journal?.close();
    await ledger?.dispose();
    ledger = new DaemonStateStore({ info() {} }, database);
    journal = batches.openStorageJournal({ ...options, create });
    return owner(ledger, identity);
  }
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    const first = await reopen(previous, true);
    const key = journal.approve(approval);
    const jobs = batches.bindStorageJob(first, pinned, journal.journal);
    const settle = first.settleStorage.bind(first);
    first.settleStorage = async request => {
      if (++settlements === 2) {
        const proof = await journal.readCommitted({ authority: first, key, approval });
        assert.equal(proof?.settledRevision, 1);
      }
      await settle(request);
      if (settlements === 1) throw Error('Lost settlement response');
    };
    assert.deepEqual(await jobs.run(key.id), { state: 'reconcile', batch: key.id });
    mock.timers.tick(1);
    const second = journal.approve(approvalFor(pinned, 'page-2', 1));
    assert.deepEqual(await jobs.run(second.id), { state: 'committed', batch: second.id });
    const authority = await reopen(successor);
    const inspect = { authority, key, approval, successor };
    const receipt = { key, outcome: 'committed', settledRevision: 1, successor };
    assert.deepEqual(await journal.readCommitted(inspect), { ...receipt, ...approval.evidence });
    await authority.acknowledgeStorageCommit(receipt);
    const again = await reopen(successor);
    await again.acknowledgeStorageCommit(receipt);
    assert.equal(await journal.readCommitted({ ...inspect, authority: again }), undefined);
    assert.equal(settlements, 2);
    assert.equal(effects.size, 2);
    return { dispatches: effects.size, settlements, acknowledged: key.id };
  } finally {
    mock.timers.reset();
    journal?.close();
    await ledger?.dispose();
  }
}

// Use separate SQLite files for the controller and trusted scheduler. Discard both
// instances at every lost response so no in-memory assignment can pass this check.
async function verifyAssignedRecovery({ batches, owner, grant, scope, policy, approvalFor, digest }) {
  const { DaemonStateStore } = await load('daemon/daemon-state-store.service');
  const { mock } = await import('node:test');
  const previous = grant(8), successor = grant(9);
  const original = { ...policy, expectedOwner: previous };
  const intent = approvalFor(original);
  let dispatches = 0, settlements = 0, receipt;
  const options = { file: path.join(temp, 'recovery.sqlite'), integrityKey: randomBytes(32), policy: original,
    async execute() { dispatches++; throw Error('Lost dispatch response'); }, async readReceipt() { return receipt; } };
  const storePath = path.join(temp, 'controller.sqlite');
  let store, journal, duringDelivery;
  async function reopen(identity, create = false) {
    journal?.close();
    await store?.dispose();
    store = new DaemonStateStore({ info() {} }, storePath);
    journal = batches.openStorageJournal({ ...options, create });
    const rpc = owner(store, identity);
    const settle = rpc.settleStorage.bind(rpc);
    rpc.settleStorage = async request => {
      assert.equal(++settlements, 1);
      if (!duringDelivery) return settle(request);
      await duringDelivery();
      await settle(request);
      throw Error('Lost settlement response');
    };
    return rpc;
  }
  // Advance the ticket and observation deadlines independently of machine load.
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    const first = await reopen(previous, true);
    const key = journal.approve(intent);
    const jobs = batches.bindStorageJob(first, original, journal.journal);
    assert.deepEqual(await jobs.run(key.id), { state: 'reconcile', batch: key.id });
    const { outstanding, submitted } = await first.storageStatus(scope);
    assert(submitted && outstanding?.batch === key.id);
    receipt = { ...key, outcome: 'committed' };
    mock.timers.tick(Date.parse(outstanding.expiresAt) - Date.now() + 1);

    const acquiring = await reopen(successor);
    const sample = await acquiring.observeStorage();
    const permit = { key, ...intent.evidence, successor, permitId: randomUUID(),
      sessionDigest: digest('receiver session'), effectDigest: digest(receipt),
      snapshotId: sample.id, measuredAt: sample.measuredAt, expiresAt: sample.expiresAt };
    const permitDigest = batches.storageRecoveryDigest(permit);
    assert.match(permitDigest, /^[a-f0-9]{64}$/);
    assert.equal(await acquiring.readStorageRecovery(permit), undefined);
    await acquiring.guardStorageRecovery({ action: 'acquire', permit });

    const assigned = { permit, digest: permitDigest, state: 'assigned' };
    const recovering = await reopen(successor);
    mock.timers.tick(30_001);
    assert.deepEqual(await recovering.readStorageRecovery(permit), assigned);
    const rival = { ...permit, sessionDigest: digest('different session') };
    assert.equal(await recovering.readStorageRecovery(rival), undefined);
    const later = await recovering.observeStorage();
    await assert.rejects(recovering.guardStorageRecovery({ action: 'acquire', permit: {
      ...rival, permitId: randomUUID(), snapshotId: later.id, measuredAt: later.measuredAt, expiresAt: later.expiresAt,
    } }), /assignment changed/);
    const recovery = { ...receipt, successor, permitDigest, fenceDigest: digest('synthetic receiver fence') };
    const recover = (authority, reader = journal) => reader.recoverCommitted({
      authority, permit, successor, key, approval: intent, readFence: async () => recovery,
    });
    duringDelivery = async () => {
      // A second observer during delivery must not supersede the snapshot
      // on the only settlement allowed by the durable journal.
      const reader = batches.openStorageJournal(options);
      try { assert.equal(await recover(recovering, reader), false); }
      finally { reader.close(); }
    };
    await assert.rejects(recover(recovering), /Lost settlement response/);
    duringDelivery = undefined;

    const releasing = await reopen(successor);
    mock.timers.tick(1);
    const settled = { ...assigned, state: 'settled', recovery };
    assert.deepEqual(await releasing.readStorageRecovery(permit), settled);
    assert.equal(await recover(releasing), true);
    const reserve = async authority => authority.reserveStorage({ ...scope, expectedOwner: successor, revision: 1,
      batch: 'next', volumes: [], scratchBytes: 1, snapshot: (await authority.observeStorage()).id });
    assert.equal((await reserve(releasing)).reason, 'busy');
    // An early cancellation must not strand the next approval as withdrawn.
    const nextPolicy = { ...policy, expectedOwner: successor };
    const next = batches.openStorageJournal({ ...options, create: true, file: path.join(temp, 'next.sqlite'),
      policy: nextPolicy, async readReceipt() { return undefined; } });
    try {
      const pending = approvalFor(nextPolicy, 'next', 1);
      const approved = next.approve(pending);
      assert.equal(await next.declineReady({ authority: releasing, key: approved, approval: pending }), false);
      assert.equal((await next.journal.resolve(pending.id)).state, 'ready');
    } finally { next.close(); }
    await releasing.guardStorageRecovery({ action: 'release', permit, recovery, snapshot: (await releasing.observeStorage()).id });

    const restored = await reopen(successor);
    mock.timers.tick(1);
    const released = { ...settled, state: 'released' };
    assert.deepEqual(await restored.readStorageRecovery(permit), released);
    assert.equal((await reserve(restored)).state, 'reserved');
    assert.deepEqual(await restored.readStorageRecovery(permit), released);
    assert.equal(dispatches, 1);
    assert.equal(settlements, 1);
    return { state: released.state, dispatches, settlements };
  } finally {
    mock.timers.reset();
    journal?.close();
    await store?.dispose();
  }
}
