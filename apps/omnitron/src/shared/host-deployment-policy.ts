import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { z } from 'zod';

const component = (key: string) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(key);
const sha = z.string().regex(/^[a-f0-9]{64}$/), id = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
const absolute = z.string().refine(s => s !== '/' && path.resolve(s) === s && !s.includes('\0'));
const key = z.string().refine(s => s.split('/').length === 2 && s.split('/').every(component));

// The review uses the receiver's field order, independent of transport key order.
export const deliveryRecipient = z.strictObject({
  schema: z.literal(1), kind: z.literal('system-delivery-recipient'), activationAuthorized: z.literal(false),
  nodeId: z.string(), sshFingerprint: z.string(), endpointSha256: sha, operatorReview: sha,
  machineSha256: sha, account: z.string(), uid: z.int().positive(), gid: z.int().positive(), group: z.string().min(1),
  instance: z.string(), state: z.string(), anchor: z.string().min(1), ownerUnitSha256: sha, guardianUnitSha256: sha,
}).transform(recipient => ({ recipient, review: createHash('sha256').update(JSON.stringify(recipient)).digest('hex') }));

// The installed digest includes absolute symlink targets. Pin both physical
// layouts before dispatch. Equal entries account for apps with no such links.
export const reviewedReleaseTrees = z.array(z.strictObject({
  name: z.string().refine(s => s.split('/').length === 3 && s.split('/').every(component)),
  manifestSha256: sha, artifactSha256: sha, from: sha, to: sha,
})).min(1).refine(rows => rows.some(row => row.from !== row.to) &&
  rows.every((row, i) => i === 0 || row.name > rows[i - 1]!.name),
'Pin all released applications in name order with at least one relocation');

export const platformDeployment = z.strictObject({
  schema: z.literal(1), kind: z.literal('platform'), requestId: z.uuidv4(), nodeId: id,
  version: z.string().min(1), targetCommit: z.string().regex(/^[a-f0-9]{40}$/),
  handoffIntent: id.optional(),
  initialReceiver: z.literal(true).optional(),
  baseline: absolute, runtime: absolute, operatorDirectory: absolute, operatorReview: sha,
  receiverInstall: z.strictObject({
    inboxId: z.uuidv4(), manifest: sha, review: sha, previousArtifact: sha,
  }).optional(),
  receiverArtifact: sha, account: z.string().regex(/^[a-z_][a-z0-9_.-]*\$?$/), instance: absolute, state: absolute,
  endpointSha256: sha, sshFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/), machineSha256: sha,
  ownerUnitSha256: sha, guardianUnitSha256: sha, managedRegistry: z.boolean(),
  stacks: z.array(key).refine(v => same(v, [...new Set(v)].sort())),
  releaseTrees: reviewedReleaseTrees.optional(),
  projects: z.array(z.strictObject({ report: absolute, reportDigest: sha, acceptance: absolute,
    acceptanceDigest: sha, archive: absolute })),
}).refine(p => p.stacks.length > 0 || (!p.projects.length && p.releaseTrees === undefined),
  'An empty platform has no project or release tree inputs')
  .refine(p => !p.initialReceiver || (!p.receiverInstall && !p.stacks.length),
    'Use the initial receipt only for a dedicated platform without a Fleet receiver')
  .refine(p => !p.receiverInstall || (p.receiverInstall.previousArtifact !== p.receiverArtifact &&
  p.receiverInstall.inboxId !== p.requestId), 'Use a distinct passive receiver and a separate installation inbox');
