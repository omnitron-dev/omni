import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { OMNITRON_HOME } from '../config/defaults.js';
import type { DeliveryAuthority } from './fleet-delivery.js';
import type { RemoteDeployer } from './remote-deployer.service.js';
import { recordDelivery } from './fleet-delivery-inputs.js';
import { verifiedReceiver } from './fleet-receiver.js';
import { adminStageCommand, stageFenceRecipient } from './legacy-stage-fence.js';
import { resolveKernelBuild } from './kernel-catalog.js';
import { privateDirectory, readApprovalFile } from './user-pair-files.js';
import { checkPlacementSource, operatorMetadata, placementFiles, placementInbox, placementPurpose,
  placementReply, placementReview, placementSelector, readPlacement, type PlacementRequest } from './user-operator-placement.js';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';

const encode = (data: unknown) => Buffer.from(JSON.stringify(data));
type Channel = Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'readReceiverOutput' | 'uploadToNode'>;
interface Authority extends Pick<DeliveryAuthority, 'confirm' | 'resolve'> {
  audit(request: PlacementRequest, phase: string): Promise<void>;
}

export function stagePlacement(file: string, review?: string, inspect = false, home = OMNITRON_HOME) {
  const p = readPlacement(file, review);
  const commandId = placementReview(p);
  if (review === undefined) {
    if (inspect) throw Error('Inspection requires the original placement review');
    return { commandId, activationAuthorized: false as const, recipient: p.recipient,
      operator: p.receiverArtifact, qualification: p.qualification };
  }
  const dir = privateDirectory(path.join(privateDirectory(home), 'user-operator-placements'), !inspect);
  const name = commandId + '.json';
  if (!inspect) recordDelivery(dir, name, encode(p));
  if (!same(readPlacement(path.join(dir, name), commandId), p)) throw Error('Different reviewed installation');
  return placementSelector.parse({ commandId, operation: inspect ? 'inspect-placement' : 'place' });
}

/** Only the independently installed passive receiver may place these
 * files. Neither installation starts, stops or selects any service. */
export async function placeUserOperator(input: PlacementRequest, authority: Authority, channel: Channel, home = OMNITRON_HOME) {
  const q = placementSelector.parse(input);
  const { commandId: id } = q;
  const dir = privateDirectory(path.join(privateDirectory(home), 'user-operator-placements'));
  const file = path.join(dir, id + '.json');
  const p = readPlacement(file, id);
  const { nodeId } = p.recipient;
  const catalog = path.join(privateDirectory(path.join(home, 'user-pair-operators')), p.qualification);
  const { op } = operatorMetadata(catalog, p, 'source');
  const receiver = await verifiedReceiver(p.receiver, home);
  checkPlacementSource(p, receiver, op);
  const variant = { platform: 'linux' as const, arch: 'x64' as const, nodeVersion: op.builds[0].node };
  const { entry, archive } = await resolveKernelBuild(op.operator, variant, home);
  if (entry.artifact !== op.operatorDigest || entry.bytes !== op.bytes || entry.archive !== op.archiveSha256)
    throw Error('The registered operator bytes differ from the qualified archive');
  const confirm = async () => {
    if (!same(p.recipient, await authority.confirm(nodeId)) || !same(p, readPlacement(file, id)) ||
        !same(operatorMetadata(catalog, p, 'source').op, op)) throw Error('Operator approval changed');
  };
  await confirm();
  const target = Object.freeze({ ...await authority.resolve(nodeId) });
  if (target.username !== 'root' || !same(stageFenceRecipient(target), p.recipient)) throw Error('Different operator endpoint');
  await channel.admitMaintenanceRuntime(target, receiver.entry.artifact);
  await confirm();
  await authority.audit(q, 'requested');
  const placed = placementReply(id, true);
  try {
    await channel.underLease(target, placementPurpose(q), async () => {
      const invoke = async (mode: 'inbox' | 'place' | 'inspect') => {
        await confirm();
        const cmd = adminStageCommand(receiver.entry.artifact, 'user-operator ' + mode + ' --review ' + id);
        const reply = await channel.readReceiverOutput(target, cmd, fleetTransitionTiming.inspection);
        if (reply.code !== 0 || Buffer.byteLength(reply.stdout) > 4096) throw Error('No user operator placement receipt');
        const envelope = JSON.parse(reply.stdout);
        if (envelope?.ok !== true || !same(envelope.data, placementReply(id, mode !== 'inbox')))
          throw Error('Mismatched user operator receipt');
        await confirm();
      };
      const claim = id + '.requested.json';
      if (q.operation === 'place') {
        await confirm();
        recordDelivery(dir, claim, encode(placed));
        await invoke('inbox');
        const destination = placementInbox(id);
        for (const [name, source] of [...placementFiles.map(key => [key, path.join(catalog, key)] as const),
          ['placement.json', file] as const, ['runtime.tgz', archive] as const]) {
          await confirm();
          await channel.uploadToNode(target, source, destination + '/' + name);
        }
        await invoke('place');
      } else {
        if (!readApprovalFile(path.join(dir, claim)).equals(encode(placed))) throw Error('Missing reviewed placement');
        await invoke('inspect');
      }
    }, undefined, confirm);
    await confirm();
    await authority.audit(q, 'confirmed');
    return placed;
  } catch {
    await authority.audit(q, 'unconfirmed');
    throw Error('Placement unconfirmed. Inspect the original request without a second transfer.');
  }
}
