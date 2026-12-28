/**
 * Scheduler Interfaces and Types
 */

import type { InjectionToken } from '@omnitron-dev/titan/nexus';

/**
 * Cron expression type
 */
export type CronExpressionType = string | Date;

/**
 * Scheduler job types
 */
export const SchedulerJobType = {
  CRON: 'cron',
  INTERVAL: 'interval',
  TIMEOUT: 'timeout',
  DELAYED: 'delayed',
  RECURRING: 'recurring',
} as const;
export type SchedulerJobType = (typeof SchedulerJobType)[keyof typeof SchedulerJobType];

/**
 * Job priority levels
 */
export enum JobPriority {
  CRITICAL = 0,
  HIGH = 1,
  NORMAL = 2,
  LOW = 3,
  IDLE = 4,
}

/**
 * Job status
 */
export const JobStatus = {
  PENDING: 'pending',
  RUNNING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  PAUSED: 'paused',
  RETRYING: 'retrying',
} as const;
export type JobStatus = (typeof JobStatus)[keyof typeof JobStatus];

/**
 * Cron job options
 */
export interface IBaseJobOptions {
  /**
   * Job name
   */
  name?: string;

  /**
   * Job priority
   */
  priority?: JobPriority;

  /**
   * Retry configuration
   */
  retry?: IRetryOptions;

  /**
   * Error handler
   */
  onError?: (error: Error) => void | Promise<void>;

  /**
   * Success handler
   */
  onSuccess?: (result: any) => void | Promise<void>;

  /**
   * Whether job is disabled
   */
  disabled?: boolean;

  /**
   * Maximum execution time in milliseconds
   */
  timeout?: number;

  /**
   * Whether to persist job state
   */
  persist?: boolean;

  /**
   * Job metadata
   */
  metadata?: Record<string, any>;

  /**
   * Prevent overlapping executions
   */
  preventOverlap?: boolean;
}

/**
 * Cron job options
 */
export interface ICronOptions extends IBaseJobOptions {
  /**
   * Timezone for the cron job
   */
  timezone?: string;

  /**
   * Fixed offset in minutes east of UTC. A job accepts either this value or a named timezone.
   */
  utcOffset?: number;

  /**
   * Earliest time the job may run. Fires before it are skipped; the schedule
   * itself is unaffected.
   */
  startTime?: Date | string;

  /**
   * Latest time the job may run. Fires after it are skipped.
   */
  endTime?: Date | string;

  /**
   * Run when the job is first armed, subject to its active window and distributed lock.
   */
  immediate?: boolean;
}

/**
 * Interval job options
 */
export interface IIntervalOptions extends IBaseJobOptions {
  immediate?: boolean;
}

/**
 * Timeout job options
 */
export interface ITimeoutOptions extends IBaseJobOptions {}

/**
 * Retry options
 */
export interface IRetryOptions {
  /**
   * Maximum number of retry attempts
   */
  maxAttempts?: number;

  /**
   * Delay between retries in milliseconds
   */
  delay?: number;

  /**
   * Backoff multiplier
   */
  backoff?: number;

  /**
   * Maximum delay between retries
   */
  maxDelay?: number;

  /**
   * Retry condition
   */
  retryIf?: (error: Error) => boolean;
}

/**
 * Scheduled job interface
 */
export interface IScheduledJob {
  /**
   * Unique job ID
   */
  id: string;

  /**
   * Job name
   */
  name: string;

  /**
   * Job type
   */
  type: SchedulerJobType;

  /**
   * Job status
   */
  status: JobStatus;

  /**
   * Target class
   */
  target: any;

  /**
   * Method name
   */
  method: string;

  /**
   * Job options
   */
  options: ICronOptions | IIntervalOptions | ITimeoutOptions;

  /**
   * Cron expression or interval/timeout value
   */
  pattern?: string | number;

  /**
   * Next execution time
   */
  nextExecution?: Date;

  /**
   * Last execution time
   */
  lastExecution?: Date;

  /**
   * Execution count
   */
  executionCount: number;

  /**
   * Failure count
   */
  failureCount: number;

  /**
   * Created timestamp
   */
  createdAt: Date;

  /**
   * Updated timestamp
   */
  updatedAt: Date;

  /**
   * Job instance (internal)
   */
  instance?: any;

  /**
   * Error from last execution
   */
  lastError?: Error;

  /**
   * Result from last execution
   */
  lastResult?: any;

  /**
   * Average execution time
   */
  avgExecutionTime?: number;

  /**
   * Is job running
   */
  isRunning: boolean;

  /**
   * Job dependencies
   */
  dependencies?: string[];
}

/**
 * Job execution context
 */
export interface IJobExecutionContext {
  /**
   * Job ID
   */
  jobId: string;

  /**
   * Job name
   */
  jobName: string;

  /**
   * Execution ID
   */
  executionId: string;

  /**
   * Execution timestamp
   */
  timestamp: Date;

  /**
   * Attempt number
   */
  attempt: number;

  /**
   * Call synchronously before issuing an effect whose outcome may be unknown.
   * Prevents automatic replay of this handler if the attempt later fails.
   * Available to the handler only. Other triggers keep their own retry policy.
   */
  preventRetry?(): void;

