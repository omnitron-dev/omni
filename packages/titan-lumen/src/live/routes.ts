import type {
  LiveReviewStage, LiveReviewTemplate, LiveWorkflowOptions, LiveWorkflowStage, LiveWorkflowTemplate, LiveWorkflowWrite,
} from '../types.js';
import { DIGEST, sha256 } from './channels.js';
import { OPERATION_ID } from './range.js';

export const MAX_STAGES = 8;
export const MAX_SEATS = 16;
export const MAX_GROUP = 8;
export const MAX_TEMPLATES = 16;
export const stageId = (id: unknown): id is string => typeof id === 'string' && OPERATION_ID.test(id);
export const cleanText = (text: unknown, max: number): text is string => typeof text === 'string' &&
  text.length > 0 && text.length <= max && text.trim() === text && text.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(text);
export const reviewerId = (id: unknown): id is string => cleanText(id, 256);
function positive(value: number, max: number) { return Number.isSafeInteger(value) && value >= 1 && value <= max; }
export function validTiming({ dueInMs, remindBeforeMs, escalateAfterMs }:
  Pick<LiveReviewStage, 'dueInMs' | 'remindBeforeMs' | 'escalateAfterMs'>) {
  return (dueInMs === undefined || positive(dueInMs, 365 * 86_400_000)) &&
    (escalateAfterMs === undefined || (dueInMs !== undefined &&
      (escalateAfterMs === 0 || positive(escalateAfterMs, 365 * 86_400_000)))) &&
    (remindBeforeMs === undefined || (dueInMs !== undefined && positive(remindBeforeMs, dueInMs - 1)));
}

type ValidateRoles = (list: readonly string[]) => readonly string[];
function configureRoute(list: readonly LiveReviewStage[], roles: ValidateRoles) {
  if (!Array.isArray(list) || !positive(list.length, MAX_STAGES)) throw new TypeError('Provide 1–8 review stages');
  const used = new Set<string>();
  let count = 0;
  return Object.freeze([...list].map((stage: LiveReviewStage) => {
    if (!stage || !stageId(stage.id) || used.has(stage.id) || !cleanText(stage.label, 128) ||
      Object.keys(stage).some(k => !['id', 'label', 'roles', 'reviewers', 'quorum', 'dueInMs', 'remindBeforeMs', 'escalateAfterMs'].includes(k)))
      throw new TypeError('Invalid or duplicate review stage');
    const { id, label, reviewers = 1, quorum = reviewers, dueInMs, remindBeforeMs, escalateAfterMs } = stage;
    if (!positive(reviewers, MAX_GROUP) || !positive(quorum, reviewers) || !validTiming(stage) ||
      (count += reviewers) > MAX_SEATS) throw new TypeError('Invalid review group, quorum or deadline');
    used.add(stage.id);
    return Object.freeze({ id, label, roles: roles(stage.roles), ...(reviewers > 1 && { reviewers, quorum }),
      ...(dueInMs && { dueInMs }), ...(remindBeforeMs && { remindBeforeMs }),
      ...(escalateAfterMs !== undefined && { escalateAfterMs }) });
  }));
}

export function configureStages(input: LiveWorkflowOptions, roles: ValidateRoles) {
  const { reminderIntervalMs: interval, templates, resolveReviewers } = input;
  if (interval !== undefined && (!positive(interval, 3_600_000) || interval < 1000))
    throw new TypeError('Invalid reminder interval');
  if (templates === undefined && input.stages === undefined && resolveReviewers === undefined) return {};
  if (typeof resolveReviewers !== 'function' || (input.stages === undefined) === (templates === undefined))
    throw new TypeError('Choose stages or templates and provide a reviewer directory');
  if (templates === undefined) return { stages: configureRoute(input.stages!, roles) };
  if (!Array.isArray(templates) || !positive(templates.length, MAX_TEMPLATES))
    throw new TypeError('Provide 1–16 workflow templates');
  const used = new Set<string>();
  return { templates: Object.freeze([...templates].map((item: LiveReviewTemplate) => {
    if (!item || !stageId(item.id) || used.has(item.id) || !cleanText(item.label, 128) ||
      Object.keys(item).some(key => !['id', 'label', 'stages'].includes(key))) throw new TypeError('Invalid workflow template');
    used.add(item.id);
    return Object.freeze({ id: item.id, label: item.label, stages: configureRoute(item.stages, roles) });
  })) };
}

