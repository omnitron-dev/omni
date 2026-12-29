/**
 * Titan Metrics — Process Metrics Collector
 *
 * Periodically pulls metrics from the current process and PM-supervised children.
 * Records samples into MetricsRegistry and a storage buffer.
 *
 * @module titan-metrics
 */

import type { IMetricsCollectionConfig, MetricSample } from './types.js';
import type { MetricsRegistry } from './registry.js';

// ---------------------------------------------------------------------------
// CPU delta tracker
// ---------------------------------------------------------------------------

interface CpuSnapshot {
  user: number;
  system: number;
  hrtime: [number, number];
}

function cpuPercentage(prev: CpuSnapshot, curr: CpuSnapshot): number {
  const elapsedUser = curr.user - prev.user;
  const elapsedSystem = curr.system - prev.system;
  const elapsedCpu = (elapsedUser + elapsedSystem) / 1e6; // µs → seconds
  const elapsedWall =
    (curr.hrtime[0] - prev.hrtime[0]) + (curr.hrtime[1] - prev.hrtime[1]) / 1e9;
  if (elapsedWall <= 0) return 0;
  return Math.min((elapsedCpu / elapsedWall) * 100, 100);
}

// ---------------------------------------------------------------------------
// Orchestrator metrics shape (loose type to avoid hard dep on omnitron)
// ---------------------------------------------------------------------------

interface ChildMetrics {
  app: string;
  pid?: number;
  cpu?: number;
  memory?: number;
  requests?: number;
  errors?: number;
  status?: string;
  uptime?: number;
}

interface OrchestratorLike {
  getMetrics?(): Promise<ChildMetrics[]>;
  /** Drain pre-built MetricSample[] from child processes (push-via-pull pattern) */
  drainChildSamples?(): Promise<Array<{ app: string; samples: MetricSample[] }>>;
}

type ChildSnapshot = Pick<ChildMetrics, 'cpu' | 'memory' | 'requests' | 'errors' | 'uptime'> & {
  instances: number;
  online: number;
  reportedStatus: boolean;
};

/** One row per process, one aggregate per application per poll. No PID history. */
function childSnapshots(children: ChildMetrics[]): Map<string, ChildSnapshot> {
  const apps = new Map<string, ChildSnapshot>();
  for (const child of children) {
    let app = apps.get(child.app);
    if (!app) {
      app = { instances: 0, online: 0, reportedStatus: false };
      apps.set(child.app, app);
    }
    app.instances++;
    for (const key of ['cpu', 'memory', 'requests', 'errors'] as const) {
      const value = child[key];
      if (value != null && Number.isFinite(value)) app[key] = (app[key] ?? 0) + value;
    }
    if (child.uptime != null && Number.isFinite(child.uptime)) {
      app.uptime = Math.min(app.uptime ?? child.uptime, child.uptime);
    }
    if (child.status) app.reportedStatus = true;
    if (child.status === 'online') app.online++;
  }
  return apps;
}

// ---------------------------------------------------------------------------
// MetricsCollector
// ---------------------------------------------------------------------------

/**
 * Maximum number of samples the collector's drain buffer is allowed to
 * hold before the OLDEST samples are dropped (T#70).
 *
 * Sized for the worst plausible interval between drains: the
 * MetricsService flushes every 5 s by default, the collector ticks every
 * 5 s, and each tick produces O(modules × metrics) samples. 50k entries
 * is several minutes of moderate-traffic buffer headroom — enough to
 * survive a paused MetricsService.flush() (PG outage, GC pause) without
 * letting an unbounded list OOM the daemon.
 */
const COLLECTOR_BUFFER_CAP = 50_000;

interface CollectionRun {
  issued: number;
  published: number;
}

export class MetricsCollector {
  private timer: ReturnType<typeof setInterval> | null = null;
  private run: CollectionRun | null = null;
  private prevCpu: CpuSnapshot | null = null;
  /**
   * Drain buffer, used as a ring once it reaches `COLLECTOR_BUFFER_CAP`.
   *
   * It grows by `push` until it is full; after that every write lands on
   * `ringHead` — the oldest slot — and the head advances. Nothing is ever
   * shifted, so a record costs the same whether the buffer is empty or full.
   */
  private buffer: MetricSample[] = [];
  /** Index of the oldest sample. Meaningful only once `ringFull` is set. */
  private ringHead = 0;
  /** The buffer has reached the cap and writes now overwrite. */
  private ringFull = false;
  /** Cumulative count of samples dropped due to buffer pressure. */
  private droppedSamples = 0;

