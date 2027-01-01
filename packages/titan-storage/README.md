# @omnitron-dev/titan-storage

Object storage for Titan applications through one interface with S3 and local filesystem adapters.

## Capabilities

- Object reads and writes, ranges, metadata, listing and copying.
- Multipart uploads and bulk deletion.
- Only the selected backend is instantiated.

## Quick start

```sh
pnpm add @omnitron-dev/titan-storage
```

```ts
import { StorageModule } from '@omnitron-dev/titan-storage';

export const storage = StorageModule.forRoot({ backend: 'local' });
```

Add this dynamic module to the `imports` of an existing Titan application.

Provide Titan config and logger modules, then inject `STORAGE_ADAPTER`. Configure `storage.local.basePath` explicitly for durable data; the default is `./data/storage` relative to the application directory. The first storage operation initializes the local root.

For S3, select `backend: 's3'` and configure `storage.s3`. Applications own authorization, quotas, content validation and retention. Local multipart bookkeeping is process-local; use S3 when sessions must survive process restarts or span instances. Permission and I/O errors remain errors; only a missing object means absence.

Pass the original object keys to `copy({ sourceKey, destinationKey })`, including any Unicode characters, spaces or percent signs. The S3 adapter encodes the source for the `CopyObject` header. For example, `reports/a%2Fb` and `reports/a/b` identify different objects.

Pass an `AbortSignal` to `get(key, { signal })` or `head(key, { signal })` to cancel a pending read.
For example, Netron routes can pass `request.signal` so a disconnected client releases a pending S3 request.
The signal also stops the Node.js stream returned by `get` for S3 and local files, including range reads.
Handle errors while consuming the body and destroy it if you stop reading early.

S3 `list()` returns a continuation token only on a truncated page. It rejects a missing, blank or
unchanged token. Pass the token through unchanged and track previous tokens when reading multiple
pages. The built-in `getStorageInfo()` scan also detects longer cycles and shares a cold scan
across simultaneous callers. Only a complete scan populates the cache.

## Binding a scheduled job to one S3 store

The scheduler must check the current owner, generation, operation, deadline and destination
against the approved job before dispatch. Load the expected `S3Destination` from a trusted
plan independently of the adapter's config. It contains only the exact `endpoint` string
(an explicit HTTP or HTTPS origin), `bucket`, `region` and `forcePathStyle`. The effective
defaults for the last two are `us-east-1` and `true`. Keep credentials, config, clients and
raw SDK errors inside the trusted process.

An application using dependency injection can pin its initialized `STORAGE_ADAPTER` before
use. Require `storage instanceof S3Adapter` and call `storage.assertDestination(expected)`.
An independent scheduler can create its own instance with the same check.

```ts
import { S3Adapter } from '@omnitron-dev/titan-storage';

const storage = await S3Adapter.createVerified(config, logger, expected);
try {
  // Use this same adapter for the write and any HEAD or GET during reconciliation.
  await runApprovedJob(storage);
} finally {
  storage.onDestroy();
}
```

Verification compares the initialized destination and current configuration without a
network request. Once pinned, the adapter checks configuration and the resolved HTTP route
before each SDK request, including retries. A mismatch stops dispatch. Recreate the instance
after changing settings or rotating credentials. This check cannot identify storage behind
a DNS name or proxy, cancel already dispatched operations, or establish authorization.

On a pinned adapter, single-attempt PUT and its reconciliation reads (HEAD and GET)
also verify the exact serialized object key, method, host and query before dispatch.
Pass literal keys without dot segments, backslashes or control characters. A changed
destination before a successful PUT response leaves the outcome unknown. A read whose
destination changed cannot supply evidence for that job.

## Counting a prefix for quota reconciliation

Use `await storage.scanPrefix(expected, prefix, { signal, maxPages })` with an
approved destination, a nonempty literal prefix and a bounded deadline. Include
the trailing slash when counting a directory. Each call reads fresh ordered
pages, rejects missing sizes, repeated keys and incomplete pagination, and
returns `{ usedBytes, objectCount }` only after the final page. An exception
leaves the previous quota in force.

This counts current logical objects in a general-purpose bucket. The scheduler
must exclude concurrent changes across all writers through the accounting
commit and include outstanding reservations. Account separately for old
versions, unfinished uploads and the physical disk reserve.

## Deleting one approved S3 object version

Use `await storage.deleteVersionOnce(expected, key, versionId)` on the private
`S3Adapter` returned by `S3Adapter.createVerified`. The scheduler must first
verify the caller, original operation, destination, key and immutable object
version against a durable receipt. Exclude delete markers and confirm that
removing this version may safely expose any older version. Claim the removal
in the durable journal before calling the adapter. Each call is a separate
attempt. Keep permission to delete versions out of ordinary application roles.

Pass the literal version ID returned by the store. The method rejects empty
IDs, the mutable S3 null version, wildcards and ambiguous paths. It checks
the resolved route, key and version again before dispatch. The SDK makes
at most one DELETE attempt without following redirects. Ordinary `delete`
and `deleteMany` keep their existing contract.

