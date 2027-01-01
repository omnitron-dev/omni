import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { CommandResultError } from '../../apps/omnitron/src/shared/command-result.ts';
import { verifyStage } from './inventory.js';
import { directInputs, receiverQualification } from './plan.js';
import { reviewUserSite } from './user-deploy-site.js';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fleet = (operation, id) => ['fleet', 'rollout', operation, id, ...(operation === 'reconcile' ? [] : ['--wait'])];
const timeout = 30 * 60_000;
const stagePolicy = p => ({ ...p.backend, nodeId: p.placement.recipient.nodeId,
  requestId: p.requestId, targetCommit: p.targetCommit, version: p.version });

async function qualify(policy, services, prepared) {
  services.signal?.throwIfAborted();
  if (!Number.isSafeInteger(policy.request.revision) || policy.request.revision < 2)
    throw Error('Expected a post-handoff selection revision');
  const builds = prepared ?? await (services.directInputs ?? directInputs)(stagePolicy(policy), services);
  await services.qualified(policy, builds);
  return builds;
}

async function observe(policy, { call, signal, wait }, [a, c], before) {
  let host;
  const site = await reviewUserSite({ policy, call, signal, wait, source: !before, before: before?.site,
    checkHost(status, sample) {
      if (!before) receiverQualification(status, a, c);
      else {
        const prior = before.host;
        const expected = { ...prior, epoch: prior.epoch + 1, version: policy.version,
          versions: { owner: prior.version, guardian: prior.version, backend: policy.version },
          pids: { ...prior.pids, backend: sample.pids.backend } };
        if (sample.pids.backend === prior.pids.backend || !same(sample, expected))
          throw Error('The backend handoff changed the execution owner, guardian or application inventory');
      }
      host = sample;
    },
  });
  if (before && !same(before.site.stackReviews, site.stackReviews))
    throw Error('The retained application stop plan changed during backend handoff');
  return { host, site };
}

/** No stage or selection change. Keep the original directInputs array for
 * stagePublication and only the normalized source in the durable approval. */
export async function reviewUserBackend(policy, services) {
  const builds = await qualify(policy, services);
  return { source: await observe(policy, services, builds), builds };
}

// Only state, reason and the update timestamp can change on this one-target
// rollout. Bind the apply claim to everything else, including the stage time.
function applyIntent(stage, review) {
  const { state, reason, updatedAt, targets, ...identity } = stage;
  if (!Array.isArray(targets) || targets.length !== 1 || !(Date.parse(updatedAt) >= Date.parse(stage.createdAt)))
    throw Error('Expected a single dated Fleet target');
  const { state: targetState, reason: targetReason, ...target } = targets[0];
  const success = state === 'succeeded' && targetState === 'succeeded';
  const planned = state === 'planned' && targetState === 'ready';
  if (!(planned || success || state === 'uncertain' && targetState === 'uncertain') ||
      (planned || success) && !(reason === null && targetReason === null ||
        success && reason === 'Confirmed by reconciliation' && targetReason === 'Candidate confirmed by reconciliation'))
    throw Error('Fleet did not confirm a clean stage or backend selection');
  return { operation: 'backend-apply', id: stage.id, review: hash([review, identity, target]) };
}

/** Fleet owns the native switch. After dispatch only its original receipt
 * can decide the result. A crash before send never authorizes a retry. */
export async function ensureUserBackend(policy, source, services, prepared) {
  const builds = await qualify(policy, services, prepared);
  const { call, claim, signal, progress = () => {} } = services;
  const id = policy.requestId;
  const review = hash(['user-backend@1', policy, source, builds]);
  const stage = { operation: 'backend-stage', id, review };
  const recheck = async () => {
    if (!same(source, await observe(policy, services, builds)))
      throw Error('The approved source changed before Fleet dispatch');
    signal?.throwIfAborted();
  };
  const lost = operation => {
    signal?.throwIfAborted();
    progress('Observing the original Fleet ' + operation + ' without repeating it');
  };
  const staged = await claim(stage, false);
  if (staged === 'absent') {
    let issued = false;
    try {
      await services.stage(stagePolicy(policy), builds, async () => {
        await recheck();
        if (issued || await claim(stage, true) !== 'new') throw Error('Duplicate Fleet stage');
        signal?.throwIfAborted();
        issued = true;
      });
    } catch (error) {
      if (!issued) throw error;
      lost('stage');
    }
    if (!issued) throw Error('Missing Fleet stage claim');
  } else if (staged !== 'existing') throw Error('Missing Fleet stage claim');
  const status = async () => {
    const args = fleet('status', id);
    let record;
    try { record = await call(args, timeout); }
    catch (error) {
      // An uncertain rollout exits with status 1. Never interpret a failed
      // command as success, even if its stdout contains a successful receipt.
      if (!(error instanceof CommandResultError) || error.details.command !== args.join(' ') ||
          error.exitCode !== 1 || error.reply?.ok !== true || error.reply.data?.state !== 'uncertain') throw error;
      record = error.reply.data;
    }
    signal?.throwIfAborted();
    const intent = applyIntent(record, review);
    if (record.id !== id || record.targets[0].preflightSelectionRevision !== policy.request.revision - 1)
      throw Error('Different Fleet request or selection revision');
    if (record.state === 'planned') verifyStage(record, id, source.host, builds[0], builds[1]);
    else if (await claim(intent, false) !== 'existing') throw Error('Unclaimed Fleet backend selection');
    return { record, intent };
  };
  let { record, intent } = await status();
  if (record.state === 'planned') {
    if (await claim(intent, false) !== 'absent') throw Error('Fleet apply already claimed, no replay');
    await recheck();
    if (!same(record, (await status()).record)) throw Error('Fleet stage changed before apply');
    if (await claim(intent, true) !== 'new') throw Error('Duplicate Fleet apply');
    signal?.throwIfAborted();
    try { await call(fleet('apply', id), timeout); } catch { lost('apply'); }
    record = (await status()).record;
  }
  if (record.state === 'uncertain') {
    const reconcile = { ...intent, operation: 'backend-reconcile' };
    if (await claim(reconcile, true) === 'new') {
      signal?.throwIfAborted();
      try { await call(fleet('reconcile', id), timeout); } catch { lost('reconciliation'); }
    }
    record = (await status()).record;
  }
  if (record.state !== 'succeeded') throw Error('The original Fleet handoff remains unconfirmed, no replay');
  return (await observe(policy, services, builds, source)).site;
}
