import type {
  LiveReviewStage, LiveWorkflowAction, LiveWorkflowOptions, LiveWorkflowStage, LiveWorkflowWrite,
} from '../types.js';
import type { WorkflowRow } from './schema.js';
import { DIGEST, sha256 } from './channels.js';
import { OPERATION_ID } from './range.js';

const MAX_STAGES = 8;
const MAX_CHANGES = 16;
/** Submission, up to sixteen transfers, up to eight decisions, then publish or withdraw. */
export const MAX_DECISIONS = 2 + MAX_STAGES + MAX_CHANGES;

export interface StageRecord {
  policy: string;
  first: number;
  stages: LiveWorkflowStage[];
  target?: string;
}

export const stageId = (id: unknown): id is string => typeof id === 'string' && OPERATION_ID.test(id);
export const cleanText = (text: unknown, max: number): text is string => typeof text === 'string' &&
  text.length > 0 && text.length <= max && text.trim() === text && text.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(text);
export const reviewerId = (id: unknown): id is string => cleanText(id, 256);

export function configureStages(input: LiveWorkflowOptions, roles: (list: readonly string[]) => readonly string[]) {
  if (input.stages === undefined && input.resolveReviewers === undefined) return undefined;
  if (!Array.isArray(input.stages) || !input.stages.length || input.stages.length > MAX_STAGES ||
    typeof input.resolveReviewers !== 'function') throw new TypeError('Provide 1–8 review stages and a reviewer directory');
  const used = new Set<string>();
  return Object.freeze([...input.stages].map((stage: LiveReviewStage) => {
    if (!stage || !stageId(stage.id) || used.has(stage.id) || !cleanText(stage.label, 128) ||
      Object.keys(stage).some(k => !['id', 'label', 'roles'].includes(k))) throw new TypeError('Invalid or duplicate review stage');
    used.add(stage.id);
    return Object.freeze({ id: stage.id, label: stage.label, roles: roles(stage.roles) });
  }));
}

export function policyId(policy: LiveWorkflowOptions) {
  if (!policy.stages) return undefined;
  return sha256(JSON.stringify([[...policy.authorRoles].sort(), [...policy.reviewerRoles].sort(),
    [...policy.publisherRoles].sort(), policy.stages.map(stage => [stage.id, stage.label, [...stage.roles].sort()])]));
}

export function matchesRoles(policy: LiveWorkflowOptions, id: string, roles: readonly string[]) {
  return policy.reviewerRoles.some(role => roles.includes(role)) &&
    !!policy.stages?.find(s => s.id === id)?.roles.some(role => roles.includes(role));
}

export function validAssignments(input: LiveWorkflowWrite) {
  const { reviewerIds, reviewPolicy, stageId: target, reviewerId: assigned } = input;
  if (reviewerIds === undefined ? reviewPolicy !== undefined : typeof reviewPolicy !== 'string' || !DIGEST.test(reviewPolicy))
    return false;
  if (input.action === 'reassign') return stageId(target) && reviewerId(assigned) && reviewerIds === undefined;
  if (target !== undefined || assigned !== undefined) return false;
  if (reviewerIds === undefined) return true;
  return input.action === 'submit' && Array.isArray(reviewerIds) && reviewerIds.length > 0 && reviewerIds.length <= MAX_STAGES &&
    [...reviewerIds].every(reviewerId) && new Set(reviewerIds).size === reviewerIds.length;
}

export function emptyStages(stages: readonly LiveReviewStage[]): LiveWorkflowStage[] {
  return stages.map(({ id, label }) => ({ id, label, reviewerId: null, status: 'pending', version: null }));
}

export function beginRound(policy: LiveWorkflowOptions, assigned: readonly string[], author: string, version: number) {
  if (!policy.stages || policy.stages.length !== assigned.length || assigned.includes(author)) return undefined;
  const stages = emptyStages(policy.stages);
  for (const [i, stage] of stages.entries()) {
    stage.reviewerId = assigned[i]!;
    if (i === 0) stage.status = 'current';
  }
  return { policy: policyId(policy)!, first: version, stages };
}

function invalid(): never { throw new Error('Lumen review stage integrity check failed'); }

