/**
 * Alert Service — rule-based alerting.
 *
 * The daemon scheduler's `alert-evaluation` job calls `evaluate()` every
 * `monitoring.healthCheck.interval` (15 s by default). A rule is an
 * expression of `shared/alert-expression.ts` — an app's status, cpu or
 * memory, a container's health, disk capacity or Linux host storage health — and
 * what it watches (`health` or `metric`) is read off it.
 *
 * Lifecycle: a condition that holds becomes PENDING for the rule's
 * `forDuration` (kept in this process: a restart starts the wait again), then
 * FIRING, then RESOLVED when it stops holding. Acknowledging a firing alert
 * records who and when; it stays firing until the condition clears.
 *
 * The master stores rules and events in omnitron-pg. Nodes keep their own SQLite alarms.
 */

import { createHash } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { Errors } from '@omnitron-dev/titan/errors';
import { dialectOf } from '../database/dialect.js';
import { toIsoUtc } from '../database/sqlite-date-binding.js';
import type { OmnitronDatabase } from '../database/schema.js';
import type { OrchestratorControl as OrchestratorService } from '../orchestrator/execution-contract.js';
import { Injectable, Inject, Optional } from '@omnitron-dev/titan/decorators';
import { LOGGER_SERVICE_TOKEN, type ILoggerModule, type ILogger } from '@omnitron-dev/titan/module/logger';
import {
  ALERT_EXPRESSION_FORMS,
  ALERT_QUERY_LIMIT,
  ALERT_SEVERITIES,
  alertRuleTypeOf,
  isAlertExpressionParseable,
  type AlertRuleFields,
} from '../shared/alert-expression.js';

export { ALERT_EXPRESSION_FORMS, isAlertExpressionParseable };
import { OMNITRON_DB_TOKEN, ORCHESTRATOR_TOKEN, PROJECT_SERVICE_TOKEN, SYNC_SERVICE_TOKEN } from '../shared/tokens.js';
import type { ProjectService } from './project.service.js';
import type { ContainerState } from '../infrastructure/types.js';
import type { AlertRule, AlertEvent, AlertSummary, ActiveAlert, AlertSeverity } from '../shared/dto/alerts.js';
import { diskAtHome } from '../monitoring/host-disk.js';
import { readHostStorage } from '../monitoring/host-storage.js';
import { localAlert, reconcileStorageAlert } from './host-storage-alert.js';
import { isCriticalDefault, isReplicatedRule, reconcileCriticalAlert } from './critical-alert.js';
import type { SyncService } from './sync.service.js';
import { notifyDesktop } from '../monitoring/desktop-notifier.js';
import { callExposedService, type ExposingSupervisor } from '../orchestrator/call-exposed-service.js';
import type { IAlertSink } from '../config/types.js';

// =============================================================================
// Types
// =============================================================================

export type {
  AlertSeverity,
  AlertRuleType,
  AlertEventStatus,
  AlertRule,
  AlertEvent,
  AlertSummary,
  CreateAlertRuleInput,
  UpdateAlertRuleInput,
} from '../shared/dto/alerts.js';

// =============================================================================
// Built-in Alert Expressions (simple DSL)
// =============================================================================

/**
 * Parse a simple alert expression.
 * Examples:
 *   "app.main.status != online"
 *   "app.*.cpu > 80"
 *   "infra.postgres.health != healthy"
 *   "log.error.count > 10 in 5m"
 */
interface EvalContext {
  apps: Array<{ name: string; status: string; cpu: number; memory: number }>;
  infra: Record<string, { status: string; health: string }>;
  /** Bytes free on the host's disk; null when it could not be read. */
  diskFree?: number | null;
  logCounts?: Record<string, number>; // level → count in window
}

