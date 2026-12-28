/**
 * Retry Manager for HTTP requests (shared)
 *
 * Provides intelligent retry logic with:
 * - Exponential, linear, and constant backoff strategies
 * - Customizable retry conditions
 * - Jitter to prevent thundering herd
 * - Circuit breaker integration (self-contained inline state machine)
 *
 * SHARED-HTTP-CORE: single source of truth for both @omnitron-dev/titan and
 * @omnitron-dev/netron-browser. TitanError comes from the shared protocol package
 * (same class both consumers use, so `instanceof` holds across the boundary);
 * logging is environment-neutral via {@link HttpCoreLogger} + a `debug` console
 * fallback; jitter is inlined (the unified formula, previously titan's addJitter).
 */

import { EventEmitter } from '@omnitron-dev/eventemitter';
import { TitanError, ErrorCode, parseRetryAfterMs, retryDelayFloorMs } from '@omnitron-dev/netron-protocol';
import { observe, type HttpCoreLogger } from './logger.js';

/**
 * Retry options
 */
export interface RetryOptions {
  /** Maximum retry attempts */
  attempts: number;
  /** Backoff strategy */
  backoff?: 'exponential' | 'linear' | 'constant';
  /** Initial delay in milliseconds */
  initialDelay?: number;
  /** Maximum delay between retries in milliseconds */
  maxDelay?: number;
  /** Jitter factor (0-1) to randomize delays */
  jitter?: number;
  /** Custom retry condition */
  shouldRetry?: (error: any, attempt: number) => boolean | Promise<boolean>;
  /** Callback on retry */
  onRetry?: (attempt: number, error: any) => void;
  /** Timeout for each attempt in milliseconds */
  attemptTimeout?: number;
  /** Factor for exponential backoff */
  factor?: number;
  /**
   * NB-5: mark the operation idempotent (safe to execute more than once).
   *
   * The default retry condition only retries AMBIGUOUS failures — where the
   * request may already have been processed server-side (connection reset /
   * timeout, HTTP 5xx / 408) — when this is `true`, so a non-idempotent RPC
   * (e.g. a mutation) can't be double-executed by an automatic retry. Failures
   * that prove the request never reached the server (connection refused / DNS)
   * and an explicit 429 are retried regardless. A custom `shouldRetry` bypasses
   * this gate entirely. Default: `false`. (Kept in lockstep with the
   * netron-browser RetryManager — NB-5.)
   */
  idempotent?: boolean;
}

/**
 * Retry statistics
 */
export interface RetryStats {
  /** Total retry attempts */
  totalAttempts: number;
  /** Successful retries */
  successfulRetries: number;
  /** Failed retries */
  failedRetries: number;
  /** Average retry delay */
  avgRetryDelay: number;
  /** Current circuit breaker state */
  circuitState?: 'closed' | 'open' | 'half-open';
}

/**
 * Circuit breaker configuration
 */
export interface CircuitBreakerOptions {
  /** Failure threshold to open circuit */
  threshold: number;
  /** Time window for counting failures in milliseconds */
  windowTime: number;
  /** Cool down period before half-open state in milliseconds */
  cooldownTime: number;
  /** Success threshold to close circuit from half-open */
  successThreshold?: number;
}

/**
 * Retry Manager implementation
 */
export class RetryManager extends EventEmitter {
  private stats = {
    totalAttempts: 0,
    successfulRetries: 0,
    failedRetries: 0,
    delaySum: 0,
    delayCount: 0,
  };

  // A response or a delayed retry from an older circuit must not decide recovery.
  private circuitRevision = 0;
  private probeActive = false;

  // Circuit breaker state
  private circuitBreaker?: {
    state: 'closed' | 'open' | 'half-open';
    failureTimes: number[];
    nextFailure: number;
    successes: number;
    nextAttemptTime: number;
    options: CircuitBreakerOptions;
  };

