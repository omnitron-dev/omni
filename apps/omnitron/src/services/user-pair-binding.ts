import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { UserLifecycleResult } from '../commands/user-pair-journal.js';
import { stackExecutionKey } from '../shared/dto/stack-execution.js';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import { isSshHostFingerprint } from './node-host-key.js';
import { matchesUserPairMaintenance, userPairMaintenanceSchema } from './user-pair-maintenance-schema.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const pid = z.int().min(2);
const generation = { ownerId: z.uuidv4(), epoch: z.int().positive(), ownerPid: pid, guardianPid: pid, backendPid: pid };
const pids = (g: { ownerPid: number; guardianPid: number; backendPid: number }) => [g.ownerPid, g.guardianPid, g.backendPid];
const common = { ...generation, epoch: generation.epoch.max(Number.MAX_SAFE_INTEGER - 2),
  hostReview: digest, coldReview: digest, review: digest, commandId: digest };

// Loaded from independently approved local records at each end. Neither a passive
// installation nor an administrative system-manager grant qualifies here.
export const userPairBinding = z.strictObject({
  scope: z.literal('user'), activationAuthorized: z.literal(true),
  recipient: z.strictObject({ nodeId: z.uuid(), endpointSha256: digest, sshFingerprint: z.string().refine(isSshHostFingerprint) }),
  machineIdSha256: digest, receiverArtifact: digest, qualification: digest, maintenanceReview: digest,
  maintenance: userPairMaintenanceSchema,
  account: z.strictObject({ uid: z.int().positive(), gid: z.int().positive(), homeSha256: digest }),
  request: z.strictObject({ owner: digest, guardian: digest, backend: digest, target: digest,
    hostReview: digest, revision: z.int().positive().max(Number.MAX_SAFE_INTEGER - 2) }),
  intent: z.discriminatedUnion('action', [
    z.strictObject({ ...common, action: z.literal('apply') }),
    z.strictObject({ ...common, action: z.literal('restore'), applyCommandId: digest }),
  ]),
}).refine(({ request: r, intent: i }) => r.owner === r.guardian && r.backend === r.target && r.owner !== r.target &&
  r.hostReview === i.hostReview && new Set(pids(i)).size === 3 && (i.action !== 'restore' || i.commandId !== i.applyCommandId))
  .refine(matchesUserPairMaintenance);
export type UserPairBinding = z.infer<typeof userPairBinding>;

// Only independent pins are valid before observing the enrolled services.
// Neither an authorization nor a resident or cold review can be supplied.
const { scope, recipient, machineIdSha256, receiverArtifact, qualification, account, request, maintenance } = userPairBinding.shape;
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const managed = z.strictObject({
  origin: z.strictObject({ project: name, stack: name }),
  release: z.strictObject({ id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/).refine(id => !id.includes('..')), manifestSha256: digest }),
  applications: z.array(z.strictObject({ name, artifactSha256: digest, treeSha256: digest })).min(1).max(256)
    .refine(apps => apps.every((app, i) => !i || app.name > apps[i - 1]!.name)),
});
export const userPairProposal = z.strictObject({
  scope, activationAuthorized: z.literal(false), recipient, machineIdSha256, receiverArtifact, qualification,
  account, request: request.omit({ hostReview: true }), generation: z.strictObject({ ...generation, epoch: common.epoch }),
  stackReviews: z.array(z.strictObject({
    stack: z.string(), revision: z.int().nonnegative(), digest, definitionSha256: digest, managed: managed.optional(),
  })).min(1).max(8),
  maintenance,
}).refine(({ request: r, generation: g, stackReviews, maintenance: m }) =>
  r.owner === r.guardian && r.backend === r.target && r.owner !== r.target && new Set(pids(g)).size === 3 &&
  stackReviews.length === m.sites.length && stackReviews.every((s, i) => s.stack === stackExecutionKey(m.sites[i]!) &&
    (!s.managed || s.stack === s.managed.origin.project + '/deployed')));
export type UserPairProposal = z.infer<typeof userPairProposal>;

// This is all an installed operator may receive. A nonce names a single machine lease.
export const userPairSelector = z.strictObject({ operation: z.enum(['execute', 'observe']), commandId: digest });
export const userPairInvocation = userPairSelector.extend({ nonce: z.uuidv4() });
export type UserPairInvocation = z.infer<typeof userPairInvocation>;

export function userPairPurpose(invocation: UserPairInvocation, binding: UserPairBinding) {
  if (binding.intent.commandId !== invocation.commandId) throw Error('Different user pair command');
  return 'fleet user pair ' + createHash('sha256').update(JSON.stringify([invocation, binding])).digest('hex');
}

export function userPairTimeout({ operation }: UserPairInvocation) {
  return operation === 'execute' ? fleetTransitionTiming.operator : fleetTransitionTiming.inspection;
}

const receipt = z.strictObject({ action: z.enum(['apply', 'restore']), review: digest,
  commandId: digest, coldReview: digest, generation: z.strictObject(generation) });

export function userPairResult({ intent }: UserPairBinding, input: unknown): UserLifecycleResult {
  const result = receipt.parse(input);
  const next = result.generation;
  if (result.action !== intent.action || result.review !== intent.review ||
      result.coldReview !== intent.coldReview || result.commandId !== intent.commandId ||
      next.ownerId === intent.ownerId || next.epoch !== intent.epoch + 2 ||
      new Set([...pids(intent), ...pids(next)]).size !== 6)
    throw Error('Unconfirmed user pair replacement');
  return result;
}
