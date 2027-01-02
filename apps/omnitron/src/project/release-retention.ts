/** Classify archive references under the controller's SQLite writer. This
 * neither revokes a grant nor edits an operation, publication or receipt. */
import fs from 'node:fs';
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import { parseStrict } from '../../data/operations/recovery-observations.js';
import type { ConfirmedRelease } from '../release/confirmed-retention.js';
import { releasesRoot } from '../release/load.js';
import { remoteReleaseSourceKey } from '../release/remote-source.js';
import type { FileTransfer } from '../shared/dto/files.js';
import type { RemoteReleaseSourceInput } from '../shared/dto/project.js';
import { stackExecutionKey } from '../shared/dto/stack-execution.js';
import { type AttemptRecord, retainedUpload } from './release-preparation.js';
import type { RemoteDeploymentOperation } from './remote-release-deployment.js';
import type { RemotePlacement } from './remote-placement.js';

export interface PreparedRemoteSourceRecord {
  input: RemoteReleaseSourceInput;
  release: string;
  registration: string;
  recipient: string;
}

type Candidate = { id: string; digest: string };
const sha = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const uuid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s);
const timestamp = (s: unknown): s is string =>
  typeof s === 'string' && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;

/** Require a single Files grant, already exercised before confirmation.
 * A second prepare, a retryable refusal or a grant for another registration
 * remains an obligation, even for identical bytes. */
function consumedPublication(db: Database, event: ConfirmedRelease, candidate: Candidate, live: RemotePlacement,
  prepared: string, attemptKey: string, confirmedAt: string) {
  const read = <T>(key: string) => {
    const row = db.prepare('SELECT value FROM state_kv WHERE key = ?').get(key) as { value: string } | undefined;
    return row && parseStrict(row.value) as T;
  };
  const source = read<PreparedRemoteSourceRecord>(remoteReleaseSourceKey(event.project, event.stack, prepared));
  const attempt = read<AttemptRecord>(attemptKey);
  const { selected } = live;
  if (!selected || !sha(selected.pin) || !sha(live.registration) ||
      !source || source.release !== candidate.id || source.recipient !== selected.pin ||
      source.registration !== live.registration || source.input.nodeId !== selected.nodeId ||
      source.input.manifestSha256 !== candidate.digest || !sha(source.input.declarationsSha256) ||
      source.input.storeRoot !== releasesRoot() || !attempt || !uuid(attempt.controller) ||
      attempt.registration !== source.registration || attempt.recipient !== source.recipient ||
      attempt.source?.storeRoot !== source.input.storeRoot || attempt.files?.nodeId !== selected.nodeId) return false;
  const { view, files } = attempt;
  if (!uuid(view.attemptId) || attemptKey !== 'release:prepare-attempt:' + stackExecutionKey(event) + ':' + view.attemptId ||
      view.project !== event.project || view.stack !== event.stack || view.nodeId !== selected.nodeId ||
      view.state !== 'prepared' || view.release !== candidate.id || view.manifestSha256 !== candidate.digest ||
      view.preparedDigest !== prepared || !uuid(view.fileTransferId) || !timestamp(view.startedAt) ||
      !timestamp(view.finishedAt) || view.startedAt > view.finishedAt || view.finishedAt >= confirmedAt ||
      view.reason || view.predecessorAttemptId || view.installationReview || view.gatewayReview || attempt.gatewayFailure ||
      !view.producer?.gates.length || !view.producer.gates.every(gate => gate.status === 'passed') ||
      !files || !files.rootId || path.posix.basename(files.path) !== candidate.id ||
      attempt.protocol !== (view.stageGatewayLua ? 2 : 1)) return false;
  if (view.stageGatewayLua && read<string>('release:prepared-gateway-module:' + prepared) !== candidate.digest) return false;
  // The original source directory must still be the one consumed by this publication.
  const directory = fs.lstatSync(path.join(source.input.storeRoot, candidate.id), { bigint: true });
  if (!directory.isDirectory() || attempt.source.directory !== directory.dev + ':' + directory.ino) return false;
  if ('publicationSeal' in attempt || 'evictedPublication' in attempt) {
    const upload = retainedUpload(db, attempt);
    return upload ? { upload } : false;
  }
  const transfer = read<{ view: FileTransfer; directoryReceipt?: string; retirementAttempt?: string }>('files:job:' + view.fileTransferId);
  const job = transfer?.view;
  if (transfer?.retirementAttempt !== undefined || job?.id !== view.fileTransferId || job.state !== 'completed' || job.publication !== 'complete' ||
      job.cleanupPending || job.error || job.archive?.output !== 'directory' || job.archive.name !== candidate.id ||
      job.destination?.nodeId !== files.nodeId || job.destination.rootId !== files.rootId ||
      path.posix.join(job.destination.path, candidate.id) !== files.path) return false;

  return { upload: uuid(transfer?.directoryReceipt) ? transfer.directoryReceipt : undefined };
}

