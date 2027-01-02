import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import fs, {
  statSync,
  chmodSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { afterEach, it, vi, type TestContext } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { StorageAdmission } from '../../src/infrastructure/storage-admission.js';
import { InfrastructureRpcService } from '../../src/services/infrastructure.rpc-service.js';
import {
  openStorageJournal,
  storageTopology,
  StorageJournalFullError,
  type StorageApproval,
  type StorageDeclineRelease,
  type StorageUnapprovedDecline,
  type StorageJournalOptions,
  type TrustedJournal,
  type StorageJobPolicy,
  type StorageJobReceipt,
} from '../../src/shared/storage-batch.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const business = 'batch-057-private';
const scope = { project: 'test', stack: 'local', job: 'object-cache' };
const owner = 'fixed-authority-generation-8';
const payload = 'synthetic-and-sensitive-binary-object';
const policy: StorageJobPolicy = {
  ...scope,
  expectedOwner: owner,
  maxScratchBytes: 5000,
  destinations: (['postgres-data', 'postgres-wal', 'minio-data'] as const).map((role, i) => ({
    role,
    service: i === 2 ? 'media' : 'db',
    containerId: hash(i === 2 ? 'media' : 'db'),
    mount: '/private/mount-' + i,
    startedAt: '2026-12-22T18:03:57.333Z',
    maxBytes: 1024,
  })),
};
const work: StorageApproval = {
  id: business,
  revision: 0,
  subjectHash: hash('authorized-subject'),
  cursorHash: hash('pre-write-cursor'),
  intentHash: hash('PUT expected version 10, request 91'),
  sourceHash: hash(payload),
  scratchBytes: 100,
  volumes: policy.destinations.map(({ maxBytes, ...d }, i) => ({
    ...d,
    bytes: i === 2 ? Buffer.byteLength(payload) : 512,
  })),
};
const expires = (offset = 60000) => new Date(Date.now() + offset).toISOString();
const reviewedWork = { ...work, evidence: { proofSha256: hash('proof'), review: hash('review') } };

function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'omnitron-job-'));
  chmodSync(folder, 0o700);
  const state: { proof?: StorageJobReceipt; executes: number; reads: number } = { executes: 0, reads: 0 };
  const opts: StorageJournalOptions = {
    file: join(folder, 'job.sqlite'),
    integrityKey: randomBytes(32),
    policy: structuredClone(policy),
    async execute(key, due) {
      assert(Object.isFrozen(key));
      assert(Date.now() < Date.parse(due));
      state.executes++;
    },
    async readReceipt(key) {
      assert(Object.isFrozen(key));
      state.reads++;
      return state.proof;
    },
  };
  const stores: TrustedJournal[] = [];
  function open(create = false, extra: Partial<StorageJournalOptions> = {}) {
    const store = openStorageJournal({ ...opts, create, ...extra });
    stores.push(store);
    return store;
  }
  t.onTestFinished(() => {
    for (const s of stores) s.close();
    rmSync(folder, { recursive: true, force: true });
  });
  return { opts, state, open, folder };
}

