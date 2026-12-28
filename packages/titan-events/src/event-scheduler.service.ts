/**
 * Event Scheduler Service
 *
 * Schedules events for delayed or recurring emission
 */

import { EnhancedEventEmitter } from '@omnitron-dev/eventemitter';
import { Inject, Injectable, Optional } from '@omnitron-dev/titan/decorators';
import { Errors } from '@omnitron-dev/titan/errors';
import * as cron from 'node-cron';

import { EVENT_EMITTER_TOKEN, LOGGER_TOKEN } from './tokens.js';

import type { IEventSchedulerJob } from './types.js';
import type { ILogger } from '@omnitron-dev/titan/module/logger';

/**
 * Service for scheduling events
 */
@Injectable()
export class EventSchedulerService {
  private jobs: Map<string, IEventSchedulerJob> = new Map();
  // Several cron occurrences may be waiting to retry under the same owner.
  private timers = new Map<string, Set<NodeJS.Timeout>>();
  private intervals: Map<string, NodeJS.Timeout> = new Map();
  /** Real node-cron tasks for recurring (cron) jobs (EV-1). */
  private cronTasks: Map<string, cron.ScheduledTask> = new Map();
  private jobIdCounter = 0;
  private initialized = false;
  private destroyed = false;
  private logger: ILogger | null = null;

  constructor(
    @Inject(EVENT_EMITTER_TOKEN) private readonly emitter: EnhancedEventEmitter,
    @Optional() @Inject(LOGGER_TOKEN) logger?: ILogger | null
  ) {
    // EV-2: wire the logger so this service's error/warn logging is not dead.
    this.logger = logger ?? null;
  }

  /**
   * Initialize the service
   */
  async onInit(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    this.logger?.info('EventSchedulerService initialized');
  }

  /**
   * Destroy the service
   */
  async onDestroy(): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;

    // Clean up all timers and intervals
    this.dispose();

