export * from './adapter.interface.js';
export {
  S3Adapter, S3PutOutcomeUnknownError, S3PutAcknowledgementError, S3DeleteVersionOutcomeUnknownError, type S3Destination,
} from './s3.adapter.js';
export type { S3ReadMetrics, S3ReadCounters } from './s3-read-metrics.js';
export { LocalAdapter } from './local.adapter.js';
export { StorageModule, STORAGE_ADAPTER } from './storage.module.js';
