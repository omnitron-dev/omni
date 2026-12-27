/**
 * Alert DTOs — the wire shapes of the OmnitronAlerts service.
 *
 * Declared away from `services/alert.service.ts` for the reason set out in
 * `./auth.ts`: a DTO that imports from an implementation drags decorators
 * and the server's dependency graph into the console's build.
 */

import type { AlertSeverity } from '../alert-expression.js';

export type { AlertSeverity };
/** Read off the expression (`alertRuleTypeOf`), never chosen: a state or a figure. */
export type AlertRuleType = 'metric' | 'health';
/**
 * Two states. `acknowledged` and `silenced` were in this union and nothing
 * ever wrote them — an acknowledgement is who and when on a firing alert
 * (`acknowledgedAt`), not a third state it leaves for.
 */
export type AlertEventStatus = 'firing' | 'resolved';

export interface AlertRule {
  id: string;
  /** Opaque snapshot of the stored definition. Older daemons omit this. */
  revision?: string;
  name: string;
  expression: string;
  type: AlertRuleType;
  severity: AlertSeverity;
  /** Seconds the condition must hold before the alert fires; null fires at once. */
  forDuration: number | null;
  /** The sentence the alert is listed with; null lists the expression and its value. */
  summary: string | null;
  enabled: boolean;
  lastEvaluatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Source IDs are scoped by the node's replication epoch, not by wall time. */
export interface AlertDrillTicket {
  eventId: string;
  firedAt: string;
  resolvedAt: string;
  firing: string;
  resolved: string;
}

export interface AlertDrillStart {
  nodeId: string;
  ticket: AlertDrillTicket;
  /** Only returned after a replacement authenticated peer owns the enrolled transport. */
  reconnect: null | { disconnectedAt: string; connectedAt: string };
}

export interface AlertDrillEvidence {
  nodeId: string;
  eventId: string;
  projectionId: string;
  state: 'pending' | 'confirmed' | 'failed';
  transitions: Array<{
    status: 'firing' | 'resolved';
    entryId: string;
    origin: string | null;
    acknowledgedAt: string | null;
    controller: string | null;
    ingestedAt: string | null;
  }>;
  projected: boolean;
}

export interface AlertEvent {
  /** Authenticated registry identity, null for this daemon. Absent for legacy records. */
  node?: string | null;
  /** Enrolled incident definition, independent of local editable thresholds. */
  sourceRule?: { name: string; expression: string };
  id: string;
  ruleId: string;
  status: AlertEventStatus;
  value: string | null;
  annotations: Record<string, unknown> | null;
  firedAt: string;
  resolvedAt: string | null;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
}

export interface AlertSummary {
  /** Firing now, acknowledged or not. */
  firing: number;
  /** Of those, acknowledged by someone. */
  acknowledged: number;
  resolved: number;
  total: number;
  /** Firing now, by severity. */
  bySeverity: Record<AlertSeverity, number>;
}

/** A new rule — checked by `readAlertRuleFields`, in the form and again in the daemon. */
export interface CreateAlertRuleInput {
  name: string;
  expression: string;
  severity: AlertSeverity;
  forDuration?: number | null;
  summary?: string | null;
  enabled?: boolean;
}

export interface AlertRuleTarget {
  id: string;
  /** Match the reviewed rule during the write. Legacy callers may omit it. */
  expectedRevision?: string;
}

/** A change to a rule: whatever is present, checked the same way. */
export interface UpdateAlertRuleInput extends AlertRuleTarget {
  name?: string;
  expression?: string;
  severity?: AlertSeverity;
  forDuration?: number | null;
  summary?: string | null;
  enabled?: boolean;
}

/**
 * An alert event joined with the rule that produced it.
 *
 * The console renders a severity chip and a rule name next to every firing
 * alert, but `AlertEvent` carries neither — severity and name live on the
 * rule. It was calling a `listActiveAlerts()` that had never been
 * implemented, so the page 404'd on load and rendered nothing. Doing the
 * join on the server keeps it one query instead of a fetch-rules-then-match
 * round trip in the browser.
 */
export interface ActiveAlert {
  /** Only on an explicit, account-bound inbox read. Independent of acknowledgement. */
  inboxRead?: boolean;
  id: string;
  subject?: 'host.storage';
  /** Retained label from before the master stored the mesh source separately from user annotations. */
  reportedNode?: string;
  ruleId: string;
  ruleName: string;
  severity: AlertSeverity;
  message: string;
  firedAt: string;
  resolvedAt: string | null;
  acknowledged: boolean;
  /**
   * The node that raised it, or null when this master raised it itself.
   *
   * The authenticated mesh connection supplies the origin. Operator annotations cannot set it.
   */
  node: string | null;
}
