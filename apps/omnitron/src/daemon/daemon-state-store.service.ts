import { OMNITRON_HOME } from '../config/defaults.js';
/**
 * DaemonStateStore — unified SQLite-backed persistence for daemon-
 * local state that must survive daemon restarts.
 *
 * Why SQLite (not OMNITRON_DB / PostgreSQL):
 * ==========================================
 * Daemon boots BEFORE infrastructure (Docker containers including
 * PostgreSQL are provisioned BY the daemon). Daemon state has to be
 * readable during the pre-infrastructure boot phase, so persistence
 * via PostgreSQL would create a chicken-and-egg loop. SQLite (via
 * `better-sqlite3`) ships in-process, has no boot-order dependency,
 * provides WAL-mode crash-safe transactions, and Kysera gives the
 * same typed-query surface our other state uses.
 *
 * What lives here (T-7 in the audit):
 * ====================================
 * Previously these were five separate `fs.writeFileSync(JSON)`
 * surfaces with no transactional semantics across writes:
 *
 *   1. PersistedAppState  ← state-store.ts  (process registry for
 *                          crash-recovery + reconcile-on-boot)
 *   2. PidLock            ← pid-manager.ts (daemon PID file +
 *                          signature)
 *   3. ProjectRegistryEntry ← project.service.ts (registered projects)
 *   4. NodeRegistryEntry  ← node-manager.service.ts (fleet nodes)
 *   5. SecretsBlob        ← secrets.service.ts (encrypted secret store)
 *
 * Migrating each onto one transactional store eliminates the torn-
 * write risk a single fs.writeFileSync had (kill -9 mid-write left
 * truncated JSON; the daemon then booted with an empty registry and
 * every supervised app was treated as new).
 *
 * Schema is kept deliberately key-value where the workload allows
 * it (state_kv) and properly normalized only where queries need it
 * (projects, nodes). All schemas are auto-migrated on first open;
 * adding a new key never requires a separate migration step.
 */

import path from 'node:path';
import { openSqliteDatabase } from '@omnitron-dev/titan-database/sqlite';
import { Kysely, SqliteDialect, sql } from 'kysely';
import type { ILogger } from '@omnitron-dev/titan/module/logger';
import { ensurePrivateDir, sealSqliteFiles } from '../shared/private-files.js';

// =============================================================================
// Schema
// =============================================================================

export interface DaemonStateDatabase {
  /**
   * Generic key-value store. Used for state-store (persisted process
   * registry), pid-lock (daemon PID + signature), secrets blob, and
   * any other small singleton JSON document. `key` is the namespace,
   * `value` is JSON-encoded.
   */
  state_kv: {
    key: string;
    value: string;
    updated_at: string;
  };

  /**
   * Project registry. Each row = one registered ecosystem project
   * with its filesystem path + last-known config hash for change
   * detection.
   */
  projects: {
    name: string;
    path: string;
    config_hash: string | null;
    added_at: string;
    last_seen: string;
  };

  /**
   * Fleet nodes — replaces node-manager's in-memory + JSON file
   * registry. Master daemons store every slave they've shaken hands
   * with; slaves persist their master connection here so a slave
   * restart re-establishes the link without operator intervention.
   */
  nodes: {
    id: string;
    name: string;
    host: string;
    port: number;
    role: string; // 'master' | 'slave'
    status: string; // 'online' | 'offline' | 'unknown'
    last_heartbeat: string | null;
    metadata: string | null; // JSON
    added_at: string;
    updated_at: string;
  };

  /**
   * Backup index — backup.service writes one row per completed
   * snapshot. The bytes themselves live on disk (the .tar.gz under
   * ~/.omnitron/backups/), but the index of `which backup belongs to
   * which app + when + bytes` lives here so the listing is fast and
   * survives daemon restart without re-scanning the backup dir.
   */
  backups: {
    id: string;
    app: string;
    path: string;
    size_bytes: number;
    created_at: string;
    metadata: string | null; // JSON
  };
}

// =============================================================================
// Service
// =============================================================================

export class DaemonStateStore {
  private db: Kysely<DaemonStateDatabase> | null = null;
  /**
   * Raw better-sqlite3 Database — exposed for callers that need
   * synchronous reads (ProjectRegistry's constructor-time load,
   * pid-manager's pre-DI bootstrap, etc.). Same connection the
   * Kysely instance wraps; same WAL settings; same lifetime.
   * `null` until the first `init()` / `getDb()`.
   */
  private rawSqlite: import('better-sqlite3').Database | null = null;
  private initialized = false;
  /** Resolved absolute path — cached so callers can log/probe it. */
  public readonly dbPath: string;

