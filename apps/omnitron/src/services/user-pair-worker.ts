import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { ResidentPairRequest } from '../commands/service-resident-pair.js';
import type { UserLifecycleLease, UserLifecycleResult } from '../commands/user-pair-journal.js';
import { OMNITRON_HOME } from '../config/defaults.js';
import {
  userPairBinding, userPairInvocation, userPairPurpose, userPairResult, type UserPairBinding, type UserPairInvocation,
} from './user-pair-binding.js';

type Receiver = (lease: UserLifecycleLease, request: ResidentPairRequest) => Promise<UserLifecycleResult>;

/** Only for the qualified instance-account worker, after its irreversible
 * credential drop. The inherited socket is never selected by an RPC or CLI.
 * One outstanding synchronous request. A stale, missing or late answer cannot
 * authorize a subsequent native operation, even when the event loop is busy. */
export async function runUserPairWorker(input: UserPairInvocation, approved: UserPairBinding,
  receiver: { execute: Receiver; observe: Receiver }) {
  const invocation = userPairInvocation.parse(input);
  const binding = userPairBinding.parse(approved);
  const { uid, gid, homeSha256 } = binding.account;
  const fd = 3;
  if (process.platform !== 'linux' || process.getuid?.() !== uid || process.geteuid?.() !== uid ||
      process.getgid?.() !== gid || process.getegid?.() !== gid || process.getgroups!().includes(0) ||
      createHash('sha256').update(OMNITRON_HOME).digest('hex') !== homeSha256 ||
      process.env['OMNITRON_HOME'] !== OMNITRON_HOME || fs.realpathSync(OMNITRON_HOME) !== OMNITRON_HOME ||
      process.env['XDG_RUNTIME_DIR'] !== '/run/user/' + uid ||
      process.env['DBUS_SESSION_BUS_ADDRESS'] !== 'unix:path=/run/user/' + uid + '/bus' ||
      !fs.fstatSync(fd).isSocket()) throw Error('Unconfirmed user pair worker enrollment');
  const frame = Buffer.from(userPairPurpose(invocation, binding));
  const intent = Object.freeze(binding.intent);
  const stop = new AbortController();
  const { signal } = stop;
  function current() {
    signal.throwIfAborted();
    const reply = Buffer.alloc(1);
    const deadline = performance.now() + 5000;
    try {
      if (fs.writeSync(fd, frame) !== frame.length || fs.readSync(fd, reply) !== 1 ||
          reply[0] !== 1 || performance.now() >= deadline) throw Error('Unconfirmed lease exchange');
      return intent;
    } catch (error) {
      stop.abort();
      throw Error('Lost the independent user pair lease', { cause: error });
    }
  }
  const disconnect = () => stop.abort();
  process.once('disconnect', disconnect);
  // Also revoke a long-running Xec step that is awaiting a native reply.
  const heartbeat = setInterval(() => { try { current(); } catch { stop.abort(); } }, 1000);
  heartbeat.unref();
  try {
    current();
    const result = await receiver[invocation.operation](Object.freeze({ signal, current }), binding.request);
    current();
    return userPairResult(binding, result);
  } finally {
    clearInterval(heartbeat);
    process.off('disconnect', disconnect);
    stop.abort();
  }
}
