import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { createNullLogger } from '@omnitron-dev/titan/module/logger';
import {
  RedisManager, RedisRateLimit, RedisService, assertRedisPipelineResults, escapeRedisGlob, scanRedisKeys,
  type IRedisClient, type IRedisScanResult,
} from '../src/index.js';
import { MockRedisClient } from './utils/redis-test-utils.js';

describe('cursor scans', () => {
  it('sends the exact cursor through the managed ioredis client and named service without connecting', async () => {
    const manager = new RedisManager({}, createNullLogger());
    const client: IRedisClient = await manager.createClient({ namespace: 'cache', lazyConnect: true });
    try {
      const raw = manager.getInternalClient('cache');
      const send = vi.spyOn(raw, 'sendCommand').mockResolvedValue(['0', ['a:1']]);
      const cursor = '18446744073709551615';
      const expected: IRedisScanResult = ['0', ['a:1']];
      await expect(client.scan(cursor, 'MATCH', 'a:*', 'COUNT', 8)).resolves.toEqual(expected);
      await expect(new RedisService(manager).scan(cursor, 'a:*', 8, 'cache')).resolves.toEqual(expected);
      expect(send).toHaveBeenCalledTimes(2);
      for (const [command] of send.mock.calls) {
        expect(command.name).toBe('scan');
        expect(command.args.map(String)).toEqual([cursor, 'MATCH', 'a:*', 'COUNT', '8']);
      }
      expect(client.pipeline().del('a:1').lrem('a:ids', 0, '1').length).toBe(2);
      expect(client.status).toBe('wait');
    } finally {
      await manager.destroy();
    }
  });

  it('crosses empty pages, preserves duplicates and consumes the terminal page', async () => {
    const scan = vi.fn<() => Promise<IRedisScanResult>>()
      .mockResolvedValueOnce(['18446744073709551615', []])
      .mockResolvedValueOnce(['12', ['a', 'b']])
      .mockResolvedValueOnce(['0', ['b']]);
    const pages: string[][] = [];
    for await (const page of scanRedisKeys({ scan }, '*', 1)) pages.push(page);
    expect(pages).toEqual([['a', 'b'], ['b']]);
    expect(scan.mock.calls).toEqual([
      ['0', 'MATCH', '*', 'COUNT', 1],
      ['18446744073709551615', 'MATCH', '*', 'COUNT', 1],
      ['12', 'MATCH', '*', 'COUNT', 1],
    ]);
  });

  it('does not prefetch after early return and propagates a later Redis failure', async () => {
    const error = new Error('connection lost');
    const scan = vi.fn<() => Promise<IRedisScanResult>>()
      .mockResolvedValueOnce(['4', ['a']])
      .mockResolvedValueOnce(['5', []])
      .mockRejectedValueOnce(error);
    for await (const _page of scanRedisKeys({ scan }, '*')) break;
    expect(scan).toHaveBeenCalledOnce();
    await expect(scanRedisKeys({ scan }, '*').next()).rejects.toBe(error);
  });

  it('matches literal wildcard characters and backslashes without KEYS', async () => {
    const client = new MockRedisClient();
    const keys = vi.spyOn(client, 'keys');
    const prefix = 'tag:[ab]*?\\:';
    expect(escapeRedisGlob(prefix)).toBe('tag:\\[ab\\]\\*\\?\\\\:');
    await client.set('tag:ab:unrelated', '1');
    await client.set(prefix + 'one', '2');
    const pages: string[][] = [];
    for await (const page of scanRedisKeys(client, escapeRedisGlob(prefix) + '*', 1)) pages.push(page);
    expect(pages).toEqual([[prefix + 'one']]);
    expect(keys).not.toHaveBeenCalled();
  });

  it('refuses cluster-wide scans, invalid counts and clients without SCAN', async () => {
    const cluster = { nodes: vi.fn(), scan: vi.fn(), keys: vi.fn() };
    await expect(scanRedisKeys(cluster, '*').next()).rejects.toThrow(/Cluster/);
    await expect(scanRedisKeys({ scan: cluster.scan }, '*', 0).next()).rejects.toThrow(/COUNT/);
    await expect(scanRedisKeys({ keys: cluster.keys } as never, '*').next()).rejects.toThrow(/SCAN/);
    expect(cluster.scan).not.toHaveBeenCalled();
    expect(cluster.keys).not.toHaveBeenCalled();
  });

  it.each([
    { reply: [0, []] }, { reply: ['-1', []] }, { reply: ['0', [42]] }, { reply: null },
  ])('rejects malformed SCAN reply $reply', async ({ reply }) => {
    const scan = vi.fn().mockResolvedValue(reply);
    await expect(scanRedisKeys({ scan }, '*').next()).rejects.toThrow(/Malformed Redis SCAN/);
  });

  it('stops on a stuck cursor before returning any repeated page', async () => {
    const scan = vi.fn().mockResolvedValue(['42', []]);
    await expect(scanRedisKeys({ scan }, '*').next()).rejects.toThrow(/did not advance/);
    expect(scan).toHaveBeenCalledTimes(2);
  });
});

