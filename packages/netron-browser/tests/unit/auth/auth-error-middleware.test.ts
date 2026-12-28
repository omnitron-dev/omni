/**
 * NB-6: the REAL `createAuthErrorMiddleware` 401 path must actually refresh the
 * token and SIGNAL a re-invoke (consumed by http-client.invoke). The old code
 * never called `authClient.refreshToken()` (it returned false exactly when a
 * refresh was needed) and only set an `auth:retry` flag that nothing consumed,
 * so a 401 could never recover.
 *
 * (The sibling auth-error-handler.test.ts exercises a DIFFERENT, test-local mock
 * class — not this middleware — so it doesn't cover this behaviour.)
 */

import { describe, it, expect, vi } from 'vitest';
import { createAuthErrorMiddleware, errorStatus, isAuthError, isRateLimitError } from '../../../src/middleware/index.js';
import type { ClientMiddlewareContext } from '../../../src/middleware/types.js';

function makeCtx(): ClientMiddlewareContext {
  return {
    service: 'svc',
    method: 'm',
    args: [],
    request: { headers: {} as Record<string, string> },
    metadata: new Map(),
    timing: { start: 0, middlewareTimes: new Map() },
    transport: 'http',
  } as unknown as ClientMiddlewareContext;
}

function makeAuthClient(overrides: Record<string, unknown> = {}) {
  return {
    refreshToken: vi.fn(async () => ({ success: true })),
    getSessionRevision: () => 1,
    clearAuth: vi.fn(),
    getAuthHeaders: vi.fn(() => ({ Authorization: 'Bearer NEW' })),
    getContext: vi.fn(() => ({ userId: 'u1' })),
    needsRefresh: vi.fn(() => true),
    emit: vi.fn(),
    ...overrides,
  } as any;
}

const err401 = () => Object.assign(new Error('Unauthorized'), { code: 401 });

describe('RPC status classification', () => {
  it.each([
    [{ code: '401' }, 401], [{ status: 403, code: 'OTHER' }, 403],
    [{ status: 200, code: 'FORBIDDEN' }, 403], [{ httpStatus: '401' }, 401],
    [{ code: 'SESSION_REVOKED' }, 401], [{ details: { code: 'PERMISSION_DENIED' } }, 403],
    [{ details: { error: { code: '403' } } }, 403], [{ data: { error: { code: 401 } } }, 401],
    [{ response: { status: 403 } }, 403], [{ code: 'RATE_LIMITED' }, 429],
    [{ statusCode: '503', code: 'UNAUTHORIZED' }, 503],
  ] as const)('reads %j without guessing from the message', (error, expected) => {
    expect(errorStatus(error)).toBe(expected);
    expect(isAuthError(error)).toBe(expected === 401 || expected === 403);
    expect(isRateLimitError(error)).toBe(expected === 429);
  });

  it('ignores arbitrary thrown values and malformed codes', () => {
    for (const value of [null, undefined, 401, new Error('403'), { code: '4010' }, { status: 42 }, { code: ['401'] },
      { data: '403' }, { response: 401 }, { details: { error: '401' } }])
      expect(errorStatus(value)).toBeUndefined();
  });

  it('checks available fields even if an optional transport property throws', () => {
    const response = vi.fn(() => { throw new Error('No response'); });
    const err = Object.defineProperty({ code: 'FORBIDDEN' }, 'response', { get: response });
    expect(errorStatus(err)).toBe(403);
    expect(response).toHaveBeenCalledOnce();
    expect(errorStatus({ status: 503, get details() { throw new Error('Unavailable'); } })).toBe(503);
  });
});

