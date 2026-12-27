import { isAuthError } from '@omnitron-dev/netron-browser/middleware';
import type { QueryOptions, RetryConfig } from '../core/types.js';
import { calculateRetryDelay } from '../cache/utils.js';

const DEFAULT_RETRY: RetryConfig = {
  attempts: 3,
  initialDelay: 1000,
  maxDelay: 30000,
  backoff: 'exponential',
};

/** Apply retries to the shared read before projecting it for each observer. */
export async function fetchWithRetry<TData, TError>(
  read: () => Promise<TData>,
  signal: AbortSignal,
  retry: QueryOptions<TData, TError>['retry'],
  retryDelay?: QueryOptions<TData, TError>['retryDelay'],
): Promise<TData> {
  const config: RetryConfig = typeof retry === 'number'
    ? { ...DEFAULT_RETRY, attempts: retry }
    : retry === false
      ? { attempts: 0 }
      : { ...DEFAULT_RETRY, ...(typeof retry === 'object' ? retry : {}) };

  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) throw new Error('Query was cancelled');
    try {
      return await read();
    } catch (err) {
      // Authentication middleware has already had its opportunity to refresh.
      // A final refusal must reach the observers without a backoff window.
      if (signal.aborted || isAuthError(err) || !(attempt < config.attempts) || config.retryCondition?.(err as Error, attempt) === false) {
        throw err;
      }
      const delay = typeof retryDelay === 'function'
        ? retryDelay(attempt, err as TError)
        : retryDelay ?? calculateRetryDelay(attempt, config);
      await new Promise<void>(resolve => {
        if (signal.aborted) {
          resolve();
          return;
        }
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, delay);
        signal.addEventListener('abort', finish, { once: true });
      });
    }
  }
}
