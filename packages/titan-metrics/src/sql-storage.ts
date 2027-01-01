import { createHash } from 'node:crypto';
import { generateUuidV7 } from '@omnitron-dev/titan/utils';
import type { Kysely, Transaction } from 'kysely';
import type {
  IMetricsLatestOptions, IMetricsStorage, MetricSample, MetricsQueryFilter,
  MetricsCleanupResult, MetricsSnapshot, MetricsStorageCapabilities, MetricsTimeSeries,
} from './types.js';
import { buildSnapshot, normaliseAppScope, parseIntervalMs, retainSnapshotSample } from './storage.js';
import { orderedLabels } from './labels.js';

export const POSTGRES_RETENTION_PAGE_ROWS = 1_000;

// Published migration text is part of the owner's durable history. Keep
// every byte of V1 stable when selecting the lookup for a new database.
function postgresSchema<const Lookup extends string>(lookup: Lookup) {
  return [
    `CREATE TABLE metrics_samples (
    id text PRIMARY KEY, timestamp bigint NOT NULL, app text NOT NULL,
    name text NOT NULL, value double precision NOT NULL,
    labels jsonb NOT NULL, series text NOT NULL
  )`,
    'CREATE INDEX metrics_samples_time ON metrics_samples (timestamp)',
    lookup,
    'CREATE INDEX metrics_samples_app_time ON metrics_samples (app, timestamp DESC)',
    'CREATE INDEX metrics_samples_labels ON metrics_samples USING GIN (labels jsonb_path_ops)',
  ] as const;
}

export const METRICS_POSTGRES_SCHEMA_V1 = postgresSchema(
  'CREATE INDEX metrics_samples_series_time ON metrics_samples (name, app, series, timestamp DESC)',
);

// Queries constrain name, app and a time range before ranking the matching
// series. Keeping the digest in the heap avoids copying it to every key.
export const METRICS_POSTGRES_SCHEMA_V2 = postgresSchema(
  'CREATE INDEX metrics_samples_name_app_time ON metrics_samples (name, app, timestamp DESC)',
);

