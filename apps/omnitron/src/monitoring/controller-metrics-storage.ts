import type { Kysely } from 'kysely';
import { PostgresMetricsStorage, type MetricSample, type MetricsDatabase } from '@omnitron-dev/titan-metrics';
import type { StorageRootPolicy } from '../config/storage-roots.js';
import { hostVolume, observationLifetime } from '../infrastructure/storage-observation.js';
import { storageMargin } from '../shared/runtime-space.js';

const minute = 60_000;
const processGauges = new Set(['cpu_percent', 'heap_used_bytes', 'heap_total_bytes', 'rss_bytes', 'external_bytes', 'uptime_seconds']);
const appGauges = new Set(['cpu_percent', 'memory_bytes', 'latency_p50_ms', 'latency_p95_ms', 'latency_p99_ms']);
const stateGauges = new Set(['app_status', 'app_restarts', 'app_instances', 'requests_total', 'errors_5xx_total', 'errors_4xx_total']);

interface Reading { sample: MetricSample; archived: number; missed: boolean }

/** Guard new transactions independently of retention. Live readings continue
 * at the original cadence even when history has to sample less frequently. */
export class ControllerMetricsStorage<DB extends MetricsDatabase> extends PostgresMetricsStorage<DB> {
  private readonly latest = new Map<string, Reading>();
  private limited = true;

  constructor(
    db: Kysely<DB>,
    private readonly roots: () => StorageRootPolicy | undefined,
    private readonly reserved: (startedAt: number) => number,
    private readonly measure: typeof hostVolume = hostVolume,
  ) { super(db); }

  /** Only the daemon poll and the child process sampler have these shapes.
   * Preserve transitions, traffic deltas, explicit identities and RPC events. */
  archiveObservation(sample: MetricSample, hasRoom: boolean): boolean {
    const { name, labels, timestamp } = sample;
    const app = labels['app'];
    const width = Object.keys(labels).length;
    const process = width === 2 && labels['source'] === 'daemon' && processGauges.has(name);
    const state = width === 1 && stateGauges.has(name);
    if (!app || (!process && !state && !(width === 1 && appGauges.has(name)))) return true;
    const key = JSON.stringify([app, name, labels['source']]);
    const prior = this.latest.get(key);
    if (prior && timestamp <= prior.sample.timestamp) return true;
    const include = !this.limited || !prior || prior.missed || timestamp - prior.archived >= minute ||
      (state && sample.value !== prior.sample.value) || (name === 'uptime_seconds' && sample.value < prior.sample.value);
    this.latest.delete(key);
    this.latest.set(key, {
      sample, archived: include && hasRoom ? timestamp : prior?.archived ?? 0, missed: include && !hasRoom,
    });
    if (this.latest.size > 10_000) this.latest.delete(this.latest.keys().next().value!);
    return include;
  }

  protected override *liveObservations() {
    for (const { sample } of this.latest.values()) yield sample;
  }

  override async evictApp(app: string): Promise<void> {
    await super.evictApp(app);
    for (const [key, entry] of this.latest) if (entry.sample.labels['app'] === app) this.latest.delete(key);
  }

  protected override async trackWrite(operation: () => Promise<void>): Promise<void> {
    // No timer or Engine probes. Recheck both pinned paths just before handing
    // off a write. Reservations include growth still invisible to statfs.
    const policy = this.roots();
    const { vm, backing } = policy?.roots ?? {};
    if (!policy || policy.mode !== 'virtual' || !vm || !backing) throw Error('Metrics storage roots unavailable');
    const start = Date.now();
    const readings = await Promise.all([this.measure('vm', vm), this.measure('backing', backing)]).catch(() => {
      this.limited = true;
      throw Error('Metrics storage roots unavailable');
    });
    const now = Date.now();
    if (this.roots()?.digest !== policy.digest || now < start || now - start >= observationLifetime ||
        readings.some(r => !(Date.parse(r.observedAt) >= start && Date.parse(r.observedAt) <= now)))
      throw Error('Metrics storage roots changed or expired');
    const debt = this.reserved(start);
    const headroom = Math.min(...readings.map(reading => {
      const { marginBytes, reserveBytes } = storageMargin([reading])!;
      return (marginBytes - debt) / reserveBytes;
    }));
    // Preserve an additional sixteenth of the host reserve for SQL pages,
    // index splits and WAL already in flight. This is a watermark, not a
    // claim that logical sample bytes predict physical PostgreSQL growth.
    if (!Number.isSafeInteger(debt) || debt < 0 || !(headroom > 1 / 16)) {
      this.limited = true;
      throw Error('Metrics write deferred to protect storage reserve');
    }
    // One reserve of hysteresis prevents oscillation on shared virtual disks.
    this.limited = headroom < (this.limited ? 3 : 2);
    return super.trackWrite(operation);
  }
}
