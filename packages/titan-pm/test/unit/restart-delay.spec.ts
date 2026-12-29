import { expect, it, vi } from 'vitest';
import { computeBackoff as coreBackoff } from '@omnitron-dev/titan/utils';
import { computeBackoff, backoffSchedule, sleepBackoff } from '../../src/index.js';

it('shares one calculation for zero-based retries and one-based restarts', () => {
  expect(computeBackoff).toBe(coreBackoff);
  expect(computeBackoff(0)).toBe(0);
  expect(computeBackoff(1)).toBe(300);
  for (const attempt of [0, 1, 2, 5, 18, 1024]) {
    expect(computeBackoff(attempt + 1)).toBe(coreBackoff({ attempt, baseMs: 300, maxMs: 30_000 }));
  }
});

it('keeps restart step sizes, rounding and the ceiling including symmetric jitter', () => {
  const sequence = backoffSchedule({ type: 'linear', initial: 10, factor: 1.5, max: 42 });
  expect(Array.from({ length: 5 }, () => sequence.next().value)).toEqual([10, 25, 40, 42, 42]);
  expect(computeBackoff(3, { type: 'fixed', initial: 10.6 })).toBe(11);
  const rng = vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.999);
  try {
    expect(computeBackoff(2, { jitter: 0.25 })).toBe(450);
    expect(computeBackoff(2, { jitter: 0.25, max: 640 })).toBe(640);
  } finally { rng.mockRestore(); }
});

it('uses the computed restart delay in the actual sleep', async () => {
  vi.useFakeTimers();
  try {
    const wake = vi.fn();
    const wait = sleepBackoff(3, { initial: 7 }).then(wake);
    await vi.advanceTimersByTimeAsync(27);
    expect(wake).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(wake).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});
