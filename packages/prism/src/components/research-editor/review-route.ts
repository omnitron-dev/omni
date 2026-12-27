import { check, operationId, positive, text, time } from './review-channel.js';
import { branchOf, type ResearchWorkflowBranch } from './review-branch.js';
import type { ResearchWorkflowState, ResearchWorkflowAction } from './workflow.js';

export interface ResearchReviewSlot {
  readonly reviewerId: string | null;
  readonly status: 'pending' | 'current' | 'approved' | 'changesRequested';
  readonly version: number | null;
  /** Workflow version that activated this outstanding group assignment. */
  readonly activeSince?: number;
}
export interface ResearchReviewStage extends ResearchReviewSlot {
  readonly id: string;
  readonly label: string;
  readonly reviewers?: readonly ResearchReviewSlot[];
  readonly quorum?: number;
  readonly dueInMs?: number;
  readonly remindBeforeMs?: number;
  readonly dueAt?: number;
  readonly remindAt?: number;
  readonly escalateAfterMs?: number;
  readonly escalateAt?: number;
}
export interface ResearchReviewTemplate {
  readonly branch?: ResearchWorkflowBranch;
  readonly id: string;
  readonly label: string;
  readonly stages: readonly ResearchReviewStage[];
  readonly reviewPolicy: string;
}

export const slotsOf = (stage: ResearchReviewStage): readonly ResearchReviewSlot[] => stage.reviewers ?? [stage];
export const approvals = (stage: ResearchReviewStage) => slotsOf(stage).filter((s) => s.status === 'approved').length;
export const threshold = (stage: ResearchReviewStage) => stage.quorum ?? slotsOf(stage).length;
const clean = (value: string) => value === value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value);
export const identity = (value: string) => text(value, 256) && clean(value);
export const validHash = (hash: unknown): hash is string => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash);
export const stageLabel = (value: string) => text(value, 128) && clean(value);
export function templateOf(flow: ResearchWorkflowState, templateId?: string) {
  if (!templateId) return undefined;
  return flow.templates?.find((t) => t.id === templateId);
}

/** Validate the complete route before exposing it or enabling a decision.
 * Approval versions increase across stages, not necessarily in slot order. */
