import { stageLabel } from './review-route.js';
import { branchLabels, validCondition, maxDepth, type ResearchReviewBranch } from './review-branch.js';
import { stageLabels } from './review-stages.js';
import { operationId, positive } from './review-channel.js';
import type { ResearchRouteDefinition, ResearchRouteDesigner, ResearchRouteStage } from './workflow.js';

export const designLabels = {
  ...branchLabels,
  duration: stageLabels.duration,
  createRoute: 'Design review route',
  nameRoute: 'Template name',
  addStage: 'Add stage',
  removeStage: 'Remove stage',
  nameStage: 'Stage name',
  stageRoles: 'Eligible roles',
  stageRolesHint: 'Reviewers must hold at least one of these roles.',
  groupSize: 'Reviewers',
  requiredVotes: 'Approvals',
  addDeadline: 'Set a deadline',
  deadline: 'Time to review',
  autoRemind: 'Send a reminder',
  remindLead: 'Before deadline',
  autoEscalate: 'Escalate overdue reviews',
  escalationDelay: 'After deadline',
  immediate: 'At deadline',
  delayed: 'After a delay',
  escalationMode: 'Escalation timing',
  hours: 'Hours',
  minutes: 'Minutes',
  days: 'Days',
  seconds: 'Seconds',
  milliseconds: 'Milliseconds',
  unitFor: (name: string) => name + ' unit',
  earlier: 'Move stage up',
  later: 'Move stage down',
  totalSeats: (count: number) => count + ' of 16 reviewer slots',
  stageNumber: (n: number) => 'Stage ' + n,
  rule: (count: number, total: number) => count + ' of ' + total + ' approvals',
  reviewByOne: 'One reviewer',
  designNote: 'Saving adds a template for this collection. Reviews already in progress keep their original route.',
  newStage: 'Untitled stage',
  invalidName: 'Use a unique name of up to 128 characters.',
  invalidPool: 'Select at least one available role for each stage.',
  invalidSeats: 'Choose up to 8 reviewers per stage and 16 across the route.',
  invalidDeadline: 'Use a duration of up to 365 days. Schedule reminders before the deadline.',
  designUnavailable: 'The route designer is no longer available. Changes have not been confirmed.',
  catalogueFull: 'All 16 template slots are in use.',
  saveRoute: 'Save template',
  discardRoute: 'Discard',
  savingRoute: 'Saving…',
  templateConflict: 'The template list changed. Check your route against the latest list before saving.',
  checkRoutes: 'Review latest list',
  retryRoute: 'Retry save',
  unknownSave: 'Could not confirm the save. Retry the same template to check the result.',
  completed: 'Template saved. Select reviewers to start a review.',
};
export type DesignLabels = typeof designLabels;
export const newStage = (designer: ResearchRouteDesigner): ResearchRouteStage => ({
  id: crypto.randomUUID(),
  label: '',
  roles: designer.reviewerRoles.slice(0, 1),
  reviewers: 1,
  quorum: 1,
});
export function newRoute(designer: ResearchRouteDesigner): ResearchRouteDefinition {
  return { id: crypto.randomUUID(), label: '', stages: [newStage(designer)] };
}
export function seatCount(value: ResearchRouteDefinition) {
  return value.stages.reduce((n, s) => n + (s.reviewers ?? 1), 0);
}
const nameKey = (s: string) => s.trim().toLowerCase();
const duration = (ms: number) => positive(ms) && ms <= 365 * 86_400_000;
export function designError(
  value: ResearchRouteDefinition,
  designer: ResearchRouteDesigner,
  existing: readonly string[] = [],
  l: DesignLabels = designLabels
) {
  if (designer.full || existing.length >= 16) return l.catalogueFull;
  if (
    !operationId(value.id) ||
    !stageLabel(value.label.trim()) ||
    existing.some((name) => nameKey(name) === nameKey(value.label))
  )
    return l.invalidName;
  const ids = new Set<string>();
  const paths = [value.stages];
  function visit(branch: ResearchReviewBranch | undefined, level: number): string | undefined {
    if (branch === undefined) return undefined;
    if (level > maxDepth) return l.conditionLimit;
    if (!branch || !validCondition(branch.when) || !Array.isArray(branch.otherwise)) return l.invalidCondition;
    paths.push(branch.otherwise);
    return visit(branch.matchedBranch, level + 1) ?? visit(branch.otherwiseBranch, level + 1);
  }
  const issue = visit(value.branch, 1);
  if (issue) return issue;
  for (const stages of paths) {
    const names = new Set<string>();
    if (!stages.length || stages.length > 8 || seatCount({ ...value, stages }) > 16) return l.invalidSeats;
    for (const s of stages) {
      if (!operationId(s.id) || !stageLabel(s.label.trim()) || ids.has(s.id) || names.has(nameKey(s.label)))
        return l.invalidName;
      ids.add(s.id);
      names.add(nameKey(s.label));
      const size = s.reviewers ?? 1,
        quorum = s.quorum ?? size;
      if (!positive(size) || size > 8 || !positive(quorum) || quorum > size) return l.invalidSeats;
      if (!s.roles.length || s.roles.some((r) => !designer.reviewerRoles.includes(r))) return l.invalidPool;
      if (
        (s.dueInMs !== undefined && !duration(s.dueInMs)) ||
        (s.remindBeforeMs !== undefined &&
          (!designer.scheduling || !s.dueInMs || !duration(s.remindBeforeMs) || s.remindBeforeMs >= s.dueInMs)) ||
        (s.escalateAfterMs !== undefined &&
          (!designer.escalations || !s.dueInMs || (s.escalateAfterMs !== 0 && !duration(s.escalateAfterMs))))
      )
        return l.invalidDeadline;
    }
  }
  return undefined;
}
export function trimmedRoute(route: ResearchRouteDefinition): ResearchRouteDefinition {
  const trim = (s: ResearchRouteStage) => ({ ...s, label: s.label.trim(), roles: [...s.roles] });
  function copy(b: ResearchReviewBranch, level: number): ResearchReviewBranch {
    if (level > maxDepth) throw Error(designLabels.conditionLimit);
    return {
      when: { ...b.when },
      otherwise: b.otherwise.map(trim),
      ...(b.matchedBranch && { matchedBranch: copy(b.matchedBranch, level + 1) }),
      ...(b.otherwiseBranch && { otherwiseBranch: copy(b.otherwiseBranch, level + 1) }),
    };
  }
  return {
    ...route,
    label: route.label.trim(),
    stages: route.stages.map(trim),
    ...(route.branch && { branch: copy(route.branch, 1) }),
  };
}

/** Jump to the affected leaf instead of asking an author to search the tree. */
export function unfinishedPath(value: ResearchRouteDefinition, designer: ResearchRouteDesigner) {
  function visit(
    stages: readonly ResearchRouteStage[],
    branch: ResearchReviewBranch | undefined,
    path: boolean[]
  ): boolean[] | undefined {
    if (!branch) return designError({ id: value.id, label: value.label, stages }, designer) ? path : undefined;
    if (path.length >= maxDepth || !validCondition(branch.when)) return path;
    return (
      visit(stages, branch.matchedBranch, [...path, false]) ??
      visit(branch.otherwise, branch.otherwiseBranch, [...path, true])
    );
  }
  return visit(value.stages, value.branch, []);
}
