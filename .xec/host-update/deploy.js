import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { archiveTiming, receiverInspectionTiming } from '../../apps/omnitron/src/shared/fleet-transition-timing.ts';
import { checkedEmptyPairPreview, pairPreviewSource, previewBootProof, requirePreviewBoot, sealRequest, sealResult } from '../../apps/omnitron/src/shared/system-preview.ts';
import { readOwnedServiceBytes } from '../../apps/omnitron/src/commands/service-record.ts';
import { deliveryRecipient, platformDeployment as platform } from '../../apps/omnitron/src/shared/host-deployment-policy.ts';
import { parseStrict } from '../../apps/omnitron/data/operations/recovery-observations.js';
import { OMNITRON_HOME } from '../../apps/omnitron/src/config/defaults.ts';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { setTimeout as delay } from 'node:timers/promises';
import { privateFile } from '../release/stack-auto.js';
import { saveEvidence } from '../evidence.js';
import { prepareDelivery } from '../commands/host-delivery.js';
import { certifiedHost, digest, inventory, requireHostHealth, uuid, verifyStage } from './inventory.js';
import { directInputs, hostPlan, receiverQualification } from './plan.js';
import { compareStackReviews } from './stack-reviews.js';
import { verifyOperator } from './operator.js';
import { renewSealedStack, checkRenewalCompletion } from './revalidation.js';
import { historicalRelocation } from './relocation.js';
import { checkReleaseTrees, hostAuto, interrupted } from './auto.js';

const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fleet = (...args) => ['fleet', 'rollout', ...args];
const text = async file => {
  await privateFile(file);
  if ((await fs.stat(file)).size > 1024 * 1024) throw Error('Deployment evidence too large');
  return fs.readFile(file, 'utf8');
};
const read = async file => JSON.parse(await text(file));
const missing = error => {
  if (error.code !== 'ENOENT') throw error;
};
const existing = file => read(file).catch(missing);

async function deploymentDirectory(base) {
  const stat = await fs.lstat(base);
  if (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid() || await fs.realpath(base) !== base)
    throw Error('Use a physical owner-only deployment directory');
}

const evidence = async file => {
  const bytes = await text(file);
  if ((await fs.stat(file)).nlink !== 1) throw Error('Expected a unique deployment record');
  return parseStrict(bytes);
};

function supersededOwner(log) {
  const { terminal, supersession, ...intent } = log;
  const { requestId, policy } = intent;
  if (terminal !== 'superseded' || !supersession || !digest(policy) || !uuid(requestId) ||
      supersession.intent !== hash(intent) || !digest(supersession.acceptance) || !digest(supersession.current) ||
      (Object.hasOwn(supersession, 'relocation') && !digest(supersession.relocation)) ||
      !digest(supersession.original) || !uuid(supersession.rollout) || !uuid(supersession.inboxId) ||
      !digest(supersession.hostReview) || supersession.rollout === requestId)
    throw Error('Incomplete supersession evidence');
  return { requestId, policy, terminal, review: hash(['supersede-deploy@1', requestId, policy, supersession]) };
}

// Status validates the delivered inputs, the consume-once record and both
// audited receipts. The original operator may differ, but its machine, units,
// instance and registration must match the independently accepted handoff.
async function deploymentSite(home, journal) {
  const dir = path.join(home, 'system-delivery-inputs', journal.inboxId);
  const { observed } = await evidence(path.join(dir, 'verified.json'));
  const plan = await evidence(path.join(dir, 'host.json'));
  const checked = deliveryRecipient.safeParse(observed?.recipient);
  if (!checked.success || checked.data.review !== journal.recipientReview ||
      observed.review !== journal.recipientReview || observed.inboxId !== journal.inboxId ||
      observed.phase !== 'plan-verified' || observed.hostReview !== journal.hostReview ||
      plan.schema !== 5 || hash(plan) !== journal.hostReview || !same(plan.host, journal.source) ||
      plan.rollout !== plan.pair.stage.id || !uuid(plan.rollout) || plan.publication.commit !== journal.targetCommit ||
      journal.ownerCommit !== journal.backendCommit || journal.ownerCommit !== plan.baseline.commit)
    throw Error('Different delivered direct plan or recipient');
  const site = { ...checked.data.recipient };
  delete site.operatorReview;
  if (!['nodeId', 'endpointSha256', 'sshFingerprint'].every(k => site[k] === journal[k]))
    throw Error('Different delivery registration');
  return { site, plan, planReview: observed.planReview };
}

/** Close only a stale prepare, never an uncertain apply. There is deliberately
 * no dispatch capability here, including host-auto's usual recovery observers. */
