import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';

import { DEFAULT_DAEMON_CONFIG, OMNITRON_HOME } from '../config/defaults.js';
import { readSavedDaemonConfig, savedDaemonOverrides } from '../config/saved.js';
import { assertBackendMigrationsCompatible, backendSchemaScope, type BackendArtifact } from '../daemon/backend-candidate.js';
import { assertExecutionCapabilities } from '../daemon/execution-capabilities.js';
import { ExecutionJournal, writePrivateFile, writePrivateRecord } from '../daemon/execution-journal.js';
import type { ExecutionHostService } from '../daemon/execution-host.js';
import { executionDirectory } from '../daemon/execution-launcher.js';
import { initialPairAnchor, initialPairSource, supervisionIdentity, type InitialPairSource } from '../daemon/initial-docker.js';
import { assertManagedRuntime, managedJobPid, managedRuntimeFile, readManagedRuntime } from '../daemon/managed-runtime.js';
import { PidManager } from '../daemon/pid-manager.js';
import { privateControlClient } from '../daemon/private-control-client.js';
import { RuntimeInstallation, type RuntimeSelection } from '../daemon/runtime-installation.js';
import { observeRuntimeUntil, RuntimeObservationPending } from '../daemon/runtime-observation.js';
import { assertOperationJournalCompatibility } from '../execution/operation-journal.js';
import { EXECUTION_INVENTORY } from '../orchestrator/execution-contract.js';
import { expandPath } from '../shared/paths.js';
import { userPairUnits, type UserPairFence } from './user-pair-units.js';
import { readOwnedServiceBytes } from './service-record.js';
import { assertResidentServicesStopped } from './service-resident.js';
import { LAUNCHD_LABEL, SYSTEMD_UNIT, OWNER_LAUNCHD_LABEL, OWNER_SYSTEMD_UNIT } from './service-units.js';

export interface ResidentPairRequest {
  /** The independently verified host plan includes the serving generations. */
  hostReview: string;
  owner: string;
  guardian: string;
  backend: string;
  target: string;
  revision: number;
  /** The reviewed immediate predecessor when Fleet already selected the target. */
  previousBackend?: string;
}

interface PairBinding {
  owner: string;
  guardian: string;
  backend: string;
  record: string;
}

export interface ResidentPairReview {
  review: string;
  revision: number;
  from: PairBinding;
  to: PairBinding;
  active: PairBinding;
  selectionRevision: number;
}

export type ResidentUserPairReview = ResidentPairReview & { scope: 'user'; commandId?: string };

interface Receipt {
  protocol: 1;
  review: string;
  phase: 'applying' | 'publishing' | 'applied' | 'restoring' | 'returning' | 'restored';
  initial: RuntimeSelection;
  selection: RuntimeSelection;
  record: string;
  units?: { count: number; apply: string; restore?: string };
  origin?: InitialPairSource;
  published?: string[];
}

function syncDirectory(dir: string) {
  const handle = openSync(dir, 'r');
  try { fsyncSync(handle); } finally { closeSync(handle); }
}

const sha = (input: Buffer | string) => createHash('sha256').update(input).digest('hex');
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const read = (file: string) => readOwnedServiceBytes(file, process.getuid!(), 1024 * 1024, true);

function parse(bytes: Buffer): unknown {
  try { return JSON.parse(bytes.toString('utf8')); }
  catch { throw Error('Invalid private resident pair record'); }
}

function receiptAt(file: string): Receipt | undefined {
  let data: Buffer;
  try { data = read(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const saved = parse(data) as Receipt;
  if (saved?.protocol !== 1 || !digest(saved.review) || !digest(saved.record) ||
      !['applying', 'publishing', 'applied', 'restoring', 'returning', 'restored'].includes(saved.phase) ||
      !saved.initial || !saved.selection) throw Error('Invalid resident pair receipt');
  return saved;
}

function identity(file: string, directory: boolean): string {
  const stat = lstatSync(file, { bigint: true });
  if (stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o077n) ||
      !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n))
    throw Error('The resident pair requires a private instance directory and registry');
  return stat.dev + ':' + stat.ino;
}

