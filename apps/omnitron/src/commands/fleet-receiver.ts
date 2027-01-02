import { isDeepStrictEqual } from 'node:util';
import { archiveTiming, receiverInspectionTiming } from '../shared/fleet-transition-timing.js';
import { completionReceipt, receiverCompletionRequest } from '../shared/dto/receiver-completion.js';
import { createDaemonClient, LONG_REQUEST_TIMEOUT } from '../daemon/daemon-client.js';
import { importReceiver, loadReceiver, receiverCatalogReview, receiverRequest } from '../services/fleet-receiver-inputs.js';
import { checkReceiverReply, receiverCompletionInputs } from '../services/fleet-receiver.js';
import type { IOmnitronNodesService } from '../shared/dto/services.js';
import { requireDaemon } from './daemon-required.js';
import { emitError, emitInfo, emitJson } from './output.js';

export async function fleetInitialReceiver(data: unknown) {
  let client: ReturnType<typeof createDaemonClient> | undefined;
  let issuing = false;
  try {
    const { initialReceiverRequest, initialReceiverReceipt } = await import('../services/initial-receiver.js');
    const q = initialReceiverRequest.parse(data);
    let timeout = receiverInspectionTiming.rpc;
    if (q.operation === 'install') {
      const { initialNodePackage } = await import('../services/fleet-receiver-inputs.js');
      const { descriptor } = await initialNodePackage(q.targetCommit);
      if (descriptor.entry.artifact !== q.receiverArtifact) throw Error('Different initial receiver artifact');
      timeout = archiveTiming('receiver', descriptor.entry.bytes).rpc;
    }
    client = createDaemonClient(undefined, timeout);
    if (!(await requireDaemon(client, 'cannot confirm the initial receiver'))) { process.exitCode = 1; return; }
    const nodes = await client.service<IOmnitronNodesService>('OmnitronNodes');
    issuing = q.operation === 'install';
    const reply = await nodes.extendInitialReceiver(q);
    if (!isDeepStrictEqual(reply, initialReceiverReceipt(q))) throw Error('Different initial receiver acknowledgement');
    issuing = false;
    if (!emitJson(reply)) emitInfo('Initial receiver ' + reply.phase + ' · ' + reply.requestId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emitError(issuing ? message + ' Inspect the original request without repeating install.' : message);
    process.exitCode = 1;
  } finally { await client?.disconnect(); }
}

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

export async function fleetReceiverCompletion(data: unknown) {
  let client: ReturnType<typeof createDaemonClient> | undefined;
  let issuing = false;
  try {
    const q = receiverCompletionRequest.parse(data);
    const { command } = await receiverCompletionInputs(q);
    client = createDaemonClient(undefined, receiverInspectionTiming.rpc);
    if (!(await requireDaemon(client, 'cannot confirm receiver completion'))) { process.exitCode = 1; return; }
    const nodes = await client.service<IOmnitronNodesService>('OmnitronNodes');
    issuing = q.operation === 'complete';
    const reply = await nodes.completeSystemReceiver(q);
    if (!isDeepStrictEqual(reply, completionReceipt(command))) throw Error('Unexpected receiver completion reply');
    if (!emitJson(reply)) emitInfo('Receiver completion ' + reply.phase + ' · ' + reply.completion + ' · original outcome unknown');
  } catch {
    emitError(issuing ? 'Completion unconfirmed. Use receiver-completion inspect with the same inputs. Do not repeat.'
      : 'Cannot confirm the receiver completion, original review or independent inspector.');
    process.exitCode = 1;
  } finally { await client?.disconnect(); }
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
