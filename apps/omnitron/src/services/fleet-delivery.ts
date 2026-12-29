import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { readOwnedServiceBytes } from '../commands/service-record.js';
import { deliveryRoot, inboxRoot } from '../commands/system-delivery-site.js';
import { shellEscape } from '../shared/shell-escape.js';
import type { StageFenceRecipient } from '../shared/dto/nodes.js';
import { adminStageCommand, stageFenceRecipient } from './legacy-stage-fence.js';
import { loadDelivery, recordDelivery, sha, type DeliveryRequest, type FleetSite } from './fleet-delivery-inputs.js';
import type { DeployTarget, RemoteDeployer } from './remote-deployer.service.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const recipient = z.strictObject({
  schema: z.literal(1), kind: z.literal('system-delivery-recipient'), activationAuthorized: z.literal(false),
  nodeId: z.string(), sshFingerprint: z.string(), endpointSha256: digest, operatorReview: digest,
  machineSha256: digest, account: z.string(), uid: z.int().positive(), gid: z.int().positive(), group: z.string().min(1),
  instance: z.string(), state: z.string(), anchor: z.string().min(1), ownerUnitSha256: digest, guardianUnitSha256: digest,
});
type Input = Awaited<ReturnType<typeof loadDelivery>>;
type Operation = DeliveryRequest['operation'] | 'inbox' | 'inspect-return';

function registration(b: FleetSite): StageFenceRecipient {
  return { nodeId: b.nodeId, sshFingerprint: b.sshFingerprint, endpointSha256: b.endpointSha256 };
}

export function deliveryCommand({ q, b }: Input, operation: Operation) {
  const args = ['--node-id', b.nodeId, '--fingerprint', b.sshFingerprint, '--endpoint', b.endpointSha256,
    '--operator-review', b.operatorReview, '--account', b.account, '--instance', b.instance, '--state', b.state];
  if (operation !== 'review') {
    args.push('--review', q.review!);
    if (b.planReview) args.push('--plan-review', b.planReview);
    if (operation === 'inbox' || operation === 'inbox-status') args.push('--inbox-id', b.inboxId);
    if (operation === 'operator' || operation === 'plan') args.push('--input', inboxRoot + '/' + b.inboxId);
  }
  return adminStageCommand(b.receiverArtifact, 'system-delivery ' + operation + ' ' + args.map(shellEscape).join(' '));
}

/** Apply the same receipt checks to the receiver reply and the final RPC reply. */
export function checkDeliveryReply(input: Input, operation: Operation, data: unknown) {
  const { b, q, operator, plan } = input;
  if (!data || typeof data !== 'object' || !('recipient' in data)) throw Error('No administrative acknowledgement');
  const actual = recipient.parse(data.recipient);
  const { account, instance, state, operatorReview } = b;
  const review = sha(JSON.stringify(actual));
  if (q.review && q.review !== review || !isDeepStrictEqual(actual,
    { ...actual, ...registration(b), account, instance, state, operatorReview }))
    throw Error('Administrative binding differs');
  const base = { review, activationAuthorized: false as const, recipient: actual };
  const folder = deliveryRoot + '/operator-' + review;
  const verified = { ...base, inboxId: b.inboxId, node: folder + '/node', cli: folder + '/runtime/packages/0/dist/cli/omnitron.js',
    operator: operator.operator, operatorDigest: operator.operatorDigest };
  const expected = operation === 'review' ? { ...base, phase: 'reviewed' }
    : operation === 'inbox' || operation === 'inbox-status'
      ? { ...base, phase: 'inbox-ready', inboxId: b.inboxId, ...(b.planReview && { planReview: b.planReview }) }
      : plan ? { ...verified, phase: operation === 'inspect-return' ? 'return-verified' : 'plan-verified', planReview: b.planReview, ...plan,
        planFile: deliveryRoot + '/plan-' + review + '-' + b.planReview + '/host.json' }
        : { ...verified, phase: 'operator-verified' };
  if (!isDeepStrictEqual(data, expected)) throw Error('Unconfirmed passive delivery');
  return expected;
}

type Channel = Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'confirmLease' | 'readFromNode' | 'uploadToNode'>;
export interface DeliveryAuthority {
  confirm(id: string): Promise<StageFenceRecipient>;
  resolve(id: string): Promise<DeployTarget>;
  audit(request: DeliveryRequest, phase: string): Promise<void>;
}

