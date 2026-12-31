/**
 * AppHandle — Runtime handle for a managed application process
 *
 * Stores the PM supervisor (bootstrap mode) or raw ChildProcess (classic mode)
 * along with app-level metadata.
 */

import { randomUUID } from 'node:crypto';
import { RestartWindow } from '@omnitron-dev/titan-pm';
import type { ChildProcess } from 'node:child_process';
import type { IProcessMetrics, IHealthStatus, IProcessPool } from '@omnitron-dev/titan-pm';
import type { ProcessSupervisor } from '@omnitron-dev/titan-pm';
import type { AppStatus, IEcosystemAppEntry, IProcessEntry, RuntimeReleaseEvidence } from '../config/types.js';
import type { ApplicationTopology } from './application-topology.js';
import type { BootstrapMetadata } from '../project/bootstrap-metadata.js';

/**
 * Last-known exit context retained on the AppHandle after a child
 * dies. Pre-fix nothing about a crashed app was preserved past the
 * `IWorkerExitInfo` event emission — operators saw "errored" + PID=null
 * with zero hint at WHY. This struct fills the gap so `omnitron inspect`
 * + `omnitron logs --file` can answer the question.
 */
export interface LastExitInfo {
  /** ISO timestamp of the exit. */
  atIso: string;
  /** Process exit code (null when killed by signal). */
  code: number | null;
  /** Signal name (e.g. 'SIGKILL', 'SIGSEGV') when applicable. */
  signal: string | null;
  /** True for deliberate `terminate()` calls, false for crashes. */
  expected: boolean;
  /**
   * Last N (default 80) lines of stderr captured before the child
   * exited. The single most useful diagnostic — pre-fix this was
   * collected during `waitForReady` but discarded once the app
   * went online, and never written to disk.
   */
  stderrTail: string[];
  /**
   * Human-readable summary the supervisor produced for the
   * `child:crash` event (typically the underlying Error message).
   */
  message?: string;
}

export class AppHandle {
  public readonly generation = randomUUID();
  /** Captured for this launch; changing the next-start definition never rewrites it. */
  public release: RuntimeReleaseEvidence = { state: 'unreported', reason: 'No verified release receipt was captured for this launch.' };

  /** Monotonic even while unreported: late asynchronous checks cannot bless an
   * intervening membership change, including a change back to the same IDs. */
  public releaseRevision = 0;

  invalidateRelease(): void {
    this.releaseRevision++;
    if (this.release.state === 'confirmed') this.release = { state: 'unreported', releaseId: this.release.releaseId,
      reason: 'Application process membership changed; verification of the current membership is pending.' };
  }
  public bootstrapMetadata: BootstrapMetadata | null = null;
  public pid: number | null = null;
  public status: AppStatus = 'stopped';
  public startedAt: number = 0;
  public restarts: number = 0;
  /**
   * HTTP port the app listens on, or null when it has no HTTP transport.
   *
   * Derived from the topology rather than reported by the child: the port is
   * declared in `transports.http.port` and is known to the daemon before the
   * process even starts, so asking the child for it would add a round trip to
   * learn something already in hand.
   *
   * This used to be a field nothing ever assigned. `BootstrapProcess` computed
   * the value and exposed `getPort()`, but no caller existed — so `omnitron
   * list`, `status`, and the console's app cards all reported `port: null`
   * for apps that were serving traffic. Six apps on ports 3001-3006 showed as
   * portless.
   */
  get port(): number | null {
    const http = this.topologyProcesses?.find((p) => p.transports?.http)?.transports?.http;
    return typeof http?.port === 'number' ? http.port : null;
  }
  public lastMetrics: IProcessMetrics | null = null;

  /**
   * Last OS sample per topology entry name.
   *
   * Sub-process CPU and memory used to be reported as literal `0` even
   * though the pid was in hand — a placeholder indistinguishable from a
   * measurement, which is the same defect that made the app table show
   * 0% CPU for processes holding 105 MB.
   */
  public childMetrics: Map<string, { cpu: number; memory: number }> = new Map();

  public lastHealth: IHealthStatus | null = null;
  /** Identity of this classic launch, also propagated to its heartbeat writer. */
  public healthRunId: string | undefined;

  /** PM supervisor managing this app's processes (bootstrap mode) */
  public supervisor: ProcessSupervisor | null = null;

  /** The raw child_process.ChildProcess (classic mode only) */
  public childProcess: ChildProcess | null = null;

  /** Instance count for scaling */
  public instanceCount: number = 1;