  constructor(
    private options: {
      /** Default retry options */
      defaultOptions?: Partial<RetryOptions>;
      /** Enable circuit breaker */
      circuitBreaker?: CircuitBreakerOptions;
      /** Logger instance for debug output */
      logger?: HttpCoreLogger;
      /** Enable debug mode (console fallback when no logger) */
      debug?: boolean;
    } = {}
  ) {
    super();

    // Initialize circuit breaker if configured
    if (options.circuitBreaker) {
      this.circuitBreaker = {
        state: 'closed',
        failureTimes: [],
        nextFailure: 0,
        successes: 0,
        nextAttemptTime: 0,
        options: { ...options.circuitBreaker },
      };
    }
  }

  /**
   * Execute function with retry logic
   */
  async execute<T>(fn: () => Promise<T>, options: RetryOptions): Promise<T> {
    if (!Number.isSafeInteger(options.attempts) || options.attempts < 0) {
      throw new RangeError('Retry attempts must be a non-negative safe integer');
    }
    // Caller-owned options can be reused or changed while a request is pending.
    const idempotent = (options.idempotent ?? this.options.defaultOptions?.idempotent) === true;
    const retryOptions: Required<RetryOptions> = {
      attempts: options.attempts,
      backoff: options.backoff || this.options.defaultOptions?.backoff || 'exponential',
      initialDelay: options.initialDelay ?? this.options.defaultOptions?.initialDelay ?? 1000,
      maxDelay: options.maxDelay ?? this.options.defaultOptions?.maxDelay ?? 30000,
      jitter: options.jitter ?? this.options.defaultOptions?.jitter ?? 0.1,
      // NB-5: a CUSTOM shouldRetry bypasses the idempotency gate (caller owns the
      // decision); the default gate consults `idempotent` for ambiguous failures.
      shouldRetry:
        options.shouldRetry ||
        this.options.defaultOptions?.shouldRetry ||
        ((error: any, attempt: number) => this.defaultShouldRetry(error, attempt, idempotent)),
      onRetry: options.onRetry || this.options.defaultOptions?.onRetry || (() => {}),
      attemptTimeout: options.attemptTimeout ?? this.options.defaultOptions?.attemptTimeout ?? 0,
      factor: options.factor || this.options.defaultOptions?.factor || 2,
      idempotent,
    };

    const { initialDelay, maxDelay, attemptTimeout } = retryOptions;
    if (![initialDelay, maxDelay, attemptTimeout].every(Number.isFinite) ||
        initialDelay < 0 || maxDelay < 0 || attemptTimeout > 2_147_483_647) {
      throw new RangeError('Invalid retry timer duration');
    }

    // Check circuit breaker
    if (this.circuitBreaker) {
      this.checkCircuitBreaker();
      if (this.circuitBreaker.state === 'open' || this.probeActive) {
        throw new TitanError({
          code: ErrorCode.SERVICE_UNAVAILABLE,
          message: 'Circuit breaker is open',
          details: {
            nextAttemptTime: this.circuitBreaker.nextAttemptTime,
          },
        });
      }
    }

    const revision = this.circuitRevision;
    const probe = this.circuitBreaker?.state === 'half-open';
    if (probe) this.probeActive = true;
    try {
      return await this.attempt(fn, retryOptions, revision);
    } finally {
      if (probe && revision === this.circuitRevision) this.probeActive = false;
    }
  }

