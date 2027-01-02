import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { InitialReceiverRequest, InitialReceiverReceipt } from '../shared/dto/initial-node.js';
import type { StageFenceRecipient } from '../shared/dto/nodes.js';
import { shellEscape } from '../shared/shell-escape.js';
import { initialNodePackage } from './fleet-receiver-inputs.js';
import type { InitialNodeJournal } from './initial-node-journal.js';
import { stageFenceRecipient } from './legacy-stage-fence.js';
import { isSshHostFingerprint } from './node-host-key.js';
import { bootstrapReceiver, type ReceiverStep } from './receiver-bootstrap.js';
import type { DeployTarget, RemoteDeployer } from './remote-deployer.service.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const commit = z.string().regex(/^[0-9a-f]{40}$/);
export const initialReceiverRequest = z.strictObject({
  operation: z.enum(['review', 'install', 'inspect']), nodeId: z.guid(), requestId: z.uuidv4(),
  previousCommit: commit, previousArtifact: digest, targetCommit: commit, receiverArtifact: digest,
  endpoint: digest, fingerprint: z.string().refine(isSshHostFingerprint),
}).refine(q => q.previousCommit !== q.targetCommit && q.previousArtifact !== q.receiverArtifact);

export function initialReceiverReceipt(q: InitialReceiverRequest): InitialReceiverReceipt {
  const { nodeId, requestId, previousCommit, previousArtifact, targetCommit, receiverArtifact } = q;
  return { phase: q.operation === 'review' ? 'reviewed' : 'installed',
    nodeId, requestId, previousCommit, previousArtifact, targetCommit, receiverArtifact, activationAuthorized: false };
}

type Authority = {
  confirm(id: string): Promise<StageFenceRecipient>;
  resolve(id: string): Promise<DeployTarget>;
  authorizeReceiver(site: StageFenceRecipient, input: {
    id: string; from: string; commit: string; receiverArtifact: string; previousArtifact: string;
  }): Promise<void>;
  audit(phase: 'requested' | 'reviewed' | 'installed' | 'unconfirmed'): Promise<void>;
};
type Channel = Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'confirmLease' |
  'inspectInstalledBundle' | 'readReceiverOutput' | 'uploadToNode'>;

/** A first installation retained its verified admin copy and verifier, but did
 * not issue a Fleet delivery receipt. Only that original journal can name this
 * predecessor. Never select, replace or retire the administrator's own runtime. */
export async function extendInitialReceiver(input: InitialReceiverRequest, journal: InitialNodeJournal,
  authority: Authority, channel: Channel) {
  const q = initialReceiverRequest.parse(input);
  const { operation, nodeId, requestId, previousCommit, previousArtifact, targetCommit, receiverArtifact } = q;
  const site = { nodeId, endpointSha256: q.endpoint, sshFingerprint: q.fingerprint };
  const confirm = async () => {
    if (!isDeepStrictEqual(site, await authority.confirm(nodeId))) throw Error('Receiver registration changed');
    if (operation === 'install') await authority.authorizeReceiver(site, {
      id: requestId, from: previousCommit, commit: targetCommit, receiverArtifact, previousArtifact,
    });
  };
  await confirm();
  const source = journal.status(site);
  if (!source || source.phase !== 'ready' || !source.roles || source.id === requestId ||
      source.commit !== previousCommit || source.artifact !== previousArtifact)
    throw Error('No matching confirmed initial installation');
  const machine = Object.freeze({ ...await authority.resolve(nodeId) });
  if (machine.username !== 'root' || !isDeepStrictEqual(stageFenceRecipient(machine), site))
    throw Error('Unconfirmed administrative endpoint');
  await authority.audit('requested');
  let step: ReceiverStep | 'catalog' | 'journal' | 'lease' | 'confirmation' = 'catalog';
  let capacity = '';
  try {
    const prior = await initialNodePackage(previousCommit);
    const next = await initialNodePackage(targetCommit);
    if (prior.descriptor.entry.artifact !== previousArtifact || prior.descriptor.entry.commit !== previousCommit ||
        next.descriptor.entry.artifact !== receiverArtifact || next.descriptor.entry.commit !== targetCommit)
      throw Error('Unexpected receiver distribution');
    for (const artifact of [previousArtifact, receiverArtifact]) await channel.admitMaintenanceRuntime(machine, artifact);
    const receipt = initialReceiverReceipt(q);
    const binding = createHash('sha256').update(JSON.stringify([
      'initial-receiver/1', site, source, requestId, prior.descriptor, next.descriptor,
    ])).digest('hex');
    step = 'journal';
    await journal.extend(site, source, requestId, binding, async (read, advance) => {
      const phase = read();
      if (operation === 'inspect' ? phase !== 'issued' && phase !== 'installed' : phase !== null)
        throw Error('Only inspect may follow a passive installation attempt');
      step = 'lease';
      await confirm();
      await channel.underLease(machine, 'initial receiver ' + requestId, async () => {
        await confirm();
        if (operation !== 'inspect') {
          const live = await channel.inspectInstalledBundle(machine);
          if (live.commit !== previousCommit || !live.managed?.applicationAccount ||
              live.managed.ownerArtifact !== previousArtifact || live.managed.backendArtifact !== previousArtifact)
            throw Error('The serving installation differs from the first deployment');
        }
        await bootstrapReceiver(operation, requestId, next.descriptor, {
          step(value) { step = value; },
          shortfall(role, available, required) {
            capacity = ' ' + role + ' volume needs ' + (required - available) + ' more bytes including reserve.';
          },
          begin() {
            if (operation !== 'install') throw Error('Read-only receiver operation');
            advance('transferring');
          },
          authorizeExtension() {
            if (operation !== 'install') throw Error('Read-only receiver operation');
            advance('issued');
          },
          async run(args) {
            await confirm();
            const result = await channel.readReceiverOutput(machine, args.map(shellEscape).join(' '), 300_000);
            await confirm();
            return result;
          },
          async upload(file, path) {
            if (operation !== 'install' || read() !== 'transferring') throw Error('Unexpected receiver upload');
            await confirm();
            await channel.uploadToNode(machine, next[file], path);
            await confirm();
          },
        }, { inboxId: source.id, descriptor: prior.descriptor });
        step = 'confirmation';
        await channel.confirmLease(machine, 'confirm initial receiver extension');
        await confirm();
        if (operation !== 'review' && read() !== 'installed') advance('installed');
      }, undefined, confirm);
      await confirm();
      if (read() !== (operation === 'review' ? null : 'installed')) throw Error('Receiver acknowledgement changed');
    });
    await authority.audit(receipt.phase);
    return receipt;
  } catch {
    await authority.audit('unconfirmed');
    throw Error('Initial receiver ' + operation + ' unconfirmed at ' + step + '.' + capacity);
  }
}
