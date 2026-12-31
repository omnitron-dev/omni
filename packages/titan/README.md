# @omnitron-dev/titan

Titan is Omni's backend framework. It combines application lifecycle, Nexus dependency injection and Netron RPC so services share one configuration, identity and shutdown path.

## Capabilities

- Modules, scoped providers, lifecycle hooks, configuration and structured logging.
- Netron services over HTTP, WebSocket, TCP and Unix sockets.
- Service and method authorization, validation utilities and invocation context.
- Optional modules for databases, Redis, notifications, scheduling and other application services.

## Quick start

```sh
pnpm add @omnitron-dev/titan
```

```ts
import { Application, Injectable, Module } from '@omnitron-dev/titan';

@Injectable()
class Calculator {
  add(a: number, b: number): number {
    return a + b;
  }
}

@Module({ providers: [Calculator] })
class AppModule {}

const app = await Application.create(AppModule);
await app.start();
console.log(app.resolve(Calculator).add(2, 3));
await app.stop();
```

Use a TypeScript configuration with decorator support. `Application.create` registers and initializes providers; `start` enters the running lifecycle. Await `stop` to dispose owned services.

By default, `start()` registers process signal and fatal error handlers. A host that already handles these events can pass `processHandlers: false` to `Application.create`. The host must then await `app.stop()` during teardown. This preserves application shutdown tasks, cleanup handlers and the inbound drain. `disableGracefulShutdown` controls the default tasks separately.

## Publishing services

Use `@Service` and `@Public` to describe the RPC surface, then expose the service through the application's Netron peer. Shared client contracts use `ServiceDescriptor` from `@omnitron-dev/netron-protocol`. Configure listeners and authentication in the host application.

HTTP and WebSocket listeners can share a `TransportRequestLimiter` through their `requestLimiter` option. One instance enforces the client and global budgets inside one process. `getStats().totals` records admitted and refunded cost units plus counts of client and global refusals since creation or reset. An attempt over both limits counts once as a client refusal. Its retry window covers both limits. These counters contain no client keys or request data.

### Factory deadlines

With `resolveAsync`, a factory's positive `timeout` bounds each attempt,
including a plain function that returns a promise. Dependencies are resolved
before the timer starts and initialization follows a successful attempt.
Each retry resolves fresh transient dependencies. A subscriber's batch
deadline only bounds its own wait.

A timeout cannot stop a pending factory. Enable retries only for work that
can safely overlap a previous attempt. The provider owns cancellation and
cleanup of unpublished results. Another attempt can return the same object.
Use `async: true` on a wrapped async factory to prevent synchronous resolution.

### HTTP invocation deadlines

Netron applies the shorter positive value of the server's `requestTimeout` and the caller's `hints.timeout` in milliseconds. Setting the server limit to zero disables that limit. A positive caller hint still applies. Each batch item has its own deadline measured from the start of the batch, including time spent waiting for earlier items. Sequential handlers remain ordered even when a previous handler takes time to stop.

In a handler, read `getCurrentInvocationContext()` from `@omnitron-dev/titan/netron`. The optional `deadline` uses the local `performance.now()` clock. Pass the optional `signal` to operations that accept cancellation. Node Netron HTTP clients automatically inherit cancellation and send only the remaining relative timeout to downstream services.

An expired invocation reports HTTP 408, or an individual error in a batch. A client disconnect also aborts the signal. A timed-out write can still commit if its driver ignores cancellation. Check its outcome before retrying. Shutdown tracks the handler until it settles or the drain limit expires.

### Multi-backend HTTP calls

**Change for existing callers.** A call through `createMultiBackendClient` now makes one attempt by default, including calls through `client.service<T>()`. The client-wide `failover: true` permits another node only when the **individual invocation** has `hints.idempotent: true`. Set `hints.noFailover: true` to override that permission.

Mark a read replay-safe only when the replicas share the required snapshot and the cursor is portable. For a node-local cursor use both `context.backendId` and `hints.noFailover: true`. The call then fails before dispatch if that backend is unavailable. A backend ID on its own remains a preference for initial selection.

