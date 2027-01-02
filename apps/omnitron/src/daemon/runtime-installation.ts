import fs from 'node:fs/promises';
import { constants, lstatSync, statSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { openSqliteDatabase } from '@omnitron-dev/titan-database/sqlite';
import { compareProcessLifetimes, readHostBootIdentity, readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { OMNITRON_HOME } from '../config/defaults.js';
import { inspectRuntimeArtifact, readRuntimeManifest, verifyRuntimeArtifact } from '../shared/runtime-artifact.js';
import type { ReceiverCompletionCommand } from '../shared/dto/receiver-completion.js';
import { RuntimeCopyRefused, runtimeReserveBytes } from '../shared/runtime-space.js';
import type { DaemonStateStore } from './daemon-state-store.service.js';
import type { BackendArtifact } from './backend-candidate.js';
import { RuntimeObservationPending } from './runtime-observation.js';
import { publishRuntimeTree } from './runtime-publication.js';
import { copyRuntimeTree } from './runtime-copy.js';

export interface RuntimeSelection {
  protocol: 1;
  revision: number;
  current: string;
  previous: string | null;
  /** A management-capable release remains available even after rollback to a legacy backend. */
  bootstrap: string | null;
  selectedAt: string;
}

/** A control-client command is not a verified backend artifact or an owner-start admission. */
export interface InstalledRuntimeCli {
  runtimeHash: string;
  execPath: string;
  cliEntry: string;
}

interface InstallationLease { token: string; pid: number; acquiredAt: string; stageFence?: { scope: string; lifetime: string } }
export interface AbandonedInstallation {
  protocol: 1; bootId: string; uid: number; instanceSha256: string; database: string;
  pid: number; acquiredAt: string; leaseSha256: string; selection: RuntimeSelection;
}
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
export interface ReviewedRecoveryHold {
  planId: string;
  planFile: string;
  /** Stable supervisor transition intent digest, not mutable plan-file bytes. */
  planSha256: string;
  phase: 'held' | 'applying' | 'unconfirmed';
  /** Planned controller, durable before any uncommitted ticket is cancelled. */
  controllerId?: string;
  checkpoint?: string;
}
export interface RuntimeActivation {
  candidate: string; previous: string; checkpoint: string; startedAt: string;
  reviewedRecovery?: ReviewedRecoveryHold;
}
export interface ColdRecoveryDecision {
  review: string;
  planId: string;
  acceptedAt: string;
  epoch: number;
  previousCertifiedAt: string | null;
  receiptAt: string;
  historicalState: 'unverified';
  source: 'current-local-registration-and-lifecycle';
}
export interface CertifiedSourceDecision {
  source: 'certified-resident-owner';
  planId: string;
  review: string;
  acceptedAt: string;
  epoch: number;
  ownerPid: number;
  checkpoint: string;
}
const HASH = /^[a-f0-9]{64}$/;
const installerToken = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

async function requireInstallationSpace(directory: string, copy?: { artifact: string; estimate(blockSize: bigint): bigint }) {
  const { bsize, blocks, bavail } = await fs.statfs(directory, { bigint: true });
  if (bsize <= 0n || blocks <= 0n || bavail < 0n || bavail > blocks)
    throw Error('Cannot determine available runtime installation space on ' + directory);
  const reserve = BigInt(runtimeReserveBytes(Number(blocks * bsize)));
  const required = reserve + (copy?.estimate(bsize) ?? 0n);
  if (bavail * bsize < required) {
    const message = `Insufficient runtime installation space on ${directory} before ${copy ? 'copy' : 'publication'}: ` +
      `${bavail * bsize} bytes available, ${required} required including ${reserve} reserved`;
    throw copy ? new RuntimeCopyRefused(copy.artifact, message) : Error(message);
  }
}

async function executableDigest(file: string): Promise<string> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 })) hash.update(chunk);
    return hash.digest('hex');
  } finally { await handle.close(); }
}

/** Only the selected executable can supply a local clone when the sealed build lives on another volume. */
async function stageSelectedNode(source: string, currentRoot: string, staging: string): Promise<boolean> {
  const incoming = await fs.lstat(source);
  const volume = (await fs.stat(path.dirname(staging))).dev;
  if (!incoming.isFile() || incoming.dev === volume || incoming.nlink !== 1 || (incoming.mode & 0o222) !== 0) return false;
  const local = path.join(currentRoot, 'node');
  let current;
  try {
    if (!(await fs.lstat(currentRoot)).isDirectory()) return false;
    current = await fs.lstat(local);
    if (!current.isFile() || current.dev !== volume || current.nlink !== 1 || current.uid !== incoming.uid ||
        current.mode !== incoming.mode || current.size !== incoming.size ||
        await executableDigest(local) !== await executableDigest(source)) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  // Darwin libuv rejects COPYFILE_FICLONE_FORCE with ENOSYS. Native cp -c requests
  // clonefile and falls back to a full copy, already budgeted before staging.
  const { releaseCommand } = await import('@xec-sh/ops/release');
  await fs.mkdir(staging, { mode: 0o700 });
  const target = path.join(staging, 'node');
  await releaseCommand(staging, '/bin/cp', ['-cn', local, target], { envMode: 'replace', env: { PATH: '/usr/bin:/bin' } });
  const copy = await fs.lstat(target);
  if (!copy.isFile() || copy.dev !== volume || copy.ino === current.ino || copy.nlink !== 1 || copy.mode !== incoming.mode)
    throw Error('Expected an independent staged Node executable');
  return true;
}

const loadWriter = () => Promise.all([import('./daemon-state-store.service.js'), import('@omnitron-dev/titan/module/logger')]);
const loadPidManager = () => import('./pid-manager.js');

/** Shared refusal for commands that cannot supersede a reviewed attempt. */
export async function assertOrdinaryRecoveryAllowed(activation: RuntimeActivation | null | undefined): Promise<void> {
  const hold = activation?.reviewedRecovery;
  if (!activation || !hold) return;
  const { DomainError } = await import('@omnitron-dev/titan/errors');
  throw new DomainError({ domainCode: 'REVIEWED_RECOVERY_HELD',
    message: `Recovery is held for reviewed plan ${hold.planId} (${hold.phase}). Inspect it with omnitron backend installation${hold.phase === 'unconfirmed' && hold.checkpoint ? ' --recovery' : ''}.`,
    details: { plan: hold.planFile, phase: hold.phase, originalCheckpoint: activation.checkpoint, admittedCheckpoint: hold.checkpoint ?? null } });
}

async function privateDirectory(directory: string, create: boolean): Promise<void> {
  if (create) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())) {
    throw new Error(`Runtime directory must be private and owned by this user: ${directory}`);
  }
}

