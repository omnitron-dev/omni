/**
 * HTTP Transport Client - Browser implementation
 *
 * Provides the client-side implementation for HTTP transport
 * with support for the enhanced interface.
 */

import { HttpConnection } from './connection.js';
import { HttpRemotePeer } from './peer.js';
import {
  createRequestMessage,
  type HttpRequestMessage,
  type HttpResponseMessage,
  type HttpRequestContext,
  type HttpRequestHints,
} from './types.js';
import { TitanError, ErrorCode, getErrorName } from '../../errors/index.js';
import { parseHttpError } from '../../errors/serialization.js';

/**
 * Normalize a path prefix by removing trailing slashes.
 * Returns empty string for undefined/null/empty input.
 *
 * @param prefix - The path prefix to normalize
 * @returns Normalized path prefix without trailing slash
 *
 * @example
 * normalizePathPrefix('/api/v1/') // '/api/v1'
 * normalizePathPrefix('/core')    // '/core'
 * normalizePathPrefix('')         // ''
 * normalizePathPrefix(undefined)  // ''
 */
function normalizePathPrefix(prefix?: string): string {
  if (!prefix) return '';
  // Remove trailing slashes
  return prefix.replace(/\/+$/, '');
}

/**
 * HTTP Transport Client options
 */
export interface HttpTransportClientOptions {
  /** Request timeout in milliseconds */
  timeout?: number;
  /** Custom request headers */
  headers?: Record<string, string>;
  /** Path prefix for all endpoints (e.g., '/api/v1', '/core') */
  pathPrefix?: string;
}

/**
 * HTTP Transport Client implementation for browser
 */
export class HttpTransportClient {
  private connection?: HttpConnection;
  private peer?: HttpRemotePeer;
  private pathPrefix: string;

  constructor(
    private baseUrl: string,
    private options?: HttpTransportClientOptions
  ) {
    // Ensure base URL doesn't have trailing slash
    this.baseUrl = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
    // Normalize path prefix
    this.pathPrefix = normalizePathPrefix(options?.pathPrefix);
  }

  /**
   * Build a full URL by combining baseUrl, pathPrefix, and endpoint.
   *
   * @param endpoint - The endpoint path (e.g., '/netron/invoke')
   * @returns Full URL string
   */
  private buildUrl(endpoint: string): string {
    return `${this.baseUrl}${this.pathPrefix}${endpoint}`;
  }

  /**
   * Initialize the client
   */
  async initialize(): Promise<void> {
    if (!this.connection) {
      this.connection = new HttpConnection(this.baseUrl, {
        ...this.options,
        pathPrefix: this.pathPrefix,
      });

      // Create peer for full Netron compatibility
      this.peer = new HttpRemotePeer(this.baseUrl, {
        requestTimeout: this.options?.timeout,
        headers: this.options?.headers,
        pathPrefix: this.pathPrefix,
      });
      await this.peer.init();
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
    }
  ): Promise<any> {
    const direct = Boolean(options?.context || (options?.hints && Object.keys(options.hints).length));
    if (!direct) await this.initialize();

    // Use peer if available for full Netron compatibility
    if (this.peer && !direct) {
      // Get service interface
      const serviceInterface = await this.peer.queryInterface(service);
      if (serviceInterface && typeof (serviceInterface as any)[method] === 'function') {
        return (serviceInterface as any)[method](args[0]); // Netron uses single argument
      }
    }

    // Direct HTTP request
    const message = createRequestMessage(service, method, args, {
      context: options?.context,
      hints: options?.hints,
    });

    const response = await this.sendRequest(message);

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
  private async sendRequest(message: HttpRequestMessage): Promise<HttpResponseMessage> {
    const url = this.buildUrl('/netron/invoke');
    const timeout = message.hints?.timeout || this.options?.timeout || 30000;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...this.options?.headers,
        },
        body: JSON.stringify(message),
        signal: controller.signal,
      });

      let body: unknown;
      try {
        const reply: HttpResponseMessage = await response.json();
        if (response.ok && reply?.success) return reply;
        body = reply;
      } catch (error) {
        if (response.ok || (error instanceof Error && error.name === 'AbortError')) throw error;
        body = { message: `HTTP ${response.status}: ${response.statusText}` };
      }

      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => { headers[key] = value; });
      throw parseHttpError(response.status, body, headers);
    } catch (error: any) {
      if (error instanceof TitanError) throw error;

      if (error.name === 'AbortError') {
        return {
          id: message.id,
          success: false,
          error: {
            code: getErrorName(ErrorCode.REQUEST_TIMEOUT),
            message: `Request timeout after ${timeout}ms`,
          },
        };
      }

      return {
        id: message.id,
        success: false,
        error: {
          code: getErrorName(ErrorCode.INTERNAL_ERROR),
          message: error.message,
        },
      };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Close the client connection
   */
  async close(): Promise<void> {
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
      pathPrefix: this.pathPrefix,
      connected: !!this.connection,
      hasPeer: !!this.peer,
      connectionMetrics: this.connection?.getMetrics(),
    };
  }

  /**
   * Get the configured path prefix
   */
  getPathPrefix(): string {
    return this.pathPrefix;
  }
}
