import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readOwnedServiceBytes } from '../commands/service-record.js';
import type { FleetReceiverReceipt, StageFenceRecipient } from '../shared/dto/nodes.js';
import { shellEscape } from '../shared/shell-escape.js';
import { stageFenceRecipient } from './legacy-stage-fence.js';
import { recordDelivery, sha } from './fleet-delivery-inputs.js';
import { loadReceiver, type ReceiverRequest } from './fleet-receiver-inputs.js';
import { bootstrapReceiver } from './receiver-bootstrap.js';
import type { DeployTarget, RemoteDeployer } from './remote-deployer.service.js';

type Input = Awaited<ReturnType<typeof loadReceiver>>;
type Channel = Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'readReceiverOutput' | 'uploadToNode'>;
interface Authority {
  confirm(id: string): Promise<StageFenceRecipient>;
  resolve(id: string): Promise<DeployTarget>;
  audit(request: ReceiverRequest, phase: string): Promise<void>;
}
const bytes = (data: unknown) => Buffer.from(JSON.stringify(data));

function receipt({ q, b, descriptor }: Input): FleetReceiverReceipt {
  const receiverArtifact = descriptor.entry.artifact;
  const review = sha(bytes({ schema: 1, kind: 'passive-receiver-install', binding: b, manifest: q.manifest,
    receiverArtifact, activationAuthorized: false }));
  if (q.operation !== 'review' && review !== q.review) throw Error('Receiver review does not match the approved inputs');
  return { phase: q.operation === 'review' ? 'reviewed' : 'installed', activationAuthorized: false, selected: false,
    inboxId: b.inboxId, receiverArtifact, review };
}

export function checkReceiverReply(input: Input, reply: unknown) {
  const expected = receipt(input);
  if (!isDeepStrictEqual(reply, expected)) throw Error('Wrong receiver acknowledgement');
  return expected;
}

export async function deliverReceiver(request: ReceiverRequest, authority: Authority, deployer: Channel, home?: string) {
  const input = await loadReceiver(request, home);
  const { q, b, descriptor, dir } = input;
  const result = receipt(input);
  const expected = { nodeId: b.nodeId, sshFingerprint: b.sshFingerprint, endpointSha256: b.endpointSha256 };
  const confirm = async () => {
    if (!isDeepStrictEqual(await authority.confirm(b.nodeId), expected)) throw Error('Receiver registration changed');
  };
  await confirm();
  const target = await authority.resolve(b.nodeId);
  if (target.username !== 'root' || !isDeepStrictEqual(stageFenceRecipient(target), expected))
    throw Error('Unconfirmed receiver endpoint');
  await deployer.admitMaintenanceRuntime(target, descriptor.entry.artifact);
  await confirm();
  await authority.audit(q, 'requested');
  try {
    if (q.operation === 'inspect') {
      const original = readOwnedServiceBytes(path.join(dir, 'attempt.json'), process.getuid!(), 4096, true);
      if (!original.equals(bytes({ ...q, operation: 'install' }))) throw Error('Different receiver attempt');
    }
    await confirm();
    await deployer.underLease(target, 'passive receiver ' + b.inboxId, async () => {
      await bootstrapReceiver(q.operation, b.inboxId, descriptor, {
        run: async args => {
          await confirm();
          const reply = await deployer.readReceiverOutput(target, args.map(shellEscape).join(' '), 300_000);
          await confirm();
          return reply;
        },
        begin: () => recordDelivery(dir, 'attempt.json', bytes(q)),
        upload: async (file, remote) => {
          await confirm();
          await deployer.uploadToNode(target, input[file], remote);
          await confirm();
        },
      });
      await confirm();
      if (q.operation === 'install') recordDelivery(dir, 'verified.json', bytes({ request: q, result }));
    });
    await confirm();
    await authority.audit(q, result.phase);
    return result;
  } catch {
    await authority.audit(q, 'unconfirmed');
    throw Error(q.operation === 'install' ? 'Installation unconfirmed. Inspect the original ID. Do not repeat install.'
      : 'No verified passive receiver observation');
  }
}