/** One local, transactional startup selector, independent of PostgreSQL and the running daemon. */
export class RuntimeInstallation {
  readonly directory: string;
  readonly releases: string;
  private writer?: DaemonStateStore;
  private lease: InstallationLease | null = null;
  private verifiedArtifacts: Map<string, BackendArtifact> | null = null;
  private verificationFailed = false;
  private static startupLease: { home: string; token: string } | null = null;
  private inspection?: ReturnType<typeof openSqliteDatabase>;

  private constructor(readonly home: string) {
    this.directory = path.join(home, 'runtime');
    this.releases = path.join(this.directory, 'releases');
  }

  private get store(): DaemonStateStore {
    if (!this.writer) throw new Error('Runtime registry is not open for writing');
    return this.writer;
  }

  /** Resolve from the actual importers while the administrative process may still traverse its sealed release. */
  static async preloadExclusive(): Promise<void> {
    await Promise.all([loadWriter(), loadPidManager()]);
    openSqliteDatabase(':memory:').close();
  }

  static async open(home = OMNITRON_HOME, options: { existing?: boolean; readOnly?: boolean } = {}): Promise<RuntimeInstallation | null> {
    if (!path.isAbsolute(home)) throw new Error('Runtime installation requires an absolute instance directory');
    const installation = new RuntimeInstallation(path.resolve(home));
    const database = path.join(installation.directory, 'state.db');
    if (options.existing || options.readOnly) {
      try { await fs.lstat(database); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    }
    await privateDirectory(installation.directory, !options.readOnly);
    await privateDirectory(installation.releases, !options.readOnly);
    // Do not follow an operator-supplied database link, including SQLite sidecars.
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try {
        const stat = await fs.lstat(database + suffix);
        if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 ||
            (process.getuid && stat.uid !== process.getuid())) throw new Error('Runtime registry must be a private regular file');
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    if (options.readOnly) installation.inspection = openSqliteDatabase(database, { readonly: true, fileMustExist: true });
    else {
      const [{ DaemonStateStore: Store }, { createNullLogger }] = await loadWriter();
      installation.writer = new Store(createNullLogger(), database);
      installation.store.initSync().pragma('synchronous = FULL');
    }
    return installation;
  }

  /** No schema initialization or writer lease. SQLite may coordinate readers through WAL/SHM sidecars. */
  static openReadOnly(home = OMNITRON_HOME): Promise<RuntimeInstallation | null> {
    return RuntimeInstallation.open(home, { readOnly: true });
  }

  /** Completion inspections require the original unpacked input indefinitely,
   * even after publication. Never reclaim one on controller evidence alone. */
  assertOrdinaryReceiver(id: string): void {
    if (!this.inspection || this.settledSelection({ allowEmpty: true }) ||
        this.inspection.prepare('SELECT 1 FROM state_kv WHERE key = ?').get('runtime.receiver-completion:' + id))
      throw Error('Unsettled receiver or retained completion source');
  }

  /** Retire an ordinary dead installer by exact review. Fleet fences and activations have their own recovery protocols. */
  recoverAbandonedInstallation(review?: string) {
    if (review !== undefined && (!HASH.test(review) || this.inspection)) throw Error('A writable registry and full installation review are required');
    const db = this.inspection ?? this.store.initSync();
    const key = 'runtime.interrupted-installation:' + review;
    const reconcile = db.transaction(() => {
      if (review) {
        const prior = this.read<{ evidence: AbandonedInstallation; raw: string; updatedAt: string; retiredAt: string }>(key);
        if (prior) {
          if (sha256(JSON.stringify(prior.evidence)) !== review || sha256(JSON.stringify([prior.raw, prior.updatedAt])) !== prior.evidence.leaseSha256 ||
              !Number.isFinite(Date.parse(prior.retiredAt))) throw Error('Invalid retained installation recovery');
          return { state: 'retired' as const, review, evidence: prior.evidence, retiredAt: prior.retiredAt };
        }
      }
      if (this.activation()) throw Error('Recover the pending runtime activation before reviewing an installation lease');
      const row = db.prepare("SELECT value, updated_at FROM state_kv WHERE key = 'runtime.lease'").get() as { value: string; updated_at: string } | undefined;
      if (!row) throw Error('No installation lease is present for this review');
      const lease: InstallationLease = JSON.parse(row.value);
      if (!lease || Object.keys(lease).sort().join(',') !== 'acquiredAt,pid,token' || !Number.isSafeInteger(lease.pid) || lease.pid < 1 ||
          typeof lease.token !== 'string' || !installerToken.test(lease.token) ||
          typeof lease.acquiredAt !== 'string' || !Number.isFinite(Date.parse(lease.acquiredAt))) throw Error('Expected an ordinary installation lease');
      if (readProcessLifetime(lease.pid).state !== 'dead') throw Error('The installation holder is still live or unverifiable');
      const selection = this.selection();
      if (!selection) throw Error('No installed runtime is selected');
      const database = statSync(path.join(this.directory, 'state.db'), { bigint: true });
      const evidence: AbandonedInstallation = { protocol: 1, bootId: readHostBootIdentity(), uid: process.getuid!(), instanceSha256: sha256(this.home),
        database: database.dev + ':' + database.ino, pid: lease.pid, acquiredAt: lease.acquiredAt,
        leaseSha256: sha256(JSON.stringify([row.value, row.updated_at])), selection };
      const digest = sha256(JSON.stringify(evidence));
      if (!review) return { state: 'reviewed' as const, review: digest, evidence };
      if (digest !== review) throw Error('The installation lease or its reviewed instance changed');
      const retiredAt = new Date().toISOString();
      this.store.kvSetSync(key, { evidence, raw: row.value, updatedAt: row.updated_at, retiredAt });
      if (db.prepare("DELETE FROM state_kv WHERE key = 'runtime.lease' AND value = ? AND updated_at = ?").run(row.value, row.updated_at).changes !== 1)
        throw Error('The reviewed installation lease changed before retirement');
      return { state: 'retired' as const, review, evidence, retiredAt };
    });
    return review ? reconcile.immediate() : reconcile.deferred();
  }

  /** A receipt proves retirement of one ordinary installer, never of a
   * published release. Derive its private staging name only from that row. */
  interruptedCopy(expected: RuntimeSelection) {
    if (this.activation() || !isDeepStrictEqual(this.selection(), expected) || this.read('runtime.lease'))
      throw Error('Unsettled runtime during duplicate inspection');
    const db = this.inspection ?? this.store.initSync();
    const prefix = 'runtime.interrupted-installation:';
    const keys = db.prepare('SELECT key FROM state_kv WHERE key GLOB ? ORDER BY key LIMIT 64')
      .all(prefix + '*') as Array<{ key: string }>;
    for (const { key } of keys) {
      const review = key.slice(prefix.length);
      const prior = this.read<{ evidence: AbandonedInstallation; raw: string; updatedAt: string; retiredAt: string }>(key);
      if (!prior || !HASH.test(review) || sha256(JSON.stringify(prior.evidence)) !== review ||
          sha256(JSON.stringify([prior.raw, prior.updatedAt])) !== prior.evidence.leaseSha256)
        throw Error('Invalid prior installer receipt');
      const lease: InstallationLease = JSON.parse(prior.raw);
      const e = prior.evidence;
      const retired = Date.parse(prior.retiredAt);
      if (!lease || Object.keys(lease).sort().join(',') !== 'acquiredAt,pid,token' ||
          typeof lease.token !== 'string' || !installerToken.test(lease.token) ||
          !Number.isSafeInteger(lease.pid) || lease.pid < 1 || lease.pid !== e.pid ||
          lease.acquiredAt !== e.acquiredAt || !(Date.parse(e.acquiredAt) <= retired) ||
          e.protocol !== 1 || e.uid !== process.getuid?.() || e.instanceSha256 !== sha256(this.home))
        throw Error('Unconfirmed prior installer identity');
      if (e.selection.current !== expected.previous || e.selection.revision + 1 !== expected.revision ||
          !(retired < Date.parse(expected.selectedAt))) continue;
      const directory = path.join(this.releases, '.install-' + lease.token);
      const stat = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
      if (!stat) continue;
      const database = statSync(path.join(this.directory, 'state.db'), { bigint: true });
      if (!stat.isDirectory() || e.database !== database.dev + ':' + database.ino || e.bootId !== readHostBootIdentity() ||
          readProcessLifetime(e.pid).state !== 'dead' || stat.ctimeNs < BigInt(Date.parse(e.acquiredAt)) * 1_000_000n)
        throw Error('Changed prior installation identity');
      return { review, directory, retired };
    }
    return null;
  }

  /** Fence a short synchronous batch against lease acquisition and selection.
   * Never replace a dead lease or leave a new durable one if cleanup dies. */
  withInterruptedCopy(expected: RuntimeSelection, review: string, remove: () => void): void {
    this.store.initSync().transaction(() => {
      if (!HASH.test(review) || this.interruptedCopy(expected)?.review !== review)
        throw Error('Different interrupted installer');
      remove();
    }).immediate();
  }

  /** Serialize only the retirement rename. A long-lived cleanup lease must
   * neither replace an abandoned installer nor strand startup after SIGKILL. */
  withSupersededRuntime(expected: RuntimeSelection, artifact: string, retire: () => void): void {
    this.store.initSync().transaction(() => {
      if (!HASH.test(artifact) || !expected.bootstrap || !expected.previous ||
          [expected.bootstrap, expected.previous, expected.current].includes(artifact) ||
          this.activation() || this.read('runtime.lease') || !isDeepStrictEqual(this.selection(), expected))
        throw Error('Unsettled or retained runtime selection');
      retire();
    }).immediate();
  }

  private read<T extends object>(key: string): T | null {
    const row = (this.inspection ?? this.store.initSync()).prepare('SELECT value FROM state_kv WHERE key = ?').get(key) as { value: string } | undefined;
    // Invalid state is never interpreted as an empty installation.
    if (!row) return null;
    const value: unknown = JSON.parse(row.value);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid runtime registry record: ' + key);
    return value as T;
  }

  selection(): RuntimeSelection | null {
    const value = this.read<RuntimeSelection>('runtime.selection');
    if (!value) return null;
    if (value.protocol !== 1 || !Number.isSafeInteger(value.revision) || value.revision < 1 ||
        !HASH.test(value.current) || (value.bootstrap !== null && !HASH.test(value.bootstrap)) ||
        (value.previous !== null && !HASH.test(value.previous)) || !Number.isFinite(Date.parse(value.selectedAt))) {
      throw new Error('Invalid runtime selection; cold start is refused');
    }
    return value;
  }

  releasePath(id: string): string {
    if (!HASH.test(id)) throw new Error('A complete runtime SHA-256 is required');
    return path.join(this.releases, id);
  }

  activation(): RuntimeActivation | null {
    const value = this.read<RuntimeActivation>('runtime.activation');
    if (value && (!HASH.test(value.candidate) || !HASH.test(value.previous) ||
        typeof value.checkpoint !== 'string' || !path.isAbsolute(value.checkpoint) || !Number.isFinite(Date.parse(value.startedAt)))) {
      throw new Error('Invalid runtime activation journal; automatic startup is refused');
    }
    const hold = value?.reviewedRecovery;
    if (hold !== undefined && (!hold || !/^[a-f0-9-]{36}$/.test(hold.planId) || !HASH.test(hold.planSha256) ||
        hold.planFile !== path.join(this.directory, `supervisor-transition-${hold.planId}.json`) ||
        !['held', 'applying', 'unconfirmed'].includes(hold.phase) ||
        (hold.controllerId !== undefined && (hold.phase === 'held' || !/^[0-9a-f-]{36}$/.test(hold.controllerId))) ||
        (hold.checkpoint !== undefined && !path.isAbsolute(hold.checkpoint)))) {
      throw new Error('Invalid reviewed recovery hold; automatic startup is refused');
    }
    return value;
  }

  /** Approved native transition pins its reviewed intent before stopping the old guardian. */
  holdReviewedRecovery(expectedActivation: RuntimeActivation, expectedSelection: RuntimeSelection,
    plan: Pick<ReviewedRecoveryHold, 'planId' | 'planFile' | 'planSha256'>): void {
    if (!this.lease || expectedActivation.reviewedRecovery || !/^[a-f0-9-]{36}$/.test(plan.planId) ||
        !HASH.test(plan.planSha256) || plan.planFile !== path.join(this.directory, `supervisor-transition-${plan.planId}.json`)) {
      throw new Error('Reviewed recovery requires a leased, validated native transition');
    }
    this.store.initSync().transaction(() => {
      const actual = this.activation();
      if (!actual || JSON.stringify(this.selection()) !== JSON.stringify(expectedSelection)) throw Error('Runtime selection changed before reviewed recovery');
      const { reviewedRecovery, ...original } = actual;
      if (JSON.stringify(original) !== JSON.stringify(expectedActivation)) throw Error('Runtime activation changed before reviewed recovery');
      if (reviewedRecovery) {
        if (reviewedRecovery.phase === 'held' && reviewedRecovery.planId === plan.planId &&
            reviewedRecovery.planFile === plan.planFile && reviewedRecovery.planSha256 === plan.planSha256) return;
        throw Error('Another reviewed recovery already owns the runtime activation');
      }
      this.store.kvSetSync('runtime.activation', { ...original, reviewedRecovery: { ...plan, phase: 'held' } });
    }).immediate();
  }

  /** A failed or interrupted attempt stays held; it can never become an automatic retry. */
  advanceReviewedRecovery(expected: ReviewedRecoveryHold, next: { phase: 'applying' | 'unconfirmed'; checkpoint?: string; controllerId?: string }): ReviewedRecoveryHold {
    if (!this.lease || (next.checkpoint !== undefined && !path.isAbsolute(next.checkpoint)) ||
        (next.controllerId !== undefined && (expected.phase !== 'held' || !/^[0-9a-f-]{36}$/.test(next.controllerId))) ||
        (expected.checkpoint !== undefined && next.checkpoint !== undefined && expected.checkpoint !== next.checkpoint) ||
        !(expected.phase === 'held' && next.phase === 'applying' || expected.phase === 'applying' && ['applying', 'unconfirmed'].includes(next.phase))) {
      throw Error('Invalid reviewed recovery transition');
    }
    return this.store.initSync().transaction(() => {
      const activation = this.activation();
      if (!activation || JSON.stringify(activation.reviewedRecovery) !== JSON.stringify(expected)) throw Error('Reviewed recovery hold changed');
      const hold = { ...expected, ...next };
      this.store.kvSetSync('runtime.activation', { ...activation, reviewedRecovery: hold });
      return hold;
    }).immediate();
  }

  beginActivation(candidate: string, previous: string, checkpoint: string): void {
    if (!this.lease || !HASH.test(candidate) || !HASH.test(previous) || !path.isAbsolute(checkpoint)) {
      throw new Error('A leased activation and validated release identities are required');
    }
    if (this.activation()) throw new Error('A runtime activation is unfinished; inspect its checkpoint before another upgrade');
    this.store.kvSetSync('runtime.activation', { candidate, previous, checkpoint, startedAt: new Date().toISOString() });
  }

  abortActivation(): void {
    if (!this.lease) throw new Error('Aborting activation requires the installation lease');
    if (this.activation()?.reviewedRecovery) throw Error('Reviewed recovery cannot be discarded by ordinary activation rollback');
    this.store.kvDeleteSync('runtime.activation');
  }

  coldRecoveryDecision(review: string): ColdRecoveryDecision | null {
    if (!HASH.test(review)) throw Error('A complete current-state review SHA-256 is required');
    return this.read<{ decision: ColdRecoveryDecision }>('runtime.recovery-history.' + review)?.decision ?? null;
  }

  /** Only called with a clean, natively stopped owner and the installation lease. */
  settleColdRecovery(activation: RuntimeActivation, selection: RuntimeSelection, decision: ColdRecoveryDecision, evidence: object): void {
    const held = activation.reviewedRecovery;
    if (!this.lease || !HASH.test(decision.review) || !held?.checkpoint || held.phase !== 'unconfirmed' ||
        decision.planId !== held.planId || selection.current !== activation.previous)
      throw Error('Cold recovery requires the exact unconfirmed activation and its previous selection');
    const db = this.store.initSync();
    db.transaction(() => {
      if (!isDeepStrictEqual(this.activation(), activation) || !isDeepStrictEqual(this.selection(), selection))
        throw Error('Runtime selection or held activation changed before cold recovery');
      // The write-once history and removal of the hold commit together. Keep the rollback runtime selected.
      db.prepare('INSERT INTO state_kv (key, value, updated_at) VALUES (?, ?, ?)')
        .run('runtime.recovery-history.' + decision.review, JSON.stringify({ decision, activation, selection, evidence }), decision.acceptedAt);
      this.store.kvDeleteSync('runtime.activation');
    }).immediate();
  }

  /** Supersede an unconfirmed attempt only with another recovery of the
   * selected release. The guardian must never observe a gap without an
   * activation, or a change of selection. The earlier failure is immutable. */
  continueCertifiedSource(activation: RuntimeActivation, selection: RuntimeSelection,
    decision: CertifiedSourceDecision, evidence: object): void {
    const hold = activation.reviewedRecovery;
    if (!this.lease || !hold?.checkpoint || hold.phase !== 'unconfirmed' || !hold.controllerId ||
        hold.planId !== decision.planId || !HASH.test(decision.review) ||
        decision.source !== 'certified-resident-owner' || selection.current !== activation.previous ||
        decision.checkpoint === hold.checkpoint || decision.checkpoint === activation.checkpoint ||
        path.dirname(decision.checkpoint) !== path.dirname(activation.checkpoint) ||
        !/^source-[a-f0-9-]{36}\.json$/.test(path.basename(decision.checkpoint)))
      throw Error('Certified continuation requires a fresh checkpoint and the exact held source');
    const db = this.store.initSync();
    db.transaction(() => {
      if (!isDeepStrictEqual(this.activation(), activation) || !isDeepStrictEqual(this.selection(), selection))
        throw Error('Held source or selection changed during certified continuation');
      db.prepare('INSERT INTO state_kv (key, value, updated_at) VALUES (?, ?, ?)')
        .run('runtime.recovery-history.' + decision.review, JSON.stringify({ decision, activation, selection, evidence }), decision.acceptedAt);
      const continuation: RuntimeActivation = { candidate: activation.previous, previous: activation.previous,
        checkpoint: decision.checkpoint, startedAt: decision.acceptedAt };
      this.store.kvSetSync('runtime.activation', continuation);
    }).immediate();
  }

  async artifact(id: string): Promise<BackendArtifact> {
    const root = this.releasePath(id), operation = this.verifiedArtifacts;
    if (operation && this.verificationFailed) throw new Error('Runtime inspection failed; begin a new operation');
    try {
      const stat = await fs.lstat(root);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Installed runtime cannot be a symbolic link');
      const prior = operation?.get(id);
      const { checkBackendCandidate, assertBackendArtifactUnchanged } = await import('./backend-candidate.js');
      const artifact = prior ?? await checkBackendCandidate(path.join(root, 'packages/0/dist'), undefined, id);
      if (prior) await assertBackendArtifactUnchanged(prior);
      if (artifact.runtimeHash !== id) throw new Error('Installed runtime content does not match its identity');
      if (operation && operation !== this.verifiedArtifacts) throw new Error('Runtime inspection ended before verification completed');
      operation?.set(id, artifact);
      return artifact;
    } catch (error) {
      if (operation && operation === this.verifiedArtifacts) {
        this.verificationFailed = true;
        operation.clear();
      }
      throw error;
    }
  }

  /**
   * CLI bootstrap has already executed as this user. Its trust boundary is the private installation
   * admitted by install/select, not a fresh defense against that same user's code modifications.
   * Backend starts and transitions still use artifact() and its complete content/capability checks.
   */
  async controlClient(purpose: 'control' | 'management'): Promise<InstalledRuntimeCli | null> {
    if (!this.inspection) throw new Error('Control-client resolution requires a read-only installation');
    const state = () => this.inspection!.transaction(() => ({ selection: this.selection(), activation: this.activation() })).deferred();
    const initial = state(), selection = initial.selection;
    if (!selection) return null;
    const checked = new Map<string, BigIntStats>();
    const boundary = async (file: string, kind: 'file' | 'directory'): Promise<void> => {
      const stat = await fs.lstat(file, { bigint: true });
      if (stat.isSymbolicLink() || (kind === 'file' ? !stat.isFile() : !stat.isDirectory()) ||
          (stat.mode & 0o022n) !== 0n || (process.getuid && stat.uid !== BigInt(process.getuid())))
        throw new Error(`Installed CLI ${kind} must be owned, regular and not writable by other users: ${file}`);
      checked.set(file, stat);
    };
    const command = async (id: string): Promise<InstalledRuntimeCli> => {
      const root = this.releasePath(id);
      for (const relative of ['', 'packages', 'packages/0', 'packages/0/dist', 'packages/0/dist/cli'])
        await boundary(path.join(root, relative), 'directory');
      if (await fs.realpath(root) !== root) throw new Error('Installed CLI runtime path must not contain symbolic links');
      await boundary(path.join(root, 'RUNTIME.json'), 'file');
      const manifest = await readRuntimeManifest(root);
      if (manifest.sha256 !== id || manifest.platform !== process.platform || manifest.arch !== process.arch)
        throw new Error('Installed CLI manifest does not match its admitted selection or host');
      const execPath = path.join(root, 'node'), cliEntry = path.join(root, 'packages/0/dist/cli/omnitron.js');
      await boundary(execPath, 'file'); await fs.access(execPath, constants.X_OK);
      await boundary(cliEntry, 'file');
      return { runtimeHash: id, execPath, cliEntry };
    };
    let result = await command(initial.activation ? selection.bootstrap ?? selection.current : selection.current);
    if (!initial.activation && purpose === 'management' && selection.bootstrap) {
      try { await boundary(path.join(path.dirname(result.cliEntry), 'installed.js'), 'file'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        result = await command(selection.bootstrap);
      }
    }
    // Reject selector or boundary replacement during resolution. This is not a dependency-byte proof.
    for (const [file, before] of checked) {
      const after = await fs.lstat(file, { bigint: true });
      if ((['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeNs', 'ctimeNs'] as const)
        .some(key => before[key] !== after[key]))
        throw new Error('Installed CLI boundary changed during resolution');
    }
    if (!isDeepStrictEqual(initial, state())) throw new Error('Runtime selection changed during CLI resolution; retry the command');
    return Object.freeze(result);
  }

  /** Read-only callers explicitly bound the lifetime of their verified filesystem snapshots. */
  async inspect<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.inspection || this.verifiedArtifacts) throw new Error('Runtime inspection is unavailable or already active');
    this.verifiedArtifacts = new Map();
    this.verificationFailed = false;
    try { return await operation(); }
    finally { this.verifiedArtifacts = null; this.verificationFailed = false; }
  }