async function actor(t: TestContext, opts: StorageJournalOptions, action: Record<string, unknown>) {
  const worker = fileURLToPath(new URL('../fixtures/storage-journal-claimant.ts', import.meta.url));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', worker], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, TSX_DISABLE_CACHE: '1' },
  });
  t.onTestFinished(() => {
    if (child.exitCode === null) child.kill();
  });
  const done = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stdin.write(
    JSON.stringify({
      file: opts.file,
      policy: opts.policy,
      secret: Buffer.from(opts.integrityKey).toString('hex'),
      ...action,
    }) + '\n'
  );
  assert.equal((await lines.next()).value, 'ready');
  return async () => {
    child.stdin.end('go\n');
    return [(await lines.next()).value, (await done)[0]];
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const sqlite = process.getBuiltinModule('node:sqlite');
const supported =
  typeof process.getuid === 'function' && typeof sqlite?.DatabaseSync.prototype.enableDefensive === 'function';
const test = it.runIf(supported);

it('rejects unsupported runtimes before file creation or opening an existing journal', (t) => {
  const x = fixture(t);
  if (supported) vi.spyOn(process, 'getBuiltinModule').mockReturnValue(undefined);
  assert.throws(() => x.open(true), /node:sqlite with defensive mode/);
  assert.deepEqual(readdirSync(x.folder), []);
  fs.writeFileSync(x.opts.file, 'untouched', { mode: 0o600 });
  assert.throws(() => x.open(), /node:sqlite with defensive mode/);
  assert.equal(readFileSync(x.opts.file, 'utf8'), 'untouched');
});

test('fixed producer: complete binding, no mutable routes, no credentials or id on disk', async (t) => {
  const x = fixture(t),
    s = x.open(true);
  const input = structuredClone(work);
  const key = s.approve(input);
  assert(Object.isFrozen(key));
  input.volumes[0]!.bytes = 1;
  input.intentHash = hash('different');
  x.opts.policy.expectedOwner = 'override';
  x.opts.policy.destinations[0]!.mount = '/';
  const got = await s.journal.resolve(business);
  assert.deepEqual(got, { key, state: 'ready', volumes: work.volumes, scratchBytes: work.scratchBytes });
  got!.volumes[0]!.bytes = 2;
  assert.deepEqual((await s.journal.resolve(business))?.volumes, work.volumes);
  assert.throws(() => s.approve(input));
  assert.throws(() => x.open());
  s.close();
  for (const name of readdirSync(x.folder)) {
    const bytes = readFileSync(join(x.folder, name));
    for (const needle of [
      payload,
      business,
      owner,
      work.subjectHash,
      work.sourceHash,
      work.intentHash,
      work.cursorHash,
      policy.destinations[0]!.mount,
      Buffer.from(x.opts.integrityKey),
      Buffer.from(x.opts.integrityKey).toString('hex'),
    ])
      assert.equal(bytes.includes(needle), false);
  }
});

test('version changes with identity, authorization, input, cursor, policy, destination and peak', (t) => {
  let serial = 0;
  function version(change: Partial<StorageApproval>, p = policy) {
    const x = fixture(t),
      s = x.open(true, { policy: p });
    serial++;
    return s.approve({ ...work, ...change }).version;
  }
  const base = version({});
  assert.equal(version({}), base);
  const evidence = { proofSha256: hash('proof'), review: hash('review') };
  const alternatives = [
    version({ evidence }),
    version({ evidence: { ...evidence, proofSha256: hash('other') } }),
    version({ evidence: { ...evidence, review: hash('other') } }),
    version({ revision: 1 }),
    version({ id: business + 'x' }),
    version({ subjectHash: hash('a') }),
    version({ sourceHash: hash('b') }),
    version({ cursorHash: hash('c') }),
    version({ intentHash: hash('d') }),
    version({ scratchBytes: 99 }),
    version({ volumes: work.volumes.map((v) => ({ ...v, bytes: v.bytes + 1 })) }),
    version({}, { ...policy, expectedOwner: 'other' }),
    version({}, { ...policy, job: 'other' }),
    version({}, { ...policy, maxScratchBytes: 9999 }),
    version({}, { ...policy, destinations: policy.destinations.map((d) => ({ ...d, maxBytes: d.maxBytes + 1 })) }),
    version(
      { volumes: work.volumes.map((v) => ({ ...v, mount: '/new' + v.mount })) },
      { ...policy, destinations: policy.destinations.map((d) => ({ ...d, mount: '/new' + d.mount })) }
    ),
  ];
  assert.equal(new Set([base, ...alternatives]).size, serial - 1);
});

test('only complete digest pairs can be attached at approval, never added during recovery', (t) => {
  const x = fixture(t), s = x.open(true);
  const evidence = { proofSha256: hash('proof'), review: hash('review') };
  for (const invalid of [null, undefined, {}, { review: evidence.review }, { proofSha256: evidence.proofSha256 },
    { ...evidence, proofSha256: 'not a digest' }, { ...evidence, review: 'A'.repeat(64) }, { ...evidence, extra: 1 }]) {
    assert.throws(() => s.approve({ ...work, evidence: invalid } as StorageApproval));
  }
  const key = s.approve({ ...work, evidence });
  assert(s.matchesApproval({ ...work, evidence }, key));
  assert(!s.matchesApproval(work, key));
  assert(!s.matchesApproval({ ...work, evidence: { ...evidence, review: hash('other') } }, key));
  assert(!s.matchesApproval({ ...work, evidence: { ...evidence, proofSha256: hash('other') } }, key));
  assert.throws(() => x.open(false, { policy: { ...policy, destinations: policy.destinations.map(
    d => d.role === 'postgres-wal' ? { ...d, maxBytes: d.maxBytes + 1 } : d) } }));
});

test('a lost pre-approval decline response is read back without approving, dispatching or settling', async (t) => {
  const x = fixture(t), maxEntries = 1;
  const writer = x.open(true, { maxEntries });
  assert.equal(writer.readUnapprovedDecline(reviewedWork), undefined);
  assert.throws(() => writer.declineUnapproved(work));
  assert.throws(() => writer.unapprovedKey(work));
  const preview = writer.unapprovedKey(reviewedWork);
  assert(Object.isFrozen(preview));
  assert.notEqual(writer.unapprovedKey({ ...reviewedWork,
    evidence: { ...reviewedWork.evidence, review: hash('new review') } }).version, preview.version);
  assert.equal(writer.readUnapprovedDecline(reviewedWork), undefined);
  assert.equal(writer.capacity().used, 0);
  writer.declineUnapproved(reviewedWork); // Response lost after COMMIT.
  writer.close();
  const store = x.open(false, { maxEntries }), { journal } = store;
  const bytes = readFileSync(x.opts.file);
  const result: StorageUnapprovedDecline | undefined = store.readUnapprovedDecline(structuredClone(reviewedWork));
  assert(result && Object.isFrozen(result) && Object.isFrozen(result.key));
  const { key } = result;
  assert.deepEqual(preview, key);
  const approved = fixture(t).open(true).approve(reviewedWork);
  assert.notEqual(key.version, approved.version);
  assert.match(key.version, /^[0-9a-f]{64}$/);
  assert.deepEqual(result, { state: 'declined-unapproved', key: { ...approved, version: key.version }, ...reviewedWork.evidence });
  assert.deepEqual(store.readUnapprovedDecline(reviewedWork), result);
  for (const candidate of [key, approved]) {
    assert.equal(store.matchesApproval(reviewedWork, candidate), false);
    assert.equal(store.readClaim(candidate, reviewedWork), undefined);
    assert.equal(await journal.claim(candidate, expires()), false);
    await assert.rejects(journal.execute(candidate, expires()));
    assert.equal(await journal.receipt(candidate), undefined);
    assert.equal(await journal.claimSettlement({ ...candidate, outcome: 'rolled-back' }), false);
    assert.equal(await journal.confirmRollback(candidate), false);
  }
  assert.equal(await journal.resolve(business), undefined);
  assert.equal(await journal.rollbackConfirmation(business), undefined);
  const unexpected = async () => { throw Error('No authority calls for an unapproved intent'); };
  const authority = { observeStorage: unexpected, storageStatus: unexpected, settleStorage: unexpected };
  const options = { authority, key, approval: reviewedWork };
  assert.equal(await store.readObligation(business, authority), undefined);
  assert.equal(await store.declineReady(options), false);
  assert.equal(await store.recoverCommitted({ ...options, successor: 'other', readFence: unexpected }), false);
  assert.equal(store.declineUnapproved(reviewedWork), undefined);
  assert.throws(() => store.approve(reviewedWork), /already approved/);
  assert.throws(() => store.approve({ ...work, revision: 1 }), /already approved/);
  assert.equal(store.capacity().remaining, 0);
  assert.throws(() => store.declineUnapproved({ ...reviewedWork, id: 'other' }), full('limit'));
  assert.deepEqual(x.state, { executes: 0, reads: 0 });
  assert.deepEqual(readFileSync(x.opts.file), bytes);
});

test('only the original evidenced intent can read a terminal decline', (t) => {
  const x = fixture(t), s = x.open(true);
  const result = s.declineUnapproved(reviewedWork);
  assert(result);
  const other = hash('different');
  const bytes = readFileSync(x.opts.file);
  for (const patch of [{ id: 'other' }, { revision: 1 }, { subjectHash: other }, { sourceHash: other }, { cursorHash: other },
    { intentHash: other }, { scratchBytes: 101 }, { extra: true },
    { evidence: { ...reviewedWork.evidence, review: other } }, { evidence: { ...reviewedWork.evidence, proofSha256: other } },
    ...work.volumes.flatMap((_, i) => [{ bytes: 1 }, { containerId: other }, { mount: '/other' }].map(change =>
      ({ volumes: work.volumes.map((volume, j) => i === j ? { ...volume, ...change } : volume) })))])
    assert.equal(s.readUnapprovedDecline({ ...reviewedWork, ...patch }), undefined);
  assert.equal(s.readUnapprovedDecline(work), undefined);
  assert.equal(s.declineUnapproved({ ...reviewedWork, revision: 1 }), undefined);
  assert.throws(() => x.open(false, { policy: { ...policy, expectedOwner: 'another-owner' } }));
  assert.throws(() => x.open(false, { policy: { ...policy, maxScratchBytes: 5001 } }));
  assert.deepEqual(s.readUnapprovedDecline(reviewedWork), result);
  assert.deepEqual(readFileSync(x.opts.file), bytes);
  const db = new sqlite.DatabaseSync(x.opts.file);
  try { db.exec('DELETE FROM jobs'); } finally { db.close(); }
  assert.throws(() => s.readUnapprovedDecline(reviewedWork));
  assert.throws(() => s.approve(reviewedWork));
});

test('approve wins once and excludes the pre-approval decline, including after claim', async (t) => {
  const x = fixture(t), writer = x.open(true), reader = x.open();
  const key = writer.approve(reviewedWork);
  assert.equal(reader.declineUnapproved(reviewedWork), undefined);
  assert.equal(reader.readUnapprovedDecline(reviewedWork), undefined);
  assert(writer.matchesApproval(reviewedWork, key));
  assert(await writer.journal.claim(key, expires()));
  assert.equal(reader.declineUnapproved(reviewedWork), undefined);
  assert.equal(reader.readUnapprovedDecline(reviewedWork), undefined);
});

function openOwner(state: DaemonStateStore) {
  const rpc = new InfrastructureRpcService(() => null);
  rpc.setStorageAdmission(new StorageAdmission(state, async () => {
    const measuredAt = new Date().toISOString();
    const room = { totalBytes: 2 ** 40, availableBytes: 2 ** 38, observedAt: measuredAt };
    const uses = policy.destinations.map(pin => ({ ...scope, ...pin, ...room, container: pin.service }));
    return { id: randomUUID(), owner, measuredAt, expiresAt: expires(), gaps: [], writeVerified: false,
      host: [{ role: 'scratch', device: 'disk', ...room }], volumes: [{ engine: 'local', device: 'disk', filesystemId: 'data', ...room, uses }] };
  }, () => owner));
  return rpc;
}

test('a competing approval keeps its own key across guard release and lost replies', async (t) => {
  const x = fixture(t);
  const scheduler = x.open(true);
  const approve = await actor(t, x.opts, { phase: 'quota', approval: reviewedWork });
  vi.useFakeTimers({ toFake: ['Date'] });
  const state = new DaemonStateStore(createNullLogger(), join(x.folder, 'owner.db'));
  const local = new DaemonStateStore(createNullLogger(), join(x.folder, 'scheduler.db'));
  try {
    const authority = openOwner(state);
    const sample = await authority.observeStorage();
    const intent = local.kvInsertOnceSync('intent', { key: scheduler.unapprovedKey(reviewedWork), attemptId: randomUUID() });
    await authority.guardStorageDecline({ action: 'acquire', ...intent, snapshot: sample.id });
    assert.deepEqual(await approve(), ['approved', 0]);
    assert.equal(scheduler.declineUnapproved(reviewedWork), undefined);
    assert.equal(scheduler.readUnapprovedDecline(reviewedWork), undefined);
    const approved = await scheduler.journal.resolve(business);
    assert(approved?.state === 'ready' && scheduler.matchesApproval(reviewedWork, approved.key));
    assert.notEqual(approved.key.version, intent.key.version);
    const held = (await authority.storageStatus(scope)).declineGuard;
    assert(held);
    assert.deepEqual(held, { id: business, revision: 0, owner, guardId: held.guardId, attemptId: intent.attemptId,
      versionDigest: hash(intent.key.version), topology: storageTopology(sample) });
    const options = { authority, key: approved.key, approval: reviewedWork };
    const settle = vi.spyOn(authority, 'settleStorage');
    assert.equal(await scheduler.declineReady(options), false);
    assert.deepEqual(await scheduler.journal.resolve(business), approved);
    assert.equal(settle.mock.calls.length, 0);

    // Commit and independently read back the decision with both keys before release.
    const decision = { ...intent, held, approvedKey: approved.key, result: 'approval-won' as const, quotaHeld: true };
    local.kvInsertOnceSync('decision', decision);
    await local.dispose();
    const saved = local.kvGetSync<typeof decision>('decision', { strict: true });
    assert.deepEqual(saved, decision);
    vi.setSystemTime(Date.now() + 1);
    const finish = { action: 'release' as const, ...intent, guardId: held.guardId, result: decision.result,
      snapshot: (await authority.observeStorage()).id, receiptDigest: hash(JSON.stringify(saved)) };
    await assert.rejects(authority.guardStorageDecline({ ...finish, key: approved.key }));
    assert.deepEqual((await authority.storageStatus(scope)).declineGuard, held);
    await authority.guardStorageDecline(finish); // Lost response after commit.
    scheduler.close();
    await state.dispose();

    const recovered = x.open(), next = openOwner(state);
    const guard = vi.spyOn(next, 'guardStorageDecline');
    const status = await next.storageStatus(scope);
    assert.equal(status.declineGuard, undefined);
    assert.equal(status.declineAfterMs, Date.now());
    assert(status.lastDeclineGuard);
    assert.deepEqual(status.lastDeclineGuard, { ...held, result: decision.result, receiptDigest: finish.receiptDigest });
    const ack = { lastDeclineGuard: status.lastDeclineGuard, declineAfterMs: status.declineAfterMs };
    local.kvInsertOnceSync('release', ack);
    await local.dispose();
    const release = local.kvGetSync<StorageDeclineRelease>('release', { strict: true });
    assert(release);
    assert.deepEqual(release, ack);
    const ordinary = { ...options, authority: next };
    const withdraw = { ...ordinary, release };
    const settleOnce = vi.spyOn(next, 'settleStorage');
    assert.equal(await recovered.declineReady(withdraw), false); // Still the release millisecond.
    assert.deepEqual(await recovered.journal.resolve(business), approved);
    vi.setSystemTime(Date.now() + 1);
    assert.equal(await recovered.declineReady({ ...withdraw, key: intent.key }), false);
    assert.equal(await recovered.declineReady(ordinary), false); // Missing saved receipt.
    const checked = await next.storageStatus({ ...scope, declineId: approved.key.id });
    const { lastDeclineGuard: pin, declineAfterMs: after, ...missing } = checked;
    assert(pin && after && checked.declineCheck);
    assert.deepEqual(checked.declineCheck, { id: approved.key.id, released: true, sampledAfterMs: after });
    const changed = [
      missing,
      { ...checked, declineAfterMs: after - 1 },
      { ...checked, lastDeclineGuard: { ...pin, attemptId: randomUUID() } },
      { ...checked, lastDeclineGuard: { ...pin, receiptDigest: hash('other receipt') } },
      { ...checked, lastDeclineGuard: { ...pin, guardId: randomUUID() } },
      { ...checked, lastDeclineGuard: { ...pin, versionDigest: hash(approved.key.version) } },
      { ...checked, declineCheck: { ...checked.declineCheck, id: 'another-id' } },
      { ...checked, declineCheck: { ...checked.declineCheck, sampledAfterMs: after - 1 } },
      { ...checked, declineCheck: { ...checked.declineCheck, sampledAfterMs: Date.now() } },
    ];
    for (const altered of changed) {
      // A consistently wrong projection must not spend the withdrawal CAS.
      const read = vi.spyOn(next, 'storageStatus').mockResolvedValue(altered);
      assert.equal(await recovered.declineReady(withdraw), false);
      assert.equal(await recovered.declineReady(ordinary), false);
      read.mockRestore();
      assert.deepEqual(await recovered.journal.resolve(business), approved);
      assert.equal(settleOnce.mock.calls.length, 0);
    }
    const old = vi.spyOn(next, 'storageStatus').mockResolvedValue({ revision: 0, submitted: false });
    assert.equal(await recovered.declineReady(ordinary), false);
    old.mockRestore();
    const forged = { lastDeclineGuard: { ...pin, attemptId: randomUUID() }, declineAfterMs: after };
    assert.equal(await recovered.declineReady({ ...withdraw, release: forged }), false);
    const switched = vi.spyOn(next, 'storageStatus').mockResolvedValueOnce(checked).mockResolvedValueOnce(missing);
    assert.equal(await recovered.declineReady(withdraw), false);
    switched.mockRestore();
    assert.deepEqual(await recovered.journal.resolve(business), approved);
    assert.equal(settleOnce.mock.calls.length, 0);
    settleOnce.mockImplementationOnce(async request => {
      await InfrastructureRpcService.prototype.settleStorage.call(next, request);
      throw Error('Lost withdrawal reply');
    });
    await assert.rejects(recovered.declineReady(withdraw), /Lost withdrawal reply/);
    recovered.close();
    assert.equal(local.kvGetSync<typeof decision>('decision', { strict: true })?.quotaHeld, true);
    const reader = x.open();
    assert.equal(await reader.declineReady(ordinary), false);
    assert.equal(await reader.declineReady({ ...withdraw, release: forged }), false);
    const settled = await next.storageStatus({ ...scope, declineId: approved.key.id });
    assert.equal(settled.declineAfterMs, after);
    assert.equal(settled.declineCheck?.sampledAfterMs, Date.now());
    assert(settled.declineCheck);
    const regressed = vi.spyOn(next, 'storageStatus').mockResolvedValueOnce(settled)
      .mockResolvedValueOnce({ ...settled, declineCheck: { ...settled.declineCheck, sampledAfterMs: after } });
    assert.equal(await reader.declineReady(withdraw), false);
    regressed.mockRestore();
    const lost = vi.spyOn(next, 'storageStatus').mockResolvedValueOnce(settled)
      .mockResolvedValueOnce({ ...settled, ...forged });
    assert.equal(await reader.declineReady(withdraw), false);
    lost.mockRestore();
    assert.equal(await reader.declineReady(withdraw), true);
    assert.equal((await reader.journal.resolve(business))?.state, 'withdrawn');
    assert.equal(await reader.journal.claim(approved.key, expires()), false);
    assert.equal((await next.storageStatus(scope)).revision, 1);
    assert.equal(guard.mock.calls.length, 0);
    assert.equal(settleOnce.mock.calls.length, 1);
    assert.equal(reader.capacity().used, 1);
    assert.equal(x.state.executes, 0);
  } finally {
    await state.dispose();
    await local.dispose();
  }
});

for (const before of [true, false]) test(
  `a guard acquired ${before ? 'before' : 'after'} the withdrawal CAS cannot authorize settlement`,
  async t => {
    const x = fixture(t);
    const db = new DaemonStateStore(createNullLogger(), join(x.folder, 'owner.db'));
    try {
      const authority = openOwner(db);
      const writer = x.open(true);
      const key = writer.approve(reviewedWork);
      const intent = writer.unapprovedKey(reviewedWork);
      const acquire = async () => authority.guardStorageDecline({ action: 'acquire', attemptId: randomUUID(),
        key: intent, snapshot: (await authority.observeStorage()).id });
      let reads = 0;
      const reader = x.open(false, { async readReceipt() {
        if (before && ++reads === 2) await acquire();
        return undefined;
      } });
      const settle = vi.spyOn(authority, 'settleStorage');
      const options = { key, authority, approval: reviewedWork };
      if (before) {
        assert.equal(await reader.declineReady(options), false);
      } else {
        settle.mockImplementationOnce(async request => {
          await acquire();
          await InfrastructureRpcService.prototype.settleStorage.call(authority, request);
        });
        await assert.rejects(reader.declineReady(options), /withdrawal changed/);
      }
      assert.equal((await writer.journal.resolve(business))?.state, before ? 'ready' : 'withdrawn');
      assert.equal(await writer.declineReady(options), false);
      assert.equal(settle.mock.calls.length, before ? 0 : 1);
      const status = await authority.storageStatus(scope);
      assert(status.declineGuard && !status.declined);
      assert.equal(status.revision, 0);
      assert.equal(x.state.executes, 0);
    } finally {
      await db.dispose();
    }
  }
);

test('reads only the original evidenced claim across connections, dispatch, expiry and settlement', async (t) => {
  const x = fixture(t);
  const writer = x.open(true), reader = x.open();
  const key = writer.approve(reviewedWork), due = expires(), deadlineMs = Date.parse(due);
  assert.equal(reader.readClaim(key, reviewedWork), undefined);
  assert(await writer.journal.claim(key, due));
  const before = readFileSync(x.opts.file);
  const claimed = reader.readClaim(key, reviewedWork);
  assert.deepEqual(claimed, { deadlineMs, dispatched: false });
  assert(Object.isFrozen(claimed));
  assert.deepEqual(readFileSync(x.opts.file), before);
  await assert.rejects(reader.journal.execute(key, due));
  await writer.journal.execute(key, due);
  assert.deepEqual(claimed, { deadlineMs, dispatched: false });
  const sent = { deadlineMs, dispatched: true };
  assert.deepEqual(reader.readClaim(key, reviewedWork), sent);
  writer.close();
  reader.close();
  vi.spyOn(Date, 'now').mockReturnValue(deadlineMs + 1);
  const reopened = x.open();
  const bytes = readFileSync(x.opts.file);
  assert.deepEqual(reopened.readClaim(structuredClone(key), structuredClone(reviewedWork)), sent);
  assert.deepEqual(reopened.readClaim(key, reviewedWork), sent);
  assert.deepEqual(readFileSync(x.opts.file), bytes);
  assert.deepEqual(x.state, { executes: 1, reads: 0 });
  assert.equal(await reopened.journal.claim(key, expires()), false);
  x.state.proof = { ...key, outcome: 'committed' };
  assert(await reopened.journal.claimSettlement(x.state.proof));
  assert.deepEqual(reopened.readClaim(key, reviewedWork), sent);
});

test('a lost reply one millisecond before expiry and refusal at expiry leave distinct durable claims', async (t) => {
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  const x = fixture(t);
  const calls: string[] = [];
  const lost = new Error('synthetic acknowledgement lost');
  const writer = x.open(true, {
    async execute(key) {
      calls.push(key.id);
      throw lost;
    },
  });
  const reader = x.open();
  const deadlineMs = start + 1800;
  const due = new Date(deadlineMs).toISOString();
  const other = { ...reviewedWork, id: 'at-expiry', intentHash: hash('other-intent') };
  const active = writer.approve(reviewedWork);
  const expiring = writer.approve(other);
  assert(await writer.journal.claim(active, due));
  assert(await writer.journal.claim(expiring, due));

  clock.mockReturnValue(deadlineMs - 1);
  await assert.rejects(reader.journal.execute(active, due));
  assert.equal(x.state.executes, 0);
  await assert.rejects(writer.journal.execute(active, due), (error) => error === lost);
  assert.deepEqual(calls, [active.id]);
  assert.deepEqual(reader.readClaim(active, reviewedWork), { deadlineMs, dispatched: true });

  clock.mockReturnValue(deadlineMs);
  const bytes = readFileSync(x.opts.file);
  await assert.rejects(writer.journal.execute(expiring, due));
  assert.deepEqual(calls, [active.id]);
  assert.deepEqual(reader.readClaim(expiring, other), { deadlineMs, dispatched: false });
  assert.deepEqual(readFileSync(x.opts.file), bytes);
  writer.close();
  reader.close();

  clock.mockReturnValue(deadlineMs + 1);
  const reopened = x.open();
  assert.deepEqual(reopened.readClaim(active, reviewedWork), { deadlineMs, dispatched: true });
  assert.deepEqual(reopened.readClaim(expiring, other), { deadlineMs, dispatched: false });
  assert.deepEqual(x.state, { executes: 0, reads: 0 });
  assert.deepEqual(calls, [active.id]);
});

test('claim history requires the exact key, approval and both original evidence digests', async (t) => {
  const x = fixture(t), store = x.open(true);
  const key = store.approve(reviewedWork);
  assert(await store.journal.claim(key, expires()));
  assert.equal(fixture(t).open(true).readClaim(key, reviewedWork), undefined);
  const bytes = readFileSync(x.opts.file);
  for (const patch of [{ owner: 'other' }, { version: hash('other') }, { id: 'other' }, { revision: 1 },
    { project: 'other' }, { job: 'other' }, { stack: 'other' }, { extra: true }])
    assert.equal(store.readClaim({ ...key, ...patch }, reviewedWork), undefined);
  for (const patch of [{ subjectHash: hash('other') }, { cursorHash: hash('other') }, { sourceHash: hash('other') },
    { intentHash: hash('other') }, { scratchBytes: 50 }, { revision: 1 }, { extra: true },
    { volumes: work.volumes.map(d => ({ ...d, bytes: 1 })) },
    { evidence: { ...reviewedWork.evidence, proofSha256: hash('other') } },
    { evidence: { ...reviewedWork.evidence, review: hash('other') } }])
    assert.equal(store.readClaim(key, { ...reviewedWork, ...patch }), undefined);
  assert.equal(store.readClaim(key, work), undefined);
  assert.deepEqual(readFileSync(x.opts.file), bytes);
  const legacy = fixture(t).open(true), old = legacy.approve(work);
  assert(await legacy.journal.claim(old, expires()));
  assert.equal(legacy.readClaim(old, work), undefined);
  assert.equal(legacy.readClaim(old, reviewedWork), undefined);
});

test('strict input, exact pins, no untrusted extras or zero/oversized estimates', (t) => {
  const x = fixture(t),
    s = x.open(true);
  for (const invalid of [
    { id: 'foo/bar' },
    { revision: -1 },
    { revision: Number.MAX_SAFE_INTEGER },
    { sourceHash: 'payload' },
    { subjectHash: 'tim' },
    { intentHash: '' },
    { cursorHash: null },
    { scratchBytes: 0 },
    { scratchBytes: 5001 },
    { payload },
    { volumes: work.volumes.slice(0, 2) },
    ...[
      { bytes: 0 },
      { bytes: 1025 },
      { bytes: 0.5 },
      { service: 'another' },
      { role: 'minio-data' },
      { mount: '/' },
      { containerId: hash('z') },
      { startedAt: expires() },
      { url: 'https://example.invalid' },
    ].map((bad) => ({ volumes: [{ ...work.volumes[0], ...bad }, ...work.volumes.slice(1)] })),
  ])
    assert.throws(() => s.approve({ ...work, ...invalid } as StorageApproval));
  s.approve(work);
  assert.throws(() => x.open(false, { integrityKey: randomBytes(32) }));
  assert.throws(() => x.open(false, { policy: { ...policy, expectedOwner: 'alternate' } }));
  assert.throws(() => x.open(false, { policy: { ...policy, destinations: policy.destinations.slice(0, 1) } }));
});

test('forged keys, mismatched deadlines, closed execution and expired claims are refused', async (t) => {
  const x = fixture(t),
    s = x.open(true),
    k = s.approve(work),
    j = s.journal,
    due = expires();
  const changed = [
    { id: 'other' },
    { revision: 1 },
    { version: hash('x') },
    { job: 'irrelevant' },
    { owner: 'wrong' },
    { stack: 'other' },
    { project: 'stray' },
    { metadata: true },
  ].map((v) => ({ ...k, ...v }));
  for (const key of changed) assert.equal(await j.claim(key, due), false);
  for (const when of [expires(-100), 'later', '2029']) assert.equal(await j.claim(k, when), false);
  assert.equal(await j.claim(k, due), true);
  assert.equal(await j.claim(k, due), false);
  for (const key of changed) {
    await assert.rejects(j.execute(key, due));
    assert.equal(await j.receipt(key), undefined);
    assert.equal(await j.confirmRollback(key), false);
  }
  await assert.rejects(j.execute(k, expires(120000)));
  await assert.rejects(x.open().journal.execute(k, due));
  await j.execute(k, due);
  await assert.rejects(j.execute(k, due));
  assert.equal(x.state.executes, 1);
  assert.equal(await j.receipt(k), undefined);
  assert.equal(await j.claimSettlement({ ...k, outcome: 'committed' }), false);
  assert.equal(await j.confirmRollback(k), false);
  const k2 = s.approve({ ...work, id: 'expiring' });
  assert(await j.claim(k2, due));
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(due) });
  await assert.rejects(j.execute(k2, due));
  assert.equal(x.state.executes, 1);
});

