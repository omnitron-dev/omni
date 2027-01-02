import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { readOwnedServiceBytes } from '../../apps/omnitron/src/commands/service-record.ts';
import { deliveryRecipient } from '../../apps/omnitron/src/shared/host-deployment-policy.ts';
import { fleetTransitionTiming } from '../../apps/omnitron/src/shared/fleet-transition-timing.ts';
import { originalPrepare, originalSeal, revalidateRequest, revalidateResult } from '../../apps/omnitron/src/shared/system-preview.ts';
import { parseStrict } from '../../apps/omnitron/data/operations/recovery-observations.js';
import { privateFile } from '../release/stack-auto.js';
import { saveEvidence } from '../evidence.js';
import { digest } from './inventory.js';

let deliveryInputs;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const bytes = file => readOwnedServiceBytes(file, process.getuid(), 1024 ** 2, true);
const read = async file => {
  await privateFile(file);
  return parseStrict(bytes(file));
};
const optional = async file => {
  try { await fs.lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  return read(file);
};
const confirmation = dir => path.join(dir, 'revalidation.json');
const confirmed = (owner, result) => ({ ...owner, revalidation: { confirmed: result.revalidationReview } });

// Only a separately observed receipt may release the node for a later deploy.
// The sealed operation and its historical preparation are never rewritten.
export async function checkRenewalCompletion(dir, current, owner, seal, home) {
  const saved = await optional(confirmation(dir));
  if (same(current, owner) && saved === undefined) return;
  if (saved === undefined || current.revalidation?.pending)
    throw Error('Observe the original revalidation before a new deployment');
  const proof = revalidateResult.parse(saved);
  const recorded = path.join(home, 'system-delivery-inputs', seal.evidence.inboxId, 'transition-revalidate-confirmed.json');
  if (proof.phase !== 'confirmed' || !same(proof.evidence.seal, seal) ||
      !same(current, confirmed(owner, proof)) || !same(await optional(recorded), proof))
    throw Error('Different sealed deployment or controller revalidation confirmation');
}

// Verify the files at the controller independently of the remote inspections.
// Fleet repeats the binding and inspection of all three deliveries under lease.
async function checkDeliveries(home, q, seal, journal) {
  const { tsImport } = await import('tsx/esm/api');
  const { verifyOperatorInputs } = await (deliveryInputs ??= tsImport('../../apps/omnitron/src/commands/system-delivery-inputs.ts', import.meta.url));
  const base = path.join(home, 'system-delivery-inputs');
  const slot = async (operation, inboxId, manifest, review) => {
    const dir = path.join(base, inboxId);
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700 || await fs.realpath(dir) !== dir)
      throw Error('Expected a private physical delivery directory');
    const raw = name => bytes(path.join(dir, name));
    const record = name => parseStrict(raw(name));
    const binding = raw('manifest.json');
    const b = parseStrict(binding);
    const { operatorReview, receiverArtifact, planReview } = b;
    const { nodeId, endpointSha256, sshFingerprint } = journal;
    const { request, observed, inbox } = record('verified.json');
    const { recipient, review: actual } = deliveryRecipient.parse(observed.recipient);
    const { account, instance, state } = recipient;
    const pin = { nodeId, endpointSha256, sshFingerprint, operatorReview };
    const plan = operation === 'plan';
    const expected = { schema: 1, inboxId, ...pin, account, instance, state, receiverArtifact, ...(plan && { planReview }) };
    const site = { activationAuthorized: false, recipient, review, inboxId };
    if (!digest(receiverArtifact) || hash(binding) !== manifest || !same(b, expected) ||
        !same({ ...recipient, ...pin }, recipient) || actual !== review ||
        !same(request, { operation, inboxId, manifest, review }) || !same(record('attempt.json'), request) ||
        !same(inbox, { ...site, phase: 'inbox-ready', ...(plan && { planReview }) }) ||
        !same(observed, { ...observed, ...site, phase: operation + '-verified' }) ||
        plan && (!digest(planReview) || observed.planReview !== planReview || observed.hostReview !== q.hostReview))
      throw Error('Different delivery binding, recipient or confirmation');
    const operator = verifyOperatorInputs(raw('operator.json'), operatorReview, raw('NATIVE.json'), raw('system-transition-proof.json'));
    if (operator.operator !== observed.operator || operator.operatorDigest !== observed.operatorDigest ||
        operator.builds.length !== 2 || operator.builds[0].commit !== journal.ownerCommit ||
        operator.builds[1].commit !== journal.targetCommit || receiverArtifact === operator.operatorDigest)
      throw Error('Operator differs from the verified delivery');
    return { receiverArtifact, recipient, builds: operator.builds, digest: operator.operatorDigest };
  };
  const plan = await slot('plan', q.inboxId, q.manifest, q.recipientReview);
  const old = await slot('operator', q.operatorInbox, q.operatorManifest, q.operatorRecipient);
  const next = await slot('operator', q.renewalInbox, q.renewalManifest, q.renewalRecipient);
  const { operatorReview } = plan.recipient;
  if (new Set([plan.digest, old.digest, next.digest]).size !== 3 ||
      [old, next].some(s => s.receiverArtifact !== plan.receiverArtifact || !same(s.builds, plan.builds) ||
        !same({ ...s.recipient, operatorReview }, plan.recipient)))
    throw Error('Expected three distinct operators for one receiver, recipient and native pair');
  const receipt = name => read(path.join(base, q.inboxId, 'transition-' + name + '.json'));
  if (!same(await receipt('prepare-attempt'), originalPrepare(q)) ||
      !same(await receipt('seal-attempt'), { ...originalSeal(q), operation: 'seal' }) ||
      !same(await receipt('seal-confirmed'), seal))
    throw Error('Original controller seal changed');
}