  private async attempt<T>(fn: () => Promise<T>, retryOptions: Required<RetryOptions>, revision: number): Promise<T> {
    let lastError: any;
    let delay = retryOptions.initialDelay;

    // attempts = number of retries, so we try initial + retries
    for (let attempt = 0; attempt <= retryOptions.attempts; attempt++) {
      if (revision !== this.circuitRevision) throw lastError;
      let result: T;
      try {
        if (this.options.debug || this.options.logger) {
          const data = { attempt: attempt + 1, maxAttempts: retryOptions.attempts + 1 };
          this.debugLog('Retry attempt', data);
        }

        // Execute with timeout if specified
        result = await this.executeWithTimeout(fn, retryOptions.attemptTimeout);
      } catch (error: any) {
        lastError = error;
        this.stats.totalAttempts++;

        // Check if we should retry
        // Cancellation ends the operation, regardless of idempotency. Do not
        // count a caller stopping work as a failure of the remote service.
        if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
        if (revision !== this.circuitRevision) throw error;
        const shouldRetry = await retryOptions.shouldRetry(error, attempt);
        if (revision !== this.circuitRevision) throw error;

        if (!shouldRetry) {
          if (this.options.debug || this.options.logger) {
            this.debugLog('Error not retryable', { attempt: attempt + 1 });
          }
          this.stats.failedRetries++;
          this.updateCircuitBreakerOnFailure();
          throw error;
        }

        if (attempt < retryOptions.attempts) {
          // Many executions share this manager. A retry window belongs to
          // this response alone, even if shouldRetry awaited another operation.
          const window = this.retryWindow(error);
          const backoff = Math.min(retryOptions.maxDelay, this.addJitter(delay, retryOptions.jitter));
          const actualDelay = Math.max(window, backoff);
          if (window > retryOptions.maxDelay || !Number.isFinite(actualDelay) || actualDelay > 2_147_483_647) {
            // Native timers can turn overflow into a nearly immediate retry.
            this.stats.failedRetries++;
            this.updateCircuitBreakerOnFailure();
            throw error;
          }
          this.stats.delaySum += actualDelay;
          this.stats.delayCount++;
          if (this.options.debug || this.options.logger) {
            this.debugLog('Attempt failed, retrying', { attempt: attempt + 1, delayMs: actualDelay });
          }

          // Call retry callback
          observe(() => retryOptions.onRetry(attempt + 1, error));

          // Emit retry event
          this.notify('retry', {
            attempt: attempt + 1,
            error: error?.message,
            delay: actualDelay,
          });

          // Wait before retry
          await this.delay(actualDelay);

          // Calculate next delay based on backoff strategy (only if not using Retry-After)
          if (!window) {
            delay = this.calculateNextDelay(
              delay,
              retryOptions.backoff,
              retryOptions.factor,
              retryOptions.maxDelay,
              retryOptions.initialDelay
            );
          }
        } else {
          // Max retries exceeded
          this.stats.failedRetries++;
          this.updateCircuitBreakerOnFailure();
          if (this.options.debug || this.options.logger) {
            const data = { attempts: retryOptions.attempts + 1 };
            this.debugLog('Max retry attempts exceeded', data);
          }

          this.notify('retry-exhausted', {
            attempts: retryOptions.attempts + 1,
            error: error?.message,
          });
        }
        continue;
      }

      // A failure in a success observer must never replay a committed call.
      if (revision === this.circuitRevision) this.onCircuitBreakerSuccess();
      if (attempt > 0) {
        this.stats.successfulRetries++;
        this.notify('retry-success', { attempt, delay });
      }
      return result;
    }

    throw lastError;
  }

