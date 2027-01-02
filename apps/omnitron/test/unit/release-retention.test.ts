import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { beginPreparation, retainEvictedPublication } from '../../src/project/release-preparation.js';
import type { RemoteDeploymentOperation } from '../../src/project/remote-release-deployment.js';
import * as loader from '../../src/release/load.js';
import { ProjectService } from '../../src/services/project.service.js';

const sha = (name: string) => createHash('sha256').update(name).digest('hex');
const scope = { project: 'alias', stack: 'live' };
const registration = sha('registration'), recipient = sha('recipient'), nodeId = 'node';
const roots: string[] = [];
const databases: DatabaseSync[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const db of databases.splice(0)) db.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true });
});

function fixture(withModule = true, sealed = false) {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec('CREATE TABLE state_kv(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const get = (key: string) => {
    const row = db.prepare('SELECT value FROM state_kv WHERE key = ?').get(key);
    return row ? JSON.parse(String(row['value'])) : null;
  };
  const put = (key: string, value: unknown) => db.prepare('INSERT OR REPLACE INTO state_kv VALUES (?, ?, ?)')
    .run(key, JSON.stringify(value), new Date().toISOString());
  const snapshot = () => db.prepare('SELECT * FROM state_kv ORDER BY key').all();
  const store = {
    initSync: () => ({ prepare: db.prepare.bind(db), transaction: (work: () => unknown) => ({ immediate() {
      db.exec('BEGIN IMMEDIATE');
      try { return work(); } finally { db.exec('COMMIT'); }
    } }) }),
    kvGetSync: get, kvSetSync: put,
    kvUpdateSync(key: string, work: (prior: unknown) => unknown) { put(key, work(get(key))); return get(key); },
  };
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'release-history-')));
  roots.push(root);
  vi.spyOn(loader, 'releasesRoot').mockReturnValue(root);
  vi.useFakeTimers({ toFake: ['Date'] });
  const service = Object.assign(Object.create(ProjectService.prototype), {
    daemonStateStore: store, captureRecoveryState: vi.fn(), findRegisteredRemoteScope: () => ({ fingerprint: registration }),
  }) as ProjectService;
  const writer = service as unknown as {
    retainPreparation(source: object, attempt: ReturnType<typeof beginPreparation>, installation: object,
      transfer: string, stageGatewayLua?: true): void;
  };
  let priorStop: string | null = null, priorSelection = sha('base');
  let rollback = { release: 'base', prepared: sha('base grant') };
  const rows = Array.from({ length: 7 }, (_, i) => {
    vi.setSystemTime(Date.UTC(2026, 11, 25, 12, i));
    const id = 'sample-20261225120' + i + '-aaaaaaaa-bbbbbbbb';
    const digest = sha(id), transfer = randomUUID(), prepared = sha(id + '/grant');
    const identity = { ...scope, nodeId, release: id, manifestSha256: digest, ...(withModule && { stageGatewayLua: true as const }) };
    fs.mkdirSync(path.join(root, id));
    const attempt = beginPreparation(store as never, identity, registration, recipient, undefined, transfer);
    attempt.producer({ id, manifest: { gates: [{ name: 'build', status: 'passed' }], builtAt: new Date().toISOString() } } as never, root);
    const job = { view: { id: transfer, state: 'completed', publication: 'complete',
      archive: { output: 'directory', name: id }, destination: { nodeId, rootId: 'releases', path: 'published' } } };
    if (sealed) {
      put('files:job:' + transfer, { ...job, directoryReceipt: randomUUID(), archiveReleased: true });
      put('files:plan:' + transfer, [{ archiveSource: { id: transfer, manifest: { rootName: id } } }]);
    }
    attempt.publication(transfer, { nodeId, rootId: 'releases', path: 'published/' + id });
    const input = { sourceRoot: root + '-checkout', storeRoot: root, nodeId, manifestSha256: digest, declarationsSha256: sha('declarations') };
    // Exercise the production writer and reader against the same SQLite rows.
    const source = 'release:remote-source:alias/live:' + prepared;
    writer.retainPreparation({ receipt: { ...identity, digest: prepared }, record: { release: id, input, registration, recipient } },
      attempt, { prepared: { accountDigest: sha('account'), members: [{ app: 'api', directory: '1-' + sha('owner'),
        treeSha256: sha('app') }] }, ...(withModule && { gateway: sha('gateway').slice(0, 16) }) }, transfer, identity.stageGatewayLua);
    if (!sealed) put('files:job:' + transfer, job);
    vi.setSystemTime(Date.UTC(2026, 11, 25, 12, i, 15));
    const stopId = randomUUID(), selectionDigest = sha(id + '/selection');
    const review = { ...scope, release: id, nodeId, digest: sha(id + '/review'), prepared, rollback,
      ...(withModule && { preservation: { mode: 'applications-only' as const, continuity: 'interrupted' as const,
        sourcePlacement: priorSelection, owner: sha('owner'), inventory: sha('inventory'), infrastructure: sha('infra'),
        forward: sha(id + '/forward'), rollback: sha(id + '/rollback') } }),
      stop: { digest: sha(id + '/stop'), applications: ['api'], containers: [] } };
    const op: RemoteDeploymentOperation = { review, priorSelection, priorStop, phase: 'confirmed', stopId, selectionDigest };
    const key = 'release:deployment:alias/live:' + review.digest;
    put(key, op);
    priorSelection = selectionDigest;
    priorStop = stopId;
    rollback = { release: id, prepared };
    return { id, digest, op, key, source, attemptKey: 'release:prepare-attempt:alias/live:' + attempt.attemptId,
      transfer, prepared, review: review.digest };
  });
  const anchor = rows.at(-1)!, old = rows[0]!, previous = rows.at(-2)!;
  const event = { ...scope, release: anchor.id, manifestSha256: anchor.digest, review: anchor.review };
  const stop = { id: anchor.op.stopId, intentCommitted: true, phase: 'stopped',
    ...(withModule && { keepInfrastructure: true, deploymentReview: anchor.review }),
    completedAt: new Date().toISOString() };
  put('stack:alias/live:last-stop', { ...stop, deploymentReview: anchor.review });
  const live = { selected: { release: anchor.id, manifestSha256: anchor.digest, nodeId, pin: recipient, prepared: anchor.prepared },
    confirmation: { id: anchor.id, manifestSha256: anchor.digest, nodeId }, sourceStop: stop,
    registration, activated: true, receipt: { digest: anchor.op.selectionDigest, stopId: stop.id } };
  Object.assign(service, { placement: () => live });
  const tryRetire = (candidate = old) => service.withUnreferencedRelease(event, candidate, () => {
    expect(db.isTransaction).toBe(true);
    return 'eligible';
  });
  return { db, root, rows, get, put, old, previous, anchor, live, snapshot, tryRetire, service, event };
}

