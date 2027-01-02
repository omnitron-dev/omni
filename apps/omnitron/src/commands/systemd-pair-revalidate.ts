import { isDeepStrictEqual as same } from 'node:util';
import { evidenceHash, originalSeal, revalidateDigest, revalidateEvidence, revalidateRequest, revalidateResult,
  sealEvidence, sealResult, type RevalidateRequest } from '../shared/system-preview.js';
import { boundSealPreview, sealSlot, systemSealOptions, withSealBoundary, type sealSource } from './systemd-pair-seal.js';
import { preparationKey, preparations } from './systemd-pair-session.js';
import { renewalWorker } from './systemd-preview.js';

type Source = ReturnType<typeof sealSource>;
type Boundary = {
  source: Source;
  evidence: Omit<ReturnType<typeof sealEvidence.parse>, keyof Source['pin'] | 'boot'>;
  verify(): void;
};
type Journal = Pick<typeof preparations, 'read' | 'append'>;
const bytes = (value: unknown) => Buffer.from(JSON.stringify(value));

// The closed preparation is never replaced. Journal keys are independent of
// the new operator so that changing its delivery cannot authorize a retry.
export async function revalidatePair(request: RevalidateRequest, { source, evidence, verify }: Boundary,
  worker: ReturnType<typeof renewalWorker>, journal: Journal = preparations) {
  const q = revalidateRequest.parse(request);
  const original = originalSeal(q);
  const key = preparationKey({ hostReview: original.hostReview, request: original });
  const sealed = journal.read(key);
  if (!sealed) throw Error('Missing preparation seal');
  const { boot } = sealResult.parse(JSON.parse(sealed.toString('utf8')).receipt).evidence;
  const seal = sealSlot(original, sealEvidence.parse({ ...source.pin, ...evidence, boot }), journal);
  const check = () => {
    verify();
    if (!journal.read(key)?.equals(sealed)) throw Error('The original preparation seal changed');
  };
  const { renewalInbox, renewalManifest, renewalRecipient } = q;
  const attempt = evidenceHash(['system-revalidate/attempt/v1', seal.sealReview]);
  const ack = evidenceHash(['system-revalidate/ack/v1', seal.sealReview]);
  const verified = evidenceHash(['system-revalidate/verification/v1', seal.sealReview]);
  const review = (value: unknown) => {
    const observed = revalidateEvidence.parse({ seal, renewalInbox, renewalManifest, renewalRecipient, renewal: value });
    if (!same(observed.renewal.scope, source.scope)) throw Error('Unexpected renewal scope');
    const revalidationReview = revalidateDigest(observed);
    if (q.revalidationReview !== undefined && revalidationReview !== q.revalidationReview)
      throw Error('Stale system revalidation review');
    return revalidateResult.parse({ schema: 1, phase: 'reviewed', evidence: observed, revalidationReview });
  };
  const inventory = (names: string[], rows: { name: string; id: string }[]) => {
    if (names.length !== rows.length || names.some(name =>
      !rows.some(row => row.name === name && source.binding.resources.containers.some(c => c.name === name && c.id === row.id))))
      throw Error('Different retained stack containers');
  };
  check();
  const prepare = async () => {
    if (q.operation === 'observe') {
      const saved = journal.read(attempt);
      if (!saved) throw Error('No revalidation was recorded');
      return review(JSON.parse(saved.toString('utf8')).renewal);
    }
    if (journal.read(attempt) || journal.read(ack) || journal.read(verified))
      throw Error('Revalidation already dispatched. Observe only.');
    const { preview, renewal } = await worker.inspect();
    const before = boundSealPreview(source, preview);
    if (before.intent !== source.binding.infrastructureDigest || !same(before.boot, boot))
      throw Error('The observed stack no longer matches its preparation seal');
    inventory(before.names, renewal.containers);
    check();
    return review(renewal);
  };
  const result = await prepare();
  if (q.operation === 'review') return result;
  const { revalidationReview, evidence: { renewal } } = result;
  const claim = bytes({ schema: 1, kind: 'system-revalidate-attempt', revalidationReview, renewal });
  const applied = { ...renewal, applied: true };
  const confirmed = bytes({ schema: 1, kind: 'system-revalidate-ack', revalidationReview, applied });
  const requireClaim = () => {
    if (!journal.read(attempt)?.equals(claim)) throw Error('Unconfirmed revalidation dispatch');
  };
  const requireAck = () => {
    check();
    requireClaim();
    if (!journal.read(ack)?.equals(confirmed)) throw Error('No exact acknowledgement of revalidation');
  };
  if (q.operation === 'apply') {
    // Persist exclusive intent before handing the CLI its single native CAS.
    // An interrupted or missing acknowledgement must never be inferred from
    // a later coincidentally matching inspection.
    journal.append(attempt, claim);
    check();
    requireClaim();
    if (journal.read(ack) || journal.read(verified) || !same(await worker.apply(renewal.digest), applied))
      throw Error('Unconfirmed revalidation result');
    journal.append(ack, confirmed);
  }
  requireAck();
  // The aggregate intent includes the renewed preservation. Both runtime
  // previews must agree on the new value and retain every original resource.
  const observed = await worker.inspect();
  const after = boundSealPreview(source, observed.preview);
  inventory(after.names, renewal.containers);
  if (!same(after.boot, { ...boot, savedStart: boot.currentStart }) || observed.renewal.digest === renewal.digest ||
      !same(observed.renewal, { ...renewal, digest: observed.renewal.digest, launch: 'unchanged',
        previous: renewal.current, savedStart: renewal.currentStart,
        containers: renewal.containers.map(row => ({ ...row, changed: false })) }))
    throw Error('The renewed registration is not current');
  requireAck();
  // A successful final inspection pins the new aggregate and registration.
  // If the first inspection was interrupted after the local CAS receipt,
  // observe may complete that read without writing or repeating the CAS.
  const proof = bytes({ schema: 1, kind: 'system-revalidate-verified',
    revalidationReview, intent: after.intent, digest: observed.renewal.digest });
  if (q.operation === 'apply') journal.append(verified, proof);
  const previous = journal.read(verified);
  if ((previous || q.operation === 'apply') && !previous?.equals(proof))
    throw Error('Different renewed registration or runtime intent');
  return revalidateResult.parse({ ...result, phase: 'confirmed' });
}

export async function systemRevalidateCommand(options: unknown) {
  const args = systemSealOptions.parse(options);
  const value = JSON.parse(Buffer.from(args.request, 'base64url').toString('utf8'));
  if (bytes(value).toString('base64url') !== args.request) throw Error('Expected a canonical Fleet request');
  const q = revalidateRequest.parse(value);
  return withSealBoundary(args, originalSeal(q), q.renewalRecipient, async boundary =>
    revalidatePair(q, boundary, renewalWorker(boundary.input, boundary.original)));
}
