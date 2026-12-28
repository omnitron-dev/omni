/**
 * Scheduler Service
 *
 * Main service for managing scheduled jobs
 */

import * as cron from 'node-cron';
import { CronExpressionParser } from 'cron-parser';
import { Inject, Optional, Injectable } from '@omnitron-dev/titan/decorators';
import { Errors } from '@omnitron-dev/titan/errors';
import { LOGGER_TOKEN, type ILogger } from '@omnitron-dev/titan/module/logger';

import {
  ERROR_MESSAGES,
  SCHEDULER_EVENTS,
  SCHEDULER_CONFIG_TOKEN,
  SCHEDULER_METRICS_TOKEN,
  SCHEDULER_REGISTRY_TOKEN,
  SCHEDULER_EXECUTOR_TOKEN,
  SCHEDULER_DISCOVERY_TOKEN,
  SCHEDULER_PERSISTENCE_TOKEN,
  SCHEDULER_LOCK_TOKEN,
} from './scheduler.constants.js';
import {
  JobStatus,
  SchedulerJobType,
  type ICronOptions,
  type IScheduledJob,
  type CronExpression,
  type ITimeoutOptions,
  type ISchedulerConfig,
  type IIntervalOptions,
  type IJobFilterOptions,
  type ISchedulerMetrics,
  type IJobExecutionResult,
  type IJobExecutionContext,
  type ISchedulerLockProvider,
} from './scheduler.interfaces.js';

import { cronTimezone, type SchedulerRegistry } from './scheduler.registry.js';
import { isCancellation, type ScheduledFire, type SchedulerExecutor } from './scheduler.executor.js';
import type { SchedulerDiscovery } from './scheduler.discovery.js';
import type { SchedulerMetricsService } from './scheduler.metrics.js';
import type { SchedulerPersistence } from './scheduler.persistence.js';
import type { ILifecycle } from '@omnitron-dev/titan/types';

/**
 * Main scheduler service
 */
@Injectable()
export class SchedulerService implements ILifecycle {
  private isStarted = false;
  private intervalHandles = new Map<string, any>();
  private timeoutHandles = new Map<string, any>();
  private cronJobs = new Map<string, cron.ScheduledTask>();
  private activeFires = new WeakMap<IScheduledJob, number>();
  private readonly pendingLocks = new WeakMap<IScheduledJob, unknown>();

  constructor(
    @Inject(SCHEDULER_REGISTRY_TOKEN) private readonly registry: SchedulerRegistry,
    @Inject(SCHEDULER_EXECUTOR_TOKEN) private readonly executor: SchedulerExecutor,
    @Optional() @Inject(SCHEDULER_CONFIG_TOKEN) private readonly config?: ISchedulerConfig,
    @Optional() @Inject(SCHEDULER_PERSISTENCE_TOKEN) private readonly persistence?: SchedulerPersistence,
    @Optional() @Inject(SCHEDULER_METRICS_TOKEN) private readonly metrics?: SchedulerMetricsService,
    @Optional() @Inject(SCHEDULER_DISCOVERY_TOKEN) private readonly discovery?: SchedulerDiscovery,
    // SC-1: optional per-fire-window distributed lock. REQUIRED when
    // config.distributed.enabled is true (enforced in onStart).
    @Optional() @Inject(SCHEDULER_LOCK_TOKEN) private readonly lockProvider?: ISchedulerLockProvider,
    @Optional() @Inject(LOGGER_TOKEN) private readonly logger?: ILogger
  ) {}

  /**
   * Initialize scheduler (ILifecycle)
   */
  async onInit(): Promise<void> {
    // Load persisted jobs.
    if (this.persistence) {
      const jobs = await this.persistence.loadAllJobs();
      for (const job of jobs) {
        // SC-2: a job restored from a SERIALIZING provider (Redis/DB) has lost
        // its handler — `target`/`method` (and any closure options like
        // onError/retryIf) don't survive JSON. Registering such a job would
        // schedule a timer that crashes on fire with no callable method. Skip
        // jobs whose handler can't be restored; decorator-defined jobs are
        // re-discovered below from their @Cron/@Interval metadata each boot, and
        // dynamic-handler jobs simply cannot survive a process restart.
        const handler = job.target && job.method ? (job.target as Record<string, unknown>)[job.method] : undefined;
        if (typeof handler !== 'function') {
          continue;
        }
        this.registry.registerJob(job.name, job.type, job.pattern!, job.target, job.method, job.options);
      }
    }

    // Discover decorated jobs
    if (this.discovery) {
      await this.discovery.discover();
    }

    // Auto-start if configured
    if (this.config?.enabled !== false) {
      await this.onStart();
    }
  }

