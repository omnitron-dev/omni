import { configuredStartEntry, effectiveAppName, ensureNamespacedEntry, registeredAppName } from './app-name.js';
import { Errors } from '@omnitron-dev/titan/errors';
import { assertApplicationInstances } from '../config/define-ecosystem.js';
import { OWNER_CAPABILITIES } from '../daemon/execution-capabilities.js';
import { parsePoolScaleRequest, assertPoolScaleTarget } from '../shared/pool-scale.js';
import { installedEntryRevision, installedExecutable, requireInstalledBinding } from './installed-execution.js';
import { internalServiceObserver } from './internal-service-observer.js';
import { topologyRevision } from '../project/topology-plan.js';
import { createHash, randomUUID } from 'node:crypto';
import type { ControllerGrant } from '@omnitron-dev/titan-pm';
import { runningMembers } from '../project/running-members.js';
import { renewalDigest, renewalMembers, type SourceRenewal, type WatchGroup } from '../../bin/source-renewal.js';

type RenewalSources = StackExecutionScope & { sources: Array<{ name: string; watch: boolean }> };
import { oppositeInstalledStack, stackExecutionKey, executionScopeKey, executionScopeOwns, type ExecutionScope, type ExecutionPlan, type ExecutionStop, type ExecutionReceipt, type StackExecutionScope, type StackExecutionPlan, type StackExecutionStop, type StackExecutionReceipt, type InstalledAppBinding, type InstalledStackExecutionPlan } from '../shared/dto/stack-execution.js';
import type { ProcessOutputContext } from '@omnitron-dev/titan-pm';
/**
 * OrchestratorService — Core orchestration logic
 *
 * Thin orchestration layer over Titan PM module's ProcessSupervisor:
 *
 * Bootstrap mode:
 *   - Each app gets a ProcessSupervisor via pm.supervisor(config)
 *   - Supervisor manages all child lifecycle: spawn, health, metrics, crash recovery, restart
 *   - Single or multi-instance (pool) — configured via ISupervisorChildConfig
 *   - Runtime resizing addresses one declared topology pool
 *
 * Classic mode:
 *   - child_process.fork() with manual exit handling (legacy compat)
 *
 * Metrics for both modes come from one `ps -o pid=,rss=,%cpu=` call covering
 * every managed pid — supervisor children and pool workers alike. This line
 * used to say "real CPU/memory metrics via pidusage"; `pidusage` is not a
 * dependency of this package and appears nowhere else in the source. The
 * sentence outlived the code it described, in the one area where a stale
 * claim is hardest to catch: metrics that are wrong still look like metrics.
 *
 * Architecture:
 *   pm.supervisor({ children: [{ process: bootstrap-process.js, ... }] })
 *     → ProcessSupervisor.fromConfig() → pm.spawn() or pm.pool() per child
 *     → fork-worker.js → worker-runtime.js → BootstrapProcess.init(...)
 *     → Full Titan Application inside each worker
 *     → Two Netron instances: PM management plane + app HTTP data plane
 */

import { withTimeout } from '@omnitron-dev/titan/utils';
import { ReadinessMonitor, type ReadinessMeasurement } from '../health/readiness.js';
import { FileWatcher } from './file-watcher.js';
import { classicIssue } from './watch-incident.js';
import type {
  ResumeSourceWatch, SourceChangeRequest, SourceRefreshReceipt, SourceWatchBuild, SourceWatchIncident,
  SourceWatchIssue, SourceWatchObservation, SourceWatchReceipt, SuspendSourceWatch, WatchedApplication,
} from '../shared/dto/services.js';
import fs from 'node:fs';
import { readDeclaredConfig, withDeclaredConfig } from '../project/declared-config.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import {
  PoolStrategy,
  RestartDecision,
  SupervisionStrategy,
  ProcessLifecycleQueue,
  LifecyclePreempted,
  computeBackoff,
  RestartWindow,
  isAlive,
  killChildAndVerify,
  discoverManagedProcesses,
  type ProcessManager,
  type ISupervisorConfig,
  type ISupervisorChildConfig,
  type IProcessMetrics,
  type IHealthStatus,
  type IPoolMetrics,
  type IProcessPool,
  type IProcessPoolOptions,
  type ProcessPool,
  type IWorkerHandle,
} from '@omnitron-dev/titan-pm';
import { EventEmitter } from '@omnitron-dev/eventemitter';

import type { MetricSample } from '@omnitron-dev/titan-metrics';
import type {
  IEcosystemConfig,
  IEcosystemAppEntry,
  IProcessEntry,
  ProcessInfoDto,
  AppStatus,
  IAppDefinition,
} from '../config/types.js';
import { AppHandle } from './app-handle.js';
import { PREPARED_SHUTDOWN_MS, validateProcessTopology } from '../config/define-system.js';
import { listenerPorts, standbyName, standbyReadiness, standbyScope, standbyTopology, verifyStandbyServices, type StandbyPermit } from './standby-topology.js';
import { captureMembers, StandbyWorkers, startStandbyWorkers, workerGrant, type WorkerActivation } from './standby-workers.js';
import { verifyRollbackWorkers } from './rollback-workers.js';
import { validRollbackQuery, type RollbackInspection } from '../runtime/rollback.js';
import { verifyLaunchRelease } from '../release/runtime-provenance.js';
import { withClosureLibraryPath } from '../release/closure-library-path.js';
import { parsePsBatch, type ProcessSample } from './ps-metrics.js';
import { launchClassic, prepareClassicWatch } from './classic-launcher.js';
import type { BootstrapOutput } from './ts-compiler.js';
import { resolveStartupOrder, resolveShutdownOrder } from './dependency-resolver.js';
import { buildRestartPolicy } from '../supervisor/restart-policy.js';

/**
 * How long to wait for a pool worker to finish exposing its `@Service`
 * classes before giving up on `topology.expose`. A worker reports ready
 * before its Application starts, and exposure happens during start, so the
 * gap is a real one — measured at ~7s for a worker that opens database
 * connections first. The consumer that needs the service starts right after
 * this returns, so the wait is paid once at boot and buys a feature that
 * otherwise stays off until the next restart.
 */
/**
 * `childName` is sometimes bare ('http') and sometimes already carries the app
 * ('acme/dev/pricing/http'), depending on which supervisor path raised the
 * event. Prefixing unconditionally produced
 * `acme/dev/pricing/acme/dev/pricing/http` in the log file.
 */
function qualifyChildName(appName: string, childName: string): string {
  return childName.startsWith(`${appName}/`) || childName === appName
    ? childName
    : `${appName}/${childName}`;
}

const TOPOLOGY_EXPOSE_TIMEOUT_MS = 30_000;
const TOPOLOGY_EXPOSE_POLL_MS = 250;
import { ServiceRouter } from './service-router.js';
import { ApplicationTopology } from './application-topology.js';
import { clearCacheFor } from './bootstrap-loader.js';
import { BootstrapSourceChanged, metadataSourceChanged, readBootstrapMetadata } from '../project/bootstrap-metadata.js';