  constructor(
    private readonly logger: ILogger,
    dbPath: string = path.join(OMNITRON_HOME, 'data/daemon-state.db'),
  ) {
    this.dbPath = dbPath;
  }

  /**
   * Force-open the database synchronously and return the raw
   * better-sqlite3 handle. Callable from constructor-style code
   * paths that can't await (legacy ProjectRegistry, pid-manager).
   * Idempotent — subsequent calls return the cached handle.
   */
  initSync(): import('better-sqlite3').Database {
    if (this.rawSqlite) return this.rawSqlite;
    ensurePrivateDir(path.dirname(this.dbPath));
    const database = openSqliteDatabase(this.dbPath);
    database.pragma('journal_mode = WAL');
    database.pragma('busy_timeout = 5000');
    database.pragma('synchronous = NORMAL');
    // better-sqlite3 creates the file at 0644 under a default umask, and this
    // one holds the encrypted secrets, the project registry and the backup
    // index. Sealed after the WAL pragma, because that is what creates the
    // `-wal` and `-shm` sidecars — and they carry the same rows as the file
    // they sit beside.
    sealSqliteFiles(this.dbPath);
    this.rawSqlite = database;
    // Apply DDL synchronously via raw exec — Kysely's sql tagged
    // template requires the async wrapper. The schema is small
    // enough that we can inline the CREATE TABLE statements here.
    this.createTablesSync(database);
    this.initialized = true;
    this.logger.info({ path: this.dbPath }, 'Daemon state store initialized (sync)');
    return database;
  }

  /**
   * Sync KV read. Requires `initSync()` or `getDb()` to have
   * completed at least once. Returns null on missing key or
   * parse failure.
   */
  kvGetSync<T>(key: string, options: { strict?: boolean } = {}): T | null {
    const db = this.rawSqlite ?? this.initSync();
    const row = db.prepare('SELECT value FROM state_kv WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch (err) {
      if (options.strict) throw new Error(`Corrupt daemon state: ${key}`, { cause: err });
      this.logger.warn({ key, err: (err as Error).message }, 'state_kv: JSON parse failed (sync)');
      return null;
    }
  }

  /** Time at which the current value, including a legacy lifecycle hold, was committed. */
  kvUpdatedAtSync(key: string): string | null {
    const db = this.rawSqlite ?? this.initSync();
    const row = db.prepare('SELECT updated_at FROM state_kv WHERE key = ?').get(key) as { updated_at: string } | undefined;
    return row?.updated_at ?? null;
  }

  private durableTransaction<T>(operation: () => T): T {
    const db = this.rawSqlite ?? this.initSync();
    if (db.inTransaction) throw new Error('Daemon state is busy in another transaction; retry the operation');
    const previous = db.pragma('synchronous', { simple: true });
    db.pragma('synchronous = FULL');
    try {
      return db.transaction(operation).immediate();
    } finally {
      db.pragma(`synchronous = ${Number(previous)}`);
    }
  }

  /** Atomic read/compare/write for control-plane intent; returns only after a FULL WAL commit. */
  kvUpdateSync<T>(key: string, update: (current: T | null) => T): T {
    return this.durableTransaction(() => {
      const current = this.kvGetSync<T>(key, { strict: true });
      const next = update(current);
      this.kvSetSync(key, next);
      return next;
    });
  }

  /** Store the first receipt and recover that same record after a lost reply or a concurrent submission. */
  kvInsertOnceSync<T>(key: string, value: T): T {
    return this.durableTransaction(() => {
      this.initSync().prepare('INSERT INTO state_kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING')
        .run(key, JSON.stringify(value), new Date().toISOString());
      const retained = this.kvGetSync<T>(key, { strict: true });
      if (retained === null) throw Error('Missing retained control-plane receipt');
      return retained;
    });
  }

  /** Sync KV write. Same atomicity as kvSet via SQLite WAL. */
  kvSetSync<T>(key: string, value: T): void {
    const db = this.rawSqlite ?? this.initSync();
    const payload = JSON.stringify(value);
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO state_kv (key, value, updated_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    ).run(key, payload, now);
  }