  /**
   * Start the scheduler (ILifecycle)
   */
  async onStart(): Promise<void> {
    if (this.isStarted) {
      return; // Already started (e.g., via onInit auto-start) — idempotent
    }

    // SC-1: distributed mode coordinates fires through a per-fire-window lock
    // (see `executeJob`). It REQUIRES a lock provider — without one, node-cron
    // fires on EVERY node with nothing consulting a lock, silently running every
    // job on every node (duplicate execution at scale). Fail fast rather than
    // pretend. Single-node usage is unaffected (opt-in, defaults to false).
    if (this.config?.distributed?.enabled && !this.lockProvider) {
      throw Errors.badRequest(
        'Scheduler distributed mode is enabled but no lock provider is configured: jobs would ' +
          'execute on every node (duplicate execution). Provide a lock provider at ' +
          'SCHEDULER_LOCK_TOKEN (e.g. titan-lock DistributedLockService) or set ' +
          'config.distributed.enabled = false.'
      );
    }

    this.isStarted = true;

    // Start all registered jobs
    const jobs = this.registry.getAllJobs();
    for (const job of jobs) {
      if (!job.options.disabled) {
        this.scheduleJob(job);
      }
    }

    // Say what was actually scheduled. Until this line existed, the only way
    // to learn whether a @Cron method had been picked up was to wait for the
    // hour it was supposed to fire and see whether anything happened — which
    // is how a daily sweep stayed unrun for four months. The names are at
    // debug because a large application schedules dozens of them.
    const scheduled = jobs.filter((job) => !job.options.disabled);
    this.logger?.info(
      { event: 'scheduler.started', jobs: scheduled.length, disabled: jobs.length - scheduled.length },
      `Scheduler started with ${scheduled.length} job(s)`
    );
    this.logger?.debug({ event: 'scheduler.jobs', jobs: scheduled.map((job) => job.name) }, 'Scheduled jobs');

    // Emit started event through registry event emitter
    if (this.registry) {
      this.registry.emit(SCHEDULER_EVENTS.SCHEDULER_STARTED, {
        timestamp: new Date(),
        jobCount: jobs.length,
      });
    }
  }

  /**
   * Stop the scheduler (ILifecycle)
   */
  async onStop(): Promise<void> {
    if (!this.isStarted) {
      return;
    }

    this.isStarted = false;

    // Stop all cron jobs
    for (const [, task] of this.cronJobs) {
      task.stop();
    }
    this.cronJobs.clear();

    // Clear all intervals
    for (const [, handle] of this.intervalHandles) {
      clearInterval(handle);
    }
    this.intervalHandles.clear();

    // Clear all timeouts
    for (const [, handle] of this.timeoutHandles) {
      clearTimeout(handle);
    }
    this.timeoutHandles.clear();

    // Cancel all running jobs. The reason reaches
    // `IJobListener.onJobCancelled`, so an audit trail can tell a shutdown
    // apart from an operator cancelling one job.
    this.executor.cancelAllJobs('scheduler shutdown');

    // Wait for graceful shutdown.
    //
    // `??`, not `||`. `shutdownTimeout: 0` is an operator saying «do not wait
    // for running jobs», and `0 || 30000` turned that into waiting half a
    // minute — the opposite instruction. Same shape found three times today:
    // `port: 0` read as absent in two netron transports, and
    // `TITAN_SHUTDOWN_TIMEOUT_MS=0` read as 5000 in titan-pm's two readers.
    const timeout = this.config?.shutdownTimeout ?? 30000;
    await this.waitForJobsCompletion(timeout);

    // Persist final state
    if (this.persistence) {
      await this.persistence.flush();
    }

    // Emit stopped event through registry event emitter
    if (this.registry) {
      this.registry.emit(SCHEDULER_EVENTS.SCHEDULER_STOPPED, {
        timestamp: new Date(),
      });
    }
  }

