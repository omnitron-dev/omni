import { randomUUID } from 'node:crypto';
import type { Kysely, Selectable, Transaction } from 'kysely';
import { uuidV5 } from '../cluster/mesh-link.js';
import { DEFAULT_ALERT_RULES } from '../database/migrations/011_alerts_nobody_had_to_write.js';
import { DISK_ALERT_RULE } from '../database/migrations/012_a_disk_nobody_watched.js';
import type { OmnitronDatabase } from '../database/schema.js';
import { localAlert } from './host-storage-alert.js';
import type { SyncService } from './sync.service.js';

export const CRITICAL_ALERT_FORMAT = 'critical-alert@1';
export const CRITICAL_DRILL_VALUE = 'TEST: Omnitron critical delivery drill';
const namespace = '926bde39-e852-475a-97d1-ed7b834b78ed';
const rules = [...DEFAULT_ALERT_RULES.filter(r => r.severity === 'critical'), DISK_ALERT_RULE];
type Rule = Selectable<OmnitronDatabase['alert_rules']>;
type Seed = (typeof rules)[number];

export function criticalAlertId(node: string, rule: string, eventId: string) {
  return uuidV5(namespace, JSON.stringify([node, rule, eventId]));
}

// The FK must not point to a local policy. Its operator can rename it, change
// the threshold, or delete it (which would cascade to remote history).
const projectionId = (seed: Seed) => uuidV5(namespace, JSON.stringify(['projection', seed.name]));
const projected = new Set(rules.map(projectionId));
export function isReplicatedRule(id: string) { return projected.has(id.toLowerCase()); }

async function bindProjection(db: Transaction<OmnitronDatabase>, seed: Seed) {
  const id = projectionId(seed);
  const name = 'Mesh · ' + seed.name + ' · ' + id;
  await db.insertInto('alert_rules').values({
    id, name, expression: seed.expression, type: seed.type, severity: seed.severity,
    forDuration: seed.forDuration, enabled: false, annotations: JSON.stringify({ summary: seed.summary }),
  }).onConflict(oc => oc.column('id').doNothing()).execute();
  const row = await db.selectFrom('alert_rules').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  if (row.enabled || row.name !== name || row.expression !== seed.expression || row.type !== seed.type ||
      row.severity !== seed.severity || row.forDuration !== seed.forDuration) throw Error('Unexpected replicated rule definition');
  return id;
}

// UUIDs differ between the worker's SQLite and the controller's PostgreSQL.
// Never accept a remote rule id, arbitrary expression, annotations or origin.
function matches(rule: Rule, seed: Seed) {
  return rule.name === seed.name && rule.expression === seed.expression && rule.severity === 'critical'
    && rule.type === seed.type && rule.forDuration === seed.forDuration;
}
export function isCriticalDefault(rule: Rule) {
  return rules.some(seed => matches(rule, seed));
}

export async function reconcileCriticalAlert(db: Kysely<OmnitronDatabase>, sync: Pick<SyncService, 'bufferBatch'>,
  rule: Rule, firing: boolean, value: string, now: number, held: () => boolean) {
  return db.transaction().execute(async trx => {
    // Serialize concurrent evaluations across daemon handoff before deciding on an event id.
    const lock = await trx.updateTable('alert_rules').set({ lastEvaluatedAt: new Date(now) })
      .where('id', '=', rule.id).where('enabled', '=', true).where('name', '=', rule.name)
      .where('severity', '=', 'critical').where('expression', '=', rule.expression)
      .where('type', '=', rule.type).where('forDuration', rule.forDuration === null ? 'is' : '=', rule.forDuration)
      .executeTakeFirst();
    if (!Number(lock.numUpdatedRows)) return undefined;
    const current = await trx.selectFrom('alert_events').selectAll().where('ruleId', '=', rule.id)
      .where('status', '=', 'firing').where(localAlert).executeTakeFirst();
    if (!current && (!firing || !held())) return undefined;
    const raw = current ? current.annotations : rule.annotations;
    const previous = typeof raw === 'string' ? JSON.parse(raw) : raw;
    // An incident that predates replication is still live. Enqueue it once without a second page.
    if (current && firing && previous?.criticalEvent === current.id) return undefined;
    const eventId = current?.id ?? randomUUID();
    const status = firing ? 'firing' : 'resolved';
    const firedAt = current ? new Date(current.firedAt).toISOString() : new Date(now).toISOString();
    const resolvedAt = firing ? null : new Date(now).toISOString();
    const annotations = JSON.stringify({ ...previous, criticalEvent: eventId });
    if (current) {
      await trx.updateTable('alert_events').set({ annotations, status, resolvedAt }).where('id', '=', eventId).execute();
    } else {
      await trx.insertInto('alert_events').values({ id: eventId, ruleId: rule.id, annotations, status, value, firedAt }).execute();
    }
    await sync.bufferBatch([{ category: 'alerts', payload: {
      format: CRITICAL_ALERT_FORMAT, rule: rule.name, eventId, status, firedAt, resolvedAt,
      value: Array.from(current?.value ?? value).slice(0, 4096).join(''),
    } }], trx);
    return !current || !firing ? status : undefined;
  });
}

export async function projectCriticalAlert(db: Transaction<OmnitronDatabase>, node: string, payload: Record<string, unknown>) {
  const { rule, eventId, status, value, firedAt, resolvedAt } = payload;
  const seed = rules.find(r => r.name === rule);
  const time = (v: unknown): v is string =>
    typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
  if (!seed || typeof eventId !== 'string' || !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(eventId)
    || typeof value !== 'string' || value.length > 8192 || !time(firedAt)
    || (status !== 'firing' && status !== 'resolved')
    || (status === 'firing' ? resolvedAt !== null : !time(resolvedAt))) {
    throw Object.assign(Error('Invalid critical alert evidence'), { code: '22023' });
  }
  const ruleId = await bindProjection(db, seed);
  const id = criticalAlertId(node, seed.name, eventId);
  const annotations = JSON.stringify({
    node, ruleName: seed.name, expression: seed.expression, summary: seed.summary,
    ...(value === CRITICAL_DRILL_VALUE && { drill: true, summary: CRITICAL_DRILL_VALUE }),
  });
  const end = typeof resolvedAt === 'string' ? resolvedAt : null;
  // Resolved is terminal even if the issuing node was offline for the whole incident.
  await db.insertInto('alert_events').values({
    id, originNode: node, ruleId, status, value, firedAt, resolvedAt: end, annotations,
  }).onConflict(oc => status === 'firing' ? oc.column('id').doNothing() :
    oc.column('id').doUpdateSet({ status, resolvedAt: end })
      .where('alert_events.originNode', '=', node).where('alert_events.ruleId', '=', ruleId)
      .where('alert_events.status', '=', 'firing')).execute();
}
