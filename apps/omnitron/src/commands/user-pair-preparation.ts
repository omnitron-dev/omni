import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { userPairBinding, userPairProposal, type UserPairBinding, type UserPairProposal } from '../services/user-pair-binding.js';
import { userPairMaintenanceReview } from '../services/user-pair-maintenance-schema.js';
import type { UserPairLease } from './user-pair-receiver.js';

export { userPairProposal, type UserPairProposal };

const hash = (body: unknown[]) => createHash('sha256').update(JSON.stringify(body)).digest('hex');

export function userPairPreparationReview(input: UserPairProposal) {
  return hash(['user-pair-prepare@1', userPairProposal.parse(input)]);
}

// A candidate for a separate, explicit import review. Preparing a plan never
// writes an approval, claims a command, or requests a service manager action.
function candidate(input: UserPairProposal, review: string, coldReview: string) {
  const { generation, request, stackReviews: _stops, ...identity } = input;
  const hostReview = userPairPreparationReview(input);
  const commandId = hash(['user-pair-apply@1', hostReview, review, coldReview]);
  const binding = { ...identity, activationAuthorized: true, request: { ...request, hostReview },
    intent: { ...generation, action: 'apply', hostReview, review, coldReview, commandId } };
  return userPairBinding.parse({ ...binding, maintenanceReview: userPairMaintenanceReview(binding) });
}

/** Reconstruct everything except the two seals read in the service account.
 * The worker never decides the recipient, the hold, the command or the action. */
export function reviewedUserPair(input: UserPairProposal, received: unknown): UserPairBinding {
  const result = userPairBinding.parse(received);
  const expected = candidate(userPairProposal.parse(input), result.intent.review, result.intent.coldReview);
  if (!same(result, expected)) throw Error('Different user pair preparation or command');
  return expected;
}

interface ReviewLease {
  readonly signal: AbortSignal;
  check(fresh?: boolean): void;
}

/** Called only after entering the enrolled account. The original lease is
 * challenged around preparation and around the re-read of the retained plan. */
export async function prepareReviewedUserPair(input: UserPairProposal, lease: ReviewLease): Promise<UserPairBinding> {
  const proposal = userPairProposal.parse(input);
  const { signal } = lease;
  const check = (fresh = false) => {
    signal.throwIfAborted();
    lease.check(fresh);
    signal.throwIfAborted();
    if (lease.signal !== signal || !same(input, proposal)) throw Error('User pair preparation changed');
  };
  check();
  const hostReview = userPairPreparationReview(proposal);
  const intent = Object.freeze({ ...proposal.generation, hostReview, action: 'review' as const });
  const reviewLease: UserPairLease = { signal, current() { check(); return intent; } };
  const { prepareUserPairUpdate } = await import('./user-pair-update.js');
  const { checkUserMaintenanceWorkload } = await import('./user-pair-maintenance.js');
  check(true);
  const { digest, plan } = await prepareUserPairUpdate(reviewLease,
    { ...proposal.request, hostReview }, proposal.stackReviews);
  check(true);
  const pair = plan.systemPair;
  if (!pair?.residentReview || pair.hostReview !== hostReview || !same(pair.userStops, proposal.stackReviews))
    throw Error('Different user pair plan or stop approvals');
  const binding = candidate(proposal, pair.residentReview, digest);
  await checkUserMaintenanceWorkload(binding);
  check(true);
  return binding;
}