type Row = { key: string; value: string; updated_at: string };

/** A confirmed target is still the rollback of its successor. Follow the
 * exact stop and placement chain BACK from the live launch until both
 * appearances have been accounted for. Dates alone never order releases. */
function historicalDeployment(db: Database, event: ConfirmedRelease, candidate: Candidate, live: RemotePlacement,
  references: Set<string>) {
  const { selected, sourceStop, receipt } = live;
  // A full stop keeps its deployment review only on last-stop, already
  // verified by deploymentProgress. Preserved placements repeat it here.
  if (live.handoff || !selected || !sha(selected.prepared) || !sha(receipt.digest) ||
      sourceStop.deploymentReview !== (sourceStop.keepInfrastructure ? event.review : undefined) ||
      sourceStop.phase !== 'stopped' || !sourceStop.intentCommitted ||
      sourceStop.error || !uuid(sourceStop.id) || receipt.stopId !== sourceStop.id) return false;
  const scope = stackExecutionKey(event);
  const prefix = 'release:deployment:' + scope + ':';
  const rows = db.prepare('SELECT key, value, updated_at FROM state_kv WHERE key GLOB ? LIMIT 1025')
    .all(prefix + '*') as Row[];
  if (rows.length > 1024) return false;
  const selections = new Map<string, { row: Row; op: RemoteDeploymentOperation }>();
  for (const row of rows) {
    const op = parseStrict(row.value) as RemoteDeploymentOperation;
    if (op.phase !== 'confirmed') continue;
    if (!sha(op.selectionDigest) || selections.has(op.selectionDigest)) return false;
    selections.set(op.selectionDigest, { row, op });
  }

  let selection = receipt.digest, stop = sourceStop.id;
  let target = { release: event.release, prepared: selected.prepared };
  let successor: Row | undefined;
  for (let depth = 0; depth < rows.length; depth++) {
    const item = selections.get(selection);
    if (!item) return false;
    const { row, op } = item, { review } = op;
    if (!sha(review.digest) || row.key !== prefix + review.digest || review.project !== event.project ||
        review.stack !== event.stack || review.nodeId !== selected.nodeId ||
        review.release !== target.release || review.prepared !== target.prepared ||
        !sha(op.priorSelection) || !uuid(op.stopId) || op.stopId !== stop || op.startRefusal ||
        !sha(review.stop?.digest) || !sha(review.rollback?.prepared) ||
        review.applicationPlan || review.postWriteRecovery || review.recoveryOf || review.reuseStopId ||
        review.previousDeclarationCommit || review.preservation?.mode === 'overlap' ||
        (review.preservation && review.preservation.sourcePlacement !== op.priorSelection) ||
        (depth === 0 && !!review.preservation !== !!sourceStop.keepInfrastructure) ||
        !timestamp(row.updated_at) || (successor ? successor.updated_at <= row.updated_at : review.digest !== event.review))
      return false;
    if (review.release === candidate.id) {
      if (depth < 2 || !successor || !references.delete(row.key) || !references.delete(successor.key)) return false;
      const { prepared } = review;
      if (!references.delete(remoteReleaseSourceKey(event.project, event.stack, prepared))) return false;
      references.delete('release:prepared-gateway-module:' + prepared);
      const [attempt] = references;
      if (references.size !== 1 || !attempt?.startsWith('release:prepare-attempt:' + scope + ':')) return false;

      // Other owners can refer only to the opaque grant. Keep all such
      // references except its own immutable publication records.
      if (db.prepare(`SELECT 1 FROM state_kv WHERE
        (key GLOB 'release:*' OR key GLOB 'lifecycle:*' OR key GLOB 'stack:*' OR key GLOB 'pipeline:*')
        AND (instr(key, ?) OR instr(value, ?)) AND key NOT IN (?, ?, ?, ?, ?, ?, ?, ?) LIMIT 1`)
        .get(prepared, prepared, row.key, successor.key, attempt, remoteReleaseSourceKey(event.project, event.stack, prepared),
          'release:prepared-applications:' + prepared, 'release:installations:' + prepared,
          'release:prepared-gateway:' + prepared, 'release:prepared-gateway-module:' + prepared)) return false;
      return consumedPublication(db, event, candidate, live, prepared, attempt, row.updated_at);
    }
    if (!uuid(op.priorStop)) return false;
    successor = row;
    target = review.rollback;
    selection = op.priorSelection;
    stop = op.priorStop;
  }
  return false;
}