export async function supersedeDeployment(nodeId, requestId, accepted, { review, dryRun, relocationEvidence },
    { root, home = OMNITRON_HOME, call, signal, wait, progress }) {
  if (!uuid(nodeId) || !uuid(requestId) || review !== undefined && (!digest(review) || dryRun))
    throw Error('Use the exact node, request and either a preview or its review digest');
  const base = path.join(root, '.release-artifacts', 'deployment');
  const active = path.join(base, nodeId + '.json');
  const directory = path.join(base, nodeId, requestId);
  const history = path.join(directory, 'operation.json');
  const transition = path.join(directory, 'transition.json');
  await deploymentDirectory(base);
  const run = async () => {
    const current = await evidence(active), saved = await evidence(history);
    if (await existing(path.join(directory, 'seal-intent.json')) !== undefined)
      throw Error('Observe the pending preparation seal before any other operation');
    const { terminal, supersession, ...log } = saved;
    const owner = { requestId, policy: log.policy };
    if (log.requestId !== requestId || log.nodeId !== nodeId || !digest(log.policy) ||
        log.phase !== 'plan-verified' || log.stageRequested !== true || log.plan?.verified !== true ||
        log.operator?.verified !== true || log.plan.review !== log.operator.review ||
        (terminal === undefined ? supersession !== undefined || !same(current, owner) :
          terminal !== 'superseded' || (!same(current, owner) && !same(current, supersededOwner(saved)))))
      throw Error('Expected the original pending deployment or its exact supersession');
    const old = await evidence(transition), next = await evidence(accepted);
    if (old.nodeId !== nodeId || old.revision !== log.review?.revision || old.hostReview !== log.review.hostReview ||
        old.inboxId !== log.plan.inboxId || old.manifest !== log.plan.manifest || old.recipientReview !== log.plan.review ||
        next.nodeId !== nodeId || next.targetCommit !== old.targetCommit || next.revision < old.revision ||
        old.inboxId === next.inboxId || old.hostReview === next.hostReview)
      throw Error('Expected distinct transitions of the same registered node and publication');
    const relocationFile = relocationEvidence === undefined ? null : path.resolve(root, relocationEvidence);
    const check = async (file, binding, expected) => {
      const original = file === transition;
      let journal, sample;
      const readOnly = async (argv, timeout) => {
        const status = same(argv, fleet('system-transition', 'status', binding.inboxId, '--manifest', binding.manifest,
          '--recipient-review', binding.recipientReview, '--revision', String(binding.revision)));
        if (expected && journal && same(argv, ['remote', 'status', journal.source.target, '--health'])) {
          const reply = await call(['remote', 'status', nodeId, '--health'], timeout);
          if (reply?.execution?.recovery?.status === 'ready') sample = inventory(reply, nodeId, binding.targetCommit);
          return reply;
        }
        if (!status && !same(argv, fleet('delivery-recipient', nodeId)))
          throw Error('Only transition status, registration and health checks are permitted');
        const reply = await call(argv, timeout);
        if (status) {
          if (original ? reply?.phase !== 'unconfirmed' || reply.pending !== 'prepare' :
              reply?.phase !== 'accepted' || reply.ownerCommit !== reply.backendCommit)
            throw Error('Expected an unresolved preparation and an independently accepted direct installation');
          if (expected && !same(reply, expected.journal)) throw Error('The accepted transition changed before verification');
          journal ??= reply;
        }
        return reply;
      };
      const report = await hostAuto(file, { dryRun: !expected }, readOnly, progress, signal, wait);
      if (expected) {
        if (report.phase !== 'accepted' || report.stableObservations !== 2 || !sample)
          throw Error('Independent installation lacks stable acceptance');
        return sample;
      }
      return { journal, ...await deploymentSite(home, journal) };
    };
    const from = await check(transition, old);
    const to = await check(accepted, next);
    if (from.plan.rollout !== requestId || log.source !== hash(from.plan.host) ||
        log.review.applications !== from.plan.host.apps.length ||
        log.review.containers !== from.plan.pair.stackReviews.resources.containers.length ||
        log.review.planReview !== from.planReview || to.plan.rollout === requestId ||
        !(Date.parse(to.plan.pair.stage.createdAt) > Date.parse(from.plan.pair.stage.updatedAt)) ||
        !same(from.site, to.site) || !same(from.plan.baseline, to.plan.baseline) ||
        !same(from.plan.candidate, to.plan.candidate) || !same(from.plan.publication, to.plan.publication) ||
        from.plan.host.target !== to.plan.host.target || to.plan.host.epoch < from.plan.host.epoch ||
        (to.plan.host.epoch === from.plan.host.epoch) !== (to.plan.host.ownerId === from.plan.host.ownerId))
      throw Error('The accepted installation does not prove a later replacement on this machine');
    // Only an independently observed external acceptance can carry historical
    // relocation evidence. Normal host-auto always checks the original tree.
    const relocation = relocationFile && await historicalRelocation(relocationFile, to.journal);
    const recheck = async () => {
      if (relocation && (await historicalRelocation(relocationFile, to.journal)).digest !== relocation.digest)
        throw Error('Historical release observations changed');
    };
    const observe = async () => {
      if (!relocation) return check(accepted, next, to);
      // A historical witness is stricter than "a new generation". Require
      // these exact processes and launch receipts twice, under the same pin.
      let sample;
      for (let i = 0; i < 2; i++) {
        if (i) await (wait ?? delay)(2000, undefined, { signal });
        signal?.throwIfAborted();
        if (!same(to, await check(accepted, next))) throw Error('External transition changed');
        sample = relocation.confirm(await call(['remote', 'status', nodeId, '--health'], 30_000));
      }
      return sample;
    };
    const live = await observe();
    const prior = new Set(from.plan.host.apps.map(app => app.generation));
    if (live.epoch <= from.plan.host.epoch || live.ownerId === from.plan.host.ownerId ||
        live.apps.some(app => prior.has(app.generation)))
      throw Error('The old execution owner or generation is still present');
    const proof = { intent: hash(log),
      ...(relocation && { relocation: relocation.digest }),
      original: hash(from.journal), rollout: to.plan.rollout, inboxId: next.inboxId, hostReview: next.hostReview,
      acceptance: hash(to.journal), current: hash(live) };
    const closed = { ...log, terminal: 'superseded', supersession: proof };
    const final = supersededOwner(closed);
    if (terminal && !same(saved, closed) || review !== undefined && final.review !== review)
      throw Error('Supersession evidence differs from the reviewed replacement');
    const guard = async expected => {
      signal?.throwIfAborted();
      await recheck();
      if (!same(to, await check(accepted, next)) ||
          !same(from, await check(transition, old)) || !same(old, await evidence(transition)) ||
          !same(next, await evidence(accepted)) || !same(current, await evidence(active)) ||
          !same(expected, await evidence(history))) throw Error('Deployment changed during supersession');
      await recheck();
      signal?.throwIfAborted();
    };
    await guard(saved);
    if (review && !same(current, final)) {
      if (!terminal) {
        await saveEvidence(history, closed);
        await guard(closed);
      }
      await saveEvidence(active, final);
    }
    return { nodeId, requestId, phase: review || current.terminal ? 'superseded' : 'reviewed',
      original: 'unconfirmed', pending: 'prepare', replacement: proof.rollout, targetCommit: next.targetCommit,
      review: final.review };
  };
  return review ? withKernelFileLock(active + '.lock', run) : run();
}

function sealedOwner(record) {
  const { terminal, sealed, ...original } = record;
  const { requestId, policy, nodeId, plan, review } = original;
  const proof = sealResult.parse(sealed?.proof);
  const e = proof.evidence;
  if (terminal !== 'sealed' || proof.phase !== 'sealed' || !uuid(requestId) || !digest(policy) ||
      sealed.intent !== hash(original) || !digest(sealed.journal) || !digest(sealed.pins) ||
      e.nodeId !== nodeId || e.requestId !== requestId || e.inboxId !== plan.inboxId ||
      e.manifest !== plan.manifest || e.recipientReview !== plan.review ||
      e.revision !== review.revision || e.hostReview !== review.hostReview)
    throw Error('Incomplete prepare seal');
  return { requestId, policy, terminal, review: hash(['seal-deploy/v1', nodeId, requestId, policy, sealed]) };
}

// A timeout does not imply refusal. Only a separate operator holding the
// platform lock can exclude a late prepare. No apply/prepare capability here.
export function sealDeployment(nodeId, requestId, pinsFile, options, services) {
  return inspectPreparation(nodeId, requestId, pinsFile, options, services);
}

export function revalidateDeployment(nodeId, requestId, pinsFile, renewalFile, options, services) {
  if (!path.isAbsolute(renewalFile)) throw Error('Use a private renewal binding');
  return inspectPreparation(nodeId, requestId, pinsFile, options, services, renewalFile);
}

