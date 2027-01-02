/**
 * Process Manager Implementation
 *
 * Core class that manages process lifecycle, spawning processes as Netron services,
 * and providing type-safe inter-process communication.
 */

import { EventEmitter } from '@omnitron-dev/eventemitter';
import path from 'node:path';

import { Injectable } from '@omnitron-dev/titan/decorators';
import { Errors } from '@omnitron-dev/titan/errors';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import { isOperationalError, createOperationalErrorRecorder, isProcessAlive, withTimeout } from '@omnitron-dev/titan/utils';

import type {
  IProcessManager,
  IProcessOptions,
  IProcessInfo,
  ServiceProxy,
  IProcessPool,
  IProcessPoolOptions,
  IProcessMetrics,
  IHealthStatus,
  IProcessManagerConfig,
  ISupervisorOptions,
  ISupervisorConfig,
  IProcessMetadata,
  IWorkerHandle,
} from './types.js';

import { ProcessStatus } from './types.js';

import { PROCESS_METADATA_KEY, WORKFLOW_METADATA_KEY } from './decorators.js';
import { ProcessPool } from './process-pool.js';
import { ProcessSupervisor } from './process-supervisor.js';
import { ProcessWorkflow } from './process-workflow.js';
import { ServiceProxyHandler } from './service-proxy.js';
import { ProcessSpawnerFactory, UnconfirmedSpawn } from './process-spawner.js';
import { generateUuidV7 } from '@omnitron-dev/titan/utils';
import type { IProcessSpawner } from './types.js';
import { ProcessRegistry } from './process-registry.js';
import { ProcessMetricsCollector } from './process-metrics.js';
import { ProcessHealthChecker } from './process-health.js';
import type { ProcessOutputContext } from './output-capture.js';

/**
 * Main Process Manager implementation
 */
@Injectable()
export class ProcessManager extends EventEmitter implements IProcessManager {
  private readonly processes = new Map<string, IProcessInfo>();
  private readonly workers = new Map<string, IWorkerHandle>();
  private readonly serviceProxies = new Map<string, ServiceProxy<unknown>>();
  private readonly pools = new Map<string, ProcessPool<unknown>>();
  /**
   * Spawns that have not yet produced a WorkerHandle, by processId.
   *
   * `kill()` terminates `this.workers.get(processId)` — and that entry does
   * not exist until `spawner.spawn()` resolves, which is after the child has
   * reported ready. So killing a process that was still starting terminated
   * nothing, deleted the bookkeeping, and returned `true`: the caller was told
   * the process was gone while the real OS child went on booting, bound its
   * port, opened its database connections, and then registered ITSELF as
   * RUNNING from the tail of `spawn()` that was still running. `shutdown()`
   * kills every entry in `this.processes`, PENDING ones included, so a stack
   * stopped while anything was still coming up left that child alive behind an
   * "everything stopped" report.
   *
   * A spawn in flight owns its handle, so `kill()` records the intent in
   * `killRequested` and waits here; `spawn()` honours it the moment it has
   * something to terminate.
   */
  private readonly inFlightSpawns = new Map<string, Promise<void>>();
  private readonly killRequested = new Set<string>();
  private isShuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;
  private readonly initializingPools = new Set<Promise<void>>();

  private readonly registry: ProcessRegistry;
  private readonly spawner: IProcessSpawner;
  private readonly metricsCollector: ProcessMetricsCollector;
  private readonly healthChecker: ProcessHealthChecker;
  /**
   * Defense-in-depth liveness sweep. WorkerHandle's `exit` event
   * is the primary signal that a child died (commit 2a69267).
   * This periodic sweep covers the edge cases where that signal
   * misfires — kernel signal races, file-descriptor exhaustion,
   * the libuv reaper getting wedged. Every interval we ask the
   * OS "is this pid alive" via `isProcessAlive` (signal 0); when
   * the answer is "no" but our state still says RUNNING, we
   * synthesize the missing crash event so the supervisor restart
   * loop kicks in. Pre-fix this exact case produced workers
   * reported as "online" indefinitely after a real death.
   */
  private livenessSweepTimer?: NodeJS.Timeout;