export function stagesOf(stages: readonly ResearchReviewStage[], version: number) {
  check(Array.isArray(stages) && stages.length > 0 && stages.length <= 8);
  const ids = new Set<string>(),
    people = new Set<string>(),
    votes = new Set<number>();
  let previous = 0,
    size = 0;
  let locked = false;
  const rows: ResearchReviewStage[] = [];
  for (const stage of stages as readonly ResearchReviewStage[]) {
    check(stage && operationId(stage.id) && !ids.has(stage.id) && stageLabel(stage.label));
    ids.add(stage.id);
    if (stage.reviewers !== undefined)
      check(
        Array.isArray(stage.reviewers) &&
          stage.reviewers.length > 1 &&
          stage.reviewerId === null &&
          stage.quorum !== undefined
      );
    else check(stage.quorum === undefined);
    const slots = slotsOf(stage);
    size += slots.length;
    const needed = threshold(stage);
    check(size <= 16 && slots.length > 0 && slots.length <= 8 && positive(needed) && needed <= slots.length);
    check(stage.dueInMs === undefined || (positive(stage.dueInMs) && stage.dueInMs <= 365 * 86_400_000));
    check(
      stage.remindBeforeMs === undefined ||
        (positive(stage.remindBeforeMs) && stage.dueInMs !== undefined && stage.remindBeforeMs < stage.dueInMs)
    );
    check(
      stage.dueAt === undefined
        ? stage.status === 'pending' || stage.dueInMs === undefined
        : stage.dueInMs !== undefined && time(stage.dueAt) && stage.dueAt >= stage.dueInMs
    );
    check(
      stage.remindAt ===
        (stage.dueAt !== undefined && stage.remindBeforeMs !== undefined
          ? stage.dueAt - stage.remindBeforeMs
          : undefined)
    );
    check(
      stage.escalateAfterMs === undefined ||
        (stage.dueInMs !== undefined &&
          (stage.escalateAfterMs === 0 || (positive(stage.escalateAfterMs) && stage.escalateAfterMs <= 365 * 86400000)))
    );
    check(
      stage.escalateAt ===
        (stage.escalateAfterMs !== undefined && stage.dueAt !== undefined
          ? stage.dueAt + stage.escalateAfterMs
          : undefined) &&
        (stage.escalateAt === undefined || time(stage.escalateAt))
    );
    check(!locked || stage.status === 'pending');
    let latest = previous,
      changes = 0;
    for (const slot of slots) {
      check(slot && (slot.reviewerId === null || (identity(slot.reviewerId) && !people.has(slot.reviewerId))));
      if (slot.activeSince !== undefined)
        check(
          stage.reviewers !== undefined &&
            slot.status === 'current' &&
            positive(slot.activeSince) &&
            slot.activeSince <= version
        );
      if (slot.reviewerId !== null) people.add(slot.reviewerId);
      if (slot.status === 'approved' || slot.status === 'changesRequested') {
        check(
          !locked &&
            slot.reviewerId !== null &&
            slot.version !== null &&
            positive(slot.version) &&
            slot.version > previous &&
            slot.version <= version &&
            !votes.has(slot.version)
        );
        votes.add(slot.version);
        latest = Math.max(latest, slot.version);
        if (slot.status === 'changesRequested') changes++;
      } else
        check(
          slot.version === null &&
            (slot.status === 'pending' || (slot.status === 'current' && slot.reviewerId !== null))
        );
    }
    const approved = approvals(stage);
    const current = slots.filter((s) => s.status === 'current').length;
    if (stage.status === 'approved') check(approved === needed && !changes && !current && stage.version === latest);
    else if (stage.status === 'changesRequested')
      check(
        approved < needed &&
          changes === 1 &&
          !current &&
          stage.version === latest &&
          slots.some((s) => s.status === 'changesRequested' && s.version === latest)
      );
    else
      check(
        stage.version === null &&
          !changes &&
          approved < needed &&
          ((stage.status === 'pending' && !current) ||
            (stage.status === 'current' && current === slots.length - approved))
      );
    previous = latest;
    locked = stage.status !== 'approved';
    rows.push(
      Object.freeze({
        ...stage,
        ...(stage.reviewers && {
          reviewers: Object.freeze(slots.map((slot) => Object.freeze({ ...slot }))),
        }),
      })
    );
  }
  check(people.size === 0 || people.size === size);
  return Object.freeze(rows);
}

export function templatesOf(items: readonly ResearchReviewTemplate[]) {
  check(Array.isArray(items) && items.length > 0 && items.length <= 16);
  const ids = new Set<string>();
  return Object.freeze(
    items.map((item: ResearchReviewTemplate) => {
      check(
        item && operationId(item.id) && !ids.has(item.id) && stageLabel(item.label) && validHash(item.reviewPolicy)
      );
      ids.add(item.id);
      const stages = stagesOf(item.stages, 0);
      check(
        stages.every(
          (stage) =>
            stage.status === 'pending' &&
            stage.dueAt === undefined &&
            slotsOf(stage).every((s) => s.reviewerId === null)
        )
      );
      const branch = branchOf(item.branch);
      return Object.freeze({ ...item, stages, ...(branch && { branch }) });
    })
  );
}

/** Another eligible reviewer may have voted while this decision was open.
 * The version delta must consist exclusively of new approvals at this stage. */
export function sameDecision(
  before: ResearchWorkflowState,
  now: ResearchWorkflowState,
  action: ResearchWorkflowAction
) {
  if (
    before.docId !== now.docId ||
    before.headHash !== now.headHash ||
    before.headRevision !== now.headRevision ||
    before.reviewPolicy !== now.reviewPolicy ||
    before.templateId !== now.templateId
  )
    return false;
  if (before.version === now.version) return true;
  if (action !== 'approve' && action !== 'requestChanges') return false;
  const a = before.stages?.find((s) => s.status === 'current'),
    b = now.stages?.find((s) => s.status === 'current');
  if (
    !a?.reviewers ||
    !b?.reviewers ||
    a.id !== b.id ||
    a.reviewers.length !== b.reviewers.length ||
    now.version <= before.version ||
    approvals(b) - approvals(a) !== now.version - before.version
  )
    return false;
  return a.reviewers.every((slot, index) => {
    const next = b.reviewers![index]!;
    return slot.reviewerId === next.reviewerId && (slot.status === 'current' || next.version === slot.version);
  });
}