async function inspectPreparation(nodeId, requestId, pinsFile, { review, observe, dryRun },
    { root, home = OMNITRON_HOME, call, signal, wait, progress }, renewalFile) {
  if (!uuid(nodeId) || !uuid(requestId) || (review !== undefined && (!digest(review) || dryRun)) ||
      (observe && review === undefined)) throw Error('Expected exact deployment identifiers and one review mode');
  const base = path.join(root, '.release-artifacts', 'deployment');
  const active = path.join(base, nodeId + '.json');
  const dir = path.join(base, nodeId, requestId);
  const history = path.join(dir, 'operation.json'), transition = path.join(dir, 'transition.json');
  const pending = path.join(dir, 'seal-intent.json');
  await deploymentDirectory(base);
  return withKernelFileLock(active + '.lock', async () => {
    if (renewalFile) {
      await deploymentDirectory(path.dirname(dir));
      await deploymentDirectory(dir);
    }
    const current = await evidence(active), saved = await evidence(history);
    const { terminal, sealed, ...log } = saved;
    const initial = { requestId, policy: log.policy };
    if (log.requestId !== requestId || log.nodeId !== nodeId || !digest(log.policy) ||
        log.phase !== 'plan-verified' || log.stageRequested !== true || log.plan?.verified !== true ||
        log.operator?.verified !== true || log.plan.review !== log.operator.review ||
        (renewalFile ? terminal !== 'sealed' : terminal === undefined ? sealed !== undefined || !same(current, initial) :
          !observe || terminal !== 'sealed' || !same(current, initial) && !same(current, sealedOwner(saved))))
      throw Error('Expected the original plan-verified request');
    const binding = await evidence(transition), pins = await evidence(pinsFile);
    const { inboxId, manifest, recipientReview, revision, hostReview } = binding;
    const { operatorInbox, operatorManifest, operatorRecipient,
      priorReview, priorHostReview, priorNativeReview, priorResidentReview } = pins;
    if (binding.nodeId !== nodeId || revision !== log.review?.revision || hostReview !== log.review.hostReview ||
        inboxId !== log.plan.inboxId || manifest !== log.plan.manifest || recipientReview !== log.plan.review ||
        !same(pins, { operatorInbox, operatorManifest, operatorRecipient, priorReview, priorHostReview,
          priorNativeReview, priorResidentReview }) || operatorInbox === log.operator.inboxId ||
        ![priorReview, priorHostReview, priorNativeReview, priorResidentReview].every(digest))
      throw Error('Different transition, operator or prior acceptance');
    const pin = { inboxId, manifest, recipientReview, revision, hostReview, operatorInbox, operatorManifest, operatorRecipient };
    sealRequest.parse({ ...pin, operation: 'review' });
    const argv = op => fleet('system-seal', op, inboxId, '--manifest', manifest, '--recipient-review', recipientReview,
      '--revision', String(revision), '--host-review', hostReview, '--operator-inbox', operatorInbox,
      '--operator-manifest', operatorManifest, '--operator-recipient', operatorRecipient);
    const status = fleet('system-transition', 'status', inboxId, '--manifest', manifest,
      '--recipient-review', recipientReview, '--revision', String(revision));
    const check = async () => {
      let journal;
      await hostAuto(transition, { dryRun: true }, async (args, timeout) => {
        const reading = same(args, status);
        if (!reading && !same(args, fleet('delivery-recipient', nodeId))) throw Error('Unexpected seal operation');
        const response = await call(args, timeout);
        if (reading) journal = response;
        return response;
      }, progress, signal, wait);
      if (journal.phase !== 'unconfirmed' || journal.pending !== 'prepare')
        throw Error('Only an unconfirmed preparation can be sealed');
      const { plan, site, planReview } = await deploymentSite(home, journal);
      if (plan.rollout !== requestId || log.source !== hash(plan.host) || log.review.planReview !== planReview ||
          plan.host.stacks.length !== 1 || log.review.applications !== plan.host.apps.length ||
          log.review.containers !== plan.pair.stackReviews.resources.containers.length)
        throw Error('Different deployment scope');
      const [project, stack] = plan.host.stacks[0].split('/');
      const { source, release } = pairPreviewSource({ project, stack }, plan.host.apps);
      if (!release) throw Error('Missing installed release');
      return { journal, source, units: unitPair(site), scope: { project, stack }, resources: plan.pair.stackReviews.resources.containers };
    };
    const snapshot = await check();
    const { source, units: sourceUnits, journal } = snapshot;
    const inputs = { intent: hash(log), pins: hash(pins), journal: hash(journal) };
    const requested = await evidence(pending).catch(missing);
    const requireSame = async (expected, owner = current) => {
      signal?.throwIfAborted();
      if (!same(snapshot, await check()) || !same(binding, await evidence(transition)) ||
          !same(pins, await evidence(pinsFile)) || !same(expected, await evidence(history)) ||
          !same(owner, await evidence(active)))
        throw Error('Deployment changed while checking prepare seal');
      signal?.throwIfAborted();
    };
    if (renewalFile) {
      const owner = sealedOwner(saved);
      const proof = sealed.proof;
      if (!same(requested, { ...inputs, review: proof.sealReview }) || !same(sealed, { ...inputs, proof }) ||
          !same(proof.evidence, { ...proof.evidence, ...pin, ...pins, sourceUnits }) || proof.evidence.boot.source !== source)
        throw Error('Original preparation seal or delivery changed');
      return renewSealedStack({ owner, current, active, dir, home, renewalFile, pin, proof, snapshot,
        operator: log.operator.inboxId, review, observe, call, signal, async guard(expected) {
          await requireSame(saved, expected);
          if (!same(requested, await evidence(pending))) throw Error('Preparation seal intent changed');
        } });
    }
    if (observe ? !requested || !same(requested, { ...inputs, review }) : requested !== undefined)
      throw Error('Observe the original preparation seal using its exact review');
    const inspect = async (operation, digest) => {
      const proof = sealResult.parse(await call([...argv(operation), ...(digest ? ['--seal-review', digest] : [])], 1_800_000));
      const { evidence: e } = proof;
      if (proof.phase !== (operation === 'review' ? 'reviewed' : 'sealed') ||
          digest !== undefined && proof.sealReview !== digest ||
          !same(e, { ...e, requestId, nodeId, ...pin, ...pins, sourceUnits }) || source !== e.boot.source)
        throw Error('Different host, attempt, operator, acceptance or source');
      return proof;
    };
    const summary = proof => ({ nodeId, requestId, phase: proof.phase, review: proof.sealReview,
      original: 'unconfirmed', pending: 'prepare', evidence: proof.evidence });
    if (!observe) {
      const preview = await inspect('review');
      await requireSame(saved);
      if (review === undefined) return summary(preview);
      if (review !== preview.sealReview) throw Error('Different preparation seal review');
      const intent = { ...inputs, review };
      await saveEvidence(pending, intent);
      await requireSame(saved);
      if (!same(intent, await evidence(pending))) throw Error('Preparation seal intent changed');
      signal?.throwIfAborted();
      await inspect('seal', review);
    }
    const proof = await inspect('observe', review);
    const closed = { ...log, terminal: 'sealed', sealed: { ...inputs, proof } };
    const final = sealedOwner(closed);
    if (terminal && !same(saved, closed)) throw Error('Different saved preparation seal');
    await requireSame(saved);
    if (!same({ ...inputs, review }, await evidence(pending))) throw Error('Preparation seal intent changed');
    if (!terminal) {
      await saveEvidence(history, closed);
      await requireSame(closed);
    }
    if (!same(current, final)) await saveEvidence(active, final);
    return summary(proof);
  });
}

