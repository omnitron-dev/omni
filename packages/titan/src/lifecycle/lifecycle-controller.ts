/**
 * LifecycleController — phased graceful shutdown with hard exit guarantee.
 *
 * Standalone primitive (no DI dependencies) that drives the shutdown
 * sequence for any Titan-based runtime: full Application instances,
 * lightweight worker-runtimes (titan-pm), the omnitron daemon, or
 * any process that wants robust signal handling.
 *
 * The contract:
 *
 *   register(task)   — attach a hook scoped to a phase (priority bucket)
 *   shutdown(reason) — execute every registered task in phase order;
 *                      exits the process exactly once when done OR when
 *                      the total deadline elapses, whichever comes first
 *
 * Phases (priority buckets) — drives both ordering AND parallelism:
 *
 *   First..High      (0–29):   "stop accepting work"
 *                              drain queues, flag unhealthy, close listeners
 *   AboveNormal..Below (30–79): "stop runtime"
 *                              cancel timers, scheduled tasks, watchers
 *   Low..Last        (80–100): "dispose"
 *                              close DB pools, redis, KMS, flush logs
 *
 * Tasks within the same priority bucket run **in parallel** by default
 * (they're meant to be independent). A task can opt out with
 * `parallel: false`. Tasks across buckets are strictly sequential.
 *
 * Exit guarantees:
 *
 *   1. Each bucket has its own deadline (`bucketTimeoutMs`, default 10s).
 *      Unfinished work aborts shutdown with a non-zero exit. Later phases
 *      must not dispose resources that a timed-out hook may still be using.
 *
 *   2. The total shutdown has a global deadline (`totalTimeoutMs`,
 *      default 30s). If hit, controller force-exits immediately.
 *
 *   3. process.exit() ALWAYS runs at the end (success path, deadline
 *      path, or critical-failure path) unless explicitly disabled for
 *      tests via `setExitOverride`. There is no path where the process
 *      stays alive after `shutdown()` resolves.
 *
 * Signal handling:
 *
 *   `installSignalHandlers()` wires SIGTERM/SIGINT/SIGHUP to call
 *   `shutdown()` exactly once per signal. Subsequent signals during an
 *   in-flight shutdown trigger a hard force-exit (operator wants out).
 *
 * Telemetry:
 *
 *   Each phase emits start/finish/timeout events to the optional
 *   `onPhaseEvent` hook — metrics exporters or structured loggers
 *   consume that without coupling to the controller.
 */

import type { IShutdownTask, ShutdownReason } from '../types.js';
import { isOperationalError, createOperationalErrorRecorder } from '../utils/error-classification.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Phase derived from a task's priority bucket. Surfaced in events and
 * metrics; not used to register tasks (priority numbers stay the
 * single source of truth — see `bucketOf`).
 */
export type LifecyclePhase = 'pre-stop' | 'stop-runtime' | 'dispose';

export interface LifecycleControllerOptions {
  /** Default per-task timeout when the task itself doesn't specify one. */
  readonly defaultTaskTimeoutMs?: number;
  /** Per-bucket budget. Unfinished tasks abort further teardown. */
  readonly bucketTimeoutMs?: number;
  /**
   * Total shutdown budget. After this elapses the controller force-exits
   * regardless of where it was. Should be ≥ sum(bucketTimeoutMs * #buckets).
   */
  readonly totalTimeoutMs?: number;
  /**
   * Buffer added on top of `totalTimeoutMs` before the safety net
   * `process.exit(2)` fires from a separate timer. The two timers are
   * defence in depth — if anything in `shutdown()` itself hangs, the
   * safety net still gets the process out.
   */
  readonly forceKillBufferMs?: number;
  /** Optional structured logger; falls back to console at info level. */
  readonly logger?: LifecycleLogger;
  /** Optional telemetry sink — see `LifecyclePhaseEvent`. */
  readonly onPhaseEvent?: (event: LifecyclePhaseEvent) => void;
  /**
   * Override `process.exit` (mainly for tests). Returning `false`
   * suppresses exit; returning `true` (default) exits with the code
   * passed in. The override receives the same code the controller
   * would use otherwise.
   */
  readonly exitOverride?: (code: number) => boolean | void;
}

export interface LifecycleLogger {
  debug(payload: unknown, msg?: string): void;
  info(payload: unknown, msg?: string): void;
  warn(payload: unknown, msg?: string): void;
  error(payload: unknown, msg?: string): void;
}

