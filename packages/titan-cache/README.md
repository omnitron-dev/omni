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

## Deferred writes

With `new MultiTierCache({ writeStrategy: 'back' })`, await `sync()` to send buffered entries to L2.
An explicit `sync()` or `dispose()` waits for writes started before the call, including work still
entering L1. Writes to the same key coalesce. Stop producers before disposal.

Each cache sends one batch at a time. The optional `onWriteBackFlush` hook sees that batch before
L2. Treat values as immutable. A hook may stage more writes, which stay buffered for a later batch.
Calling `sync()` or `dispose()` recursively from the same flush rejects to prevent a deadlock.
If the hook or an L2 write fails, retry `sync()`. Earlier TTL groups may have been delivered,
so make hooks and adapter writes idempotent. An invalidation cannot recall an L2 request already sent.

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