function evaluateExpression(
  expr: string,
  ctx: EvalContext
): { firing: boolean; value: string; unparseable?: boolean; unreadable?: boolean } {
  const trimmed = expr.trim();

  // app.<name>.status != online
  const appStatusMatch = trimmed.match(ALERT_EXPRESSION_FORMS[0]);
  if (appStatusMatch) {
    const [, appName, op, expected] = appStatusMatch;
    const targets = appName === '*' ? ctx.apps : ctx.apps.filter((a) => a.name === appName);
    const violations = targets.filter((a) => (op === '!=' ? a.status !== expected : a.status === expected));
    return {
      firing: violations.length > 0,
      value: violations.map((a) => `${a.name}=${a.status}`).join(', '),
    };
  }

  // app.<name>.cpu > N
  const appMetricMatch = trimmed.match(ALERT_EXPRESSION_FORMS[1]);
  if (appMetricMatch) {
    const [, appName, metric, op, thresholdStr] = appMetricMatch;
    const threshold = Number(thresholdStr);
    const targets = appName === '*' ? ctx.apps : ctx.apps.filter((a) => a.name === appName);
    const violations = targets.filter((a) => {
      const val = metric === 'cpu' ? a.cpu : a.memory;
      switch (op) {
        case '>': return val > threshold;
        case '<': return val < threshold;
        case '>=': return val >= threshold;
        case '<=': return val <= threshold;
        default: return false;
      }
    });
    return {
      firing: violations.length > 0,
      value: violations.map((a) => `${a.name}=${metric === 'cpu' ? a.cpu.toFixed(1) : a.memory}`).join(', '),
    };
  }

  // infra.<service>.health != healthy
  const infraMatch = trimmed.match(ALERT_EXPRESSION_FORMS[2]);
  if (infraMatch) {
    const [, svcName = '*', op = '!=', expected = 'healthy'] = infraMatch;
    const entries = svcName === '*'
      ? Object.entries(ctx.infra)
      : Object.entries(ctx.infra).filter(([k]) => k === svcName || k.includes(svcName));
    const violations = entries.filter(([, v]) => (op === '!=' ? v.health !== expected : v.health === expected));
    return {
      firing: violations.length > 0,
      value: violations.map(([k, v]) => `${k}=${v.health}`).join(', '),
    };
  }

  // host.disk.free < N — bytes free on this host's disk.
  const diskMatch = trimmed.match(ALERT_EXPRESSION_FORMS[3]);
  if (diskMatch) {
    const [, op, thresholdStr] = diskMatch;
    const threshold = Number(thresholdStr);
    const free = ctx.diskFree ?? null;
    if (free === null) return { firing: false, value: 'disk unreadable', unreadable: true };
    const holds =
      op === '<'
        ? free < threshold
        : op === '<='
          ? free <= threshold
          : op === '>'
            ? free > threshold
            : free >= threshold;
    return { firing: holds, value: `${(free / 1024 ** 3).toFixed(1)} GiB free` };
  }

  // Nothing matched. `firing: false` is what every caller acts on, and it is
  // the same answer a healthy platform gives — so a rule the evaluator
  // cannot read used to sit in the UI enabled, green, and permanently
  // silent. The rule is returned as unparseable and the caller decides;
  // `firing` stays false because firing on a syntax error would page
  // somebody about the wrong thing.
  return { firing: false, value: 'unparseable expression', unparseable: true };
}

/** How long a critical alert is still worth delivering: older, the sink never hears of it. */
const DELIVERY_WINDOW_MS = 24 * 60 * 60 * 1000;
/** How long a project's alert sink is taken from its config before it is read again. */
const SINK_TTL_MS = 60_000;

/** An undelivered critical alert on a daemon that runs no project naming a sink. */
export const NO_SINK = 'no alert sink: no project this daemon runs names one (monitoring.alertSink)';

/** A rule's summary, from its annotations as the database hands them back — a jsonb object or its text. */
function alertAnnotations(annotations: unknown): Record<string, unknown> {
  let value = annotations;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function queryLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > ALERT_QUERY_LIMIT)
    throw new RangeError(`Expected an alert limit between 1 and ${ALERT_QUERY_LIMIT}`);
  return limit;
}

// Project the definition inside the database before a driver converts a
// microsecond timestamp to Date. Exclude lastEvaluatedAt: a scheduler tick
// changes the observation, not the rule an operator reviewed.
function ruleState(db: Kysely<OmnitronDatabase>) {
  const fields = sql`"id", "name", "expression", "type", "severity", "forDuration", "enabled", "annotations", "labels"`;
  return dialectOf(db) === 'sqlite'
    ? sql<string>`json_array(${fields}, "createdAt", "updatedAt")`
    : sql<string>`cast(jsonb_build_array(${fields}, "createdAt" at time zone 'UTC', "updatedAt" at time zone 'UTC') as text)`;
}

function ruleRevision(state: string): string {
  return createHash('sha256').update(state).digest('hex');
}

function ruleConflict() {
  return Errors.conflict('Alert rule changed or was removed. Refresh and review the current condition.');
}

function summaryOf(annotations: unknown): string | null {
  const summary = alertAnnotations(annotations)['summary'];
  return typeof summary === 'string' && summary.length > 0 ? summary : null;
}

/**
 * One word for a container's health, as an `infra.<name>.health` rule reads
 * it: `healthy`, `starting`, `unhealthy` or `stopped`.
 *
 * A container without a healthcheck reports `none`; running is then the only
 * sign there is, and it reads `healthy` — otherwise `infra.*.health !=
 * healthy` would fire for ever on tor and every other image that declares no
 * check. One that is running but detached from every network serves nothing
 * and reads `unhealthy`.
 */
export function containerHealth(state: Pick<ContainerState, 'status' | 'health' | 'networkAttached'>): string {
  if (state.status !== 'running') return 'stopped';
  if (state.networkAttached === false) return 'unhealthy';
  if (state.health === 'unhealthy') return 'unhealthy';
  if (state.health === 'starting') return 'starting';
  return 'healthy';
}