test('crash between claim and dispatch blocks writes, a terminal application rollback fences it', async (t) => {
  const x = fixture(t),
    first = x.open(true),
    k = first.approve(work),
    due = expires();
  assert(await first.journal.claim(k, due));
  first.close();
  const second = x.open(),
    j = second.journal;
  await assert.rejects(j.execute(k, due));
  assert.equal(await j.claim(k, due), false);
  x.state.proof = { ...k, outcome: 'committed' };
  assert.equal(await j.receipt(k), undefined);
  x.state.proof = { ...k, outcome: 'rolled-back' };
  assert.deepEqual(await j.receipt(k), x.state.proof);
  assert.equal(await j.confirmRollback(k), false);
  assert(await j.claimSettlement(x.state.proof));
  assert.equal(await j.rollbackConfirmation(business), undefined);
  assert(await j.confirmRollback(k));
  second.close();
  const third = x.open().journal;
  assert.deepEqual(await third.rollbackConfirmation(business), k);
  assert.equal(await third.confirmRollback(k), false);
  assert.equal(await third.claimSettlement(x.state.proof), false);
  assert.equal(x.state.executes, 0);
});

test('authenticated application evidence only, no forged or contradictory settlement', async (t) => {
  const x = fixture(t),
    s = x.open(true),
    k = s.approve(work),
    j = s.journal,
    deadline = expires();
  assert(await j.claim(k, deadline));
  await j.execute(k, deadline);
  const valid = { ...k, outcome: 'committed' } as const;
  for (const bad of [
    { revision: 1 },
    { version: hash('another') },
    { job: 'otro' },
    { id: 'other' },
    { owner: 'other' },
    { outcome: 'failed' },
    { url: 'untrusted' },
  ]) {
    x.state.proof = { ...valid, ...bad } as StorageJobReceipt;
    assert.equal(await j.receipt(k), undefined);
    assert.equal(await j.claimSettlement(valid), false);
  }
  x.state.proof = valid;
  assert.deepEqual(await j.receipt(k), valid);
  x.state.proof = { ...k, outcome: 'rolled-back' };
  assert.equal(await j.claimSettlement(x.state.proof), false);
  assert.equal(await j.receipt(k), undefined);
  delete x.state.proof;
  assert.equal(await j.receipt(k), undefined);
  x.state.proof = valid;
  const won = await Promise.all([j.claimSettlement(valid), x.open().journal.claimSettlement(valid)]);
  assert.deepEqual(won.sort(), [false, true]);
  assert.equal(await j.confirmRollback(k), false);
  assert.equal(await j.rollbackConfirmation(k.id), undefined);
});

