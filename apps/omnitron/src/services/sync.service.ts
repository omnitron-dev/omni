import { setImmediate as yieldWriter } from 'node:timers/promises';
import { assertLogDurability } from '../database/log-durability.js';
/**
 * Buffered node→master replication over Netron.
 *
 * Nodes persist configured telemetry in SQLite with FULL WAL durability.
 * The controller pulls entries and acknowledges identified outcomes. Failed entries
 * remain pending in the worker outbox. The PostgreSQL ledger deduplicates
 * entries within its retention window, using node identity and wire entry ID.
 *
 * Queue release, committed payloads, permanent rejections and eviction losses
 * are distinct durable evidence. Metrics and their receipts share one transaction;
 * unclassified older-peer receipts remain unverified, never retroactive commits.
 * Overflow evicts delivered rows first, then pending rows with a loss record.
 * Delivery is therefore bounded at-least-once, not an unlimited no-loss promise.
 */

import type { Insertable, Kysely, Transaction } from 'kysely';
import { type IMetricsRegistry, type MetricSample, type PostgresMetricsStorage } from '@omnitron-dev/titan-metrics';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import type { OmnitronDatabase } from '../database/schema.js';
import type { ISyncConfig, DaemonRole } from '../config/types.js';
import type { ISyncStatus } from '../shared/dto/project.js';
import { toIsoUtc } from '../database/sqlite-date-binding.js';
import { describeError } from '../shared/describe-error.js';
import { readReplicationEvidence, receiptGroups, type ReplicationReceipt } from './replication-evidence.js';
import { acknowledgeReconciliation, readUnverifiedMetrics, reconcileMetricPage, reconciliationSummaries, reconciledMetricIds, replicatedMetric,
  type ReconciliationPage, type ReconciliationProof } from './replication-reconciliation.js';
import {
  classifyIngestFailure,
  deliveredIds,
  planEviction,
  SYNCED_RETENTION_MS,
  LEDGER_WINDOW_DAYS,
  LEDGER_FIRST_PASS_DELAY_MS,
  LEDGER_INTERVAL_MS,
  LEDGER_BACKLOG_INTERVAL_MS,
  type IngestOutcome,
} from './sync-policy.js';
import { planRetention, type RetentionPlan } from './log-retention.js';
import { RetentionPages } from './retention-pages.js';
import { historyCoverage } from './replication-history.js';
import { projectStorageAlert, STORAGE_ALERT_FORMAT } from './host-storage-alert.js';
import { CRITICAL_ALERT_FORMAT, projectCriticalAlert } from './critical-alert.js';
import { indexPendingAlerts, pendingAlertPage } from './pending-alerts.js';

// =============================================================================
// Types
// =============================================================================

import { issueAlertDrill, inspectAlertDrill, verifyAlertDrill, type DrillSource } from './alert-drill.js';
import type { AlertDrillTicket } from '../shared/dto/alerts.js';

export type SyncCategory = 'metrics' | 'logs' | 'events' | 'alerts' | 'traces' | 'state';

export interface SyncEntry {
  category: SyncCategory;
  payload: Record<string, unknown>;
}

export interface SyncBatch {
  nodeId: string;
  batchId: string;
  /** SHA-256 checksum of JSON.stringify(entries) — verified on master */
  checksum: string;
  entries: Array<{ id: string; category: SyncCategory; payload: Record<string, unknown>; createdAt: string }>;
}

/**
 * Either the pooled connection or a transaction handle. Ingestion runs
 * inside the transaction that claims the entry, so it cannot take `this.db`.
 */
export type SyncExecutor = Kysely<OmnitronDatabase> | Transaction<OmnitronDatabase>;

/**
 * What the master did with a batch.
 *
 * `accepted` stays a number so the existing RPC contract is unchanged; the
 * id lists are the addition. Without them the slave could only learn *how
 * many* entries survived, never *which* — and so marked all of them
 * delivered, which is how the "zero data loss" guarantee was losing data.
 */
export interface IngestBatchResult {
  /** This entire attempt was cancelled. Retry from the source on a later sweep. */
  cancelled?: true;
  /** Durable payload receipts; omitted by older peers. */
  receiptVersion?: 1;
  committedIds?: string[];
  accepted: number;
  duplicates: number;
  acceptedIds: string[];
  duplicateIds: string[];
  failedIds: string[];
  /**
   * Entries the master will never accept, and the slave should release.
   *
   * Distinct from `failedIds`, which are worth offering again. An entry the
   * database refuses on its content — a malformed uuid, a foreign key the
   * master does not have — answers the same way every time, and leaving it
   * unacknowledged parks it at the head of the buffer with everything behind
   * it waiting.
   */
  discardedIds: string[];
}

/** Rate limiter state per nodeId */
interface RateLimitEntry {
  windowStart: number;
  count: number;
}

/** Max batches per node per minute */
const RATE_LIMIT_PER_MINUTE = 60;

/**
 * The most parameters one statement binds.
 *
 * Postgres takes 65 535 and SQLite 32 766 (better-sqlite3 13.0.3 / SQLite
 * 3.53.4, measured: 32 767 is refused with «too many SQL variables»). This
 * service writes to both — a master on Postgres, a slave on SQLite — so the
 * smaller one bounds every statement it builds from a list, with room.
 */
const MAX_BOUND_PARAMETERS = 30_000;

/** Rows split into statements that each stay within `MAX_BOUND_PARAMETERS`. */
function statementsOf<R extends object>(rows: R[]): R[][] {
  if (rows.length === 0) return [];
  const perRow = Math.max(1, Object.keys(rows[0]!).length);
  const size = Math.max(1, Math.floor(MAX_BOUND_PARAMETERS / perRow));
  const parts: R[][] = [];
  for (let i = 0; i < rows.length; i += size) parts.push(rows.slice(i, i + size));
  return parts;
}

// =============================================================================
// Master-Side: the row each entry becomes
// =============================================================================

type IngestEntry = SyncBatch['entries'][number];

function logRow(nodeId: string, entry: IngestEntry): Insertable<OmnitronDatabase['logs']> {
  return {
    timestamp: (entry.payload['timestamp'] as string) ?? entry.createdAt,
    nodeId,
    app: (entry.payload['app'] as string) ?? 'unknown',
    level: (entry.payload['level'] as string) ?? 'info',
    message: (entry.payload['message'] as string) ?? '',
    labels: JSON.stringify(entry.payload['labels'] ?? {}) as any,
    traceId: (entry.payload['traceId'] as string) ?? null,
    spanId: (entry.payload['spanId'] as string) ?? null,
    metadata: entry.payload['metadata'] ? JSON.stringify(entry.payload['metadata']) as any : null,
  };
}

/**
 * A remote alert, with the machine that raised it.
 *
 * The mesh connection supplies originNode. Keep the node annotation for historical exports.
 *
 * `ruleId` keeps its `?? 'unknown'` only so the shape is unchanged; the
 * column is a `uuid` with a foreign key to `alert_rules`, so that literal
 * is refused by the database and the entry is now discarded by
 * `classifyIngestFailure` instead of being offered forever. A slave's
 * rules are its own, so the same is true of any real ruleId the master
 * does not share — which is what makes the permanent-failure path the
 * important half of this.
 */
