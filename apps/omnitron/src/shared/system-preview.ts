import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

export const previewComponent = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const names = z.array(z.string().min(1)).refine(items => new Set(items).size === items.length);
const preview = z.strictObject({
  project: previewComponent, stack: previewComponent, checkedAt: z.iso.datetime(), keepInfrastructure: z.literal(true), digest,
  targets: z.tuple([z.strictObject({
    node: z.literal('local'), inventorySha256: digest.optional(), definitionSha256: digest,
    runtime: z.strictObject({ project: previewComponent, stack: previewComponent, phase: z.literal('running'), revision: z.int().nonnegative() }),
    applications: names, containers: names,
  })]),
  backupWindow: z.strictObject({
    target: digest, minutes: z.int().min(1).max(60),
    infrastructure: z.strictObject({
      digest, schemaScope: z.enum(['node', 'enrolled-node', 'all']), database: digest.nullable(),
      coldStackAdmissionProtocol: z.literal(1).optional(), runtimeRestartProtocol: z.literal(1).optional(),
      containers: z.array(z.strictObject({ name: previewComponent, id: digest })),
    }),
  }),
});
export const previewBootProof = z.strictObject({
  protocol: z.literal(1), source: digest, savedStart: digest.nullable(), currentStart: digest,
  mode: z.enum(['preserve', 'reconcile']),
});
const result = z.strictObject({ revision: z.int().positive().max(Number.MAX_SAFE_INTEGER - 2),
  reports: z.tuple([preview, preview]), boot: previewBootProof.optional() });

const identity = z.object({ releaseId: previewComponent, manifestSha256: digest });
const launch = z.object({ name: z.string(), generation: z.guid(), origin: z.discriminatedUnion('state', [
  z.object({ state: z.literal('unreported') }),
  identity.extend({ state: z.literal('confirmed'), artifactSha256: digest, treeSha256: digest,
    consumer: identity.extend({ app: previewComponent }).optional() }),
]) });

/** Bind the independent status and Fleet observations, including the installed
 * consumer when the running payload was imported from another release. */
export function pairPreviewSource(scope: { project: string; stack: string }, observed: unknown) {
  const rows = z.array(launch).min(1).parse(observed);
  const prefix = scope.project + '/' + scope.stack + '/';
  const selected = rows.map(({ name, origin }) => {
    const id = name.slice(prefix.length);
    if (!name.startsWith(prefix) || !previewComponent.safeParse(id).success ||
        origin.state === 'confirmed' && origin.consumer && origin.consumer.app !== id)
      throw Error('Ambiguous system preview application');
    if (origin.state === 'unreported') return null;
    const owner = origin.consumer ?? origin;
    return { id: owner.releaseId, manifestSha256: owner.manifestSha256 };
  });
  const release = selected[0]!;
  if (new Set(rows.map(row => row.name)).size !== rows.length || new Set(rows.map(row => row.generation)).size !== rows.length ||
      selected.some(item => !isDeepStrictEqual(item, release)))
    throw Error('Mixed system preview sources');
  rows.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return { release, names: rows.map(app => app.name),
    source: createHash('sha256').update(JSON.stringify(['system-preview/source/v1', rows])).digest('hex') };
}

/** Advisory early refusal only. The worker must still repeat the full public
 * and private start reviews, including the ordinary boot on direct rollback. */
export function requirePreviewBoot(proof: z.infer<typeof previewBootProof>, source: string) {
  const { mode, savedStart, currentStart } = proof;
  if (proof.source !== source) throw Error('The launch source changed since Fleet preflight');
  if (mode === 'preserve' && !savedStart) throw Error('The retained stack has no saved start review');
  if (mode === 'preserve' ? savedStart !== currentStart : savedStart !== null)
    throw Error('The saved start does not match the current rollback review. Requalify the preserved stack before preparing a transition.');
}

// Both reads are advisory. Xec still replays the stop digest against independent
// generation evidence before the admission of any deployment.
export function checkedPairPreview(data: unknown, scope: { project: string; stack: string }, artifacts?: [string, string]) {
  const parsed = result.parse(data);
  const [a, b] = parsed.reports;
  const left = a.backupWindow.infrastructure, right = b.backupWindow.infrastructure;
  const resources = new Set(left.containers.map(row => row.name));
  if (parsed.reports.some((item, i) => item.project !== scope.project || item.stack !== scope.stack ||
      (parsed.boot && (item.targets[0].runtime.project !== scope.project || item.targets[0].runtime.stack !== scope.stack ||
        item.backupWindow.infrastructure.coldStackAdmissionProtocol !== 1 || item.backupWindow.infrastructure.runtimeRestartProtocol !== 1)) ||
      (artifacts && item.backupWindow.target !== artifacts[i])) ||
      a.backupWindow.target === b.backupWindow.target || a.backupWindow.minutes !== b.backupWindow.minutes ||
      a.digest !== b.digest || !isDeepStrictEqual(a.targets, b.targets) ||
      left.schemaScope !== right.schemaScope || left.database !== right.database || !isDeepStrictEqual(left.containers, right.containers) ||
      resources.size !== left.containers.length || new Set([left.database, ...left.containers.map(c => c.id)]).size !== resources.size + 1 ||
      a.targets[0].containers.some(name => !resources.has(name)))
    throw Error('The two runtime previews do not identify the same running stack and retained resources');
  return parsed;
}

// Xec reads this module as native TypeScript. Keep the sealing envelope and
// the ordinary preview on the same boot schema without runtime path aliases.
const pin = z.strictObject({
  inboxId: z.uuidv4(), manifest: digest, recipientReview: digest, revision: z.int().positive().max(Number.MAX_SAFE_INTEGER - 2),
  hostReview: digest, operatorInbox: z.uuidv4(), operatorManifest: digest, operatorRecipient: digest,
});
const action = z.enum(['review', 'seal', 'observe']);
export const sealRequest = pin.extend({ operation: action, sealReview: digest.optional() })
  .refine(q => (q.operation === 'review') === (q.sealReview === undefined) &&
    q.inboxId !== q.operatorInbox && q.manifest !== q.operatorManifest && q.recipientReview !== q.operatorRecipient);
export type SealRequest = z.infer<typeof sealRequest>;

export const originalPrepare = ({ inboxId, manifest, recipientReview, revision }: z.infer<typeof pin>) =>
  ({ operation: 'prepare' as const, inboxId, manifest, recipientReview, revision });
export const evidenceHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const sealBinding = z.strictObject({ requestId: z.guid(), nodeId: z.guid(), ...pin.shape, attemptSha256: digest });
export const sealEvidence = sealBinding.extend({
  priorReview: digest, priorHostReview: digest, priorNativeReview: digest, priorResidentReview: digest,
  sourceUnits: z.strictObject({ ownerUnitSha256: digest, guardianUnitSha256: digest }),
  stateSha256: digest, boot: previewBootProof,
}).refine(e => e.attemptSha256 === evidenceHash(originalPrepare(e)) &&
  e.hostReview !== e.priorHostReview && e.boot.mode === 'preserve' && e.boot.savedStart !== e.boot.currentStart);
export type SealEvidence = z.infer<typeof sealEvidence>;
export const sealDigest = (evidence: SealEvidence) => evidenceHash(['system-prepare-seal/v1', sealEvidence.parse(evidence)]);
export const sealResult = z.strictObject({
  schema: z.literal(1), phase: z.enum(['reviewed', 'sealed']), evidence: sealEvidence, sealReview: digest,
}).refine(receipt => receipt.sealReview === sealDigest(receipt.evidence));
export type SealResult = z.infer<typeof sealResult>;
