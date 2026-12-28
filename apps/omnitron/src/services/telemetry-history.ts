import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { OmnitronDatabase } from '../database/schema.js';
import {
  isTelemetryResetResult, isTelemetryResetScope, isTelemetryReview, telemetryResetKinds,
  type ITelemetryResetService, type TelemetryResetKind, type TelemetryResetPreview,
  type TelemetryResetResult, type TelemetryResetScope,
} from '../shared/dto/telemetry-reset.js';
import type { AuditService } from './audit.service.js';
import type { AuthService } from './auth.service.js';
import { daemonPrincipal } from './daemon-principal.js';

type Db = Kysely<OmnitronDatabase>;
type Actor = Awaited<ReturnType<typeof daemonPrincipal>>;
const targets = {
  metrics: { table: 'metrics_samples', relation: sql`ONLY public.metrics_samples` },
  logs: { table: 'logs', relation: sql`ONLY public.logs` },
};
const validityMs = 120_000;
const stale = 'Telemetry reset review is stale, invalid or already used. Preview again.';

interface Review {
  scope: TelemetryResetScope;
  actor: string;
  session: string | undefined;
  identity: string;
  deadline: number;
}

function request(value: unknown, reviewed: boolean): TelemetryResetScope {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('scope' in value) || !Object.hasOwn(value, 'scope')
      || !isTelemetryResetScope(value.scope) || Object.keys(value).length !== (reviewed ? 2 : 1)
      || (reviewed && (!('review' in value) || !Object.hasOwn(value, 'review') || !isTelemetryReview(value.review)))) {
    throw Error('Expected an explicit telemetry scope and a matching review for confirmed operations.');
  }
  return value.scope;
}

// The set of tables is fixed. Neither a filter, a database nor an identifier is accepted on the wire.
async function inspect(db: Db, kinds: TelemetryResetKind[]) {
  const { rows } = await sql<{
    database: string; instance: string; name: string; oid: number; file: number; bytes: string;
  }>`select current_database() as database, extract(epoch from pg_postmaster_start_time())::text as instance,
      r.relname as name, r.oid, pg_relation_filenode(r.oid) as file, pg_total_relation_size(r.oid)::text as bytes
    from pg_catalog.pg_class r join pg_catalog.pg_namespace n on n.oid = r.relnamespace
    where n.nspname = 'public' and current_schema() = n.nspname and r.relkind = 'r'
      and r.relpersistence = 'p' and not pg_is_in_recovery()
      and r.relname in (${sql.join(kinds.map(k => targets[k].table))})
      and not exists (select from pg_catalog.pg_inherits where inhparent = r.oid or inhrelid = r.oid)
      and not exists (select from pg_catalog.pg_trigger where tgrelid = r.oid and not tgisinternal and (tgtype & 32) <> 0)
      and not exists (select from pg_catalog.pg_constraint where contype = 'f' and confrelid = r.oid)
      and (select array_agg(a.attname::text) from pg_catalog.pg_attribute a
        where a.attrelid = r.oid and a.attnum > 0 and not a.attisdropped)
        @> case when r.relname = 'metrics_samples'
          then array['id','timestamp','app','name','value','labels','series']
          else array['id','timestamp','app','level','message'] end`.execute(db);
  const measurements = kinds.map(kind => {
    const row = rows.find(r => r.name === targets[kind].table);
    if (!row || !row.file || !row.bytes || !Number.isSafeInteger(Number(row.bytes)))
      throw Error('Cannot verify the controller telemetry tables and their dependencies.');
    return { kind, bytes: Number(row.bytes), oid: row.oid, file: row.file };
  });
  const { database, instance } = rows[0]!;
  // Ordinary ingestion may continue between review and confirmation. A rewritten
  // or already truncated table is a new generation and needs a fresh review.
  const identity = JSON.stringify([database, instance, measurements.map(r => [r.oid, r.file])]);
  return { database, identity, measurements };
}

async function recheckSession(db: Transaction<OmnitronDatabase>, actor: Actor) {
  if (!actor.sessionId) return; // daemonPrincipal verified the owner-only Unix transport.
  const session = await db.selectFrom('omnitron_users')
    .innerJoin('omnitron_sessions', 'omnitron_sessions.userId', 'omnitron_users.id')
    .select('omnitron_users.role')
    .where('omnitron_users.id', '=', actor.context.userId!)
    .where('omnitron_sessions.id', '=', actor.sessionId)
    .where('omnitron_sessions.expiresAt', '>', new Date())
    .forShare().noWait().executeTakeFirst();
  if (session?.role !== 'admin') throw Error('Administrator session was revoked or changed');
}

