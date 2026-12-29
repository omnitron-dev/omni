import { z } from 'zod';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.int().positive();
const roundTrip = z.strictObject({
  stacks: z.literal(3), applications: z.literal(3), hostReview: sha, review: sha,
  revisions: z.tuple([revision, revision, revision]),
});

// An explicit recovery of an accepted update cannot stand in for an
// independent failure followed by an unattended return. Both the controller
// and the recipient check the same continuous chain of revisions.
export const directEvidence = {
  automaticReturn: roundTrip.extend({
    phase: z.literal('rolled-back'), failedGenerationSha256: sha,
    observations: z.int().min(3), unhealthyMs: z.int().min(30_000),
  }),
  direct: roundTrip,
  finalRevision: revision,
};

export const directSequence = z.object(directEvidence).refine(({ automaticReturn: failed, direct, finalRevision }) => {
  const [initial, failedAt, recovered] = failed.revisions;
  const [start, applied, restored] = direct.revisions;
  return new Set([failed.hostReview, failed.review, direct.hostReview, direct.review]).size === 4 &&
    failedAt === initial + 1 && recovered === failedAt + 1 && start === recovered &&
    applied === start + 1 && restored === applied + 1 && finalRevision === restored;
});
