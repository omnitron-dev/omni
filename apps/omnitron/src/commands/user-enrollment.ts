import { isDeepStrictEqual as same } from 'node:util';
import { RuntimeInstallation } from '../daemon/runtime-installation.js';
import { confirmUserEnrollment, userEnrollmentPurpose, userEnrollmentRequest,
  type UserEnrollmentRequest, type UserEnrollment } from '../shared/dto/user-enrollment.js';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import { readStageMachineIdentity } from './legacy-stage-fence.js';
import { observeUserSelection } from './stage-selection.js';
import { checkHostPin } from './system-delivery-site.js';
import { passiveReceiver } from './user-operator-delivery.js';
import { guarded, verifyUserEnrollment } from './user-pair-operator.js';

async function observer(request: UserEnrollmentRequest) {
  if (passiveReceiver() !== request.observerArtifact) throw Error('Different administrative receiver');
  const runtime = await RuntimeInstallation.openReadOnly('/root/.omnitron-maintenance');
  if (!runtime) throw Error('Missing administrative installation');
  try {
    if (runtime.settledSelection({ allowEmpty: true })) throw Error('Expected an unselected receiver');
  } finally { await runtime.close(); }
  checkHostPin(request.recipient.sshFingerprint);
  return readStageMachineIdentity();
}

/** The passive receiver observes the service account, never the reverse.
 * No selection challenge, incident or authority to change the pair is issued. */
export async function observeUserEnrollment(request: UserEnrollmentRequest): Promise<UserEnrollment> {
  try {
    const input = userEnrollmentRequest.parse(request);
    return await guarded(userEnrollmentPurpose(input), fleetTransitionTiming.inspection, async check => {
      const machine = await observer(input);
      check();
      const { uid, gid, homeSha256, current, revision, selectionSha256 } = await observeUserSelection(input.current);
      check();
      if (!same(machine, await observer(input))) throw Error('Different host boot');
      const result = confirmUserEnrollment(input, {
        ...input, ...machine, account: { uid, gid, homeSha256 }, current, revision, selectionSha256,
      });
      verifyUserEnrollment(result);
      return result;
    });
  } catch {
    // Local read errors may contain paths, account metadata or registry contents.
    throw Error('Cannot confirm the passive receiver, registered user and settled selection');
  }
}