/** Called twice, including immediately before retirement. Never use a
 * registration filter for the initial scan. Detached owners retain pins. */
export function unreferencedArchive(db: Database, event: ConfirmedRelease, candidate: Candidate, live?: RemotePlacement) {
  const { id, digest } = candidate;
  const matches = db.prepare(`SELECT key FROM state_kv WHERE
    (key GLOB 'release:*' OR key GLOB 'lifecycle:*' OR key GLOB 'stack:*' OR key GLOB 'pipeline:*')
    AND NOT coalesce(key GLOB 'release:build:*' AND json_extract(value, '$.state') = 'done'
      AND json_extract(value, '$.finishedAt') IS NOT NULL AND json_extract(value, '$.error') IS NULL
      AND json_extract(value, '$.releaseId') = ? AND json_extract(value, '$.manifestSha256') = ?
      AND coalesce(json_extract(value, '$.request.keepSource'), 0) = 0
      AND (coalesce(json_extract(value, '$.request.publish'), 0) = 0 OR length(json_extract(value, '$.publication.indexSha256')) = 64), 0)
    AND (NOT json_valid(value) OR instr(key, ?) OR instr(key, ?) OR instr(value, ?) OR instr(value, ?)
      OR (key GLOB 'release:prepare-attempt:*' AND coalesce(json_extract(value, '$.view.state'), '') NOT IN ('prepared','refused'))
      OR (key GLOB 'stack:*:last-stop' AND json_extract(value, '$.supersededAt') IS NULL
        AND json_extract(value, '$.completedAt') IS NULL))
    LIMIT 6`)
    .all(id, digest, id, digest, id, digest) as { key: string }[];
  // A Files transfer may already own the bytes before a prepare exists.
  if (db.prepare(`SELECT 1 FROM state_kv WHERE key GLOB 'files:job:*' AND (
      json_extract(value,'$.view.state') IN ('planning','running') OR
      ((instr(value, ?) OR instr(value, ?)) AND (coalesce(json_extract(value,'$.view.state'),'') NOT IN ('completed','cancelled')
        OR json_extract(value,'$.view.cleanupPending')))) LIMIT 1`).get(id, digest)) return false;
  if (matches.length === 0) return { upload: undefined };
  if (!live || matches.length < 4 || matches.length > 5) return false;
  return historicalDeployment(db, event, candidate, live, new Set(matches.map(row => row.key)));
}
