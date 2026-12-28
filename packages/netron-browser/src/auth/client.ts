/**
 * Authentication client for Netron Browser
 * Handles authentication, token management, and auto-refresh
 */

import type {
  AuthContext,
  AuthResult,
  AuthOptions,
  AuthState,
  RefreshConfig,
  LogoutConfig,
  SessionMetadata,
  TokenStorage,
} from './types.js';
import { LocalTokenStorage, MemoryTokenStorage } from './storage.js';
import { scheduleDeadline } from './deadline.js';

/**
 * Default options
 */
const DEFAULT_OPTIONS = {
  storageKey: 'netron_auth_token',
  autoRefresh: true,
  refreshThreshold: 5 * 60 * 1000, // 5 minutes
  autoAttach: true,
  refreshConfig: undefined as RefreshConfig | undefined,
  logoutConfig: undefined as LogoutConfig | undefined,
  inactivityConfig: {
    timeout: 30 * 60 * 1000, // 30 minutes
    events: ['click', 'keypress', 'mousemove'] as string[],
    onInactivity: undefined as (() => void) | undefined,
  },
  crossTabSync: {
    enabled: true,
    syncKey: 'netron_auth_sync',
  },
} as const;

/**
 * Authentication event types
 */
export type AuthEventType =
  | 'authenticated'
  | 'unauthenticated'
  | 'token-refreshed'
  | 'error'
  | 'inactivity'
  | 'cross-tab-sync';

/**
 * Authentication event handler
 */
export type AuthEventHandler = (data: any) => void;

interface PendingRefresh {
  token: string;
  controller: AbortController;
  promise?: Promise<AuthResult>;
}

const SUPERSEDED_REFRESH: AuthResult = Object.freeze({
  success: false,
  error: 'Token refresh superseded',
});

/**
 * Serializable auth state for storage
 */
interface SerializableAuthState {
  authenticated: boolean;
  context?: AuthContext;
  token?: string;
  expiresAt?: string;
  refreshToken?: string;
  refreshTokenExpiresAt?: string;
  sessionMetadata?: Omit<SessionMetadata, 'loginTime'> & { loginTime: string };
}

/**
 * Merged options type
 */
type MergedOptions = {
  storage: TokenStorage;
  storageKey: string;
  autoRefresh: boolean;
  refreshThreshold: number;
  autoAttach: boolean;
  refreshConfig?: RefreshConfig;
  logoutConfig?: LogoutConfig;
  inactivityConfig: {
    timeout?: number;
    events?: string[];
    onInactivity?: () => void;
  };
  crossTabSync: {
    enabled: boolean;
    syncKey: string;
  };
};

/**
 * Authentication client
 */
export class AuthenticationClient {
  private options: MergedOptions;
  private state: AuthState;
  private refreshTimer?: () => void;
  private inactivityTimer?: () => void;
  private lastActivity: number = Date.now();
  private eventHandlers = new Map<AuthEventType, Set<AuthEventHandler>>();
  private pendingRefresh?: PendingRefresh;
  private sessionRevision = 0;
  private storageListener?: (event: StorageEvent) => void;
  private activityListener?: () => void;
  /** Optional client-side token-transport strategy (T#176). */
  private transport?: import('./client-token-transport.js').IClientTokenTransport;

  constructor(options: AuthOptions = {}) {
    const storage =
      options.storage ?? (options.storageKey ? new LocalTokenStorage(options.storageKey) : new MemoryTokenStorage());

    this.options = {
      storage,
      storageKey: options.storageKey ?? DEFAULT_OPTIONS.storageKey,
      autoRefresh: options.autoRefresh ?? DEFAULT_OPTIONS.autoRefresh,
      refreshThreshold: options.refreshThreshold ?? DEFAULT_OPTIONS.refreshThreshold,
      autoAttach: options.autoAttach ?? DEFAULT_OPTIONS.autoAttach,
      refreshConfig: options.refreshConfig,
      logoutConfig: options.logoutConfig,
      inactivityConfig: {
        timeout: options.inactivityConfig?.timeout ?? DEFAULT_OPTIONS.inactivityConfig.timeout,
        events: options.inactivityConfig?.events ?? DEFAULT_OPTIONS.inactivityConfig.events,
        onInactivity: options.inactivityConfig?.onInactivity,
      },
      crossTabSync: {
        enabled: options.crossTabSync?.enabled ?? DEFAULT_OPTIONS.crossTabSync.enabled,
        syncKey: options.crossTabSync?.syncKey ?? DEFAULT_OPTIONS.crossTabSync.syncKey,
      },
    };

    this.state = {
      authenticated: false,
    };

    this.transport = options.transport;

    // Try to restore auth state from storage
    this.restoreFromStorage();

    // Enable cross-tab sync if configured
    if (this.options.crossTabSync.enabled) {
      this.enableCrossTabSync();
    }

    // Set up inactivity tracking if configured
    if (this.options.inactivityConfig.timeout && this.options.inactivityConfig.timeout > 0) {
      this.setupInactivityTracking();
    }
  }

