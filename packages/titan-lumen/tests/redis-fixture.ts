import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { EventBusService } from '../../titan-events/src/event-bus.service.js';
import { EnhancedEventEmitter } from '../../eventemitter/src/index.js';
import { createRedisLiveEditBus } from '../src/index.js';

export async function redisEndpoint(corpusId: string, cleanup: (() => Promise<void>)[]) {
  const path = process.env.LUMEN_REDIS_SOCKET!;
  if (!isAbsolute(path) || !(await stat(path)).isSocket()) throw Error('Expected an absolute Redis socket path');
  const { RedisManager, RedisService } = await import('../../titan-redis/src/index.js');
  const manager = new RedisManager({
    config: { path, lazyConnect: true, connectTimeout: 2000, commandTimeout: 3000, retryStrategy: () => null },
  }, createNullLogger());
  cleanup.push(() => manager.destroy());
  await manager.init();
  // Fail before the first I/O if the Unix endpoint was lost in configuration.
  const options = manager.getInternalClient().options;
  if (!options || !('path' in options) || options.path !== path) throw Error('Redis socket configuration lost');
  const redis = new RedisService(manager);
  await redis.getClient().connect();
  const events = new EventBusService(new EnhancedEventEmitter());
  const bus = await createRedisLiveEditBus({ corpusId, redis, events });
  cleanup.push(() => bus.close());
  return bus;
}
