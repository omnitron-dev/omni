/**
 * Query Builder for HTTP Interface (shared)
 *
 * Provides chainable API for configuring and executing HTTP RPC requests
 * with intelligent features like caching, retry, deduplication, and more.
 *
 * SHARED-HTTP-CORE: single source of truth for both @omnitron-dev/titan and
 * @omnitron-dev/netron-browser. Depends on the structural {@link IHttpRequestExecutor}
 * (each package's concrete HttpTransportClient satisfies it) rather than a concrete
 * transport class.
 */

import { HttpCacheManager, type CacheOptions } from './cache-manager.js';
import { RetryManager, type RetryOptions } from './retry-manager.js';
import { observe } from './logger.js';
import type {
  HttpRequestContext,
  HttpRequestHints,
  HttpRequestMessage,
  IHttpRequestExecutor,
} from './http-types.js';
import { TitanError, ErrorCode } from '@omnitron-dev/netron-protocol';

/**
 * Local factory mirroring titan's `Errors.badRequest` / `Errors.internal` exactly
 * (the only two used here) — netron-protocol exposes TitanError but not the full
 * titan `Errors` namespace. Behaviour-identical: same code + message + details.
 */
const Errors = {
  badRequest: (message: string, details?: any): TitanError =>
    new TitanError({ code: ErrorCode.BAD_REQUEST, message, details }),
  internal: (message: string): TitanError => new TitanError({ code: ErrorCode.INTERNAL_ERROR, message }),
};

/**
 * Query options for configuring request behavior
 */
export interface QueryOptions {
  /** Caching configuration */
  cache?: CacheOptions;
  /** Retry configuration */
  retry?: RetryOptions;
  /** Tags for cache invalidation */
  invalidateTags?: string[];
  /** Optimistic update function */
  optimisticUpdate?: (cache: any) => any;
  /** Deduplication key */
  dedupeKey?: string;
  /** Background refetch interval in milliseconds */
  backgroundRefetch?: number;
  /**
   * Custom middleware function.
   *
   * NOT IMPLEMENTED — read by nothing, so a supplied function never sees a
   * request. Middleware for this client lives in the transport's own pipeline.
   */
  customMiddleware?: (req: HttpRequestMessage) => HttpRequestMessage | Promise<HttpRequestMessage>;
  /** Request timeout in milliseconds */
  timeout?: number;
  /** Request priority */
  priority?: 'high' | 'normal' | 'low';
  /** Transform response data */
  transform?: (data: any) => any;
  /** Validate response data */
  validate?: (data: any) => boolean | Promise<boolean>;
  /** Fallback data on error */
  fallback?: any;
  /** Metrics callback */
  metrics?: (timing: { duration: number; cacheHit?: boolean }) => void;
}

interface SharedOperation {
  promise: Promise<unknown>;
  readers: Set<AbortSignal>;
  canContinue: () => boolean;
  ownsEntry?: () => boolean;
}

/**
 * Query builder for chainable API
 */
export class QueryBuilder<TService = any, TMethod extends keyof TService = keyof TService> {
  private options: QueryOptions = {};
  private methodName?: TMethod;
  private methodInput?: any;
  private abortController: AbortController;

  // Only raw operations may be shared. Transforms, validation, metrics and
  // fallback are caller-specific, even when the caller chose an identical key.
  private static readonly flights = new WeakMap<
    IHttpRequestExecutor,
    WeakMap<object, Map<string, SharedOperation>>
  >();
  private static readonly jobs = new WeakMap<HttpCacheManager, Map<string, () => void>>();
  private static readonly activeJobs = new Set<() => void>();

  constructor(
    private transport: IHttpRequestExecutor,
    private serviceName: string,
    private cacheManager?: HttpCacheManager,
    private retryManager?: RetryManager
  ) {
    // Create abort controller immediately so cancel() can be called before execute()
    this.abortController = new AbortController();
  }

  /**
   * Set the method to call
   */
  method(name: TMethod): this {
    this.methodName = name;
    return this;
  }

  /**
   * Set the input for the method
   */
  input(data: any): this {
    this.methodInput = data;
    return this;
  }

