---
module: titan-metrics
title: "Metrics Module"
tags: [metrics, prometheus, counters, gauges, histograms]
summary: "Native metrics collection: counters, gauges, histograms with in-memory, Postgres, and SQLite storage"
depends_on: [titan/nexus]
---

## Metric Types

```typescript
// Counter (monotonically increasing)
metrics.recordTyped('counter', 'http_requests_total', { method: 'GET', path: '/api/users' }, 1);

// Gauge (can go up and down)
metrics.recordTyped('gauge', 'active_connections', {}, 42);

// Histogram (distribution of values)
metrics.recordTyped('histogram', 'request_duration_ms', {}, 23.5);
```

A counter observation is an increment, a histogram observation is one measured
value, and a gauge observation replaces its previous value. Every label set of
a metric name belongs to the same family. A conflicting typed write or
declaration throws before changing a series.

For a sample that is already durable, `metrics.getRegistry().record(sample)`
updates only the in-memory exposition. It uses the registered family and keeps
the sample's labels. Unknown names initially expose their latest value as a
gauge. A later explicit gauge declaration retains those values. A later counter
or histogram declaration starts a new aggregate with typed observations.
Historical raw samples remain available in storage.

## Registry capacity

Set `maxSeries` on `TitanMetricsModule.forRoot` or `MetricsService` to bound the
registry across all names and label sets. The default is 10,000. At the limit,
a new series replaces the least recently updated one. A histogram and its
buckets use one slot. Reads leave recency unchanged. Inspect the live count,
limit, family count and lifetime capacity evictions with
`metrics.getRegistry().getSeriesStatus()`. Keep explicit definitions static.
Their types survive capacity eviction and reset so raw observations still
reach the right family. Automatic names expire with their last series.

Collector process snapshots group workers by application, omitting PID.
Each poll sums current CPU, memory, requests and errors, counts workers and
uses their minimum reported uptime. RPC totals can decrease after a restart.
The storage snapshot prefers the aggregate over a method-level observation.
Queries retain the original method series.

## Decorator
```typescript
@Metrics('users.get')
async getUser(id: string): Promise<User> { /* auto-instrumented */ }
```

## Storage Backends
- **MemoryMetricsStorage** — Default, in-process
- **PostgresMetricsStorage** — For persistent historical metrics
- **SQLiteMetricsStorage** — For lightweight persistence

SQL `write()` awaits commit; `writeInTransaction()` participates in a caller's
transaction. An optional transactional `afterWrite` callback can enqueue an
outbox without a second commit. Preserve sample IDs across retries. For a
new PostgreSQL database register `METRICS_POSTGRES_SCHEMA_V2` with the
application's migration runner. SQLite initializes its own tables.

The V2 lookup orders points by metric name, application and time. The series
digest remains on every row for grouping and replay. Time, application,
label and primary key indexes are unchanged. The sample format is identical.

Keep published V1 migrations pinned to V1. Both arrays create a fresh table.
An existing database needs a separately reviewed index replacement. Budget
for both indexes, temporary files, WAL and rollback before starting. Build
`metrics_samples_name_app_time` concurrently outside the migration transaction.
Check its definition, readiness and validity, compare plans and results for
time ranges, app filters, labels and individual series on representative data.
Retain the original index until these checks pass. A timeout requires a catalog
check before retry. Retire only the verified obsolete index in an approved
maintenance window. Deploying the package alone makes no database changes.

A source sample has up to 64 labels including the normalized `app`. The JSON
encoding of those labels can occupy up to 8192 UTF-8 bytes. Receivers validate
the original payload before assigning `node` from the authenticated connection.
Only `writeInTransaction(transaction, samples, sender)` can store that additional
label outside the source budget. It must equal the trusted sender ID (up to
128 characters). Never obtain the sender argument from a sample. The stored
series and reconciliation receipt include the assigned node. Retry a missing
reply with the original sample ID and preserve any earlier rejection receipt.

Synchronous `record*` methods use a bounded volatile queue. `recordDurable()`
returns a persistent receipt or rejects; `getStorageStatus()` exposes pending
samples/bytes, last completed write, errors and losses. `flush()` and `stop()` wait
for in-flight writes. SQL adapters have no independent queue. Optional Kysely
and driver dependencies are needed only for SQL storage.
