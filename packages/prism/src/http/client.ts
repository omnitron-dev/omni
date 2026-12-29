/**
 * HTTP Client Implementation
 *
 * Framework-agnostic HTTP client built on the Fetch API.
 *
 * @module http/client
 */

import type {
  HttpClient,
  HttpClientConfig,
  HttpRequestConfig,
  HttpResponse,
  HttpError,
  RequestInterceptor,
  ResponseInterceptor,
  ErrorInterceptor,
  HttpParams,
} from './types.js';

/**
 * Default retry delay function (exponential backoff).
 */
const defaultRetryDelay = (attempt: number) => Math.min(1000 * 2 ** attempt, 30000);

/**
 * By default only replay safe methods after network failures, 429 or 5xx.
 */
const defaultRetryCondition = (error: HttpError): boolean => {
  // Uncertain writes need a caller-supplied replay policy.
  if (!['GET', 'HEAD', 'OPTIONS'].includes(error.config.method ?? 'GET')) return false;
  // Don't retry if cancelled or timed out
  if (error.cancelled || error.timeout) return false;

  // Retry on network errors (no status)
  if (!error.status) return true;

  // Retry on 5xx errors and 429 (rate limit)
  return error.status >= 500 || error.status === 429;
};

function waitForRetry(delay: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    }
    const timer = setTimeout(finish, delay);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

/**
 * Build URL with query parameters.
 */
function buildUrl(baseUrl: string, url: string, params?: HttpParams): string {
  // Resolve URL against base
  let fullUrl: string;
  if (url.startsWith('http://') || url.startsWith('https://')) {
    fullUrl = url;
  } else if (baseUrl) {
    fullUrl = `${baseUrl.replace(/\/$/, '')}/${url.replace(/^\//, '')}`;
  } else {
    fullUrl = url;
  }

  // Add query parameters
  if (params && Object.keys(params).length > 0) {
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        value.forEach((v) => searchParams.append(key, String(v)));
      } else {
        searchParams.append(key, String(value));
      }
    }
    const queryString = searchParams.toString();
    if (queryString) {
      fullUrl += (fullUrl.includes('?') ? '&' : '?') + queryString;
    }
  }

  return fullUrl;
}

/**
 * Parse response headers.
 */
function parseHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key.toLowerCase()] = value;
  });
  return result;
}

/**
 * Create an HTTP error.
 */
function createHttpError<TData = unknown>(
  message: string,
  config: HttpRequestConfig,
  options: Partial<HttpError<TData>> = {}
): HttpError<TData> {
  const error = new Error(message) as HttpError<TData>;
  error.name = 'HttpError';
  error.config = config;
  Object.assign(error, options);
  return error;
}

/**
 * Create HTTP client implementation.
 */