it.each(['intact', 'lost job', 'changed receipt', 'changed plan', 'lost seal', 'changed link', 'ambiguous', 'wrong eviction', 'manual loss',
  'new job', 'changed proof', 'missing proof', 'retained index'])('uses a compact receipt only after normal Files eviction: %s', fault => {
  const { db, service, event, get, put, old, previous, snapshot, tryRetire } = fixture(true, true);
  const grant = () => service.withUnreferencedRelease(event, old, upload => upload);
  const key = 'files:job:' + old.transfer, plan = 'files:plan:' + old.transfer;
  const job = get(key), upload = job.directoryReceipt;
  expect(grant()).toBe(upload);
  const count = snapshot().length;
  const remove = (k: string) => db.prepare('DELETE FROM state_kv WHERE key = ?').run(k);
  if (fault === 'lost job') remove(key);
  if (fault === 'changed receipt') put(key, { ...job, directoryReceipt: randomUUID() });
  if (fault === 'changed plan') put(plan, []);
  if (fault === 'lost seal') put(old.attemptKey, { ...get(old.attemptKey), publicationSeal: undefined });
  if (fault === 'changed link') put(key, { ...job, retirementAttempt: previous.attemptKey });
  if (fault === 'ambiguous') put('release:prepare-attempt:alias/live:' + randomUUID(), get(old.attemptKey));
  if (['lost job', 'changed receipt', 'changed plan', 'lost seal', 'changed link', 'ambiguous'].includes(fault))
    expect(grant()).toBeUndefined();
  db.exec('BEGIN IMMEDIATE');
  if (fault !== 'manual loss') retainEvictedPublication(db, old.transfer, fault === 'wrong eviction' ? randomUUID() : upload);
  remove(key);
  remove(plan);
  db.exec('COMMIT');
  const original = get(old.attemptKey);
  if (fault === 'retained index') put('files:jobs:index', [old.transfer]);
  if (fault === 'new job') put(key, job);
  if (fault === 'changed proof') put(old.attemptKey, { ...original,
    evictedPublication: { ...original.evictedPublication, upload: randomUUID() } });
  if (fault === 'missing proof') put(old.attemptKey, { ...original, evictedPublication: undefined });
  if (fault === 'intact') {
    expect(grant()).toBe(upload);
    expect(snapshot()).toHaveLength(count - 2);
    expect(tryRetire(previous)).toBeUndefined();
  } else expect(grant()).toBeUndefined();
});

