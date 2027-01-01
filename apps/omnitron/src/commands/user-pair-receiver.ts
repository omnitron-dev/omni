import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import { readRuntimeUpdateReceipt } from '../daemon/runtime-update.js';
import { retiringRuntimePids } from '../daemon/runtime-update-processes.js';
import type { ExecutionHostService } from '../daemon/execution-host.js';
import { assertCleanManagedShutdown, withOwnerBootFence } from '../daemon/owner-reconciliation.js';
import { privateControlClient } from '../daemon/private-control-client.js';
import { guardianGroupIdentity, observeServiceFence } from '../daemon/system-guardian-cgroup.js';
import { observePairCompilers } from '../daemon/system-pair-compiler.js';
import type { ColdUserServices } from '../daemon/user-service-recovery.js';
import { EXECUTION_INVENTORY } from '../orchestrator/execution-contract.js';
import { residentUserPairCommand, type ResidentPairRequest } from './service-resident-pair.js';
import { captureUserPair, type UserPairGeneration } from './user-pair-native.js';
import type { UserPairFence } from './user-pair-units.js';

type Intent = UserPairGeneration & { hostReview: string } & (
  | { action: 'review' }
  | { action: 'verify' | 'verify-restore' | 'apply' | 'restore'; review: string; commandId: string }
);

/** A local capability of the independent Fleet lease holder. It re-reads
 * its own reviewed command under the deployment and maintenance fences.
 * No entry point accepts a receipt, owner-stop assertion or fence over RPC. */
export interface UserPairLease {
  readonly signal: AbortSignal;
  current(): Readonly<Intent>;
}

const digest = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
type NativePair = Awaited<ReturnType<typeof captureUserPair>>;

/** The only nonempty retirement set is the one already admitted by the
 * independent cold transaction. Never accept PID lists from the caller. */
async function drained(native: NativePair, intent: Intent, backend: string) {
  const { config, record } = native;
  const { ownerPid, guardianPid, backendPid } = intent;
  const receipt = 'coldReview' in intent
    ? await readRuntimeUpdateReceipt(path.join(config.instanceHome, 'runtime/local-updates')) : null;
  const inverse = intent.action === 'restore';
  const reviewed = receipt?.plan.systemPair?.userStops && 'coldReview' in intent && receipt.digest === intent.coldReview &&
    receipt.phase === (inverse ? 'stopping-candidate' : 'stopping') &&
    receipt.plan.systemPair.hostReview === intent.hostReview && 'review' in intent &&
    receipt.plan.systemPair.residentReview === intent.review ? inverse ? receipt.rollbackOwner : receipt.plan.before : undefined;
  if ('coldReview' in intent && !reviewed) throw Error('Missing active release retirement phase');
  const workers: Array<{ pid: number; lifetime: string }> = [];
  const client = await privateControlClient<ExecutionHostService>(path.join(config.directory, 'owner.sock'), 'OmnitronExecution', 10_000, 5_000);
  try {
    const snapshot = await client.service.snapshot(EXECUTION_INVENTORY);
    if (snapshot.protocol !== 1 || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1 ||
        snapshot.status?.phase !== 'active' || snapshot.status.pending !== null || snapshot.status.inFlight !== 0 ||
        !isDeepStrictEqual(snapshot.status.owner, record.owner) || !isDeepStrictEqual(snapshot.status.controller, record.grant) ||
        snapshot.devMode !== false || snapshot.watchEnabled !== false || !Array.isArray(snapshot.watchedApps) || snapshot.watchedApps.length ||
        !Array.isArray(snapshot.workers) || !Array.isArray(snapshot.apps))
      throw Error('Invalid owner inventory for user service retirement');
    if (reviewed) {
      const retiring = retiringRuntimePids(snapshot, backendPid, guardianPid);
      if (reviewed.scope !== 'user' || reviewed.ownerPid !== ownerPid || reviewed.guardianPid !== guardianPid ||
          reviewed.backendPid !== backendPid || reviewed.ownerId !== intent.ownerId || reviewed.processInventory?.epoch !== intent.epoch ||
          reviewed.processInventory.digest !== snapshot.inventoryDigest || reviewed.applicationChildren?.length ||
          !isDeepStrictEqual(retiring, reviewed.retiredPids)) throw Error('The admitted release processes changed');
      for (const pid of retiring) {
        if (pid === guardianPid || pid === backendPid) continue;
        const life = readProcessLifetime(pid);
        if (life.state !== 'alive') throw Error('Missing approved release worker');
        workers.push({ pid, lifetime: life.identity });
      }
    } else if (snapshot.workers.length || snapshot.apps.some(app => app.info.status !== 'stopped' || app.info.pid !== null)) {
      throw Error('The execution owner has not drained the reviewed applications');
    }
  } finally { await client.close(); }
  const ownerTools = await observePairCompilers(config.instanceHome, config.owner.artifact, ownerPid, workers.map(w => w.pid)) ?? [];
  const backendTools = await observePairCompilers(config.instanceHome, backend, backendPid, []) ?? [];
  if (reviewed && (!isDeepStrictEqual(reviewed.ownerCompilers ?? [], ownerTools) ||
      !isDeepStrictEqual(reviewed.backendCompilers ?? [], backendTools))) throw Error('Reviewed compiler groups changed');
  const ownerMembers = [...workers, ...ownerTools];
  const tools = [...ownerMembers, ...backendTools];
  const retiring = [guardianPid, backendPid, ...tools.map(tool => tool.pid)];
  const pids = [ownerPid, ...retiring];
  const sample = (remaining = false) => {
    const { services } = native.inspect(remaining ? 'guardian-stopped' : false);
    const owner = guardianGroupIdentity(path.join('/sys/fs/cgroup', services[0]!.group), [ownerPid, ...ownerMembers.map(tool => tool.pid)]);
    const guardian = remaining ? null : guardianGroupIdentity(path.join('/sys/fs/cgroup', services[1]!.group),
      [guardianPid, backendPid, ...backendTools.map(tool => tool.pid)]);
    for (const tool of tools) {
      const now = readProcessLifetime(tool.pid);
      if (remaining && backendTools.some(t => t.pid === tool.pid)) {
        if (now.state !== 'dead') throw Error('Guardian compiler did not exit');
        continue;
      }
      if (now.state !== 'alive' || now.identity !== tool.lifetime) throw Error('A reviewed compiler changed');
    }
    return { owner, guardian };
  };
  const boundary = await observeServiceFence(pids, sample);
  return { retiring, check(remaining: boolean) {
    if (!isDeepStrictEqual(sample(remaining), remaining ? { ...boundary, guardian: null } : boundary))
      throw Error('The native user service stop set changed');
  } };
}

