import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { sealRuntimeArtifact } from '../../apps/omnitron/src/shared/runtime-artifact.ts';
import { localCleanup } from '../../.xec/local-runtime-cleanup.js';
import { retentionSummary, runtimeRetention } from '../../.xec/local-runtime-retention.js';
import { cleanupAccepted, retireRuntimes } from '../../.xec/local-runtime-retirement.js';

const id = index => index.toString(16).padStart(64, '0');
const config = n => 'fixture-' + n;
const configHash = n => createHash('sha256').update(config(n)).digest('hex');
const stamp = { dirty: false, commit: 'd'.repeat(40), builtAt: new Date(0).toISOString() };
const options = () => ({ now: Date.now() + 8 * 86400_000, inspectUsage: async () => [] });
const supported = { skip: !['darwin', 'linux'].includes(process.platform) };

async function fixture(t, history = false) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-retention-')));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const file = name => path.join(home, name);
  const put = async (name, value) => {
    await fs.mkdir(path.dirname(file(name)), { recursive: true, mode: 0o700 });
    await fs.writeFile(file(name), typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  };
  for (const directory of ['runtime/policy', 'runtime/supervision-plan', 'execution/owner-reconciliations', 'data'])
    await fs.mkdir(file(directory), { recursive: true, mode: 0o700 });
  const state = (database, key, value) => {
    const db = new DatabaseSync(file(database));
    try {
      db.exec('CREATE TABLE IF NOT EXISTS state_kv(key TEXT PRIMARY KEY,value TEXT, updated_at TEXT);' +
        'CREATE TABLE IF NOT EXISTS projects(path TEXT); CREATE TABLE IF NOT EXISTS backups(path TEXT, app TEXT, created_at TEXT)');
      if (key) db.prepare('INSERT OR REPLACE INTO state_kv(key,value) VALUES (?,?)').run(key, JSON.stringify(value));
    } finally { db.close(); }
  };
  for (const name of ['runtime/state.db', 'execution/state.db', 'execution/recovery.db', 'data/daemon-state.db']) {
    state(name);
    await fs.chmod(file(name), 0o600);
  }
  const selection = { protocol: 1, revision: 8, selectedAt: stamp.builtAt, current: id(1), previous: id(2), bootstrap: id(3) };
  state('runtime/state.db', 'runtime.selection', selection);
  state('execution/recovery.db', 'backend.recovery', { status: 'ready', record: { runtimeHash: id(12) } });
  const release = n => 'runtime/releases/' + id(n);
  const start = Date.now();
  for (let n = 1; n <= (history ? 11 : 20); n++) {
    await put(release(n) + '/RUNTIME.json', { protocol: 1, sha256: id(n), platform: process.platform,
      arch: process.arch, nodeVersion: process.version, packages: 1 });
    await put(release(n) + '/node', 'mock');
    await fs.chmod(file(release(n) + '/node'), 0o700);
    for (const output of ['dist', 'webapp/dist']) await put(release(n) + '/packages/0/' + output + '/BUILD.json', stamp);
    const time = new Date(start + n * 1000);
    await fs.utimes(file(release(n)), time, time);
  }
  await put('runtime/supervision.json', { protocol: 1, instanceHome: home, directory: file('execution'),
    scope: 'user', owner: { artifact: id(4) }, backend: { artifact: id(1) } });
  await put('runtime/bin/omnitron', 'exec ' + file(release(3) + '/node'));
  await put('execution/active-backend.json', { protocol: 1, artifact: { runtimeHash: id(1) } });
  await put('execution/supervisor-state.json', { state: 'ready' });
  await put('execution/managed-owner.json', { pid: 1234, clean: false });
  const update = async (name, target, phase) => {
    const plan = { protocol: 1, instance: home, target: { artifact: id(target) },
      before: { scope: 'user', owner: id(4), backend: id(1), guardian: id(5), console: id(6) } };
    await put('runtime/local-updates/' + name + '.json', { protocol: 1, plan, phase,
      digest: createHash('sha256').update(JSON.stringify(plan)).digest('hex') });
  };
  if (!history) {
    await update('current', 1, 'accepted');
    await update('prepared', 7);
  }
  return { home, put, file, state, selection, release, update };
}

