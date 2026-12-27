import { check, positive } from './review-channel.js';
import type { ResearchRouteStage } from './workflow.js';

export interface ResearchReviewCondition {
  readonly metric: 'sourceLength' | 'tableCount' | 'formulaCount';
  readonly atLeast: number;
}
export interface ResearchReviewBranch {
  readonly when: ResearchReviewCondition;
  readonly otherwise: readonly ResearchRouteStage[];
  readonly matchedBranch?: ResearchReviewBranch;
  readonly otherwiseBranch?: ResearchReviewBranch;
}
export const maxDepth = 3;
export interface ResearchWorkflowBranch {
  readonly when: ResearchReviewCondition;
  readonly actual: number;
  readonly selected: 'primary' | 'otherwise';
  readonly next?: ResearchWorkflowBranch;
}
export function validCondition(c: ResearchReviewCondition) {
  return (
    !!c &&
    ['sourceLength', 'tableCount', 'formulaCount'].includes(c.metric) &&
    positive(c.atLeast) &&
    c.atLeast <= 2147483647
  );
}
export function branchOf(
  branch?: ResearchWorkflowBranch,
  depth = 1,
  measurements = new Map<string, number>()
): ResearchWorkflowBranch | undefined {
  if (branch === undefined) return undefined;
  check(
    depth <= maxDepth &&
      branch &&
      validCondition(branch.when) &&
      (branch.actual === 0 || positive(branch.actual)) &&
      branch.actual <= 2147483647 &&
      branch.selected === (branch.actual >= branch.when.atLeast ? 'primary' : 'otherwise')
  );
  const metric = branch.when.metric;
  check(!measurements.has(metric) || measurements.get(metric) === branch.actual);
  measurements.set(metric, branch.actual);
  const next = branchOf(branch.next, depth + 1, measurements);
  return Object.freeze({ ...branch, when: Object.freeze({ ...branch.when }), ...(next && { next }) });
}
export const branchLabels = {
  sourceLength: 'Source length (UTF-16)',
  tableCount: 'Tables',
  formulaCount: 'Formulas',
  addBranch: 'Choose a path by document content',
  splitPath: 'Split this path',
  showUnfinished: 'Open unfinished path',
  conditionLevel: (level: number) => 'Condition ' + level,
  conditionLimit: 'Use at most three levels of conditions.',
  nestedRemoval: 'Keep the first path and remove this condition and every condition below it?',
  editCondition: 'Edit condition',
  pathCount: (n: number) => n + ' paths',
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
export function branchSummary(b: ResearchWorkflowBranch, l: typeof branchLabels): string {
  const steps: string[] = [];
  for (let step: ResearchWorkflowBranch | undefined = b; step && steps.length < maxDepth; step = step.next) {
    steps.push(l.branchResult(l[step.selected], l[step.when.metric], step.actual, step.when.atLeast));
  }
  return steps.join(' → ');
}
