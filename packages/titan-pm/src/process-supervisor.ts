/**
 * Process Supervisor Implementation
 *
 * Implements supervision trees for fault-tolerant process management.
 *
 * Two creation modes:
 *   1. Decorator-based: @Supervisor + @Child decorators on a class
 *   2. Config-based: ISupervisorConfig object (no decorators needed)
 *
 * Config-based mode is designed for orchestrators, process managers,
 * and other systems that create supervision trees programmatically.
 */

import { EventEmitter } from '@omnitron-dev/eventemitter';
import { Errors } from '@omnitron-dev/titan/errors';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import type {
  ISupervisorOptions,
  ISupervisorChild,
  ISupervisorConfig,
  ISupervisorChildConfig,
  IProcessManager,
  IProcessInfo,
  IProcessMetrics,
  IHealthStatus,
} from './types.js';
import { SupervisionStrategy, RestartDecision } from './types.js';
import { computeBackoff } from '@omnitron-dev/titan/utils';
import { RestartWindow } from './restart-window.js';
import { UnconfirmedSpawn } from './process-spawner.js';

import { SUPERVISOR_METADATA_KEY } from './decorators.js';

interface PendingRecovery {
  info: ISupervisorChild;
  error: Error;
  wake: PromiseWithResolvers<void>;
}

/**
 * Process supervisor for managing child processes with restart strategies.
 *
 * Events:
 *   - 'child:crash' (name, error) — child crashed
 *   - 'child:restart' (name, attempt) — child restarting
 *   - 'child:started' (name) — child successfully started
 *   - 'child:stopped' (name) — child stopped
 *   - 'child:start-failed' (name, error) — child failed to start (T#60).
 *       Emitted on every startup failure, including non-critical/optional
 *       children that no longer propagate the exception. Subscribe to
 *       observe partial-startup conditions instead of polling.
 *   - 'child:recovery-stopped' (name, error) — policy refused further recovery
 *   - 'escalate' (name, error) — critical child exceeded max restarts
 *   - 'shutdown' () — supervisor shutting down
 */
export class ProcessSupervisor extends EventEmitter {
  private children = new Map<string, { info: ISupervisorChild; proxy: any }>();
  // Desired children stay in declaration order across failed starts and partial
  // drains. Only a policy retiring a group or a supervisor stop removes them.
  private desired = new Map<string, ISupervisorChild>();
  private pendingRecovery = new Map<string, PendingRecovery>();
  private recoveryPromise: Promise<void> | null = null;
  /** Reverse lookup map for O(1) processId -> name resolution */
  private readonly processIdToName = new Map<string, string>();
  private restartCounts = new Map<string, number>();
  private restartWindows = new Map<string, RestartWindow>();
  private isStarted = false;
  private isStopping = false;
  private startPromise?: Promise<void>;
  private stopPromise?: Promise<void>;
  // A group replacement owns every affected name through the last spawn.
  private readonly replacements = new Map<string, Promise<void>>();
  // Owned by PM but never published as a running child or a service proxy.
  private readonly unconfirmed = new Map<string, string>();
  private crashHandler: ((info: IProcessInfo, error: Error) => void) | null = null;

  /**
   * Pre-resolved children for config-based creation (set by fromConfig).
   * When set, getSupervisorMetadata() is bypassed.
   */
  private configChildren: Map<string, ISupervisorChild> | null = null;

  /** Custom crash handler from config */
  private configCrashHandler: ((child: ISupervisorChild, error: Error) => Promise<RestartDecision>) | null = null;

  constructor(
    private readonly manager: IProcessManager,
    private readonly SupervisorClass: new () => any,
    private readonly options: ISupervisorOptions,
    private readonly logger: ILogger
  ) {
    super();
  }

