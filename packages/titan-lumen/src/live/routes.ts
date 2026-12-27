import { parseDocumentSync } from '@omnitron-dev/lumen-ast';
import type {
  LiveReviewBranch, LiveReviewCondition, LiveReviewStage, LiveReviewTemplate, LiveWorkflowBranch,
  LiveWorkflowOptions, LiveWorkflowStage, LiveWorkflowTemplate, LiveWorkflowWrite,
} from '../types.js';
import { DIGEST, sha256 } from './channels.js';
import { OPERATION_ID } from './range.js';

export const MAX_STAGES = 8;
export const MAX_SEATS = 16;
export const MAX_GROUP = 8;
export const MAX_TEMPLATES = 16;
// Each binary decision adds exactly one path. Three levels bound a
// template to seven conditions, eight final paths and 64 stage definitions.
const MAX_BRANCH_DEPTH = 3;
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

const MAX_MEASURE = 2_147_483_647;
function validCondition(when: LiveReviewCondition) {
  return !!when && typeof when === 'object' && !Array.isArray(when) &&
    Object.keys(when).every(k => k === 'metric' || k === 'atLeast') &&
    ['sourceLength', 'tableCount', 'formulaCount'].includes(when.metric) && positive(when.atLeast, MAX_MEASURE);
}

export function validBranch(branch: LiveWorkflowBranch) {
  const measured = new Map<LiveReviewCondition['metric'], number>();
  for (let depth = 1; depth <= MAX_BRANCH_DEPTH; depth++) {
    if (!branch || typeof branch !== 'object' || Array.isArray(branch) ||
      Object.keys(branch).some(k => !['when', 'actual', 'selected', 'next'].includes(k)) ||
      !validCondition(branch.when) || (branch.actual !== 0 && !positive(branch.actual, MAX_MEASURE)) ||
      branch.selected !== (branch.actual >= branch.when.atLeast ? 'primary' : 'otherwise')) return false;
    const previous = measured.get(branch.when.metric);
    if (previous !== undefined && previous !== branch.actual) return false;
    measured.set(branch.when.metric, branch.actual);
    if (branch.next === undefined) return true;
    branch = branch.next;
  }
  return false;
}

type ValidateRoles = (list: readonly string[]) => readonly string[];
function configureRoute(list: readonly LiveReviewStage[], roles: ValidateRoles, used = new Set<string>()) {
  if (!Array.isArray(list) || !positive(list.length, MAX_STAGES)) throw new TypeError('Provide 1–8 review stages');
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

function configureBranch(input: LiveReviewBranch, roles: ValidateRoles, used: Set<string>, depth = 1): LiveReviewBranch {
  if (depth > MAX_BRANCH_DEPTH || !input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some(k => !['when', 'otherwise', 'matchedBranch', 'otherwiseBranch'].includes(k)) ||
    !validCondition(input.when))
    throw new TypeError('Invalid review branch');
  const { metric, atLeast } = input.when;
  return Object.freeze({
    when: Object.freeze({ metric, atLeast }), otherwise: configureRoute(input.otherwise, roles, used),
    ...(input.matchedBranch !== undefined &&
      { matchedBranch: configureBranch(input.matchedBranch, roles, used, depth + 1) }),
    ...(input.otherwiseBranch !== undefined &&
      { otherwiseBranch: configureBranch(input.otherwiseBranch, roles, used, depth + 1) }),
  });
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
      Object.keys(item).some(key => !['id', 'label', 'stages', 'branch'].includes(key))) throw new TypeError('Invalid workflow template');
    used.add(item.id);
    const ids = new Set<string>();
    const stages = configureRoute(item.stages, roles, ids);
    return Object.freeze({ id: item.id, label: item.label, stages,
      ...(item.branch !== undefined && { branch: configureBranch(item.branch, roles, ids) }) });
  })) };
}

/** The top-level stages and every otherwise list each define one leaf.
 * Use this traversal for policy checks only, never to assign a reviewer. */
export function stagePaths(template: LiveReviewTemplate) {
  const paths = [template.stages];
  function collect(node: LiveReviewBranch) {
    paths.push(node.otherwise);
    if (node.matchedBranch) collect(node.matchedBranch);
    if (node.otherwiseBranch) collect(node.otherwiseBranch);
  }
  if (template.branch) collect(template.branch);
  return paths;
}

export function allStages(template: LiveReviewTemplate) {
  return template.branch ? stagePaths(template).flat() : template.stages;
}