async function historyFixture(t) {
  const { tsImport } = await import('tsx/esm/api');
  const { runRuntimeUpdate, readRuntimeUpdateReceipt } = await tsImport('../../apps/omnitron/src/daemon/runtime-update.ts', import.meta.url);
  const { home, put, file, state, selection, release } = await fixture(t, true);
  const directory = file('runtime/local-updates');
  const commit = n => n.toString(16).padStart(40, '0');
  const artifacts = [id(1)], receipts = [];
  const time = Date.now();
  const execute = (operation, digest, actions) => runRuntimeUpdate({ operation, digest, actions, directory });
  for (let n = 1; n <= 10; n++) {
    const source = release(n + 1);
    for (const output of ['dist', 'webapp/dist'])
      await put(source + '/packages/0/' + output + '/BUILD.json', { ...stamp, commit: commit(n) });
    await fs.unlink(file(source + '/RUNTIME.json'));
    const { sha256: target } = await sealRuntimeArtifact(file(source), 1);
    const installed = file('runtime/releases/' + target);
    await fs.rename(file(source), installed);
    const later = new Date(time + n * 60_000);
    await fs.utimes(installed, later, later);
    const from = artifacts.at(-1);
    artifacts.push(target);
    const plan = { protocol: 1, stackAdmissionProtocol: 1, instance: home, target: { artifact: target, commit: commit(n) },
      before: { scope: 'user', revision: n, ownerId: 'owner-' + (n - 1), owner: from, backend: from, guardian: from,
        ownerCommit: commit(n - 1), backendCommit: commit(n - 1), console: from, consoleCommit: commit(n - 1) },
      consolePublication: { containerId: id(100 + n - 1), address: '127.0.0.1', port: 8888,
        configuration: { device: '8', inode: '42', sha256: configHash(n - 1) } },
      configuration: { basis: 'retained-next-start', sha256: id(200 + n) }, backupOperations: [],
      stacks: [], excluded: [], watches: [], infrastructure: { digest: id(300 + n), containers: [], database: null } };
    const actions = { prepare: async () => plan, async prepareConsole() {}, async admit() {}, async validateStop() {},
      async stop() {}, async assertStopped() {}, async retireConsole() {}, async start() {},
      accept: async () => ({ ownerId: 'owner-' + n, owner: target, backend: target, guardian: target,
        console: { artifact: target, commit: commit(n), containerId: id(100 + n) }, stacks: [], watches: [] }) };
    const prepared = await execute('prepare', undefined, actions);
    const accepted = await execute('apply', prepared.digest, actions);
    assert.equal(accepted.phase, 'accepted');
    receipts.push(accepted);
    Object.assign(selection, { revision: n + 1, previous: from, current: target, bootstrap: id(1) });
    state('runtime/state.db', 'runtime.selection', selection);
  }
  const current = selection.current;
  state('execution/recovery.db', 'backend.recovery', { status: 'ready', record: { runtimeHash: current } });
  await put('runtime/bin/omnitron', 'exec ' + file(release(1) + '/node'));
  await put('runtime/supervision.json', { protocol: 1, instanceHome: home, directory: file('execution'),
    scope: 'user', owner: { artifact: current }, backend: { artifact: current } });
  await put('execution/active-backend.json', { protocol: 1, artifact: { runtimeHash: current } });
  await put('execution/controller.json', { protocol: 1, owner: { id: 'owner-10', pid: 1234, startedAt: stamp.builtAt },
    grant: { ownerId: 'owner-10', controllerId: 'active', epoch: 1 } });
  const now = options().now;
  t.mock.method(Date, 'now', () => now);
  return { home, file, put, state, receipts, artifacts, execute, read: digest => readRuntimeUpdateReceipt(directory, digest) };
}

