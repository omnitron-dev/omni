import { isDeepStrictEqual as same } from 'node:util';
import { parseStrict } from '../../data/operations/recovery-observations.js';
import { OMNITRON_HOME } from '../config/defaults.js';
import {
  confirmUserEnrollment, encodeUserEnrollmentRequest, userEnrollmentPurpose, userEnrollmentRequest,
  type UserEnrollment, type UserEnrollmentRequest,
} from '../shared/dto/user-enrollment.js';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import type { DeliveryAuthority } from './fleet-delivery.js';
import { verifiedReceiver } from './fleet-receiver.js';
import { adminStageCommand, stageFenceRecipient } from './legacy-stage-fence.js';
import type { RemoteDeployer } from './remote-deployer.service.js';

type Channel = Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'confirmLease' | 'readReceiverOutput'>;
interface Authority extends Pick<DeliveryAuthority, 'confirm' | 'resolve'> {
  audit(request: UserEnrollmentRequest, phase: string): Promise<void>;
}

/** Observe through a previously verified passive receiver. No placement,
 * approval, upload or recovery is allowed during enrollment. */
export async function inspectUserEnrollment(input: UserEnrollmentRequest, authority: Authority, channel: Channel,
  home = OMNITRON_HOME): Promise<UserEnrollment> {
  const request = userEnrollmentRequest.parse(input);
  const { recipient, receiver, observerArtifact } = request;
  const confirm = async () => {
    if (!same(recipient, await authority.confirm(recipient.nodeId))) throw Error('User enrollment registration changed');
  };
  await confirm();
  const installed = await verifiedReceiver(receiver, home);
  if (!same(installed.recipient, recipient) || installed.entry.artifact !== observerArtifact)
    throw Error('Different user enrollment receiver');
  const target = Object.freeze({ ...await authority.resolve(recipient.nodeId) });
  if (target.username !== 'root' || !same(stageFenceRecipient(target), recipient))
    throw Error('Different user enrollment endpoint');
  await channel.admitMaintenanceRuntime(target, observerArtifact);
  await confirm();
  await authority.audit(request, 'requested');
  try {
    const result = await channel.underLease(target, userEnrollmentPurpose(request), async () => {
      await confirm();
      const cmd = adminStageCommand(observerArtifact, 'user-enrollment --request ' + encodeUserEnrollmentRequest(request));
      await channel.confirmLease(target, 'inspect the enrolled user manager');
      const reply = await channel.readReceiverOutput(target, cmd, fleetTransitionTiming.inspection);
      await channel.confirmLease(target, 'confirm the user manager observation');
      await confirm();
      if (reply.code !== 0 || Buffer.byteLength(reply.stdout) > 4096) throw Error('Invalid enrollment response');
      const envelope = parseStrict(reply.stdout) as { ok?: unknown; data?: unknown };
      if (envelope?.ok !== true || Object.keys(envelope).length !== 2) throw Error('Invalid enrollment receipt');
      return confirmUserEnrollment(request, envelope.data);
    }, undefined, confirm);
    await confirm();
    await authority.audit(request, 'confirmed');
    return result;
  } catch {
    await authority.audit(request, 'unconfirmed');
    throw Error('Unable to confirm user enrollment on the registered receiver');
  }
}
