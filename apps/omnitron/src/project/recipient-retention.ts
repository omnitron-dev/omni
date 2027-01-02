import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { DaemonStateStore } from '../daemon/daemon-state-store.service.js';
import { recoveryState } from '../daemon/recovery-state.js';
import type { OrchestratorControl } from '../orchestrator/execution-contract.js';
import { retainConfirmedRelease, type ConfirmedRelease } from '../release/confirmed-retention.js';
import { loadRelease, releasesRoot, retiredArtifacts } from '../release/load.js';
import { stackExecutionKey, type StackExecutionScope } from '../shared/dto/stack-execution.js';
import { isReleaseId } from '../shared/release-reading.js';
import { validReleaseConsumer } from '../shared/release-consumer.js';
import type { NodeStackStop } from './node-stack-stop.js';
import { prepareStoppedInstallations, type ApplicationAllocation, type StoppedInstallations } from './recipient-installations.js';
import { installationFence } from './retired-tree.js';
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
  /** Original controller archive audit, only when revisiting on a later launch. */
  previous?: { review: string; successor: string };
}

type Directory = { device: string; inode: string };
type Publication = { peer: string; rootId: string; release: string; digest: string; installations?: StoppedInstallations;
  directory: Directory; artifacts: Directory; retired?: string; successor?: string; decision?: string; acknowledgement?: string };
const hash = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const digest = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const uuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(v);
const directory = (file: string, pin: Directory) => {
  const s = fs.lstatSync(file, { bigint: true });
  return s.isDirectory() && s.dev.toString() === pin.device && s.ino.toString() === pin.inode;
};