async function consoleHistory(t) {
  const fixture = await historyFixture(t);
  const { home, file, put, receipts, artifacts } = fixture;
  const { tsImport } = await import('tsx/esm/api');
  const { consoleSpecification } = await tsImport('../../apps/omnitron/src/webapp/console-allocation.ts', import.meta.url);
  const { containerSpecHash } = await tsImport('../../apps/omnitron/src/infrastructure/container-runtime.ts', import.meta.url);
  const children = [];
  for (const receipt of receipts) {
    const { plan, digest, acceptance, consoleAllocation } = receipt;
    const { port, address, containerId } = plan.consolePublication;
    const base = 'runtime/local-updates/' + digest + '-console-';
    const start = Date.parse(consoleAllocation.target.startedAt);
    const revision = plan.before.revision;
    const dist = file('runtime/releases/' + plan.target.artifact + '/packages/0/webapp/dist');
    const target = { protocol: 1, digest, direction: 'target', ...plan.target,
      specHash: containerSpecHash(consoleSpecification(home, dist, port, address)),
      creation: consoleAllocation.target.creation, phase: 'published',
      originalConfig: config(revision - 1), sourceHash: configHash(revision - 1), desiredHash: configHash(revision),
      createIssuedAt: start, createAcknowledgedAt: start, firstObservedAt: start,
      acknowledgedId: acceptance.console.containerId, id: acceptance.console.containerId };
    const removal = { digest, id: containerId, state: 'issued' };
    const name = base + 'target.json', retire = base + 'retire-' + containerId + '.json';
    children.push({ base, name, retire, target, removal });
    await put(name, target);
    await put(retire, removal);
  }
  const live = async () => ({ artifacts: artifacts.slice(-1), containsContainer: key => key === children.at(-1).target.id,
    mountsConsole: (key, artifact) => key === children.at(-1).target.id && artifact === artifacts.at(-1) });
  const candidates = async (inspectUsage = live) => (await runtimeRetention(home, { ...options(), inspectUsage }))
    .candidates.map(c => c.artifact);
  return { ...fixture, children, candidates, live };
}

test('only superseded published Console targets lose their own artifact pin, never the receipts or other references', supported, async t => {
  const { home, file, put, children, artifacts, receipts, live, candidates } = await consoleHistory(t);
  assert.deepEqual(await candidates(), artifacts.slice(1, 6).reverse());
  assert.deepEqual(await candidates(async () => artifacts.slice(-1)), []);
  assert.deepEqual(await candidates(async () => ({ ...await live(), mountsConsole: () => false })), []);
  assert.deepEqual(await candidates(async () => ({ ...await live(), containsContainer: () => false })), []);
  assert.deepEqual(await candidates(async () => ({ ...await live(), containsContainer: () => true })), []);
  await put('runtime/other.json', { entry: file('runtime/releases/' + artifacts[2]) });
  const inspectUsage = async () => ({ ...await live(), artifacts: [artifacts.at(-1), artifacts[3]] });
  const current = receipts.at(-1);
  const result = await cleanupAccepted(home, current, { review: current.digest, verify: async () => {},
    cleanupCache: async () => ({ jobs: [] }), inspectUsage });
  assert.equal(result.installed.retired, 3);
  assert.deepEqual((await fs.readdir(file('runtime/releases'))).sort(),
    [artifacts[0], artifacts[2], artifacts[3], ...artifacts.slice(-5)].sort());
  for (const { name, retire, target, removal } of children) {
    assert.deepEqual(JSON.parse(await fs.readFile(file(name))), target);
    assert.deepEqual(JSON.parse(await fs.readFile(file(retire))), removal);
  }
});

test('an issued retirement cannot release a Console on its own or across an uncertain child', supported, async t => {
  const { file, put, children, receipts, candidates } = await consoleHistory(t);
  const { base, name, retire, target, removal } = children[7];
  for (const change of [{ phase: 'allocated' }, { phase: 'discarded' }, { direction: 'previous' },
    { digest: id(999) }, { artifact: id(999) }, { acknowledgedId: id(999) }, { specHash: '0'.repeat(16) },
    { claimedFrom: id(999) }, { reserve: {} }, { outcomeUnknownAt: 1 }, { future: true },
    { firstObservedAt: 1 }, { createIssuedAt: undefined }, { creation: children[6].target.creation },
    { originalConfig: 'changed' }, { desiredHash: id(999) }]) {
    await put(name, { ...target, ...change });
    assert.deepEqual(await candidates(), [], Object.keys(change).join());
  }
  await put(name, JSON.stringify(target).replace('{', '{"id":"duplicate",'));
  await assert.rejects(candidates(), /Invalid runtime retention record/);
  await fs.unlink(file(name));
  assert.deepEqual(await candidates(), []);
  await put(name, target);
  for (const change of [{ state: 'refused' }, { id: id(999) }, { digest: id(999) }, { future: true }]) {
    await put(retire, { ...removal, ...change });
    assert.deepEqual(await candidates(), []);
  }
  await fs.unlink(file(retire));
  assert.deepEqual(await candidates(), []);
  await put(retire, removal);
  await put(base + 'previous.json', { digest: target.digest });
  assert.deepEqual(await candidates(), []);
  await fs.unlink(file(base + 'previous.json'));
  assert.equal((await candidates()).length, 5);
  await fs.unlink(file('runtime/local-updates/' + receipts[7].digest + '.json'));
  assert.deepEqual(await candidates(), []);
});

