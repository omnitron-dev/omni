import { open } from 'node:fs/promises';
import { createDaemonClient, LONG_REQUEST_TIMEOUT } from '../daemon/daemon-client.js';
import { assetRequest } from '../services/fleet-static-assets.js';
import type { IOmnitronNodesService } from '../shared/dto/services.js';
import type { FleetStaticAssetReceipt, LocalStaticAssetRequest } from '../shared/dto/static-assets.js';
import { requireDaemon } from './daemon-required.js';
import { emitError, emitJson, emitSuccess } from './output.js';

async function readRequest(file: string): Promise<LocalStaticAssetRequest> {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw Error('Expected an asset request file up to 4 MiB');
    const text = await handle.readFile('utf8');
    let value: LocalStaticAssetRequest;
    try { value = JSON.parse(text); }
    catch { throw Error('Invalid asset request JSON'); }
    if (!value || Object.keys(value).length !== 2 || !Object.hasOwn(value, 'owner') || !Object.hasOwn(value, 'sources'))
      throw Error('The asset request file must contain only owner and sources');
    return value;
  } finally { await handle.close(); }
}

export async function fleetPublishAssetsCommand(nodeId: string | undefined, file: string, local = false): Promise<void> {
  if (local === (nodeId !== undefined)) {
    emitError('Choose exactly one Fleet node ID or --local');
    process.exitCode = 1;
    return;
  }
  const target = nodeId === undefined ? undefined : { nodeId, client: createDaemonClient(undefined, LONG_REQUEST_TIMEOUT) };
  try {
    const input = await readRequest(file);
    let receipt: FleetStaticAssetReceipt;
    if (target) {
      const { client } = target;
      const request = assetRequest({ nodeId: target.nodeId, ...input });
      if (!await requireDaemon(client, 'cannot publish immutable assets')) { process.exitCode = 1; return; }
      const service = await client.service<IOmnitronNodesService>('OmnitronNodes');
      receipt = await service.publishStaticAssets(request);
    } else {
      const { publishLocalAssets } = await import('../services/local-static-assets.js');
      receipt = await publishLocalAssets(input);
    }
    if (!emitJson(receipt)) {
      const { project, stack, app } = receipt.owner;
      emitSuccess(`${project}/${stack}/${app} on ${receipt.nodeId} retained ${receipt.files} assets (${receipt.added} added, ${receipt.reused} reused). Manifest ${receipt.manifestSha256}`);
    }
  } catch (error) {
    emitError((error as Error).message);
    process.exitCode = 1;
  } finally { await target?.client.disconnect(); }
}
