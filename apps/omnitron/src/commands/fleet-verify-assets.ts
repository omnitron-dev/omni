import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { verifyLocalAssets } from '../services/verify-static-assets.js';
import { emitError, emitJson, emitSuccess } from './output.js';

export type VerifyAssetOptions = {
  local: boolean;
  request: string;
  requestSha256: string;
  receipt: string;
  receiptSha256: string;
};

async function evidence(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw Error('Expected regular asset evidence up to 4 MiB');
    return await handle.readFile();
  } finally { await handle.close(); }
}

export async function fleetVerifyAssetsCommand(options: VerifyAssetOptions): Promise<void> {
  try {
    if (options.local !== true) throw Error('Local asset verification requires --local');
    const result = await verifyLocalAssets({
      request: await evidence(options.request), requestSha256: options.requestSha256,
      receipt: await evidence(options.receipt), receiptSha256: options.receiptSha256,
    });
    if (!emitJson(result)) emitSuccess(`Verified ${result.files} public assets against ${result.manifestSha256}`);
  } catch (error) {
    emitError((error as Error).message);
    process.exitCode = 1;
  }
}
