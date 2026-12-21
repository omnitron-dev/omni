import { createDaemonClient } from '../daemon/daemon-client.js';
import { checkTransitionReply, loadTransition, transitionRequest } from '../services/fleet-system-transition.js';
import { fleetTransitionSucceeded } from '../shared/dto/nodes.js';
import type { IOmnitronNodesService } from '../shared/dto/services.js';
import { requireDaemon } from './daemon-required.js';
import { emitError, emitInfo, emitJson } from './output.js';

// The operator may take 25 minutes. Leave time for registration checks and the final audit.
const TRANSITION_TIMEOUT = 30 * 60_000;

export async function fleetSystemTransition(operation: string, inboxId: string, options: {
  manifest: string; recipientReview: string; revision: string; review?: string;
}) {
  let client: ReturnType<typeof createDaemonClient> | undefined;
  let awaitingReceipt = false;
  try {
    if (typeof options.revision !== 'string' || !/^[1-9]\d*$/.test(options.revision) ||
        !Number.isSafeInteger(Number(options.revision))) throw Error('Use a positive integer selection revision');
    const request = transitionRequest.parse({ ...options, operation, inboxId, revision: Number(options.revision) });
    const input = await loadTransition(request);
    client = createDaemonClient(undefined, TRANSITION_TIMEOUT);
    if (!(await requireDaemon(client, 'cannot verify the system transition'))) { process.exitCode = 1; return; }
    const nodes = await client.service<IOmnitronNodesService>('OmnitronNodes');
    awaitingReceipt = true;
    const result = checkTransitionReply(input, await nodes.transitionSystemPair(request));
    awaitingReceipt = false;
    const summary = `System transition ${request.operation} returned ${result.phase} · review ${result.review}`;
    if (!fleetTransitionSucceeded(request.operation, result.phase)) {
      process.exitCode = 1;
      if (!emitJson(result, summary)) emitError(summary);
    } else if (!emitJson(result)) emitInfo(summary);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emitError(awaitingReceipt ? message + ' Check the original instance and operator receipts. Do not repeat the request.' : message);
    process.exitCode = 1;
  } finally {
    await client?.disconnect();
  }
}