  /**
   * Schedule a job based on its type
   */
  private scheduleJob(job: IScheduledJob, restart = false): void {
    if (this.registry.getJob(job.name) !== job) return;
    const handle = job.instance;
    if (this.ownsSchedule(job, handle)) {
      this.executor.retireSchedule(job, handle);
      // Abort and cancellation listeners can synchronously stop, rearm or replace the job.
      if (job.instance !== handle || !this.ownsSchedule(job, handle)) return;
    }
    // An immediate fire can transition to RUNNING before scheduling returns.
    if (restart) this.registry.updateJobStatus(job.name, JobStatus.PENDING);
    switch (job.type) {
      case 'cron':
        this.scheduleCronJob(job);
        break;
      case 'interval':
        this.scheduleIntervalJob(job);
        break;
      case 'timeout':
        this.scheduleTimeoutJob(job);
        break;
      default:
        // Should not happen due to type checking, but satisfy linter
        break;
    }
  }

  /**
   * Schedule a cron job
   */
  private scheduleCronJob(job: IScheduledJob): void {
    const pattern = job.pattern as string;
    const options = job.options as ICronOptions;

    // Validate cron expression
    if (!cron.validate(pattern)) {
      throw Errors.badRequest(`${ERROR_MESSAGES.INVALID_CRON_EXPRESSION}: ${pattern}`);
    }

    // SC-5: stop + drop any existing node-cron task for this job before
    // replacing it. Re-scheduling (e.g. `startJob` on an already-scheduled job)
    // otherwise overwrote the map entry while the OLD task kept firing on its
    // own timer — a leak that also double-ran the handler each tick.
    const existingTask = this.cronJobs.get(job.name);
    if (existingTask) {
      existingTask.stop();
      this.cronJobs.delete(job.name);
    }

    // Create cron job. node-cron v4's `schedule()` AUTO-STARTS the task (it calls
    // `task.start()` internally), so we must NOT start it again — the former
    // explicit `task.start()` here was a redundant double-start (SC-5).
    const task = cron.schedule(
      pattern,
      async (context) => {
        if (!job.options.disabled) {
          // `context.date` is the slot node-cron fired for — the instant the
          // distributed lock must be keyed by (see `fireWindowKey`).
          await this.executeJob(job, context?.date, task);
        }
      },
      {
        timezone: this.timezoneOf(job),
      }
    );

    // Store the task
    this.cronJobs.set(job.name, task);
    this.registry.setJobInstance(job.name, task);

    // Calculate next execution
    this.updateNextExecution(job);
    if (options.immediate && !existingTask && !options.disabled) void this.executeJob(job);
  }

  /**
   * Schedule an interval job
   */
  private scheduleIntervalJob(job: IScheduledJob): void {
    const interval = job.pattern as number;
    const options = job.options as IIntervalOptions;

    // SC-8 (interval variant): clear any existing interval for this job before
    // replacing it, or the old setInterval keeps firing on its own timer after
    // a re-schedule — a leak that double-runs the handler every tick.
    const existingInterval = this.intervalHandles.get(job.name);
    if (existingInterval) {
      clearInterval(existingInterval);
      this.intervalHandles.delete(job.name);
    }

    // Create interval
    const handle = setInterval(async () => {
      if (!job.options.disabled) {
        await this.executeJob(job, undefined, handle);
      }
    }, interval);

    // Store the handle
    this.intervalHandles.set(job.name, handle);
    this.registry.setJobInstance(job.name, handle);

    // Calculate next execution
    this.registry.updateJobExecution(job.name, {
      nextExecution: new Date(Date.now() + interval),
    });
    // Even an immediate fire belongs to this specific interval registration.
    if (options.immediate) void this.executeJob(job);
  }

