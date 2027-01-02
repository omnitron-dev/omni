import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { ReleaseCommandError } from '@xec-sh/ops/release';
import { reviewedReleaseTrees } from '../../apps/omnitron/src/shared/host-deployment-policy.ts';
import semver from 'semver';
import { privateFile } from '../release/stack-auto.js';
import { isSshHostFingerprint } from '../../apps/omnitron/src/services/node-host-key.ts';
import { fleetTransitionTiming, transitionTransportCode } from '../../apps/omnitron/src/shared/fleet-transition-timing.ts';
import { certifiedHost, component, digest, requireHostHealth, uuid } from './inventory.js';

const commit = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const fields = ['schema', 'inboxId', 'manifest', 'recipientReview', 'revision', 'hostReview', 'nodeId', 'targetCommit'];
const noReceipt = reply => reply?.ok === false && !Object.hasOwn(reply, 'data');
// Raw process output can include private worker diagnostics. Only relay decoded CLI errors.
const diagnostic = error => error instanceof ReleaseCommandError
  ? transitionTransportCode({ code: error.status }) ?? 'No CLI receipt' : error.message;

// Controller commands may already have a decoded failure. Raw Xec failures
// carry the transport code in status only when no CLI receipt was returned.
// A structured response always takes precedence over a process status.
export function interrupted(error) {
  if (!(error instanceof ReleaseCommandError)) {
    const code = transitionTransportCode(error);
    return code !== undefined && (error.reply === undefined || noReceipt(error.reply) && error.reply.code === code);
  }
  const output = error.stdout.trim() || error.stderr.trim();
  if (output) {
    try {
      const reply = JSON.parse(output);
      return noReceipt(reply) && transitionTransportCode(reply) !== undefined;
    } catch {
      if (error.stdout.trim() || output.startsWith('{')) return false;
    }
  }
  return transitionTransportCode({ code: error.status }) !== undefined;
}

async function readPolicy(file) {
  await privateFile(file);
  const policy = JSON.parse(await readFile(file, 'utf8'));
  if (policy?.schema !== 1 || !isDeepStrictEqual(Object.keys(policy).sort(), [...fields].sort()) ||
      !uuid(policy.inboxId) || !uuid(policy.nodeId) || !commit(policy.targetCommit) ||
      ![policy.manifest, policy.recipientReview, policy.hostReview].every(digest) ||
      !Number.isSafeInteger(policy.revision) || policy.revision <= 0 || policy.revision > Number.MAX_SAFE_INTEGER - 2)
    throw Error('Expected one exact delivered Linux plan, recipient and selection');
  return policy;
}

function verifyJournal(policy, journal) {
  const { phase, pending, receipt, source, ownerCommit, backendCommit } = journal ?? {};
  if (fields.some(key => journal?.[key] !== policy[key]) || !commit(ownerCommit) || ownerCommit === policy.targetCommit ||
      !semver.valid(source?.version) || !semver.valid(journal.version) ||
      (backendCommit === ownerCommit
        ? source.versions !== undefined || journal.version === source.version
        : backendCommit !== policy.targetCommit || journal.version !== source.version ||
          source.versions?.backend !== journal.version || source.versions.owner !== source.versions.guardian) ||
      !digest(journal.endpointSha256) || !isSshHostFingerprint(journal.sshFingerprint) || source.nodeId !== policy.nodeId ||
      !uuid(source.ownerId) || !Number.isSafeInteger(source.epoch) || source.epoch <= 0 ||
      !component(source.target) || !Array.isArray(source.apps) || !Array.isArray(source.stacks) ||
      (!source.apps.length ? source.stacks.length || backendCommit !== ownerCommit : !source.stacks.length) ||
      !['delivered', 'unconfirmed', 'prepared', 'accepted', 'aborted', 'rolled-back'].includes(phase) ||
      (phase === 'unconfirmed' ? !['prepare', 'apply', 'recover'].includes(pending) : pending !== undefined))
    throw Error('Controller journal does not match the selected host transition');
  if (phase === 'delivered' || pending === 'prepare') {
    if (receipt !== undefined) throw Error('Unexpected transition result');
  } else if (receipt?.hostReview !== policy.hostReview || ![receipt.review, receipt.nativeReview, receipt.residentReview].every(digest) ||
      receipt.applications !== source.apps.length || !Number.isSafeInteger(receipt.containers) || receipt.containers < 0 ||
      (!source.apps.length && receipt.containers !== 0) ||
      !Array.isArray(receipt.stacks) || !isDeepStrictEqual([...receipt.stacks].sort(), source.stacks) ||
      (pending === 'recover' ? !['prepared', 'accepted'].includes(receipt.phase)
        : receipt.phase !== (pending === 'apply' ? 'prepared' : phase)))
    throw Error('Unconfirmed transition result or workload inventory');
  return journal;
}

