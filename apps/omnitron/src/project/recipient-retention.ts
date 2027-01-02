import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import { recoveryState } from '../daemon/recovery-state.js';
import type { OrchestratorControl } from '../orchestrator/execution-contract.js';
import { retainConfirmedRelease, type ConfirmedRelease } from '../release/confirmed-retention.js';
import { releasesRoot } from '../release/load.js';
import { stackExecutionKey, type StackExecutionScope } from '../shared/dto/stack-execution.js';
import { isReleaseId } from '../shared/release-reading.js';
import { validReleaseConsumer } from '../shared/release-consumer.js';
import type { NodeStackStop } from './node-stack-stop.js';
import { unreferencedArchive } from './release-retention.js';

/** A single private Files acknowledgment, never a requested directory or removal list. */
export interface ArchiveNotice {
  event: ConfirmedRelease;
  upload: string;
  digest: string;
  rollback: string;
  stop: string;
  definition: string;
  revision: number;
  apps: Array<{ handle: string; generation: string; pid: number | null }>;
}

type Directory = { device: string; inode: string };
type Publication = { peer: string; rootId: string; release: string; digest: string;
  directory: Directory; artifacts: Directory; retired?: string };
const digest = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const uuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const directory = (file: string, pin: Directory) => {
  const s = fs.lstatSync(file, { bigint: true });
  return s.isDirectory() && s.dev.toString() === pin.device && s.ino.toString() === pin.inode;
};

export async function retainRecipientArchive(notice: ArchiveNotice, store: DaemonStateStore, execution: OrchestratorControl,
  confirmOwner: () => Promise<void>,
  guard: (root: string, release: string) => { peer: string; registration: string; runtime: StackExecutionScope;
    stopped: ReturnType<NodeStackStop['archiveStop']> }) {
  const { event, upload, rollback, apps, stop, definition, revision } = notice;
  const scope = stackExecutionKey(event), token = recoveryState.token();
  if (Object.keys(notice).sort().join(',') !== 'apps,definition,digest,event,revision,rollback,stop,upload' ||
      Object.keys(event).sort().join(',') !== 'manifestSha256,project,release,review,stack' ||
      token === null || process.env['OMNITRON_RELEASES_DIR'] !== undefined ||
      !uuid(upload) || !uuid(stop) || !Number.isSafeInteger(revision) || revision < 1 ||
      ![definition, event.review, event.manifestSha256, notice.digest].every(digest) ||
      !isReleaseId(event.release) || !isReleaseId(rollback) || rollback === event.release ||
      !Array.isArray(apps) || !apps.length || apps.length > 256 ||
      apps.some(a => Object.keys(a).sort().join(',') !== 'generation,handle,pid') ||
      new Set(apps.map(a => a.handle)).size !== apps.length) return false;
  const key = 'files:release-ack:' + upload;
  const read = () => store.kvGetSync<Publication>(key, { strict: true });
  const grant = read();
  if (!grant || grant.retired !== undefined || !isReleaseId(grant.release) || grant.digest !== notice.digest ||
      [event.release, rollback].includes(grant.release) || grant.digest === event.manifestSha256) return false;
  const owner = () => guard(grant.rootId, grant.release);
  const before = owner(), root = releasesRoot(), runtime = stackExecutionKey(before.runtime);
  if (before.peer !== grant.peer || !before.registration) return false;
  const db = store.initSync();
  const dir = path.join(root, grant.release);
  if (!before.stopped) return false;
  const { plan, receipt, rollback: prior } = before.stopped, allocation = receipt.applications;
  if (prior.id !== rollback || !digest(prior.manifestSha256) || prior.manifestSha256 === grant.digest ||
      stackExecutionKey(plan) !== scope || plan.operationId !== stop || plan.definition !== definition ||
      !plan.applications || !plan.execution || stackExecutionKey(plan.execution) !== runtime ||
      receipt.protocol !== 1 || receipt.outcome !== 'stopped' || receipt.operationId !== stop || stackExecutionKey(receipt) !== scope ||
      !allocation || allocation.operationId !== stop || allocation.revision !== revision || stackExecutionKey(allocation) !== runtime ||
      !isDeepStrictEqual(allocation.stopped.slice().sort(), apps.map(a => a.handle).sort())) return false;
  // A fresh owner read guards both sides of archive hashing. Refuse other
  // allocations, unknown origins, changed generations and a missing rollback.
  const live = () => {
    const rows = execution.list();
    return rows.length === apps.length && apps.every(({ handle, generation, pid }) => {
      const row = rows.find(item => item.name === handle);
      const evidence = row?.release;
      if (!handle.startsWith(runtime + '/') || !generation || row?.status !== 'online' ||
          row.generation !== generation || row.pid !== pid || evidence?.state !== 'confirmed' ||
          evidence.launchId !== generation || evidence.basis !== 'verified-launch' ||
          evidence.releaseId === grant.release || evidence.manifestSha256 === grant.digest ||
          (evidence.consumer && !validReleaseConsumer(evidence.consumer, handle))) return false;
      const selected = evidence.consumer ?? evidence;
      return selected.releaseId === event.release && selected.manifestSha256 === event.manifestSha256;
    });
  };
  let archived = false;
  let runningRevision: number | undefined;
  await retainConfirmedRelease(event, root, {
    rollback: { id: prior.id, digest: prior.manifestSha256 },
    protectedIds: async () => {
      const run = await execution.inspectStackExecution(before.runtime);
      runningRevision ??= run.revision;
      await confirmOwner();
      if (run.phase !== 'running' || stackExecutionKey(run) !== runtime ||
          !Number.isSafeInteger(run.revision) || run.revision <= revision || run.revision !== runningRevision ||
          run.apps.length !== apps.length ||
          !apps.every(a => run.apps.some(m => m.name === a.handle && m.generation === a.generation)) || !live())
        throw Error('Launch confirmation changed');
      return [rollback];
    },
    withOwnership: (candidate, action, phase) => {
      if (candidate.id !== grant.release || candidate.digest !== grant.digest || db.inTransaction) return undefined;
      return db.transaction(() => {
        if (!recoveryState.unchanged(token) || process.env['OMNITRON_RELEASES_DIR'] !== undefined || root !== releasesRoot() ||
            !isDeepStrictEqual(owner(), before) || !isDeepStrictEqual(grant, read()) || !live() ||
            !directory(dir, grant.directory) || !directory(path.join(dir, 'artifacts'), grant.artifacts) ||
            db.prepare("SELECT 1 FROM state_kv WHERE key GLOB 'files:upload:*' OR key GLOB 'files:archive:*' LIMIT 1").get() ||
            !unreferencedArchive(db, event, candidate)) return undefined;
        const result = action();
        if (phase === 'retire') {
          store.kvSetSync(key, { ...grant, retired: event.review, successor: event.release });
          archived = true;
        }
        return result;
      }).immediate();
    },
    record: async () => { /* The recipient's receipt is committed under its state writer. */ },
  });
  return archived;
}