describe('createAuthErrorMiddleware — 401 refresh + retry (NB-6)', () => {
  it('performs a REAL token refresh and signals a re-invoke on 401', async () => {
    const authClient = makeAuthClient();
    const mw = createAuthErrorMiddleware({ authClient });
    const ctx = makeCtx();

    await mw(ctx, async () => {
      throw err401();
    });

    expect(authClient.refreshToken).toHaveBeenCalledTimes(1); // actually refreshes
    expect(ctx.metadata.get('auth:retry')).toBe(true); // re-invoke signal for http-client
    expect((ctx.request as any).headers.Authorization).toBe('Bearer NEW'); // refreshed header applied
  });

  it('clears auth and fires onSessionExpired when the refresh fails', async () => {
    const authClient = makeAuthClient({
      refreshToken: vi.fn(async () => ({ success: false, error: 'expired' })),
    });
    const onSessionExpired = vi.fn();
    const mw = createAuthErrorMiddleware({ authClient, onSessionExpired });
    const ctx = makeCtx();

    await expect(
      mw(ctx, async () => {
        throw err401();
      })
    ).rejects.toThrow('Unauthorized');

    expect(authClient.clearAuth).toHaveBeenCalled();
    expect(onSessionExpired).toHaveBeenCalled();
    expect(ctx.metadata.get('auth:retry')).toBeUndefined(); // no retry signalled on failure
  });

  it('does NOT refresh on a non-auth error and re-throws it', async () => {
    const authClient = makeAuthClient();
    const mw = createAuthErrorMiddleware({ authClient });
    const ctx = makeCtx();

    await expect(
      mw(ctx, async () => {
        throw Object.assign(new Error('boom'), { code: 500 });
      })
    ).rejects.toThrow('boom');

    expect(authClient.refreshToken).not.toHaveBeenCalled();
  });
});

describe('createAuthErrorMiddleware — retryStatusCodes', () => {
  // The option was declared with `@default [401]` and read by nothing: the
  // status to match was hardcoded, so a caller's list had no effect at all.
  const err = (code: number) => Object.assign(new Error(`HTTP ${code}`), { code });

  it('refreshes on a configured non-401 status', async () => {
    const authClient = makeAuthClient();
    // 419 is what several stacks answer for an expired session.
    const mw = createAuthErrorMiddleware({ authClient, retryStatusCodes: [401, 419] });
    const ctx = makeCtx();

    await mw(ctx, async () => {
      throw err(419);
    });

    expect(authClient.refreshToken).toHaveBeenCalledTimes(1);
    expect(ctx.metadata.get('auth:retry')).toBe(true);
  });

  it('leaves a status outside the list to the caller', async () => {
    const authClient = makeAuthClient();
    const mw = createAuthErrorMiddleware({ authClient, retryStatusCodes: [401] });
    const ctx = makeCtx();

    await expect(
      mw(ctx, async () => {
        throw err(419);
      })
    ).rejects.toThrow('HTTP 419');

    expect(authClient.refreshToken).not.toHaveBeenCalled();
  });

  it('defaults to 401, preserving the previous behaviour', async () => {
    const authClient = makeAuthClient();
    const mw = createAuthErrorMiddleware({ authClient });
    const ctx = makeCtx();

    await mw(ctx, async () => {
      throw err(401);
    });

    expect(authClient.refreshToken).toHaveBeenCalledTimes(1);
  });
});

describe('createAuthErrorMiddleware — ERROR-stage invocation', () => {
  // The middleware is written as a wrapper: `try { await next() } catch`. But
  // HttpClient does not invoke it that way — it catches the failure itself,
  // assigns `ctx.error` and then runs MiddlewareStage.ERROR, so `next()`
  // resolves normally and the catch can never fire. None of the 401/403/429
  // handlers had ever run on the HTTP transport, which is also why the
  // `auth:retry` flag they set was never observed downstream.
  it('handles a 401 delivered on ctx.error rather than thrown', async () => {
    const authClient = makeAuthClient();
    const mw = createAuthErrorMiddleware({ authClient });

    const ctx = makeCtx();
    (ctx as { error?: Error }).error = err401();

    // next() resolves — the client already caught the failure.
    await mw(ctx, async () => {});

    expect(authClient.refreshToken).toHaveBeenCalled();
    expect(ctx.metadata.get('auth:retry')).toBe(true);
  });

  it('leaves a non-auth ctx.error alone', async () => {
    const authClient = makeAuthClient();
    const mw = createAuthErrorMiddleware({ authClient });

    const ctx = makeCtx();
    (ctx as { error?: Error }).error = Object.assign(new Error('boom'), { code: 500 });

    await expect(mw(ctx, async () => {})).resolves.toBeUndefined();
    expect(authClient.refreshToken).not.toHaveBeenCalled();
  });

  it('still re-throws a non-auth error in the wrapper model', async () => {
    const authClient = makeAuthClient();
    const mw = createAuthErrorMiddleware({ authClient });

    await expect(
      mw(makeCtx(), async () => {
        throw Object.assign(new Error('boom'), { code: 500 });
      })
    ).rejects.toThrow('boom');
  });
});
