import { createHash } from 'node:crypto';
import { z } from 'zod';

// The coordinator derives both edges from its private rollout history. Never
// accept a path, an age threshold or an unqualified "remove these hashes".
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const edge = z.strictObject({
  previous: hash, candidate: hash, selectionRevision: z.int().positive(), ownerId: z.uuid(),
});
export const runtimeRetention = z.strictObject({
  scope: z.enum(['system', 'user']), review: hash, hostReview: hash, commandId: hash.optional(),
  before: edge, after: edge, earlier: edge.optional(),
}).refine(({ scope, commandId, before, after, earlier }) =>
  (scope === 'user') === !!commandId && before.candidate === after.previous &&
  before.selectionRevision + 1 === after.selectionRevision && before.ownerId !== after.ownerId &&
  new Set([before.previous, after.previous, after.candidate]).size === 3 &&
  (!earlier || earlier.candidate === before.previous && earlier.selectionRevision + 1 === before.selectionRevision));
export type RuntimeRetention = z.infer<typeof runtimeRetention>;
export type RetentionReview = Omit<RuntimeRetention, 'before' | 'earlier'>;

export function retentionPurpose(input: RuntimeRetention) {
  return 'fleet accepted runtime ' + createHash('sha256').update(JSON.stringify(runtimeRetention.parse(input))).digest('hex');
}

export function readRetention(hex: string) {
  if (!hex || hex.length > 4096) throw Error('Missing or oversized runtime history');
  const value = runtimeRetention.parse(JSON.parse(Buffer.from(hex, 'hex').toString('utf8')));
  if (Buffer.from(JSON.stringify(value)).toString('hex') !== hex) throw Error('Noncanonical runtime history');
  return value;
}
