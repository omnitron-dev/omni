/**
 * The decisions the slave→master replication makes, separated from the
 * database calls that carry them out.
 *
 * `sync.service.ts` opens with five numbered guarantees. Four of them were
 * not implemented, and each failure is silent by construction — replication
 * that drops data still reports success, because the thing that would have
 * noticed is the thing that is missing.
 *
 *   1. "Zero data loss"  The push path marked every entry synced after
 *      `receiveBatch` returned, and `receiveBatch` swallows per-entry
 *      ingestion failures into a warning. Forty rejected entries out of a
 *      hundred were marked delivered and evicted twenty-four hours later.
 *
 *      The pull path was worse: `drainBuffer` marked entries synced *before*
 *      returning them, so a response lost in transit, a checksum mismatch or
 *      a rate-limit rejection lost the data outright — and the caller logged
 *      the failure at debug level.
 *
 *   4. "Idempotent (safe to retry)"  There was no mechanism. `batchId` was
 *      generated, transmitted, and used only inside log and error strings.
 *      Retrying meant ingesting twice.
 *
 *   5. "Bounded buffer — oldest entries evicted when maxBufferSize reached"
 *      `maxBufferSize` was read from config, defaulted to 500 MB, and never
 *      referenced again. A slave that lost its master buffered until the
 *      disk filled.
 *
 * The three are entangled: making delivery honest (1) means entries are
 * retried, which requires deduplication (4) or the loss becomes duplication;
 * and retaining undelivered entries makes the unbounded buffer (5) reachable
 * rather than theoretical. They are fixed together or not at all.
 */

/** A transaction can amortize a journal flush across several bounded SQL statements. */
export const CONTROLLER_PAGE_ROWS = 1_000;
export const DEFAULT_HEARTBEAT_MS = 15_000;

// A slow worker can spend more time reading and committing its receipt than
// the controller spends ingesting a whole page. Amortize those two round trips
// without increasing the SQL statement budget or the per-sweep quota.
const MAX_PULL_ROWS = 4_000;
const TARGET_PULL_BYTES = 4 * 1024 * 1024;

/** Elapsed times measured by the controller on one fresh metrics transaction.
 * Finishing includes COMMIT and driver bookkeeping. It is not a disk timer. */
export interface MetricTransaction {
  statementsMs: number;
  finishMs: number;
}

/** Compare two consecutive full pages within one sweep. A slow connection
 * checkout, slow INSERT, replay or split transaction cannot establish that
 * sharing the cost of a commit across more rows will help. */
export function commitBoundMetrics(
  entries: readonly { category: string }[], ingestMs: number,
  transaction: MetricTransaction | undefined, heartbeatMs = DEFAULT_HEARTBEAT_MS,
): boolean {
  if (!transaction || (entries.length !== CONTROLLER_PAGE_ROWS && entries.length !== 2 * CONTROLLER_PAGE_ROWS) ||
      entries.some(row => row.category !== 'metrics')) return false;
  const { statementsMs, finishMs } = transaction;
  const scale = 2 * CONTROLLER_PAGE_ROWS / entries.length;
  // The sweep rounds the total to milliseconds. Project only the variable
  // cost and leave room for a full completion in the same heartbeat.
  return statementsMs >= 0 && finishMs >= 4_000 && finishMs * 2 >= ingestMs &&
    statementsMs + finishMs <= ingestMs + 0.5 &&
    statementsMs * scale < heartbeatMs / 4 && ingestMs + statementsMs * (scale - 1) < heartbeatMs &&
    Buffer.byteLength(JSON.stringify(entries)) * scale <= TARGET_PULL_BYTES;
}

