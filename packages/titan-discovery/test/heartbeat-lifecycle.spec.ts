import type { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Container } from '@omnitron-dev/titan/nexus';
import { createNullLogger, LOGGER_TOKEN } from '@omnitron-dev/titan/module/logger';
import { REDIS_MANAGER } from '@omnitron-dev/titan-redis';
import { DiscoveryModule } from '../src/discovery.module.js';
import { DiscoveryService } from '../src/discovery.service.js';
import { DISCOVERY_SERVICE_TOKEN, REDIS_TOKEN, type DiscoveryEvent } from '../src/types.js';

function setup() {
  const events: DiscoveryEvent[] = [];
  const subscriber = {
    subscribe: vi.fn(async () => 1), unsubscribe: vi.fn(async () => 0),
    on: vi.fn(), off: vi.fn(), disconnect: vi.fn(),
  };
  const pipeline = { del: vi.fn(), srem: vi.fn(), exec: vi.fn(async () => []) };
  const redis = {
    duplicate: vi.fn(() => subscriber),
    eval: vi.fn(async (..._args: unknown[]) => 1),
    publish: vi.fn(async (_channel: string, payload: string) => events.push(JSON.parse(payload))),
    pipeline: vi.fn(() => pipeline),
  };
  const create = () => new DiscoveryService(redis as unknown as Redis, createNullLogger(), {
    pubSubEnabled: true, heartbeatInterval: 10, retryDelay: 100,
  });
  return { create, service: create(), events, redis, subscriber, pipeline };
}

