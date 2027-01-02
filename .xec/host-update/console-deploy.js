import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { platformDeployment, deliveryRecipient } from '../../apps/omnitron/src/shared/host-deployment-policy.ts';
import { initialNodeAccount, initialNodeCommands } from '../../apps/omnitron/src/services/initial-node-account.ts';
import { prepareDelivery } from '../commands/host-delivery.js';
import { saveEvidence } from '../evidence.js';
import { platformJournal } from '../../apps/omnitron/src/services/platform-update.ts';
import { readPrivateRecord as read, writePrivateRecord as write } from '../../apps/omnitron/src/daemon/execution-journal.ts';
import { OMNITRON_HOME } from '../../apps/omnitron/src/config/defaults.ts';
import { deploy } from './deploy.js';
import { uuid } from './inventory.js';

// Only read the old administrative receiver. The first write belongs to
// deploy under the approved request and the controller's registration lease.
export async function initialConsolePolicy(nodeId, input, services) {
  const { baseline, runtime, version, operatorDirectory, operatorReview, handoffIntent } = input;
  if (handoffIntent !== undefined && !uuid(handoffIntent)) throw Error('Expected the exact handoff intent UUID');
  const { account } = initialNodeAccount;
  const { instanceHome: instance } = initialNodeCommands();
  const { root, call, signal } = services;
  if (!path.isAbsolute(baseline) || path.basename(baseline) !== 'NATIVE.json' ||
      !path.isAbsolute(runtime) || path.basename(runtime) !== 'runtime' ||
      await fs.realpath(baseline) !== baseline || await fs.realpath(runtime) !== runtime)
    throw Error('Use physical paths to the serving receipt and sealed target runtime');
  const load = async file => JSON.parse(await fs.readFile(file, { encoding: 'utf8', signal }));
  const a = await load(baseline), c = await load(path.join(path.dirname(runtime), 'NATIVE.json'));
  if (a.commit !== c.previous || a.runtime === c.runtime || ![a, c].every(pin => pin.schema === 1 &&
      pin.arch === 'x64' && pin.platform === 'linux' && pin.node === 'v24.10.0' && /^[a-f0-9]{40}$/.test(pin.commit)))
    throw Error('Use consecutive Linux receipts from the initial installation and the new publication');
  const spec = { account, instance, state: instance, operatorReview };
  const { inboxId, manifest } = await (services.prepareDelivery ?? prepareDelivery)(nodeId,
    { ...spec, inboxId: randomUUID(), receiverArtifact: a.runtime, operatorDirectory }, services);
  signal?.throwIfAborted();
  const reply = await call(['fleet', 'rollout', 'delivery', 'review', inboxId, '--manifest', manifest], 1_800_000);
  const checked = deliveryRecipient.parse(reply.recipient);
  const pin = await call(['fleet', 'rollout', 'delivery-recipient', nodeId], 30_000);
  const { machineSha256, ownerUnitSha256, guardianUnitSha256, endpointSha256, sshFingerprint } = checked.recipient;
  if (!same(pin, { nodeId, endpointSha256, sshFingerprint }) ||
      !same(reply, { ...checked, phase: 'reviewed', activationAuthorized: false }) ||
      !same(checked.recipient, { ...checked.recipient, ...spec, ...pin }))
    throw Error('The original service pair differs from the registered Console installation');
  const plan = platformDeployment.parse({ schema: 1, kind: 'platform', requestId: randomUUID(),
    ...spec, ...pin, machineSha256, ownerUnitSha256, guardianUnitSha256, version, targetCommit: c.commit,
    baseline, runtime, operatorDirectory, initialReceiver: true, receiverArtifact: c.runtime,
    ...(handoffIntent !== undefined && { handoffIntent }),
    managedRegistry: !!input.managedRegistry, stacks: [], projects: [] });
  const dir = path.join(root, '.release-artifacts', 'console-plans');
  await fs.mkdir(dir, { mode: 0o700, recursive: true });
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077 || await fs.realpath(dir) !== dir)
    throw Error('Expected a private Console plan directory');
  const file = path.join(dir, plan.requestId + '.json');
  await saveEvidence(file, plan);
  return file;
}

// Only local Xec selects the policy and executable. Console can request the
// exact displayed plan once. No remote mutation is permitted during preflight.
export async function consoleDeploy(file, options, services, run = deploy) {
  if (!options.console || options.dryRun || options.review !== undefined) throw Error('Invalid Console deployment');
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  const policy = createHash('sha256').update(JSON.stringify(raw)).digest('hex');
  const { requestId: id, nodeId, targetCommit: commit, version, stacks, endpointSha256, sshFingerprint } = platformDeployment.parse(raw);
  const site = { nodeId, endpointSha256, sshFingerprint };
  const { signal, progress } = services;
  let original;
  const checked = { ...services, consolePolicy: policy, confirmSource(from, source, previousArtifact) {
    if (original && (original.from !== from || original.source !== source))
      throw Error('The reviewed platform inventory changed');
    original = { from, source, ...(raw.initialReceiver && {
      initialReceiver: { previousArtifact, receiverArtifact: raw.receiverArtifact },
    }) };
  } };
  const preview = await run(file, { dryRun: true }, checked);
  if (!same(preview, { nodeId, requestId: id, targetCommit: commit, phase: 'qualified', stacks, previous: preview.previous, dryRun: true }))
    throw Error('A new qualified plan is required to offer a Console update');
  const queue = platformJournal(services.home ?? OMNITRON_HOME, { read, write });
  if (!original || original.from !== preview.previous) throw Error('Missing original platform inventory');
  const offer = await queue.offer(site, { id, ...original, commit, version, stacks, policy });
  progress('Ready in Console · Nodes · Update Omnitron · ' + id);
  for (;;) {
    signal?.throwIfAborted();
    const next = await queue.get(site);
    if (next?.review !== offer.review || !['ready', 'requested'].includes(next.phase))
      throw Error('Console request is no longer available');
    if (next.phase === 'requested') break;
    await (services.wait ?? delay)(1000, undefined, { signal });
  }
  const advance = phase => queue.advance(site, offer.review, phase);
  await advance('preparing');
  let applying = false;
  try {
    const result = await run(file, { dryRun: false }, { ...checked,
      stage: async (...args) => {
        await advance('staging');
        try { return await services.stage(...args); }
        finally { await advance('checking'); }
      },
      call: async (argv, timeout) => {
        if (same(argv.slice(0, 4), ['fleet', 'rollout', 'system-transition', 'apply'])) {
          await advance('updating');
          applying = true;
          const receipt = await services.call(argv, timeout);
          await advance('verifying');
          return receipt;
        }
        return services.call(argv, timeout);
      },
    });
    if (!applying || result?.phase !== 'accepted' || result.requestId !== id || result.nodeId !== nodeId ||
        result.targetCommit !== commit || result.stableObservations !== 2 || !result.acceptedUnits)
      throw Error('The complete platform update is not confirmed');
    await advance('accepted');
    return result;
  } catch (error) {
    await advance(applying && error.code === 'HOST_ROLLBACK_VERIFIED' ? 'rolled-back' : 'unconfirmed');
    throw error;
  }
}