    this.logger?.info('EventSchedulerService destroyed');
  }

  /**
   * Get health status
   */
  async health(): Promise<{ status: 'healthy' | 'degraded' | 'unhealthy'; details?: any }> {
    const stats = this.getStatistics();

    return {
      status: this.initialized && !this.destroyed ? 'healthy' : 'unhealthy',
      details: {
        initialized: this.initialized,
        destroyed: this.destroyed,
        totalJobs: stats.total,
        pendingJobs: stats.pending,
        runningJobs: stats.running,
        completedJobs: stats.completed,
        failedJobs: stats.failed,
        activeTimers: Array.from(this.timers.values()).reduce((count, timers) => count + timers.size, 0),
        activeIntervals: this.intervals.size,
      },
    };
  }

  /**
   * Schedule an event (alias for scheduleEvent)
   */
  schedule(event: string, data: any, delay: number): string {
    return this.scheduleEvent(event, data, { delay });
  }

  /**
   * Cancel a scheduled job (alias for cancelJob)
   */
  cancel(jobId: string): boolean {
    return this.cancelJob(jobId);
  }

  /**
   * Get scheduled jobs (first implementation)
   */
  getScheduledJobs(filter?: { status?: IEventSchedulerJob['status']; event?: string }): IEventSchedulerJob[] {
    let jobs = Array.from(this.jobs.values());

    if (filter?.status) {
      jobs = jobs.filter((j) => j.status === filter.status);
    }

    if (filter?.event) {
      jobs = jobs.filter((j) => j.event === filter.event);
    }

    return jobs;
  }

  /**
   * Schedule an event for later emission
   */
  scheduleEvent(event: string, data: any, delay: number): string;
  scheduleEvent(
    event: string,
    data: any,
    options: {
      delay?: number;
      at?: Date;
      cron?: string;
      retry?: {
        attempts: number;
        delay: number;
      };
    }
  ): string;
  scheduleEvent(
    event: string,
    data: any,
    delayOrOptions:
      | number
      | {
          delay?: number;
          at?: Date;
          cron?: string;
          retry?: {
            attempts: number;
            delay: number;
          };
        }
  ): string {
    if (this.destroyed) throw Errors.badRequest('Event scheduler has been destroyed');
    const options = typeof delayOrOptions === 'number' ? { delay: delayOrOptions } : delayOrOptions;
    const jobId = this.generateJobId();
    const scheduledAt = options.at || new Date(Date.now() + (options.delay || 0));

    const job: IEventSchedulerJob = {
      id: jobId,
      event,
      data,
      scheduledAt,
      cron: options.cron,
      status: 'pending',
      retry: options.retry ? { ...options.retry, currentAttempt: 0 } : undefined,
    };

    this.jobs.set(jobId, job);

    if (options.cron) {
      this.scheduleCronJob(job);
    } else {
      this.scheduleOneTimeJob(job);
    }

    return jobId;
  }

  /**
   * Cancel a scheduled event
   */
  cancelJob(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    if (!job) return false;

    job.status = 'cancelled';
    this.clearTimers(jobId);

    const interval = this.intervals.get(jobId);
    if (interval) {
      clearInterval(interval);
      this.intervals.delete(jobId);
    }

    // EV-1: stop the real cron task if this was a recurring (cron) job.
    const cronTask = this.cronTasks.get(jobId);
    if (cronTask) {
      cronTask.stop();
      this.cronTasks.delete(jobId);
    }

    return true;
  }

  /**
   * Get all scheduled jobs
   */
  getJobs(filter?: { status?: IEventSchedulerJob['status']; event?: string }): IEventSchedulerJob[] {
    let jobs = Array.from(this.jobs.values());

    if (filter?.status) {
      jobs = jobs.filter((j) => j.status === filter.status);
    }

    if (filter?.event) {
      jobs = jobs.filter((j) => j.event === filter.event);
    }

    return jobs;
  }

  /**
   * Register a handler for scheduled events
   */
  onScheduledEvent(event: string, handler: (data: any) => void): void {
    this.emitter.on(event, handler);
  }

  /**
   * Schedule a recurring event
   */
  scheduleRecurring(event: string, data: any, interval: number): string {
    return this.scheduleEvent(event, data, { cron: this.intervalToCron(interval) });
  }

  /**
   * Schedule a cron-based event
   */
  scheduleCron(event: string, data: any, expression: string): string {
    return this.scheduleEvent(event, data, { cron: expression });
  }

  /**
   * Get active jobs
   */
  getActiveJobs(): string[] {
    return Array.from(this.jobs.entries())
      .filter(([, job]) => job.status === 'pending' || job.status === 'running')
      .map(([id]) => id);
  }

  /**
   * Convert interval (ms) to simple cron expression
   */
  private intervalToCron(interval: number): string {
    const seconds = Math.floor(interval / 1000);
    if (seconds < 60) return `*/${seconds} * * * * *`;

    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `*/${minutes} * * * *`;

    const hours = Math.floor(minutes / 60);
    return `0 */${hours} * * *`;
  }

  /**
   * Get a specific job
   */
  getJob(jobId: string): IEventSchedulerJob | undefined {
    return this.jobs.get(jobId);
  }

  /**
   * Retry a failed job
   */
  async retryJob(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== 'failed') {
      throw Errors.notFound(`Job ${jobId}`, 'or not in failed state');
    }

    job.status = 'pending';
    if (job.retry) {
      job.retry.currentAttempt = 0;
    }

    this.scheduleOneTimeJob(job);
  }

  /**
   * Clear completed jobs
   */
  clearCompletedJobs(): number {
    const completed = Array.from(this.jobs.entries()).filter(
      ([, job]) => job.status === 'completed' || job.status === 'cancelled'
    );

    for (const [id] of completed) {
      this.jobs.delete(id);
    }

    return completed.length;
  }

  /**
   * Execute a job immediately
   */
  async executeJob(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) {
      throw Errors.notFound('Job', jobId);
    }
    if (job.status === 'cancelled' || job.status === 'running') {
      throw Errors.badRequest(`Cannot execute a ${job.status} job`);
    }
    if (job.cron) {
      await this.runCronOccurrence(job);
    } else {
      // Executing early consumes the pending one-shot timer (including a retry).
      this.clearTimers(jobId);
      await this.runJob(job);
    }
  }

  /**
   * Get job statistics
   */
  getStatistics(): {
    total: number;
    pending: number;
    running: number;
    completed: number;
    failed: number;
    cancelled: number;
  } {
    const jobs = Array.from(this.jobs.values());

    return {
      total: jobs.length,
      pending: jobs.filter((j) => j.status === 'pending').length,
      running: jobs.filter((j) => j.status === 'running').length,
      completed: jobs.filter((j) => j.status === 'completed').length,
      failed: jobs.filter((j) => j.status === 'failed').length,
      cancelled: jobs.filter((j) => j.status === 'cancelled').length,
    };
  }

  /**
   * Schedule a one-time job
   */
  private scheduleOneTimeJob(job: IEventSchedulerJob): void {
    const delay = job.scheduledAt.getTime() - Date.now();

    if (delay <= 0) {
      // Execute immediately
      void this.runJob(job);
    } else {
      this.scheduleTimer(job, job, delay);
    }
  }

  private clearTimers(jobId: string): void {
    const timers = this.timers.get(jobId);
    if (!timers) return;
    this.timers.delete(jobId);
    for (const timer of timers) clearTimeout(timer);
  }

  private scheduleTimer(job: IEventSchedulerJob, owner: IEventSchedulerJob, delay: number): void {
    const timers = this.timers.get(owner.id) ?? new Set<NodeJS.Timeout>();
    const timer = setTimeout(() => {
      // Detach before invoking listeners. A synchronous failure can schedule
      // another timer for the same owner, which must remain cancellable.
      if (this.timers.get(owner.id) !== timers || !timers.delete(timer)) return;
      if (!timers.size) this.timers.delete(owner.id);
      void this.runJob(job, owner);
    }, delay);
    timers.add(timer);
    this.timers.set(owner.id, timers);
  }

  /**
   * Schedule a cron job
   */
  private scheduleCronJob(job: IEventSchedulerJob): void {
    if (!job.cron) return;

    // EV-1: schedule with the REAL node-cron engine (the same one titan-scheduler
    // uses), not the old parseCronInterval→setInterval approximation — which
    // fired every fixed N ms from scheduling time instead of at the cron's
    // wall-clock occurrences (e.g. '0 9 * * *' fell through to the "every hour"
    // default; '0 0 * * *' fired every 24h from when it was scheduled).
    if (!cron.validate(job.cron)) {
      throw Errors.badRequest(`Invalid cron expression: ${job.cron}`);
    }

    const task = cron.schedule(job.cron, () => {
      void this.runCronOccurrence(job);
    });
    task.start(); // idempotent in node-cron v4 (no-op if already running)

    this.cronTasks.set(job.id, task);
  }

  private runCronOccurrence(job: IEventSchedulerJob): Promise<void> {
    return this.runJob({ ...job, id: `${job.id}_${Date.now()}` }, job);
  }

  private ownsJob(owner: IEventSchedulerJob): boolean {
    return !this.destroyed && owner.status !== 'cancelled' && this.jobs.get(owner.id) === owner;
  }

  private async runJob(job: IEventSchedulerJob, owner = job): Promise<void> {
    if (!this.ownsJob(owner)) return;
    job.status = 'running';

    try {
      // Ordinary dispatch is synchronous. Retrying later promise rejections
      // would replay listeners that may already have committed their work.
      this.emitter.emit(job.event, job.data);
      if (this.ownsJob(owner)) job.status = 'completed';
    } catch (error) {
      // A listener may cancel its own job or dispose the service before throwing.
      if (!this.ownsJob(owner)) return;
      job.status = 'failed';

      if (job.retry && job.retry.currentAttempt < job.retry.attempts) {
        // Retry the job
        job.retry.currentAttempt++;
        job.retry.lastError = error as Error;
        job.status = 'pending';

        this.scheduleTimer(job, owner, job.retry.delay * Math.pow(2, job.retry.currentAttempt - 1));
      }
    }
  }

  /**
   * Generate unique job ID
   */
  private generateJobId(): string {
    this.jobIdCounter++;
    return `job_${Date.now()}_${this.jobIdCounter}`;
  }

  /**
   * Clean up resources
   */
  dispose(): void {
    // Clear all timers
    for (const id of this.timers.keys()) this.clearTimers(id);

    // Clear all intervals
    for (const interval of this.intervals.values()) {
      clearInterval(interval);
    }
    this.intervals.clear();

    // EV-1: stop all real cron tasks.
    for (const task of this.cronTasks.values()) {
      task.stop();
    }
    this.cronTasks.clear();

    // Clear jobs
    this.jobs.clear();
  }
}