  constructor(
    private readonly logger: ILogger,
    private readonly config: IProcessManagerConfig = {}
  ) {
    super();

    // Initialize sub-components
    this.registry = new ProcessRegistry();

    // Use factory to create appropriate spawner
    this.spawner = ProcessSpawnerFactory.create(this.logger, this.config);

    this.metricsCollector = new ProcessMetricsCollector(this.logger);
    this.healthChecker = new ProcessHealthChecker(this.logger);

    // Start the defensive liveness sweep. Interval is intentionally
    // longer than the primary exit-event path's response time — this
    // is a backstop, not a polling-driven supervisor. The unref() so
    // the timer doesn't keep the event loop alive when the host
    // process has nothing else to do.
    const sweepInterval = this.config.livenessSweepIntervalMs ?? 30_000;
    if (sweepInterval > 0) {
      this.livenessSweepTimer = setInterval(() => {
        this.sweepDeadWorkers();
      }, sweepInterval);
      if (typeof this.livenessSweepTimer.unref === 'function') {
        this.livenessSweepTimer.unref();
      }
    }

    // Setup shutdown handlers only when explicitly opted in.
    // PM is a library component — the daemon (or top-level app) should own
    // process signal handling. Default: off.
    if (config.handleSignals === true) {
      this.setupShutdownHandlers();
    }
  }

  /**
   * Defensive sweep: scan every tracked worker, ask the OS
   * whether its pid is still alive (signal 0), and if a process
   * we think is RUNNING is actually gone, synthesize the missing
   * `process:crash` event so the supervisor restart loop fires.
   *
   * Idempotency
   * -----------
   * If the primary exit-event path fires before the sweep does,
   * the worker will already have been removed from
   * `this.workers` by the time the sweep iterates — nothing to
   * detect. If the sweep fires first, it emits `process:crash`;
   * the consumer flow then removes the worker from the registry
   * and `this.workers`. Either way, exactly one crash event is
   * emitted per physical death.
   *
   * Worker_thread caveat
   * --------------------
   * Worker threads run inside the parent process and have no
   * separate pid (`handle.pid` is `undefined`). We skip them —
   * their lifecycle is observable via the parent's own state.
   * Only OS-process workers benefit from the kill-0 backstop.
   */
  private sweepDeadWorkers(): void {
    if (this.isShuttingDown) return;
    for (const [processId, handle] of this.workers) {
      const pid = handle.pid;
      if (typeof pid !== 'number') continue; // worker_thread — skip
      if (isProcessAlive(pid)) continue;
      const processInfo = this.registry.get(processId);
      if (!processInfo) continue;
      if (
        processInfo.status === ProcessStatus.RUNNING ||
        processInfo.status === ProcessStatus.STARTING
      ) {
        this.logger.warn(
          { processId, pid, name: processInfo.name },
          'Liveness sweep detected dead worker — primary exit signal missed; synthesizing process:crash'
        );
        const error = new Error(`Worker '${processInfo.name}' (pid ${pid}) detected as dead by liveness sweep`);
        processInfo.status = ProcessStatus.FAILED;
        processInfo.errors = [...(processInfo.errors ?? []), error];
        this.emit('process:crash', processInfo, error);
      }
    }
  }