export function configuredStage(policy: LiveWorkflowOptions, templateId: string | undefined, id: string) {
  const template = policy.templates?.find(t => t.id === templateId);
  return (template ? allStages(template) : templateId === undefined ? policy.stages : undefined)?.find(stage => stage.id === id);
}

export function route(policy: LiveWorkflowOptions, templateId?: string, branch?: LiveWorkflowBranch) {
  const template = policy.templates?.find(t => t.id === templateId);
  let path = templateId === undefined ? policy.stages : template?.stages;
  let node = template?.branch;
  if (branch !== undefined && !validBranch(branch)) return undefined;
  while (node) {
    if (!branch || branch.when.metric !== node.when.metric || branch.when.atLeast !== node.when.atLeast)
      return undefined;
    if (branch.selected === 'otherwise') {
      path = node.otherwise;
      node = node.otherwiseBranch;
    } else node = node.matchedBranch;
    branch = branch.next;
  }
  return branch === undefined ? path : undefined;
}

function stageRules(list: readonly LiveReviewStage[]) {
  return list.map(stage => [stage.id, stage.label, [...stage.roles].sort(),
    ...(stage.reviewers || stage.dueInMs
      ? [stage.reviewers ?? 1, stage.quorum ?? stage.reviewers ?? 1, stage.dueInMs, stage.remindBeforeMs] : []),
    ...(stage.escalateAfterMs !== undefined ? [stage.escalateAfterMs] : [])]);
}

/** Bind both child positions, including an absent child. Retain the exact
 * previous encoding for single-condition and unconditional routes. */
function branchRules(branch: LiveReviewBranch): unknown[] {
  const fields = [branch.when.metric, branch.when.atLeast, stageRules(branch.otherwise)];
  if (!branch.matchedBranch && !branch.otherwiseBranch) return ['branch-v1', ...fields];
  return ['branch-v2', ...fields, branch.matchedBranch ? branchRules(branch.matchedBranch) : null,
    branch.otherwiseBranch ? branchRules(branch.otherwiseBranch) : null];
}

export function policyId(policy: LiveWorkflowOptions, templateId?: string) {
  const template = policy.templates?.find(t => t.id === templateId);
  const list = templateId === undefined ? policy.stages : template?.stages;
  if (!list) return undefined;
  const branch = template?.branch;
  return sha256(JSON.stringify([[...policy.authorRoles].sort(), [...policy.reviewerRoles].sort(),
    [...policy.publisherRoles].sort(), stageRules(list),
    ...(template ? [template.id, template.label] : []),
    ...(branch ? branchRules(branch) : [])]));
}

export function matchesRoles(policy: LiveWorkflowOptions, id: string, roles: readonly string[], templateId?: string) {
  return policy.reviewerRoles.some(role => roles.includes(role)) &&
    !!configuredStage(policy, templateId, id)?.roles.some(role => roles.includes(role));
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

function countStructures(content: string, path: string) {
  const ast = parseDocumentSync(content, path);
  if (ast.diagnostics?.some(d => d.severity === 'error')) throw Error('Cannot evaluate the review condition');
  const nodes = [...ast.children];
  let tableCount = 0, formulaCount = 0;
  while (nodes.length) {
    const node = nodes.pop()!;
    if (node.type === 'table') tableCount++;
    if (node.type === 'mathInline' || node.type === 'mathBlock') formulaCount++;
    if (Array.isArray(node.children)) for (const child of node.children) nodes.push(child);
  }
  return { tableCount, formulaCount };
}

/** Only an authorized draft needs measurements. Parse at most once for all
 * configured templates and skip the AST entirely for length-only rules. */
export function templateChoices(policy: LiveWorkflowOptions, content: string, path: string): LiveWorkflowTemplate[] | undefined {
  let counts: ReturnType<typeof countStructures> | undefined;
  function evaluate(node: LiveReviewBranch): LiveWorkflowBranch {
    const { when } = node;
    const actual = when.metric === 'sourceLength' ? content.length :
      (counts ??= countStructures(content, path))[when.metric];
    const selected = actual >= when.atLeast ? 'primary' : 'otherwise';
    const next = selected === 'primary' ? node.matchedBranch : node.otherwiseBranch;
    return { when, actual, selected, ...(next && { next: evaluate(next) }) };
  }
  return policy.templates?.map(({ id, label, stages, branch }) => {
    const summary = { id, label, reviewPolicy: policyId(policy, id)! };
    if (!branch) return { ...summary, stages: emptyStages(stages) };
    const decision = evaluate(branch);
    const selected = route(policy, id, decision);
    if (!selected) throw Error('Invalid review route decision');
    return { ...summary, stages: emptyStages(selected), branch: decision };
  });
}
