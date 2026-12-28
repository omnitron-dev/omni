# @omnitron-dev/netron-http-core

Shared HTTP request composition for Titan transports and Netron browser clients. Applications normally use the client API; transport authors implement `IHttpRequestExecutor`.

## Capabilities

- Fluent request builders with input, deadlines and execution options.
- Reusable cache and retry managers.
- Configurable service proxies.

## Quick start

```sh
pnpm add @omnitron-dev/netron-http-core
```

```ts
import { QueryBuilder, type IHttpRequestExecutor } from '@omnitron-dev/netron-http-core';

export function readDevice(transport: IHttpRequestExecutor, id: string) {
  return new QueryBuilder(transport, 'Devices')
    .method('get')
    .input({ id })
    .timeout(5_000)
    .execute();
}
```

## Scope and ownership

Create one `HttpCacheManager` per authenticated session, tenant and set of permissions. Use separate managers when sharing an executor between subjects. Call `clear()` before switching authority. It revokes outstanding cache writes, changes the deduplication scope and prevents retries in that scope. A value already returned to application code cannot be recalled.

- `.cache({ maxAge, key, tags })` is for reads. Concurrent misses with the same key and compatible cache policy share the raw transport result. Callers run their own transforms and validation. Keep results immutable. Explicit keys must uniquely identify a response within the manager.
- `.invalidateOn(tags)` attaches tags to cached reads. On an uncached call or an optimistic update it invalidates those tags after a successful response. Invalidation also detaches unresolved reads. A failed mutation leaves the related views intact.
- `.dedupe(intentId)` on an optimistic mutation joins only that intent while it is in flight. A cache key by itself never identifies a write. Choose a distinct intent for every independent operation. Dedupe does not persist across restarts. A server handling writes needs durable idempotency for repeatable effects.
- `.background(ms)` refreshes an owned cache entry with at most one refresh in flight. A new job for the same manager and key supersedes the old job. Optimistic writes cannot be repeated by this timer. `cancel()` detaches the caller and suppresses further attempts when no reader remains. An executor may still finish an already dispatched request.

For transport integrations, `getShared(key, fetcher, options, onEntry?, signal?)` gives the fetcher a liveness check. Test it before sending each attempt. The optional `onEntry` callback receives a predicate bound to the exact cache entry for conditional updates after an await.

## Limits and retries

Positive `maxEntries` and `maxSizeBytes` limits apply together. Eviction follows write order. A single oversized response bypasses storage and removes an older value at its key without evicting unrelated entries. `getStats().sizeBytes` estimates retained payloads. It excludes keys, tags, timers, requests and runtime overhead. The estimate counts each object or backing store once per entry, with two bytes per UTF-16 code unit, eight per number, four per boolean or nullish value and a base of 16 per array or object. Entries cost at least one byte. The estimate is recorded at insertion with a byte limit, or on first measurement without one. In-place mutations are not remeasured.

`attempts` counts additional tries. The default policy may retry a refused connection. Timeouts, connection resets, HTTP 408, 429 and 5xx require `idempotent: true`. A handler can return 429 after committing a write. Only opt in for safe reads or operations with repeatable effects, such as mutations with durable server-side deduplication by a stable operation ID. A custom `shouldRetry` takes responsibility for that decision.

For eligible retries the client waits for the longer of the server retry windows and the local delay. If the server requires more than `maxDelay`, the original error is returned. Use structured-cloneable inputs for retries and periodic refreshes. Keep a separate circuit breaker for each failure domain.

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