  /**
   * Spawn a new process as a Netron service
   */
  async spawn<T>(
    processPathOrClass: string | (new (...args: any[]) => T),
    options: IProcessOptions = {}
  ): Promise<ServiceProxy<T>> {
    this.assertOpen();
    const processId = generateUuidV7();

    // Handle both string path and class
    let ProcessClass: (new (...args: any[]) => T) | null = null;
    let processName: string;

    if (typeof processPathOrClass === 'string') {
      // File path case - we'll use the name from options or derive from path
      processName = options.name || path.basename(processPathOrClass, '.js');
    } else {
      // Class constructor case
      ProcessClass = processPathOrClass;
      processName = ProcessClass.name;
    }

    const processMetadata = ProcessClass ? this.getProcessMetadata(ProcessClass) : undefined;
    // Admission belongs to the parent. Do not serialize its closure into the
    // worker options/config or announce a process that has not been admitted.
    const { beforeSpawn, observeInternalServices, ...mergedOptions } = this.mergeOptions(processMetadata, options);
    if (beforeSpawn) {
      await beforeSpawn();
      this.assertOpen();
    }

    // Create process info
    const processInfo: IProcessInfo = {
      id: processId,
      name: mergedOptions.name || processName,
      status: ProcessStatus.PENDING,
      startTime: Date.now(),
      // No restartCount: this component never increments one, so writing 0
      // here published "has never restarted" about every process it knows.
      // `ProcessSupervisor.getRestartCount(name)` is the counter that moves.
    };

    this.processes.set(processId, processInfo);

    try {
      // Update status
      processInfo.status = ProcessStatus.STARTING;
      this.emit('process:spawn', processInfo);

      // Spawn the process with unified interface
      const spawnTask = this.spawnAndHonourKill(processId, processInfo, processPathOrClass, {
        // The spawner and worker consume the same process contract. A manual
        // field list lost cwd, logLevel, shutdownTimeout, allMethodsPublic
        // and requestTimeout even though they were present in `config`.
        ...mergedOptions,
        processId,
        ...(observeInternalServices && { observeInternalServices }),
        // Retained for custom/mock spawners using the legacy constructor alias.
        config: mergedOptions,
        transport: this.mapTransport(mergedOptions.netron?.transport),
        host: mergedOptions.netron?.host,
        // The sandbox request, NOT the spawn strategy. These are two different
        // vocabularies that both spell one of their values 'none'; forwarding
        // the sandbox into the strategy slot meant `security.isolation: 'none'`
        // silently selected the in-process strategy, which skips the Netron
        // management client. The strategy comes from the manager config.
        isolation: this.config.isolation,
        sandbox: mergedOptions.security?.isolation,
      }).catch((error: unknown) => {
        // Keep an unconfirmed process out of discovery, but take ownership
        // before releasing the in-flight barrier to a waiting kill().
        if (error instanceof UnconfirmedSpawn) {
          const handle = error.takeHandle();
          this.workers.set(processId, handle);
          if (typeof handle.pid === 'number') processInfo.pid = handle.pid;
        }
        throw error;
      });
      // Settles only after the handle is in hand AND any kill that arrived
      // meanwhile has been honoured, so a `kill()` awaiting this promise
      // returns to a child that is really dead.
      this.inFlightSpawns.set(
        processId,
        spawnTask.then(
          () => undefined,
          () => undefined
        )
      );
      let handle: IWorkerHandle;
      try {
        handle = await spawnTask;
      } finally {
        this.inFlightSpawns.delete(processId);
      }

      // Store references
      this.workers.set(processId, handle);

      // Wire post-spawn lifecycle: an unexpected exit now routes
      // back through `process:crash`, the same event consumed by
      // ProcessSupervisor's restart loop. Pre-fix this event fired
      // ONLY when the initial spawn threw — a worker that crashed
      // 10 minutes after going online produced zero observable
      // signal, and omnitron's `list`/`getInfo` happily kept
      // reporting "online" until a manual restart.
      handle.onExit?.((info) => {
        processInfo.status = ProcessStatus.STOPPED;
        if (info.expected) return;
        const reason = info.signal
          ? `signal ${info.signal}`
          : info.code !== null
            ? `exit code ${info.code}`
            : 'unknown cause';
        const error = new Error(`Worker '${processInfo.name}' crashed (${reason})`);
        (error as any).exit = info;
        processInfo.status = ProcessStatus.FAILED;
        processInfo.errors = [...(processInfo.errors ?? []), error];
        this.emit('process:crash', processInfo, error);
      });

      // Check if worker is already running
      if (handle.status === ProcessStatus.RUNNING) {
        processInfo.status = ProcessStatus.RUNNING;
      } else {
        // Wait for process to be ready
        await this.waitForProcessReady(processId);
      }

      // Use proxy from handle if available, or create one
      const proxy =
        (handle.proxy as ServiceProxy<T>) ||
        (await this.createServiceProxy<T>(ProcessClass, processId, null, mergedOptions));

      this.serviceProxies.set(processId, proxy);

      // Register in the registry for discovery
      this.registry.register(processInfo);

      // Update status — use actual child PID, not daemon PID.
      //
      // The `?? process.pid` fallback that used to be here did precisely what
      // this comment forbids: a worker thread has no pid of its own
      // (`handle.pid` is `undefined` by contract), so every thread-backed
      // worker was reported as running under the DAEMON's pid. Consumers then
      // asked the OS about that pid and were told, correctly, that it is alive
      // — so a dead worker read as healthy — and anything sampling `ps` for
      // memory or cpu measured the daemon instead of the worker.
      //
      // `IProcessInfo.pid` is optional. Absent is the honest answer for a
      // thread, and it is the one `sweepDeadWorkers` already relies on: it
      // skips handles whose pid is not a number rather than probing a made-up
      // one. A fabricated pid is worse than a missing one, because every
      // downstream check keeps answering — about the wrong process.
      processInfo.status = ProcessStatus.RUNNING;
      if (typeof handle.pid === 'number') {
        processInfo.pid = handle.pid;
      } else {
        delete processInfo.pid;
      }
      this.emit('process:ready', processInfo);

      // Setup monitoring
      if (mergedOptions.health?.enabled) {
        this.healthChecker.startMonitoring(processId, proxy, mergedOptions.health);
      }

      if (mergedOptions.observability?.metrics) {
        this.metricsCollector.startCollection(processId, proxy);
      }

      return proxy;
    } catch (error) {
      // A spawn we aborted ourselves is not a crash. Emitting one here fed the
      // supervisor's restart loop the very child we had just been told to
      // stop, and marked a deliberately-stopped process FAILED.
      if ((error as { stoppedDuringStartup?: boolean }).stoppedDuringStartup) {
        processInfo.status = ProcessStatus.STOPPED;
        processInfo.endTime = Date.now();
        throw error;
      }
      processInfo.status = ProcessStatus.FAILED;
      processInfo.errors = [error as Error];
      this.emit('process:crash', processInfo, error);
      throw error;
    }
  }

