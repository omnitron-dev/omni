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
