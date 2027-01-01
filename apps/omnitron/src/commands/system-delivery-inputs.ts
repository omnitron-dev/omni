import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

import { directEvidence, directSequence } from '../shared/direct-rehearsal.js';
import { parsePairPlan } from './systemd-pair-plan.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.string().regex(/^[a-f0-9]{40}$/);
const positive = z.int().positive();
const decimal = z.string().regex(/^[1-9]\d*$/).refine(value => Number.isSafeInteger(Number(value)));
const nativeBuild = z.strictObject({
  schema: z.literal(1), commit: revision, previous: revision, platform: z.literal('linux'),
  arch: z.literal('x64'), node: z.enum(['v22.23.4', 'v24.10.0']), runtime: digest, runId: positive,
  attempt: positive, archive: digest, bytes: positive.max(2 * 1024 ** 3),
});
const roundTrip = (count: number) => z.strictObject({
  stacks: z.literal(count), applications: z.literal(count), hostReview: digest, review: digest,
  revisions: z.tuple([positive, positive, positive]),
});
const provenance = {
  intent: z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
  workflow: revision, run: decimal, attempt: decimal, operator: revision, operatorDigest: digest,
  applied: z.literal(true), restored: z.literal(true), finalRevision: positive, resultSha256: digest,
};
const userPair = z.strictObject({
  schema: z.literal(1), scope: z.literal('user'), owner: digest, backend: digest, operator: digest,
  applied: z.literal(true), restored: z.literal(true), resultSha256: digest,
});
const rehearsal = z.discriminatedUnion('schema', [
  z.strictObject({ schema: z.literal(2), ...provenance, builds: z.tuple([nativeBuild, nativeBuild, nativeBuild]),
    mixed: roundTrip(2), retained: roundTrip(3) }),
  z.strictObject({ schema: z.literal(3), ...provenance, builds: z.tuple([nativeBuild, nativeBuild]), ...directEvidence,
    userPair: userPair.optional() }),
]);

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const compact = (value: unknown) => Buffer.from(JSON.stringify(value));

function checkReview(descriptor: Buffer, review: string) {
  if (descriptor.length > 1024 ** 2 || sha256(descriptor) !== review)
    throw Error('System delivery descriptor differs from its independent review');
}

function readInput(bytes: Buffer, allowCompact = false): unknown {
  if (!bytes.length || bytes.length > 1024 ** 2) throw Error('Invalid system delivery input size');
  const value: unknown = JSON.parse(bytes.toString('utf8'));
  // Reject duplicate keys, invalid UTF-8 and ambiguous representations before using any field.
  if (!bytes.equals(Buffer.from(JSON.stringify(value, null, 2) + '\n')) && !(allowCompact && bytes.equals(compact(value))))
    throw Error('Unexpected system delivery input encoding');
  return value;
}

/** The reviewed descriptor commits to both CI documents and every native receipt for that route. */
export function verifyOperatorInputs(descriptor: Buffer, review: string, native: Buffer, proof: Buffer) {
  checkReview(descriptor, review);
  const receipt = nativeBuild.safeParse(readInput(native, true));
  const result = rehearsal.safeParse(readInput(proof));
  if (!receipt.success || !result.success) throw Error('Invalid native receipt or system transition proof');
  const { operator, operatorDigest, workflow, builds, run, finalRevision } = result.data;
  const { archive: archiveSha256, bytes } = receipt.data;
  const expected = { schema: 1, kind: 'system-transition-operator', activationAuthorized: false, operator,
    operatorDigest, nativeSha256: sha256(native), archiveSha256, bytes, proofSha256: sha256(proof) };
  if (!descriptor.equals(compact(expected))) throw Error('Operator descriptor does not bind these native and rehearsal inputs');

  const chain = [...builds, receipt.data];
  if (workflow !== operator || receipt.data.commit !== operator || receipt.data.runtime !== operatorDigest ||
      chain.some((item, index) => item.node !== receipt.data.node || item.commit === item.previous || item.runId === Number(run) ||
        (index > 0 && item.previous !== chain[index - 1]!.commit)) ||
      (['commit', 'runtime', 'archive', 'runId'] as const).some(key => new Set(chain.map(item => item[key])).size !== chain.length))
    throw Error('Expected consecutive native builds and an independent operator');
  if (result.data.schema === 3) {
    if (!directSequence.safeParse(result.data).success)
      throw Error('Missing automatic rollback followed by a completed direct transition and return');
    const pair = result.data.userPair;
    if (pair && (pair.owner !== result.data.builds[0].runtime || pair.backend !== result.data.builds[1].runtime ||
        pair.operator !== operatorDigest || pair.resultSha256 === result.data.resultSha256))
      throw Error('User manager rehearsal differs from the independent operator or its native builds');
  } else {
    const { mixed, retained } = result.data;
    const [start, applied, restored] = mixed.revisions;
    if (new Set([mixed.hostReview, mixed.review, retained.hostReview, retained.review]).size !== 4 ||
        applied !== start + 1 || restored !== applied + 1 || !retained.revisions.every(value => value === restored + 1) ||
        finalRevision !== retained.revisions[2] + 1)
      throw Error('Missing completed mixed and retained transitions and returns');
  }
  return { operator, operatorDigest, archiveSha256, bytes, builds,
    ...(result.data.schema === 3 && result.data.userPair && { userPair: result.data.userPair }) };
}

/** The saved file and the compact host assessment have distinct digests. Neither authorizes activation. */
export function verifyPlanInputs(descriptor: Buffer, review: string, plan: Buffer, nodeId: string,
  operator: ReturnType<typeof verifyOperatorInputs>) {
  checkReview(descriptor, review);
  const raw = readInput(plan);
  const hostReview = sha256(compact(raw)), planSha256 = sha256(plan);
  const expected = { schema: 1, kind: 'system-transition-plan', activationAuthorized: false,
    operator: operator.operator, operatorDigest: operator.operatorDigest, planSha256, hostReview };
  if (!descriptor.equals(compact(expected))) throw Error('Plan descriptor does not bind this operator and saved host plan');
  const binding = parsePairPlan(raw, hostReview);
  const inputs = z.discriminatedUnion('schema', [
    z.object({ schema: z.literal(4), ownerBaseline: nativeBuild, baseline: nativeBuild, candidate: nativeBuild }),
    z.object({ schema: z.literal(5), baseline: nativeBuild, candidate: nativeBuild }),
  ]).safeParse(raw);
  if (!inputs.success || binding.nodeId !== nodeId || !isDeepStrictEqual(inputs.data.schema === 5
    ? [inputs.data.baseline, inputs.data.candidate]
    : [inputs.data.ownerBaseline, inputs.data.baseline, inputs.data.candidate], operator.builds))
    throw Error('Expected the reviewed node and the exact native builds for the rehearsed transition');
  return { hostReview, planSha256 };
}