test('ten accepted updates retain the current rollback and all receipts without pinning replaced bytes forever', supported, async t => {
  const { home, file, receipts, artifacts, execute, read } = await historyFixture(t);
  const current = receipts.at(-1);
  const report = await cleanupAccepted(home, current, { review: current.digest, verify: async () => {},
    cleanupCache: async () => ({ jobs: [] }), inspectUsage: () => [] });
  assert.equal(report.state, 'complete');
  assert.equal(report.installed.retired, 5);
  assert.deepEqual((await fs.readdir(file('runtime/releases'))).sort(), [artifacts[0], ...artifacts.slice(-5)].sort());
  for (const receipt of receipts) assert.deepEqual(await read(receipt.digest), receipt);
  await assert.rejects(execute('recover', receipts[0].digest, {}), /not the current receipt/);
});

test('a broken, restored or ambiguous handoff never suppresses archival pins', supported, async t => {
  const { home, put, file, receipts } = await historyFixture(t);
  const old = receipts[7];
  const archive = 'runtime/local-updates/' + old.digest + '.json';
  const candidates = async () => (await runtimeRetention(home, options())).candidates.length;
  assert.equal(await candidates(), 5);
  for (const change of [r => { r.phase = 'rolled-back'; }, r => { r.phase = 'recovery-required'; },
    r => { r.restoreAttempted = true; }, r => { r.rollbackOwner = {}; }, r => { r.consoleCleanup = {}; },
    r => { r.acceptance.ownerId = 'another'; }, r => { r.acceptance.console.containerId = id(555); },
    r => { r.acceptance.backend = id(555); }, r => { r.plan.before.revision++; },
    r => { r.phaseEnteredAt.accepted = stamp.builtAt; }, r => { r.plan.instance = '/elsewhere'; }]) {
    const record = structuredClone(old);
    change(record);
    await put(archive, record);
    assert.equal(await candidates(), 0);
  }
  await put(archive, old);
  const fork = structuredClone(old);
  fork.plan.before.ownerId = 'different';
  fork.digest = createHash('sha256').update(JSON.stringify(fork.plan)).digest('hex');
  await put('runtime/local-updates/' + fork.digest + '.json', fork);
  assert.equal(await candidates(), 0);
  await fs.unlink(file('runtime/local-updates/' + fork.digest + '.json'));
  assert.equal(await candidates(), 5);
  await fs.unlink(file(archive));
  assert.equal(await candidates(), 0);
});

test('historical eligibility cannot override pending work, external use, unfamiliar fields or recovery records', supported, async t => {
  const { home, state, put, receipts, artifacts } = await historyFixture(t);
  const old = receipts[1];
  await put('runtime/local-updates/' + old.digest + '.json', { ...old, futureUse: { directory: home + '/runtime/releases/' + artifacts[2] } });
  state('runtime/state.db', 'runtime.stage-fence:' + id(401), { selection: { current: artifacts[3] } });
  state('runtime/state.db', 'runtime.recovery-history.' + id(402), { selection: { previous: artifacts[4] } });
  await put('runtime/local-updates/console-reservation.json', { target: { artifact: artifacts[5] } });
  const result = await runtimeRetention(home, { ...options(), inspectUsage: () => [artifacts[1]] });
  assert.deepEqual(result.candidates, []);
});

