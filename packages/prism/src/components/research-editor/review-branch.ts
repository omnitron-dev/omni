import { check, positive } from './review-channel.js';
import type { ResearchRouteStage } from './workflow.js';

export interface ResearchReviewCondition {
  readonly metric: 'sourceLength' | 'tableCount' | 'formulaCount';
  readonly atLeast: number;
}
export interface ResearchReviewBranch {
  readonly when: ResearchReviewCondition;
  readonly otherwise: readonly ResearchRouteStage[];
}
export interface ResearchWorkflowBranch {
  readonly when: ResearchReviewCondition;
  readonly actual: number;
  readonly selected: 'primary' | 'otherwise';
}
export function validCondition(c: ResearchReviewCondition) {
  return (
    !!c &&
    ['sourceLength', 'tableCount', 'formulaCount'].includes(c.metric) &&
    positive(c.atLeast) &&
    c.atLeast <= 2147483647
  );
}
export function branchOf(branch?: ResearchWorkflowBranch) {
  if (branch === undefined) return undefined;
  check(
    branch &&
      validCondition(branch.when) &&
      (branch.actual === 0 || positive(branch.actual)) &&
      branch.actual <= 2147483647 &&
      branch.selected === (branch.actual >= branch.when.atLeast ? 'primary' : 'otherwise')
  );
  return Object.freeze({ ...branch, when: Object.freeze({ ...branch.when }) });
}
export const branchLabels = {
  sourceLength: 'Source length (UTF-16)',
  tableCount: 'Tables',
  formulaCount: 'Formulas',
  addBranch: 'Choose a path by document content',
  metric: 'Measure',
  atLeast: 'At least',
  primary: 'If matched',
  otherwise: 'Otherwise',
  paths: 'Review paths',
  branchHint: 'The server checks the saved revision. Only the selected path receives assignments.',
  invalidCondition: 'Use a whole threshold between 1 and 2,147,483,647.',
  invalidAlternate: 'Check the stages on the other path.',
  removeCondition: 'Remove condition',
  confirmRemoval: 'Remove the alternative stages?',
  keepBoth: 'Keep both paths',
  branchResult: (path: string, metric: string, actual: number, minimum: number) =>
    metric + ' ' + actual + (actual >= minimum ? ' ≥ ' : ' < ') + minimum + ' · ' + path,
};
export function branchSummary(b: ResearchWorkflowBranch, l: typeof branchLabels) {
  return l.branchResult(l[b.selected], l[b.when.metric], b.actual, b.when.atLeast);
}