/** A lost plan acknowledgement may leave only the original local attempt.
 * Recover the observation in that exact inbox, never the permission to send.
 * A prior record, including a corrupt one, must never be replaced. */
async function inspectPlan(input: Input, invoke: (operation: 'inbox-status' | 'inspect') => Promise<ReturnType<typeof checkDeliveryReply>>,
  confirm: () => Promise<void>, home?: string) {
  const { q, dir } = input;
  const request = { ...q, operation: 'plan' };
  const read = (name: string) => readOwnedServiceBytes(path.join(dir, name), process.getuid!(), 1024 ** 2, true);
  const checkAttempt = () => {
    if (!read('attempt.json').equals(Buffer.from(JSON.stringify(request))))
      throw Error('Original plan delivery attempt differs');
  };
  checkAttempt();
  const existing = fs.lstatSync(path.join(dir, 'verified.json'), { throwIfNoEntry: false });
  const prior = existing && JSON.parse(read('verified.json').toString('utf8'));
  const inbox = existing ? checkDeliveryReply(input, 'inbox-status', prior.inbox) : await invoke('inbox-status');
  const observed = await invoke('inspect');
  const record = { request, inbox, observed };
  if (!isDeepStrictEqual(input, await loadDelivery(q, home))) throw Error('Local plan changed during observation');
  await confirm();
  checkAttempt();
  const bytes = Buffer.from(JSON.stringify(record));
  if (existing) {
    if (!read('verified.json').equals(bytes)) throw Error('Original plan observation differs');
  } else recordDelivery(dir, 'verified.json', bytes);
  return observed;
}

/** The caller supplies only a local receipt, never a remote command, path, or SSH target. */
export async function deliverToRegisteredHost(request: DeliveryRequest, authority: DeliveryAuthority,
  deployer: Channel, home?: string) {
  const input = await loadDelivery(request, home);
  const { q, b, files, dir } = input;
  const expected = registration(b);
  const confirm = async () => {
    if (!isDeepStrictEqual(await authority.confirm(b.nodeId), expected))
      throw Error('System delivery registration changed');
  };
  await confirm();
  const target = await authority.resolve(b.nodeId);
  if (target.username !== 'root' || !isDeepStrictEqual(stageFenceRecipient(target), expected))
    throw Error('Unconfirmed administrative endpoint');
  await deployer.admitMaintenanceRuntime(target, b.receiverArtifact);
  await confirm();
  const write = q.operation === 'operator' || q.operation === 'plan';
  await authority.audit(q, 'requested');
  try {
    await confirm();
    const result = await deployer.underLease(target, 'verify passive system delivery ' + q.inboxId, async () => {
      const invoke = async (operation: Operation) => {
        await confirm();
        const reply = await deployer.readFromNode(target, deliveryCommand(input, operation), 300_000);
        await confirm();
        if (reply.code !== 0 || Buffer.byteLength(reply.stdout) > 65536) throw Error('Unconfirmed receiver reply');
        const response = JSON.parse(reply.stdout);
        if (response?.ok !== true) throw Error('No administrative acknowledgement');
        return checkDeliveryReply(input, operation, response.data);
      };
      const review = await invoke('review');
      if (q.operation === 'review') return review;
      if (q.operation === 'inspect' && b.planReview) return inspectPlan(input, invoke, async () => {
        await deployer.confirmLease(target, 'confirm the original plan delivery');
        await confirm();
      }, home);
      if (!write) return invoke(q.operation);
      // Once the intent is durable, even a lost inbox reply is observation-only.
      recordDelivery(dir, 'attempt.json', Buffer.from(JSON.stringify(q)));
      const inbox = await invoke('inbox');
      for (const file of files) {
        await confirm();
        await deployer.uploadToNode(target, path.join(dir, file), inboxRoot + '/' + b.inboxId + '/' + file);
      }
      const receipt = await invoke(q.operation);
      const observed = await invoke('inspect');
      if (!isDeepStrictEqual(receipt, observed)) throw Error('Delivery inspection differs');
      recordDelivery(dir, 'verified.json', Buffer.from(JSON.stringify({ request: q, inbox, observed })));
      return observed;
    });
    await confirm();
    await authority.audit(q, result.phase);
    return result;
  } catch {
    await authority.audit(q, 'unconfirmed');
    throw Error(write ? 'Unconfirmed delivery. Use inbox-status and inspect for the original ID. Do not resend.'
      : 'No verified passive delivery observation. Check the enrolled node and the original receipt.');
  }
}
