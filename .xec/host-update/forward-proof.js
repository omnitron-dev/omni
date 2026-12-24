import { isDeepStrictEqual } from 'node:util';
import { digest } from './inventory.js';
import { sha256 } from './tree-verifier.js';

// This is a second host in the very same run. It proves neither the identity
// of a production recipient nor the authority to start any of its services.
export function forwardProof(outcome, binding) {
  const { hostReview, original, successor, native, held, accepted, selector, resources, image, payload,
    before, replacement, blocked, serving, revision } = outcome ?? {};
  const identities = [hostReview, original, successor, native, held, accepted, selector, resources,
    image, payload, before, replacement, blocked, serving];
  const evidence = { hostReview, original, successor, native, held, accepted, selector, resources, image, payload,
    before, replacement, blocked, serving, revision, stacks: 3, applications: 3, containers: 3, effects: 7,
    originalRefused: true, bothReplaced: true, startupHeld: true, staleReviewDenied: true,
    acceptedTwice: true, nativeUnchanged: true };
  if (!identities.every(digest) || new Set(identities).size !== identities.length ||
      !Number.isSafeInteger(revision) || revision <= 0 || !isDeepStrictEqual(outcome, evidence))
    throw Error('Incomplete or inconsistent forward recovery evidence');
  const { workflow, operator, operatorDigest, builds, run, attempt, intent } = binding;
  return { schema: 1, kind: 'system-transition-forward', activationAuthorized: false,
    workflow, operator, operatorDigest, builds, run, attempt, intent, evidence,
    resultSha256: sha256(JSON.stringify(evidence)) };
}

export function checkForwardProof(bytes, binding) {
  const result = JSON.parse(bytes.toString('utf8'));
  const expected = forwardProof(result?.evidence, binding);
  if (!bytes.equals(Buffer.from(JSON.stringify(expected, null, 2) + '\n')))
    throw Error('Forward recovery proof differs from the independent system transition');
  return expected;
}
