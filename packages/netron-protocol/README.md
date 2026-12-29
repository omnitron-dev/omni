# @omnitron-dev/netron-protocol

The wire contract shared by Titan's Netron implementation and browser clients. It contains transport-independent definitions and codecs without starting a server or connecting to one.

## Capabilities

- Packet types, operation constants, correlation IDs and UUID generation.
- Service descriptors, published definitions and references.
- Shared error codes, serialized errors and HTTP error decoding.

## Quick start

```sh
pnpm add @omnitron-dev/netron-protocol
```

```ts
import { ServiceDescriptor } from '@omnitron-dev/netron-protocol';

export interface Catalog {
  read(id: string): Promise<{ title: string }>;
}
export const CatalogService = ServiceDescriptor.of<Catalog>('Catalog', '1.0.0');
```

Keep the interface and descriptor in an application contract module shared by client and server. Titan's `@Service(CatalogService)`, browser invocation and React's `useService(CatalogService)` use the same qualified service identity.

The concrete stream implementations and transport-specific serializer registrations remain with their runtimes. Error handling should branch on codes and structured details, not message text.

## HTTP error metadata

`decodeHttpError` records the actual transport status in `responseStatus`. The application code and its mapped `httpStatus` can differ. In particular, a rate-limit code in an HTTP 503 body cannot establish that a write was refused before execution. Local response status is not part of the serialized RPC envelope.

`parseRetryAfterMs` converts delay seconds or an HTTP date into milliseconds. `retryDelayFloorMs` combines `retryAfterMs` in milliseconds and `details.retryAfter` in seconds. Reject a retry when the floor exceeds the caller's budget or the platform timer limit. An invalid structured delay yields `Infinity`.

## Remote event delivery

Titan and the browser WebSocket peer use one `RemoteSubscriptions` instance per connection.
Concurrent listeners share the first subscribe request. The receiver acknowledges
incoming events immediately, even if the sender is waiting for that reply before
accepting the subscription. It delivers those events in order after acceptance.
Listeners that joined later or left before acceptance do not receive earlier events.
A refused subscription rejects its callers and discards its queued events.

The queue holds up to 1,000 pending events across the connection by default.
An event beyond the limit receives an error. The receiver reports handler errors
during replay locally, since it has already acknowledged those events.
Disconnect clears the queue and listeners. Subscribe again on a new connection.

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
