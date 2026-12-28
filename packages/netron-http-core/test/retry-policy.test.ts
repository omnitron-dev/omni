import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeHttpError, TitanError } from '@omnitron-dev/netron-protocol';
import { RetryManager } from '../src/retry-manager.js';

const policy = { attempts: 1, initialDelay: 1, jitter: 0 };

afterEach(() => {
  vi.useRealTimers();
});

describe('retry eligibility', () => {
  it.each([200, 401, 403, 408, 500, 503])('does not replay a write on HTTP %i with a nested 429', async status => {
    const refusal = new TitanError(decodeHttpError(status, { error: { code: 'TOO_MANY_REQUESTS' } }));
    expect(refusal.httpStatus).toBe(429);
    expect(refusal.responseStatus).toBe(status);
    const write = vi.fn().mockRejectedValueOnce(refusal).mockResolvedValue('replayed');
    await expect(new RetryManager().execute(write, policy)).rejects.toBe(refusal);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('prefers the wire response over conflicting status and network fields', async () => {
    const failure = { responseStatus: 503, status: 429, code: 'ECONNREFUSED' };
    const write = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue('replayed');
    await expect(new RetryManager().execute(write, policy)).rejects.toBe(failure);
    expect(write).toHaveBeenCalledTimes(1);
    const rejected = new TitanError(decodeHttpError(429, {}));
    const retry = vi.fn().mockRejectedValueOnce(rejected).mockResolvedValue('accepted');
    await expect(new RetryManager().execute(retry, { ...policy, idempotent: true })).resolves.toBe('accepted');
    expect(retry).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['HTTP', new TitanError(decodeHttpError(429, {}, { 'Retry-After': '0' }))],
    ['transport', { status: 429 }],
    ['RPC', new TitanError({ code: 429, message: 'Quota reached after append' })],
  ] as const)('preserves the original %s refusal after a mutation without duplicating its effect', async (_, error) => {
    const effects: number[] = [];
    const write = async () => {
      effects.push(1);
      throw error;
    };
    const onRetry = vi.fn();
    const manager = new RetryManager();
    await expect(manager.execute(write, { ...policy, attempts: 2, onRetry })).rejects.toBe(error);
    expect(effects).toEqual([1]);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it.each([true, false])('captures idempotency before invoking the operation, per-call option=%s', async perCall => {
    const config = { ...policy, idempotent: false };
    const manager = new RetryManager(perCall ? {} : { defaultOptions: config });
    const failure = { status: 503 };
    const write = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue('replayed');
    const result = manager.execute(write, perCall ? config : policy);
    config.idempotent = true;
    await expect(result).rejects.toBe(failure);
    expect(write).toHaveBeenCalledTimes(1);
  });
});

describe('retry observation', () => {
  it('keeps the confirmed result despite throwing and rejected diagnostics', async () => {
    const fail = () => { throw new Error('diagnostics unavailable'); };
    const manager = new RetryManager({ logger: { debug: fail, warn: fail } });
    const writes = vi.fn().mockRejectedValueOnce({ status: 429 }).mockResolvedValue('committed');
    const context = { events: 0 };
    manager.on('retry', fail);
    manager.once('retry-success', async () => fail());
    manager.on('retry-success', fail);
    manager.on('retry-success', function record(this: typeof context) { this.events++; }, context);
    await expect(manager.execute(writes, { ...policy, idempotent: true, onRetry: fail })).resolves.toBe('committed');
    expect(writes).toHaveBeenCalledTimes(2);
    expect(context.events).toBe(1);
    expect(manager.listenerCount('retry-success')).toBe(2);
    expect(manager.getStats()).toMatchObject({ successfulRetries: 1, failedRetries: 0 });
  });

  it('keeps the original error on exhaustion and isolates breaker events from probe results', async () => {
    vi.useFakeTimers();
    const manager = new RetryManager({
      circuitBreaker: { threshold: 1, windowTime: 100, cooldownTime: 10, successThreshold: 1 },
    });
    for (const event of ['retry-exhausted', 'circuit-breaker-open', 'circuit-breaker-half-open', 'circuit-breaker-closed']) {
      manager.on(event, () => { throw new Error(event); });
    }
    const failure = { status: 503 };
    await expect(manager.execute(async () => { throw failure; }, { attempts: 0, idempotent: true })).rejects.toBe(failure);
    expect(manager.getCircuitBreakerState()).toBe('open');
    await vi.advanceTimersByTimeAsync(10);
    const probe = vi.fn(async () => 'ok');
    await expect(manager.execute(probe, policy)).resolves.toBe('ok');
    expect(probe).toHaveBeenCalledTimes(1);
    expect(manager.getCircuitBreakerState()).toBe('closed');
  });
});

describe('circuit breaker failure window', () => {
  it('counts recent settlements across overlapping windows, including the exact boundary', async () => {
    vi.useFakeTimers();
    const manager = new RetryManager({ circuitBreaker: { threshold: 3, windowTime: 100, cooldownTime: 500 } });
    const failure = { status: 503 };
    const fail = () => manager.execute(async () => { throw failure; }, { attempts: 0 });
    await expect(fail()).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(70);
    await expect(fail()).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(70);
    await expect(fail()).rejects.toBe(failure);
    expect(manager.getCircuitBreakerState()).toBe('closed'); // Only 70 and 140 remain.
    await vi.advanceTimersByTimeAsync(30);
    await expect(fail()).rejects.toBe(failure);
    expect(manager.getCircuitBreakerState()).toBe('open'); // 70, 140 and 170.
  });

  it('ages out failures during a slow request and does not carry them across a reset', async () => {
    vi.useFakeTimers();
    const manager = new RetryManager({ circuitBreaker: { threshold: 2, windowTime: 100, cooldownTime: 500 } });
    const failure = { status: 503 };
    const fail = () => manager.execute(async () => { throw failure; }, { attempts: 0 });
    await expect(fail()).rejects.toBe(failure);
    let reject!: (error: unknown) => void;
    const slow = manager.execute(() => new Promise((_, fail) => { reject = fail; }), { attempts: 0 });
    await vi.advanceTimersByTimeAsync(101);
    reject(failure);
    await expect(slow).rejects.toBe(failure);
    expect(manager.getCircuitBreakerState()).toBe('closed');
    manager.resetCircuitBreaker();
    await expect(fail()).rejects.toBe(failure);
    expect(manager.getCircuitBreakerState()).toBe('closed');
  });
});
