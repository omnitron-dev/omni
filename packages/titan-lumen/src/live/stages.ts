import type {
  LiveWorkflowBranch, LiveWorkflowOptions, LiveWorkflowReviewer, LiveWorkflowStage, LiveWorkflowWrite,
} from '../types.js';
import type { WorkflowRow } from './schema.js';
import { DIGEST } from './channels.js';
import {
  cleanText, emptyStages, matchesRoles, MAX_GROUP, MAX_SEATS, MAX_STAGES,
  policyId, reviewerId, route, stageId, validBranch, validTiming,
} from './routes.js';
export { matchesRoles, policyId } from './routes.js';

const MAX_CHANGES = 16;
/** Submission, up to sixteen transfers and sixteen votes, then publish or withdraw. */
export const MAX_DECISIONS = 2 + MAX_SEATS + MAX_CHANGES;

export interface StageRecord {
  policy: string;
  first: number;
  stages: LiveWorkflowStage[];
  /** Start of the active assignment. A group can also replace individual seats.
   * Kept off the public single-reviewer shape and absent in 009 histories. */
  activeSince?: number;
  templateId?: string;
  templateLabel?: string;
  branch?: LiveWorkflowBranch;
  target?: string;
  previous?: string;
  delegatedSlot?: number;
  /** Original base for a vote merged with intervening votes in the same group. */
  voteBase?: number;
}

export function seats(stage: LiveWorkflowStage): readonly LiveWorkflowReviewer[] {
  return stage.reviewers ?? [stage];
}
export function currentReviewers(stage: LiveWorkflowStage) {
  return seats(stage).filter(s => s.status === 'current').map(s => s.reviewerId!);
}
function allIds(stages: readonly LiveWorkflowStage[]) {
  return stages.flatMap(stage => seats(stage).map(s => s.reviewerId!));
}

function activate(stage: LiveWorkflowStage, version: number, now: number) {
  stage.status = 'current';
  for (const slot of stage.reviewers ?? []) {
    slot.status = 'current';
    slot.activeSince = version;
  }
  if (stage.dueInMs) {
    stage.dueAt = now + stage.dueInMs;
    if (stage.remindBeforeMs) stage.remindAt = stage.dueAt - stage.remindBeforeMs;
    if (stage.escalateAfterMs !== undefined) stage.escalateAt = stage.dueAt + stage.escalateAfterMs;
  }
}
function close(stage: LiveWorkflowStage) {
  for (const slot of seats(stage)) if (slot.status === 'current') {
    slot.status = 'pending';
    delete slot.activeSince;
  }
}
export function beginRound(policy: LiveWorkflowOptions, assigned: readonly string[], author: string,
  version: number, now: number, templateId?: string, branch?: LiveWorkflowBranch): StageRecord | undefined {
  const list = route(policy, templateId, branch);
  if (!list || assigned.includes(author)) return undefined;
  const stages = emptyStages(list);
  const slots = stages.flatMap(seats);
  if (slots.length !== assigned.length) return undefined;
  for (const [i, slot] of slots.entries()) slot.reviewerId = assigned[i]!;
  activate(stages[0]!, version, now);
  return { policy: policyId(policy, templateId)!, first: version, stages, activeSince: version,
    ...(templateId && { templateId, templateLabel: policy.templates!.find(t => t.id === templateId)!.label }),
    ...(branch && { branch }) };
}
function invalid(): never { throw new Error('Lumen review stage integrity check failed'); }

/** Check the exact path when the original configuration remains available.
 * Older or suspended policies are still readable and can be withdrawn. */
