import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { platformDeployment as platform } from '../../apps/omnitron/src/shared/host-deployment-policy.ts';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { setTimeout as delay } from 'node:timers/promises';
import { privateFile } from '../release/stack-auto.js';
import { saveEvidence } from '../evidence.js';
import { prepareDelivery } from '../commands/host-delivery.js';
import { certifiedHost, digest, requireHostHealth, verifyStage } from './inventory.js';
import { directInputs, hostPlan, receiverQualification } from './plan.js';
import { verifyOperator } from './operator.js';
import { hostAuto, interrupted } from './auto.js';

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

function reviewedUnits(p, site, review) {
  if (!site) return false;
  const { uid, gid, group, anchor, ownerUnitSha256, guardianUnitSha256 } = site;
  const { nodeId, sshFingerprint, endpointSha256, operatorReview, machineSha256, account, instance, state } = p;
  // Fleet hashes the strict recipient schema in this order, independent of transport key order.
  const expected = { schema: 1, kind: 'system-delivery-recipient', activationAuthorized: false,
    nodeId, sshFingerprint, endpointSha256, operatorReview, machineSha256, account, uid, gid, group,
    instance, state, anchor, ownerUnitSha256, guardianUnitSha256 };
  return [uid, gid].every(id => Number.isSafeInteger(id) && id > 0) &&
    [group, anchor].every(value => typeof value === 'string' && value.length > 0) &&
    digest(ownerUnitSha256) && digest(guardianUnitSha256) &&
    ownerUnitSha256 !== p.ownerUnitSha256 && guardianUnitSha256 !== p.guardianUnitSha256 &&
    same(site, expected) && hash(expected) === review;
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
async function receiverRequest(root, p) {
  const { inboxId, manifest, review, previousArtifact } = p.receiverInstall;
  const file = path.join(root, '.release-artifacts', 'host-delivery', inboxId + '.json');
  const binding = await read(file);
  if (await localManifest(file, binding) !== manifest || binding.schema !== 1 || binding.inboxId !== inboxId ||
      binding.nodeId !== p.nodeId || binding.endpointSha256 !== p.endpointSha256 ||
      binding.sshFingerprint !== p.sshFingerprint || binding.previous?.artifact !== previousArtifact ||
      hash({ schema: 1, kind: 'passive-receiver-install', binding, manifest,
        receiverArtifact: p.receiverArtifact, activationAuthorized: false }) !== review)
    throw Error('Receiver installation differs from the authorized node or passive runtime');
  return {
    command: operation => fleet('receiver', operation, inboxId, '--manifest', manifest,
      ...(operation === 'review' ? [] : ['--review', review])),
    check: (reply, phase) => {
      if (!same(reply, { phase, activationAuthorized: false, selected: false, inboxId, review,
        receiverArtifact: p.receiverArtifact, previousArtifact }))
        throw Error('Unconfirmed passive receiver ' + phase + ' receipt');
    },
  };
}

async function preflight(p, s) {
  const builds = await directInputs(p, s);
  const [a, c] = builds;
  await verifyOperator(p.operatorDirectory, p.operatorReview, [a, c]);
  const sample = await certifiedHost(async budget => ({
    status: await s.call(['remote', 'status', p.nodeId, '--health'], budget()), node: p.nodeId, previous: a.commit,
  }), ({ status }, host) => {
    receiverQualification(status, a, c);
    if (!same(host.stacks, p.stacks) || !host.apps.length || host.version === p.version)
      throw Error('Unexpected starting version or running stacks');
    const unknown = host.stacks.filter(k => host.apps.some(app =>
      app.name.startsWith(k + '/') && app.origin.state === 'unreported'));
    if (unknown.length !== p.projects.length) throw Error('Missing or unexpected immutable project evidence');
    requireHostHealth(status, host);
    return host;
  }, undefined, s.signal, { wait: s.wait,
    onStall: () => s.progress('Waiting for the serving daemon to confirm healthy event-loop reports') });
  return { a, c, sample, builds };
}

async function preview(p, operator, directory, services, preflightBuilds) {
  const stackReview = [];
  let revision;
  for (const key of p.stacks) {
    const [project, stack] = key.split('/');
    const result = await services.call(fleet('system-preview', operator.inboxId, '--manifest', operator.manifest,
      '--review', operator.review, '--project', project, '--stack', stack), 1_260_000);
    if (!Number.isSafeInteger(result?.revision) || result.revision < 1 || (revision ?? result.revision) !== result.revision ||
        !Array.isArray(result.reports) || result.reports.length !== 2) throw Error('Inconsistent native selection or stack previews');
    revision = result.revision;
    for (const row of result.reports) {
      const file = path.join(directory, 'preview-' + stackReview.length + '.json');
      await saveEvidence(file, row);
      stackReview.push(file);
    }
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
    const done = async phase => {
      await record({ terminal: phase });
      await saveEvidence(active, { requestId, policy, terminal: phase });
    };
    const activate = async () => {
      const { plan, review } = log;
      const binding = { schema: 1, inboxId: plan.inboxId, manifest: plan.manifest, recipientReview: plan.review,
        revision: review.revision, hostReview: review.hostReview, nodeId, targetCommit };
      const prior = await existing(transition);
      if (prior && !same(prior, binding)) throw Error('Transition binding changed');
      if (!prior && !dryRun) await saveEvidence(transition, binding);
      if (!prior && dryRun) return describe('plan-verified');
      const follow = async options => {
        await pin();
        if (!same(await read(transition), binding)) throw Error('Transition binding changed');
        return (services.hostAuto ?? hostAuto)(transition, options, async (args, timeout) => {
          if (args[2] === 'system-transition' && ['prepare', 'apply'].includes(args[3])) {
            if (log.terminal) throw Error('A terminal deployment cannot be dispatched again');
            await pin();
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
        await done('accepted');
        return { ...status, requestId };
      } catch (error) {
        if (error.code === 'HOST_ROLLBACK_VERIFIED') await done('rolled-back');
        if (error.code === 'HOST_ABORT_VERIFIED') await done('aborted');
        throw error;
      }
    };
    if (log?.plan?.verified) return activate();
    const { a, c, sample, builds } = await (services.preflight ?? preflight)(p, observations);
    const receiver = p.receiverInstall && await receiverRequest(root, p);
    if (log?.receiverConflict) throw Error('Conflicting receiver installation receipt requires reconciliation');
    if (receiver && !log?.receiverRequested)
      receiver.check(await inspect(receiver.command('review'), 1_800_000), 'reviewed');
    if (dryRun) {
      if (receiver && log?.receiverRequested)
        receiver.check(await inspect(receiver.command('inspect'), 1_800_000), 'installed');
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
        await receiverRequest(root, p);
        signal?.throwIfAborted();
        await record({ receiverRequested: true, phase: 'receiver-requested' });
        let reply;
        try { reply = await call(receiver.command('install'), 1_800_000); }
        catch {
          signal?.throwIfAborted();
          needsInspection = true;
          progress('Inspecting original passive receiver installation ' + p.receiverInstall.inboxId);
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
      if (needsInspection) receiver.check(await inspect(receiver.command('inspect'), 1_800_000), 'installed');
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
      const matches = unitReview === undefined
        ? ['nodeId', 'machineSha256', 'ownerUnitSha256', 'guardianUnitSha256', 'endpointSha256', 'sshFingerprint',
          'operatorReview', 'account', 'instance', 'state'].every(key => recipient?.recipient?.[key] === p[key])
        : recipient?.review === unitReview && reviewedUnits(p, recipient.recipient, unitReview);
      if (!digest(recipient?.review) || recipient.phase !== 'reviewed' || recipient.activationAuthorized !== false ||
          !matches || entry.review && entry.review !== recipient.review || isPlan && recipient.review !== log.operator.review)
        throw Error('Refusing delivery to a different site, service or operator');
      let result;
      let needsInspection = !!entry.review;
      if (!entry.review) {
        entry = { ...entry, review: recipient.review, ...(!isPlan && unitReview && { unitsReviewed: true }) };
        await intent({ [kind]: entry, phase: kind + '-requested' }, { kind, entry, manifest });
        try { result = await call(delivery(kind), 1_800_000); }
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
      const review = await preview(p, log.operator, directory, observations, builds);
      await record({ review, phase: 'rechecked' });
    }
    await deliver('plan');
    return activate();
  };
  if (dryRun) return execute();
  await fs.mkdir(base, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(base);
  if (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid() || await fs.realpath(base) !== base)
    throw Error('Use a physical owner-only deployment directory');
  return withKernelFileLock(active + '.lock', execute);
}
