import { computeBackoff, type BackoffConfig } from '@omnitron-dev/titan/utils';

/**
 * Generator that yields successive backoff delays. Useful when the
 * caller wants to walk the schedule explicitly (e.g. a retry loop
 * that needs to compute "the next two delays" up front).
 */
export function* backoffSchedule(config: BackoffConfig = {}): Generator<number> {
  let attempt = 1;
  while (true) {
    yield computeBackoff(attempt, config);
    attempt += 1;
  }
}

/**
 * Sleep for the computed delay. Convenience for the common case
 * `await sleep(computeBackoff(n, cfg))`.
 */
export function sleepBackoff(attempt: number, config?: BackoffConfig): Promise<void> {
  const ms = computeBackoff(attempt, config);
  if (ms === 0) return Promise.resolve();
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
