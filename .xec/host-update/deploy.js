import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { platformDeployment as platform } from '../../apps/omnitron/src/shared/host-deployment-policy.ts';
import { withKernelFileLock } from '@xec-sh/ops/utils/file-lock';
import { setTimeout as delay } from 'node:timers/promises';
import { transitionTransportCode } from '../../apps/omnitron/src/shared/fleet-transition-timing.ts';
import { privateFile } from '../release/stack-auto.js';
import { saveEvidence } from '../evidence.js';
import { prepareDelivery } from '../commands/host-delivery.js';
import { certifiedHost, digest, verifyStage } from './inventory.js';
import { directInputs, hostPlan, receiverQualification } from './plan.js';
import { verifyOperator } from './operator.js';
import { hostAuto } from './auto.js';

const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fleet = (...args) => ['fleet', 'rollout', ...args];
const read = async file => {
  await privateFile(file);
  if ((await fs.stat(file)).size > 1024 * 1024) throw Error('Deployment evidence too large');
  return JSON.parse(await fs.readFile(file, 'utf8'));
};
const existing = file => read(file).catch(error => {
  if (error.code !== 'ENOENT') throw error;
});

async function preflight(p, s) {
  const [a, c] = await directInputs(p, s);
  await verifyOperator(p.operatorDirectory, p.operatorReview, [a, c]);
  const sample = await certifiedHost(async budget => ({
    status: await s.call(['remote', 'status', p.nodeId], budget()), node: p.nodeId, previous: a.commit,
  }), ({ status }, host) => {
    receiverQualification(status, a, c);
    if (!same(host.stacks, p.stacks) || !host.apps.length || host.version === p.version)
      throw Error('Unexpected starting version or running stacks');
    const unknown = host.stacks.filter(k => host.apps.some(app =>
      app.name.startsWith(k + '/') && app.origin.state === 'unreported'));
    if (unknown.length !== p.projects.length) throw Error('Missing or unexpected immutable project evidence');
    return host;
  }, undefined, s.signal);
  return { a, c, sample };
}

async function preview(p, operator, directory, services) {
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
  const input = { node: p.nodeId, scope: 'system', rollout: p.requestId, direct: true,
    baseline: p.baseline, runtime: p.runtime, stack: p.stacks, managedRegistry: p.managedRegistry, stackReview,
    projectReview: p.projects.map(x => x.report), projectArchive: p.projects.map(x => x.archive),
    projectAcceptance: p.projects.map(x => x.acceptance), projectPins: p.projects };
  const plan = services.plan ?? hostPlan;
  const saved = await plan(p.version, { ...input, save: true }, services);
  const checked = await plan(p.version, { ...input, check: saved.digest, operatorDirectory: p.operatorDirectory,
    operatorReview: p.operatorReview }, services);
  if (checked.mode !== 'rechecked' || !digest(checked.digest) || !digest(checked.delivery?.sha256) ||
      checked.digest !== saved.digest || !same(checked.plan, saved.plan) || checked.plan.schema !== 5 ||
      checked.plan.publication.commit !== p.targetCommit || checked.plan.publication.version !== p.version ||
      !same(checked.plan.host.stacks, p.stacks) || checked.plan.host.nodeId !== p.nodeId)
    throw Error('The fresh, independently rechecked deployment plan differs');
  return { revision, hostReview: checked.digest, planReview: checked.delivery.sha256,
    applications: checked.plan.host.apps.length, containers: checked.plan.pair.stackReviews.resources.containers.length };
}

