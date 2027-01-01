import { isDeepStrictEqual as same } from 'node:util';
import { stagePlacement } from '../services/fleet-user-operator.js';
import { placementReply } from '../services/user-operator-placement.js';
import { createDaemonClient } from '../daemon/daemon-client.js';
import { userPairResult, userPairSelector } from '../services/user-pair-binding.js';
import { approvedUserPair, stageUserPair, stageUserPairProposal } from '../services/user-pair-import.js';
import { importReview, readUserPairInput } from '../services/user-pair-files.js';
import { confirmUserEnrollment, userEnrollmentRequest } from '../shared/dto/user-enrollment.js';
import type { IOmnitronNodesService } from '../shared/dto/services.js';
import { fleetTransitionTiming } from '../shared/fleet-transition-timing.js';
import { requireDaemon } from './daemon-required.js';
import { emitError, emitInfo, emitJson } from './output.js';
import { reviewedUserPair } from './user-pair-preparation.js';

async function call(run: (nodes: IOmnitronNodesService) => Promise<unknown>, failure: string) {
  const client = createDaemonClient(undefined, fleetTransitionTiming.client);
  try {
    if (!(await requireDaemon(client, 'cannot verify the user manager operator'))) { process.exitCode = 1; return; }
    const result = await run(await client.service<IOmnitronNodesService>('OmnitronNodes'));
    if (!emitJson(result)) emitInfo(JSON.stringify(result, null, 2));
  } catch {
    emitError(failure);
    process.exitCode = 1;
  } finally { await client.disconnect(); }
}

export function fleetUserEnrollment(file: string) {
  return call(async nodes => {
    const request = userEnrollmentRequest.parse(readUserPairInput(file));
    const result = await nodes.inspectUserEnrollment(structuredClone(request));
    if (!same(request, userEnrollmentRequest.parse(readUserPairInput(file)))) throw Error('Enrollment request changed');
    return confirmUserEnrollment(request, result);
  }, 'The service account or current runtime selection could not be verified');
}

export function fleetUserOperator(file: string, options: { review?: string; inspect?: boolean }) {
  return call(async nodes => {
    const request = stagePlacement(file, options.review, options.inspect === true);
    if (!('operation' in request)) return request;
    const result = await nodes.placeUserOperator(request);
    if (!same(result, placementReply(request.commandId, true))) throw Error('Unexpected operator receipt');
    return result;
  }, 'Unconfirmed operator placement. Inspect the original placement before any further action.');
}

export function fleetUserPairPrepare(file: string, review: string) {
  return call(async nodes => {
    const { request, proposal } = stageUserPairProposal(file, review);
    const response = await nodes.prepareUserPair(request);
    const binding = reviewedUserPair(proposal, response.binding);
    if (importReview(binding) !== response.review) throw Error('Unconfirmed user pair review');
    return { binding, review: response.review };
  }, 'Unconfirmed user pair preparation. No command was approved.');
}

export function fleetUserPairImport(file: string, options: { review: string; inspect?: boolean }) {
  return call(async nodes => {
    const request = stageUserPair(file, options.review, options.inspect === true);
    const result = await nodes.importUserPair(request);
    if (!same(result, { commandId: request.commandId, review: request.review, imported: true }) ||
        importReview(approvedUserPair(request.commandId)) !== request.review) throw Error('Import not confirmed');
    return result;
  }, 'Unconfirmed user pair import. Check the qualified operator and use --inspect with the original review.');
}

export function fleetUserPair(operation: string, commandId: string) {
  return call(async nodes => {
    const request = userPairSelector.parse({ operation, commandId });
    const binding = approvedUserPair(commandId);
    const result = userPairResult(binding, await nodes.transitionUserPair(request));
    if (!same(binding, approvedUserPair(commandId))) throw Error('Different verified plan');
    return result;
  }, 'Unconfirmed user pair transition. Use observe with the original command ID. Do not repeat execution.');
}
