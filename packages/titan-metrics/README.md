# @omnitron-dev/titan-metrics

Application measurements, time-series queries and storage diagnostics for Titan.

## Capabilities

- Counters, gauges, histograms and configurable collection.
- Memory storage or explicit PostgreSQL/SQLite adapters.
- Commit receipts, bounded buffering and observable write failures.

## Quick start

```sh
pnpm add @omnitron-dev/titan-metrics
```

```ts
import { TitanMetricsModule } from '@omnitron-dev/titan-metrics';

export const metrics = TitanMetricsModule.forRoot({
  appName: 'api',
  storage: { type: 'memory' },
});
```

Add this dynamic module to the `imports` of an existing Titan application.

For persistent history, provide `METRICS_STORAGE_TOKEN` with a SQL adapter and your existing Kysely connection. Apply the adapter's schema through the application's migration workflow. A persistent configuration never silently falls back to memory.

`record` and `recordBatch` enqueue measurements; `flush` awaits accepted writes. `recordDurable` requires persistent storage and returns commit evidence. Preserve measurement IDs across uncertain replies; reusing an ID with different content rejects.

`getStorageStatus()` reports queued and in-flight work, losses and errors. Await `stop()` before disposing an independently constructed service. SQL adapters enforce their durability settings; a database commit is not proof of backups or replica availability.

## SQLite retention

The first automatic check runs within 30 seconds of startup. Each pass deletes one page of samples older than `retention.maxAge` using the timestamp index. The page starts at 64 rows and adjusts between 1 and 256 based on elapsed time. A slow disk can still delay a single statement.

When a page fills, the service checks again within 250 ms. An active write or a full batch waiting for storage takes priority. Once the backlog clears, checks return to `retention.cleanupInterval`. A failed pass retries within 30 seconds. Inspect `getStorageStatus().lastCleanup` alongside `pendingSamples`, `oldestPendingAt`, `droppedSamples` and `failedWrites`. Replication maintains its own retention policy.

## PostgreSQL retention

Set `retention.maxAge` to the history window. The service starts maintenance within 30 seconds and uses `retention.cleanupInterval` between completed sweeps. Each pass takes at most 32 pages of up to 1,000 expired samples. It stops issuing pages after ten seconds. Each statement has its own timeout. A timeout reduces the size of the next page.

Inspect `getStorageStatus().lastCleanup` for the last pass, its committed row count, time and `more` flag. If PostgreSQL reports index maintenance on this table in the current database, retention returns `deferred: 'index-vacuum'` and preserves the last committed boundary and any prior `cleanupError`. The first retry runs within 30 seconds. Repeated cancellations or index maintenance increase the delay up to five minutes, capped by the cleanup interval. A successful pass resets the delay and clears the error.

For replicated samples, `withReceiptTransaction` applies the statement timeout before the claim and tracks the writer through the commit. A failed transaction leaves the sender responsible for retrying the same sample identities. PostgreSQL vacuum makes deleted space available for reuse inside the database. The filesystem allocation can remain high.

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