  /**
   * Schedule a timeout job
   */
  private scheduleTimeoutJob(job: IScheduledJob): void {
    const timeout = job.pattern as number;

    // SC-8: clear any existing timeout for this job before replacing it, or the
    // old setTimeout still fires (leak + double-run) on a re-schedule.
    const existingTimeout = this.timeoutHandles.get(job.name);
    if (existingTimeout) {
      clearTimeout(existingTimeout);
      this.timeoutHandles.delete(job.name);
    }

    // Create timeout
    const handle = setTimeout(async () => {
      await this.executeJob(job, undefined, handle);
      // A replacement timeout under the same name must remain cancellable.
      if (!this.ownsSchedule(job, handle)) return;
      // Remove from active timeouts
      this.timeoutHandles.delete(job.name);
      // runJob owns the outcome. A skipped fire (e.g. another node won
      // the lock) exhausted its timer without running a local handler.
      if (job.status === JobStatus.PENDING) this.registry.updateJobStatus(job.name, JobStatus.CANCELLED);
    }, timeout);

    // Store the handle
    this.timeoutHandles.set(job.name, handle);
    this.registry.setJobInstance(job.name, handle);

    // Calculate execution time
    this.registry.updateJobExecution(job.name, {
      nextExecution: new Date(Date.now() + timeout),
    });
  }

  // A pending lock acquisition is outside the executor's cancellation scope.
  // The same job object can be armed again, so also compare the actual handle.
  private ownsSchedule(job: IScheduledJob, handle: unknown): boolean {
    if (!this.isStarted || handle == null || this.registry.getJob(job.name) !== job) return false;
    if (job.type === 'cron') return this.cronJobs.get(job.name) === handle;
    if (job.type === 'interval') return this.intervalHandles.get(job.name) === handle;
    return this.timeoutHandles.get(job.name) === handle;
  }

  /**
   * A job's configured window, if any.
   *
   * `ICronOptions` declares `startTime` and `endTime`; scheduleCronJob passed
   * node-cron only `timezone`, so both were dropped. A job told to stop at a
   * given time ran forever and one told to start later ran at once — the
   * operator sets a window and the scheduler ignores it. Enforced here rather
   * than in the cron branch so an interval or timeout job declaring the same
   * options is bounded too.
   */
  private isWithinWindow(job: IScheduledJob, now = Date.now()): boolean {
    const options = job.options as { startTime?: Date | string; endTime?: Date | string };

    const at = (value: Date | string | undefined): number | undefined => {
      if (value === undefined) return undefined;
      const ms = value instanceof Date ? value.getTime() : Date.parse(value);
      // An unparseable bound is not a reason to stop running: it is a
      // configuration error, and silently never firing is the worse failure.
      return Number.isNaN(ms) ? undefined : ms;
    };

    const start = at(options.startTime);
    if (start !== undefined && now < start) return false;

    const end = at(options.endTime);
    if (end !== undefined && now > end) return false;

    return true;
  }

  // Manual triggerJob goes straight to the executor and bypasses scheduled fires.
  private async executeJob(job: IScheduledJob, slot?: Date, handle: unknown = job.instance): Promise<void> {
    if (!this.ownsSchedule(job, handle) || !this.isWithinWindow(job)) return;

    const distributed = this.config?.distributed;
    if (distributed?.enabled && this.lockProvider) {
      // Lock acquisition precedes executor admission. Bound it per protected
      // registration without letting a stale acquisition block a new timer.
      const exclusive = job.options.preventOverlap;
      if (exclusive && (this.pendingLocks.get(job) === handle || this.executor.hasExclusiveExecution(job.name))) {
        this.passOver(job);
        return;
      }
      const key = this.fireWindowKey(job, slot);
      const ttlMs = distributed.lockTTL ?? 30000;
      let lockId: string | null;
      if (exclusive) this.pendingLocks.set(job, handle);
      try {
        lockId = await this.lockProvider.acquireLock(key, ttlMs);
      } catch {
        // Lock store unreachable: fail CLOSED (skip this fire) rather than risk
        // a duplicate run on every node. The next fire retries; the provider is
        // responsible for logging the underlying store error.
        if (this.ownsSchedule(job, handle)) this.passOver(job);
        return;
      } finally {
        if (exclusive && this.pendingLocks.get(job) === handle) this.pendingLocks.delete(job);
      }
      // A retired fire cannot run or advance a newer schedule. Preserve the
      // full TTL even on a late win, as for any other distributed fire.
      if (!this.ownsSchedule(job, handle)) return;
      // `null` = another node already owns this fire window → skip. This is
      // normal contention, not an error: every non-winning node skips every
      // fire, so it is intentionally silent.
      if (!lockId) {
        this.passOver(job);
        return;
      }
      // Winner: run it. We deliberately do NOT release the lock — holding it for
      // the full TTL stops a clock-skewed-late node from re-acquiring and
      // re-running the SAME fire. The per-fire key differs from the next fire's
      // key, so holding never blocks a legitimate future fire.
      await this.runJob(job);
      return;
    }

    // Single-node (or distributed with no provider — already rejected at start).
    await this.runJob(job);
  }