test('two live Node processes race for each CAS, winners die before replies', { timeout: 15000 }, async (t) => {
  const x = fixture(t),
    s = x.open(true),
    key = s.approve(work);
  const deadline = expires();
  const player = (phase: string) => actor(t, x.opts, { phase, deadline, id: key.id });
  async function race(phase: string) {
    const players = await Promise.all([player(phase), player(phase)]);
    return (await Promise.all(players.map((go) => go()))).sort();
  }
  assert.deepEqual(await race('dispatch'), [
    ['issued', 81],
    ['lost', 0],
  ]);
  assert.equal((await s.journal.resolve(key.id))?.state, 'started');
  assert.equal(await s.journal.claim(key, deadline), false);
  await assert.rejects(s.journal.execute(key, deadline));
  assert.equal(await s.journal.receipt(key), undefined);
  assert.deepEqual(await race('settlement'), [
    ['lost', 0],
    ['settled', 82],
  ]);
  x.state.proof = { ...key, outcome: 'committed' };
  assert.equal(await x.open().journal.claimSettlement(x.state.proof), false);
});

test('physical identity and private file access survive close, reuse and replacement attempts', async (t) => {
  const x = fixture(t);
  assert.throws(() => x.open());
  const s = x.open(true);
  const key = s.approve(work);
  assert.throws(() => x.open(true));
  const other = join(x.folder, 'alias');
  linkSync(x.opts.file, other);
  await assert.rejects(s.journal.resolve(key.id));
  assert.throws(() => x.open());
  unlinkSync(other);
  symlinkSync(x.opts.file, other);
  assert.throws(() => x.open(false, { file: other }));
  unlinkSync(other);
  chmodSync(x.opts.file, 0o644);
  assert.throws(() => x.open());
  chmodSync(x.opts.file, 0o600);
  chmodSync(x.folder, 0o750);
  assert.throws(() => x.open());
  chmodSync(x.folder, 0o700);
  s.close();
  unlinkSync(x.opts.file);
  assert.throws(() => x.open());
});

