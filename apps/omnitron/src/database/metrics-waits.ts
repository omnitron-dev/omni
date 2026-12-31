import { sql, type Kysely } from 'kysely';

interface SessionGroup {
  state: string;
  waitType: string | null;
  waitEvent: string | null;
  holdsMetricsLock: boolean;
  blocked: boolean;
  sessions: number;
}

/** Aggregate PostgreSQL's own observations. Never fetch query text or application rows. */
export async function readMetricsWaits<DB>(db: Kysely<DB>) {
  const table = await sql<{ live: string; dead: string; inserted: string; deleted: string }>`
    SELECT n_live_tup AS live, n_dead_tup AS dead, n_tup_ins AS inserted, n_tup_del AS deleted
    FROM pg_catalog.pg_stat_user_tables
    WHERE relid = pg_catalog.to_regclass('metrics_samples')
  `.execute(db);
  if (table.rows.length !== 1) throw Error('The configured PostgreSQL database has no visible metrics_samples table');
  const waits = await sql<SessionGroup>`
    WITH active AS (
      SELECT a.state, a.wait_event_type, a.wait_event,
             EXISTS (SELECT 1 FROM pg_catalog.pg_locks l WHERE l.pid = a.pid
                     AND l.database = a.datid AND l.relation = pg_catalog.to_regclass('metrics_samples')
                     AND l.granted) AS holds_metrics_lock,
             cardinality(pg_catalog.pg_blocking_pids(a.pid)) > 0 AS blocked
      FROM pg_catalog.pg_stat_activity a
      WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()
        AND a.state IS NOT NULL AND a.state <> 'idle'
    )
    SELECT state, wait_event_type AS "waitType", wait_event AS "waitEvent",
           holds_metrics_lock AS "holdsMetricsLock", blocked, count(*)::int AS sessions
    FROM active GROUP BY state, wait_event_type, wait_event, holds_metrics_lock, blocked
    ORDER BY sessions DESC, state, wait_event_type, wait_event, holds_metrics_lock, blocked
  `.execute(db);
  // A scan can finish long before index cleanup. Keep the phase and both
  // heap counters distinct, and never expose worker identities or SQL text.
  const vacuum = await sql<{
    phase: string; total: string; scanned: string; vacuumed: string; indexPasses: string;
    waitType: string | null; waitEvent: string | null;
  }>`
    SELECT v.phase, v.heap_blks_total::text AS total, v.heap_blks_scanned::text AS scanned,
           v.heap_blks_vacuumed::text AS vacuumed, v.index_vacuum_count::text AS "indexPasses",
           a.wait_event_type AS "waitType", a.wait_event AS "waitEvent"
    FROM pg_catalog.pg_stat_progress_vacuum v
    LEFT JOIN pg_catalog.pg_stat_activity a ON a.pid = v.pid AND a.datid = v.datid
    WHERE v.datname = current_database() AND v.relid = pg_catalog.to_regclass('metrics_samples')
  `.execute(db);
  // Measure the three relations first. A slow database-wide size query
  // must not discard these readings or the evidence of lock contention.
  const sizes = await sql<{
    name: string; dataBytes: string | null; indexBytes: string | null;
    metricIndexes: Array<{ name: string; mainBytes: string | null; scans: string | null; usable: boolean }> | null;
  }>`
    SELECT target.name, pg_catalog.pg_table_size(c.oid)::text AS "dataBytes",
           pg_catalog.pg_indexes_size(c.oid)::text AS "indexBytes",
           CASE WHEN target.name = 'metrics_samples' AND c.oid IS NOT NULL THEN (
             SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
               'name', s.indexrelname,
               'mainBytes', pg_catalog.pg_relation_size(i.indexrelid)::text,
               'scans', s.idx_scan::text,
               'usable', i.indisready AND i.indisvalid AND i.indislive
             ) ORDER BY s.indexrelname)
             FROM pg_catalog.pg_index i JOIN pg_catalog.pg_stat_user_indexes s ON s.indexrelid = i.indexrelid
             WHERE i.indrelid = c.oid AND s.indexrelname IN (
               'metrics_samples_pkey', 'metrics_samples_time', 'metrics_samples_app_time',
               'metrics_samples_series_time', 'metrics_samples_name_app_time', 'metrics_samples_labels'
             )
           ) END AS "metricIndexes"
    FROM (VALUES (1, 'metrics_samples'), (2, 'logs'), (3, 'sync_ingested')) AS target(position, name)
    LEFT JOIN pg_catalog.pg_class c ON c.relname = target.name AND c.relkind = 'r'
      AND c.relnamespace = (SELECT relnamespace FROM pg_catalog.pg_class WHERE oid = pg_catalog.to_regclass('metrics_samples'))
    ORDER BY target.position
  `.execute(db).catch(() => null);
  // Don't launch more filesystem work if even the bounded set failed.
  const database = sizes && await sql<{ bytes: string | null }>`
    SELECT pg_catalog.pg_database_size(pg_catalog.current_database())::text AS bytes
  `.execute(db).catch(() => null);
  return {
    observedAt: new Date().toISOString(), table: table.rows[0]!, waits: waits.rows, vacuum: vacuum.rows,
    databaseBytes: database?.rows[0]?.bytes ?? null,
    // Main forks only. They are already counted in the relation's indexBytes.
    metricIndexes: sizes?.rows.find(row => row.name === 'metrics_samples')?.metricIndexes ?? null,
    relations: sizes?.rows.map(({ name, dataBytes, indexBytes }) => ({
      name, dataBytes, indexBytes,
      totalBytes: dataBytes === null || indexBytes === null ? null : String(BigInt(dataBytes) + BigInt(indexBytes)),
    })) ?? null,
  };
}