function alertRow(nodeId: string, entry: IngestEntry): Insertable<OmnitronDatabase['alert_events']> {
  const annotations = {
    ...(entry.payload['annotations'] as Record<string, unknown> | undefined),
    node: nodeId,
  };
  return {
    ruleId: (entry.payload['ruleId'] as string) ?? 'unknown',
    originNode: nodeId,
    status: (entry.payload['status'] as string) ?? 'firing',
    value: entry.payload['value'] != null ? String(entry.payload['value']) : null,
    annotations: JSON.stringify(annotations) as any,
    firedAt: (entry.payload['firedAt'] as string) ?? entry.createdAt,
    resolvedAt: (entry.payload['resolvedAt'] as string) ?? null,
    acknowledgedAt: null,
    acknowledgedBy: null,
  };
}

/**
 * A remote span, with the machine that produced it.
 *
 * The node went into `tags` as `entry.payload['tags'] ?? { nodeId }` — a
 * fallback, so it was recorded ONLY for a span that carried no tags at
 * all, and dropped for every span that carried any. The `??` fires exactly
 * when there is nothing to lose and is skipped exactly when there is.
 * Merged now, and the node wins the key, because the span's own view of
 * which node it ran on is the one thing about it the master can check.
 */
function traceRow(nodeId: string, entry: IngestEntry): Insertable<OmnitronDatabase['traces']> {
  return {
    traceId: (entry.payload['traceId'] as string) ?? 'unknown',
    spanId: (entry.payload['spanId'] as string) ?? 'unknown',
    parentSpanId: (entry.payload['parentSpanId'] as string) ?? null,
    operationName: (entry.payload['operationName'] as string) ?? 'unknown',
    serviceName: (entry.payload['serviceName'] as string) ?? 'unknown',
    startTime: (entry.payload['startTime'] as string) ?? entry.createdAt,
    endTime: (entry.payload['endTime'] as string) ?? entry.createdAt,
    duration: Number(entry.payload['duration'] ?? 0),
    status: (entry.payload['status'] as string) ?? 'ok',
    tags: JSON.stringify({ ...(entry.payload['tags'] as Record<string, unknown> | undefined), node: nodeId }) as any,
    logs: entry.payload['logs'] ? JSON.stringify(entry.payload['logs']) as any : null,
  };
}

// =============================================================================
// SyncService
// =============================================================================

/** Effective settings for local outbox maintenance. */
interface ResolvedSyncConfig {
  interval: number;
  batchSize: number;
  categories: Array<'metrics' | 'logs' | 'events' | 'alerts' | 'traces' | 'state'>;
  maxBufferSize: number;
}

export class SyncService {
  private metricsStorage: PostgresMetricsStorage<OmnitronDatabase> | null = null;
  private metricsHistoryMaxAgeMs = 7 * 86400_000;
  private metricsRegistry: Pick<IMetricsRegistry, 'record'> | null = null;

  private readonly config: ResolvedSyncConfig;
  private syncTimer: NodeJS.Timeout | null = null;
  private outboxMaintenance: Promise<void> | null = null;
  /** The master's ledger pruning, re-armed after each pass. See `pruneLedger`. */
  private ledgerTimer: NodeJS.Timeout | null = null;
  /** Whether this database keeps the buffer's figures; null until asked. See `keptBufferStats`. */
  private bufferStatsKept: boolean | null = null;
  private evidenceKept: boolean | null = null;
  // Scheduling only. The database owns every row until an authenticated receipt.
  private readonly offeredAlerts = new Set<string>();
  private fifoDue = false;
  private readonly expiry = new RetentionPages('sync_ingested');
  private lastSyncAt: number | null = null;
  /** At most 60 one-second buckets, independent of batch size and polling rate. */
  private readonly deliveries = new Map<number, number>();
  private disposed = false;

  /** Rate limiter state per nodeId (master-side) */
  private readonly rateLimits = new Map<string, RateLimitEntry>();

  constructor(
    private readonly db: Kysely<OmnitronDatabase>,
    private readonly logger: ILogger,
    private readonly nodeId: string,
    private readonly role: DaemonRole,
    syncConfig?: ISyncConfig,
  ) {
    this.config = {
      interval: syncConfig?.interval ?? 30_000,
      batchSize: syncConfig?.batchSize ?? 1000,
      categories: syncConfig?.categories ?? ['metrics', 'logs', 'events', 'alerts', 'traces', 'state'],
      maxBufferSize: syncConfig?.maxBufferSize ?? 500 * 1024 * 1024, // 500MB
    };
  }

  // ===========================================================================
  // Lifecycle
  // ===========================================================================

  /** Bound the worker outbox even while offline. The master periodically prunes its deduplication ledger. */
  start(): void {
    if (this.disposed || this.syncTimer || this.ledgerTimer) return;
    if (this.role === 'master') {
      this.scheduleLedgerPrune(LEDGER_FIRST_PASS_DELAY_MS);
      return;
    }

    this.logger.info(
      { interval: this.config.interval, batchSize: this.config.batchSize, categories: this.config.categories },
      'Starting sync service'
    );

    this.syncTimer = setInterval(() => {
      this.syncTick().catch((err) => {
        this.logger.error({ error: (err as Error).message }, 'Outbox maintenance failed');
      });
    }, this.config.interval);
    this.syncTimer.unref();

    this.syncTick().catch((err) => {
      this.logger.error({ error: (err as Error).message }, 'Initial outbox maintenance failed');
    });
  }

