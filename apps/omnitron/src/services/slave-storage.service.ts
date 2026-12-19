import { OMNITRON_HOME } from '../config/defaults.js';
/**
 * SlaveStorageService — SQLite-backed local storage for slave daemons
 *
 * Slave daemons run WITHOUT PostgreSQL/Docker. All local data is stored
 * in a single SQLite database using Kysely through titan-database.
 *
 * Tables:
 *   - metrics_raw: time-series metrics (cpu, memory, rpc, custom)
 *   - sync_buffer: WAL for slave→master data replication
 *   - logs: structured log entries (buffered locally)
 *
 * Location: ~/.omnitron/data/slave.db
 *
 * Features:
 *   - WAL mode for concurrent reads/writes
 *   - Auto-creates tables on first use
 *   - Used by: titan-metrics (SQLiteMetricsStorage), SyncService, LogCollector
 *   - Zero Docker dependency
 */

import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { Kysely, sql } from 'kysely';
import { WorkerSqliteDialect } from '@omnitron-dev/titan-database/sqlite-worker';
import { serialiseDates } from '../database/sqlite-date-binding.js';
import { DEFAULT_ALERT_RULES } from '../database/migrations/011_alerts_nobody_had_to_write.js';
import { DISK_ALERT_RULE } from '../database/migrations/012_a_disk_nobody_watched.js';
import { STORAGE_ALERT_RULE } from '../database/migrations/018_host_storage_alert.js';
import { migrateSlaveDb } from '../database/slave-migrations/index.js';
import { preparePendingAlerts } from './pending-alerts.js';
import type { ILogger } from '@omnitron-dev/titan/module/logger';


const DATA_DIR = path.join(OMNITRON_HOME, 'data');
const DEFAULT_DB_PATH = path.join(DATA_DIR, 'slave.db');

/** The alert rules a node seeds: the master's critical defaults (see `createAlertTables`). */
const BOOTSTRAP_ALERT_RULES = [
  ...DEFAULT_ALERT_RULES.filter((rule) => rule.severity === 'critical'),
  DISK_ALERT_RULE,
];
export const NODE_ALERT_RULES = [...BOOTSTRAP_ALERT_RULES, STORAGE_ALERT_RULE];

// =============================================================================
// Schema
// =============================================================================

export interface SlaveDatabase {
  metrics_raw: {
    id: number;
    timestamp: number;
    nodeId: string | null;
    app: string;
    name: string;
    value: number;
    labels: string | null;
  };
  sync_buffer: {
    id: number;
    category: string;
    payload: string;
    createdAt: string;
    syncedAt: string | null;
  };
  logs: {
    id: string;
    timestamp: string;
    nodeId: string | null;
    app: string;
    level: string;
    message: string;
    labels: string | null;
    traceId: string | null;
    spanId: string | null;
    metadata: string | null;
  };
  /**
   * The node's own alerts — the master's `alert_rules` / `alert_events`
   * (migrations 001, 013), in SQLite: booleans as 0/1, times and JSON as text.
   */
  alert_rules: {
    id: string;
    name: string;
    expression: string;
    type: string;
    severity: string;
    forDuration: number | null;
    annotations: string | null;
    labels: string | null;
    enabled: number;
    lastEvaluatedAt: string | null;
    createdAt: string;
    updatedAt: string;
  };
  alert_events: {
    originNode: string | null;
    legacyOrigin: number;
    id: string;
    ruleId: string;
    status: string;
    value: string | null;
    annotations: string | null;
    firedAt: string;
    resolvedAt: string | null;
    acknowledgedAt: string | null;
    acknowledgedBy: string | null;
    deliveredAt: string | null;
    resolveDeliveredAt: string | null;
    deliveryError: string | null;
  };
}

// =============================================================================
// Service
// =============================================================================

// Fingerprint of the five trigger definitions from 001_replication_evidence
// in sqlite_schema name order, with whitespace normalized. A name alone
// cannot distinguish the old byte counters from the receipt-aware triggers.
const TRACKED_BUFFER_TRIGGERS = 'd4d8b87a3cea708e2731f8a105c1c903587c7b746d5f912b4cf200f75f87a6bd';

