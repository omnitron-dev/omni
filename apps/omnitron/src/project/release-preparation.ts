import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import { filePath } from '../files/file-node.js';
import { isReleaseId, type LoadedRelease } from '../release/load.js';
import { listReleaseLogs, readReleaseLog, readReleaseManifestRecord } from '../release/store.js';
import type { FileLocation } from '../shared/dto/files.js';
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
}
const controller = randomUUID();
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const isSha256 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const timestamp = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
export const installationRefusal = 'The published applications could not be prepared on their registered recipient';
type AttemptRecord = {
  protocol?: 1;
  registration: string;
  recipient: string;
  controller: string;
  view: RemoteReleasePreparationAttempt;
  files?: FileLocation;
  source?: { storeRoot: string; directory: string };
};
const prefix = (scope: RuntimeStackScope) => 'release:prepare-attempt:' + stackExecutionKey(scope) + ':';
const successorKey = (id: Identity, transfer: string) =>
  'release:installation-successor:' + stackExecutionKey(id) + ':' + id.nodeId + ':' + id.manifestSha256 + ':' + transfer;
const currentView = (record: AttemptRecord): RemoteReleasePreparationAttempt =>
  record.view.state === 'checking' && record.controller !== controller
    ? { ...record.view, state: 'interrupted', reason: 'Previous controller recorded no final outcome' } : record.view;

const producerGates = (manifest: LoadedRelease['manifest']) => manifest.gates.map(({ name, status, durationMs }) =>
  ({ name, status, ...(durationMs !== undefined && { durationMs }) }));

type PublishedAttempt = AttemptRecord & Required<Pick<AttemptRecord, 'source' | 'files'>>;
function matchesPublication(record: AttemptRecord, retry?: InstallationRetry): record is PublishedAttempt {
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
    /^[a-f0-9]{40}$/.test(manifest.project.commit) && (!retry || manifest.project.commit === retry.commit) &&
    manifest.artifacts.length > 0 && manifest.artifacts.every(app => isSha256(app.sha256) && app.bytes > 0) &&
    isDeepStrictEqual(producerGates(manifest), view.producer.gates) && view.producer.builtAt === manifest.builtAt &&
    directoryIdentity(source.storeRoot, view.release) === source.directory;
}

/** Only an immutable, terminal installation refusal from a pre-protocol controller is eligible. */
function retryable(store: Store, record: AttemptRecord, retry?: InstallationRetry): record is PublishedAttempt {
  const { view } = record;
  if ('protocol' in record || typeof record.controller !== 'string' || !uuid.test(record.controller) || record.controller === controller ||
      !isSha256(record.registration) || !isSha256(record.recipient) || !isSha256(view.manifestSha256) ||
      view.state !== 'refused' || view.reason !== installationRefusal || 'preparedDigest' in view ||
      'predecessorAttemptId' in view || 'installationReview' in view || 'retryableInstallation' in view ||
      !timestamp(view.startedAt) || !timestamp(view.finishedAt) || view.startedAt > view.finishedAt ||
      !isReleaseId(view.release) || typeof view.fileTransferId !== 'string' || !uuid.test(view.fileTransferId) ||
      typeof view.nodeId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(view.nodeId) ||
      !matchesPublication(record, retry)) return false;

  // kvKeys is asynchronous. Read the other attempts on this same SQLite connection so
  // no competing publisher can enter between the uniqueness check and the durable claim.
  return !store.initSync().prepare(`SELECT 1 FROM state_kv WHERE key GLOB 'release:prepare-attempt:*' AND key <> ?
    AND (json_extract(value, '$.view.fileTransferId') = ? OR
      (key GLOB ? AND json_extract(value, '$.view.nodeId') = ? AND json_extract(value, '$.view.manifestSha256') = ?
       AND json_extract(value, '$.view.state') IN ('checking', 'prepared'))) LIMIT 1`)
    .get(prefix(view) + view.attemptId, view.fileTransferId, prefix(view) + '*', view.nodeId, view.manifestSha256);
}

export function beginPreparation(store: Store, identity: Identity, registration: string, recipient: string,
  retry?: InstallationRetry, fileTransferId?: string) {
  const attemptId = randomUUID(), key = prefix(identity) + attemptId;
  const attempt: AttemptRecord = { protocol: 1, registration, recipient, controller,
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
          !retryable(store, prior, retry)) throw Error('No matching legacy installation refusal for this publication');
      store.kvSetSync<AttemptRecord>(key, { ...attempt, files: prior.files, source: prior.source,
        view: { ...attempt.view, fileTransferId: transfer, predecessorAttemptId, installationReview } });
      return { predecessorAttemptId, attemptId };
    });
  }
  const pending = (record: AttemptRecord | null) => {
    if (!record || record.view.state !== 'checking' || record.controller !== controller) throw Error('Release preparation is no longer pending');
    return record;
  };
  const update = (change: (record: AttemptRecord) => AttemptRecord) =>
    store.kvUpdateSync<AttemptRecord>(key, record => change(pending(record)));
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
        return { ...record, files, view: { ...record.view, fileTransferId: id } };
      });
    },
    refused(reason: string) {
      update(record => ({ ...record, view: { ...record.view, finishedAt: new Date().toISOString(), state: 'refused', reason } }));
    },
    /** Called inside the FULL SQLite transaction which retains the grant. Both records commit together. */
    preparedInTransaction(digest: string) {
      const record = pending(store.kvGetSync<AttemptRecord>(key, { strict: true }));
      store.kvSetSync<AttemptRecord>(key, { ...record, view: { ...record.view, finishedAt: new Date().toISOString(), state: 'prepared', preparedDigest: digest } });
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
    try {
      if (retryable(store, record) && view.fileTransferId &&
          store.kvGetSync(successorKey(view, view.fileTransferId), { strict: true }) === null)
        view.retryableInstallation = true;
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