it('pins the consumed upload and its serving placement again at mesh dispatch', async () => {
  const { root, old, previous, live, get, put, service, event } = fixture();
  const upload = randomUUID(), key = 'files:job:' + old.transfer, job = get(key);
  const stop = randomUUID(), definition = sha('definition'), execution = { project: scope.project, stack: 'deployed', revision: 3 };
  const apps = [{ handle: 'alias/deployed/alpha', generation: randomUUID(), pid: 1234 }];
  Object.assign(live.confirmation, { apps });
  Object.assign(live.sourceStop, { nodes: [{ nodeId, outcome: 'stopped', operationId: stop, definition, execution }] });
  const send = vi.fn(() => true);
  let drift = false;
  const pinnedService = vi.fn(() => async (method: string, notice: unknown, beforeSend: () => Promise<void>) => {
    if (drift) put(key, { ...job, directoryReceipt: randomUUID() });
    await beforeSend();
    expect(method).toBe('confirmArchiveRetirement');
    expect(notice).toEqual({ event, upload, digest: old.digest, rollback: previous.id, stop, definition, revision: 3, apps });
    return send();
  });
  Object.assign(service, { registeredRemoteScope: () => ({ fingerprint: registration }),
    placementRecipient: () => ({ host: 'recipient', port: 9700, managementIdentity: 'pinned' }),
    getSlaveConnector: () => ({ pinnedService }) });
  expect(await service.notifyArchiveRetirement(event, old, upload)).toBe(false);
  put(key, { ...job, directoryReceipt: upload });
  expect(await service.notifyArchiveRetirement(event, old, upload)).toBe(false);
  fs.mkdirSync(path.join(root, old.id, loader.retiredArtifacts));
  expect(await service.notifyArchiveRetirement(event, previous, upload)).toBe(false);
  expect(pinnedService).not.toHaveBeenCalled();
  expect(await service.notifyArchiveRetirement(event, old, upload)).toBe(true);
  expect(pinnedService).toHaveBeenCalledWith('recipient', 9700, nodeId, 'pinned', 'OmnitronFileNode');
  const current = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  await expect(service.notifyArchiveRetirement(event, old, upload, current)).rejects.toThrow('ownership changed');
  expect(current).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledOnce();
  drift = true;
  await expect(service.notifyArchiveRetirement(event, old, upload)).rejects.toThrow('ownership changed');
  expect(send).toHaveBeenCalledOnce();
});

