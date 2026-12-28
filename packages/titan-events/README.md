# @omnitron-dev/titan-events

An application event bus integrated with Titan's dependency injection and lifecycle.

## Capabilities

- Decorator-based handlers and programmatic subscriptions.
- Event validation, wildcard matching and scheduled emission.
- Awaitable asynchronous delivery with explicit error policies.

## Quick start

```sh
pnpm add @omnitron-dev/titan-events
```

```ts
import { EventsModule } from '@omnitron-dev/titan-events';

export const events = EventsModule.forRoot({});
```

Add this dynamic module to the `imports` of an existing Titan application.

## Acknowledging a local outbox event

Use `await events.emitAcknowledged(topic, payload, { metadata: { id: row.id } })` before marking a row processed. This waits for immediate listeners in priority order, including matching decorators and wildcard subscriptions. At least one consumer must accept the event. A rejected listener fails the delivery after the remaining listeners settle. Deferred, timed and bubbling delivery cannot provide this acknowledgement.

The immediate listener set is captured after asynchronous before hooks. Replacement during a hook takes effect in that delivery. Changes during listener execution apply to the next delivery. Install Titan Events and EventEmitter from the same release together. A custom emitter must preserve the acknowledgement implementation and its delivery metadata.

Cancelling a scheduled job prevents pending attempts. A running listener may already have committed its effect. Scheduler completion reports dispatch, while `emitAcknowledged` waits for the consumers. A retry after partial delivery can invoke an already successful listener again.

Keep the row lock, database effects and conditional acknowledgement in one transaction. Check that exactly one row changed. Retain the same ID for retries and deduplicate external effects by that ID. A crash after an external call can still cause another attempt. Configure `history: { enabled: true, metadataOnly: true }` for sensitive payloads. This history retains the topic, ID, timing and failure status and cannot be replayed.

Await `emitAsync` when the producer must observe handler failures. Regular and wildcard handlers propagate failures; multiple failed groups use `AggregateError`. Handler error policies still apply. Event delivery is not a transaction and cannot undo completed side effects.

### Buffering events in one process

Use `beginTransaction()` to stage local deliveries until the producer is ready.

```ts
const batch = events.beginTransaction();
await batch.emit('item.saved', item, { metadata: { id: changeId } });
await batch.emit('index.changed', item.id);
await batch.commit();
```

Staging retains the supplied values by reference. Keep them unchanged until
commit. Only `metadata` is supported. Call `rollback()` before commit to discard
the batch. Either operation closes the batch immediately, including for
reentrant callers. Further calls reject.

Commit awaits `emitAcknowledged` for each event in order. If a listener fails
or an event has no consumer, the remaining events are skipped. Earlier effects
can persist. For durable retries, keep the event IDs in a transactional outbox
and use idempotent consumers.

Decorated methods on resolved singleton providers are registered during application startup. Each `@BatchEvents({ event, maxSize, maxWait })` subscriber receives an array of payloads in arrival order. The first limit reached triggers delivery. Other handlers on the same event continue to receive individual payloads. Removing the provider’s handlers discards its pending partial batches. Applications that resolve further listeners after startup can call `EventDiscoveryService.discoverAllHandlers()` to register them.

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