async function hasTrackedBuffer(db: Kysely<SlaveDatabase>): Promise<boolean> {
  const triggers = await sql<{ sql: string }>`SELECT sql FROM sqlite_schema WHERE type = 'trigger'
    AND name IN ('sync_buffer_immutable', 'sync_buffer_stats_insert', 'sync_buffer_stats_update',
                  'sync_buffer_stats_delete', 'sync_buffer_stats_seed') ORDER BY name`.execute(db);
  const ddl = triggers.rows.map(row => row.sql).join(' ').replace(/\s+/g, ' ').trim();
  if (createHash('sha256').update(ddl).digest('hex') !== TRACKED_BUFFER_TRIGGERS) return false;
  // The sequence also covers rows already removed by retention. Both existence
  // checks seek directly into the (syncedAt, id) index, including on an empty queue.
  const counters = await sql`SELECT 1 FROM sync_buffer_stats s JOIN sync_replication_state r ON r.id=s.id
    WHERE s.id=1 AND r.producedThrough=coalesce((SELECT seq FROM sqlite_sequence WHERE name='sync_buffer'),0)
      AND s.totalRows >= s.syncedRows AND s.syncedRows >= 0
      AND s.totalBytes >= s.pendingBytes AND s.pendingBytes >= 0
      AND (s.totalRows > 0) = EXISTS(SELECT 1 FROM sync_buffer)
      AND (s.syncedRows > 0) = EXISTS(SELECT 1 FROM sync_buffer WHERE syncedAt IS NOT NULL)
      AND (s.totalRows > s.syncedRows) = EXISTS(SELECT 1 FROM sync_buffer WHERE syncedAt IS NULL)
      AND (s.syncedRows > 0 OR s.totalBytes = s.pendingBytes)
      AND (s.totalRows > s.syncedRows OR s.pendingBytes = 0)`.execute(db);
  return counters.rows.length === 1;
}

export class SlaveStorageService {
  private db: Kysely<SlaveDatabase> | null = null;
  private initialized = false;
  private initialization: Promise<Kysely<SlaveDatabase>> | null = null;

  constructor(
    private readonly logger: ILogger,
    private readonly dbPath: string = DEFAULT_DB_PATH,
  ) {}

  /**
   * Get the Kysely instance (lazy-creates on first access).
   * Returns a typed Kysely<SlaveDatabase> ready for queries.
   */
  async getDb(): Promise<Kysely<SlaveDatabase>> {
    if (this.db && this.initialized) return this.db;
    this.initialization ??= this.initialize().catch(async error => {
      await this.db?.destroy();
      this.db = null;
      this.initialized = false;
      throw error;
    }).finally(() => { this.initialization = null; });
    return this.initialization;
  }

  private async initialize(): Promise<Kysely<SlaveDatabase>> {

    await mkdir(path.dirname(this.dbPath), { recursive: true });
    this.db = new Kysely<SlaveDatabase>({ dialect: new WorkerSqliteDialect(this.dbPath, serialiseDates) });
    await sql`PRAGMA busy_timeout = 5000`.execute(this.db);
    await sql`PRAGMA journal_mode = WAL`.execute(this.db);
    await sql`PRAGMA synchronous = FULL`.execute(this.db);
    await sql`PRAGMA foreign_keys = ON`.execute(this.db);

    // Auto-create tables
    if (!this.initialized) {
      await this.createTables();
      this.initialized = true;
      this.logger.info({ path: this.dbPath }, 'Slave SQLite storage initialized');
    }

    return this.db;
  }

  /**
   * Close the database connection.
   */
  async dispose(): Promise<void> {
    await this.initialization?.catch(() => {});
    if (this.db) {
      await this.db.destroy();
      this.db = null;
      this.initialized = false;
    }
  }

  // ===========================================================================
  // Private — Schema Creation
  // ===========================================================================

