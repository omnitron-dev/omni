import { createHash } from 'node:crypto';
import { z } from 'zod';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const component = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const generation = z.strictObject({
  id: digest,
  startedAt: z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/).refine(s => Date.parse(s) > 0),
});

// An instance stack name is not necessarily the controller's remote stack
// name or the prefix on Docker. Require all three identities to be explicit.
export const userPairMaintenanceSchema = z.strictObject({
  protocol: z.literal(1), bootId: z.uuid(),
  notBefore: z.int().positive(), expiresAt: z.int().positive(),
  sites: z.array(z.strictObject({
    project: component, stack: component, prefix: component,
    gateway: generation, redis: generation, db: z.int().min(0).max(2_147_483_647), holdReview: digest,
  })).min(1).max(8),
}).refine(({ notBefore, expiresAt, sites }) => {
  const scopes = sites.map(s => s.project + '/' + s.stack);
  return notBefore < expiresAt && expiresAt - notBefore <= 3_600_000 &&
    scopes.every((s, i) => !i || s > scopes[i - 1]!) &&
    new Set(sites.map(s => s.prefix)).size === sites.length &&
    new Set(sites.map(s => s.holdReview)).size === sites.length &&
    new Set(sites.flatMap(s => [s.gateway.id, s.redis.id])).size === sites.length * 2;
});

export type UserPairMaintenance = z.infer<typeof userPairMaintenanceSchema>;
interface Context {
  machineIdSha256: string;
  recipient: { nodeId: string; endpointSha256: string; sshFingerprint: string };
  account: { uid: number; gid: number; homeSha256: string };
  request: { owner: string; guardian: string; backend: string; target: string; revision: number };
  intent: { commandId: string; action: string; hostReview: string; review: string; coldReview: string;
    ownerId: string; epoch: number; ownerPid: number; guardianPid: number; backendPid: number; applyCommandId?: string };
  maintenance: UserPairMaintenance;
}

/** The review is public evidence. No Redis value, credential or probe token
 * ever becomes part of the binding shared with the service account. */
export function userPairMaintenanceReview({ recipient, machineIdSha256, account, request, intent, maintenance }: Context) {
  return createHash('sha256').update(JSON.stringify(['user-pair-maintenance-v1', recipient.nodeId,
    recipient.endpointSha256, recipient.sshFingerprint, machineIdSha256, account.uid, account.gid, account.homeSha256,
    request.owner, request.guardian, request.backend, request.target, request.revision,
    intent.commandId, intent.action, intent.applyCommandId ?? null, intent.hostReview, intent.review, intent.coldReview,
    intent.ownerId, intent.epoch, intent.ownerPid, intent.guardianPid, intent.backendPid,
    userPairMaintenanceSchema.parse(maintenance)])).digest('hex');
}

export function matchesUserPairMaintenance(binding: Context & { maintenanceReview: string }) {
  return userPairMaintenanceSchema.safeParse(binding.maintenance).success &&
    binding.maintenanceReview === userPairMaintenanceReview(binding);
}