// =============================================================================
// Service
// =============================================================================

@Injectable()
export class AlertService {
  onInboxChange?: () => void;
  private readonly logger: ILogger;

  /**
   * When each rule's condition began to hold, for a rule that must hold for
   * `forDuration` before it fires. In memory: a daemon restart starts every
   * wait again, which errs toward firing later rather than at once.
   */
  private readonly pendingSince = new Map<string, number>();
  private evaluation?: Promise<void> | undefined;
  private stage: string | undefined;

  get evaluationStage(): string | undefined { return this.stage; }

  constructor(
    @Inject(LOGGER_SERVICE_TOKEN) loggerModule: ILoggerModule,
    @Inject(OMNITRON_DB_TOKEN) private readonly db: Kysely<OmnitronDatabase>,
    @Inject(ORCHESTRATOR_TOKEN) private readonly orchestrator: OrchestratorService,
    // The containers are the stacks', and the stacks are the project
    // service's. This was an accessor token wired to `() => ({})`: every
    // `infra.…` rule — which the console's form accepts as supported — was
    // evaluated against no containers at all and could never fire.
    @Optional() @Inject(PROJECT_SERVICE_TOKEN)
    private readonly projects?: Partial<Pick<ProjectService, 'getInfraManager' | 'listWorkspaceNames' | 'loadProjectConfig'>>,
    @Optional() @Inject(SYNC_SERVICE_TOKEN) private readonly sync?: Pick<SyncService, 'bufferBatch' | 'replicatesAlerts'>,
  ) {
    this.logger = loggerModule.logger;
  }

  /** Every container of every stack on this machine, by container name. */
  private infraState(): Record<string, { status: string; health: string }> {
    const out: Record<string, { status: string; health: string }> = {};
    for (const { infra } of this.projects?.getInfraManager?.()?.listInstances() ?? []) {
      for (const [name, state] of Object.entries(infra.getState().services)) {
        out[name] = { status: state.status, health: containerHealth(state) };
      }
    }
    return out;
  }

  /**
   * Evaluate all enabled alert rules — once per scheduler tick. `now` is a
   * parameter for the court that walks a rule through its wait.
   */
  evaluate(now: number = Date.now(), signal?: AbortSignal): Promise<void> {
    this.evaluation ??= this.evaluateOnce(now, signal).finally(() => {
      this.evaluation = undefined;
      this.stage = undefined;
    });
    return this.evaluation;
  }

  private held(rule: { id: string; forDuration: number | null }, firing: boolean, now: number) {
    if (!firing) { this.pendingSince.delete(rule.id); return false; }
    const since = this.pendingSince.get(rule.id) ?? now;
    if (now - since < (rule.forDuration ?? 0) * 1000) {
      this.pendingSince.set(rule.id, since);
      return false;
    }
    this.pendingSince.delete(rule.id);
    return true;
  }

  private async evaluateOnce(now: number, signal?: AbortSignal): Promise<void> {
    await this.evaluateRules(now, signal);
    if (signal?.aborted) return;
    // A transition already accepted for delivery outlives its rule's evaluation schedule.
    try {
      await this.deliverPending(now, signal);
    } catch (err) {
      this.logger.warn({ err }, 'Alert sink delivery failed this tick — tried again on the next');
    }
  }

