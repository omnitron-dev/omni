import { isGitOid } from '../shared/git-oid.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseStrict } from '../../data/operations/recovery-observations.js';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import { filePath } from '../files/file-node.js';
import type { LoadedRelease } from '../release/load.js';
import { isReleaseId } from '../shared/release-reading.js';
import { listReleaseLogs, readReleaseLog, readReleaseManifestRecord } from '../release/store.js';
import type { FileLocation, FileTransfer } from '../shared/dto/files.js';
import type { RemoteReleasePreparationAttempt, RuntimeStackScope } from '../shared/dto/project.js';
import { stackExecutionKey } from '../shared/dto/stack-execution.js';

type Store = Pick<DaemonStateStore, 'kvGetSync' | 'kvSetSync' | 'kvUpdateSync' | 'kvKeys' | 'initSync'>;
type Identity = Pick<RemoteReleasePreparationAttempt, 'project' | 'stack' | 'release' | 'nodeId' | 'manifestSha256' | 'stageGatewayLua'>;
export interface InstallationRetry {
  predecessorAttemptId: string;
  fileTransferId: string;
  commit: string;
  review: string;
  storeRoot: string;
  files: FileLocation;
  gateway?: { review: string; priorDigest: string };
}
const controller = randomUUID();
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const isSha256 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const timestamp = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
export const installationRefusal = 'The published applications could not be prepared on their registered recipient';
export type AttemptRecord = {
  protocol?: 1 | 2;
  /** Only written on a terminal failure inside direct staging after both installations were sealed. */
  gatewayFailure?: string;
  registration: string;
  recipient: string;
  controller: string;
  view: RemoteReleasePreparationAttempt;
  /** Private proof for retirement only. Neither field is a preparation or retry grant. */
  publicationSeal?: string;
  evictedPublication?: { upload: string; snapshot: string };
  files?: FileLocation;
  source?: { storeRoot: string; directory: string };
};
const prefix = (scope: RuntimeStackScope) => 'release:prepare-attempt:' + stackExecutionKey(scope) + ':';

export interface PublicationJournal {
  prepare(query: string): {
    get(...values: string[]): unknown;
    run(...values: string[]): unknown;
  };
}

type Transfer = {
  view: FileTransfer; directoryReceipt?: string; archiveReleased?: boolean; pendingReceipts?: unknown[];
  retirementAttempt?: string;
};

/** Capture the exact completed transfer and its admitted plan, never an upload supplied by RPC. */
function publicationSnapshot(db: PublicationJournal, id: string, files: FileLocation, release: string, claim?: string) {
  const read = db.prepare('SELECT value FROM state_kv WHERE key = ?');
  const raw = read.get('files:job:' + id) as { value: string } | undefined;
  if (!raw) return undefined;
  const transfer = parseStrict(raw.value) as Transfer;
  const { view, directoryReceipt, archiveReleased, pendingReceipts } = transfer;
  if (typeof directoryReceipt !== 'string' || !uuid.test(directoryReceipt) || view?.id !== id || view.state !== 'completed' ||
      view.publication !== 'complete' || view.cleanupPending || view.error || archiveReleased !== true || pendingReceipts?.length ||
      view.archive?.output !== 'directory' || view.archive.name !== release || view.destination?.nodeId !== files.nodeId ||
      view.destination.rootId !== files.rootId || typeof view.destination.path !== 'string' ||
      typeof release !== 'string' || path.posix.join(view.destination.path, release) !== files.path) return undefined;
  const plan = read.get('files:plan:' + id) as { value: string } | undefined;
  if (!plan) return undefined;
  // A private reverse link costs one field on an existing, bounded Files
  // job. Only its first admission can bind it. Never search every attempt
  // (including unrelated, possibly unreadable historical rows) on eviction.
  if (claim) {
    if (Object.hasOwn(transfer, 'retirementAttempt')) return undefined;
    const linked = JSON.stringify({ ...transfer, retirementAttempt: claim });
    db.prepare('UPDATE state_kv SET value = ? WHERE key = ? AND value = ?').run(linked, 'files:job:' + id, raw.value);
    raw.value = linked;
  }
  return { upload: directoryReceipt, snapshot: createHash('sha256').update(raw.value).update('\0').update(plan.value).digest('hex') };
}

