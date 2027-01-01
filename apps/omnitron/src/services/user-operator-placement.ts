import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { z } from 'zod';
import { userPairBinding, userPairProposal } from './user-pair-binding.js';
import { readUserPairInput, userOperatorEvidence } from './user-pair-files.js';

const sha = z.string().regex(/^[0-9a-f]{64}$/);
export const placement = z.strictObject({
  schema: z.literal(1), scope: z.literal('user'), activationAuthorized: z.literal(false),
  qualification: sha, receiverArtifact: sha, machineIdSha256: sha,
  account: userPairBinding.shape.account, recipient: userPairBinding.shape.recipient,
  receiver: z.strictObject({ inboxId: z.uuidv4(), manifest: sha, review: sha }),
});
export type Placement = z.infer<typeof placement>;

const commit = z.string().regex(/^[a-f0-9]{40}$/);
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const digest = placement.shape.qualification;
const physical = z.string().refine(file => path.isAbsolute(file) && path.resolve(file) === file && !file.includes('\0'));
export const userDeploymentPolicy = z.strictObject({
  schema: z.literal(1), kind: z.literal('user'), requestId: z.uuidv4(), placement,
  backend: z.strictObject({ baseline: physical, runtime: physical, managedRegistry: z.boolean(),
    handoffIntent: z.uuidv4().optional() }).optional(),
  sourceCommit: commit, targetCommit: commit, version: z.string().regex(/^\d+\.\d+\.\d+$/),
  project: name, stack: name, runtimeScope: z.strictObject({ project: name, stack: name }),
  release: z.strictObject({ id: name, manifestSha256: digest }),
  request: userPairProposal.shape.request,
}).refine(p => p.sourceCommit !== p.targetCommit && p.request.owner !== p.request.target &&
  p.request.owner === p.request.guardian && p.request.target === p.request.backend);

export const placementSelector = z.strictObject({ commandId: sha, operation: z.enum(['place', 'inspect-placement']) });
export type PlacementRequest = z.infer<typeof placementSelector>;
export const placementReview = (p: Placement) => createHash('sha256')
  .update(JSON.stringify(['user-operator-placement@1', placement.parse(p)])).digest('hex');
export const placementPurpose = (request: PlacementRequest) => 'user operator ' + request.operation + ' ' + request.commandId;
export const placementFiles = ['operator.json', 'NATIVE.json', 'system-transition-proof.json'];
export const placementInbox = (id: string) => '/var/lib/omnitron-user-pair/operator-' + sha.parse(id);
export const placementReply = (commandId: string, installed: boolean) =>
  ({ commandId, installed, activationAuthorized: false as const });

export function readPlacement(file: string, expected?: string) {
  const p = placement.parse(readUserPairInput(file));
  if (expected !== undefined && expected !== placementReview(p)) throw Error('Placement differs from the reviewed recipient');
  return p;
}

export function operatorMetadata(dir: string, p: Placement, location: 'source' | 'incoming' | 'installed') {
  const op = userOperatorEvidence(dir, p.qualification);
  if (op.operatorDigest !== p.receiverArtifact) throw Error('Different independent operator');
  const common = { schema: 1, scope: 'user', operatorReview: p.qualification, operator: op.operator,
    operatorDigest: op.operatorDigest, activationAuthorized: false };
  const recipient = { ...common, recipient: p.recipient, machineIdSha256: p.machineIdSha256, account: p.account };
  if (location !== 'incoming') {
    const file = location === 'source' ? 'verified.json' : 'recipient.json';
    const value = location === 'source' ? common : recipient;
    if (!same(readUserPairInput(path.join(dir, file)), value))
      throw Error('Operator catalog or recipient differs');
  }
  return { op, recipient };
}

export function checkPlacementSource(p: Placement, source: {
  recipient: Placement['recipient']; entry: { artifact: string; archive: string; commit: string; bytes: number };
}, op: ReturnType<typeof userOperatorEvidence>) {
  const { entry } = source;
  // Separate authorizations. A passive receiver is provisioned from a
  // three-build rehearsal. The new operator is for the exact A/C pair.
  if (!same(source.recipient, p.recipient) || entry.artifact === op.operatorDigest ||
      entry.commit === op.operator || entry.archive === op.archiveSha256 || op.operatorDigest !== p.receiverArtifact)
    throw Error('Expected a distinct verified receiver on the enrolled endpoint');
}
