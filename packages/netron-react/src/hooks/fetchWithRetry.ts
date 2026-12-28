import { errorStatus, isAuthError } from '@omnitron-dev/netron-browser/middleware';
import { ErrorCode, isRetryableError } from '@omnitron-dev/netron-protocol';
import type { QueryOptions, RetryConfig } from '../core/types.js';
import { calculateRetryDelay } from '../cache/utils.js';

const MAX_RETRIES = 10;
const cancelledNames = new Set(['AbortError', 'CanceledError', 'CancelledError']);
const cancelledCodes = new Set(['ABORT_ERR', 'ERR_CANCELED', 'ERR_CANCELLED', 'CANCELED', 'CANCELLED', 'ABORTED']);

function canRetry(error: unknown): boolean {
  if (!error || typeof error !== 'object') return true;
  let status = errorStatus(error);
  try {
    const { name, code, retryable } = error as { name?: string; code?: string; retryable?: boolean };
    if (retryable === false || (name && cancelledNames.has(name)) || (code && cancelledCodes.has(code))) return false;
    if (status === undefined && typeof code === 'string' && Object.hasOwn(ErrorCode, code)) {
      const mapped = ErrorCode[code as keyof typeof ErrorCode];
      if (typeof mapped === 'number') status = mapped;
    }
  } catch {
    // A transport may expose a throwing getter. Preserve its original error.
    return false;
  }
  // Unknown network failures retain the caller's policy. Authentication has
  // already had a chance to refresh, and permanent refusals must not loop.
  return status === undefined || status === ErrorCode.TOO_EARLY || isRetryableError(status);
}

function validDelay(value: unknown): value is number {
  // Browsers and Node can turn an overflowing timeout into an immediate retry.
  return typeof value === 'number' && value >= 0 && value <= 2_147_483_647;
}

// Netron reports the server's retry window in seconds. An invalid or
// unrepresentable delay must never turn into an immediate retry.
function minimumDelay(error: unknown): number {
  if (!error || typeof error !== 'object') return 0;
  try {
    const { retryAfterMs = 0, details } = error as { retryAfterMs?: unknown; details?: { retryAfter?: unknown } };
    if (!validDelay(retryAfterMs)) return Infinity;
    const seconds = details?.retryAfter;
    if (seconds === undefined) return retryAfterMs;
    if (typeof seconds === 'number' && seconds >= 0) return Math.max(retryAfterMs, Math.ceil(seconds * 1000));
    if (typeof seconds === 'string' && /^\d+$/.test(seconds)) return Math.max(retryAfterMs, Number(seconds) * 1000);
  } catch { /* preserve the original failure */ }
  return Infinity;
}

/**
 * Apply a bounded retry budget to the shared read before projecting its result.
 * onRetry counts actual additional reads, never their payloads or scheduled waits.
 */
export async function fetchWithRetry<TData, TError>(
  read: () => Promise<TData>,
  signal: AbortSignal,
  retry: QueryOptions<TData, TError>['retry'],
  retryDelay?: QueryOptions<TData, TError>['retryDelay'],
  onRetry?: () => void,
): Promise<TData> {
  const config: RetryConfig = typeof retry === 'object' && retry !== null
    ? { ...retry }
    : { attempts: retry === true || retry === undefined ? 3 : retry === false ? 0 : retry };
  const attempts = Number.isSafeInteger(config.attempts) && config.attempts > 0
    ? Math.min(config.attempts, MAX_RETRIES) : 0;

  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) {
      if (isAuthError(signal.reason)) throw signal.reason;
      throw new DOMException('Query was cancelled', 'AbortError');
    }
    if (attempt > 0 && onRetry) {
      try { onRetry(); } catch { /* A counter cannot change the read's outcome. */ }
    }
    try {
      return await read();
    } catch (err) {
      if (signal.aborted || attempt >= attempts || !canRetry(err) || config.retryCondition?.(err as Error, attempt) === false) {
        throw err;
      }
      if (retryDelay === undefined && (
        (config.initialDelay !== undefined && !validDelay(config.initialDelay)) ||
        (config.maxDelay !== undefined && !validDelay(config.maxDelay))
      )) throw err;
      // Callbacks are zero-based. The backoff calculator starts at one.
      const delay = typeof retryDelay === 'function'
        ? retryDelay(attempt, err as TError)
        : retryDelay === undefined ? calculateRetryDelay(attempt + 1, config) : retryDelay;
      const minimum = minimumDelay(err);
      if (!validDelay(delay) || !validDelay(minimum) || (config.maxDelay !== undefined && minimum > config.maxDelay)) throw err;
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
        const timer = setTimeout(finish, Math.max(delay, minimum));
        signal.addEventListener('abort', finish, { once: true });
      });
    }
  }
}