A matching HTTP 204 confirmation returns `{ versionId }`. After dispatch any
missing or conflicting receipt, transport failure or unsuccessful response
raises `S3DeleteVersionOutcomeUnknownError` with code
`S3_DELETE_VERSION_OUTCOME_UNKNOWN`. Retain the hold and reconcile by
operation ID. Never retry the delete or fall back to key-only deletion.
Before crediting any space, verify removal of the exact version against an
authoritative version inventory and record the application outcome. A normal
prefix scan sees only current objects. It cannot prove version removal.

## Single-attempt S3 uploads

Use `singleAttempt: true` when the application must reconcile an uncertain write before
submitting another one. The Node.js S3 adapter limits that `PutObject` call to one AWS SDK
attempt and disables SDK region redirects. The default PUT policy, concurrent requests,
reads, copies and multipart operations keep their usual retry settings. The local filesystem
adapter already writes without network retries.

```ts
import { S3PutAcknowledgementError, S3PutOutcomeUnknownError, type StorageAdapter } from '@omnitron-dev/titan-storage';

async function upload(storage: StorageAdapter, key: string, bytes: Buffer, operationId: string) {
  try {
    const receipt = await storage.put(key, bytes, {
      contentType: 'application/octet-stream',
      metadata: { operation: operationId },
      singleAttempt: true,
    });
    return { outcome: 'acknowledged', receipt } as const;
  } catch (error) {
    if (error instanceof S3PutAcknowledgementError) {
      return { outcome: 'missing-receipt', key, operationId } as const;
    }
    if (!(error instanceof S3PutOutcomeUnknownError)) throw error;
    return { outcome: 'unknown', key: error.key, operationId } as const;
  }
}
```

Record a unique key, operation ID and expected content digest before dispatch. A lost connection,
HTTP 408 or an ambiguous server failure can leave the object stored. In this mode the adapter
throws `S3PutOutcomeUnknownError` with code `S3_PUT_OUTCOME_UNKNOWN`, the original `key` and
the underlying `cause`. The Node.js client also stops at HTTP 301 and 307 without following
`Location`, even when the normal SDK retry policy allows multiple attempts.
Request validation failures and explicit rejections such as HTTP 403, HTTP 507 or
`XMinioStorageFull` retain the original error. HTTP 507 alone does not identify the provider.

A successful HTTP response with a missing or blank ETag raises `S3PutAcknowledgementError`
with code `S3_PUT_ACKNOWLEDGEMENT_MISSING`. This is a separate reason to stop. Neither this
error nor a later successful read proves that the application committed the operation.
Only accept durable application evidence bound to the original operation and version.

Keep the operation pending while you reconcile it. Check `head(key)` for the operation metadata
and size, then verify the content digest with `get(key)` when required. A failed check, a
missing object while the write could still be in flight, or a mismatched object leaves the
outcome unresolved. Avoid replaying the write or publishing the reference in that state.
The SDK attempt limit cannot prevent separate calls from application code, browser redirects
or retries by proxies and other intermediaries. It provides no exactly-once delivery guarantee.

## Bulk deletion receipts

S3 `deleteMany(keys)` snapshots distinct, nonempty keys before sending batches of up to 1,000.
Each key must appear exactly once in its batch's deleted or error list, with the original
spelling. Inspect `errors` even when the promise resolves. Missing, duplicated, contradictory
or unrelated keys cause rejection before any remaining batches. Earlier requests may already
have changed objects. Reconcile those keys before scheduling more work.

## S3 read diagnostics

On an initialized `S3Adapter`, call `getReadMetrics()` to sample the existing
HTTP transport without issuing another request. The snapshot contains only
numbers. It exposes no object keys, bucket names, endpoints or headers.

- `GET`, `HEAD` and `LIST` track object downloads, metadata and ListObjectsV2
  pages, including pages read by `getStorageInfo()`. Cache hits add no attempts.
- `attempts` includes retries. `pending` counts attempts still waiting for
  headers. Of these, `queued` counts live requests waiting for a socket for
  that operation. `failed` counts transport
  failures before headers and HTTP responses with status 400 or higher.
  `retries` records additional attempts reported by the SDK on completion.
- `headersMs` and `closeMs` accumulate elapsed time from dispatch to headers
  and from dispatch to response close. Divide their deltas by the corresponding
  `headers` and `closed` count deltas when those counts advance. A close can
  include time spent waiting for the consumer. `aborted` counts responses
  that closed before the complete HTTP message arrived.
- `pool.active`, `pool.idle` and `pool.queued` are current counts across
  the adapter's HTTP and HTTPS agents, including concurrent writes.
  Cancelled waiters are excluded even before the next socket becomes free.

Sample the same adapter instance for both readings. Initialization starts
fresh counters. `exists()` returns false for a missing object. It propagates
access denials, connection failures and ambiguous errors to the caller.

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