for (const attack of ['replace', 'delete', 'stale'])
  test('refuses ' + attack + ' of a journal record', async (t) => {
    const x = fixture(t),
      s = x.open(true),
      k = s.approve(reviewedWork);
    const db = new sqlite.DatabaseSync(x.opts.file);
    const prior = db.prepare('SELECT record,tag FROM jobs').get()!;
    assert(await s.journal.claim(k, expires()));
    if (attack === 'replace') db.prepare("UPDATE jobs SET record='{}'").run();
    if (attack === 'delete') db.prepare('DELETE FROM jobs').run();
    if (attack === 'stale')
      db.prepare('UPDATE jobs SET record=?,tag=?').run(String(prior['record']), String(prior['tag']));
    db.close();
    assert.throws(() => s.readClaim(k, reviewedWork), /Unverified storage journal/);
    await assert.rejects(s.journal.resolve(k.id));
    assert.throws(() => x.open().approve(work));
  });

const full = (reason: 'limit' | 'storage') => (err: unknown) =>
  err instanceof StorageJournalFullError && err.code === 'STORAGE_JOURNAL_FULL' && err.reason === reason;

test('restore validates every field against the stored key and never re-enrolls', async (t) => {
  const x = fixture(t);
  const p = x.open(true),
    k = p.approve(work);
  assert.equal(p.matchesApproval(work, k), true);
  const deadline = expires();
  assert(await p.journal.claim(k, deadline));
  await p.journal.execute(k, deadline);
  p.close();
  const second = x.open(),
    before = readFileSync(x.opts.file);
  assert(second.matchesApproval(structuredClone(work), structuredClone(k)));
  for (const change of [
    { sourceHash: hash('new') },
    { subjectHash: hash('new') },
    { intentHash: hash('new') },
    { cursorHash: hash('new') },
    { revision: 1 },
    { scratchBytes: 87 },
    { id: 'another' },
    { user: true },
    ...['bytes', 'containerId', 'role', 'mount', 'service', 'startedAt'].map((field) => ({
      volumes: work.volumes.map((d, i) => (i !== 2 ? d : { ...d, [field]: field === 'bytes' ? 1 : 'different' })),
    })),
  ])
    assert.equal(second.matchesApproval({ ...work, ...change } as StorageApproval, k), false);
  for (const patch of [
    { owner: 'different' },
    { revision: 1 },
    { id: 'other' },
    { version: hash('x') },
    { other: true },
  ])
    assert.equal(second.matchesApproval(work, { ...k, ...patch }), false);
  const other = fixture(t).open(true);
  assert.equal(other.matchesApproval(work, k), false);
  assert.deepEqual(readFileSync(x.opts.file), before);
  assert.equal(second.capacity().used, 1);
  assert.equal((await second.journal.resolve(k.id))?.state, 'started');
  assert.equal(await second.journal.claim(k, expires()), false);
});