  /**
   * Create a supervisor from a plain config object (no decorators needed).
   *
   * Maps ISupervisorChildConfig[] to ISupervisorChild[] (the internal format)
   * and bypasses decorator metadata resolution.
   */
  static fromConfig(manager: IProcessManager, config: ISupervisorConfig, logger: ILogger): ProcessSupervisor {
    // Placeholder class — supervisor doesn't use it in config mode
    class ConfigSupervisor {}

    const supervisor = new ProcessSupervisor(
      manager,
      ConfigSupervisor,
      {
        strategy: config.strategy,
        maxRestarts: config.maxRestarts,
        window: config.window,
        backoff: config.backoff,
      },
      logger
    );

    // Map config children to internal ISupervisorChild format
    supervisor.configChildren = new Map();
    for (const child of config.children) {
      supervisor.configChildren.set(child.name, configChildToInternal(child));
    }

    if (config.onChildCrash) {
      supervisor.configCrashHandler = config.onChildCrash;
    }

    return supervisor;
  }

  // ============================================================================
  // Lifecycle
  // ============================================================================

  start(): Promise<void> {
    if (this.isStopping || this.stopPromise) return Promise.reject(new Error('Cannot start a stopping supervisor'));
    if (this.startPromise) return this.startPromise;
    if (this.isStarted) return Promise.resolve();
    if (this.crashHandler) return Promise.reject(new Error('Stop the partially started supervisor before retrying'));
    // Publish the operation before manager callbacks can synchronously re-enter.
    this.startPromise = Promise.resolve().then(() => this.doStart()).finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    this.logger.info({ supervisor: this.SupervisorClass.name }, 'Starting supervisor');

    // Resolve children: config-based or decorator-based
    const childrenMap = this.configChildren ?? this.getDecoratorChildren();
    this.desired = new Map(childrenMap);

    // Watch from the first spawn. A sibling may crash before startup finishes.
    this.setupMonitoring();

    // Start child processes in order
    for (const [name, childDef] of childrenMap) {
      await this.startChild(name, childDef);
    }

    this.isStarted = true;
    this.beginRecovery();
  }

  stop(): Promise<void> {
    return this.beginStop(true);
  }

