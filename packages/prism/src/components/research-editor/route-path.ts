import { maxDepth, type ResearchReviewBranch } from './review-branch.js';
import type { ResearchRouteDefinition, ResearchRouteStage } from './workflow.js';

type Stages = readonly ResearchRouteStage[];
type Choice = { primary: Stages; branch: ResearchReviewBranch; alternate: boolean };

/** Every condition introduces exactly one new fallback. A matched child
 * inherits the list its parent already selected. Keep edits on that list. */
export function routePath(value: ResearchRouteDefinition, choices: readonly boolean[]) {
  const levels: Choice[] = [];
  let stages = value.stages,
    branch = value.branch;
  for (let i = 0; branch && i < maxDepth; i++) {
    const alternate = choices[i] ?? false;
    levels.push({ primary: stages, branch, alternate });
    if (alternate) stages = branch.otherwise;
    branch = alternate ? branch.otherwiseBranch : branch.matchedBranch;
  }

  function update(level: number, change?: ResearchReviewBranch) {
    let child = change;
    for (let i = level - 1; i >= 0; i--) {
      const { branch: parent, alternate } = levels[i]!;
      const key = alternate ? 'otherwiseBranch' : 'matchedBranch';
      const next = { ...parent };
      if (child) next[key] = child;
      else delete next[key];
      child = next;
    }
    const result = { ...value };
    if (child) result.branch = child;
    else delete result.branch;
    return result;
  }
  function edit(next: Stages) {
    const index = levels.map((item) => item.alternate).lastIndexOf(true);
    return index < 0 ? { ...value, stages: next } : update(index, { ...levels[index]!.branch, otherwise: next });
  }
  return { levels, stages, update, edit };
}

export function countPaths(branch: ResearchReviewBranch | undefined, depth = 1): number {
  return !branch || depth > maxDepth
    ? 1
    : countPaths(branch.matchedBranch, depth + 1) + countPaths(branch.otherwiseBranch, depth + 1);
}