it.each([false, true])('recognizes consumed Files history while preserving the current release and its rollback, module=%s', module => {
  const { snapshot, tryRetire, anchor, previous, old } = fixture(module);
  const original = snapshot();
  expect(tryRetire(old)).toBe('eligible');
  expect(tryRetire(previous)).toBeUndefined();
  expect(tryRetire(anchor)).toBeUndefined();
  expect(snapshot()).toEqual(original);
});

it.each(['late prepare', 'another prepare', 'refused', 'replaced', 'cross registration', 'other recipient',
  'broken selection', 'broken stop', 'wrong rollback', 'unfinished', 'recovery', 'stale scope', 'missing link',
  'other deployment', 'interrupted Files', 'another Files transfer', 'another grant owner', 'no publication',
  'wrong module', 'missing Files', 'handoff', 'other pipeline'])('retains a historical publication with %s', condition => {
  const { db, root, put, get, rows, old, live, tryRetire } = fixture();
  const middle = rows[3]!, prepared = get(old.attemptKey);
  expect(tryRetire()).toBe('eligible');
  switch (condition) {
    case 'late prepare': put(old.attemptKey, { ...prepared, view: { ...prepared.view, finishedAt: new Date().toISOString() } }); break;
    case 'another prepare': put('release:prepare-attempt:alias/live:' + randomUUID(), prepared); break;
    case 'refused': put(old.attemptKey, { ...prepared, view: { ...prepared.view, state: 'refused' } }); break;
    case 'replaced': fs.renameSync(path.join(root, old.id), path.join(root, 'saved')); fs.mkdirSync(path.join(root, old.id)); break;
    case 'cross registration': put(old.source, { ...get(old.source), registration: sha('foreign') }); break;
    case 'other recipient': put(old.source, { ...get(old.source), recipient: sha('other node') }); break;
    case 'broken selection': put(middle.key, { ...middle.op, priorSelection: sha('other') }); break;
    case 'broken stop': put(middle.key, { ...middle.op, priorStop: randomUUID() }); break;
    case 'wrong rollback': put(middle.key, { ...middle.op, review: { ...middle.op.review,
      rollback: { ...middle.op.review.rollback, prepared: sha('alias') } } }); break;
    case 'unfinished': put(middle.key, { ...middle.op, phase: 'starting' }); break;
    case 'recovery': put(middle.key, { ...middle.op, review: { ...middle.op.review, recoveryOf: sha('recovery') } }); break;
    case 'stale scope': put(old.key, { ...old.op, review: { ...old.op.review, stack: 'prior' } }); break;
    case 'missing link': db.prepare('DELETE FROM state_kv WHERE key = ?').run(middle.key); break;
    case 'other deployment': put('release:deployment:other/live:' + old.review, old.op); break;
    case 'interrupted Files': put('files:job:' + old.transfer, { view: { state: 'interrupted', archive: { name: old.id } } }); break;
    case 'missing Files': db.prepare('DELETE FROM state_kv WHERE key = ?').run('files:job:' + old.transfer); break;
    case 'another Files transfer': put('files:job:' + randomUUID(), { view: { state: 'running' } }); break;
    case 'another grant owner': put('lifecycle:stack-targets:other/live', { prepared: old.prepared }); break;
    case 'no publication': put(old.attemptKey, { ...prepared, files: undefined }); break;
    case 'wrong module': put('release:prepared-gateway-module:' + old.prepared, sha('different')); break;
    case 'handoff': Object.assign(live, { handoff: { review: rows.at(-1)!.review, source: { release: rows.at(-2)!.id } } }); break;
    case 'other pipeline': put('pipeline:job:current', { release: old.id }); break;
    default: throw Error('Missing history fixture');
  }
  expect(tryRetire()).toBeUndefined();
});
