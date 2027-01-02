/**
 * Database Health Indicator
 *
 * Provides health check functionality for database connections.
 */

import { Injectable, Inject } from '@omnitron-dev/titan/decorators';
import { createHash } from 'node:crypto';
import { addQueryCounters, emptyQueryCounters, runHealthQuery } from './query-metrics.js';
import type { Pool } from 'pg';
import { DatabaseManager } from './database.manager.js';
import { DATABASE_MANAGER } from './database.constants.js';
import type {
  DatabaseHealthCheckResult,
  ConnectionHealthStatus,
  DatabaseMetrics,
  DatabaseQueryMetrics,
} from './database.types.js';
import { createNullLogger, type ILogger } from '@omnitron-dev/titan/module/logger';
import { checkDatabaseHealth, type HealthCheckResult } from '@kysera/infra';

@Injectable()
export class DatabaseHealthIndicator {
  private logger: ILogger;

  constructor(
    @Inject(DATABASE_MANAGER) private manager: DatabaseManager,
    logger?: ILogger
  ) {
    this.logger = logger ? logger.child({ module: 'DatabaseHealthIndicator' }) : createNullLogger();
  }

  async check(): Promise<DatabaseHealthCheckResult> {
    const checks = await Promise.all(this.manager.getConnectionNames().map(name => this.checkConnection(name)));
    const connections = Object.fromEntries(checks.map(check => [check.name, check]));
    const statuses = checks.map(check => check.status);
    const hasError = !statuses.length || statuses.some((s) => s === 'error' || s === 'disconnected');
    const allHealthy = statuses.every((s) => s === 'connected');
    const status = hasError ? 'unhealthy' : allHealthy ? 'healthy' : 'degraded';

    const metrics = this.getMetrics();

    return { status, connections, metrics };
  }

  async checkConnection(name: string): Promise<ConnectionHealthStatus> {
    const startTime = Date.now();

    try {
      if (!this.manager.isConnected(name)) {
        return { name, status: 'disconnected', error: 'Connection not established' };
      }

      // Manual and periodic checks share the manager's one in-flight query,
      // deadline cleanup and check against a concurrent connection replacement.
      const probe = await this.manager.checkConnectionHealth(name);
      if (!probe.healthy) return { name, status: 'error', latency: probe.latency, error: probe.error };
      const latency = probe.latency ?? Date.now() - startTime;
      const pool = this.manager.getPool(name);
      const poolStats = this.getPoolStatistics(pool);

      return { name, status: 'connected', latency, pool: poolStats };
    } catch (error) {
      const latency = Date.now() - startTime;
      this.logger.warn({ name, error, latency }, 'Database health check failed');
      return { name, status: 'error', latency, error: (error as Error).message };
    }
  }

  private getPoolStatistics(pool: unknown): ConnectionHealthStatus['pool'] | undefined {
    if (!pool) return undefined;

    try {
      // Structural, like the mysql branch below it. `instanceof Pool` needed
      // `pg` at module load — which is what made a Postgres-only application
      // unable to import this package without `mysql2` and `better-sqlite3`
      // installed beside it — and it is also false across two copies of `pg`
      // in one tree, so a real pool would report nothing and say nothing.
      const pg = pool as Partial<Pool>;
      if (typeof pg.totalCount === 'number' && typeof pg.idleCount === 'number') {
        return {
          total: pg.totalCount,
          active: pg.totalCount - pg.idleCount,
          idle: pg.idleCount,
          waiting: pg.waitingCount ?? 0,
        };
      }

      if (pool && typeof (pool as { _allConnections?: unknown })._allConnections !== 'undefined') {
        const mysql = pool as {
          _allConnections?: { length: number };
          _freeConnections?: { length: number };
          _connectionQueue?: { length: number };
        };
        const total = mysql._allConnections?.length ?? 0;
        const idle = mysql._freeConnections?.length;
        return { total, active: idle === undefined ? 0 : Math.max(0, total - idle),
          idle: idle ?? 0, waiting: mysql._connectionQueue?.length ?? 0 };
      }

      return undefined;
    } catch {
      return undefined;
    }
  }

  private getMetrics(): DatabaseMetrics & DatabaseQueryMetrics {
    const samples = Object.values(this.manager.getMetrics());
    const aggregated = {
      ...emptyQueryCounters(),
      healthQueries: emptyQueryCounters(),
      available: samples.length > 0 && samples.every(sample => sample.available),
      // Rotates even if a replaced pool has already surpassed its old count.
      generation: createHash('sha256').update(samples.map(sample => sample.generation).sort().join('/')).digest('hex'),
      slowQueryThresholdMs: this.manager.slowQueryThresholdMs,
      averageQueryTime: 0,
      connectionCount: samples.length,
      transactionCount: 0,
      rollbackCount: 0,
    };

    for (const sample of samples) {
      addQueryCounters(aggregated, sample);
      addQueryCounters(aggregated.healthQueries, sample.healthQueries);
    }

    if (aggregated.queryCount > 0) {
      aggregated.averageQueryTime = aggregated.totalQueryTime / aggregated.queryCount;
    }

    return aggregated;
  }

  async isHealthy(): Promise<boolean> {
    const result = await this.check();
    return result.status === 'healthy';
  }

  async testConnection(name?: string): Promise<boolean> {
    try {
      await this.manager.getConnection(name);
      return (await this.manager.checkConnectionHealth(name)).healthy;
    } catch (error) {
      this.logger.error({ name, error }, 'Connection test failed');
      return false;
    }
  }

  async kyseraHealthCheck(name?: string): Promise<HealthCheckResult> {
    const db = await this.manager.getConnection(name);
    return runHealthQuery(() => checkDatabaseHealth(db));
  }

  async getCircuitBreakerState(name?: string): Promise<
    | { state: string; failures: number; isOpen: boolean }
    | undefined
  > {
    const breaker = this.manager.getCircuitBreaker(name);
    if (!breaker) return undefined;

    const state = await breaker.getState();
    return { state: state.state, failures: state.failures, isOpen: state.state === 'open' };
  }
}
