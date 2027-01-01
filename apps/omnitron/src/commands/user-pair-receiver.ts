import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readProcessLifetime } from '@omnitron-dev/common/process-identity';
import type { ExecutionHostService } from '../daemon/execution-host.js';
import { assertCleanManagedShutdown, withOwnerBootFence } from '../daemon/owner-reconciliation.js';
import { privateControlClient } from '../daemon/private-control-client.js';
import { guardianGroupIdentity, observeServiceFence } from '../daemon/system-guardian-cgroup.js';
import { observePairCompilers } from '../daemon/system-pair-compiler.js';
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

/** A private inventory alone cannot exclude an escaped or unmanaged process.
 * Require the native stop set to consist of the three roles and only loader
 * processes independently observed in their respective sealed releases. */
async function drained(native: NativePair, intent: Intent, backend: string) {
  const { config, record } = native;
  const { ownerPid, guardianPid, backendPid } = intent;
  const client = await privateControlClient<ExecutionHostService>(path.join(config.directory, 'owner.sock'), 'OmnitronExecution', 10_000, 5_000);
  try {
    const snapshot = await client.service.snapshot(EXECUTION_INVENTORY);
    if (snapshot.protocol !== 1 || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1 ||
        snapshot.status?.phase !== 'active' || snapshot.status.pending !== null || snapshot.status.inFlight !== 0 ||
        !isDeepStrictEqual(snapshot.status.owner, record.owner) || !isDeepStrictEqual(snapshot.status.controller, record.grant) ||
        snapshot.devMode !== false || snapshot.watchEnabled !== false || !Array.isArray(snapshot.watchedApps) || snapshot.watchedApps.length ||
        !Array.isArray(snapshot.workers) || snapshot.workers.length || !Array.isArray(snapshot.apps) ||
        snapshot.apps.some(app => app.info.status !== 'stopped' || app.info.pid !== null))
      throw Error('The execution owner has not drained the reviewed applications');
  } finally { await client.close(); }
  const ownerTools = await observePairCompilers(config.instanceHome, config.owner.artifact, ownerPid, []) ?? [];
  const backendTools = await observePairCompilers(config.instanceHome, backend, backendPid, []) ?? [];
  const tools = [...ownerTools, ...backendTools];
  const retiring = [guardianPid, backendPid, ...tools.map(tool => tool.pid)];
  const pids = [ownerPid, ...retiring];
  const sample = () => {
    const { services } = native.inspect(false);
    const owner = guardianGroupIdentity(path.join('/sys/fs/cgroup', services[0]!.group), [ownerPid, ...ownerTools.map(tool => tool.pid)]);
    const guardian = guardianGroupIdentity(path.join('/sys/fs/cgroup', services[1]!.group),
      [guardianPid, backendPid, ...backendTools.map(tool => tool.pid)]);
    for (const tool of tools) {
      const now = readProcessLifetime(tool.pid);
      if (now.state !== 'alive' || now.identity !== tool.lifetime) throw Error('A reviewed compiler changed');
    }
    return { owner, guardian };
  };
  const boundary = await observeServiceFence(pids, sample);
  return { retiring, check() {
    if (!isDeepStrictEqual(sample(), boundary)) throw Error('The native user service stop set changed');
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
  if (action !== 'apply' && action !== 'restore') return { result };

  const { commandId, review } = intent;
  const group = await drained(native, intent, request.backend);
  let consumed = false;
  function beforeStop() {
    if (consumed) throw Error('The user pair stop was already consumed');
    assertLease();
    group.check();
    assertLease();
  }
  beforeStop();
  return { result, beforeStop, async publish() {
    assertLease();
    if (consumed) throw Error('The user pair publication was already consumed');
    consumed = true;
    return withOwnerBootFence(native.config, async () => {
      const stopped = observe(true);
      await assertCleanManagedShutdown(native.config, { pid: intent.ownerPid, lifetime: native.ownerLifetime },
        group.retiring, undefined, stopped);
      const fence: UserPairFence = { signal, inspect() {
        const { binding: manager, services } = observe(true);
        if (group.retiring.some(pid => readProcessLifetime(pid).state !== 'dead'))
          throw Error('A retiring user process has not verifiably exited');
        return { manager, hostReview, ownerUnitSha256: services[0]!.sha256, guardianUnitSha256: services[1]!.sha256,
          stopped: { action, review, commandId } };
      } };
      fence.inspect();
      const reply = await residentUserPairCommand(fence, action, request, review);
      fence.inspect();
      if (reply.review !== review || reply.commandId !== commandId ||
          !isDeepStrictEqual(reply.active, action === 'apply' ? result.to : result.from))
        throw Error('User pair publication did not confirm the intended direction');
      return reply;
    });
  } };
}