export function route(policy: LiveWorkflowOptions, templateId?: string) {
  return templateId === undefined ? policy.stages : policy.templates?.find(item => item.id === templateId)?.stages;
}

/** Preserve the exact 009 digest for existing single-assignee routes. */
export function policyId(policy: LiveWorkflowOptions, templateId?: string) {
  const list = route(policy, templateId);
  if (!list) return undefined;
  return sha256(JSON.stringify([[...policy.authorRoles].sort(), [...policy.reviewerRoles].sort(),
    [...policy.publisherRoles].sort(), list.map(stage => [stage.id, stage.label, [...stage.roles].sort(),
      ...(stage.reviewers || stage.dueInMs
        ? [stage.reviewers ?? 1, stage.quorum ?? stage.reviewers ?? 1, stage.dueInMs, stage.remindBeforeMs] : []),
      ...(stage.escalateAfterMs !== undefined ? [stage.escalateAfterMs] : [])]),
    ...(templateId ? [templateId, policy.templates!.find(t => t.id === templateId)!.label] : [])]));
}

export function matchesRoles(policy: LiveWorkflowOptions, id: string, roles: readonly string[], templateId?: string) {
  return policy.reviewerRoles.some(role => roles.includes(role)) &&
    !!route(policy, templateId)?.find(s => s.id === id)?.roles.some(role => roles.includes(role));
}

export function validAssignments(input: LiveWorkflowWrite) {
  const { reviewerIds, reviewPolicy, stageId: target, reviewerId: assigned, previousReviewerId, templateId } = input;
  if (templateId !== undefined && (!stageId(templateId) || input.action !== 'submit' || !reviewerIds)) return false;
  if (input.action === 'delegate') return stageId(target) && reviewerId(assigned) && reviewerIds === undefined &&
    reviewPolicy === undefined && previousReviewerId === undefined;
  if (input.action === 'reassign') return stageId(target) && reviewerId(assigned) && reviewerIds === undefined &&
    reviewPolicy === undefined && (previousReviewerId === undefined || reviewerId(previousReviewerId));
  if (target !== undefined || assigned !== undefined || previousReviewerId !== undefined) return false;
  if (reviewerIds === undefined) return reviewPolicy === undefined;
  return input.action === 'submit' && typeof reviewPolicy === 'string' && DIGEST.test(reviewPolicy) &&
    Array.isArray(reviewerIds) && positive(reviewerIds.length, MAX_SEATS) &&
    [...reviewerIds].every(reviewerId) && new Set(reviewerIds).size === reviewerIds.length;
}

export function emptyStages(list: readonly LiveReviewStage[]): LiveWorkflowStage[] {
  const unassigned = () => ({ reviewerId: null, status: 'pending' as const, version: null });
  return list.map(({ id, label, reviewers = 1, quorum = reviewers, dueInMs, remindBeforeMs, escalateAfterMs }) => ({
    id, label, ...unassigned(),
    ...(reviewers > 1 && { reviewers: Array.from({ length: reviewers }, unassigned), quorum }),
    ...(dueInMs && { dueInMs }), ...(remindBeforeMs && { remindBeforeMs }),
    ...(escalateAfterMs !== undefined && { escalateAfterMs }),
  }));
}

export function templateChoices(policy: LiveWorkflowOptions): LiveWorkflowTemplate[] | undefined {
  return policy.templates?.map(({ id, label, stages }) => ({
    id, label, reviewPolicy: policyId(policy, id)!, stages: emptyStages(stages),
  }));
}
