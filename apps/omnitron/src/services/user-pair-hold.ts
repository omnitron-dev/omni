import { isDeepStrictEqual as same } from 'node:util';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import type { IStackMaintenance } from '../shared/dto/project.js';
import { stageFenceRecipient } from './legacy-stage-fence.js';
import type { DeployTarget, RemoteDeployer } from './remote-deployer.service.js';
import { userOperatorCommand } from './user-pair-files.js';
import { readUserHold, userHoldInput, userHoldInvocation, userHoldPurpose, userHoldReply, userHoldReview,
  userHoldBytes } from './user-pair-hold-schema.js';

type Channel = Pick<RemoteDeployer, 'admitMaintenanceRuntime' | 'underLease' | 'confirmLease' | 'readReceiverOutput'>;

/** A closed command to the independently installed supervisor. No shell
 * input, arbitrary Docker calls, credential or private hold leaves the host. */
export async function requestUserHold(project: string, stack: string, prefix: string,
  request: { action: string; userHold?: string | undefined; minutes?: number | undefined },
  resolve: () => Promise<DeployTarget>, channel: Channel): Promise<IStackMaintenance> {
  const input = readUserHold(userHoldInput, request.userHold);
  const { operation, origin } = input;
  if (operation !== request.action || request.minutes !== undefined || !same(origin.remote, { project, stack }))
    throw Error('Different user hold operation or remote stack');
  const q = userHoldInvocation.parse({ input, prefix });
  const target = await resolve();
  const confirm = async () => {
    const observed = await resolve();
    if (observed.username !== 'root' || !same(origin.recipient, stageFenceRecipient(observed)))
      throw Error('Different user maintenance recipient');
  };
  if (target.username !== 'root' || !same(origin.recipient, stageFenceRecipient(target)))
    throw Error('Unconfirmed user maintenance endpoint');
  await channel.admitMaintenanceRuntime(target, origin.receiverArtifact);
  await confirm();
  const command = userOperatorCommand(origin.qualification, ['user-pair-maintenance', '--selector', userHoldBytes(q)]);
  return channel.underLease(target, userHoldPurpose(q), async () => {
    await confirm();
    await channel.confirmLease(target, 'observe user maintenance before dispatch');
    const result = await channel.readReceiverOutput(target, command, fleetTransitionTiming.inspection);
    await channel.confirmLease(target, 'confirm user gateway operation');
    await confirm();
    if (result.code !== 0 || Buffer.byteLength(result.stdout) > 8192) throw Error('Unconfirmed user maintenance response');
    const reply = JSON.parse(result.stdout);
    const userHold = userHoldReply.parse(reply.data);
    const { baseline, review, maintenance, state } = userHold;
    const { site } = baseline;
    if (reply.ok !== true || review !== userHoldReview(origin, baseline) || site.prefix !== prefix ||
        site.project !== origin.runtime.project || site.stack !== origin.runtime.stack ||
        (input.review && input.review !== review) || (operation === 'review') !== (state === 'ready') ||
        (operation === 'hold' && state !== 'held') || (operation === 'release' && state !== 'released') ||
        (maintenance && (maintenance.bootId !== baseline.bootId || !same(maintenance.sites[0], {
          ...site, holdReview: input.holdReview ?? maintenance.sites[0]!.holdReview }))))
      throw Error('Unbound user gateway maintenance response');
    const active = state === 'held';
    return { where: project + '/' + stack, active, reason: active ? 'deploy' : null, message: null,
      endsAt: null, retryAfter: null, notice: null, userHold };
  }, undefined, confirm);
}
