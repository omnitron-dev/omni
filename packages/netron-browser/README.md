# @omnitron-dev/netron-browser

HTTP and WebSocket clients for Netron services. Use this package directly in browser applications, or use [Netron React](../netron-react/README.md) for React state and hooks.

## Capabilities

- Direct RPC invocation and typed service proxies.
- HTTP batching, caching and explicit retry policy; WebSocket connections and subscriptions.
- Request middleware, authentication integration and multiple backend routing.
- Per-call cancellation, timeouts and response-envelope validation.

## Quick start

```sh
pnpm add @omnitron-dev/netron-browser
```

```ts
import { createClient } from '@omnitron-dev/netron-browser';

interface Calculator {
  add(a: number, b: number): Promise<number>;
}

const client = createClient({
  url: 'http://localhost:3000',
  transport: 'http',
});
await client.connect();
const calculator = client.service<Calculator>('Calculator');
console.log(await calculator.add(2, 3));
await client.disconnect();
```

The server must publish the named service. Use an exact version such as `Calculator@1.0.0` when the caller requires that publication. Generics check local code; validate application data at the server boundary.

### A backend with a configurable transport

Use `@omnitron-dev/netron-browser/client/backend` when the application chooses
one transport at runtime. The first `connect()` or `invoke()` imports only
the configured client. The main package and `/client` also expose both
transport implementations synchronously, so importing them on the same
page can bring both into the initial bundle.

For routed services import `MultiBackendClient` or `createMultiBackendClient`
from `@omnitron-dev/netron-browser/client/multi-backend`. Each backend loads
its own transport on first use. Connecting all configured backends up front
loads each transport they use.

Use `client.setBackendDraining('core', true)` to pause new RPCs to a named
backend in this client. Existing calls can finish. While paused, even a
previously obtained proxy rejects new calls with `SERVICE_UNAVAILABLE` (503)
and HTTP retries stop. A named service keeps its route. Other backends can
serve different APIs. Check `client.getBackendStatus('core')?.inFlight`
before disconnecting or replacing the backend. Pass `false` to resume.
To start paused, set `draining: true` in the backend configuration.

```ts
import { BackendClient } from '@omnitron-dev/netron-browser/client/backend';

const backend = new BackendClient({
  name: 'core',
  baseUrl: 'https://api.example.com',
  config: { path: '/core', transport: 'websocket' },
});
await backend.connect();
try {
  console.log(await backend.invoke('Calculator', 'add', [2, 3]));
} finally {
  await backend.destroy();
}
```

For a fixed HTTP endpoint, import `HttpClient` from `@omnitron-dev/netron-browser/client/http`. Set `redirect: 'error'` when a redirect must not forward the call elsewhere.

## Invocation lifetime

Each `AuthenticationClient` owns its default in-memory token storage. Pass an explicit storage adapter to share session storage intentionally. A `storageKey` without an adapter opts into browser local storage.

A logout or a replacement session supersedes an unfinished token refresh. An earlier HTTP 401 cannot clear the new session or request a retry with its credentials. `watchAuthScope(auth, onChange)` observes authorization changes and returns an unsubscribe function. An application that changes its active organization outside Netron must also rotate its query cache scope.

On HTTP 429 and 503, a valid `Retry-After` header is exposed as `retryAfterMs` on the thrown error (type `HttpRefusalError`). Missing or malformed headers leave `retryAfterMs` unset. The RPC body's `details.retryAfter` remains in seconds. The React query layer waits for the longer delay. The default HTTP RetryManager policy requires `idempotent: true` before retrying either status, since a handler may already have performed the operation.

The client accepts gateway refusals on 429 and 503 with `success: false`, a nested error code and message, and no RPC ID or result. Titan's flat transport refusal uses `error: true` without an ID, success flag or result. An RPC response must carry the exact request ID.

`invoke` accepts a local `signal` and `timeout`. The transport deadline starts before request middleware and covers discovery, retries, backoff, body consumption and response middleware. Middleware can shorten this budget. A disconnect cancels pending invocations, including those still waiting to send. They cannot resume over a replacement connection. HTTP cancellation aborts Fetch. WebSocket cancellation releases the pending call and ignores a late reply. Neither can undo work already admitted by the server.

Await `WebSocketClient.connect()` before invoking a method. The client emits `connect` and reports readiness after the Netron identity exchange. With service discovery enabled, a possible stale definition invalidates the cached ID. Only an invocation marked `idempotent: true` can automatically look it up and try again.

HTTP network retries require both configured retry policy and `idempotent: true`. Authentication middleware may request one retry on an explicit Titan authentication rejection before RPC dispatch. An empty HTTP 401 or an RPC failure requires the idempotency flag for replay. A failure in response middleware cannot replay a successful RPC. The client validates the RPC envelope and request identity. It does not infer a schema for arbitrary result data.

Mark only operations safe to repeat. For example, an application using automatic recovery for a read can call `client.invoke('Catalog', 'list', [], { idempotent: true })`. Commands with side effects need server-side deduplication or reconciliation before retrying an unknown outcome.

## Event subscriptions

`WebSocketPeer.connect()` now waits for the server's `id` greeting and sends `client-id` before resolving. The connection timeout includes this exchange. A custom endpoint that starts directly with binary packets can opt out with `new WebSocketPeer(url, { netronHandshake: false })`. The lower-level `WebSocketConnection` still resolves on socket open by default.

```ts
import { WebSocketPeer } from '@omnitron-dev/netron-browser';

const peer = new WebSocketPeer(url);
await peer.connect();
const onUpdate = (id: string, count: number) => console.log(id, count);
await peer.subscribe('stock:changed', onUpdate);
// When the view closes, remove the same handler.
await peer.unsubscribe('stock:changed', onUpdate);
await peer.close();
```

Handlers share one remote subscription per event. Events that arrive during registration are acknowledged immediately and delivered in order once the server accepts. A refused subscription discards those events and rejects all callers waiting for it. A disconnect clears the subscriptions. Subscribe again after reconnecting.

## Sharing a connection across tabs

Use `createLeaderElection({ lockName, channelName })` with the same names on each tab. Subscribe to `onRoleChange` to open the shared connection on promotion and close it on demotion. Read `role` for the current value. Call `dispose()` during teardown and close any connection you still own.

The browser adapter posts a heartbeat every five seconds on a separate channel. Followers report `leaderStatus` as `unknown` initially, `alive` on receipt and `stale` after three missed intervals. Use `onLeaderStatusChange` for transitions. All tabs should use the same positive integer `heartbeatIntervalMs`. For an injected `channel`, provide a separate `heartbeatChannel` to enable observations. Application messages pass through unchanged.

A delayed tab may still hold the Web Lock. Only a lock grant promotes a coordinated participant. On `pagehide` or `freeze`, the tab releases its lock or withdraws its request and pauses messaging. It rejoins the queue on return. A silent holder that never receives a lifecycle event can block promotion until the browser releases its lock.

Missing Web Locks or BroadcastChannel cause setup to throw by default. Pass `fallback: 'single-tab'` to allow each affected tab to lead independently with local delivery only. Check `mode` for `single-tab` or `coordinated`. Once coordination starts, a rejected lock request leaves the participant a follower.

## Documentation

[Client guides](docs/README.md) · [Public API](src/index.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