  /** A passive observer cannot recover an abandoned lease or imply that a pending activation is settled. */
  settledSelection(): RuntimeSelection;
  settledSelection(options: { allowEmpty: true }): RuntimeSelection | null;
  settledSelection(options?: { allowEmpty: true }): RuntimeSelection | null {
    const db = this.inspection ?? this.store.initSync();
    const read = () => {
      if (db.prepare("SELECT 1 FROM state_kv WHERE key = 'runtime.activation'").get())
        throw Error('The runtime registry has an unsettled activation');
      if (db.prepare("SELECT 1 FROM state_kv WHERE key = 'runtime.lease'").get()) {
        let lease: InstallationLease | null;
        try { lease = this.read<InstallationLease>('runtime.lease'); }
        catch { throw Error('The runtime registry has an unsettled invalid lease'); }
        if (!lease || !Number.isSafeInteger(lease.pid) || lease.pid <= 0 || typeof lease.token !== 'string' || !lease.token)
          throw Error('The runtime registry has an unsettled invalid lease');
        throw new RuntimeObservationPending('installation', 'The runtime registry has an unsettled lease', lease.pid);
      }
      const selection = this.selection();
      if (!selection && !options?.allowEmpty) throw Error('No runtime has been selected');
      return selection;
    };
    return db.transaction(read).deferred();
  }

