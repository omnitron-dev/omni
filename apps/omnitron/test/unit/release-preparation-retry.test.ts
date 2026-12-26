import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DaemonStateStore } from '../../src/daemon/daemon-state-store.service.js';
import { beginPreparation, installationRefusal, listPreparations, type InstallationRetry } from '../../src/project/release-preparation.js';
import { loadRelease } from '../../src/release/load.js';
import type { RemoteReleasePreparationAttempt } from '../../src/shared/dto/project.js';

const registration = 'a'.repeat(64), recipient = 'b'.repeat(64), commit = 'c'.repeat(40);
const scope = { project: 'sample', stack: 'test' }, nodeId = 'edge', release = 'sample-1';
const prefix = 'release:prepare-attempt:sample/test:', claims = 'release:installation-successor:';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const closureSha256 = hash('payload');
const files = { nodeId, rootId: 'bundles', path: 'installed/' + release };
const manifest = JSON.stringify({
  id: release, project: { repo: 'sample', commit }, omni: { repo: 'sdk', commit: 'd'.repeat(40) },
  builtWith: { omnitron: '1', packages: [] }, builtAt: '2026-01-01T00:00:00.000Z',
  gates: [{ name: 'build', status: 'passed', durationMs: 3, output: 'not in the receipt' }, { name: 'lint', status: 'passed' }],
  artifacts: [{ app: 'api', version: '1', bytes: 7, sha256: hash('payload'),
    launch: { mode: 'bootstrap', file: 'dist/main.js', closureSha256 },
    requestOnlyLaunch: { mode: 'bootstrap', file: 'dist/requests.js', closureSha256 } }],
});
const identity = { ...scope, release, nodeId, manifestSha256: hash(manifest) };
const current = () => (reg: string, node: string, pin: string) => reg === registration && node === nodeId && pin === recipient;
const open = (root: string) => new DaemonStateStore(createNullLogger(), path.join(root, 'state.sqlite'));
type RecordFixture = {
  protocol?: 1; registration: string; recipient: string; controller: string;
  files: typeof files; source: { storeRoot: string; directory: string }; view: RemoteReleasePreparationAttempt;
};

async function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'prepare-retry-')));
  const store = open(root), storeRoot = path.join(root, 'store'), directory = path.join(storeRoot, release);
  fs.mkdirSync(path.join(directory, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'manifest.json'), manifest);
  fs.writeFileSync(path.join(directory, 'artifacts/api-1.tar.gz'), 'payload');
  const loaded = await loadRelease(release, storeRoot);
  const prior = beginPreparation(store, identity, registration, recipient);
  const retry: InstallationRetry = { predecessorAttemptId: prior.attemptId, fileTransferId: randomUUID(),
    files, storeRoot, commit, review: hash('review') };
  prior.producer(loaded, storeRoot);
  prior.publication(retry.fileTransferId, files);
  prior.refused(installationRefusal);
  const key = prefix + prior.attemptId;
  const original = store.kvGetSync<RecordFixture>(key)!;
  expect(original.protocol).toBe(1);
  const legacy = { ...original, controller: randomUUID() };
  delete legacy.protocol;
  store.kvSetSync(key, legacy);
  return { root, directory, store, loaded, key, legacy, original, retry,
    start: (changes?: Partial<InstallationRetry>) => beginPreparation(store, identity, registration, recipient, { ...retry, ...changes }),
    list: () => listPreparations(store, scope, current),
  };
}