  /**
   * A fire this process did not run — another node owns it, or the lock store
   * did not answer — still moves the job's next run on: node-cron (or the
   * interval) fires it again. Left alone, `nextExecution` named the skipped
   * fire, and every reader of it saw an armed job as one that had died.
   */
  private passOver(job: IScheduledJob): void {
    if (job.type === 'cron' || job.type === 'interval') {
      this.updateNextExecution(job);
    }
  }

  /**
   * Compute the lock key identifying ONE scheduled fire across all nodes.
   *
   * Cron: the scheduled fire instant — the slot node-cron fired for, the same
   * on every node regardless of clock skew, so all nodes firing the same tick
   * contend on the same key. It used to be `prev()` of the wall clock, which is
   * STRICTLY before it: a fire landing in its tick's own millisecond was named
   * after the previous tick, whose lock (held for `lockTTL`, the interval of a
   * 30-second job) was still taken, and the fire was skipped — 17 of the 60
   * home-snapshot fires due in sample main's first half hour on test, with one
   * process and nobody to lose the lock to (2026-09-25). Without a slot
   * the expression is read inclusively of the current millisecond.
   * Interval/timeout (no shared schedule): a wall-clock window bucket of width
   * `lockTTL`, which dedupes fires landing in the same window.
   */
  private fireWindowKey(job: IScheduledJob, slot?: Date): string {
    const prefix = `scheduler:fire:${job.name}`;
    const ttlMs = this.config?.distributed?.lockTTL ?? 30000;
    if (job.type === 'cron') {
      if (slot) return `${prefix}:${slot.getTime()}`;
      try {
        const scheduled = CronExpressionParser.parse(String(job.pattern), {
          currentDate: Date.now() + 1,
          tz: this.timezoneOf(job),
        })
          .prev()
          .getTime();
        return `${prefix}:${scheduled}`;
      } catch {
        // Unparseable pattern — degrade to the time-bucket key below.
      }
    }
    return `${prefix}:${Math.floor(Date.now() / ttlMs) * ttlMs}`;
  }

  /** The timezone node-cron runs a cron job in; the expression must be read in the same one. */
  private timezoneOf(job: IScheduledJob): string | undefined {
    return cronTimezone(job.options as ICronOptions) ?? this.config?.timezone;
  }

  /**
   * Run a job through the executor + record its result. Split out of
   * `executeJob` so the SC-1 distributed lock can wrap it without duplicating
   * the status/result/next-execution handling.
   */
  private async runJob(job: IScheduledJob): Promise<void> {
    if (this.executor.hasExclusiveExecution(job.name)) {
      this.passOver(job);
      return;
    }
    const instance = job.instance;
    const fire: ScheduledFire = { handle: instance, phase: 'waiting', retired: false };
    this.registry.updateJobStatus(job.name, JobStatus.RUNNING);
    this.registry.markJobRunning(job.name, true);
    this.activeFires.set(job, (this.activeFires.get(job) ?? 0) + 1);

    try {
      let result: IJobExecutionResult | undefined;
      let failure: Error | undefined;
      try {
        result = await this.executor.executeJob(job, undefined, fire);
        // A revoked queue entry never reached the handler. Do not record it
        // as an execution or persist a result after the registration was deleted.
        if (fire.retired && fire.phase === 'waiting') return;
        if (result.status === 'failure' && !isCancellation(result.error)) {
          failure = result.error || new Error('Scheduled job failed without an error');
        }
      } catch (cause) {
        // E.g. the executor rejected admission to its queue.
        failure = cause instanceof Error ? cause : new Error('Scheduled job execution failed', { cause });
      }

      // A handler can outlive its registration. Never charge its failure to
      // a new job with the same name or overwrite a replacement timer.
      if (this.registry.getJob(job.name) === job && job.instance === instance) {
        this.registry.updateJobExecution(job.name, {
          lastExecution: new Date(),
          lastResult: result?.result,
          lastError: failure,
          executionTime: result?.duration,
        });
        if (job.status !== JobStatus.PAUSED) {
          const status = failure ? JobStatus.FAILED
            : result?.status === 'success' ? JobStatus.COMPLETED : JobStatus.CANCELLED;
          this.registry.updateJobStatus(job.name, status);
          if (job.type === 'cron' || job.type === 'interval') this.updateNextExecution(job);
        }
      }

      if (result && this.persistence) {
        try {
          await this.persistence.saveExecutionResult(result);
        } catch (error) {
          // A history write cannot turn one execution into a second failure.
          this.logger?.warn({ error, jobId: job.id }, 'Scheduler: failed to persist execution result');
        }
      }
    } finally {
      // The same registration can fire again while an earlier call settles.
      const remaining = this.activeFires.get(job)! - 1;
      if (remaining) this.activeFires.set(job, remaining);
      else {
        this.activeFires.delete(job);
        if (this.registry.getJob(job.name) === job) this.registry.markJobRunning(job.name, false);
        // A caller can retain the original object returned by addTimeout even
        // after deletion. Settle that object without touching its replacement.
        else job.isRunning = false;
      }
    }
  }

