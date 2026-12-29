/**
 * Titan Metrics — In-Memory Metric Registry
 *
 * Pure TypeScript metrics store with a single write-recency index.
 * Supports counters, gauges, and histograms with label sets.
 *
 * @module titan-metrics
 */

import { LRUCache } from '@omnitron-dev/titan/utils';
import type {
  MetricType,
  MetricDefinition,
  MetricSample,
  MetricsSeriesStatus,
  HistogramState,
} from './types.js';
import { orderedLabels } from './labels.js';

// ---------------------------------------------------------------------------
// Internal state types
// ---------------------------------------------------------------------------

interface ValueState {
  value: number;
}

type SeriesState = ValueState | HistogramState;

interface MetricEntry {
  /** Explicit schema survives an empty family so record() can still dispatch by type. */
  declared?: boolean;
  /** Untyped observations expose only the latest value until the producer declares its family. */
  inferred?: boolean;
  definition: MetricDefinition;
  /** Map from serialised label key → metric state */
  series: Map<string, SeriesState>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const DEFAULT_HISTOGRAM_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

function labelKey(labels: Record<string, string>): string {
  return JSON.stringify(orderedLabels(labels));
}

function parseLabels(key: string): Record<string, string> {
  return JSON.parse(key) as Record<string, string>;
}

/** Escape a Prometheus label value */
function escapeLabel(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/** Format labels for Prometheus text */
function formatLabels(labels: Record<string, string>): string {
  const entries = Object.entries(labels);
  if (entries.length === 0) return '';
  return `{${entries.map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(',')}}`;
}

// ---------------------------------------------------------------------------
// MetricsRegistry
// ---------------------------------------------------------------------------

export class MetricsRegistry {
  private readonly metrics = new Map<string, MetricEntry>();
  private readonly histogramBuckets: number[];
  // The state object uniquely identifies a live series, without constructing
  // another string key or keeping a second copy of the labels.
  private readonly activity: LRUCache<SeriesState, { entry: MetricEntry; key: string }>;

  constructor(buckets?: number[], maxSeries = 10_000) {
    if (!Number.isSafeInteger(maxSeries) || maxSeries < 1) throw new RangeError('Metrics maxSeries must be a positive integer');
    this.activity = new LRUCache({
      maxSize: maxSeries,
      onEvict: (_state, { entry, key }) => {
        entry.series.delete(key);
        if (!entry.declared && !entry.series.size) this.metrics.delete(entry.definition.name);
      },
    });
    // T#62: normalise the bucket boundaries at construction time.
    // Prometheus's exposition format requires bucket lines in
    // ASCENDING `le` order and rejects duplicates or non-finite
    // values. The observe path further relies on ascending order
    // so that cumulative bucket counts emerge naturally — any
    // future micro-optimisation (e.g. early-break on the first
    // match) would corrupt counts silently on unsorted input.
    const src = buckets ?? DEFAULT_HISTOGRAM_BUCKETS;
    const normalised: number[] = [];
    let lastSeen: number | undefined;
    for (const bucket of [...src].sort((a, b) => a - b)) {
      if (!Number.isFinite(bucket)) continue; // drop NaN / ±Inf
      if (lastSeen !== undefined && bucket === lastSeen) continue; // dedupe
      normalised.push(bucket);
      lastSeen = bucket;
    }
    if (normalised.length === 0) {
      // Empty fallback would make `_bucket` lines empty in Prometheus
      // output and observe a no-op; keep the default in that case.
      normalised.push(...DEFAULT_HISTOGRAM_BUCKETS);
    }
    this.histogramBuckets = normalised;
  }

  // -------------------------------------------------------------------------
  // Registration
  // -------------------------------------------------------------------------

  /** Register (or retrieve) a metric definition */
  define(def: MetricDefinition): void {
    this.ensureMetric(def.name, def.type, def.help, def.labelNames).declared = true;
  }

  // -------------------------------------------------------------------------
  // Write operations
  // -------------------------------------------------------------------------

  /** Increment a counter by delta (default 1) */
  counter(name: string, labels: Record<string, string> = {}, delta = 1): void {
    const key = labelKey(labels);
    this.writeValue(this.ensureMetric(name, 'counter', 'Auto-registered counter'), key, delta, true);
  }

  /** A polled process counter is an absolute reading, never a second delta. */
  setCounter(name: string, labels: Record<string, string>, value: number): void {
    const key = labelKey(labels);
    this.writeValue(this.ensureMetric(name, 'counter', 'Auto-registered counter'), key, value);
  }

  /** Set a gauge to an absolute value */
  gauge(name: string, labels: Record<string, string> = {}, value: number): void {
    const key = labelKey(labels);
    this.writeValue(this.ensureMetric(name, 'gauge', 'Auto-registered gauge'), key, value);
  }

  /** Observe a histogram value */
  histogram(name: string, labels: Record<string, string> = {}, value: number): void {
    // T#70: reject non-finite observations. Pre-T#70, an accidental
    // `histogram(name, labels, NaN)` (e.g. from a division-by-zero
    // in a caller) silently poisoned the histogram permanently:
    // `state.sum += NaN` makes every subsequent percentile NaN, and
    // there's no way to recover short of evicting the series. Same
    // problem with ±Infinity — bucket counts get bumped but the sum
    // is unusable. Dropping non-finite observations matches
    // Prometheus client_python's behaviour.
    if (!Number.isFinite(value)) return;
    const key = labelKey(labels);
    const entry = this.ensureMetric(name, 'histogram', 'Auto-registered histogram');
    let state = entry.series.get(key) as HistogramState | undefined;
    if (!state) {
      const buckets = [...this.histogramBuckets];
      state = { buckets, counts: new Array<number>(buckets.length + 1).fill(0), sum: 0, count: 0 };
      this.insert(entry, key, state);
    } else this.activity.get(state);
    state.sum += value;
    state.count++;
    // T#62: cumulative Prometheus semantics. `_bucket{le=X}` is the
    // count of observations with value ≤ X. Because the bucket
    // boundaries are sorted ascending (enforced in the constructor),
    // we increment EVERY bucket whose upper bound covers `value`,
    // not just the first matching one. An early `break` here would
    // silently break `histogram_quantile()` — pinned by the
    // regression suite.
    for (let i = 0; i < state.buckets.length; i++) {
      if (value <= state.buckets[i]!) {
        state.counts[i] = (state.counts[i] ?? 0) + 1;
      }
    }
    // +Inf bucket (last element of counts, one past the buckets array)
    const infIdx = state.buckets.length;
    state.counts[infIdx] = (state.counts[infIdx] ?? 0) + 1;
  }

  /** Record a generic MetricSample (auto-routes to counter/gauge/histogram) */
  record(sample: MetricSample): void {
    const entry = this.metrics.get(sample.name);
    if (!entry || entry.inferred) {
      const key = labelKey(sample.labels);
      const provisional = entry ?? this.ensureMetric(sample.name, 'gauge', 'Latest untyped observation');
      provisional.inferred = true;
      this.writeValue(provisional, key, sample.value);
      return;
    }
    const type = entry.definition.type;
    switch (type) {
      case 'counter':
        this.counter(sample.name, sample.labels, sample.value);
        break;
      case 'histogram':
        this.histogram(sample.name, sample.labels, sample.value);
        break;
      default:
        this.gauge(sample.name, sample.labels, sample.value);
    }
  }

  // -------------------------------------------------------------------------
  // Read operations
  // -------------------------------------------------------------------------

  getSeriesStatus(): MetricsSeriesStatus {
    const { size, maxSize, sizeEvictions } = this.activity.getStats();
    return { activeSeries: size, maxSeries: maxSize, families: this.metrics.size, evictedSeries: sizeEvictions };
  }

  /** Current values at read time. One histogram series emits sum and count. */
  snapshot(): MetricSample[] {
    const now = Date.now();
    const out: MetricSample[] = [];
    for (const [, entry] of this.metrics) {
      const def = entry.definition;
      if (def.type === 'histogram') {
        for (const [key, raw] of entry.series) {
          const labels = parseLabels(key);
          const state = raw as HistogramState;
          out.push({ name: `${def.name}_sum`, value: state.sum, timestamp: now, labels });
          out.push({ name: `${def.name}_count`, value: state.count, timestamp: now, labels });
        }
      } else {
        for (const [key, raw] of entry.series) {
          const labels = parseLabels(key);
          const state = raw as ValueState;
          out.push({ name: def.name, value: state.value, timestamp: now, labels });
        }
      }
    }
    return out;
  }

  /** Format all metrics as Prometheus exposition text */
  toPrometheusText(): string {
    const lines: string[] = [];

    for (const [, entry] of this.metrics) {
      const def = entry.definition;
      lines.push(`# HELP ${def.name} ${def.help}`);
      lines.push(`# TYPE ${def.name} ${def.type}`);

      if (def.type === 'histogram') {
        for (const [key, raw] of entry.series) {
          const labels = parseLabels(key);
          const state = raw as HistogramState;
          for (let i = 0; i < state.buckets.length; i++) {
            const bl = { ...labels, le: String(state.buckets[i]) };
            lines.push(`${def.name}_bucket${formatLabels(bl)} ${state.counts[i]}`);
          }
          const infLabels = { ...labels, le: '+Inf' };
          lines.push(`${def.name}_bucket${formatLabels(infLabels)} ${state.counts[state.buckets.length]}`);
          lines.push(`${def.name}_sum${formatLabels(labels)} ${state.sum}`);
          lines.push(`${def.name}_count${formatLabels(labels)} ${state.count}`);
        }
      } else {
        for (const [key, raw] of entry.series) {
          const labels = parseLabels(key);
          const state = raw as ValueState;
          lines.push(`${def.name}${formatLabels(labels)} ${state.value}`);
        }
      }

      lines.push('');
    }

    return lines.join('\n');
  }

  /** Drop all metric values, keeping explicit declarations and lifetime diagnostics. */
  reset(): void {
    this.activity.clear();
  }

  /** Clear all metric definitions and values */
  clear(): void {
    this.reset();
    this.metrics.clear();
  }

  /**
   * Drop every series belonging to a named app from the registry.
   *
   * Mirrors `IMetricsStorage.evictApp` for the in-memory side, so a stack
   * delete (or any other "this app is gone forever" event) wipes the
   * Prometheus-text output and any cached counter/gauge state.
   */
  evictApp(app: string): void {
    for (const entry of this.metrics.values()) {
      for (const [key, state] of entry.series) {
        const labels = parseLabels(key);
        if (labels['app'] === app) {
          this.activity.delete(state);
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private insert(entry: MetricEntry, key: string, state: SeriesState): void {
    // Publish first so eviction of this same family's previous last series
    // cannot detach the family from the registry.
    entry.series.set(key, state);
    this.activity.set(state, { entry, key });
  }

  private writeValue(entry: MetricEntry, key: string, value: number, increment = false): void {
    const state = entry.series.get(key) as ValueState | undefined;
    if (!state) {
      this.insert(entry, key, { value });
      return;
    }
    state.value = increment ? state.value + value : value;
    this.activity.get(state);
  }

  private ensureMetric(name: string, type: MetricType, help: string, labelNames?: string[]): MetricEntry {
    let entry = this.metrics.get(name);
    if (!entry || entry.inferred) {
      const definition = { name, type, help, ...(labelNames && { labelNames: [...labelNames] }) };
      if (entry) {
        // A last value can seed a gauge, never counter deltas or histogram buckets.
        // Keep the entry object: each surviving series references it for eviction.
        if (type !== 'gauge') for (const state of entry.series.values()) this.activity.delete(state);
        entry.inferred = false;
        entry.definition = definition;
      } else entry = { definition, series: new Map() };
      this.metrics.set(name, entry);
    } else if (entry.definition.type !== type) {
      throw new TypeError(`Metric "${name}" is registered as ${entry.definition.type} and cannot be recorded as ${type}`);
    }
    return entry;
  }
}