  private async evaluateRules(now: number, signal?: AbortSignal): Promise<void> {
    this.stage = 'reading enabled rules';
    const rules = await this.db
      .selectFrom('alert_rules')
      .selectAll()
      .where('enabled', '=', true)
      .execute();

    if (signal?.aborted || rules.length === 0) return;

    this.stage = 'reading host observations';
    // Build evaluation context
    const apps = this.orchestrator.list();
    const infra = this.infraState();

    const ctx: EvalContext = {
      apps: apps.map((a) => ({ name: a.name, status: a.status, cpu: a.cpu, memory: a.memory })),
      infra,
      // Read only when a rule asks: one statfs a tick, for the rules that watch it.
      diskFree: rules.some((r) => ALERT_EXPRESSION_FORMS[3].test(r.expression.trim()))
        ? ((await diskAtHome())?.free ?? null)
        : null,
    };

    if (signal?.aborted) return;
    const storage = rules.some(r => ALERT_EXPRESSION_FORMS[4].test(r.expression.trim())) ? await readHostStorage() : null;
    for (const rule of rules) {
      if (signal?.aborted) return;
      this.stage = `evaluating rule ${rule.id}`;
      if (storage && ALERT_EXPRESSION_FORMS[4].test(rule.expression.trim())) {
        const change = await reconcileStorageAlert(this.db, rule, storage, now, firing => this.held(rule, firing, now), this.sync);
        if (change) this.onInboxChange?.();
        if (change && rule.severity === 'critical') this.sayOnDesktop(rule, change.status, change.value);
        continue;
      }
      const { firing, value, unparseable, unreadable } = evaluateExpression(rule.expression, ctx);

      if (unparseable) {
        // Said once per cycle per rule rather than swallowed. An operator
        // wrote this rule to catch something; the platform is not catching
        // it, and no other surface would ever say so.
        this.logger.warn(
          { ruleId: rule.id, ruleName: rule.name, expression: rule.expression },
          'Alert rule expression cannot be evaluated — this rule will never fire'
        );
      }

      if (unreadable) {
        // The reading failed, not the condition: «unknown» is neither «full»
        // nor «fine». Resolving here would close an alert on a full disk as
        // all clear, so the rule — its wait, its event — is left as it was.
        this.logger.warn(
          { ruleId: rule.id, ruleName: rule.name, expression: rule.expression },
          'Alert rule could not read what it watches — left as it was'
        );
        continue;
      }

      if (!firing) this.pendingSince.delete(rule.id);
      if (this.sync?.replicatesAlerts() && isCriticalDefault(rule)) {
        const since = this.pendingSince.get(rule.id);
        try {
          const change = await reconcileCriticalAlert(this.db, this.sync, rule, firing, value, now, () => this.held(rule, true, now));
          if (change) {
            this.onInboxChange?.();
            this.sayOnDesktop(rule, change, firing ? value : null);
          }
        } catch (error) {
          if (since !== undefined) this.pendingSince.set(rule.id, since);
          throw error;
        }
        continue;
      }

      // Get current firing alert for this rule (if any)
      const currentAlert = await this.db
        .selectFrom('alert_events')
        .selectAll()
        .where('ruleId', '=', rule.id)
        .where('status', '=', 'firing')
        .where(localAlert)
        .executeTakeFirst();

      if (firing && !currentAlert) {
        // Held long enough? A rule with a wait fires only once its condition
        // has held for all of it, so a spike shorter than the wait is not paged.
        if (!this.held(rule, true, now)) continue;
        await this.db.insertInto('alert_events').values({
          ruleId: rule.id,
          status: 'firing',
          value,
          // Postgres hands `jsonb` back as an object, the node's SQLite as the
          // text it holds; stringifying that text again stored a JSON string of
          // JSON, which `summaryOf` reads as no summary at all.
          annotations: rule.annotations
            ? ((typeof rule.annotations === 'string' ? rule.annotations : JSON.stringify(rule.annotations)) as any)
            : null,
          firedAt: new Date(),
        } as any).execute();
        this.onInboxChange?.();
        if (rule.severity === 'critical') this.sayOnDesktop(rule, 'firing', value);
      } else if (!firing && currentAlert) {
        // Alert resolved
        await this.db
          .updateTable('alert_events')
          .set({ status: 'resolved', resolvedAt: new Date() } as any)
          .where('id', '=', currentAlert.id)
          .execute();
        this.onInboxChange?.();
        if (rule.severity === 'critical') this.sayOnDesktop(rule, 'resolved', null);
      }

      // Update last evaluated timestamp
      await this.db
        .updateTable('alert_rules')
        .set({ lastEvaluatedAt: new Date() } as any)
        .where('id', '=', rule.id)
        .execute();
    }
  }

  /** Each project's alert sink, read from its config at most once a minute. */
  private sinkCache: { at: number; sinks: Array<IAlertSink & { project: string }> } | null = null;

  private async alertSinks(now: number, signal?: AbortSignal): Promise<Array<IAlertSink & { project: string }>> {
    if (this.sinkCache && now - this.sinkCache.at < SINK_TTL_MS) return this.sinkCache.sinks;
    const sinks: Array<IAlertSink & { project: string }> = [];
    for (const project of this.projects?.listWorkspaceNames?.() ?? []) {
      if (signal?.aborted) return [];
      try {
        this.stage = `loading sink configuration for ${project}`;
        const config = await this.projects!.loadProjectConfig!(project);
        const sink = config.monitoring?.alertSink;
        if (sink) sinks.push({ project, ...sink });
      } catch (err) {
        this.logger.warn({ err, project }, 'A project config could not be read for its alert sink');
      }
    }
    this.sinkCache = { at: now, sinks };
    return sinks;
  }