function matchesRecipient(p, reply, review) {
  const site = reply.recipient;
  if (!['nodeId', 'machineSha256', 'endpointSha256', 'sshFingerprint', 'operatorReview', 'account', 'instance', 'state']
    .every(key => site?.[key] === p[key])) return false;
  if (review === undefined)
    return site.ownerUnitSha256 === p.ownerUnitSha256 && site.guardianUnitSha256 === p.guardianUnitSha256;
  const checked = deliveryRecipient.safeParse(site);
  return checked.success && same(site, checked.data.recipient) && checked.data.review === review && reply.review === review &&
    site.ownerUnitSha256 !== p.ownerUnitSha256 && site.guardianUnitSha256 !== p.guardianUnitSha256;
}

function unitPair({ ownerUnitSha256, guardianUnitSha256 }) {
  return { ownerUnitSha256, guardianUnitSha256 };
}

// Older requests saved the recipient digest but not the two original hashes.
// Never infer them from today's units or a stale enrollment. Fleet status still
// verifies the complete catalog, both replies, and every journal record.
async function originalUnits(p, log, home = OMNITRON_HOME) {
  const { plan, operator, review: { planReview, hostReview } } = log;
  const { inboxId, manifest, review } = plan;
  if (!uuid(inboxId) || ![manifest, review, planReview, hostReview].every(digest) ||
      operator.verified !== true || plan.verified !== true || operator.review !== review)
    throw Error('Missing original verified service delivery');
  const base = path.join(home, 'system-delivery-inputs'), dir = path.join(base, inboxId);
  await deploymentDirectory(base);
  await deploymentDirectory(dir);
  const bytes = name => readOwnedServiceBytes(path.join(dir, name), process.getuid(), 1024 * 1024, true);
  const load = (name, expected) => {
    const raw = bytes(name);
    if (createHash('sha256').update(raw).digest('hex') !== expected)
      throw Error('Original delivery file differs from its reviewed digest');
    return parseStrict(raw);
  };
  const { nodeId, sshFingerprint, endpointSha256, receiverArtifact, operatorReview, account, instance, state } = p;
  const binding = load('manifest.json', manifest);
  const descriptor = load('plan.json', planReview);
  if (!same(binding, { schema: 1, inboxId, nodeId, sshFingerprint, endpointSha256, receiverArtifact, operatorReview,
    account, instance, state, planReview }) || descriptor.schema !== 1 || descriptor.kind !== 'system-transition-plan' ||
      descriptor.activationAuthorized !== false || descriptor.hostReview !== hostReview ||
      !digest(descriptor.planSha256) || !digest(descriptor.operatorDigest) || !/^[a-f0-9]{40}$/.test(descriptor.operator))
    throw Error('Original delivery belongs to a different recipient or plan');
  const host = load('host.json', descriptor.planSha256);
  if (hash(host) !== hostReview || host.schema !== 5 || host.host?.nodeId !== nodeId ||
      host.rollout !== p.requestId || host.pair?.stage?.id !== p.requestId ||
      host.publication?.version !== p.version || host.publication.commit !== p.targetCommit ||
      host.candidate?.commit !== p.targetCommit)
    throw Error('Different original deployment or target version');
  const record = bytes('verified.json');
  const verified = parseStrict(record);
  const { observed } = verified;
  const site = deliveryRecipient.safeParse(observed?.recipient);
  if (!site.success || site.data.review !== review ||
      !matchesRecipient(p, observed, operator.unitsReviewed ? review : undefined) ||
      !same(verified, { request: { operation: 'plan', inboxId, manifest, review }, observed,
        inbox: { ...site.data, activationAuthorized: false, phase: 'inbox-ready', inboxId, planReview } }) ||
      observed.activationAuthorized !== false || observed.phase !== 'plan-verified' ||
      observed.inboxId !== inboxId || observed.review !== review || observed.hostReview !== hostReview ||
      observed.planReview !== planReview || observed.planSha256 !== descriptor.planSha256 ||
      observed.operator !== descriptor.operator || observed.operatorDigest !== descriptor.operatorDigest)
    throw Error('Unconfirmed original service pair for this deployment');
  await deploymentDirectory(dir);
  return { pair: unitPair(site.data.recipient), evidence: createHash('sha256').update(record).digest('hex') };
}

// Reconstruct the *reviewed* recipient from the new observation. This binds
// the machine, account, UID/GID, group, instance anchor and operator even if
// a different original pair was explicitly admitted with --review.
function installedUnits(p, plan, reply) {
  const site = deliveryRecipient.safeParse(reply?.recipient);
  const before = unitPair(plan.sourceUnits);
  if (!site.success || !same(reply, { phase: 'reviewed', activationAuthorized: false, ...site.data }) ||
      !matchesRecipient({ ...p, ...before }, reply, site.data.review) ||
      hash({ ...site.data.recipient, ...before }) !== plan.review)
    throw Error('Installed service review differs from the enrolled recipient or original pair');
  const { ownerUnitSha256, guardianUnitSha256 } = site.data.recipient;
  if (ownerUnitSha256 === guardianUnitSha256 || ownerUnitSha256 === before.guardianUnitSha256 ||
      guardianUnitSha256 === before.ownerUnitSha256)
    throw Error('Installed services must identify two distinct replacement units');
  return { nodeId: p.nodeId, version: p.version, targetCommit: p.targetCommit,
    recipientReview: site.data.review, ownerUnitSha256, guardianUnitSha256 };
}

async function localManifest(file, expected) {
  const bytes = await text(file).catch(missing);
  if (bytes === undefined) return;
  const value = JSON.parse(bytes);
  if (!same(value, expected) || bytes !== JSON.stringify(value, null, 2) + '\n' || (await fs.stat(file)).nlink !== 1)
    throw Error('Different local import for the recorded inbox');
  return createHash('sha256').update(bytes).digest('hex');
}