function createClientImpl(config: HttpClientConfig): HttpClient {
  const {
    baseUrl = '',
    headers: defaultHeaders = {},
    timeout: defaultTimeout = 30000,
    withCredentials: defaultWithCredentials = false,
    retry: retryConfig = {},
    requestInterceptors = [],
    responseInterceptors = [],
    errorInterceptors = [],
  } = config;

  const { maxRetries = 0, retryDelay = defaultRetryDelay, retryCondition = defaultRetryCondition } = retryConfig;

  // Mutable interceptor arrays
  const reqInterceptors = [...requestInterceptors];
  const resInterceptors = [...responseInterceptors];
  const errInterceptors = [...errorInterceptors];

  /**
   * Execute request with interceptors and retry logic.
   */
  async function executeRequest<TData>(requestConfig: HttpRequestConfig, attempt = 0): Promise<HttpResponse<TData>> {
    // Apply request interceptors
    let processedConfig = { ...requestConfig };
    for (const interceptor of reqInterceptors) {
      processedConfig = await interceptor(processedConfig);
    }

    const {
      url,
      method = 'GET',
      headers = {},
      params,
      data,
      timeout = defaultTimeout,
      responseType = 'json',
      withCredentials = defaultWithCredentials,
      signal,
      rawResponse = false,
    } = processedConfig;

    // Build full URL
    const fullUrl = buildUrl(baseUrl, url, params);

    // Merge headers
    const mergedHeaders = {
      ...defaultHeaders,
      ...headers,
    };

    // Set content-type for JSON data
    if (data && typeof data === 'object' && !mergedHeaders['content-type']) {
      mergedHeaders['content-type'] = 'application/json';
    }

    const cancelled = (timedOut = false) => createHttpError(
      timedOut ? 'Request timeout' : 'Request cancelled',
      processedConfig,
      { timeout: timedOut, cancelled: !timedOut }
    );
    const fail = async (error: HttpError): Promise<never> => {
      let processedError = error;
      for (const interceptor of errInterceptors) processedError = await interceptor(processedError);
      throw processedError;
    };
    if (signal?.aborted) return fail(cancelled());

    let body: string | undefined;
    try {
      body = data === undefined ? undefined : JSON.stringify(data);
    } catch (cause) {
      return fail(createHttpError(cause instanceof Error ? cause.message : 'Request serialization failed', processedConfig));
    }
    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = timeout > 0 ? setTimeout(() => {
      timedOut = !controller.signal.aborted;
      controller.abort();
    }, timeout) : undefined;
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });

    let error: HttpError | undefined;
    let response: Response | undefined;
    let responseData: TData | null = null;
    try {
      response = await fetch(fullUrl, {
        method,
        headers: mergedHeaders,
        body,
        credentials: withCredentials ? 'include' : 'same-origin',
        signal: controller.signal,
      });

      // A raw response transfers ownership of the stream to the caller.
      if (rawResponse) {
        responseData = response as unknown as TData;
      } else {
        switch (responseType) {
          case 'text':
            responseData = (await response.text()) as unknown as TData;
            break;
          case 'blob':
            responseData = (await response.blob()) as unknown as TData;
            break;
          case 'arraybuffer':
            responseData = (await response.arrayBuffer()) as unknown as TData;
            break;
          default: {
            const text = await response.text();
            responseData = text ? JSON.parse(text) : null;
          }
        }
      }
    } catch (cause) {
      error = createHttpError(cause instanceof Error ? cause.message : 'Network error', processedConfig,
        response ? { status: response.status, statusText: response.statusText, headers: parseHeaders(response.headers) } : {});
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', abort);
    }

    if (controller.signal.aborted) return fail(cancelled(timedOut));
    if (response && !response.ok) {
      error = createHttpError(`Request failed with status ${response.status}`, processedConfig, {
        status: response.status,
        statusText: response.statusText,
        data: responseData,
        headers: parseHeaders(response.headers),
      });
    }
    if (error) {
      // Only a failed fetch or HTTP error is eligible. A success with a bad
      // body or a failing application interceptor must never replay a request.
      if (!response?.ok && attempt < maxRetries && retryCondition(error, attempt)) {
        const delay = typeof retryDelay === 'function' ? retryDelay(attempt) : retryDelay;
        await waitForRetry(delay, signal);
        if (signal?.aborted) return fail(cancelled());
        return executeRequest(requestConfig, attempt + 1);
      }
      return fail(error);
    }
    if (!response) return fail(createHttpError('Missing response', processedConfig));

    let result: HttpResponse<TData> = {
      data: responseData as TData,
      status: response.status,
      statusText: response.statusText,
      headers: parseHeaders(response.headers),
      config: processedConfig,
    };
    try {
      for (const interceptor of resInterceptors) result = (await interceptor(result)) as HttpResponse<TData>;
    } catch (cause) {
      return fail(cause instanceof Error && cause.name === 'HttpError' ? cause as HttpError :
        createHttpError(cause instanceof Error ? cause.message : 'Response interceptor failed', processedConfig,
          { status: response.status, headers: result.headers }));
    }
    return result;
  }

  // Return client interface
  const client: HttpClient = {
    get<TData>(url: string, requestConfig?: Omit<HttpRequestConfig, 'url' | 'method'>) {
      return executeRequest<TData>({ ...requestConfig, url, method: 'GET' });
    },

    post<TData, TBody>(url: string, data?: TBody, requestConfig?: Omit<HttpRequestConfig, 'url' | 'method' | 'data'>) {
      return executeRequest<TData>({ ...requestConfig, url, method: 'POST', data });
    },

    put<TData, TBody>(url: string, data?: TBody, requestConfig?: Omit<HttpRequestConfig, 'url' | 'method' | 'data'>) {
      return executeRequest<TData>({ ...requestConfig, url, method: 'PUT', data });
    },

    patch<TData, TBody>(url: string, data?: TBody, requestConfig?: Omit<HttpRequestConfig, 'url' | 'method' | 'data'>) {
      return executeRequest<TData>({ ...requestConfig, url, method: 'PATCH', data });
    },

    delete<TData>(url: string, requestConfig?: Omit<HttpRequestConfig, 'url' | 'method'>) {
      return executeRequest<TData>({ ...requestConfig, url, method: 'DELETE' });
    },

    head(url: string, requestConfig?: Omit<HttpRequestConfig, 'url' | 'method'>) {
      return executeRequest<void>({ ...requestConfig, url, method: 'HEAD' });
    },

    options<TData>(url: string, requestConfig?: Omit<HttpRequestConfig, 'url' | 'method'>) {
      return executeRequest<TData>({ ...requestConfig, url, method: 'OPTIONS' });
    },

    request<TData>(requestConfig: HttpRequestConfig) {
      return executeRequest<TData>(requestConfig);
    },

    addRequestInterceptor(interceptor: RequestInterceptor) {
      reqInterceptors.push(interceptor);
      return () => {
        const index = reqInterceptors.indexOf(interceptor);
        if (index > -1) reqInterceptors.splice(index, 1);
      };
    },

    addResponseInterceptor(interceptor: ResponseInterceptor) {
      resInterceptors.push(interceptor);
      return () => {
        const index = resInterceptors.indexOf(interceptor);
        if (index > -1) resInterceptors.splice(index, 1);
      };
    },

    addErrorInterceptor(interceptor: ErrorInterceptor) {
      errInterceptors.push(interceptor);
      return () => {
        const index = errInterceptors.indexOf(interceptor);
        if (index > -1) errInterceptors.splice(index, 1);
      };
    },

    getConfig() {
      return { ...config };
    },

    extend(extendConfig: HttpClientConfig) {
      return createClientImpl({
        ...config,
        ...extendConfig,
        headers: { ...defaultHeaders, ...extendConfig.headers },
        requestInterceptors: [...reqInterceptors, ...(extendConfig.requestInterceptors || [])],
        responseInterceptors: [...resInterceptors, ...(extendConfig.responseInterceptors || [])],
        errorInterceptors: [...errInterceptors, ...(extendConfig.errorInterceptors || [])],
      });
    },
  };

  return client;
}