  private beginStop(joinRecovery: boolean): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.isStopping = true;
    this.stopPromise = Promise.resolve().then(() => this.stopInternal(joinRecovery)).finally(() => {
      this.stopPromise = undefined;
    });
    return this.stopPromise;
  }

  private async stopInternal(joinRecovery: boolean): Promise<void> {
    // Join startup even after a partial failure. It may still own earlier children.
    if (this.startPromise) await this.startPromise.catch(() => undefined);
    if (!this.isStarted && !this.children.size && !this.unconfirmed.size && !this.crashHandler && !this.recoveryPromise) {
      this.isStopping = false;
      return;
    }

    this.logger.info({ supervisor: this.SupervisorClass.name }, 'Stopping supervisor');
    this.emit('shutdown');

    if (this.crashHandler) {
      this.manager.off('process:crash', this.crashHandler);
      this.crashHandler = null;
    }

    for (const name of this.pendingRecovery.keys()) this.cancelRecovery(name);
    // A restart may already be waiting for a child to become ready. Join it
    // before taking the shutdown inventory, so no late child escapes stop().
    if (joinRecovery) await this.recoveryPromise;
    // Targeted repairs may run outside the recovery loop. A failed drain retains
    // its child, so the shutdown inventory below still attempts its cleanup.
    await Promise.allSettled(new Set(this.replacements.values()));

    // Attempt every child, retain failed ownership, and keep recovery disabled
    // until a retry has confirmed the entire supervisor is down.
    const failures: unknown[] = [];
    for (const name of [...this.children.keys(), ...this.unconfirmed.keys()].reverse()) {
      try { await this.stopChild(name); } catch (error) { failures.push(error); }
    }
    if (failures.length) {
      throw new AggregateError(failures, `Supervisor stop incomplete: ${failures.map(String).join('; ')}`);
    }

    this.isStarted = false;
    this.desired.clear();
    this.pendingRecovery.clear();
    this.isStopping = false;
  }

  // A pending decision and its backoff belong to just one failure. A targeted
  // repair supersedes both before the replacement starts, even if it too fails.
  private cancelRecovery(name: string): void {
    const failure = this.pendingRecovery.get(name);
    this.pendingRecovery.delete(name);
    failure?.wake.resolve();
  }

  restartChild(name: string): Promise<void> {
    const current = this.replacements.get(name);
    if (current) return current;
    if (!this.isStarted || this.isStopping) return Promise.resolve();
    const definition = this.desired.get(name);
    if (!definition) return Promise.resolve();
    return this.replace([[name, definition]], false);
  }

  // ============================================================================
  // Public API — child access, scaling, metrics
  // ============================================================================

  /** Get child proxy by name */
  getChildProxy(name: string): any | null {
    return this.children.get(name)?.proxy ?? null;
  }

  /** Get all child names */
  getChildNames(): string[] {
    return Array.from(this.children.keys());
  }

  /** Get PM process ID for a child */
  getChildProcessId(name: string): string | null {
    const child = this.children.get(name);
    if (!child) return null;
    return (child.proxy as any)?.__processId ?? null;
  }

  /** Get all PM process IDs across all children */
  getAllProcessIds(): string[] {
    const ids: string[] = [];
    for (const child of this.children.values()) {
      const id = (child.proxy as any)?.__processId;
      if (id) ids.push(id);
    }
    return ids;
  }

  /** Get restart count for a child */
  getRestartCount(name: string): number {
    return this.restartCounts.get(name) ?? 0;
  }

  /** Scale a pool child */
  async scaleChild(name: string, size: number): Promise<void> {
    const child = this.children.get(name);
    if (!child) throw Errors.notFound('Supervisor child', name);

    if (!child.info.pool) {
      throw Errors.badRequest(`Child '${name}' is not a pool — cannot scale`);
    }

    if (typeof child.proxy?.scale === 'function') {
      await child.proxy.scale(size);
    }
  }

  /** Get metrics for a child via PM */
  async getChildMetrics(name: string): Promise<IProcessMetrics | null> {
    const processId = this.getChildProcessId(name);
    if (!processId) return null;
    return this.manager.getMetrics(processId);
  }

  /** Get health for a child via PM */
  async getChildHealth(name: string): Promise<IHealthStatus | null> {
    const processId = this.getChildProcessId(name);
    if (!processId) return null;
    return this.manager.getHealth(processId);
  }

  /** Whether supervisor is running */
  get running(): boolean {
    return this.isStarted;
  }

  // ============================================================================
  // Private — Child lifecycle
  // ============================================================================

  private async startChild(name: string, childDef: ISupervisorChild): Promise<void> {
    this.logger.debug({ child: name }, 'Starting child process');

    try {
      let proxy;

      // A child's logger is built from `options.logLevel`, defaulting to
      // `info` — and NOTHING set that option, so every worker logged at info
      // however the application was configured.
      //
      // Measured on the stand: messaging with `logger.level: error` emitted 14
      // lines on a boot, all info, all `module=netron`, all from child
      // processes (`processName: acme/dev/messaging/http`) — zero from the app
      // itself, which honours the level correctly. An operator who turns the
      // level down does not quiet the request path, which is the component
      // that was logging a rejected sign-in's password until 1ddde84.
      //
      // The parent knows its own level; the child should start where the
      // parent is. An explicit `logLevel` still wins, so a noisy child can be
      // turned up on its own.
      const parentLevel = this.logger.getLevel?.();
      const withLevel = (opts: any) =>
        parentLevel && !opts?.logLevel ? { ...(opts ?? {}), logLevel: parentLevel } : opts;

      if (childDef.pool) {
        // A pool builds each worker from `poolOptions.spawnOptions`, not from
        // the pool options themselves — setting it on the root would be a
        // field nothing reads, which is the shape this whole change exists to
        // remove.
        proxy = await this.manager.pool(childDef.processClass, {
          ...childDef.pool,
          spawnOptions: withLevel(childDef.pool.spawnOptions),
        });
      } else {
        // Create single process
        proxy = await this.manager.spawn(childDef.processClass, withLevel(childDef.options));
      }

      this.children.set(name, { info: childDef, proxy });
      this.cancelRecovery(name);
      // P1-D — DO NOT reset `restartCounts` on successful start.
      // Pre-fix this zeroed the counter every time a child came back
      // up, so a crash → quick-restart → 2s of life → crash → restart
      // loop never tripped `maxRestarts` because the counter never
      // accumulated. The sliding-window `restartTimestamps` (below)
      // is the source of truth for the circuit-breaker; the lifetime
      // counter is for reporting (UI "restarts since boot"). Keep
      // the lifetime view monotonic so operators see the real
      // history. Only initialise when missing (first start).
      if (!this.restartCounts.has(name)) {
        this.restartCounts.set(name, 0);
      }

      // Add to reverse lookup map for O(1) crash handling
      const processId = (proxy as any).__processId;
      if (processId) {
        this.processIdToName.set(processId, name);
      }

      this.emit('child:started', name);
    } catch (error) {
      if (error instanceof UnconfirmedSpawn) this.unconfirmed.set(name, error.processId);
      this.logger.error({ err: error, child: name }, 'Failed to start child process');

      // Report optional and critical failures before applying their policies.
      this.emit('child:start-failed', name, error as Error);

      // Required critical startup still fails the supervisor immediately.
      // Once running, failed restarts consume the same budget as crashes.
      if (!this.isStarted && !childDef.optional && childDef.critical) {
        throw error;
      }
      this.queueRecovery(name, childDef, error as Error);
    }
  }

  private async stopChild(name: string): Promise<void> {
    if (this.unconfirmed.has(name)) {
      await this.confirmTermination(name);
      return;
    }
    const child = this.children.get(name);
    if (!child) return;

    this.logger.debug({ child: name, shutdownTimeout: child.info.shutdownTimeout }, 'Stopping child process');

    const processId = (child.proxy as any).__processId;
    try {
      if (processId) {
        // Always use the manager so termination, registry and monitors share
        // one cleanup path, including per-child shutdown deadlines.
        if (typeof child.info.shutdownTimeout === 'number') {
          await this.manager.kill(processId, 'SIGTERM', { shutdownTimeout: child.info.shutdownTimeout });
        } else {
          await this.manager.kill(processId);
        }
      } else if (typeof child.proxy?.destroy === 'function') {
        await child.proxy.destroy();
      } else {
        throw new Error(`Child '${name}' has no process identity or owned pool to stop`);
      }
      if (processId) this.processIdToName.delete(processId);
      this.children.delete(name);
      this.emit('child:stopped', name);
    } catch (error) {
      this.logger.error({ err: error, child: name }, 'Failed to stop child process');
      throw error;
    }
  }

  private async confirmTermination(name: string): Promise<void> {
    const id = this.unconfirmed.get(name);
    if (!id) return;
    if (!await this.manager.kill(id, 'SIGTERM', { shutdownTimeout: this.desired.get(name)?.shutdownTimeout }))
      throw Error(`Cannot confirm termination of failed startup for '${name}'`);
    this.unconfirmed.delete(name);
  }

  // ============================================================================
  // Private — Crash handling
  // ============================================================================

  private setupMonitoring(): void {
    this.crashHandler = (info: IProcessInfo, error: Error) => {
      try {
        const name = this.processIdToName.get(info.id);
        if (!name) return;
        const child = this.children.get(name);
        if (!child) return;
        this.emit('child:crash', name, error);
        // A duplicate report must not push the original deadline back.
        if (!this.pendingRecovery.has(name)) this.queueRecovery(name, child.info, error);
      } catch (handlerError) {
        this.logger.error({ err: handlerError, originalError: String(error) }, 'Error in crash handler');
      }
    };

    this.manager.on('process:crash', this.crashHandler);
  }

  private queueRecovery(name: string, info: ISupervisorChild, error: Error): void {
    if (this.isStopping || !this.desired.has(name)) return;
    this.cancelRecovery(name);
    this.pendingRecovery.set(name, { info, error, wake: Promise.withResolvers<void>() });
    this.beginRecovery();
  }

  /** One recovery loop also serializes ONE_FOR_ALL/REST_FOR_ONE sibling changes. */
  private beginRecovery(): void {
    if (this.recoveryPromise || !this.isStarted || this.isStopping || !this.pendingRecovery.size) return;
    // A policy may synchronously report a peer failure. Reserve the loop first.
    this.recoveryPromise = Promise.resolve().then(() => this.drainRecovery()).catch((error: unknown) => {
      this.logger.error({ err: error }, 'Supervisor recovery failed');
    }).finally(() => {
      this.recoveryPromise = null;
      this.beginRecovery();
    });
  }

  private async drainRecovery(): Promise<void> {
    while (this.isStarted && !this.isStopping && this.pendingRecovery.size) {
      const [name, failure] = this.pendingRecovery.entries().next().value!;
      const replacing = this.replacements.get(name);
      if (replacing) {
        // A crash from a draining PID is superseded at publication. A crash
        // from its replacement must still be handled once startup completes.
        await replacing.catch(() => undefined);
        continue;
      }
      try {
        await this.handleChildCrash(name, failure);
      } catch (error) {
        this.logger.error({ err: error, child: name, originalError: String(failure.error) }, 'Error in crash handler');
        this.emit('child:recovery-stopped', name,
          new Error(`Recovery policy failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error }));
      } finally {
        if (this.pendingRecovery.get(name) === failure) this.pendingRecovery.delete(name);
      }
    }
  }

  private async handleChildCrash(name: string, failure: PendingRecovery): Promise<void> {
    const { info: childDef, error } = failure;
    this.logger.error({ err: error, child: name }, 'Child process crashed');

    // A policy may never settle. Release the serial recovery loop on a
    // targeted repair or stop, still observing a late rejection from the policy.
    let decision: RestartDecision | void;
    try {
      decision = await Promise.race([this.getRestartDecision(name, childDef, error), failure.wake.promise]);
    } catch (cause) {
      // Only an obsolete policy can be ignored. Once a restart has been
      // admitted its own errors must still reach child:recovery-stopped.
      if (this.pendingRecovery.get(name) !== failure) return;
      throw cause;
    }
    if (this.pendingRecovery.get(name) !== failure) return;

    switch (decision) {
      case RestartDecision.RESTART:
        await this.performRestart(name, failure);
        break;
      case RestartDecision.ESCALATE:
        await this.escalateFailure(name, error);
        break;
      case RestartDecision.SHUTDOWN:
        this.logger.info('Shutting down supervisor due to child failure');
        // A shutdown originating in this loop cannot join its own promise.
        if (!this.stopPromise) await this.beginStop(false);
        break;
      case RestartDecision.IGNORE:
      default:
        this.emit('child:recovery-stopped', name, error);
        break;
    }
  }

  private restartWindow(name: string): RestartWindow {
    let window = this.restartWindows.get(name);
    if (!window) { window = new RestartWindow(); this.restartWindows.set(name, window); }
    return window;
  }

  private async getRestartDecision(name: string, childDef: ISupervisorChild, error: Error): Promise<RestartDecision> {
    const window = this.options.window || 60_000;

    const recent = this.restartWindow(name).recent(window);

    // User-supplied policies take precedence over the framework default.
    // The window budget below is only the *fallback* for callers that don't
    // wire a custom crash handler — anyone who has explicitly chosen a
    // policy (config or decorator) owns the decision and the framework
    // must consult them on every crash.
    if (this.configCrashHandler) {
      return this.configCrashHandler(childDef, error);
    }

    const supervisor = new this.SupervisorClass();
    if (typeof supervisor.onChildCrash === 'function') {
      return supervisor.onChildCrash({ ...childDef, name }, error);
    }

    // Default framework policy: window-based budget. Crash rate exceeded
    // → escalate (critical) or give up (non-critical).
    // `??`, not `||`: `maxRestarts: 0` means "do not restart this child",
    // which is a deliberate choice for a one-shot job or a process where an
    // automatic restart is unsafe. `||` replaced it with 3, so the supervisor
    // restarted three times in defiance of the instruction. The comparison
    // below already handles zero correctly — `recent.length >= 0` is always
    // true, so every crash escalates or is ignored rather than restarted.
    const maxRestarts = this.options.maxRestarts ?? 3;
    if (recent >= maxRestarts) {
      this.logger.warn(
        { child: name, recent, maxRestarts, windowMs: window },
        'Child crash rate exceeded restart budget'
      );
      return childDef.critical ? RestartDecision.ESCALATE : RestartDecision.IGNORE;
    }

    return RestartDecision.RESTART;
  }

  private async performRestart(name: string, failure: PendingRecovery): Promise<void> {
    const strategy = this.options.strategy || SupervisionStrategy.ONE_FOR_ONE;

    const count = (this.restartCounts.get(name) || 0) + 1;
    const window = this.options.window || 60_000;
    const recentCount = this.restartWindow(name).recent(window) + 1;

    const delayMs = this.computeBackoffDelay(recentCount);
    if (delayMs > 0) {
      this.logger.debug({ child: name, count, recentCount, delayMs }, 'Backing off before restart');
      const timer = setTimeout(failure.wake.resolve, delayMs);
      try {
        await failure.wake.promise;
      } finally {
        clearTimeout(timer);
      }
    }
    if (this.pendingRecovery.get(name) !== failure || this.isStopping || !this.isStarted) return;
    this.pendingRecovery.delete(name);

    // Charge the attempt only once the cancellable wait admitted a real restart.
    this.restartWindow(name).record(window);
    this.restartCounts.set(name, count);
    // Reserve every affected name before a restart listener can request a
    // second repair. Independent children may still be repaired concurrently.
    const replacing = strategy === SupervisionStrategy.ONE_FOR_ALL || strategy === SupervisionStrategy.REST_FOR_ONE
      ? this.replace(this.affectedChildren(name, strategy), strategy === SupervisionStrategy.ONE_FOR_ALL)
      : this.restartChild(name);
    this.emit('child:restart', name, count);
    await replacing;
  }

  /**
   * Compute the inter-restart delay for the Nth restart of a child (T#53).
   *
   * Honours `options.backoff`:
   *   - type: 'exponential' (default), 'linear', or 'fixed'
   *   - initial: starting delay in ms (default 300ms)
   *   - factor: growth multiplier (default 2 for exponential, 1 for linear)
   *   - max: hard cap in ms (default 30s)
   *
   * The Nth restart of a child during a steady crash loop pays roughly
   * `initial × factor^(N-1)` ms — by the time crashes are pathological,
   * the supervisor is sleeping the full `max` between attempts and the
   * sliding-window budget has time to trip.
   */
  private computeBackoffDelay(restartCount: number): number {
    // Delegate to the shared backoff library so supervisor +
    // classic-mode + any other consumer use the same math. Pre-fix
    // an inline copy here diverged from OrchestratorService's
    // version (different `initial` defaults — 300 vs 1000 ms — so a
    // classic-mode crash waited 3.3× longer than a bootstrap-mode
    // crash for the same config).
    if (!this.options.backoff) return 0;
    return computeBackoff(restartCount, this.options.backoff);
  }

  private replace(entries: Array<[string, ISupervisorChild]>, stopAllFirst: boolean): Promise<void> {
    const prior = new Set<Promise<void>>();
    for (const [name] of entries) {
      this.cancelRecovery(name);
      const active = this.replacements.get(name);
      if (active) prior.add(active);
    }

    // Reserve the group synchronously. An earlier repair may still be publishing
    // a child, so join it before reading any of the group's process identities.
    const operation = Promise.allSettled(prior).then(async () => {
      // A failed handshake may have left a job owner alive. Confirm its exit
      // before touching a healthy sibling, even on a group restart.
      for (const [name] of entries) {
        if (this.unconfirmed.has(name)) await this.confirmTermination(name);
      }
      if (stopAllFirst) {
        for (const [name] of entries) await this.stopChild(name);
      }
      for (const [name, definition] of entries) {
        if (this.isStopping || !this.desired.has(name)) return;
        if (!stopAllFirst) await this.stopChild(name);
        if (this.isStopping || !this.desired.has(name)) return;
        await this.startChild(name, definition);
      }
    }).finally(() => {
      for (const [name] of entries) {
        if (this.replacements.get(name) === operation) this.replacements.delete(name);
      }
    });
    for (const [name] of entries) this.replacements.set(name, operation);
    return operation;
  }

  private affectedChildren(failed: string, strategy: SupervisionStrategy): Array<[string, ISupervisorChild]> {
    const entries = [...this.desired];
    if (strategy === SupervisionStrategy.ONE_FOR_ALL) return entries;
    const index = entries.findIndex(([name]) => name === failed);
    return index < 0 ? [] : entries.slice(index);
  }

  private async escalateFailure(name: string, error: Error): Promise<void> {
    const strategy = this.options.strategy ?? SupervisionStrategy.ONE_FOR_ONE;
    const retired = strategy === SupervisionStrategy.ONE_FOR_ALL || strategy === SupervisionStrategy.REST_FOR_ONE
      ? this.affectedChildren(name, strategy) : [];
    // Retire the affected names before notifying listeners. Other siblings can
    // still report crashes while these children are draining.
    for (const [child] of retired) {
      this.desired.delete(child);
      this.cancelRecovery(child);
    }
    this.logger.error({ child: name, error }, 'Child failure escalated');
    this.emit('escalate', name, error);
    for (const [child] of retired) {
      const replacing = this.replacements.get(child);
      if (replacing) await replacing.catch(() => undefined);
      await this.stopChild(child).catch(err =>
        this.logger.error({ err, child }, 'Error stopping sibling during escalation')
      );
    }
  }

  // ============================================================================
  // Private — Metadata resolution
  // ============================================================================

  /**
   * Get children from @Supervisor/@Child decorator metadata.
   * Only used in decorator-based mode (configChildren is null).
   */
  private getDecoratorChildren(): Map<string, ISupervisorChild> {
    const metadata = Reflect.getMetadata(SUPERVISOR_METADATA_KEY, this.SupervisorClass);
    if (!metadata) {
      throw Errors.notFound('Supervisor metadata', this.SupervisorClass.name);
    }

    // Resolve process classes from property values
    const instance = new this.SupervisorClass();
    if (metadata.children) {
      for (const [key, childDef] of metadata.children) {
        const propertyKey = (childDef as any).propertyKey || key;
        const processClass = (instance as any)[propertyKey];
        if (processClass) {
          childDef.processClass = processClass;
        }
      }
    }

    return metadata.children ?? new Map();
  }
}

// ============================================================================
// Helpers
// ============================================================================

/** Convert config child to internal ISupervisorChild format */
function configChildToInternal(child: ISupervisorChildConfig): ISupervisorChild {
  return {
    name: child.name,
    processClass: child.process,
    options: child.spawnOptions as any,
    pool: child.poolOptions,
    critical: child.critical,
    optional: child.optional,
    shutdownTimeout: child.shutdownTimeout,
  };
}
