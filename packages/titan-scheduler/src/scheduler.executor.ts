/**
 * Scheduler Executor
 *
 * Handles job execution with retry, timeout, and error handling
 */

import { setTimeout as wait } from 'node:timers/promises';
import { EventEmitter } from '@omnitron-dev/eventemitter';
import { Inject, Optional, Injectable } from '@omnitron-dev/titan/decorators';
import { Errors, TitanError, ErrorCode } from '@omnitron-dev/titan/errors';
import { computeBackoff } from '@omnitron-dev/titan/utils';

import { ObserverBudget } from './observer-budget.js';
import { SCHEDULER_EVENTS, SCHEDULER_CONFIG_TOKEN, SCHEDULER_LISTENERS_TOKEN } from './scheduler.constants.js';

import type {
  IJobListener,
  IScheduledJob,
  IRetryOptions,
  ISchedulerConfig,
  IJobExecutionResult,
  IJobExecutionContext,
} from './scheduler.interfaces.js';

/** Did this failure come from cancelJob()/cancelAllJobs() rather than the job itself? */
export function isCancellation(error: unknown): boolean {
  return (
    error instanceof TitanError &&
    (error.details as { cancelled?: boolean } | undefined)?.cancelled === true
  );
}

/** Internal ownership of a timer fire. Explicit triggers have no schedule. */
export interface ScheduledFire {
  readonly handle: unknown;
  phase: 'waiting' | 'running' | 'retry';
  retired: boolean;
}

/**
 * Executes scheduled jobs with advanced features
 */
@Injectable()
export class SchedulerExecutor {
  /**
   * In-flight executions, keyed by execution id.
   *
   * Carries the job alongside its controller so `cancelJob`/`cancelAllJobs`
   * can tell listeners WHICH job was cancelled. Storing only the controller is
   * why `IJobListener.onJobCancelled` — declared, exported and documented —
   * was never invoked: cancellation aborted the signal and returned, and an
   * audit listener implementing the hook silently recorded nothing.
   */
  private runningJobs = new Map<string, {
    controller: AbortController;
    job: IScheduledJob;
    fire?: ScheduledFire;
  }>();

