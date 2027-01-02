import { createHash } from 'node:crypto';
import { z } from 'zod';

const sha = z.string().regex(/^[0-9a-f]{64}$/);
/** Constructed by Fleet solely from two independently verified ordinary
 * installations. There is no caller-selected path or cleanup RPC. */
export const receiverRetention = z.strictObject({
  inboxId: z.uuidv4(), review: sha, artifact: sha, sshFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
  prior: z.strictObject({ inboxId: z.uuidv4(), review: sha, artifact: sha, archive: sha, bytes: z.int().positive().max(2 ** 31),
    verifier: sha, manifest: sha }),
}).refine(q => q.inboxId !== q.prior.inboxId && q.artifact !== q.prior.artifact && q.review !== q.prior.review);
export type ReceiverRetention = z.infer<typeof receiverRetention>;
export function retentionPurpose(command: ReceiverRetention) {
  return 'passive receiver install ' + createHash('sha256').update(JSON.stringify(receiverRetention.parse(command))).digest('hex');
}
