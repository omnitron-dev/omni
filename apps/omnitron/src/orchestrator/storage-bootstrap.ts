import BootstrapProcess from './bootstrap-process.js';
import { launchStorageWorker, type StorageBootstrapOptions } from './storage-attachment.js';

export type { StorageBootstrapOptions, StorageExecutor } from './storage-attachment.js';

/** Start a dedicated installed worker in this trusted owner process. Never joins an existing worker. */
export function startStorageBootstrap<Approval>(options: StorageBootstrapOptions<Approval>) {
  return launchStorageWorker(new BootstrapProcess(), options);
}
