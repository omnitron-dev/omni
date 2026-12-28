# @omnitron-dev/titan-cache

Configurable caching for Titan services, with in-memory policies and optional multiple tiers.

## Capabilities

- LRU, LFU and TTL behavior.
- Named caches, cache decorators and statistics.
- Optional compression and an application-supplied second-tier adapter.

## Quick start

```sh
pnpm add @omnitron-dev/titan-cache
```

```ts
import { TitanCacheModule } from '@omnitron-dev/titan-cache';

export const cache = TitanCacheModule.forRoot({
  maxSize: 1000,
  defaultTtl: 300,
  evictionPolicy: 'lru',
});
```

Add this dynamic module to the `imports` of an existing Titan application.

Configure the second-tier client explicitly when sharing cache state between processes. Cache entries are derived data; applications own invalidation and access-sensitive cache keys.

## Concurrent decorated reads

`@Cacheable` shares a miss per backing cache, method and key. A matching
`@CachePut` or `@CacheInvalidate` detaches earlier loads across decorated methods.
Existing callers can still receive their original snapshot. The mutation waits
for a matching write already dispatched to the cache, never for the original
loader. Use distinct keys for unrelated results. Dynamic tag functions run
after loading, so a nonempty tag invalidation conservatively detaches pending
loads whose tags are still unknown. These guarantees apply to decorators
sharing one cache instance. Direct calls and other processes require their own
coordination.

## Promotion lifetime

Manual and automatic promotions share revocation when a newer local mutation
arrives. A pending read can still return its snapshot to the caller. The
in-memory adapter checks that the same byte object is current and caps the
promoted entry at the earlier of the L1 deadline and the original L2 deadline.
Treat stored bytes as immutable.

Adapters can provide synchronous `expiresAt(key, expected)` metadata tied to
the exact bytes returned by `get` or `mget`. Return Unix milliseconds, zero for
a persistent entry, or −1 for an absent or replaced value. Without that method
a single promotion uses `ttl(key)` in seconds (−1 for a persistent entry).
Zero, a missing key or a failed TTL lookup skips promotion. A separate remote
TTL lookup cannot detect a replacement by another writer. Use invalidation
messages or snapshot metadata when sharing a second tier.

Batch reads without snapshot metadata still return the values from one
`mget` and skip promotion to avoid an extra remote request per key.
For writes through the same instance, a later admitted write or invalidation
can supersede pending `set`, `getOrSet` and individual `setMany` entries before
dispatch to L2, including while L1 compression is pending.
Already dispatched requests follow the adapter's ordering guarantees.

## Tag capacity

With `trackL2Tags: true`, each `MultiTierCache` keeps at most 50,000 distinct tag/key pairs
including space reserved for pending writes. `getL2TagStats()` reports `pairs`, `reserved`,
`limit` and the cumulative number of `l1OnlyWrites` caused by capacity pressure. Explicit
`skipL2` writes leave shared data untouched and do not increment that counter.

If an entry cannot fit, `set` and `setMany` first remove its previous L2 value and verify
absence on a negative deletion result. They then cache that entry only in L1. An unavailable
adapter, an unconfirmed removal or a conflicting pending write rejects this fallback before
publishing the new local values. Finish pending writes with `sync()` before retrying.
Batches are not atomic across keys. `demote` returns false when it cannot reserve the tags.
At capacity, each write or batch checks at most one other key for expiry. A timer alone
never authorizes dropping live tags. Failed or ambiguous deliveries may retain both old
and new tags until a later successful replacement or removal.

The index covers writes through this instance. Direct adapter calls, other writers and
data retained across a restart need separate coordination. For shared, access-sensitive
state, verify permissions independently of local cache invalidation.

## Deferred writes

With `new MultiTierCache({ writeStrategy: 'back' })`, await `sync()` to send buffered entries to L2.
An explicit `sync()` or `dispose()` waits for writes started before the call, including work still
entering L1. Writes to the same key coalesce. Stop producers before disposal.

Each cache sends one batch at a time. The optional `onWriteBackFlush` hook sees that batch before
L2. Treat values as immutable. A hook may stage more writes, which stay buffered for a later batch.
Calling `sync()` or `dispose()` recursively from the same flush rejects to prevent a deadlock.
If the hook or an L2 write fails, retry `sync()`. Earlier TTL groups may have been delivered,
so make hooks and adapter writes idempotent. An invalidation cannot recall an L2 request already sent.

A finite lifetime starts at the local write. Waiting for the hook or retrying a
batch does not reset it. Each batch groups entries by absolute expiry. A value
that expired before dispatch requires removing any previous shared value.
`mset(entries, ttlSeconds, deadlineMs)` receives the remaining seconds, possibly
fractional, and an optional Unix deadline in milliseconds. Zero indicates a
persistent entry. Custom adapters should use the deadline to cover transport
delay and avoid rounding a positive fraction down to a persistent zero.

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
