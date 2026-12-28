/**
 * Authentication Error Handler Middleware
 *
 * Handles authentication and authorization errors in Netron client requests:
 * - 401 Unauthorized: Automatic token refresh and retry
 * - 403 Forbidden: Access denied events
 * - 429 Rate Limited: Queue and retry with backoff
 *
 * @example
 * ```typescript
 * import { HttpClient } from '@omnitron-dev/netron-browser/client';
 * import { AuthenticationClient } from '@omnitron-dev/netron-browser/auth';
 * import {
 *   createAuthErrorMiddleware,
 *   MiddlewareStage
 * } from '@omnitron-dev/netron-browser/middleware';
 *
 * // Create auth client
 * const authClient = new AuthenticationClient({
 *   autoRefresh: true,
 *   refreshThreshold: 5 * 60 * 1000, // 5 minutes
 * });
 *
 * // Create HTTP client
 * const client = new HttpClient({
 *   url: 'https://api.example.com',
 * });
 *
 * // Add auth error middleware
 * client.use(
 *   createAuthErrorMiddleware({
 *     authClient,
 *     onSessionExpired: () => {
 *       console.log('Session expired, redirecting to login...');
 *       window.location.href = '/login';
 *     },
 *     onAccessDenied: (details) => {
 *       console.error('Access denied:', details);
 *       // Show error notification
 *     },
 *     onRateLimited: (retryAfter) => {
 *       console.warn(`Rate limited. Retry after ${retryAfter} seconds`);
 *       // Show rate limit notification
 *     },
 *     maxRetries: 1,
 *   }),
 *   { name: 'auth-error-handler', priority: 10 },
 *   MiddlewareStage.ERROR
 * );
 * ```
 *
 * @example WebSocket Client
 * ```typescript
 * import { WsClient } from '@omnitron-dev/netron-browser/client';
 * import { createSimpleAuthErrorMiddleware } from '@omnitron-dev/netron-browser/middleware';
 *
 * const wsClient = new WsClient({
 *   url: 'wss://api.example.com',
 * });
 *
 * // Add simple auth error middleware
 * wsClient.use(
 *   createSimpleAuthErrorMiddleware(authClient, {
 *     onSessionExpired: () => window.location.href = '/login',
 *     onAccessDenied: (details) => showNotification('Access Denied', 'error'),
 *   }),
 *   undefined,
 *   MiddlewareStage.ERROR
 * );
 * ```
 */

import type { MiddlewareFunction, ClientMiddlewareContext } from '../types.js';
import type { AuthenticationClient } from '../../auth/client.js';
import { ErrorCode } from '../../errors/codes.js';

/**
 * Access denied event details
 */
export interface AccessDeniedDetails {
  service: string;
  method: string;
  userId?: string;
  requiredPermissions?: string[];
  details?: any;
}

/**
 * Authentication error handler options
 */
export interface AuthErrorMiddlewareOptions {
  /**
   * Authentication client for token refresh
   */
  authClient: AuthenticationClient;

  /**
   * Callback when session expires (401 and refresh fails)
   */
  onSessionExpired?: () => void;

  /**
   * Callback when access is denied (403)
   */
  onAccessDenied?: (details: AccessDeniedDetails) => void;

  /**
   * Callback when rate limited (429)
   */
  onRateLimited?: (retryAfter: number) => void;

  /**
   * Maximum retry attempts
   * @default 1
   */
  maxRetries?: number;

  /**
   * Status codes that should trigger retry
   * @default [401]
   */
  retryStatusCodes?: number[];

  /**
   * Service method to call for token refresh
   * @default 'auth.refresh'
   *
   * NOT READ (NB-6). The AuthenticationClient's own configured refresh
   * transport — cookie or bearer — decides how the token is refreshed, and
   * this value is never consulted. Kept so existing configurations still
   * type-check.
   *
   * The reasoning was already recorded at the destructuring site below, where
   * a maintainer works; a caller reads THIS, and saw only a default that
   * suggested the field did something.
   */
  refreshMethod?: string;

  /**
   * Whether to emit events on auth client
   * @default true
   */
  emitEvents?: boolean;
}

/**
 * Retry queue entry (currently unused, reserved for future rate limit queue implementation)
 */
// interface QueuedRetry {
//   context: ClientMiddlewareContext;
//   retryAfter: number;
//   timeoutId: number;
// }

/**
 * Create authentication error handler middleware
 */