test('keeps all selected, reviewed, staged, supervised, executing and historical references', supported, async t => {
  const { home, put, file, state, release } = await fixture(t);
  await put('execution/rollback-example.json', { entry: file(release(8)) });
  await put('runtime/local-updates/console-reservation.json', { candidate: id(9) });
  state('runtime/state.db', 'runtime.stage-fence:' + id(201), { selection: { current: id(10) } });
  state('execution/state.db', 'launch', { file: file(release(11)).toUpperCase() });
  state('data/daemon-state.db', 'backup', { runtime: id(13) });
  const opts = { ...options(), inspectUsage: async root => {
    assert.equal(root, file('runtime/releases'));
    return [id(14)];
  } };
  const result = await runtimeRetention(home, opts);
  const reasons = new Map(result.protected.map(row => [row.artifact, row.reasons]));
  for (let n = 1; n <= 14; n++) assert.ok(reasons.has(id(n)), 'missed reference ' + n);
  assert.equal(result.protected.filter(row => row.reasons.includes('newest')).length, 5);
  assert.equal(result.candidates.length, 1);
  const [candidate] = result.candidates;
  const info = await fs.lstat(file('runtime/releases/' + candidate.artifact), { bigint: true });
  assert.deepEqual(candidate, { artifact: candidate.artifact, device: String(info.dev), inode: String(info.ino), revision: stamp.commit });
  assert.deepEqual(await runtimeRetention(home, opts), result);
  assert.deepEqual((await runtimeRetention(home, { ...opts, now: Date.now() })).candidates, []);
  const cutoff = Math.max(Number(info.ctimeMs), Number(info.mtimeMs), Number(info.birthtimeMs)) + 7 * 86_400_000;
  const boundary = await runtimeRetention(home, { ...opts, now: cutoff });
  assert.deepEqual(boundary.protected.find(row => row.artifact === candidate.artifact).reasons, ['recent']);
  assert.deepEqual((await runtimeRetention(home, { ...opts, now: cutoff + 1 })).candidates, [candidate]);
});

test('rejects a missing proof of use, in-progress update, absent role or a changed selection', supported, async t => {
  const { home, file, state, selection, update } = await fixture(t);
  await assert.rejects(runtimeRetention(home), /usage inspection/);
  await assert.rejects(runtimeRetention(home, { ...options(), inspectUsage: () => null }), /usage inspection/);
  await assert.rejects(runtimeRetention(home, { ...options(), inspectUsage: () => [id(500)] }), /missing release/);
  await update('current', 1, 'restoring');
  await assert.rejects(runtimeRetention(home, options()), /pending local update/);
  await update('current', 1, 'accepted');
  await assert.rejects(runtimeRetention(home, { ...options(), inspectUsage: () => {
    state('runtime/state.db', 'runtime.selection', { ...selection, revision: selection.revision + 1 });
    return [];
  } }), /changed during review/);
  await fs.rename(file('execution/recovery.db'), file('execution/recovery.db.offline'));
  await assert.rejects(runtimeRetention(home, options()), /unexpected journal|ENOENT/);
});

test('only the exclusive installer may plan while its own lease is held', supported, async t => {
  const { home, state, selection } = await fixture(t);
  const opts = { ...options(), installation: { home, selection: () => selection, activation: () => null } };
  state('runtime/state.db', 'runtime.lease', { pid: process.pid, token: 'our-lease' });
  await assert.rejects(runtimeRetention(home, options()), /installation lease/);
  assert.ok((await runtimeRetention(home, opts)).candidates.length);
  state('runtime/state.db', 'runtime.lease', { pid: process.pid + 1, token: 'their-lease' });
  await assert.rejects(runtimeRetention(home, opts), /installation lease/);
  state('runtime/state.db', 'runtime.lease', { pid: process.pid, token: 'our-lease' });
  state('runtime/state.db', 'runtime.activation', { candidate: id(14) });
  await assert.rejects(runtimeRetention(home, opts), /pending activation/);
});

test('refuses a lost recovery certificate or concurrent publication of a journal', supported, async t => {
  const { home, state, put } = await fixture(t);
  const read = fs.readFile;
  let changed = false;
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    if (!changed && file.endsWith('/BUILD.json')) {
      changed = true;
      await put('execution/handoff-example.json', { candidate: id(15) });
    }
    return read(file, ...args);
  });
  await assert.rejects(runtimeRetention(home, options()), /journal directory changed/);
  state('execution/recovery.db', 'backend.recovery', { status: 'invalid', previous: { runtimeHash: id(12) } });
  await assert.rejects(runtimeRetention(home, options()), /backend recovery unavailable/);
});

test('never selects an unverified installation or follows a substituted journal', supported, async t => {
  const { home, put, file, release } = await fixture(t);
  const [first] = (await runtimeRetention(home, options())).candidates;
  const build = 'runtime/releases/' + first.artifact + '/packages/0/webapp/dist/BUILD.json';
  await put(build, { ...stamp, dirty: true });
  await assert.rejects(runtimeRetention(home, options()), /source revision/);
  await put(build, stamp);
  await put('execution/handoff-1.json', '{');
  await assert.rejects(runtimeRetention(home, options()), /Invalid runtime retention record/);
  await put('execution/handoff-1.json', { file: release(5) });
  await fs.symlink(file('execution/handoff-1.json'), file('execution/handoff-2.json'));
  await assert.rejects(runtimeRetention(home, options()), /unsafe entry/);
});

