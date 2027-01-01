import { createHash } from 'node:crypto';
import { z } from 'zod';
import { userPairBinding } from './user-pair-binding.js';
import { userPairMaintenanceSchema } from './user-pair-maintenance-schema.js';

const { recipient, account, machineIdSha256, qualification, receiverArtifact, request } = userPairBinding.shape;
const siteSchema = userPairMaintenanceSchema.shape.sites.element;
const digest = request.shape.owner;
const scope = siteSchema.pick({ project: true, stack: true });
export const observedSite = siteSchema.omit({ holdReview: true });
export const userHoldOrigin = z.strictObject({
  requestId: z.uuidv4(), recipient, account, machineIdSha256, qualification, receiverArtifact,
  request: request.pick({ owner: true, target: true }), remote: scope, runtime: scope,
});
export const userHoldAction = z.enum(['review', 'hold', 'verify', 'release']);
export const userHoldInput = z.strictObject({
  operation: userHoldAction, origin: userHoldOrigin, review: digest.optional(), holdReview: digest.optional(),
}).refine(q => q.origin.request.owner !== q.origin.request.target &&
  (q.operation === 'review') === !q.review && (q.operation === 'release') === !!q.holdReview);
export const userHoldInvocation = z.strictObject({ input: userHoldInput, prefix: siteSchema.shape.prefix });
export const userHoldBaseline = z.strictObject({ bootId: z.uuid(), site: observedSite });
export const userHoldReply = z.strictObject({
  review: digest, baseline: userHoldBaseline, state: z.enum(['ready', 'held', 'released']),
  maintenance: userPairMaintenanceSchema.optional(),
}).refine(r => r.state === 'ready' ? !r.maintenance : r.maintenance?.sites.length === 1);
export type UserHoldInput = z.infer<typeof userHoldInput>;
export type UserHoldInvocation = z.infer<typeof userHoldInvocation>;
export type UserHoldReply = z.infer<typeof userHoldReply>;

const hash = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
export const userHoldReview = (origin: UserHoldInput['origin'], baseline: UserHoldReply['baseline']) =>
  hash(['user-pair-gateway@1', userHoldOrigin.parse(origin), userHoldBaseline.parse(baseline)]);
export const userHoldPurpose = (q: UserHoldInvocation) => 'user pair gateway ' + hash(userHoldInvocation.parse(q));

/** The installed operator accepts a closed selector, never arguments for
 * Docker or Redis. Re-encode after parsing to reject duplicate fields. */
export function userHoldBytes(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString('hex');
}

export function readUserHold<T>(schema: z.ZodType<T>, input: unknown): T {
  if (typeof input !== 'string' || input.length > 8192 || !/^[a-f0-9]+$/.test(input))
    throw Error('Invalid user maintenance selector');
  const parsed = schema.parse(JSON.parse(Buffer.from(input, 'hex').toString('utf8')));
  if (userHoldBytes(parsed) !== input) throw Error('Non-canonical user maintenance selector');
  return parsed;
}
