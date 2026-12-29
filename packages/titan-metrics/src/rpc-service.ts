/**
 * Titan Metrics — Netron RPC Service
 *
 * Exposes metrics over Netron for the webapp dashboard and CLI.
 *
 * @module titan-metrics
 */

import { Service, Public } from '@omnitron-dev/titan/decorators';
import type {
  IMetricsService,
  MetricsSnapshot,
  MetricsQueryFilter,
  MetricsTimeSeries,
  MetricsStorageStatus,
} from './types.js';

/**
 * Scraping, snapshots and series expose service and method names in the
 * labels. Restrict this endpoint to the monitoring network. Diagnostics
 * require an identity and maintenance calls carry explicit Netron roles.
 */
@Service({ name: 'OmnitronMetrics' })
export class MetricsRpcService {
  constructor(private readonly metrics: IMetricsService) {}

  /** Authenticated operational diagnostics; contains no database credentials. */
  @Public({ auth: true })
  async getStorageStatus(): Promise<MetricsStorageStatus> {
    return this.metrics.getStorageStatus();
  }

  /**
   * Get a real-time snapshot of all app metrics.
   * Used by the dashboard overview.
   */
  @Public({ auth: { allowAnonymous: true } })
  async getSnapshot(): Promise<MetricsSnapshot> {
    return this.metrics.getSnapshot();
  }

  /**
   * Query time-series data with optional time-bucket aggregation.
   * Used by charts and detailed views.
   */
  @Public({ auth: { allowAnonymous: true } })
  async querySeries(filter: MetricsQueryFilter): Promise<MetricsTimeSeries[]> {
    return this.metrics.querySeries(filter);
  }

  /**
   * Get all metrics in Prometheus exposition text format.
   * Can be scraped by external monitoring systems.
   */
  @Public({ auth: { allowAnonymous: true } })
  async getPrometheusText(): Promise<string> {
    return this.metrics.getPrometheusText();
  }

  /**
   * Trigger retention cleanup manually.
   */
  @Public({ auth: { roles: ['admin'] } })
  async cleanup(): Promise<{ cleaned: boolean }> {
    await this.metrics.cleanup();
    return { cleaned: true };
  }

  /**
   * Force flush buffered metrics to storage.
   */
  @Public({ auth: { roles: ['admin', 'operator', 'service_role'] } })
  async flush(): Promise<{ flushed: boolean }> {
    await this.metrics.flush();
    return { flushed: true };
  }

  /**
   * Permanently drop every sample for a named app. Used by orchestrators
   * when an app is definitively removed (stack delete, app un-registered)
   * so it doesn't linger as a "ghost offline" entry in subsequent snapshots.
   */
  @Public({ auth: { roles: ['admin'] } })
  async evictApp(data: { app: string }): Promise<{ evicted: boolean }> {
    await this.metrics.evictApp(data.app);
    return { evicted: true };
  }
}