export function checkReleaseTrees(apps, pins) {
  if (pins === undefined) return;
  const trees = reviewedReleaseTrees.parse(pins);
  const releases = apps.filter(app => app.origin.state === 'confirmed');
  if (trees.length !== releases.length) throw Error('Incomplete release tree review');
  for (const [index, { name, origin }] of releases.entries()) {
    const pin = trees[index];
    if (name !== pin.name || origin.manifestSha256 !== pin.manifestSha256 ||
        origin.artifactSha256 !== pin.artifactSha256 || origin.treeSha256 !== pin.from)
      throw Error('Release tree review differs from the source installation');
  }
  return new Map(trees.map(pin => [pin.name, pin.to]));
}

function verifyReplacement(journal, sample, targetTrees) {
  const { source, version } = journal;
  if (sample.target !== source.target || sample.version !== version || sample.ownerId === source.ownerId ||
      sample.epoch <= source.epoch || !isDeepStrictEqual(sample.stacks, source.stacks) || sample.apps.length !== source.apps.length)
    throw Error('Unexpected owner, epoch, platform version or set of stacks after replacement');
  const prior = new Set(source.apps.map(app => app.generation));
  const apps = new Map(source.apps.map(app => [app.name, app]));
  const shape = ({ name, instances, critical, mode, origin, children }) => ({
    name, instances, critical, mode, origin, children: children.map(({ name, type, instances }) => ({ name, type, instances })),
  });
  for (const app of sample.apps) {
    const original = apps.get(app.name);
    const expected = targetTrees?.has(app.name) && original
      ? { ...original, origin: { ...original.origin, treeSha256: targetTrees.get(app.name) } }
      : original;
    if (!apps.has(app.name) || prior.has(app.generation) || app.restarts !== 0 ||
        app.children.some(child => child.restarts !== null && child.restarts !== 0) ||
        !isDeepStrictEqual(shape(app), shape(expected)))
      throw Error('Unexpected application generation, restart, process layout or release for ' + app.name);
  }
}

