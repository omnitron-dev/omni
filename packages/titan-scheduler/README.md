# @omnitron-dev/titan-scheduler

Cron, interval and timeout jobs integrated with Titan's lifecycle.

## Capabilities

- Decorator and service APIs for scheduled work.
- Execution metrics and health reporting.
- Optional persistence through the `./persistence` entry.

## Quick start

```sh
pnpm add @omnitron-dev/titan-scheduler
```

```ts
import { SchedulerModule } from '@omnitron-dev/titan-scheduler';

export const scheduler = SchedulerModule.forRoot({ enableMetrics: true });
```

Add this dynamic module to the `imports` of an existing Titan application.

Register schedulable providers with the application and configure persistence when schedules must survive restarts. A persisted schedule is not an exactly-once guarantee for its external effects; jobs must define their retry and idempotency behavior.

Each executor limits active handlers with `maxConcurrent`. A timeout or cancellation settles the caller and aborts the handler's `context.signal`. On timeout, `signal.reason` contains the timeout error. The executor skips automatic retries after either interruption because the handler may have committed an effect. Ordinary failures remain eligible for retry. Use bounded I/O and honour the signal so blocked handlers can release capacity.

To retry preparation but stop automatic replay before a write, call `context.preventRetry()` inside the handler. This call is synchronous and irreversible for that execution. The original failure reaches the caller and error listeners without invoking `retryIf` again. Each new trigger gets a fresh policy. Use a durable operation key to handle another trigger, a restart, or an uncertain external acknowledgement.

```ts
scheduler.addTimeout('publish', 1000, async context => {
  const message = await prepareMessage();
  if (!context.preventRetry) throw new Error('This handler requires preventRetry support');
  context.preventRetry();
  await publishOnce(message.operationId, message.body);
}, { retry: { maxAttempts: 3 } });
```

Lifecycle observers receive a snapshot without this method. For handlers running on older executors, set `retry: { maxAttempts: 1 }` before deploying a non-repeatable operation.

A handler that ignores the signal keeps its slot until it finishes. Once all slots are occupied, up to `queueSize` attempts wait in arrival order. Their `queueTimeout` ends when they leave the queue.

Set `preventOverlap: true` for periodic work that updates one resource. An executor reserves the job name as soon as it accepts a run, including time spent in its queue or retry backoff. A handler that is still working after its deadline or cancellation retains the reservation until it settles. During that interval another trigger reports `cancelled`. Other jobs can use available slots. Coordinate effects shared by multiple processes at the resource itself.

Job lifecycle subscribers registered with `executor.on()` run synchronously. The executor handles rejected promises without waiting for the subscriber. If a subscriber, configured job listener or `onSuccess` callback fails, the job keeps its result and retry policy. The executor reports `scheduler:error` with `scope: 'job-observer'`, the event name and the source only. Failures of diagnostic subscribers do not emit another diagnostic.

Each notification phase shares one `observerTimeout` deadline (5000 ms by default) among its configured listeners and the job's `onSuccess` or `onError` callback. Cancellation ends the wait. The handler's own timeout starts after the start notification. A listener can still be executing when the handler starts or another job takes the slot. Keep required side effects and admission checks inside the handler.

An executor admits at most `maxPendingObservers` unresolved lifecycle callbacks (default 100), including those still running after cancellation or a deadline. Inspect them with `getPendingObserverCount()`. When the deadline or limit is reached the executor skips the remaining callbacks in the phase and reports `reason` as `timeout` or `capacity` on the observer diagnostic. These limits exclude synchronous event delivery via `executor.on()`. Bound external I/O inside callbacks and avoid blocking the event loop.

Stopping or replacing a schedule withdraws its queued fires and pending retries. A handler that already started can finish and keeps its slot. Explicit `triggerJob` calls are independent of the timer and still respect the executor's concurrency and overlap limits.

## Distributed cron jobs

Set `distributed: { enabled: true, lockTTL: 30000 }` and pass a shared-store `lockProvider` to `SchedulerModule.forRoot`. For Redis, use `DistributedLockService` from `@omnitron-dev/titan-lock` with the same database and key prefix on every replica. Give each job the same name and schedule on all replicas. Starting without a provider fails. If the provider refuses a lock or cannot reach Redis, that replica skips the fire.

The lock key includes the scheduled instant. The winner retains the lock until its TTL expires, even after its handler returns. Each later slot has a different key. Size the TTL to cover clock skew and delivery delays across replicas. A lost lock, an expired TTL or an interrupted handler prevents a guarantee of exactly-once effects. Manual `triggerJob` calls bypass the distributed lock.

Distributed schedules check the active job and timer again after acquiring a fire lock. With `preventOverlap: true`, each timer allows one pending acquisition and skips further ticks while it waits. Other timers can acquire their own locks. The lock provider must bound its own acquisition time.

To run the integration test from the built workspace, supply the absolute path to a native Redis executable. It starts a disposable server on a private Unix socket with TCP and persistence disabled. Two independent scheduler processes contend for three shared slots, then observe two more slots with Redis offline. Without the executable setting, the local suite skips this test. The packages CI job requires it.

```sh
TITAN_TEST_REDIS_BIN=/absolute/path/to/redis-server pnpm --dir packages/titan-scheduler exec vitest run --maxWorkers=1 --no-cache test/scheduler-redis.spec.ts
```

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
