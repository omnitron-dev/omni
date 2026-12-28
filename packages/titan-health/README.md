# @omnitron-dev/titan-health

Compose health indicators and expose application liveness, readiness and operational reports.

## Capabilities

- Custom indicators for databases, Redis and external dependencies.
- Aggregated health status and configurable check timeouts.
- Optional Netron RPC with separate access to detailed reports.

## Quick start

```sh
pnpm add @omnitron-dev/titan-health
```

```ts
import { TitanHealthModule } from '@omnitron-dev/titan-health';

export const health = TitanHealthModule.forRoot({ detailRpcRoles: ['operator'] });
```

Add this dynamic module to the `imports` of an existing Titan application.

Custom indicators can implement `check(signal?: AbortSignal)`. The service aborts the signal on timeout and reports the check as unhealthy. Forward the signal to cancellable reads and check it before starting another operation. Composite indicators share the same signal with their children. Each new check gets a fresh signal.

With `enableCaching: true` and a positive `cacheTtl`, concurrent checks on one service share a pending read of the same indicator, including its deadline. A targeted check can finish before the rest of a report. Only a complete report populates the cache. Registering, removing or clearing indicators and calling `invalidateCache()` detach pending reads immediately. Existing callers still receive the original result. New callers start fresh checks, and a late reply cannot replace a newer report.

On `Health@1.0.0`, `live()` and `ready()` allow anonymous probes and return status and timestamp. With `detailRpcRoles`, detailed reports require an admitted matching role. Omitting that option leaves health RPCs public; set `enableRpcService: false` to disable RPC exposure.

The Redis indicator accepts a raw client such as `RedisManager.getClient()`. It requires the exact `PONG` reply. Reported latency covers the application’s round trip, including local scheduling. Optional memory diagnostics use the remaining check timeout.

Database and Redis indicators stop waiting at the first of their own deadline and the service abort signal. An underlying driver operation may keep running. Until it settles, subsequent checks on that indicator and client report the pending operation without issuing another request. A different client can be checked immediately. Optional Redis memory diagnostics have a separate limit so a stuck INFO cannot suppress PING. Configure driver deadlines too, since a permanently stuck driver requires a replacement client for recovery.

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
