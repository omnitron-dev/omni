import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Duplex } from 'node:stream';
import { isDeepStrictEqual as same } from 'node:util';
import {
  assertNoStageCompletion, openMachineLeaseDirectory, readMachineExecution, readStageFile, readStageMachineIdentity,
} from '../commands/legacy-stage-fence.js';
import { serviceReadFlags } from '../commands/service-record.js';
import { DEFAULT_LEASE_TIMING } from './node-deploy-lease.js';
import {
  userPairBinding, userPairInvocation, userPairPurpose, userPairResult, userPairTimeout,
  type UserPairBinding, type UserPairInvocation,
} from './user-pair-binding.js';

interface LocalAuthority {
  readonly signal: AbortSignal;
  /** The installed supervisor verifies the enrollment, registration, operator
   * qualification and every maintenance hold on each call. No cached grant. */
  current(invocation: Readonly<UserPairInvocation>): UserPairBinding;
  /** Phase boundaries require a new gateway and Redis observation. */
  confirm(): Promise<void>;
}
interface LocalWorker {
  /** Private inherited socket pair. An unrelated process must never receive this endpoint. */
  channel: Duplex;
  /** Resolves only after the supervised service-account worker has exited. */
  exited: Promise<unknown>;
}

// The ordinary guard is already holding an exclusive flock, with --close.
// A shared probe must conflict. An orphaned record, shared lock or OS error
// cannot authorize work. Do not acquire the lock on behalf of an absent caller.
function assertExclusive(directory: string, device: bigint) {
  const fd = fs.openSync(path.join(directory, 'deploy.execution.guard'), serviceReadFlags);
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.uid !== 0n || st.dev !== device || st.nlink !== 1n || (st.mode & 0o022n))
      throw Error('Unsafe deployment execution guard');
    try {
      execFileSync('/usr/bin/flock', ['--shared', '--nonblock', '--conflict-exit-code=79', '3'],
        { env: { LC_ALL: 'C' }, stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 3000 });
    } catch (error) {
      const result = error as { status?: number; signal?: string | null; code?: string };
      if (result.status === 79 && result.signal === null && result.code === undefined) return st.ino;
      throw error;
    }
    throw Error('Missing exclusive deployment execution guard');
  } finally { fs.closeSync(fd); }
}

export function checkExecution(directory: string, purpose: string, timeout: number) {
  assertNoStageCompletion(directory);
  const leaseFile = path.join(directory, 'deploy.lease');
  const executionFile = path.join(directory, 'deploy.execution.json');
  const device = fs.statSync(directory, { bigint: true }).dev;
  const guard = assertExclusive(directory, device);
  const lease = fs.lstatSync(leaseFile, { bigint: true });
  const execution = fs.lstatSync(executionFile, { bigint: true });
  const records = readMachineExecution(readStageFile(directory, 'deploy.lease'),
    readStageFile(directory, 'deploy.execution.json'), purpose);
  const now = Date.now();
  const renewed = Number(lease.mtimeMs);
  const issued = Number(execution.mtimeMs);
  const remaining = Math.min(renewed + DEFAULT_LEASE_TIMING.leaseSec * 1000, issued + timeout) - now;
  if (records.timeoutMs !== timeout || (lease.mode & 0o077n) || (execution.mode & 0o077n) ||
      issued > now || renewed > now || !(remaining > 0) ||
      fs.lstatSync(executionFile, { bigint: true }).ino !== execution.ino ||
      fs.lstatSync(leaseFile, { bigint: true }).ino !== lease.ino ||
      fs.lstatSync(executionFile, { bigint: true }).ctimeNs !== execution.ctimeNs)
    throw Error('Expired or unstable user pair deployment fence');
  return { identity: { ...records, guard, device, lease: lease.ino, execution: execution.ino, stamp: execution.ctimeNs },
    remaining };
}

