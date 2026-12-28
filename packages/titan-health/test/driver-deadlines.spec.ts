import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseHealthIndicator, HealthService, RedisHealthIndicator } from '../src/index.js';

describe('driver calls that outlive their health checks', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(['redis', 'database'])('bounds abandoned %s reads until the driver settles', async kind => {
    const pending = Promise.withResolvers<string>();
    const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue('PONG');
    const indicator = kind === 'redis'
      ? new RedisHealthIndicator({ ping: read }, { timeout: 500 })
      : new DatabaseHealthIndicator({ query: read }, { timeout: 500 });
    const service = new HealthService({ timeout: 10 });
    service.registerIndicator(indicator);
    const first = service.check();
    await vi.advanceTimersByTimeAsync(10);
    expect((await first).status).toBe('unhealthy');
    const next = await Promise.all(Array.from({ length: 100 }, () => service.checkOne(kind)));
    expect(read).toHaveBeenCalledTimes(1);
    expect(next.every(r => r.status === 'unhealthy' && r.message?.includes('still pending'))).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    pending.reject(new Error('late result'));
    await vi.advanceTimersByTimeAsync(0);
    expect((await service.checkOne(kind)).status).toBe('healthy');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('releases a cancelled dispatch before any I/O and handles synchronous driver errors', async () => {
    const ping = vi.fn().mockImplementationOnce(() => { throw new Error('offline'); }).mockResolvedValue('PONG');
    const indicator = new RedisHealthIndicator({ ping });
    const controller = new AbortController();
    const check = indicator.check(controller.signal);
    controller.abort();
    expect((await check).message).toBe('Health check cancelled');
    expect(ping).not.toHaveBeenCalled();
    expect((await indicator.check()).message).toBe('Redis PING failed');
    expect((await indicator.check()).status).toBe('healthy');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('checks again on dispatch if another reader was cancelled in the same turn', async () => {
    const pending = Promise.withResolvers<string>();
    const ping = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue('PONG');
    const indicator = new RedisHealthIndicator({ ping });
    const controller = new AbortController();
    const first = indicator.check(controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    const second = indicator.check();
    controller.abort();
    expect((await first).status).toBe('unhealthy');
    expect((await second).message).toContain('still pending');
    expect(ping).toHaveBeenCalledTimes(1);
    pending.resolve('PONG');
    await vi.advanceTimersByTimeAsync(0);
    expect((await indicator.check()).status).toBe('healthy');
    expect(ping).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains the original connection across deferred dispatch and gates each timed-out read', async () => {
    const a = Promise.withResolvers<void>();
    const b = Promise.withResolvers<void>();
    const query = vi.fn().mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise).mockResolvedValue(undefined);
    const old = { query };
    const current = { query: vi.fn(async () => {}) };
    const indicator = new DatabaseHealthIndicator(old, { timeout: 20 });
    const pair = Promise.all([indicator.check(), indicator.check()]);
    indicator.setConnection(current);
    await vi.advanceTimersByTimeAsync(20);
    expect(query).toHaveBeenCalledTimes(2);
    expect((await pair).every(r => r.status === 'unhealthy')).toBe(true);
    expect((await indicator.check()).status).toBe('healthy');
    indicator.setConnection(old);
    a.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect((await indicator.check()).status).toBe('unhealthy');
    expect(query).toHaveBeenCalledTimes(2);
    b.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect((await indicator.check()).status).toBe('healthy');
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('skips a stalled optional INFO without suppressing PING', async () => {
    const late = Promise.withResolvers<string>();
    const info = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValue('used_memory:1\r\nused_memory_peak:2\r\nmaxmemory:100');
    const ping = vi.fn(async () => 'PONG');
    const indicator = new RedisHealthIndicator({ ping, info }, { timeout: 20, includeMemoryInfo: true });
    const first = indicator.check();
    await vi.advanceTimersByTimeAsync(20);
    expect((await first).status).toBe('healthy');
    expect((await indicator.check()).status).toBe('healthy');
    expect(info).toHaveBeenCalledTimes(1);
    expect(ping).toHaveBeenCalledTimes(2);
    late.resolve('');
    await vi.advanceTimersByTimeAsync(0);
    expect((await indicator.check()).details?.['memory']).toMatchObject({ used: 1 });
    expect(info).toHaveBeenCalledTimes(2);
  });

  it('does not issue a new operation after cancellation, including late PONG followed by INFO', async () => {
    const info = vi.fn(async () => '');
    const reply = Promise.withResolvers<string>();
    const ping = vi.fn(() => reply.promise);
    const indicator = new RedisHealthIndicator({ ping, info }, { includeMemoryInfo: true });
    const controller = new AbortController();
    const read = indicator.check(controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    reply.resolve('PONG');
    await vi.advanceTimersByTimeAsync(0);
    expect(info).not.toHaveBeenCalled();
    expect((await read).status).toBe('unhealthy');
    expect((await indicator.check(controller.signal)).status).toBe('unhealthy');
    expect(ping).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
