import { describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import type { IRedisClient } from '@omnitron-dev/titan-redis';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import { RedisRateLimiter } from '../src/redis-rate-limiter.js';
import { RedisPreferenceStore } from '../src/redis-preference-store.js';
import { InAppChannel } from '../src/channel/channels/inapp.channel.js';
import { DLQManager } from '../src/rotif/dlq-manager.js';

function fixture() {
  const batch = {
    del: vi.fn(), lrem: vi.fn(), lpush: vi.fn(), ltrim: vi.fn(), rpush: vi.fn(), set: vi.fn(),
    expire: vi.fn(), incr: vi.fn(), zadd: vi.fn(), zremrangebyscore: vi.fn(), zcard: vi.fn(), mget: vi.fn(),
    exec: vi.fn(),
  };
  const redis = {
    options: { keyPrefix: '' }, scan: vi.fn(), del: vi.fn(), get: vi.fn(), mget: vi.fn(), publish: vi.fn(),
    multi: () => batch, pipeline: vi.fn(() => batch), xrange: vi.fn(), xrevrange: vi.fn(), xlen: vi.fn(), xdel: vi.fn(),
  };
  return { redis, batch, client: redis as unknown as Redis, channel: new InAppChannel(redis as unknown as IRedisClient) };
}

const replies = (...values: unknown[]) => values.map(value => value instanceof Error ? [value, null] : [null, value]);
const failure = new Error('Redis command failed');

describe('notification Redis counters', () => {
  it('scans literal physical prefixes and bounds each DEL even on oversized SCAN pages', async () => {
    const { redis, client } = fixture();
    redis.options.keyPrefix = 'app[1]:';
    const prefix = 'limits:user*:mail?:';
    const keys = Array.from({ length: 101 }, (_, index) => prefix + 'minute:' + index);
    redis.scan.mockResolvedValueOnce(['9007199254740993', []])
      .mockResolvedValueOnce(['0', keys.map(key => redis.options.keyPrefix + key)]);
    await new RedisRateLimiter(client, { keyPrefix: 'limits:' }).reset('user*', 'mail?');
    const pattern = 'app\\[1\\]:limits:user\\*:mail\\?:*';
    expect(redis.scan.mock.calls).toEqual(['0', '9007199254740993'].map(cursor => [cursor, 'MATCH', pattern, 'COUNT', 100]));
    expect(redis.del.mock.calls).toEqual([keys.slice(0, 100), keys.slice(100)]);
  });

  it('checks the complete prefix before deleting a page and never issues an empty DEL', async () => {
    const { redis, client } = fixture();
    redis.scan.mockResolvedValueOnce(['0', ['limits:a:mail:burst', 'limits:ab:mail:burst']])
      .mockResolvedValueOnce(['0', []]);
    await expect(new RedisRateLimiter(client, { keyPrefix: 'limits:' }).reset('a')).rejects.toThrow(/prefix/);
    expect(redis.del).not.toHaveBeenCalled();
    await new RedisPreferenceStore(client, { keyPrefix: 'prefs:' }).deletePreferences('user?');
    expect(redis.scan).toHaveBeenLastCalledWith('0', 'MATCH', 'prefs:counter:user\\?:*', 'COUNT', 100);
    expect(redis.del.mock.calls).toEqual([['prefs:user?']]);
  });

  it('reads a trimmed burst and the enabled windows in one ordered batch after loading limits', async () => {
    const { redis, client, batch } = fixture();
    redis.get.mockResolvedValue(JSON.stringify({ perMinute: 5, perHour: 0, perDay: 100, burstLimit: 3 }));
    batch.exec.mockResolvedValue(replies(1, 3, ['4', null]));
    const status = await new RedisRateLimiter(client).getStatus('user', 'mail');
    expect(status.allowed).toBe(false);
    expect(status.remaining).toEqual({ burst: 0, minute: 1, day: 100 });
    expect(batch.zremrangebyscore).toHaveBeenCalledBefore(batch.zcard);
    expect(batch.zcard).toHaveBeenCalledBefore(batch.mget);
    expect(batch.mget).toHaveBeenCalledWith(expect.stringContaining(':minute:'), expect.stringContaining(':day:'));
    expect(batch.exec).toHaveBeenCalledTimes(1);
    expect(redis.mget).not.toHaveBeenCalled();
  });

  it('avoids empty MGET and keeps the single direct read when burst tracking is disabled', async () => {
    const { redis, client, batch } = fixture();
    batch.exec.mockResolvedValue(replies(0, 1));
    const limiter = new RedisRateLimiter(client, { defaultLimits: { perMinute: 0, perHour: 0, perDay: 0 } });
    expect((await limiter.getStatus('user', 'mail')).remaining).toEqual({ burst: 9 });
    expect(batch.mget).not.toHaveBeenCalled();
    redis.mget.mockResolvedValue([null, '500', null]);
    const fixed = new RedisRateLimiter(client, { enableBurstDetection: false });
    expect((await fixed.getStatus('user', 'mail')).allowed).toBe(false);
    expect(redis.pipeline).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('rejects malformed window counters with burst detection %s', async (burst) => {
    const { redis, client, batch } = fixture();
    const invalid = [null, '1bad', null];
    redis.mget.mockResolvedValue(invalid);
    batch.exec.mockResolvedValue(replies(0, 1, invalid));
    const limiter = new RedisRateLimiter(client, { enableBurstDetection: burst });
    await expect(limiter.checkLimit('user', 'mail')).rejects.toThrow(/counters/);
  });

  it('rejects incomplete checks and failed accounting without retrying commands', async () => {
    const { client, batch } = fixture();
    batch.exec.mockResolvedValueOnce(replies(failure, 0, [null, null, null]))
      .mockResolvedValueOnce(replies(0, 0, []))
      .mockResolvedValueOnce(replies(1, 1, 1, 1, failure, 1, 1, 1))
      .mockResolvedValueOnce(null);
    const limiter = new RedisRateLimiter(client);
    await expect(limiter.checkLimit('user', 'mail')).rejects.toThrow(/command 1 failed/);
    await expect(limiter.checkLimit('user', 'mail')).rejects.toThrow(/counters/);
    await expect(limiter.recordSent('user', 'mail')).rejects.toThrow(/command 5 failed/);
    await expect(new RedisPreferenceStore(client).recordSent('user')).rejects.toThrow();
    expect(batch.exec).toHaveBeenCalledTimes(4);
  });
});

describe('notification delivery and cleanup', () => {
  it('does not publish or confirm a partial in-app write', async () => {
    const { redis, batch, channel } = fixture();
    batch.exec.mockResolvedValueOnce(replies('OK', 1, failure, 'OK')).mockResolvedValueOnce(replies('OK', 1, 1, 'OK'));
    expect(await channel.send({ id: 'user' }, { text: 'test' })).toMatchObject({ success: false, unconfirmed: true });
    expect(redis.publish).not.toHaveBeenCalled();
    expect(await channel.send({ id: 'user' }, { text: 'test' })).toMatchObject({ success: true });
    expect(redis.publish).toHaveBeenCalledTimes(1);
  });

  it('removes only the named notification without reading or replacing the list', async () => {
    const { batch, channel } = fixture();
    batch.exec.mockResolvedValueOnce(replies(1, 2)).mockResolvedValueOnce(replies(1, failure));
    await channel.delete('user', 'item');
    expect(batch.del.mock.calls).toEqual([['notifications:inapp:user:user:notif:item']]);
    expect(batch.lrem).toHaveBeenCalledWith('notifications:inapp:user:user:list', 0, 'item');
    expect(batch.rpush).not.toHaveBeenCalled();
    await expect(channel.delete('user', 'item')).rejects.toThrow(/command 2 failed/);
  });

  it('leaves the original DLQ records in place if an archive command failed', async () => {
    const { redis, client, batch } = fixture();
    redis.xrange.mockResolvedValue([['1-0', ['timestamp', '1']]]);
    batch.exec.mockResolvedValueOnce(replies(failure, 1)).mockResolvedValueOnce(replies(1, failure));
    const manager = new DLQManager(client, createNullLogger(), { archiveBeforeDelete: true });
    await expect(manager.cleanup()).rejects.toThrow(/command 1 failed/);
    await expect(manager.cleanup()).rejects.toThrow(/command 2 failed/);
    expect(redis.xdel).not.toHaveBeenCalled();
  });

  it('requires a confirmed archive size and expiry before deleting the original', async () => {
    const { redis, client, batch } = fixture();
    redis.xrange.mockResolvedValue([['1-0', ['timestamp', '1']]]);
    redis.xlen.mockResolvedValue(0);
    redis.xdel.mockResolvedValue(1);
    batch.exec.mockResolvedValueOnce(replies(0, 1)).mockResolvedValueOnce(replies(1, 0)).mockResolvedValueOnce(replies(1, 1));
    const manager = new DLQManager(client, createNullLogger(), { archiveBeforeDelete: true });
    await expect(manager.cleanup()).rejects.toThrow(/archive/);
    await expect(manager.cleanup()).rejects.toThrow(/archive/);
    expect(redis.xdel).not.toHaveBeenCalled();
    expect(await manager.cleanup()).toBe(1);
    expect(redis.xdel).toHaveBeenCalledExactlyOnceWith('rotif:dlq', '1-0');
  });

  it('counts only messages actually removed when another cleanup races the batch', async () => {
    const { redis, client } = fixture();
    redis.xrange.mockResolvedValueOnce([['1-0', ['timestamp', '1']], ['2-0', ['timestamp', '2']]]).mockResolvedValue([]);
    redis.xdel.mockResolvedValue(1);
    redis.xlen.mockResolvedValue(0);
    redis.xrevrange.mockResolvedValue([]);
    const manager = new DLQManager(client, createNullLogger());
    expect(await manager.cleanup()).toBe(1);
    expect(redis.xdel).toHaveBeenCalledWith('rotif:dlq', '1-0', '2-0');
    expect((await manager.getStats()).messagesCleanedUp).toBe(1);
  });
});