describe('Discovery heartbeat lifetime', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('starts one probe and drops ticks while the previous heartbeat is pending', async () => {
    const { service, redis } = setup();
    await Promise.all([service.onStart(), service.onStart()]);
    expect(redis.duplicate).toHaveBeenCalledTimes(1);
    expect(redis.eval).toHaveBeenCalledTimes(1);
    const delayed = Promise.withResolvers<number>();
    redis.eval.mockReturnValueOnce(delayed.promise);
    await vi.advanceTimersByTimeAsync(100);
    expect(redis.eval).toHaveBeenCalledTimes(2);
    delayed.resolve(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(redis.eval).toHaveBeenCalledTimes(3);
    await service.onStop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('coalesces changes behind a tick and announces only the acknowledged generation', async () => {
    const { service, redis, events } = setup();
    await service.onStart();
    const old = Promise.withResolvers<number>();
    const latest = Promise.withResolvers<number>();
    redis.eval.mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
    await vi.advanceTimersByTimeAsync(10);
    const changes = Promise.all([
      service.registerNode('replacement', 'one', []),
      service.updateAddress('two'),
      service.registerService({ name: 'worker' }),
    ]);
    await vi.advanceTimersByTimeAsync(20);
    expect(redis.eval).toHaveBeenCalledTimes(2);
    old.resolve(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(events).toHaveLength(1);
    expect(service.isRegistered()).toBe(false);
    expect(redis.eval).toHaveBeenCalledTimes(3);
    expect(redis.eval.mock.calls[2]?.slice(5, 8)).toEqual(['replacement', 'two', '[{"name":"worker"}]']);
    latest.resolve(1);
    await changes;
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ type: 'NODE_REGISTERED', nodeId: 'replacement', address: 'two' });
    await service.onStop();
  });

  it('cannot rearm a delayed startup after stop and replacement by a fresh instance', async () => {
    const { create, service, redis, events, pipeline } = setup();
    const delayed = Promise.withResolvers<number>();
    redis.eval.mockReturnValueOnce(delayed.promise);
    const starting = service.onStart();
    await vi.advanceTimersByTimeAsync(0);
    expect(redis.eval).toHaveBeenCalledOnce();
    await service.onStop();
    expect(pipeline.del).toHaveBeenCalledWith('titan:discovery:heartbeat:' + service.getNodeId());
    expect(pipeline.exec).toHaveBeenCalledOnce();
    await expect(service.onStart()).rejects.toThrow('Cannot start a stopped DiscoveryService');
    const replacement = create();
    await replacement.onStart();
    delayed.resolve(1);
    await starting;
    await vi.advanceTimersByTimeAsync(10);
    expect(service.isRegistered()).toBe(false);
    expect(replacement.isRegistered()).toBe(true);
    expect(events.map(event => event.nodeId)).toEqual([replacement.getNodeId(), replacement.getNodeId()]);
    expect(pipeline.exec).toHaveBeenCalledOnce();
    expect(redis.eval).toHaveBeenCalledTimes(3);
    await replacement.onStop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not retry a failed tick after deregistration or flush its queued updates', async () => {
    const { service, redis, events } = setup();
    await service.onStart();
    const delayed = Promise.withResolvers<number>();
    redis.eval.mockReturnValueOnce(delayed.promise);
    await vi.advanceTimersByTimeAsync(10);
    const change = service.updateServices([{ name: 'new' }]);
    await service.onStop();
    delayed.reject(Error('late failure'));
    await change;
    await vi.advanceTimersByTimeAsync(1000);
    expect(redis.eval).toHaveBeenCalledTimes(2);
    expect(events.map(event => event.type)).toEqual(['NODE_REGISTERED', 'NODE_DEREGISTERED']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels backoff immediately at stop', async () => {
    const { service, redis } = setup();
    redis.eval.mockRejectedValueOnce(Error('offline'));
    const starting = service.onStart();
    await vi.advanceTimersByTimeAsync(1);
    expect(vi.getTimerCount()).toBe(1);
    await service.onStop();
    await starting;
    expect(vi.getTimerCount()).toBe(0);
    expect(redis.eval).toHaveBeenCalledOnce();
  });

  it('discards a stale retry and still retries a failure for the latest node', async () => {
    const { service, redis, events } = setup();
    redis.eval.mockRejectedValueOnce(Error('first')).mockRejectedValueOnce(Error('second'));
    const starting = service.onStart();
    await vi.advanceTimersByTimeAsync(1);
    const registration = service.registerNode('second', 'new', []);
    await vi.advanceTimersByTimeAsync(101);
    await Promise.all([starting, registration]);
    expect(redis.eval.mock.calls.map(args => args[5])).toEqual([expect.stringMatching(/^titan-/), 'second', 'second']);
    expect(events).toEqual([expect.objectContaining({ type: 'NODE_REGISTERED', nodeId: 'second' })]);
    await service.onStop();
  });

  it('does not install listeners or start ticking when subscription finishes after stop', async () => {
    const { service, subscriber, redis } = setup();
    const delayed = Promise.withResolvers<number>();
    subscriber.subscribe.mockReturnValueOnce(delayed.promise);
    const starting = service.onStart();
    await service.onStop();
    delayed.resolve(1);
    await starting;
    await vi.advanceTimersByTimeAsync(100);
    expect(subscriber.on).not.toHaveBeenCalled();
    expect(subscriber.disconnect).toHaveBeenCalledOnce();
    expect(redis.eval).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases a failed subscriber before a retry and disconnects even when unsubscribe fails', async () => {
    const { service, subscriber, redis } = setup();
    const first = { ...subscriber, subscribe: vi.fn().mockRejectedValue(Error('subscribe failed')), disconnect: vi.fn() };
    redis.duplicate.mockReturnValueOnce(first);
    await expect(service.onStart()).rejects.toThrow('subscribe failed');
    expect(first.disconnect).toHaveBeenCalledOnce();
    await service.onStart();
    const pending = Promise.withResolvers<number>();
    subscriber.unsubscribe.mockReturnValueOnce(pending.promise);
    const stopping = Promise.all([service.onStop(), service.onDestroy()]);
    await vi.advanceTimersByTimeAsync(0);
    expect(subscriber.unsubscribe).toHaveBeenCalledOnce();
    pending.reject(Error('unsubscribe failed'));
    await stopping;
    expect(subscriber.disconnect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('DiscoveryModule Redis ownership', () => {
  it.each(['standalone', 'borrowed'] as const)('retires only a client created by the module (%s)', async mode => {
    const container = new Container();
    const borrowed = { disconnect: vi.fn() };
    container.register(LOGGER_TOKEN, { useValue: createNullLogger() });
    container.register(REDIS_MANAGER, { useValue: { getInternalClient: () => borrowed } as never });
    const module = DiscoveryModule.forRoot({
      clientMode: true, enableNetronIntegration: false,
      ...(mode === 'standalone' ? { redisOptions: { lazyConnect: true } } : {}),
    });
    for (const provider of module.providers ?? []) {
      if (!Array.isArray(provider)) throw new Error('Expected discovery token and provider');
      container.register(provider[0], provider[1]);
    }
    const client = container.resolve(REDIS_TOKEN);
    const disconnect = vi.spyOn(client, 'disconnect');
    const service = container.resolve(DISCOVERY_SERVICE_TOKEN);
    await service.onStart();
    await service.onStop();
    await container.destroyInstances();
    await container.dispose();
    expect(disconnect).toHaveBeenCalledTimes(mode === 'standalone' ? 1 : 0);
    expect(borrowed.disconnect).not.toHaveBeenCalled();
  });
});
