import { createHash } from 'node:crypto';
import { z } from 'zod';

const digest = z.string().regex(/^[0-9a-f]{64}$/);

// This request can only inspect the current selection on a registered receiver.
// No remote path, account override or new selection is accepted.
export const userEnrollmentRequest = z.strictObject({
  schema: z.literal(1),
  scope: z.literal('user'),
  activationAuthorized: z.literal(false),
  recipient: z.strictObject({
    nodeId: z.uuid(), endpointSha256: digest, sshFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
  }),
  receiver: z.strictObject({ inboxId: z.uuidv4(), manifest: digest, review: digest }),
  observerArtifact: digest,
  current: digest,
}).refine(value => value.observerArtifact !== value.current, 'The observer must be independent of the selected runtime');

export const userEnrollment = userEnrollmentRequest.safeExtend({
  account: z.strictObject({ uid: z.int().positive(), gid: z.int().positive(), homeSha256: digest }),
  machineIdSha256: digest,
  revision: z.int().positive().max(Number.MAX_SAFE_INTEGER - 2),
  selectionSha256: digest,
  bootId: z.uuid(),
});

export type UserEnrollmentRequest = z.infer<typeof userEnrollmentRequest>;
export type UserEnrollment = z.infer<typeof userEnrollment>;

export function encodeUserEnrollmentRequest(input: UserEnrollmentRequest) {
  return Buffer.from(JSON.stringify(userEnrollmentRequest.parse(input))).toString('base64url');
}

export function decodeUserEnrollmentRequest(encoded: string): UserEnrollmentRequest {
  if (typeof encoded !== 'string' || encoded.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(encoded))
    throw Error('Invalid user enrollment request');
  const input = userEnrollmentRequest.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')));
  if (encodeUserEnrollmentRequest(input) !== encoded) throw Error('Expected a canonical user enrollment request');
  return input;
}

export function userEnrollmentPurpose(input: UserEnrollmentRequest) {
  return 'user enrollment ' + createHash('sha256').update(encodeUserEnrollmentRequest(input)).digest('hex');
}

export function confirmUserEnrollment(request: UserEnrollmentRequest, result: unknown): UserEnrollment {
  const observation = userEnrollment.parse(result);
  const { recipient, observerArtifact, receiver, current, schema, scope, activationAuthorized } = observation;
  if (encodeUserEnrollmentRequest(request) !== encodeUserEnrollmentRequest({
    recipient, observerArtifact, receiver, current, schema, scope, activationAuthorized,
  })) throw Error('Enrollment belongs to another recipient, receiver or selection');
  return observation;
}
