import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  confirmUserEnrollment, decodeUserEnrollmentRequest, encodeUserEnrollmentRequest, userEnrollmentPurpose,
  userEnrollmentRequest,
} from '../../src/shared/dto/user-enrollment.js';

const sha = (char: string) => char.repeat(64);
const request = userEnrollmentRequest.parse({
  schema: 1, scope: 'user', activationAuthorized: false,
  recipient: { nodeId: randomUUID(), endpointSha256: sha('1'), sshFingerprint: 'SHA256:' + 'a'.repeat(43) },
  receiver: { inboxId: randomUUID(), manifest: sha('2'), review: sha('3') },
  observerArtifact: sha('4'), current: sha('5'),
});
const result = {
  ...request, machineIdSha256: sha('6'), revision: 3, bootId: randomUUID(), selectionSha256: sha('7'),
  account: { uid: 1010, gid: 1011, homeSha256: sha('8') },
};

it('binds an observation to one lease, independent receiver, endpoint and selection', () => {
  const encoded = encodeUserEnrollmentRequest(request);
  expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(decodeUserEnrollmentRequest(encoded)).toStrictEqual(request);
  expect(confirmUserEnrollment(request, result)).toStrictEqual(result);
  for (const change of [
    { receiver: { ...request.receiver, inboxId: randomUUID() } },
    { receiver: { ...request.receiver, review: sha('e') } },
    { recipient: { ...request.recipient, nodeId: randomUUID() } },
    { recipient: { ...request.recipient, sshFingerprint: 'SHA256:' + 'b'.repeat(43) } },
    { observerArtifact: sha('9') }, { current: sha('c') },
  ]) {
    expect(userEnrollmentPurpose({ ...request, ...change })).not.toBe(userEnrollmentPurpose(request));
    expect(() => confirmUserEnrollment(request, { ...result, ...change })).toThrow();
  }
});

it('rejects ambiguous bytes, foreign options, disclosure of private paths and elevated accounts', () => {
  const wire = (str: string) => Buffer.from(str).toString('base64url');
  const encoded = encodeUserEnrollmentRequest(request);
  const body = Buffer.from(encoded, 'base64url').toString();
  for (const value of [encoded + '=', encoded + ' ', 'a'.repeat(2049), wire(body + '\n'),
    wire(body.replace('{', '{"scope":"system",')), wire('null'), wire('[]')])
    expect(() => decodeUserEnrollmentRequest(value)).toThrow();
  for (const change of [{ account: result.account }, { path: '/private' }, { scope: 'system' },
    { activationAuthorized: true }, { observerArtifact: request.current }])
    expect(() => userEnrollmentRequest.parse({ ...request, ...change })).toThrow();
  for (const change of [{ account: { ...result.account, uid: 0 } }, { account: { ...result.account, gid: 0 } },
    { account: { ...result.account, home: '/private' } }, { revision: 0 }, { revision: Number.MAX_SAFE_INTEGER },
    { machineIdSha256: '' }, { bootId: null }, { selectionSha256: null }, { activationAuthorized: true }])
    expect(() => confirmUserEnrollment(request, { ...result, ...change })).toThrow();
});