  /**
   * Execute with timeout
   */
  private async executeWithTimeout<T>(fn: () => Promise<T>, timeout: number): Promise<T> {
    if (!timeout || timeout <= 0) {
      return fn();
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        fn(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new TitanError({
            code: ErrorCode.REQUEST_TIMEOUT,
            message: `Request timeout after ${timeout}ms`,
          })), timeout);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Default retry condition
   */
  private defaultShouldRetry(error: any, attempt: number, idempotent: boolean): boolean {
    // Don't retry on programming errors
    if (error instanceof TypeError || error instanceof ReferenceError) {
      return false;
    }

    if (error == null) return false;
    // The transport status wins over a decoded body code, including one
    // nested in a successful HTTP batch. Only a wire 429 rules out a write.
    const status = error.responseStatus ?? error.status;
    if (status !== undefined) {
      if (status === 429) return true;
      if (status >= 500 || status === 408) return idempotent;
      if (!idempotent || (status >= 400 && status < 500)) return false;
    }

    // NB-5: the connection was never established, so even a write can retry.
    if (error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND' || error.code === 'ENETUNREACH') {
      return true;
    }

    // NB-5: connection established then failed → the request MAY have reached and
    // been processed server-side (AMBIGUOUS). Retry only when idempotent, so a
    // mutation isn't silently double-executed.
    if (error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT') {
      return idempotent;
    }

    // TitanError-based retry logic
    if (error instanceof TitanError) {
      switch (error.code) {
        case ErrorCode.TOO_MANY_REQUESTS:
          // Explicit rate-limit retry invitation — safe regardless of idempotency.
          return true;
        case ErrorCode.INVALID_ARGUMENT:
        case ErrorCode.NOT_FOUND:
        case ErrorCode.UNAUTHORIZED:
        case ErrorCode.FORBIDDEN:
        case ErrorCode.CONFLICT:
          return false;
        case ErrorCode.SERVICE_UNAVAILABLE:
        case ErrorCode.REQUEST_TIMEOUT:
        case ErrorCode.INTERNAL_ERROR:
          // Ambiguous server-side failures — retry only when idempotent (NB-5).
          return idempotent;
        default:
          // Unknown errors are ambiguous — retry once, and only when idempotent.
          return idempotent && attempt < 2;
      }
    }

    // Unknown non-Titan error → ambiguous → retry only when idempotent (NB-5).
    return idempotent;
  }

  private retryWindow(error: any): number {
    const floor = retryDelayFloorMs(error);
    try {
      const headers = error?.headers;
      const raw = headers?.['retry-after'] ?? headers?.['Retry-After'] ?? headers?.get?.('retry-after');
      return Math.max(floor, parseRetryAfterMs(raw) ?? 0);
    } catch {
      return Infinity;
    }
  }

  /**
   * Calculate next delay based on backoff strategy
   */
  private calculateNextDelay(
    currentDelay: number,
    backoff: 'exponential' | 'linear' | 'constant',
    factor: number,
    maxDelay: number,
    initialDelay: number
  ): number {
    let nextDelay: number;

    switch (backoff) {
      case 'exponential':
        nextDelay = currentDelay * factor;
        break;
      case 'linear':
        nextDelay = currentDelay + initialDelay;
        break;
      case 'constant':
        nextDelay = currentDelay;
        break;
      default:
        nextDelay = currentDelay * 2;
    }

    return Math.min(nextDelay, maxDelay);
  }

  /**
   * Add jitter to delay (unified formula; symmetric ±jitterFactor, rounded).
   */
  private addJitter(delay: number, jitterFactor: number): number {
    if (jitterFactor <= 0) {
      return delay;
    }
    const jitterAmount = delay * jitterFactor;
    const jittered = delay + (Math.random() * 2 - 1) * jitterAmount;
    return Math.max(0, Math.round(jittered));
  }

  private debugLog(message: string, data: object = {}): void {
    const { logger, debug } = this.options;
    if (logger) observe(() => logger.debug(data, message));
    else if (debug) observe(() => console.log(message, data));
  }

  // Run listeners synchronously with their original context, but isolate
  // each one so an error cannot silence the remaining observers.
  private notify(event: string, ...args: unknown[]): void {
    for (const { fn, context, once } of this.deliveryListeners(event)) {
      if (once) this.removeListener(event, fn);
      observe(() => fn.apply(context, args));
    }
  }

  private advanceCircuit(): void {
    this.probeActive = false;
    this.circuitRevision++;
  }

  /**
   * Delay execution
   */
  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Check circuit breaker state
   */
  private checkCircuitBreaker(): void {
    if (!this.circuitBreaker) return;

    const now = Date.now();

    // Check if we should transition from open to half-open
    if (this.circuitBreaker.state === 'open' && now >= this.circuitBreaker.nextAttemptTime) {
      this.circuitBreaker.state = 'half-open';
      this.circuitBreaker.successes = 0;
      this.notify('circuit-breaker-half-open');
      if (this.options.debug || this.options.logger) {
        this.debugLog('CircuitBreaker transitioned to HALF-OPEN');
      }
    }
  }

  /**
   * Update circuit breaker on success
   */
  private onCircuitBreakerSuccess(): void {
    if (!this.circuitBreaker) return;

    if (this.circuitBreaker.state === 'half-open') {
      this.circuitBreaker.successes++;

      const threshold = this.circuitBreaker.options.successThreshold || 3;
      if (this.circuitBreaker.successes >= threshold) {
        this.advanceCircuit();
        this.circuitBreaker.state = 'closed';
        this.circuitBreaker.failureTimes.length = 0;
        this.circuitBreaker.nextFailure = 0;
        this.circuitBreaker.successes = 0;
        this.notify('circuit-breaker-closed');
        if (this.options.debug || this.options.logger) {
          this.debugLog('CircuitBreaker transitioned to CLOSED');
        }
      }
    }
  }

  /**
   * Update circuit breaker on failure
   */
  private updateCircuitBreakerOnFailure(): void {
    const circuit = this.circuitBreaker;
    if (!circuit || circuit.state === 'open') return;

    const now = Date.now();
    const { threshold, windowTime, cooldownTime } = circuit.options;
    const probe = circuit.state === 'half-open';
    if (!probe) {
      // The most recent threshold failures fit in this rolling window iff
      // the oldest one is still in it. Count at settlement, even for requests
      // which started inside the window but ran longer than windowTime.
      if (!Number.isFinite(threshold)) return;
      const size = Math.max(1, Math.ceil(threshold));
      circuit.failureTimes[circuit.nextFailure] = now;
      circuit.nextFailure = (circuit.nextFailure + 1) % size;
      const oldest = circuit.failureTimes[circuit.nextFailure];
      if (oldest === undefined || now - oldest > windowTime) return;
    }

    this.advanceCircuit();
    circuit.state = 'open';
    circuit.nextAttemptTime = now + cooldownTime;
    this.notify('circuit-breaker-open', { nextAttemptTime: circuit.nextAttemptTime });
    this.debugLog(probe ? 'CircuitBreaker transitioned back to OPEN from HALF-OPEN' : 'CircuitBreaker transitioned to OPEN');
  }

  /**
   * Get retry statistics
   */
  getStats(): RetryStats {
    const avgRetryDelay = this.stats.delayCount ? this.stats.delaySum / this.stats.delayCount : 0;

    return {
      totalAttempts: this.stats.totalAttempts,
      successfulRetries: this.stats.successfulRetries,
      failedRetries: this.stats.failedRetries,
      avgRetryDelay,
      circuitState: this.circuitBreaker?.state,
    };
  }

  /**
   * Reset statistics
   */
  resetStats(): void {
    this.stats = {
      totalAttempts: 0,
      successfulRetries: 0,
      failedRetries: 0,
      delaySum: 0,
      delayCount: 0,
    };

    if (this.circuitBreaker) {
      this.advanceCircuit();
      this.circuitBreaker.state = 'closed';
      this.circuitBreaker.failureTimes.length = 0;
      this.circuitBreaker.nextFailure = 0;
      this.circuitBreaker.successes = 0;
      this.circuitBreaker.nextAttemptTime = 0;
    }

    this.notify('stats-reset');
  }

  /**
   * Get circuit breaker state
   */
  getCircuitBreakerState(): 'closed' | 'open' | 'half-open' | undefined {
    return this.circuitBreaker?.state;
  }

  /**
   * Manually trip the circuit breaker
   */
  tripCircuitBreaker(): void {
    if (!this.circuitBreaker) return;

    this.advanceCircuit();
    this.circuitBreaker.state = 'open';
    this.circuitBreaker.nextAttemptTime = Date.now() + this.circuitBreaker.options.cooldownTime;
    this.notify('circuit-breaker-tripped');
    this.debugLog('CircuitBreaker manually tripped to OPEN');
  }

  /**
   * Manually reset the circuit breaker
   */
  resetCircuitBreaker(): void {
    if (!this.circuitBreaker) return;

    this.advanceCircuit();
    this.circuitBreaker.state = 'closed';
    this.circuitBreaker.failureTimes.length = 0;
    this.circuitBreaker.nextFailure = 0;
    this.circuitBreaker.successes = 0;
    this.circuitBreaker.nextAttemptTime = 0;
    this.notify('circuit-breaker-reset');
    this.debugLog('CircuitBreaker manually reset to CLOSED');
  }
}