// The inbox selects its own remote endpoint. Bind the exact local import
// to this node before even the first read-only RPC using the inbox.
async function receiverRequest(root, p, home = OMNITRON_HOME) {
  const { inboxId, manifest, review, previousArtifact } = p.receiverInstall;
  const file = path.join(root, '.release-artifacts', 'host-delivery', inboxId + '.json');
  const binding = await read(file);
  if (await localManifest(file, binding) !== manifest || binding.schema !== 1 || binding.inboxId !== inboxId ||
      binding.nodeId !== p.nodeId || binding.endpointSha256 !== p.endpointSha256 ||
      binding.sshFingerprint !== p.sshFingerprint || binding.previous?.artifact !== previousArtifact ||
      hash({ schema: 1, kind: 'passive-receiver-install', binding, manifest,
        receiverArtifact: p.receiverArtifact, activationAuthorized: false }) !== review)
    throw Error('Receiver installation differs from the authorized node or passive runtime');
  // Size the outer wait from the exact receipt, not an untrusted CLI option.
  // The CLI and daemon still verify the complete inbox and archive.
  const raw = await text(path.join(home, 'system-receiver-inputs', inboxId, 'receiver.json'));
  const { entry } = parseStrict(raw);
  if (createHash('sha256').update(raw).digest('hex') !== binding.receiverReview || entry.artifact !== p.receiverArtifact)
    throw Error('Receiver inventory differs from the approved manifest');
  return {
    installTimeout: archiveTiming('receiver', entry.bytes).client,
    command: operation => fleet('receiver', operation, inboxId, '--manifest', manifest,
      ...(operation === 'review' ? [] : ['--review', review])),
    check: (reply, phase) => {
      if (!same(reply, { phase, activationAuthorized: false, selected: false, inboxId, review,
        receiverArtifact: p.receiverArtifact, previousArtifact }))
        throw Error('Unconfirmed passive receiver ' + phase + ' receipt');
    },
  };
}

function initialReceiverRequest(p, a, c) {
  const { nodeId, requestId, targetCommit, receiverArtifact, endpointSha256, sshFingerprint } = p;
  if (receiverArtifact !== c.runtime || targetCommit !== c.commit || a.runtime === c.runtime)
    throw Error('Initial receiver must match the exact candidate and replace the previous runtime');
  return {
    installTimeout: archiveTiming('receiver', c.bytes).client,
    command: op => fleet('initial-receiver', op, nodeId, '--request-id', requestId, '--previous-commit', a.commit,
      '--previous-artifact', a.runtime, '--target-commit', targetCommit, '--receiver-artifact', receiverArtifact,
      '--endpoint', endpointSha256, '--fingerprint', sshFingerprint),
    check(reply, phase) {
      if (!same(reply, { phase, nodeId, requestId, previousCommit: a.commit, previousArtifact: a.runtime,
        targetCommit, receiverArtifact, activationAuthorized: false }))
        throw Error('Unconfirmed initial receiver ' + phase + ' receipt');
    },
  };
}

async function preflight(p, s) {
  const builds = await directInputs(p, s);
  const [a, c] = builds;
  const operator = await verifyOperator(p.operatorDirectory, p.operatorReview, [a, c]);
  const sample = await certifiedHost(async budget => ({
    status: await s.call(['remote', 'status', p.nodeId, '--health'], budget()), node: p.nodeId, previous: a.commit,
  }), ({ status }, host) => {
    receiverQualification(status, a, c);
    if (!same(host.stacks, p.stacks) || (!host.apps.length !== !p.stacks.length) || host.version === p.version)
      throw Error('Unexpected starting version or running stacks');
    const unknown = host.stacks.filter(k => host.apps.some(app =>
      app.name.startsWith(k + '/') && app.origin.state === 'unreported'));
    if (unknown.length !== p.projects.length) throw Error('Missing or unexpected immutable project evidence');
    requireHostHealth(status, host);
    return host;
  }, undefined, s.signal, { wait: s.wait,
    onStall: () => s.progress('Waiting for the serving daemon to confirm healthy event-loop reports') });
  return { a, c, sample, builds, operatorBytes: operator.bytes };
}

async function preview(p, operator, directory, services, preflightBuilds, sample) {
  const stackReview = [];
  const proofs = new Map();
  const source = (key, host) => {
    const [project, stack] = key.split('/');
    return pairPreviewSource({ project, stack }, host.apps.filter(app => app.name.startsWith(key + '/'))).source;
  };
  const saveReports = async reports => {
    for (const row of reports) {
      const file = path.join(directory, 'preview-' + stackReview.length + '.json');
      await saveEvidence(file, row);
      stackReview.push(file);
    }
  };
  let revision, empty;
  if (!p.stacks.length) {
    const result = await services.call(fleet('system-preview', operator.inboxId, '--manifest', operator.manifest,
      '--review', operator.review, '--empty'), 1_260_000);
    empty = checkedEmptyPairPreview(result, preflightBuilds.map(build => build.runtime));
    if (!same(sample.apps, []) || !same(sample.stacks, []) || empty.reports.some(row =>
        row.ownerId !== sample.ownerId || row.epoch !== sample.epoch))
      throw Error('The empty preview differs from the admitted owner or workload');
    revision = empty.revision;
    await saveReports(empty.reports);
  }
  for (const key of p.stacks) {
    const [project, stack] = key.split('/');
    const result = await services.call(fleet('system-preview', operator.inboxId, '--manifest', operator.manifest,
      '--review', operator.review, '--project', project, '--stack', stack), 1_260_000);
    if (!Number.isSafeInteger(result?.revision) || result.revision < 1 || (revision ?? result.revision) !== result.revision ||
        !Array.isArray(result.reports) || result.reports.length !== 2) throw Error('Inconsistent native selection or stack previews');
    revision = result.revision;
    const boot = previewBootProof.safeParse(result.boot);
    if (!boot.success || !digest(result.reports[0]?.digest) || result.reports[0].digest !== result.reports[1]?.digest)
      throw Error('Missing verified rollback preview. Use a boot-aware system operator.');
    await saveEvidence(path.join(directory, 'boot-' + proofs.size + '.json'), {
      project, stack, revision, stop: result.reports[0].digest, ...boot.data,
    });
    requirePreviewBoot(boot.data, source(key, sample));
    proofs.set(key, boot.data);
    await saveReports(result.reports);
  }
  const checked = await (services.plan ?? hostPlan)(p.version, {
    node: p.nodeId, scope: 'system', rollout: p.requestId, direct: true, save: true,
    baseline: p.baseline, runtime: p.runtime, stack: p.stacks, managedRegistry: p.managedRegistry, stackReview,
    handoffIntent: p.handoffIntent,
    projectReview: p.projects.map(x => x.report), projectArchive: p.projects.map(x => x.archive),
    projectAcceptance: p.projects.map(x => x.acceptance), projectPins: p.projects,
    operatorDirectory: p.operatorDirectory, operatorReview: p.operatorReview,
  }, { ...services, preflightBuilds });
  if (checked.mode !== 'rechecked' || !digest(checked.digest) || !digest(checked.delivery?.sha256) ||
      checked.delivery.descriptor?.hostReview !== checked.digest || checked.plan.schema !== 5 ||
      checked.plan.publication.commit !== p.targetCommit || checked.plan.publication.version !== p.version ||
      checked.plan.qualification?.intent !== p.handoffIntent ||
      p.handoffIntent && (!Number.isSafeInteger(checked.plan.qualification.verifiedJob) || checked.plan.qualification.verifiedJob < 1) ||
      !same(checked.plan.host.stacks, p.stacks) || checked.plan.host.nodeId !== p.nodeId)
    throw Error('The fresh, independently rechecked deployment plan differs');
  if (empty && (!same(checked.plan.host, sample) || !same(checked.plan.pair.stackReviews,
      await compareStackReviews(sample, checked.plan.pair, empty.reports, preflightBuilds[0].runtime))))
    throw Error('The reviewed empty system changed before delivery');
  for (const [key, proof] of proofs) requirePreviewBoot(proof, source(key, checked.plan.host));
  return { revision, hostReview: checked.digest, planReview: checked.delivery.sha256,
    applications: checked.plan.host.apps.length, containers: checked.plan.pair.stackReviews.resources.containers.length };
}