test('signed lifetime limit survives reopening and still permits settlement', async (t) => {
  const x = fixture(t),
    opts = { maxEntries: 1 };
  const a = x.open(true, opts),
    b = x.open(false, opts);
  const k = a.approve(work),
    due = expires();
  assert(await b.journal.claim(k, due));
  await b.journal.execute(k, due);
  const before = a.capacity();
  assert.equal(before.used, before.limit);
  assert.equal(before.remaining, 0);
  assert.equal(before.maxDatabaseBytes + before.settlementReserveBytes, before.quotaBytes);
  assert.throws(() => b.approve({ ...work, id: 'new' }), full('limit'));
  a.close();
  b.close();
  const bytes = readFileSync(x.opts.file);
  for (const change of [
    { maxEntries: 2 },
    { policy: { ...policy, expectedOwner: 'changed' } },
    { integrityKey: randomBytes(32) },
  ])
    assert.throws(() => x.open(false, { ...opts, ...change }));
  assert.deepEqual(readFileSync(x.opts.file), bytes);
  const reopened = x.open(false, opts);
  assert(reopened.matchesApproval(work, k));
  assert.deepEqual(reopened.capacity(), before);
  assert.throws(() => reopened.approve(work), /already approved/);
  x.state.proof = { ...k, outcome: 'committed' };
  assert(await reopened.journal.claimSettlement(x.state.proof));
  assert.equal(await reopened.journal.claimSettlement(x.state.proof), false);
  assert.equal(statSync(x.opts.file).size, bytes.length);
});

