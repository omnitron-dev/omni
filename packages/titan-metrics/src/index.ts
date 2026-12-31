/**
 * Titan Metrics — Package exports
 *
 * Pure Titan-native metrics module.
 * No prom-client. No external metrics systems.
 *
 * @module titan-metrics
 */

// Types
export type {
  MetricType,
  MetricSample,
  MetricDefinition,
  HistogramState,
  IMetricsCollectionConfig,
  IMetricsStorageConfig,
  IMetricsRetentionConfig,
  IMetricsSyncConfig,
  IMetricsModuleOptions,
  MetricsQueryFilter,
  MetricsTimeSeries,
  MetricsSnapshot,
  IMetricsLatestOptions,
  IMetricsStorage,
  IMetricsService,
  IMetricsRegistry,
  MetricsSeriesStatus,
  MetricsStorageCapabilities,
  MetricsStorageStatus,
  MetricsCleanupResult,
  MetricsWriteReceipt,
} from './types.js';

export { METRICS_POSTGRES_SCHEMA_V1, METRICS_POSTGRES_SCHEMA_V2, METRICS_SQLITE_SCHEMA_V1, prepareMetricSample } from './sql-storage.js';
export type { MetricsDatabase, SqlMetricsStorageOptions } from './sql-storage.js';

// Tokens
export {
  METRICS_SERVICE_TOKEN,
  METRICS_OPTIONS_TOKEN,
  METRICS_STORAGE_TOKEN,
} from './tokens.js';

// Registry
export { MetricsRegistry } from './registry.js';

// Collector
export { MetricsCollector } from './collector.js';

// Storage
export {
  MemoryMetricsStorage,
  PostgresMetricsStorage,
  SQLiteMetricsStorage,
  parseMaxAge,
  DAEMON_APP_LABEL,
} from './storage.js';

// Service
export { MetricsService } from './metrics.service.js';

// Module
export { TitanMetricsModule } from './metrics.module.js';

// Decorator
export { Metrics, attachMetricsService } from './decorator.js';

// RPC Service
export { MetricsRpcService } from './rpc-service.js';