  async stop(): Promise<void> {
    this.disposed = true;

    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.ledgerTimer) {
      clearTimeout(this.ledgerTimer);
      this.ledgerTimer = null;
    }
    await this.outboxMaintenance;
  }

  // ===========================================================================
  // Buffer Operations (write to local WAL)
  // ===========================================================================

  /**
   * Buffer a single entry for sync to master.
   * Called by local collectors (metrics, logs, alerts, events).
   * Returns immediately — never blocks the caller.
   */
  async buffer(entry: SyncEntry): Promise<void> {
    if (this.role !== 'slave') return;
    if (!this.config.categories.includes(entry.category)) return;

    try {
      await this.db.insertInto('sync_buffer').values({
        category: entry.category,
        payload: JSON.stringify(entry.payload),
      }).execute();
    } catch (err) {
      this.logger.error(
        { nodeId: this.nodeId, category: entry.category, error: (err as Error).message },
        'Failed to buffer sync entry — it will not reach the master',
      );
    }
  }

  /** Optional post-commit exposition observer. It is never the durable destination. */
  setMetricsRegistry(registry: Pick<IMetricsRegistry, 'record'>): void {
    this.metricsRegistry = registry;
  }

  /** Required for metric ingestion. The adapter writes inside the receipt transaction. */
  setMetricsStorage(storage: PostgresMetricsStorage<OmnitronDatabase>, historyMaxAgeMs = 7 * 86400_000): void {
    if (!Number.isSafeInteger(historyMaxAgeMs) || historyMaxAgeMs < 1) throw new Error('Invalid metrics history horizon');
    this.metricsStorage = storage;
    this.metricsHistoryMaxAgeMs = historyMaxAgeMs;
  }

  getReconciliationSummaries() { return reconciliationSummaries(this.db as Kysely<unknown>); }
  getHistoryCoverage() { return historyCoverage(this.db as Kysely<unknown>); }

  readUnverifiedMetrics(options?: Parameters<typeof readUnverifiedMetrics>[2]) {
    if (this.role !== 'slave') throw new Error('Only a node owns retained replication entries');
    return readUnverifiedMetrics(this.db as Kysely<unknown>, this.nodeId, options);
  }

  reconcileMetrics(page: ReconciliationPage, restore: boolean) {
    if (this.role !== 'master' || !this.metricsStorage) throw new Error('Reconciliation requires a master with persistent metrics');
    return reconcileMetricPage(this.db, this.metricsStorage, page, { restore, maxAgeMs: this.metricsHistoryMaxAgeMs });
  }

  acknowledgeReconciliation(proofs: ReconciliationProof[]) {
    if (this.role !== 'slave') throw new Error('Only a node can settle its replication evidence');
    return acknowledgeReconciliation(this.db as Kysely<unknown>, this.nodeId, proofs);
  }

  /**
   * Buffer multiple entries at once (batch optimization).
   */
  async bufferBatch(entries: SyncEntry[], transaction?: Transaction<OmnitronDatabase>): Promise<void> {
    if (this.role !== 'slave' || entries.length === 0) return;

    const filteredEntries = entries.filter((e) => this.config.categories.includes(e.category));
    if (filteredEntries.length === 0) return;

    try {
      await (transaction ?? this.db).insertInto('sync_buffer').values(
        filteredEntries.map((e) => ({
          category: e.category,
          payload: JSON.stringify(e.payload),
        }))
      ).execute();
    } catch (err) {
      // ERROR, with the node and the size. A buffer that refuses is data
      // this node will never replicate, and on the master it looks exactly
      // like a node that had nothing to say — someone reads an empty screen
      // and draws a conclusion about the system rather than about the pipe.
      this.logger.error(
        { nodeId: this.nodeId, count: filteredEntries.length, category: filteredEntries[0]?.category, error: (err as Error).message },
        'Failed to buffer sync batch — these entries will not reach the master',
      );
      throw err;
    }
  }

  // ===========================================================================
  // Pull API (master pulls buffered data from slave)
  // ===========================================================================

  /**
   * Hand pending entries to the master — called by the master via RPC.
   *
   * This used to mark the entries synced before returning them, and called
   * that idempotent. It is the opposite: a response lost in transit, a
   * checksum mismatch or a rate-limit rejection left the data marked
   * delivered on the slave and absent on the master, to be evicted twenty-
   * four hours later. The caller logged the failure at debug level.
   *
   * Entries are released only by `ackDrained`, after the master has them.
   * Re-draining before that returns the same entries, which is correct and
   * is what the deduplication ledger on the master side is for.
   */
  async drainBuffer(limit?: number, storageAlerts = true, criticalAlerts = true): Promise<SyncBatch> {
    return this.fetchPendingBatch(limit, storageAlerts, criticalAlerts);
  }

  issueAlertDrill() {
    if (!this.replicatesAlerts()) throw new Error('Alert replication is disabled on this node');
    return issueAlertDrill(this.db, this);
  }

  inspectAlertDrill(ticket: AlertDrillTicket) {
    if (this.role !== 'slave') throw new Error('Only the issuing node can confirm delivery');
    return inspectAlertDrill(this.db, ticket);
  }

  verifyAlertDrill(nodeId: string, ticket: AlertDrillTicket, source: DrillSource) {
    if (this.role !== 'master') throw new Error('Only the controller can verify a mesh incident');
    return verifyAlertDrill(this.db, nodeId, ticket, source);
  }

  replicatesAlerts(): boolean {
    return this.role === 'slave' && this.config.categories.includes('alerts');
  }

  /**
   * Release entries the master has confirmed it holds.
   *
   * Called after `receiveBatch` succeeds. Split from `drainBuffer` so that
   * everything between the two — the network, the checksum, the ingestion —
   * can fail without the slave forgetting the data.
   */
  async ackDrained(ids: string[], receipt?: ReplicationReceipt): Promise<{ released: number }> {
    const released = await this.markSynced(ids, receipt);
    if (released && ids.some(id => this.offeredAlerts.has(id))) {
      this.offeredAlerts.clear();
      this.fifoDue = true;
    }
    return { released };
  }

  // ===========================================================================
  // Worker outbox maintenance and delivery
  // ===========================================================================

  private syncTick(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.outboxMaintenance ??= this.enforceBufferBounds().finally(() => { this.outboxMaintenance = null; });
    return this.outboxMaintenance;
  }

  private async fetchPendingBatch(limit: number | undefined, storageAlerts: boolean, criticalAlerts: boolean): Promise<SyncBatch> {
    const requested = limit ?? this.config.batchSize;
    if (!Number.isSafeInteger(requested) || requested < 1 || requested > 10_000) throw new Error('Replication batch limit must be between 1 and 10000');
    const tracked = await this.replicationEvidence();
    const { sql } = await import('kysely');
    let query = this.db
      .selectFrom('sync_buffer')
      .select(['category', 'payload', 'createdAt'])
      .select(sql<string>`cast(id as text)`.as('id'))
      .where('syncedAt', 'is', null);
    // Keep the version predicates inside the pending-row filter. A bare OR would
    // leak acknowledged entries or a format the peer did not negotiate.
    const withheld = [...(storageAlerts ? [] : [STORAGE_ALERT_FORMAT]), ...(criticalAlerts ? [] : [CRITICAL_ALERT_FORMAT])];
    if (withheld.length) query = query.where(sql<boolean>`(category <> 'alerts' OR coalesce(payload ->> 'format', '') NOT IN (${sql.join(withheld)}))`);
    const ordered = query
      .orderBy('createdAt', 'asc')
      .orderBy('sync_buffer.id', 'asc');

    // Keep incidents out of the telemetry transaction: a timeout writing
    // metrics must not roll back their receipt. Alternate with FIFO after
    // an acknowledgement, even for a one-entry peer or a sustained alarm.
    const allowed = [...(storageAlerts ? [STORAGE_ALERT_FORMAT] : []), ...(criticalAlerts ? [CRITICAL_ALERT_FORMAT] : [])];
    const prioritize = tracked && allowed.length && !this.fifoDue;
    if (prioritize) await indexPendingAlerts(this.db);
    const priority = prioritize ? (await pendingAlertPage(allowed, requested).execute(this.db)).rows : [];
    const rows = priority.length ? priority : await ordered.limit(requested).execute();

    const batchId = `${this.nodeId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const entries = rows.map((r) => ({
      id: tracked && BigInt(r.id) >= BigInt(tracked.namespaceFrom) ? `${tracked.evidence.epoch}:${r.id}` : String(r.id),
      category: r.category as SyncCategory,
      payload: (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as Record<string, unknown>,
      // Whatever spelling the local column holds, the master receives a
      // timestamp that states its zone. See `toIsoUtc`.
      createdAt: toIsoUtc(r.createdAt),
    }));

    // Compute integrity checksum
    const checksum = await this.computeChecksum(entries);

    this.fifoDue = false;
    this.offeredAlerts.clear();
    if (priority.length) for (const entry of entries) this.offeredAlerts.add(entry.id);
    return { nodeId: this.nodeId, batchId, checksum, entries };
  }

  private async computeChecksum(entries: SyncBatch['entries']): Promise<string> {
    const crypto = await import('node:crypto');
    const hash = crypto.createHash('sha256');
    hash.update(JSON.stringify(entries));
    return hash.digest('hex');
  }

  private async replicationEvidence() {
    if (this.evidenceKept === false) return null;
    try {
      const reading = await readReplicationEvidence(this.db as Kysely<unknown>);
      this.evidenceKept = true;
      return reading;
    } catch (error) {
      // An older schema is compatible. Corrupt state and I/O errors are not
      // evidence of an empty queue and must reach the caller.
      if (/no such table: sync_replication_state|relation ["']?sync_replication_state["']? does not exist/i.test(describeError(error))) {
        this.evidenceKept = false;
        return null;
      }
      throw error;
    }
  }

  private async markSynced(ids: string[], receipt?: ReplicationReceipt): Promise<number> {
    const groups = receiptGroups(ids, receipt);
    if (ids.length === 0) return 0;
    const now = Date.now();
    const tracked = await this.replicationEvidence();
    let released: number;
    if (tracked) {
      // Classification, queue release and durable evidence commit together.
      released = await this.db.transaction().execute(async transaction => {
        let count = 0;
        for (const [outcome, wireIds] of Object.entries(groups)) {
          if (!wireIds.length) continue;
          const values = wireIds.map(id => {
            if (!id.includes(':')) {
              if (!/^[1-9]\d*$/.test(id) || BigInt(id) >= BigInt(tracked.namespaceFrom)) {
                throw new Error('Replication receipt is missing its buffer epoch');
              }
              return id; // IDs offered before migration retain their original wire representation.
            }
            const [epoch, sequence, extra] = id.split(':');
            if (epoch !== tracked.evidence.epoch || !sequence || !/^[1-9]\d*$/.test(sequence) || extra !== undefined ||
                BigInt(sequence) < BigInt(tracked.namespaceFrom) || BigInt(sequence) > 9223372036854775807n) {
              throw new Error('Replication receipt belongs to a different buffer epoch');
            }
            return sequence;
          });
          // This format is only exposed to a receiver that negotiated receipts.
          // A legacy acknowledgement must not silently retire a pending incident.
          if (outcome === 'unverified') {
            const { sql } = await import('kysely');
            const critical = await transaction.selectFrom('sync_buffer').select('id')
              .where('id', 'in', values).where('syncedAt', 'is', null).where('category', '=', 'alerts')
              .where(sql<boolean>`payload ->> 'format' = ${CRITICAL_ALERT_FORMAT}`).executeTakeFirst();
            if (critical) throw Error('Missing replication receipt for a critical alert');
          }
          const result = await transaction.updateTable('sync_buffer')
            .set({ syncedAt: new Date(now), syncOutcome: outcome as 'committed' | 'discarded' | 'unverified' })
            .where('id', 'in', values).where('syncedAt', 'is', null).executeTakeFirst();
          count += Number(result.numUpdatedRows);
        }
        return count;
      });
    } else {
      const result = await this.db.updateTable('sync_buffer').set({ syncedAt: new Date(now) })
        .where('id', 'in', [...new Set(ids)]).where('syncedAt', 'is', null).executeTakeFirst();
      released = Number(result.numUpdatedRows);
    }
    if (released > 0) {
      // The source timestamp stored inside the transaction precedes its
      // durable commit. A slow writer can outlast the entire rate window.
      const finished = Date.now();
      this.lastSyncAt = finished;
      const second = Math.floor(finished / 1000);
      this.deliveries.set(second, (this.deliveries.get(second) ?? 0) + released);
      this.deliveryRate(finished);
    }
    return released;
  }

  private deliveryRate(now: number): number {
    const cutoff = Math.floor(now / 1000) - 59;
    let count = 0;
    for (const [second, entries] of this.deliveries) {
      if (second < cutoff) this.deliveries.delete(second);
      else count += entries;
    }
    return count / 60;
  }

  /**
   * Keep the WAL inside `maxBufferSize`.
   *
   * The original bounded-buffer promise had no implementation:
   * `maxBufferSize` was read from config, defaulted to 500 MB, and never
   * referenced again. The only eviction was of *synced* rows older than a
   * day, so a slave that lost its master buffered until the disk filled. The
   * failure lands on everything else sharing that disk, which is why it
   * would never have been read as a replication bug.
   *
   * Two passes. The routine one removes delivered entries past their
   * retention. The overflow one runs only when the table is still over
   * budget and removes oldest-first regardless of delivery — at which point
   * data is being dropped, so it is said at warning level with the count.
   */
  private async enforceBufferBounds(): Promise<void> {
    try {
      const cutoff = new Date(Date.now() - SYNCED_RETENTION_MS);
      // Let acknowledgements and incoming writes acquire the connection between expiry batches.
      const batchSize = 256;
      const expired = this.db.selectFrom('sync_buffer').select('id').where('syncedAt', '<', cutoff)
        .orderBy('syncedAt').orderBy('createdAt').limit(batchSize);
      while (!this.disposed) {
        const result = await this.db.deleteFrom('sync_buffer').where('id', 'in', expired).executeTakeFirst();
        if (Number(result.numDeletedRows) < batchSize) break;
        await yieldWriter();
      }
      if (this.disposed) return;

      const stats = await this.bufferStats();
      if (!stats) return;

      const maxBytes = this.config.maxBufferSize;
      if (planEviction({ ...stats, maxBytes }).overflowRows === 0) return;

      // New appends must not keep this pass alive indefinitely. Recheck capacity
      // and acknowledgements between pages. The estimate only applies to receipts.
      let delivered = 0, undelivered = 0;
      let current = stats;
      try {
        while (!this.disposed && delivered + undelivered < stats.totalRows) {
          const limit = Math.min(batchSize, stats.totalRows - delivered - undelivered);
          const { overflowRows } = planEviction({ ...current, maxBytes });
          if (!overflowRows) break;
          if (current.syncedRows > 0) {
            const freed = await this.dropAcknowledged(Math.min(limit, overflowRows));
            if (!freed) break;
            delivered += freed;
          } else {
            const lost = await this.dropExcessPending(limit);
            undelivered += lost;
            if (lost < limit) break;
          }
          await yieldWriter();
          if (this.disposed) break;
          const next = await this.bufferStats();
          if (!next) break;
          current = next;
        }
      } finally {
        const dropped = delivered + undelivered;
        if (dropped) {
          const level = undelivered > 0 ? 'warn' : 'info';
          this.logger[level](
            { dropped, undelivered, totalBytes: stats.totalBytes, maxBytes },
            undelivered > 0
              ? 'Sync buffer over budget — dropped entries the master never received'
              : 'Sync buffer over budget — dropped delivered entries'
          );
        }
      }
    } catch (err) {
      // Losing a retention pass is survivable; losing it in silence is how
      // the unbounded growth stayed invisible in the first place.
      this.logger.warn({ error: (err as Error).message }, 'Sync buffer retention pass failed');
    }
  }

  private async dropAcknowledged(limit: number): Promise<number> {
    const oldest = this.db.selectFrom('sync_buffer').select('id').where('syncedAt', 'is not', null)
      .orderBy('syncedAt').orderBy('createdAt').orderBy('id').limit(limit);
    const result = await this.db.deleteFrom('sync_buffer').where('id', 'in', oldest).executeTakeFirst();
    return Number(result.numDeletedRows);
  }

  /** Measure just one indexed page. Only the shortest pending prefix that exceeds
   * the hard byte limit may be lost. A concurrent acknowledgement takes priority. */
  private async dropExcessPending(limit: number): Promise<number> {
    const { sql } = await import('kysely');
    const bytes = this.bufferStatsKept
      ? sql`(SELECT totalBytes FROM sync_buffer_stats WHERE id = 1)`
      : sql`(SELECT sum(octet_length(cast(payload AS text))) FROM sync_buffer)`;
    const result = await sql`
      DELETE FROM sync_buffer
      WHERE "syncedAt" IS NULL AND NOT EXISTS (SELECT 1 FROM sync_buffer WHERE "syncedAt" IS NOT NULL)
        AND id IN (
          SELECT id FROM (
            SELECT id, coalesce(sum(size) OVER (
              ORDER BY "createdAt", id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ), 0) AS preceding_bytes
            FROM (
              SELECT id, "createdAt", octet_length(cast(payload AS text)) AS size
              FROM sync_buffer WHERE "syncedAt" IS NULL ORDER BY "createdAt", id LIMIT ${limit}
            ) AS page
          ) AS prefixes
          WHERE preceding_bytes < ${bytes} - ${this.config.maxBufferSize}
        )
    `.execute(this.db);
    return Number(result.numAffectedRows);
  }

  /**
   * Size and row counts of the WAL, or null when the database cannot say.
   *
   * This asked `pg_total_relation_size('sync_buffer')` — a Postgres function,
   * about the one table that only ever exists where the database is SQLite.
   * A slave buffers and a master receives, so the measurement the bound above
   * depends on threw `no such function: pg_total_relation_size` on every
   * pass, on every slave. Observed on a provisioned node, every thirty
   * seconds, immediately behind the `Date`-binding fix that let the pass get
   * this far:
   *
   *     05:58:48  Sync buffer retention pass failed
   *       error: "no such function: pg_total_relation_size"
   *
   * Three defects stacked on one guarantee: the bound ran only on the cycle
   * that did not need it, then could not bind its own cutoff, and then could
   * not measure. Each fix revealed the next, and only the last one makes
   * "bounded buffer" true. The routine delete of synced rows sits before this
   * call and was unaffected throughout.
   *
   * The replacement measures the same quantity in the same terms on both
   * dialects: the bytes of the buffered payloads. That is deliberately not
   * the relation's on-disk footprint — it excludes indexes, row headers and
   * Postgres's TOAST compression — because one definition of `maxBufferSize`
   * that means the same thing on a master and on a slave is worth more than
   * two that each drift by whatever their storage engine adds. The payload is
   * the term that grows.
   *
   * `cast(payload as text)` is required by both: the column is `jsonb` on
   * Postgres, where `length()` has no jsonb form, and TEXT on SQLite, where
   * the cast costs nothing. `octet_length` rather than `length` because the
   * second counts CHARACTERS — a buffer of Cyrillic log lines measures at
   * half its size, and a budget is about bytes. Verified against both engines
   * (postgres:17-alpine, better-sqlite3 13.0.3 / SQLite 3.53.4).
   */
  private async bufferStats(): Promise<{ totalBytes: number; totalRows: number; syncedRows: number } | null> {
    const kept = await this.keptBufferStats();
    if (kept) return kept;

    const { sql } = await import('kysely');
    const row = await sql<{ total_bytes: string | number; total_rows: string | number; synced_rows: string | number }>`
      SELECT coalesce(sum(octet_length(cast(payload as text))), 0) AS total_bytes,
             count(*) AS total_rows,
             count(*) FILTER (WHERE "syncedAt" IS NOT NULL) AS synced_rows
      FROM sync_buffer
    `.execute(this.db);

    const first = row.rows[0];
    if (!first) return null;
    return {
      totalBytes: Number(first.total_bytes),
      totalRows: Number(first.total_rows),
      syncedRows: Number(first.synced_rows),
    };
  }

  /**
   * The buffer's figures as its triggers keep them, or null when this
   * database keeps none (see `SlaveStorageService.createBufferStats`).
   *
   * One row instead of a pass over the table: 395–399 ms on the test node's
   * 4 million rows, every thirty seconds, on the daemon's event loop. Null
   * sends `bufferStats` back to that pass, and is remembered, so a database
   * without the row — one this service did not create — costs one refused
   * query per process rather than one per pass.
   */
  private async keptBufferStats(): Promise<{ totalBytes: number; totalRows: number; syncedRows: number } | null> {
    if (this.bufferStatsKept === false) return null;
    try {
      const { sql } = await import('kysely');
      const row = await sql<{ totalBytes: number | string; totalRows: number | string; syncedRows: number | string }>`
        SELECT totalBytes, totalRows, syncedRows FROM sync_buffer_stats WHERE id = 1
      `.execute(this.db);
      const first = row.rows[0];
      this.bufferStatsKept = Boolean(first);
      if (!first) return null;
      return {
        totalBytes: Number(first.totalBytes),
        totalRows: Number(first.totalRows),
        syncedRows: Number(first.syncedRows),
      };
    } catch (err) {
      // Remembered only when the table is not there. Any other refusal is
      // this pass's, and the next one asks again.
      if (/no such table|does not exist/i.test(describeError(err))) this.bufferStatsKept = false;
      return null;
    }
  }

  // ===========================================================================
  // Master-Side: Receive Batch
  // ===========================================================================

  /**
   * Receive a sync batch from a slave.
   * Called on the master daemon via RPC.
   * Ingests data into the master's omnitron-pg.
   */
  async receiveBatch(batch: SyncBatch): Promise<IngestBatchResult> {
    if (this.role !== 'master') {
      throw new Error('Only master daemon can receive sync batches');
    }

    // A batch has to say which node it came from, and this is the only place
    // that can insist. Everything downstream labels the data with `nodeId`:
    // logs are stored under it, and metrics are recorded with it as a label
    // that separates this node's readings from the master's own. An empty or
    // missing value does not fail there — it quietly merges two machines into
    // one, and a chart then shows the sum of both under a single name.
    // Refused by name rather than defaulted.
    if (typeof batch.nodeId !== 'string' || batch.nodeId.trim() === '') {
      throw new Error('Sync batch rejected: `nodeId` is required and must be a non-empty string.');
    }
    if (!Array.isArray(batch.entries) || batch.entries.length > 10_000 || batch.entries.some(entry =>
      !entry || typeof entry.id !== 'string' || !entry.id.length || entry.id.length > 64 ||
      typeof entry.category !== 'string' || !entry.payload || typeof entry.payload !== 'object' || Array.isArray(entry.payload))) {
      throw new Error('Sync batch rejected: at most 10000 entries with bounded IDs and object payloads are required');
    }

    // Rate limiting — prevent flood from misbehaving slaves
    if (!this.checkRateLimit(batch.nodeId)) {
      throw new Error(`Rate limit exceeded for node ${batch.nodeId}. Max ${RATE_LIMIT_PER_MINUTE} batches/min.`);
    }

    // Integrity verification — reject corrupted batches
    const expectedChecksum = await this.computeChecksum(batch.entries);
    if (!batch.checksum || batch.checksum !== expectedChecksum) {
      throw new Error(`Checksum mismatch for batch ${batch.batchId}. Expected ${expectedChecksum}, got ${batch.checksum}. Batch rejected.`);
    }

    const { outcome, causes, cancelled } = await this.ingest(batch.nodeId, batch.entries);

    if (outcome.failed.length > 0) {
      this.logger.warn(
        {
          nodeId: batch.nodeId,
          batchId: batch.batchId,
          failed: outcome.failed.length,
          total: batch.entries.length,
          causes: [...causes.entries()].map(([cause, count]) => `${cause} ×${count}`),
        },
        'Sync batch partially ingested'
      );
    } else {
      this.logger.debug(
        {
          nodeId: batch.nodeId,
          batchId: batch.batchId,
          accepted: outcome.accepted.length,
          duplicates: outcome.duplicates.length,
          total: batch.entries.length,
        },
        'Sync batch received'
      );
    }

    const released = deliveredIds(outcome);
    const receipts = released.length ? await this.db.selectFrom('sync_ingested').select(['entryId', 'outcome'])
      .where('nodeId', '=', batch.nodeId).where('entryId', 'in', released).execute() : [];
    const discarded = new Set(receipts.filter(row => row.outcome === 'discarded').map(row => row.entryId));
    const unverified = new Set(receipts.filter(row => row.outcome === 'unverified').map(row => row.entryId));
    const reconciled = await reconciledMetricIds(this.db as Kysely<unknown>, batch.nodeId, batch.entries.filter(entry => unverified.has(entry.id)));
    const acceptedIds = outcome.accepted.filter(id => !discarded.has(id));
    const duplicateIds = outcome.duplicates.filter(id => !discarded.has(id));
    return {
      ...(cancelled && { cancelled }),
      receiptVersion: 1,
      committedIds: [...receipts.filter(row => row.outcome === 'committed').map(row => row.entryId), ...reconciled],
      // Kept as a number for the existing RPC contract; the id lists are
      // what the slave needs to know which entries it may release.
      accepted: acceptedIds.length,
      duplicates: duplicateIds.length,
      acceptedIds,
      duplicateIds,
      failedIds: outcome.failed,
      // Released, not stored. The slave must let these go or it offers them
      // forever; the ERROR beside each one is the only record that they
      // existed.
      discardedIds: [...discarded],
    };
  }

  /**
   * Take a batch: as one transaction, or — when the database refuses it as
   * a whole — one entry at a time, which is what finds the entry it refused.
   *
   * Every batch used to take the second road. Each entry was claimed and
   * ingested in a transaction of its own, so that one entry the database
   * refuses costs that entry and not its thousand neighbours — and so every
   * batch cost a thousand `BEGIN … COMMIT`s, on a master whose omnitron-pg
   * runs `synchronous_commit = on`: a WAL flush per entry, a thousand per
   * pull. While the machine was idle that was 800–1 100 entries a second
   * against 38 produced on the test node. Under load a pull outlasted the
   * 15 s heartbeat, and the next heartbeat started another over the same
   * entries (see `pullSyncData`). Measured 2026-09-22: nine pulls of the
   * same 7 918 entries finishing within 122 ms of each other.
   *
   * Isolate individual payloads only after the transaction actually began.
   * A connection failure cannot identify a bad entry.
   */
  private async ingest(
    nodeId: string,
    entries: SyncBatch['entries'],
  ): Promise<{ outcome: IngestOutcome; causes: Map<string, number>; cancelled?: true }> {
    const outcome: IngestOutcome = { accepted: [], duplicates: [], failed: [], discarded: [] };
    const taken: SyncBatch['entries'] = [];
    let began = false;
    try {
      await this.db.transaction().execute(async (trx) => {
        began = true;
        const claimed = await this.claimAll(trx, nodeId, entries);
        // A repeated ID in the same transaction can only be claimed once.
        for (const entry of entries) {
          if (claimed.delete(entry.id)) {
            outcome.accepted.push(entry.id);
            taken.push(entry);
          } else {
            outcome.duplicates.push(entry.id);
          }
        }
        await this.writeRows(trx, nodeId, taken);
      });
    } catch (err) {
      const cause = describeError(err);
      // PostgreSQL cancels a statement with 57014. Splitting a cancelled page
      // into individual transactions amplifies load and overrides cancellation.
      // The transaction may have claimed IDs before the rollback. None of
      // those claims are receipts, including tentative duplicates.
      const cancelled = !!err && typeof err === 'object' && 'code' in err && err.code === '57014';
      if (!began || cancelled) {
        return {
          ...(cancelled && { cancelled: true }),
          outcome: { accepted: [], duplicates: [], discarded: [], failed: entries.map(entry => entry.id) },
          causes: new Map([[cause, entries.length]]),
        };
      }
      this.logger.debug(
        { nodeId, entries: entries.length, error: cause },
        'Sync batch refused as a whole — ingesting it entry by entry',
      );
      return this.ingestEntryByEntry(nodeId, entries);
    }

    this.recordMetrics(nodeId, taken);
    return { outcome, causes: new Map() };
  }

  /**
   * One transaction per entry: the road for a batch the database refused.
   *
   * Slow on purpose. Each entry succeeds or fails on its own, so the one the
   * database will never store is named, discarded and released, and a
   * failure that may pass is left for the next pull — while everything else
   * in the batch is taken.
   */
  private async ingestEntryByEntry(
    nodeId: string,
    entries: SyncBatch['entries'],
  ): Promise<{ outcome: IngestOutcome; causes: Map<string, number> }> {
    const outcome: IngestOutcome = { accepted: [], duplicates: [], failed: [], discarded: [] };
    // Why entries were refused, and how many times each reason came up. A
    // thousand entries failing on one dead database is ONE event; naming the
    // reason per entry buried the cause under its own repetitions.
    const causes = new Map<string, number>();

    for (const entry of entries) {
      try {
        // Claim the entry, then ingest it, in one transaction. A failure
        // rolls the claim back, so the entry is retried rather than recorded
        // as taken; a conflicting claim means this batch repeats one already
        // applied, which is what "idempotent" was always supposed to mean.
        const result = await this.claimAndIngest(nodeId, entry);
        if (result === 'duplicate') outcome.duplicates.push(entry.id);
        else if (result === 'discarded') outcome.discarded.push(entry.id);
        else {
          outcome.accepted.push(entry.id);
          this.recordMetrics(nodeId, [entry]);
        }
      } catch (err) {
        // Not marked delivered. The slave keeps it and offers it again —
        // previously this warning was the only trace of an entry that had
        // just been dropped on both sides.
        outcome.failed.push(entry.id);
        // `(err as Error).message` was the empty string for the commonest
        // failure of all — an unreachable database arrives as an
        // `AggregateError` whose reasons live in `.errors`. 76 659 records in
        // one hour carried `error: ""`, while the cause was named in three
        // lines of the file next to it.
        const cause = describeError(err);
        causes.set(cause, (causes.get(cause) ?? 0) + 1);
        this.logger.debug(
          { nodeId, entryId: entry.id, category: entry.category, error: cause },
          'Failed to ingest sync entry — left unacknowledged for retry'
        );
      }
    }

    return { outcome, causes };
  }

  /**
   * Claim entries for this node; the ids that come back are the new ones.
   *
   * Sorted, so that two transactions claiming overlapping batches take the
   * ledger's rows in the same order and cannot deadlock on each other.
   */
  private async claimAll(db: SyncExecutor, nodeId: string, entries: SyncBatch['entries']): Promise<Set<string>> {
    const byId = new Map<string, IngestEntry>();
    for (const entry of entries) if (!byId.has(entry.id)) byId.set(entry.id, entry);
    const rows = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id))
      .map(entry => ({ nodeId, entryId: entry.id, outcome: this.receiptOutcome(entry.category) }));
    const claimed = new Set<string>();
    for (const part of statementsOf(rows)) {
      const taken = await db
        .insertInto('sync_ingested')
        .values(part)
        .onConflict((oc) => oc.columns(['nodeId', 'entryId']).doNothing())
        .returning('entryId')
        .execute();
      for (const row of taken) claimed.add(String(row.entryId));
    }
    return claimed;
  }

  /**
   * Store claimed entries in the tables the console reads, one statement per
   * table (per `MAX_BOUND_PARAMETERS` rows). Both roads write through here,
   * so an entry lands as the same row whichever one took it.
   */
  private async writeRows(db: Transaction<OmnitronDatabase>, nodeId: string, entries: SyncBatch['entries']): Promise<void> {
    const metrics: MetricSample[] = [];
    const logs: Insertable<OmnitronDatabase['logs']>[] = [];
    const alerts: Insertable<OmnitronDatabase['alert_events']>[] = [];
    const traces: Insertable<OmnitronDatabase['traces']>[] = [];
    const unknown: IngestEntry[] = [];

    for (const entry of entries) {
      switch (entry.category) {
        case 'metrics':
          metrics.push(this.metricSample(nodeId, entry));
          break;
        case 'logs':
          logs.push(logRow(nodeId, entry));
          break;
        case 'alerts':
          if (entry.payload['format'] === STORAGE_ALERT_FORMAT) await projectStorageAlert(db, nodeId, entry.payload);
          else if (entry.payload['format'] === CRITICAL_ALERT_FORMAT) await projectCriticalAlert(db, nodeId, entry.payload);
          else alerts.push(alertRow(nodeId, entry));
          break;
        case 'traces':
          traces.push(traceRow(nodeId, entry));
          break;
        case 'events':
        case 'state':
          // Stored as logs. The category itself is not kept: `logs` has no
          // column for it, and the `_category` this path once added to the
          // payload reached none.
          logs.push(logRow(nodeId, entry));
          break;
        default:
          unknown.push(entry);
          break;
      }
    }

    if (logs.length) await assertLogDurability(db);
    for (const part of statementsOf(logs)) await db.insertInto('logs').values(part).execute();
    for (const part of statementsOf(alerts)) await db.insertInto('alert_events').values(part).execute();
    for (const part of statementsOf(traces)) await db.insertInto('traces').values(part).execute();
    if (metrics.length) {
      if (!this.metricsStorage) throw new Error('Persistent metric storage is unavailable; payloads remain pending on the node');
      await this.metricsStorage.writeInTransaction(db, metrics, nodeId);
    }

    if (unknown.length > 0) {
      // An unknown category is not a failure to retry — retrying cannot make
      // it known. It is claimed and dropped, so the slave releases it, and
      // said at warning level rather than debug: a category the master does
      // not understand means the two are out of step.
      this.logger.warn(
        {
          nodeId,
          entries: unknown.length,
          categories: [...new Set(unknown.map((e) => e.category))],
          firstEntryId: unknown[0]!.id,
        },
        'Unknown sync category — entries discarded'
      );
    }
  }

  /** Update live exposition after the payload and receipt commit atomically. */
  private recordMetrics(nodeId: string, entries: SyncBatch['entries']): void {
    if (!this.metricsRegistry) return;
    for (const entry of entries) {
      if (entry.category !== 'metrics') continue;
      try {
        this.metricsRegistry.record(this.metricSample(nodeId, entry));
      } catch (err) {
        // The sample and receipt have already committed. Projection cannot undo that or skip later samples.
        this.logger.warn({ nodeId, entryId: entry.id, error: describeError(err) }, 'Failed to expose a committed remote metric');
      }
    }
  }

  /**
   * Record the entry as taken and ingest it, atomically.
   *
   * Returns `'duplicate'` when the master already holds it — a retry after a
   * lost acknowledgement, which is delivery, not failure. Throws when
   * ingestion fails, leaving nothing recorded.
   */
  private receiptOutcome(category: SyncCategory): 'committed' | 'discarded' | 'unverified' {
    return ['metrics', 'logs', 'alerts', 'traces', 'events', 'state'].includes(category) ? 'committed' : 'discarded';
  }

  private metricSample(nodeId: string, entry: IngestEntry): MetricSample {
    try {
      return replicatedMetric(nodeId, entry);
    } catch (cause) {
      // Malformed telemetry is a permanent refusal; database/network failures are retryable.
      throw Object.assign(new Error(`Invalid replicated metric: ${describeError(cause)}`), { code: '22023' });
    }
  }

  private async claimAndIngest(
    nodeId: string,
    entry: { id: string; category: SyncCategory; payload: Record<string, unknown>; createdAt: string }
  ): Promise<'accepted' | 'duplicate' | 'discarded'> {
    try {
      return await this.claimAndIngestOnce(nodeId, entry);
    } catch (err) {
      if (classifyIngestFailure(err) !== 'permanent') throw err;

      // The database says this entry can never be stored. Leaving it
      // unacknowledged would offer it again on every sweep, forever, with
      // everything behind it in the buffer waiting — and the only symptom is
      // one "Sync pull stalled" line per pull.
      //
      // The claim is made in its own transaction because the one above rolled
      // back with the failure, taking the claim with it. Claiming it here is
      // what stops it coming back.
      const recorded = await this.db
        .insertInto('sync_ingested')
        .values({ nodeId, entryId: entry.id, outcome: 'discarded' })
        .onConflict((oc) => oc.columns(['nodeId', 'entryId']).doNothing())
        .returning('entryId').executeTakeFirst();
      if (!recorded) return 'duplicate'; // The canonical receipt decides which outcome won.


      // ERROR, with everything needed to find the entry: this is data that
      // will never arrive, and the node has been told to forget it.
      this.logger.error(
        { nodeId, entryId: entry.id, category: entry.category, error: (err as Error).message },
        'Sync entry rejected permanently — discarded so the buffer can drain',
      );
      return 'discarded';
    }
  }

  private async claimAndIngestOnce(
    nodeId: string,
    entry: { id: string; category: SyncCategory; payload: Record<string, unknown>; createdAt: string }
  ): Promise<'accepted' | 'duplicate'> {
    return this.db.transaction().execute(async (trx) => {
      const claim = await trx
        .insertInto('sync_ingested')
        .values({ nodeId, entryId: entry.id, outcome: this.receiptOutcome(entry.category) })
        .onConflict((oc) => oc.columns(['nodeId', 'entryId']).doNothing())
        .returning('entryId')
        .executeTakeFirst();

      if (!claim) return 'duplicate';

      await this.writeRows(trx, nodeId, [entry]);
      return 'accepted';
    });
  }

  // ===========================================================================
  // Master-Side: the ledger's window
  // ===========================================================================

  /**
   * Arm the next ledger pass: in an hour, or in a minute when the last one
   * hit its ceiling and more is waiting. Chained rather than an interval, so
   * the cadence is decided with the last pass's result in hand.
   */
  private scheduleLedgerPrune(delayMs: number): void {
    if (this.ledgerTimer) clearTimeout(this.ledgerTimer);
    if (this.disposed) return;

    this.ledgerTimer = setTimeout(() => {
      void this.pruneLedger().then((removed) => {
        if (this.disposed) return;
        const plan = planRetention(LEDGER_WINDOW_DAYS);
        this.scheduleLedgerPrune(plan && (this.expiry.more || removed >= plan.maxThisPass) ? LEDGER_BACKLOG_INTERVAL_MS : LEDGER_INTERVAL_MS);
      });
    }, delayMs);
    this.ledgerTimer.unref();
  }

  /**
   * Forget claims older than the dedup window (`LEDGER_WINDOW_DAYS`), in
   * bounded batches, and say how many went.
   *
   * `sync_ingested` was written on every entry and pruned by nothing: 9.9
   * million rows, 2.2 GB, and ~3.3 million more a day per node, beside an
   * index on `ingestedAt` whose migration says it is there «for pruning». A
   * claim is needed only while its node may offer the entry again — see the
   * window's own comment for why a day covers that.
   *
   * PostgreSQL locks the oldest eligible tuples and consumes their physical
   * addresses in one statement. A busy page yields to the live writer.
   *
   * Said at info whenever it removed something, with the oldest claim left:
   * a month from now, «the ledger is stable» must be tellable from «the
   * pruner never ran» by reading the log rather than the code.
   */
  async pruneLedger(plan: RetentionPlan | null = planRetention(LEDGER_WINDOW_DAYS)): Promise<number> {
    if (!plan || this.disposed) return 0;

    let removed = 0;
    try {
      await this.expiry.run(this.db, plan, () => this.disposed, total => { removed = total; });

      if (removed > 0) {
        const left = await this.db
          .selectFrom('sync_ingested')
          .select((eb) => eb.fn.min('ingestedAt').as('oldest'))
          .executeTakeFirst();
        this.logger.info(
          {
            removed,
            cutoff: plan.cutoff.toISOString(),
            oldestKept: left?.oldest ? toIsoUtc(left.oldest) : null,
            windowDays: LEDGER_WINDOW_DAYS,
          },
          'Pruned sync ledger claims past the dedup window'
        );
      } else if (!this.expiry.more) {
        this.logger.debug({ cutoff: plan.cutoff.toISOString() }, 'Sync ledger holds nothing past the dedup window');
      }
    } catch (err) {
      // A pruner that keeps failing is the ledger growing again, quietly.
      this.logger.error({ error: describeError(err), removed }, 'Sync ledger prune failed');
    }
    return removed;
  }

  // ===========================================================================
  // Rate Limiting (master-side)
  // ===========================================================================

  private checkRateLimit(nodeId: string): boolean {
    const now = Date.now();
    let entry = this.rateLimits.get(nodeId);

    if (!entry || now - entry.windowStart > 60_000) {
      entry = { windowStart: now, count: 0 };
      this.rateLimits.set(nodeId, entry);
    }

    entry.count++;
    this.cleanupRateLimits();
    return entry.count <= RATE_LIMIT_PER_MINUTE;
  }

  /** Remove rate limit entries older than 2 minutes to prevent memory leaks. */
  private cleanupRateLimits(): void {
    const cutoff = Date.now() - 120_000;
    for (const [nodeId, entry] of this.rateLimits) {
      if (entry.windowStart < cutoff) {
        this.rateLimits.delete(nodeId);
      }
    }
  }

  // ===========================================================================
  // Status
  // ===========================================================================

  async getStatus(): Promise<ISyncStatus> {
    let pendingItems = 0;
    let bufferSize = 0;
    let oldestPendingAgeMs: number | null = null;
    let lastSyncAt = this.lastSyncAt;
    let tracked: Awaited<ReturnType<typeof readReplicationEvidence>> | null = null;
    let reconciliationError: string | undefined;

    if (this.role === 'slave') {
      tracked = await this.replicationEvidence();
      if (tracked) {
        ({ pendingItems, bufferSize, oldestPendingAgeMs } = tracked);
        // A fresh process only has the persisted timestamp. Leave the
        // database evidence untouched when a local completion is newer.
        if (tracked.lastSyncAt !== null && (lastSyncAt === null || tracked.lastSyncAt > lastSyncAt))
          lastSyncAt = tracked.lastSyncAt;
        try {
          const reconciled = (await this.getReconciliationSummaries()).find(r => r.nodeId === this.nodeId && r.epoch === tracked!.evidence.epoch);
          if (reconciled) tracked.evidence.reconciliation = { ...reconciled, scope: 'source' };
        } catch (error) { reconciliationError = describeError(error); }
      } else {
        const { sql } = await import('kysely');
        const result = await this.db.selectFrom('sync_buffer').select(eb => [
          eb.fn.count('id').as('count'), eb.fn.min('createdAt').as('oldest'),
          sql<number>`coalesce(sum(octet_length(cast(payload as text))), 0)`.as('bytes'),
        ]).where('syncedAt', 'is', null).executeTakeFirst();
        pendingItems = Number(result?.count ?? 0);
        bufferSize = Number(result?.bytes ?? 0);
        if (result?.oldest != null) oldestPendingAgeMs = Math.max(0, Date.now() - Date.parse(toIsoUtc(result.oldest)));
      }
    }

    return {
      connected: false, // Legacy reverse-channel field. Connectivity is observed by the controller.
      lastSyncAt, pendingItems, oldestPendingAgeMs,
      lastSyncAgeMs: lastSyncAt === null ? null : Math.max(0, Date.now() - lastSyncAt),
      deliveryRatePerSecond: this.deliveryRate(Date.now()),
      bufferSize, bufferSizeAccuracy: 'measured',
      ...(tracked && { evidence: tracked.evidence, retainedBufferSize: tracked.retainedBufferSize }),
      ...(reconciliationError && { reconciliationError }),
      lastError: null,
      failedAttempts: 0,
    };
  }
}
