import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { DatabaseConnection } from 'kysely';
import type { DatabaseQueryCounters, DatabaseQueryMetrics } from './database.types.js';

// Tag the caller, never the text of a probe. An application can execute the
// exact same statement concurrently on another connection.
const probing = new AsyncLocalStorage<boolean>();
export function runHealthQuery<T>(work: () => Promise<T>): Promise<T> {
  return probing.run(true, work);
}

export function emptyQueryCounters(): DatabaseQueryCounters {
  return { queryCount: 0, errorCount: 0, slowQueryCount: 0, totalQueryTime: 0 };
}

export function addQueryCounters(sum: DatabaseQueryCounters, sample: DatabaseQueryCounters): void {
  sum.queryCount += sample.queryCount;
  sum.slowQueryCount += sample.slowQueryCount;
  sum.errorCount += sample.errorCount;
  sum.totalQueryTime += sample.totalQueryTime;
}

/** One meter per physical pool. Never keep a query, row, parameter or exception. */
export class QueryMeter {
  private generation = randomUUID();
  private application = emptyQueryCounters();
  private health = emptyQueryCounters();
  private attached = false;

  constructor(private readonly thresholdMs: number) {}

  reset(): void {
    // The driver call captures the old counters at dispatch. Its completion
    // cannot reappear after a reset, even when the same connection is reused.
    this.application = emptyQueryCounters();
    this.health = emptyQueryCounters();
    this.generation = randomUUID();
  }

  snapshot(connected: boolean): DatabaseQueryMetrics {
    return {
      ...this.application, available: connected && this.attached,
      generation: this.generation, slowQueryThresholdMs: this.thresholdMs,
      healthQueries: { ...this.health },
    };
  }

  private start() {
    const counters = probing.getStore() ? this.health : this.application;
    const start = performance.now();
    return (failed: boolean) => {
      const elapsed = performance.now() - start;
      counters.queryCount++;
      counters.totalQueryTime += elapsed;
      if (elapsed >= this.thresholdMs) counters.slowQueryCount++;
      if (failed) counters.errorCount++;
    };
  }

  // Kysely invokes this hook once per new connection, before optional debug
  // logging. Keep its identity and receiver for transactions and cancellation.
  readonly onCreateConnection = async (connection: DatabaseConnection): Promise<void> => {
    const execute: DatabaseConnection['executeQuery'] = connection.executeQuery.bind(connection);
    const stream: DatabaseConnection['streamQuery'] = connection.streamQuery.bind(connection);
    const start = () => this.start();
    connection.executeQuery = async <R>(...args: Parameters<DatabaseConnection['executeQuery']>) => {
      const finish = start();
      let failed = true;
      try {
        const result = await execute<R>(...args);
        failed = false;
        return result;
      } finally {
        finish(failed);
      }
    };
    connection.streamQuery = async function* measuredStream<R>(...args: Parameters<DatabaseConnection['streamQuery']>) {
      const finish = start();
      let failed = false;
      try {
        yield* stream<R>(...args);
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        finish(failed);
      }
    };
    this.attached = true;
  };
}
