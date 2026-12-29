/**
 * Exercise node outbox -> authenticated mesh -> controller projection -> retained receipts.
 * The pair is atomic: losing a CLI, connection or daemon cannot leave a synthetic
 * incident open on the source or interfere with the firing state of a real rule.
 */
import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { OmnitronDatabase } from '../database/schema.js';
import { DISK_ALERT_RULE } from '../database/migrations/012_a_disk_nobody_watched.js';
import { toIsoUtc } from '../database/sqlite-date-binding.js';
import type { AlertDrillTicket, AlertDrillEvidence } from '../shared/dto/alerts.js';
import { CRITICAL_ALERT_FORMAT, CRITICAL_DRILL_VALUE, criticalAlertId, isCriticalDefault } from './critical-alert.js';
import { readReplicationEvidence } from './replication-evidence.js';
import type { SyncService } from './sync.service.js';

type Database = Kysely<OmnitronDatabase>;
const states = ['firing', 'resolved'] as const;
type State = typeof states[number];
const wireId = /^[0-9a-f]{32}:[1-9][0-9]{0,18}$/;
const iso = (v: unknown): v is string => typeof v === 'string' && v.length === 24 && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;

export function checkTicket(t: AlertDrillTicket) {
  if (!t || typeof t.eventId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(t.eventId)
    || !iso(t.firedAt) || !iso(t.resolvedAt) || t.resolvedAt < t.firedAt
    || states.some(k => typeof t[k] !== 'string' || !wireId.test(t[k]))
    || t.firing.split(':')[0] !== t.resolved.split(':')[0]
    || BigInt(t.resolved.split(':')[1]!) !== BigInt(t.firing.split(':')[1]!) + 1n) {
    throw new Error('Expected the two ordered entries of one critical alert drill');
  }
}

function payload(t: Pick<AlertDrillTicket, 'eventId' | 'firedAt' | 'resolvedAt'>, status: State) {
  return { format: CRITICAL_ALERT_FORMAT, rule: DISK_ALERT_RULE.name, value: CRITICAL_DRILL_VALUE,
    eventId: t.eventId, status, firedAt: t.firedAt, resolvedAt: status === 'resolved' ? t.resolvedAt : null };
}

export async function issueAlertDrill(db: Database, sync: Pick<SyncService, 'bufferBatch'>): Promise<AlertDrillTicket> {
  return db.transaction().execute(async trx => {
    const rule = await trx.selectFrom('alert_rules').selectAll().where('name', '=', DISK_ALERT_RULE.name).executeTakeFirst();
    if (!rule?.enabled || !isCriticalDefault(rule)) throw Error('The source needs its enabled built-in disk rule');
    const tracked = await readReplicationEvidence<OmnitronDatabase>(trx);
    const id = { eventId: randomUUID(), firedAt: new Date().toISOString(), resolvedAt: new Date().toISOString() };
    await sync.bufferBatch(states.map(status => ({ category: 'alerts', payload: payload(id, status) })), trx);
    // On the worker the transaction owns this SQLite connection. No sequence arithmetic in JS numbers.
    const rows = await trx.selectFrom('sync_buffer').select(sql<string>`cast(id as text)`.as('n'))
      .orderBy('id', 'desc').limit(2).execute();
    if (rows.length !== 2 || BigInt(rows[1]!.n) < BigInt(tracked.namespaceFrom)) throw Error('Missing namespaced drill entries');
    const prefix = tracked.evidence.epoch + ':';
    const ticket = { ...id, firing: prefix + rows[1]!.n, resolved: prefix + rows[0]!.n };
    const read = await inspectAlertDrill(trx, ticket);
    if (read.some(r => r.outcome !== null || r.syncedAt !== null)) throw Error('Unexpected pre-existing delivery');
    return ticket;
  });
}

export type DrillSource = Array<{ entryId: string; outcome: string | null; syncedAt: string | null }>;

export async function inspectAlertDrill(db: Database, t: AlertDrillTicket): Promise<DrillSource> {
  checkTicket(t);
  const tracked = await readReplicationEvidence(db);
  if (t.firing.split(':')[0] !== tracked.evidence.epoch) throw Error('The replication epoch changed');
  const rows = await db.selectFrom('sync_buffer').select(['category', 'payload', 'syncedAt', 'syncOutcome'])
    .select(sql<string>`cast(id as text)`.as('n')).where('id', 'in', states.map(k => t[k].split(':')[1]!))
    .orderBy('id').execute();
  return states.map((k, i) => {
    const r = rows[i];
    if (!r || r.category !== 'alerts' || r.n !== t[k].split(':')[1]) throw Error('Drill evidence missing or expired');
    const p = typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload;
    if (Object.entries(payload(t, k)).some(([name, v]) => p?.[name] !== v)) throw Error('Unrelated alert entry');
    return { entryId: t[k], outcome: r.syncOutcome, syncedAt: r.syncedAt == null ? null : toIsoUtc(r.syncedAt) };
  });
}

export async function verifyAlertDrill(db: Database, nodeId: string, t: AlertDrillTicket, source: DrillSource): Promise<AlertDrillEvidence> {
  checkTicket(t);
  if (!Array.isArray(source) || source.length !== 2 || states.some((k,i) => source[i]?.entryId !== t[k]))
    throw Error('Mismatched drill receipts');
  const projectionId = criticalAlertId(nodeId, DISK_ALERT_RULE.name, t.eventId);
  const receipts = await db.selectFrom('sync_ingested').select(['entryId', 'outcome', 'ingestedAt'])
    .where('nodeId', '=', nodeId).where('entryId', 'in', [t.firing, t.resolved]).execute();
  const event = await db.selectFrom('alert_events').select(['status', 'value', 'firedAt', 'resolvedAt'])
    .where('id', '=', projectionId).where('originNode', '=', nodeId).executeTakeFirst();
  const projected = event?.status === 'resolved' && event.value === CRITICAL_DRILL_VALUE
    && toIsoUtc(event.firedAt) === t.firedAt && !!event.resolvedAt && toIsoUtc(event.resolvedAt) === t.resolvedAt;
  const transitions = states.map((status, i) => {
    const entryId = t[status];
    const receipt = receipts.find(r => r.entryId === entryId);
    const row = source[i]!;
    return { status, entryId, origin: row.outcome, acknowledgedAt: row.syncedAt,
      controller: receipt?.outcome ?? null, ingestedAt: receipt ? toIsoUtc(receipt.ingestedAt) : null };
  });
  const failed = transitions.some(r => [r.origin, r.controller].some(v => v !== null && v !== 'committed'));
  const confirmed = projected && transitions.every(r => r.origin === 'committed' && r.controller === 'committed'
    && iso(r.acknowledgedAt) && iso(r.ingestedAt));
  return { nodeId, eventId: t.eventId, projectionId, transitions, projected, state: failed ? 'failed' : confirmed ? 'confirmed' : 'pending' };
}