function regular(file: string) {
  if (!lstatSync(file).isFile()) throw Error('Missing sealed resident entry');
}

async function checkPair(owner: BackendArtifact, backend: BackendArtifact) {
  regular(path.join(owner.directory, 'daemon/managed-entry.js'));
  regular(path.join(backend.directory, 'cli/installed.js'));
  const capabilities = await import(pathToFileURL(path.join(owner.directory, 'daemon/execution-capabilities.js')).href);
  if (capabilities.OWNER_CAPABILITIES === undefined) throw Error('The owner runtime has no capability declaration');
  assertExecutionCapabilities(capabilities.OWNER_CAPABILITIES, backend.executionRequirements ?? {});
  await assertOperationJournalCompatibility(OMNITRON_HOME, backend.directory);
}

// Match exactly one committed CAS, including its predecessor and independent
// launcher fallback. Never infer success from a matching current hash alone.
function selectedAfter(before: RuntimeSelection, after: RuntimeSelection, target: string) {
  if (before.current === target) return isDeepStrictEqual(before, after);
  return Number.isFinite(Date.parse(after.selectedAt)) && isDeepStrictEqual(after, {
    ...before, revision: before.revision + 1, current: target, previous: before.current, selectedAt: after.selectedAt,
  });
}

/** owner.pid precedes the journal and RPC listener. Only an empty, unclaimed owner may advance to guardian start. */
export async function confirmUnclaimedOwner(ownerPid: number, expectedCommit: string): Promise<{ ownerId: string; ownerLifetime: string }> {
  return confirmOwnerStartup(ownerPid, expectedCommit, 'system');
}

export async function confirmUnclaimedUserOwner(ownerPid: number, expectedCommit: string, resident: string) {
  if (!digest(resident)) throw Error('Missing reviewed user owner artifact');
  return confirmOwnerStartup(ownerPid, expectedCommit, 'user', resident);
}

async function confirmOwnerStartup(ownerPid: number, expectedCommit: string, scope: 'system' | 'user', resident?: string) {
  if (process.platform !== 'linux' || !process.getuid?.() || !Number.isSafeInteger(ownerPid) || ownerPid < 2 ||
      typeof expectedCommit !== 'string' || !/^[0-9a-f]{40}$/.test(expectedCommit)) throw Error('Invalid system owner binding');
  const config = await readManagedRuntime(OMNITRON_HOME);
  if (!config || config.scope !== scope || (scope === 'user' && config.owner.artifact !== resident) ||
      config.owner.unit !== OWNER_SYSTEMD_UNIT ||
      config.backend.unit !== SYSTEMD_UNIT || config.owner.artifact !== config.backend.artifact)
    throw Error('Expected a registered ' + scope + ' pair');
  const life = readProcessLifetime(ownerPid);
  if (life.state !== 'alive') throw Error('The starting owner lifetime is unknown');
  const marker = new PidManager(path.join(config.directory, 'owner.pid'));
  const journal = new ExecutionJournal(path.join(config.directory, 'controller.json'));
  const socket = path.join(config.directory, 'owner.sock');
  const checkProcess = async () => {
    const current = readProcessLifetime(ownerPid);
    if (current.state !== 'alive' || current.identity !== life.identity || await managedJobPid(config, 'owner') !== ownerPid)
      throw Error('The system owner process changed');
  };
  // Never wait for the controller here. Starting it requires the installation lease held by the caller.
  await observeRuntimeUntil(async () => {
    await checkProcess();
    const pid = marker.getPid();
    if (pid !== null && pid !== ownerPid) throw Error('Another owner owns the PID marker');
    if (pid === null || !lstatSync(socket, { throwIfNoEntry: false }))
      throw new RuntimeObservationPending('owner', 'Waiting for the private owner listener', ownerPid);
  }, 120_000, 'The system owner did not publish its listener', 250);
  const record = await journal.read();
  if (!record || record.owner.pid !== ownerPid || record.grant.controllerId !== 'unclaimed')
    throw Error('No unclaimed owner journal for this service');
  const client = await privateControlClient<ExecutionHostService>(socket, 'OmnitronExecution', 10_000, 5_000);
  try {
    let revision = 0;
    for (let round = 0; round < 2; round++) {
      const snapshot = await client.service.snapshot(EXECUTION_INVENTORY);
      const { status } = snapshot;
      if (snapshot.protocol !== 1 || !Number.isSafeInteger(snapshot.revision) || snapshot.revision <= revision ||
          snapshot.ownerBuild?.dirty !== false || snapshot.ownerBuild.commit !== expectedCommit ||
          status?.phase !== 'active' || status.pending !== null || status.inFlight !== 0 ||
          !isDeepStrictEqual(status.owner, record.owner) || !isDeepStrictEqual(status.controller, record.grant) ||
          snapshot.devMode !== false || snapshot.watchEnabled !== false ||
          ![snapshot.apps, snapshot.workers, snapshot.watchedApps].every(items => Array.isArray(items) && !items.length) ||
          snapshot.inventoryDigest !== sha(JSON.stringify({ apps: [], workers: [] })) ||
          marker.getPid() !== ownerPid || !isDeepStrictEqual(await journal.read(), record))
        throw Error('The system owner is not the reviewed empty unclaimed process');
      revision = snapshot.revision;
      await checkProcess();
    }
  } finally { await client.close(); }
  return { ownerId: record.owner.id, ownerLifetime: life.identity };
}