// Durable intent precedes each remote dispatch. Fleet and the resident
// operator own the effects. Reconnect to the original IDs on interruption.
export async function deploy(file, { dryRun, review: unitReview }, services) {
  const initial = await read(file);
  const p = platform.parse(initial);
  const { nodeId, requestId, targetCommit, endpointSha256, sshFingerprint, account, instance, state,
    receiverArtifact, operatorReview, operatorDirectory } = p;
  const { root, call, signal, progress } = services;
  const base = path.join(root, '.release-artifacts', 'deployment');
  const directory = path.join(base, nodeId, requestId);
  const active = path.join(base, nodeId + '.json');
  const history = path.join(directory, 'operation.json');
  const transition = path.join(directory, 'transition.json');
  const policy = hash(initial);
  if (services.consolePolicy !== undefined && policy !== services.consolePolicy)
    throw Error('The qualified platform update changed');
  const authorize = async () => {
    signal?.throwIfAborted();
    if (hash(await read(file)) !== policy)
      throw Error('Deployment authorization or node registration changed');
    signal?.throwIfAborted();
  };
  // Retry just one read under its original deadline. In particular, never
  // restart the certificate window or discard previously observed inventory.
  const observe = async (operation, timeout, guard = pin) => {
    const deadline = performance.now() + timeout;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw Error('Deployment observation deadline expired');
      try { return await operation(remaining); }
      catch (error) {
        signal?.throwIfAborted();
        const ms = 1000 * 2 ** attempt;
        if (attempt >= 3 || !interrupted(error) || performance.now() + ms >= deadline) throw error;
        progress('Deployment observation interrupted. Rechecking in ' + ms + ' ms');
        await (services.wait ?? delay)(ms, undefined, { signal });
        const budget = Math.ceil(deadline - performance.now());
        if (budget <= 0) throw error;
        await guard(budget);
      }
    }
  };
  const pin = async (timeout = 30_000) => {
    await authorize();
    const registered = await observe(ms => call(fleet('delivery-recipient', nodeId), ms),
      Math.min(timeout, 30_000), authorize);
    await authorize();
    if (!same(registered, { nodeId, endpointSha256, sshFingerprint }))
      throw Error('Deployment authorization or node registration changed');
  };
  const inspect = (args, timeout) => observe(ms => call(args, ms), timeout);
  const observations = { ...services, call: inspect };
  // hostPlan and prepareDelivery also read through releaseCommand. Keep
  // their plan and import operations single-shot, including local writes.
  if (services.run) observations.run = (cwd, executable, args, options) => {
    if (executable === 'omnitron' && (same(args, ['--json', ...fleet('status', requestId)]) ||
        same(args, ['--json', ...fleet('delivery-recipient', nodeId)]) ||
        same(args, ['--json', 'remote', 'status', nodeId])))
      return observe(timeoutMs => services.run(cwd, executable, args, { ...options, timeoutMs }), options.timeoutMs);
    return services.run(cwd, executable, args, options);
  };
  const execute = async () => {
    const current = await existing(active);
    let log = await existing(history);
    if (current?.terminal !== undefined &&
        !['accepted', 'aborted', 'rolled-back', 'not-dispatched', 'superseded', 'sealed'].includes(current.terminal))
      throw Error('Unrecognized deployment terminal evidence');
    if (log?.terminal === 'sealed' || current?.terminal === 'sealed' && current.requestId === requestId ||
        log && await existing(path.join(directory, 'seal-intent.json')) !== undefined)
      throw Error('A deployment with a prepare seal intent cannot be resumed');
    if (current?.terminal === 'sealed') {
      if (!uuid(current.requestId)) throw Error('Invalid sealed deployment');
      const prior = path.join(base, nodeId, current.requestId);
      const previous = await evidence(path.join(prior, 'operation.json'));
      if (previous.nodeId !== nodeId || !same(current, await evidence(active)))
        throw Error('Seal differs from the original deployment');
      await checkRenewalCompletion(prior, current, sealedOwner(previous), previous.sealed.proof, services.home ?? OMNITRON_HOME);
    }
    if (log?.terminal === 'superseded' || current?.terminal === 'superseded' && current.requestId === requestId)
      throw Error('A superseded deployment cannot be resumed');
    if (current?.terminal === 'superseded') {
      if (!uuid(current.requestId)) throw Error('Invalid supersession request');
      const previous = await evidence(path.join(base, nodeId, current.requestId, 'operation.json'));
      if (previous.nodeId !== nodeId || !same(current, supersededOwner(previous)))
        throw Error('Supersession differs from the original deployment');
    }
    if (current && current.requestId !== requestId && !current.terminal)
      throw Error('An unfinished deployment already owns this node: ' + current.requestId);
    if (log && (log.policy !== policy || log.nodeId !== nodeId || log.requestId !== requestId ||
        current?.requestId !== requestId) || current?.requestId === requestId && current.policy !== policy)
      throw Error('Use the original deployment policy and request ID');
    if (log?.operator?.unitsReviewed) {
      if (!digest(unitReview) || unitReview !== log.operator.review ||
          (log.plan?.verified || log.plan?.review !== undefined) && log.plan.review !== unitReview)
        throw Error('Resume with the original native unit --review digest');
    } else if (unitReview !== undefined) {
      if (!digest(unitReview) || dryRun || log?.stageRequested !== true || !digest(log.operator?.manifest) ||
          !['stage-requested', 'operator-not-dispatched'].includes(log.phase) ||
          !same(log.operator, { inboxId: log.operator.inboxId, manifest: log.operator.manifest }) ||
          !same(log.plan, { inboxId: log.plan?.inboxId }) || log.review || log.terminal || current?.terminal ||
          await existing(transition) !== undefined)
        throw Error('A new native unit --review requires a staged, unsent operator');
    }
    await pin();
    const describe = phase => ({ nodeId, requestId, targetCommit, phase });
    const record = async changes => {
      log = { ...log, ...changes };
      await saveEvidence(history, log);
    };
    const intent = async (changes, delivery) => {
      const previous = log;
      const owner = { requestId, policy };
      if (!delivery && current?.requestId === requestId && current.terminal === 'not-dispatched')
        await saveEvidence(active, owner);
      await record(changes);
      const owns = async () => same(await read(active), owner) && same(await read(history), log);
      try {
        if (delivery) progress('Delivering passive ' + delivery.kind + ' · ' + delivery.entry.inboxId);
        await pin();
        if (delivery && await delivery.manifest() !== delivery.entry.manifest)
          throw Error('Local import changed before delivery');
        if (!await owns()) throw Error('Deployment intent changed before dispatch');
        signal?.throwIfAborted();
      } catch (error) {
        // Under the node lock only this pre-dispatch refusal proves no RPC
        // was issued. A crash or any error after handoff retains the intent.
        if (await owns()) {
          await saveEvidence(history, { ...previous, phase: (delivery?.kind ?? 'stage') + '-not-dispatched' });
          // Only a refused first stage leaves no earlier remote work to own.
          if (!delivery && !previous.receiverRequested)
            await saveEvidence(active, { ...owner, terminal: 'not-dispatched' });
        }
        throw error;
      }
    };
    const done = async (phase, acceptedUnits) => {
      await record({ terminal: phase, ...(acceptedUnits && { acceptedUnits }) });
      await saveEvidence(active, { requestId, policy, terminal: phase });
    };
    const activate = async () => {
      const { plan, review } = log;
      if (!p.stacks.length ? review.applications !== 0 || review.containers !== 0 : !review.applications)
        throw Error('The delivered workload differs from the deployment policy');
      const original = !Object.hasOwn(plan, 'sourceUnits') && await originalUnits(p, log, services.home);
      const sourceUnits = original ? original.pair : plan.sourceUnits;
      if (!sourceUnits || !same(sourceUnits, unitPair(sourceUnits)) ||
          ![sourceUnits.ownerUnitSha256, sourceUnits.guardianUnitSha256].every(digest) ||
          (log.operator.unitsReviewed ? sourceUnits.ownerUnitSha256 === p.ownerUnitSha256 ||
            sourceUnits.guardianUnitSha256 === p.guardianUnitSha256 : !same(sourceUnits, unitPair(p))))
        throw Error('Different source service pair for this deployment');
      const checkOriginal = async () => {
        if (original && !same(original, await originalUnits(p, log, services.home)))
          throw Error('Original service receipt changed during deployment');
      };
      const binding = { schema: 1, inboxId: plan.inboxId, manifest: plan.manifest, recipientReview: plan.review,
        revision: review.revision, hostReview: review.hostReview, nodeId, targetCommit };
      const prior = await existing(transition);
      if (prior && !same(prior, binding)) throw Error('Transition binding changed');
      if (!prior && !dryRun) await saveEvidence(transition, binding);
      if (!prior && dryRun) return describe('plan-verified');
      const observeUnits = async inspectHost => {
        await authorize();
        const site = await inspectHost(fleet('delivery', 'review', plan.inboxId, '--manifest', plan.manifest), 1_800_000);
        await authorize();
        if (!same(await read(transition), binding) || !same(await read(history), log))
          throw Error('Deployment changed while verifying installed services');
        await checkOriginal();
        const units = installedUnits(p, { ...plan, sourceUnits }, site);
        if (log.acceptedUnits && !same(units, log.acceptedUnits))
          throw Error('Installed service units differ from the saved acceptance');
        return units;
      };
      const follow = async options => {
        await pin();
        if (!same(await read(transition), binding)) throw Error('Transition binding changed');
        const admission = { ...options, targetVersion: p.version, observeUnits,
          ...(p.releaseTrees && { releaseTrees: p.releaseTrees }) };
        return (services.hostAuto ?? hostAuto)(transition, admission, async (args, timeout) => {
          if (args[2] === 'system-transition' && ['prepare', 'apply'].includes(args[3])) {
            if (log.terminal) throw Error('A terminal deployment cannot be dispatched again');
            await pin();
            await checkOriginal();
            if (!same(await read(transition), binding)) throw Error('Transition binding changed');
            signal?.throwIfAborted();
          }
          return call(args, timeout);
        }, progress, signal, services.wait);
      };
      try {
        let status = await follow({ dryRun });
        if (dryRun) return status;
        if (status.phase === 'prepared') {
          if (log.terminal || !digest(status.receipt?.review) || status.receipt.hostReview !== binding.hostReview ||
              status.receipt.applications !== review.applications || status.receipt.containers !== review.containers ||
              !same([...status.receipt.stacks].sort(), p.stacks)) throw Error('Prepared receipt does not cover the agreed workload');
          status = await follow({ review: status.receipt.review });
        }
        if (status.phase !== 'accepted' || status.stableObservations !== 2 || status.targetCommit !== targetCommit)
          throw Error('No stable acceptance for this publication');
        if (!status.acceptedUnits) throw Error('Missing post-activation service review');
        await pin();
        await checkOriginal();
        if (!same(await read(transition), binding) || !same(await read(history), log))
          throw Error('Deployment changed before recording installed services');
        signal?.throwIfAborted();
        await done('accepted', status.acceptedUnits);
        return { ...status, requestId };
      } catch (error) {
        if (error.code === 'HOST_ROLLBACK_VERIFIED') await done('rolled-back');
        if (error.code === 'HOST_ABORT_VERIFIED') await done('aborted');
        throw error;
      }
    };
    if (log?.plan?.verified) return activate();
    const { a, c, sample, builds, operatorBytes } = await (services.preflight ?? preflight)(p, observations);
    services.confirmSource?.(a.commit, hash(sample), a.runtime);
    checkReleaseTrees(sample.apps, p.releaseTrees);
    const receiver = p.initialReceiver ? initialReceiverRequest(p, a, c) :
      p.receiverInstall && await receiverRequest(root, p, services.home);
    if (p.initialReceiver && !dryRun && !log?.receiverRequested && !services.consolePolicy)
      throw Error('Request the initial receiver upgrade through Console');
    if (log?.receiverConflict) throw Error('Conflicting receiver installation receipt requires reconciliation');
    if (receiver && !log?.receiverRequested)
      receiver.check(await inspect(receiver.command('review'), 1_800_000), 'reviewed');
    if (dryRun) {
      if (receiver && log?.receiverRequested)
        receiver.check(await inspect(receiver.command('inspect'), receiverInspectionTiming.client), 'installed');
      return { ...describe(log?.phase ?? 'qualified'), stacks: p.stacks, previous: a.commit, dryRun: true };
    }
    if (!log) {
      await pin();
      await saveEvidence(active, { requestId, policy });
      const operator = { inboxId: randomUUID() }, plan = { inboxId: randomUUID() };
      await record({ requestId, policy, nodeId, operator, plan, source: hash(sample) });
    }
    if (log.source !== hash(sample)) throw Error('The starting host inventory changed during deployment');
    if (receiver) {
      let needsInspection = log.receiverRequested;
      if (!log.receiverRequested) {
        await pin();
        if (p.receiverInstall) await receiverRequest(root, p, services.home);
        signal?.throwIfAborted();
        await record({ receiverRequested: true, phase: 'receiver-requested' });
        let reply;
        try { reply = await call(receiver.command('install'), receiver.installTimeout); }
        catch {
          signal?.throwIfAborted();
          needsInspection = true;
          progress('Inspecting original passive receiver installation ' + (p.receiverInstall?.inboxId ?? requestId));
        }
        if (!needsInspection) {
          try { receiver.check(reply, 'installed'); }
          catch (error) {
            await record({ receiverConflict: true, phase: 'receiver-conflict' });
            throw error;
          }
        }
      }
      // A successful install already verifies both trees under the same
      // lease and records the exact receipt. A lost reply or a resumed
      // process must inspect the original ID, never install again.
      await pin();
      if (needsInspection) receiver.check(await inspect(receiver.command('inspect'), receiverInspectionTiming.client), 'installed');
      if (!log.receiverVerified) await record({ receiverVerified: true, phase: 'receiver-verified' });
    }
    const deliver = async kind => {
      const isPlan = kind === 'plan';
      let entry = log[kind];
      if (entry.verified) return;
      const { inboxId } = entry;
      const binding = path.join(root, '.release-artifacts', 'host-delivery', inboxId + '.json');
      const manifest = () => localManifest(binding, { schema: 1, inboxId, account, instance, state, operatorReview,
        receiverArtifact, nodeId, endpointSha256, sshFingerprint, ...(isPlan && { planReview: log.review.planReview }) });
      if (!entry.manifest) {
        await pin();
        entry.manifest = await manifest();
        if (!entry.manifest) {
          let imported, lost;
          try {
            imported = await (services.prepareDelivery ?? prepareDelivery)(nodeId, {
              inboxId, account, instance, state, operatorDirectory, operatorReview, receiverArtifact,
              ...(isPlan && { planReview: log.review.planReview, hostReview: log.review.hostReview }),
            }, { ...services, run: observations.run });
          } catch (error) {
            signal?.throwIfAborted();
            if (!interrupted(error)) throw error;
            lost = error;
          }
          // importBound writes this binding before the import. Its exact
          // digest selects the sealed catalog for review, never a second import.
          entry.manifest = await manifest();
          if (lost && !entry.manifest) throw lost;
          if (!lost && (imported?.inboxId !== inboxId || imported.nodeId !== nodeId || imported.binding !== binding ||
              !digest(imported.manifest) || imported.manifest !== entry.manifest ||
              imported.phase !== 'imported-locally' || imported.activationAuthorized !== false))
            throw Error('No matching local delivery receipt');
          await pin();
        }
        await record({ [kind]: entry });
      }
      const delivery = operation => fleet('delivery', operation, inboxId, '--manifest', entry.manifest,
        ...(operation === 'review' ? [] : ['--review', entry.review]));
      const recipient = await inspect(delivery('review'), 1_800_000);
      if (!digest(recipient?.review) || recipient.phase !== 'reviewed' || recipient.activationAuthorized !== false ||
          !matchesRecipient(p, recipient, unitReview) || entry.review && entry.review !== recipient.review ||
          isPlan && recipient.review !== log.operator.review)
        throw Error('Refusing delivery to a different site, service or operator');
      let result;
      let needsInspection = !!entry.review;
      if (!entry.review) {
        entry = { ...entry, review: recipient.review, ...(!isPlan && unitReview && { unitsReviewed: true }) };
        await intent({ [kind]: entry, phase: kind + '-requested' }, { kind, entry, manifest });
        try { result = await call(delivery(kind), isPlan ? 1_800_000 : archiveTiming('operator', operatorBytes).client); }
        catch {
          signal?.throwIfAborted();
          needsInspection = true;
          progress('Checking original delivery ' + inboxId);
        }
      }
      // Fleet has already compared the write receipt with an independent
      // remote inspection under lease. Only recover a missing acknowledgement.
      if (needsInspection) result = await inspect(delivery('inspect'), 1_800_000);
      if (result?.phase !== kind + '-verified' || result.review !== entry.review || result.inboxId !== inboxId ||
          result.activationAuthorized !== false || !same(result.recipient, recipient.recipient) ||
          isPlan && (result.planReview !== log.review.planReview || result.hostReview !== log.review.hostReview))
        throw Error('Unconfirmed ' + kind + ' delivery. No redispatch.');
      if (isPlan) entry.sourceUnits = unitPair(recipient.recipient);
      entry.verified = true;
      await record({ [kind]: entry, phase: result.phase });
    };
    if (!log.stageRequested) {
      // Import and controller lock acquisition can fail before any Fleet
      // request exists. Pin the recipient and journal only at dispatch.
      let dispatched = false;
      try {
        await services.stage(p, builds, async () => {
          await intent({ stageRequested: true, phase: 'stage-requested' });
          dispatched = true;
        });
      } catch (error) {
        if (!dispatched) throw error;
        signal?.throwIfAborted();
        progress('Inspecting original Fleet request ' + requestId);
      }
      if (!dispatched) throw Error('Fleet stage did not record a dispatch intent');
    }
    verifyStage(await inspect(fleet('status', requestId, '--wait'), 1_800_000), requestId, sample, a, c);
    await deliver('operator');
    if (!log.review) {
      const review = await preview(p, log.operator, directory, observations, builds, sample);
      await record({ review, phase: 'rechecked' });
    }
    await deliver('plan');
    return activate();
  };
  if (dryRun) return execute();
  await fs.mkdir(base, { recursive: true, mode: 0o700 });
  await deploymentDirectory(base);
  return withKernelFileLock(active + '.lock', execute);
}