/** Called only for a full page of committed entries after the source ack. */
export function nextConfirmedPull(
  limit: number,
  entries: readonly { category: string }[],
  sourceMs: number,
  ingestMs: number,
  fullyReleased: boolean,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
): number {
  if (!fullyReleased || entries.length !== limit || entries.some(entry => entry.category === 'alerts')) return limit;
  // After a cancellation, one commit proves delivery but not spare capacity.
  // Avoid immediately growing the next transaction when ingestion alone
  // already occupied an entire heartbeat. Keep draining at the proven size.
  if (limit < CONTROLLER_PAGE_ROWS && ingestMs >= heartbeatMs && ingestMs > sourceMs) return limit;
  // Recovery also counts a durable replay once the source confirms release.
  if (limit < CONTROLLER_PAGE_ROWS) return Math.min(CONTROLLER_PAGE_ROWS, limit + Math.ceil(limit / 4));
  // Reading and acknowledging a page can each wait for a writer. If
  // controller and source alternate as the slow side, resetting to the
  // minimum on every crossing doubles the number of these waits. Only
  // grow when source-bound. Release extra capacity when ingestion costs
  // more than twice as much, or the round trips are short again.
  if (sourceMs < 4_000 || sourceMs * 2 < ingestMs) return CONTROLLER_PAGE_ROWS;
  const bytes = Buffer.byteLength(JSON.stringify(entries));
  const projected = Math.floor(limit * TARGET_PULL_BYTES / bytes);
  const requested = sourceMs >= ingestMs ? limit * 2 : limit;
  return Math.max(CONTROLLER_PAGE_ROWS, Math.min(MAX_PULL_ROWS, requested, projected));
}

/** What the master did with each entry of a batch. */
export interface IngestOutcome {
  /** Claimed and dropped: the master can never store them. */
  discarded: string[];
  /** Entries ingested for the first time. */
  accepted: string[];
  /** Entries the master had already ingested — delivered, not re-applied. */
  duplicates: string[];
  /** Entries the master could not ingest. These must NOT be marked synced. */
  failed: string[];
}

/**
 * Which entries the slave may release.
 *
 * A duplicate counts as delivered: the master has it. A transient failure
 * does not, however many times it has been attempted — data the master
 * rejected because it was momentarily unable is still data the slave holds,
 * and dropping it here is the loss that guarantee 1 forbids.
 *
 * A DISCARD is different, and it is released. The master has said this entry
 * can never be stored — a malformed uuid, a foreign key it does not have —
 * and answered the same way for every attempt. Holding it does not preserve
 * it: it parks it at the head of the buffer with everything behind it
 * waiting, until the bound above eventually drops the lot. Releasing the one
 * entry the master named, loudly, costs that entry and saves the rest.
 */
export function deliveredIds(outcome: IngestOutcome): string[] {
  return [...outcome.accepted, ...outcome.duplicates, ...outcome.discarded];
}

/**
 * Should a pull sweep stop?
 *
 * `drainBuffer` no longer marks entries synced, so an entry the master keeps
 * rejecting comes back on the next fetch. Without this the sweep would
 * re-fetch and re-reject the same page forever.
 *
 * Returns true when the batch contains at least one previously unseen entry.
 */
export function sweepMadeProgress(seen: Set<string>, batchIds: string[]): boolean {
  return batchIds.some((id) => !seen.has(id));
}

export interface EvictionPlan {
  /** Delete synced rows older than this many milliseconds. Always applied. */
  syncedOlderThanMs: number;
  /** Estimate for sizing a page of acknowledged rows. */
  overflowRows: number;
  /** Whether the estimate exceeds the acknowledged count. Actual loss is counted at deletion. */
  discardsUndelivered: boolean;
}

/** Synced entries are kept this long for debugging before routine eviction. */
export const SYNCED_RETENTION_MS = 24 * 60 * 60 * 1000;

/**
 * Estimate space to reclaim from delivered history. Pending entries have
 * their own hard byte limit, measured at deletion using the current deficit.
 */
export function planEviction(params: {
  totalBytes: number;
  maxBytes: number;
  totalRows: number;
  syncedRows: number;
}): EvictionPlan {
  const { totalBytes, maxBytes, totalRows, syncedRows } = params;
  const plan: EvictionPlan = {
    syncedOlderThanMs: SYNCED_RETENTION_MS,
    overflowRows: 0,
    discardsUndelivered: false,
  };

  if (!(totalBytes > maxBytes) || totalRows <= 0 || maxBytes <= 0) return plan;

  const bytesPerRow = totalBytes / totalRows;
  if (!(bytesPerRow > 0)) return plan;

  // Target 90% of the budget so the next cycle is not immediately over
  // again — evicting exactly to the line means evicting every cycle.
  const targetBytes = maxBytes * 0.9;
  const rowsToDrop = Math.ceil((totalBytes - targetBytes) / bytesPerRow);

  plan.overflowRows = Math.min(rowsToDrop, totalRows);
  plan.discardsUndelivered = plan.overflowRows > syncedRows;
  return plan;
}

// =============================================================================
// Permanent vs transient ingest failure
// =============================================================================

