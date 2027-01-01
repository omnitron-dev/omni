import { archiveTiming, receiverInspectionTiming } from '../shared/fleet-transition-timing.js';
import { createDaemonClient, LONG_REQUEST_TIMEOUT } from '../daemon/daemon-client.js';
import { importReceiver, loadReceiver, receiverCatalogReview, receiverRequest } from '../services/fleet-receiver-inputs.js';
import { checkReceiverReply } from '../services/fleet-receiver.js';
import type { IOmnitronNodesService } from '../shared/dto/services.js';
import { requireDaemon } from './daemon-required.js';
import { emitError, emitInfo, emitJson } from './output.js';

export async function importFleetReceiverCatalog(directory: string, operatorReview: string, file: string, digest: string) {
  try {
    const { catalogReview } = receiverCatalogReview(directory, operatorReview, file, digest);
    const { importReceiverCatalog } = await import('../services/receiver-catalog.js');
    const result = await importReceiverCatalog(directory, operatorReview, catalogReview);
    if (!emitJson(result)) emitInfo('Admitted receiver archive ' + result.entry.archive + ' · catalog ' + result.catalogReview);
  } catch (error) {
    emitError((error as Error).message);
    process.exitCode = 1;
  }
}

export async function importFleetReceiver(binding: string, options: Parameters<typeof importReceiver>[1]) {
  try {
    const result = await importReceiver(binding, options);
    if (!emitJson(result)) emitInfo('Imported receiver ' + result.inboxId + ' · manifest ' + result.manifest);
  } catch (error) {
    emitError((error as Error).message);
    process.exitCode = 1;
  }
}

export async function fleetReceiver(operation: string, inboxId: string, options: { manifest: string; review?: string }) {
  let client: ReturnType<typeof createDaemonClient> | undefined;
  let awaitingInstall = false;
  try {
    const request = receiverRequest.parse({ ...options, operation, inboxId });
    const input = await loadReceiver(request);
    // Leave the outer Xec process time to collect a receipt after the daemon request.
    const timeout = request.operation === 'install' ? archiveTiming('receiver', input.descriptor.entry.bytes).rpc
      : request.operation === 'inspect' ? receiverInspectionTiming.rpc : LONG_REQUEST_TIMEOUT;
    client = createDaemonClient(undefined, timeout);
    if (!(await requireDaemon(client, 'cannot verify the administrative receiver'))) { process.exitCode = 1; return; }
    const nodes = await client.service<IOmnitronNodesService>('OmnitronNodes');
    awaitingInstall = request.operation === 'install';
    const result = checkReceiverReply(input, await nodes.deliverSystemReceiver(request));
    awaitingInstall = false;
    if (!emitJson(result)) emitInfo('Receiver ' + result.phase + ' · ' + result.receiverArtifact + ' · review ' + result.review);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emitError(awaitingInstall ? message + ' Use inspect with the original inbox ID. Do not repeat install.' : message);
    process.exitCode = 1;
  } finally {
    await client?.disconnect();
  }
}
