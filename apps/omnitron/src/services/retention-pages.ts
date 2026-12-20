import { sql, type Kysely, type Transaction } from 'kysely';
import type { OmnitronDatabase } from '../database/schema.js';
import { dialectOf } from '../database/dialect.js';
import { batchesPerPass, type RetentionPlan } from './log-retention.js';

// The PostgreSQL writer also needs the WAL lock. Bound work, including
// retries, without changing the age policy or evicting any pending data.
const INITIAL_ROWS = 1_000;
const PASS_MS = 10_000;
type Target = 'logs' | 'sync_ingested';

async function withinBudget(trx: Transaction<OmnitronDatabase>, until: number, stopped: () => boolean) {
  // Pool admission and previous committed pages consume the same pass budget.
  const ms = Math.floor(until - performance.now());
  if (ms < 1 || stopped()) return false;
  await sql`SELECT set_config('statement_timeout', least(nullif(setting::int, 0), ${ms})::text, true)
    FROM pg_catalog.pg_settings WHERE name='statement_timeout'`.execute(trx);
  return performance.now() < until && !stopped();
}

export class RetentionPages {
  private rows = INITIAL_ROWS;
  more = false;
  // Undefined means the pass could not observe the oldest row. Null means the table was empty.
  oldestKept: Date | string | null | undefined;
  constructor(private readonly target: Target) {}

  async run(
    db: Kysely<OmnitronDatabase>, plan: RetentionPlan, stopped: () => boolean,
    committed?: (removed: number) => void,
  ): Promise<number> {
    const pg = dialectOf(db) === 'postgres';
    const until = performance.now() + PASS_MS;
    this.more = true;
    this.oldestKept = undefined;
    let shortPage = false;
    let removed = 0;
    const maxPages = pg ? plan.maxThisPass : batchesPerPass(plan);
    for (let i = 0; i < maxPages && removed < plan.maxThisPass && !stopped(); i++) {
      const limit = Math.min(plan.maxThisPass - removed, plan.batchSize, pg ? this.rows : plan.batchSize);
      if (!Number.isSafeInteger(limit) || limit < 1) throw Error('Invalid retention page size');
      const started = performance.now();
      let count: number;
      try {
        const result = pg ? await this.postgres(db, plan.cutoff, limit, until, stopped) : await this.portable(db, plan.cutoff, limit);
        if (result === undefined) break;
        count = result;
      } catch (error) {
        if (pg && (error as { code?: string } | null)?.code === '57014') this.rows = Math.max(1, Math.floor(limit / 2));
        throw error;
      }
      // A later timeout cannot roll back pages which have already committed.
      removed += count;
      committed?.(removed);
      if (count < limit) {
        shortPage = true;
        if (!pg) this.more = false;
        break;
      }
      if (pg) {
        const elapsed = performance.now() - started;
        if (elapsed > PASS_MS / 2) this.rows = Math.max(1, Math.floor(limit / 2));
        else if (elapsed < PASS_MS / 4 && limit === this.rows) this.rows = Math.min(INITIAL_ROWS, limit * 2);
        if (performance.now() >= until) break;
      }
    }
    const reportOldest = this.target === 'sync_ingested' && removed > 0;
    if (pg && (shortPage || reportOldest) && !stopped() && performance.now() < until) {
      // SKIP LOCKED can leave expired rows behind. One indexed read checks
      // that and reports the oldest claim without extending the pass.
      const observed = await db.transaction().execute(async trx => {
        if (!await withinBudget(trx, until, stopped)) return undefined;
        const time = sql.ref(this.time);
        const { rows } = await sql<{ oldest: Date; expired: boolean }>`
          SELECT ${time} AS oldest, ${time} < ${plan.cutoff} AS expired
          FROM ${sql.table(this.target)} ORDER BY ${time} LIMIT 1`.execute(trx);
        return rows[0] ?? null;
      });
      if (observed !== undefined) {
        if (shortPage) this.more = observed?.expired ?? false;
        if (reportOldest) this.oldestKept = observed?.oldest ?? null;
      }
    } else if (!pg && reportOldest && !stopped()) {
      const left = await db.selectFrom('sync_ingested').select(eb => eb.fn.min('ingestedAt').as('oldest')).executeTakeFirst();
      this.oldestKept = left?.oldest ?? null;
    }
    return removed;
  }

  private get time() { return this.target === 'logs' ? 'timestamp' : 'ingestedAt'; }

  private postgres(db: Kysely<OmnitronDatabase>, cutoff: Date, limit: number, until: number, stopped: () => boolean) {
    const table = sql.table(this.target), time = sql.ref(this.time);
    return db.transaction().execute(async trx => {
      if (!await withinBudget(trx, until, stopped)) return undefined;
      // Lock and consume physical addresses in the same statement. Re-check
      // age on the victim. No client ID round-trip or second random PK walk.
      const result = await sql`WITH expired AS MATERIALIZED (
        SELECT ctid FROM ${table} WHERE ${time} < ${cutoff}
        ORDER BY ${time} LIMIT ${limit} FOR UPDATE SKIP LOCKED
      ) DELETE FROM ${table} AS victim USING expired
        WHERE victim.ctid=expired.ctid AND victim.${time} < ${cutoff}`.execute(trx);
      return Number(result.numAffectedRows);
    });
  }

  private async portable(db: Kysely<OmnitronDatabase>, cutoff: Date, limit: number) {
    if (this.target === 'logs') {
      const ids = db.selectFrom('logs').select('id').where('timestamp', '<', cutoff).orderBy('timestamp').limit(limit);
      const result = await db.deleteFrom('logs').where('id', 'in', ids).executeTakeFirst();
      return Number(result.numDeletedRows);
    }
    const expired = db.selectFrom('sync_ingested').select(['nodeId', 'entryId'])
      .where('ingestedAt', '<', cutoff).orderBy('ingestedAt').limit(limit);
    const result = await db.deleteFrom('sync_ingested').where(({ eb, refTuple }) =>
      eb(refTuple('nodeId', 'entryId'), 'in', expired.$asTuple('nodeId', 'entryId'))).executeTakeFirst();
    return Number(result.numDeletedRows);
  }
}