describe('one successor for a legacy refused installation', () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  beforeEach(async () => { f = await fixture(); });
  afterEach(async () => {
    await f.store.dispose();
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  it('cannot add Lua staging to a legacy refusal or consume its retry claim on mismatch', async () => {
    const { store, retry } = f;
    const staged = { ...identity, stageGatewayLua: true as const };
    expect(() => beginPreparation(store, staged, registration, recipient, retry)).toThrow(/matching legacy/);
    expect(await store.kvKeys(claims)).toEqual([]);
    const ordinary = f.start();
    expect((await f.list()).find(a => a.attemptId === ordinary.attemptId)).not.toHaveProperty('stageGatewayLua');
  });

  it('records explicit Lua staging in both the pending and confirmed preparation', async () => {
    const { store, retry, loaded } = f;
    const transfer = randomUUID();
    const staged = beginPreparation(store, { ...identity, stageGatewayLua: true }, registration, recipient, undefined, transfer);
    const observed = async () => (await f.list()).find(a => a.attemptId === staged.attemptId);
    expect(await observed()).toMatchObject({ state: 'checking', stageGatewayLua: true });
    staged.producer(loaded, retry.storeRoot);
    staged.publication(transfer, files);
    const digest = hash('staged');
    store.kvUpdateSync('staged-grant', () => { staged.preparedInTransaction(digest); return digest; });
    expect(await observed()).toMatchObject({ state: 'prepared', stageGatewayLua: true, fileTransferId: transfer, preparedDigest: digest });
  });

  it('binds the review and Files before work starts and commits the grant without changing the refusal', async () => {
    const { store, retry, legacy, key, loaded } = f;
    expect(await f.list()).toEqual([{ ...legacy.view, retryableInstallation: true }]);
    const next = f.start();
    const row = (await f.list()).find(attempt => attempt.attemptId === next.attemptId);
    expect(row).toMatchObject({ ...identity, state: 'checking', fileTransferId: retry.fileTransferId,
      installationReview: retry.review, predecessorAttemptId: retry.predecessorAttemptId });
    expect(await f.list()).not.toContainEqual(expect.objectContaining({ retryableInstallation: true }));
    expect(next.attemptId).not.toBe(retry.predecessorAttemptId);
    next.producer(loaded, retry.storeRoot);
    next.publication(retry.fileTransferId, files);
    const preparedDigest = hash('grant');
    store.kvUpdateSync('test-grant', () => { next.preparedInTransaction(preparedDigest); return preparedDigest; });
    expect(await f.list()).toContainEqual(expect.objectContaining({ ...row, state: 'prepared', preparedDigest }));
    expect(store.kvGetSync(key)).toEqual(legacy);
    expect(() => next.refused('too late')).toThrow(/pending/);
    expect(() => f.start()).toThrow(/successor/);
  });

  it('retains one claim across connections, refusal and loss of a successor row, while a new transfer is independent', async () => {
    const { retry, store } = f, other = open(f.root);
    try {
      expect(await listPreparations(other, scope, current)).toContainEqual(expect.objectContaining({ retryableInstallation: true }));
      const next = f.start();
      const race = () => beginPreparation(other, identity, registration, recipient, retry);
      expect(race).toThrow(/successor/);
      next.refused(installationRefusal);
      expect(race).toThrow(/successor/);
      expect(await f.list()).not.toContainEqual(expect.objectContaining({ retryableInstallation: true }));
      expect(() => beginPreparation(other, identity, registration, recipient, undefined, retry.fileTransferId)).toThrow(/successor/);
      expect(await store.kvKeys(prefix)).toHaveLength(2);
      store.kvDeleteSync(prefix + next.attemptId);
      expect(race).toThrow(/successor/);
      expect(await f.list()).toEqual([f.legacy.view]);
      const fresh = randomUUID();
      const independent = beginPreparation(other, identity, registration, recipient, undefined, fresh);
      expect(() => independent.publication(retry.fileTransferId, files)).toThrow(/successor/);
      independent.publication(fresh, files);
      expect(await store.kvKeys(claims)).toHaveLength(1);
    } finally { await other.dispose(); }
  });

  it.each([prefix, claims])('rolls the claim and attempt back together on SQLite failure at %s', async failingKey => {
    const db = f.store.initSync();
    db.exec(`CREATE TRIGGER reject_attempt BEFORE INSERT ON state_kv WHEN NEW.key GLOB '${failingKey}*'
      BEGIN SELECT RAISE(ABORT, 'commit refused'); END;`);
    expect(() => f.start()).toThrow(/commit refused/);
    expect(await f.store.kvKeys(claims)).toEqual([]);
    expect(await f.store.kvKeys(prefix)).toEqual([f.key]);
    db.exec('DROP TRIGGER reject_attempt');
    f.start();
    expect(await f.store.kvKeys(claims)).toHaveLength(1);
  });

  it('refuses a changed Files binding or producer after admission', () => {
    const next = f.start();
    expect(() => next.publication(randomUUID(), files)).toThrow(/publication/);
    expect(() => next.publication(f.retry.fileTransferId, { ...files, rootId: 'other' })).toThrow(/publication/);
    expect(() => next.producer({ ...f.loaded, manifestSha256: hash('other') }, f.retry.storeRoot)).toThrow(/source/);
    fs.renameSync(f.directory, f.directory + '-old');
    fs.cpSync(f.directory + '-old', f.directory, { recursive: true });
    expect(() => next.producer(f.loaded, f.retry.storeRoot)).toThrow(/source/);
  });

  it('refuses any other attempt for the same publication even when its registration is stale', async () => {
    const attemptId = randomUUID();
    f.store.kvSetSync(prefix + attemptId, { ...f.legacy, recipient: hash('stale'), view: { ...f.legacy.view, attemptId } });
    expect(await f.list()).toEqual([f.legacy.view]);
    expect(() => f.start()).toThrow();
    expect(await f.store.kvKeys(claims)).toEqual([]);
  });

  it('rechecks competing preparations after the preview, including one that has not yet reached Files', async () => {
    expect(await f.list()).toEqual([{ ...f.legacy.view, retryableInstallation: true }]);
    const other = beginPreparation(f.store, identity, registration, recipient);
    expect(() => f.start()).toThrow();
    f.store.kvUpdateSync('test-grant', () => { other.preparedInTransaction(hash('prepared')); return true; });
    expect(() => f.start()).toThrow();
    expect(await f.list()).not.toContainEqual(expect.objectContaining({ retryableInstallation: true }));
    expect(await f.store.kvKeys(claims)).toEqual([]);
  });

  it('refuses a newly named application even when the release name is unchanged', async () => {
    const file = path.join(f.directory, 'manifest.json');
    fs.writeFileSync(file, manifest.replace('"app":"api"', '"app":"worker"'));
    expect(await f.list()).toEqual([f.legacy.view]);
    expect(() => f.start()).toThrow();
    expect(await f.store.kvKeys(claims)).toEqual([]);
  });

  it('checks the retained key, registration, recipient and all release identity fields', async () => {
    const { retry, store } = f;
    expect(await listPreparations(store, scope, () => () => false)).toEqual([]);
    for (const change of [{ stack: 'prod' }, { project: 'other' }, { release: 'other' }, { nodeId: 'other' }, { manifestSha256: hash('other') }])
      expect(() => beginPreparation(store, { ...identity, ...change }, registration, recipient, retry)).toThrow();
    expect(() => beginPreparation(store, identity, hash('other'), recipient, retry)).toThrow();
    expect(() => beginPreparation(store, identity, registration, hash('other'), retry)).toThrow();
    expect(() => beginPreparation(store, identity, registration, recipient, retry, randomUUID())).toThrow();
    for (const change of [{ predecessorAttemptId: randomUUID() }, { fileTransferId: randomUUID() }, { commit: 'd'.repeat(40) },
      { review: 'bad' }, { storeRoot: f.root }, { files: { ...files, nodeId: 'other' } },
      { files: { ...files, rootId: 'other' } }, { files: { ...files, path: release } }])
      expect(() => f.start(change)).toThrow();
    store.kvSetSync(f.key, { ...f.legacy, view: { ...f.legacy.view, attemptId: randomUUID() } });
    expect(await f.list()).toEqual([]);
    expect(() => f.start()).toThrow();
    expect(await store.kvKeys(prefix)).toEqual([f.key]);
    expect(await store.kvKeys(claims)).toEqual([]);
  });

  it('requires a different controller and rejects even a later controller using the new protocol', async () => {
    for (const change of [{ controller: f.original.controller }, { controller: '' }, { protocol: 1 }, { protocol: null }]) {
      f.store.kvSetSync(f.key, { ...f.legacy, ...change });
      expect(await f.list()).toEqual([f.legacy.view]);
      expect(() => f.start()).toThrow();
    }
  });

  it.each([
    { state: 'checking' }, { state: 'prepared' }, { state: 'interrupted' }, { reason: installationRefusal + '.' },
    { preparedDigest: hash('receipt') }, { preparedDigest: null }, { startedAt: 'bad' }, { finishedAt: undefined },
    { finishedAt: '2000-01-01T00:00:00.000Z' }, { predecessorAttemptId: randomUUID() }, { installationReview: hash('earlier') },
    { retryableInstallation: true }, { fileTransferId: undefined }, { producer: undefined }, { producer: { gates: [] } },
    { producer: { gates: [{ name: 'build', status: 'failed' }] } }, { producer: { gates: [{ name: 'build', status: 'passed' }] } },
  ])('never infers eligibility from a partial or mismatched outcome %#', async change => {
    f.store.kvSetSync(f.key, { ...f.legacy, view: { ...f.legacy.view, ...change } });
    const [row] = await f.list();
    expect(row).not.toHaveProperty('retryableInstallation');
    expect(() => f.start()).toThrow();
    expect(await f.store.kvKeys(claims)).toEqual([]);
  });

  it('requires a physical directory, pinned inode, safe Files destination and exact manifest bytes', async () => {
    const { directory, store, key, legacy } = f;
    const denied = async () => {
      expect(await f.list()).toEqual([legacy.view]);
      expect(() => f.start()).toThrow();
    };
    for (const change of [{ files: undefined }, { files: { ...files, path: '../' + release } },
      { files: { ...files, path: 'other' } }, { files: { ...files, nodeId: 'other' } },
      { source: undefined }, { source: { ...legacy.source, directory: '1:2' } }]) {
      store.kvSetSync(key, { ...legacy, ...change });
      await denied();
    }
    store.kvSetSync(key, legacy);
    const file = path.join(directory, 'manifest.json');
    fs.writeFileSync(file, manifest + '\n');
    await denied();
    fs.writeFileSync(file, manifest);
    fs.renameSync(file, file + '.saved');
    fs.symlinkSync(file + '.saved', file);
    await denied();
    fs.unlinkSync(file);
    fs.renameSync(file + '.saved', file);
    fs.renameSync(directory, directory + '-old');
    await denied();
    fs.symlinkSync(directory + '-old', directory);
    await denied();
    fs.unlinkSync(directory);
    fs.cpSync(directory + '-old', directory, { recursive: true });
    await denied();
  });
});