export function createAuthErrorMiddleware(options: AuthErrorMiddlewareOptions): MiddlewareFunction {
  const {
    authClient,
    onSessionExpired,
    onAccessDenied,
    onRateLimited,
    maxRetries = 1,
    emitEvents = true,
    retryStatusCodes = [401],
  } = options;
  // NB-6: `refreshMethod` is superseded by the AuthenticationClient's own
  // configured refresh transport (cookie/bearer); kept in the options type only
  // for back-compat and intentionally not used here.

  // Track retry attempts per context
  const retryAttempts = new WeakMap<ClientMiddlewareContext, number>();

  // Queue for rate-limited requests (currently unused, reserved for future rate limit queue implementation)
  // const retryQueue: QueuedRetry[] = [];

  /**
   * Route one failure to the right handler.
   *
   * @returns true when the error was an auth error and has been handled.
   */
  async function dispatch(ctx: ClientMiddlewareContext, error: any): Promise<boolean> {
    // Extract error code - check multiple places
    const errorCode = errorStatus(error);

    // `retryStatusCodes` was declared with `@default [401]` and read by
    // nothing: the list a caller configured had no effect, because the code
    // to match was hardcoded here. The default reproduces the previous
    // behaviour exactly, so this only starts honouring a setting that was
    // already documented — a deployment answering 419 or 440 for an expired
    // session can now route it through the refresh path.
    if (errorCode === ErrorCode.UNAUTHORIZED || (errorCode !== undefined && retryStatusCodes.includes(errorCode))) {
      await handleUnauthorized(ctx, error);
      return true;
    }
    if (errorCode === ErrorCode.FORBIDDEN) {
      await handleForbidden(ctx, error);
      return true;
    }
    if (errorCode === ErrorCode.TOO_MANY_REQUESTS) {
      await handleRateLimited(ctx, error);
      return true;
    }
    return false;
  }

  const middleware: MiddlewareFunction = async (ctx, next) => {
    // Transports capture this before sending. In wrapper mode next() itself
    // issues the request, so take the snapshot here.
    if (!ctx.metadata.has('auth:revision')) {
      ctx.metadata.set('auth:revision', authClient.getSessionRevision());
    }
    try {
      await next();
    } catch (error: any) {
      // Wrapper model: the failure propagates out of `next()`.
      if (!(await dispatch(ctx, error))) {
        // Not an auth error, re-throw
        throw error;
      }
      return;
    }

    // ERROR-stage model: the client already caught the failure and put it on
    // the context before running this stage, so `next()` resolved normally and
    // the catch above can never fire. That is how HttpClient invokes
    // middleware (http-client.ts sets `ctx.error` then executes
    // MiddlewareStage.ERROR), which meant none of the 401/403/429 handlers had
    // ever run on the HTTP transport — and why the `auth:retry` flag they set
    // was never observed downstream.
    if (ctx.error) {
      await dispatch(ctx, ctx.error);
    }
  };
  return Object.assign(middleware, { getSessionRevision: () => authClient.getSessionRevision() });

  /**
   * Handle 401 Unauthorized errors
   */
  async function handleUnauthorized(ctx: ClientMiddlewareContext, error: Error): Promise<void> {
    const revision = ctx.metadata.get('auth:revision');
    if (revision !== authClient.getSessionRevision()) throw error;
    // Check if we should retry
    const attempts = retryAttempts.get(ctx) || 0;

    if (attempts >= maxRetries) {
      // Max retries exceeded, clear auth and notify
      authClient.clearAuth();

      if (emitEvents) {
        emitAuthEvent('session-expired', {
          service: ctx.service,
          method: ctx.method,
          error: error.message,
        });
      }

      if (onSessionExpired) {
        onSessionExpired();
      }

      throw error;
    }

    // Increment retry count
    retryAttempts.set(ctx, attempts + 1);

    const refreshed = await attemptTokenRefresh();
    // Refresh listeners may have already replaced the session. Discard
    // the old failure before clearing auth or attaching retry credentials.
    if (revision !== authClient.getSessionRevision()) throw error;

    if (!refreshed) {
      authClient.clearAuth();

      if (emitEvents) {
        emitAuthEvent('session-expired', {
          service: ctx.service,
          method: ctx.method,
          reason: 'refresh_failed',
        });
      }

      onSessionExpired?.();
      throw error;
    }

    try {
      // Refresh succeeded, update auth headers and retry
      if (ctx.request?.headers) {
        const authHeaders = authClient.getAuthHeaders();
        Object.assign(ctx.request.headers, authHeaders);
      }

      // Mark metadata to indicate this is a retry
      ctx.metadata.set('auth:retry', true);
      ctx.metadata.set('auth:retryAttempt', attempts + 1);

      // Don't throw - let the request retry with new token
      // The client should handle the retry logic
      return;
    } catch (refreshError) {
      // Refresh attempt failed
      authClient.clearAuth();

      if (emitEvents) {
        emitAuthEvent('session-expired', {
          service: ctx.service,
          method: ctx.method,
          refreshError: refreshError instanceof Error ? refreshError.message : 'unknown',
        });
      }

      if (onSessionExpired) {
        onSessionExpired();
      }

      throw error;
    }
  }

  /**
   * Handle 403 Forbidden errors
   */
  async function handleForbidden(ctx: ClientMiddlewareContext, error: Error): Promise<void> {
    const details: AccessDeniedDetails = {
      service: ctx.service,
      method: ctx.method,
      userId: authClient.getContext()?.userId,
      details: (error as any).details,
    };

    // Extract required permissions from error if available
    if ((error as any).details?.requiredPermissions) {
      details.requiredPermissions = (error as any).details.requiredPermissions;
    }

    if (emitEvents) {
      emitAuthEvent('access-denied', details);
    }

    if (onAccessDenied) {
      onAccessDenied(details);
    }

    // Store details in context metadata
    ctx.metadata.set('auth:accessDenied', true);
    ctx.metadata.set('auth:deniedDetails', details);

    // Re-throw the error - we don't retry 403s
    throw error;
  }

  /**
   * Handle 429 Rate Limited errors
   */
  async function handleRateLimited(ctx: ClientMiddlewareContext, error: Error): Promise<void> {
    // Parse Retry-After header from error details
    let retryAfter = 60; // Default 60 seconds

    if ((error as any).details?.retryAfter) {
      retryAfter = parseInt((error as any).details.retryAfter, 10);
    } else if (ctx.response?.headers?.['retry-after']) {
      retryAfter = parseInt(ctx.response.headers['retry-after'], 10);
    }

    if (emitEvents) {
      emitAuthEvent('rate-limited', {
        service: ctx.service,
        method: ctx.method,
        retryAfter,
      });
    }

    if (onRateLimited) {
      onRateLimited(retryAfter);
    }

    // Store rate limit info in context
    ctx.metadata.set('auth:rateLimited', true);
    ctx.metadata.set('auth:retryAfter', retryAfter);

    // Queue for retry (if client supports it)
    // For now, just re-throw - client can handle retry logic
    throw error;
  }

  /**
   * Attempt to refresh the authentication token
   */
  async function attemptTokenRefresh(): Promise<boolean> {
    try {
      // NB-6: actually perform the refresh. The AuthenticationClient owns the
      // refresh endpoint/transport (cookie- or bearer-mode) and updates its
      // stored token + auth headers on success. The old implementation never
      // called it — it returned `false` PRECISELY when a refresh was needed and
      // `true` (a no-op) otherwise — so the 401 path could never recover.
      const result = await authClient.refreshToken();
      return result.success === true;
    } catch (error) {
      console.error('[AuthErrorMiddleware] Token refresh failed:', error);
      return false;
    }
  }

  /**
   * Emit authentication event
   */
  function emitAuthEvent(event: string, data: any): void {
    // Use auth client's event system if available
    if ((authClient as any).emit) {
      (authClient as any).emit(event, data);
    }
  }
}