/** Levels a pino logger accepts. A child is spawned with nothing else. */
const PINO_LEVELS = new Set(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

/**
 * Process-manager states in which a record no longer describes a live process.
 *
 * Read by `managerOwnedPids`, where the distinction decides whether a pid is
 * protected from the janitor. Written as strings rather than imported from
 * `ProcessStatus` because that export is a const object whose values are
 * these same literals; the set has to hold values, not keys, and a typo here
 * would silently protect a dead pid — so it is pinned by a test.
 */
const TERMINAL_PROCESS_STATUSES: ReadonlySet<string> = new Set(['stopped', 'failed', 'crashed']);
import { BuildService, type BuildResult } from './build-service.js';
import { execFile } from 'node:child_process';
import { ProcessJanitor } from './process-janitor.js';
import { addressInUse, holderCommand, parseHolders, explainConflict } from './port-conflict.js';
import { collectOwnedPids } from './owned-pids.js';
import { combineProcessHealth, notRunningHealth, poolHealth } from './app-health.js';
import { combineProcessTraffic } from './app-traffic.js';
import type { StateStore } from '../daemon/state-store.js';
import { CLI_VERSION } from '../config/defaults.js';
import { applicationBootstrapRuntime } from './application-runtime.js';

interface WatchLaunch {
  bootstrap?: Awaited<ReturnType<typeof readBootstrapMetadata>> & { build: BuildResult };
  script?: BootstrapOutput;
}

interface InstalledLaunch {
  binding: InstalledAppBinding;
  config: IEcosystemConfig;
  membership?: {
    entry: IEcosystemAppEntry;
    paths: string[];
    active: boolean;
    requested: boolean;
    checking?: Promise<void>;
    observedPools: WeakSet<object>;
    observedWorkers: WeakSet<object>;
  };
}

interface ReleaseMembership {
  pools: Array<{ name: string; pool: IProcessPool<unknown>; ids: string[] }>;
  workers: Array<{ id: string; worker: IWorkerHandle }>;
}

interface InstalledStandby {
  name: string;
  permit: StandbyPermit;
  readiness?: NonNullable<IEcosystemAppEntry['readiness']>;
  workers: StandbyWorkers;
  check: () => void;
  successor?: ReturnType<typeof captureMembers>;
  retirement?: string;
  activated?: string;
}

// An observed standby keeps its old durable stop until the other slot exits.
// Only the atomic rotation projects that inventory into a running revision.
function activatedPlan(plan: StackExecutionPlan): StackExecutionPlan {
  if (plan.phase !== 'standby') return plan;
  if (plan.revision >= Number.MAX_SAFE_INTEGER) throw Error('Standby revision exhausted');
  return { ...plan, phase: 'running', revision: plan.revision + 1 };
}

// Bind stops to the owner's exact, ordered app/generation inventory. An
// empty replacement inventory after a crash must not release a delegation.
function stopFingerprint(plan: ExecutionPlan) {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Resolve bootstrap-process path — .ts in dev (tsx), .js when compiled
function resolveBootstrapProcessPath(): string {
  const jsPath = path.join(__dirname, 'bootstrap-process.js');
  if (fs.existsSync(jsPath)) return jsPath;
  const tsPath = path.join(__dirname, 'bootstrap-process.ts');
  if (fs.existsSync(tsPath)) return tsPath;
  return jsPath;
}
const BOOTSTRAP_PROCESS_PATH = resolveBootstrapProcessPath();


function mapStrategy(strategy: string): SupervisionStrategy {
  switch (strategy) {
    case 'one_for_all':
      return SupervisionStrategy.ONE_FOR_ALL;
    case 'rest_for_one':
      return SupervisionStrategy.REST_FOR_ONE;
    default:
      return SupervisionStrategy.ONE_FOR_ONE;
  }
}

export { effectiveAppName, ensureNamespacedEntry } from './app-name.js';

type ApplicationHealth = ReadinessMeasurement & Pick<ProcessInfoDto, 'generation'>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Startup budget for a child process that declares none of its own.
 *
 * There were TWO of these and they disagreed — `?? 60_000` on the pooled path
 * and `?? 30_000` on the single-process path — and, worse, the pooled one did
 * not consult `entry.startupTimeout` at all. So an operator who set
 * `startupTimeout: 120_000` on an app had it honoured for the app and
 * SILENTLY IGNORED for its child processes, which kept 60 seconds and could
 * not be given more by any setting.
 *
 * Measured on this host: an app whose own successful boot takes 120.6 seconds
 * carried a 120 s budget, and its `deposit-worker` child — a deposit scanner
 * — stayed `stopped` while the app itself came up. Two copies of one decision,
 * one of which discarded the only knob an operator has.
 *
 * 60 s rather than 30 s, for the reason the project's own config already
 * writes down: an over-long ceiling costs a slower failure report, a short one
 * costs the whole stack.
 */
const DEFAULT_CHILD_STARTUP_TIMEOUT = 60_000;

/**
 * Deadline for an RPC the daemon makes to a child it supervises.
 *
 * A call across this connection is WORK — aggregate five minutes of candles,
 * answer a health probe that touches a pool, hand back metrics — not a wire
 * request, and netron's default (5000 ms) is sized for the latter. The pool
 * path stated this number and the single-child path stated nothing, so a
 * client built for a single child fell back to that default: measured, 94
 * timeouts «after 5000ms» in the daemon log, every one on
 * `callExposedService`, which lives on exactly those single children.
 *
 * It belongs here rather than in titan-pm because the orchestrator is what
 * knows the nature of the work; the library's own fallback is 30 s
 * (`process-pool.ts:212`) and applies when a caller states nothing — which,
 * after this, no caller here does.
 */
const CHILD_REQUEST_TIMEOUT = 120_000;

export class OrchestratorService extends EventEmitter {
  private readonly handles = new Map<string, AppHandle>();

  /**
   * Per-name in-flight start lock (T#57). When two `startApp()` calls
   * arrive concurrently for the same app, the first one's promise is
   * stored here; the second one awaits and returns the same handle
   * rather than racing through to a parallel `launchBootstrapMode` /
   * `launchClassicMode` that would spawn a second worker pool and
   * leak the original. The map is cleared in a `finally` once the
   * launch settles (success or failure) so the next legitimate call
   * for the same name isn't permanently locked out.
   */
  private readonly startingApps = new Map<string, Promise<AppHandle>>();
  private stoppingApps: Promise<number> | null = null;
  private stopGeneration = 0;

  /**
   * Per-app async serial-execution queue covering start / stop / restart
   * / crash-restart-timer (P0-E + P0-I + P2-B in the audit). Pre-this-
   * queue each path had its own coalescer:
   *   - startingApps: same-name start coalescing only — `stopApp` did
   *     NOT consult it, so stop racing in-flight start left an orphan
   *     supervisor when stop arrived before start wrote childProcess.
   *   - restartCoalescer: same-name restart coalescing; independent of
   *     stop+start.
   *   - handleClassicCrash setTimeout: a raw timer that could fire
   *     during the `await stopChild(...)` window and spawn a zombie
   *     against an app the operator just stopped.
   * The queue collapses all four into one primitive ordered by
   * priority (stop > restart > start > crash-restart). The same-key
   * mutex means stop ALWAYS observes a completed start, and an
   * explicit stop cancels recovery waits before joining the queue.
   */
  private readonly lifecycleQueue = new ProcessLifecycleQueue();

  /**
   * Pending crash backoff and post-escalation timers, keyed by app name.
   * Held here rather than inside a lifecycle-queue slot so that a
   * crashed app still answers operator commands while it waits.
   */
  private readonly coolDownTimers = new Map<string, NodeJS.Timeout>();
  private readonly appStopIntents = new Map<string, { revision: number; stopped: boolean }>();
  private readonly readinessMonitor = new ReadinessMonitor();
  private readonly readinessSignatures = new WeakMap<AppHandle, string>();
  private config: IEcosystemConfig | null = null;
  private readonly cwd: string;
  private metricsTimer: NodeJS.Timeout | null = null;
  private metricsPollRunning = false;
  private readonly appLogHandlers: Array<(appName: string, line: string, context?: ProcessOutputContext) => void> = [];

  /** Dev mode — when true, child processes are bundled from source .ts via esbuild */
  devMode = false;

  /** esbuild bundling pipeline — pre-bundles TS entry points for child processes */
  private buildService: BuildService | null = null;
  private fileWatcher: FileWatcher | null = null;
  private watchDisabled = false;
  private watchSelection: Set<string> | null = null;
  private readonly watchReceipts = new Map<string, SourceWatchReceipt>();
  private readonly bootstrapSources = new Map<string, { path: string; definition: IAppDefinition }>();
  // An automatic restart carries the same entry to a new handle. Reusing
  // the name for another deployment must not expose the previous incident.
  private readonly watchIncidents = new WeakMap<IEcosystemAppEntry, SourceWatchIncident>();

  private recordWatchOutcome(entry: IEcosystemAppEntry, attempt: number, outcome: SourceWatchIssue | 'accepted'): void {
    const handle = this.handles.get(entry.name);
    if (!handle || handle.entry !== entry || handle.definitionRevision || !this.allowsWatch(entry)) return;
    const previous = this.watchIncidents.get(entry);
    const event = { at: Date.now(), generation: handle.generation, definitionRevision: handle.definitionRevision, attempt };
    if (outcome === 'accepted') {
      if (previous && !previous.recovered && attempt > previous.failed.attempt && handle.status === 'online' &&
          !this.stoppingApps && !this.appStopIntents.get(entry.name)?.stopped)
        this.watchIncidents.set(entry, { ...previous, recovered: event });
    } else if (previous?.failed.attempt !== attempt || outcome.file) {
      // An aggregate failure follows the individual compiler diagnostics.
      this.watchIncidents.set(entry, { failed: { ...event, ...outcome } });
    }
  }

  private allowsWatch(entry: IEcosystemAppEntry): boolean {
    const receipt = this.watchReceipts.get(entry.name);
    if (receipt && receipt.phase !== 'resumed' && this.sameWatchBinding(receipt.source)) return false;
    return this.watchPolicyAllows(entry);
  }

  private watchPolicyAllows(entry: IEcosystemAppEntry): boolean {
    return this.devMode && !this.watchDisabled && !entry.releaseRoot && entry.watch !== false &&
      (!this.watchSelection || this.watchSelection.has(entry.name));
  }

  private sameWatchBinding(source: SourceChangeRequest): boolean {
    const handle = this.handles.get(source.name);
    return Boolean(handle && handle.generation === source.generation && handle.definitionRevision === source.definitionRevision);
  }

  private activeWatchHandle(source: SourceChangeRequest): AppHandle {
    const handle = this.handles.get(source.name);
    const restart = this.restartCoalescer.get(source.name);
    if (!handle || !this.sameWatchBinding(source) || handle.status !== 'online' || this.stoppingApps ||
        this.appStopIntents.get(source.name)?.stopped || this.executionBusy(source.name) || this.lifecycleQueue.isBusy(source.name) ||
        restart?.inFlight || (restart && restart.manualSerial > restart.firedSerial))
      throw Errors.conflict('The observed watch binding is no longer online and idle. Inspect its current generation and definition.');
    return handle;
  }

  private sourceBuild(handle: AppHandle, mode: 'verify' | 'observe' = 'verify'): SourceWatchBuild | undefined {
    const name = handle.name;
    const build = handle.entry.bootstrap
      ? this.buildService?.watchBuildStatus(name, mode)
      : this.fileWatcher?.watchStatus(name);
    if (!build) return undefined;
    const restart = this.restartCoalescer.get(name);
    if (this.stoppingApps || this.executionBusy(name) || this.lifecycleQueue.isBusy(name) ||
        restart?.inFlight || (restart && Math.max(restart.manualSerial, restart.watchSerial) > restart.firedSerial))
      return { ...build, state: 'pending' };
    // Redefinition changes the next launch while the old generation keeps serving.
    if (handle.status !== 'online' || handle.definitionRevision || this.appStopIntents.get(name)?.stopped)
      return { ...build, state: 'failed' };
    return build;
  }

  private readonly localRenewalOwner = randomUUID();

  /** One synchronous read for the whole stack. No cached controller inventory. */
  private observeSourceGroup(request: RenewalSources, grant?: ControllerGrant): WatchGroup {
    const { project, stack, sources } = request;
    const key = stackExecutionKey(request);
    const expected = new Map(sources.map(({ name, watch }) =>
      [executionScopeKey({ project, stack, application: name }), watch] as const));
    if (!expected.size || expected.size !== sources.length) throw Error('Expected distinct applications for source renewal');
    const live = runningMembers(this, key, [...expected.keys()].sort(), this.stackExecutionPlan(request));
    const attempts: WatchGroup['attempts'] = live.apps.map(({ name, generation, watch }) => {
      const handle = this.activeWatchHandle({ name, generation, definitionRevision: 0 });
      const required = expected.get(name);
      if (required !== (handle.entry.watch !== false) || required !== Boolean(watch) ||
          (watch && (!this.allowsWatch(handle.entry) || !watch[0] || watch[1] !== handle.definitionRevision)))
        throw Error('Missing or changed source observation for ' + name);
      if (!required) return [name, null];
      const build = this.sourceBuild(handle);
      if (build?.state !== 'stable' || !Number.isSafeInteger(build.attempt) || build.attempt < 1 || build.accepted !== build.attempt)
        throw Error('Source build is not accepted and idle for ' + name);
      return [name, build.attempt];
    });
    return { ownerId: grant?.ownerId ?? this.localRenewalOwner, epoch: grant?.epoch ?? 1,
      group: topologyRevision(['omnitron/source-watch/v1', process.pid, grant ?? null, live, attempts]),
      members: renewalMembers(live.apps.map(app => ({ ...app, handleKey: app.name }))), attempts };
  }

  async inspectSourceGroup(request: RenewalSources, grant?: ControllerGrant) {
    return { watch: this.observeSourceGroup(request, grant), head: this.stateStore.sourceRenewal(request)?.digest ?? null };
  }

  async commitSourceRenewal(request: RenewalSources & { head: string | null; decision: SourceRenewal }, grant?: ControllerGrant) {
    const { decision, head } = request;
    if (stackExecutionKey(decision) !== stackExecutionKey(request)) throw Error('Wrong source renewal scope');
    // The synchronous comparison and decision share the owner's SQLite write
    // transaction. A delayed client may replay that decision but never replace a newer one.
    return this.stateStore.acceptSourceRenewal(request, current => {
      const watch = this.observeSourceGroup(request, grant);
      if (decision.digest !== renewalDigest(decision) || decision.digest !== renewalDigest({ ...decision, ...watch }))
        throw Error('Source group changed during revalidation');
      if (current?.digest === decision.digest) return current;
      // The transport's latest token cannot turn an old decision into a
      // successor. Each link must extend the exact persisted native evidence.
      const sameLaunch = current && current.registration === decision.registration && current.stop === decision.stop;
      if ((current?.digest ?? null) !== head || decision.parent !== (sameLaunch ? current.digest : null) ||
          (sameLaunch && (current.currentStart !== decision.savedStart || current.current !== decision.previous)))
        throw Error('Source renewal head changed during revalidation');
      return decision;
    });
  }

  async inspectSourceWatch(name: string): Promise<SourceWatchObservation> {
    if (typeof name !== 'string' || !name || name.length > 1024 || name.trim() !== name)
      throw Errors.badRequest('An exact registered application name is required');
    const receipt = this.watchReceipts.get(name) ?? null;
    const handle = this.handles.get(name);
    const registration = this.getWatchedApps().find(app => app.name === name) ?? null;
    const build = registration && handle && this.sourceBuild(handle);
    return { name, online: handle?.status === 'online', registration, ...(build && { build }),
      receipt: structuredClone(receipt), sameBinding: Boolean(receipt && this.sameWatchBinding(receipt.source)) };
  }

  async suspendSourceWatch(request: SuspendSourceWatch): Promise<SourceWatchReceipt> {
    this.validateWatchRequest(request);
    if (!request.generation || typeof request.generation !== 'string' || request.generation.length > 128 ||
        !Number.isSafeInteger(request.definitionRevision) || request.definitionRevision < 0 ||
        (request.previousReceipt !== null && typeof request.previousReceipt !== 'string'))
      throw Errors.badRequest('Suspension requires an observed generation, definition revision and previous receipt');
    const last = this.watchReceipts.get(request.name);
    if (last?.id === request.id) {
      if (last.source.generation !== request.generation || last.source.definitionRevision !== request.definitionRevision)
        throw Errors.conflict('The request ID belongs to another watch binding');
      if (last.phase === 'suspended') this.activeWatchHandle(last.source);
      return structuredClone(last);
    }
    if (request.previousReceipt !== (last?.id ?? null) || (last && last.phase !== 'resumed' && this.sameWatchBinding(last.source)))
      throw Errors.conflict('A different watch suspension exists. Inspect the current receipt.');
    const handle = this.activeWatchHandle(request);
    const registrations = this.getWatchedApps().filter(app => app.name === request.name);
    const source = registrations[0];
    const bootstrap = handle.entry.bootstrap;
    const matchesSource = bootstrap
      ? this.bootstrapSources.get(request.name)?.path === path.resolve(handle.entry.cwd ?? this.cwd, bootstrap) && this.buildService?.isWatching(request.name)
      : this.fileWatcher?.isWatching(handle.entry);
    if (!source || registrations.length !== 1 || !matchesSource || !this.watchPolicyAllows(handle.entry))
      throw Errors.conflict('Only one existing source registration matching the current launch entry can be suspended');
    const receipt: SourceWatchReceipt = { id: request.id, source, mechanism: bootstrap ? 'esbuild' : 'filesystem', phase: 'suspending' };
    this.watchReceipts.set(request.name, receipt);
    try {
      const restart = this.restartCoalescer.get(request.name);
      if (restart) restart.watchSerial = 0;
      await this.detachSourceWatch(receipt);
      this.activeWatchHandle(source);
      if (this.getWatchedApps().some(app => app.name === request.name)) throw Errors.conflict('Source registration is still active');
      receipt.phase = 'suspended';
      receipt.suspendedAt = new Date().toISOString();
      return structuredClone(receipt);
    } catch (error) {
      receipt.phase = 'unconfirmed';
      throw error;
    }
  }

  async resumeSourceWatch(request: ResumeSourceWatch): Promise<SourceWatchReceipt> {
    this.validateWatchRequest(request);
    const receipt = this.watchReceipts.get(request.name);
    if (!receipt || receipt.id !== request.id) throw Errors.conflict('No matching source watch receipt exists on this owner');
    const handle = this.activeWatchHandle(receipt.source);
    if (receipt.phase === 'resumed') {
      if (!this.getWatchedApps().some(app => app.name === request.name && app.directory === receipt.source.directory))
        throw Errors.conflict('This receipt was resumed but its original source watch is no longer registered');
      return structuredClone(receipt);
    }
    if (receipt.phase !== 'suspended') throw Errors.conflict('Watch suspension has not been confirmed. Inspect its receipt.');
    if (!this.watchPolicyAllows(handle.entry)) throw Errors.conflict('The current watch policy excludes the recorded binding');
    receipt.phase = 'resuming';
    try {
      if (receipt.mechanism === 'esbuild') {
        const saved = this.bootstrapSources.get(request.name);
        if (!saved || !this.buildService) throw Errors.conflict('The retained source build is unavailable');
        await this.buildService.watchApp(request.name, saved.path, saved.definition,
          this.bootstrapChangeListener(request.name), this.devMode, 'baseline');
        this.confirmBootstrapWatch(request.name);
      } else this.fileWatcher?.addApp(handle.entry);
      this.activeWatchHandle(receipt.source);
      const active = this.getWatchedApps().find(app => app.name === request.name);
      if (!this.watchPolicyAllows(handle.entry) || !active || active.directory !== receipt.source.directory)
        throw Errors.conflict('The owner could not restore the original source registration');
      receipt.phase = 'resumed';
      receipt.resumedAt = new Date().toISOString();
      return structuredClone(receipt);
    } catch (error) {
      if (this.sameWatchBinding(receipt.source)) {
        try {
          await this.detachSourceWatch(receipt);
          receipt.phase = 'suspended';
        } catch { receipt.phase = 'unconfirmed'; }
      } else receipt.phase = 'unconfirmed';
      throw error;
    }
  }

  private validateWatchRequest(request: ResumeSourceWatch): void {
    if (!request || typeof request.name !== 'string' || !request.name || request.name.length > 1024 ||
        typeof request.id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(request.id))
      throw Errors.badRequest('An exact registered application name and a UUID v4 for the watch receipt are required');
  }

  private async detachSourceWatch(receipt: SourceWatchReceipt): Promise<void> {
    if (receipt.mechanism === 'filesystem') this.fileWatcher?.removeApp(receipt.source.name);
    else await this.buildService?.unwatchApp(receipt.source.name);
  }

  /** One policy for both fs.watch and esbuild; disabling does not stop apps. */
  async setWatchMode(enabled: boolean, apps?: string[]): Promise<void> {
    this.devMode = enabled;
    this.watchDisabled = !enabled;
    this.watchSelection = apps ? new Set(apps.map((name) => this.resolveAppName(name) ?? name)) : null;
    for (const [name, state] of this.restartCoalescer) {
      if (!enabled || !this.handles.get(name) || !this.allowsWatch(this.handles.get(name)!.entry)) state.watchSerial = 0;
    }
    this.syncClassicWatches();
    await Promise.all([...this.bootstrapSources.keys()].map((name) => this.syncBootstrapWatch(name)));
  }

  getWatchedApps(): WatchedApplication[] {
    const registrations = [...(this.fileWatcher?.getWatchedApps() ?? []),
      ...[...this.bootstrapSources].filter(([name]) => this.buildService?.isWatching(name))
        .map(([name, source]) => ({ name, directory: path.dirname(source.path) }))];
    return registrations.flatMap(watch => {
      const handle = this.handles.get(watch.name);
      return handle ? [{ ...watch, generation: handle.generation, definitionRevision: handle.definitionRevision }] : [];
    });
  }

  /** Native subscriptions follow the same owned handles and policy as esbuild. */
  private syncClassicWatches(): void {
    if (!this.devMode || this.watchDisabled || this.stoppingApps || !this.config) {
      this.fileWatcher?.stop();
      this.fileWatcher = null;
      return;
    }
    const apps = [...this.handles.values()].filter(handle => {
      if (handle.entry.bootstrap || !this.allowsWatch(handle.entry) || this.executionBusy(handle.name)) return false;
      if ((handle.status === 'online' || handle.status === 'starting') && !this.appStopIntents.get(handle.name)?.stopped) return true;
      // An internal restart keeps its existing source subscription and pending
      // edits. Re-arming fs.watch on every child generation loses macOS events.
      return !['crashed', 'errored'].includes(handle.status) &&
        Boolean(this.restartCoalescer.get(handle.name)?.inFlight) && this.fileWatcher?.isWatching(handle.entry);
    }).map(handle => handle.entry);
    const config = { ...this.config, apps };
    if (this.fileWatcher) this.fileWatcher.applyConfig(config);
    else {
      this.fileWatcher = new FileWatcher(this.logger, this, config, this.cwd, undefined,
        (entry, attempt) => this.recordWatchOutcome(entry, attempt, 'accepted'));
      this.fileWatcher.start();
    }
  }

  private async syncBootstrapWatch(name: string): Promise<void> {
    const source = this.bootstrapSources.get(name);
    const entry = this.handles.get(name)?.entry;
    if (!this.buildService || !source) return;
    if (!entry || this.executionBusy(name) || !this.allowsWatch(entry) || !entry.bootstrap ||
        path.resolve(entry.cwd ?? this.cwd, entry.bootstrap) !== source.path) {
      const state = this.restartCoalescer.get(name);
      if (state) state.watchSerial = 0;
      await this.buildService.unwatchApp(name);
      return;
    }
    if (this.buildService.isWatching(name)) return;
    await this.buildService.watchApp(name, source.path, source.definition, this.bootstrapChangeListener(name), this.devMode);
    this.confirmBootstrapWatch(name);
  }

  private confirmBootstrapWatch(name: string): void {
    const result = this.buildResults.get(name);
    const handle = this.handles.get(name);
    if (result && handle?.status === 'online' && !handle.definitionRevision)
      this.buildService?.acceptWatchBuild(name, result);
  }

  private bootstrapChangeListener(name: string): () => void {
    return () => {
      void this.restartAfterChange(name).catch((error) => {
        this.logger.error({ app: name, error: (error as Error).message }, 'Restart after source change failed');
      });
    };
  }

  /** Automatic triggers remain revocable while queued; manual restart is independent. */
  async restartAfterChange(name: string, expected?: { generation: string; definitionRevision: number }): Promise<SourceRefreshReceipt | undefined> {
    const canonical = this.resolveAppName(name) ?? name;
    if (expected && canonical !== name)
      throw Errors.badRequest(`Source refresh requires the observed canonical application name '${canonical}'`);
    const handle = this.handles.get(canonical);
    if (expected && (!handle || handle.generation !== expected.generation || handle.definitionRevision !== expected.definitionRevision))
      throw Errors.conflict(`Application '${canonical}' source binding changed; observe its watch status before retrying`);
    if (!handle || !this.allowsWatch(handle.entry)) {
      if (expected) throw Errors.conflict(`Source refresh of '${canonical}' is excluded by the current watch policy`);
      return undefined;
    }
    if (expected && !this.getWatchedApps().some(app => app.name === canonical &&
        app.generation === expected.generation && app.definitionRevision === expected.definitionRevision))
      throw Errors.conflict(`Source watcher for '${canonical}' is unavailable; SDK refresh was not started`);
    const entry = handle.entry;
    const definitionRevision = handle.definitionRevision;
    const generation = handle.generation;
    const attempt = expected && !entry.bootstrap ? this.fileWatcher?.watchStatus(canonical)?.attempt : undefined;
    const result = await this.restartAppCoalesced(canonical, true, 'watch');
    if (handle.definitionRevision !== definitionRevision || result.entry !== entry ||
        result.generation === generation || result.status !== 'online') {
      if (expected) throw Errors.conflict(`Source refresh of '${canonical}' was cancelled or its source binding changed`);
      return undefined;
    }
    const source = this.getWatchedApps().find(app => app.name === canonical &&
      app.generation === result.generation && app.definitionRevision === result.definitionRevision);
    if (expected && !source)
      throw Errors.conflict(`Source watcher for '${canonical}' is unavailable after restart; SDK readiness is not confirmed`);
    const process = this.getApp(canonical);
    if (!source || !process || process.status !== 'online' || process.generation !== source.generation) {
      if (expected) throw Errors.conflict(`Source refresh of '${canonical}' has no matching online observation`);
      return undefined;
    }
    if (attempt !== undefined) this.fileWatcher?.acceptWatchBuild(canonical, attempt);
    return { process, source };
  }

  /** Cached build results per app name */
  private readonly buildResults = new Map<string, BuildResult>();

  /**
   * Per-app restart coalescer state.
   *
   * `inFlight` — the currently-running restart promise (so a concurrent
   *   trigger doesn't kick off a parallel restart and tear down the half-
   *   started state from the previous one).
   * `triggerSerial` — monotonically incremented by external trigger
   *   entry points (BuildService onRebuild, RPC restartApp, manual
   *   `omnitron restart`, deploy.service). Internal coalescer arms
   *   that queue themselves DO NOT bump it.
   * `firedSerial` — value of `triggerSerial` that the most recently
   *   completed restart consumed. A trailing coalesced restart only
   *   fires when `triggerSerial > firedSerial`, i.e. a genuinely new
   *   external trigger arrived during the in-flight window. Two
   *   coalescer arms colliding can no longer cause a self-perpetuating
   *   loop because neither bumps `triggerSerial`.
   * `cooldownUntil` — absolute epoch ms timestamp. Any trigger received
   *   before this clears is queued instead of fired immediately.
   *   Prevents the storm where esbuild's onEnd fires for a freshly-
   *   spawned context milliseconds after the app reports online.
   */
  private readonly restartCoalescer = new Map<
    string,
    {
      inFlight: Promise<AppHandle> | null;
      triggerSerial: number;
      firedSerial: number;
      manualSerial: number;
      watchSerial: number;
      watchBinding: { handle: AppHandle; entry: IEcosystemAppEntry; definitionRevision: number } | null;
      cooldownUntil: number;
    }
  >();

  /**
   * Wall-clock window in ms during which restart triggers from
   * BuildService.watchApp are deferred after `app:online`. Sized so a
   * normal bundle build + child spawn + DI bootstrap fits comfortably
   * inside; anything legitimately changing more often than this is a
   * developer typing very fast, which the regular debounce handles.
   */
  private static readonly POST_ONLINE_COOLDOWN_MS = 3_000;

  /**
   * Orphan-process reaper. Lazily created on first reconcile so unit
   * tests that hit `startApp` directly don't get a periodic timer
   * until the first real reconcile runs (which they bypass by
   * stubbing `bootReconciled = true`).
   */
  private janitor: ProcessJanitor | null = null;

  /**
   * One-shot guard for cold-start reconciliation. T#63 — every code
   * path that lands an app on this orchestrator goes through
   * `ensureBootReconciled()`, regardless of whether the entry-point
   * is `startAll` (daemon-config) or `startApp` (project/stack
   * mode). Pre-T#63 the cold-start sweep only fired inside
   * `startAll`, so project-mode boots silently inherited orphans
   * from the previous daemon generation.
   */
  private bootReconciled = false;
  private bootReconcilePromise: Promise<void> | null = null;

  private topologyDirectory: string | null = null;
  private topologyReady: Promise<void>;
  private resolveTopologyReady: () => void = () => undefined;

  /**
   * Optional metrics sink. Set by the daemon at boot via
   * `setMetricsBridge` so the orchestrator can forward janitor sweeps,
   * esbuild rebuilds, and lifecycle events without coupling itself to
   * the metrics module. Null means metrics are disabled (tests, slim
   * bootstraps).
   */
  private metricsBridge: import('../observability/metrics-bridge.js').ExecutionMetricsSink | null = null;

  constructor(
    private readonly logger: ILogger,
    private readonly pm: ProcessManager,
    private readonly stateStore: StateStore,
    cwd?: string,
    private readonly ownerOptions: {
      reapForeignOrphans?: boolean;
      allowSdklessBootstrap?: boolean;
      captureLog?: (app: string, line: string, context?: ProcessOutputContext) => Promise<void>;
    } = {},
  ) {
    super();
    this.cwd = cwd ?? process.cwd();
    const acceptOutput = (name: string, line: string, stream: 'stdout' | 'stderr', context: ProcessOutputContext) => {
      const app = [...this.handles.keys()].filter(key => name === key || name.startsWith(`${key}/`) || name.startsWith(`${key}-`))
        .sort((a, b) => b.length - a.length)[0];
      const handle = app ? this.handles.get(app) : undefined;
      if (app && handle) return this.childLogForwarder(app, handle)(line, stream, context);
      return undefined;
    };
    if (pm.setOutputSink) pm.setOutputSink(acceptOutput);
    else if (pm.outputCaptureVersion === 1) pm.on('process:output', acceptOutput);
    this.topologyReady = new Promise<void>((resolve) => {
      this.resolveTopologyReady = resolve;
    });
  }

  /** Application RPC listeners never share the owner's management namespace. */
  setTopologyDirectory(directory: string): void {
    this.topologyDirectory = path.resolve(directory);
    this.resolveTopologyReady();
  }

  private async bootstrapRuntime(bootstrap: string): Promise<string> {
    return applicationBootstrapRuntime(bootstrap, BOOTSTRAP_PROCESS_PATH, this.ownerOptions.allowSdklessBootstrap ?? true);
  }

  /**
   * Wire the metrics bridge. Called once during daemon bootstrap.
   * After this, janitor sweeps, esbuild rebuilds, and orchestrator
   * lifecycle events are forwarded to Prometheus.
   */
  setMetricsBridge(bridge: import('../observability/metrics-bridge.js').ExecutionMetricsSink): void {
    this.metricsBridge = bridge;
    bridge.attachOrchestrator(this);
    this.wireOrchestratorTelemetry();
  }

  /**
   * Subscribe to our own EventEmitter to forward state-change events to
   * the metrics bridge. Idempotent so repeated `setMetricsBridge` calls
   * (mostly tests) don't multiply listeners.
   */
  private telemetryWired = false;
  private wireOrchestratorTelemetry(): void {
    if (this.telemetryWired) return;
    this.telemetryWired = true;
    this.on('app:restart', (app: string, attempt: number) => {
      this.metricsBridge?.recordAppRestart(app, attempt, 'crash');
    });
    this.on('app:crash', (app: string) => {
      this.metricsBridge?.recordAppCrash(app);
    });
    this.on('app:escalated', (app: string) => {
      this.metricsBridge?.recordAppEscalated(app);
    });
  }

  private async ensureTopologyReady(timeoutMs = 30_000): Promise<void> {
    if (this.topologyDirectory) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Application topology directory not configured within ${timeoutMs}ms`)),
        timeoutMs,
      );
      timer.unref?.();
    });
    try { await Promise.race([this.topologyReady, timeout]); }
    finally { clearTimeout(timer); }
  }

  // ============================================================================
  // Lifecycle
  // ============================================================================

  /**
   * Refresh the orchestrator's view of the ecosystem config. Called
   * from `daemon.reloadConfig` so a subsequent `restartApp` reads the
   * new entry definition (mode, env, dependsOn, restart policy)
   * instead of the stale copy captured at first `startAll`. Pre-fix
   * the two refs diverged silently after every reload — operators
   * editing ecosystem.config.ts and running `omnitron reload`
   * believed the daemon picked up the changes; in fact only daemon's
   * own RPC service did, and individual app restarts kept running
   * against the pre-reload definition until the daemon itself
   * restarted. P0-G in the audit.
   */
  setConfig(config: IEcosystemConfig): void {
    this.config = config;
    this.syncClassicWatches();

    // Metrics polling is armed here rather than in `startAll` alone.
    //
    // It used to run only from `startAll`, which is the `omnitron start`
    // path. Apps brought up any other way — `stack start`, a single
    // `omnitron start <app>`, or the daemon resuming a stack at boot — were
    // never sampled, so `omnitron list`, `status` and the console's app
    // cards reported cpu 0 / memory 0 for processes that were serving
    // traffic. Observed live: six apps online, every one showing 0 while
    // `ps` reported ~105 MB RSS apiece.
    //
    // `setConfig` is the one point every path passes through, and the call
    // is idempotent — an existing timer is cleared first.
    this.ensureMetricsPolling();
  }

  /**
   * Start metrics sampling if it is not already running.
   *
   * Called from every path that can produce a managed process, so no app can
   * end up unsampled because of how it was started.
   */
  private ensureMetricsPolling(): void {
    if (this.metricsTimer) return;
    this.startMetricsPolling(this.config?.monitoring?.metrics?.interval ?? 5_000);
  }

  /**
   * One-shot cold-start reconciliation: discover pre-existing managed
   * processes, reap fork-workers left over from a previous daemon
   * generation, and arm the periodic janitor sweep. Idempotent —
   * concurrent callers join the in-flight promise; subsequent calls
   * after success are no-ops.
   *
   * Called from BOTH `startAll` (top-level daemon-config boot) and
   * `startApp` (project/stack mode boot), so every code path that
   * lands an app on this orchestrator runs the cleanup. Pre-T#63 the
   * cold-start sweep was gated on `startAll` and never ran in
   * project mode, so an orphan from a previous daemon survived
   * silently and held the listen port hostage from its successor.
   */
  private async ensureBootReconciled(config?: IEcosystemConfig): Promise<void> {
    if (this.bootReconciled) return;
    if (this.bootReconcilePromise) {
      await this.bootReconcilePromise;
      return;
    }
    this.bootReconcilePromise = (async () => {
      // Discovery: surface OMNITRON_MANAGED-tagged processes that match
      // a configured app so the operator can see what's about to be
      // reaped (or — once the ChildContract handshake lands — adopted).
      // P2-A in the audit.
      try {
        const discovered = discoverManagedProcesses();
        const adopted: string[] = [];
        const knownApps = new Set(config?.apps.map((a) => a.name) ?? []);
        for (const proc of discovered) {
          if (proc.ppid === process.pid) continue; // our own freshly-spawned child
          const fqn = proc.fullyQualifiedName;
          const bare = proc.appName;
          if (knownApps.has(fqn) || knownApps.has(bare)) {
            adopted.push(`${fqn}#${proc.pid}`);
          }
        }
        if (adopted.length > 0) {
          this.logger.warn(
            { discovered: adopted.length, apps: adopted },
            'Found pre-existing managed processes — they will be reaped by the janitor in 60s unless adopted',
          );
        }
      } catch (err) {
        this.logger.debug(
          { err: (err as Error).message },
          'Process discovery failed — proceeding without reconcile',
        );
      }

      // Reap any fork-workers left over from a previous daemon BEFORE
      // launching apps. Without this, a hard-killed daemon's children
      // are still alive (now reparented to init); they hold DB
      // connections and listen ports that the new apps will fight
      // for. The reap is bounded by `gracefulMs` (default 3s).
      await this.ensureJanitor().coldStartSweep();

      // Arm the periodic sweep so runtime leaks from partially-failed
      // restart cycles (esbuild-rebuild → spawn-fail → orphan) get
      // collected on every interval.
      this.ensureJanitor().start();
    })();
    try {
      await this.bootReconcilePromise;
      this.bootReconciled = true;
    } finally {
      this.bootReconcilePromise = null;
    }
  }

  async startAll(config: IEcosystemConfig): Promise<void> {
    for (const entry of config.apps) if (entry.enabled !== false) assertApplicationInstances(entry);
    this.config = config;

    // Cold-start orphan reap + periodic janitor arming. Idempotent —
    // safe to call on every boot path. Project-mode flows that call
    // `startApp` directly trigger the same one-shot reconcile, so
    // every boot path lands in the same post-condition. (T#63)
    await this.ensureBootReconciled(config);

    // Dependency-aware skip: if app A fails to start, every app that
    // declares A in `dependsOn` (transitively) is skipped instead of
    // attempted. Without this, a downstream app would launch, fail to
    // reach its missing dependency, crash, and chew through its restart
    // budget — masking the real root cause.
    const failed = new Set<string>();
    const blocked = new Set<string>();

    for (const batch of resolveStartupOrder(config.apps)) {
      const enabled = batch.filter((e) => e.enabled !== false);
      await Promise.all(
        enabled.map(async (e) => {
          const blockingDep = (e.dependsOn ?? []).find((dep) => failed.has(dep) || blocked.has(dep));
          if (blockingDep) {
            blocked.add(e.name);
            this.logger.warn(
              { app: e.name, blockedBy: blockingDep },
              'Skipping app startup — depends on a failed/blocked app'
            );
            return;
          }
          try {
            await this.startApp(e, config);
          } catch (err) {
            failed.add(e.name);
            this.logger.error(
              { app: e.name, error: (err as Error).message },
              'Failed to start app — continuing with remaining apps'
            );
          }
        })
      );
    }

    if (failed.size > 0 || blocked.size > 0) {
      this.logger.warn(
        { failed: [...failed], blocked: [...blocked] },
        'Startup completed with failures — some apps did not launch'
      );
    }

    // Periodic sweep was armed by `ensureBootReconciled` above, and metrics
    // polling by `setConfig` — no second call needed for either.
    this.persistState();
  }

  /**
   * Lazily create the orphan-process janitor with the live "owned
   * pids" snapshot wired to the orchestrator's handle map.
   */
  private ensureJanitor(): ProcessJanitor {
    if (this.janitor) return this.janitor;
    this.janitor = new ProcessJanitor({
      reapForeignOrphans: this.ownerOptions.reapForeignOrphans ?? true,
      logger: this.logger,
      getOwnedPids: () => this.collectOwnedPids(),
      onMetrics: (m) => this.metricsBridge?.recordJanitorSweep(m),
    });
    return this.janitor;
  }

  /**
   * Every OS pid the orchestrator currently considers ours. Cheap — called
   * on every janitor sweep, and the janitor kills whatever this set omits.
   *
   * The rule itself lives in `owned-pids.ts`, where it can be tested: the
   * janitor's own tests supply this set as a fixture, so they could never
   * catch it being incomplete — and it was, by a whole class of process.
   */
  /**
   * Who is holding the port an app could not bind, in one sentence.
   *
   * Called where a start or restart failed, because that is the moment the
   * answer is worth having and the moment nobody has it: the error names the
   * address and never the holder. Measured on this daemon — four
   * `EADDRINUSE` failures on 3005 in thirty-one seconds, `omnitron list`
   * reporting the app crashed with no pid, and the port held the whole time
   * by a child of this very daemon that nothing in its records claimed.
   *
   * Returns null when the failure was not a port clash, and says so out loud
   * when it could not read the machine — a reading that failed and a port
   * nobody holds are different findings.
   */
  async explainPortConflict(message: string): Promise<string | null> {
    const address = addressInUse(message);
    if (!address) return null;

    const { file, args } = holderCommand(address.port, process.platform);
    let output: string;
    try {
      output = await new Promise<string>((resolve, reject) => {
        execFile(file, args, { encoding: 'utf8', timeout: 5_000 }, (err, stdout) => {
          // `ss` and `lsof` both exit non-zero when nothing matches, which is
          // an answer rather than a failure; the empty stdout carries it.
          if (err && !stdout) reject(err);
          else resolve(stdout);
        });
      });
    } catch (err) {
      return `could not read who holds port ${address.port}: ${file} ${(err as Error).message}`;
    }

    const holders = parseHolders(output, process.platform);
    // One `ps` for the parents, before deciding: the decision is pure and
    // takes the answers, so that it can be tested without a machine.
    const parents = new Map<number, number>();
    for (const holder of holders) {
      const ppid = await this.parentOf(holder.pid);
      if (ppid !== undefined) parents.set(holder.pid, ppid);
    }

    const verdict = explainConflict({
      port: address.port,
      holders,
      parentOf: (pid) => parents.get(pid),
      daemonPid: process.pid,
      owned: this.collectOwnedPids(),
    });
    return verdict.because;
  }

  /** The parent of one process, or undefined when it cannot be read. */
  private async parentOf(pid: number): Promise<number | undefined> {
    try {
      const out = await new Promise<string>((resolve, reject) => {
        execFile('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 }, (err, stdout) => {
          if (err && !stdout) reject(err);
          else resolve(stdout);
        });
      });
      const parsed = Number(out.trim());
      return Number.isInteger(parsed) ? parsed : undefined;
    } catch {
      // A process that exited between the two readings has no parent to
      // report, and that is not an error worth a line of its own — the
      // verdict already says the holder was gone.
      return undefined;
    }
  }

  private collectOwnedPids(): Set<number> {
    return collectOwnedPids(
      this.handles.values(),
      (workerId) => this.pm.getWorkerHandle(workerId)?.pid,
      this.managerOwnedPids(),
    );
  }

  /**
   * Every pid the process manager currently vouches for.
   *
   * Two windows, and a process is only safe if both are asked. `getForkedPids`
   * holds a claim from `fork()` until `spawn()` resolves and releases it —
   * after that its own docstring says "the WorkerHandle registry is the
   * authority". `listProcesses()` IS that registry, and it is the only source
   * that answers for a process the orchestrator did not start: the daemon's
   * system workers go through this same manager but belong to no app handle,
   * so walking `this.handles` can never see them.
   *
   * Terminal records are excluded deliberately. They keep the pid they had,
   * the OS reuses pids, and a stale one here would vouch for exactly the
   * leaked worker the janitor exists to reap.
   */
  private managerOwnedPids(): number[] {
    const pids: number[] = [...(this.pm.getForkedPids?.() ?? [])];
    for (const info of this.pm.listProcesses?.() ?? []) {
      if (typeof info.pid !== 'number') continue;
      if (TERMINAL_PROCESS_STATUSES.has(info.status)) continue;
      pids.push(info.pid);
    }
    return pids;
  }

  private readonly standby = new WeakMap<AppHandle, InstalledStandby>();

  /** A reused slot must be the exact retained side of an accepted transfer.
   * Reopening its stack would release the worker fence too early. */
  private verifyStandbyReturn(permit: StandbyPermit, source: AppHandle) {
    const [project, stack] = permit.source.split('/') as [string, string, string];
    const prior = { project, stack: oppositeInstalledStack(stack) };
    this.assertExecutionIdle(prior);
    const intent = this.stateStore.getStackIntent(prior);
    const active = this.stackExecutionPlan({ project, stack });
    const previous = this.standby.get(source);
    if (active.phase !== 'running' || intent.phase !== 'stopped' || !intent.delegated ||
        intent.revision >= Number.MAX_SAFE_INTEGER || intent.delegated.stack !== stack ||
        intent.delegated.revision !== active.revision || intent.delegated.requiredStop !== stopFingerprint(active) ||
        previous?.activated !== intent.delegated.fingerprint || previous.retirement !== intent.operationId ||
        !previous.successor)
      throw Error('Return requires the exact active delegation');
    previous.successor(this.releaseMembership(source, true).workers);
  }

  /** Owner-internal admission only. No declaration, RPC or environment variable
   * grants a second execution. The caller must independently attest passivity. */
  async startInstalledStandby(candidate: IEcosystemAppEntry, config: IEcosystemConfig, review: StandbyPermit): Promise<AppHandle> {
    const permit = structuredClone(review), entry = structuredClone(candidate), cfg = structuredClone(config);
    const name = standbyName(permit);
    if (entry.name !== name || !entry.bootstrap || !entry.releaseRoot || entry.script || entry.watch ||
        Object.hasOwn(cfg.stacks ?? {}, 'deployed-b') || Object.hasOwn(this.config?.stacks ?? {}, 'deployed-b') ||
        !entry.env?.['OMNITRON_STACK'] ||
        installedEntryRevision(entry, cfg, this.cwd) !== permit.installed.entrySha256)
      throw Error('Standby requires the reviewed installed bootstrap');
    const source = this.handles.get(permit.source);
    if (!source || !this.installedLaunches.has(source)) throw Error('Missing installed standby predecessor');
    const replacing = permit.replaces !== undefined;
    const stopped = this.appStopIntents.get(name);
    let expectedIntent = stopped;
    const fence = this.releaseObservationFence(source);
    const revision = source.releaseRevision, members = this.releaseMembership(source, true).workers;
    const membership = captureMembers(members);
    const check = () => {
      fence();
      this.assertLaunchScope(permit.source);
      if (replacing) {
        this.verifyStandbyReturn(permit, source);
        this.assertApplicationFence(name);
        if (!expectedIntent || this.appStopIntents.get(name) !== expectedIntent ||
            expectedIntent.stopped !== (expectedIntent === stopped))
          throw Error('Retained standby stop changed');
      } else this.assertLaunchScope(name);
      if (standbyName(permit) !== name || (!replacing && this.appStopIntents.get(name)?.stopped) ||
          source.status !== 'online' || source.generation !== permit.generation ||
          revision !== source.releaseRevision || source.release.state !== 'confirmed' ||
          (source.release.consumer?.manifestSha256 ?? source.release.manifestSha256) !== permit.sourceManifest)
        throw Error('Standby predecessor changed');
      membership(this.releaseMembership(source, true).workers);
    };
    check();
    return this.lifecycleQueue.enqueue(name, 'start', async () => {
      check();
      const workers = new StandbyWorkers(permit, members.map(member => member.worker));
      const retained = this.handles.get(name);
      if (permit.replaces !== undefined) {
        this.retainedApp(name, permit.replaces);
        if (!stopped?.stopped) throw Error('Missing stopped standby generation');
        expectedIntent = { revision: stopped.revision, stopped: false };
        this.appStopIntents.set(name, expectedIntent);
      } else if (this.handles.has(name) || this.appStopIntents.get(name)?.stopped)
        throw Error('Standby identity is occupied or stopped');
      const staged: InstalledStandby = { name, permit, check, workers };
      try { return await this.startAppInternal(entry, cfg, permit.installed, staged); }
      catch (error) {
        if (retained && stopped && this.handles.get(name) === retained && this.appStopIntents.get(name) === expectedIntent)
          this.appStopIntents.set(name, stopped);
        throw error;
      }
    });
  }

  /** The original stop is already durable before the private process grants
   * can be used. A lost acknowledgement can only rejoin this exact handoff. */
  private async activateInstalledStandby(stop: StackExecutionReceipt, candidate: StackExecutionPlan) {
    const old = structuredClone(stop), next = structuredClone(candidate);
    const scope = { project: old.project, stack: old.stack };
    const destination = oppositeInstalledStack(scope.stack);
    if (next.project !== scope.project || next.stack !== destination ||
        (next.phase !== 'standby' && (scope.stack !== 'deployed' || next.phase !== 'running')) ||
        !next.apps.length || (old as ExecutionReceipt).application !== undefined ||
        (next as ExecutionPlan).application !== undefined)
      throw Error('Invalid standby handoff scopes');
    const stopIntent = this.stateStore.getStackIntent(scope);
    const running = activatedPlan(next);
    const fingerprint = topologyRevision({ kind: 'activate-standby', scope, stop: stopIntent.fingerprint,
      operation: old.operationId, revision: old.revision, stopped: old.stopped, next });
    return this.executionOperation(scope, old.operationId, fingerprint, async () => {
      this.assertExecutionIdle(next);
      const earlier = this.stackExecutionPlan(scope);
      if (earlier.phase !== 'stopped' || earlier.revision !== old.revision ||
          earlier.apps.length !== next.apps.length || earlier.apps.length !== old.stopped.length ||
          earlier.apps.some((app, i) => app.name !== old.stopped[i]) ||
          topologyRevision(this.stackExecutionPlan(next)) !== topologyRevision(stopIntent.delegated ? running : next))
        throw Error('Standby requires the complete stopped predecessor and live successor');
      const tasks: WorkerActivation[] = [];
      const pids: number[] = [];
      const guards: Array<() => void> = [];
      const activated: InstalledStandby[] = [];
      const manifests = new Set<string>(), sources = new Set<string>();
      for (const [i, app] of next.apps.entries()) {
        const predecessor = earlier.apps[i]!;
        const handle = this.handles.get(app.name);
        const staged = handle && this.standby.get(handle);
        // Expiry gates admission through the last check before retiring the
        // source. Rejoining the same committed stop uses its pinned identity.
        if (!handle || !staged?.successor || staged.retirement !== old.operationId || staged.name !== app.name ||
            staged.permit.source !== predecessor.name || staged.permit.generation !== predecessor.generation ||
            !handle.supervisor || handle.status !== 'online' || handle.release.state !== 'confirmed')
          throw Error('Standby application was not admitted for this predecessor');
        const { workers, permit, successor } = staged;
        activated.push(staged);
        const members = this.releaseMembership(handle, true).workers;
        successor(members);
        for (const { worker } of members) {
          if (!worker.pid || pids.includes(worker.pid)) throw Error('Ambiguous standby pid');
          pids.push(worker.pid);
        }
        const previous = this.retainedApp(predecessor.name, predecessor.generation);
        if ((previous.binding.consumer ?? previous.binding).manifestSha256 !== permit.sourceManifest)
          throw Error('Predecessor manifest changed');
        sources.add(permit.sourceManifest);
        manifests.add((permit.installed.consumer ?? permit.installed).manifestSha256);
        const fence = this.releaseObservationFence(handle);
        const revision = handle.releaseRevision;
        guards.push(() => {
          fence();
          workers.assertRetired();
          this.assertApplicationFence(app.name);
          successor(this.releaseMembership(handle, true).workers);
          if (staged.name !== app.name || handle.releaseRevision !== revision ||
              handle.generation !== app.generation || handle.status !== 'online' ||
              handle.release.state !== 'confirmed' ||
              (handle.release.consumer ?? handle.release).manifestSha256 !== (permit.installed.consumer ?? permit.installed).manifestSha256)
            throw Error('Standby membership changed during activation');
        });
        for (const proc of permit.processes) {
          if (proc.sideEffects !== 'deferred') continue;
          const listener = handle.topologyProcesses?.find(p => p.name === proc.name)?.transports;
          tasks.push(workers.activation(proc.name, proc.provides.length ? 'provider' :
            listener?.http || listener?.websocket ? 'listener' : 'background',
          handle.supervisor.getChildProxy(`${app.name}/${proc.name}`)));
        }
      }
      if (sources.size !== 1 || manifests.size !== 1) throw Error('Mixed standby release pair');
      const verify = () => {
        this.assertExecutionIdle(next);
        const current = this.stateStore.getStackIntent(scope);
        if (current.operationId !== old.operationId || current.phase !== 'stopped' || current.revision !== old.revision ||
            (current.delegated && current.delegated.fingerprint !== fingerprint) ||
            topologyRevision(this.stackExecutionPlan(next)) !== topologyRevision(current.delegated ? running : next))
          throw Error('Standby handoff was superseded');
        for (const guard of guards) guard();
      };
      verify();
      if (!this.stateStore.getStackIntent(scope).delegated) {
        const requiredStop = stopFingerprint(activatedPlan(this.stackExecutionPlan(next)));
        const grant = { stack: destination, revision: running.revision, fingerprint, requiredStop, pids };
        if (next.phase === 'standby') this.stateStore.rotateInstalledDelegation(old, next, grant);
        else this.stateStore.updateStackIntent(scope, current => {
          if (current.phase !== 'stopped' || current.revision !== old.revision ||
              current.operationId !== old.operationId || current.delegated) throw Error('Standby stop changed');
          return { ...current, delegated: grant };
        });
      }
      await startStandbyWorkers(tasks, () => {
        verify();
        if (this.stateStore.getStackIntent(scope).delegated?.fingerprint !== fingerprint)
          throw Error('Worker delegation was lost');
      });
      for (const stage of activated) stage.activated = fingerprint;
      return { fingerprint, processes: tasks.length };
    });
  }

  async startApp(entry: IEcosystemAppEntry, config?: IEcosystemConfig): Promise<AppHandle> {
    return this.admitStart(entry, config);
  }

  private async admitStart(entry: IEcosystemAppEntry, config?: IEcosystemConfig, prepared?: WatchLaunch): Promise<AppHandle> {
    assertApplicationInstances(entry);
    const stopGeneration = this.stopGeneration;
    if (this.stoppingApps) throw new Error('Application stop is in progress; new starts are not admitted');
    // Defensive auto-namespacing — promotes a bare entry.name to the
    // canonical `${project}/${stack}/${name}` form when the env carries
    // OMNITRON_PROJECT + OMNITRON_STACK. Catches every code path that
    // bypasses ProjectService.startStack:
    //   - direct CLI `omnitron start <name>` (no stack context)
    //   - legacy ecosystem configs without per-app namespace
    //   - daemon startAll() flows over a not-yet-namespaced config
    entry = ensureNamespacedEntry(entry);
    if (standbyScope(entry.name)) throw Error('Reserved standby identity requires owner admission');
    this.assertAppStartAllowed(this.resolveAppName(entry.name) ?? entry.name);
    if (!this.appStopIntents.has(entry.name)) {
      this.appStopIntents.set(entry.name, { revision: 0, stopped: false });
    }
    const stopRevision = this.appStopIntents.get(entry.name)?.revision;
    // T#63: run the one-shot cold-start reconcile (orphan reap +
    // janitor arming) before ANY app spawns. Project-mode boots flow
    // through `projectService.startStack → orchestrator.startApp`
    // and historically bypassed the reap entirely — a previous
    // daemon's children (now reparented to init) kept their HTTP
    // listen ports and the fresh child failed to bind silently.
    // No-op after first call thanks to `bootReconciled`.
    await this.ensureBootReconciled(config);
    if (this.stoppingApps || stopGeneration !== this.stopGeneration ||
        stopRevision !== this.appStopIntents.get(entry.name)?.revision) {
      throw new Error('Application stop interrupted start admission');
    }

    const intent = this.appStopIntents.get(entry.name);
    const wasStopped = intent?.stopped;
    if (intent) intent.stopped = false;
    const inflight = this.startingApps.get(entry.name);
    if (inflight && !wasStopped) {
      this.logger.debug({ app: entry.name }, 'Coalescing concurrent startApp into in-flight launch (T#57)');
      return inflight;
    }
    // Serialise against stop/restart for the same app via the
    // lifecycle queue. A stopApp arriving while this start is queued
    // (or in-flight) now waits its turn instead of racing through
    // and leaving an orphan supervisor.
    const promise = this.lifecycleQueue.enqueue(entry.name, 'start', () =>
      this.startAppInternal(entry, config, undefined, undefined, prepared),
    ).finally(() => {
      if (this.startingApps.get(entry.name) === promise) this.startingApps.delete(entry.name);
    });
    this.startingApps.set(entry.name, promise);
    return promise;
  }

  private async startAppInternal(entry: IEcosystemAppEntry, config?: IEcosystemConfig, installed?: InstalledAppBinding,
    standby?: InstalledStandby, prepared?: WatchLaunch): Promise<AppHandle> {
    if (standby ? standbyName(standby.permit) !== entry.name : standbyScope(entry.name))
      throw Error('Invalid standby admission');
    standby?.check();
    assertApplicationInstances(entry);
    if (!installed) this.assertAppStartAllowed(entry.name);
    else this.assertApplicationFence(entry.name);
    // Persist ecosystem config for restartApp — stack mode passes config per-app,
    // but restartApp calls startApp without it.
    if (config && !this.config) {
      this.config = config;
    }
    const cfg = config ?? this.config;
    if (!cfg) throw new Error('Ecosystem config not loaded');

    // Deduplicate by effective app identity. Project-mode registers
    // apps as `${project}/${stack}/${app}`; non-project paths use the
    // bare `${app}` short name. They refer to the SAME physical app
    // and must never coexist as separate handles — the duplicate
    // would compete for the port and the orphan-reaper's owned-pid
    // accounting would split between them.
    //
    // Policy:
    //   - exact key already exists, online   → return it (idempotent)
    //   - exact key already exists, not online → fall through and re-launch
    //     under the same key
    //   - different fully qualified keys are distinct apps and coexist
    //   - bare/qualified keys with the same effective short name:
    //       - new is MORE specific (namespaced) and existing is bare → stop
    //         the bare one and re-launch under the namespaced key. Without
    //         this, a boot-race where bare-name auto-start beats the
    //         project/stack flow strands the app under the wrong key and
    //         webapp/CLI lookups by namespaced key see it as stopped.
    //       - new is LESS-or-equally specific → refuse: operator should
    //         restart by canonical name, not register an alias.
    const effective = effectiveAppName(entry.name);
    const newIsNamespaced = entry.name.includes('/');
    if (!newIsNamespaced && [...this.handles.keys()].filter(key => key.includes('/') && effectiveAppName(key) === effective).length > 1) {
      throw new Error(`Ambiguous app name '${entry.name}'; use its full project/stack/app identity`);
    }
    for (const [key, h] of this.handles) {
      if (key === entry.name) continue;
      if (effectiveAppName(key) !== effective) continue;
      const existingIsNamespaced = key.includes('/');
      // Qualified identities are separate deployments, even when their basename matches.
      if (newIsNamespaced && existingIsNamespaced) continue;
      if (installed) throw new Error('Installed stack start cannot displace another application');
      this.assertAppStartAllowed(key);
      // A bare alias may still refer to the one qualified deployment.
      if (h.status === 'online') {
        if (newIsNamespaced && !existingIsNamespaced) {
          this.logger.info(
            { stale: key, replacing_with: entry.name, effective },
            'Stopping bare-name handle to re-register under namespaced key',
          );
          try {
            await this.stopApp(key);
          } catch (err) {
            this.logger.error(
              { stale: key, error: (err as Error).message },
              'Cannot replace app registration while its previous processes remain unconfirmed',
            );
            throw new Error(`Cannot replace '${key}' with '${entry.name}': the previous application did not stop`, { cause: err });
          }
          this.handles.delete(key);
          this.syncClassicWatches();
          if (key !== entry.name) this.metricsBridge?.evictApp(key);
          continue;
        }
        this.logger.warn(
          { existing: key, attempted: entry.name, effective },
          'App already running under a canonical name — refusing duplicate registration',
        );
        return h;
      }
      // Existing handle is errored/stopped — replace silently so a
      // failed previous launch doesn't permanently block the canonical
      // form.
      this.logger.info(
        { stale: key, replacing_with: entry.name, effective },
        'Replacing stale duplicate handle',
      );
      // The handle is errored or stopped, so `stopApp` never ran for it and
      // its services are still registered on the daemon's Netron. Dropping the
      // handle here is the last moment anything knows they exist — or that its
      // processes still run: an errored app's other children and its pools.
      await this.tearDownApp(h);
      this.handles.delete(key);
      this.syncClassicWatches();
      // Drop any metrics that were collected under the stale alias so it
      // doesn't haunt future snapshots as a ghost offline app.
      if (key !== entry.name) this.metricsBridge?.evictApp(key);
    }

    const existing = this.handles.get(entry.name);
    if (existing && existing.status === 'online') {
      this.logger.warn({ app: entry.name }, 'App already running');
      return existing;
    }
    // A handle that is not online may still run processes. A crash restart and
    // a cool-down recovery only flip its status before coming here; one child
    // crashing leaves its siblings — the server among them — up; and its pools
    // were never any supervisor's to stop. Stopped before the new handle
    // starts, or the new one finds its own predecessor on its port: on
    // sample/test (2026-09-25) payments's crash restarts failed five times on
    // `EADDRINUSE :3004`, «held by … a child this daemon still accounts for».
    if (existing && !installed) {
      await this.tearDownApp(existing);
    }

    // A sealed entry never inherits a former source build, including a
    // bootstrap-to-classic transition. Retained resumes still reject pollution.
    if (entry.releaseRoot && !installed) await this.discardSourceBuild(entry.name);

    const mode = entry.bootstrap ? 'bootstrap' : 'classic';
    const carriedWatch = mode === 'classic' && this.fileWatcher?.isWatching(entry);
    const handle = new AppHandle(entry, mode);
    // Arm classic subscriptions before the child can read any source.
    if (mode === 'classic') handle.markStarting();
    if (standby) this.standby.set(handle, standby);
    // The restart budget belongs to the APP, not to this handle instance.
    // Every start replaces the handle, so a counter that starts at zero here
    // can never reach `maxRestarts` — which made the budget, the escalation
    // and the cool-down unreachable even once the restart itself worked. The
    // window is enforced by the policy, not by forgetting.
    if (existing) { handle.restarts = existing.restarts; handle.restartWindow = existing.restartWindow; }
    this.handles.set(entry.name, handle);
    this.syncClassicWatches();
    const initialWatch = mode === 'classic' && !carriedWatch ? this.fileWatcher?.watchStatus(entry.name)?.attempt : undefined;

    // Arm metrics sampling here — the one place an app enters the registry.
    //
    // It used to be armed only from `startAll` (the `omnitron start` path).
    // Anything else — `stack start`, a single `omnitron start <app>`, the
    // daemon resuming a stack at boot — was never sampled, so `list`,
    // `status` and the console's app cards reported cpu 0 / memory 0 for
    // processes serving traffic. Observed: six apps online, every one at
    // zero, while `ps` showed ~105 MB RSS apiece.
    //
    // `setConfig` looked like the right seam but is only called on config
    // RELOAD, so it never fired on a normal start. This is the seam that
    // actually covers every path. Idempotent: re-arming replaces the timer.
    this.ensureMetricsPolling();

    this.logger.info({ app: entry.name, mode }, 'Starting app');

    try {
      if (mode === 'bootstrap' && entry.releaseRoot) {
        // Introspection executes bootstrap code before the final module check.
        // Classic launches go straight to the same verifier before fork.
        handle.release = await verifyLaunchRelease(entry, handle.generation, [installedExecutable(entry, this.cwd)]);
        requireInstalledBinding(handle.release, installedEntryRevision(entry, cfg, this.cwd), installed);
      }
      const launch = mode === 'classic' ? await this.launchClassicMode(entry, handle, cfg, installed, prepared)
        : await this.launchBootstrapMode(entry, handle, cfg, installed, prepared?.bootstrap);
      if (standby) {
        standby.check();
        if (handle.status !== 'online') throw Error('Standby did not become ready');
        requireInstalledBinding(handle.release, installedEntryRevision(entry, cfg, this.cwd), installed);
        standby.successor = captureMembers(this.releaseMembership(handle, true).workers);
      }
      // «App started» only for an app that is. It was logged in the same
      // millisecond as a child's «Process failed to start», for an app whose
      // processes never all came up.
      if (handle.status === 'online') {
        if (launch && !this.installedLaunches.has(handle))
          this.installedLaunches.set(handle, { binding: Object.freeze(launch), config: cfg });
        this.logger.info({ app: entry.name, pid: handle.pid, mode }, 'App started');
      } else {
        this.logger.error(
          { app: entry.name, status: handle.status, mode },
          'App did not come up — not every declared process started',
        );
      }
      this.persistState();
      return handle;
    } catch (err) {
      // `errored` rather than `crashed` is the right REPORT — the app never
      // ran. It was also, until now, the end of the story: `'errored'` is read
      // by no code in this repository outside formatters, `status` and a
      // metrics label, so a start that failed was never attempted again. One
      // try, then errored until a human noticed.
      //
      // That asymmetry is backwards. A failure to start is MORE likely to be
      // transient than a crash after a successful boot — a dependency still
      // coming up, a disk still cold, a machine briefly loaded. Six bootstrap
      // apps here timed out at `config:loading` under a load average of 149
      // and stayed down after the load passed, because nothing asked again.
      //
      // The counter is bumped by hand because `markErrored()` deliberately
      // does not (an app that never ran has not "restarted"), and without it
      // the budget below can never trip and the retry would be unbounded.
      // A rejected topology is not a partially running application. Keep
      // resource ownership if cleanup fails so a later stop can retry it.
      handle.markStopping();
      let failure = err;
      try {
        await this.tearDownApp(handle);
        handle.markStopped();
        // A failed passive launch cannot consume the retained installation.
        // Keep the failed handle for cleanup if teardown itself fails.
        if (standby && this.handles.get(entry.name) === handle) {
          if (existing) this.handles.set(entry.name, existing);
          else this.handles.delete(entry.name);
        }
      }
      catch (cleanupError) { failure = new AggregateError([err, cleanupError],
        `Application '${entry.name}' startup failed and cleanup is incomplete: ${String(err)}; ${String(cleanupError)}`); }
      handle.markErrored();
      handle.recordExit({ code: null, signal: null, expected: false, message: String(failure) });
      handle.restarts++;
      this.persistState();
      // A failed activation can have an unacknowledged external effect.
      if (!installed && !handle.topologyProcesses?.some(p => p.activation)) this.scheduleRecovery(entry, handle, cfg);
      throw failure;
    } finally {
      this.syncClassicWatches();
      if (mode === 'classic' && handle.status === 'online' && this.handles.get(entry.name) === handle)
        this.fileWatcher?.ready(entry.name, initialWatch);
    }
  }

  /**
   * Everything a handle still runs, stopped: its supervisor's children (or its
   * classic child process) AND its topology pools.
   *
   * The pools were missed. A pool's workers are not the supervisor's children
   * — they are the daemon's, siblings of the server, recorded only in
   * `topologyPools` — so `supervisor.stop()` never reached them, and nothing
   * in the orchestrator destroyed a pool: only the daemon's own shutdown did.
   * Every restart of an app with `instances > 1` left the previous workers
   * running. On sample/test (2026-09-25): quotes's `ohlcv-aggregator` and
   * storage's `transform` in three generations at once.
   *
   * The pools go even when the supervisor's stop throws: a stop that failed
   * half-way must not also leave the half nobody asked about.
   */
  private async tearDownProcesses(handle: AppHandle, force = false, timeout = 10_000): Promise<void> {
    const failures: unknown[] = [];
    try {
      if (handle.mode === 'bootstrap' && handle.supervisor) {
        await handle.supervisor.stop();
      } else if (handle.childProcess) {
        await this.stopChildProcess(handle, force, timeout);
      }
    } catch (error) { failures.push(error); }
    for (const [name, pool] of handle.topologyPools) {
      try {
        await pool.destroy();
        handle.topologyPools.delete(name);
      } catch (error) {
        failures.push(error);
        this.logger.error({ app: handle.name, pool: name, error: String(error) },
          'Pool termination unconfirmed; retaining ownership for retry');
      }
    }
    if (failures.length) {
      throw new AggregateError(failures, `Application stop incomplete: ${failures.map(String).join('; ')}`);
    }
  }

  /** Close only the listener and registrations owned by this launch. */
  private async releaseExposedServices(handle: AppHandle): Promise<void> {
    if (!handle.topology) return;
    await handle.topology.close();
    handle.topology = null;
  }

  private async tearDownApp(handle: AppHandle, force = false, timeout = 10_000): Promise<void> {
    const failures: unknown[] = [];
    try { await this.releaseExposedServices(handle); } catch (error) { failures.push(error); }
    try { await this.tearDownProcesses(handle, force, timeout); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures,
      `Application '${handle.name}' stop incomplete: ${failures.map(String).join('; ')}`);
  }

  /** Historical launch identity stays private to the handle; membership changes can invalidate its live release observation. */
  private readonly installedLaunches = new WeakMap<AppHandle, InstalledLaunch>();
  private readonly executionOperations = new Map<string, { id: string; fingerprint: string; promise: Promise<unknown> }>();

  getExecutionCapabilities() { return OWNER_CAPABILITIES; }

  /** Only the resident owner can resolve the actual PM channels. An observation
   * cannot grant a task, change a binding, or read application configuration. */
  async inspectRollbackFacts(request: RollbackInspection): Promise<string> {
    try {
      const input = structuredClone(request);
      if (!validRollbackQuery(input) || typeof input.app !== 'string' ||
          !/^[\w.-]+\/deployed\/[\w.-]+$/.test(input.app)) throw Error();
      const handle = this.handles.get(input.app);
      const launch = handle && this.installedLaunches.get(handle);
      if (!handle || !launch || !handle.entry.bootstrap || !handle.entry.releaseRoot) throw Error();
      const fence = this.releaseObservationFence(handle);
      const revision = handle.releaseRevision;
      const { workers } = this.releaseMembership(handle, true);
      const membership = captureMembers(workers);
      const confirm = () => {
        fence();
        if (this.installedLaunches.get(handle) !== launch || handle.releaseRevision !== revision ||
            handle.name !== input.app || handle.generation !== input.generation || handle.status !== 'online' ||
            handle.release.state !== 'confirmed' || handle.release.basis !== 'verified-launch' ||
            handle.release.launchId !== input.generation || handle.release.consumer?.app !== effectiveAppName(input.app) ||
            handle.release.consumer.manifestSha256 !== input.manifestSha256)
          throw Error();
        requireInstalledBinding(handle.release, installedEntryRevision(handle.entry, launch.config, this.cwd), launch.binding);
        membership(this.releaseMembership(handle, true).workers);
      };
      confirm();
      await verifyRollbackWorkers(input, workers, confirm);
      confirm();
      return input.challenge;
    } catch {
      throw Error('Unconfirmed rollback facts');
    }
  }

  private executionBusy(name: string): boolean {
    return [...this.executionOperations.keys()].some(key => name === key || name.startsWith(`${key}/`));
  }

  private assertExecutionIdle(scope: ExecutionScope): void {
    const key = executionScopeKey(scope);
    if ([...this.executionOperations.keys()].some(active => active === key || active.startsWith(`${key}/`) || key.startsWith(`${active}/`))) {
      throw new Error(`Execution scope '${key}' is busy; wait for its stop or reconciliation before starting another operation`);
    }
  }

  /** One in-flight boundary for whole-stack and child-scope lifecycle mutations. */
  private executionOperation<T>(scope: ExecutionScope, operationId: string, fingerprint: string, work: () => Promise<T>): Promise<T> {
    const key = executionScopeKey(scope);
    if (typeof operationId !== 'string' || !/^[a-f0-9-]{36}$/.test(operationId)) throw new Error('Invalid execution operation identity');
    const active = this.executionOperations.get(key);
    if (active?.id === operationId && active.fingerprint === fingerprint) return active.promise as Promise<T>;
    this.assertExecutionIdle(scope);
    // Reserve before invoking work, including its synchronous checks and first write.
    const promise = Promise.resolve().then(work).finally(() => {
      this.executionOperations.delete(key);
      this.syncClassicWatches();
    });
    this.executionOperations.set(key, { id: operationId, fingerprint, promise });
    this.syncClassicWatches();
    return promise;
  }

  /**
   * Reconcile an explicitly selected graph behind its durable stop fence.
   * This neither stops nor starts a process and never deletes logs or artifacts.
   * The controller's existing release selection remains the desired-state source.
   */
  reconcileStoppedStack(request: StackExecutionStop & { entries: IEcosystemAppEntry[] }) {
    const input = structuredClone(request);
    const { plan, entries, operationId } = input;
    const key = stackExecutionKey(plan);
    if ((plan as ExecutionPlan).application !== undefined || plan.phase !== 'stopped') {
      throw new Error('Stack reconciliation requires a completed whole-stack stop');
    }
    if (!Array.isArray(entries)) throw new Error('Stack reconciliation requires the complete target graph');
    const target = new Map<string, IEcosystemAppEntry>();
    for (const entry of entries) {
      if (!entry || typeof entry.name !== 'string' || !entry.name.startsWith(`${key}/`) ||
          executionScopeKey({ ...plan, application: entry.name.slice(key.length + 1) }) !== entry.name || target.has(entry.name)) {
        throw new Error('Stack reconciliation requires unique canonical applications inside its scope');
      }
      assertApplicationInstances(entry);
      target.set(entry.name, entry);
    }
    const fingerprint = topologyRevision({ kind: 'reconcile', ...input });
    return this.executionOperation(plan, operationId, fingerprint, async () => {
      if (topologyRevision(this.stackExecutionPlan(plan)) !== topologyRevision(plan)) {
        throw new Error('Stack changed; inspect its stopped generations before reconciling');
      }
      const retained = plan.apps.map(app => {
        const handle = this.handles.get(app.name)!;
        return { handle, definition: handle.definitionRevision };
      });
      const assertStopped = () => {
        if (this.stoppingApps) throw new Error('Global application shutdown is active; wait before reconciling the stack');
        for (const { handle, definition } of retained) {
          if (this.handles.get(handle.name) !== handle || handle.definitionRevision !== definition ||
              handle.status !== 'stopped' || handle.pid !== null || handle.childProcess || handle.supervisor ||
              handle.topology || handle.topologyPools.size || this.restartCoalescer.get(handle.name)?.inFlight) {
            throw new Error(`Application '${handle.name}' is not the reviewed, fully stopped generation`);
          }
        }
      };
      assertStopped();
      // Revoke old plans durably before changing watchers or the retained inventory.
      const intent = this.stateStore.updateStackIntent(plan, current => {
        if (current.phase !== 'stopped' || current.revision !== plan.revision || current.revision === Number.MAX_SAFE_INTEGER) {
          throw new Error('Stack stop changed before reconciliation');
        }
        return { phase: 'stopped', revision: current.revision + 1, operationId, fingerprint };
      });
      for (const { handle } of retained) await this.discardSourceBuild(handle.name);
      assertStopped();
      const expected = { ...plan, revision: intent.revision };
      if (topologyRevision(this.stackExecutionPlan(plan)) !== topologyRevision(expected)) {
        throw new Error('Stack changed during reconciliation; it has not been enabled');
      }
      const retired: string[] = [];
      // No await between final validation and the complete inventory change.
      for (const { handle } of retained) {
        const entry = target.get(handle.name);
        if (entry) handle.redefine(entry);
        else {
          this.handles.delete(handle.name);
          this.clearCoolDown(handle.name);
          this.restartCoalescer.delete(handle.name);
          this.appStopIntents.delete(handle.name);
          retired.push(handle.name);
        }
      }
      this.persistState();
      this.syncClassicWatches();
      for (const name of retired) {
        this.emit('app:retired', name);
        this.metricsBridge?.evictApp(name);
      }
      await this.stateStore.flush();
      this.logger.info({ project: plan.project, stack: plan.stack, revision: intent.revision, retired }, 'Stopped stack membership reconciled');
      return { project: plan.project, stack: plan.stack, revision: intent.revision, retired,
        retained: retained.filter(({ handle }) => target.has(handle.name)).map(({ handle }) => handle.name),
        added: [...target.keys()].filter(name => !plan.apps.some(app => app.name === name)), observedAt: new Date().toISOString() };
    });
  }

  /** The owner supplies generations; backend caches cannot establish stop authority. */
  async inspectStackExecution(scope: StackExecutionScope): Promise<StackExecutionPlan> {
    return this.stackExecutionPlan(scope);
  }

  private stackExecutionPlan(scope: StackExecutionScope): StackExecutionPlan {
    return this.executionPlan({ project: scope.project, stack: scope.stack });
  }

  async inspectExecution(scope: ExecutionScope): Promise<ExecutionPlan> {
    return this.executionPlan(scope);
  }

  private executionPlan(scope: ExecutionScope): ExecutionPlan {
    const key = executionScopeKey(scope);
    const names = this.listHandleNames().filter(name => executionScopeOwns(scope, name)).sort();
    if (scope.application !== undefined && names.length !== 1) throw new Error(`Application '${key}' is not retained by this owner`);
    if (names.some(name => this.lifecycleQueue.isBusy(name)) ||
        [...this.startingApps.keys()].some(name => executionScopeOwns(scope, name))) {
      throw new Error(`Execution scope '${key}' has active application operations; retry after they finish`);
    }
    const { revision, phase, delegated } = this.stateStore.getExecutionIntent(scope);
    const passive = delegated && names.some(name => {
      const handle = this.handles.get(name)!;
      return handle.status !== 'stopped' && this.standby.get(handle)?.permit.replaces !== undefined;
    });
    const parent = scope.application !== undefined ? this.stateStore.getStackIntent(scope) : undefined;
    if (parent?.phase === 'stopping' || parent?.phase === 'starting') throw new Error('Parent stack has an unfinished operation');
    return { project: scope.project, stack: scope.stack, revision, phase: passive ? 'standby' : phase,
      ...(scope.application !== undefined && { application: scope.application, parentRevision: parent!.revision }),
      apps: names.map(name => ({ name, generation: this.handles.get(name)!.generation })) };
  }

  private retainedApp(name: string, generation: string) {
    const handle = this.handles.get(name);
    if (handle) assertApplicationInstances(handle.entry);
    if (!handle || handle.generation !== generation || handle.status !== 'stopped' || handle.pid !== null ||
        handle.childProcess || handle.supervisor || handle.topology || handle.topologyPools.size) {
      throw new Error(`Application '${name}' is not the retained stopped generation`);
    }
    const bare = effectiveAppName(name);
    if (this.handles.has(bare) || this.startingApps.has(bare) || this.lifecycleQueue.isBusy(bare) ||
        this.buildResults.has(name) || !handle.entry.releaseRoot || !path.isAbsolute(handle.entry.cwd ?? '') ||
        (handle.entry.bootstrap && !handle.entry.env?.['OMNITRON_STACK'])) {
      throw new Error(`Application '${name}' requires an unambiguous precompiled installed release with retained launch configuration`);
    }
    const launch = this.installedLaunches.get(handle);
    if (!launch) throw new Error(`Application '${name}' has no verified installed launch recorded for its generation`);
    if (launch.binding.entrySha256 !== installedEntryRevision(handle.entry, launch.config, this.cwd)) {
      throw new Error(`Application '${name}' launch configuration changed since its verified launch`);
    }
    return { handle, ...launch };
  }

  /** A stopped intent is insufficient if its handles or their launch inputs disappeared. */
  async inspectInstalledStack(scope: StackExecutionScope, observation?: 'selected-release'): Promise<InstalledStackExecutionPlan> {
    const plan = this.stackExecutionPlan(scope);
    if (plan.phase !== 'stopped' || !plan.apps.length) throw new Error('Installed stack start requires a completed stop with retained applications');
    for (const item of plan.apps) this.assertApplicationFence(item.name);
    const apps: InstalledStackExecutionPlan['apps'] = [];
    for (const item of plan.apps) {
      const { handle, binding } = this.retainedApp(item.name, item.generation);
      const entry = handle.entry;
      const executable = installedExecutable(entry, this.cwd);
      const paths = [executable, ...(handle.topologyProcesses ?? []).map(child => path.resolve(path.dirname(executable), child.module))];
      const release = await verifyLaunchRelease(entry, item.generation, paths);
      requireInstalledBinding(release, binding.entrySha256, binding);
      const selected = observation === 'selected-release' && release.state === 'confirmed' ? release.consumer ?? release : null;
      apps.push({ ...item, installed: { ...binding }, ...(selected && { selectedRelease: { id: selected.releaseId, manifestSha256: selected.manifestSha256 } }) });
    }
    for (const item of plan.apps) this.retainedApp(item.name, item.generation);
    if (topologyRevision(this.stackExecutionPlan(scope)) !== topologyRevision(plan)) {
      throw new Error('Installed stack changed during inspection; prepare a new start');
    }
    return { ...plan, apps };
  }

  async openInstalledStack({ operationId, plan }: StackExecutionStop): Promise<void> {
    if (typeof operationId !== 'string' || !/^[a-f0-9-]{36}$/.test(operationId)) throw new Error('Invalid start operation identity');
    this.assertExecutionIdle(plan);
    const observed = this.stackExecutionPlan(plan);
    if (observed.phase !== 'stopped' || plan.phase !== 'stopped' || observed.revision !== plan.revision ||
        !observed.apps.length || observed.apps.length !== plan.apps.length ||
        observed.apps.some((item, index) => {
          const expected = plan.apps[index];
          if (!expected?.installed || expected.name !== item.name || expected.generation !== item.generation) return true;
          return topologyRevision(this.retainedApp(item.name, item.generation).binding) !== topologyRevision(expected.installed);
        })) throw new Error('Installed stack changed; prepare a new start');
    for (const item of plan.apps) this.assertApplicationFence(item.name);
    const fingerprint = topologyRevision(plan);
    this.stateStore.updateStackIntent(plan, current => {
      if (current.phase !== 'stopped' || current.revision !== plan.revision || current.revision === Number.MAX_SAFE_INTEGER) {
        throw new Error('Installed stack stop is no longer current');
      }
      return { phase: 'starting', revision: current.revision + 1, operationId, fingerprint, remaining: plan.apps.map(app => app.name) };
    });
  }

  async resumeInstalledApp({ operationId, plan, name }: StackExecutionStop & { name: string }): Promise<void> {
    const app = plan.apps.find(item => item.name === name);
    if (!app?.installed || !name.startsWith(`${stackExecutionKey(plan)}/`)) throw new Error('Application is outside the prepared installed stack');
    const expected = app.installed;
    const fingerprint = topologyRevision(plan);
    const stopGeneration = this.stopGeneration;
    const stopRevision = this.appStopIntents.get(name)?.revision;
    await this.lifecycleQueue.enqueue(name, 'start', async () => {
      const { handle, config } = this.retainedApp(name, app.generation);
      const entry = structuredClone(handle.entry);
      if (this.stoppingApps || this.stopGeneration !== stopGeneration ||
          installedEntryRevision(entry, config, this.cwd) !== expected.entrySha256) {
        throw new Error('Installed start admission changed');
      }
      // Reserve before the first effect. A crash or lost reply cannot authorize a second attempt.
      this.stateStore.updateStackIntent(plan, current => {
        if (current.phase !== 'starting' || current.operationId !== operationId || current.fingerprint !== fingerprint ||
            current.pendingApp || !current.remaining?.includes(name)) throw new Error('Installed start is stale, busy or already consumed');
        return { ...current, pendingApp: name };
      });
      await this.ensureBootReconciled(config);
      this.retainedApp(name, app.generation);
      // Introspection loads bootstrap code. Verify it before reading the process topology;
      // the final launch verification binds the child modules discovered there.
      if (entry.bootstrap) {
        const evidence = await verifyLaunchRelease(entry, app.generation, [installedExecutable(entry, this.cwd)]);
        requireInstalledBinding(evidence, installedEntryRevision(entry, config, this.cwd), expected);
        this.retainedApp(name, app.generation);
      }
      if (this.stoppingApps || this.stopGeneration !== stopGeneration ||
          stopRevision !== this.appStopIntents.get(name)?.revision) throw new Error('Stop interrupted installed start admission');
      const intent = this.appStopIntents.get(name);
      if (intent) intent.stopped = false;
      const started = await this.startAppInternal(entry, config, expected);
      if (started.status !== 'online') throw new Error(`Installed application '${name}' did not come online`);
      requireInstalledBinding(started.release, installedEntryRevision(started.entry, config, this.cwd), expected);
      this.stateStore.updateStackIntent(plan, current => {
        if (current.phase !== 'starting' || current.operationId !== operationId || current.fingerprint !== fingerprint ||
            current.pendingApp !== name) throw new Error('Installed start was superseded');
        const remaining = current.remaining!.filter(item => item !== name);
        if (!remaining.length && plan.apps.some(item => this.handles.get(item.name)?.status !== 'online')) {
          throw new Error('Installed start incomplete: previously started application is no longer online');
        }
        return remaining.length ? { phase: 'starting', revision: current.revision, operationId, fingerprint, remaining }
          : { phase: 'running', revision: current.revision };
      });
    });
  }

  async enableStackExecution(scope: StackExecutionScope, options: { automatic?: boolean } = {}): Promise<void> {
    return this.enableExecution({ project: scope.project, stack: scope.stack }, options);
  }

  async enableExecution(scope: ExecutionScope, options: { automatic?: boolean; expectedRevision?: number } = {}): Promise<void> {
    const key = executionScopeKey(scope);
    this.assertExecutionIdle(scope);
    if (scope.application !== undefined && this.stateStore.getStackIntent(scope).phase !== 'running') {
      throw new Error('Parent stack must be running before admitting an application start');
    }
    this.stateStore.updateExecutionIntent(scope, current => {
      if (scope.application !== undefined && (!Number.isSafeInteger(options.expectedRevision) || options.expectedRevision !== current.revision)) {
        throw new Error('Application execution intent changed; inspect it before admitting a start');
      }
      if (current.phase === 'starting') throw new Error(`Stack '${key}' has an unfinished installed start; inspect and stop it before starting again`);
      if (current.phase === 'stopping') throw new Error(`Stack '${key}' has an unconfirmed stop; complete it before starting`);
      if (current.phase === 'running') return current;
      if (options.automatic) throw new Error(`Stack '${key}' was deliberately stopped; an explicit stack start is required`);
      if (current.revision === Number.MAX_SAFE_INTEGER) throw new Error('Stack execution revision exhausted');
      return { revision: current.revision + 1, phase: 'running' };
    });
  }

  stopStackExecution(request: StackExecutionStop): Promise<StackExecutionReceipt> {
    if ((request.plan as ExecutionPlan).application !== undefined) throw new Error('Use the scoped execution contract for an application stop');
    return this.stopExecution(request);
  }

  /** Only an authenticated owner operation which already witnessed the new
   * route may request delegation. A routine stack stop never grants it. */
  async retireInstalledPredecessor(request: StackExecutionStop, candidate: StackExecutionPlan) {
    const { plan, operationId } = structuredClone(request);
    const next = structuredClone(candidate);
    const intent = this.stateStore.getStackIntent(plan);
    if (next.stack !== oppositeInstalledStack(plan.stack) || plan.phase !== 'running' ||
        next.project !== plan.project || !next.apps.length ||
        (next.phase !== 'standby' && (plan.stack !== 'deployed' || next.phase !== 'running')) ||
        next.apps.length !== plan.apps.length ||
        topologyRevision(this.stackExecutionPlan(next)) !== topologyRevision(intent.delegated ? activatedPlan(next) : next))
      throw Error('Expected both complete installed generations');
    const stages = next.apps.map((app, i) => {
      const handle = this.handles.get(app.name);
      const staged = handle && this.standby.get(handle);
      if (!handle || !staged?.successor || staged.permit.source !== plan.apps[i]?.name ||
          (staged.permit.replaces !== undefined) !== (next.phase === 'standby') ||
          staged.permit.generation !== plan.apps[i]?.generation || handle.status !== 'online' ||
          handle.release.state !== 'confirmed') throw Error('Unconfirmed standby replacement');
      staged.successor(this.releaseMembership(handle, true).workers);
      return staged;
    });
    if (intent.phase === 'running') {
      if (topologyRevision(this.stackExecutionPlan(plan)) !== topologyRevision(plan))
        throw Error('Predecessor changed during handoff');
      for (const staged of stages) staged.check();
      for (const staged of stages) staged.retirement = operationId;
    } else if (intent.operationId !== operationId || stages.some(stage => stage.retirement !== operationId))
      throw Error('Unrelated predecessor stop');
    if (intent.phase === 'stopped') {
      if (intent.fingerprint !== stopFingerprint(plan) ||
          intent.revision !== plan.revision + 1) throw Error('Changed retirement request');
      return this.activateInstalledStandby({ project: plan.project, stack: plan.stack, operationId,
        revision: intent.revision, stopped: plan.apps.map(app => app.name), observedAt: new Date().toISOString() }, next);
    }
    const stopped = await this.stopStackExecution({ plan, operationId });
    return this.activateInstalledStandby(stopped, next);
  }

  stopExecution(request: ExecutionStop): Promise<ExecutionReceipt> {
    const fingerprint = topologyRevision({ kind: 'stop', plan: request.plan });
    return this.executionOperation(request.plan, request.operationId, fingerprint, () => this.stopExecutionNow(request));
  }

  private async stopExecutionNow({ operationId, plan }: ExecutionStop): Promise<ExecutionReceipt> {
    const key = executionScopeKey(plan);
    const fingerprint = stopFingerprint(plan);
    const prior = this.stateStore.getExecutionIntent(plan);
    const retry = prior.operationId === operationId && prior.fingerprint === fingerprint;
    if (prior.operationId === operationId && !retry) throw new Error('Stop operation identity was reused with different arguments');
    if (!retry) {
      const observed = this.executionPlan(plan);
      if (JSON.stringify(observed) !== JSON.stringify(plan)) throw new Error(`Stack '${key}' changed; prepare a new stop`);
    }
    // A durable stop fence also covers crash recovery and file-watch restarts.
    // No newly admitted start may pass it while this operation awaits exits.
    const assertParent = () => {
      if (plan.application === undefined) return;
      const parent = this.stateStore.getStackIntent(plan);
      if (parent.revision !== plan.parentRevision || parent.phase === 'starting' || parent.phase === 'stopping') {
        throw new Error('Parent stack intent changed; inspect before retrying the application operation');
      }
    };
    assertParent();
    const intent = this.stateStore.updateExecutionIntent(plan, current => {
      if (current.operationId === operationId && current.fingerprint === fingerprint) return current;
      if (current.revision !== plan.revision) throw new Error(`Stack '${key}' intent changed; prepare a new stop`);
      if (current.revision === Number.MAX_SAFE_INTEGER) throw new Error('Stack execution revision exhausted');
      return { revision: current.revision + 1, phase: 'stopping', operationId, fingerprint };
    });
    const failures: unknown[] = [];
    for (const expected of [...plan.apps].reverse()) {
      assertParent();
      const handle = this.handles.get(expected.name);
      if (!executionScopeOwns(plan, expected.name) || !handle || handle.generation !== expected.generation) {
        failures.push(new Error(`Application '${expected.name}' changed generation; inspect before retrying`));
        continue;
      }
      try { await this.stopApp(expected.name); } catch (error) { failures.push(error); }
    }
    const survivors = this.listHandleNames().filter(name => executionScopeOwns(plan, name) && this.handles.get(name)?.status !== 'stopped');
    if (survivors.length) failures.push(new Error(`Exit unconfirmed for: ${survivors.join(', ')}`));
    if (failures.length) throw new AggregateError(failures, `Stack '${key}' stop incomplete: ${failures.map(String).join('; ')}`);
    assertParent();
    this.stateStore.updateExecutionIntent(plan, current => {
      if (current.revision !== intent.revision || current.operationId !== operationId) throw new Error('Stack stop authority changed');
      return { ...current, phase: 'stopped' };
    });
    return { project: plan.project, stack: plan.stack, operationId, revision: intent.revision,
      ...(plan.application !== undefined && { application: plan.application }),
      stopped: plan.apps.map(app => app.name), observedAt: new Date().toISOString() };
  }

  assertAppStartAllowed(name: string): void {
    const handle = this.handles.get(name);
    // A normal restart would stop the live writer before discovering that
    // its reviewed PID set cannot be recovered by an ordinary start.
    if (handle && this.standby?.has(handle))
      throw Error('Installed standby requires a reviewed generation transfer');
    this.assertLaunchScope(name);
  }

  private assertLaunchScope(name: string): void {
    const entry = this.handles.get(name)?.entry;
    if (entry) assertApplicationInstances(entry);
    const parts = name.split('/');
    // Stack stops own the whole prefix, including retained legacy nested names.
    // Admission must enforce the same boundary before recovery or watch can restart them.
    if (parts.length < 3) return;
    const scope = { project: parts[0]!, stack: parts[1]! };
    this.assertExecutionIdle({ ...scope, ...(parts.length === 3 && { application: parts[2]! }) });
    const phase = this.stateStore.getStackIntent(scope).phase;
    if (phase === 'starting') throw new Error(`Stack '${stackExecutionKey(scope)}' has an unfinished installed stack start; inspect its receipt and stop before retrying`);
    if (phase !== 'running') {
      throw new Error(`Stack '${stackExecutionKey(scope)}' is stopped or stopping; use stack start after confirming its stop`);
    }
    this.assertApplicationFence(name);
  }

  private assertApplicationFence(name: string): void {
    const parts = name.split('/');
    if (parts.length !== 3) return;
    const scope = { project: parts[0]!, stack: parts[1]!, application: parts[2]! };
    if (this.stateStore.getExecutionIntent(scope).phase !== 'running') {
      throw new Error(`Application '${name}' is fenced; inspect and explicitly admit its start`);
    }
  }

  async stopApp(name: string, force = false, timeout = 10_000): Promise<void> {
    return this.stopAppQueued(name, force, timeout);
  }

  private async stopAppQueued(name: string, force = false, timeout = 10_000, preserveWatch = false): Promise<void> {
    const canonical = this.resolveAppName(name) ?? name;
    if (!preserveWatch) this.fileWatcher?.removeApp(canonical);
    // Outside the queue on purpose: the operator's intent lands the
    // moment the command arrives, not whenever the queue drains.
    // Unknown names need no retained intent. Start admission registers its
    // token before its first await, including before a handle exists.
    if (this.handles.has(canonical) || this.appStopIntents.has(canonical)) {
      this.appStopIntents.set(canonical, {
        revision: (this.appStopIntents.get(canonical)?.revision ?? 0) + 1,
        stopped: true,
      });
    }
    this.clearCoolDown(canonical);
    this.handles.get(canonical)?.cancelActivation?.();
    const restart = this.restartCoalescer.get(canonical);
    if (restart && !preserveWatch) {
      restart.manualSerial = 0;
      restart.watchSerial = 0;
      restart.cooldownUntil = 0;
    }
    return this.lifecycleQueue.enqueue(canonical, 'stop', async () => {
      const handle = this.handles.get(canonical);
      const stopProcesses = async () => {
        if (!handle || (handle.status === 'stopped' && !handle.topology && !handle.supervisor && !handle.childProcess && handle.topologyPools.size === 0)) return;
        handle.markStopping();
        await this.tearDownApp(handle, force, timeout);
      };
      // Builders own filesystem writers. Drain them as well as processes,
      // including on repeated stops; one failure must not skip the other.
      // Internal restarts retain their incremental contexts for the next launch.
      const outcomes = await Promise.allSettled([
        preserveWatch ? Promise.resolve() : this.discardSourceBuild(canonical),
        stopProcesses(),
      ]);
      const failures = outcomes.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures,
        `Application '${canonical}' stop incomplete: ${failures.map(String).join('; ')}`);
      if (handle?.status === 'stopping') {
        handle.markStopped();
        this.persistState();
        this.logger.info({ app: name }, 'App stopped');
      }
    });
  }

  stopAll(force = false): Promise<number> {
    if (this.stoppingApps) return this.stoppingApps;
    this.stopGeneration++;
    for (const handle of this.handles.values()) handle.cancelActivation?.();
    for (const name of this.coolDownTimers.keys()) this.clearCoolDown(name);
    const operation = Promise.resolve().then(() => this.stopAllOnce(force));
    this.stoppingApps = operation;
    this.syncClassicWatches();
    const settled = () => { if (this.stoppingApps === operation) this.stoppingApps = null; };
    void operation.then(settled, settled);
    return operation;
  }

  private async stopAllOnce(force: boolean): Promise<number> {

    if (this.metricsTimer) {
      clearInterval(this.metricsTimer);
      this.metricsTimer = null;
    }

    // Stop the janitor first so it doesn't race the controlled
    // shutdown by trying to "reap" children that are mid-stop.
    if (this.janitor) {
      this.janitor.stop();
    }

    let count = 0;
    const failures: unknown[] = [];
    // When force=true (daemon shutdown), use short timeout per app (3s SIGTERM, then SIGKILL)
    const perAppTimeout = force ? 3_000 : 10_000;

    // Registered projects need not belong to the daemon's root ecosystem.
    // Ownership is defined by handles, not by whichever config booted first.
    // Drain admitted starts before taking the shutdown graph snapshot.
    await Promise.allSettled([...this.startingApps.values()]);
    const entries = [...this.handles.values()].map((handle) => handle.entry);
    const names = new Set(entries.map((entry) => entry.name));
    const graph = entries.map((entry) => {
      const scope = entry.name.slice(0, entry.name.lastIndexOf('/') + 1);
      return {
        ...entry,
        dependsOn: (entry.dependsOn ?? []).flatMap((dependency) => {
          const name = !dependency.includes('/') && names.has(scope + dependency)
            ? scope + dependency : dependency;
          // A dependency never started here has no owned process to stop.
          return names.has(name) ? [name] : [];
        }),
      };
    });
    let batches: IEcosystemAppEntry[][];
    try {
      batches = resolveShutdownOrder(graph);
    } catch (error) {
      // Invalid reconfiguration must not turn shutdown into leaked children.
      this.logger.error({ error: (error as Error).message }, 'Invalid shutdown graph; stopping every owned app');
      batches = [entries];
    }

    for (const batch of batches) {
      await Promise.all(
        batch.map(async (entry) => {
          try {
            await this.stopApp(entry.name, force, perAppTimeout);
            count++;
          } catch (err) {
            failures.push(new Error(`Application '${entry.name}' stop failed: ${String(err)}`, { cause: err }));
            this.logger.error({ app: entry.name, error: (err as Error).message }, 'Failed to stop');
          }
        })
      );
    }

    // Stop-all is a reversible application operation. The resident owner (or
    // Titan lifecycle) owns terminal ProcessManager shutdown, including workers
    // outside application handles. Keeping that boundary permits startAll later.

    // Dispose esbuild watch contexts
    if (this.buildService) {
      try {
        await this.buildService.dispose();
        this.buildService = null;
      } catch (error) { failures.push(error); }
    }
    this.buildResults.clear();
    this.bootstrapSources.clear();

    if (failures.length) throw new AggregateError(failures,
      `Application shutdown incomplete: ${failures.map(String).join('; ')}`);
    return count;
  }

  /**
   * Give a supervised app the definition its next start will use — its
   * environment, its command. The running process is not touched; the next
   * `restartApp` starts from this. `false` when nothing by that name runs
   * here. See `AppHandle.redefine`.
   */
  async redefineApp(name: string, entry: IEcosystemAppEntry): Promise<boolean> {
    assertApplicationInstances(entry);
    const handle = this.handles.get(this.resolveAppName(name) ?? name);
    if (!handle) return false;
    const [project, stack, app] = handle.name.split('/');
    if (project && stack && app) this.assertExecutionIdle({ project, stack });
    if (project && stack && app && this.stateStore.getStackIntent({ project, stack }).phase === 'starting') {
      throw new Error('An installed stack start is active; its application entry cannot be changed');
    }
    handle.redefine(entry);
    this.fileWatcher?.revokePending(handle.name);
    // A pending source event belongs to the previous definition, even when
    // the replacement also enables watching or restores the original path.
    const state = this.restartCoalescer.get(handle.name);
    if (state) state.watchSerial = 0;
    this.syncClassicWatches();
    await this.syncBootstrapWatch(handle.name);
    return true;
  }

  /**
   * Restart an app, coalescing concurrent triggers.
   *
   * The dev-mode hot-reload path can deliver many restart triggers per
   * second (file save → esbuild rebuild → onEnd → debounced → restart),
   * and naive parallelism here ends in cross-stomping state mutations
   * (one restart's stopApp tearing down the other's freshly-spawned
   * child). This wrapper serialises restarts per app:
   *
   *   - If a restart is already in flight, we set the `pending` bit and
   *     await the current restart. When it completes we run exactly one
   *     follow-up — extra triggers received in the meantime collapse onto
   *     the same bit, so a burst of N triggers produces at most 2 actual
   *     restarts (the current one + one trailing).
   *   - If we're inside the post-online cooldown window, the trigger is
   *     queued (via `pending`) and fires after the cooldown clears.
   *
   * The hot path is `restartAppNow()` which contains the actual work and
   * is what tests / non-coalescing callers can hit directly.
   */
  async restartApp(name: string): Promise<AppHandle> {
    // External entry — record one new trigger and dispatch.
    return this.restartAppCoalesced(name, /* fromExternal */ true);
  }

  /**
   * Internal coalescer dispatcher.
   *
   * `fromExternal=true` bumps `triggerSerial` (a user / file-watcher /
   * RPC asked us to restart). `fromExternal=false` is used by the
   * recursive arms (cooldown-wait, await-inflight) which are NOT new
   * triggers, just continuations — they must not bump or the trailing
   * coalesced restart would re-fire forever.
   */
  private async restartAppCoalesced(name: string, fromExternal: boolean, cause: 'manual' | 'watch' = 'manual'): Promise<AppHandle> {
    const canonical = this.resolveAppName(name) ?? name;
    const handle = this.handles.get(canonical);
    if (!handle) {
      // A queued source event cannot resurrect a registration removed while
      // awaiting a cooldown or another lifecycle operation.
      if (!fromExternal || cause === 'watch') throw new Error(`Application '${canonical}' was removed before restart`);
      // A PROJECT-QUALIFIED name with no live handle is not this daemon's to
      // start, and matching it against the daemon's own config starts the
      // WRONG APP.
      //
      // The names collide in practice. omnitron's own `omnitron.config.ts`
      // declares `main`, `payments`, `messaging`, `storage`, `pricing` — the
      // same five a downstream stack uses. On 2026-09-10, after payments died,
      // `omnitron restart acme/dev/payments` matched omnitron's sample entry by
      // its last path segment and launched `apps/payments/src/main.ts` relative
      // to the DAEMON's cwd. It died with ERR_MODULE_NOT_FOUND on a path that
      // exists in neither repository, and the backend stayed down while the
      // command reported that it had restarted it.
      //
      // Starting the wrong app is worse than refusing: the operator is told
      // their service is coming back, and the log that says otherwise is the
      // one they are not reading yet. `startApp` on the daemon already refuses
      // this exact shape and names the command that works; this is the same
      // refusal on the same reasoning, at the point where "no live handle" is
      // already known.
      const entry = this.config && configuredStartEntry(name, this.config);
      if (entry) {
        this.logger.info({ app: entry.name }, 'Restarting declared application with no live handle');
        return this.startApp(entry);
      }
      if (name.includes('/')) {
        const [project, stack] = name.split('/');
        throw new Error("Unknown app '" + name + "'. To start the registered stack use: omnitron stack start " + project + ' ' + stack);
      }
      throw new Error(`Unknown app: ${name}`);
    }
    name = canonical;
    this.assertAppStartAllowed(name);

    const state = this.getCoalescerState(name);
    if (fromExternal) {
      state.triggerSerial += 1;
      if (cause === 'watch') {
        state.watchSerial = state.triggerSerial;
        state.watchBinding = { handle, entry: handle.entry, definitionRevision: handle.definitionRevision };
      } else state.manualSerial = state.triggerSerial;
    }
    if (!this.allowsWatch(handle.entry) || (['errored', 'crashed'].includes(handle.status) && !this.canPrepareRepair(handle)) ||
        (!state.inFlight && ['stopped', 'stopping'].includes(handle.status)) ||
        !state.watchBinding || state.watchBinding.entry !== handle.entry ||
        state.watchBinding.handle.definitionRevision !== state.watchBinding.definitionRevision) {
      state.watchSerial = 0;
    }
    const observedSerial = Math.max(state.manualSerial, state.watchSerial);
    if (observedSerial <= state.firedSerial) return handle;

    // Cooldown: the app reported online recently. Wait it out, then
    // proceed as a non-external continuation (we already counted this
    // trigger when we first arrived).
    const now = Date.now();
    if (now < state.cooldownUntil) {
      const waitMs = state.cooldownUntil - now;
      this.logger.debug(
        { app: name, cooldownRemainingMs: waitMs },
        'Restart trigger received during post-online cooldown — queued'
      );
      await sleep(waitMs);
      return this.restartAppCoalesced(name, /* fromExternal */ false);
    }

    // Already restarting — wait for it, then re-enter as a continuation.
    // The trailing-fire gate at the end of the in-flight finally block
    // is what re-fires us if our serial outranks what got consumed.
    if (state.inFlight) {
      await state.inFlight.catch(() => { /* outer awaiters surface their own errors */ });
      // If the in-flight restart already consumed our serial (or a
      // later one), we have nothing new to do — return its result by
      // re-reading the current handle. Otherwise fall through and
      // claim the slot ourselves.
      if (state.firedSerial >= observedSerial) {
        const refreshed = this.handles.get(name);
        if (refreshed) return refreshed;
      }
      return this.restartAppCoalesced(name, /* fromExternal */ false);
    }

    // Take the slot. Capture which serial this run is consuming —
    // anything bumped after this is the next run's problem.
    const consumedSerial = observedSerial;
    const promise = this.restartAppNow(name);
    state.inFlight = promise;

    try {
      // Cooldown window is started from the `app:online` transition
      // inside startApp(), not here, so the timer is tied to the moment
      // the new child reports ready, not the moment our promise resolves.
      return await promise;
    } finally {
      state.inFlight = null;
      state.firedSerial = consumedSerial;
      // Trailing coalesced fire — only if a GENUINELY NEW external
      // trigger arrived between when we claimed the slot and now.
      // Two coalescer arms colliding can no longer cause this branch
      // to fire because they don't bump triggerSerial.
      if (Math.max(state.manualSerial, state.watchSerial) > consumedSerial) {
        this.restartAppCoalesced(name, /* fromExternal */ false).catch((err) => {
          this.logger.error(
            { app: name, error: (err as Error).message },
            'Trailing coalesced restart failed'
          );
        });
      }
    }
  }

  /**
   * Start an app this daemon already supervises, using the entry its handle
   * carries.
   *
   * `startApp(entry)` needs an ecosystem entry, which the daemon's own config
   * is only one source of — a project stack registers handles this daemon
   * never declared. `restartAppNow` has always taken the entry off the handle
   * for exactly that reason; this is the same move for a start, so the name
   * `list` prints is a name `start` accepts.
   *
   * Returns `undefined` when the app is unknown, leaving the caller to decide
   * what to say about a name that names nothing.
   */
  async startKnownApp(name: string): Promise<AppHandle | undefined> {
    const canonical = this.resolveAppName(name) ?? name;
    const handle = this.handles.get(canonical);
    if (!handle) return undefined;
    return this.startApp(handle.entry);
  }

  /** Only a fully drained failed generation with a live source subscription
   * can admit a repair. There is no timer or blind retry after a lost reply. */
  private canPrepareRepair(handle: AppHandle): boolean {
    return handle.status === 'errored' && !handle.supervisor && !handle.definitionRevision &&
      Boolean(handle.topologyProcesses?.some(p => p.activation) && this.buildService?.isWatching(handle.name)) &&
      !this.appStopIntents.get(handle.name)?.stopped;
  }

  private async restartAppNow(name: string): Promise<AppHandle> {
    const handle = this.handles.get(name);
    if (!handle) throw new Error(`Unknown app: ${name}`);
    this.assertAppStartAllowed(name);
    const entry = handle.entry;
    const definitionRevision = handle.definitionRevision;

    const priorIntent = this.appStopIntents.get(name);
    const generation = this.stopGeneration;
    const repair = this.canPrepareRepair(handle);
    const watching = (handle.status === 'online' || repair) && this.allowsWatch(entry);
    const bootstrap = entry.bootstrap && path.resolve(entry.cwd ?? this.cwd, entry.bootstrap);
    if (this.devMode && bootstrap && !entry.releaseRoot) clearCacheFor(bootstrap);
    const assertCurrent = () => {
      this.assertAppStartAllowed(name);
      if (this.stoppingApps || generation !== this.stopGeneration || priorIntent !== this.appStopIntents.get(name) ||
          priorIntent?.stopped || this.handles.get(name) !== handle || (repair ? !this.canPrepareRepair(handle) : handle.status !== 'online') ||
          handle.entry !== entry || handle.definitionRevision !== definitionRevision || !this.allowsWatch(entry) ||
          this.executionBusy(name)) {
        throw new Error(`Application '${name}' changed while preparing its build; cancelled restart`);
      }
    };

    // Compile all changed inputs before stop admission. A failed save neither
    // drains the serving process nor consumes its runtime crash budget.
    let prepared: WatchLaunch | undefined;
    try {
      if (watching && bootstrap && this.buildService?.isWatching(name)) {
        const revision = this.buildService.watchRevision(name);
        const captured = await this.readLaunchDefinition(entry, bootstrap, revision);
        if (repair && handle.topologyProcesses?.some(previous => previous.activation &&
            !captured.definition.processes.some(p => p.name === previous.name && p.activation === previous.activation)))
          throw Error('Repair cannot remove a deferred activation contract');
        const candidate = await this.buildService.prepareWatchBuild(name, bootstrap, captured.definition, this.devMode, revision);
        try {
          assertCurrent();
          if (metadataSourceChanged(captured.metadata) ||
              (captured.inputs && candidate.result.declarationInputs !== captured.inputs)) throw new BootstrapSourceChanged();
          // No await between publication and stop admission. Pass this exact
          // build to the child even if another save arrives during drain.
          candidate.commit();
          prepared = { bootstrap: { ...captured, build: candidate.result } };
          this.buildResults.set(name, candidate.result);
          this.bootstrapSources.set(name, { path: bootstrap, definition: captured.definition });
        } catch (error) {
          candidate.discard();
          if (error instanceof BootstrapSourceChanged) this.buildService.retryWatch(name, revision);
          throw error;
        }
      } else if (watching && !bootstrap && entry.script && this.fileWatcher?.isWatching(entry)) {
        const attempt = this.fileWatcher.watchStatus(name)?.attempt;
        const script = await prepareClassicWatch(entry, this.cwd).catch(error => {
          if (attempt !== undefined && this.fileWatcher?.watchStatus(name)?.attempt === attempt && this.handles.get(name) === handle) {
            const root = path.resolve(this.cwd, entry.cwd ?? '.');
            this.recordWatchOutcome(entry, attempt, classicIssue(root, path.resolve(root, entry.script!), error));
          }
          throw error;
        });
        if (script) prepared = { script };
        assertCurrent();
      }

      const stopped = this.stopAppQueued(name, false, 10_000, true);
      const intent = this.appStopIntents.get(name);
      await stopped;
      if (this.stoppingApps || generation !== this.stopGeneration || intent !== this.appStopIntents.get(name)) {
        throw new Error('Application stop interrupted restart');
      }
      if (this.handles.get(name) !== handle || handle.definitionRevision !== definitionRevision || handle.entry !== entry) {
        throw new Error(`Application '${name}' definition changed while stopping; restart was cancelled. Inspect the current definition and start it explicitly.`);
      }
      return prepared ? await this.admitStart(entry, undefined, prepared) : this.startApp(entry);
    } finally {
      // launchClassic takes ownership at fork. Earlier cancellations leave it here.
      prepared?.script?.release();
    }
  }

  private getCoalescerState(name: string) {
    let state = this.restartCoalescer.get(name);
    if (!state) {
      state = { inFlight: null, triggerSerial: 0, firedSerial: 0, manualSerial: 0, watchSerial: 0, watchBinding: null, cooldownUntil: 0 };
      this.restartCoalescer.set(name, state);
    }
    return state;
  }

  /**
   * Start the post-online cooldown for an app. Called from the `app:online`
   * transition (both initial startApp and subsequent restartApp paths
   * funnel through this), so a freshly-online app cannot be torn down by
   * a rebuild signal that was already in flight when it finished booting.
   */
  private startPostOnlineCooldown(name: string): void {
    const state = this.getCoalescerState(name);
    state.cooldownUntil = Date.now() + OrchestratorService.POST_ONLINE_COOLDOWN_MS;
  }

  /**
   * Resolve a user-supplied name to a canonical handle key.
   *
   * Inputs accepted:
   *   - exact canonical key (`omni/dev/payments`) → returned as-is
   *   - bare short name (`payments`) → returns the canonical key whose
   *     last `/`-segment matches, IF AND ONLY IF the match is unique.
   *
   * A qualified name that matches no handle exactly resolves to nothing: it
   * names a deployment this daemon does not have, and the nearest app with
   * the same last segment is a different one.
   *
   * Returns `undefined` for no match. Throws on ambiguity (multiple
   * stacks expose the same short name) so the caller can surface a
   * clear error to the operator instead of operating on the wrong
   * app.
   */
  resolveAppName(rawName: string): string | undefined {
    if (this.handles.has(rawName)) return rawName;
    if (rawName.includes('/')) return undefined;
    return registeredAppName(rawName, this.handles.keys());
  }

  /** Roll supervisor children one at a time. Each replacement must confirm
   * health before the next child may be stopped. No parallel job owners. */
  async reloadApp(name: string): Promise<AppHandle> {
    name = this.resolveAppName(name) ?? name;
    const handle = this.handles.get(name);
    if (!handle) throw new Error(`Unknown app: ${name}`);
    this.assertAppStartAllowed(name);
    const supervisor = handle.supervisor;
    const children = handle.supervisedChildren;
    if (handle.mode !== 'bootstrap' || handle.topologyProcesses?.some(p => p.activation) ||
        (!children.length && !supervisor?.getChildNames().length))
      return this.restartApp(name);
    if (!supervisor || !children.length) throw Error(`Incomplete supervisor for '${name}'`);

    const intent = this.appStopIntents.get(name);
    const revision = handle.definitionRevision;
    const assertCurrent = () => {
      this.assertAppStartAllowed(name);
      if (this.handles.get(name) !== handle || handle.supervisor !== supervisor ||
          handle.definitionRevision !== revision || this.stoppingApps || intent?.stopped ||
          this.appStopIntents.get(name) !== intent)
        throw Error(`Application '${name}' changed during reload`);
      const live = new Set(supervisor.getChildNames());
      if (handle.status !== 'online' || children !== handle.supervisedChildren ||
          live.size !== children.length || children.some(child => !live.has(child)))
        throw Error(`Incomplete supervised processes for '${name}' during reload`);
    };
    return this.lifecycleQueue.enqueue(name, 'restart', async () => {
      assertCurrent();
      handle.invalidateRelease();
      this.logger.info({ app: name, children: children.length }, 'Rolling reload starting');
      for (const child of children) {
        try {
          await supervisor.restartChild(child);
          const processId = supervisor.getChildProcessId(child);
          if (!processId) throw Error('No running replacement');
          const deadline = Date.now() + 30_000;
          for (;;) {
            assertCurrent();
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw Error('Timed out waiting for a healthy replacement');
            const health = await withTimeout(supervisor.getChildHealth(child), remaining);
            assertCurrent();
            if (supervisor.getChildProcessId(child) !== processId) throw Error('Replacement changed during health check');
            if (health?.status === 'healthy') break;
            await sleep(Math.min(1000, Math.max(0, deadline - Date.now())));
          }
          this.logger.info({ app: name, child }, 'Child reloaded successfully');
        } catch (error) {
          this.logger.error({ app: name, child, error }, 'Rolling reload aborted');
          throw new Error(`Reload failed for '${name}' at child '${child}': ${(error as Error).message}`, { cause: error });
        }
      }
      this.persistState();
      this.logger.info({ app: name }, 'Rolling reload complete');
      return handle;
    });
  }

  // ============================================================================
  // Scaling — delegates to PM supervisor
  // ============================================================================

  async scaleApp(name: string, instances: number, process?: string): Promise<AppHandle> {
    const request = parsePoolScaleRequest({ name, instances, process });
    const canonical = this.resolveAppName(request.name) ?? request.name;
    assertPoolScaleTarget(this.getApp(canonical), request);
    const handle = this.handles.get(canonical)!;
    const generation = handle.generation;
    this.assertAppStartAllowed(canonical);
    return this.lifecycleQueue.enqueue(canonical, 'restart', async () => {
      this.assertAppStartAllowed(canonical);
      if (this.handles.get(canonical) !== handle || handle.generation !== generation) throw new Error('Application changed while queued; retry the operation');
      assertPoolScaleTarget(this.getApp(canonical), request);
      if (handle.status !== 'online') throw Errors.conflict('Process pools can only be resized while the application is online');
      const declaration = handle.topologyProcesses!.find(item => item.name === request.process)!;
      const pool = handle.topologyPools.get(request.process);
      if (!pool) throw Errors.conflict('Declared process pool is not running');
      const declared = declaration.instances!;
      const automatic = declaration.scaling?.strategy === 'auto';
      const minimum = automatic ? declared : 1;
      const maximum = declaration.scaling?.maxInstances ?? (automatic ? declared * 4 : declared);
      if (!Number.isSafeInteger(declared) || declared < 2 || !Number.isSafeInteger(maximum) || maximum < declared)
        throw new Error('Process pool has invalid declared scaling limits');
      if (request.instances < minimum || request.instances > maximum)
        throw Errors.badRequest(`Process pool resize must stay within declared limits ${minimum}..${maximum}`);
      if (pool.size === request.instances) return handle;
      this.logger.info({ app: canonical, process: request.process, from: pool.size, to: request.instances,
        automatic, lifetime: 'until-restart' }, 'Resizing a declared process pool');
      handle.invalidateRelease();
      // PM owns membership serialization and waits for every admitted spawn/exit.
      // The source declaration and installed entry remain unchanged. Automatic
      // pools retain their policy and can subsequently resize within its limits.
      await pool.scale(request.instances);
      if (pool.size !== request.instances) throw new Error('Process pool resize is unconfirmed; inspect its observed membership');
      this.persistState(); // Observations only, never a durable desired-size override.
      return handle;
    });
  }

  async restartAppChild(name: string, child: string): Promise<void> {
    const canonical = this.resolveAppName(name) ?? name;
    this.assertAppStartAllowed(canonical);
    await this.lifecycleQueue.enqueue(canonical, 'restart', async () => {
      this.assertAppStartAllowed(canonical);
      const supervisor = this.handles.get(canonical)?.supervisor;
      if (!supervisor) throw new Error(`No supervisor for '${canonical}'`);
      if (this.handles.get(canonical)?.topologyProcesses?.some(p => p.activation))
        throw Error('After-ready work requires restarting the application as a group');
      this.handles.get(canonical)?.invalidateRelease();
      await supervisor.restartChild(child);
    });
  }

  // ============================================================================
  // Information
  // ============================================================================

  list(filter?: { prefix?: string; watchedApps?: readonly WatchedApplication[] }): ProcessInfoDto[] {
    let handles = Array.from(this.handles.values());
    if (filter?.prefix) {
      handles = handles.filter((h) => h.name.startsWith(filter.prefix!));
    }
    // Sample once at the owner boundary. Ordinary lifecycle reads do not need
    // the registration walk or the published output metadata checks.
    const registrations = filter?.watchedApps && this.devMode
      ? new Map(filter.watchedApps.map(item => [item.name, item])) : null;
    const observedAt = Date.now();
    return handles.map(handle => {
      const info = this.toProcessInfo(handle);
      if (!registrations) return info;
      const registration = registrations.get(handle.name);
      const incident = this.watchIncidents.get(handle.entry);
      const reading = { observedAt, definitionRevision: handle.definitionRevision, ...(incident && { incident: structuredClone(incident) }) };
      if (!this.watchPolicyAllows(handle.entry)) info.watch = { ...reading, state: 'disabled' };
      else if (!this.allowsWatch(handle.entry)) {
        info.watch = { ...reading, state: this.watchReceipts.get(handle.name)?.phase === 'suspended' ? 'suspended' : 'unavailable' };
      }
      else {
        const build = registration && this.sameWatchBinding(registration) && this.sourceBuild(handle, 'observe');
        info.watch = build ? { ...reading, ...build } : { ...reading, state: 'unavailable' };
      }
      return info;
    });
  }

  getApp(name: string): ProcessInfoDto | null {
    const canonical = this.resolveAppName(name) ?? name;
    const h = this.handles.get(canonical);
    return h ? this.toProcessInfo(h) : null;
  }

  getHandle(name: string): AppHandle | undefined {
    // Match getAppStatus / getLogs name-resolution semantics — accept either
    // a fully namespaced handle key ('project/stack/app') or the bare app
    // name and resolve to the right handle. Without this, CLI commands like
    // `omnitron env main` fail with "Unknown app: main" even though the
    // app exists as `omni/dev/main`.
    const resolved = this.resolveAppName(name);
    return this.handles.get(resolved ?? name);
  }

  /**
   * List all handle names matching a prefix.
   * Used by ProjectService to find apps belonging to a specific stack.
   */
  listHandleNames(prefix?: string): string[] {
    const names = Array.from(this.handles.keys());
    if (!prefix) return names;
    return names.filter((n) => n.startsWith(prefix));
  }

  getWorkerHandle(processId: string) {
    return this.pm.getWorkerHandle(processId);
  }

  /**
   * Surface the underlying IProcessInfo for a titan-pm processId
   * so callers (e.g. the daemon's `inspect` RPC) can read uptime
   * + status without reaching into the process-manager directly.
   */
  getChildProcessInfo(processId: string) {
    return this.pm.getProcess(processId);
  }

  // ============================================================================
  // Monitoring — async, delegates to PM supervisor for bootstrap mode
  // ============================================================================

  /**
   * Pull the live DI dependency graph from a running app's first child
   * worker. Used by the daemon RPC backing `omnitron inspect <app>
   * --graph`. Returns null if the app isn't running, has no children,
   * or the worker doesn't expose `getDependencyGraph` (older bootstraps).
   */
  async getDependencyGraph(name: string): Promise<{
    nodes: Array<{ id: string; label?: string; type?: string }>;
    edges: Array<{ from: string; to: string; type?: 'dependency' | 'parent' }>;
  } | null> {
    const handle = this.getHandle(name);
    if (!handle || handle.mode !== 'bootstrap' || !handle.supervisor) return null;

    const childNames = handle.supervisor.getChildNames();
    for (const childName of childNames) {
      const processId = handle.supervisor.getChildProcessId(childName);
      if (!processId) continue;
      const workerHandle = this.pm.getWorkerHandle(processId);
      const proxy = workerHandle?.proxy as
        | { getDependencyGraph?: (opts?: unknown) => Promise<unknown> }
        | undefined;
      if (!proxy?.getDependencyGraph) continue;
      try {
        const graph = await proxy.getDependencyGraph();
        return graph as ReturnType<OrchestratorService['getDependencyGraph']> extends Promise<
          infer R | null
        >
          ? R
          : never;
      } catch (err) {
        this.logger.warn(
          { app: name, child: childName, error: (err as Error).message },
          'getDependencyGraph: child threw — trying next worker',
        );
      }
    }
    return null;
  }

  /**
   * `name` is resolved like every other per-app question (`main` finds
   * `sample/dev/main`); it was compared verbatim, so `omnitron metrics main`
   * printed «(no data)». An unknown name answers `{}`, and the caller says so.
   */
  async getMetrics(name?: string): Promise<Record<string, IProcessMetrics | null>> {
    const wanted = name === undefined ? undefined : this.resolveAppName(name);
    if (name !== undefined && wanted === undefined) return {};
    const selected = [...this.handles.values()].filter(handle => !wanted || handle.name === wanted);
    await this.refreshMetrics(selected.filter(handle => handle.mode === 'bootstrap' && handle.supervisor));
    const result: Record<string, IProcessMetrics | null> = {};
    for (const handle of selected) {
      if (this.handles.get(handle.name) === handle) result[handle.name] = handle.lastMetrics;
    }

    return result;
  }

  configureReadiness(declarations: NonNullable<import('../config/types.js').IDaemonConfig['applicationReadiness']>): void {
    this.readinessMonitor.configure(declarations);
  }

  hasDeclaredReadiness(name: string): boolean {
    const handle = this.getHandle(name);
    return Boolean(handle && this.readinessMonitor.isConfigured(handle.entry));
  }

  /**
   * Each app's health, asked of every process it runs — its supervisor
   * children and its worker pools — and combined (`app-health.ts`).
   *
   * `name` is resolved like every other per-app question: `main` finds
   * `sample/dev/main`. It was compared verbatim, so `omnitron health main`
   * matched nothing and the answer was empty. An unknown name answers `{}`,
   * and the caller says so.
   */
  async getHealth(name?: string): Promise<Record<string, ApplicationHealth | null>> {
    const wanted = name === undefined ? undefined : this.resolveAppName(name);
    if (name !== undefined && wanted === undefined) return {};

    const result: Record<string, ApplicationHealth | null> = {};
    // Capture identities before the first probe. A later inventory read can
    // already describe a replacement with the same name, or a pool with no PID.
    const entries = [...this.handles].filter(([appName]) => !wanted || appName === wanted)
      .map(([appName, handle]) => {
        const { generation, supervisor, entry, releaseRevision, healthRunId, pid, restarts } = handle;
        const current = () => this.handles.get(appName) === handle && handle.generation === generation &&
          handle.supervisor === supervisor && handle.entry === entry && handle.releaseRevision === releaseRevision &&
          handle.healthRunId === healthRunId && handle.pid === pid && handle.restarts === restarts;
        return { appName, handle, generation, current };
      });
    const measure = async ({ appName, handle, current }: (typeof entries)[number]) => {
      if (!current()) return;
      if (handle.status !== 'online') {
        result[appName] = notRunningHealth(handle.status);
        return;
      }

      if (handle.mode === 'bootstrap' && handle.supervisor) {
        const supervisor = handle.supervisor;
        const answers: Array<readonly [string, IHealthStatus | null]> = await Promise.all(
          supervisor.getChildNames().map(async (child) => [child, await supervisor.getChildHealth(child)] as const),
        );
        if (!current()) return;
        for (const [pool, instance] of handle.topologyPools) {
          answers.push([pool, poolHealth((instance as unknown as { metrics?: IPoolMetrics }).metrics)] as const);
        }
        const shifted = this.standby.get(handle)?.readiness;
        const entry = shifted ? { ...handle.entry, readiness: shifted } : handle.entry;
        const readiness = entry && this.readinessMonitor.isConfigured(entry)
          ? await this.readinessMonitor.check(handle, entry, handle.healthRunId) : undefined;
        if (readiness) answers.push(['readiness', readiness]);
        const health = handle.status !== 'online' ? notRunningHealth(handle.status)
          : answers.length > 0 ? combineProcessHealth(answers, readiness?.timestamp) : null;
        // Process aggregation has its own clock. Only owner probes can attest
        // distinct failures, even if a child returns similarly named fields.
        result[appName] = health && handle.status === 'online' && readiness?.failedProbes
          ? { ...health, failedProbes: readiness.failedProbes } : health;
      } else {
        const runId = handle.healthRunId;
        const declaration = handle.entry;
        const measured = await this.readinessMonitor.check(handle, declaration, runId);
        if (!current()) return;
        const health = handle.status === 'online' ? measured : notRunningHealth(handle.status);
        result[appName] = health;
        const signature = JSON.stringify([health.status, health.checks.map(c => [c.name, c.status, c.status === 'pass' ? '' : c.message])]);
        if (this.readinessSignatures.get(handle) !== signature) {
          this.readinessSignatures.set(handle, signature);
          const details = { event: 'application.readiness.changed', app: appName, status: health.status, checks: health.checks };
          if (health.status === 'healthy') this.logger.info(details, 'Application readiness verified');
          else if (health.status === 'degraded') this.logger.warn(details, 'Application readiness needs attention');
          else this.logger.error(details, 'Application readiness failed');
        }
      }
    };
    // Reuse a free slot without waiting for unrelated slow probes.
    // Claim each entry synchronously and stop dispatching if a probe rejects.
    let next = 0;
    let failed = false;
    const run = async () => {
      try {
        while (!failed && next < entries.length) await measure(entries[next++]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, entries.length) }, run));

    // An earlier reading can change while a slower peer is being measured.
    for (const { appName, handle, generation, current } of entries) {
      if (!current()) {
        result[appName] = { timestamp: Date.now(), status: 'degraded', checks: [{ name: 'readiness', status: 'warn',
          message: 'measurement_superseded: application changed during this probe. Request a fresh measurement.' }] };
      } else {
        if (handle.status !== 'online') result[appName] = notRunningHealth(handle.status);
        handle.lastHealth = result[appName] ?? null;
      }
      const sample = result[appName];
      if (sample && generation !== undefined) result[appName] = { ...sample, generation };
    }

    return result;
  }

  /**
   * Drain pre-built MetricSample[] from all children.
   * Each child runs its own MetricsCollector and buffers MetricSample[];
   * this method pulls and clears those buffers via Netron RPC.
   */
  async drainChildSamples(): Promise<Array<{ app: string; samples: MetricSample[] }>> {
    const results: Array<{ app: string; samples: MetricSample[] }> = [];

    for (const [appName, handle] of this.handles) {
      if (handle.mode !== 'bootstrap' || !handle.supervisor) continue;

      const childNames = handle.supervisor.getChildNames();
      for (const childName of childNames) {
        const processId = handle.supervisor.getChildProcessId(childName);
        if (!processId) continue;

        try {
          const workerHandle = this.pm.getWorkerHandle(processId);
          if (!workerHandle?.proxy) continue;

          const samples: MetricSample[] | undefined = await workerHandle.proxy.__drainMetrics?.();
          if (samples?.length) {
            results.push({ app: `${appName}/${childName}`, samples });
          }
        } catch {
          // Child may not support __drainMetrics yet — silently skip
        }
      }
    }

    return results;
  }

  /**
   * Toggle RPC metrics collection on child processes at runtime.
   * When disabled, the instrumented wrapper becomes a zero-overhead passthrough.
   */
  async setMetricsEnabled(name: string | undefined, enabled: boolean): Promise<void> {
    for (const [appName, handle] of this.handles) {
      if (name && appName !== name) continue;
      if (handle.mode !== 'bootstrap' || !handle.supervisor) continue;

      for (const childName of handle.supervisor.getChildNames()) {
        const processId = handle.supervisor.getChildProcessId(childName);
        if (!processId) continue;
        try {
          const wh = this.pm.getWorkerHandle(processId);
          await wh?.proxy?.__setMetricsEnabled?.({ enabled });
        } catch {
          // Child may not support __setMetricsEnabled — silently skip
        }
      }
    }
  }

  getLogs(name?: string, lines = 100): Array<{ app: string; lines: string[] }> {
    const result: Array<{ app: string; lines: string[] }> = [];
    // Stack-mode handles are keyed as `<project>/<stack>/<app>` while CLI
    // users typically pass just the bare app name. Resolve via the same
    // matcher used by getAppStatus() so `omnitron logs main` works in
    // both single-app and stack modes.
    const resolved = name ? this.resolveAppName(name) ?? name : undefined;
    for (const [appName, handle] of this.handles) {
      if (resolved && appName !== resolved) continue;
      result.push({ app: appName, lines: handle.getLogs(lines) });
    }
    return result;
  }

  /**
   * Get app status (or undefined if not tracked).
   */
  getAppStatus(name: string): AppStatus | undefined {
    const resolved = this.resolveAppName(name) ?? name;
    return this.handles.get(resolved)?.status;
  }

  /**
   * Register a handler that receives every log line from managed apps.
   * Used by LogManager to persist logs to disk with rotation.
   */
  onAppLog(handler: (appName: string, line: string, context?: ProcessOutputContext) => void): void {
    this.appLogHandlers.push(handler);
  }

  // ============================================================================
  // Private — Launch
  // ============================================================================

  private async launchClassicMode(
    entry: IEcosystemAppEntry,
    handle: AppHandle,
    config: IEcosystemConfig,
    installed?: InstalledAppBinding,
    prepared?: WatchLaunch,
  ): Promise<InstalledAppBinding | undefined> {
    handle.release = await verifyLaunchRelease(entry, handle.generation, [installedExecutable(entry, this.cwd)]);
    const launch = entry.releaseRoot || installed || handle.release.state === 'confirmed'
      ? requireInstalledBinding(handle.release, installedEntryRevision(entry, config, this.cwd), installed) : undefined;
    const forward = this.childLogForwarder(entry.name, handle);
    const script = prepared?.script;
    if (prepared) delete prepared.script;
    const child = await launchClassic(entry, handle, this.cwd, this.logger, forward,
      Boolean(installed), drained => this.pm.trackOutput?.(drained), script);

    child.on('exit', (code, signal) => {
      if (handle.status === 'stopping') {
        handle.markStopped();
      } else {
        this.logger.error({ app: entry.name, code, signal }, 'App exited unexpectedly');
        handle.markCrashed();
        this.scheduleRecovery(entry, handle, config);
      }
      this.persistState();
      this.syncClassicWatches();
    });
    return launch;
  }

  private async readLaunchDefinition(entry: IEcosystemAppEntry, bootstrapAbsPath: string, revision?: object) {
    try {
      const dev = this.devMode && !entry.releaseRoot;
      const watch = dev && bootstrapAbsPath.endsWith('.ts') && this.allowsWatch(entry) && !this.executionBusy(entry.name);
      return await readBootstrapMetadata(bootstrapAbsPath, dev, 60_000, entry.releaseRoot, undefined, watch);
    } catch (err) {
      if (revision && err instanceof BootstrapSourceChanged) this.buildService?.retryWatch(entry.name, revision);
      else if (revision) this.buildService?.rejectWatchBuild(entry.name, revision);
      throw new Error(
        `Could not load ${entry.name}'s definition from ${bootstrapAbsPath}: ${(err as Error).message}`,
        { cause: err },
      );
    }
  }

  /** Re-read once if the declaration changed while preparing the first graph.
   * Do this before applying environment values or starting any process. */
  private async prepareInitialGraph(entry: IEcosystemAppEntry, bootstrap: string) {
    for (let attempt = 0; ; attempt++) {
      let captured: Awaited<ReturnType<typeof readBootstrapMetadata>> | undefined;
      try {
        captured = await this.readLaunchDefinition(entry, bootstrap);
        await this.prepareBootstrapBuild(entry, bootstrap, captured.definition);
        if (this.devMode && !entry.releaseRoot && (metadataSourceChanged(captured.metadata) ||
            (captured.inputs && this.buildResults.get(entry.name)?.declarationInputs !== captured.inputs)))
          throw new BootstrapSourceChanged();
        return captured;
      } catch (error) {
        // A file rename can make the old graph fail before the post-build check.
        if (attempt || !(error instanceof BootstrapSourceChanged ||
          (error instanceof Error && error.cause instanceof BootstrapSourceChanged) ||
          (captured && this.devMode && !entry.releaseRoot && metadataSourceChanged(captured.metadata)))) throw error;
        clearCacheFor(bootstrap);
      }
    }
  }

  private async launchBootstrapMode(
    entry: IEcosystemAppEntry,
    handle: AppHandle,
    config: IEcosystemConfig,
    installed?: InstalledAppBinding,
    prepared?: WatchLaunch['bootstrap'],
  ): Promise<InstalledAppBinding | undefined> {
    handle.markStarting();

    const bootstrapAbsPath = path.resolve(entry.cwd ?? this.cwd, entry.bootstrap!);

    // Load bootstrap definition to check for process topology and requirements.
    //
    // In dev, in a process of its own (`freshModuleGraph`): imported here, a
    // package the definition uses would be the one this daemon first saw, for
    // as long as it runs (bootstrap-loader.ts has the measurement). What comes
    // back is data, which is all the daemon reads of it — here, in the build
    // service and in the stack resolver; the app's own processes load the
    // definition themselves, functions and all.
    if (installed && this.buildResults.has(entry.name))
      throw new Error('Installed stack start cannot use a development build');
    const captured = prepared ?? (installed ? await this.readLaunchDefinition(entry, bootstrapAbsPath)
      : await this.prepareInitialGraph(entry, bootstrapAbsPath));
    let definition = captured.definition;
    handle.bootstrapMetadata = captured.metadata;
    const topology = definition.processes;

    // The app's `config/default.json`, read on every start and put on a COPY
    // of the definition. This wrote the section onto the loader's cached
    // definition «if not set», so the first start's reading was every later
    // start's — and the logger level beside it, read in the same block, was
    // never read again at all (`project/declared-config.ts`).
    if (definition) {
      const declared = readDeclaredConfig(bootstrapAbsPath);
      if (declared.malformed) {
        this.logger.error(
          { app: entry.name, configPath: declared.configPath, error: declared.malformed },
          'config/default.json does not parse — its `omnitron` section is being ignored'
        );
      }
      definition = withDeclaredConfig(definition, declared);
      // The only place the parent can learn the level the app chose; children
      // are spawned with it below. Validated rather than trusted: this is a
      // hand-edited JSON file, and a level pino does not know ("verbose", a
      // typo) would be handed straight to a child's logger constructor.
      const level = declared.loggerLevel;
      if (typeof level === 'string') {
        if (PINO_LEVELS.has(level)) {
          handle.appLogLevel = level as typeof handle.appLogLevel;
        } else {
          this.logger.warn(
            { app: entry.name, configPath: declared.configPath, level },
            'config/default.json declares a logger level this runtime does not know — children keep the default',
          );
        }
      }
    }

    // Resolve infrastructure config and inject as env vars.
    // Skip if already injected by project.service.ts (stack flow sets OMNITRON_STACK).
    const alreadyResolved = !!entry.env?.['OMNITRON_STACK'];
    if (!alreadyResolved && (definition?.requires || definition?.omnitronConfig)) {
      try {
        const { resolveStack, resolvedConfigToEnv } = await import('../project/config-resolver.js');
        const stackName = 'dev' as import('../config/types.js').StackName;

        // Build a single-app definitions map for resolveStack
        const definitions = new Map<string, import('../config/types.js').IAppDefinition>();
        definitions.set(entry.name, definition);

        // Use the default stack config (local type) for legacy direct startAll
        const stackConfig = config.stacks?.[stackName] ?? { type: 'local' as const };
        const projectName = config.project ?? 'default';
        const resolved = resolveStack(config, projectName, stackName, stackConfig, definitions, undefined);
        const appConfig = resolved.appConfigs.get(entry.name);

        if (appConfig) {
          const envVars = resolvedConfigToEnv(appConfig, entry.name, stackName);
          if (Object.keys(envVars).length > 0) {
            entry.env = { ...envVars, ...entry.env };
            this.logger.debug(
              { app: entry.name, envCount: Object.keys(envVars).length },
              'Injected resolved infrastructure config as env vars'
            );
          }
        }
      } catch (err) {
        this.logger.warn(
          { app: entry.name, error: (err as Error).message },
          'Failed to resolve infrastructure config — app will use its own config sources'
        );
      }
    }

    const buildResult = prepared?.build ?? this.buildResults.get(entry.name);
    // Use bundled bootstrap path for topology import when available
    const effectiveBootstrapPath = buildResult?.bootstrapPath ?? bootstrapAbsPath;
    const executionPaths = [bootstrapAbsPath,
      ...topology.map(process => path.resolve(path.dirname(bootstrapAbsPath), process.module))];
    handle.release = buildResult
      ? { state: 'unreported', reason: 'This launch uses a generated build; an installed release receipt cannot identify that executable.' }
      : await verifyLaunchRelease(entry, handle.generation, executionPaths);
    const launch = entry.releaseRoot || installed || handle.release.state === 'confirmed'
      ? requireInstalledBinding(handle.release, installedEntryRevision(entry, config, this.cwd), installed) : undefined;
    // The next-start definition may change while this generation is alive.
    // Its automatic recovery must keep using the original verified executable.
    const admission = launch ? this.installedSpawnAdmission(handle, entry, config, executionPaths, launch) : undefined;

    await this.launchTopology(entry, handle, config, effectiveBootstrapPath, topology, buildResult, admission,
      definition.shutdown?.timeout);
    if (buildResult && this.handles.get(entry.name) === handle && handle.status === 'online' && !handle.definitionRevision)
      this.buildService?.acceptWatchBuild(entry.name, buildResult);
    const retained = this.installedLaunches.get(handle);
    if (retained?.membership) {
      retained.membership.active = true;
      await this.refreshInstalledMembership(handle);
      if (handle.status === 'online') requireInstalledBinding(handle.release, retained.binding.entrySha256, retained.binding);
    }
    return launch;
  }

  private async discardSourceBuild(name: string): Promise<void> {
    this.fileWatcher?.removeApp(name);
    const state = this.restartCoalescer.get(name);
    if (state) state.watchSerial = 0;
    await this.buildService?.unwatchApp(name);
    this.buildResults.delete(name);
    this.bootstrapSources.delete(name);
  }

  private async prepareBootstrapBuild(entry: IEcosystemAppEntry, bootstrapAbsPath: string, definition: IAppDefinition): Promise<void> {
    const sourceTopology = /\.(?:[cm]?ts|tsx)$/.test(bootstrapAbsPath) ||
      definition.processes.some((process) => /\.(?:[cm]?ts|tsx)$/.test(process.module));
    if (entry.releaseRoot || (!this.devMode && !sourceTopology)) {
      // A prior source launch under this name must not redirect a prebuilt
      // release to a stale generated executable or leave its watcher active.
      await this.discardSourceBuild(entry.name);
      return;
    }
    try {
      this.buildService ??= new BuildService(this.devMode, {
        onWatchOutcome: (name, bootstrap, attempt, outcome) => {
          const active = this.handles.get(name)?.entry;
          if (active?.bootstrap && path.resolve(active.cwd ?? this.cwd, active.bootstrap) === bootstrap)
            this.recordWatchOutcome(active, attempt, outcome);
        },
        onEsbuildReset: (info) => this.metricsBridge?.recordResilientHandleReset(info),
        onBuildResult: ({ app, kind, durationMs, ok }) =>
          this.metricsBridge?.recordEsbuildBuild(app, kind, durationMs, ok),
      });
      const existing = this.buildResults.get(entry.name);
      const current = this.handles.get(entry.name)?.entry ?? entry;
      const watch = this.allowsWatch(current) && !this.executionBusy(entry.name);
      const reusable = existing && watch && this.buildService.isWatching(entry.name) &&
        this.buildService.canReuseBuild(existing, bootstrapAbsPath, definition, this.devMode);
      if (reusable) {
        const result = await this.buildService.rebuildApp(entry.name);
        this.buildResults.set(entry.name, result);
      } else {
        // The initial esbuild watch produces the first launch as well. Only
        // unwatched sources need a separate one-shot compilation.
        if (!watch) await this.buildService.unwatchApp(entry.name);
        this.buildResults.delete(entry.name);
        const result = watch
          ? await this.buildService.buildAndWatchApp(entry.name, bootstrapAbsPath, definition,
            this.bootstrapChangeListener(entry.name), this.devMode)
          : await this.buildService.buildApp(entry.name, bootstrapAbsPath, definition, this.devMode);
        this.buildResults.set(entry.name, result);
        this.logger.info({ app: entry.name }, 'Built entry points via esbuild');
      }
      this.bootstrapSources.set(entry.name, { path: bootstrapAbsPath, definition });
      await this.syncBootstrapWatch(entry.name);
    } catch (error) {
      this.logger.error({ app: entry.name, error }, 'esbuild build failed — app cannot start without bundled output');
      throw new Error(`Cannot launch '${entry.name}': esbuild build failed (${(error as Error).message}). Fix the build error and retry.`, { cause: error });
    }
  }

  /**
   * Launch app with process topology — multiple children managed by Omnitron.
   *
   * All processes use BOOTSTRAP_PROCESS_PATH with { bootstrapPath, processName } dependencies.
   * The BootstrapProcess finds its own entry, imports the module, and wires transports.
   *
   * Processes with `instances > 1` are launched as PM pools with load balancing.
   * Processes with `topology.access` get native Netron proxies within this application.
   * Processes with `topology.expose` publish their @Service on its private listener.
   *
   * Service metadata is auto-discovered from pool workers — no manual `exports`
   * config needed. The @Service decorator on the worker IS the source of truth.
   */
  private async launchTopology(
    entry: IEcosystemAppEntry,
    handle: AppHandle,
    config: IEcosystemConfig,
    bootstrapAbsPath: string,
    topology: IProcessEntry[],
    buildResult?: BuildResult,
    beforeSpawn?: () => Promise<void>,
    shutdownTimeout = PREPARED_SHUTDOWN_MS,
  ): Promise<void> {
    // One fresh, aligned adapter for every pool and single process in this
    // application generation. Resolve before allocating topology resources.
    const deferred = topology.filter(p => p.activation === 'after-ready');
    const installed = this.installedLaunches.get(handle);
    const observeInternalServices = installed && beforeSpawn && entry.internalServices
      ? await internalServiceObserver(entry, installed.binding, () => {
        const check = this.releaseObservationFence(handle);
        return () => {
          check();
          if (this.installedLaunches.get(handle) !== installed ||
              installedEntryRevision(handle.entry, config, this.cwd) !== installed.binding.entrySha256)
            throw Error('Installed service observation no longer belongs to this launch');
        };
      }, undefined, (processId, pid) => this.captureInternalWorkers(handle, installed, processId, pid)) : undefined;
    const intent = deferred.length ? this.appStopIntents.get(entry.name) : undefined;
    const runtime = await this.bootstrapRuntime(bootstrapAbsPath);
    if (entry.internalServices && (!observeInternalServices || !beforeSpawn ||
        !fs.readFileSync(runtime).equals(fs.readFileSync(BOOTSTRAP_PROCESS_PATH))))
      throw Error('Internal services require a verified launch with the matching bootstrap adapter');
    const admitSpawn = beforeSpawn && observeInternalServices ? async () => {
      await beforeSpawn();
      // PM invokes this again for replacements, including pool workers.
      await observeInternalServices({ signal: AbortSignal.timeout(12_000) });
    } : beforeSpawn;
    const standby = this.standby.get(handle);
    const grants = new Map(deferred.map(p => [p.name, workerGrant()]));
    if (grants.size && (!Number.isSafeInteger(shutdownTimeout) || shutdownTimeout <= 0 || shutdownTimeout > 2_147_483_647))
      throw Error('After-ready activation requires a bounded shutdown timeout');
    if (standby && grants.size) throw Error('After-ready and standby activation cannot be combined');
    const occupied = [...this.handles.values()].flatMap(other => {
      if (other === handle || other.status === 'stopped' || (other.status === 'errored' && !other.supervisor)) return [];
      return (other.topologyProcesses ?? []).flatMap(p =>
        p.transports ? [{ name: `${other.name}/${p.name}`, transports: p.transports }] : []);
    });
    if (standby) {
      standby.check();
      // Older application adapters would silently ignore the loopback guard.
      if (!fs.readFileSync(runtime).equals(fs.readFileSync(BOOTSTRAP_PROCESS_PATH)))
        throw Error('Standby requires a matching bootstrap adapter');
      topology = standbyTopology(topology, standby.permit, listenerPorts(occupied));
      if (entry.readiness) standby.readiness = standbyReadiness(entry.readiness, topology, standby.permit.portOffset);
    } else validateProcessTopology({ name: entry.name, processes: topology }, { allowEphemeral: true, occupied });
    // Reserve the effective listeners before yielding to topology or pool
    // allocation. Concurrent starts for other names see them immediately.
    handle.topologyProcesses = topology;
    const shifted = (name: string) => standby ? { portOffset: standby.permit.portOffset,
      __standby: { processes: standby.permit.processes, ports: listenerPorts(topology), source: standby.permit.source,
        ...(standby.permit.replaces !== undefined && { replaces: standby.permit.replaces }),
        ...standby.workers.dependency(name) } } : {};
    const policy = buildRestartPolicy(entry, config);
    const spawnEnv = withClosureLibraryPath(entry.env, entry.releaseRoot
      ? { verifiedRoot: entry.releaseRoot } : [entry.cwd, bootstrapAbsPath]);

    const needsRouting = topology.some(proc => proc.topology?.expose === true || proc.topology?.access?.length);
    handle.deferStartup();
    if (needsRouting) {
      await this.ensureTopologyReady();
      handle.topology = await ApplicationTopology.allocate(this.topologyDirectory!, entry.name, this.logger);
      await handle.topology.start();
    }
    const serviceRouter = handle.topology?.router;
    const topologySocketUrl = handle.topology?.url;

    // Topology startup order: providers (topology.expose) before consumers (topology.access).
    // Each application's private namespace contains both pool and single providers.
    const poolEntries = topology.filter((p) => (p.instances ?? 1) > 1);
    const singleEntries = topology.filter((p) => (p.instances ?? 1) <= 1);

    // Step 1: Create PM pools — must complete before Step 2 so services are available
    // Pools with topology.expose auto-discover @Service metadata from the first
    // worker via getExposedServices() and publish within this application's namespace.
    const poolNames: string[] = [];

    for (const procEntry of poolEntries) {
      const instances = procEntry.instances!;
      const topologyAccess = procEntry.topology?.access ?? [];
      const bundledModulePath = buildResult?.modulePaths.get(procEntry.name);

      const poolOptions: IProcessPoolOptions = {
        size: instances,
        strategy: PoolStrategy.POWER_OF_TWO,
        metrics: true,
        // `replaceUnhealthy` is deliberately not set: titan-pm declares it
        // and reads it nowhere. An unhealthy worker is replaced by the
        // health path regardless, so `true` was a no-op that happened to
        // match the behaviour — and `false` would have been a no-op that did
        // not, leaving an operator believing they had turned replacement off.
        // What actually governs it is `healthCheck.unhealthyThreshold`.
        requestTimeout: CHILD_REQUEST_TIMEOUT,
        maxQueueSize: 200,
        spawnOptions: {
          ...(admitSpawn && { beforeSpawn: admitSpawn }),
          ...(observeInternalServices && { observeInternalServices }),
          name: `${entry.name}/${procEntry.name}`,
          version: '1.0.0',
          allMethodsPublic: true,
          ...(handle.appLogLevel && { logLevel: handle.appLogLevel }),
          startupTimeout: procEntry.startupTimeout ?? entry.startupTimeout ?? DEFAULT_CHILD_STARTUP_TIMEOUT,
          ...(spawnEnv && { env: spawnEnv }),
          cwd: entry.cwd ?? this.cwd,
          dependencies: {
            ...shifted(procEntry.name),
            bootstrapPath: bootstrapAbsPath,
            processName: procEntry.name,
            ...(bundledModulePath && { bundledModulePath }),
            ...(topologyAccess.length > 0 && {
              // Retain the bootstrap wire key for previously sealed SDKs.
              __daemonSocketUrl: topologySocketUrl,
              __topologyConnects: topologyAccess,
            }),
          },
          health: {
            enabled: procEntry.health?.enabled !== false,
            interval: procEntry.health?.interval ?? config.monitoring.healthCheck.interval,
            timeout: procEntry.health?.timeout ?? config.monitoring.healthCheck.timeout,
          },
          observability: { metrics: true },
        },
        healthCheck: {
          enabled: procEntry.health?.enabled !== false,
          interval: procEntry.health?.interval ?? config.monitoring.healthCheck.interval,
        },
        // `scaling.strategy` is what opts a pool into autoscaling; anything
        // else — including the default of not declaring it — means the pool
        // stays at the declared `instances`, which is what 'fixed' says on
        // the tin.
        //
        // Both arms of this ternary used to set `enabled: true`, differing
        // only in where the numbers came from. The setting existed, the
        // mechanism existed, and nothing connected them: every pool in the
        // platform was autoscaled whether or not it asked to be. Live effect
        // on two pools declared `instances: 2` — grown to their cap of eight
        // and held there, sixteen processes where four were configured.
        //
        // `min` follows the declared instance count rather than 1: a pool
        // asked for two workers should not be scaled below two.
        autoScale:
          procEntry.scaling?.strategy === 'auto'
            ? {
                enabled: true,
                min: instances,
                max: procEntry.scaling?.maxInstances ?? instances * 4,
                targetCPU: procEntry.scaling?.targetCPU ?? 70,
                targetMemory: procEntry.scaling?.targetMemory ?? 80,
                queueThreshold: procEntry.scaling?.queueThreshold ?? 10,
                cooldownPeriod: procEntry.scaling?.cooldownPeriod ?? 30_000,
              }
            : { enabled: false, min: instances, max: instances },
      };

      this.logger.info(
        { app: entry.name, process: procEntry.name, instances },
        'Creating topology process pool'
      );

      // pm.pool() returns a Proxy wrapping ProcessPool — execute() dispatches to pool workers
      const pool = await this.pm.pool(runtime, poolOptions) as unknown as
        ProcessPool<unknown> & { execute(method: string, ...args: unknown[]): Promise<unknown> };
      poolNames.push(procEntry.name);

      // Track the pool on the AppHandle so `getInfo()` can report the
      // actual worker count for pool-managed topology entries. Without
      // this the orchestrator falls back to `supervisor.getChildProcessId()`
      // which returns null for pool workers (they aren't supervisor
      // children) and the entry is mis-reported as `status: 'stopped'`.
      handle.topologyPools.set(procEntry.name, pool as unknown as IProcessPool<unknown>);
      this.observePoolReleaseMembership(handle, pool);
      this.attachPoolLogCapture(
        entry.name,
        procEntry.name,
        handle,
        pool as unknown as { getWorkerIds(): string[]; getWorkerHandle(id: string): unknown }
      );

      // Auto-discover @Service metadata from pool workers and expose via ServiceRouter.
      // No manual `exports` needed — @Service decorator IS the source of truth.
      // Requires explicit `topology: { expose: true }` — opt-in for security.
      if (procEntry.topology?.expose === true) {
        const services = await this.discoverTopologyServices(entry.name, procEntry.name,
          () => pool.execute('getExposedServices'));
        verifyStandbyServices(standby?.permit, procEntry.name, services);
        for (const svc of services) {
          await serviceRouter!.exposePoolService(procEntry.name, svc.name, svc.version ?? '1.0.0', pool, svc.methods);
        }
      }
    }

    // Step 2: Build supervisor children for single-instance processes
    const children: ISupervisorChildConfig[] = [];

    for (const procEntry of singleEntries) {
      const topologyAccess = procEntry.topology?.access ?? [];
      const bundledModulePath = buildResult?.modulePaths.get(procEntry.name);

      const spawnOpts = {
        ...(admitSpawn && { beforeSpawn: admitSpawn }),
        ...(observeInternalServices && { observeInternalServices }),
        ...(grants.has(procEntry.name) && { shutdownTimeout }),
        name: `${entry.name}/${procEntry.name}`,
        version: '1.0.0',
        allMethodsPublic: true,
        // Without this the child's client takes netron's 5000 ms; the pool
        // path beside it has always stated one. See CHILD_REQUEST_TIMEOUT.
        requestTimeout: CHILD_REQUEST_TIMEOUT,
        startupTimeout: procEntry.startupTimeout ?? entry.startupTimeout ?? DEFAULT_CHILD_STARTUP_TIMEOUT,
        ...(spawnEnv && { env: spawnEnv }),
        cwd: entry.cwd ?? this.cwd,
        dependencies: {
          ...shifted(procEntry.name),
          ...(grants.has(procEntry.name) && { __preparedProof: grants.get(procEntry.name)!.capabilitySha256 }),
          ...(grants.size && (procEntry.transports?.http || procEntry.transports?.websocket) &&
            !this.readinessMonitor.isConfigured(entry) && { __requireHealth: true }),
          bootstrapPath: bootstrapAbsPath,
          processName: procEntry.name,
          ...(bundledModulePath && { bundledModulePath }),
          ...(topologyAccess.length > 0 && {
            __daemonSocketUrl: topologySocketUrl,
            __topologyConnects: topologyAccess,
          }),
        },
        health: {
          enabled: procEntry.health?.enabled !== false,
          interval: procEntry.health?.interval ?? config.monitoring.healthCheck.interval,
          timeout: procEntry.health?.timeout ?? config.monitoring.healthCheck.timeout,
        },
        observability: { metrics: true },
        ...(handle.appLogLevel && { logLevel: handle.appLogLevel }),
      };

      children.push({
        name: `${entry.name}/${procEntry.name}`,
        process: runtime,
        spawnOptions: spawnOpts,
        ...(grants.has(procEntry.name) && { shutdownTimeout }),
        critical: !!observeInternalServices || grants.size > 0 || (procEntry.critical ?? entry.critical ?? false),
      });
    }

    // Step 3: Create supervisor for single-instance children
    const supervisorConfig: ISupervisorConfig = {
      strategy: mapStrategy(config.supervision.strategy),
      maxRestarts: policy.enabled === false ? 0 : policy.maxRestarts ?? config.supervision.maxRestarts,
      window: policy.window ?? config.supervision.window,
      backoff: policy.backoff ?? config.supervision.backoff,
      children,
      // Never respawn a single member with a stale grant. Other applications
      // retain the supervisor's normal restart budget.
      ...(grants.size && { onChildCrash: async () => RestartDecision.SHUTDOWN }),
    };

    // Create supervisor WITHOUT starting — wire events first to avoid race condition
    const supervisor = this.pm.createSupervisor(supervisorConfig);

    // The app's pid is its server's: the single process with a transport, the
    // one `handle.port` names. A topology with none has no pid to give.
    const server =
      singleEntries.find((p) => p.transports?.http) ?? singleEntries.find((p) => p.transports) ?? null;
    handle.declareChildren(
      children.map((child) => child.name),
      server ? `${entry.name}/${server.name}` : null,
    );
    this.onChildStarted(entry, handle, supervisor);

    // Set supervisor on handle BEFORE start so attachLogCapture can access it
    handle.supervisor = supervisor;

    this.wireSupervisorEvents(entry, handle, supervisor);

    // Now start — events will be captured correctly
    await supervisor.start();

    // Step 4: register the single processes that declare `topology.expose`.
    //
    // This was a pool-only feature, ignored in silence everywhere else: a
    // process declaring `expose: true` got no registration and no warning,
    // and every consumer naming it in `topology.access` started without a
    // proxy. Measured on quotes, whose `collector` is a single process
    // holding the only objects that know whether the exchange WebSockets are
    // up — the server process could not ask, and answered `ready: down —
    // exchanges unavailable` while three were connected.
    //
    // After `supervisor.start()` because there is no child to ask before it.
    // A consumer among these children may therefore start before the service
    // is registered; consumers re-resolve their proxy on use for exactly that
    // reason (see quotes's `OhlcvSchedulerService`).
    if (serviceRouter) await this.exposeChildTopologyServices(entry, supervisor, serviceRouter, singleEntries, standby?.permit);
    if (grants.size) {
      const membership = captureMembers(this.releaseMembership(handle, true).workers);
      const check = () => {
        if (this.handles.get(entry.name) !== handle || this.stoppingApps || intent?.stopped ||
            this.appStopIntents.get(entry.name) !== intent || handle.status !== 'starting' ||
            handle.definitionRevision || handle.supervisor !== supervisor || !handle.cancelActivation)
          throw Error('Application changed during activation');
        membership(this.releaseMembership(handle, true).workers);
      };
      const admit = async () => {
        for (const phase of ['claim', 'activate'] as const) {
          check();
          // A durable claim may wait on storage. Recheck readiness immediately
          // before the grant, without reusing the previous probe cache.
          const answers = await Promise.all([
            ...children.map(child => supervisor.getChildHealth(child.name)),
            ...(this.readinessMonitor.isConfigured(entry)
              ? [this.readinessMonitor.check({}, entry, handle.healthRunId)] : []),
          ]);
          if (answers.some(answer => answer?.status !== 'healthy' || answer.checks?.some(probe => probe.status !== 'pass')))
            throw Error('Required application readiness not confirmed before ' + phase);
          if (observeInternalServices) await observeInternalServices({ signal: AbortSignal.timeout(12_000) });
          for (const [process, { capability }] of grants) {
            check();
            const proxy = supervisor.getChildProxy(entry.name + '/' + process) as {
              __preparedWork(phase: string, capability: string): Promise<{ phase: string; process: string }>;
            };
            const reply = await proxy.__preparedWork(phase, capability);
            if (reply?.phase !== phase || reply.process !== process)
              throw Error('Unconfirmed prepared work ' + phase);
          }
        }
      };
      const stop = new Promise<never>((_, reject) => {
        handle.cancelActivation = () => reject(Error('Stop interrupted activation'));
      });
      try {
        await withTimeout(Promise.race([admit(), stop]), entry.startupTimeout ?? DEFAULT_CHILD_STARTUP_TIMEOUT);
        check();
      } finally {
        delete handle.cancelActivation;
      }
    }
    if (handle.finishStartup()) this.announceOnline(entry.name, handle);
  }

  /** Shared discovery contract for pools and supervisor children. */
  private async discoverTopologyServices(
    application: string, provider: string, ask: () => Promise<unknown>,
  ): Promise<Array<{ name: string; version?: string; methods: string[] }>> {
    const deadline = Date.now() + TOPOLOGY_EXPOSE_TIMEOUT_MS;
    let reported: unknown;
    while (true) {
      try { reported = await ask(); }
      catch (error) {
        throw new Error(`Application '${application}' topology provider '${provider}' discovery failed: ${String(error)}`, { cause: error });
      }
      if (Array.isArray(reported) && reported.length) {
        if (reported.some(service => !service || typeof service.name !== 'string' || !service.name ||
            (service.version !== undefined && typeof service.version !== 'string') ||
            !Array.isArray(service.methods) || service.methods.some((method: unknown) => typeof method !== 'string' || !method))) {
          throw new Error(`Application '${application}' topology provider '${provider}' returned invalid service metadata`);
        }
        const services = reported.filter(service => service.methods.length > 0);
        if (services.length) return services;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Application '${application}' topology provider '${provider}' exposed no callable services within ${TOPOLOGY_EXPOSE_TIMEOUT_MS}ms`);
      }
      await new Promise(resolve => setTimeout(resolve, TOPOLOGY_EXPOSE_POLL_MS));
    }
  }

  /** Publish each single provider after its supervisor has started. */
  private async exposeChildTopologyServices(
    entry: IEcosystemAppEntry,
    supervisor: { getChildProxy(name: string): any },
    serviceRouter: ServiceRouter,
    singleEntries: Array<{ name: string; topology?: { expose?: boolean } }>,
    standby?: StandbyPermit,
  ): Promise<void> {
    for (const procEntry of singleEntries) {
      if (procEntry.topology?.expose !== true) continue;
      const getProxy = () => supervisor.getChildProxy(`${entry.name}/${procEntry.name}`);
      const services = await this.discoverTopologyServices(entry.name, procEntry.name,
        async () => getProxy()?.getExposedServices?.());
      verifyStandbyServices(standby, procEntry.name, services);
      for (const svc of services) {
        await serviceRouter.exposeChildService(procEntry.name, svc.name, svc.version ?? '1.0.0', getProxy, svc.methods);
      }
    }
  }

  /**
   * A topology becomes online only when every declared supervised child is
   * ready and topology setup has finished. The selected server supplies its PID.
   */
  private onChildStarted(
    entry: IEcosystemAppEntry,
    handle: AppHandle,
    supervisor: { on(event: 'child:started', fn: (childName: string) => void): unknown; getChildProcessId(name: string): unknown },
  ): void {
    supervisor.on('child:started', (childName: string) => {
      // A pool child's proxy answers every property with a function —
      // `__processId` included — so only a string is a process id. The old
      // handler took that function for one, found no worker behind it, and
      // gave such an app the DAEMON's pid.
      const processId = supervisor.getChildProcessId(childName);
      const pid =
        typeof processId === 'string'
          ? (this.pm.getWorkerHandle(processId)?.pid ?? this.pm.getProcess(processId)?.pid ?? null)
          : null;
      const whole = handle.childStarted(childName, pid);
      this.persistState();
      if (!whole) return;
      this.announceOnline(entry.name, handle);
    });
  }

  private announceOnline(name: string, handle: AppHandle): void {
    handle.clearLastExit();
    this.startPostOnlineCooldown(name);
    this.persistState();
    this.syncClassicWatches();
    this.emit('app:online', name);
  }

  /**
   * Wire common supervisor events (crash, restart, escalate) and log capture.
   */
  private wireSupervisorEvents(entry: IEcosystemAppEntry, handle: AppHandle, supervisor: any): void {
    supervisor.on('child:started', (childName: string) => {
      this.attachLogCapture(entry.name, childName, handle);
      this.attachExitCapture(entry.name, childName, handle);
      const id = handle.supervisor?.getChildProcessId(childName);
      if (typeof id === 'string') this.observeReleaseWorker(handle, this.pm.getWorkerHandle(id));
      void this.refreshInstalledMembership(handle);
      // The app re-entered a live state — drop the previous crash
      // context so a future `omnitron inspect` shows the *next*
      // crash, not the last one.
      if (handle.status === 'online') handle.clearLastExit();
    });

    // A child that is down leaves the app partial until it is back — a
    // sibling's restart must not bring the app `online` around it.
    supervisor.on('child:stopped', (childName: string) => handle.childGone(childName));

    supervisor.on('child:crash', (childName: string, error: Error) => {
      handle.childGone(childName);
      // If app never reached 'online', mark as errored (not crashed — it never ran)
      if (handle.status === 'starting') {
        handle.markErrored();
      } else {
        handle.markCrashed();
      }
      // Stash the supervisor-provided error message onto whatever
      // exit context the workerHandle.onExit hook already wrote. If
      // the exit event hasn't fired yet (race) we still need to
      // persist *something* — record a synthetic entry that the
      // exit hook below will overwrite when it does fire.
      if (handle.lastExit) {
        handle.lastExit.message = error.message;
      } else {
        handle.recordExit({ code: null, signal: null, expected: false, message: error.message });
      }
      this.logger.error({ app: entry.name, child: childName, error: error.message }, 'Process crashed');
      this.persistState();
      this.emit('app:crash', entry.name, error);
    });

    // T#60 — startup failures (child throws/rejects in waitForReady
    // before ever reporting ready) come through this event, NOT
    // child:crash. Without a handler the orchestrator just sees
    // status='errored' with no clue what went wrong. titan-pm
    // already stuffs the captured stderr into `error.details.stderr`
    // so we surface it on `lastExit.stderrTail`.
    supervisor.on('child:start-failed', (childName: string, error: Error) => {
      const details = (error as { details?: { stderr?: string; stdout?: string } }).details;
      const stderrTail = typeof details?.stderr === 'string'
        ? details.stderr.split('\n').filter((l: string) => l.length > 0).slice(-80)
        : [];
      for (const line of stderrTail) handle.appendStderr(line);

      // A child that never came up because WE stopped the app is not a
      // failure, and reporting it as one is worse than saying nothing: the
      // message titan-pm builds for an aborted start says the process "did not
      // choose to exit, so its own logs will not explain this" — true, and it
      // sends the reader hunting a fault in an application that was doing
      // nothing wrong. Every `stack stop` issued while anything was still
      // booting wrote one of these per child, at error level, into the app's
      // own log.
      //
      // `'stopping'` only — NOT `'stopped'`, which is also an AppHandle's
      // initial value, so accepting it would swallow the first genuine failure
      // of any app whose handle had not yet been marked starting.
      const expected =
        handle.status === 'stopping' ||
        (error as { stoppedDuringStartup?: boolean }).stoppedDuringStartup === true;

      if (expected) {
        handle.recordExit({
          code: null,
          signal: null,
          expected: true,
          message: error.message,
        });
        this.logger.info(
          { app: entry.name, child: childName, err: error.message },
          'Process stopped before it finished starting',
        );
        this.persistState();
        return;
      }

      // Put what the child printed into the app's LOG FILE, not only into the
      // in-memory ring `omnitron inspect` reads.
      //
      // A child that dies during startup never produces a WorkerHandle at all
      // — titan-pm registers one only after `waitForReady` resolves — so there
      // is no `onLog` to subscribe to here and nothing to replay. What does
      // exist is the output `waitForReady` captured while waiting, which it
      // attaches to the error. Feeding that to the log handlers is the only
      // way a failed boot reaches disk, and a failed boot is the case where
      // reading it matters most: an application that dies before its logger
      // exists has said everything it is ever going to say on these streams.
      // The failure itself first. A child can fail without printing a word —
      // it reports the error over the IPC channel and exits, which is what a
      // module that throws on import does — so the streams below are often
      // empty and the only account of what happened is on the error.
      this.persistChildFailure(entry.name, childName, error);
      if (this.pm.outputCaptureVersion !== 1) {
        this.persistChildOutput(entry.name, childName, details?.stdout, 'stdout');
        this.persistChildOutput(entry.name, childName, details?.stderr, 'stderr');
      }

      handle.recordExit({
        code: null,
        signal: null,
        expected: false,
        message: error.message,
      });
      // The supervisor retries within its configured budget. Until a real
      // ready event arrives, the application is unavailable, not still booting.
      handle.childGone(childName);
      if (handle.status === 'starting') handle.markErrored();
      this.logger.error(
        { app: entry.name, child: childName, err: error.message },
        'Process failed to start',
      );
      this.persistState();
    });

    supervisor.on('child:restart', (childName: string, attempt: number) => {
      handle.restarts = attempt;
      this.logger.info({ app: entry.name, child: childName, attempt }, 'Process restarting');
      this.emit('app:restart', entry.name, attempt);
    });

    supervisor.on('child:recovery-stopped', (childName: string, error: Error) => {
      handle.status = 'crashed';
      this.logger.error(
        { app: entry.name, child: childName, reason: error.message },
        'Process recovery stopped by restart policy; inspect the last failure before retrying',
      );
      this.persistState();
      this.emit('app:escalated', entry.name, childName);
    });

    supervisor.on('escalate', (childName: string, _error: Error) => {
      handle.status = 'crashed';
      this.logger.error({ app: entry.name, child: childName }, 'App exceeded max restarts — escalated');
      this.persistState();
      this.emit('app:escalated', entry.name, childName);
    });
  }

  /**
   * Attach log capture to a child process's WorkerHandle.
   * Routes child stdout/stderr lines to AppHandle ring buffer for `getLogs()`.
   */
  private attachLogCapture(appName: string, childName: string, handle: AppHandle): void {
    if (this.pm.outputCaptureVersion === 1) return;
    const supervisor = handle.supervisor;
    if (!supervisor) return;
    const processId = supervisor.getChildProcessId(childName);
    if (!processId) return;
    const workerHandle = this.pm.getWorkerHandle(processId);
    if (!workerHandle?.onLog) return;

    workerHandle.onLog(this.childLogForwarder(appName, handle));
  }

  /** Every PM spawn, including automatic recovery, repeats the original launch
   * verifier before any native effects. Only the later membership observation
   * can publish a receipt; successful admission alone cannot confirm an app. */
  private installedSpawnAdmission(handle: AppHandle, entry: IEcosystemAppEntry, config: IEcosystemConfig,
    paths: string[], binding: InstalledAppBinding): () => Promise<void> {
    const launch: InstalledLaunch = {
      binding: Object.freeze(binding), config: structuredClone(config),
      membership: { entry: structuredClone(entry), paths: [...paths], active: false, requested: false,
        observedPools: new WeakSet(), observedWorkers: new WeakSet() },
    };
    this.installedLaunches.set(handle, launch);
    return async () => {
      const assertCurrent = this.releaseObservationFence(handle);
      assertCurrent();
      this.standby.get(handle)?.check();
      handle.invalidateRelease();
      const revision = handle.releaseRevision;
      try {
        const evidence = await verifyLaunchRelease(launch.membership!.entry, handle.generation, launch.membership!.paths);
        assertCurrent();
        this.standby.get(handle)?.check();
        requireInstalledBinding(evidence, binding.entrySha256, binding);
      } catch (error) {
        if (this.handles.get(handle.name) === handle && revision === handle.releaseRevision) {
          handle.release = { state: 'unreported', releaseId: binding.releaseId,
            reason: `Replacement admission failed: ${String(error)}` };
          this.persistState();
        }
        throw error;
      }
    };
  }

  /** Captures lifecycle intent as well as generation. ABA redefinitions and a
   * stop followed by a later start must revoke an already awaiting check. */
  private releaseObservationFence(handle: AppHandle): () => void {
    const definition = handle.definitionRevision;
    const stopGeneration = this.stopGeneration;
    const intent = this.appStopIntents.get(handle.name);
    return () => {
      if (this.handles.get(handle.name) !== handle || handle.definitionRevision !== definition ||
          this.stopGeneration !== stopGeneration || this.stoppingApps ||
          this.appStopIntents.get(handle.name) !== intent || intent?.stopped ||
          handle.status === 'stopping' || handle.status === 'stopped')
        throw new Error('Application lifecycle changed during release verification');
    };
  }

  /** The worker can query its group during DI, before PM has even registered
   * its fork. Never wait for activation or try to refresh a release here. */
  private captureInternalWorkers(handle: AppHandle, launch: InstalledLaunch, processId: string, pid: number) {
    const { generation, supervisor, release, releaseRevision } = handle;
    const current = () => {
      const observation = launch.membership;
      const standby = this.standby.get(handle);
      if (handle.status !== 'online' || handle.cancelActivation || (standby && !standby.activated) ||
          !observation?.active || observation.checking || observation.requested ||
          handle.generation !== generation || handle.supervisor !== supervisor ||
          handle.releaseRevision !== releaseRevision || handle.release !== release ||
          release.state !== 'confirmed' || release.basis !== 'verified-launch' || release.launchId !== generation)
        return undefined;
      try {
        requireInstalledBinding(release, launch.binding.entrySha256, launch.binding);
        const { workers, pools } = this.releaseMembership(handle, true);
        if (!workers.some(item => item.id === processId && item.worker.pid === pid) ||
            new Set(workers.map(item => item.worker.pid)).size !== workers.length ||
            workers.some(({ id, worker }) => worker.id !== id || this.pm.getProcess(id)?.pid !== worker.pid ||
              !observation.observedWorkers.has(worker)) ||
            pools.some(({ name, ids }) => ids.length !== handle.topologyProcesses?.find(p => p.name === name)?.instances))
          return undefined;
        return { workers, pools };
      } catch { return undefined; }
    };
    const before = current();
    if (!before) return undefined;
    const confirm = captureMembers(before.workers);
    return () => {
      const after = current();
      if (!after || before.pools.length !== after.pools.length || before.pools.some(({ pool, ids }, i) =>
        pool !== after.pools[i]!.pool || ids.join('\0') !== after.pools[i]!.ids.join('\0'))) return false;
      confirm(after.workers);
      return true;
    };
  }

  /** No cached membership catalog: resolve the actual pools, supervisor and
   * native handles each time, with exact PM identities and physical liveness. */
  private releaseMembership(handle: AppHandle, settled: boolean): ReleaseMembership {
    const pools = [...handle.topologyPools].map(([name, pool]) => ({ name, pool, ids: pool.getWorkerIds().sort() }));
    const supervisor = handle.supervisor;
    if (!supervisor) throw new Error('Application supervisor is unavailable');
    const topology = handle.topologyProcesses;
    if (!topology?.length) throw new Error('Application process topology is unavailable');
    const singleNames = topology.filter(item => (item.instances ?? 1) <= 1).map(item => `${handle.name}/${item.name}`);
    if (pools.length !== topology.filter(item => (item.instances ?? 1) > 1).length)
      throw new Error('Application pool inventory is incomplete');
    pools.sort((left, right) => left.name.localeCompare(right.name));
    for (const { pool, ids } of pools) {
      if (typeof pool.membershipChanging !== 'boolean' || (settled && pool.membershipChanging))
        throw new Error('Pool membership has not settled');
      if (!ids.length) throw new Error('Application pool has no live members');
    }
    const ids = [...pools.flatMap(pool => pool.ids), ...singleNames.map(name => {
      const id = supervisor.getChildProcessId(name);
      if (typeof id !== 'string') throw new Error(`Application child '${name}' is unavailable`);
      return id;
    })].sort();
    if (new Set(ids).size !== ids.length || !ids.length) throw new Error('Application process identities are incomplete');
    const workers = ids.map(id => {
      const worker = this.pm.getWorkerHandle(id);
      if (!worker || !worker.isAlive() || this.pm.getProcess(id)?.status !== 'running' || !worker.onExit)
        throw new Error(`Application worker '${id}' is not observably running`);
      return { id, worker };
    });
    return { pools, workers };
  }

  /** Coalesces observations, never lifecycle effects. A new event during the
   * hash requests another pass; an outdated pass cannot publish a receipt. */
  private async refreshInstalledMembership(handle: AppHandle): Promise<void> {
    const launch = this.installedLaunches.get(handle);
    const observation = launch?.membership;
    if (!launch || !observation?.active) return;
    observation.requested = true;
    if (observation.checking) { await observation.checking; return; }
    const checking = (async () => {
      while (observation.requested) {
        observation.requested = false;
        if (this.handles.get(handle.name) !== handle || handle.status !== 'online') return;
        const revision = handle.releaseRevision;
        const assertCurrent = this.releaseObservationFence(handle);
        try {
          assertCurrent();
          const before = this.releaseMembership(handle, false);
          const evidence = await verifyLaunchRelease(observation.entry, handle.generation, observation.paths);
          assertCurrent();
          if (revision !== handle.releaseRevision) continue;
          const after = this.releaseMembership(handle, true);
          if (before.workers.length !== after.workers.length || before.pools.length !== after.pools.length ||
              before.workers.some((item, index) => item.id !== after.workers[index]!.id || item.worker !== after.workers[index]!.worker) ||
              before.pools.some((item, index) => item.pool !== after.pools[index]!.pool ||
                item.ids.join('\0') !== after.pools[index]!.ids.join('\0')))
            throw new Error('Application membership changed during release verification');
          requireInstalledBinding(evidence, launch.binding.entrySha256, launch.binding);
          handle.release = evidence;
          this.persistState();
        } catch (error) {
          if (this.handles.get(handle.name) === handle && revision === handle.releaseRevision) {
            handle.release = { state: 'unreported', releaseId: launch.binding.releaseId,
              reason: `Current application membership is not verified: ${String(error)}` };
            this.persistState();
          }
        }
      }
    })();
    observation.checking = checking;
    try { await checking; } finally {
      delete observation.checking;
      // A settled event may arrive between the loop's last read and this
      // continuation. It must not be lost behind a just-completed promise.
      if (observation.requested) await this.refreshInstalledMembership(handle);
    }
  }

  private observeReleaseWorker(handle: AppHandle, worker: IWorkerHandle | undefined,
    observed = this.installedLaunches.get(handle)?.membership?.observedWorkers): void {
    if (worker && observed?.has(worker)) return;
    const invalidate = () => { handle.invalidateRelease(); this.persistState(); };
    if (!worker?.onExit) { invalidate(); return; }
    observed?.add(worker);
    worker.onExit(invalidate);
    // onExit is not replayed for an exit that preceded subscription.
    if (!worker.isAlive()) invalidate();
  }

  /** Subscribe each new native handle, including replacements of replacements. */
  private observePoolReleaseMembership(handle: AppHandle, pool: {
    on(event: string, listener: () => void): void;
    getWorkerIds(): string[];
  }): void {
    const observed = this.installedLaunches.get(handle)?.membership?.observedPools;
    if (observed?.has(pool)) return;
    observed?.add(pool);
    const invalidate = () => { handle.invalidateRelease(); this.persistState(); };
    for (const event of ['worker:spawned', 'worker:shutdown', 'worker:replaced', 'pool:scaled', 'pool:destroyed'])
      pool.on(event, invalidate);
    const workers = this.installedLaunches.get(handle)?.membership?.observedWorkers ?? new WeakSet<object>();
    const observe = () => { for (const id of pool.getWorkerIds()) this.observeReleaseWorker(handle, this.pm.getWorkerHandle(id), workers); };
    pool.on('worker:spawned', observe);
    pool.on('pool:membership-settled', () => { void this.refreshInstalledMembership(handle); });
    observe();
  }

  /**
   * Attach log capture to the workers of a topology POOL.
   *
   * `attachLogCapture` above is driven by `child:started`, which only
   * supervisor children emit — a pool worker is not one, so nothing ever
   * subscribed to its output. Everything those workers print went nowhere:
   * the OHLCV aggregator and the image transformer have been mute since they
   * were written, and since titan-pm started holding pre-capture output it was
   * also a megabyte per worker retained for a reader that never arrived.
   *
   * Attached once, at pool creation. A worker replaced later by autoscaling or
   * a health restart is not covered; these pools are fixed-size, and the
   * alternative is an event this package does not expose yet.
   */
  private attachPoolLogCapture(
    appName: string,
    processName: string,
    handle: AppHandle,
    pool: { getWorkerIds(): string[]; getWorkerHandle(id: string): unknown }
  ): void {
    if (this.pm.outputCaptureVersion === 1) return;
    const forward = this.childLogForwarder(appName, handle);
    let attached = 0;
    for (const workerId of pool.getWorkerIds()) {
      const workerHandle = pool.getWorkerHandle(workerId) as {
        onLog?: (h: (line: string, stream: 'stdout' | 'stderr') => void) => void;
      } | null;
      if (!workerHandle?.onLog) continue;
      workerHandle.onLog(forward);
      attached++;
    }
    this.logger.debug({ app: appName, process: processName, workers: attached }, 'Pool log capture attached');
  }

  /** The one place a child's line becomes an app's line. */
  private childLogForwarder(
    appName: string,
    handle: AppHandle
  ): (line: string, stream: 'stdout' | 'stderr', context?: ProcessOutputContext) => void | Promise<void> {
    return (line: string, stream: 'stdout' | 'stderr', context?: ProcessOutputContext) => {
      // In-memory ring buffer (for live CLI tailing)
      // Accept durable capture before updating volatile views: a retry keeps
      // the same ID and must not duplicate the diagnostic ring.
      const publish = () => {
        for (const handler of this.appLogHandlers) handler(appName, line, context);
        handle.appendLog(line);
        if (stream === 'stderr') handle.appendStderr(line);
      };
      const accepted = this.ownerOptions.captureLog?.(appName, line, context);
      if (accepted) return accepted.then(publish);
      return publish();
    };
  }

  /**
   * Write the failure a child reported before it could start to the app's log
   * handlers, as one structured line.
   *
   * `error.childStack` is the stack from inside the child when it managed to
   * send one — for a module that throws on import that is the entire
   * diagnosis, and it exists nowhere else once the process is gone.
   */
  private persistChildFailure(appName: string, childName: string, error: Error): void {
    const childStack = (error as { childStack?: string }).childStack;
    const entry = JSON.stringify({
      level: 50,
      time: new Date().toISOString(),
      processName: qualifyChildName(appName, childName),
      event: 'process.start_failed',
      err: { message: error.message, ...(childStack ? { stack: childStack } : {}) },
      msg: `Process failed to start: ${error.message}`,
    });
    void this.ownerOptions.captureLog?.(appName, entry).catch(cause => {
      this.logger.error({ appName, cause }, 'Failed to persist child startup diagnostic');
    });
    for (const handler of this.appLogHandlers) {
      try {
        handler(appName, entry);
      } catch {
        // A log handler must not break failure reporting.
      }
    }
  }

  /**
   * Write a dead child's captured output to the app's log handlers.
   *
   * Emitted as pino-shaped JSON so it lands in the same file, at the same
   * level, as everything else that app ever logged — a reader tailing
   * `app.log` after a failed start finds the reason there rather than having
   * to know that this particular failure hides in a different place.
   */
  private persistChildOutput(
    appName: string,
    childName: string,
    output: string | undefined,
    stream: 'stdout' | 'stderr'
  ): void {
    if (!output) return;
    const time = new Date().toISOString();
    for (const line of output.split('\n')) {
      if (!line.trim()) continue;
      // Already-structured lines pass through untouched; the child may well
      // have got far enough to produce them.
      const entry = line.trimStart().startsWith('{')
        ? line
        : JSON.stringify({
            // stderr is not error. A boot script's own progress markers go
            // there, and a failing start emits a run of them — classifying
            // every one at 50 filled the log with errors that are nothing of
            // the sort, next to the single line that IS the failure. The
            // failure is reported at 50 by `persistChildFailure`; this is the
            // context around it, and `stream` keeps it greppable.
            level: stream === 'stderr' ? 40 : 30,
            time,
            processName: qualifyChildName(appName, childName),
            stream,
            msg: line,
          });
      for (const handler of this.appLogHandlers) {
        try {
          handler(appName, entry);
        } catch {
          // A log handler must not break failure reporting.
        }
      }
    }
  }

  /**
   * Subscribe to the WorkerHandle's `exit` event so the orchestrator
   * keeps the exit code / signal / "expected" flag past the
   * WorkerHandle's GC. Pre-fix the supervisor's `child:crash` event
   * fired with an Error but never surfaced the underlying
   * code/signal — operators had no way to tell SIGKILL from a
   * thrown TypeError. The captured info lands on
   * `handle.lastExit` and is surfaced by `omnitron inspect`.
   */
  private attachExitCapture(appName: string, childName: string, handle: AppHandle): void {
    const supervisor = handle.supervisor;
    if (!supervisor) return;

    const processId = supervisor.getChildProcessId(childName);
    if (!processId) return;

    const workerHandle = this.pm.getWorkerHandle(processId);
    if (!workerHandle?.onExit) return;

    workerHandle.onExit((info: { code: number | null; signal: NodeJS.Signals | null; expected: boolean }) => {
      // Preserve the supervisor's error message if `child:crash`
      // already fired before us. recordExit overwrites the synthetic
      // entry with the authoritative code/signal.
      const message = handle.lastExit?.message;
      handle.recordExit({
        code: info.code,
        signal: info.signal,
        expected: info.expected,
        ...(message !== undefined && { message }),
      });
      this.logger.debug(
        { app: appName, child: childName, code: info.code, signal: info.signal, expected: info.expected },
        'Captured worker exit context',
      );
    });
  }



  // ============================================================================
  // Private — Classic mode
  // ============================================================================

  private async stopChildProcess(handle: AppHandle, force: boolean, timeout: number): Promise<void> {
    const child = handle.childProcess;
    if (!child) return;
    const stopped = await killChildAndVerify(child, this.logger, { app: handle.name }, timeout,
      { force, processGroup: true });
    if (!stopped) throw new Error(`Application '${handle.name}' (pid ${child.pid}) did not confirm process-group exit`);
  }

  /**
   * Cancel a pending crash cool-down for `name`, if one is armed.
   * An explicit stop means "this app is going down now, stay down",
   * which the cool-down must not undo ten minutes later.
   */
  private clearCoolDown(name: string): void {
    const timer = this.coolDownTimers.get(name);
    if (timer) {
      clearTimeout(timer);
      this.coolDownTimers.delete(name);
    }
  }

  private async scheduleRecovery(
    entry: IEcosystemAppEntry,
    handle: AppHandle,
    config: IEcosystemConfig
  ): Promise<void> {
    // A replacement on the original slot must not be relaunched as an
    // ordinary unfenced application if a passive child fails.
    if (this.standby.has(handle)) return;
    const generation = this.stopGeneration;
    const revision = this.appStopIntents.get(entry.name)?.revision;
    const eligible = () => !this.stoppingApps && generation === this.stopGeneration &&
      revision === this.appStopIntents.get(entry.name)?.revision &&
      !this.appStopIntents.get(entry.name)?.stopped &&
      this.handles.get(entry.name) === handle &&
      (handle.status === 'crashed' || handle.status === 'errored');
    if (!eligible()) return;
    const policy = buildRestartPolicy(entry, config);
    const maxRestarts = policy.maxRestarts ?? 5;
    if (!policy.enabled) return;
    if (maxRestarts <= 0) {
      handle.status = 'crashed';
      this.emit('app:escalated', entry.name);
      return;
    }
    const window = handle.restartWindow ??= new RestartWindow();
    const recent = window.recent(policy.window);
    const exhausted = recent >= maxRestarts;
    if (exhausted) {
      handle.status = 'crashed';
      this.logger.error({ app: entry.name }, 'Max restarts exceeded');
      this.emit('app:escalated', entry.name);
      if (entry.restartPolicy?.afterExhaustion === 'manual') {
        this.clearCoolDown(entry.name);
        return;
      }
    }
    const delay = exhausted ? 10 * 60_000 : this.calculateBackoff(
      recent, policy.backoff ?? config.supervision.backoff,
    );
    this.logger.info({ app: entry.name, delay, attempt: exhausted ? 1 : recent + 1 }, 'Scheduling restart');
    this.clearCoolDown(entry.name);
    // Waiting must not occupy the lifecycle queue: a running queue head
    // cannot be preempted. Only the actual launch takes the queue slot.
    const timer = setTimeout(() => {
      this.coolDownTimers.delete(entry.name);
      if (!eligible()) return;
      void this.lifecycleQueue.enqueue(entry.name, 'crash-restart', async () => {
        // A stop can arrive after the timer fires but before this job runs.
        if (!eligible()) return;
        assertApplicationInstances(entry);
        if (exhausted) window.clear();
        window.record(policy.window);
        handle.status = 'stopped';
        await this.startAppInternal(entry, config);
      }).catch((err) => {
        if (err instanceof LifecyclePreempted) return;
        const message = (err as Error).message;
        this.logger.error({ app: entry.name, error: message }, 'Restart failed');
        void this.explainPortConflict(message).then((held) => {
          if (held) this.logger.error({ app: entry.name }, `Restart failed — ${held}`);
        });
      });
    }, delay);
    timer.unref?.();
    this.coolDownTimers.set(entry.name, timer);
  }

  private calculateBackoff(
    attempt: number,
    backoff: { type?: string; initial?: number; max?: number; factor?: number }
  ): number {
    // Delegate to the shared backoff library in titan-pm. Pre-fix the
    // inline impl here defaulted `initial=1000` while supervisor's
    // copy defaulted to 300 — same config produced 3.3× longer
    // delays in classic-mode than bootstrap-mode. Now both routes
    // run the same math.
    return computeBackoff(attempt + 1, backoff as Parameters<typeof computeBackoff>[1]);
  }

  /**
   * The live OS processes behind one topology entry.
   *
   * Single-instance entries run as supervisor children; entries with
   * `instances > 1` run in a pool the supervisor knows nothing about. Both
   * shapes are resolved here, in one place, because metrics sampling and
   * status reporting each used to resolve them separately — and disagreed.
   * The pool branch asserted `online` from `pool.size > 0` before looking at
   * a pid at all, so a worker whose process had exited still read as online
   * (observed live: two pool workers reporting `online` on pids that `kill
   * -0` said were gone).
   */
  private resolveTopologyPids(handle: AppHandle, topo: IProcessEntry): number[] {
    return this.resolveTopologyMembers(handle, topo).members.map((m) => m.pid);
  }

  /**
   * The live processes behind one topology entry, keyed by the PM process id
   * as well as the OS pid.
   *
   * The pid alone answers "is it alive"; the process id is what any question
   * ABOUT that process has to be asked with — `pm.getProcess(id)` carries the
   * spawn time, and the supervisor's restart counter is keyed by child name.
   * `resolveTopologyPids` used to discard both on the way out, which is why
   * the `omnitron list` DTO had nothing to report but the parent's numbers.
   */
  private resolveTopologyMembers(
    handle: AppHandle,
    topo: IProcessEntry
  ): { members: Array<{ processId: string; pid: number }>; childName: string | null } {
    const isPoolEntry = (topo.instances ?? 1) > 1;

    if (isPoolEntry) {
      const pool = handle.topologyPools.get(topo.name);
      if (!pool || pool.size === 0) return { members: [], childName: null };
      const members = pool
        .getWorkerIds()
        .map((processId) => ({ processId, pid: this.pm.getWorkerHandle(processId)?.pid }))
        .filter((m): m is { processId: string; pid: number } => typeof m.pid === 'number');
      return { members, childName: null };
    }

    const childNames = handle.supervisor?.getChildNames() ?? [];
    const childName = childNames.find((cn) => cn.includes(topo.name)) ?? topo.name;
    const processId = handle.supervisor?.getChildProcessId(childName);
    if (!processId) return { members: [], childName };
    const pid = this.pm.getWorkerHandle(processId)?.pid;
    return { members: typeof pid === 'number' ? [{ processId, pid }] : [], childName };
  }

  /**
   * Sample every process an app owns, and record the per-entry readings on
   * the handle on the way through.
   *
   * A bootstrap app is several OS processes, so "the memory this app uses"
   * is their sum. The periodic poller used to sample the single pid stored
   * on the handle — which for a multi-process app is whichever child was
   * registered last — and overwrite `lastMetrics` with it every five
   * seconds, while `getMetrics()` right beside it aggregated correctly and
   * wrote to the same field. The poller won on frequency, so the aggregate
   * was never what anyone saw: `acme/dev/main` reported 122 MB against 437 MB
   * actually resident across its three processes.
   *
   * ## Why `ps` and not the child's own report
   *
   * The aggregating path preferred the PM-level metrics a child reports over
   * its RPC channel, falling back to `ps`. Those two are not the same
   * quantities:
   *
   *   - `cpu` from the child is `(cpuUsage().user + .system) / 1e6` — CPU
   *     SECONDS CONSUMED SINCE START, a monotonically growing counter. `ps`
   *     `%cpu` is a percentage. The dashboard column is labelled `CPU %`,
   *     so an app running for a day would have read `86400`. Observed
   *     climbing live: 12.845 to 13.297 across twelve seconds of idling.
   *   - `memory` from the child is `memoryUsage().heapUsed` — the V8 heap.
   *     `ps` reports RSS, which is what "memory this app uses" means to
   *     whoever is sizing a host. Observed: 66 MB heap against 149 MB
   *     resident for the same process.
   *
   * Mixing them per-child, depending on which source answered first, gave a
   * column that was neither quantity. `ps` is asked for both figures here so
   * that every number under one label means one thing.
   */
  private metricSources(handle: AppHandle) {
    const topology = handle.topologyProcesses ?? [];
    const childNames = handle.supervisor?.getChildNames() ?? [];

    // Which pids belong to which topology entry. Everything is sampled in a
    // single `ps` call: sampling one child at a time would fork a process per
    // child per polling interval, and a monitor that costs more than what it
    // monitors is its own kind of defect.
    const pidsByEntry = new Map<string, number[]>();
    for (const topo of topology) {
      pidsByEntry.set(topo.name, this.resolveTopologyPids(handle, topo));
    }

    if (topology.length === 0) {
      // No declared topology: fall back to the supervisor's children, and
      // failing that to the handle's own pid.
      for (const childName of childNames) {
        const processId = handle.supervisor?.getChildProcessId(childName);
        const pid = processId ? this.pm.getWorkerHandle(processId)?.pid : undefined;
        if (typeof pid === 'number') pidsByEntry.set(childName, [pid]);
      }
      if (pidsByEntry.size === 0 && handle.pid) {
        pidsByEntry.set(handle.name, [handle.pid]);
      }
    }

    return { childNames, pidsByEntry };
  }

  private async sampleAppMetrics(
    handle: AppHandle,
    { childNames, pidsByEntry }: ReturnType<OrchestratorService['metricSources']>,
    batch: ReadonlyMap<number, ProcessSample>,
    current: () => boolean,
  ): Promise<IProcessMetrics> {

    let cpu = 0;
    let memory = 0;
    const sampled = new Map<string, { cpu: number; memory: number }>();

    for (const [name, pids] of pidsByEntry) {
      const sample = { cpu: 0, memory: 0 };
      for (const pid of pids) {
        const os = batch.get(pid);
        if (!os) continue;
        sample.cpu += os.cpu;
        sample.memory += os.memory;
      }
      sampled.set(name, sample);
      cpu += sample.cpu;
      memory += sample.memory;
    }

    // Traffic can only come from inside the child; `ps` knows nothing about
    // it. Its CPU and memory figures are deliberately NOT used — see the note
    // on this method. Only what a child reports as TRAFFIC is summed: the
    // `requests`/`errors` a child on an older runtime reports are the call
    // counters of its wrapper — the supervisor's own health and metrics
    // calls — and adding them up counted this daemon's questions as the
    // app's requests (`combineProcessTraffic`).
    const reports: Array<IProcessMetrics['traffic']> = [];
    for (const childName of childNames) {
      if (!current()) break;
      const reported = await handle.supervisor?.getChildMetrics(childName);
      reports.push(reported?.traffic);
    }
    const traffic = combineProcessTraffic(reports);

    // A sample that produced nothing for an app that HAS live processes is a
    // failed sample, not a measurement of zero — `ps` can time out under load,
    // and it did: an app was observed reporting 0 MB one second and 143 MB the
    // next. Overwriting the last known reading with zeros would put the exact
    // placeholder this method exists to remove back on the dashboard, so the
    // previous reading is kept instead.
    const pids = [...pidsByEntry.values()].flat();
    const sampledNothing = pids.length > 0 && !pids.some(pid => batch.has(pid));
    if (sampledNothing && handle.lastMetrics) {
      return handle.lastMetrics;
    }

    if (current()) handle.childMetrics = sampled;
    return traffic
      ? {
          cpu,
          memory,
          requests: traffic.requests,
          errors: traffic.serverErrors,
          traffic,
          ...(traffic.latency
            ? {
                latency: {
                  p50: traffic.latency.p50,
                  p75: traffic.latency.p75,
                  p90: traffic.latency.p90,
                  p95: traffic.latency.p95,
                  p99: traffic.latency.p99,
                  mean: traffic.latency.mean,
                },
              }
            : {}),
        }
      : { cpu, memory };
  }

  /**
   * Sample several processes in one `ps` call.
   *
   * Pids the OS no longer knows are simply absent from the result — an
   * omission the caller can see, unlike a zeroed reading it cannot tell
   * apart from an idle process.
   */
  private async sampleProcessMetricsBatch(pids: number[]): Promise<Map<number, { cpu: number; memory: number }>> {
    const out = new Map<number, { cpu: number; memory: number }>();
    const unique = [...new Set(pids)];
    if (unique.length === 0) return out;

    try {
      const psOutput = await new Promise<string>((resolve, reject) => {
        execFile('ps', ['-p', unique.join(','), '-o', 'pid=,rss=,%cpu='], { timeout: 5000 }, (err, stdout) => {
          // `ps` exits non-zero when NONE of the pids exist, but still
          // prints the ones that do — so stdout is worth reading either way.
          if (err && !stdout) reject(err);
          else resolve(stdout.trim());
        });
      });

      for (const [pid, sample] of parsePsBatch(psOutput)) out.set(pid, sample);
    } catch {
      // Leave the map empty: no reading is honest, a zero reading is not.
    }

    return out;
  }

  /** Snapshot all participating processes in one OS read. Reject stale results per application. */
  private async refreshMetrics(handles: AppHandle[], timer?: NodeJS.Timeout): Promise<void> {
    const plans = handles.map(handle => {
      const { releaseRevision, status, pid, supervisor, lastMetrics } = handle;
      const classicPid = handle.childProcess?.pid;
      const current = () =>
        (!timer || this.metricsTimer === timer) && this.handles.get(handle.name) === handle &&
        handle.status === status && handle.releaseRevision === releaseRevision && handle.pid === pid &&
        handle.supervisor === supervisor && handle.childProcess?.pid === classicPid && handle.lastMetrics === lastMetrics;
      const sources = handle.mode === 'bootstrap' ? this.metricSources(handle) : undefined;
      const pids = sources ? [...sources.pidsByEntry.values()].flat() : classicPid ? [classicPid] : [];
      return { handle, current, sources, pids, classicPid, lastMetrics };
    });
    if (!plans.length) return;
    const batch = await this.sampleProcessMetricsBatch(plans.flatMap(plan => plan.pids));
    for (const { handle, current, sources, classicPid, lastMetrics } of plans) {
      if (!current()) continue;
      try {
        if (sources) {
          const sample = await this.sampleAppMetrics(handle, sources, batch, current);
          if (current()) handle.lastMetrics = sample;
        } else if (classicPid) {
          const sample = batch.get(classicPid);
          if (sample) {
            handle.lastMetrics = { ...sample, requests: lastMetrics?.requests ?? 0, errors: lastMetrics?.errors ?? 0 };
          }
        }
      } catch (error) {
        if (!timer) throw error;
        this.logger.warn({ app: handle.name, kind: error instanceof Error ? error.name : 'unknown' },
          'Metrics polling failed for one application');
      }
    }
  }

  /**
   * Periodic CPU/memory sampling for every managed process.
   *
   * Idempotent: re-arming replaces the previous timer rather than stacking a
   * second one, so `setConfig` can call it on every config reload.
   */
  private startMetricsPolling(interval: number): void {
    if (this.metricsTimer) {
      clearInterval(this.metricsTimer);
      this.metricsTimer = null;
    }

    // A pass can outlast its period even with bounded individual reads.
    // Drop ticks while busy. A stopped timer must not publish into a later run.
    const timer = setInterval(async () => {
      if (this.metricsTimer !== timer || this.metricsPollRunning) return;
      this.metricsPollRunning = true;
      try {
        await this.refreshMetrics([...this.handles.values()].filter(handle => handle.status === 'online'), timer);
      } catch (error) {
        this.logger.warn({ kind: error instanceof Error ? error.name : 'unknown' }, 'Metrics snapshot failed');
      } finally {
        this.metricsPollRunning = false;
      }
    }, interval);
    this.metricsTimer = timer;
    timer.unref();
  }

  // ============================================================================
  // Private — Utilities
  // ============================================================================

  private toProcessInfo(handle: AppHandle): ProcessInfoDto {
    // Ghost-online guard. The in-memory `handle.status` reflects the
    // last event the supervisor observed. If a child died between
    // the last sweep and now (kill -9 by an operator, OOM kill,
    // container restart) the handle still claims 'online' until the
    // next event lands. A cheap signal-0 verification at DTO-mapping
    // time keeps `omnitron list` honest: when the OS reports the pid
    // is gone, surface 'crashed' instead of lying to the operator.
    // `isAlive` covers EPERM as alive (correct — process exists, we
    // just can't signal it).
    let status = handle.status;
    if (status === 'online' && handle.pid != null && !isAlive(handle.pid)) {
      status = 'crashed';
    }

    const info: ProcessInfoDto = {
      name: handle.name,
      generation: handle.generation,
      pid: handle.pid,
      status,
      cpu: handle.cpu,
      memory: handle.memory,
      uptime: handle.uptime,
      restarts: handle.restarts,
      instances: handle.instanceCount,
      port: handle.port,
      mode: handle.mode,
      release: handle.release,
      critical: handle.entry.critical ?? false,
    };

    // Include sub-process topology if present
    if (handle.topologyProcesses && handle.topologyProcesses.length > 0 && handle.supervisor) {
      info.processes = [];
      for (const topo of handle.topologyProcesses) {
        const isPoolEntry = (topo.instances ?? 1) > 1;

        // The same ghost-online guard the parent gets a few lines above.
        // Without it the pool branch reported `online` from the pool's own
        // bookkeeping, never checking whether the pid it printed alongside
        // still existed.
        const { members, childName } = this.resolveTopologyMembers(handle, topo);
        const alive = members.filter((m) => isAlive(m.pid));
        const declaredInstances = topo.instances ?? 1;
        const liveInstances = isPoolEntry
          ? (handle.topologyPools.get(topo.name)?.size ?? 0)
          : alive.length;
        const chosen = alive[0] ?? members[0];
        const childPid = chosen?.pid ?? null;
        const childStatus: AppStatus =
          alive.length > 0 ? 'online' : members.length > 0 ? 'crashed' : 'stopped';

        // The row prints one pid, so the row's clock is that pid's clock.
        // `startTime` is written when the process id is registered and a
        // restart registers a new one, so it moves when the process does.
        // (`IProcessInfo.restartCount` does NOT: it is assigned 0 there and
        // incremented nowhere. The supervisor keeps the real count, by child
        // name — reading the field instead would have replaced a wrong
        // constant with a wrong lookup.)
        const chosenInfo = chosen ? this.pm.getProcess(chosen.processId) : undefined;
        const childUptime =
          typeof chosenInfo?.startTime === 'number' && chosenInfo.startTime > 0
            ? Math.max(0, Date.now() - chosenInfo.startTime)
            : 0;

        // A pool is not a supervisor child and nothing counts its restarts.
        // `null` says so; `0` would be absence written as a value from the
        // domain, leaving "never restarted" and "not tracked" identical.
        const childRestarts =
          isPoolEntry || !childName ? null : (handle.supervisor?.getRestartCount(childName) ?? null);

        // Derive process type from declarations for backward-compatible DTO
        const derivedType: 'server' | 'worker' | 'scheduler' | 'custom' =
          topo.transports ? 'server' : isPoolEntry ? 'worker' : 'custom';

        const sample = handle.childMetrics.get(topo.name);

        info.processes.push({
          name: topo.name,
          type: derivedType,
          pid: childPid,
          status: childStatus,
          cpu: sample?.cpu ?? 0,
          memory: sample?.memory ?? 0,
          uptime: childUptime,
          restarts: childRestarts,
          instances: liveInstances,
          declaredInstances,
        });
      }
    }

    return info;
  }

  private persistState(): void {
    try {
      this.stateStore.save({
        version: CLI_VERSION,
        updatedAt: Date.now(),
        apps: Array.from(this.handles.values()).map(
          (h): PersistedAppState => ({
            name: h.name,
            pid: h.pid,
            status: h.status,
            mode: h.mode,
            startedAt: h.startedAt,
            restarts: h.restarts,
            port: h.port,
          })
        ),
      });
    } catch (err) {
      this.logger.warn({ error: (err as Error).message }, 'Failed to persist state');
    }
  }
}

type PersistedAppState = import('../daemon/state-store.js').PersistedAppState;