  /**
   * Update next execution time
   */
  private updateNextExecution(job: IScheduledJob): void {
    let nextExecution: Date | undefined;

    if (job.type === 'cron') {
      // SC-3: derive the real next fire time from the cron expression instead
      // of the old faked `now + 60000` (which made `0 9 * * 1` report "in a
      // minute"). node-cron owns ACTUAL firing; this only feeds the
      // `nextExecution` DISPLAY metadata (health view + sort key), so a parse
      // failure degrades gracefully to `undefined` rather than throwing. Read in
      // the job's timezone: `0 3 * * *` pinned to UTC on an MSK host fires at
      // 03:00 UTC, and the host's zone named 00:00 UTC.
      try {
        nextExecution = CronExpressionParser.parse(String(job.pattern), { tz: this.timezoneOf(job) })
          .next()
          .toDate();
      } catch {
        nextExecution = undefined;
      }
    } else if (job.type === 'interval') {
      const interval = job.pattern as number;
      nextExecution = new Date(Date.now() + interval);
    }

    if (nextExecution) {
      this.registry.updateJobExecution(job.name, { nextExecution });
    }
  }

  /**
   * Add a cron job dynamically
   */
  addCronJob(
    name: string,
    expression: CronExpression,
    handler: (context: IJobExecutionContext) => void | Promise<void>,
    options?: ICronOptions
  ): IScheduledJob {
    // Create a wrapper object for the handler
    const wrapper = {
      [name]: handler,
    };

    // Register the job
    const job = this.registry.registerJob(
      name,
      'cron' as SchedulerJobType,
      expression.toString(),
      wrapper,
      name,
      options || {}
    );

    // Schedule if started
    if (this.isStarted && !options?.disabled) {
      this.scheduleJob(job);
    }

    return job;
  }

  /**
   * Add an interval job dynamically
   */
  addInterval(
    name: string,
    milliseconds: number,
    handler: (context: IJobExecutionContext) => void | Promise<void>,
    options?: IIntervalOptions
  ): IScheduledJob {
    // Create a wrapper object for the handler
    const wrapper = {
      [name]: handler,
    };

    // Register the job
    const job = this.registry.registerJob(
      name,
      'interval' as SchedulerJobType,
      milliseconds,
      wrapper,
      name,
      options || {}
    );

    // Schedule if started
    if (this.isStarted && !options?.disabled) {
      this.scheduleJob(job);
    }

    return job;
  }

  /**
   * Add a timeout job dynamically
   */
  addTimeout(
    name: string,
    milliseconds: number,
    handler: (context: IJobExecutionContext) => void | Promise<void>,
    options?: ITimeoutOptions
  ): IScheduledJob {
    // Create a wrapper object for the handler
    const wrapper = {
      [name]: handler,
    };

    // Register the job
    const job = this.registry.registerJob(
      name,
      'timeout' as SchedulerJobType,
      milliseconds,
      wrapper,
      name,
      options || {}
    );

    // Schedule if started
    if (this.isStarted && !options?.disabled) {
      this.scheduleJob(job);
    }

    return job;
  }