export async function renewSealedStack({ owner, current, active, dir, home, renewalFile, pin, proof, snapshot,
  operator, review, observe, call, signal, guard }) {
  const { nodeId, requestId } = proof.evidence;
  const { inboxId, manifest, recipientReview, revision, hostReview, operatorInbox, operatorManifest, operatorRecipient } = pin;
  const input = await read(renewalFile);
  const { sealReview, renewalInbox, renewalManifest, renewalRecipient } = input;
  const next = { renewalInbox, renewalManifest, renewalRecipient };
  if (sealReview !== proof.sealReview || !same(input, { sealReview, ...next }) || renewalInbox === operator)
    throw Error('Expected the exact seal and a new operator binding');
  const q = revalidateRequest.parse({ ...pin, ...input, operation: 'review' });
  const pending = { ...owner, revalidation: { pending: review } };
  const record = confirmation(dir);
  const saved = await optional(record);
  if (observe ? !same(current, pending) && !same(current, { ...owner, revalidation: { confirmed: review } }) :
    !same(current, owner) || saved !== undefined)
    throw Error('Observe the exact original revalidation. Never repeat apply.');
  if (observe && !same(current, pending)) await checkRenewalCompletion(dir, current, owner, proof, home);
  const { scope, resources, journal } = snapshot;
  const fleetRecord = name => optional(path.join(home, 'system-delivery-inputs', inboxId, 'transition-revalidate-' + name + '.json'));
  const checkFleet = async (dispatched, result) => {
    const attempt = await fleetRecord('attempt'), receipt = await fleetRecord('confirmed');
    if (!dispatched ? attempt !== undefined || receipt !== undefined :
      !same(attempt, { ...q, operation: 'apply', revalidationReview: review }) ||
      result !== undefined && !same(result, receipt) || receipt !== undefined &&
        (revalidateResult.parse(receipt).revalidationReview !== review || receipt.phase !== 'confirmed'))
      throw Error('Different or unconfirmed controller revalidation');
  };
  const inspect = async operation => {
    signal?.throwIfAborted();
    const args = ['fleet', 'rollout', 'system-revalidate', operation, inboxId, '--manifest', manifest,
      '--recipient-review', recipientReview, '--revision', String(revision), '--host-review', hostReview,
      '--operator-inbox', operatorInbox, '--operator-manifest', operatorManifest, '--operator-recipient', operatorRecipient,
      '--seal-review', sealReview, '--renewal-inbox', renewalInbox, '--renewal-manifest', renewalManifest,
      '--renewal-recipient', renewalRecipient, ...(operation === 'review' ? [] : ['--revalidation-review', review])];
    const result = revalidateResult.parse(await call(args, fleetTransitionTiming.client));
    const { renewal, ...binding } = result.evidence;
    if (result.phase !== (operation === 'review' ? 'reviewed' : 'confirmed') ||
        review !== undefined && result.revalidationReview !== review || !same(binding, { seal: proof, ...next }) ||
        !same(renewal.scope, scope) || !same(renewal.runtime, scope) ||
        renewal.containers.some(c => !resources.some(row => c.id === row.id && c.name === row.name)))
      throw Error('Revalidation differs from the reviewed recipient, stack or retained resources');
    return result;
  };
  const requireSame = async (expected, expectedResult = saved) => {
    signal?.throwIfAborted();
    await checkDeliveries(home, q, proof, journal);
    await guard(expected);
    if (!same(input, await read(renewalFile)) || !same(expectedResult, await optional(record)))
      throw Error('Revalidation inputs or receipt changed');
    signal?.throwIfAborted();
  };
  const report = result => ({ nodeId, requestId, phase: result.phase, review: result.revalidationReview,
    original: 'sealed', evidence: result.evidence });
  await requireSame(current);
  await checkFleet(observe, saved);
  if (!observe) {
    const preview = await inspect('review');
    await requireSame(current);
    await checkFleet(false);
    signal?.throwIfAborted();
    if (review === undefined) return report(preview);
    // Keep the sealed owner and its request ID. This single atomic replacement
    // blocks all later deploys, including after restart or a lost apply reply.
    await saveEvidence(active, pending);
    await requireSame(pending);
    await checkFleet(false);
    const applied = await inspect('apply');
    await requireSame(pending);
    await checkFleet(true, applied);
  }
  const expected = observe ? current : pending;
  const observed = await inspect('observe');
  await requireSame(expected);
  await checkFleet(true, observed);
  signal?.throwIfAborted();
  if (saved === undefined) {
    await saveEvidence(record, observed);
    await requireSame(expected, observed);
  } else if (!same(saved, observed)) throw Error('Different observed revalidation receipt');
  await checkFleet(true, observed);
  signal?.throwIfAborted();
  const final = confirmed(owner, observed);
  if (!same(expected, final)) await saveEvidence(active, final);
  return report(observed);
}