  /** Native Netron listener and services owned by this application launch. */
  public topology: ApplicationTopology | null = null;

  /**
   * The app's own `logger.level`, read from its `config/default.json`.
   *
   * A child process builds its logger from `spawnOptions.logLevel`, which
   * defaulted to `info` with nothing setting it — so an app configured at
   * `error` still had every worker's netron logging at info. Measured on the
   * stand: 13 lines on a boot, all `module=netron`, all from children, and
   * zero from the app itself. The app knows its level; its children should
   * start there.
   */
  public appLogLevel: ('fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent') | undefined;

  /** Process topology entries from defineSystem() */
  public topologyProcesses: IProcessEntry[] | null = null;

  /**
   * Pool refs keyed by topology entry `name` (only for entries with
   * `instances > 1` — single-instance topology runs as a supervisor
   * child instead). Populated when the pool is created in
   * `OrchestratorService.startBootstrapApp`; consumed by `getInfo()`
   * so per-pool status reflects actual worker count instead of
   * defaulting to 'stopped' (supervisor knows nothing about pool
   * workers, so without this map the orchestrator would always
   * report pool-managed topology entries as stopped even when they
   * have N live workers).
   */
  public topologyPools: Map<string, IProcessPool<unknown>> = new Map();

  /** Stdout/stderr log buffer (ring buffer) */
  private logBuffer: string[] = [];
  private readonly maxLogLines = 1000;

  /**
   * Stderr-only ring buffer. Kept distinct from `logBuffer` so a
   * crash diagnosis is not drowned in stdout noise. Snapshotted
   * into `lastExit.stderrTail` on death.
   */
  private stderrRing: string[] = [];
  private readonly maxStderrLines = 80;

  /**
   * What happened the last time this app died. `null` between
   * a successful start and the next exit. Set by `recordExit()`.
   */
  public lastExit: LastExitInfo | null = null;

  /** Sliding recovery budget; lifetime restarts remain a separate diagnostic. */
  public restartWindow = new RestartWindow();

  private definition: IEcosystemAppEntry;

  constructor(
    entry: IEcosystemAppEntry,
    public readonly mode: 'classic' | 'bootstrap'
  ) {
    this.definition = entry;
  }

  /**
   * The definition this app is started with — and, after `redefine`, the one
   * its NEXT start uses. A running process keeps the environment it was
   * started with; `restartAppNow` starts from this.
   */
  get entry(): IEcosystemAppEntry {
    return this.definition;
  }

  /** Redefinition revokes lifecycle work admitted against an earlier definition,
   * even when an operator later restores the same entry object. */
  private nextDefinitionRevision = 0;
  get definitionRevision(): number {
    return this.nextDefinitionRevision;
  }

  /**
   * Take a new definition for the next start.
   *
   * The handle captured its entry once, at the first start, and every restart
   * reused it — so a deployment that rewrote an app's environment and then
   * restarted it restarted it on the old one. Measured on sample/test,
   * 2026-09-23: payments came back pointed at the chain's old address after a
   * deployment had written the new one to the node.
   *
   * Refused for another name: a handle is keyed by its app's name, and a
   * definition that renames it would orphan the key.
   */
  redefine(entry: IEcosystemAppEntry): void {
    if (entry.name !== this.definition.name) {
      throw new Error(`A definition for '${entry.name}' cannot redefine '${this.definition.name}'`);
    }
    this.definition = entry;
    this.nextDefinitionRevision++;
  }

  get name(): string {
    return this.entry.name;
  }

  get uptime(): number {
    if (this.status !== 'online' || !this.startedAt) return 0;
    return Date.now() - this.startedAt;
  }

  get cpu(): number {
    return this.lastMetrics?.cpu ?? 0;
  }

  get memory(): number {
    return this.lastMetrics?.memory ?? 0;
  }

  appendLog(line: string): void {
    this.logBuffer.push(line);
    if (this.logBuffer.length > this.maxLogLines) {
      this.logBuffer.shift();
    }
  }

  /**
   * Append a stderr line into the crash-diagnosis ring. Cheap +
   * bounded — the orchestrator's log-capture hook calls this for
   * every line tagged `stream='stderr'` regardless of how the app
   * is faring.
   */
  appendStderr(line: string): void {
    this.stderrRing.push(line);
    if (this.stderrRing.length > this.maxStderrLines) {
      this.stderrRing.shift();
    }
  }

  getLogs(lines?: number): string[] {
    if (!lines) return [...this.logBuffer];
    return this.logBuffer.slice(-lines);
  }