export function stageRecord(raw?: string | null): StageRecord | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== 'string' || raw.length > 32_768) invalid();
  let record: StageRecord;
  try { record = JSON.parse(raw); } catch { invalid(); }
  if (!record || !Number.isInteger(record.first) || record.first < 1 || typeof record.policy !== 'string' ||
    !DIGEST.test(record.policy) || !Array.isArray(record.stages) || !record.stages.length ||
    record.stages.length > MAX_STAGES || record.stages.some(s =>
      !s || !stageId(s.id) || !cleanText(s.label, 128) || !reviewerId(s.reviewerId)) ||
    new Set(record.stages.map(s => s.id)).size !== record.stages.length ||
    new Set(record.stages.map(s => s.reviewerId)).size !== record.stages.length) invalid();
  return record;
}

export function assignedStage(raw: string | null | undefined, recipient: string,
  policy?: LiveWorkflowOptions, roles?: readonly string[]): string | undefined {
  const record = stageRecord(raw);
  if (!record || !policy || !roles || policyId(policy) !== record.policy) return undefined;
  const current = record.stages.find(s => s.status === 'current' && s.reviewerId === recipient);
  return current && matchesRoles(policy, current.id, roles) ? current.label : undefined;
}

export function canReassign(record: StageRecord, version: number): boolean {
  const completed = record.stages.filter(s => s.status === 'approved').length;
  return version - record.first - completed < MAX_CHANGES;
}

export function advanceRound(previous: StageRecord, action: LiveWorkflowAction, author: string, version: number,
  target?: string, replacement?: string): StageRecord | undefined {
  const stages = previous.stages.map(s => ({ ...s }));
  const record: StageRecord = { policy: previous.policy, first: previous.first, stages };
  const index = stages.findIndex(s => s.status === 'current');
  const current = stages[index];
  if (action === 'withdraw') {
    if (current) current.status = 'pending';
  } else if (action === 'publish') {
    if (!stages.every(s => s.status === 'approved')) return undefined;
  } else if (action === 'reassign') {
    const slot = stages.find(s => s.id === target);
    if (!current || !slot || slot.version !== null || !canReassign(previous, version - 1) || !reviewerId(replacement) ||
      replacement === author || stages.some(s => s.reviewerId === replacement)) return undefined;
    slot.reviewerId = replacement;
    record.target = slot.id;
  } else {
    if (!current || current.reviewerId !== author || (action !== 'approve' && action !== 'requestChanges')) return undefined;
    current.status = action === 'approve' ? 'approved' : 'changesRequested';
    current.version = version;
    if (action === 'approve' && stages[index + 1]) stages[index + 1]!.status = 'current';
  }
  return record;
}

/** Replay the recorded transition without consulting a possibly changed
 * directory. The next write separately checks the live grants and policy. */
export function verifyRound(row: WorkflowRow, prior: WorkflowRow | undefined, record: StageRecord): void {
  if (record.stages.some(s => s.reviewerId === row.submitted_by)) invalid();
  if (row.action === 'submit') {
    if (row.author !== row.submitted_by || row.reviewed_by !== null || record.first !== row.version ||
      record.target !== undefined || record.stages.some((s, i) => s.version !== null || s.status !== (i ? 'pending' : 'current'))) invalid();
    return;
  }
  const before = stageRecord(prior?.stage_record);
  if (!prior || !before || record.first >= row.version || row.version - record.first >= MAX_DECISIONS ||
    !['submit', 'approve', 'reassign'].includes(prior.action)) invalid();
  const expected = advanceRound(before, row.action, row.author, row.version,
    record.target, record.stages.find(stage => stage.id === record.target)?.reviewerId ?? undefined);
  const reviewed = row.action === 'publish' ? prior.author :
    row.action === 'approve' || row.action === 'requestChanges' ? row.author : null;
  if (!expected || row.reviewed_by !== reviewed || JSON.stringify(expected) !== row.stage_record) invalid();
}

export function matchesAssignment(row: WorkflowRow, input: LiveWorkflowWrite) {
  const record = stageRecord(row.stage_record);
  if (input.action === 'submit')
    return record?.policy === input.reviewPolicy &&
      JSON.stringify(record?.stages.map(s => s.reviewerId)) === JSON.stringify(input.reviewerIds);
  if (input.action === 'reassign')
    return record?.target === input.stageId && record?.stages.find(s => s.id === input.stageId)?.reviewerId === input.reviewerId;
  return true;
}