  /** Reserve a protected name across queueing, retries and handler settlement. */
  private readonly runningJobNames = new Map<string, string>();
  /** A detached handler still owns its slot after its caller has timed out or cancelled. */
  private readonly activeHandlers = new Map<string, 'running' | 'detached'>();
  private readonly jobQueue = new Map<string, {
    job: IScheduledJob;
    context: IJobExecutionContext;
    resolve: (result: IJobExecutionResult) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private eventEmitter = new EventEmitter();
  private concurrentJobs = 0;
  private readonly observers: ObserverBudget;

  constructor(
    @Optional() @Inject(SCHEDULER_CONFIG_TOKEN) private readonly config?: ISchedulerConfig,
    @Optional() @Inject(SCHEDULER_LISTENERS_TOKEN) private readonly listeners?: IJobListener[]
  ) {
    this.observers = new ObserverBudget(config);
  }

  /** Lifecycle callbacks still pending, including those whose wait has expired. */
  getPendingObserverCount(): number {
    return this.observers.pending;
  }

  hasExclusiveExecution(name: string): boolean {
    return this.runningJobNames.has(name);
  }

  /**
   * Execute a job
   */
  async executeJob(
    job: IScheduledJob,
    context?: Partial<IJobExecutionContext>,
    fire?: ScheduledFire
  ): Promise<IJobExecutionResult> {
    const executionId = this.generateExecutionId();
    if (this.hasExclusiveExecution(job.name)) {
      return this.createResult(job.id, executionId, 'cancelled', undefined,
        Errors.conflict('Job execution already in progress', { jobId: job.id }), 0);
    }
    if (job.options.preventOverlap) this.runningJobNames.set(job.name, executionId);
    const abortController = new AbortController();

    const fullContext: IJobExecutionContext = {
      jobId: job.id,
      jobName: job.name,
      executionId,
      timestamp: new Date(),
      attempt: context?.attempt || 1,
      metadata: { ...job.options.metadata, ...context?.metadata },
      previousResult: job.lastResult,
      signal: abortController.signal,
    };

    // Store abort controller for cancellation
    this.runningJobs.set(executionId, { controller: abortController, job, fire });

    try {
      return await this.runAttempt(job, fullContext);
    } finally {
      this.runningJobs.delete(executionId);
      this.releaseSettledName(job.name, executionId);
    }
  }

  private releaseSettledName(name: string, executionId: string): void {
    if (this.runningJobNames.get(name) === executionId &&
        !this.runningJobs.has(executionId) && !this.activeHandlers.has(executionId)) {
      this.runningJobNames.delete(name);
    }
  }

  private async runAttempt(job: IScheduledJob, fullContext: IJobExecutionContext): Promise<IJobExecutionResult> {
    const { executionId } = fullContext;
    const signal = fullContext.signal!;
    if (signal.aborted) return this.cancelledResult(job, fullContext);
    if (this.concurrentJobs >= (this.config?.maxConcurrent ?? 10)) {
      if (this.jobQueue.size >= (this.config?.queueSize ?? 100)) {
        throw Errors.conflict('Scheduler queue is full', { jobId: job.id });
      }
      return this.queueJob(job, fullContext);
    }
    this.concurrentJobs++;

    try {
      // Emit start event
      // An observer may outlive its deadline. Keep ownership fields private.
      await this.notifyJobStart(job, { ...fullContext });

      // Check if job is disabled
      if (signal.aborted) return this.cancelledResult(job, fullContext);
      if (job.options.disabled) {
        return this.createResult(job.id, executionId, 'cancelled', undefined, undefined, 0);
      }

      // Execute with timeout
      const startTime = Date.now();
      const timeout = job.options.timeout || this.config?.shutdownTimeout || 30000;
      const handler = new AbortController();
      // Only the handler can close this attempt's retry window. Keep the
      // decision out of mutable context fields and observer snapshots.
      let replayAllowed = true;
      const attempt = { ...fullContext, executionId, signal: handler.signal };
      // Keep payloads built with object spread or structuredClone transferable.
      Object.defineProperty(attempt, 'preventRetry', {
        configurable: true,
        value() { replayAllowed = false; },
      });

      // Only the attempt can trigger a retry. Observer failures must never
      // replay a successfully completed effect.
      let result: unknown;
      try {
        const fire = this.runningJobs.get(executionId)?.fire;
        if (fire) fire.phase = 'running';
        result = await this.executeWithTimeout(job, attempt, timeout, signal, handler);
      } catch (error: any) {
        return this.handleJobFailure(job, fullContext, error, executionId, replayAllowed && !handler.signal.aborted);
      }

      const duration = Date.now() - startTime;

      // Create execution result
      const executionResult = this.createResult(
        job.id,
        executionId,
        'success',
        result,
        undefined,
        duration,
        fullContext.attempt
      );

      // Notify success
      await this.notifyJobComplete(job, { ...executionResult }, signal);

      return executionResult;
    } finally {
      // The first side to finish hands the slot to the other side. Do not
      // keep the caller waiting for a handler that ignores cancellation.
      if (this.activeHandlers.has(executionId)) this.activeHandlers.set(executionId, 'detached');
      else this.releaseSlot();
    }
  }

  private releaseSlot(): void {
    this.concurrentJobs--;
    this.processQueue();
  }

  /**
   * Execute job with timeout
   */
  private async executeWithTimeout(
    job: IScheduledJob,
    context: IJobExecutionContext,
    timeout: number,
    signal: AbortSignal,
    handler: AbortController
  ): Promise<any> {
    // The handler can mutate its context. Keep the original slot key.
    const { executionId } = context;
    return new Promise((resolve, reject) => {
      let completed = false;

      // Setup timeout
      const timeoutId = setTimeout(() => {
        if (!completed) {
          completed = true;
          signal.removeEventListener('abort', onAbort);
          const error = Errors.timeout('scheduled job: ' + job.name + ' (' + job.id + ')', timeout);
          reject(error);
          // Interrupt just this handler. A deadline is not an operator cancellation.
          handler.abort(error);
        }
      }, timeout);

      const onAbort = () => {
        if (completed) return;
        completed = true;
        clearTimeout(timeoutId);
        reject(
          new TitanError({
            code: ErrorCode.INTERNAL_ERROR,
            message: 'Job execution cancelled',
            details: { jobId: job.id, cancelled: true },
          })
        );
        handler.abort(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });

      this.activeHandlers.set(executionId, 'running');
      const executeAsync = async () => {
        try {
          const instance = job.target;
          const method = instance[job.method];

          if (!method) {
            throw Errors.notFound(`Method ${job.method}`, 'target');
          }

          // Call the method with context
          const result = await method.call(instance, context);

          if (!completed) {
            completed = true;
            clearTimeout(timeoutId);
            resolve(result);
          }
        } catch (error) {
          if (!completed) {
            completed = true;
            clearTimeout(timeoutId);
            reject(error);
          }
        } finally {
          signal.removeEventListener('abort', onAbort);
          const detached = this.activeHandlers.get(executionId) === 'detached';
          this.activeHandlers.delete(executionId);
          this.releaseSettledName(job.name, executionId);
          if (detached) this.releaseSlot();
        }
      };

      void executeAsync();
    });
  }

  /**
   * Handle job failure with retry
   */
  private async handleJobFailure(
    job: IScheduledJob,
    context: IJobExecutionContext,
    error: Error,
    executionId: string,
    replayAllowed: boolean
  ): Promise<IJobExecutionResult> {
    const retryOptions = job.options.retry || this.config?.retry;

    // A cancelled job is terminal — never retry it.
    //
    // cancelJob()/cancelAllJobs() abort the signal, executeWithTimeout rejects,
    // and this handler used to treat that like any other failure: it waited the
    // backoff and called executeJob() again with a FRESH AbortController that
    // nobody had aborted. With retries configured (the default is 3) cancelling
    // a job therefore restarted it, and the operator who asked for it to stop
    // watched it succeed.
    if (isCancellation(error)) {
      return this.createResult(job.id, executionId, 'failure', undefined, error, 0, context.attempt);
    }

    // Even a handler that promptly honours the deadline may have committed an effect.
    const fire = this.runningJobs.get(executionId)?.fire;
    if (retryOptions && replayAllowed && !fire?.retired && !this.activeHandlers.has(executionId) &&
        context.attempt < (retryOptions.maxAttempts || 3)) {
      const shouldRetry = !retryOptions.retryIf || retryOptions.retryIf(error);

      if (shouldRetry && !fire?.retired) {
        if (fire) fire.phase = 'retry';
        // Calculate retry delay
        const delay = this.calculateRetryDelay(retryOptions, context.attempt);

        // Notify retry
        await this.notifyJobRetry(job, context.attempt, error, context.signal);

        // Wait before retry
        try {
          await wait(delay, undefined, { signal: context.signal });
        } catch (cause) {
          if (context.signal?.aborted) return this.cancelledResult(job, context);
          throw cause;
        }

        // Retry execution
        return this.runAttempt(job, {
          ...context,
          executionId,
          attempt: context.attempt + 1,
        });
      }
    }

    // Max retries exceeded or retry not enabled
    const duration = Date.now() - context.timestamp.getTime();
    const executionResult = this.createResult(
      job.id,
      executionId,
      'failure',
      undefined,
      error,
      duration,
      context.attempt
    );

    await this.notifyJobError(job, error, { ...context });

    return executionResult;
  }

  /**
   * Calculate retry delay
   */
  private calculateRetryDelay(retryOptions: IRetryOptions, attempt: number): number {
    // Delegate to the shared `computeBackoff` helper. The local
    // `attempt` is 1-indexed (1 = first retry); the helper is
    // 0-indexed, so subtract 1. This preserves the prior
    // semantic exactly while dropping the third hand-rolled
    // Math.pow / Math.min combo.
    return computeBackoff({
      attempt: attempt - 1,
      baseMs: retryOptions.delay || 1000,
      maxMs: retryOptions.maxDelay || 30000,
      factor: retryOptions.backoff || 2,
    });
  }

  /**
   * Queue a job for later execution
   */
  private queueJob(job: IScheduledJob, context: IJobExecutionContext): Promise<IJobExecutionResult> {
    return new Promise((resolve, reject) => {
      const { executionId } = context;
      const queueTimeout = this.config?.queueTimeout || 60000;
      const timer = setTimeout(() => {
        // Retries share executionId. This timer belongs only to this wait.
        if (this.jobQueue.get(executionId)?.timer !== timer) return;
        this.jobQueue.delete(executionId);
        reject(Errors.timeout(`Queued job: ${job.name} (${job.id})`, queueTimeout));
      }, queueTimeout);

      this.jobQueue.set(executionId, {
        job,
        context: { ...context, metadata: { ...context.metadata, queued: true } },
        resolve,
        reject,
        timer,
      });
    });
  }

  private takeQueued(executionId: string) {
    const item = this.jobQueue.get(executionId);
    if (item) {
      this.jobQueue.delete(executionId);
      clearTimeout(item.timer);
    }
    return item;
  }

  private processQueue(): void {
    for (const [id, next] of this.jobQueue) {
      if (this.concurrentJobs >= (this.config?.maxConcurrent ?? 10)) break;
      this.takeQueued(id);
      void this.runAttempt(next.job, next.context).then(next.resolve, next.reject);
    }
  }

  private cancelledResult(job: IScheduledJob, context: IJobExecutionContext) {
    const error = new TitanError({ code: ErrorCode.INTERNAL_ERROR, message: 'Job execution cancelled',
      details: { jobId: job.id, cancelled: true } });
    return this.createResult(job.id, context.executionId, 'failure', undefined, error, 0, context.attempt);
  }

  /** Withdraw pending attempts, leaving a handler that already started in possession of its slot. */
  retireSchedule(job: IScheduledJob, handle: unknown): void {
    for (const [id, entry] of this.runningJobs) {
      const { fire } = entry;
      if (entry.job !== job || !fire || fire.handle !== handle || fire.retired) continue;
      fire.retired = true;
      if (fire.phase === 'running') continue;
      this.cancelJob(id, 'schedule retired');
    }
  }

  /**
   * Cancel a running job
   */
  cancelJob(executionId: string, reason?: string): boolean {
    const entry = this.runningJobs.get(executionId);
    if (entry) {
      const queued = this.takeQueued(executionId);
      if (queued) queued.resolve(this.cancelledResult(entry.job, queued.context));
      this.runningJobs.delete(executionId);
      // An abort listener may immediately rearm a pending, retired fire.
      if (entry.fire?.retired && entry.fire.phase !== 'running') {
        this.releaseSettledName(entry.job.name, executionId);
      }
      entry.controller.abort();
      void this.notifyJobCancelled(entry.job, reason);
      return true;
    }
    return false;
  }

  /**
   * Cancel all running jobs
   */
  cancelAllJobs(reason?: string): void {
    for (const executionId of this.runningJobs.keys()) this.cancelJob(executionId, reason);
  }

  /**
   * Get running job count
   */
  getRunningJobCount(): number {
    return this.runningJobs.size;
  }

  /**
   * Get queued job count
   */
  getQueuedJobCount(): number {
    return this.jobQueue.size;
  }

  /**
   * Clear job queue
   */
  clearQueue(): void {
    // Reject all pending queued jobs
    const cancelledError = new TitanError({
      code: ErrorCode.INTERNAL_ERROR,
      message: 'Job queue cleared',
      details: { reason: 'Queue was cleared manually' },
    });

    for (const queuedJob of this.jobQueue.values()) {
      clearTimeout(queuedJob.timer);
      queuedJob.reject(cancelledError);
    }

    this.jobQueue.clear();
  }

  /**
   * Generate execution ID
   */
  private generateExecutionId(): string {
    return `exec_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Create execution result
   */
  private createResult(
    jobId: string,
    executionId: string,
    status: 'success' | 'failure' | 'cancelled',
    result?: any,
    error?: Error,
    duration: number = 0,
    attempt?: number
  ): IJobExecutionResult {
    return {
      jobId,
      executionId,
      status,
      result,
      error,
      duration,
      timestamp: new Date(),
      attempt,
    };
  }

  /** Includes handlers that have received cancellation but are still unwinding. */
  getActiveHandlerCount(): number {
    return this.activeHandlers.size;
  }

  /** Preserve synchronous delivery without awaiting promises returned by event subscribers. */
  private notifySubscribers(event: string, data: unknown): void {
    if (!this.eventEmitter.listenerCount(event)) return;
    for (const subscriber of this.eventEmitter.listeners(event)) {
      try {
        const pending = subscriber.call(this.eventEmitter, data);
        if (pending != null && typeof pending.then === 'function') {
          void Promise.resolve(pending).catch(() => this.observerFailed(event, 'subscriber'));
        }
      } catch {
        this.observerFailed(event, 'subscriber');
      }
    }
  }

  private observerFailed(event: string, source: 'subscriber' | 'listener' | 'onSuccess'): void {
    // Never recurse if a diagnostic subscriber fails. Send no payload or exception details.
    if (event !== SCHEDULER_EVENTS.SCHEDULER_ERROR) {
      this.notifySubscribers(SCHEDULER_EVENTS.SCHEDULER_ERROR, { scope: 'job-observer', event, source });
    }
  }

  /** An exhausted phase skips the rest of its observers. A rejected observer
   * reports a diagnostic but leaves the remaining budget to its peers. */
  private async notifyObservers(
    event: string,
    hook: keyof IJobListener,
    invoke: (listener: IJobListener) => void | Promise<void>,
    signal?: AbortSignal,
    last?: { source: 'onSuccess' | 'onError'; invoke: () => void | Promise<void>; failed?: (cause: unknown) => void }
  ): Promise<void> {
    if (!this.listeners?.length && !last) return;
    const deadline = performance.now() + this.observers.timeout;
    const deliver = async (source: 'listener' | 'onSuccess' | 'onError', callback: () => void | Promise<void>) => {
      const outcome = await this.observers.invoke(callback, deadline, signal);
      if (outcome === 'done') return true;
      if (typeof outcome === 'object') {
        if (source === 'onError') last?.failed?.(outcome.error);
        else this.observerFailed(event, source);
        return true;
      }
      if (outcome !== 'cancelled') {
        this.notifySubscribers(SCHEDULER_EVENTS.SCHEDULER_ERROR, {
          scope: 'job-observer', event, source, reason: outcome,
        });
      }
      return false;
    };
    for (const listener of this.listeners ?? []) {
      // Accessors run inside the protected call, just like the method itself.
      if (hook in listener && !(await deliver('listener', () => invoke(listener)))) return;
    }
    if (last) await deliver(last.source, last.invoke);
  }

  private notifyJobStart(job: IScheduledJob, context: IJobExecutionContext): Promise<void> {
    const event = SCHEDULER_EVENTS.JOB_STARTED;
    this.notifySubscribers(event, { job, context });
    return this.notifyObservers(event, 'onJobStart', l => l.onJobStart?.(job, context), context.signal);
  }

  private notifyJobComplete(job: IScheduledJob, result: IJobExecutionResult, signal: AbortSignal): Promise<void> {
    const event = SCHEDULER_EVENTS.JOB_COMPLETED;
    this.notifySubscribers(event, { job, result });
    return this.notifyObservers(event, 'onJobComplete', l => l.onJobComplete?.(job, result), signal,
      'onSuccess' in job.options ? { source: 'onSuccess', invoke: () => job.options.onSuccess?.(result.result) } : undefined);
  }

  private notifyJobError(job: IScheduledJob, error: Error, context: IJobExecutionContext): Promise<void> {
    const event = SCHEDULER_EVENTS.JOB_FAILED;
    this.notifySubscribers(event, { job, error, context });
    return this.notifyObservers(event, 'onJobError', l => l.onJobError?.(job, error, context), context.signal,
      'onError' in job.options ? {
        source: 'onError',
        invoke: () => job.options.onError?.(error),
        // Preserve the existing explicit error-handler diagnostic contract.
        failed: handlerError => this.notifySubscribers(SCHEDULER_EVENTS.SCHEDULER_ERROR, {
          scope: 'onError-handler',
          jobId: job.id,
          jobName: job.name,
          executionId: context.executionId,
          originalError: error,
          handlerError,
        }),
      } : undefined);
  }

  private notifyJobRetry(job: IScheduledJob, attempt: number, error: Error, signal?: AbortSignal): Promise<void> {
    const event = SCHEDULER_EVENTS.JOB_RETRYING;
    this.notifySubscribers(event, { job, attempt, error });
    return this.notifyObservers(event, 'onJobRetry', l => l.onJobRetry?.(job, attempt, error), signal);
  }

  private notifyJobCancelled(job: IScheduledJob, reason?: string): Promise<void> {
    const event = SCHEDULER_EVENTS.JOB_CANCELLED;
    this.notifySubscribers(event, { job, reason });
    // The originating signal has already aborted. Give this phase its own budget.
    return this.notifyObservers(event, 'onJobCancelled', l => l.onJobCancelled?.(job, reason));
  }

  /**
   * Subscribe to executor events
   */
  on(event: string, handler: (...args: any[]) => void): void {
    this.eventEmitter.on(event, handler);
  }

  /**
   * Unsubscribe from executor events
   */
  off(event: string, handler: (...args: any[]) => void): void {
    this.eventEmitter.off(event, handler);
  }

  /**
   * Emit an event
   */
  emit(event: string, data?: any): void {
    this.eventEmitter.emit(event, data);
  }
}