  /**
   * Snapshot the current stderr tail and persist it alongside the
   * exit metadata. Called from the orchestrator's exit hook so the
   * info survives past the WorkerHandle being GC'd.
   */
  recordExit(info: {
    code: number | null;
    signal: NodeJS.Signals | string | null;
    expected: boolean;
    message?: string;
  }): void {
    this.lastExit = {
      atIso: new Date().toISOString(),
      code: info.code,
      signal: info.signal === null ? null : String(info.signal),
      expected: info.expected,
      stderrTail: [...this.stderrRing],
      ...(info.message !== undefined && { message: info.message }),
    };
  }

  /** Drop the lastExit context — called once the app comes back online. */
  clearLastExit(): void {
    this.lastExit = null;
    this.stderrRing = [];
  }

  markStarting(): void {
    this.status = 'starting';
    this.startedAt = Date.now();
  }

  markOnline(pid: number): void {
    this.status = 'online';
    this.pid = pid;
  }

  /**
   * The supervisor children a bootstrap app runs, and which of them is its
   * server — the one process with a transport.
   *
   * A bootstrap app used to take every child's start as its own: each
   * `child:started` called `markOnline(childPid)`, so the app was `online`
   * from its FIRST child, and its pid was that of its LAST. Measured on
   * sample/dev/main: pid 58130, the notification-worker, while port 3001 was
   * held by the http process, 57952 — four of six apps the same way. That
   * pid is what `list` prints, what the console calls «the app's PID», what
   * `inspect` measured (181.9 MB of the app's 661.8 MB), and what the ghost
   * check asks the OS about — so an app whose http process died stayed
   * `online` for as long as its notification-worker lived. And `inspect`
   * answered `online` at 08:49:0x with two of three processes up; «App
   * started» came at 08:49:09.691Z.
   *
   * `serverChild` is `null` for an app with no server process, and then the
   * app has no pid: no single process answers for it.
   */
  private declaredChildren: readonly string[] = [];
  private serverChild: string | null = null;
  private readonly startedChildren = new Set<string>();
  private startupPending = false;
  /** Stop intent interrupts the owner before it can grant external work. */
  cancelActivation?: () => void;

  /** Process readiness alone cannot admit an unfinished topology. */
  deferStartup(): void { this.startupPending = true; }

  finishStartup(): boolean {
    this.startupPending = false;
    return this.updateOnline();
  }

  declareChildren(children: readonly string[], serverChild: string | null): void {
    this.declaredChildren = Object.freeze([...children]);
    this.serverChild = serverChild;
    this.startedChildren.clear();
    this.pid = null;
  }

  /** Rolling replacement follows the launch declaration, even after a child exits. */
  get supervisedChildren(): readonly string[] {
    return this.declaredChildren;
  }

  /**
   * One declared child is up. The server child's pid becomes the app's.
   *
   * Returns whether the app is now whole — every declared child started —
   * which is the only state in which it is `online`. Until then it stays
   * where it was (`starting` during a boot, `crashed` while a sibling is
   * still down), because a partial app is not an online one.
   */
  childStarted(child: string, pid: number | null): boolean {
    if (this.startedChildren.has(child)) this.invalidateRelease();
    this.startedChildren.add(child);
    if (child === this.serverChild) this.pid = pid;
    return this.updateOnline();
  }

  private updateOnline(): boolean {
    if (this.startupPending || this.status === 'stopping' || this.status === 'stopped') return false;
    if (!this.declaredChildren.every((name) => this.startedChildren.has(name))) return false;
    this.status = 'online';
    return true;
  }

  /**
   * One declared child is down — crashed, or stopped. The app is no longer
   * whole, and if it was the server, the app has no pid until it is back:
   * holding the dead one would let the liveness check vouch for nothing.
   */
  childGone(child: string): void {
    this.invalidateRelease();
    // A planned drain also removes readiness, without charging a crash.
    if (this.startedChildren.delete(child) && this.status === 'online' && this.declaredChildren.includes(child)) {
      this.status = 'crashed';
    }
    if (child === this.serverChild) this.pid = null;
  }

  markStopping(): void {
    this.status = 'stopping';
  }

  markStopped(): void {
    this.status = 'stopped';
    this.pid = null;
    this.childProcess = null;
    this.supervisor = null;
  }

  markErrored(): void {
    this.status = 'errored';
  }

  markCrashed(): void {
    this.status = 'crashed';
    this.restarts++;
  }
}