export async function retainRecipientArchive(notice: ArchiveNotice, store: DaemonStateStore, execution: OrchestratorControl,
  confirmOwner: () => Promise<void>,
  guard: (root: string, release: string) => { peer: string; registration: string; runtime: StackExecutionScope;
    stopped: ReturnType<NodeStackStop['archiveStop']> }, allocationEvidence?: ApplicationAllocation) {
  const { event, upload, rollback, apps, stop, definition, revision, previous } = notice;
  const scope = stackExecutionKey(event), token = recoveryState.token();
  if (Object.keys(notice).sort().join(',') !== 'apps,definition,digest,event,' + (previous ? 'previous,' : '') + 'revision,rollback,stop,upload' ||
      (previous && (Object.keys(previous).sort().join(',') !== 'review,successor' || !digest(previous.review) ||
        !isReleaseId(previous.successor) || previous.review === event.review || previous.successor === event.release)) ||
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
  if (!grant || !isReleaseId(grant.release) || grant.digest !== notice.digest ||
      [event.release, rollback, previous?.successor].includes(grant.release) || grant.digest === event.manifestSha256) return false;
  const retired = grant.retired !== undefined;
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
  // Keep one bounded receipt on the original upload. Bind the first audited
  // publication even when the first successful notification arrives later.
  const decision = () => hash([event.review, event.release, event.manifestSha256, stop, definition, revision, runningRevision,
    rollback, prior.manifestSha256, apps.map(a => [a.handle, a.generation, a.pid])]);
  const acknowledgement = (review: string, successor: string, outcome: string) => hash([
    'recipient-archive-v1', upload, grant.peer, grant.rootId, grant.release, grant.digest,
    grant.directory.device, grant.directory.inode, grant.artifacts.device, grant.artifacts.inode,
    scope, runtime, before.registration, previous?.review ?? event.review, previous?.successor ?? event.release,
    review, successor, outcome,
  ]);
  if (grant.retired !== undefined) {
    if (!digest(grant.retired) || !grant.successor || !isReleaseId(grant.successor) || !grant.decision || !digest(grant.decision) ||
        grant.acknowledgement !== acknowledgement(grant.retired, grant.successor, grant.decision)) return false;
  } else if (grant.successor !== undefined || grant.decision !== undefined || grant.acknowledgement !== undefined) return false;
  const candidate = { id: grant.release, digest: grant.digest };
  const checked = <T>(action: () => T) => {
    if (db.inTransaction) return undefined;
    return db.transaction(() => {
      if (!recoveryState.unchanged(token) || process.env['OMNITRON_RELEASES_DIR'] !== undefined || root !== releasesRoot() ||
          !isDeepStrictEqual(owner(), before) || !isDeepStrictEqual(grant, read()) || !live() ||
          !directory(dir, grant.directory) || !directory(path.join(dir, retired ? retiredArtifacts : 'artifacts'), grant.artifacts) ||
          db.prepare("SELECT 1 FROM state_kv WHERE key GLOB 'files:upload:*' OR key GLOB 'files:archive:*' LIMIT 1").get() ||
          !unreferencedArchive(db, event, candidate)) return undefined;
      if (retired && (fs.lstatSync(path.join(dir, 'artifacts'), { throwIfNoEntry: false }) ||
          fs.readdirSync(path.join(dir, retiredArtifacts)).length)) return undefined;
      return action();
    }).immediate();
  };
  const protectedIds = async () => {
    const run = await execution.inspectStackExecution(before.runtime);
    runningRevision ??= run.revision;
    await confirmOwner();
    if (run.phase !== 'running' || stackExecutionKey(run) !== runtime ||
        !Number.isSafeInteger(run.revision) || run.revision <= revision || run.revision !== runningRevision ||
        run.apps.length !== apps.length ||
        !apps.every(a => run.apps.some(m => m.name === a.handle && m.generation === a.generation)) || !live())
      throw Error('Launch confirmation changed');
    return [rollback];
  };
  let detach: Awaited<ReturnType<typeof prepareStoppedInstallations>>;
  let cleanup: Array<() => Promise<void>> | undefined;
  await retainConfirmedRelease(event, root, {
    rollback: { id: prior.id, digest: prior.manifestSha256 },
    protectedIds,
    async inspectInstallations(item) {
      if (!allocationEvidence || !grant.installations || !isDeepStrictEqual(item, candidate)) return;
      try {
        detach = await prepareStoppedInstallations(key, grant, { ...event, operationId: stop, revision }, allocationEvidence);
      } catch { /* A missing or changed launch tree is not a grant to remove it. */ }
    },
    withOwnership: (item, action, phase) => {
      if (retired || !isDeepStrictEqual(item, candidate)) return undefined;
      const commit = (locked: boolean) => checked(() => {
        const result = action();
        if (phase === 'retire') {
          const outcome = decision();
          if (locked && detach && grant.installations) {
            try {
              const folders = grant.installations.apps.map(app => app.directory);
              const other = db.prepare(`SELECT 1 FROM state_kv WHERE key <> ? AND
                ((key GLOB 'files:release-ack:*' AND instr(value, ?)) OR
                ${folders.map(() => 'instr(value, ?)').join(' OR ')}) LIMIT 1`).get(key, grant.digest, ...folders);
              if (!other) cleanup = detach();
            } catch { /* Preserve uncertain files without undoing archive retirement. */ }
          }
          store.kvSetSync(key, { ...grant, retired: event.review, successor: event.release, decision: outcome,
            ...(grant.installations && { applicationRetention: cleanup ? 'detached' : 'deferred' }),
            acknowledgement: acknowledgement(event.review, event.release, outcome) });
          archived = true;
        }
        return result;
      });
      if (phase === 'retire' && detach) {
        let entered = false;
        try { return installationFence(() => { entered = true; return commit(true); }); }
        catch (error) {
          if (entered) throw error;
          // An inaccessible/busy administrative lock can only defer tree cleanup.
        }
      }
      return commit(false);
    },
    async revisit(entries, eligible) {
      // The tombstone never reaches retire(). An exact replay must still
      // describe its launch. A later launch proves its own live allocation
      // and supplies the original publication identity from the audit.
      if (!retired || !entries.some(item => isDeepStrictEqual(item, candidate))) return;
      if ((!previous || event.review === grant.retired || event.release === grant.successor) && grant.decision !== decision()) return;
      if ((await loadRelease(rollback, root)).manifestSha256 !== prior.manifestSha256) return;
      const protect = await protectedIds();
      if (eligible(candidate, protect)) archived = checked(() => true) === true;
    },
    record: async () => { /* The recipient's receipt is committed under its state writer. */ },
  });
  // No archive replay reaches this branch. Only the caller that detached the
  // exact directories can free their contents, after the durable state commit.
  if (archived && cleanup) for (const remove of cleanup) {
    try { await remove(); } catch { /* Leave any unverified remainder outside the launch namespace. */ }
  }
  return archived;
}