  /**
   * Get current auth state
   */
  getState(): Readonly<AuthState> {
    return { ...this.state };
  }

  /** Local request boundary. An ordinary refresh keeps the revision stable. */
  getSessionRevision(): number {
    return this.sessionRevision;
  }

  /**
   * Check if user is authenticated
   */
  isAuthenticated(): boolean {
    // `state.authenticated` alone. The extra `&& !!this.state.context` made
    // this predicate contradict `setToken`, which sets `authenticated: true`
    // with the context OPTIONAL — so a client holding a perfectly usable
    // bearer token answered "not authenticated", and a client restored from
    // storage by token answered the same after a reload.
    //
    // It is not academic: `WebSocketClient` attaches auth headers only when
    // this returns true, so the contradiction decided whether a real request
    // carried its credential. `getAuthHeaders` meanwhile reads the token
    // directly, so the two disagreed about the same client.
    //
    // Nothing reaches `authenticated: true` without a credential behind it:
    // `setAuth` returns early unless `result.context` is present, `setToken`
    // returns early on a falsy token, and `clearAuth` is what puts it back to
    // false. A client that knows who it is but holds no token — cookie mode —
    // is authenticated, and now says so.
    return this.state.authenticated;
  }

  /**
   * Get current auth context
   */
  getContext(): AuthContext | undefined {
    return this.state.context;
  }

  /**
   * Get current access token
   */
  getToken(): string | undefined {
    return this.state.token;
  }

  /**
   * Get current refresh token
   */
  getRefreshToken(): string | undefined {
    return this.state.refreshToken;
  }

  /**
   * Get session metadata
   */
  getSessionMetadata(): SessionMetadata | undefined {
    return this.state.sessionMetadata;
  }

  /**
   * Set authentication context and token
   */
  setAuth(result: AuthResult): void {
    this.applyAuth(result, false);
  }

  private applyAuth(result: AuthResult, refreshed: boolean): void {
    if (!result.success || !result.context) {
      return;
    }
    if (!refreshed || (this.state.context && this.state.context.userId !== result.context.userId)) {
      this.invalidateSession();
    }

    // Extract unconditionally. This used to run only when
    // `result.context.token?.type === 'bearer'` — and `context.token` is a
    // DESCRIPTION of the credential (type, expiry, issuer, audience), never
    // the credential. So storing the token depended on the server having
    // bothered to describe it, while `extractTokenValue` accepts three shapes
    // none of which implies that description: `metadata.accessToken` (the
    // canonical envelope, per NB-7 below), `metadata.token`, and
    // `context.metadata.token`. A server sending the canonical envelope
    // without a `context.token` descriptor had its bearer token dropped —
    // which is verbatim the failure NB-7 was written to fix, reintroduced one
    // line above the fix.
    //
    // The extractor already answers "there is no token here" by returning
    // undefined, cookie mode included, which is the only condition worth
    // testing.
    const token = this.extractTokenValue(result);
    const refreshToken = result.metadata?.['refreshToken'] as string | undefined;

    // Create or update session metadata
    const sameUser = this.state.context?.userId === result.context.userId;
    const sessionMetadata: SessionMetadata = (sameUser && this.state.sessionMetadata) || {
      sessionId: this.generateSessionId(),
      loginTime: new Date(),
      deviceInfo: {
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
        platform: typeof navigator !== 'undefined' ? navigator.platform : undefined,
        language: typeof navigator !== 'undefined' ? navigator.language : undefined,
      },
    };

    this.state = {
      authenticated: true,
      context: result.context,
      token,
      expiresAt: result.context.token?.expiresAt ? new Date(result.context.token.expiresAt) : undefined,
      refreshToken,
      refreshTokenExpiresAt: result.metadata?.['refreshTokenExpiresAt']
        ? new Date(result.metadata['refreshTokenExpiresAt'] as any)
        : undefined,
      sessionMetadata,
    };

    // Persist entire state to storage
    this.persistToStorage();

    // Set up auto-refresh if enabled
    this.scheduleRefresh();

    // Reset inactivity timer
    this.resetInactivityTimer();

    this.emit('authenticated', { context: result.context });
    this.notifyCrossTabSync('authenticated');
  }