/**
 * Can retrying this entry ever work?
 *
 * `receiveBatch` leaves a failed entry unacknowledged so the slave offers it
 * again, which is right when the master is momentarily unable — a dropped
 * connection, a deadlock, a full disk. It is wrong when the DATA cannot be
 * stored, because the answer will be the same every time and the entry sits
 * at the head of the buffer forever with everything behind it.
 *
 * That is not hypothetical. `alert_events.ruleId` is a `uuid` with a foreign
 * key to `alert_rules`, and `alertRow` writes `payload.ruleId ?? 'unknown'`
 * — so an alert whose rule the master does not have, or one with no ruleId at
 * all, is refused:
 *
 *     select 'unknown'::uuid;
 *     ERROR:  invalid input syntax for type uuid: "unknown"
 *
 * A slave's alert rules are its own. The first alert a node raises would
 * therefore wedge that node's entire replication, and the only symptom is one
 * "Sync pull stalled" line per sweep.
 *
 * The same function already draws this distinction for an unknown category —
 * "retrying cannot make it known" — and drops it. This extends that to the
 * failures the database itself calls permanent.
 *
 * Unrecognised errors are TRANSIENT. Getting this wrong in that direction
 * costs a retry; getting it wrong the other way discards data.
 */
export type IngestFailureKind = 'permanent' | 'transient';

/** Postgres classes 22 (data exception) and 23 (integrity violation). */
const PERMANENT_PG_PREFIXES = ['22', '23'];

/** better-sqlite3 spells the same thing differently. */
const PERMANENT_SQLITE = /^SQLITE_(CONSTRAINT|MISMATCH)/;

export function classifyIngestFailure(err: unknown): IngestFailureKind {
  const code = (err as { code?: unknown })?.code;

  if (typeof code === 'string') {
    if (PERMANENT_SQLITE.test(code)) return 'permanent';
    // Postgres SQLSTATE is five characters; the first two are the class.
    if (/^[0-9A-Z]{5}$/.test(code) && PERMANENT_PG_PREFIXES.includes(code.slice(0, 2))) {
      return 'permanent';
    }
  }

  // A driver that reports no code at all still says this much in its text,
  // and the two that matter here are the ones a malformed payload produces.
  const message = (err as { message?: unknown })?.message;
  if (typeof message === 'string' && /invalid input syntax|violates (foreign key|not-null|check) constraint/i.test(message)) {
    return 'permanent';
  }

  return 'transient';
}

// =============================================================================
// How long the master remembers what it took
// =============================================================================

/**
 * The dedup window: how long `sync_ingested` keeps a claim, in days.
 *
 * The ledger exists so that an entry offered twice is taken once, and an
 * entry is offered again only while its node still holds it unacknowledged.
 * Since a pull runs one at a time per connection (`pullSyncData`), at most
 * ONE batch per node is ever claimed and not yet acknowledged: the batch in
 * flight when the connection dropped between the claim and the ack. The
 * window has to outlast that node's absence; when it does not, the price is
 * bounded — at most one batch of telemetry stored twice.
 *
 * The ledger kept every claim instead. On the master, 2026-09-22: 9 934 304
 * rows and 2.2 GB, growing by ~3.3 million a day per node at 38 entries a
 * second, with an index on `ingestedAt` created «for pruning» and no pruner.
 * Each day of window costs one such day of rows, so one day it is.
 *
 * The window also caps an open defect in the key. A node whose `slave.db` is
 * recreated restarts its AUTOINCREMENT ids, and a new entry is read as a
 * duplicate when its id is still claimed. Inside a window of one day that is
 * only an id the node used in the last day — none at all for a node older
 * than that, whose recent ids are its highest — instead of every id since the
 * node first connected. The cure for the key itself is an epoch in it, which
 * is a change to the protocol between versions.
 */
export const LEDGER_WINDOW_DAYS = 1;

/**
 * When the ledger is pruned. The same cadence as the log table's retention
 * (`log-collector.service.ts`), for the same reasons: not at the instant the
 * daemon starts, when the migrations that create the table may still be
 * running; hourly after that; and a minute apart while a pass keeps hitting
 * its ceiling, so the backlog of a ledger that was never pruned drains in
 * minutes with every statement still bounded.
 */
export const LEDGER_FIRST_PASS_DELAY_MS = 60_000;
export const LEDGER_INTERVAL_MS = 60 * 60 * 1_000;
export const LEDGER_BACKLOG_INTERVAL_MS = 60 * 1_000;
