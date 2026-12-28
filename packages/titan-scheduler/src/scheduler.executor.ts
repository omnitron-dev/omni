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
function isCancellation(error: unknown): boolean {
  return (
    error instanceof TitanError &&
    (error.details as { cancelled?: boolean } | undefined)?.cancelled === true
  );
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
  private runningJobs: Map<string, { controller: AbortController; job: IScheduledJob }> = new Map();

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

  constructor(
    @Optional() @Inject(SCHEDULER_CONFIG_TOKEN) private readonly config?: ISchedulerConfig,
    @Optional() @Inject(SCHEDULER_LISTENERS_TOKEN) private readonly listeners?: IJobListener[]
  ) {}

  hasExclusiveExecution(name: string): boolean {
    return this.runningJobNames.has(name);
  }

  /**
   * Execute a job
   */
  async executeJob(job: IScheduledJob, context?: Partial<IJobExecutionContext>): Promise<IJobExecutionResult> {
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
    this.runningJobs.set(executionId, { controller: abortController, job });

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
      await this.notifyJobStart(job, fullContext);

      // Check if job is disabled
      if (signal.aborted) return this.cancelledResult(job, fullContext);
      if (job.options.disabled) {
        return this.createResult(job.id, executionId, 'cancelled', undefined, undefined, 0);
      }

      // Execute with timeout
      const startTime = Date.now();
      const timeout = job.options.timeout || this.config?.shutdownTimeout || 30000;
      const handler = new AbortController();
      const attempt = { ...fullContext, executionId, signal: handler.signal };

      // Only the attempt can trigger a retry. Observer failures must never
      // replay a successfully completed effect.
      let result: unknown;
      try {
        result = await this.executeWithTimeout(job, attempt, timeout, signal, handler);
      } catch (error: any) {
        return this.handleJobFailure(job, fullContext, error, executionId, handler.signal.aborted);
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
      await this.notifyJobComplete(job, executionResult);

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
    interrupted: boolean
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
    if (retryOptions && !interrupted && !this.activeHandlers.has(executionId) &&
        context.attempt < (retryOptions.maxAttempts || 3)) {
      const shouldRetry = !retryOptions.retryIf || retryOptions.retryIf(error);

      if (shouldRetry) {
        // Calculate retry delay
        const delay = this.calculateRetryDelay(retryOptions, context.attempt);

        // Notify retry
        await this.notifyJobRetry(job, context.attempt, error);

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

    // Notify failure
    await this.notifyJobError(job, error, context);

    // Call error handler if provided. The handler itself may
    // throw — pre-fix that was swallowed silently with a comment
    // ("Error in job error handler") that meant the bug NEVER
    // surfaced. Now we route handler failures through
    // `scheduler:error` so subscribers (including the
    // scheduler service's own logger) see both errors with full
    // context: the original failure the handler was reacting to,
    // and the secondary failure the handler itself caused.
    if (job.options.onError) {
      try {
        await job.options.onError(error);
      } catch (handlerError) {
        this.notifySubscribers(SCHEDULER_EVENTS.SCHEDULER_ERROR, {
          scope: 'onError-handler',
          jobId: job.id,
          jobName: job.name,
          executionId,
          originalError: error,
          handlerError,
        });
      }
    }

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

  /**
   * Cancel a running job
   */
  cancelJob(executionId: string, reason?: string): boolean {
    const entry = this.runningJobs.get(executionId);
    if (entry) {
      entry.controller.abort();
      const queued = this.takeQueued(executionId);
      if (queued) queued.resolve(this.cancelledResult(entry.job, queued.context));
      this.runningJobs.delete(executionId);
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

  /**
   * Notify job start
   */
  private async notifyJobStart(job: IScheduledJob, context: IJobExecutionContext): Promise<void> {
    this.notifySubscribers(SCHEDULER_EVENTS.JOB_STARTED, { job, context });

    if (this.listeners) {
      for (const listener of this.listeners) {
        try {
          if (listener.onJobStart) await listener.onJobStart(job, context);
        } catch {
          this.observerFailed(SCHEDULER_EVENTS.JOB_STARTED, 'listener');
        }
      }
    }
  }

  /**
   * Notify job complete
   */
  private async notifyJobComplete(job: IScheduledJob, result: IJobExecutionResult): Promise<void> {
    this.notifySubscribers(SCHEDULER_EVENTS.JOB_COMPLETED, { job, result });

    if (this.listeners) {
      for (const listener of this.listeners) {
        try {
          if (listener.onJobComplete) await listener.onJobComplete(job, result);
        } catch {
          this.observerFailed(SCHEDULER_EVENTS.JOB_COMPLETED, 'listener');
        }
      }
    }

    try {
      if (job.options.onSuccess) await job.options.onSuccess(result.result);
    } catch {
      this.observerFailed(SCHEDULER_EVENTS.JOB_COMPLETED, 'onSuccess');
    }
  }

  /**
   * Notify job error
   */
  private async notifyJobError(job: IScheduledJob, error: Error, context: IJobExecutionContext): Promise<void> {
    this.notifySubscribers(SCHEDULER_EVENTS.JOB_FAILED, { job, error, context });

    if (this.listeners) {
      for (const listener of this.listeners) {
        try {
          if (listener.onJobError) await listener.onJobError(job, error, context);
        } catch {
          this.observerFailed(SCHEDULER_EVENTS.JOB_FAILED, 'listener');
        }
      }
    }
  }

  /**
   * Notify job retry
   */
  private async notifyJobRetry(job: IScheduledJob, attempt: number, error: Error): Promise<void> {
    this.notifySubscribers(SCHEDULER_EVENTS.JOB_RETRYING, { job, attempt, error });

    if (this.listeners) {
      for (const listener of this.listeners) {
        try {
          if (listener.onJobRetry) await listener.onJobRetry(job, attempt, error);
        } catch {
          this.observerFailed(SCHEDULER_EVENTS.JOB_RETRYING, 'listener');
        }
      }
    }
  }

  /**
   * Notify job cancelled.
   *
   * `SCHEDULER_EVENTS.JOB_CANCELLED` and `IJobListener.onJobCancelled` both
   * existed and neither was ever reached: `cancelJob`/`cancelAllJobs` aborted
   * the signal and returned. So a subscriber to the event saw nothing, and a
   * listener implementing the hook — the shape the docs give for audit
   * trails — recorded every cancellation as silence.
   */
  private async notifyJobCancelled(job: IScheduledJob, reason?: string): Promise<void> {
    this.notifySubscribers(SCHEDULER_EVENTS.JOB_CANCELLED, { job, reason });

    if (this.listeners) {
      for (const listener of this.listeners) {
        try {
          if (listener.onJobCancelled) await listener.onJobCancelled(job, reason);
        } catch {
          this.observerFailed(SCHEDULER_EVENTS.JOB_CANCELLED, 'listener');
        }
      }
    }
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