async function reviewFixture(t) {
  const context = await fixture(t);
  const { home, file, release } = context;
  const source = file(release(15));
  await fs.unlink(path.join(source, 'RUNTIME.json'));
  const { sha256 } = await sealRuntimeArtifact(source, 1);
  const installed = file('runtime/releases/' + sha256);
  await fs.rename(source, installed);
  const inspectUsage = () => [8, 9, 10, 11, 13, 14].map(id);
  const now = options().now;
  t.mock.method(Date, 'now', () => now);
  const preview = await retireRuntimes(home, { inspectUsage });
  assert.deepEqual(preview.candidates.map(c => c.artifact), [sha256]);
  return { ...context, installed, sha256, inspectUsage, review: preview.digest };
}

async function acceptedFixture(t) {
  const context = await reviewFixture(t);
  const { home, put, file, inspectUsage } = context;
  const current = 'runtime/local-updates/current.json';
  const receipt = JSON.parse(await fs.readFile(file(current), 'utf8'));
  receipt.plan.target.commit = stamp.commit;
  receipt.digest = createHash('sha256').update(JSON.stringify(receipt.plan)).digest('hex');
  receipt.acceptance = { ownerId: 'serving', owner: id(1), backend: id(1), guardian: id(1) };
  const grant = epoch => put('execution/controller.json', { protocol: 1,
    owner: { id: 'serving', pid: 1234, startedAt: stamp.builtAt },
    grant: { ownerId: 'serving', epoch, controllerId: 'active' } });
  await grant(1);
  await put(current, receipt);
  const cleanup = overrides => cleanupAccepted(home, receipt, { review: receipt.digest, inspectUsage,
    verify: async () => {}, cleanupCache: async () => ({ jobs: [] }), ...overrides });
  return { ...context, receipt, cleanup, grant };
}

test('automatic summaries count overlapping holds once per category without copying private reasons', () => {
  const result = retentionSummary([
    { artifact: id(1), reasons: ['current', 'owner', 'backend', 'newest', 'recent', '/private/example', id(2)] },
    { artifact: id(3), reasons: ['previous', 'recent', 'in use'] },
  ]);
  assert.deepEqual(result, { policy: { keepNewest: 5, minAgeDays: 7 },
    reasons: { current: 1, supervised: 1, newest: 1, recent: 2, other: 1, previous: 1, inUse: 1 } });
});

test('after acceptance only an unused sealed installation is retired and busy work stays visible', supported, async t => {
  const { cleanup, file, installed, release } = await acceptedFixture(t);
  const result = await cleanup({ cleanupCache: async confirm => {
    await confirm();
    return { jobs: [{ state: 'cleaned' }, { state: 'running' }], copies: [{ state: 'retained' }] };
  } });
  assert.equal(result.state, 'deferred');
  assert.deepEqual(result.cache, { state: 'deferred', pending: 1, retained: 1, queued: 0 });
  assert.deepEqual(result.installed, { state: 'complete', retired: 1, protected: 19,
    policy: { keepNewest: 5, minAgeDays: 7 },
    reasons: { current: 1, previous: 1, bootstrap: 1, supervised: 2, activeBackend: 1, inUse: 6, recovery: 1,
      currentReview: 4, preparedReview: 5, updateRecords: 5, runtimeRecords: 2, launcher: 1,
      executionRecords: 1, recoveryState: 1, newest: 5 } });
  await assert.rejects(fs.lstat(installed), { code: 'ENOENT' });
  for (const n of [1, 2, 3, 7, 8, 12]) assert.ok((await fs.lstat(file(release(n)))).isDirectory());
  const next = await cleanup();
  assert.equal(next.state, 'complete');
  assert.equal(next.installed.retired, 0);
});

test('changed owner grant under lock, wrong receipt or failed observation never authorize retirement', supported, async t => {
  const { cleanup, grant, installed, inspectUsage, receipt, put } = await acceptedFixture(t);
  let calls = 0;
  const cleanupCache = async () => { calls++; throw Error('private diagnostic'); };
  for (const override of [{ review: id(100) }, { verify: () => { throw Error('stale'); } }])
    assert.equal((await cleanup({ cleanupCache, ...override })).reason, 'acceptance-unconfirmed');
  await put('runtime/local-updates/current.json', { ...receipt, phase: 'restoring' });
  assert.equal((await cleanup({ cleanupCache })).reason, 'acceptance-unconfirmed');
  assert.equal(calls, 0);
  await put('runtime/local-updates/current.json', receipt);
  let reads = 0;
  const result = await cleanup({ cleanupCache, inspectUsage: async () => {
    if (++reads === 2) await grant(2);
    return inspectUsage();
  } });
  assert.equal(reads, 2);
  assert.equal(calls, 1);
  assert.equal(result.installed.state, 'deferred');
  assert.equal(result.cache.state, 'deferred');
  assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
  assert.ok((await fs.lstat(installed)).isDirectory());
});