  private async createTables(): Promise<void> {
    if (!this.db) return;

    // metrics_raw — AUTOINCREMENT id (metrics inserted without explicit id)
    await sql`
      CREATE TABLE IF NOT EXISTS metrics_raw (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp REAL NOT NULL,
        nodeId TEXT,
        app TEXT NOT NULL,
        name TEXT NOT NULL,
        value REAL NOT NULL,
        labels TEXT
      )
    `.execute(this.db);

    await sql`
      CREATE INDEX IF NOT EXISTS idx_metrics_ts_app_name
      ON metrics_raw (timestamp, app, name)
    `.execute(this.db);

    // sync_buffer — AUTOINCREMENT id (entries created by SyncService without explicit id)
    await sql`
      CREATE TABLE IF NOT EXISTS sync_buffer (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        category TEXT NOT NULL,
        payload TEXT NOT NULL,
        -- ISO-8601 UTC, not datetime('now').
        --
        -- datetime('now') writes "2026-09-15 06:01:37": UTC, stating so
        -- nowhere. This column is replicated to the master and inserted into
        -- a timestamptz, where Postgres resolves an offset-less timestamp
        -- in the session's TimeZone — so the value only survives while that
        -- happens to be UTC. It also disagreed with syncedAt in the same
        -- row, which a bound Date writes in ISO form.
        --
        -- CREATE TABLE IF NOT EXISTS leaves an existing table's default
        -- alone, so this fixes new slaves only; toIsoUtc at the wire
        -- boundary is what repairs the ones already running.
        createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        syncedAt TEXT
      )
    `.execute(this.db);

    await sql`
      CREATE INDEX IF NOT EXISTS idx_sync_pending
      ON sync_buffer (syncedAt, createdAt)
    `.execute(this.db);

    await this.createBufferStats();
    await this.createAlertTables();
    await migrateSlaveDb(this.db as Kysely<unknown>);
    await preparePendingAlerts(this.db);

    // logs — column names match OmnitronDatabase.LogsTable (camelCase)
    // id is TEXT (UUID) to match PG schema — allows LogCollectorService to work unchanged
    await sql`
      CREATE TABLE IF NOT EXISTS logs (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        nodeId TEXT,
        app TEXT NOT NULL,
        level TEXT NOT NULL DEFAULT 'info',
        message TEXT NOT NULL DEFAULT '',
        labels TEXT,
        traceId TEXT,
        spanId TEXT,
        metadata TEXT
      )
    `.execute(this.db);

    await sql`
      CREATE INDEX IF NOT EXISTS idx_logs_ts_app_level
      ON logs (timestamp, app, level)
    `.execute(this.db);
  }

  /**
   * What the replication buffer holds — its payload bytes, rows and rows
   * already delivered — kept in one row by the buffer's own triggers.
   *
   * The buffer's bound (`SyncService.enforceBufferBounds`) needs those three
   * figures every thirty seconds, and asked for them with a pass over the
   * whole table: `sum(octet_length(payload))` across every row, delivered
   * ones included, which the buffer keeps for a day. On the test node,
   * 2026-09-22, that was 4 019 288 rows and 395–399 ms per pass — on the
   * daemon's event loop, since better-sqlite3 is synchronous, so every RPC
   * the node answered could wait behind it, twice a minute, for as long as
   * the node ran. The cost grows with the table, and the table is largest
   * exactly when the node has been cut off from its master.
   *
   * Triggers, rather than figures kept in the process: the table is written
   * by more than one statement shape — inserts, the ack's update, the
   * routine delete and the eviction's subquery — and a count kept beside
   * the writer is right only for the writers somebody remembered. A trigger
   * sees every one of them, including a DELETE nobody has written yet.
   *
   * A normal backend handoff must not scan the outbox twice. In the
   * transaction that checks the schema, reuse counters only for the known
   * trigger set with a matching write frontier. A legacy database, a restore
   * with missing triggers or inconsistent counters still needs a recount.
   */
  private async createBufferStats(): Promise<void> {
    if (!this.db) return;

    await this.db.transaction().execute(async (trx) => {
      if (await hasTrackedBuffer(trx)) return;
      await sql`
        CREATE TABLE IF NOT EXISTS sync_buffer_stats (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          totalBytes INTEGER NOT NULL,
          totalRows INTEGER NOT NULL,
          syncedRows INTEGER NOT NULL
        )
      `.execute(trx);

      await sql`
        CREATE TRIGGER IF NOT EXISTS sync_buffer_stats_insert AFTER INSERT ON sync_buffer
        BEGIN
          UPDATE sync_buffer_stats SET
            totalBytes = totalBytes + octet_length(NEW.payload),
            totalRows = totalRows + 1,
            syncedRows = syncedRows + (NEW.syncedAt IS NOT NULL)
          WHERE id = 1;
        END
      `.execute(trx);

      await sql`
        CREATE TRIGGER IF NOT EXISTS sync_buffer_stats_delete AFTER DELETE ON sync_buffer
        BEGIN
          UPDATE sync_buffer_stats SET
            totalBytes = totalBytes - octet_length(OLD.payload),
            totalRows = totalRows - 1,
            syncedRows = syncedRows - (OLD.syncedAt IS NOT NULL)
          WHERE id = 1;
        END
      `.execute(trx);

      await sql`
        CREATE TRIGGER IF NOT EXISTS sync_buffer_stats_update AFTER UPDATE OF payload, syncedAt ON sync_buffer
        BEGIN
          UPDATE sync_buffer_stats SET
            totalBytes = totalBytes - octet_length(OLD.payload) + octet_length(NEW.payload),
            syncedRows = syncedRows - (OLD.syncedAt IS NOT NULL) + (NEW.syncedAt IS NOT NULL)
          WHERE id = 1;
        END
      `.execute(trx);

      await sql`
        INSERT OR REPLACE INTO sync_buffer_stats (id, totalBytes, totalRows, syncedRows)
        SELECT 1, coalesce(sum(octet_length(payload)), 0), count(*), count(syncedAt) FROM sync_buffer
      `.execute(trx);
    });
  }