  /**
   * Set refresh token
   */
  setRefreshToken(refreshToken: string, expiresAt?: Date): void {
    if (refreshToken !== this.state.refreshToken) this.invalidateSession();
    this.state.refreshToken = refreshToken;
    this.state.refreshTokenExpiresAt = expiresAt;
    this.persistToStorage();
  }

  /**
   * Clear authentication
   */
  clearAuth(): void {
    this.invalidateSession();
    this.clearAuthState();
  }

  private clearAuthState(): void {
    this.state = {
      authenticated: false,
    };

    this.clearStorage();
    this.cancelRefresh();
    this.cancelInactivityTimer();
    this.emit('unauthenticated', {});
    this.notifyCrossTabSync('unauthenticated');
  }

  /**
   * Logout (calls server endpoint if configured)
   */
  async logout(): Promise<void> {
    const config = this.options.logoutConfig;

    if (config) {
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          ...config.headers,
        };

        // Include access token if requested
        if (config.includeToken !== false && this.state.token) {
          headers['Authorization'] = `Bearer ${this.state.token}`;
        }

        const response = await fetch(config.endpoint, {
          method: config.method || 'POST',
          headers,
        });

        if (!response.ok) {
          throw new Error(`Logout failed: ${response.statusText}`);
        }
      } catch (error) {
        this.emit('error', { error, context: 'logout' });
        throw error;
      }
    }

    // Clear local auth state regardless of server response
    this.clearAuth();
  }

  /**
   * Refresh access token using refresh token
   */
  async refreshToken(refreshToken?: string): Promise<AuthResult> {
    const tokenToUse = refreshToken || this.state.refreshToken;

    if (!tokenToUse) {
      const result: AuthResult = {
        success: false,
        error: 'No refresh token available',
      };
      return result;
    }

    if (!this.options.refreshConfig) {
      const result: AuthResult = {
        success: false,
        error: 'Refresh configuration not provided',
      };
      return result;
    }

    const active = this.pendingRefresh;
    if (active?.promise && active.token === tokenToUse) return active.promise;

    if (active) this.invalidateSession();
    const request: PendingRefresh = { token: tokenToUse, controller: new AbortController() };
    this.pendingRefresh = request;
    try {
      request.promise = this.performTokenRefresh(tokenToUse, request.controller.signal);
      return await request.promise;
    } finally {
      if (this.pendingRefresh === request) this.pendingRefresh = undefined;
    }
  }

  /**
   * Perform actual token refresh call to server
   */
  private async performTokenRefresh(refreshToken: string, signal: AbortSignal): Promise<AuthResult> {
    const config = this.options.refreshConfig!;

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        ...config.headers,
      };

      let body: any;
      if (config.buildBody) {
        body = config.buildBody(refreshToken);
      } else {
        body = { refreshToken };
      }

      const response = await fetch(config.endpoint, {
        method: config.method || 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });
      if (signal.aborted) return SUPERSEDED_REFRESH;

      if (!response.ok) {
        // If refresh fails, clear auth
        this.pendingRefresh = undefined;
        this.clearAuthState();

        const result: AuthResult = {
          success: false,
          error: `Token refresh failed: ${response.statusText}`,
        };

        this.emit('error', { error: result.error, context: 'refresh' });
        return result;
      }

      const data = await response.json();
      if (signal.aborted) return SUPERSEDED_REFRESH;

      // Expect server to return AuthResult format
      const result: AuthResult = data;

      if (result.success && result.context) {
        // Update auth state with new tokens
        this.pendingRefresh = undefined;
        this.applyAuth(result, true);
        this.emit('token-refreshed', { context: result.context });
      }

      return result;
    } catch (error) {
      if (signal.aborted) return SUPERSEDED_REFRESH;
      // On error, clear auth
      this.pendingRefresh = undefined;
      this.clearAuthState();

      const result: AuthResult = {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error during token refresh',
      };

      this.emit('error', { error, context: 'refresh' });
      return result;
    }
  }

  /**
   * Set token directly (for external token management)
   */
  setToken(token: string, context?: AuthContext): void {
    // A falsy token is not a token. Recording `authenticated: true` alongside
    // one produced a state that contradicts itself — the client believing it
    // holds a session while having nothing to send, so every call went out
    // with an empty bearer and came back 401 from the far side, where the
    // cause is invisible. Treat it as clearing the session, which is the only
    // coherent reading of "set my token to nothing".
    if (!token) {
      this.clearAuth();
      return;
    }

    const previous = this.state.context;
    // A replacement opaque token supplies no proof of account continuity.
    const changedUser = this.state.authenticated && (
      previous?.userId !== context?.userId || (!context?.userId && token !== this.state.token)
    );
    this.invalidateSession();
    this.state = {
      authenticated: true,
      context,
      token,
      expiresAt: context?.token?.expiresAt,
      refreshToken: changedUser ? undefined : this.state.refreshToken,
      refreshTokenExpiresAt: changedUser ? undefined : this.state.refreshTokenExpiresAt,
      sessionMetadata: (!changedUser && this.state.sessionMetadata) || {
        sessionId: this.generateSessionId(),
        loginTime: new Date(),
        deviceInfo: {
          userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
          platform: typeof navigator !== 'undefined' ? navigator.platform : undefined,
          language: typeof navigator !== 'undefined' ? navigator.language : undefined,
        },
      },
    };

    this.persistToStorage();

    this.scheduleRefresh();

    this.resetInactivityTimer();
    this.emit('authenticated', { context });
    this.notifyCrossTabSync('authenticated');
  }

  /**
   * Get auth headers for requests.
   *
   * When a {@link IClientTokenTransport} is configured, delegates to its
   * `prepareRequest()` — Bearer adds Authorization, Cookie adds nothing
   * (relies on the cookie jar), Hybrid does both. When no transport
   * is configured, falls back to the historical Bearer behaviour.
   */
  getAuthHeaders(): Record<string, string> {
    // `autoAttach` is documented as "Include auth token in all requests" and
    // was stored on construction and then read by nothing — so a caller who
    // turned it off still had the token attached to every request. Every
    // attach site (http-client, ws-client, and the re-apply after a refresh in
    // the auth error middleware) goes through this method, which makes it the
    // one place the setting has to be honoured.
    if (!this.options.autoAttach) {
      return {};
    }

    if (this.transport) {
      const headers: Record<string, string> = {};
      this.transport.prepareRequest({ headers }, this.state.token ?? null);
      return headers;
    }
    if (!this.state.token) {
      return {};
    }
    return {
      Authorization: `Bearer ${this.state.token}`,
    };
  }

  /**
   * Get the fetch credentials policy that the configured transport
   * wants to apply to outgoing requests. Bearer mode → undefined
   * (browser default). Cookie / hybrid mode → 'include' (browser ships
   * cookie jar even on cross-origin). HTTP transport consumers
   * forward this to fetch's `credentials` option.
   */
  getRequestCredentials(): RequestCredentials | undefined {
    if (!this.transport) return undefined;
    const prep: { headers: Record<string, string>; credentials?: RequestCredentials } = { headers: {} };
    this.transport.prepareRequest(prep, this.state.token ?? null);
    return prep.credentials;
  }

  /**
   * Get the configured client-side token transport, if any. Used by
   * BackendClient to wire the same transport into the WS upgrade URL.
   */
  getTransport(): import('./client-token-transport.js').IClientTokenTransport | undefined {
    return this.transport;
  }

  /**
   * Check if token is expired or about to expire
   */
  isTokenExpired(): boolean {
    if (!this.state.expiresAt) {
      return false;
    }

    return Date.now() >= this.state.expiresAt.getTime();
  }

  /**
   * Check if refresh token is expired
   */
  isRefreshTokenExpired(): boolean {
    if (!this.state.refreshTokenExpiresAt) {
      return false;
    }

    return Date.now() >= this.state.refreshTokenExpiresAt.getTime();
  }

  /**
   * Check if token needs refresh
   */
  needsRefresh(): boolean {
    if (!this.state.expiresAt || !this.options.autoRefresh) {
      return false;
    }

    const timeUntilExpiry = this.state.expiresAt.getTime() - Date.now();
    return timeUntilExpiry <= this.options.refreshThreshold;
  }

  /**
   * Enable cross-tab synchronization
   */
  enableCrossTabSync(): void {
    if (typeof window === 'undefined' || this.storageListener) {
      return;
    }

    this.storageListener = (event: StorageEvent) => {
      if (event.key === this.options.crossTabSync.syncKey && event.newValue) {
        try {
          const syncData = JSON.parse(event.newValue);

          if (syncData.type === 'authenticated' || syncData.type === 'unauthenticated') {
            // The notification may be older than a subsequent sign-in. Read
            // the current shared state, including an empty store after logout.
            this.restoreFromStorage();
            this.resetInactivityTimer();
            this.emit('cross-tab-sync', { type: syncData.type, timestamp: syncData.timestamp });
          }
        } catch (error) {
          console.error('Error processing cross-tab sync:', error);
        }
      }
    };

    window.addEventListener('storage', this.storageListener);
  }

  /**
   * Disable cross-tab synchronization
   */
  disableCrossTabSync(): void {
    if (typeof window !== 'undefined' && this.storageListener) {
      window.removeEventListener('storage', this.storageListener);
      this.storageListener = undefined;
    }
  }

  /**
   * Set up inactivity tracking
   */
  private setupInactivityTracking(): void {
    if (typeof window === 'undefined' || this.activityListener) {
      return;
    }

    this.activityListener = () => {
      this.lastActivity = Date.now();
      this.resetInactivityTimer();
    };

    const events = this.options.inactivityConfig.events || ['click', 'keypress', 'mousemove'];
    events.forEach((event) => {
      window.addEventListener(event, this.activityListener!, { passive: true });
    });

    // Start the inactivity timer
    this.resetInactivityTimer();
  }

  /**
   * Reset inactivity timer
   */
  private resetInactivityTimer(): void {
    this.cancelInactivityTimer();

    if (!this.state.authenticated || !this.options.inactivityConfig.timeout) {
      return;
    }

    this.inactivityTimer = scheduleDeadline(() => {
      this.inactivityTimer = undefined;
      this.handleInactivity();
    }, Date.now() + this.options.inactivityConfig.timeout);
  }

  /**
   * Cancel inactivity timer
   */
  private cancelInactivityTimer(): void {
    if (this.inactivityTimer !== undefined) {
      this.inactivityTimer();
      this.inactivityTimer = undefined;
    }
  }

  /**
   * Handle inactivity timeout
   */
  private handleInactivity(): void {
    this.emit('inactivity', { lastActivity: new Date(this.lastActivity) });

    if (this.options.inactivityConfig.onInactivity) {
      this.options.inactivityConfig.onInactivity();
    }

    // Clear auth on inactivity
    this.clearAuth();
  }

  /**
   * Attach event listener
   */
  on(event: AuthEventType, handler: AuthEventHandler): void {
    if (!this.eventHandlers.has(event)) {
      this.eventHandlers.set(event, new Set());
    }
    this.eventHandlers.get(event)!.add(handler);
  }

  /**
   * Detach event listener
   */
  off(event: AuthEventType, handler: AuthEventHandler): void {
    const handlers = this.eventHandlers.get(event);
    if (handlers) {
      handlers.delete(handler);
    }
  }

  /**
   * Emit event
   */
  private emit(event: AuthEventType, data: any): void {
    const handlers = this.eventHandlers.get(event);
    if (handlers) {
      handlers.forEach((handler) => {
        try {
          handler(data);
        } catch (error) {
          console.error(`Error in ${event} handler:`, error);
        }
      });
    }
  }

  /**
   * Extract token value from auth result
   */
  private extractTokenValue(result: AuthResult): string | undefined {
    // NB-7: the canonical signin/refresh envelope carries the bearer token as
    // `accessToken` (mirroring the `refreshToken` field read in setAuth). The
    // extractor previously looked ONLY for `metadata.token`, which the server
    // never sends — so the bearer token was never stored and neither the
    // Authorization header nor auto-refresh ever engaged. Read `accessToken`
    // first, falling back to the legacy `token` shapes for back-compat. In
    // cookie mode the server sends NEITHER (the token is an HttpOnly cookie),
    // so this correctly returns undefined and the client relies on cookies.
    return (
      (result.metadata?.['accessToken'] as string | undefined) ??
      (result.metadata?.['token'] as string | undefined) ??
      (result.context?.metadata?.['token'] as string | undefined)
    );
  }

  /**
   * Restore auth state from storage
   */
  private restoreFromStorage(): void {
    this.invalidateSession();
    this.cancelRefresh();
    this.state = { authenticated: false };
    try {
      // Try to restore full context
      const contextJson = this.options.storage.getValue(`${this.options.storageKey}_context`);
      if (contextJson) {
        const serialized: SerializableAuthState = JSON.parse(contextJson);

        this.state = {
          authenticated: serialized.authenticated,
          context: serialized.context,
          token: serialized.token,
          expiresAt: serialized.expiresAt ? new Date(serialized.expiresAt) : undefined,
          refreshToken: serialized.refreshToken,
          refreshTokenExpiresAt: serialized.refreshTokenExpiresAt
            ? new Date(serialized.refreshTokenExpiresAt)
            : undefined,
          sessionMetadata: serialized.sessionMetadata
            ? ({
                ...serialized.sessionMetadata,
                loginTime: new Date(serialized.sessionMetadata.loginTime),
              } as SessionMetadata)
            : undefined,
        };

        // Set up auto-refresh if needed
        if (this.options.autoRefresh && this.state.expiresAt) {
          this.scheduleRefresh();
        }

        return;
      }
    } catch (error) {
      console.error('Error restoring auth context from storage:', error);
    }

    // Fallback: restore just the token
    const token = this.options.storage.getToken();
    if (token) {
      this.state = {
        authenticated: true,
        token,
      };
    }
  }

  /**
   * Persist auth state to storage
   */
  private persistToStorage(): void {
    try {
      // Store access token
      if (this.state.token) {
        this.options.storage.setToken(this.state.token);
      }

      // Store full context
      const serialized: SerializableAuthState = {
        authenticated: this.state.authenticated,
        context: this.state.context,
        token: this.state.token,
        expiresAt: this.state.expiresAt?.toISOString(),
        refreshToken: this.state.refreshToken,
        refreshTokenExpiresAt: this.state.refreshTokenExpiresAt?.toISOString(),
        sessionMetadata: this.state.sessionMetadata
          ? {
              ...this.state.sessionMetadata,
              loginTime: this.state.sessionMetadata.loginTime.toISOString(),
            }
          : undefined,
      };

      this.options.storage.setValue(`${this.options.storageKey}_context`, JSON.stringify(serialized));
    } catch (error) {
      console.error('Error persisting auth state to storage:', error);
    }
  }

  /**
   * Clear all stored data
   */
  private clearStorage(): void {
    this.options.storage.removeToken();
    this.options.storage.removeValue(`${this.options.storageKey}_context`);
  }

  /**
   * Notify other tabs of auth state change
   */
  private notifyCrossTabSync(type: 'authenticated' | 'unauthenticated'): void {
    if (!this.options.crossTabSync.enabled || typeof window === 'undefined') {
      return;
    }

    try {
      const syncData = {
        type,
        timestamp: Date.now(),
      };

      // Use a separate key for sync events to trigger storage event
      this.options.storage.setValue(this.options.crossTabSync.syncKey, JSON.stringify(syncData));
    } catch (error) {
      console.error('Error notifying cross-tab sync:', error);
    }
  }

  /**
   * Schedule token refresh
   */
  private scheduleRefresh(): void {
    this.cancelRefresh();

    if (!this.state.expiresAt || !this.options.autoRefresh) {
      return;
    }

    const refreshAt = this.state.expiresAt.getTime() - this.options.refreshThreshold;

    this.refreshTimer = scheduleDeadline(async () => {
      this.refreshTimer = undefined;
      // Attempt automatic refresh if refresh token is available
      if (this.state.refreshToken && this.options.refreshConfig) {
        await this.refreshToken();
      } else {
        // Just emit event for manual refresh
        this.emit('token-refreshed', { needsRefresh: true });
      }
    }, refreshAt);
  }

  private invalidateSession(): void {
    this.sessionRevision++;
    const request = this.pendingRefresh;
    this.pendingRefresh = undefined;
    request?.controller.abort();
  }

  /** Cancel scheduled refresh. */
  private cancelRefresh(): void {
    if (this.refreshTimer !== undefined) {
      this.refreshTimer();
      this.refreshTimer = undefined;
    }
  }

  /**
   * Generate a unique session ID
   */
  private generateSessionId(): string {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
  }

  /**
   * Clean up resources
   */
  destroy(): void {
    this.invalidateSession();
    this.cancelRefresh();
    this.cancelInactivityTimer();
    this.disableCrossTabSync();

    // Clean up activity listener
    if (typeof window !== 'undefined' && this.activityListener) {
      const events = this.options.inactivityConfig.events || ['click', 'keypress', 'mousemove'];
      events.forEach((event) => {
        window.removeEventListener(event, this.activityListener!);
      });
      this.activityListener = undefined;
    }

    this.eventHandlers.clear();
  }
}