test('automatic collection leaves interrupted retirement for a new explicit review', supported, async t => {
  const { cleanup, home, installed, inspectUsage } = await acceptedFixture(t);
  const abort = new AbortController();
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (source, next) => {
    await rename(source, next);
    if (source === installed) abort.abort();
  });
  assert.equal((await cleanup({ signal: abort.signal })).installed.state, 'deferred');
  const pending = await retireRuntimes(home, { inspectUsage });
  assert.equal(pending.pending.length, 1);
  assert.equal((await cleanup()).installed.state, 'deferred');
  assert.deepEqual(await retireRuntimes(home, { inspectUsage }), pending);
});

test('review is bound to the fresh consumer set and to both busy kernel locks', supported, async t => {
  const { home, file, installed, inspectUsage, review, sha256 } = await reviewFixture(t);
  await assert.rejects(retireRuntimes(home, { inspectUsage: () => [...inspectUsage(), sha256], review }), /review changed/);
  for (const lock of ['runtime/readers.lock', 'runtime/backup-window.lock', 'runtime/local-updates/update.lock']) {
    await withKernelFileLock(file(lock), async () => {
      await assert.rejects(retireRuntimes(home, { inspectUsage, review }), /Kernel lock was not acquired/);
    });
  }
  let calls = 0;
  await assert.rejects(retireRuntimes(home, { review, inspectUsage: () =>
    ++calls === 1 ? inspectUsage() : [...inspectUsage(), sha256] }), /review changed under lock/);
  assert.ok((await fs.lstat(installed)).isDirectory());
  await fs.writeFile(path.join(installed, 'node'), 'changed');
  await assert.rejects(retireRuntimes(home, { inspectUsage, review }), /changed after sealing/);
});

test('an accepted review detaches and cleans just the sealed unreferenced release once', supported, async t => {
  const { home, installed, sha256, file, release, inspectUsage, review } = await reviewFixture(t);
  const result = await retireRuntimes(home, { inspectUsage, review });
  assert.deepEqual(result.retired, [sha256]);
  assert.equal(result.digest, review);
  await assert.rejects(fs.lstat(installed), { code: 'ENOENT' });
  assert.equal((await fs.readdir(file('runtime/releases'))).length, 19);
  assert.ok((await fs.lstat(file(release(7)))).isDirectory());
  await assert.rejects(retireRuntimes(home, { inspectUsage, review }), /review changed/);
});

test('interruption after detach is recovered from the exact private cleanup job', supported, async t => {
  const { home, installed, file, release, inspectUsage, review } = await reviewFixture(t);
  const abort = new AbortController();
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (source, next) => {
    await rename(source, next);
    if (source === installed) abort.abort();
  });
  await assert.rejects(retireRuntimes(home, { inspectUsage, review, signal: abort.signal }), { name: 'AbortError' });
  await assert.rejects(fs.lstat(installed), { code: 'ENOENT' });
  const pending = await retireRuntimes(home, { inspectUsage });
  assert.equal(pending.pending.length, 1);
  await assert.rejects(localCleanup(file('runtime')), /retirement review/);
  assert.deepEqual(pending.candidates, []);
  await assert.rejects(retireRuntimes(home, { inspectUsage, review }), /review changed/);
  await retireRuntimes(home, { inspectUsage, review: pending.digest });
  assert.equal((await retireRuntimes(home, { inspectUsage })).pending, undefined);
  assert.ok((await fs.lstat(file(release(1)))).isDirectory());
});