// One controller journal owns the operation. Neither a CLI exit code nor a
// network failure authorizes a second dispatch. Recovery has a separate review.
export async function hostAuto(file, options, call, progress, signal, wait = delay) {
  const policy = await readPolicy(file);
  const { inboxId, manifest, recipientReview, revision, nodeId, targetCommit } = policy;
  const args = op => ['fleet', 'rollout', 'system-transition', op, inboxId, '--manifest', manifest,
    '--recipient-review', recipientReview, '--revision', String(revision)];
  // The command channel may reconnect during boot. Retry observations only.
  // Keep a single deadline for all attempts and never retry a semantic refusal.
  let gaps = 0;
  const inspect = async (argv, timeout) => {
    const deadline = performance.now() + timeout;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw Error('Host observation deadline expired');
      try { return await call(argv, remaining); }
      catch (error) {
        signal?.throwIfAborted();
        const delayMs = 1000 * 2 ** attempt;
        if (!interrupted(error) || attempt >= 3 ||
            performance.now() + delayMs >= deadline) throw error;
        gaps++;
        progress('Host observation interrupted. Rechecking in ' + delayMs + ' ms');
        await wait(delayMs, undefined, { signal });
      }
    }
  };
  const read = async (timeout = 30_000) => verifyJournal(policy, await inspect(args('status'), timeout));
  const checkPin = async journal => {
    const { endpointSha256, sshFingerprint } = journal;
    if (!isDeepStrictEqual(policy, await readPolicy(file)) ||
        !isDeepStrictEqual(await inspect(['fleet', 'rollout', 'delivery-recipient', nodeId], 30_000),
          { nodeId, endpointSha256, sshFingerprint }))
      throw Error('Host policy or registration changed');
  };
  let healthAt = 0;
  let targetTrees;
  const observe = async (journal, applied, expected, restored = false) => certifiedHost(async budget => ({
    status: await inspect(['remote', 'status', journal.source.target,
      ...(journal.ownerCommit === journal.backendCommit ? ['--health'] : [])], budget()), node: nodeId,
    previous: applied && !restored ? targetCommit : journal.ownerCommit,
    ...(!applied && journal.ownerCommit !== journal.backendCommit && { serving: { commit: journal.backendCommit, version: journal.source.version } }),
  }), ({ status }, sample) => {
    const backend = applied ? (restored ? journal.ownerCommit : targetCommit) : journal.backendCommit;
    if (status.build?.commit !== backend || status.build.dirty !== false)
      throw Error('Serving backend build does not match the reviewed transition');
    if (options.targetVersion !== undefined && status.build.version !== undefined && status.build.version !== sample.version)
      throw Error('Serving backend build version differs from the active roles');
    if (targetTrees && status.apps.some(app => targetTrees.has(app.name) &&
        (app.release?.basis !== 'verified-launch' || app.release.launchId !== app.generation)))
      throw Error('Missing verified launch for a reviewed release tree');
    if (applied) {
      verifyReplacement(restored ? { ...journal, version: journal.source.version } : journal, sample,
        restored ? undefined : targetTrees);
    }
    if (journal.ownerCommit === journal.backendCommit && status.execution.recovery.status === 'ready')
      healthAt = requireHostHealth(status, sample, healthAt);
    return sample;
  }, expected, signal, { wait, onStall() {
    gaps++;
    progress('Waiting for healthy daemon reports after an event-loop stall');
  } });
  let journal = await read();
  if (options.targetVersion !== undefined && (journal.ownerCommit !== journal.backendCommit ||
      journal.version !== options.targetVersion))
    throw Error('Direct transition differs from the approved platform version');
  if (options.releaseTrees !== undefined) {
    if (journal.ownerCommit !== journal.backendCommit) throw Error('Release tree relocation requires a direct transition');
    targetTrees = checkReleaseTrees(journal.source.apps, options.releaseTrees);
  }
  await checkPin(journal);
  const review = options.review;
  const checkReview = () => {
    if (review !== undefined && (!digest(review) || journal.receipt?.review !== review))
      throw Error('Use the exact prepared transition review for this inbox');
  };
  checkReview();
  const report = () => ({ nodeId, targetCommit, inboxId, phase: journal.phase,
    ...(journal.pending && { pending: journal.pending }), ...(journal.receipt && { receipt: journal.receipt }) });
  if (options.dryRun) return report();
  let confirmedRemotely = false;
  const follow = async (operation, prior) => {
    const preparing = operation === 'prepare';
    const direct = (preparing || operation === 'apply') && prior.ownerCommit === prior.backendCommit;
    // Include all journal reads in the budget, including the final one.
    const deadline = performance.now() + (direct ? fleetTransitionTiming.client : 20_000);
    const unresolved = () => Error('Unconfirmed ' + operation + ' for ' + inboxId +
      '. Inspect operator receipts. No automatic redispatch.');
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw unresolved();
      const current = await read(Math.min(30_000, remaining));
      if (performance.now() >= deadline) throw unresolved();
      const { receipt, phase, pending } = current;
      const stable = item => ({ ...item, phase: null, receipt: null, pending: null });
      if (!isDeepStrictEqual(stable(current), stable(prior)) || prior.receipt &&
          !isDeepStrictEqual({ ...receipt, phase: prior.receipt.phase }, prior.receipt))
        throw Error('Transition identity or prepared receipt changed while following the operation');
      if (phase !== 'unconfirmed') {
        if (direct && !preparing && ['aborted', 'rolled-back'].includes(phase)) return current;
        if (phase !== (operation === 'prepare' ? 'prepared' : 'accepted'))
          throw Error('Host ' + operation + ' ended in ' + phase + '. No automatic redispatch.');
        return current;
      }
      // The native service may spend the entire operator budget verifying
      // both the upgrade and return. Use the client deadline for that path.
      const maxPolls = direct ? 1 + Math.ceil(fleetTransitionTiming.client / 15_000) : 10;
      if (pending !== operation || attempt >= maxPolls) throw unresolved();
      // Ask the installed operator for evidence of the original attempt.
      // Neither observer can prepare a new plan or start a service.
      if (direct && attempt > 0) {
        await checkPin(current);
        const argv = preparing ? args('observe-prepare') : [...args('observe'), '--review', receipt.review];
        const observed = verifyJournal(policy, await inspect(argv,
          Math.floor(deadline - performance.now())));
        if (!isDeepStrictEqual(stable(observed), stable(current)) ||
            (preparing ? !['unconfirmed', 'prepared'].includes(observed.phase)
              : !isDeepStrictEqual({ ...observed.receipt, phase: 'prepared' }, receipt) ||
                !['unconfirmed', 'accepted', 'rolled-back', 'aborted'].includes(observed.phase)) ||
            observed.pending && observed.pending !== operation)
          throw Error('Different remote operation during observation');
        if (observed.phase !== 'unconfirmed') {
          const left = Math.floor(deadline - performance.now());
          if (left <= 0) throw unresolved();
          if (!isDeepStrictEqual(await read(Math.min(left, 30_000)), observed)) throw Error('Remote receipt is absent from the controller');
          confirmedRemotely = true;
          return observed;
        }
      }
      const pause = Math.min(direct && attempt ? 15_000 : 2000, Math.floor(deadline - performance.now()));
      if (pause <= 0) throw unresolved();
      await wait(pause, undefined, { signal });
    }
  };
  if (journal.phase === 'unconfirmed') {
    if (journal.pending === 'recover') throw Error('An unresolved recovery owns this transition');
    journal = await follow(journal.pending, journal);
  }
  if (journal.phase === 'delivered' || (journal.phase === 'prepared' && review)) {
    const operation = review ? 'apply' : 'prepare';
    progress('Host ' + operation + ' · ' + inboxId);
    await observe(journal, false, journal.source);
    await checkPin(journal);
    if (!isDeepStrictEqual(journal, await read())) throw Error('Journal changed before dispatch');
    signal?.throwIfAborted();
    let reply, failure;
    try { reply = await call([...args(operation), ...(review ? ['--review', review] : [])], fleetTransitionTiming.client); }
    catch (error) { signal?.throwIfAborted(); failure = error; }
    try { journal = await follow(operation, journal); }
    catch (observation) {
      signal?.throwIfAborted();
      if (!failure) throw observation;
      throw Error('Host ' + operation + ' request for ' + inboxId + ' failed. ' + diagnostic(failure) +
        '\nObservation failed. ' + diagnostic(observation), { cause: failure });
    }
    // Fleet emitJson(result, summary) sets ok=false for an unsuccessful
    // update. Both envelopes must carry the exact audited return receipt.
    const returned = ['aborted', 'rolled-back'].includes(journal.phase) && failure?.exitCode === 1 &&
      (failure.reply?.ok === true || failure.reply?.ok === false && typeof failure.reply.error === 'string') &&
      failure.reply.code === undefined && isDeepStrictEqual(failure.reply.data, journal.receipt);
    const unreported = confirmedRemotely && failure?.code === 'CLI_RESULT_UNCONFIRMED' &&
      noReceipt(failure.reply) && failure.reply.code === undefined && typeof failure.reply.error === 'string';
    if (failure && !returned && !unreported && !interrupted(failure))
      throw Error('Controller recorded ' + journal.phase + ' but command failed. Inspect this same inbox. ' + diagnostic(failure), { cause: failure });
    if (!failure && !isDeepStrictEqual(reply, journal.receipt)) throw Error('Command reply differs from the controller record');
    checkReview();
  }
  if (journal.phase === 'prepared') {
    await checkPin(journal);
    return report();
  }
  if (journal.phase === 'aborted' && journal.ownerCommit === journal.backendCommit) {
    for (let round = 0; round < 2; round++) {
      if (round) await wait(2000, undefined, { signal });
      await observe(journal, false, journal.source);
      await checkPin(journal);
      if (!isDeepStrictEqual(journal, await read())) throw Error('Transition changed after refusal');
    }
    const error = Error('Host transition aborted. The unchanged source inventory is healthy.');
    error.code = 'HOST_ABORT_VERIFIED';
    throw error;
  }
  const restored = journal.phase === 'rolled-back' && journal.ownerCommit === journal.backendCommit;
  if (!restored && journal.phase !== 'accepted') throw Error('Host transition ended in ' + journal.phase + '. No automatic redispatch.');
  await checkPin(journal);
  let first;
  for (let round = 0; round < 3; round++) {
    first = await observe(journal, true, first, restored);
    const start = gaps;
    // Only a direct deploy requests this read. Bracket it with two healthy
    // observations of the same accepted generation and the original journal.
    const acceptedUnits = !restored && options.observeUnits ? await options.observeUnits(inspect) : undefined;
    await wait(2000, undefined, { signal });
    if (!isDeepStrictEqual(journal, await read())) throw Error('Transition changed during the stability window');
    const second = await observe(journal, true, first, restored);
    await checkPin(journal);
    if (!isDeepStrictEqual(journal, await read())) throw Error('Transition changed during the final observations');
    if (gaps === start && restored) {
      const error = Error('Host update rolled back. Two healthy observations confirmed the restored baseline ' + journal.ownerCommit);
      error.code = 'HOST_ROLLBACK_VERIFIED';
      throw error;
    }
    if (gaps === start) return { ...report(), stableObservations: 2, ...(acceptedUnits && { acceptedUnits }),
      current: { ownerId: second.ownerId, epoch: second.epoch,
        generations: second.apps.map(({ name, generation }) => ({ name, generation })) } };
  }
  throw Error('Host observations were interrupted. Recheck the existing acceptance.');
}
