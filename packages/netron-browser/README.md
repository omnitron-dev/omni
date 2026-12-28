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

On HTTP 429 and 503, a valid `Retry-After` header is exposed as `retryAfterMs` on the thrown error. The RPC body's `details.retryAfter` remains in seconds. The React query layer waits for the longer delay. The default HTTP RetryManager policy requires `idempotent: true` before retrying either status, since a handler may already have performed the operation.

`invoke` accepts a local `signal` and `timeout`. HTTP cancellation aborts Fetch; WebSocket cancellation releases the local pending call and ignores a late reply. Neither can undo work already admitted by the server.

HTTP retries require both configured retry policy and an invocation marked `idempotent: true`. A timeout covers attempts, backoff, body consumption and response middleware. The client validates the RPC envelope and request identity; it does not infer a schema for arbitrary result data.

## Documentation

[Client guides](docs/README.md) · [Public API](src/index.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