  /**
   * Configure caching
   */
  cache(options: CacheOptions | number): this {
    if (typeof options === 'number') {
      this.options.cache = { maxAge: options };
    } else {
      this.options.cache = options;
    }
    return this;
  }

  /**
   * Configure retry behavior
   */
  retry(options: RetryOptions | number): this {
    if (typeof options === 'number') {
      this.options.retry = { attempts: options };
    } else {
      this.options.retry = options;
    }
    return this;
  }

  /**
   * Set cache invalidation tags
   */
  invalidateOn(tags: string[]): this {
    this.options.invalidateTags = tags;
    return this;
  }

  /**
   * Configure optimistic updates
   */
  optimistic<T>(updater: (current: T | undefined) => T): this {
    this.options.optimisticUpdate = updater;
    return this;
  }

  /**
   * Set deduplication key
   */
  dedupe(key: string): this {
    this.options.dedupeKey = key;
    return this;
  }

  /**
   * Configure background refetch
   */
  background(interval: number): this {
    if (!Number.isInteger(interval) || interval < 0 || interval > 2_147_483_647) {
      throw new RangeError('Background interval must be a valid timer duration in milliseconds');
    }
    this.options.backgroundRefetch = interval;
    return this;
  }

  /**
   * Set request timeout
   */
  timeout(ms: number): this {
    this.options.timeout = ms;
    return this;
  }

  /**
   * Set request priority
   */
  priority(level: 'high' | 'normal' | 'low'): this {
    this.options.priority = level;
    return this;
  }

  /**
   * Transform response data
   */
  transform<T>(fn: (data: any) => T): this {
    this.options.transform = fn;
    return this;
  }

  /**
   * Validate response data
   */
  validate(fn: (data: any) => boolean | Promise<boolean>): this {
    this.options.validate = fn;
    return this;
  }

  /**
   * Set fallback data
   */
  fallback(data: any): this {
    this.options.fallback = data;
    return this;
  }

  /**
   * Track metrics
   */
  metrics(fn: (timing: { duration: number; cacheHit?: boolean }) => void): this {
    this.options.metrics = fn;
    return this;
  }

  /**
   * Cancel the query if it's in progress
   */
  cancel(): void {
    this.abortController.abort();
  }

  /**
   * Execute the query
   */
  async execute(): Promise<any> {
    if (!this.methodName) {
      throw Errors.badRequest('Method name not specified');
    }

    if (this.options.optimisticUpdate && this.options.backgroundRefetch) {
      throw Errors.badRequest('An optimistic write cannot run as a background refresh');
    }

    // Fluent builders may be reused. Later changes must not retarget an
    // already dispatched retry, optimistic operation or refresh.
    const call = new QueryBuilder<TService, TMethod>(
      this.transport, this.serviceName, this.cacheManager, this.retryManager
    );
    call.methodName = this.methodName;
    const { cache, retry, backgroundRefetch } = this.options;
    // Snapshot replayable payloads before handing control to user callbacks.
    // One-shot RPCs can still use transport-specific, non-cloneable inputs.
    call.methodInput = (retry?.attempts || backgroundRefetch) && typeof this.methodInput === 'object'
      ? structuredClone(this.methodInput) : this.methodInput;
    call.options = {
      ...this.options,
      cache: cache && { ...cache, tags: cache.tags?.slice() },
      retry: retry && { ...retry },
      invalidateTags: this.options.invalidateTags?.slice(),
    };
    if (call.options.cache && !call.options.optimisticUpdate && call.options.invalidateTags?.length) {
      call.options.cache.tags = [...new Set([...(cache?.tags ?? []), ...call.options.invalidateTags])];
    }
    call.abortController = this.abortController;
    return call.executeInternal();
  }

  private fetch(canContinue?: () => boolean): Promise<unknown> {
    const { retry, cache, optimisticUpdate, invalidateTags } = this.options;
    const manager = this.cacheManager;
    const scope = manager?.scope;
    // A coalesced request belongs to all its readers, not its first caller.
    const invoke = () => {
      if (manager?.scope !== scope || (canContinue ? !canContinue() : this.abortController.signal.aborted)) {
        throw new DOMException('Query cancelled', 'AbortError');
      }
      return this.executeRequest();
    };
    const result = retry && this.retryManager ? this.retryManager.execute(invoke, retry) : invoke();
    if (!manager || !invalidateTags?.length || (cache && !optimisticUpdate)) return result;
    // Invalidate once per acknowledged operation even if its caller has
    // detached. A late reply cannot invalidate another session's views.
    return result.then(data => {
      if (manager.scope === scope) observe(() => manager.invalidate(invalidateTags));
      return data;
    });
  }

