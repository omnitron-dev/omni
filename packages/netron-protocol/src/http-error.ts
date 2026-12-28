import { ErrorCode } from './error-codes.js';
import type { ErrorOptions } from './error.js';

/** Convert HTTP delay-seconds or an IMF-fixdate to milliseconds. */
export function parseRetryAfterMs(value: unknown, now = Date.now()): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime()) || date.toUTCString() !== raw) return undefined;
  return Math.max(0, date.getTime() - now);
}

/**
 * A gateway and an application can specify independent limits. Any invalid
 * structured duration prevents automatic retries. Never pass Infinity or a
 * delay above 2^31 - 1 directly to a JavaScript timer.
 */
export function retryDelayFloorMs(error: unknown): number {
  if (!error || typeof error !== 'object') return 0;
  try {
    const { retryAfterMs = 0, details } = error as { retryAfterMs?: unknown; details?: { retryAfter?: unknown } };
    if (typeof retryAfterMs !== 'number' || !(retryAfterMs >= 0)) return Infinity;
    const seconds = details?.retryAfter;
    if (seconds === undefined) return Math.ceil(retryAfterMs);
    if ((typeof seconds === 'number' && seconds >= 0) || (typeof seconds === 'string' && /^\d+$/.test(seconds))) {
      return Math.ceil(Math.max(retryAfterMs, Number(seconds) * 1000));
    }
  } catch { /* A failed property read must preserve the original refusal. */ }
  return Infinity;
}

/** Decode numeric codes, decimal strings and the shared symbolic taxonomy. */
function numericCode(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw > 0 ? raw : undefined;
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (/^[1-9]\d*$/.test(value)) {
    const code = Number(value);
    return Number.isSafeInteger(code) ? code : undefined;
  }
  if (!Object.hasOwn(ErrorCode, value)) return undefined;
  const code = ErrorCode[value as keyof typeof ErrorCode];
  return typeof code === 'number' ? code : undefined;
}

/**
 * Shared HTTP error contract for server and browser clients. An application
 * code stays in details.errorCode; its numeric category comes from HTTP.
 * Malformed codes never become NaN or a successful HTTP status.
 */
export function decodeHttpError(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): ErrorOptions {
  const outer = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const payload = outer.error && typeof outer.error === 'object'
    ? outer.error as Record<string, unknown> : outer;
  const decoded = numericCode(payload.code);
  const fallback = Number.isInteger(status) && status >= 400 && status < 600 ? status : ErrorCode.INTERNAL_ERROR;
  let details = payload.details ?? {};
  if (typeof payload.code === 'string' && decoded === undefined) {
    const fields = details && typeof details === 'object' ? details : {};
    if (!Object.hasOwn(fields, 'errorCode')) details = { ...fields, errorCode: payload.code };
  }
  const normalizedHeaders = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  if (status === 429 || status === 503) {
    const retryAfterMs = parseRetryAfterMs(normalizedHeaders['retry-after']);
    if (retryAfterMs !== undefined) {
      const delay = retryDelayFloorMs({ retryAfterMs, details });
      const fields = details && typeof details === 'object' ? details : {};
      // RateLimitError also serializes this field into the HTTP header.
      details = { ...fields, retryAfter: Math.ceil(delay / 1000) };
    }
  }
  return {
    responseStatus: status,
    code: decoded ?? fallback,
    message: typeof payload.message === 'string' && payload.message ? payload.message : `HTTP ${status}`,
    details,
    requestId: normalizedHeaders['x-request-id'],
    correlationId: normalizedHeaders['x-correlation-id'],
    traceId: normalizedHeaders['x-trace-id'],
    spanId: normalizedHeaders['x-span-id'],
  };
}