export const METRICS_SQLITE_SCHEMA_V1 = [
  `CREATE TABLE IF NOT EXISTS metrics_samples (
    id text PRIMARY KEY, timestamp integer NOT NULL, app text NOT NULL,
    name text NOT NULL, value real NOT NULL, labels text NOT NULL, series text NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS metrics_samples_time ON metrics_samples (timestamp)',
  'CREATE INDEX IF NOT EXISTS metrics_samples_series_time ON metrics_samples (name, app, series, timestamp DESC)',
  'CREATE INDEX IF NOT EXISTS metrics_samples_app_time ON metrics_samples (app, timestamp DESC)',
] as const;

export interface MetricsDatabase {
  metrics_samples: {
    id: string;
    timestamp: number | string;
    app: string;
    name: string;
    value: number;
    labels: string;
    series: string;
  };
}

export interface SqlMetricsStorageOptions {
  /** Optional transactional outbox. Failure rolls back samples AND the outbox together. */
  afterWrite?: (transaction: Transaction<MetricsDatabase>, samples: MetricSample[]) => Promise<void>;
  /** Maximum rows per INSERT (default: 500). PostgreSQL can reduce this after a timeout. All chunks commit atomically. */
  batchSize?: number;
  /** SQLite only: run Titan's idempotent DDL (default: true). */
  initializeSchema?: boolean;
  /** Per-query result budget. Excess results fail with a narrowing instruction. */
  maxQueryPoints?: number;
  /** Maximum series per query (default: 1024, maximum: 4096). */
  maxQuerySeries?: number;
  /** PostgreSQL statement timeout, including retention (default: 10000ms). */
  statementTimeoutMs?: number;
}

/** Assign once, before retrying a possibly committed write. Never mutate caller labels. */
export function prepareMetricSample(sample: MetricSample): MetricSample & { id: string } {
  return prepareSqlSample(sample);
}

const MAX_LABELS = 64;
const MAX_LABEL_BYTES = 8192;

function prepareSqlSample(sample: MetricSample, sender?: string): MetricSample & { id: string } {
  if (!sample || typeof sample.name !== 'string' || sample.name.length === 0 || sample.name.length > 512
    || !Number.isFinite(sample.value) || !Number.isSafeInteger(sample.timestamp) || sample.timestamp < 0
    || !sample.labels || Array.isArray(sample.labels) || typeof sample.labels !== 'object'
    || (sample.id !== undefined && (typeof sample.id !== 'string' || sample.id.length === 0 || sample.id.length > 512))) {
    throw new TypeError('Invalid metric sample: require a name, finite value, epoch milliseconds and string labels');
  }
  // Bound the work before sorting. Only the transaction's authenticated
  // attribution can occupy a separate slot, never a user-supplied node.
  const attributed = typeof sender === 'string' && sender.length <= 128 && sender.trim().length > 0
    && Object.hasOwn(sample.labels, 'node') && sample.labels['node'] === sender;
  const limit = attributed ? MAX_LABELS + 1 : MAX_LABELS;
  const keys = Object.keys(sample.labels);
  if (keys.length > limit || (keys.length === limit && !keys.includes('app'))) {
    throw new TypeError(`Invalid metric sample: exceeded ${MAX_LABELS} label keys including app`);
  }
  if (keys.some(key => key.length > 256 || typeof sample.labels[key] !== 'string' || sample.labels[key]!.length > 4096)) {
    throw new TypeError('Invalid metric sample: require bounded string labels');
  }
  const normalized = normaliseAppScope(sample);
  const labels = orderedLabels(normalized.labels);
  if (!labels['app']) throw new TypeError('Invalid metric sample: missing app label');
  // Always store and hash the full series. A node added by the receiver
  // does not consume the original sender's byte budget.
  if (Buffer.byteLength(JSON.stringify(labels)) > MAX_LABEL_BYTES) {
    const { node, ...source } = labels;
    if (!attributed || node !== sender || Buffer.byteLength(JSON.stringify(source)) > MAX_LABEL_BYTES) {
      throw new TypeError(`Invalid metric sample: scoped labels exceed ${MAX_LABEL_BYTES} UTF-8 bytes`);
    }
  }
  // Keep a flush on adjacent primary-key pages even when samples arrive
  // out of timestamp order. Retries and replicas retain their original IDs.
  return { ...normalized, id: sample.id ?? generateUuidV7(), labels };
}

function epoch(value: string | number | undefined, fallback: number): number {
  const ms = value === undefined ? fallback : typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isSafeInteger(ms) || ms < 0) throw new TypeError('Metric query time must be epoch milliseconds or an ISO date');
  return ms;
}

type StoredPoint = { name: string; app: string; labels: string | Record<string, string>; timestamp: string | number; value: number };
type StoredSeries = Pick<StoredPoint, 'name' | 'app' | 'labels'> & { points: string | Array<{ timestamp: number | string; value: number }> };
function labelsOf(row: Pick<StoredPoint, 'labels'>): Record<string, string> {
  return typeof row.labels === 'string' ? JSON.parse(row.labels) as Record<string, string> : row.labels;
}

// A write holds an immutable snapshot. An older write cannot raise a limit
// after another writer changed it, even if the row count has cycled back.
type InsertWindow = { readonly rows: number; readonly precaution?: true };
type InsertPacing = { window: InsertWindow };
type ExpiryWindow = { cutoff: number; lower: string | null; upper: string | null; reverse: boolean };

/** No timers and no buffer: write completion is the database transaction boundary. */
class SqlMetricsStorage<DB extends MetricsDatabase> implements IMetricsStorage {
  readonly capabilities: MetricsStorageCapabilities;
  private readonly batchSize: number;
  // Local samples, current replicas and old backlogs can touch very different
  // index pages. Each learns its own limit. Only pacing hints are evictable.
  private readonly local: InsertPacing;
  private readonly joined: InsertPacing;
  private readonly senders = new Map<string, InsertPacing>();
  private readonly maxQueryPoints: number;
  private readonly maxQuerySeries: number;
  protected readonly statementTimeoutMs: number;
  private cleanupRows: number;
  private expiryWindow: ExpiryWindow | null = null;
  private readonly writers = new Set<{ started: number }>();
  private initializing: Promise<void> | null = null;
  private initialized = false;
  // Restrict queries to Titan's table even when the connection exposes an application schema.
  protected readonly db: Kysely<MetricsDatabase>;

  constructor(db: Kysely<DB>, private readonly dialect: 'postgres' | 'sqlite', private readonly options: SqlMetricsStorageOptions = {}) {
    this.db = db as unknown as Kysely<MetricsDatabase>;
    this.cleanupRows = dialect === 'sqlite' ? 64 : POSTGRES_RETENTION_PAGE_ROWS;
    this.capabilities = { type: dialect, durability: dialect === 'postgres' ? 'persistent' : 'unknown' };
    this.batchSize = options.batchSize ?? 500;
    this.local = { window: { rows: this.batchSize } };
    this.joined = { window: { rows: this.batchSize } };
    this.maxQueryPoints = options.maxQueryPoints ?? 100_000;
    this.maxQuerySeries = options.maxQuerySeries ?? 1024;
    this.statementTimeoutMs = options.statementTimeoutMs ?? 10_000;
    for (const [key, value, maximum] of [
      ['batchSize', this.batchSize, 4000], ['maxQueryPoints', this.maxQueryPoints, 100_000],
      ['maxQuerySeries', this.maxQuerySeries, 4096],
      ['statementTimeoutMs', this.statementTimeoutMs, 60_000],
    ] as const) {
      if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new RangeError(`Invalid metrics ${key}: 1..${maximum} required`);
    }
  }

  /** Verify the caller's journaling/sync policy without changing its connection. */
  async initialize(): Promise<void> {
    if (this.initialized || this.dialect === 'postgres') return;
    if (!this.initializing) this.initializing = this.initializeSqlite().finally(() => { this.initializing = null; });
    await this.initializing;
  }

  private async initializeSqlite(): Promise<void> {
    const { sql } = await import('kysely');
    const databases = await sql<{ name: string; file: string }>`PRAGMA database_list`.execute(this.db);
    const persistent = !!databases.rows.find(row => row.name === 'main')?.file;
    if (persistent) await this.assertSqliteDurability(this.db);
    if (this.options.initializeSchema !== false) {
      await this.db.transaction().execute(async trx => {
        for (const statement of METRICS_SQLITE_SCHEMA_V1) await sql.raw(statement).execute(trx);
      });
    }
    this.capabilities.durability = persistent ? 'persistent' : 'volatile';
    this.initialized = true;
  }

  private async assertSqliteDurability(db: Kysely<MetricsDatabase>): Promise<void> {
    const { sql } = await import('kysely');
    const sync = Number((await sql<{ synchronous: number }>`PRAGMA synchronous`.execute(db)).rows[0]?.synchronous);
    const mode = (await sql<{ journal_mode: string }>`PRAGMA journal_mode`.execute(db)).rows[0]?.journal_mode;
    // FULL does not promise power-loss durability with a rollback journal.
    // See https://sqlite.org/pragma.html#pragma_synchronous.
    if (!mode || !['wal', 'delete', 'truncate', 'persist'].includes(mode)) {
      throw new Error('Persistent metrics require SQLite WAL or a disk rollback journal; OFF/MEMORY cannot confirm durability');
    }
    if (!Number.isInteger(sync) || sync > 3 || sync < (mode === 'wal' ? 2 : 3)) {
      throw new Error(mode === 'wal'
        ? 'Persistent metrics require SQLite synchronous=FULL or EXTRA in WAL mode'
        : 'Persistent metrics require SQLite synchronous=EXTRA with a rollback journal (or WAL with FULL)');
    }
  }

  async write(samples: MetricSample[]): Promise<void> {
    // Assign identities outside the transaction so internal chunking never changes them.
    const prepared = samples.map(prepareMetricSample);
    await this.initialize();
    await this.trackWrite(() => this.db.transaction().execute(trx => this.writePages(trx, prepared, this.local)));
  }

  get writing(): boolean { return this.writers.size > 0; }

  private get slowWriter(): boolean {
    // Set insertion order preserves the oldest outstanding transaction, even
    // if nested operations share a timestamp or finish out of order.
    const oldest = this.writers.values().next().value;
    return oldest !== undefined && performance.now() - oldest.started >= this.statementTimeoutMs / 2;
  }

  protected async trackWrite(operation: () => Promise<void>): Promise<void> {
    const writer = { started: performance.now() };
    this.writers.add(writer);
    try { await operation(); } finally { this.writers.delete(writer); }
  }

  /** The outer commit proves persistence. Use a trusted sender identity for pacing and attribution, never a sample label. */
  async writeInTransaction(
    trx: Transaction<MetricsDatabase> | Transaction<DB>, samples: MetricSample[], sender?: string,
  ): Promise<void> {
    const prepared = samples.map(sample => prepareSqlSample(sample, sender));
    if (sender === undefined || this.dialect !== 'postgres') return this.trackWrite(() => this.writePages(trx, prepared, this.joined));
    const pacing = this.senders.get(sender) ?? { window: { rows: this.batchSize } };
    this.senders.delete(sender);
    this.senders.set(sender, pacing);
    if (this.senders.size > 256) this.senders.delete(this.senders.keys().next().value!);
    return this.trackWrite(() => this.writePages(trx, prepared, pacing));
  }

  private async writePages(
    trx: Transaction<MetricsDatabase> | Transaction<DB>,
    prepared: ReturnType<typeof prepareMetricSample>[],
    pacing: InsertPacing,
  ): Promise<void> {
    if (!trx.isTransaction) throw new TypeError('Metric writeInTransaction requires an active database transaction');
    if (this.dialect === 'sqlite' && !this.initialized) throw new Error('Initialize SQLite metrics before joining a transaction');
    const executor = trx as unknown as Transaction<MetricsDatabase>;
    const { sql } = await import('kysely');
    if (this.dialect === 'postgres') {
      // Override a relaxed session setting for the whole transaction, including the caller's receipt.
      const durability = await sql<{ fsync: string; full_pages: string; persistence: string }>`SELECT
        set_config('synchronous_commit', 'on', true),
        set_config('statement_timeout', ${String(this.statementTimeoutMs)}, true),
        current_setting('fsync') AS fsync, current_setting('full_page_writes') AS full_pages,
        (SELECT relpersistence FROM pg_class WHERE oid = 'metrics_samples'::regclass) AS persistence`.execute(executor);
      if (durability.rows[0]?.fsync !== 'on' || durability.rows[0]?.full_pages !== 'on' || durability.rows[0]?.persistence !== 'p') throw new Error('Durable metrics require PostgreSQL fsync=on, full_page_writes=on and a logged metrics_samples table');
    } else if (this.capabilities.durability === 'persistent') {
      await this.assertSqliteDurability(executor);
    }
    const rows = prepared.map(s => {
      const labels = JSON.stringify(s.labels);
      return { id: s.id, timestamp: s.timestamp, app: s.labels['app']!, name: s.name, value: s.value,
        labels, series: createHash('sha256').update(labels).digest('hex') };
    });
    const inserted = new Set<string>();
    const window = pacing.window;
    const limit = window.rows;
    let slowest = 0;
    let slowestFull = 0;
    for (let offset = 0; offset < rows.length; offset += limit) {
      const part = rows.slice(offset, offset + limit);
      const start = performance.now();
      try {
        await this.insertPage(executor, part, inserted);
      } catch (error) {
        // PostgreSQL has aborted this transaction. Only the next caller can
        // try again. A 200-point flush can be smaller than the configured cap.
        if (this.dialect === 'postgres' && (error as { code?: string } | null)?.code === '57014' && part.length > 1)
          pacing.window = { rows: Math.min(pacing.window.rows, Math.floor(part.length / 2)) };
        throw error;
      }
      const elapsed = performance.now() - start;
      slowest = Math.max(slowest, elapsed);
      if (part.length === limit) slowestFull = Math.max(slowestFull, elapsed);
    }
    const fresh = inserted.size === rows.length;
    if (this.options.afterWrite && inserted.size) {
      const once = prepared.filter(sample => inserted.delete(sample.id));
      await this.options.afterWrite(executor, once);
    }
    if (this.dialect !== 'postgres' || window !== pacing.window || rows.length < limit || !fresh) return;
    // Keep a factor of two in reserve before cancellation. Take at most
    // one precautionary step: fixed disk latency cannot be cured by
    // repeatedly halving successful writes. A cancellation still cuts again.
    if (!window.precaution && limit > 1 && slowestFull > this.statementTimeoutMs / 2) {
      pacing.window = { rows: Math.floor(limit / 2), precaution: true };
    } else if (limit < this.batchSize && slowest * 2 < this.statementTimeoutMs / 4) {
      // The projected doubled statement, not the old one, must fit the
      // growth budget. Neither replay nor short flushes prove capacity.
      pacing.window = { rows: Math.min(this.batchSize, limit * 2) };
    }
  }

  private async insertPage(executor: Transaction<MetricsDatabase>, part: MetricsDatabase['metrics_samples'][], inserted: Set<string>) {
    const added = await executor.insertInto('metrics_samples').values(part)
      .onConflict(oc => oc.column('id').doNothing()).returning('id').execute();
    for (const row of added) inserted.add(row.id);
    // A duplicate ID counts as a replay only when its contents match.
    if (added.length === part.length) return;
    const existing = await executor.selectFrom('metrics_samples').selectAll().where('id', 'in', part.map(row => row.id)).execute();
    const byId = new Map(existing.map(row => [row.id, row]));
    for (const row of part) {
      const old = byId.get(row.id);
      if (!old || old.name !== row.name || old.app !== row.app || old.series !== row.series
        || Number(old.timestamp) !== row.timestamp || Number(old.value) !== row.value) {
        throw Object.assign(new Error('Metric identity conflicts with an existing sample'), { code: '22023' });
      }
    }
  }

  async query(filter: MetricsQueryFilter): Promise<MetricsTimeSeries[]> {
    await this.initialize();
    const { sql } = await import('kysely');
    const from = epoch(filter.from, Math.max(0, Date.now() - 86_400_000));
    const to = epoch(filter.to, Date.now());
    const limit = filter.limit ?? 120;
    if (from > to || !Number.isSafeInteger(limit) || limit < 1 || limit > 2000) throw new RangeError('Metric query requires from <= to and 1..2000 points per series');
    if (filter.names?.length === 0 || filter.apps?.length === 0) return [];
    if ((filter.names?.length ?? 0) > 256 || (filter.apps?.length ?? 0) > 256 || Object.keys(filter.labels ?? {}).length > 64) throw new RangeError('Too many metric query filters');
    let query = this.db.selectFrom('metrics_samples').selectAll()
      .where('timestamp', '>=', from).where('timestamp', '<=', to);
    if (filter.names?.length) query = filter.names.length === 1 ? query.where('name', '=', filter.names[0]!) : query.where('name', 'in', filter.names);
    if (filter.apps?.length) query = filter.apps.length === 1 ? query.where('app', '=', filter.apps[0]!) : query.where('app', 'in', filter.apps);
    if (filter.labels) {
      if (Object.values(filter.labels).some(value => typeof value !== 'string')) throw new TypeError('Metric label filters require strings');
      if (this.dialect === 'postgres') query = query.where(sql<boolean>`labels @> ${JSON.stringify(filter.labels)}::jsonb`);
      else for (const [key, value] of Object.entries(filter.labels)) {
        // json_each avoids JSONPath parsing/escaping and keeps all user input bound.
        query = query.where(sql<boolean>`EXISTS (SELECT 1 FROM json_each(metrics_samples.labels) WHERE key = ${key} AND value = ${value})`);
      }
    }
    let points = sql`SELECT name, app, series, labels, timestamp, value, id FROM filtered`;
    if (filter.interval) {
      if (!/^([1-9]\d*)(s|m|h|d)$/.test(filter.interval)) throw new TypeError('Invalid metric interval');
      const interval = parseIntervalMs(filter.interval);
      if (!Number.isSafeInteger(interval)) throw new RangeError('Metric interval is too large');
      const bucket = sql`CAST(timestamp / ${interval} AS BIGINT) * ${interval}`;
      points = sql`SELECT name, app, series, labels, bucket AS timestamp, MIN(id) AS id,
        CASE WHEN substr(name, length(name) - 5, 6) IN ('_total', '_count')
          THEN MAX(CASE WHEN bucket_rank = 1 THEN value END) ELSE AVG(value) END AS value
        FROM (SELECT *, ${bucket} AS bucket,
          ROW_NUMBER() OVER (PARTITION BY name, app, series, ${bucket} ORDER BY timestamp DESC, id DESC) AS bucket_rank
          FROM filtered) AS buckets GROUP BY name, app, series, labels, bucket`;
    }
    // Return labels once per series, not repeated on every sample. Otherwise
    // a bounded point count can still expand into hundreds of MB of labels.
    const aggregation = this.dialect === 'postgres'
      ? sql`json_agg(json_build_object('timestamp', timestamp, 'value', value) ORDER BY timestamp)`
      : sql`json_group_array(json_object('timestamp', timestamp, 'value', value) ORDER BY timestamp)`;
    const resultQuery = sql<StoredSeries>`WITH filtered AS ${query}, points AS (${points}),
      ranked AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY name, app, series ORDER BY timestamp DESC, id DESC) AS point_rank FROM points),
      limited AS (SELECT * FROM ranked WHERE point_rank <= ${limit} ORDER BY timestamp ASC LIMIT ${this.maxQueryPoints + 1})
      SELECT name, app, labels, ${aggregation} AS points FROM limited GROUP BY name, app, series, labels`;
    const read = async (connection: Kysely<MetricsDatabase>) => {
      const identities = await connection.selectFrom(query.as('candidates')).select(['name', 'app', 'series']).distinct().limit(this.maxQuerySeries + 1).execute();
      if (identities.length > this.maxQuerySeries) throw new RangeError(`Metric query exceeds ${this.maxQuerySeries} series; narrow names, apps or labels`);
      return resultQuery.execute(connection);
    };
    const result = await this.withStatementTimeout(read);
    const series: MetricsTimeSeries[] = [];
    let pointCount = 0;
    for (const row of result.rows) {
      const labels = { ...labelsOf(row) };
      delete labels['app'];
      const values = typeof row.points === 'string' ? JSON.parse(row.points) as Exclude<StoredSeries['points'], string> : row.points;
      pointCount += values.length;
      if (pointCount > this.maxQueryPoints || series.length >= this.maxQuerySeries) throw new RangeError('Metric query exceeds its result budget; narrow names, apps, labels or time range');
      series.push({ name: row.name, app: row.app, labels,
        points: values.map(point => ({ timestamp: Number(point.timestamp), value: Number(point.value) })) });
    }
    return series;
  }

  /** A sampling storage may keep a more recent live value between archive ticks. */
  protected liveObservations?(): Iterable<MetricSample>;

  /** A collector may also store exporter series that do not prove application liveness. */
  protected acceptsSnapshotMetric(_name: string): boolean { return true; }

  async getLatest(apps?: string[], opts?: IMetricsLatestOptions): Promise<MetricsSnapshot> {
    const now = Date.now();
    const from = Math.max(0, now - (opts?.staleAfterMs ?? 300_000));
    // Capture the live values at the same cutoff as SQL. A newer reading
    // arriving during the query may replace the last one within this window.
    const appMap = new Map<string, Map<string, MetricSample>>();
    if (this.liveObservations) {
      for (const sample of this.liveObservations()) {
        if (!this.acceptsSnapshotMetric(sample.name)) continue;
        const name = sample.labels['app'];
        if (!name || sample.timestamp < from || sample.timestamp > now || (apps && !apps.includes(name))) continue;
        const app = appMap.get(name) ?? new Map<string, MetricSample>();
        retainSnapshotSample(app, sample);
        appMap.set(name, app);
      }
    }
    const series = await this.query({ ...(apps && { apps }), from, to: now, limit: 1 });
    for (const group of series) {
      if (!this.acceptsSnapshotMetric(group.name)) continue;
      const point = group.points.at(-1)!;
      const app = appMap.get(group.app) ?? new Map<string, MetricSample>();
      retainSnapshotSample(app, { ...point, name: group.name, labels: { ...group.labels, app: group.app } });
      appMap.set(group.app, app);
    }
    return buildSnapshot(now, appMap);
  }

  async cleanup(maxAgeMs: number): Promise<void | MetricsCleanupResult> {
    if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) throw new RangeError('Metrics retention must be positive milliseconds');
    await this.initialize();
    const cutoff = Date.now() - maxAgeMs;
    if (this.dialect === 'postgres') return this.cleanupPostgres(cutoff);
    return this.cleanupSQLite(cutoff);
  }

  private async cleanupSQLite(cutoff: number): Promise<MetricsCleanupResult> {
    // SQLite shares a single writer with ingestion and the replication outbox.
    // Give it back after one statement. The time index includes rowid, so we
    // can locate victims without fetching or sorting random application IDs.
    // A rowid is valid here only within the statement that selected it.
    const { sql } = await import('kysely');
    const limit = this.cleanupRows;
    const start = performance.now();
    const deletion = await sql`
      DELETE FROM metrics_samples WHERE rowid IN (
        SELECT rowid FROM metrics_samples WHERE "timestamp" < ${cutoff}
        ORDER BY "timestamp", rowid LIMIT ${limit}
      )
    `.execute(this.db);
    const elapsed = performance.now() - start;
    const removed = Number(deletion.numAffectedRows);
    // A time budget checked between statements cannot interrupt a cold seek.
    // Reduce future work on slow media and grow only on fast, full pages.
    if (elapsed > 250) this.cleanupRows = Math.max(1, Math.floor(limit / 2));
    else if (elapsed < 50 && removed === limit) this.cleanupRows = Math.min(256, limit * 2);
    return { removed, batches: 1, more: removed === limit };
  }

  private async cleanupPostgres(cutoff: number): Promise<MetricsCleanupResult> {
    const { sql } = await import('kysely');
    const until = performance.now() + 10_000;
    let removed = 0;
    let batches = 0;
    // Fast writers can overlap one page. A slow receipt may already be
    // waiting for a connection or COMMIT with an empty local sample queue.
    if (this.slowWriter) return { removed, batches, more: true, deferred: 'slow-write' };
    // Bound this traversal even if new samples keep expiring. A longer
    // retention period or a clock correction must take effect immediately.
    let range: ExpiryWindow = this.expiryWindow && this.expiryWindow.cutoff <= cutoff
      ? this.expiryWindow : { cutoff, lower: null, upper: null, reverse: false };
    do {
      const limit = this.cleanupRows;
      const started = performance.now();
      const lower = range.lower === null ? sql`` : sql`AND "timestamp" >= ${range.lower}::bigint`;
      const upper = range.upper === null ? sql`` : sql`AND "timestamp" <= ${range.upper}::bigint`;
      const direction = range.reverse ? sql`DESC` : sql`ASC`;
      const boundary = range.reverse ? sql`min("timestamp")` : sql`max("timestamp")`;
      // Keep physical tuple IDs local to one statement. Both edges include
      // ties. Only advance an edge once its DELETE has committed.
      let deleteStarted = false;
      const page = await this.withStatementTimeout(async db => {
        // Recheck each page in its own transaction. Heap cleanup can last
        // hours. Yield only on a WAL wait by this table's vacuum worker.
        if (performance.now() >= until) return 'time-budget' as const;
        const maintenance = await sql<{ phase: string; waitType: string | null; waitEvent: string | null }>`
          SELECT v.phase, a.wait_event_type AS "waitType", a.wait_event AS "waitEvent"
          FROM pg_catalog.pg_stat_progress_vacuum v
          LEFT JOIN pg_catalog.pg_stat_activity a ON a.pid = v.pid AND a.datid = v.datid
          WHERE v.datname = current_database() AND v.relid = pg_catalog.to_regclass('metrics_samples')
            AND v.phase IN ('vacuuming indexes', 'cleaning up indexes', 'vacuuming heap')
        `.execute(db);
        for (const { phase, waitType, waitEvent } of maintenance.rows) {
          if (phase === 'vacuuming indexes' || phase === 'cleaning up indexes') return 'index-vacuum' as const;
          if (phase === 'vacuuming heap' && (
            (waitType === 'IO' && (waitEvent === 'WalSync' || waitEvent === 'WalWrite')) ||
            (waitType === 'LWLock' && (waitEvent === 'WALInsert' || waitEvent === 'WALWrite'))
          )) return 'vacuum-wal' as const;
        }
        if (this.slowWriter) return 'slow-write' as const;
        if (performance.now() >= until) return 'time-budget' as const;
        deleteStarted = true;
        return sql<{ n: number; edge: string | null }>`
          WITH expired AS MATERIALIZED (
            SELECT ctid FROM metrics_samples WHERE "timestamp" < ${range.cutoff} ${lower} ${upper}
            ORDER BY "timestamp" ${direction} LIMIT ${limit} FOR UPDATE SKIP LOCKED
          ), removed AS (
            DELETE FROM metrics_samples AS sample USING expired
            WHERE sample.ctid = expired.ctid AND sample."timestamp" < ${range.cutoff}
            RETURNING sample."timestamp"
          )
          SELECT count(*)::int AS n, ${boundary}::text AS edge FROM removed
        `.execute(db);
      }).catch((error: unknown) => {
        // A deferred constraint can cancel the page at COMMIT. Keep the
        // last committed bounds and adapt only if the DELETE was attempted.
        if (deleteStarted && (error as { code?: string } | null)?.code === '57014') {
          this.cleanupRows = Math.max(1, Math.floor(limit / 2));
          this.expiryWindow = { ...range, reverse: !range.reverse };
        }
        throw error;
      });
      if (typeof page === 'string') return { removed, batches, more: true, deferred: page };
      const { n, edge } = page.rows[0]!;
      batches++;
      removed += n;
      if (n < limit) {
        // Revisit backfills and skipped locks on the next pass. Check the
        // full, current horizon separately so a slow probe cannot undo work.
        this.expiryWindow = null;
        if (this.writing || performance.now() >= until) return { removed, batches, more: true };
        const more = await this.withStatementTimeout(async db => {
          if (this.writing || performance.now() >= until) return true;
          return Boolean(await db.selectFrom('metrics_samples').select('timestamp')
            .where('timestamp', '<', cutoff).orderBy('timestamp', 'desc').limit(1).executeTakeFirst());
        });
        return { removed, batches, more };
      }
      range = range.reverse ? { ...range, upper: edge } : { ...range, lower: edge };
      this.expiryWindow = range;
      if (performance.now() - started < this.statementTimeoutMs / 4) {
        this.cleanupRows = Math.min(POSTGRES_RETENTION_PAGE_ROWS, limit * 2);
      }
    } while (!this.writing && batches < 32 && performance.now() < until);
    return { removed, batches, more: true };
  }

  async evictApp(app: string): Promise<void> {
    await this.initialize();
    await this.withStatementTimeout(db => db.deleteFrom('metrics_samples').where('app', '=', app).execute());
  }

  private async withStatementTimeout<T>(operation: (db: Kysely<MetricsDatabase>) => Promise<T>): Promise<T> {
    if (this.dialect !== 'postgres') return operation(this.db);
    const { sql } = await import('kysely');
    return this.db.transaction().execute(async trx => {
      await sql`SELECT set_config('statement_timeout', ${String(this.statementTimeoutMs)}, true)`.execute(trx);
      return operation(trx);
    });
  }

  /** No owned connection or background timer. The caller owns database shutdown. */
  dispose(): void {}
}

export class PostgresMetricsStorage<DB extends MetricsDatabase = MetricsDatabase> extends SqlMetricsStorage<DB> {
  constructor(db: Kysely<DB>, options?: SqlMetricsStorageOptions) { super(db, 'postgres', options); }

  /** Keep the receipt and payload in one write, including claim waits and COMMIT. */
  async withReceiptTransaction(db: Kysely<DB>, operation: (trx: Transaction<DB>) => Promise<void>): Promise<void> {
    const { sql } = await import('kysely');
    await this.trackWrite(() => db.transaction().execute(async trx => {
      await sql`SELECT set_config('statement_timeout', ${String(this.statementTimeoutMs)}, true),
        set_config('synchronous_commit', 'on', true)`.execute(trx);
      await operation(trx);
    }));
  }
}

export class SQLiteMetricsStorage<DB extends MetricsDatabase = MetricsDatabase> extends SqlMetricsStorage<DB> {
  constructor(db: Kysely<DB>, options?: SqlMetricsStorageOptions) { super(db, 'sqlite', options); }
}