/**
 * Create auth error middleware with minimal options
 */
export function createSimpleAuthErrorMiddleware(
  authClient: AuthenticationClient,
  callbacks?: {
    onSessionExpired?: () => void;
    onAccessDenied?: (details: AccessDeniedDetails) => void;
    onRateLimited?: (retryAfter: number) => void;
  }
): MiddlewareFunction {
  return createAuthErrorMiddleware({
    authClient,
    ...callbacks,
  });
}

/**
 * Auth error event names
 */
export const AuthErrorEvents = {
  SESSION_EXPIRED: 'session-expired',
  ACCESS_DENIED: 'access-denied',
  RATE_LIMITED: 'rate-limited',
  TOKEN_REFRESHED: 'token-refreshed',
} as const;

/**
 * Type guard to check if error is an auth error
 */
export function isAuthError(error: unknown): boolean {
  const code = errorStatus(error);
  return code === ErrorCode.UNAUTHORIZED || code === ErrorCode.FORBIDDEN;
}

/**
 * Type guard to check if error is a rate limit error
 */
export function isRateLimitError(error: unknown): boolean {
  return errorStatus(error) === ErrorCode.TOO_MANY_REQUESTS;
}

const statusPaths = [
  ['responseStatus'], ['status'], ['statusCode'], ['httpStatus'], ['response', 'status'], ['code'],
  ['details', 'code'], ['data', 'code'], ['details', 'error', 'code'], ['data', 'error', 'code'],
] as const;

/** Prefer an explicit transport failure to any nested RPC payload. An RPC
 * error inside a successful HTTP response still has its own status. */
export function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  for (const path of statusPaths) {
    let code: unknown = error;
    try {
      for (const key of path) {
        if (!code || typeof code !== 'object') {
          code = undefined;
          break;
        }
        code = (code as Record<string, unknown>)[key];
      }
    } catch {
      // A third-party transport may expose a throwing getter for a missing response.
      continue;
    }
    if (typeof code === 'number' && Number.isInteger(code) && code >= 400 && code < 600) return code;
    if (typeof code !== 'string') continue;
    if (/^[45]\d\d$/.test(code)) return Number(code);
    switch (code) {
      case 'UNAUTHORIZED': case 'SESSION_REVOKED': return ErrorCode.UNAUTHORIZED;
      case 'FORBIDDEN': case 'PERMISSION_DENIED': return ErrorCode.FORBIDDEN;
      case 'RATE_LIMITED': case 'TOO_MANY_REQUESTS': return ErrorCode.TOO_MANY_REQUESTS;
      default: continue;
    }
  }
  return undefined;
}