  /**
   * Create a process pool for load balancing
   */
  async pool<T>(
    processPathOrClass: string | (new (...args: any[]) => T),
    options: IProcessPoolOptions = {}
  ): Promise<IProcessPool<T>> {
    this.assertOpen();
    const pool = new ProcessPool<T>(this, processPathOrClass, options, this.logger);

    // Track before initialization: shutdown also owns pools still spawning.
    // Track pool for graceful shutdown
    const poolId = `pool-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    this.pools.set(poolId, pool as ProcessPool<unknown>);

    // Remove from tracking when pool is destroyed
    pool.on('pool:destroyed', () => {
      this.pools.delete(poolId);
    });
    const initializing = pool.initialize();
    this.initializingPools.add(initializing);
    try {
      await initializing;
      if (this.isShuttingDown) {
        await pool.destroy();
        this.assertOpen();
      }
    } catch (error) {
      // A rejected caller never receives the pool. Retire every worker already
      // admitted by partial initialization; keep the PM's ownership on failure.
      try { await pool.destroy(); }
      catch (cleanupError) {
        throw new AggregateError([error, cleanupError],
          `Pool initialization failed and worker cleanup is unconfirmed: ${String(error)}; ${String(cleanupError)}`,
          { cause: cleanupError });
      }
      throw error;
    } finally { this.initializingPools.delete(initializing); }

    // Create a proxy that allows direct method calls on the pool
    // The proxy implements the full IProcessPool<T> interface including ServiceProxy<T> methods
    type PoolMethod = (...args: unknown[]) => unknown;
    const boundMethods = new WeakMap<PoolMethod, PoolMethod>();
    return new Proxy(pool, {
      get(target, property: string | symbol) {
        // Bind lifecycle methods to the pool itself. Its private optional fields
        // must not fall through this RPC proxy as invented remote methods.
        if (property in target) {
          const value = (target as any)[property];
          if (typeof value !== 'function') return value;
          const existing = boundMethods.get(value);
          if (existing) return existing;
          const bound: PoolMethod = value.bind(target);
          boundMethods.set(value, bound);
          return bound;
        }

        // Prevent the proxy from being treated as a Promise
        if (property === 'then' || property === 'catch' || property === 'finally') {
          return undefined;
        }

        // For unknown properties, create a function that executes through the pool
        if (typeof property === 'string' && property !== 'constructor') {
          return async (...args: any[]) => target.execute(property, ...args);
        }

        return undefined;
      },
    }) as unknown as IProcessPool<T>;
  }

  /**
   * Discover a service by name
   *
   * Note: This only checks local registry. For distributed discovery,
   * use the Discovery module at the application level or implement
   * discovery within your process logic.
   */
  async discover<T>(serviceName: string): Promise<ServiceProxy<T> | null> {
    // Check local registry
    const localProcess = this.registry.findByServiceName(serviceName);
    if (localProcess) {
      return this.serviceProxies.get(localProcess.id) as ServiceProxy<T>;
    }

    // For remote discovery, processes should use the Discovery module
    // or implement their own discovery mechanism
    return null;
  }

  /**
   * Create a workflow
   */
  async workflow<T>(WorkflowPathOrClass: string | (new () => T)): Promise<T> {
    this.assertOpen();
    let WorkflowClass: new () => T;

    // Handle file path case
    if (typeof WorkflowPathOrClass === 'string') {
      WorkflowClass = await this.loadWorkflowFromFile<T>(WorkflowPathOrClass);
    } else {
      WorkflowClass = WorkflowPathOrClass;
    }

    this.assertOpen();
    const workflow = new ProcessWorkflow<T>(this, WorkflowClass, this.logger);

    return workflow.create();
  }

  /**
   * Load workflow class from a file path
   */
  private async loadWorkflowFromFile<T>(filePath: string): Promise<new () => T> {
    try {
      // Resolve the file path
      const resolvedPath = path.resolve(filePath);

      // Verify file exists
      const fs = await import('node:fs/promises');
      try {
        await fs.access(resolvedPath);
      } catch {
        throw Errors.notFound('Workflow file', resolvedPath);
      }

      // Dynamic import the module
      const module = await import(resolvedPath);

      // Try to find the workflow class from the module
      // Priority: default export, named export matching filename, first exported class
      let WorkflowClass: new () => T;

      if (module.default) {
        // Prefer default export
        WorkflowClass = module.default;
      } else {
        // Try to find a named export
        const basename = path.basename(filePath, path.extname(filePath));
        const pascalCaseName = basename
          .split(/[-_]/)
          .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
          .join('');

        // Try exact match, PascalCase match, or first exported value
        WorkflowClass =
          module[basename] ||
          module[pascalCaseName] ||
          (Object.values(module).find((exp) => typeof exp === 'function') as new () => T);

        if (!WorkflowClass) {
          throw Errors.badRequest(`No workflow class found in ${resolvedPath}`);
        }
      }

      // Validate that it's a constructor
      if (typeof WorkflowClass !== 'function') {
        throw Errors.badRequest(`Workflow export is not a class constructor in ${resolvedPath}`);
      }

      // Check if it has workflow metadata
      const metadata = Reflect.getMetadata(WORKFLOW_METADATA_KEY, WorkflowClass);
      if (!metadata) {
        throw Errors.badRequest(
          `Class in ${resolvedPath} is not decorated with @Workflow(). ` +
            'Please add the @Workflow() decorator to your workflow class.'
        );
      }

      return WorkflowClass;
    } catch (error: any) {
      if (error.code === 'ERR_MODULE_NOT_FOUND' || error.code === 'MODULE_NOT_FOUND') {
        throw Errors.notFound('Workflow module', filePath);
      }
      throw error;
    }
  }

  /**
   * Create a supervisor tree.
   *
   * Supports two modes:
   *   1. Decorator-based: pass a @Supervisor decorated class
   *   2. Config-based: pass an ISupervisorConfig object (no decorators needed)
   *
   * @example Config-based
   * ```typescript
   * const supervisor = await pm.supervisor({
   *   strategy: SupervisionStrategy.ONE_FOR_ONE,
   *   maxRestarts: 5,
   *   children: [
   *     { name: 'api', process: './api.js', spawnOptions: { ... }, critical: true },
   *     { name: 'workers', process: './worker.js', poolOptions: { size: 4 } },
   *   ],
   * });
   * ```
   */
  /**
   * Create a supervisor without starting it.
   * Use this when you need to wire event listeners before child processes start.
   *
   * @example
   * ```typescript
   * const supervisor = pm.createSupervisor(config);
   * supervisor.on('child:started', (name) => handle.markOnline());
   * await supervisor.start();
   * ```
   */
  createSupervisor(
    classOrConfig: (new () => any) | ISupervisorConfig,
    options: ISupervisorOptions = {}
  ): ProcessSupervisor {
    this.assertOpen();
    if (typeof classOrConfig === 'function') {
      return new ProcessSupervisor(this, classOrConfig, options, this.logger);
    }
    return ProcessSupervisor.fromConfig(this, classOrConfig, this.logger);
  }

  async supervisor(
    classOrConfig: (new () => any) | ISupervisorConfig,
    options: ISupervisorOptions = {}
  ): Promise<ProcessSupervisor> {
    const supervisor = this.createSupervisor(classOrConfig, options);
    await supervisor.start();
    return supervisor;
  }

  /**
   * Get process information
   */
  getProcess(processId: string): IProcessInfo | undefined {
    return this.processes.get(processId);
  }

  /**
   * List all processes
   */
  listProcesses(): IProcessInfo[] {
    return Array.from(this.processes.values());
  }

  /**
   * Get the worker handle for a spawned process by its ID.
   */
  getWorkerHandle(processId: string): IWorkerHandle | undefined {
    return this.workers.get(processId);
  }

  /**
   * Spawn a child and terminate it immediately if a kill arrived while it was
   * still starting.
   *
   * The window is real and not small: `spawner.spawn()` waits for the child to
   * boot its whole Application — tens of seconds for a backend — and for all
   * of it there is no handle for `kill()` to act on. Honouring the request
   * here, where the handle first exists, is the only place that can close it.
   */
  readonly outputCaptureVersion = 1;
  private outputSink?: (name: string, line: string, stream: 'stdout' | 'stderr', context: ProcessOutputContext) => void | Promise<void>;
  private readonly outputPipes = new Set<Promise<void>>();

  /** Install the accepting consumer before spawn. The output event remains an observation. */
  setOutputSink(sink: NonNullable<ProcessManager['outputSink']>): void {
    this.outputSink = sink;
  }

  trackOutput(drained: Promise<void>): void {
    this.outputPipes.add(drained);
    void drained.then(() => this.outputPipes.delete(drained));
  }

  async drainOutput(): Promise<void> {
    await Promise.all(this.outputPipes);
  }

  private async spawnAndHonourKill<T>(
    processId: string,
    processInfo: IProcessInfo,
    processPathOrClass: string | (new (...args: any[]) => T),
    spawnOptions: Parameters<IProcessSpawner['spawn']>[1]
  ): Promise<IWorkerHandle> {
    const handle = await this.spawner.spawn(processPathOrClass, { ...spawnOptions,
      ...(this.outputSink || this.listenerCount('process:output') > 0 ? {
        trackOutput: (drained: Promise<void>) => this.trackOutput(drained),
        onOutput: (line: string, stream: 'stdout' | 'stderr', context: ProcessOutputContext) => {
          const notify = () => { this.emit('process:output', processInfo.name, line, stream, context); };
          const accepted = this.outputSink?.(processInfo.name, line, stream, context);
          if (accepted) return accepted.then(notify);
          return notify();
        },
      } : {}),
    });

    if (!this.killRequested.delete(processId)) return handle;

    try {
      await handle.terminate();
    } catch (error) {
      // The waiting kill() must retry termination, not infer exit from an
      // empty registry. Keep this handle out of service discovery.
      throw new UnconfirmedSpawn(handle, error);
    }
    const aborted = new Error(
      `Process '${processInfo.name}' was stopped while it was still starting`
    );
    // Not a crash, and not the child's doing — whoever reports this must not
    // send a reader looking for a fault in the application.
    (aborted as any).stoppedDuringStartup = true;
    throw aborted;
  }

  /**
   * Every OS process the manager has forked and not seen exit — including
   * ones still starting, which no other registry here reports.
   *
   * `this.workers` and `this.registry` are both written after a child
   * reports ready, so anything asking "is this pid ours?" during a startup
   * is told no. That gap is what let omnitron's orphan janitor kill a slow
   * boot. Empty for a spawner that does not track pids (the mock).
   */
  getForkedPids(): ReadonlySet<number> {
    const spawner = this.spawner as IProcessSpawner & {
      getForkedPids?: () => ReadonlySet<number>;
    };
    return spawner.getForkedPids?.() ?? new Set<number>();
  }

  /**
   * Kill a process
   */
  async kill(processId: string, signal: string = 'SIGTERM', options?: { shutdownTimeout?: number }): Promise<boolean> {
    const processInfo = this.processes.get(processId);
    if (!processInfo) {
      return false;
    }

    processInfo.status = ProcessStatus.STOPPING;
    this.emit('process:stop', processInfo);

    // A child that has not finished starting has no handle to terminate. Tell
    // the spawn to drop it as soon as it has one, and wait for that to happen
    // — returning before it does is what let a "stopped" process come online.
    const inFlight = this.inFlightSpawns.get(processId);
    if (inFlight) {
      this.killRequested.add(processId);
      try {
        await inFlight;
      } finally {
        this.killRequested.delete(processId);
      }
    }

    try {
      // Cleanup proxy
      const proxy = this.serviceProxies.get(processId);
      if (proxy && '__destroy' in proxy) {
        try {
          await proxy.__destroy();
        } catch (error) {
          this.logger.warn({ error, processId }, 'Proxy disconnect failed; continuing process termination');
        }
      }

      // Stop monitoring
      this.healthChecker.stopMonitoring(processId);
      this.metricsCollector.stopCollection(processId);

      // Terminate worker handle
      const handle = this.workers.get(processId);
      if (handle && 'terminate' in handle) {
        await handle.terminate(signal === 'SIGKILL' ? { shutdownTimeout: 0 } : options);
      }

      // Cleanup references
      this.workers.delete(processId);
      this.serviceProxies.delete(processId);

      // Unregister from registry
      this.registry.unregister(processId);

      // Update status
      processInfo.status = ProcessStatus.STOPPED;
      processInfo.endTime = Date.now();

      return true;
    } catch (error) {
      this.logger.error({ error, processId }, 'Failed to kill process');
      processInfo.status = ProcessStatus.FAILED;
      processInfo.errors = [...(processInfo.errors || []), error as Error];
      throw error;
    }
  }

  /**
   * Get metrics for a process
   */
  async getMetrics(processId: string): Promise<IProcessMetrics | null> {
    const proxy = this.serviceProxies.get(processId);
    if (!proxy || !('__getMetrics' in proxy)) {
      return null;
    }

    try {
      return await proxy.__getMetrics();
    } catch (error) {
      this.logger.error({ error, processId }, 'Failed to get process metrics');
      return null;
    }
  }

  /**
   * Get health status
   */
  async getHealth(processId: string): Promise<IHealthStatus | null> {
    const proxy = this.serviceProxies.get(processId);
    if (!proxy || !('__getHealth' in proxy)) {
      return null;
    }

    try {
      return await proxy.__getHealth();
    } catch (error) {
      this.logger.error({ error, processId }, 'Failed to get process health');
      return null;
    }
  }

  /**
   * Terminal, single-flight shutdown. Every caller observes the same result,
   * including failure; calling again never certifies a previously failed stop.
   */
  shutdown(options: { timeout?: number; force?: boolean } = {}): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    const { timeout = 30_000, force = false } = options;
    if (!Number.isFinite(timeout) || timeout < 0) {
      return Promise.reject(Errors.badRequest('Shutdown timeout must be finite and non-negative'));
    }
    // Fence admission synchronously, before taking any shutdown inventory.
    this.isShuttingDown = true;
    this.shutdownPromise = Promise.resolve().then(() => this.shutdownOnce(timeout, force));
    return this.shutdownPromise;
  }

  private async shutdownOnce(timeout: number, force: boolean): Promise<void> {
    this.logger.info('Shutting down Process Manager');
    if (this.livenessSweepTimer) {
      clearInterval(this.livenessSweepTimer);
      this.livenessSweepTimer = undefined;
    }
    const failures: unknown[] = [];
    const deadline = Date.now() + timeout;
    const settle = async (phase: string, work: Promise<unknown>[], budget = deadline - Date.now()) => {
      try {
        const results = await withTimeout(Promise.allSettled(work), Math.max(0, budget),
          `Process Manager shutdown ${phase} exceeded its deadline; termination is unconfirmed`);
        for (const result of results) if (result.status === 'rejected') failures.push(result.reason);
      } catch (error) { failures.push(error); }
    };

    // Admitted initialization may already be spawning workers. New admission is
    // fenced, and a late initializer destroys its pool before returning to callers.
    await settle('initialization', [...this.initializingPools]);
    const pools = [...this.pools.entries()];
    if (pools.length && !force) {
      await settle('pool drain', pools.map(([, pool]) => Promise.resolve().then(() => pool.drain())),
        Math.min(15_000, Math.max(0, deadline - Date.now()) / 2));
    }
    // Keep failed pools/worker handles owned for diagnosis. Attempt every cleanup
    // even when a sibling rejects, but never turn an error/timeout into success.
    await settle('pool destruction', pools.map(([id, pool]) => Promise.resolve().then(async () => {
      await pool.destroy();
      this.pools.delete(id);
    })));
    await settle('worker termination', [...this.processes.keys()].map(id =>
      this.kill(id, force ? 'SIGKILL' : 'SIGTERM')));
    if (failures.length) {
      throw new AggregateError(failures,
        `Process Manager shutdown incomplete: ${failures.map(String).join('; ')}`);
    }
    this.logger.info('Process Manager shutdown complete');
  }

  private assertOpen(): void {
    if (this.isShuttingDown) throw Errors.badRequest('Process Manager shutdown has begun; new process admission is closed');
  }

  // ============================================================================
  // Private Methods
  // ============================================================================

  /**
   * Get process metadata from decorators
   */
  private getProcessMetadata(ProcessClass: any): IProcessMetadata | undefined {
    return Reflect.getMetadata(PROCESS_METADATA_KEY, ProcessClass);
  }

  /**
   * Merge process options
   */
  private mergeOptions(metadata: IProcessMetadata | undefined, options: IProcessOptions): IProcessOptions {
    return {
      // Set memory limit from PM config if not specified
      memory: {
        limit: this.config.resources?.maxMemory,
        ...metadata?.memory,
        ...options.memory,
      },
      ...metadata,
      ...options,
    };
  }

  /**
   * Wait for process to be ready
   * Uses event-based signaling instead of polling to avoid race conditions
   */
  private async waitForProcessReady(processId: string): Promise<void> {
    const STARTUP_TIMEOUT = 30000;

    return new Promise((resolve, reject) => {
      let resolved = false;
      let pollTimer: NodeJS.Timeout | null = null;

      const cleanup = () => {
        resolved = true;
        if (pollTimer) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
        this.off('process:ready', readyHandler);
        this.off('process:crash', crashHandler);
      };

      const readyHandler = (info: IProcessInfo) => {
        if (info.id === processId && !resolved) {
          cleanup();
          resolve();
        }
      };

      const crashHandler = (info: IProcessInfo, error: Error) => {
        if (info.id === processId && !resolved) {
          cleanup();
          reject(error || Errors.internal(`Process ${processId} failed to start`));
        }
      };

      // Listen for events
      this.on('process:ready', readyHandler);
      this.on('process:crash', crashHandler);

      // Also poll in case status changed before we attached listeners
      const checkReady = () => {
        if (resolved) return;

        const processInfo = this.processes.get(processId);
        if (processInfo?.status === ProcessStatus.RUNNING) {
          cleanup();
          resolve();
        } else if (processInfo?.status === ProcessStatus.FAILED) {
          cleanup();
          reject(Errors.internal(`Process ${processId} failed to start`));
        } else {
          pollTimer = setTimeout(checkReady, 100);
        }
      };

      // Initial check
      checkReady();

      // Timeout handler
      setTimeout(() => {
        if (!resolved) {
          cleanup();
          reject(Errors.timeout(`Process ${processId} startup`, STARTUP_TIMEOUT));
        }
      }, STARTUP_TIMEOUT);
    });
  }

  /**
   * Create a type-safe service proxy
   */
  private async createServiceProxy<T>(
    ProcessClass: (new (...args: unknown[]) => T) | null,
    processId: string,
    netron: null,
    options: IProcessOptions
  ): Promise<ServiceProxy<T>> {
    const serviceName = ProcessClass?.name ?? options.name ?? 'unknown';
    const handler = new ServiceProxyHandler<T>(processId, netron, serviceName, this.logger);

    return handler.createProxy();
  }

  /**
   * Map netron transport type to spawn transport type
   */
  private mapTransport(transport?: string): 'tcp' | 'unix' | 'ws' | undefined {
    if (!transport) return undefined;

    const mapping: Record<string, 'tcp' | 'unix' | 'ws'> = {
      tcp: 'tcp',
      unix: 'unix',
      websocket: 'ws',
      http: 'ws', // HTTP uses WebSocket transport
    };

    return mapping[transport];
  }

  /**
   * Setup graceful shutdown handlers
   */
  private setupShutdownHandlers(): void {
    const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGUSR2'];

    signals.forEach((signal) => {
      process.on(signal, async () => {
        this.logger.info({ signal }, 'Received shutdown signal');
        await this.shutdown();
        process.exit(0);
      });
    });

    // Operational errors (network/db disconnects, peer hangups) MUST NOT
    // crash the process manager — the underlying clients (pg Pool, ioredis,
    // …) already handle reconnection. Classification is shared with titan's
    // Application/LifecycleController so the daemon's behavior is uniform.
    const recordOperational = createOperationalErrorRecorder();
    process.on('uncaughtException', async (error) => {
      if (isOperationalError(error) && !recordOperational()) {
        this.logger.warn({ error }, 'Uncaught operational exception — letting client recover');
        return;
      }
      this.logger.error({ error }, 'Uncaught exception');
      await this.shutdown({ force: true });
      process.exit(1);
    });

    process.on('unhandledRejection', async (reason, promise) => {
      if (isOperationalError(reason) && !recordOperational()) {
        this.logger.warn({ reason }, 'Unhandled operational rejection — letting client recover');
        return;
      }
      this.logger.error({ reason, promise }, 'Unhandled rejection');
      await this.shutdown({ force: true });
      process.exit(1);
    });
  }
}