function publicationSeal(record: AttemptRecord, receipt: NonNullable<AttemptRecord['evictedPublication']>) {
  const { view, source, files, registration, recipient, protocol } = record;
  return createHash('sha256').update(JSON.stringify(['consumed-publication-v1', protocol, record.controller, registration, recipient,
    view, source, files, receipt.upload, receipt.snapshot])).digest('hex');
}

export function retainedUpload(db: PublicationJournal, record: AttemptRecord) {
  const { view, files, evictedPublication } = record;
  if (!files || !view.fileTransferId || !record.publicationSeal) return undefined;
  const id = view.fileTransferId;
  if (evictedPublication && db.prepare(`SELECT 1 FROM state_kv WHERE key IN (?, ?)
      OR (key = 'files:jobs:index' AND instr(value, ?)) LIMIT 1`).get('files:job:' + id, 'files:plan:' + id, id)) return undefined;
  const proof = evictedPublication ?? publicationSnapshot(db, id, files, view.release);
  return proof && typeof proof.upload === 'string' && uuid.test(proof.upload) && isSha256(proof.snapshot) &&
    publicationSeal(record, proof) === record.publicationSeal ? proof.upload : undefined;
}

/** Called inside the Files eviction transaction. Keep the job while this controller can still
 * seal its admission. A failed or interrupted attempt never authorizes archive retirement. */
export function retainEvictedPublication(db: PublicationJournal, id: string, upload: string): 'hold' | 'retained' | 'unbound' {
  const read = db.prepare('SELECT value FROM state_kv WHERE key = ?');
  const job = read.get('files:job:' + id) as { value: string } | undefined;
  if (!job) return 'hold';
  let key: string | undefined;
  try { key = (parseStrict(job.value) as Transfer).retirementAttempt; } catch { return 'hold'; }
  if (key === undefined) return 'unbound';
  if (typeof key !== 'string' || !key.startsWith('release:prepare-attempt:')) return 'hold';
  const row = read.get(key) as { value: string } | undefined;
  if (!row) return 'hold';
  let record: AttemptRecord;
  try { record = parseStrict(row.value) as AttemptRecord; } catch { return 'hold'; }
  if (!record?.view || record.evictedPublication) return 'hold';
  const { view, files } = record;
  if (!files || view.predecessorAttemptId || view.fileTransferId !== id ||
      !uuid.test(view.attemptId) || key !== 'release:prepare-attempt:' + view.project + '/' + view.stack + ':' + view.attemptId) return 'hold';
  const state = currentView(record).state;
  if (state === 'refused' || state === 'interrupted') return 'unbound';
  if (state !== 'prepared' || !record.publicationSeal) return 'hold';
  const receipt = publicationSnapshot(db, id, files, view.release);
  if (!receipt || receipt.upload !== upload || publicationSeal(record, receipt) !== record.publicationSeal) return 'hold';
  const saved = JSON.stringify({ ...record, evictedPublication: receipt });
  db.prepare('UPDATE state_kv SET value = ? WHERE key = ? AND value = ?').run(saved, key, row.value);
  return (read.get(key) as { value: string } | undefined)?.value === saved ? 'retained' : 'hold';
}
const successorKey = (id: Identity, transfer: string) =>
  'release:installation-successor:' + stackExecutionKey(id) + ':' + id.nodeId + ':' + id.manifestSha256 + ':' + transfer;
const currentView = (record: AttemptRecord): RemoteReleasePreparationAttempt =>
  record.view.state === 'checking' && record.controller !== controller
    ? { ...record.view, state: 'interrupted', reason: 'Previous controller recorded no final outcome' } : record.view;

const producerGates = (manifest: LoadedRelease['manifest']) => manifest.gates.map(({ name, status, durationMs }) =>
  ({ name, status, ...(durationMs !== undefined && { durationMs }) }));

