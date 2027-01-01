import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { z } from 'zod';
import { readOwnedServiceBytes } from '../commands/service-record.js';
import { verifyOperatorInputs } from '../commands/system-delivery-inputs.js';
import { deliveryRoot } from '../commands/system-delivery-site.js';
import { userPairBinding, type UserPairBinding } from './user-pair-binding.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const importSelector = z.strictObject({
  commandId: digest, review: digest, operation: z.enum(['import', 'inspect']),
});
export const preparationSelector = z.strictObject({ commandId: digest, operation: z.literal('prepare') });
export const preparationInvocation = preparationSelector.extend({ nonce: z.uuidv4() });
export type PreparationInvocation = z.infer<typeof preparationInvocation>;
export const preparationPurpose = (input: PreparationInvocation) => 'fleet user review ' +
  createHash('sha256').update(JSON.stringify(preparationInvocation.parse(input))).digest('hex');
export const userPairInbox = '/var/lib/omnitron-user-pair';
export const userOperatorRoot = (qualification: string) => path.join(deliveryRoot, 'operator-' + digest.parse(qualification));
export const approvalBytes = (binding: UserPairBinding) => Buffer.from(JSON.stringify(binding));
export const importReview = (binding: UserPairBinding) =>
  createHash('sha256').update(JSON.stringify(['user-pair-import@1', binding])).digest('hex');
export const importPurpose = (q: z.infer<typeof importSelector>) => 'user pair ' + q.operation + ' ' + q.review;

/** This executable and its receipts share the root-owned qualification directory.
 * Only closed options made from validated operation names, UUIDs and digests. */
export function userOperatorCommand(qualification: string, args: string[]) {
  const root = userOperatorRoot(qualification);
  if (args.some(token => !/^[a-zA-Z0-9-]+$/.test(token))) throw Error('Unexpected user operator argument');
  return ['/usr/bin/env', '-i', 'HOME=/root', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL=C',
    root + '/node', root + '/runtime/packages/0/dist/cli/omnitron.js', '--json', 'service', ...args].join(' ');
}

export function privateDirectory(dir: string, create = false) {
  if (create && !fs.lstatSync(dir, { throwIfNoEntry: false })) fs.mkdirSync(dir, { mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!path.isAbsolute(dir) || fs.realpathSync(dir) !== dir || !st.isDirectory() || st.uid !== process.getuid!() ||
      (st.mode & 0o7777) !== 0o700) throw Error('Expected a private physical approval directory');
  return dir;
}

export function readApprovalFile(file: string, limit = 32768) {
  if (!path.isAbsolute(file) || fs.realpathSync(file) !== file || (fs.lstatSync(file).mode & 0o7777) !== 0o600)
    throw Error('Expected a private physical approval file');
  return readOwnedServiceBytes(file, process.getuid!(), limit, true);
}

export function readUserPairInput(file: string) {
  const bytes = readApprovalFile(file);
  const raw: unknown = JSON.parse(bytes.toString());
  if (!bytes.equals(Buffer.from(JSON.stringify(raw))) && !bytes.equals(Buffer.from(JSON.stringify(raw, null, 2) + '\n')))
    throw Error('Ambiguous user pair input');
  return raw;
}

export function readUserPairBinding(file: string, review?: string, commandId?: string) {
  const binding = userPairBinding.parse(readUserPairInput(file));
  if ((review !== undefined && review !== importReview(binding)) || (commandId !== undefined && binding.intent.commandId !== commandId))
    throw Error('User pair binding differs from its review or command');
  return binding;
}

/** The receipt belongs to the installation, never to the incoming command.
 * On Linux a second copy in the installed directory also pins the recipient. */
export function userOperatorEvidence(dir: string, qualification: string) {
  privateDirectory(dir);
  const read = (key: string) => readApprovalFile(path.join(dir, key), 1024 ** 2);
  const op = verifyOperatorInputs(read('operator.json'), qualification, read('NATIVE.json'), read('system-transition-proof.json'));
  if (!op.userPair || op.builds.length !== 2) throw Error('Missing user manager rehearsal');
  return op;
}

export function readUserPairOperator(dir: string, binding: Pick<UserPairBinding, 'qualification' | 'receiverArtifact' |
  'recipient' | 'account' | 'machineIdSha256'> & { request: Pick<UserPairBinding['request'], 'owner' | 'target'> }, installed = false) {
  const { qualification, receiverArtifact, recipient, account, machineIdSha256, request } = binding;
  const op = userOperatorEvidence(dir, qualification);
  const { operator, operatorDigest, userPair } = op;
  if (!userPair || op.builds.length !== 2 || userPair.owner !== request.owner || userPair.backend !== request.target ||
      receiverArtifact !== operatorDigest) throw Error('Missing a qualified user manager operator for this pair');
  const expected = { schema: 1, scope: 'user', operatorReview: qualification, operator, operatorDigest,
    activationAuthorized: false, ...(installed && { recipient, machineIdSha256, account }) };
  const bytes = readApprovalFile(path.join(dir, installed ? 'recipient.json' : 'verified.json'));
  const saved: unknown = JSON.parse(bytes.toString());
  if (!same(saved, expected) || (!bytes.equals(Buffer.from(JSON.stringify(saved))) &&
      !bytes.equals(Buffer.from(JSON.stringify(saved, null, 2) + '\n'))))
    throw Error('Different installed user pair operator, recipient or enrollment');
  return op;
}
