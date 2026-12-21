import { createDaemonClient, LONG_REQUEST_TIMEOUT } from '../daemon/daemon-client.js';
import { deliveryRequest, importDelivery } from '../services/fleet-delivery-inputs.js';
import type { IOmnitronNodesService } from '../shared/dto/services.js';
import { requireDaemon } from './daemon-required.js';
import { emitError, emitInfo, emitJson } from './output.js';

export async function importFleetDelivery(binding: string, options: {
  operatorDirectory: string; hostPlan?: string; planDescriptor?: string;
}) {
  try {
    const result = await importDelivery(binding, options.operatorDirectory, options);
    if (!emitJson(result)) emitInfo('Imported passive inputs ' + result.inboxId + ' ' + result.manifest);
  } catch (error) { emitError((error as Error).message); process.exitCode = 1; }
}

export async function fleetDelivery(operation: string, inboxId: string, options: { manifest: string; review?: string }) {
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  try {
    const request = deliveryRequest.parse({ operation, inboxId, ...options });
    if (!(await requireDaemon(client, 'cannot inspect the administrative endpoint'))) { process.exitCode = 1; return; }
    const nodes = await client.service<IOmnitronNodesService>('OmnitronNodes');
    const result = await nodes.deliverSystemInputs(request);
    if (result?.activationAuthorized !== false || !/^[0-9a-f]{64}$/.test(result.review) ||
        (request.review && result.review !== request.review)) throw Error('Invalid administrative receipt');
    if (!emitJson(result)) emitInfo('Passive system delivery ' + result.phase + ' · ' + result.review);
  } catch (error) { emitError((error as Error).message); process.exitCode = 1; }
  finally { await client.disconnect(); }
}