test('a fresh review completes the first job while retaining a newly used second release', supported, async t => {
  const { home, file, release, inspectUsage } = await reviewFixture(t);
  const second = file(release(14));
  await fs.unlink(path.join(second, 'RUNTIME.json'));
  await fs.writeFile(path.join(second, 'node'), 'other');
  const { sha256 } = await sealRuntimeArtifact(second, 1);
  await fs.rename(second, file('runtime/releases/' + sha256));
  const used = inspectUsage().filter(hash => hash !== id(14));
  const live = () => used;
  const preview = await retireRuntimes(home, { inspectUsage: live });
  assert.equal(preview.candidates.length, 2);
  const [first, retained] = preview.candidates;
  const abort = new AbortController();
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (source, next) => {
    await rename(source, next);
    if (source === file('runtime/releases/' + first.artifact)) abort.abort();
  });
  await assert.rejects(retireRuntimes(home, { inspectUsage: live, review: preview.digest, signal: abort.signal }),
    { name: 'AbortError' });
  used.push(retained.artifact);
  const fresh = await retireRuntimes(home, { inspectUsage: live });
  assert.deepEqual(fresh.pending.map(job => job.retirement.artifact), [first.artifact]);
  assert.deepEqual(fresh.candidates, []);
  await retireRuntimes(home, { inspectUsage: live, review: fresh.digest });
  assert.equal((await retireRuntimes(home, { inspectUsage: live })).pending, undefined);
  assert.ok((await fs.lstat(file('runtime/releases/' + retained.artifact))).isDirectory());
});

test('a post-verification edit or foreign sibling prevents physical retirement until a clean retry', supported, async t => {
  const { home, installed, file, inspectUsage, review } = await reviewFixture(t);
  const rename = fs.rename;
  let detached;
  t.mock.method(fs, 'rename', async (source, next) => {
    await rename(source, next);
    if (source === installed) {
      detached = next;
      await fs.writeFile(path.join(next, 'node'), 'later edit');
    }
  });
  await assert.rejects(retireRuntimes(home, { inspectUsage, review }), /cleanup pending/);
  const prior = await retireRuntimes(home, { inspectUsage });
  assert.equal(prior.pending[0].removalVerified, false);
  assert.equal(await fs.readFile(path.join(detached, 'node'), 'utf8'), 'later edit');
  await fs.writeFile(path.join(detached, 'node'), 'mock');
  const foreign = path.join(path.dirname(detached), 'foreign');
  await fs.symlink(file('runtime/releases'), foreign);
  await assert.rejects(retireRuntimes(home, { inspectUsage, review: prior.digest }), /cleanup pending/);
  assert.ok((await fs.lstat(foreign)).isSymbolicLink());
  await fs.unlink(foreign);
  await retireRuntimes(home, { inspectUsage, review: prior.digest });
  await assert.rejects(fs.lstat(detached), { code: 'ENOENT' });
});

test('cleanup is outside every shared lock and resumes partial deletion only on the recorded inode', supported, async t => {
  const { home, file, inspectUsage, review } = await reviewFixture(t);
  const rename = fs.rename;
  let detached;
  t.mock.method(fs, 'rename', async (source, next) => {
    await rename(source, next);
    if (detached || !next.endsWith('/job.json')) return;
    const record = JSON.parse(await fs.readFile(next, 'utf8'));
    if (record.state !== 'removing') return;
    assert.equal(record.removalVerified, true);
    for (const lock of ['runtime/readers.lock', 'runtime/backup-window.lock', 'runtime/local-updates/update.lock'])
      await withKernelFileLock(file(lock), async () => {}, 0);
    const db = new DatabaseSync(file('runtime/state.db'), { readOnly: true });
    try { assert.equal(db.prepare("SELECT key FROM state_kv WHERE key='runtime.lease'").get(), undefined); }
    finally { db.close(); }
    detached = path.join(path.dirname(next), 'tree', record.retirement.artifact);
    await fs.unlink(path.join(detached, 'node'));
    throw Error('Interrupted during removal');
  });
  await assert.rejects(retireRuntimes(home, { inspectUsage, review }), /cleanup pending/);
  assert.ok(detached);
  const prior = await retireRuntimes(home, { inspectUsage });
  assert.equal(prior.pending[0].removalVerified, true);
  const preserved = file('original');
  await fs.rename(detached, preserved);
  await fs.mkdir(detached, { mode: 0o700 });
  await assert.rejects(retireRuntimes(home, { inspectUsage, review: prior.digest }), /cleanup pending/);
  assert.ok((await fs.lstat(detached)).isDirectory());
  await fs.rmdir(detached);
  await fs.rename(preserved, detached);
  await retireRuntimes(home, { inspectUsage, review: prior.digest });
  assert.equal((await retireRuntimes(home, { inspectUsage })).pending, undefined);
});
