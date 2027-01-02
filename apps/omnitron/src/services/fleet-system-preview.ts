import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { FleetPreviewRequest } from '../shared/dto/nodes.js';
import { shellEscape } from '../shared/shell-escape.js';
import { checkedEmptyPairPreview, checkedPairPreview, previewComponent } from '../shared/system-preview.js';
import { stageFenceRecipient } from './legacy-stage-fence.js';
import { checkDeliveryReply, deliveryCommand, type DeliveryAuthority } from './fleet-delivery.js';
import { loadDelivery } from './fleet-delivery-inputs.js';
import type { RemoteDeployer } from './remote-deployer.service.js';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const preview = z.strictObject({ operation: z.literal('preview'), inboxId: z.uuidv4(), manifest: sha, review: sha });
export const pairPreviewRequest = z.union([
  preview.extend({ project: previewComponent, stack: previewComponent }), preview.extend({ empty: z.literal(true) }),
]);

type Authority = Pick<DeliveryAuthority, 'confirm' | 'resolve'> & {
  audit(request: FleetPreviewRequest, phase: string): Promise<void>;
};

export async function previewRegisteredPair(data: FleetPreviewRequest, authority: Authority,
  deployer: Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'readFromNode' | 'confirmLease'>, home?: string) {
  const q = pairPreviewRequest.parse(data);
  const input = await loadDelivery({ operation: 'inspect', inboxId: q.inboxId, manifest: q.manifest, review: q.review }, home);
  const { b, operator } = input;
  if (b.planReview || operator.builds.length !== 2) throw Error('Use the original direct operator delivery');
  const { nodeId, endpointSha256, sshFingerprint, account, state, instance } = b;
  const pin = { nodeId, endpointSha256, sshFingerprint };
  const confirm = async () => {
    if (!isDeepStrictEqual(pin, await authority.confirm(nodeId))) throw Error('Preview registration changed');
  };
  await confirm();
  const target = await authority.resolve(nodeId);
  if (target.username !== 'root' || !isDeepStrictEqual(stageFenceRecipient(target), pin))
    throw Error('Unconfirmed administrative endpoint');
  await deployer.admitMaintenanceRuntime(target, b.receiverArtifact);
  await confirm();
  await authority.audit(q, 'requested');
  try {
    await confirm();
    const result = await deployer.underLease(target, 'preview delivered system pair ' + b.inboxId, async () => {
      const read = async (command: string, timeout: number) => {
        await confirm();
        const reply = await deployer.readFromNode(target, command, timeout);
        await confirm();
        if (reply.code !== 0 || Buffer.byteLength(reply.stdout) > 2 * 1024 * 1024) throw Error('Unconfirmed preview');
        const body = JSON.parse(reply.stdout);
        if (body?.ok !== true) throw Error('Rejected preview');
        return body.data;
      };
      const installed = checkDeliveryReply(input, 'inspect', await read(deliveryCommand(input, 'inspect'), 300_000));
      if (!('cli' in installed) || 'planFile' in installed) throw Error('The operator has not been installed');
      const argv = ['/usr/bin/env', '-i', 'HOME=/root', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin',
        installed.node, installed.cli, '--json', 'service', 'system-preview', '--account', account,
        '--instance', instance, '--state', state, '--baseline', operator.builds[0]!.runtime,
        '--target', operator.builds[1]!.runtime,
        ...('empty' in q ? ['--empty'] : ['--project', q.project, '--stack', q.stack])];
      const observed = await read(argv.map(shellEscape).join(' '), 390_000);
      await deployer.confirmLease(target, 'confirm both system previews');
      const runtimes: [string, string] = [operator.builds[0]!.runtime, operator.builds[1]!.runtime];
      return 'empty' in q ? checkedEmptyPairPreview(observed, runtimes) : checkedPairPreview(observed, q, runtimes);
    });
    await confirm();
    await authority.audit(q, 'observed');
    return result;
  } catch {
    await authority.audit(q, 'unconfirmed');
    throw Error('Unable to verify both read-only runtime previews');
  }
}
