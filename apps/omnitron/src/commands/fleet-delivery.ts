import { archiveTiming } from '../shared/fleet-transition-timing.js';
import { createDaemonClient } from '../daemon/daemon-client.js';
import { deliveryRequest, importDelivery, loadDelivery } from '../services/fleet-delivery-inputs.js';
import { checkDeliveryReply } from '../services/fleet-delivery.js';
import type { IOmnitronNodesService } from '../shared/dto/services.js';
import { requireDaemon } from './daemon-required.js';
import { emitError, emitInfo, emitJson } from './output.js';
import { checkedEmptyPairPreview, checkedPairPreview } from '../shared/system-preview.js';

export async function importFleetDelivery(binding: string, options: {
  operatorDirectory: string; hostPlan?: string; planDescriptor?: string;
}) {
  try {
    const result = await importDelivery(binding, options.operatorDirectory, options);
    if (!emitJson(result)) emitInfo('Imported passive inputs ' + result.inboxId + ' ' + result.manifest);
  } catch (error) { emitError((error as Error).message); process.exitCode = 1; }
}

export async function fleetSystemPreview(inboxId: string, options: {
  manifest: string; review: string; project?: string; stack?: string; empty?: boolean;
}) {
  // Remote inspection and preview can take 300s + 390s, plus two
  // 45s execution fences, catalog admission and lease confirmations.
  const client = createDaemonClient(undefined, 20 * 60_000);
  try {
    const { pairPreviewRequest } = await import('../services/fleet-system-preview.js');
    const request = pairPreviewRequest.parse({ operation: 'preview', inboxId, ...options });
    if (!(await requireDaemon(client, 'cannot inspect the administrative endpoint'))) { process.exitCode = 1; return; }
    const nodes = await client.service<IOmnitronNodesService>('OmnitronNodes');
    const observed = await nodes.previewSystemPair(request);
    const result = 'empty' in request ? checkedEmptyPairPreview(observed) : checkedPairPreview(observed, request);
    if (!emitJson(result)) emitInfo('Observed native selection revision ' + result.revision);
  } catch (error) { emitError((error as Error).message); process.exitCode = 1; }
  finally { await client.disconnect(); }
}

export async function fleetDelivery(operation: string, inboxId: string, options: { manifest: string; review?: string }) {
  let client: ReturnType<typeof createDaemonClient> | undefined;
  try {
    const request = deliveryRequest.parse({ operation, inboxId, ...options });
    const input = await loadDelivery(request);
    client = createDaemonClient(undefined, request.operation === 'operator'
      ? archiveTiming('operator', input.operator.bytes).rpc : 28 * 60_000);
    if (!(await requireDaemon(client, 'cannot inspect the administrative endpoint'))) { process.exitCode = 1; return; }
    const nodes = await client.service<IOmnitronNodesService>('OmnitronNodes');
    const result = checkDeliveryReply(input, request.operation, await nodes.deliverSystemInputs(request));
    if (!emitJson(result)) emitInfo('Passive system delivery ' + result.phase + ' · ' + result.review);
  } catch (error) { emitError((error as Error).message); process.exitCode = 1; }
  finally { await client?.disconnect(); }
}