  /**
   * Job metadata
   */
  metadata?: Record<string, any>;

  /**
   * Previous execution result
   */
  previousResult?: any;

  /**
   * Signal to stop job
   */
  signal?: AbortSignal;
}

/**
 * Job execution result
 */
export interface IJobExecutionResult {
  /**
   * Job ID
   */
  jobId: string;

  /**
   * Execution ID
   */
  executionId: string;

  /**
   * Status
   */
  status: 'success' | 'failure' | 'cancelled';

  /**
   * Result data
   */
  result?: any;

  /**
   * Error if failed
   */
  error?: Error;

  /**
   * Execution duration in milliseconds
   */
  duration: number;

  /**
   * Timestamp
   */
  timestamp: Date;

  /**
   * Retry attempt
   */
  attempt?: number;
}

/**
 * Scheduler configuration
 */
/**
 * Distributed-lock provider for SC-1 per-fire-window coordination.
 *
 * When `distributed.enabled` is true, the scheduler acquires a lock keyed by
 * each scheduled fire BEFORE running it, so a given fire executes on exactly
 * ONE node (the lock winner); other nodes skip that fire. The lock is held for
 * its full TTL and NOT released early — releasing would let a clock-skewed-late
 * node re-acquire and re-run the same fire.
 *
 * Structurally compatible with `@omnitron-dev/titan-lock`'s
 * `IDistributedLockService` — wire that (or any adapter with the same two
 * methods) at `SCHEDULER_LOCK_TOKEN`, or pass it as `lockProvider` in the
 * module options.
 */
export interface ISchedulerLockProvider {
  /**
   * Acquire `key` for `ttlMs`. Returns a lock id (this node owns the fire) or
   * `null` if the lock is already held (another node owns it).
   */
  acquireLock(key: string, ttlMs: number): Promise<string | null>;
  /** Release a previously-acquired lock (by the id from `acquireLock`). */
  releaseLock(key: string, lockId: string): Promise<boolean>;
}

export interface ISchedulerConfig {
  /**
   * Enable scheduler
   */
  enabled?: boolean;

  /**
   * Default timezone
   */
  timezone?: string;

  /**
   * Enable persistence
   */
  persistence?: {
    enabled: boolean;
    /**
     * Persistence provider instance
     * Use RedisPersistenceProvider, DatabasePersistenceProvider, or InMemoryPersistenceProvider
     */
    provider?: any; // IPersistenceProvider from scheduler.persistence.ts
    options?: Record<string, unknown>;
  };

  /**
   * Enable metrics
   */
  metrics?: {
    enabled: boolean;
    interval?: number;
    includeDetails?: boolean;
  };

  /**
   * Enable distributed mode
   */
  distributed?: {
    enabled: boolean;
    lockProvider?: 'redis' | 'database';
    lockTTL?: number;
    /**
     * NOT IMPLEMENTED — nothing reads this. The distributed lock is keyed by
     * job and fire window (see fireWindowKey), which is what makes the
     * exactly-once guarantee hold without any node needing an identity.
     */
    nodeId?: string;
  };

  /**
   * Global retry options
   */
  retry?: IRetryOptions;

  /**
   * Maximum concurrent jobs
   */
  maxConcurrent?: number;

  /**
   * Job queue size
   */
  queueSize?: number;

  /**
   * Queue timeout in milliseconds
   * Maximum time a job can wait in queue before timing out
   */
  queueTimeout?: number;

  /** Shared deadline in ms for the listeners and callback of each lifecycle event. Default 5000. */
  observerTimeout?: number;

  /** Per-executor limit on unresolved lifecycle callbacks, including timed-out ones. Default 100. */
  maxPendingObservers?: number;

  /**
   * Enable debug logging
   *
   * NOT IMPLEMENTED — nothing reads this. Scheduler logging follows the
   * logger's own level; turning this on produces no extra output, which is
   * indistinguishable from a scheduler that has nothing to say.
   */
  debug?: boolean;

  /**
   * Graceful shutdown timeout
   */
  shutdownTimeout?: number;

  /**
   * Health check endpoint
   */
  healthCheck?: {
    enabled: boolean;
    path?: string;
  };
}

/**
 * Scheduler metrics
 */
export interface ISchedulerMetrics {
  /**
   * Total jobs registered
   */
  totalJobs: number;

  /**
   * Active jobs
   */
  activeJobs: number;

  /**
   * Jobs by status
   */
  jobsByStatus: Record<JobStatus, number>;

  /**
   * Jobs by type
   */
  jobsByType: Record<SchedulerJobType, number>;

  /**
   * Total executions
   */
  totalExecutions: number;

  /**
   * Successful executions
   */
  successfulExecutions: number;

  /**
   * Failed executions
   */
  failedExecutions: number;

  /**
   * Average execution time
   */
  avgExecutionTime: number;

  /**
   * Queue size
   */
  queueSize: number;

  /**
   * Uptime in seconds
   */
  uptime: number;

  /**
   * Memory usage
   */
  memoryUsage?: {
    rss: number;
    heapTotal: number;
    heapUsed: number;
  };

