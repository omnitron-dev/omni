import { describe, expect, it, vi } from 'vitest';
import { fetchWithRetry } from '../src/hooks/fetchWithRetry.js';

describe('shared query read retries', () => {
  it.each([
    [undefined, 3], [true, 3], [false, 0], [0, 0], [2, 2],
    [11, 10], [{ attempts: 500 }, 10], [Number.MAX_SAFE_INTEGER, 10],
    [-1, 0], [1.5, 0], [NaN, 0], [Infinity, 0], [2 ** 53, 0],
  ] as const)(
    'bounds the additional reads for retry=%o and records only attempts that started', async (retry, expected) => {
      const failure = Error('offline');
      const read = vi.fn().mockRejectedValue(failure);
      const onRetry = vi.fn();
      await expect(fetchWithRetry(read, new AbortController().signal, retry, 0, onRetry)).rejects.toBe(failure);
      expect(read).toHaveBeenCalledTimes(1 + expected);
      expect(onRetry.mock.calls).toEqual(Array.from({ length: expected }, () => []));
    },
  );

  it.each([Infinity, NaN, -1, 2.5, '2'])('does not coerce invalid RetryConfig.attempts=%s', async value => {
    const read = vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValue('unexpected');
    await expect(fetchWithRetry(read, new AbortController().signal, { attempts: value as number }, 0))
      .rejects.toThrow('offline');
    expect(read).toHaveBeenCalledOnce();
  });

  it.each([-1, NaN, Infinity, 2 ** 31, '5', null])('refuses invalid or overflowing delays (%s)', async value => {
    const invalid = value as number;
    const failure = Error('offline');
    for (const [config, delay] of [
      [1, invalid], [1, () => invalid], [{ attempts: 1, initialDelay: invalid }, undefined],
      [{ attempts: 1, maxDelay: invalid }, undefined],
    ] as const) {
      const read = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue('unexpected');
      await expect(fetchWithRetry(read, new AbortController().signal, config, delay)).rejects.toBe(failure);
      expect(read).toHaveBeenCalledOnce();
    }
  });

  it.each([
    new DOMException('Request aborted', 'AbortError'), { name: 'CanceledError' }, { code: 'ABORT_ERR' },
    { code: 'ERR_CANCELED' }, { code: 'CANCELLED' }, { statusCode: 401 }, { response: { status: 403 } },
    { code: 'SESSION_REVOKED' }, { details: { error: { code: '403' } } }, { status: 400 },
    { code: 'NOT_FOUND' }, { httpStatus: 422 }, { code: 501 }, { status: 503, retryable: false },
  ])('preserves terminal failure %o even with a permissive predicate', async failure => {
    const read = vi.fn().mockRejectedValue(failure);
    const retryCondition = vi.fn(() => true);
    const delay = vi.fn(() => 0);
    await expect(fetchWithRetry(read, new AbortController().signal, { attempts: 2, retryCondition }, delay))
      .rejects.toBe(failure);
    expect(read).toHaveBeenCalledOnce();
    expect(retryCondition).not.toHaveBeenCalled();
    expect(delay).not.toHaveBeenCalled();
  });

  it.each([408, 425, 429, 500, 502, 503, 504])('retries temporary status %s with zero-based callbacks', async status => {
    const failure = Object.assign(Error('temporary'), { status });
    const read = vi.fn().mockRejectedValue(failure);
    const retryCondition = vi.fn((_error: Error, attempt: number) => attempt === 0);
    const delay = vi.fn(() => 0);
    const onRetry = vi.fn();
    await expect(fetchWithRetry(read, new AbortController().signal, { attempts: 3, retryCondition }, delay, onRetry))
      .rejects.toBe(failure);
    expect(read).toHaveBeenCalledTimes(2);
    expect(retryCondition.mock.calls).toEqual([[failure, 0], [failure, 1]]);
    expect(delay).toHaveBeenCalledExactlyOnceWith(0, failure);
    expect(onRetry).toHaveBeenCalledExactlyOnceWith();
  });

  it('respects the server retry window even when local retryDelay requests zero', async () => {
    vi.useFakeTimers();
    try {
      const read = vi.fn().mockRejectedValueOnce({ code: 429, details: { retryAfter: '4' } }).mockResolvedValue('ok');
      const result = fetchWithRetry(read, new AbortController().signal, 1, 0);
      await vi.advanceTimersByTimeAsync(3999);
      expect(read).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toBe('ok');
    } finally { vi.useRealTimers(); }
  });

  it.each([-1, '3s', 5, Infinity, 2 ** 31])('stops on an invalid or out-of-budget server delay %s', async retryAfter => {
    const failure = { code: 503, details: { retryAfter } };
    const read = vi.fn().mockRejectedValue(failure);
    await expect(fetchWithRetry(read, new AbortController().signal, { attempts: 2, maxDelay: 4000 }, 0))
      .rejects.toBe(failure);
    expect(read).toHaveBeenCalledOnce();
  });

  it('starts the built-in linear backoff at the initial delay and respects maxDelay', async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockRejectedValueOnce(Error()).mockRejectedValueOnce(Error()).mockResolvedValue('ok');
    const onRetry = vi.fn(() => { throw Error('counter unavailable'); });
    const result = fetchWithRetry(read, new AbortController().signal,
      { attempts: 2, initialDelay: 100, maxDelay: 150, backoff: 'linear' }, undefined, onRetry);
    await vi.advanceTimersByTimeAsync(99);
    expect(read).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(150);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(11);
    await expect(result).resolves.toBe('ok');
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('releases the timer immediately on cancellation without counting a scheduled retry', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const read = vi.fn().mockRejectedValue(Error('offline'));
    const onRetry = vi.fn();
    const pending = fetchWithRetry(read, controller.signal, 3, 60_000, onRetry);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError', message: 'Query was cancelled' });
    expect(vi.getTimerCount()).toBe(0);
    expect(read).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('does not start a retry if cancelled between timeout and the next microtask', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const read = vi.fn().mockRejectedValue(Error('offline'));
    const onRetry = vi.fn();
    const pending = fetchWithRetry(read, controller.signal, 1, 100, onRetry);
    await vi.advanceTimersByTimeAsync(0);
    vi.advanceTimersByTime(100);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(read).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('carries a revocation across backoff and refuses an already cancelled read', async () => {
    const controller = new AbortController();
    const denied = { code: 'FORBIDDEN' };
    const read = vi.fn().mockRejectedValue(Error('offline'));
    await expect(fetchWithRetry(read, controller.signal, 1, () => {
      controller.abort(denied);
      return 1000;
    })).rejects.toBe(denied);
    await expect(fetchWithRetry(read, controller.signal, true)).rejects.toBe(denied);
    expect(read).toHaveBeenCalledOnce();
  });
});