function verifyPath(record: StageRecord, policy: LiveWorkflowOptions) {
  if (!record.templateId || record.policy !== policyId(policy, record.templateId)) return;
  const template = policy.templates!.find(t => t.id === record.templateId)!;
  const path = route(policy, record.templateId, record.branch);
  if (!path || template.label !== record.templateLabel || path.length !== record.stages.length) invalid();
  for (const [i, stage] of record.stages.entries()) {
    const expected = path[i]!;
    if (stage.id !== expected.id || stage.label !== expected.label ||
      seats(stage).length !== (expected.reviewers ?? 1) ||
      (stage.quorum ?? 1) !== (expected.quorum ?? expected.reviewers ?? 1) ||
      stage.dueInMs !== expected.dueInMs || stage.remindBeforeMs !== expected.remindBeforeMs ||
      stage.escalateAfterMs !== expected.escalateAfterMs) invalid();
  }
}

export function stageRecord(raw?: string | null, policy?: LiveWorkflowOptions): StageRecord | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== 'string' || raw.length > 32_768) invalid();
  let record: StageRecord;
  try { record = JSON.parse(raw); } catch { invalid(); }
  if (!record || !Number.isInteger(record.first) || record.first < 1 || typeof record.policy !== 'string' ||
    !DIGEST.test(record.policy) || !Array.isArray(record.stages) || !record.stages.length ||
    record.stages.length > MAX_STAGES || record.stages.some(s =>
      !s || !stageId(s.id) || !cleanText(s.label, 128) || !validTiming(s) ||
      (s.reviewers === undefined ? s.quorum !== undefined : s.reviewerId !== null || !Array.isArray(s.reviewers) ||
        s.reviewers.length < 2 || s.reviewers.length > MAX_GROUP || !Number.isInteger(s.quorum) ||
        s.quorum! < 1 || s.quorum! > s.reviewers.length) || seats(s).some(slot => !slot || !reviewerId(slot.reviewerId))) ||
    (record.branch !== undefined && (!record.templateId || !validBranch(record.branch))) ||
    (record.templateId === undefined ? record.templateLabel !== undefined :
      !stageId(record.templateId) || !cleanText(record.templateLabel, 128)) ||
    new Set(record.stages.map(s => s.id)).size !== record.stages.length) invalid();
  const ids = allIds(record.stages);
  if (ids.length > MAX_SEATS || new Set(ids).size !== ids.length) invalid();
  if (policy) verifyPath(record, policy);
  return record;
}

export function assignedStage(raw: string | null | undefined, recipient: string,
  policy: LiveWorkflowOptions | undefined, roles: readonly string[], eventVersion: number, reminder: boolean,
  latestVersion: number): string | undefined {
  const record = stageRecord(raw, policy);
  if (!record || !policy || eventVersion < record.first || eventVersion > latestVersion ||
    policyId(policy, record.templateId) !== record.policy) return undefined;
  const current = record.stages.find(s => s.status === 'current' && currentReviewers(s).includes(recipient));
  if (!current || !matchesRoles(policy, current.id, roles, record.templateId)) return undefined;
  const since = current.reviewers?.find(slot => slot.reviewerId === recipient)?.activeSince ??
    record.activeSince ?? latestVersion;
  return (reminder ? eventVersion >= since : eventVersion === since) ? current.label : undefined;
}

export function canReassign(record: StageRecord, version: number): boolean {
  const votes = record.stages.flatMap(seats).filter(s => s.status === 'approved').length;
  return version - record.first - votes < MAX_CHANGES;
}

/** Slot positions stay fixed throughout a submission. Even an intervening
 * editor transfer cannot turn a delegated seat into a fresh delegation. */
export function canDelegate(record: StageRecord, history: readonly WorkflowRow[], author: string) {
  const active = record.stages.find(stage => stage.status === 'current');
  if (!active || !history.length || !canReassign(record, history[0]!.version)) return false;
  const index = seats(active).findIndex(s => s.reviewerId === author && s.status === 'current');
  if (index === -1) return false;
  return !history.some(row => {
    if (row.version < record.first || row.action !== 'delegate') return false;
    const decision = stageRecord(row.stage_record);
    return decision?.target === active.id && decision.delegatedSlot === index;
  });
}

/** Exclude former occupants too, including people removed by the author.
 * Only submission and transfers can add an identity. */