type PublishedAttempt = AttemptRecord & Required<Pick<AttemptRecord, 'source' | 'files'>>;
type Publication = Pick<InstallationRetry, 'storeRoot' | 'fileTransferId' | 'files' | 'commit'>;
function matchesPublication(record: AttemptRecord, retry?: Publication): record is PublishedAttempt {
  const { view, files, source } = record;
  if (!source || !path.isAbsolute(source.storeRoot) || path.resolve(source.storeRoot) !== source.storeRoot ||
      !files || files.nodeId !== view.nodeId || typeof files.rootId !== 'string' || !/^[\w-]{1,64}$/.test(files.rootId) ||
      path.posix.basename(filePath(files.path)) !== view.release ||
      !view.producer?.gates.length || !view.producer.gates.every(gate => gate.status === 'passed') ||
      !Array.isArray(view.producer.logs) || !view.producer.logs.every(name => typeof name === 'string')) return false;
  if (retry && (source.storeRoot !== retry.storeRoot || view.fileTransferId !== retry.fileTransferId ||
      !isDeepStrictEqual(files, retry.files))) return false;
  if (directoryIdentity(source.storeRoot, view.release) !== source.directory) return false;
  const { manifest, sha256 } = readReleaseManifestRecord(view.release, source.storeRoot);
  return !!manifest && manifest.id === view.release && sha256 === view.manifestSha256 &&
    (!record.protocol || (manifest.statics?.stack === view.stack && manifest.statics.files > 0 &&
      manifest.artifacts.every(app => app.launch && app.requestOnlyLaunch && app.requestOnlyLaunch.file !== app.launch.file))) &&
    isGitOid(manifest.project.commit) && (!retry || manifest.project.commit === retry.commit) &&
    manifest.artifacts.length > 0 && manifest.artifacts.every(app => isSha256(app.sha256) && app.bytes > 0) &&
    isDeepStrictEqual(producerGates(manifest), view.producer.gates) && view.producer.builtAt === manifest.builtAt &&
    directoryIdentity(source.storeRoot, view.release) === source.directory;
}

/** A pre-protocol installation retry and a static-only review are disjoint authorities.
 * Protocol 1 did not retain the failure phase. Its candidate still needs the original
 * rejected upload on the recipient. Protocol 2 requires the retained paired seals. */
function eligible(store: Store, record: AttemptRecord, gateway: boolean, retry?: Publication): record is PublishedAttempt {
  const { view } = record;
  if (gateway) {
    if (view.stageGatewayLua !== true || (record.protocol === 1
      ? record.controller === controller || 'gatewayFailure' in record
      : record.protocol !== 2 || !isSha256(record.gatewayFailure))) return false;
  } else if ('protocol' in record || 'gatewayFailure' in record || record.controller === controller) return false;
  if (typeof record.controller !== 'string' || !uuid.test(record.controller) ||
      !isSha256(record.registration) || !isSha256(record.recipient) || !isSha256(view.manifestSha256) ||
      view.state !== 'refused' || view.reason !== installationRefusal || 'preparedDigest' in view ||
      'gatewayReviewable' in view || 'gatewayReview' in view ||
      'predecessorAttemptId' in view || 'installationReview' in view || 'retryableInstallation' in view ||
      !timestamp(view.startedAt) || !timestamp(view.finishedAt) || view.startedAt > view.finishedAt ||
      !isReleaseId(view.release) || typeof view.fileTransferId !== 'string' || !uuid.test(view.fileTransferId) ||
      typeof view.nodeId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(view.nodeId) ||
      !matchesPublication(record, retry)) return false;

  // kvKeys is asynchronous. Read the other attempts on this same SQLite connection so
  // no competing publisher can enter between the uniqueness check and the durable claim.
  // Old upload IDs were not journalled. A second publisher on the same recipient
  // during this interval makes attribution of even identical bytes ambiguous.
  if (gateway && record.protocol === 1 && store.initSync().prepare(`SELECT 1 FROM state_kv
    WHERE key GLOB 'release:prepare-attempt:*' AND key <> ? AND json_extract(value, '$.view.nodeId') = ?
      AND json_extract(value, '$.view.fileTransferId') IS NOT NULL
      AND json_extract(value, '$.view.startedAt') <= ?
      AND coalesce(json_extract(value, '$.view.finishedAt'), ?) >= ? LIMIT 1`)
    .get(prefix(view) + view.attemptId, view.nodeId, view.finishedAt, view.startedAt, view.startedAt)) return false;
  return !store.initSync().prepare(`SELECT 1 FROM state_kv WHERE key GLOB 'release:prepare-attempt:*' AND key <> ?
    AND (json_extract(value, '$.view.fileTransferId') = ? OR
      (key GLOB ? AND json_extract(value, '$.view.nodeId') = ? AND json_extract(value, '$.view.manifestSha256') = ?
       AND json_extract(value, '$.view.state') IN ('checking', 'prepared'))) LIMIT 1`)
    .get(prefix(view) + view.attemptId, view.fileTransferId, prefix(view) + '*', view.nodeId, view.manifestSha256);
}

const priorDigest = (record: AttemptRecord) => createHash('sha256').update(JSON.stringify(record)).digest('hex');