```ts
import { createMultiBackendClient, getBackendCallFailure } from '@omnitron-dev/titan/netron';

const client = createMultiBackendClient({ backends, failover: true });
await client.connect();
// Persist commandId in the application before issuing the command.
try {
  await client.invoke('Commands', 'command', [{ action: 'send', commandId }], {
    hints: { timeout: 2000, noFailover: true, signal },
  });
} catch (error) {
  const failure = getBackendCallFailure(error);
  if (failure.outcome !== 'unknown' || failure.cancelled) throw error;
  // Only if all replicas consult the same authoritative receipts.
  const status = await client.invoke('Commands', 'command', [{ action: 'check', commandId }], {
    hints: { timeout: 1000, idempotent: true },
  });
  await reconcile(commandId, status);
}
```

The application owns command IDs, deduplication and receipt retention. A missing or expired receipt cannot rule out an earlier effect. Keep an uncertain command pending for reconciliation, including after cancellation. `getBackendCallFailure(error)` reports local evidence on the original error. `not-sent` means no attempt reached dispatch, `rejected` means a single attempt received HTTP 401 or 403, and `unknown` includes lost replies and errors without local evidence. The separate `cancelled` flag records caller cancellation. Do not infer rollback from an error.

Routing, failover listeners and all attempts consume one timeout bounded by the parent invocation. Only a relative timeout travels over HTTP. The signal stays local. A direct RPC POST rejects redirects. Authentication refusals and required retry delays prevent immediate failover. `client.setBackendDraining(id, true)` keeps admitted work running and excludes the instance from subsequent dispatches.

### Measuring HTTP admission under load

Run [the loopback test](test/netron/http-load.spec.ts) from `packages/titan`. Its default run uses 256 distinct readers. This command exercises a million reader keys with up to 64 requests in flight and retains their rate-limit windows until the final assertions.

```sh
USE_MOCK_REDIS=true TITAN_RPC_LOAD_USERS=1000000 \
  pnpm exec vitest run --silent=false --disableConsoleIntercept --no-cache \
  --no-fsModuleCache --maxWorkers=1 test/netron/http-load.spec.ts
```

The test binds an ephemeral listener on 127.0.0.1. Its synthetic identity header is for the test fixture only. In a deployment, derive identity from the authenticated caller. Each request must return its own sequence number. The test checks that 32 repeat and 32 excess requests receive HTTP 429 with a retry delay, with no additional handler calls. It also checks that expiry releases the reader windows.

Throughput and latency cover the initial successful requests, including HTTP serialization, dispatch and reading the response. The client and server share one test worker. The measurements exclude account authentication, database access, external networks and rendering. The [client load scenario](../netron-react/README.md#reproducing-the-scoped-read-load-test) measures session changes and read sharing separately.

Service and method transport restrictions intersect. Protected calls require a configured authentication provider and the declared permissions; a client-side TypeScript interface does not validate an untrusted payload. Keep validation and authorization at the server boundary.

Logger destinations may be asynchronous. Await their flush during shutdown; network delivery and an application's own buffered output are not durable merely because a logging call returned.

For a direct graceful stop, `await app.stop({ timeout: 60_000 })` gives the entire operation one 60-second budget. Draining requests and running stop hooks consume part of that budget before shutdown tasks begin. Instance destruction, module shutdown, transport shutdown and cleanup share the remainder. A shorter task or hook timeout still applies. A signal-driven shutdown uses `gracefulShutdownTimeout`, which defaults to 30 seconds.

Shutdown tasks share one phased controller and deadline policy. A task timeout leaves its completion unknown: later teardown stops and shutdown reports failure instead of closing resources the task may still use. A settled, noncritical error is reported while other cleanup continues. Embedded hosts must handle incomplete shutdown explicitly; a JavaScript timeout cannot terminate arbitrary work or undo a remote effect.

## Documentation

[Public API](src/index.ts) · [Netron implementation](src/netron) · [Package exports](package.json) · [Omni package guide](../../README.md)

## License

[MIT](../../LICENSE).