export interface LifecyclePhaseEvent {
  readonly phase: LifecyclePhase;
  readonly kind: 'phase-start' | 'phase-finish' | 'phase-timeout' | 'task-start' | 'task-finish' | 'task-error';
  readonly taskName?: string;
  readonly durationMs?: number;
  readonly error?: unknown;
}

/**
 * Map a task's priority number to a LifecyclePhase. Existing apps use
 * the ShutdownPriority enum values (0–100); the bucketing keeps that
 * model alive without forcing migration.
 */
export function bucketOf(priority: number): LifecyclePhase {
  if (priority < 30) return 'pre-stop';
  if (priority < 80) return 'stop-runtime';
  return 'dispose';
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/** Strict order — must match the keys callers expect to see in events. */
const PHASE_ORDER: readonly LifecyclePhase[] = ['pre-stop', 'stop-runtime', 'dispose'];

const DEFAULTS = {
  defaultTaskTimeoutMs: 10_000,
  bucketTimeoutMs: 10_000,
  totalTimeoutMs: 30_000,
  forceKillBufferMs: 1_000,
} as const;

/**
 * Internal task record. Each `register()` call inserts one entry; the
 * record carries the bucket lookup we computed once so we don't redo
 * it during shutdown.
 */
interface TaskRecord extends IShutdownTask {
  readonly id: string;
  readonly priority: number;
  readonly phase: LifecyclePhase;
}

export class LifecycleController {
  private readonly tasks = new Map<string, TaskRecord>();
  private readonly opts: Required<Omit<LifecycleControllerOptions, 'logger' | 'onPhaseEvent' | 'exitOverride'>> &
    Pick<LifecycleControllerOptions, 'logger' | 'onPhaseEvent' | 'exitOverride'>;

  private signalHandlers = new Map<NodeJS.Signals, NodeJS.SignalsListener>();
  private uncaughtListener?: (err: Error) => void;
  private rejectionListener?: (reason: unknown) => void;
  private shutdownPromise: Promise<void> | null = null;
  private requestedExitCode = 0;
  private forceKillTimer: NodeJS.Timeout | null = null;

  constructor(options: LifecycleControllerOptions = {}) {
    this.opts = {
      defaultTaskTimeoutMs: options.defaultTaskTimeoutMs ?? DEFAULTS.defaultTaskTimeoutMs,
      bucketTimeoutMs: options.bucketTimeoutMs ?? DEFAULTS.bucketTimeoutMs,
      totalTimeoutMs: options.totalTimeoutMs ?? DEFAULTS.totalTimeoutMs,
      forceKillBufferMs: options.forceKillBufferMs ?? DEFAULTS.forceKillBufferMs,
      logger: options.logger,
      onPhaseEvent: options.onPhaseEvent,
      exitOverride: options.exitOverride,
    };
  }

  // -------------------------------------------------------------------------
  // Registration
  // -------------------------------------------------------------------------

  /**
   * Register a task. Returns an unregister function for cases where
   * the registrant's own lifecycle (test teardown, hot reload) wants
   * to detach.
   */
  register(task: IShutdownTask): () => void {
    const id = task.id ?? `task-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
    const priority = task.priority ?? 50;
    const record: TaskRecord = {
      ...task,
      id,
      priority,
      phase: bucketOf(priority),
    };
    this.tasks.set(id, record);
    return () => {
      this.tasks.delete(id);
    };
  }

  /** Remove a previously-registered task by id. No-op if unknown. */
  unregister(taskId: string): void {
    this.tasks.delete(taskId);
  }

  /** Visible for diagnostics / tests. */
  size(): number {
    return this.tasks.size;
  }

  // -------------------------------------------------------------------------
  // Signal handling
  // -------------------------------------------------------------------------

  /**
   * Attach SIGTERM/SIGINT/SIGHUP listeners. First signal triggers
   * shutdown; a second signal during the in-flight shutdown forces
   * an immediate exit (operator wants out NOW, e.g. impatient Ctrl+C).
   *
   * Returns an `uninstall` function that removes the listeners. Safe
   * to call once.
   */
  installSignalHandlers(): () => void {
    // Idempotent — repeat calls on the same controller return the same
    // uninstaller. Without this, a caller wiring start() twice (e.g. a
    // unit test using `beforeEach`) would attach two layers of listeners
    // for every signal.
    if (this.signalHandlers.size > 0 || this.uncaughtListener) {
      return () => this.uninstallSignalHandlers();
    }

    // Hosts must release their startup listeners and explicitly opt embedded
    // applications out of process handling. Leave other listeners in place and warn.
    if (
      process.listenerCount('uncaughtException') > 0 ||
      process.listenerCount('unhandledRejection') > 0
    ) {
      this.opts.logger?.warn?.(
        {
          uncaughtCount: process.listenerCount('uncaughtException'),
          rejectionCount: process.listenerCount('unhandledRejection'),
        },
        'LifecycleController.installSignalHandlers: existing process error-handlers detected — verify Application+LifecycleController are not BOTH installed (handlers compose, exit semantics may diverge)',
      );
    }

    const signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
    let receivedSignal = false;
    for (const signal of signals) {
      const handler = () => {
        if (receivedSignal) {
          // Second signal — operator wants force exit.
          this.opts.logger?.warn?.({ signal }, 'second signal during shutdown — force exit');
          this.exit(2);
          return;
        }
        // A supervisor can ask via IPC before sending SIGTERM. Its first
        // signal joins that shutdown. A second signal forces exit.
        receivedSignal = true;
        const reason = signalReason(signal);
        void this.shutdown(reason, { signal });
      };
      this.signalHandlers.set(signal, handler);
      process.on(signal, handler);
    }

    // Uncaught exception / rejection → shutdown with non-zero exit, EXCEPT
    // for operational errors (network/db disconnects), which the underlying
    // clients recover from on their own. Classification is shared with
    // Application's handler so the daemon's behavior is uniform: every
    // 'uncaughtException' subscriber agrees on what counts as fatal.
    const recordOperational = createOperationalErrorRecorder();
    this.uncaughtListener = (err: Error) => {
      if (isOperationalError(err) && !recordOperational()) {
        this.opts.logger?.warn?.({ err }, 'uncaughtException (operational) — letting client recover');
        return;
      }
      this.opts.logger?.error?.({ err }, 'uncaughtException — shutting down');
      void this.shutdown('uncaughtException' as ShutdownReason, { error: err }, /* exitCode */ 1);
    };
    this.rejectionListener = (reason: unknown) => {
      if (isOperationalError(reason) && !recordOperational()) {
        this.opts.logger?.warn?.({ reason }, 'unhandledRejection (operational) — letting client recover');
        return;
      }
      this.opts.logger?.error?.({ reason }, 'unhandledRejection — shutting down');
      void this.shutdown('unhandledRejection' as ShutdownReason, { reason }, /* exitCode */ 1);
    };
    process.on('uncaughtException', this.uncaughtListener);
    process.on('unhandledRejection', this.rejectionListener);

    return () => this.uninstallSignalHandlers();
  }

  /** Detach signal listeners. Safe to call without prior install. */
  uninstallSignalHandlers(): void {
    for (const [signal, handler] of this.signalHandlers) {
      process.off(signal, handler);
    }
    this.signalHandlers.clear();
    if (this.uncaughtListener) process.off('uncaughtException', this.uncaughtListener);
    if (this.rejectionListener) process.off('unhandledRejection', this.rejectionListener);
    this.uncaughtListener = undefined;
    this.rejectionListener = undefined;
  }

  // -------------------------------------------------------------------------
  // Shutdown — phased execution + hard exit guarantee
  // -------------------------------------------------------------------------

  /**
   * Run all registered tasks in phase order, then exit the process.
   * Concurrent calls coalesce — only the first call drives the
   * shutdown; others await the same promise.
   */
  shutdown(reason: ShutdownReason, details?: unknown, exitCode = 0): Promise<void> {
    // A fatal error can arrive while a clean stop is already draining.
    if (this.requestedExitCode === 0) this.requestedExitCode = exitCode;
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = this.runShutdown(reason, details);
    return this.shutdownPromise;
  }

  private async runShutdown(reason: ShutdownReason, details: unknown): Promise<void> {
    // Arm the safety net: even if our own logic hangs, this fires.
    const forceKillAt = this.opts.totalTimeoutMs + this.opts.forceKillBufferMs;
    this.forceKillTimer = setTimeout(() => {
      this.opts.logger?.error?.(
        { totalTimeoutMs: this.opts.totalTimeoutMs, forceKillBufferMs: this.opts.forceKillBufferMs },
        'shutdown safety net fired — force-exiting',
      );
      this.exit(2);
    }, forceKillAt);
    this.forceKillTimer.unref(); // don't keep the loop alive on its own

    const overallStart = performance.now();
    let aggregateError: unknown = null;

    try {
      for (const phase of PHASE_ORDER) {
        const elapsed = Math.floor(performance.now() - overallStart);
        const remaining = this.opts.totalTimeoutMs - elapsed;
        if (remaining <= 0) {
          this.opts.logger?.warn?.({ phase, elapsed }, 'total shutdown deadline reached — skipping remaining phases');
          this.emitPhaseEvent({ phase, kind: 'phase-timeout' });
          throw new LifecycleTimeoutError(phase, undefined, this.opts.totalTimeoutMs);
        }
        const phaseDeadline = Math.min(this.opts.bucketTimeoutMs, remaining);
        await this.runPhase(phase, reason, details, phaseDeadline);
      }
    } catch (err) {
      aggregateError = err;
      this.opts.logger?.error?.({ err }, 'shutdown phase aborted');
    } finally {
      if (this.forceKillTimer) {
        clearTimeout(this.forceKillTimer);
        this.forceKillTimer = null;
      }
    }

    // A deadline is incomplete shutdown even for a non-critical task.
    const finalCode = aggregateError ? 1 : this.requestedExitCode;
    this.exit(finalCode);

    if (aggregateError) throw aggregateError;
  }

  /**
   * Drive every task in `phase`. Tasks marked `parallel !== false`
   * (default true) within the phase race together; sequential tasks
   * (`parallel: false`) run after the parallel batch in registration
   * order. Already admitted peers are joined within the phase deadline.
   * A critical failure or unfinished task prevents further teardown.
   */
  private async runPhase(
    phase: LifecyclePhase,
    reason: ShutdownReason,
    details: unknown,
    phaseDeadlineMs: number,
  ): Promise<void> {
    const phaseTasks = [...this.tasks.values()]
      .filter((t) => t.phase === phase)
      .sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        return a.id.localeCompare(b.id);
      });
    if (phaseTasks.length === 0) return;

    const phaseStart = performance.now();
    this.emitPhaseEvent({ phase, kind: 'phase-start' });
    this.opts.logger?.info?.(
      { phase, tasks: phaseTasks.length, deadlineMs: phaseDeadlineMs },
      'lifecycle: phase started',
    );

    const parallelBatch = phaseTasks.filter((t) => t.parallel !== false);
    const sequentialBatch = phaseTasks.filter((t) => t.parallel === false);

    // Join admitted peers after a failure, bounded by this same deadline.
    // Promise.all would leave those hooks unaccounted for on first rejection.
    if (parallelBatch.length > 0) {
      const settled = await this.raceWithDeadline(
        Promise.allSettled(parallelBatch.map((task) => this.runTask(task, reason, details))),
        phaseDeadlineMs,
        phase,
      );
      const failures = settled.filter(result => result.status === 'rejected').map(result => result.reason);
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, `Lifecycle phase "${phase}" failed`);
    }

    // Sequential tasks fire only if we still have budget; each gets
    // whatever's left of the phase budget.
    for (const task of sequentialBatch) {
      const used = Math.floor(performance.now() - phaseStart);
      const remaining = phaseDeadlineMs - used;
      if (remaining <= 0) {
        // This task never started. Do not attribute the delay to it.
        this.emitPhaseEvent({ phase, kind: 'phase-timeout', durationMs: used });
        throw new LifecycleTimeoutError(phase, undefined, phaseDeadlineMs);
      }
      // A sequential task is the sole owner of the remaining budget. Use a
      // single named timer, so an expired phase cannot later emit task-finish.
      await this.runTask(task, reason, details, remaining);
    }

    const durationMs = Math.floor(performance.now() - phaseStart);
    this.emitPhaseEvent({ phase, kind: 'phase-finish', durationMs });
    this.opts.logger?.info?.({ phase, durationMs }, 'lifecycle: phase finished');
  }

  /**
   * Execute a single task with its individual timeout (falling back to
   * the controller default). Wraps every error so the caller can tell
   * "critical" from "ordinary" without re-inspecting the task record.
   */
  private async runTask(task: TaskRecord, reason: ShutdownReason, details: unknown, remaining = Infinity): Promise<void> {
    const taskTimeoutMs = Math.min(task.timeout ?? this.opts.defaultTaskTimeoutMs, remaining);
    const taskStart = performance.now();
    this.emitPhaseEvent({ phase: task.phase, kind: 'task-start', taskName: task.name });
    try {
      await this.raceWithDeadline(
        Promise.resolve().then(() => task.handler(reason, details)),
        taskTimeoutMs,
        task.phase,
        task.name,
      );
      const durationMs = Math.floor(performance.now() - taskStart);
      // A blocked event loop can settle the hook before the overdue timer runs.
      if (durationMs >= taskTimeoutMs) {
        this.emitPhaseEvent({ phase: task.phase, kind: 'phase-timeout', taskName: task.name, durationMs });
        throw new LifecycleTimeoutError(task.phase, task.name, taskTimeoutMs);
      }
      this.emitPhaseEvent({ phase: task.phase, kind: 'task-finish', taskName: task.name, durationMs });
    } catch (err) {
      const durationMs = Math.floor(performance.now() - taskStart);
      this.emitPhaseEvent({ phase: task.phase, kind: 'task-error', taskName: task.name, durationMs, error: err });
      this.opts.logger?.error?.({ err, taskName: task.name, phase: task.phase }, 'lifecycle: task failed');
      // A rejected hook has settled; a timed-out hook may still own resources.
      // Criticality cannot make unknown completion safe for later disposal.
      if (err instanceof LifecycleTimeoutError) throw err;
      if (task.critical) {
        throw new Error(`Critical shutdown task failed: ${task.name}`, { cause: err });
      }
      // Non-critical failures don't propagate — sibling tasks should
      // still get their chance.
    }
  }

  /**
   * Bound observation of a hook. Expiry cannot cancel arbitrary JavaScript;
   * callers must abort further teardown rather than infer completion.
   */
  private raceWithDeadline<T>(
    promise: Promise<T>,
    timeoutMs: number,
    phase: LifecyclePhase,
    taskName?: string,
  ): Promise<T> {
    let timer: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        this.emitPhaseEvent({ phase, kind: 'phase-timeout', durationMs: timeoutMs, ...(taskName ? { taskName } : {}) });
        reject(new LifecycleTimeoutError(phase, taskName, timeoutMs));
      }, timeoutMs);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  // -------------------------------------------------------------------------
  // Exit
  // -------------------------------------------------------------------------

  /** Single source of truth for process termination. */
  private exit(code: number): void {
    // Tests can suppress exit; everyone else gets out.
    if (this.opts.exitOverride) {
      const result = this.opts.exitOverride(code);
      if (result === false) return;
    }
    // We use process.exit (not exitCode + natural unwind) because the
    // whole point of shutdown is to STOP — leftover handles holding
    // sockets must not keep us alive.
    process.exit(code);
  }

  // -------------------------------------------------------------------------
  // Diagnostics
  // -------------------------------------------------------------------------

  private emitPhaseEvent(event: LifecyclePhaseEvent): void {
    try {
      this.opts.onPhaseEvent?.(event);
    } catch (err) {
      // Telemetry must never break shutdown.
      this.opts.logger?.warn?.({ err }, 'onPhaseEvent threw');
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export class LifecycleTimeoutError extends Error {
  constructor(
    public readonly phase: LifecyclePhase,
    public readonly taskName: string | undefined,
    public readonly timeoutMs: number,
  ) {
    super(
      taskName
        ? `Lifecycle task "${taskName}" timed out after ${timeoutMs}ms in phase "${phase}"; shutdown is incomplete`
        : `Lifecycle phase "${phase}" timed out after ${timeoutMs}ms; shutdown is incomplete`,
    );
    this.name = 'LifecycleTimeoutError';
  }
}

function signalReason(signal: NodeJS.Signals): ShutdownReason {
  switch (signal) {
    case 'SIGTERM':
      return 'SIGTERM' as ShutdownReason;
    case 'SIGINT':
      return 'SIGINT' as ShutdownReason;
    case 'SIGHUP':
      return 'SIGHUP' as ShutdownReason;
    default:
      return 'signal' as ShutdownReason;
  }
}