export function gatewayRefusal(store: Store, identity: Identity, registration: string, recipient: string,
  attemptId: string, publication: Publication) {
  const prior = readAttempt(store, identity, prefix(identity) + attemptId,
    (reg, node, pin) => reg === registration && node === identity.nodeId && pin === recipient);
  if (!prior || !uuid.test(attemptId) || prior.view.release !== identity.release ||
      prior.view.manifestSha256 !== identity.manifestSha256 || identity.stageGatewayLua !== true ||
      !eligible(store, prior, true, publication) ||
      store.kvGetSync(successorKey(identity, publication.fileTransferId), { strict: true }) !== null)
    throw Error('No matching gateway refusal for this publication');
  return { priorDigest: priorDigest(prior), sealed: prior.gatewayFailure,
    startedAt: prior.view.startedAt, finishedAt: prior.view.finishedAt! };
}

export function beginPreparation(store: Store, identity: Identity, registration: string, recipient: string,
  retry?: InstallationRetry, fileTransferId?: string) {
  const attemptId = randomUUID(), key = prefix(identity) + attemptId;
  const attempt: AttemptRecord = { protocol: identity.stageGatewayLua ? 2 : 1, registration, recipient, controller,
    view: { ...identity, attemptId, startedAt: new Date().toISOString(), state: 'checking' } };
  if (retry === undefined) {
    store.kvUpdateSync<AttemptRecord>(key, previous => {
      if (previous) throw Error('Release preparation attempt already exists');
      if (fileTransferId && store.kvGetSync(successorKey(identity, fileTransferId), { strict: true }) != null)
        throw Error('Installation successor already issued');
      return attempt;
    });
  } else {
    if (!retry || typeof retry.predecessorAttemptId !== 'string' || !uuid.test(retry.predecessorAttemptId) ||
        !isSha256(retry.review) || typeof retry.fileTransferId !== 'string' || !uuid.test(retry.fileTransferId) ||
        (fileTransferId !== undefined && fileTransferId !== retry.fileTransferId))
      throw Error('Invalid installation retry identity');
    const { predecessorAttemptId, fileTransferId: transfer, review: installationReview } = retry;
    // The claim outlives the attempt, including refusal, interruption, or a lost reply.
    store.kvUpdateSync(successorKey(identity, transfer), previous => {
      if (previous !== null) throw Error('Installation successor already issued');
      if (store.kvGetSync(key, { strict: true }) !== null) throw Error('Release preparation attempt already exists');
      const prior = readAttempt(store, identity, prefix(identity) + predecessorAttemptId,
        (reg, node, pin) => reg === registration && node === identity.nodeId && pin === recipient);
      if (!prior || prior.view.release !== identity.release || prior.view.manifestSha256 !== identity.manifestSha256 ||
          prior.view.stageGatewayLua !== identity.stageGatewayLua ||
          !eligible(store, prior, retry.gateway !== undefined, retry) ||
          (retry.gateway !== undefined && (!isSha256(retry.gateway?.review) || priorDigest(prior) !== retry.gateway.priorDigest)))
        throw Error(retry.gateway ? 'Gateway refusal changed' : 'No matching legacy installation refusal for this publication');
      store.kvSetSync<AttemptRecord>(key, { ...attempt, files: prior.files, source: prior.source,
        view: { ...attempt.view, fileTransferId: transfer, predecessorAttemptId, installationReview,
          ...(retry.gateway && { gatewayReview: retry.gateway.review }) } });
      return { predecessorAttemptId, attemptId };
    });
  }
  const pending = (record: AttemptRecord | null) => {
    if (!record || record.view.state !== 'checking' || record.controller !== controller) throw Error('Release preparation is no longer pending');
    return record;
  };
  const update = (change: (record: AttemptRecord) => AttemptRecord) =>
    store.kvUpdateSync<AttemptRecord>(key, record => change(pending(record)));
  let publication: AttemptRecord['evictedPublication'];
  return {
    attemptId,
    producer(release: LoadedRelease, storeRoot: string) {
      const directory = directoryIdentity(storeRoot, release.id);
      const { builtAt } = release.manifest;
      const producer = { ...(builtAt && { builtAt }), gates: producerGates(release.manifest),
        logs: listReleaseLogs(release.id, storeRoot).map(file => file.name) };
      update(record => {
        if (retry && (record.source?.storeRoot !== storeRoot || record.source.directory !== directory ||
            record.view.release !== release.id || record.view.manifestSha256 !== release.manifestSha256 ||
            release.manifest.project.commit !== retry.commit)) throw Error('Installation successor source changed');
        return { ...record, source: { storeRoot, directory }, view: { ...record.view, producer } };
      });
    },
    publication(id: string, files: FileLocation) {
      update(record => {
        if (!retry && store.kvGetSync(successorKey(record.view, id), { strict: true }) != null)
          throw Error('Installation successor already issued');
        if (retry && (record.view.fileTransferId !== id || !isDeepStrictEqual(record.files, files)))
          throw Error('Installation successor publication changed');
        if (!retry) publication = publicationSnapshot(store.initSync(), id, files, record.view.release, key);
        return { ...record, files, view: { ...record.view, fileTransferId: id } };
      });
    },
    refused(reason: string, gatewayFailure?: string) {
      update(record => ({ ...record, ...(gatewayFailure && { gatewayFailure }),
        view: { ...record.view, finishedAt: new Date().toISOString(), state: 'refused', reason } }));
    },
    /** Called inside the FULL SQLite transaction which retains the grant. Both records commit together. */
    preparedInTransaction(digest: string) {
      const record = pending(store.kvGetSync<AttemptRecord>(key, { strict: true }));
      const prepared: AttemptRecord = { ...record, view: { ...record.view, finishedAt: new Date().toISOString(), state: 'prepared', preparedDigest: digest } };
      if (publication) prepared.publicationSeal = publicationSeal(prepared, publication);
      store.kvSetSync(key, prepared);
    },
  };
}