export class TelemetryHistory implements ITelemetryResetService {
  private readonly reviews = new Map<string, Review>();

  constructor(private readonly db: Db, private readonly auth: Pick<AuthService, 'validateSession'>,
    private readonly audit: AuditService, private readonly controller: string) {}

  async previewReset(data: { scope: TelemetryResetScope }): Promise<TelemetryResetPreview> {
    const scope = request(data, false);
    const actor = await daemonPrincipal(this.auth, 'admin');
    if (!this.audit.available) throw Error('Audit storage is required to reset telemetry');
    const { database, identity, measurements } = await this.db.transaction().setAccessMode('read only').execute(async trx => {
      await sql`set local lock_timeout = '1s'`.execute(trx);
      return inspect(trx, telemetryResetKinds(scope));
    });
    const now = Date.now();
    for (const [key, value] of this.reviews) if (value.deadline <= now) this.reviews.delete(key);
    if (this.reviews.size >= 256) this.reviews.delete(this.reviews.keys().next().value!);
    const review = randomUUID();
    const deadline = now + validityMs;
    this.reviews.set(review, { scope, actor: actor.context.userId!, session: actor.sessionId, identity, deadline });
    return { scope, review, database, controller: this.controller, expiresAt: new Date(deadline).toISOString(),
      targets: measurements.map(({ kind, bytes }) => ({ kind, bytes })) };
  }

  // COMMIT can become visible while the issuing connection still waits for the
  // old relation files to be removed. A missing receipt is inconclusive.
  async resetReceipt(data: { scope: TelemetryResetScope; review: string }): Promise<TelemetryResetResult | null> {
    const scope = request(data, true);
    const actor = await daemonPrincipal(this.auth, 'admin');
    const rows = await this.db.selectFrom('omnitron_audit_log')
      .select('details')
      .where('action', '=', 'telemetry.reset')
      .where('resourceType', '=', 'telemetry')
      .where('resourceId', '=', data.review)
      .where('actorType', '=', 'user')
      .where('actorId', '=', actor.context.userId!)
      .limit(2).execute();
    const details = rows[0]?.details;
    if (rows.length !== 1 || !details || typeof details !== 'object' || !('outcome' in details)) return null;
    const { outcome, ...receipt } = details;
    return outcome === 'ok' && isTelemetryResetResult(receipt, scope) ? receipt : null;
  }

  async resetHistory(data: { scope: TelemetryResetScope; review: string }): Promise<TelemetryResetResult> {
    const scope = request(data, true);
    const { review } = data;
    const actor = await daemonPrincipal(this.auth, 'admin');
    const plan = this.reviews.get(review);
    if (!plan || plan.scope !== scope || plan.actor !== actor.context.userId || plan.session !== actor.sessionId)
      throw Error(stale);
    this.reviews.delete(review); // Consume before any further await, including failed/uncertain writes.
    if (plan.deadline <= Date.now()) throw Error(stale);
    if (!this.audit.available) throw Error('Audit storage is required to reset telemetry');
    const kinds = telemetryResetKinds(scope);
    const tables = sql.join(kinds.map(k => targets[k].relation));
    return this.db.transaction().execute(async trx => {
      await sql`set local lock_timeout = '1s'`.execute(trx);
      await sql`set local statement_timeout = '15s'`.execute(trx);
      await recheckSession(trx, actor);
      await sql`lock table ${tables} in access exclusive mode nowait`.execute(trx);
      const before = await inspect(trx, kinds);
      if (plan.deadline <= Date.now() || before.identity !== plan.identity) throw Error(stale);
      await sql`truncate table ${tables} continue identity restrict`.execute(trx);
      const after = await inspect(trx, kinds);
      const result = {
        scope, database: before.database, controller: this.controller, completedAt: new Date().toISOString(),
        targets: before.measurements.map(({ kind, bytes }, i) =>
          ({ kind, beforeBytes: bytes, afterBytes: after.measurements[i]!.bytes })),
      };
      await this.audit.inTransaction(trx).record({
        action: 'telemetry.reset', resourceType: 'telemetry', resourceId: review, outcome: 'ok', details: result,
      }, true);
      return result;
    });
  }
}