  /** Read the selected runtime at boot without mistaking this process's own verified startup lease for a competing operator. */
  startupSelection(): RuntimeSelection {
    const startup = RuntimeInstallation.startupLease;
    if (!startup || startup.home !== this.home) return this.settledSelection();
    const db = this.inspection ?? this.store.initSync();
    return db.transaction(() => {
      const lease = this.read<InstallationLease>('runtime.lease');
      if (lease?.pid !== process.pid || lease.token !== startup.token || this.activation())
        throw Error('The verified runtime startup lease changed');
      const selected = this.selection();
      if (!selected) throw Error('No runtime has been selected');
      return selected;
    }).deferred();
  }

  async startSelected<T>(directory: string, start: () => Promise<T>): Promise<T> {
    return this.exclusive(async () => {
      if (this.activation()) throw Error('Runtime activation is unfinished; recover its checkpoint before starting');
      const selection = this.selection();
      if (!selection) return start();
      const root = this.releasePath(selection.current);
      if (await fs.realpath(directory) !== path.join(root, 'packages/0/dist') ||
          await fs.realpath(process.execPath) !== path.join(root, 'node')) {
        throw Error('Runtime selection changed before startup; retry through the installed launcher');
      }
      if (RuntimeInstallation.startupLease) throw Error('An installed runtime is already starting in this process');
      RuntimeInstallation.startupLease = { home: this.home, token: this.lease!.token };
      try { return await start(); } finally { RuntimeInstallation.startupLease = null; }
    });
  }

