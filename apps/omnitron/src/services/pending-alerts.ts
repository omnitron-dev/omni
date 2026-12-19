import { sql, type Kysely } from 'kysely';

/**
 * CREATE INDEX on the outbox scans all telemetry, including retained receipts.
 * Build the much smaller ordered set of pending incident IDs separately.
 * Neither this projection nor its cursor can release or mutate a message.
 */
export async function preparePendingAlerts<T>(db: Kysely<T>): Promise<void> {
  await db.transaction().execute(async tx => {
    const existing = await sql<{ n: number }>`SELECT count(*) AS n FROM sqlite_schema WHERE
      (type='table' AND name IN ('sync_alert_ids','sync_alert_cursor')) OR
      (type='trigger' AND name IN ('sync_alert_add','sync_alert_ack','sync_alert_delete'))`.execute(tx);
    await sql`CREATE TABLE IF NOT EXISTS sync_alert_ids (id INTEGER PRIMARY KEY, createdAt TEXT NOT NULL)`.execute(tx);
    await sql`CREATE INDEX IF NOT EXISTS sync_alert_order ON sync_alert_ids (createdAt, id)`.execute(tx);
    await sql`CREATE TABLE IF NOT EXISTS sync_alert_cursor (
      singleton INTEGER PRIMARY KEY CHECK (singleton=1), throughId INTEGER NOT NULL
    )`.execute(tx);
    await sql`CREATE TRIGGER IF NOT EXISTS sync_alert_add AFTER INSERT ON sync_buffer
      WHEN NEW.category='alerts' AND NEW.syncedAt IS NULL BEGIN
        INSERT INTO sync_alert_ids (id,createdAt) VALUES (NEW.id,NEW.createdAt);
      END`.execute(tx);
    await sql`CREATE TRIGGER IF NOT EXISTS sync_alert_ack AFTER UPDATE OF syncedAt ON sync_buffer
      WHEN OLD.category='alerts' AND NEW.syncedAt IS NOT NULL BEGIN
        DELETE FROM sync_alert_ids WHERE id=OLD.id;
      END`.execute(tx);
    await sql`CREATE TRIGGER IF NOT EXISTS sync_alert_delete AFTER DELETE ON sync_buffer
      WHEN OLD.category='alerts' BEGIN DELETE FROM sync_alert_ids WHERE id=OLD.id; END`.execute(tx);
    // Capture the frontier in the same write transaction that installs the
    // triggers. Interrupted upgrades resume from the last committed page.
    if (existing.rows[0]?.n !== 5) await sql`DELETE FROM sync_alert_cursor`.execute(tx);
    await sql`INSERT OR IGNORE INTO sync_alert_cursor (singleton,throughId)
      SELECT 1, coalesce((SELECT id FROM sync_buffer WHERE syncedAt IS NULL ORDER BY id DESC LIMIT 1),0)`.execute(tx);
  });
}

/** Cover one bounded page from before the triggers were installed, newest
 * first. FIFO stays available, and live alerts have priority immediately. */
export async function indexPendingAlerts<T>(db: Kysely<T>): Promise<void> {
  const active = await sql`SELECT 1 FROM sync_alert_cursor WHERE singleton=1 AND throughId>0`.execute(db);
  if (!active.rows.length) return;
  await db.transaction().execute(async tx => {
    // Acquire the write lock before taking the snapshot. Use the pending-ID
    // index for both seeks, even if millions of intervening IDs were released.
    await sql`INSERT OR IGNORE INTO sync_alert_ids (id,createdAt)
      SELECT id,createdAt FROM (
        SELECT id,createdAt,category FROM sync_buffer INDEXED BY idx_sync_pending_id
        WHERE syncedAt IS NULL AND id <= (SELECT throughId FROM sync_alert_cursor WHERE singleton=1)
        ORDER BY id DESC LIMIT 256
      ) WHERE category='alerts'`.execute(tx);
    await sql`UPDATE sync_alert_cursor SET throughId=coalesce((
      SELECT id FROM sync_buffer INDEXED BY idx_sync_pending_id
      WHERE syncedAt IS NULL AND id <= sync_alert_cursor.throughId ORDER BY id DESC LIMIT 1 OFFSET 256
    ),0) WHERE singleton=1`.execute(tx);
  });
}

// CROSS JOIN keeps the small projection as the outer loop. The authoritative
// row and negotiated format are checked again even for a stale projected ID.
export function pendingAlertPage(allowed: readonly string[], limit: number) {
  return sql<{ category: string; payload: string; createdAt: string; id: string }>`
    SELECT b.category, b.payload, b.createdAt, cast(b.id AS TEXT) AS id
    FROM sync_alert_ids p INDEXED BY sync_alert_order CROSS JOIN sync_buffer b ON b.id=p.id
    WHERE b.syncedAt IS NULL AND b.category='alerts' AND b.payload ->> 'format' IN (${sql.join(allowed)})
    ORDER BY p.createdAt, p.id LIMIT ${Math.min(limit, 16)}`;
}