export function roundMembers(record: StageRecord, history: readonly WorkflowRow[]) {
  const members = new Set(allIds(record.stages));
  for (const row of history) {
    if (row.version < record.first) break;
    if (row.action !== 'submit' && row.action !== 'delegate' && row.action !== 'reassign') continue;
    const decision = stageRecord(row.stage_record);
    if (!decision || decision.first !== record.first) invalid();
    for (const id of allIds(decision.stages)) members.add(id);
  }
  return members;
}

type Transition = Pick<LiveWorkflowWrite, 'action' | 'stageId' | 'reviewerId' | 'previousReviewerId' | 'version'>;
export function advanceRound(previous: StageRecord, input: Transition, author: string, version: number,
  now: number): StageRecord | undefined {
  const { action, stageId: target, reviewerId: replacement, previousReviewerId } = input;
  const stages = structuredClone(previous.stages);
  const { policy, first, templateId, templateLabel, branch } = previous;
  const record: StageRecord = { policy, first, stages, ...(templateId && { templateId, templateLabel }), ...(branch && { branch }) };
  const index = stages.findIndex(s => s.status === 'current');
  const current = stages[index];
  if (action === 'withdraw') {
    if (current) {
      close(current);
      current.status = 'pending';
    }
  } else if (action === 'publish') {
    if (!stages.every(s => s.status === 'approved')) return undefined;
  } else if (action === 'reassign' || action === 'delegate') {
    const stage = stages.find(s => s.id === target);
    if (!stage || stage.version !== null || !current || !canReassign(previous, version - 1) ||
      !reviewerId(replacement) || replacement === author || allIds(stages).includes(replacement)) return undefined;
    const slot = action === 'delegate'
      ? seats(stage).find(s => stage === current && s.status === 'current' && s.reviewerId === author)
      : stage.reviewers ? stage.reviewers.find(s => s.reviewerId === previousReviewerId)
        : previousReviewerId === undefined ? stage : undefined;
    if (!slot || slot.version !== null) return undefined;
    slot.reviewerId = replacement;
    if (stage.reviewers && slot.status === 'current') slot.activeSince = version;
    record.target = stage.id;
    if (action === 'delegate') {
      record.previous = author;
      record.delegatedSlot = seats(stage).indexOf(slot);
    } else if (previousReviewerId) record.previous = previousReviewerId;
  } else {
    if (!current || (action !== 'approve' && action !== 'requestChanges')) return undefined;
    const slot = seats(current).find(s => s.reviewerId === author && s.status === 'current');
    if (!slot) return undefined;
    if (input.version !== version - 1) record.voteBase = input.version;
    slot.status = action === 'approve' ? 'approved' : 'changesRequested';
    slot.version = version;
    delete slot.activeSince;
    if (action === 'requestChanges' || seats(current).filter(s => s.status === 'approved').length >= (current.quorum ?? 1)) {
      close(current);
      current.status = slot.status;
      current.version = version;
      if (action === 'approve' && stages[index + 1]) activate(stages[index + 1]!, version, now);
    }
  }
  // Before 010 every decision created a fresh task. On the first write
  // after upgrade the latest recorded task is still the one to keep.
  const active = stages.find(s => s.status === 'current');
  if (active) record.activeSince = active !== current || (target === active.id && !active.reviewers)
    ? version : (previous.activeSince ?? version - 1);
  return record;
}

/** A concurrent vote may pass other votes only. Pin the exact activated
 * group at both ends, even when a replacement later restores the same ID. */
export function mayMergeVote(rows: readonly WorkflowRow[], base: number, author: string) {
  const gap = (rows[0]?.version ?? 0) - base;
  if (!Number.isSafeInteger(base) || gap <= 0 || gap >= MAX_GROUP || rows[gap]?.version !== base ||
    rows.slice(0, gap).some(row => row.action !== 'approve')) return false;
  const active = (row: WorkflowRow) => stageRecord(row.stage_record)?.stages.find(s =>
    s.status === 'current' && s.reviewers && currentReviewers(s).includes(author));
  const start = active(rows[gap]!);
  return !!start && active(rows[0]!)?.id === start.id;
}

