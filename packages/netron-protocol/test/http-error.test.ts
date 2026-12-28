import { describe, expect, it } from 'vitest';
import { TitanError } from '../src/error.js';
import { decodeHttpError, parseRetryAfterMs, retryDelayFloorMs } from '../src/http-error.js';

describe('shared HTTP error decoding', () => {
  it.each([403, '403', 'FORBIDDEN', 'PERMISSION_DENIED'])('preserves the category of %s', code => {
    expect(decodeHttpError(200, { error: { code, message: 'Denied' } })).toMatchObject({ code: 403, message: 'Denied' });
  });

  it.each([undefined, null, {}, [], 'not JSON'])('handles an absent or malformed body: %s', body => {
    expect(decodeHttpError(401, body).code).toBe(401);
  });

  it.each([NaN, Infinity, -1, 403.5, '403_invalid', 'constructor', '__proto__', '9007199254740993'])('never invents a numeric category from %s', code => {
    expect(decodeHttpError(409, { error: { code } }).code).toBe(409);
  });

  it('preserves business codes and trace identifiers without replacing an explicit discriminator', () => {
    const error = decodeHttpError(409, { error: { code: 'CART_EXPIRED', details: { item: 'example' } } },
      { 'X-ReQuEsT-Id': 'request', 'x-correlation-id': 'correlation' });
    expect(error).toMatchObject({ code: 409, details: { item: 'example', errorCode: 'CART_EXPIRED' },
      requestId: 'request', correlationId: 'correlation' });
    expect(decodeHttpError(409, { error: { code: 'CONFLICTING_CODE', details: { errorCode: 'CANONICAL' } } }).details)
      .toEqual({ errorCode: 'CANONICAL' });
  });

  it('keeps the local HTTP response status independent of the application error taxonomy', () => {
    const error = new TitanError(decodeHttpError(403, { responseStatus: 429, code: 'TOO_MANY_REQUESTS' }));
    expect(error).toMatchObject({ responseStatus: 403, httpStatus: 429 });
    expect(error.isRetryable()).toBe(false);
    expect(error.getRetryStrategy().shouldRetry).toBe(false);
    expect(error.toJSON()).not.toHaveProperty('responseStatus');
  });

  it('uses an error fallback when a successful batch contains an unclassified refusal', () => {
    expect(decodeHttpError(200, { error: { message: 'Refused' } }).code).toBe(500);
  });
});

describe('HTTP retry windows', () => {
  it('distinguishes duration seconds and HTTP dates without interpreting malformed numbers as dates', () => {
    const now = Date.UTC(2026, 4, 1);
    expect(parseRetryAfterMs('3', now)).toBe(3000);
    expect(parseRetryAfterMs(new Date(now + 7000).toUTCString(), now)).toBe(7000);
    expect(parseRetryAfterMs('-1', now)).toBeUndefined();
    expect(parseRetryAfterMs('3s', now)).toBeUndefined();
    expect(retryDelayFloorMs({ retryAfterMs: 2001, details: { retryAfter: '2' } })).toBe(2001);
    expect(retryDelayFloorMs({ details: { retryAfter: 0.0015 } })).toBe(2);
  });

  it.each([429, 503])('keeps the longer window in all retry strategies for %i', status => {
    const body = { message: 'Busy', details: { retryAfter: 4, marker: 1 } };
    const decoded = decodeHttpError(status, body, { 'RETRY-after': '7' });
    expect(decoded.details).toEqual({ retryAfter: 7, marker: 1 });
    expect(new TitanError(decoded).getRetryStrategy().delay).toBe(7000);
    expect(body.details.retryAfter).toBe(4);
    expect(decodeHttpError(status, body, { 'Retry-After': '1' }).details.retryAfter).toBe(4);
    expect(new TitanError(decodeHttpError(status, {}, { 'Retry-After': '99999999' })).getRetryStrategy().shouldRetry).toBe(false);
  });
});
