import 'reflect-metadata';
import { once } from 'node:events';
import { isAbsolute } from 'node:path';
import { Container } from '@omnitron-dev/titan/nexus';
import { LoggerService } from '@omnitron-dev/titan/module/logger';
import { DistributedLockService } from '@omnitron-dev/titan-lock';
import { RedisManager } from '@omnitron-dev/titan-redis';
import type { ScheduledTask } from 'node-cron';
import { CronExpression, SchedulerModule, SchedulerService } from '../../src/index.js';

const socket = process.argv[2];
if (!process.send || !socket || !isAbsolute(socket)) throw new Error('Expected a private Redis socket and IPC');
const disconnected = once(process, 'disconnect');
const logger = new LoggerService({ level: 'silent' });
const manager = new RedisManager({
  config: {
    path: socket, lazyConnect: false, enableOfflineQueue: false,
    commandTimeout: 2_000, retryStrategy: () => null,
  },
  shutdownTimeout: 0,
}, logger.logger);
const container = new Container();
let scheduler: SchedulerService | undefined;
try {
  await manager.init();
  const redis = manager.getClient();
  const module = SchedulerModule.forRoot({
    distributed: { enabled: true, lockTTL: 30_000 },
    lockProvider: new DistributedLockService(redis, logger, { keyPrefix: 'test' }),
    metrics: { enabled: false },
  });
  container.loadModule({ ...module, name: module.module.name });
  scheduler = await container.resolveAsync(SchedulerService);
  let runs = 0;
  const job = scheduler.addCronJob('shared', CronExpression.EVERY_SECOND, () => { runs++; });
  await scheduler.onStart();
  // A skipped fire also finishes the cron callback. Count actual handler entries
  // independently, and correlate by the scheduled instant, never by arrival time.
  const task: ScheduledTask = job.instance;
  // An overlapping callback would make the per-slot counter ambiguous.
  task.on('execution:overlap', () => { process.exitCode = 1; });
  task.on('execution:failed', () => { process.exitCode = 1; });
  task.on('execution:finished', ({ date }) => {
    if (process.connected) process.send!({ slot: date.getTime(), runs, status: redis.status });
    runs = 0;
  });
  await disconnected;
} finally {
  await scheduler?.onStop();
  await container.dispose();
  await manager.destroy();
}