  /** Exclusive across CLI processes; SQLite releases its own write lock even after SIGKILL. */
  async exclusive<T>(operation: () => Promise<T>, options?: { stageFenceScope: string } | { passiveReceiver: true }): Promise<T> {
    if (this.inspection) throw new Error('A read-only runtime inspection cannot claim the installation lease');
    const { PidManager } = await loadPidManager();
    if (this.lease) throw new Error('Runtime operation is already in progress');
    const lease: InstallationLease = { token: randomUUID(), pid: process.pid, acquiredAt: new Date().toISOString() };
    if (options && 'stageFenceScope' in options) {
      const lifetime = readProcessLifetime(process.pid);
      if (!HASH.test(options.stageFenceScope) || lifetime.state !== 'alive') throw Error('Cannot identify the stage selection holder');
      lease.stageFence = { scope: options.stageFenceScope, lifetime: lifetime.identity };
    }
    this.store.initSync().transaction(() => {
      const previous = this.read<InstallationLease>('runtime.lease');
      if (options && this.activation()) throw Error('The runtime registry has an unsettled activation');
      if (options && 'passiveReceiver' in options && (previous || this.selection()))
        throw Error('Expected an idle passive receiver without an earlier installation lease');
      if (previous && options && 'stageFenceScope' in options) {
        if (!previous.stageFence || previous.stageFence.scope !== options.stageFenceScope || !previous.token ||
            typeof previous.stageFence.lifetime !== 'string' ||
            compareProcessLifetimes(previous.stageFence.lifetime, previous.stageFence.lifetime) !== 'same' ||
            !Number.isSafeInteger(previous.pid) || previous.pid < 1) throw Error('The runtime registry has an unrelated installation lease');
        const lifetime = readProcessLifetime(previous.pid);
        if (lifetime.state !== 'dead' && !(lifetime.state === 'alive' &&
            compareProcessLifetimes(previous.stageFence.lifetime, lifetime.identity) === 'different'))
          throw Error('An earlier stage selection holder is still live or unverifiable');
      } else if (previous && (!Number.isSafeInteger(previous.pid) || previous.pid < 1 || !previous.token || PidManager.isProcessAlive(previous.pid))) {
        throw new Error(`Another runtime operation holds the installation lease (PID ${previous.pid}); no activation performed`);
      }
      this.store.kvSetSync('runtime.lease', lease);
    }).immediate();
    this.lease = lease;
    this.verifiedArtifacts = new Map();
    this.verificationFailed = false;
    try { return await operation(); }
    finally {
      this.verifiedArtifacts = null;
      this.verificationFailed = false;
      this.store.initSync().transaction(() => {
        if (this.read<InstallationLease>('runtime.lease')?.token !== lease.token) throw new Error('Runtime lease changed unexpectedly');
        this.store.kvDeleteSync('runtime.lease');
      }).immediate();
      this.lease = null;
    }
  }

