import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LoggerService } from '@omnitron-dev/titan/module/logger';
import { Container } from '@omnitron-dev/titan/nexus';
import { getRedisClientToken, RedisManager } from '@omnitron-dev/titan-redis';
import { privateRedis } from '../../titan-redis/test/fixtures/private-redis.js';
import { RATE_LIMIT_SERVICE_TOKEN, TitanRateLimitModule, type RateLimitStrategy } from '../src/index.js';

const binary = process.env['TITAN_TEST_REDIS_BIN'];
const limit = 5;
const windowMs = 60_000;

describe.skipIf(binary === undefined)('RL-1: shared Redis rate limits', () => {
  let server: Awaited<ReturnType<typeof privateRedis>>;
  let manager: RedisManager;

  beforeAll(async () => {
    server = await privateRedis(binary);
    manager = new RedisManager({
      clients: ['first', 'second'].map(namespace => ({
        namespace, path: server.socket, lazyConnect: false, enableOfflineQueue: false,
        commandTimeout: 2_000, retryStrategy: () => null,
      })),
      shutdownTimeout: 0,
    }, new LoggerService({ level: 'silent' }).logger);
    await manager.init();
    for (const namespace of ['first', 'second']) {
      expect(await manager.getClient(namespace).info('server')).toContain(`process_id:${server.pid}\r\n`);
    }
  });

  afterAll(async () => {
    try { await manager?.destroy(); } finally { await server?.stop(); }
  });

  function load(container: Container, namespace: string, strategy: RateLimitStrategy) {
    container.register(getRedisClientToken(), { useValue: manager.getClient(namespace) });
    const module = TitanRateLimitModule.forRoot({
      storageType: 'redis', strategy, keyPrefix: strategy,
      defaultLimit: limit, defaultWindowMs: windowMs, tokenRefillRate: limit,
    });
    container.loadModule({ ...module, name: module.module.name });
    return container.resolveAsync(RATE_LIMIT_SERVICE_TOKEN);
  }

  it.each(['fixed-window', 'sliding-window', 'token-bucket'] as const)(
    '%s shares one budget across clients, refuses excess callers and resets only the requested key',
    async strategy => {
      const left = new Container();
      const right = new Container();
      // Only the application clock is fixed. Redis, its TTLs and both connections run normally.
      const now = 1_700_000_000_000;
      vi.useFakeTimers({ toFake: ['Date'], now });
      try {
        const a = await load(left, 'first', strategy);
        const b = await load(right, 'second', strategy);
        expect(await a.consume('account')).toMatchObject({ allowed: true, remaining: limit - 1 });
        expect(await b.getStatus('account')).toMatchObject({ allowed: true, remaining: limit - 1 });
        const results = await Promise.all(
          Array.from({ length: 40 }, (_, i) => (i % 2 ? a : b).consume('account'))
        );
        expect(results.filter(result => result.allowed)).toHaveLength(limit - 1);
        expect(await a.getStatus('account')).toMatchObject({ allowed: false, remaining: 0 });
        await expect(b.enforce('account')).rejects.toThrow(/rate limit/i);
        const suffix = strategy === 'fixed-window' ? `:${Math.floor(now / windowMs)}` : '';
        const key = `${strategy}:account${suffix}`;
        const client = manager.getClient('second');
        expect(await client.pttl(key)).toBeGreaterThan(0);
        if (strategy === 'token-bucket') {
          // Four quarter-token refills must accumulate across independent Redis clients.
          for (let i = 1; i <= 4; i++) {
            vi.setSystemTime(now + (i * windowMs) / (4 * limit));
            expect((await (i % 2 ? a : b).consume('account')).allowed).toBe(i === 4);
          }
        }

        // This suffix is a separate subject, even when the algorithm stores a token balance.
        await b.consume('account:tokens');
        await a.reset('account');
        expect(await client.pttl(key)).toBe(-2);
        expect(await b.getStatus('account')).toMatchObject({ allowed: true, remaining: limit });
        expect(await b.getStatus('account:tokens')).toMatchObject({ remaining: limit - 1 });
      } finally {
        vi.useRealTimers();
        await Promise.all([left.dispose(), right.dispose()]);
      }
    }
  );

  it('rejects a disconnected acquisition and reuses the server budget after reconnect', async () => {
    const container = new Container();
    try {
      const service = await load(container, 'first', 'sliding-window');
      const client = manager.getClient('first');
      expect((await service.consume('outage')).remaining).toBe(limit - 1);
      client.disconnect();
      await vi.waitUntil(() => client.status === 'end');
      await expect(service.consume('outage')).rejects.toThrow(/Redis checkAndConsume/);
      await client.connect();
      expect((await service.consume('outage')).remaining).toBe(limit - 2);
    } finally {
      await container.dispose();
    }
  });
});