  constructor(
    private readonly registry: MetricsRegistry,
    private readonly appName: string,
    private readonly config: Required<IMetricsCollectionConfig>,
    private readonly orchestrator: OrchestratorLike | null,
  ) {}

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  start(): void {
    if (!this.config.enabled || this.run) return;
    const run = { issued: 0, published: 0 };
    this.run = run;
    // Initial snapshot for CPU delta
    const usage = process.cpuUsage();
    this.prevCpu = { user: usage.user, system: usage.system, hrtime: process.hrtime() };
    this.timer = setInterval(() => void this.collect(run), this.config.interval);
    // Ensure timer doesn't prevent exit
    if (this.timer && typeof this.timer === 'object' && 'unref' in this.timer) {
      this.timer.unref();
    }
    void this.collect(run);
  }

  stop(): void {
    this.run = null;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Drain buffered samples, oldest first (empties the buffer). */
  drain(): MetricSample[] {
    if (!this.ringFull) return this.buffer.splice(0);
    // Reading starts at the oldest slot and wraps once.
    const out = this.buffer.slice(this.ringHead).concat(this.buffer.slice(0, this.ringHead));
    this.buffer = [];
    this.ringHead = 0;
    this.ringFull = false;
    return out;
  }

  /** Record an external metric sample into the drain buffer + registry. */
  record(sample: MetricSample): void {
    this.push(sample);
  }

  // -------------------------------------------------------------------------
  // Collection
  // -------------------------------------------------------------------------

  private async collect(run: CollectionRun): Promise<void> {
    if (run !== this.run) return;
    const poll = ++run.issued;
    const now = Date.now();

    if (this.config.process) {
      this.collectProcessMetrics(now);
    }
    if (this.config.system && this.orchestrator?.getMetrics) {
      await this.collectChildMetrics(now, run, poll);
      if (run !== this.run || poll < run.published) return;
    }
    // Drain pre-built MetricSample[] from children (push-via-pull pattern)
    if (this.config.system && this.orchestrator?.drainChildSamples) {
      await this.collectChildSamples(run);
    }
  }

  // -------------------------------------------------------------------------
  // Daemon self-metrics
  // -------------------------------------------------------------------------

  private collectProcessMetrics(now: number): void {
    const labels = { app: this.appName, source: 'daemon' };

    // Memory
    const mem = process.memoryUsage();
    this.push({ name: 'heap_used_bytes', value: mem.heapUsed, timestamp: now, labels });
    this.push({ name: 'heap_total_bytes', value: mem.heapTotal, timestamp: now, labels });
    this.push({ name: 'rss_bytes', value: mem.rss, timestamp: now, labels });
    this.push({ name: 'external_bytes', value: mem.external, timestamp: now, labels });

    // CPU
    const usage = process.cpuUsage();
    const curr: CpuSnapshot = { user: usage.user, system: usage.system, hrtime: process.hrtime() };
    if (this.prevCpu) {
      const pct = cpuPercentage(this.prevCpu, curr);
      this.push({ name: 'cpu_percent', value: pct, timestamp: now, labels });
    }
    this.prevCpu = curr;

    // Event loop lag (rough estimate via setTimeout drift)
    // We don't measure here — that would require a separate timer. Instead the service
    // can call registry.gauge() from outside if it sets up an event-loop lag probe.

    // Uptime
    this.push({ name: 'uptime_seconds', value: process.uptime(), timestamp: now, labels });
  }

  // -------------------------------------------------------------------------
  // Child process metrics (via orchestrator)
  // -------------------------------------------------------------------------

  private async collectChildMetrics(now: number, run: CollectionRun, poll: number): Promise<void> {
    if (!this.orchestrator?.getMetrics) return;
    try {
      const children = await this.orchestrator.getMetrics();
      // Compare with the last published poll. A slow provider can have a
      // newer request in flight on every tick, even when replies are ordered.
      if (run !== this.run || poll < run.published) return;
      const apps = childSnapshots(children);
      run.published = poll;
      for (const [app, child] of apps) {
        const labels = { app, source: 'child' };
        this.push({ name: 'app_instances', value: child.instances, timestamp: now, labels });
        if (child.cpu != null) {
          this.push({ name: 'cpu_percent', value: child.cpu, timestamp: now, labels });
        }
        if (child.memory != null) {
          this.push({ name: 'memory_bytes', value: child.memory, timestamp: now, labels });
        }
        if (child.requests != null) {
          this.push({ name: 'rpc_requests_total', value: child.requests, timestamp: now, labels }, true);
        }
        if (child.errors != null) {
          this.push({ name: 'rpc_errors_total', value: child.errors, timestamp: now, labels }, true);
        }
        if (child.reportedStatus) {
          this.push({ name: 'app_status', value: child.online === child.instances ? 1 : 0, timestamp: now, labels });
        }
        if (child.uptime != null) {
          this.push({ name: 'uptime_seconds', value: child.uptime, timestamp: now, labels });
        }
      }
    } catch (error) {
      // T#70: surface the failure via stderr. Pre-T#70 this catch
      // had an empty body, which swallowed every failure mode —
      // including programming errors (TypeError, missing fields)
      // that would have made any reasonable collector loop
      // visibly stop emitting metrics. Operators saw blank panels
      // with no signal in logs. Best-effort stderr keeps the
      // collector loop running (a single tick failure is
      // recoverable) while making the symptom visible to anyone
      // tailing the daemon.
       
      console.error('[MetricsCollector] orchestrator.getMetrics() failed:',
        error instanceof Error ? error.message : String(error));
    }
  }

  // -------------------------------------------------------------------------
  // Child samples (push-via-pull — rich MetricSample[] from children)
  // -------------------------------------------------------------------------

  private async collectChildSamples(run: CollectionRun): Promise<void> {
    if (!this.orchestrator?.drainChildSamples) return;
    try {
      const batches = await this.orchestrator.drainChildSamples();
      // Drained batches carry independent deltas. Keep every batch from this
      // run even if another poll finished first.
      if (run !== this.run) return;
      for (const batch of batches) {
        for (const sample of batch.samples) {
          this.push(sample);
        }
      }
    } catch (error) {
      // T#70: stderr report (same rationale as `collectChildMetrics`).
       
      console.error('[MetricsCollector] orchestrator.drainChildSamples() failed:',
        error instanceof Error ? error.message : String(error));
    }
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private push(sample: MetricSample, absoluteCounter = false): void {
    if (absoluteCounter) this.registry.setCounter(sample.name, sample.labels, sample.value);
    else this.registry.record(sample);

    // T#70: bound the buffer. If MetricsService.flush() stalls (storage
    // outage, GC pause, slow sync to master), collector ticks keep
    // appending until either the flusher catches up or — pre-T#70 — the
    // process runs out of heap. The drop-oldest policy preserves the
    // most recent observations (which dashboards actually render).
    // The registry bounds live series independently of this buffer.
    //
    // The eviction is a ring, not a shift. The first form of this cap was
    //
    //     this.buffer.push(sample);
    //     if (this.buffer.length > CAP) this.buffer.splice(0, overflow);
    //
    // with `overflow` equal to 1 on every call, because pushes arrive one at
    // a time — so each record past the cap moved all 50,000 remaining
    // elements down by one. Measured at 132µs per record, against well under
    // a microsecond below the cap. That cost arrives at the worst possible
    // moment: the cap engages precisely when the flusher has stalled, so the
    // protection against a stalled flusher became a stall of its own, on the
    // hot path every module records through.
    if (!this.ringFull) {
      this.buffer.push(sample);
      if (this.buffer.length >= COLLECTOR_BUFFER_CAP) {
        this.ringFull = true;
        this.ringHead = 0;
      }
      return;
    }
    this.buffer[this.ringHead] = sample;
    this.ringHead = this.ringHead + 1 === COLLECTOR_BUFFER_CAP ? 0 : this.ringHead + 1;
    this.droppedSamples += 1;
  }

  /**
   * Diagnostic counter — total samples dropped since startup due to
   * `COLLECTOR_BUFFER_CAP` pressure. Surfaced via metrics-bridge so
   * dashboards can flag a stalled flusher.
   */
  get totalDropped(): number {
    return this.droppedSamples;
  }
}