  /**
   * Last update timestamp
   */
  timestamp: Date;
}

/**
 * Job filter options
 */
export interface IJobFilterOptions {
  /**
   * Filter by status
   */
  status?: JobStatus | JobStatus[];

  /**
   * Filter by type
   */
  type?: SchedulerJobType | SchedulerJobType[];

  /**
   * Filter by name pattern
   */
  namePattern?: string | RegExp;

  /**
   * Filter by priority
   */
  priority?: JobPriority | JobPriority[];

  /**
   * Include disabled jobs
   */
  includeDisabled?: boolean;

  /**
   * Sort order
   */
  sortBy?: 'name' | 'nextExecution' | 'lastExecution' | 'priority' | 'createdAt';

  /**
   * Sort direction
   */
  sortDirection?: 'asc' | 'desc';

  /**
   * Pagination
   */
  limit?: number;
  offset?: number;
}

/**
 * Job listener interface
 */
export interface IJobListener {
  onJobStart?(job: IScheduledJob, context: IJobExecutionContext): void | Promise<void>;
  onJobComplete?(job: IScheduledJob, result: IJobExecutionResult): void | Promise<void>;
  onJobError?(job: IScheduledJob, error: Error, context: IJobExecutionContext): void | Promise<void>;
  onJobRetry?(job: IScheduledJob, attempt: number, error: Error): void | Promise<void>;
  onJobCancelled?(job: IScheduledJob, reason?: string): void | Promise<void>;
}

/**
 * Scheduler module options
 */
export interface ISchedulerModuleOptions extends ISchedulerConfig {
  /**
   * Global job listeners
   */
  listeners?: IJobListener[];

  /**
   * Custom job executor
   */
  executor?: InjectionToken<any>;

  /**
   * Custom persistence provider
   */
  persistenceProvider?: InjectionToken<any>;

  /**
   * Custom metrics provider
   */
  metricsProvider?: InjectionToken<any>;

  /**
   * SC-1 distributed-lock provider instance. REQUIRED when
   * `distributed.enabled` is true — without it the scheduler fails fast on
   * start (it won't silently run every job on every node). Pass
   * `@omnitron-dev/titan-lock`'s `DistributedLockService` (or any
   * `ISchedulerLockProvider`).
   */
  lockProvider?: ISchedulerLockProvider;
}

/**
 * Scheduler module async options
 */
export interface ISchedulerModuleAsyncOptions {
  imports?: any[];
  useFactory?: (...args: any[]) => Promise<ISchedulerModuleOptions> | ISchedulerModuleOptions;
  inject?: InjectionToken<any>[];
  useExisting?: InjectionToken<ISchedulerModuleOptions>;

  /**
   * Custom persistence provider. Same meaning as on the synchronous options,
   * and declared here so `forRootAsync` is not a second-class citizen: the
   * providers are chosen when the module is built, not inside the factory, so
   * they cannot come from the resolved config.
   */
  persistenceProvider?: InjectionToken<any>;

  /** Custom metrics provider. See `persistenceProvider`. */
  metricsProvider?: InjectionToken<any>;
}

/**
 * Job metadata
 */
export interface IJobMetadata {
  type: SchedulerJobType;
  pattern?: string | number;
  options?: ICronOptions | IIntervalOptions | ITimeoutOptions;
  target: any;
  propertyKey: string;
}

/**
 * Predefined cron expressions
 */
export const CronExpression = {
  EVERY_SECOND: '* * * * * *',
  EVERY_5_SECONDS: '*/5 * * * * *',
  EVERY_10_SECONDS: '*/10 * * * * *',
  EVERY_30_SECONDS: '*/30 * * * * *',
  EVERY_MINUTE: '*/1 * * * *',
  EVERY_5_MINUTES: '*/5 * * * *',
  EVERY_10_MINUTES: '*/10 * * * *',
  EVERY_30_MINUTES: '*/30 * * * *',
  EVERY_HOUR: '0 * * * *',
  EVERY_DAY_AT_1AM: '0 1 * * *',
  EVERY_DAY_AT_2AM: '0 2 * * *',
  EVERY_DAY_AT_3AM: '0 3 * * *',
  EVERY_DAY_AT_4AM: '0 4 * * *',
  EVERY_DAY_AT_5AM: '0 5 * * *',
  EVERY_DAY_AT_6AM: '0 6 * * *',
  EVERY_DAY_AT_MIDNIGHT: '0 0 * * *',
  EVERY_DAY_AT_NOON: '0 12 * * *',
  EVERY_WEEK: '0 0 * * 0',
  EVERY_WEEKDAY: '0 0 * * 1-5',
  EVERY_WEEKEND: '0 0 * * 0,6',
  EVERY_1ST_DAY_OF_MONTH: '0 0 1 * *',
  EVERY_LAST_DAY_OF_MONTH: '0 0 L * *',
  EVERY_QUARTER: '0 0 1 */3 *',
  EVERY_YEAR: '0 0 1 1 *',
} as const;
export type CronExpression = (typeof CronExpression)[keyof typeof CronExpression];
