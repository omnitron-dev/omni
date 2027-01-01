import { createHash } from 'node:crypto';
import { z } from 'zod';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const operation = z.enum(['review', 'complete', 'inspect']);
const selector = z.strictObject({
  inboxId: z.uuidv4(), manifest: digest, review: digest,
  inspector: z.uuidv4(), inspectorManifest: digest, inspectorReview: digest,
}).refine(q => q.inboxId !== q.inspector);

/** The caller can select only two existing, independently bound controller imports. */
export const receiverCompletionRequest = selector.safeExtend({ operation, completion: digest.optional() })
  .refine(q => (q.operation === 'review') === (q.completion === undefined));
export type ReceiverCompletionRequest = z.infer<typeof receiverCompletionRequest>;

const plan = z.strictObject({
  schema: z.literal(1), kind: z.literal('passive-receiver-completion'), activationAuthorized: z.literal(false),
  selector, nodeId: z.uuid(), endpointSha256: digest, sshFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
  receiverArtifact: digest, previousArtifact: digest, inspectorArtifact: digest,
  manifestSha256: digest, archive: digest, bytes: z.int().positive().max(2 * 1024 ** 3),
}).refine(p => new Set([p.receiverArtifact, p.previousArtifact, p.inspectorArtifact]).size === 3);
export type ReceiverCompletionPlan = z.infer<typeof plan>;
export const completionDigest = (p: ReceiverCompletionPlan) =>
  createHash('sha256').update(JSON.stringify(plan.parse(p))).digest('hex');

// The final read-only capability check runs within the complete operation's
// lease. It must succeed before the controller spends its one dispatch.
const command = z.strictObject({ operation: operation.or(z.literal('preflight')), plan, completion: digest })
  .refine(c => c.completion === completionDigest(c.plan));
export type ReceiverCompletionCommand = z.infer<typeof command>;
export const completionPurpose = (c: ReceiverCompletionCommand) =>
  'receiver completion ' + (c.operation === 'preflight' ? 'complete' : c.operation) + ' ' + c.completion;
export function encodeCompletion(c: ReceiverCompletionCommand) {
  return Buffer.from(JSON.stringify(command.parse(c))).toString('base64url');
}
export function decodeCompletion(text: string): ReceiverCompletionCommand {
  if (typeof text !== 'string' || text.length > 4096 || !/^[a-zA-Z0-9_-]+$/.test(text)) throw Error('Invalid receiver completion');
  const c = command.parse(JSON.parse(Buffer.from(text, 'base64url').toString('utf8')));
  if (encodeCompletion(c) !== text) throw Error('Noncanonical receiver completion');
  return c;
}

export function completionReceipt(c: ReceiverCompletionCommand) {
  const { selector: q, receiverArtifact, inspectorArtifact, previousArtifact } = c.plan;
  return {
    schema: 1, kind: 'passive-receiver-completion', activationAuthorized: false, selected: false,
    originalOutcome: 'unknown', phase: c.operation === 'review' || c.operation === 'preflight' ? 'reviewed' : 'published',
    ...q, receiverArtifact, inspectorArtifact, previousArtifact, completion: c.completion,
  } as const;
}
export type ReceiverCompletionReceipt = ReturnType<typeof completionReceipt>;