/**
 * Create a new HTTP client instance.
 *
 * @param config - Client configuration
 * @returns HTTP client instance
 *
 * @example
 * ```ts
 * // Create a basic client
 * const api = createHttpClient({
 *   baseUrl: 'https://api.example.com',
 *   headers: {
 *     'Authorization': 'Bearer token',
 *   },
 * });
 *
 * // Make requests
 * const users = await api.get('/users');
 * const newUser = await api.post('/users', { name: 'John' });
 * ```
 *
 * @example
 * ```ts
 * // With interceptors
 * const api = createHttpClient({
 *   baseUrl: 'https://api.example.com',
 *   requestInterceptors: [
 *     (config) => {
 *       const token = getAuthToken();
 *       if (token) {
 *         config.headers = { ...config.headers, Authorization: `Bearer ${token}` };
 *       }
 *       return config;
 *     },
 *   ],
 *   errorInterceptors: [
 *     (error) => {
 *       if (error.status === 401) {
 *         // Handle unauthorized
 *         refreshToken();
 *       }
 *       throw error;
 *     },
 *   ],
 * });
 * ```
 *
 * @example
 * ```ts
 * // With retry
 * const api = createHttpClient({
 *   baseUrl: 'https://api.example.com',
 *   retry: {
 *     maxRetries: 3,
 *     retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 10000),
 *     retryCondition: (error) => error.status === 429 || error.status >= 500,
 *   },
 * });
 * ```
 */
export function createHttpClient(config: HttpClientConfig = {}): HttpClient {
  return createClientImpl(config);
}

/**
 * Default HTTP client instance.
 */
export const http = createHttpClient();