/** Called inside the instance-account worker. Read-only operations never
 * expose a publisher. A write is armed while both original units are live.
 * The independent lifecycle operator owns dispatch and its durable intent,
 * then calls publish only after native retirement, before reload or startup. */
export async function prepareUserPairReceiver(lease: UserPairLease, input: ResidentPairRequest) {
  const request = Object.freeze({ ...input });
  const signal = lease.signal;
  signal.throwIfAborted();
  const intent = Object.freeze(structuredClone(lease.current()));
  const { action, hostReview } = intent;
  if (!digest(hostReview) || hostReview !== request.hostReview || request.backend !== request.target ||
      !digest(request.target) || !digest(request.owner) || request.guardian !== request.owner ||
      !['review', 'verify', 'verify-restore', 'apply', 'restore'].includes(action) ||
      action !== 'review' && (!digest(intent.review) || !digest(intent.commandId)))
    throw Error('Missing reviewed user pair intent');
  const assertLease = () => {
    signal.throwIfAborted();
    if (lease.signal !== signal || !isDeepStrictEqual(lease.current(), intent))
      throw Error('The reviewed user pair lease or command changed');
  };
  const resident = action === 'restore' || action === 'verify' ? request.target : request.owner;
  const native = await captureUserPair(intent, resident, request.target);
  const observe = (stopped: boolean) => {
    assertLease();
    const state = native.inspect(stopped);
    assertLease();
    return state;
  };
  const live: UserPairFence = { signal, inspect() {
    const { binding: manager, services } = observe(false);
    return { manager, hostReview, ownerUnitSha256: services[0]!.sha256, guardianUnitSha256: services[1]!.sha256 };
  } };
  const read = action === 'apply' ? 'review' : action === 'restore' ? 'verify' : action;
  const result = await residentUserPairCommand(live, read, request,
    action === 'review' || action === 'apply' ? undefined : intent.review);
  assertLease();
  if (action !== 'review' && (result.review !== intent.review ||
      (action === 'restore' ? result.commandId === intent.commandId : action !== 'apply' && result.commandId !== intent.commandId)))
    throw Error('The reviewed resident command changed');
  if (action !== 'apply' && action !== 'restore') return { writable: false as const, result };

  const { commandId, review } = intent;
  const group = await drained(native, intent, request.backend);
  let consumed = false;
  let published: ColdUserServices | undefined;
  function beforeStop(remaining = false) {
    if (consumed) throw Error('The user pair stop was already consumed');
    assertLease();
    group.check(remaining);
    assertLease();
  }
  async function assertStopped() {
    const stopped = observe(true);
    await assertCleanManagedShutdown(native.config, { pid: intent.ownerPid, lifetime: native.ownerLifetime },
      group.retiring, undefined, stopped);
    observe(true);
  }
  function checkStart(count: 'reload' | 0 | 1 | 2) {
    if (!published) throw Error('No confirmed user pair publication');
    assertLease();
    const { services } = native.inspect(true, count === 'reload' ? undefined : { approved: published, count });
    if (services.some((s, i) => s.sha256 !== published?.services[i]?.sha256)) throw Error('Published user units changed');
    assertLease();
    return services.map(s => Number(s.facts['MainPID']));
  }
  beforeStop();
  return { writable: true as const, result, beforeStop, assertStopped, checkStart, directory: native.config.directory,
    ownerLifetime: native.ownerLifetime, async publish() {
    assertLease();
    if (consumed) throw Error('The user pair publication was already consumed');
    consumed = true;
    return withOwnerBootFence(native.config, async () => {
      await assertStopped();
      let checked: ColdUserServices | undefined;
      const fence: UserPairFence = { signal, inspect() {
        checked = observe(true);
        const { binding: manager, services } = checked;
        if (group.retiring.some(pid => readProcessLifetime(pid).state !== 'dead'))
          throw Error('A retiring user process has not verifiably exited');
        return { manager, hostReview, ownerUnitSha256: services[0]!.sha256, guardianUnitSha256: services[1]!.sha256,
          stopped: { action, review, commandId } };
      } };
      fence.inspect();
      const reply = await residentUserPairCommand(fence, action, request, review);
      if (!checked || reply.review !== review || reply.commandId !== commandId ||
          !isDeepStrictEqual(reply.active, action === 'apply' ? result.to : result.from))
        throw Error('User pair publication did not confirm the intended direction');
      // Keep the hashes from the final validated publication, never rebase
      // them on files that could have changed after releasing the lease.
      published = checked;
      checkStart('reload');
      return reply;
    });
  } };
}