  private sharedOperation(key: string, optimistic = false): SharedOperation {
    const scope = this.cacheManager?.scope ?? this.transport;
    let scopes = QueryBuilder.flights.get(this.transport);
    if (!scopes) QueryBuilder.flights.set(this.transport, (scopes = new WeakMap()));
    let pending = scopes.get(scope);
    if (!pending) scopes.set(scope, (pending = new Map()));

    // The cache key only identifies a view. Two independent mutations of the
    // same row must execute separately. Conversely, evicting the view cannot
    // release an explicit in-flight intent and dispatch the same write twice.
    const intent = optimistic ? this.options.dedupeKey : key;
    const id = intent && JSON.stringify([this.serviceName, this.methodName, intent, optimistic]);
    const signal = this.abortController.signal;
    const existing = id && pending.get(id);
    if (existing) {
      existing.readers.add(signal);
      return existing;
    }

    // Publish the operation before user callbacks can re-enter the builder.
    let start!: () => void;
    const promise = new Promise<unknown>(resolve => {
      start = () => resolve(optimistic ? this.applyOptimistic(key, operation) : this.fetch(operation.canContinue));
    });
    const manager = this.cacheManager;
    const readers = new Set([signal]);
    const operation: SharedOperation = {
      readers,
      canContinue() {
        if (manager && manager.scope !== scope) return false;
        for (const reader of readers) if (!reader.aborted) return true;
        return false;
      },
      promise: promise.finally(() => {
        readers.clear();
        if (id && pending.get(id) === operation) pending.delete(id);
      }),
    };
    if (id) pending.set(id, operation);
    start();
    return operation;
  }

  private async applyOptimistic(key: string, operation: SharedOperation): Promise<unknown> {
    const manager = this.cacheManager!;
    const cache = this.options.cache!;
    const optimistic = this.options.optimisticUpdate!(manager.getRaw(key));
    const capture = (owns: () => boolean) => { operation.ownsEntry = owns; };
    manager.set(key, optimistic, { ...cache, tags: [...(cache.tags ?? []), '__optimistic__'] }, capture);
    try {
      const data = await this.fetch(operation.canContinue);
      if (operation.ownsEntry?.()) observe(() => manager.set(key, data, cache, capture));
      return data;
    } catch (error) {
      if (operation.ownsEntry?.()) manager.delete(key);
      throw error;
    }
  }

  private async executeInternal(): Promise<any> {
    const startTime = performance.now();
    let cacheHit = false;
    let ownsEntry: () => boolean = () => false;
    let result: any;

    try {
      // Check if already aborted before starting
      if (this.abortController.signal.aborted) {
        throw Errors.internal('Query cancelled');
      }

      // Handle optimistic updates separately
      if (this.options.optimisticUpdate && this.cacheManager && this.options.cache) {
        const operation = this.sharedOperation(this.getCacheKey(), true);
        result = await operation.promise;
        if (operation.ownsEntry) ownsEntry = operation.ownsEntry;
      } else if (this.options.cache && this.cacheManager) {
        // The cache owns coalescing here so invalidation also ends the flight.
        const key = this.getCacheKey();
        result = await this.cacheManager.getShared(key, active => this.fetch(active), this.options.cache, owns => {
          ownsEntry = owns;
        }, this.abortController.signal);
        cacheHit = this.cacheManager.isCacheHit(key);
      } else {
        const key = this.options.dedupeKey || (this.options.cache && this.getCacheKey());
        result = await (key ? this.sharedOperation(key).promise : this.fetch());
      }

      // Check abort before post-processing
      if (this.abortController.signal.aborted) {
        throw Errors.internal('Query cancelled');
      }

      // Apply transform if specified
      if (this.options.transform) {
        result = this.options.transform(result);
      }

      // Validate if specified
      if (this.options.validate) {
        const isValid = await this.options.validate(result);
        if (!isValid) {
          throw Errors.badRequest('Response validation failed', { validator: this.options.validate });
        }
      }

      if (this.abortController.signal.aborted) throw Errors.internal('Query cancelled');

      // Track metrics
      const metrics = this.options.metrics;
      if (metrics) {
        const duration = performance.now() - startTime;
        observe(() => metrics({ duration, cacheHit }));
      }

      // Setup background refetch if configured
      if (this.options.backgroundRefetch && this.options.cache && this.cacheManager) {
        this.setupBackgroundRefetch(ownsEntry);
      }

      return result;
    } catch (error) {
      // Handle abort error
      if (this.abortController.signal.aborted || (error as Error)?.name === 'AbortError' || (error as Error)?.message === 'Query cancelled') {
        throw Errors.internal('Query cancelled');
      }

      // Use fallback if available
      if (this.options.fallback !== undefined) {
        return this.options.fallback;
      }
      throw error;
    }
  }