/** Independent installed supervisor. This never transfers a lease token,
 * root descriptor, shell fragment, or authorization by RPC. The host and
 * controller must both have approved exactly the same local command. */
export async function holdUserPair(input: UserPairInvocation, authority: LocalAuthority,
  start: (binding: UserPairBinding, signal: AbortSignal) => LocalWorker) {
  const invocation = Object.freeze(userPairInvocation.parse(input));
  authority.signal.throwIfAborted();
  const binding = userPairBinding.parse(authority.current(invocation));
  const purpose = userPairPurpose(invocation, binding);
  const timeout = userPairTimeout(invocation);
  const data = await superviseUserWorker(binding, { get signal() { return authority.signal; }, confirm: () => authority.confirm(),
    current: () => authority.current(invocation) }, purpose, timeout, start);
  return { nonce: invocation.nonce, data: userPairResult(binding, data) };
}

/** Preparation and execution use the same exchange but have distinct
 * purposes, inputs and outputs. Preparation never receives a grant. */
export async function superviseUserWorker<T extends { machineIdSha256: string }>(
  binding: T, authority: { readonly signal: AbortSignal; confirm(): Promise<void>; current(): T },
  purpose: string, timeout: number, start: (binding: T, signal: AbortSignal) => LocalWorker) {
  const signal = authority.signal;
  signal.throwIfAborted();
  const root = openMachineLeaseDirectory();
  const stop = new AbortController();
  const revoked = AbortSignal.any([stop.signal, signal]);
  const limit = performance.now() + timeout;
  let deadline = limit;
  let initial: ReturnType<typeof checkExecution>['identity'] | undefined;
  let timer: NodeJS.Timeout | undefined;
  let channel: Duplex | undefined;
  function check() {
    revoked.throwIfAborted();
    root.check();
    if (signal !== authority.signal || !same(binding, authority.current()) ||
        readStageMachineIdentity().machineIdSha256 !== binding.machineIdSha256)
      throw Error('Local user pair authorization changed');
    const observation = checkExecution(root.directory, purpose, timeout);
    initial ??= observation.identity;
    const now = performance.now();
    if (now >= deadline || !same(initial, observation.identity))
      throw Error('The active user pair lease changed or expired');
    deadline = Math.min(limit, now + observation.remaining);
    root.check();
    revoked.throwIfAborted();
  }
  const close = () => channel?.destroy();
  try {
    check();
    const worker = start(structuredClone(binding), revoked);
    channel = worker.channel;
    revoked.addEventListener('abort', close, { once: true });
    const frame = Buffer.from(purpose);
    let offset = 0, confirmations = 0, pending = false, confirmed = false;
    const consume = async (data: Buffer) => {
      try {
        const length = Math.min(data.length, frame.length - offset);
        if (pending || !data.length || data.length > length + 1 ||
            !frame.subarray(offset, offset + length).equals(data.subarray(0, length)))
          throw Error('Foreign lease challenge');
        offset += length;
        if (length === data.length) return;
        const fresh = data[length];
        if (fresh !== 1 && (fresh !== 0 || !confirmations)) throw Error('Unknown or premature lease challenge');
        check();
        if (fresh === 1) {
          pending = true;
          await authority.confirm();
          check();
          pending = false;
          confirmations++;
        }
        confirmed = fresh === 1;
        offset = 0;
        worker.channel.write(Buffer.of(1));
      } catch { stop.abort(); }
    };
    channel.on('error', () => stop.abort());
    channel.on('data', (data: Buffer) => { void consume(data); });
    timer = setInterval(() => { try { check(); } catch { stop.abort(); } }, 1000);
    timer.unref();
    if (revoked.aborted) close();
    const result = await worker.exited;
    check();
    if (confirmations < 2 || offset || pending || !confirmed) throw Error('Missing completed lease exchange');
    return result;
  } finally {
    if (timer) clearInterval(timer);
    stop.abort();
    revoked.removeEventListener('abort', close);
    root.close();
  }
}