  /**
   * The node's own alerts, kept where its metrics are.
   *
   * A node daemon runs without Postgres, and the alert engine lived only on
   * the master (`daemon.module.ts`: "master only — requires PG"), so the test
   * stack's alerts were evaluated by nobody: its log said `alert-evaluation —
   * no alert service` at every start (omni-3f, 2026-09-30). The owner chose
   * that a node counts its own alarms, here, independent of the Mac and of
   * the stack's own Postgres — an alarm stored in the Postgres it is about
   * would be lost exactly when that Postgres goes.
   *
   * Bootstrap the original critical defaults from migrations 011 and 012.
   * Versioned node migrations then install new rules, including storage health, once.
   */
  private async createAlertTables(): Promise<void> {
    if (!this.db) return;
    const iso = sql.raw(`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`);
    await sql`
      CREATE TABLE IF NOT EXISTS alert_rules (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        name TEXT NOT NULL UNIQUE,
        expression TEXT NOT NULL,
        type TEXT NOT NULL,
        severity TEXT NOT NULL,
        forDuration INTEGER,
        annotations TEXT,
        labels TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        lastEvaluatedAt TEXT,
        createdAt TEXT NOT NULL DEFAULT ${iso},
        updatedAt TEXT NOT NULL DEFAULT ${iso}
      )
    `.execute(this.db);
    await sql`
      CREATE TABLE IF NOT EXISTS alert_events (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        ruleId TEXT NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        value TEXT,
        annotations TEXT,
        firedAt TEXT NOT NULL DEFAULT ${iso},
        resolvedAt TEXT,
        acknowledgedAt TEXT,
        acknowledgedBy TEXT,
        deliveredAt TEXT,
        resolveDeliveredAt TEXT,
        deliveryError TEXT
      )
    `.execute(this.db);
    await sql`
      CREATE INDEX IF NOT EXISTS idx_alert_events_rule_status
      ON alert_events (ruleId, status)
    `.execute(this.db);

    for (const rule of BOOTSTRAP_ALERT_RULES) {
      await sql`
        INSERT OR IGNORE INTO alert_rules (name, expression, type, severity, forDuration, annotations, enabled)
        VALUES (${rule.name}, ${rule.expression}, ${rule.type}, ${rule.severity}, ${rule.forDuration},
                ${JSON.stringify({ summary: rule.summary })}, 1)
      `.execute(this.db);
    }
  }
}