test('competing process approvals for the last slot make one admission in total', { timeout: 15000 }, async (t) => {
  const x = fixture(t),
    maxEntries = 1;
  const store = x.open(true, { maxEntries });
  const ids = ['alpha', 'omega'];
  const race = await Promise.all(
    ids.map((id) => actor(t, x.opts, { maxEntries, phase: 'quota', approval: { ...work, id } }))
  );
  const results = await Promise.all(race.map((go) => go()));
  assert.deepEqual([...results].sort(), [
    ['approved', 0],
    ['full', 0],
  ]);
  const after = x.open(false, { maxEntries });
  for (const [i, id] of ids.entries())
    assert.equal(!!(await after.journal.resolve(id)), results[i]?.[0] === 'approved');
  assert.equal(store.capacity().remaining, 0);
  assert.deepEqual(store.capacity(), after.capacity());
});

for (const lowAt of [1, 2])
  test('low free space at approval check ' + lowAt + ' refuses new ID and preserves rollback', async (t) => {
    const x = fixture(t),
      s = x.open(true),
      k = s.approve(work);
    const deadline = expires();
    assert(await s.journal.claim(k, deadline));
    await s.journal.execute(k, deadline);
    const before = s.capacity();
    let calls = 0;
    vi.spyOn(fs, 'statfsSync').mockImplementation(
      () => ({ bavail: ++calls < lowAt ? 1_000_000n : 0n, bsize: 4096n }) as fs.BigIntStatsFs
    );
    assert.throws(() => s.approve({ ...work, id: 'blocked' }), full('storage'));
    assert.equal(calls, lowAt);
    calls = 0;
    const refused = { ...reviewedWork, id: 'blocked' };
    assert.throws(() => s.declineUnapproved(refused), full('storage'));
    assert.equal(s.readUnapprovedDecline(refused), undefined);
    assert.equal(calls, lowAt);
    assert.equal(await s.journal.resolve('blocked'), undefined);
    assert.deepEqual(s.capacity(), before);
    x.state.proof = { ...k, outcome: 'rolled-back' };
    assert(await s.journal.claimSettlement(x.state.proof));
    assert(await s.journal.confirmRollback(k));
    assert.deepEqual(await s.journal.rollbackConfirmation(k.id), k);
    assert.equal(calls, lowAt);
    assert.equal(x.state.executes, 1);
  });

