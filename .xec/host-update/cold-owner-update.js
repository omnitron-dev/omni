// @ts-check
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

/**
 * The adapter owns the host fence, payment drain, retained launch definitions
 * and durable operation receipts. Every mutation must compare expected again
 * under that fence. A null applications digest requires proof of a full stop.
 * Unknown or partial observations must reject. All successful starts include
 * the identities and generations of the complete reviewed application set.
 *
 * @typedef {Readonly<{scope:string, owner:string, guardian:string, backend:string, revision:number,
 *   ownerId:string, ownerPid:number, guardianPid:number, backendPid:number, applications:string|null}>} ColdState
 * @typedef {Readonly<{scope:string, before:ColdState, target:string, userPairReview?:string}>} ColdPlan
 * @typedef {'stop'|'replace'|'start'|'restore'|'verify'} Action
 * @typedef {'forward'|'rollback'} Direction
 */
/**
 * @template {Action} T
 * @typedef {Readonly<{action:T, direction:Direction, id:string, review:string, target:string, expected:ColdState}>} Command
 */
/**
 * A refusal certifies that the command cannot still take effect. Timeout,
 * disconnect and cancellation are never refusals. The receiver must persist
 * the command ID and its actual terminal state before acknowledging a write.
 * @typedef {Readonly<{id:string, outcome:'applied'|'refused', state:ColdState}>} Receipt
 * @typedef {{
 *   userPair?:(action:'review'|'verify'|'verify-restore')=>Promise<import('../../apps/omnitron/src/commands/service-resident-pair.js').ResidentUserPairReview>,
 *   read:(lost?:Command<Action>)=>Promise<{state:ColdState, receipt?:Receipt}>,
 *   stop:(command:Command<'stop'>)=>Promise<Receipt>,
 *   replace:(command:Command<'replace'>)=>Promise<Receipt>,
 *   start:(command:Command<'start'>)=>Promise<Receipt>,
 *   restore:(command:Command<'restore'>)=>Promise<Receipt>,
 *   verify:(command:Command<'verify'>)=>Promise<boolean>
 * }} ColdAdapter
 */

/** @param {unknown} value */
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** @param {string} value */
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
/** @param {string} value */
const identity = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(value);

/** @param {ColdState} input */
function snapshot(input) {
  const { scope, owner, guardian, backend, revision, ownerId, ownerPid, guardianPid, backendPid, applications } = input;
  const value = { scope, owner, guardian, backend, revision, ownerId, ownerPid, guardianPid, backendPid, applications };
  const pids = [ownerPid, guardianPid, backendPid];
  if (!isDeepStrictEqual(input, value) || !identity(scope) || !identity(ownerId) ||
      ![owner, guardian, backend].every(digest) || owner !== guardian ||
      !Number.isSafeInteger(revision) || revision < 1 || !pids.every(pid => Number.isSafeInteger(pid) && pid > 1) ||
      new Set(pids).size !== 3 || (applications !== null && !digest(applications)))
    throw Error('Incomplete cold owner observation');
  return Object.freeze(value);
}

/** @param {ColdPlan} plan */
export function reviewColdOwnerUpdate(plan) {
  const { scope, target, userPairReview } = plan;
  const before = snapshot(plan.before);
  if (userPairReview !== undefined && !digest(userPairReview)) throw Error('Invalid user pair review');
  const pair = userPairReview === undefined ? {} : { userPairReview };
  if (!isDeepStrictEqual(plan, { scope, before, target, ...pair }) || before.scope !== scope ||
      before.backend !== target || before.owner === target || before.applications === null)
    throw Error('Expected a running owner pair with its replacement backend already selected');
  return hash({ protocol: 'cold-owner-update@1', scope, before, target, ...pair });
}

/**
 * Execute exactly one reviewed transition under the caller's exclusive fence.
 * A thrown command is reconciled by reading its receipt once. A changed
 * generation never authorizes stopping or starting a different workload.
 * @param {ColdPlan} plan
 * @param {string} review
 * @param {ColdAdapter} adapter
 * @param {AbortSignal} [signal] Cancellation is honored up to the first stop. After dispatch the fence must survive reconciliation and return.
 */