describe('pipeline replies', () => {
  it('accepts complete replies including zero, empty strings and absent values', () => {
    assertRedisPipelineResults([[null, 0], [null, ''], [null, null]], 3);
    assertRedisPipelineResults([], 0);
  });

  it.each([
    { reply: null }, { reply: [] }, { reply: [[null, 1], [null, 2]] },
    { reply: [null] }, { reply: [[null]] }, { reply: [[null, undefined]] },
    { reply: [['error', 1]] }, { reply: [[null, 1, 2]] },
  ])('rejects aborted, incomplete or malformed responses $reply', ({ reply }) => {
    expect(() => assertRedisPipelineResults(reply, 1)).toThrow(/Redis pipeline/);
  });

  it('identifies the failing command and keeps the original cause off the outer message', () => {
    const error = new Error('WRONGTYPE key');
    expect(() => assertRedisPipelineResults([[null, 1], [error], [null, 2]], 3))
      .toThrow(expect.objectContaining({ message: 'Redis pipeline command 2 failed', cause: error }));
  });
});

describe('@RedisRateLimit', () => {
  function setup() {
    const exec = vi.fn();
    const run = vi.fn(() => 'processed');
    const pipeline = {
      zremrangebyscore: vi.fn(), zadd: vi.fn(), zcard: vi.fn(), expire: vi.fn(), exec,
    };
    const getClient = vi.fn(() => ({ pipeline: () => pipeline, get: vi.fn().mockResolvedValue(null) }));
    class Endpoint {
      redisManager = { getClient };
      @RedisRateLimit({ points: 2, duration: 10_000 })
      async handle() { return run(); }
    }
    return { endpoint: new Endpoint(), run, exec, getClient };
  }

  it.each([0, 1, 2, 3])('stops on a per-command error at index %i', async (index) => {
    const { endpoint, run, exec } = setup();
    const results: unknown[] = [[null, 0], [null, 1], [null, 1], [null, 1]];
    results[index] = [new Error('failed'), null];
    exec.mockResolvedValue(results);
    await expect(endpoint.handle()).rejects.toThrow(/Redis pipeline command/);
    expect(exec).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });

  it('propagates provider and pipeline failures and rejects missing counts and expiry', async () => {
    const { endpoint, run, exec, getClient } = setup();
    const error = new Error('connection lost');
    getClient.mockImplementationOnce(() => { throw error; });
    await expect(endpoint.handle()).rejects.toBe(error);
    exec.mockRejectedValueOnce(error);
    await expect(endpoint.handle()).rejects.toBe(error);
    for (const reply of [null, [], [[null, 0], [null, 1], [null, null], [null, 1]],
      [[null, 0], [null, 1], [null, 1], [null, 0]]]) {
      exec.mockResolvedValueOnce(reply);
      await expect(endpoint.handle()).rejects.toThrow();
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('applies the limit to a confirmed cardinality', async () => {
    const { endpoint, run, exec } = setup();
    exec.mockResolvedValueOnce([[null, 0], [null, 1], [null, 2], [null, 1]]);
    exec.mockResolvedValueOnce([[null, 0], [null, 1], [null, 3], [null, 1]]);
    await expect(endpoint.handle()).resolves.toBe('processed');
    await expect(endpoint.handle()).rejects.toThrow('Too many requests');
    expect(run).toHaveBeenCalledOnce();
  });
});