test('insufficient space before creation leaves no SQLite file', (t) => {
  const x = fixture(t);
  vi.spyOn(fs, 'statfsSync').mockImplementation(() => ({ bavail: 0n, bsize: 4096n }) as fs.BigIntStatsFs);
  assert.throws(() => x.open(true), full('storage'));
  assert.deepEqual(readdirSync(x.folder), []);
});

test('reopening ready work checks current space before reservation and again at claim', async (t) => {
  const x = fixture(t),
    s = x.open(true),
    key = s.approve(work);
  s.close();
  let available = 0n;
  vi.spyOn(fs, 'statfsSync').mockImplementation(() => ({ bavail: available, bsize: 4096n }) as fs.BigIntStatsFs);
  const reopened = x.open();
  await assert.rejects(reopened.journal.resolve(key.id), full('storage'));
  available = 1_000_000n;
  assert.equal((await reopened.journal.resolve(key.id))?.state, 'ready');
  available = 0n;
  await assert.rejects(reopened.journal.claim(key, expires()), full('storage'));
  available = 1_000_000n;
  assert.equal((await reopened.journal.resolve(key.id))?.state, 'ready');
  assert.equal(reopened.capacity().used, 1);
  assert.equal(x.state.executes, 0);
});

test('journal credits only allocated 512-byte blocks up to EOF', async (t) => {
  const x = fixture(t),
    s = x.open(true),
    key = s.approve(work);
  const required = BigInt(s.capacity().quotaBytes);
  let blocks: bigint | undefined = 1n,
    credit = 513n;
  const st = statSync(x.opts.file, { bigint: true });
  vi.spyOn(fs, 'lstatSync').mockImplementation(() => ({ ...st, blocks, size: 8192n }) as fs.BigIntStats);
  vi.spyOn(fs, 'statfsSync').mockImplementation(() => ({ bavail: required - credit, bsize: 1n }) as fs.BigIntStatsFs);
  const read = () => s.journal.resolve(key.id);
  await assert.rejects(read(), full('storage'));
  credit = 512n;
  assert.equal((await read())?.state, 'ready');
  blocks = 32n;
  credit = 8193n;
  await assert.rejects(read(), full('storage'));
  credit = 8192n;
  assert.equal((await read())?.state, 'ready');
  credit = 1n;
  for (const uncertain of [undefined, -1n, 0n]) {
    blocks = uncertain;
    await assert.rejects(read(), full('storage'));
  }
});

for (const lowAt of [1, 2])
  test('shortage at dispatch check ' + lowAt + ' allows only reconciliation', async (t) => {
    const x = fixture(t),
      s = x.open(true),
      key = s.approve(work),
      due = expires();
    assert(await s.journal.claim(key, due));
    let calls = 0;
    vi.spyOn(fs, 'statfsSync').mockImplementation(
      () => ({ bavail: ++calls < lowAt ? 1_000_000n : 0n, bsize: 4096n }) as fs.BigIntStatsFs
    );
    await assert.rejects(s.journal.execute(key, due), full('storage'));
    await assert.rejects(s.journal.execute(key, due));
    s.close();
    const j = x.open().journal;
    assert.equal((await j.resolve(key.id))?.state, 'started');
    assert.equal(await j.claim(key, due), false);
    await assert.rejects(j.execute(key, due));
    x.state.proof = { ...key, outcome: 'rolled-back' };
    assert(await j.claimSettlement(x.state.proof));
    assert(await j.confirmRollback(key));
    assert.deepEqual(await j.rollbackConfirmation(key.id), key);
    assert.equal(calls, lowAt);
    assert.equal(x.state.executes, 0);
  });

for (const reviewed of [true, false]) test(`widest job fits its fixed row at capacity, reviewed=${reviewed}`, async (t) => {
  const x = fixture(t);
  const max = Number.MAX_SAFE_INTEGER;
  const many = Array.from({ length: 32 }, (_, i) => ({
    ...policy.destinations[2]!,
    service: 'disk' + i,
    maxBytes: max,
  }));
  const s = x.open(true, { maxEntries: 1, policy: { ...policy, destinations: many, maxScratchBytes: max } });
  const input = {
    ...work,
    ...(reviewed && { evidence: { proofSha256: hash('proof'), review: hash('review') } }),
    volumes: many.map(({ maxBytes, ...v }) => ({ ...v, bytes: maxBytes })),
    scratchBytes: max,
    revision: max - 1,
  };
  if (reviewed) {
    const other = fixture(t).open(true, { maxEntries: 1, policy: { ...policy, destinations: many, maxScratchBytes: max } });
    const declined = other.declineUnapproved(input);
    assert(declined);
    assert.deepEqual(other.readUnapprovedDecline(input), declined);
    assert.equal(other.capacity().remaining, 0);
  }
  const k = s.approve(input);
  const before = statSync(x.opts.file).size;
  const expiry = new Date(8640000000000000).toISOString();
  assert(await s.journal.claim(k, expiry));
  await s.journal.execute(k, expiry);
  x.state.proof = { ...k, outcome: 'rolled-back' };
  assert(await s.journal.claimSettlement(x.state.proof));
  assert(await s.journal.confirmRollback(k));
  assert.equal(statSync(x.opts.file).size, before);
  assert.equal(s.capacity().remaining, 0);
});
