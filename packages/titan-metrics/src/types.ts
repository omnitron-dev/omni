/**
 * Titan Metrics — Type definitions
 *
 * Pure Titan-native metrics module. No prom-client. No external dependencies.
 *
 * @module titan-metrics
 */

// ---------------------------------------------------------------------------
// Metric primitives
// ---------------------------------------------------------------------------

/** Supported metric kinds */
export type MetricType = 'counter' | 'gauge' | 'histogram';

/** A single metric data point */
export interface MetricSample {
  /** Stable identity for idempotent database retries; assigned when queued if omitted. */
  id?: string;
  /** Metric name (e.g., 'cpu_percent', 'rpc_requests_total') */
  name: string;
  /** Metric value */
  value: number;
  /** Timestamp (ms since epoch) */
  timestamp: number;
  /** Source labels */
  labels: Record<string, string>;
}

/** Schema for a registered metric */
export interface MetricDefinition {
  name: string;
  type: MetricType;
  help: string;
  labelNames?: string[];
}

// ---------------------------------------------------------------------------
// Histogram internals
// ---------------------------------------------------------------------------

/** Distribution state tracked per label-set */
export interface HistogramState {
  buckets: number[];
  counts: number[];
  sum: number;
  count: number;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Collection config */
export interface IMetricsCollectionConfig {
  /** Enable metrics collection (default: true) */
  enabled?: boolean;
  /** Collection interval in ms (default: 5000) */
  interval?: number;
  /** Collect Node.js process metrics: heap, GC, event loop (default: true) */
  process?: boolean;
  /** Collect OS-level CPU/memory per child (default: true) */
  system?: boolean;
  /** Collect RPC request count/latency (default: true) */
  rpc?: boolean;
  /**
   * Collect custom app-specific metrics (default: true)
   *
   * NOT IMPLEMENTED — nothing reads this. Metrics recorded through the
   * service's own API are always collected; setting `custom: false` does not
   * turn them off.
   */
  custom?: boolean;
}

/** Storage backend config */
export interface IMetricsStorageConfig {
  /** Storage backend: memory (dev/testing), sqlite (slave), postgres (master) */
  type: 'postgres' | 'sqlite' | 'memory';
  /** Batch size for writes (default: 200) */
  batchSize?: number;
  /** Flush interval in ms (default: 5000) */
  flushInterval?: number;
  /** Maximum queued samples, including writes in flight (default: 50000). */
  maxBufferSize?: number;
  /** Maximum queued JSON bytes (default: 16 MiB); overflow is reported as loss. */
  maxBufferBytes?: number;
}

/** Data retention config */
export interface IMetricsRetentionConfig {
  /** Max age of metrics data (default: '7d') */
  maxAge?: string;
  /** Cleanup interval in ms (default: 3600000 = 1h) */
  cleanupInterval?: number;
}

/** Sync config for slave → master replication */
export interface IMetricsSyncConfig {
  /** Enable sync (default: false, true on slaves) */
  enabled?: boolean;
  /** Callback invoked on each flush with batch for sync */
  onFlush?: (batch: MetricSample[]) => Promise<void>;
}

/** Root module options for TitanMetricsModule.forRoot() */
export interface IMetricsModuleOptions {
  /** Reports background failures; explicit flush/write calls still reject. */
  onError?: (error: Error, operation: 'write' | 'cleanup' | 'sync') => void;
  /** Application / daemon name */
  appName: string;
  /** Global limit on live metric name/label combinations in this registry (default: 10000). */
  maxSeries?: number;
  /** Collection configuration */
  collection?: IMetricsCollectionConfig;
  /** Storage configuration */
  storage?: IMetricsStorageConfig;
  /** Retention configuration */
  retention?: IMetricsRetentionConfig;
  /** Sync configuration for slave → master */
  sync?: IMetricsSyncConfig;
  /** Register as global DI module */
  isGlobal?: boolean;
}

// ---------------------------------------------------------------------------
// Query types
// ---------------------------------------------------------------------------

/** Filter / aggregation params for time-series queries */
export interface MetricsQueryFilter {
  /** Filter by metric name(s) */
  names?: string[];
  /** Filter by app name(s) */
  apps?: string[];
  /** Start time (ISO string or ms) */
  from?: string | number;
  /** End time (ISO string or ms) */
  to?: string | number;
  /** Label filters */
  labels?: Record<string, string>;
  /** Time bucket interval for aggregation (e.g., '1m', '5m', '1h') */
  interval?: string;
  /** Max data points to return */
  limit?: number;
}

/** A named time-series with data points */
export interface MetricsTimeSeries {
  name: string;
  app: string;
  labels: Record<string, string>;
  points: Array<{ timestamp: number; value: number }>;
}

/** Real-time snapshot — one per app plus totals */
export interface MetricsSnapshot {
  timestamp: number;
  apps: Record<string, {
    cpu: number;
    memory: number;
    requests: number;
    errors: number;
    instances: number;
    status: string;
    latency?: { p50: number; p95: number; p99: number; mean: number };
  }>;
  totals: {
    cpu: number;
    memory: number;
    apps: number;
    onlineApps: number;
  };
}

// ---------------------------------------------------------------------------
// Storage interface
// ---------------------------------------------------------------------------

/** Options for `getLatest` queries. */
export interface IMetricsLatestOptions {
  /**
   * Drop apps whose freshest `app_status` sample is older than this many ms.
   *
   * Defends against "ghost apps" — entries in the ring buffer for apps the
   * orchestrator no longer reports (renamed, removed, dev-mode reload, etc.)
   * that would otherwise inflate `totals.apps` with offline placeholders.
   *
   * When undefined, no staleness filter is applied (legacy behaviour).
   */
  staleAfterMs?: number;
}

/** Committed work in one bounded retention pass. A full last page is
 * conservatively treated as backlog until the next pass proves otherwise. */
export interface MetricsCleanupResult {
  removed: number;
  batches: number;
  more: boolean;
  /** Maintenance yielded before completing the traversal. Expiry is still unconfirmed. */
  deferred?: 'index-vacuum' | 'vacuum-wal' | 'slow-write' | 'time-budget';
}

/** Pluggable storage backend contract */
export interface IMetricsStorage {
  /** Optional archive cadence for untyped local observations. False keeps the
   * value live only. The storage must include it in getLatest until stale.
   * When hasRoom is false, refresh live values without advancing the archive
   * cursor. Returning true then counts a dropped archive sample.
   * Caller IDs, typed measurements and durable receipts bypass it. */
  archiveObservation?(sample: MetricSample, hasRoom: boolean): boolean;
  /** Missing capabilities mean unknown, never proof of durability. */
  readonly capabilities?: MetricsStorageCapabilities;
  /** Includes transactions submitted directly to the backend, such as replication receipts. */
  readonly writing?: boolean;
  /** Resolves after the storage completes the write; rejects on failure. */
  write(samples: MetricSample[]): Promise<void>;
  /** Query time-series (supports time-bucket aggregation) */
  query(filter: MetricsQueryFilter): Promise<MetricsTimeSeries[]>;
  /** Latest snapshot per app — optionally filtered to live apps only */
  getLatest(apps?: string[], opts?: IMetricsLatestOptions): Promise<MetricsSnapshot>;
  /** Delete data older than maxAgeMs */
  cleanup(maxAgeMs: number): Promise<void | MetricsCleanupResult>;
  /** Permanently drop every sample for a named app (e.g., on stack delete) */
  evictApp(app: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Service interface
// ---------------------------------------------------------------------------

/** Public contract for the metrics service */
export interface IMetricsService {
  /** Await a database commit. Volatile/unknown storage cannot issue this receipt. */
  recordDurable(samples: MetricSample[]): Promise<MetricsWriteReceipt>;
  getStorageStatus(): MetricsStorageStatus;
  /** Record a single metric sample */
  record(sample: MetricSample): void;
  /** Record a batch of samples */
  recordBatch(samples: MetricSample[]): void;
  /**
   * Typed record (T#74) — writes to BOTH the in-memory Prometheus
   * registry (with correct counter / gauge / histogram semantics)
   * AND the long-term storage layer. The single source of truth
   * for callers that previously had to choose between
   * `record(sample)` (storage-correct but registry-type-ambiguous)
   * and `getRegistry().counter(...)` (registry-correct but
   * storage-invisible). Use this for any metric you want to
   * appear in BOTH `/metrics` exposition AND `querySeries()`.
   */
  recordTyped(
    type: 'counter' | 'gauge' | 'histogram',
    name: string,
    labels: Record<string, string>,
    value: number,
  ): void;
  /** Get current snapshot (latest values per app) */
  getSnapshot(): Promise<MetricsSnapshot>;
  /** Query time-series data with optional bucketing */
  querySeries(filter: MetricsQueryFilter): Promise<MetricsTimeSeries[]>;
  /** Get metrics in Prometheus text format */
  getPrometheusText(): Promise<string>;
  /** Start periodic collection */
  start(): void;
  /** Stop collection and flush buffers */
  stop(): Promise<void>;
  /** Force flush buffered samples to storage */
  flush(): Promise<void>;
  /** Run retention cleanup */
  cleanup(): Promise<void>;
  /**
   * Permanently drop every sample for the named app from storage AND the
   * in-memory registry. Use when an app is definitively removed (stack
   * deleted, app un-registered) so it cannot show up as a "ghost offline"
   * in subsequent snapshots.
   */
  evictApp(app: string): Promise<void>;
  /**
   * Direct access to the in-memory registry — used by consumers that
   * need to pre-register metric definitions with descriptive HELP text
   * and explicit label sets, or write counters/gauges/histograms by
   * name without constructing MetricSample objects.
   */
  getRegistry(): IMetricsRegistry;
}

export interface MetricsSeriesStatus {
  activeSeries: number;
  maxSeries: number;
  /** Number of named families, including explicit definitions without samples. */
  families: number;
  /** Cumulative capacity evictions for this registry, excluding manual removals. */
  evictedSeries: number;
}

/** Subset of MetricsRegistry that consumers depend on. */
export interface IMetricsRegistry {
  getSeriesStatus(): MetricsSeriesStatus;
  /** Project a raw observation into the registered family. Unknown families default to gauges. */
  record(sample: MetricSample): void;
  define(def: MetricDefinition): void;
  counter(name: string, labels?: Record<string, string>, delta?: number): void;
  gauge(name: string, labels: Record<string, string>, value: number): void;
  histogram(name: string, labels: Record<string, string>, value: number): void;
}

export interface MetricsStorageCapabilities {
  type: 'memory' | 'postgres' | 'sqlite' | 'custom';
  durability: 'persistent' | 'volatile' | 'unknown';
}

export interface MetricsWriteReceipt {
  durability: 'persistent';
  samples: number;
  committedAt: string;
}

/** Counts describe this process; database history survives its restart. */
export interface MetricsStorageStatus extends MetricsStorageCapabilities {
  /** Local observations kept live but omitted from the archive by policy. */
  sampledOut?: number;
  pendingSamples: number;
  capacity: number;
  pendingBytes: number;
  capacityBytes: number;
  oldestPendingAt: string | null;
  writing: boolean;
  writtenSamples: number;
  droppedSamples: number;
  failedWrites: number;
  lastWriteAt: string | null;
  lastError: string | null;
  cleanupError: string | null;
  /** Original due time when PostgreSQL has not confirmed a complete sweep for a full cleanup interval. */
  overdueSweepDueAt?: string;
  lastCleanup?: MetricsCleanupResult & { completedAt: string; maxAgeMs: number };
  syncError: string | null;
}