  /**
   * Delete a job
   */
  deleteJob(name: string): boolean {
    // SC-11: capture the job (its id) BEFORE removal. `registry.removeJob()`
    // deletes the job from the lookup maps, so a `getJob()` afterwards returns
    // undefined — the old code looked it up post-removal, so `deleteJob` never
    // reached persistence and the persisted record leaked (and could resurrect
    // on the next boot via loadAllJobs).
    const job = this.registry.getJob(name);

    const handle = job?.instance;
    this.stopJob(name);
    // A nested deletion already owns persistence. A nested restart of this
    // same job also supersedes our request to remove the old registration.
    if (this.registry.getJob(name) !== job) return true;
    if (job?.instance !== handle) return false;

    // Remove from registry (emits JOB_REMOVED)
    const removed = this.registry.removeJob(name);

    // Remove from persistence using the id captured before removal.
    //
    // `deleteJob` is synchronous, so the promise cannot be awaited — but it
    // must not be dropped either. SC-11 above fixed the lookup that stopped
    // this call ever reaching persistence; a REJECTED call has the same
    // outcome it describes, the persisted record leaking and resurrecting on
    // the next boot via `loadAllJobs`, plus an unhandled rejection. Reported
    // rather than silent: an operator who deletes a job and sees it come back
    // needs the reason to exist somewhere.
    if (this.persistence && removed && job) {
      const deleting = this.persistence.deleteJob(job.id);
      if (deleting instanceof Promise) {
        void deleting.catch((err: unknown) => {
          this.logger?.error(
            { err, job: name, jobId: job.id },
            'Scheduled job removed from the registry but NOT from persistence — it will return on the next boot'
          );
        });
      }
    }

    return removed;
  }

  /**
   * Stop a job
   */
  stopJob(name: string): void {
    const job = this.registry.getJob(name);
    if (!job) {
      throw Errors.notFound('Scheduled job', name);
    }

    // Stop based on type
    if (job.type === 'cron') {
      const task = this.cronJobs.get(name);
      if (task) {
        task.stop();
        this.cronJobs.delete(name);
      }
    } else if (job.type === 'interval') {
      const handle = this.intervalHandles.get(name);
      if (handle) {
        clearInterval(handle);
        this.intervalHandles.delete(name);
      }
    } else if (job.type === 'timeout') {
      const handle = this.timeoutHandles.get(name);
      if (handle) {
        clearTimeout(handle);
        this.timeoutHandles.delete(name);
      }
    }

    // Update status
    this.registry.updateJobStatus(name, JobStatus.PAUSED);
    this.executor.retireSchedule(job, job.instance);
  }

  /**
   * Start a stopped job
   */
  startJob(name: string): void {
    const job = this.registry.getJob(name);
    if (!job) {
      throw Errors.notFound('Scheduled job', name);
    }

    this.scheduleJob(job, true);
  }

  /**
   * Get all jobs
   */
  getAllJobs(): IScheduledJob[] {
    return this.registry.getAllJobs();
  }

  /**
   * Get job by name
   */
  getJob(name: string): IScheduledJob | undefined {
    return this.registry.getJob(name);
  }

  /**
   * Find jobs with filter
   */
  findJobs(filter: IJobFilterOptions): IScheduledJob[] {
    return this.registry.findJobs(filter);
  }

  /**
   * Get metrics
   */
  getMetrics(): ISchedulerMetrics | null {
    return this.metrics?.getMetrics() || null;
  }

  /**
   * Wait for jobs to complete
   */
  private async waitForJobsCompletion(timeout: number): Promise<void> {
    const startTime = Date.now();

    while (this.executor.getRunningJobCount() > 0 || this.executor.getActiveHandlerCount() > 0) {
      if (Date.now() - startTime >= timeout) {
        // Timeout waiting for jobs to complete, forcing shutdown
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, timeout - (Date.now() - startTime))));
    }
  }

  /**
   * Destroy scheduler (ILifecycle)
   */
  async onDestroy(): Promise<void> {
    await this.onStop();

    if (this.persistence) {
      await this.persistence.destroy();
    }

    if (this.metrics) {
      this.metrics.destroy();
    }
  }

  /**
   * Check if scheduler is started
   */
  isRunning(): boolean {
    return this.isStarted;
  }

  /**
   * Trigger a job manually
   */
  async triggerJob(name: string): Promise<IJobExecutionResult> {
    const job = this.registry.getJob(name);
    if (!job) {
      throw Errors.notFound('Scheduled job', name);
    }

    return this.executor.executeJob(job);
  }
}
