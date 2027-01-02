import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { readOwnedServiceBytes } from '../commands/service-record.js';
import type { UserLifecycleResult } from '../commands/user-pair-journal.js';
import { OMNITRON_HOME } from '../config/defaults.js';
import type { DeliveryAuthority } from './fleet-delivery.js';
import { recordDelivery } from './fleet-delivery-inputs.js';
import { stageFenceRecipient } from './legacy-stage-fence.js';
import { userOperatorCommand } from './user-pair-files.js';
import { retireAfterAcceptance, type RetentionAuthority } from './fleet-runtime-retention.js';
import type { RemoteDeployer } from './remote-deployer.service.js';
import {
  userPairBinding, userPairInvocation, userPairPurpose, userPairResult, userPairSelector, userPairTimeout,
  type UserPairBinding, type UserPairInvocation,
} from './user-pair-binding.js';

type Request = Omit<UserPairInvocation, 'nonce'>;
type Channel = Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'confirmLease' | 'readReceiverOutput'>;
interface UserAuthority extends Pick<DeliveryAuthority, 'confirm' | 'resolve'>, RetentionAuthority {
  /** Revalidate the reviewed operator build, dedicated user authorization and maintenance window. */
  approved(request: Readonly<Request>): Promise<UserPairBinding>;
  audit(request: Readonly<Request>, phase: 'requested' | 'unconfirmed' | 'confirmed'): Promise<void>;
}

// One attempt per business command across controller restarts. A failed
// dispatch or an incomplete write never authorizes a second execution.
function attempt(home: string, binding: UserPairBinding, claim: boolean) {
  const dir = path.join(home, 'user-pair-transitions');
  const file = binding.intent.commandId + '.json';
  const uid = process.getuid!();
  const stat = fs.lstatSync(dir);
  if (fs.realpathSync(dir) !== dir || !stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077))
    throw Error('Expected the private user pair approval directory');
  const bytes = Buffer.from(JSON.stringify(binding));
  if (claim) recordDelivery(dir, file, bytes);
  if (!readOwnedServiceBytes(path.join(dir, file), uid, 32768, true).equals(bytes))
    throw Error('The original user pair dispatch differs');
}

/** A verified passive installation alone never constitutes user approval. */
export async function runFleetUserTransition(input: Request, authority: UserAuthority, deployer: Channel,
  home = OMNITRON_HOME): Promise<UserLifecycleResult> {
  const request = Object.freeze(userPairSelector.parse(input));
  const invocation = userPairInvocation.parse({ ...request, nonce: randomUUID() });
  const approval = userPairBinding.parse(await authority.approved(request));
  const purpose = userPairPurpose(invocation, approval);
  const { recipient, receiverArtifact } = approval;
  const { nodeId } = recipient;
  const confirm = async () => {
    if (!same(recipient, await authority.confirm(nodeId)) ||
        !same(approval, userPairBinding.parse(await authority.approved(request))))
      throw Error('User pair registration or authorization changed');
  };
  await confirm();
  const target = Object.freeze({ ...await authority.resolve(nodeId) });
  if (target.username !== 'root' || !same(stageFenceRecipient(target), recipient))
    throw Error('Unconfirmed administrative endpoint');
  await deployer.admitMaintenanceRuntime(target, receiverArtifact);
  await confirm();
  await authority.audit(request, 'requested');
  try {
    const result = await deployer.underLease(target, purpose, async () => {
      await confirm();
      // Only closed selectors, never a token, PID, command, path or claimed
      // process state. The installed operator loads its own approval.
      const command = userOperatorCommand(approval.qualification, ['user-pair', invocation.operation,
        '--command-id', invocation.commandId, '--nonce', invocation.nonce]);
      await deployer.confirmLease(target, 'dispatch the reviewed user pair command');
      attempt(home, approval, invocation.operation === 'execute');
      const reply = await deployer.readReceiverOutput(target, command, userPairTimeout(invocation));
      await deployer.confirmLease(target, 'read the user pair outcome');
      await confirm();
      attempt(home, approval, false);
      if (reply.code !== 0 || Buffer.byteLength(reply.stdout) > 8192) throw Error('No confirmed operator response');
      const envelope = JSON.parse(reply.stdout);
      if (envelope?.ok !== true || envelope.data?.nonce !== invocation.nonce) throw Error('Unbound operator reply');
      return userPairResult(approval, envelope.data.data);
    }, undefined, confirm);
    await confirm();
    await authority.audit(request, 'confirmed');
    const { intent, request: source } = approval;
    if (request.operation === 'execute' && intent.action === 'apply') {
      await retireAfterAcceptance(authority, deployer, target, {
        scope: 'user', review: intent.coldReview, hostReview: intent.hostReview, commandId: intent.commandId,
        after: { previous: source.owner, candidate: source.target, ownerId: intent.ownerId, selectionRevision: source.revision - 1 },
      }, async () => { await confirm(); attempt(home, approval, false); }, (hex, timeout) =>
        deployer.readReceiverOutput(target, userOperatorCommand(approval.qualification, ['user-pair-retention', '--request', hex]), timeout));
    }
    return result;
  } catch {
    await authority.audit(request, 'unconfirmed');
    throw Error('User pair command unconfirmed. Observe the original command before any further change.');
  }
}