  /**
   * The critical alerts the platform's alert sink has not taken yet, handed to
   * it — every tick until it takes them (migration 013). The sink is an app of
   * each stack of the sink's project this daemon runs (`sample/dev/main` on the
   * master, `sample/test/main` on its node): a daemon delivers its own alerts to
   * the stacks it runs, and a node's never wait for the master to be awake.
   * The call takes `exec`'s road — the supervisor's socket into the process —
   * and only into an app in bootstrap mode.
   */
  private async deliverPending(now: number, signal?: AbortSignal): Promise<void> {
    if (!this.projects?.listWorkspaceNames) {
      await this.markMissingSink(now);
      return;
    }

    this.stage = 'reading pending critical alerts';
    const pending = await this.db
      .selectFrom('alert_events')
      .innerJoin('alert_rules', 'alert_rules.id', 'alert_events.ruleId')
      .select([
        'alert_events.id as id',
        'alert_events.status as status',
        'alert_events.value as value',
        'alert_events.annotations as eventAnnotations',
        'alert_events.deliveredAt as deliveredAt',
        'alert_events.resolveDeliveredAt as resolveDeliveredAt',
        'alert_rules.name as ruleName',
        'alert_rules.annotations as annotations',
      ])
      .where('alert_rules.severity', '=', 'critical')
      .where(localAlert)
      .where(eb => eb.or([
        eb('alert_events.firedAt', '>', new Date(now - DELIVERY_WINDOW_MS)),
        eb.and([eb('alert_events.deliveredAt', 'is not', null), eb('alert_events.resolvedAt', '>', new Date(now - DELIVERY_WINDOW_MS))]),
      ]))
      .where((eb) =>
        eb.or([
          eb('alert_events.deliveredAt', 'is', null),
          eb.and([eb('alert_events.status', '=', 'resolved'), eb('alert_events.resolveDeliveredAt', 'is', null)]),
        ])
      )
      .orderBy('alert_events.firedAt', 'asc')
      .limit(20)
      .execute();

    // Loading a registered project may start its configuration reader process.
    if (!pending.length || signal?.aborted) return;
    const sinks = await this.alertSinks(now, signal);
    if (signal?.aborted) return;
    const targets = sinks.flatMap((sink) => this.sinkTargets(sink).map((name) => ({ sink, name })));
    if (!targets.length) {
      await this.markMissingSink(now);
      return;
    }

    for (const event of pending) {
      // The firing before its end: a resolve nobody saw fire says nothing.
      const transitions: Array<'firing' | 'resolved'> = [];
      if (!event.deliveredAt) transitions.push('firing');
      if (event.status === 'resolved' && !event.resolveDeliveredAt) transitions.push('resolved');
      for (const status of transitions) {
        // Once sent, finish every target and its database receipt before yielding ownership.
        if (signal?.aborted) return;
        const annotations = typeof event.eventAnnotations === 'string' ? JSON.parse(event.eventAnnotations) : event.eventAnnotations;
        const fault = (annotations?.['storage'] as { lastFault?: unknown } | undefined)?.lastFault;
        const value = status === 'firing' && typeof fault === 'string' ? fault : event.value;
        this.stage = `delivering ${status} for ${event.id}`;
        const failure = await this.deliverTo(targets, { ...event, value }, status);
        this.stage = `writing the ${status} delivery receipt for ${event.id}`;
        await this.db
          .updateTable('alert_events')
          .set(
            (failure
              ? { deliveryError: failure }
              : {
                  [status === 'firing' ? 'deliveredAt' : 'resolveDeliveredAt']: new Date(now),
                  deliveryError: null,
                }) as any
          )
          .where('id', '=', event.id)
          .execute();
        if (failure) break;
      }
    }
  }

  /** Keep the reason visible on every recent undelivered local critical event. */
  private async markMissingSink(now: number): Promise<void> {
    this.stage = 'recording missing alert sinks';
    await this.db
      .updateTable('alert_events')
      .set({ deliveryError: NO_SINK } as any)
      .where(localAlert)
      .where('deliveredAt', 'is', null)
      .where('deliveryError', 'is', null)
      .where('firedAt', '>', new Date(now - DELIVERY_WINDOW_MS))
      .where('ruleId', 'in', (eb: any) =>
        eb.selectFrom('alert_rules').select('id').where('severity', '=', 'critical')
      )
      .execute();
  }

  /** The apps a sink names on the stacks of its project this daemon runs. */
  private sinkTargets(sink: IAlertSink & { project: string }): string[] {
    return this.orchestrator
      .list()
      .map((app) => app.name)
      .filter((name) => {
        const [project, stack, app, ...rest] = name.split('/');
        return rest.length === 0 && Boolean(stack) && project === sink.project && app === sink.app;
      });
  }