  /** The enrolled instance confirms one challenge while its actual selection lease is held. */
  confirmStageSelection(scope: string, challenge: string, selection: RuntimeSelection): void {
    if (!this.lease?.stageFence || this.lease.stageFence.scope !== scope || !HASH.test(challenge)) throw Error('Invalid stage confirmation');
    this.store.initSync().transaction(() => {
      if (this.read<InstallationLease>('runtime.lease')?.token !== this.lease!.token || this.activation() ||
          !isDeepStrictEqual(this.selection(), selection)) throw Error('Runtime selection changed before stage confirmation');
      const receipt = { scope, challenge, selection };
      const key = 'runtime.stage-fence:' + challenge;
      const stored = this.store.kvGetSync<typeof receipt>(key, { strict: true });
      if (stored === null) this.store.kvSetSync(key, receipt);
      else if (!isDeepStrictEqual(stored, receipt)) throw Error('Stage confirmation is bound to a different selection');
    }).immediate();
  }

  /** Copies only a prebuilt, sealed dependency closure. Never moves or rewrites a live release. */
  async install(source: string, signal?: AbortSignal): Promise<BackendArtifact> {
    if (!this.lease) throw new Error('Runtime installation requires an exclusive operation');
    signal?.throwIfAborted();
    const sourceRoot = path.resolve(source);
    if (path.dirname(sourceRoot) === this.releases) {
      // Installed directories are addressed by their pinned digest. Use the
      // same verification as cold start before running their preflight.
      return this.artifact(path.basename(sourceRoot));
    }
    const { checkBackendCandidate } = await import('./backend-candidate.js');
    const candidate = await checkBackendCandidate(path.join(source, 'packages/0/dist'));
    signal?.throwIfAborted();
    const destination = this.releasePath(candidate.runtimeHash);
    try {
      await fs.lstat(destination);
      return await this.artifact(candidate.runtimeHash);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    return this.copyCandidate(candidate, signal);
  }

  /** A separately reviewed completion never claims an existing release or
   * takes over a stale lease. Only its own durable publication can settle it. */
  async completeReceiver(c: ReceiverCompletionCommand, source: string, confirm: () => void) {
    const { receiverArtifact: artifact, selector } = c.plan;
    const destination = this.releasePath(artifact);
    const key = 'runtime.receiver-completion:' + selector.inboxId;
    const issued = { completion: c.completion, artifact, phase: 'issued' };
    const published = { ...issued, phase: 'published' };
    const passive = (expected: typeof issued | null) => {
      confirm();
      const conflict = this.inspection ? this.settledSelection({ allowEmpty: true })
        : this.selection() || this.activation() || !isDeepStrictEqual(this.read('runtime.lease'), this.lease);
      if (conflict || !isDeepStrictEqual(this.read(key), expected))
        throw Error('Unsettled or conflicting receiver completion');
    };
    const vacant = async (own?: string) => {
      const entries = await fs.readdir(this.releases);
      if (entries.some(name => name === artifact || (name.startsWith('.install-') && name !== own)))
        throw Error('Receiver slot or staging is occupied');
    };
    if (c.operation !== 'complete') {
      if (!this.inspection) throw Error('Receiver observation requires a read-only registry');
      const expected = c.operation === 'inspect' ? published : null;
      passive(expected);
      const checked = await inspectRuntimeArtifact(source, artifact);
      if (expected) await verifyRuntimeArtifact(destination, artifact);
      else {
        await requireInstallationSpace(this.releases, { artifact, estimate: checked.copyBytes });
        await vacant();
      }
      passive(expected);
      return;
    }
    await this.exclusive(async () => {
      passive(null);
      await vacant();
      const { checkBackendCandidate } = await import('./backend-candidate.js');
      const candidate = await checkBackendCandidate(path.join(source, 'packages/0/dist'), undefined, artifact);
      const record = (before: typeof issued | null, next: typeof issued) => {
        this.store.initSync().transaction(() => {
          passive(before);
          this.store.kvSetSync(key, next);
        }).immediate();
      };
      await this.copyCandidate(candidate, undefined, async staging => {
        await vacant(staging);
        if (staging) passive(issued);
        else record(null, issued);
      });
      record(issued, published);
    }, { passiveReceiver: true });
  }

  private async copyCandidate(candidate: BackendArtifact, signal?: AbortSignal, guard?: (ownStage?: string) => Promise<void>) {
    if (!this.lease) throw Error('Missing installation lease');
    const { backendCopyBytes } = await import('./backend-candidate.js');
    const destination = this.releasePath(candidate.runtimeHash);
    await requireInstallationSpace(this.releases, {
      artifact: candidate.runtimeHash, estimate: blockSize => backendCopyBytes(candidate, blockSize),
    });
    if (guard) await guard();
    const staging = path.join(this.releases, `.install-${this.lease.token}`);
    try {
      const current = process.platform === 'darwin' && this.selection()?.current;
      const stagedNode = current && await stageSelectedNode(candidate.execPath, this.releasePath(current), staging);
      await copyRuntimeTree(candidate.runtimeRoot, staging, stagedNode ? candidate.execPath : undefined, signal);
      await verifyRuntimeArtifact(staging, candidate.runtimeHash);
      signal?.throwIfAborted();
      await publishRuntimeTree(staging, destination, async () => {
        await requireInstallationSpace(this.releases);
        if (guard) await guard(path.basename(staging));
        signal?.throwIfAborted();
      });
      return await this.artifact(candidate.runtimeHash);
    } finally {
      // Only this operation's unpublished staging tree is disposable.
      await fs.rm(staging, { recursive: true, force: true });
    }
  }

  async select(id: string, expectedRevision: number, promoteManagement = false,
    reviewedRecovery?: { hold: ReviewedRecoveryHold; selection: RuntimeSelection; activation: RuntimeActivation; beforeCommit: () => Promise<void> }): Promise<RuntimeSelection> {
    if (!this.lease) throw new Error('Runtime selection requires an exclusive operation');
    if (this.activation()?.reviewedRecovery && !reviewedRecovery) throw Error('Runtime selection is held for reviewed recovery');
    const artifact = await this.artifact(id);
    await (await import('../execution/operation-journal.js')).assertOperationJournalCompatibility(this.home, artifact.directory);
    let hasLauncher = false;
    try { hasLauncher = (await fs.lstat(path.join(artifact.directory, 'cli/installed.js'))).isFile(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await reviewedRecovery?.beforeCommit();
    return this.store.initSync().transaction(() => {
      const previous = this.selection();
      if ((previous?.revision ?? 0) !== expectedRevision) throw new Error('Runtime selection changed; review the active installation before retrying');
      const activation = this.activation();
      if (reviewedRecovery) {
        const { reviewedRecovery: held, ...original } = activation ?? {};
        if (!activation || reviewedRecovery.hold.phase !== 'applying' || JSON.stringify(held) !== JSON.stringify(reviewedRecovery.hold) ||
            JSON.stringify(previous) !== JSON.stringify(reviewedRecovery.selection) || JSON.stringify(original) !== JSON.stringify(reviewedRecovery.activation) ||
            id !== activation.previous) throw Error('Reviewed recovery requires its exact held attempt before selecting the previous runtime');
      } else if (activation?.reviewedRecovery) throw Error('Runtime selection is held for reviewed recovery');
      if (activation && id !== activation.candidate && id !== activation.previous) throw new Error('The selected release does not belong to the pending activation');
      const value: RuntimeSelection = {
        protocol: 1, revision: expectedRevision + 1, current: id,
        previous: previous?.current === id ? previous.previous : previous?.current ?? null,
        bootstrap: promoteManagement && hasLauncher ? id : previous?.bootstrap ?? (hasLauncher ? id : null), selectedAt: new Date().toISOString(),
      };
      this.store.kvSetSync('runtime.selection', value);
      this.store.kvDeleteSync('runtime.activation');
      return value;
    }).immediate();
  }

  /** Publish the selected CLI; retain the independent management fallback for recovery. */
  async writeLauncher(initialBootstrap?: string): Promise<string> {
    if (!this.lease) throw new Error('Launcher installation requires an exclusive operation');
    const selection = this.selection();
    if (!selection) throw new Error('Select a runtime before installing its launcher');
    const bootstrap = selection.bootstrap ?? initialBootstrap ?? selection.current;
    const launcherEntry = async (candidate: BackendArtifact): Promise<string> => {
      const entry = path.join(candidate.directory, 'cli/installed.js'), stat = await fs.lstat(entry);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Installed launcher must be a regular file');
      return entry;
    };
    let artifact = await this.artifact(this.activation() ? bootstrap : selection.current);
    let entry: string;
    try { entry = await launcherEntry(artifact); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || artifact.runtimeHash === bootstrap) throw error;
      artifact = await this.artifact(bootstrap);
      entry = await launcherEntry(artifact);
    }
    if (!selection.bootstrap) this.store.kvSetSync('runtime.selection', { ...selection, bootstrap });
    const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
    const launcher = path.join(this.directory, 'bin/omnitron');
    const { writePrivateFile } = await import('./execution-journal.js');
    await writePrivateFile(launcher, `#!/bin/sh\nexport OMNITRON_HOME=${quote(this.home)}\nexec ${quote(artifact.execPath)} ${quote(entry)} "$@"\n`, 0o700);
    return launcher;
  }

  async close(): Promise<void> {
    if (this.inspection) this.inspection.close();
    else await this.store.dispose();
  }
}

/** Resolving a startup always revalidates Node, backend and the entire dependency closure. */
export async function selectedBackend(home = OMNITRON_HOME): Promise<BackendArtifact | null> {
  const installation = await RuntimeInstallation.open(home, { existing: true });
  if (!installation) return null;
  try {
    const activation = installation.activation();
    if (activation) throw new Error(`Runtime activation is unfinished. Inspect and recover its checkpoint before cold start: ${activation.checkpoint}`);
    const selection = installation.selection();
    if (!selection) return null;
    return await installation.artifact(selection.current);
  } finally { await installation.close(); }
}

/** Resolve an admitted private control client without performing backend startup or capability admission. */
export async function selectedControlClient(home = OMNITRON_HOME,
  purpose: 'control' | 'management' = 'control'): Promise<InstalledRuntimeCli | null> {
  const installation = await RuntimeInstallation.openReadOnly(home);
  if (!installation) return null;
  try { return await installation.controlClient(purpose); } finally { await installation.close(); }
}

/** Startup and version selection share a lease, closing the PID-file creation race. */
export async function withRuntimeStartup<T>(directory: string, start: () => Promise<T>): Promise<T> {
  const installation = await RuntimeInstallation.open(undefined, { existing: true });
  if (!installation) return start();
  try { return await installation.startSelected(directory, start); } finally { await installation.close(); }
}
