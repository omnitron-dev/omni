import { escapeRedisGlob, scanRedisKeys } from '@omnitron-dev/titan-redis';
import type { Redis } from 'ioredis';

/** MATCH and the SCAN reply use physical keys. ioredis prefixes DEL itself. */
export async function deleteRedisCounters(redis: Redis, prefix: string): Promise<void> {
  const clientPrefix = redis.options?.keyPrefix ?? '';
  const physical = clientPrefix + prefix;
  const batch = 100;
  for await (const keys of scanRedisKeys(redis, escapeRedisGlob(physical) + '*', batch)) {
    if (keys.some(key => !key.startsWith(physical))) throw Error('Redis returned a key outside the counter prefix');
    // COUNT is a hint. Limit DEL even when a page contains more keys.
    for (let i = 0; i < keys.length; i += batch) {
      await redis.del(...keys.slice(i, i + batch).map(key => key.slice(clientPrefix.length)));
    }
  }
}