/** Instance-side half of the dedicated system pair. The root operator owns both units and all starts/stops. */
export async function residentPairCommand(action: string, request: ResidentPairRequest, review?: string,
  startOwner?: () => Promise<number>): Promise<ResidentPairReview> {
  return publishPair(action, request, review, startOwner);
}

/** Only the qualified user-manager receiver can supply this local authority.
 * No initial selection, backend mutation, manager change or start is permitted. */
export async function residentUserPairCommand(fence: UserPairFence, action: string,
  request: ResidentPairRequest, review?: string): Promise<ResidentUserPairReview> {
  if (!fence || request.backend !== request.target || request.previousBackend !== undefined)
    throw Error('User pair replacement requires the reviewed completed backend handoff');
  fence.signal.throwIfAborted();
  return { ...await publishPair(action, request, review, undefined, fence), scope: 'user' };
}

async function publishPair(action: string, request: ResidentPairRequest, review?: string,
  startOwner?: () => Promise<number>, user?: UserPairFence): Promise<ResidentPairReview & { commandId?: string }> {
  const { owner, guardian, backend, target, revision } = request;
  if (process.platform !== 'linux' || !process.getuid?.() || process.geteuid?.() !== process.getuid() ||
      !process.getgid?.() || process.getegid?.() !== process.getgid()) throw Error('A dedicated Linux instance account is required');
  const writing = action === 'apply' || action === 'restore';
  if (!['review', 'apply', 'restore', 'verify', 'verify-restore'].includes(action) ||
      (startOwner !== undefined && (!writing || typeof startOwner !== 'function')) ||
      (action === 'review' ? review !== undefined : !digest(review)) ||
      ![owner, guardian, backend, target, request.hostReview].every(digest) || owner !== guardian || owner === target ||
      !Number.isSafeInteger(revision) || revision < 1 || revision > Number.MAX_SAFE_INTEGER - 2)
    throw Error('Expected an exact resident role pair, selected backend, revision, target and matching review');

  // A stop can precede any instance-side dispatch. A standalone check stays read-only.
  // A requested restart still needs the lease, even with the original record intact.
  if (!user && !startOwner && action === 'restore' && receiptAt(path.join(OMNITRON_HOME, 'runtime/resident-pair.json'))?.review !== review)
    return residentPairCommand('verify-restore', request, review);
  const instance = writing ? await RuntimeInstallation.open(undefined, { existing: true }) : await RuntimeInstallation.openReadOnly();
  if (!instance) throw Error('A registered runtime installation is required');
  const run = async (): Promise<ResidentPairReview> => {
    const selection = () => {
      const value = writing ? instance.selection() : instance.settledSelection();
      if (!value || instance.activation()) throw Error('A settled runtime selection is required');
      return value;
    };
    const home = instance.home, directory = instance.directory;
    const registry = () => [identity(directory, true), identity(path.join(directory, 'state.db'), false)];
    const anchor = registry();
    const file = path.join(directory, 'resident-pair.json');
    const retained = (id: string) => path.join(directory, 'resident-pair-' + id + '.original');
    const activeFile = managedRuntimeFile(home);
    const original = receiptAt(file);
    let expectedReceipt = original;
    const saved = original && original.review === review ? original : undefined;
    const observed = selection();
    if (original && !saved && !['applied', 'restored'].includes(original.phase))
      throw Error('An unfinished resident pair operation requires its original review');
    if (!saved && (user && action === 'verify-restore' || action === 'verify' || action === 'restore' && !startOwner)) throw Error('No matching resident pair receipt');
    const initial = saved?.initial ?? observed;
    if (user && (initial.previous !== owner || initial.bootstrap !== target ||
        !isDeepStrictEqual(initial, observed) || saved && !isDeepStrictEqual(saved.selection, initial)))
      throw Error('The reviewed user handoff predecessor or selection changed');
    if (initial.revision !== revision || initial.current !== backend || !digest(initial.bootstrap))
      throw Error('The resident pair backend selection or revision changed');
    if (request.previousBackend !== undefined && (backend !== target || !digest(request.previousBackend) ||
        request.previousBackend === owner || request.previousBackend === target ||
        initial.previous !== request.previousBackend || initial.bootstrap !== target))
      throw Error('The completed backend handoff does not match the previous or bootstrap release');
    const config = { ...DEFAULT_DAEMON_CONFIG, ...savedDaemonOverrides(readSavedDaemonConfig()) };
    const bytes = read(saved ? retained(saved.review) : activeFile);
    const source = parse(bytes);
    assertManagedRuntime(source, home);
    if (home !== OMNITRON_HOME || !config.executionHost?.enabled || source.directory !== executionDirectory(config) ||
        source.scope !== (user ? 'user' : 'system') || source.instanceHome !== home ||
        source.owner.unit !== OWNER_SYSTEMD_UNIT || source.owner.label !== OWNER_LAUNCHD_LABEL || source.owner.artifact !== owner ||
        source.backend.unit !== SYSTEMD_UNIT || source.backend.label !== LAUNCHD_LABEL || source.backend.artifact !== guardian ||
        source.cwd !== path.join(instance.releasePath(guardian), 'packages/0'))
      throw Error('The supervision record does not identify the reviewed resident pair');
    // The active record names the guardian, not the backend selected by Fleet.
    // Preserve its exact original bytes, including its private environment and cwd.
    const future = { ...source, owner: { ...source.owner, artifact: target }, backend: { ...source.backend, artifact: target },
      cwd: path.join(instance.releasePath(target), 'packages/0') };
    assertManagedRuntime(future, home);
    const proposed = Buffer.from(JSON.stringify(future));
    if (proposed.length > 1024 * 1024) throw Error('The target supervision record exceeds its size limit');
    const from = { owner, guardian, backend, record: sha(bytes) };
    const to = { owner: target, guardian: target, backend: target, record: sha(proposed) };
    const scope = backendSchemaScope(config);
    const pidFile = expandPath(config.pidFile);
    const units = user && userPairUnits(user, home, request.hostReview, owner, target, action, review);
    const uid = process.getuid!();
    const origin = user ? undefined : saved ? saved.origin : initialPairSource(home, uid);
    const pinned = initialPairAnchor(home);
    // A retained transition can restore all these bytes without moving the
    // selector. A fresh host review must still own a distinct publication.
    const token = sha(JSON.stringify(['resident-pair-v2', request.hostReview, request.previousBackend ?? null,
      home, uid, process.getgid!(), anchor, pidFile, scope, initial, from, to,
      ...(units ? [units.binding] : []), ...(origin ? [origin] : [])]));
    if (review !== undefined && review !== token) throw Error('The resident pair review no longer matches this installation');
    if (units) {
      const count = units.progress, history = saved?.units;
      if (saved) {
        if (!history || !digest(history.apply) || !Number.isInteger(history.count) || history.count < 0 || history.count > 2 ||
            (['restoring', 'returning', 'restored'].includes(saved.phase) ? !digest(history.restore) : history.restore !== undefined) ||
            (action === 'apply' && history.apply !== units.commandId) ||
            (action === 'restore' && (history.apply === units.commandId || history.restore && history.restore !== units.commandId)))
          throw Error('Unconfirmed user pair operation receipt');
        // A crash can leave only one unacknowledged atomic unit replacement.
        const ahead = saved.phase === 'publishing' ? 1 : saved.phase === 'returning' ? -1 : 0;
        if (count !== history.count && count !== history.count + ahead ||
            count > 0 && sha(read(activeFile)) !== to.record ||
            saved.phase === 'applied' && count !== 2 ||
            (saved.phase === 'applying' || saved.phase === 'restored') && count !== 0)
          throw Error('Unexpected user pair recovery boundary');
      } else if (count !== 0) throw Error('An original user pair is required');
    }
    const archived = (id: string) => path.join(directory, 'resident-pair-' + id + '.receipt');
    // A crash between retaining the original and writing 'applying' can
    // still restore the untouched source under its existing native fence.
    if (!saved && (original?.review === token || lstatSync(archived(token), { throwIfNoEntry: false }) ||
        (action === 'review' || action === 'apply') && lstatSync(retained(token), { throwIfNoEntry: false })))
      throw Error('The resident pair review was already consumed');

    const previous = await instance.artifact(backend);
    const candidate = await instance.artifact(target);
    const incumbent = await instance.artifact(owner);
    await checkPair(incumbent, previous);
    await checkPair(candidate, candidate);
    regular(path.join((await instance.artifact(initial.bootstrap)).directory, 'cli/installed.js'));
    if (backend !== target) {
      await assertBackendMigrationsCompatible(previous.directory, candidate.directory, scope);
      await assertBackendMigrationsCompatible(candidate.directory, previous.directory, scope);
    }

    const currentRecord = () => sha(read(activeFile));
    const guard = (expected: RuntimeSelection, record: string) => {
      units?.check();
      if ((units || origin) && !isDeepStrictEqual(expectedReceipt, receiptAt(file)))
        throw Error('Resident pair receipt changed during publication');
      if (!isDeepStrictEqual(anchor, registry()) || !isDeepStrictEqual(selection(), expected) || currentRecord() !== record)
        throw Error('Resident pair selection, registry or supervision record changed');
    };
    const cold = (expected: RuntimeSelection, record: string) => {
      assertResidentServicesStopped(source.scope);
      if (new PidManager(pidFile).isRunning() || new PidManager(path.join(source.directory, 'owner.pid')).isRunning())
        throw Error('The instance still has a running owner or backend');
      guard(expected, record);
    };
    const confirmPublication = (active: PairBinding) => {
      if (origin) {
        const proof = initialPairSource(home, uid);
        if (!proof || proof.intent !== origin.intent || proof.original !== origin.original ||
            proof.first !== (active === from && origin.first) ||
            ((!saved && expectedReceipt === original) && !isDeepStrictEqual(proof.source, origin.source)))
          throw Error('Initial supervision publication changed');
      }
    };
    const result = (active: PairBinding, snapshot: RuntimeSelection): ResidentPairReview => {
      guard(snapshot, active.record);
      confirmPublication(active);
      const commandId = units && action !== 'review'
        ? (active === to ? expectedReceipt?.units?.apply : expectedReceipt?.units?.restore) : undefined;
      if (units && action !== 'review' && !digest(commandId)) throw Error('Missing user pair terminal receipt');
      return { review: token, revision, from, to, active, selectionRevision: snapshot.revision,
        ...(commandId && { commandId }) };
    };
    const start = async (active: PairBinding, snapshot: RuntimeSelection) => {
      if (startOwner) {
        const build = (active === to ? candidate : incumbent).build;
        if (build.dirty !== false || !/^[a-f0-9]{40}$/.test(build.commit)) throw Error('Unverified system owner build');
        const entry = receiptAt(file);
        cold(snapshot, active.record);
        confirmPublication(active);
        const ownerPid = await startOwner();
        await confirmUnclaimedOwner(ownerPid, build.commit);
        if (!isDeepStrictEqual(entry, receiptAt(file))) throw Error('Resident receipt changed during owner startup');
      }
      return result(active, snapshot);
    };
    if (!isDeepStrictEqual(original, receiptAt(file))) throw Error('Resident pair receipt changed during inspection');
    if (action === 'review' || (action === 'verify-restore' && !saved)) return result(from, initial);
    if (!saved && action === 'restore') return start(from, initial);

    const save = async (phase: Receipt['phase'], snapshot: RuntimeSelection, record: string) => {
      if (units) cold(snapshot, phase === 'publishing' && units.progress > 0 ? to.record : record);
      const entry: Receipt = { protocol: 1, phase, review: token, initial, selection: snapshot, record,
        ...(origin && { origin, ...((phase === 'applied' || phase === 'restored') &&
          { published: supervisionIdentity(activeFile, uid) }) }),
        ...(units && { units: { count: units.progress, apply: saved?.units?.apply ?? units.commandId!,
          ...(action === 'restore' && { restore: units.commandId! }) } }) };
      await writePrivateRecord(file, entry);
      if (!isDeepStrictEqual(receiptAt(file), entry)) throw Error('Resident pair receipt was not confirmed');
      expectedReceipt = entry;
    };
    const switchSelection = async (id: string, record: string) => {
      cold(observed, record);
      if (units && id !== observed.current) throw Error('A user pair cannot change runtime selection');
      const chosen = observed.current === id ? observed : await instance.select(id, observed.revision);
      if (!selectedAfter(observed, chosen, id)) throw Error('Unexpected resident pair selection successor');
      cold(chosen, record);
      return chosen;
    };
    const publish = async (snapshot: RuntimeSelection, before: string, binding: PairBinding, contents: Buffer) => {
      cold(snapshot, before);
      if (backend !== target && snapshot.revision !== revision) await instance.writeLauncher();
      cold(snapshot, before);
      // Publish record, owner, guardian. Unwind in reverse. The receipt is
      // durable before the next rename, including a crash on the return path.
      if (units && binding === from) {
        while (units.progress > 0) {
          cold(snapshot, before);
          units.step();
          await save('returning', snapshot, before);
        }
      }
      if (before !== binding.record && origin?.first) {
        // Older launchers require the first inode, even after a successful
        // rollback. Stage the new bytes before taking the extra link. Both
        // names are private and the services are stopped under the lease.
        if (binding === to) {
          const staged = retained(token) + '.next';
          await writePrivateFile(staged, contents);
          cold(snapshot, before);
          if (!isDeepStrictEqual(initialPairSource(home, uid), origin) || sha(read(staged)) !== binding.record)
            throw Error('Initial supervision predecessor changed');
          linkSync(activeFile, pinned);
          try {
            syncDirectory(directory);
            renameSync(staged, activeFile);
          } catch (error) {
            unlinkSync(pinned);
            throw error;
          }
        } else {
          if (!isDeepStrictEqual(supervisionIdentity(pinned, uid), origin.source) || sha(read(pinned)) !== origin.original)
            throw Error('Initial supervision inode was not preserved');
          renameSync(pinned, activeFile);
        }
        syncDirectory(directory);
      } else if (before !== binding.record) await writePrivateFile(activeFile, contents);
      if (units && binding === to) {
        while (units.progress < 2) {
          cold(snapshot, binding.record);
          units.step();
          await save('publishing', snapshot, before);
        }
      }
      cold(snapshot, binding.record);
      if (sha(read(retained(token))) !== from.record) throw Error('Resident pair predecessor was not preserved');
      await save(binding === to ? 'applied' : 'restored', snapshot, binding.record);
      return start(binding, snapshot);
    };

    if (action === 'apply' && !saved) {
      cold(initial, from.record);
      if (original) await writePrivateRecord(archived(original.review), original);
      await writePrivateFile(retained(token), bytes);
      if (sha(read(retained(token))) !== from.record) throw Error('Could not retain the resident pair predecessor');
      cold(initial, from.record);
      confirmPublication(from);
      await save('applying', initial, from.record);
      const chosen = await switchSelection(target, from.record);
      await save('publishing', chosen, from.record);
      return publish(chosen, from.record, to, proposed);
    }
    if (!saved) throw Error('Missing resident pair receipt');
    const applied = selectedAfter(initial, observed, target);
    const returned = isDeepStrictEqual(initial, observed) || (backend !== target &&
      isDeepStrictEqual(observed, { ...initial, revision: revision + 2, previous: target, selectedAt: observed.selectedAt }));
    if (action !== 'restore' || saved.phase === 'restored') {
      if (startOwner) throw Error('A completed resident publication cannot dispatch another owner start');
      const inverse = action === 'verify-restore' || action === 'restore';
      const expected = inverse ? from : to;
      if (saved.phase !== (inverse ? 'restored' : 'applied') || saved.record !== expected.record ||
          !isDeepStrictEqual(observed, saved.selection) || !(inverse ? returned : applied))
        throw Error('Resident pair completion is not confirmed for this direction');
      return result(expected, observed);
    }

    // An interrupted apply can only be unwound. Accept the exact pre/post images
    // of a single pending CAS or rename, never a later unrelated selection.
    // A process can stop between the private link and the atomic rename.
    // Only undo that exact, still-cold, pre-publication alias. All normal
    // reads continue requiring a single link.
    if (origin?.first && saved.phase === 'publishing' && applied && isDeepStrictEqual(saved.selection, observed)) {
      const s = lstatSync(activeFile, { bigint: true });
      if (s.nlink === 2n) {
        const other = lstatSync(pinned, { bigint: true });
        assertResidentServicesStopped('system');
        if (new PidManager(pidFile).isRunning() || new PidManager(path.join(source.directory, 'owner.pid')).isRunning() ||
            !isDeepStrictEqual(anchor, registry()) || !isDeepStrictEqual(selection(), observed) ||
            !isDeepStrictEqual(saved, receiptAt(file)) || !s.isFile() || s.uid !== BigInt(uid) || s.mode & 0o077n ||
            other.dev !== s.dev || other.ino !== s.ino || !isDeepStrictEqual(origin.source, [s.dev, s.ino, s.birthtimeNs].map(String)))
          throw Error('Unconfirmed initial supervision link');
        unlinkSync(pinned);
        syncDirectory(directory);
      }
    }
    const live = currentRecord();
    const same = isDeepStrictEqual(observed, saved.selection);
    let allowed: boolean;
    switch (saved.phase) {
      case 'applying':
        allowed = isDeepStrictEqual(saved.selection, initial) && live === from.record && saved.record === from.record &&
          (isDeepStrictEqual(observed, initial) || applied);
        break;
      case 'publishing':
        allowed = applied && same && saved.record === from.record && (live === from.record || live === to.record);
        break;
      case 'applied':
        allowed = applied && same && live === to.record && saved.record === to.record;
        break;
      case 'restoring':
        allowed = (live === from.record || live === to.record) && live === saved.record &&
          (selectedAfter(initial, saved.selection, target) || (isDeepStrictEqual(initial, saved.selection) && live === from.record)) &&
          (same || selectedAfter(saved.selection, observed, backend));
        break;
      case 'returning':
        allowed = returned && same && (saved.record === from.record || saved.record === to.record) &&
          (live === saved.record || live === from.record);
        break;
      default:
        throw Error('Unexpected resident pair recovery phase');
    }
    if (!allowed || !(applied || returned)) throw Error('Unconfirmed resident pair recovery boundary');
    cold(observed, live);
    if (saved.phase === 'applied') confirmPublication(to);
    if (saved.phase !== 'restoring' && saved.phase !== 'returning') await save('restoring', observed, live);
    const restored = await switchSelection(backend, live);
    await save('returning', restored, live);
    return publish(restored, live, from, bytes);
  };
  try { return writing ? await instance.exclusive(run) : await instance.inspect(run); }
  finally { await instance.close(); }
}