export async function runColdOwnerUpdate(plan, review, adapter, signal) {
  signal?.throwIfAborted();
  if (reviewColdOwnerUpdate(plan) !== review) throw Error('Cold owner review changed');
  const before = snapshot(plan.before);
  for (const key of /** @type {const} */ (['read', 'stop', 'replace', 'start', 'verify', 'restore']))
    if (typeof adapter[key] !== 'function') throw Error('Incomplete cold owner adapter');
  const expectedPair = plan.userPairReview;
  if ((expectedPair !== undefined) !== (typeof adapter.userPair === 'function'))
    throw Error('A user pair requires both its reviewed identity and its qualified receiver');
  /** @type {string|undefined} */
  let pairCommand;
  /** @param {'review'|'verify'|'verify-restore'} action */
  const confirmPair = async action => {
    if (expectedPair === undefined) return;
    if (typeof adapter.userPair !== 'function') throw Error('Missing user pair receiver');
    const result = await adapter.userPair(action);
    const owner = before.owner, backend = before.backend;
    if (result?.scope !== 'user' || result.review !== expectedPair || result.commandId !== pairCommand || result.revision !== before.revision ||
        result.selectionRevision !== before.revision || !digest(result.from?.record) || !digest(result.to?.record) ||
        result.from.record === result.to.record ||
        !isDeepStrictEqual(result.from, { owner, guardian: owner, backend, record: result.from.record }) ||
        !isDeepStrictEqual(result.to, { owner: backend, guardian: backend, backend, record: result.to.record }) ||
        !isDeepStrictEqual(result.active, action === 'verify' ? result.to : result.from))
      throw Error('The registered user pair or selected backend differs from its review');
  };
  let state = before;
  /** @type {string[]} */
  const reconciled = [];
  const generations = new Set([before.applications]);
  const owners = new Set([before.ownerId]);
  const assertCurrent = async () => {
    if (!isDeepStrictEqual(snapshot((await adapter.read()).state), state)) throw Error('Cold owner identity changed');
  };
  /** @template {Action} T @param {T} action @param {Direction} direction */
  const command = (action, direction) => {
    const target = direction === 'forward' ? before.backend : before.owner;
    const request = { review, direction, action, target, expected: state };
    return Object.freeze({ ...request, id: hash(request) });
  };
  /**
   * @template {Exclude<Action,'verify'>} T
   * @param {T} action
   * @param {Direction} direction
   * @param {(request:Command<T>) => Promise<Receipt>} invoke
   */
  const mutate = async (action, direction, invoke) => {
    if (action === 'stop' && expectedPair !== undefined)
      await confirmPair(direction === 'forward' ? 'review' : 'verify');
    await assertCurrent();
    if (action === 'stop' && direction === 'forward') signal?.throwIfAborted();
    const request = command(action, direction);
    let receipt, observed;
    try {
      receipt = await invoke.call(adapter, request);
    } catch (cause) {
      const recovered = await adapter.read(request);
      if (!recovered.receipt) throw Error('Unconfirmed cold owner operation: ' + action, { cause });
      receipt = recovered.receipt;
      observed = snapshot(recovered.state);
      reconciled.push(direction + ':' + action);
    }
    const next = snapshot(observed ?? (await adapter.read()).state);
    if (receipt?.id !== request.id || !isDeepStrictEqual(snapshot(receipt.state), next))
      throw Error('Cold owner receipt and live identity disagree');
    if (receipt.outcome === 'refused' && isDeepStrictEqual(next, state) &&
        direction === 'forward' && (action === 'start' || action === 'replace')) return false;
    if (receipt.outcome !== 'applied') throw Error('Cold owner operation refused: ' + action);
    if (action === 'replace' || action === 'restore') {
      if (state.applications !== null || next.applications !== null || next.scope !== before.scope ||
          next.owner !== request.target || next.backend !== before.backend || next.revision !== before.revision ||
          owners.has(next.ownerId) || next.ownerPid === state.ownerPid || next.guardianPid === state.guardianPid ||
          next.backendPid === state.backendPid) throw Error('Unexpected cold owner replacement');
      pairCommand = request.id;
      if (expectedPair !== undefined) await confirmPair(action === 'replace' ? 'verify' : 'verify-restore');
      owners.add(next.ownerId);
    } else {
      if (!isDeepStrictEqual(next, { ...state, applications: next.applications }) ||
          (action === 'stop' ? state.applications === null || next.applications !== null :
            state.applications !== null || next.applications === null || generations.has(next.applications)))
        throw Error('Unexpected application transition: ' + action);
      if (next.applications !== null) generations.add(next.applications);
    }
    state = next;
    return true;
  };
  /** @param {Direction} direction */
  const verify = async direction => {
    await assertCurrent();
    const accepted = await adapter.verify(command('verify', direction));
    await assertCurrent();
    if (typeof accepted !== 'boolean') throw Error('Missing cold owner verification');
    return accepted;
  };
  await mutate('stop', 'forward', adapter.stop);
  const replaced = await mutate('replace', 'forward', adapter.replace);
  const started = replaced && await mutate('start', 'forward', adapter.start);
  const forward = state;
  if (started && await verify('forward')) return { status: 'verified', review, forward, reconciled };
  const reason = !replaced ? 'replace-refused' : !started ? 'start-refused' : 'verification-failed';
  if (started) await mutate('stop', 'rollback', adapter.stop);
  if (replaced) await mutate('restore', 'rollback', adapter.restore);
  await mutate('start', 'rollback', adapter.start);
  if (!await verify('rollback')) throw Error('Restored owner verification failed');
  return { status: 'rolled-back', reason, review, forward, restored: state, reconciled };
}
