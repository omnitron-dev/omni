import { open } from 'node:fs/promises';
import { createDaemonClient, LONG_REQUEST_TIMEOUT } from '../daemon/daemon-client.js';
import { assetRequest } from '../services/fleet-static-assets.js';
import type { IOmnitronNodesService } from '../shared/dto/services.js';
import type { FleetStaticAssetRequest } from '../shared/dto/static-assets.js';
import { requireDaemon } from './daemon-required.js';
import { emitError, emitJson, emitSuccess } from './output.js';

async function readRequest(nodeId: string, file: string): Promise<FleetStaticAssetRequest> {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw Error('Expected an asset request file up to 4 MiB');
    const text = await handle.readFile('utf8');
    let value: Omit<FleetStaticAssetRequest, 'nodeId'>;
    try { value = JSON.parse(text); }
    catch { throw Error('Invalid asset request JSON'); }
    if (!value || Object.keys(value).length !== 2 || !Object.hasOwn(value, 'owner') || !Object.hasOwn(value, 'sources'))
      throw Error('The asset request file must contain only owner and sources');
    return assetRequest({ nodeId, owner: value.owner, sources: value.sources });
  } finally { await handle.close(); }
}

export async function fleetPublishAssetsCommand(nodeId: string, file: string): Promise<void> {
  const client = createDaemonClient(undefined, LONG_REQUEST_TIMEOUT);
  try {
    const request = await readRequest(nodeId, file);
    if (!await requireDaemon(client, 'cannot publish immutable assets')) { process.exitCode = 1; return; }
    const service = await client.service<IOmnitronNodesService>('OmnitronNodes');
    const receipt = await service.publishStaticAssets(request);
    if (!emitJson(receipt)) {
      const { project, stack, app } = receipt.owner;
      emitSuccess(`${project}/${stack}/${app} on ${receipt.nodeId} retained ${receipt.files} assets (${receipt.added} added, ${receipt.reused} reused). Manifest ${receipt.manifestSha256}`);
    }
  } catch (error) {
    emitError((error as Error).message);
    process.exitCode = 1;
  } finally { await client.disconnect(); }
}