/** Reconstruct the exact recorded decision independently of the current directory. */
export function verifyRound(row: WorkflowRow, older: readonly WorkflowRow[], record: StageRecord): void {
  if (allIds(record.stages).some(id => id === row.submitted_by)) invalid();
  if (row.action === 'submit') {
    if (row.author !== row.submitted_by || row.reviewed_by !== null || record.first !== row.version ||
      (record.activeSince === undefined ? record.templateId || record.stages.some(s => s.reviewers || s.dueInMs)
        : record.activeSince !== row.version) ||
      record.target !== undefined || record.previous !== undefined || record.voteBase !== undefined ||
      record.delegatedSlot !== undefined) invalid();
    for (const [i, stage] of record.stages.entries()) {
      const initial = i ? 'pending' : 'current';
      const due = !i && stage.dueInMs ? Number(row.created_at) + stage.dueInMs : undefined;
      if (stage.version !== null || stage.status !== initial || stage.dueAt !== due ||
        stage.remindAt !== (due && stage.remindBeforeMs ? due - stage.remindBeforeMs : undefined) ||
        stage.escalateAt !== (due && stage.escalateAfterMs !== undefined ? due + stage.escalateAfterMs : undefined) ||
        seats(stage).some(s => s.version !== null || s.status !== initial ||
          s.activeSince !== (!i && stage.reviewers ? row.version : undefined))) invalid();
    }
    return;
  }
  const prior = older[0];
  const before = stageRecord(prior?.stage_record);
  if (!prior || !before || record.first >= row.version || row.version - record.first >= MAX_DECISIONS ||
    !['submit', 'approve', 'reassign', 'delegate'].includes(prior.action)) invalid();
  if (record.voteBase !== undefined && !mayMergeVote(older, record.voteBase, row.author)) invalid();
  const replacement = replacementId(record, before);
  if (row.action === 'delegate' && (!row.note?.trim() || !replacement ||
    !canDelegate(before, older, row.author) || roundMembers(before, older).has(replacement))) invalid();
  const expected = advanceRound(before, { action: row.action, version: record.voteBase ?? prior.version,
    stageId: record.target, previousReviewerId: record.previous, reviewerId: replacement },
  row.author, row.version, Number(row.created_at));
  // A pair of pre-010 receipts has no activeSince field. Reproduce the
  // original serialisation only here. New writes always track the task.
  if (expected && row.action !== 'delegate' && before.activeSince === undefined && record.activeSince === undefined)
    delete expected.activeSince;
  const reviewed = row.action === 'publish' ? prior.author :
    row.action === 'approve' || row.action === 'requestChanges' ? row.author : null;
  if (!expected || row.reviewed_by !== reviewed || JSON.stringify(expected) !== row.stage_record) invalid();
}

function replacementId(record: StageRecord, before?: StageRecord) {
  const target = record.stages.find(s => s.id === record.target);
  if (!target?.reviewers) return target?.reviewerId ?? undefined;
  const previous = before?.stages.find(s => s.id === record.target);
  const index = previous?.reviewers?.findIndex(s => s.reviewerId === record.previous) ?? -1;
  return target.reviewers[index]?.reviewerId ?? undefined;
}

export function matchesAssignment(row: WorkflowRow, input: LiveWorkflowWrite, before?: WorkflowRow) {
  const record = stageRecord(row.stage_record);
  if ((record?.voteBase ?? row.version - 1) !== input.version) return false;
  if (input.action === 'submit')
    return record?.policy === input.reviewPolicy && record?.templateId === input.templateId &&
      JSON.stringify(record && allIds(record.stages)) === JSON.stringify(input.reviewerIds);
  if (input.action === 'reassign' || input.action === 'delegate')
    return !!record && record.target === input.stageId &&
      record.previous === (input.action === 'delegate' ? row.author : input.previousReviewerId) &&
      replacementId(record, stageRecord(before?.stage_record)) === input.reviewerId;
  return true;
}