type Current = (registration: string, nodeId: string, recipient: string) => boolean;
function readAttempt(store: Store, scope: RuntimeStackScope, key: string, current: Current) {
  const record = store.kvGetSync<AttemptRecord>(key, { strict: true });
  if (record && typeof record.view?.attemptId === 'string' && uuid.test(record.view.attemptId) && key === prefix(scope) + record.view.attemptId &&
      record.view.project === scope.project && record.view.stack === scope.stack &&
      current(record.registration, record.view.nodeId, record.recipient)) return record;
  return undefined;
}

export async function listPreparations(store: Store, scope: RuntimeStackScope, resolveCurrent: () => Current) {
  const rows: RemoteReleasePreparationAttempt[] = [], start = prefix(scope);
  const keys = await store.kvKeys(start), current = resolveCurrent();
  for (const key of keys) {
    if (!key.startsWith(start)) continue;
    const record = readAttempt(store, scope, key, current);
    if (!record) continue;
    const view = { ...currentView(record) };
    // The annotation is derived on every read, never trusted from the retained view.
    delete view.retryableInstallation;
    delete view.gatewayReviewable;
    try {
      if (view.state === 'refused' && view.fileTransferId && uuid.test(view.fileTransferId) &&
          store.kvGetSync(successorKey(view, view.fileTransferId), { strict: true }) === null) {
        if (eligible(store, record, false)) view.retryableInstallation = true;
        if (eligible(store, record, true)) view.gatewayReviewable = true;
      }
    } catch { /* Missing or changed evidence leaves the historical refusal readable. */ }
    rows.push(view);
  }
  return rows.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.attemptId.localeCompare(a.attemptId));
}

function directoryIdentity(storeRoot: string, release: string): string {
  const dir = path.join(storeRoot, release);
  if (fs.realpathSync(dir) !== dir) throw Error('Preparation source directory changed');
  const stat = fs.lstatSync(dir, { bigint: true });
  if (!stat.isDirectory()) throw Error('Preparation source is unavailable');
  return stat.dev + ':' + stat.ino;
}

export function preparationLog(store: Store, scope: RuntimeStackScope, attemptId: string, name: string, lines: number | undefined, current: Current,
  page?: { beforeByte?: number; version?: string }) {
  const record = typeof attemptId === 'string' && uuid.test(attemptId) ? readAttempt(store, scope, prefix(scope) + attemptId, current) : undefined;
  if (!record?.source || !record.view.producer?.logs.includes(name)) throw Error('Unknown release preparation log in this registration');
  const { storeRoot, directory } = record.source, { release, manifestSha256 } = record.view;
  const check = () => {
    if (directoryIdentity(storeRoot, release) !== directory || readReleaseManifestRecord(release, storeRoot).sha256 !== manifestSha256)
      throw Error('The recorded preparation source changed');
  };
  check();
  const log = readReleaseLog(release, name, lines, storeRoot, page);
  check();
  return log;
}