  /** One transition to every target: the first failure, or null when every one took it. */
  private async deliverTo(
    targets: Array<{ sink: IAlertSink; name: string }>,
    event: { id: string; value: string | null; ruleName: string; annotations: unknown },
    status: 'firing' | 'resolved'
  ): Promise<string | null> {
    for (const { sink, name } of targets) {
      const handle = this.orchestrator.getHandle(name);
      if (!handle || handle.status !== 'online') return `${name} is not online`;
      if (handle.mode !== 'bootstrap' || !handle.supervisor)
        return `${name} is not a bootstrap app — its alert sink is refused`;
      const [project, stack] = name.split('/');
      const host = sink.host ?? `${project}/${stack}`;
      try {
        await callExposedService(handle.supervisor as unknown as ExposingSupervisor, name, sink.service, sink.method, [
          {
            eventId: event.id,
            status,
            ruleName: event.ruleName,
            value: event.value ?? '',
            summary: summaryOf(event.annotations),
            host,
          },
        ]);
      } catch (err) {
        return `${name}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500);
      }
    }
    return null;
  }

  /**
   * A critical alert's fire and its end, on the master's desktop — at the
   * transition, once, never per tick (monitoring/desktop-notifier.ts).
   */
  private sayOnDesktop(rule: { name: string; annotations?: unknown }, what: 'firing' | 'resolved', value: string | null): void {
    const summary = summaryOf(rule.annotations);
    notifyDesktop(
      what === 'firing'
        ? { title: 'omnitron — critical', subtitle: rule.name, body: [value, summary].filter(Boolean).join(' · ') || rule.name }
        : { title: 'omnitron — resolved', subtitle: rule.name, body: 'The condition no longer holds.' },
      (err) => this.logger.warn({ err, rule: rule.name }, 'A critical alert could not be said on the desktop')
    );
  }

  // ===========================================================================
  // CRUD
  // ===========================================================================

  async getRules(): Promise<AlertRule[]> {
    const rows = await this.db.selectFrom('alert_rules').selectAll().select(ruleState(this.db).as('reviewedState'))
      .orderBy('createdAt', 'desc').execute();
    return rows.filter(row => !isReplicatedRule(row.id)).map(mapRule);
  }

  /** A rule from fields `readAlertRuleFields` checked; what it watches is read off its expression. */
  async createRule(rule: AlertRuleFields): Promise<AlertRule> {
    const row = await this.db.insertInto('alert_rules').values({
      name: rule.name,
      expression: rule.expression,
      type: alertRuleTypeOf(rule.expression),
      severity: rule.severity,
      forDuration: rule.forDuration,
      annotations: rule.summary ? (JSON.stringify({ summary: rule.summary }) as any) : null,
      enabled: rule.enabled,
    } as any).returningAll().returning(ruleState(this.db).as('reviewedState')).executeTakeFirstOrThrow();
    return mapRule(row);
  }

  /** The digest crosses Netron. The full state stays here and guards the actual write,
   * including against another writer committing after this read. */
  private async reviewedRule(id: string, expectedRevision?: string) {
    if (isReplicatedRule(id)) throw new Error('Replicated alert definitions are read-only');
    if (expectedRevision === undefined) return undefined;
    if (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)) {
      throw Errors.badRequest('Invalid expected alert rule revision');
    }
    const snapshot = await this.db.selectFrom('alert_rules').where('id', '=', id)
      .select('updatedAt').select(ruleState(this.db).as('state')).executeTakeFirst();
    if (!snapshot || ruleRevision(snapshot.state) !== expectedRevision) throw ruleConflict();
    return snapshot;
  }

  /** Whatever the update carries, checked the same way; a new expression is a new type. */
  async updateRule(id: string, updates: Partial<AlertRuleFields>, expectedRevision?: string): Promise<AlertRule> {
    const reviewed = await this.reviewedRule(id, expectedRevision);
    const updatedAt = reviewed ? new Date(Math.max(Date.now(), Date.parse(toIsoUtc(reviewed.updatedAt)) + 1)) : new Date();
    const set: Record<string, unknown> = { updatedAt };
    if (updates.name !== undefined) set['name'] = updates.name;
    if (updates.expression !== undefined) {
      set['expression'] = updates.expression;
      set['type'] = alertRuleTypeOf(updates.expression);
    }
    if (updates.severity !== undefined) set['severity'] = updates.severity;
    if (updates.enabled !== undefined) set['enabled'] = updates.enabled;
    if (updates.forDuration !== undefined) set['forDuration'] = updates.forDuration;
    if (updates.summary !== undefined) {
      set['annotations'] = updates.summary ? JSON.stringify({ summary: updates.summary }) : null;
    }

    let change = this.db.updateTable('alert_rules').set(set as any).where('id', '=', id);
    if (reviewed) change = change.where(ruleState(this.db), '=', reviewed.state);
    const row = await change.returningAll().returning(ruleState(this.db).as('reviewedState')).executeTakeFirst();
    if (!row) throw ruleConflict();
    // A condition that waited under the old rule proves nothing about the new one.
    this.pendingSince.delete(id);
    this.onInboxChange?.();
    return mapRule(row);
  }

  async deleteRule(id: string, expectedRevision?: string): Promise<void> {
    const reviewed = await this.reviewedRule(id, expectedRevision);
    let remove = this.db.deleteFrom('alert_rules').where('id', '=', id);
    if (reviewed) remove = remove.where(ruleState(this.db), '=', reviewed.state);
    const result = await remove.executeTakeFirst();
    if (reviewed && result.numDeletedRows !== 1n) throw ruleConflict();
    if (result.numDeletedRows) this.onInboxChange?.();
    this.pendingSince.delete(id);
  }

  async getEvents(options?: { ruleId?: string; status?: string; limit?: number }): Promise<AlertEvent[]> {
    const limit = queryLimit(options?.limit === undefined ? 50 : options.limit);
    let query = this.db.selectFrom('alert_events').selectAll().orderBy('firedAt', 'desc').orderBy('id', 'desc').limit(limit);
    if (options?.ruleId) query = query.where('ruleId', '=', options.ruleId);
    if (options?.status) query = query.where('status', '=', options.status);
    const rows = await query.execute();
    return rows.map(mapEvent);
  }

  /**
   * Firing and acknowledged alerts, joined with their rule.
   *
   * Resolved events are excluded: this answers "what needs attention now".
   * The message prefers the rule's `summary` annotation and falls back to the
   * expression and the observed value, so an alert always renders as
   * something a human can act on.
   */
  async getActiveAlerts(limit = 100): Promise<ActiveAlert[]> {
    const count = queryLimit(limit);
    const rows = await this.db
      .selectFrom('alert_events')
      .innerJoin('alert_rules', 'alert_rules.id', 'alert_events.ruleId')
      .select([
        'alert_events.id as id',
        'alert_events.ruleId as ruleId',
        'alert_events.originNode as originNode',
        'alert_events.legacyOrigin as legacyOrigin',
        'alert_events.status as status',
        'alert_events.value as value',
        'alert_events.annotations as eventAnnotations',
        'alert_events.firedAt as firedAt',
        'alert_events.resolvedAt as resolvedAt',
        'alert_events.acknowledgedAt as acknowledgedAt',
        'alert_rules.name as ruleName',
        'alert_rules.severity as severity',
        'alert_rules.expression as expression',
        'alert_rules.annotations as ruleAnnotations',
      ])
      .where('alert_events.status', '=', 'firing')
      .orderBy('alert_events.firedAt', 'desc')
      .orderBy('alert_events.id', 'desc')
      .limit(count)
      .execute();

    return rows.map((row) => {
      // Merged, not chosen.
      //
      // This was `eventAnnotations ?? ruleAnnotations`, so an event with ANY
      // annotations of its own lost every annotation its rule carried —
      // including `summary`, which is the sentence this list shows. An event
      // annotated `{node: …}` and nothing else would have rendered as the
      // raw expression, which is exactly what a replicated alert now looks
      // like: the master stamps the node it came from onto every one.
      //
      // The event's own values win where both have a key: the rule's
      // annotations are the template and the event's are what happened.
      const annotations = {
        ...alertAnnotations(row.ruleAnnotations),
        ...alertAnnotations(row.eventAnnotations),
      };
      const summary = typeof annotations['summary'] === 'string' ? (annotations['summary'] as string) : null;
      const node = row.originNode ?? null;
      const value = row.value !== null && row.value !== undefined ? String(row.value) : null;
      const storage = ALERT_EXPRESSION_FORMS[4].test(row.expression.trim());

      return {
        id: String(row.id),
        ...(storage && !row.legacyOrigin && { subject: 'host.storage' as const }),
        ...(row.legacyOrigin && typeof annotations['node'] === 'string' && { reportedNode: annotations['node'] }),
        ruleId: String(row.ruleId),
        ruleName: isReplicatedRule(row.ruleId) && typeof annotations['ruleName'] === 'string'
          ? annotations['ruleName'] : String(row.ruleName),
        severity: row.severity as AlertSeverity,
        message: summary && value && storage
          ? `${summary} · ${value}`
          : summary ?? (value ? `${row.expression} (value: ${value})` : String(row.expression)),
        firedAt: new Date(row.firedAt as unknown as string).toISOString(),
        resolvedAt: row.resolvedAt ? new Date(row.resolvedAt as unknown as string).toISOString() : null,
        acknowledged: row.acknowledgedAt !== null && row.acknowledgedAt !== undefined,
        node,
      };
    });
  }

  /**
   * Record who acknowledged a firing alert, and when. Only a firing one: a
   * resolved alert has nobody left to answer. And only the first time: the
   * moment it was taken, by whom, is the fact — a second click is not a
   * second taking.
   *
   * The acknowledger is the caller the RPC read from the session — it was a
   * field of the request, so anyone could sign an acknowledgement with
   * another operator's name. A console session is recorded by its account's
   * username; the CLI, admitted on the unix socket as `omnitron-local`, as
   * that — the audit trail's convention. Looked up by text, because
   * `omnitron-local` is no uuid and a uuid comparison would refuse the whole
   * acknowledgement over it.
   */
  async acknowledgeAlert(alertId: string, userId: string): Promise<boolean> {
    const user = await this.db
      .selectFrom('omnitron_users')
      .select('username')
      .where(sql<string>`${sql.ref('id')}::text`, '=', userId)
      .executeTakeFirst();
    const result = await this.db
      .updateTable('alert_events')
      .set({ acknowledgedAt: new Date(), acknowledgedBy: user?.username ?? userId } as any)
      .where('id', '=', alertId)
      .where('status', '=', 'firing')
      .where('acknowledgedAt', 'is', null)
      .executeTakeFirst();
    if (result.numUpdatedRows) this.onInboxChange?.();
    return Number(result.numUpdatedRows ?? 0) > 0;
  }

  async getSummary(): Promise<AlertSummary> {
    const statusCounts = await this.db
      .selectFrom('alert_events')
      .select(['status'])
      .select((eb) => eb.fn.count<string>('id').as('count'))
      .select((eb) => eb.fn.count<string>('acknowledgedAt').as('acknowledged'))
      .groupBy('status')
      .execute();

    let firing = 0;
    let acknowledged = 0;
    let resolved = 0;
    let total = 0;
    for (const row of statusCounts) {
      const count = Number(row.count);
      total += count;
      if (row.status === 'firing') {
        firing = count;
        acknowledged = Number(row.acknowledged);
      } else if (row.status === 'resolved') {
        resolved = count;
      }
    }

    // Firing alerts by severity — every severity named, zero included.
    const bySeverity = Object.fromEntries(ALERT_SEVERITIES.map((s) => [s, 0])) as AlertSummary['bySeverity'];
    const severityCounts = await this.db
      .selectFrom('alert_events')
      .innerJoin('alert_rules', 'alert_rules.id', 'alert_events.ruleId')
      .select(['alert_rules.severity'])
      .select((eb) => eb.fn.count<string>('alert_events.id').as('count'))
      .where('alert_events.status', '=', 'firing')
      .groupBy('alert_rules.severity')
      .execute();
    for (const row of severityCounts) {
      if (row.severity in bySeverity) bySeverity[row.severity as keyof typeof bySeverity] = Number(row.count);
    }

    return { firing, acknowledged, resolved, total, bySeverity };
  }
}

// =============================================================================
// Mappers
// =============================================================================

function mapRule(row: any): AlertRule {
  const annotations = row.annotations
    ? typeof row.annotations === 'string'
      ? JSON.parse(row.annotations)
      : row.annotations
    : null;
  return {
    id: row.id,
    revision: ruleRevision(row.reviewedState),
    name: row.name,
    expression: row.expression,
    // Read off the expression: a row filed as `log` by the old form watched nothing.
    type: alertRuleTypeOf(row.expression) ?? row.type,
    severity: row.severity,
    forDuration: row.forDuration ?? null,
    summary: typeof annotations?.summary === 'string' ? annotations.summary : null,
    enabled: Boolean(row.enabled),
    lastEvaluatedAt: row.lastEvaluatedAt ? (row.lastEvaluatedAt instanceof Date ? row.lastEvaluatedAt.toISOString() : String(row.lastEvaluatedAt)) : null,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt),
  };
}

function mapEvent(row: any): AlertEvent {
  const annotations = row.annotations ? alertAnnotations(row.annotations) : null;
  const storage = annotations?.['storage'] as { subjects?: unknown; revision?: unknown } | undefined;
  if (storage && Array.isArray(storage.subjects) && typeof storage.revision === 'number') {
    // Observable hardware evidence is in value. The origin alone needs its replacement and identity bookkeeping.
    delete annotations!['storage'];
    annotations!['storageRevision'] = storage.revision;
  }
  return {
    id: row.id,
    ruleId: row.ruleId,
    ...(row.legacyOrigin ? {} : { node: row.originNode ?? null }),
    ...(row.originNode && isReplicatedRule(row.ruleId) &&
      typeof annotations?.['ruleName'] === 'string' && typeof annotations['expression'] === 'string' && {
        sourceRule: { name: annotations['ruleName'], expression: annotations['expression'] },
      }),
    status: row.status,
    value: row.value ?? null,
    annotations,
    firedAt: row.firedAt instanceof Date ? row.firedAt.toISOString() : String(row.firedAt),
    resolvedAt: row.resolvedAt ? (row.resolvedAt instanceof Date ? row.resolvedAt.toISOString() : String(row.resolvedAt)) : null,
    acknowledgedAt: row.acknowledgedAt ? (row.acknowledgedAt instanceof Date ? row.acknowledgedAt.toISOString() : String(row.acknowledgedAt)) : null,
    acknowledgedBy: row.acknowledgedBy ?? null,
  };
}
