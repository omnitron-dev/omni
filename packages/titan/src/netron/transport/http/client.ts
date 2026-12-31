/**
 * HTTP Transport Client
 *
 * Provides the client-side implementation for HTTP transport
 * with support for the enhanced interface.
 */

import { HttpConnection } from './connection.js';
import { HttpRemotePeer } from './peer.js';
import { beginHttpRequest } from './request-budget.js';
import type { INetron } from '../../types.js';
import type { TransportOptions } from '../types.js';
import {
  createRequestMessage,
  type HttpRequestMessage,
  type HttpResponseMessage,
  type HttpRequestContext,
  type HttpRequestHints,
} from './types.js';
import { NetronErrors, TitanError } from '../../../errors/index.js';
import { parseHttpError } from '../../../errors/transport.js';
import { ErrorCode, getErrorName } from '../../../errors/codes.js';

/**
 * HTTP Transport Client implementation
 */
export class HttpTransportClient {
  private readonly lifetime = new AbortController();
  private connection?: HttpConnection;
  private peer?: HttpRemotePeer;

  // Path prefix for all endpoints (for reverse proxy support)
  private pathPrefix: string;

  constructor(
    private baseUrl: string,
    private netron?: INetron,
    private options?: TransportOptions
  ) {
    // Ensure base URL doesn't have trailing slash
    this.baseUrl = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;

    // Initialize path prefix (normalize to canonical form without leading/trailing slashes)
    this.pathPrefix = this.normalizePathPrefix(options?.pathPrefix);
  }

  /**
   * Normalize path prefix to canonical form (no leading/trailing slashes)
   */
  private normalizePathPrefix(prefix?: string): string {
    if (!prefix) {
      return '';
    }
    return prefix.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\/+/g, '/');
  }

  /**
   * Build full path with prefix for HTTP requests
   */
  private buildPath(endpoint: string): string {
    if (!this.pathPrefix) {
      return endpoint;
    }
    const normalizedEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
    return `/${this.pathPrefix}${normalizedEndpoint}`;
  }

  /**
   * Initialize the client
   */
  async initialize(): Promise<void> {
    if (this.lifetime.signal.aborted) throw NetronErrors.connectionClosed('http', 'HTTP client closed');
    if (!this.connection) {
      this.connection = new HttpConnection(this.baseUrl, this.options);

      if (this.netron) {
        this.peer = new HttpRemotePeer(this.connection, this.netron, this.baseUrl, this.options);
        await this.peer.init(true, this.options);
      }
    }
  }

  /**
   * Invoke a service method
   */
  async invoke(
    service: string,
    method: string,
    args: any[],
    options?: {
      context?: HttpRequestContext;
      hints?: HttpRequestHints;
      /** Local only. Revalidate admission after serialization and before dispatch. */
      beforeDispatch?: () => void;
      signal?: AbortSignal;
    }
  ): Promise<any> {
    if (this.lifetime.signal.aborted) throw NetronErrors.connectionClosed('http', 'HTTP client closed');
    const direct = Boolean(options?.context || options?.signal || options?.beforeDispatch ||
      (options?.hints && Object.keys(options.hints).length));
    if (!direct) await this.initialize();

    // Use peer if available for full Netron compatibility (unless request options require the direct path)
    if (this.peer && !direct) {
      return this.peer.call(service, method, args);
    }

    // Fallback to direct connection (unless request options require the direct path)
    if (this.connection && !direct) {
      const serviceProxy = await this.connection.queryInterface(service);
      const invoke = serviceProxy[method];
      if (typeof invoke === 'function') return invoke(...args);
    }

    // Direct HTTP request path - supports hints, context, and all HTTP features
    const message = createRequestMessage(service, method, args, {
      context: options?.context,
      hints: options?.hints,
    });

    const response = await this.sendRequest(message, options?.signal, options?.beforeDispatch);

    // Only local failures reach here. They have no HTTP response status.
    if (!response.success) {
      throw new TitanError({
        code: response.error?.code === getErrorName(ErrorCode.REQUEST_TIMEOUT)
          ? ErrorCode.REQUEST_TIMEOUT : ErrorCode.INTERNAL_ERROR,
        message: response.error?.message ?? 'HTTP request failed',
      });
    }

    return response.data;
  }

  /**
   * Send HTTP request
   */
  private async sendRequest(
    message: HttpRequestMessage,
    signal?: AbortSignal,
    beforeDispatch?: () => void,
  ): Promise<HttpResponseMessage> {
    const invokePath = this.buildPath('/netron/invoke');
    const url = `${this.baseUrl}${invokePath}`;
    const lifetime = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    const request = beginHttpRequest(message, this.options, lifetime);

    try {
      const bodyText = request.encode();
      beforeDispatch?.();
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...this.options?.headers,
        },
        body: bodyText,
        signal: request.signal,
      });

      let body: unknown;
      try {
        const reply: HttpResponseMessage = await response.json();
        request.assertActive();
        if (response.ok && reply?.success) return reply;
        body = reply;
      } catch (error) {
        if (response.ok || request.signal.aborted || error instanceof TitanError ||
            (error instanceof Error && error.name === 'AbortError')) throw error;
        body = { message: `HTTP ${response.status}: ${response.statusText}` };
      }

      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => { headers[key] = value; });
      throw parseHttpError(response.status, body, headers);
    } catch (error: unknown) {
      if (this.lifetime.signal.aborted) throw NetronErrors.connectionClosed('http', 'HTTP client closed');
      request.assertActive();
      if (error instanceof TitanError) throw error;

      if (error instanceof Error && error.name === 'AbortError') {
        return {
          id: message.id,
          success: false,
          error: {
            code: getErrorName(ErrorCode.REQUEST_TIMEOUT),
            message: `Request timeout after ${request.timeout}ms`,
          },
        };
      }

      return {
        id: message.id,
        success: false,
        error: {
          code: getErrorName(ErrorCode.INTERNAL_ERROR),
          message: error instanceof Error ? error.message : 'Unknown error',
        },
      };
    } finally {
      request.dispose();
    }
  }

  /**
   * Close the client connection
   */
  async close(): Promise<void> {
    this.lifetime.abort();
    if (this.peer) {
      await this.peer.close();
    }
    if (this.connection) {
      await this.connection.close();
    }
  }

  /**
   * Get connection metrics
   */
  getMetrics(): any {
    return {
      baseUrl: this.baseUrl,
      connected: !!this.connection && !this.lifetime.signal.aborted,
      hasPeer: !!this.peer,
      connectionMetrics: this.connection?.getMetrics(),
    };
  }
}