  /**
   * Execute the actual request
   */
  private async executeRequest(): Promise<any> {
    const context: HttpRequestContext = {};
    const hints: HttpRequestHints = {};

    // Add cache hints
    if (this.options.cache) {
      hints.cache = {
        maxAge: this.options.cache.maxAge,
        staleWhileRevalidate: this.options.cache.staleWhileRevalidate,
        tags: this.options.cache.tags,
      };
    }

    // Add retry hints
    if (this.options.retry) {
      hints.retry = {
        attempts: this.options.retry.attempts,
        backoff: this.options.retry.backoff,
        maxDelay: this.options.retry.maxDelay,
        initialDelay: this.options.retry.initialDelay,
      };
    }

    // Add priority and timeout
    if (this.options.priority) {
      hints.priority = this.options.priority;
    }
    if (this.options.timeout) {
      hints.timeout = this.options.timeout;
    }

    return this.transport.invoke(this.serviceName, this.methodName as string, [this.methodInput], { context, hints });
  }

  /**
   * Generate cache key
   */
  private getCacheKey(): string {
    // An explicit cache key addresses the caller's cache directly. A dedupe
    // hint coalesces only calls to the same service method.
    if (this.options.cache?.key) return this.options.cache.key;
    if (this.options.dedupeKey) {
      return JSON.stringify([this.serviceName, this.methodName, this.options.dedupeKey]);
    }

    return `${this.serviceName}.${String(this.methodName)}:${JSON.stringify(this.methodInput)}`;
  }

  private setupBackgroundRefetch(current: () => boolean): void {
    const { cache, backgroundRefetch: period } = this.options;
    const manager = this.cacheManager;
    const signal = this.abortController.signal;
    if (!cache || !manager || !period || signal.aborted) return;

    const key = this.getCacheKey();
    if (!current()) return;
    let jobs = QueryBuilder.jobs.get(manager);
    if (!jobs) QueryBuilder.jobs.set(manager, (jobs = new Map()));
    jobs.get(key)?.();

    // Cancellation, cache invalidation and replacement of the job all revoke
    // the right to write back an already running request.
    let inFlight = false;
    const stop = () => {
      clearInterval(timer);
      signal.removeEventListener('abort', stop);
      if (jobs.get(key) === stop) jobs.delete(key);
      QueryBuilder.activeJobs.delete(stop);
    };
    const timer = setInterval(async () => {
      if (!current()) {
        stop();
        return;
      }
      if (inFlight) return;
      inFlight = true;
      try {
        const data = await this.executeRequest();
        if (jobs.get(key) !== stop || !current()) {
          stop();
          return;
        }
        // Cache raw data just as for a foreground read. Each caller supplies
        // its own transform and validator.
        manager.set(key, data, cache, owns => { current = owns; });
      } catch {
        // A refresh failure must not discard a still-valid cached value.
      } finally {
        inFlight = false;
      }
    }, period);
    signal.addEventListener('abort', stop, { once: true });
    jobs.set(key, stop);
    QueryBuilder.activeJobs.add(stop);
  }

  /** Stop every scheduled refresh and fence off late responses. */
  static stopAllBackgroundRefetch(): void {
    for (const stop of QueryBuilder.activeJobs) stop();
  }

  static getActiveBackgroundRefetchCount(): number {
    return QueryBuilder.activeJobs.size;
  }
}
