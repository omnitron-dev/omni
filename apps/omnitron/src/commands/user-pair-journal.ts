import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { OMNITRON_HOME } from '../config/defaults.js';
import { writePrivateRecord } from '../daemon/execution-journal.js';
import { readOwnedServiceBytes } from './service-record.js';
import type { ResidentPairRequest } from './service-resident-pair.js';
import type { UserPairGeneration } from './user-pair-native.js';
import type { UserPairLease } from './user-pair-receiver.js';

export type UserLifecycleIntent = Exclude<ReturnType<UserPairLease['current']>, { action: 'review' }> &
  { coldReview: string } & ({ action: 'apply' } | { action: 'restore'; applyCommandId: string });
export interface UserLifecycleLease extends UserPairLease { current(): Readonly<UserLifecycleIntent> }
export interface UserLifecycleResult {
  action: 'apply' | 'restore'; review: string; commandId: string; coldReview: string; generation: UserPairGeneration;
}

const stages = ['stop-guardian', 'stop-owner', 'stopped', 'publish', 'reload', 'start-owner', 'start-guardian', 'verify', 'verified'] as const;
type Stage = typeof stages[number];
type Entry = {
  protocol: 1; request: ResidentPairRequest; intent: UserLifecycleIntent;
  stage: Stage; generation?: UserPairGeneration;
};

const sha = (s: unknown) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const journal = path.join(OMNITRON_HOME, 'runtime/resident-user-lifecycle');
function read(file: string): Entry | null {
  try {
    const entry = JSON.parse(readOwnedServiceBytes(file, process.getuid!(), 16 * 1024, true).toString('utf8')) as Entry;
    if (entry?.protocol !== 1 || !sha(entry.intent?.commandId) || !stages.includes(entry.stage) ||
        (entry.stage === 'verified') !== !!entry.generation)
      throw Error('Invalid user lifecycle receipt');
    return entry;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function generation(g: UserPairGeneration): UserPairGeneration {
  const { ownerId, ownerPid, guardianPid, backendPid, epoch } = g;
  const pids = [ownerPid, guardianPid, backendPid];
  if (typeof ownerId !== 'string' || !ownerId || !Number.isSafeInteger(epoch) || epoch < 1 ||
      pids.some(pid => !Number.isSafeInteger(pid) || pid < 2) || new Set(pids).size !== 3)
    throw Error('Invalid lifecycle generation');
  return { ownerId, ownerPid, guardianPid, backendPid, epoch };
}

/** No automatic resumption. Every command writes its next effect before dispatch.
 * Only a confirmed terminal entry can be superseded under the shared kernel lock. */
export function userLifecycleJournal(lease: UserLifecycleLease, input: ResidentPairRequest) {
  const signal = lease.signal;
  signal.throwIfAborted();
  const intent = Object.freeze(structuredClone(lease.current()));
  const { hostReview, action, commandId, review, coldReview } = intent;
  const request = Object.freeze({ ...input });
  if (process.platform !== 'linux' || !process.getuid?.() || !['apply', 'restore'].includes(action) ||
      ![review, commandId, coldReview, hostReview].every(sha) || intent.epoch > Number.MAX_SAFE_INTEGER - 2 ||
      (action === 'restore' && (!sha(intent.applyCommandId) || commandId === intent.applyCommandId)) ||
      !same(intent, { ...generation(intent), hostReview, action, commandId, review, coldReview,
        ...(action === 'restore' && { applyCommandId: intent.applyCommandId }) }) ||
      request.hostReview !== hostReview || !same(request, { hostReview, owner: input.owner, guardian: input.owner,
        backend: input.target, target: input.target, revision: input.revision }))
    throw Error('Invalid lifecycle command or review');
  function check() {
    signal.throwIfAborted();
    if (lease.signal !== signal || !same(lease.current(), intent)) throw Error('User lifecycle lease changed');
  }
  const file = journal + '.json';
  const archive = (id: string) => journal + '-' + id + '.json';
  const successor = (g: UserPairGeneration) => {
    const next = generation(g);
    if (next.epoch !== intent.epoch + 2 || next.ownerId === intent.ownerId ||
        new Set([next.ownerPid, next.guardianPid, next.backendPid, intent.ownerPid, intent.guardianPid, intent.backendPid]).size !== 6)
      throw Error('Missing fresh owner and controller generations');
    return next;
  };
  let expected: Entry | null = null;
  function guard() {
    if (!same(read(file), expected)) throw Error('User lifecycle journal changed');
    check();
  }
  return {
    request, intent, check, guard,
    locked<T>(body: () => Promise<T>) { return withKernelFileLock(journal + '.lock', body, 0); },
    async begin() {
      check();
      if (expected || read(archive(commandId))) throw Error('User lifecycle command already issued');
      const prior = read(file);
      if (prior && (prior.stage !== 'verified' || prior.intent.commandId === commandId))
        throw Error('User lifecycle command already issued or another operation remains unconfirmed');
      if (intent.action === 'restore' && (prior?.intent.action !== 'apply' || prior.intent.commandId !== intent.applyCommandId ||
          prior.intent.coldReview !== coldReview || prior.intent.review !== review || !same(prior.request, request) ||
          !same(prior.generation, generation(intent))))
        throw Error('No matching confirmed user lifecycle predecessor');
      if (prior) {
        const name = archive(prior.intent.commandId);
        const saved = read(name);
        if (!saved) await writePrivateRecord(name, prior);
        if (!same(read(name), prior)) throw Error('A previous user lifecycle command changed');
      }
      expected = prior;
      guard();
    },
    async enter(stage: Stage, after?: UserPairGeneration) {
      guard();
      const next = expected?.stage === 'verified' || !expected ? 0 : stages.indexOf(expected.stage) + 1;
      if (stages[next] !== stage || (stage === 'verified') !== !!after) throw Error('Unexpected user lifecycle effect');
      const entry: Entry = { protocol: 1, request, intent, stage, ...(after && { generation: successor(after) }) };
      await writePrivateRecord(file, entry);
      expected = entry;
      guard();
    },
    terminal(): UserLifecycleResult {
      check();
      const saved = read(file);
      if (!saved?.generation || saved.stage !== 'verified' || !same(saved.request, request) || !same(saved.intent, intent))
        throw Error('User lifecycle has no matching verified result');
      return { action, commandId, review, coldReview, generation: successor(saved.generation) };
    },
  };
}