  /** Sync KV delete. Idempotent — silent on missing key. */
  kvDeleteSync(key: string): void {
    const db = this.rawSqlite ?? this.initSync();
    db.prepare('DELETE FROM state_kv WHERE key = ?').run(key);
  }

  /**
   * Sync select-all from `projects`. ProjectRegistry calls this in
   * its constructor — keeps the legacy synchronous API while the
   * actual persistence is transactional under the hood.
   */
  selectProjectsSync(): Array<{
    name: string;
    path: string;
    config_hash: string | null;
    added_at: string;
    last_seen: string;
  }> {
    const db = this.rawSqlite ?? this.initSync();
    return db
      .prepare('SELECT name, path, config_hash, added_at, last_seen FROM projects ORDER BY added_at ASC')
      .all() as ReturnType<DaemonStateStore['selectProjectsSync']>;
  }

  /**
   * Sync upsert into `projects`. ProjectRegistry's add/persist
   * paths route through here so the row is durable as soon as the
   * caller's function returns — no fire-and-forget queue, no race
   * between persist() and the next list() reader.
   */
  upsertProjectSync(row: {
    name: string;
    path: string;
    config_hash?: string | null;
    added_at?: string;
    last_seen?: string;
  }): void {
    const db = this.rawSqlite ?? this.initSync();
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO projects (name, path, config_hash, added_at, last_seen) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT (name) DO UPDATE SET path = excluded.path, config_hash = excluded.config_hash, last_seen = excluded.last_seen',
    ).run(
      row.name,
      row.path,
      row.config_hash ?? null,
      row.added_at ?? now,
      row.last_seen ?? now,
    );
  }

  /** Compare a reviewed registry snapshot, change its rows and any related
   * intent under one write lock, then return the new catalogue revision. */
  commitProjectRegistrationSync(change: () => string): string {
    return this.durableTransaction(change);
  }

  /** Sync delete from `projects`. Idempotent. */
  deleteProjectSync(name: string): void {
    const db = this.rawSqlite ?? this.initSync();
    db.prepare('DELETE FROM projects WHERE name = ?').run(name);
  }

  // ===========================================================================
  // Backups — typed helpers backing backup.service.ts
  // ===========================================================================

  /**
   * Insert a backup metadata row. Called by `BackupService.createBackup`
   * after the .sql.gz file is on disk. Atomic — the row is durable as
   * soon as this returns, no .meta.json torn-write window.
   */
  insertBackupSync(row: {
    id: string;
    app: string;
    path: string;
    size_bytes: number;
    created_at?: string;
    metadata?: Record<string, unknown> | null;
  }): void {
    const db = this.rawSqlite ?? this.initSync();
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO backups (id, app, path, size_bytes, created_at, metadata) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      row.id,
      row.app,
      row.path,
      row.size_bytes,
      row.created_at ?? now,
      row.metadata ? JSON.stringify(row.metadata) : null,
    );
  }

  /** List backup rows, optionally filtered by app. Newest first. */
  selectBackupsSync(app?: string): Array<{
    id: string;
    app: string;
    path: string;
    size_bytes: number;
    created_at: string;
    metadata: string | null;
  }> {
    const db = this.rawSqlite ?? this.initSync();
    if (app) {
      return db
        .prepare('SELECT id, app, path, size_bytes, created_at, metadata FROM backups WHERE app = ? ORDER BY created_at DESC')
        .all(app) as ReturnType<DaemonStateStore['selectBackupsSync']>;
    }
    return db
      .prepare('SELECT id, app, path, size_bytes, created_at, metadata FROM backups ORDER BY created_at DESC')
      .all() as ReturnType<DaemonStateStore['selectBackupsSync']>;
  }

  /** Sync delete of a backup row. Idempotent. */
  deleteBackupSync(id: string): void {
    const db = this.rawSqlite ?? this.initSync();
    db.prepare('DELETE FROM backups WHERE id = ?').run(id);
  }

  // ===========================================================================
  // Nodes — typed helpers backing node-manager.service.ts
  // ===========================================================================

  /** Upsert a fleet node row. INSERT … ON CONFLICT(id) DO UPDATE. */
  upsertNodeSync(row: {
    id: string;
    name: string;
    host: string;
    port: number;
    role: string;
    status?: string;
    last_heartbeat?: string | null;
    metadata?: Record<string, unknown> | null;
  }): void {
    const db = this.rawSqlite ?? this.initSync();
    const now = new Date().toISOString();
    const meta = row.metadata ? JSON.stringify(row.metadata) : null;
    db.prepare(
      'INSERT INTO nodes (id, name, host, port, role, status, last_heartbeat, metadata, added_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT (id) DO UPDATE SET ' +
        '  name = excluded.name, host = excluded.host, port = excluded.port, ' +
        '  role = excluded.role, status = excluded.status, ' +
        '  last_heartbeat = excluded.last_heartbeat, metadata = excluded.metadata, ' +
        '  updated_at = excluded.updated_at',
    ).run(
      row.id,
      row.name,
      row.host,
      row.port,
      row.role,
      row.status ?? 'unknown',
      row.last_heartbeat ?? null,
      meta,
      now,
      now,
    );
  }

  /** List every persisted fleet node. */
  selectNodesSync(): Array<{
    id: string;
    name: string;
    host: string;
    port: number;
    role: string;
    status: string;
    last_heartbeat: string | null;
    metadata: string | null;
    added_at: string;
    updated_at: string;
  }> {
    const db = this.rawSqlite ?? this.initSync();
    return db
      .prepare(
        'SELECT id, name, host, port, role, status, last_heartbeat, metadata, added_at, updated_at FROM nodes ORDER BY added_at ASC',
      )
      .all() as ReturnType<DaemonStateStore['selectNodesSync']>;
  }

  /** Sync delete of a node row. Idempotent. */
  deleteNodeSync(id: string): void {
    const db = this.rawSqlite ?? this.initSync();
    db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
  }

  /** Update only the heartbeat + status — cheaper than a full upsert. */
  touchNodeHeartbeatSync(id: string, status: string, timestamp: string = new Date().toISOString()): void {
    const db = this.rawSqlite ?? this.initSync();
    db.prepare(
      'UPDATE nodes SET status = ?, last_heartbeat = ?, updated_at = ? WHERE id = ?',
    ).run(status, timestamp, timestamp, id);
  }

  /**
   * Lazy-init. The first caller pays the open + auto-create cost
   * (~5 ms cold). Subsequent calls return the cached handle.
   */
  async getDb(): Promise<Kysely<DaemonStateDatabase>> {
    if (this.db) return this.db;
    // Reuse the sync handle when `initSync()` got here first, and publish
    // ours when it did not. The two used to be separate connections to the
    // same file despite the comment on `rawSqlite` promising otherwise —
    // a second fd, a second WAL reader, and a same-process writer that
    // could only wait out the other on `busy_timeout`. One handle, one
    // lifetime, and the documented invariant becomes true.
    let database = this.rawSqlite;
    if (!database) {
      ensurePrivateDir(path.dirname(this.dbPath));
      database = openSqliteDatabase(this.dbPath);
      // WAL mode + busy_timeout + synchronous=NORMAL is the same
      // recipe SlaveStorageService uses; battle-tested under the
      // metrics drain workload.
      database.pragma('journal_mode = WAL');
      database.pragma('busy_timeout = 5000');
      database.pragma('synchronous = NORMAL');
      sealSqliteFiles(this.dbPath); // after the WAL pragma — see `initSync`
      this.rawSqlite = database;
    }
    const dialect = new SqliteDialect({ database });
    this.db = new Kysely<DaemonStateDatabase>({ dialect });
    if (!this.initialized) {
      await this.createTables();
      this.initialized = true;
      this.logger.info({ path: this.dbPath }, 'Daemon state store initialized');
    }
    return this.db;
  }

  /**
   * Close both handles and return the store to its pre-`init` state.
   *
   * Two things here are load-bearing and were previously missing.
   *
   * `rawSqlite` is cleared as well as `db`. Before the two were unified
   * they were separate connections to the same file, and destroying only
   * the Kysely one left the sync handle open — so `kvGetSync()` kept
   * answering, and kept its WAL lock, on a store the caller had closed.
   * They share a handle now, but the field still has to be dropped or the
   * next `getDb()` would wrap a closed database.
   *
   * `initialized` is reset. It guards `createTables()`, so leaving it
   * set means a store reopened after `dispose()` never re-applies the
   * DDL. Today the tables live in a file and survive, which is why this
   * has never bitten; it stops being harmless the moment `createTables`
   * gains a statement (a reopened store would silently lack the new
   * table) or the path is `:memory:` (every query would fail with `no
   * such table`). The flag buys four `CREATE TABLE IF NOT EXISTS` on an
   * already-open handle — not enough to be worth a resurrection trap.
   */
  async dispose(): Promise<void> {
    if (this.db) {
      await this.db.destroy();
      this.db = null;
    }
    if (this.rawSqlite) {
      // `db.destroy()` above already closed the shared handle when Kysely
      // held it; better-sqlite3 throws on a double close, so ask first.
      if (this.rawSqlite.open) this.rawSqlite.close();
      this.rawSqlite = null;
    }
    this.initialized = false;
  }

  // ===========================================================================
  // High-level helpers — typed JSON KV
  // ===========================================================================

  /**
   * Read a JSON-encoded value under `key`. Returns null when the key
   * is absent OR the stored value fails to parse (the JSON.parse
   * error is logged but not thrown — the caller is free to choose
   * how to recover, typically by re-initialising the state).
   */
  async kvGet<T>(key: string): Promise<T | null> {
    const db = await this.getDb();
    const row = await db
      .selectFrom('state_kv')
      .select('value')
      .where('key', '=', key)
      .executeTakeFirst();
    if (!row) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch (err) {
      this.logger.warn({ key, err: (err as Error).message }, 'state_kv: JSON parse failed');
      return null;
    }
  }

  /**
   * Atomically upsert a JSON value under `key`. Wraps the encode +
   * write in a single transaction so a concurrent reader never sees
   * a half-written row. WAL mode guarantees readers see the prior
   * committed version until the transaction commits.
   */
  async kvSet<T>(key: string, value: T): Promise<void> {
    const db = await this.getDb();
    const payload = JSON.stringify(value);
    const now = new Date().toISOString();
    await db
      .insertInto('state_kv')
      .values({ key, value: payload, updated_at: now })
      .onConflict((oc) => oc.column('key').doUpdateSet({ value: payload, updated_at: now }))
      .execute();
  }

  /** Drop a key. Idempotent — no error if the key doesn't exist. */
  async kvDelete(key: string): Promise<void> {
    const db = await this.getDb();
    await db.deleteFrom('state_kv').where('key', '=', key).execute();
  }

  /** Walk every key starting with `prefix`. Used by reconcile paths. */
  async kvKeys(prefix?: string): Promise<string[]> {
    const db = await this.getDb();
    let q = db.selectFrom('state_kv').select('key');
    if (prefix) q = q.where('key', 'like', `${prefix}%`);
    const rows = await q.execute();
    return rows.map((r) => r.key);
  }

  // ===========================================================================
  // Private — Schema Creation
  // ===========================================================================

  /**
   * Synchronous DDL for the `initSync()` path. Same statements as
   * `createTables()`, but issued through better-sqlite3's
   * `database.exec()` instead of Kysera's async `sql` template.
   */
  private createTablesSync(db: import('better-sqlite3').Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS state_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS projects (
        name TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        config_hash TEXT,
        added_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_seen TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'unknown',
        last_heartbeat TEXT,
        metadata TEXT,
        added_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_nodes_status ON nodes (status);
      CREATE TABLE IF NOT EXISTS backups (
        id TEXT PRIMARY KEY,
        app TEXT NOT NULL,
        path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        metadata TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_backups_app_created ON backups (app, created_at);
    `);
  }

  private async createTables(): Promise<void> {
    if (!this.db) return;

    await sql`
      CREATE TABLE IF NOT EXISTS state_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `.execute(this.db);

    await sql`
      CREATE TABLE IF NOT EXISTS projects (
        name TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        config_hash TEXT,
        added_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_seen TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `.execute(this.db);

    await sql`
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'unknown',
        last_heartbeat TEXT,
        metadata TEXT,
        added_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `.execute(this.db);
    await sql`
      CREATE INDEX IF NOT EXISTS idx_nodes_status ON nodes (status)
    `.execute(this.db);

    await sql`
      CREATE TABLE IF NOT EXISTS backups (
        id TEXT PRIMARY KEY,
        app TEXT NOT NULL,
        path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        metadata TEXT
      )
    `.execute(this.db);
    await sql`
      CREATE INDEX IF NOT EXISTS idx_backups_app_created ON backups (app, created_at)
    `.execute(this.db);
  }
}
