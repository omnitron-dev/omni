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
  maxSeries: 10_000,
  storage: { type: 'memory' },
});
```

Add this dynamic module to the `imports` of an existing Titan application.

For persistent history, provide `METRICS_STORAGE_TOKEN` with a SQL adapter and your existing Kysely connection. Apply the adapter's schema through the application's migration workflow. A persistent configuration never silently falls back to memory.

`record` and `recordBatch` enqueue measurements; `flush` awaits accepted writes. `recordDurable` requires persistent storage and returns commit evidence. Preserve measurement IDs across uncertain replies; reusing an ID with different content rejects.

Source labels must fit 64 keys and 8,192 UTF-8 bytes of JSON, including
the implicit `app` label for daemon metrics. The replication receiver
validates the source budget before assigning `node` from the authenticated
connection. A sample exceeding the source limits
increments `droppedSamples` before buffering and leaves subsequent writes
unblocked. Direct SQL and durable writes reject invalid input.

`getStorageStatus()` reports queued and in-flight work, losses and errors. Await `stop()` before disposing an independently constructed service. SQL adapters enforce their durability settings; a database commit is not proof of backups or replica availability.

## Live series and snapshots

`maxSeries` defaults to 10,000 per registry. Set a positive integer on the module or service, or pass it as the second argument to `new MetricsRegistry(buckets, maxSeries)`. Each distinct metric name and label set occupies one slot across all metric types. A histogram occupies one slot including all its buckets. A new series at capacity evicts the least recently written series. Scrapes and reads leave this order unchanged.

Use `service.getRegistry().getSeriesStatus()` to read `activeSeries`, `maxSeries`, `families` and cumulative capacity losses in `evictedSeries`. A later write to an evicted series starts fresh. Eviction leaves queued observations and stored history intact. The limit counts series, so keep label values and histogram bucket arrays small. Reserve `define()` for a fixed schema. Explicit definitions survive `reset()` and the last series leaving a family. Automatic names disappear with their last series. `clear()` also drops the explicit schema.

`registry.snapshot()` reports live values with the read timestamp and emits a sum and count per histogram. `service.getSnapshot()` reads the latest stored observations per application. When using the process collector, supply one row per process per poll. The collector emits one sample per reported metric and app with labels `app` and `source="child"`. It sums CPU, memory and absolute RPC totals across current workers, counts instances, and reports the youngest uptime. CPU may exceed 100% and process replacement may lower totals. If any status is supplied, all workers must report online for `app_status` to equal 1. Missing measurements emit no new value. Per-method RPC deltas remain available in series queries without replacing the app totals.

If polls overlap, a late result cannot replace a newer published snapshot or start a second drain for it. Independent batches of method deltas can arrive in any order within a run. Stopping the collector invalidates all outstanding results, including those arriving after a restart.

## Access to the standalone RPC service

Give the Netron caller the appropriate role before upgrading. These grants apply to `MetricsRpcService`. A host with its own metrics service can impose additional checks.

| Method | Required access |
| --- | --- |
| `getSnapshot`, `querySeries`, `getPrometheusText` | Anonymous reads allowed |
| `getStorageStatus` | Authenticated caller |
| `flush` | `operator`, `service_role` or `admin` |
| `cleanup`, `evictApp` | `admin` |

Limit access to the monitoring network. Metric names and labels can identify services, methods and failure rates.

## SQLite retention

The first automatic check runs within 30 seconds of startup. Each pass deletes one page of samples older than `retention.maxAge` using the timestamp index. The page starts at 64 rows and adjusts between 1 and 256 based on elapsed time. A slow disk can still delay a single statement.

When a page fills, the service checks again within 250 ms. An active write or a full batch waiting for storage takes priority. Once the backlog clears, checks return to `retention.cleanupInterval`. A failed pass retries within 30 seconds. Inspect `getStorageStatus().lastCleanup` alongside `pendingSamples`, `oldestPendingAt`, `droppedSamples` and `failedWrites`. Replication maintains its own retention policy.

## PostgreSQL retention

Set `retention.maxAge` to the history window. The service starts maintenance within 30 seconds and uses `retention.cleanupInterval` between completed sweeps. Each PostgreSQL pass takes at most 32 pages of up to 1,000 expired samples. If acquiring a connection or reading vacuum progress exhausts the ten-second budget, the pass reports `deferred: 'time-budget'` before starting another deletion. Statements already in progress have their own timeouts. Only a cancelled deletion reduces the next page size and reverses the traversal from the last committed boundaries.

Inspect `getStorageStatus().lastCleanup` for the last pass, its committed row count, time and `more` flag. PostgreSQL index maintenance on this table yields `deferred: 'index-vacuum'`. During heap cleanup, an observed WAL insert, write or sync wait by the vacuum worker on this table yields `deferred: 'vacuum-wal'`. Cleanup can proceed during an ordinary heap read. When a write has already taken half the configured statement timeout, cleanup yields `deferred: 'slow-write'` before issuing a deletion. Each deferral preserves the last committed boundary and any prior `cleanupError`. The first retry runs within 30 seconds. Repeated cancellations or deferrals increase the delay up to five minutes, capped by the cleanup interval. A successful pass resets the delay and clears the error.

When a slow writer blocks a pass before the first page, the existing retry timer checks the local writer flag and queue once per second until the original deadline. An idle interval can start one ordinary pass early, including after a replication commit outside the local queue. Waiting for that interval sends no SQL. A busy writer keeps the original retry deadline. A pass that already committed a page keeps its normal pacing.

A full local batch waiting for storage defers the scheduled sweep. Once a committed write brings the queue below the threshold, the scheduler checks again within one second. If a pass fills every 1,000-row page, takes less than 2.5 seconds including commits and reports more work without a deferral, the next pass waits the longer of twice the elapsed time or one second per page, up to 30 seconds. The configured cleanup interval caps both delays. A short page, cancellation or slow commit retains the usual pacing.

When a PostgreSQL sweep remains incomplete for an entire cleanup interval, `getStorageStatus().overdueSweepDueAt` reports the first due time in this process. The warning persists across partial progress until the database confirms a complete sweep. A writer blocked on WAL can also delay retention. Check confirmed writes, dropped samples and the storage device before increasing cleanup work.

`writing` includes replication receipt transactions through commit or rollback. `pendingSamples` and `writtenSamples` count local samples. A zero local queue can coincide with an active replication write.

For replicated samples, `withReceiptTransaction` applies the statement timeout before the claim and tracks the writer through the commit. A failed transaction leaves the sender responsible for retrying the same sample identities. PostgreSQL vacuum makes deleted space available for reuse inside the database. The filesystem allocation can remain high.

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