// Durable intent precedes each remote dispatch. Fleet and the resident
// operator own the effects. Reconnect to the original IDs on interruption.
export async function deploy(file, { dryRun }, services) {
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
  const pin = async () => {
    signal?.throwIfAborted();
    if (hash(await read(file)) !== policy ||
        !same(await call(fleet('delivery-recipient', nodeId), 30_000), { nodeId, endpointSha256, sshFingerprint }))
      throw Error('Deployment authorization or node registration changed');
  };
  const execute = async () => {
    const current = await existing(active);
    let log = await existing(history);
    if (current && current.requestId !== requestId && !current.terminal)
      throw Error('An unfinished deployment already owns this node: ' + current.requestId);
    if (log && (log.policy !== policy || log.nodeId !== nodeId || log.requestId !== requestId ||
        current?.requestId !== requestId) || current?.requestId === requestId && current.policy !== policy)
      throw Error('Use the original deployment policy and request ID');
    await pin();
    const describe = phase => ({ nodeId, requestId, targetCommit, phase });
    const record = async changes => {
      log = { ...log, ...changes };
      await saveEvidence(history, log);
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
    const { a, c, sample } = await (services.preflight ?? preflight)(p, services);
    if (dryRun) return { ...describe(log?.phase ?? 'qualified'), stacks: p.stacks, previous: a.commit, dryRun: true };
    if (!log) {
      await pin();
      await saveEvidence(active, { requestId, policy });
      const operator = { inboxId: randomUUID() }, plan = { inboxId: randomUUID() };
      await record({ requestId, policy, nodeId, operator, plan, source: hash(sample) });
    }
    if (log.source !== hash(sample)) throw Error('The starting host inventory changed during deployment');
    const deliver = async kind => {
      const isPlan = kind === 'plan';
      const entry = log[kind];
      if (entry.verified) return;
      const { inboxId } = entry;
      if (!entry.manifest) {
        await pin();
        // After a lost import reply recover only the exact local digest. The
        // mandatory review below still requires Fleet's sealed catalog copy.
        const binding = path.join(root, '.release-artifacts', 'host-delivery', inboxId + '.json');
        const previous = await existing(binding);
        if (previous) {
          if (!same(previous, { schema: 1, inboxId, account, instance, state, operatorReview, receiverArtifact,
            nodeId, endpointSha256, sshFingerprint, ...(isPlan && { planReview: log.review.planReview }) }))
            throw Error('Different local import for the recorded inbox');
          entry.manifest = createHash('sha256').update(JSON.stringify(previous, null, 2) + '\n').digest('hex');
        } else {
          const imported = await (services.prepareDelivery ?? prepareDelivery)(nodeId, {
            inboxId, account, instance, state, operatorDirectory, operatorReview, receiverArtifact,
            ...(isPlan && { planReview: log.review.planReview, hostReview: log.review.hostReview }),
          }, services);
          if (imported.inboxId !== inboxId || imported.nodeId !== nodeId || !digest(imported.manifest) ||
              imported.phase !== 'imported-locally' || imported.activationAuthorized !== false)
            throw Error('No matching local delivery receipt');
          entry.manifest = imported.manifest;
        }
        await record({ [kind]: entry });
      }
      const invoke = operation => call(fleet('delivery', operation, inboxId, '--manifest', entry.manifest,
        ...(operation === 'review' ? [] : ['--review', entry.review])), 1_800_000);
      const recipient = await invoke('review');
      if (!digest(recipient?.review) || recipient.phase !== 'reviewed' || recipient.activationAuthorized !== false ||
          ['nodeId', 'machineSha256', 'ownerUnitSha256', 'guardianUnitSha256', 'endpointSha256', 'sshFingerprint',
            'operatorReview', 'account', 'instance', 'state'].some(key => recipient.recipient?.[key] !== p[key]) ||
          entry.review && entry.review !== recipient.review || isPlan && recipient.review !== log.operator.review)
        throw Error('Refusing delivery to a different site, service or operator');
      if (!entry.review) {
        await pin();
        entry.review = recipient.review;
        await record({ [kind]: entry, phase: kind + '-requested' });
        progress('Delivering passive ' + kind + ' · ' + inboxId);
        try { await invoke(kind); }
        catch { signal?.throwIfAborted(); progress('Checking original delivery ' + inboxId); }
      }
      let result;
      for (let i = 0; ; i++) {
        try { result = await invoke('inspect'); break; }
        catch (error) {
          signal?.throwIfAborted();
          if (i >= 3 || transitionTransportCode(error) === undefined) throw error;
          await (services.wait ?? delay)(1000 * 2 ** i, undefined, { signal });
          await pin();
        }
      }
      if (result?.phase !== kind + '-verified' || result.review !== entry.review || result.inboxId !== inboxId ||
          result.activationAuthorized !== false || !same(result.recipient, recipient.recipient) ||
          isPlan && (result.planReview !== log.review.planReview || result.hostReview !== log.review.hostReview))
        throw Error('Unconfirmed ' + kind + ' delivery. No redispatch.');
      entry.verified = true;
      await record({ [kind]: entry, phase: result.phase });
    };
    if (!log.stageRequested) {
      await pin();
      await record({ stageRequested: true, phase: 'stage-requested' });
      try { await services.stage(p); }
      catch { signal?.throwIfAborted(); progress('Inspecting original Fleet request ' + requestId); }
    }
    verifyStage(await call(fleet('status', requestId, '--wait'), 1_800_000), requestId, sample, a, c);
    await deliver('operator');
    if (!log.review) {
      const review = await preview(p, log.operator, directory, services);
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
