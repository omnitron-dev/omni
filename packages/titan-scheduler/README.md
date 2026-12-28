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

A handler that ignores the signal keeps its slot until it finishes. Once all slots are occupied, up to `queueSize` attempts wait in arrival order. Their `queueTimeout` ends when they leave the queue.

Set `preventOverlap: true` for periodic work that updates one resource. An executor reserves the job name as soon as it accepts a run, including time spent in its queue or retry backoff. A handler that is still working after its deadline or cancellation retains the reservation until it settles. During that interval another trigger reports `cancelled`. Other jobs can use available slots. Coordinate effects shared by multiple processes at the resource itself.

Job lifecycle subscribers registered with `executor.on()` run synchronously. The executor handles rejected promises without waiting for the subscriber. If a subscriber, configured job listener or `onSuccess` callback fails, the job keeps its result and retry policy. The executor reports `scheduler:error` with `scope: 'job-observer'`, the event name and the source only. Failures of diagnostic subscribers do not emit another diagnostic.

## Documentation

[Public API](src/index.ts) · [Package exports](package.json) · [Omni](../../README.md)

## License

[MIT](../../LICENSE).
