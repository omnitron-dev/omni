import type { IProjectAppStatus, IStackInfo } from '@omnitron-dev/omnitron/dto/services';
import type { useProjectStore } from 'src/stores/project.store';

/** Pin a decision to its destination and start policy, not volatile counters from a poll. */
export function stackTargetKey(stack: IStackInfo) {
  const owner = stack.config?.managedOrigin;
  return JSON.stringify([stack.name, stack.type, stack.runtimeScope?.project, stack.runtimeScope?.stack,
    owner?.project, owner?.stack, stack.nodes?.map(node => [node.host, node.port, node.role]),
    stack.config?.release?.mode, stack.selectedRelease?.id, stack.selectedRelease?.manifestSha256,
    stack.infrastructureMode, stack.infrastructureReview, stack.stopOperation?.id, stack.resumeOperation?.operationId]);
}

/** Check again on click. A store notification can precede the render disabling a command. */
export function stackCommandCurrent(state: ReturnType<typeof useProjectStore.getState>, project: string, target: IStackInfo) {
  if (state.stackReadErrors[project] || state.pendingOps[`${project}/${target.name}`]) return false;
  const current = state.stacksByProject[project]?.find(stack => stack.name === target.name);
  return !!current && current.status === target.status && stackTargetKey(current) === stackTargetKey(target);
}

/** The selected slice of an observed inventory. Keep the full inventory for the stack picker. */
export function stacksInScope(stacks: IStackInfo[], selected: string | null) {
  return selected === null ? stacks : stacks.filter(stack => stack.name === selected);
}

/** Count configured deployments, including stopped and unobserved stacks. */
export function stackCounts(stacks: readonly IStackInfo[]) {
  return {
    runningStacks: stacks.filter(stack => stack.status === 'running').length,
    totalStacks: stacks.length,
    unknownStacks: stacks.filter(stack => stack.status === 'unknown').length,
  };
}

/** Use the same observation for the stack inventory and its application counts. */
export function stackApps(stacks: readonly IStackInfo[]): IProjectAppStatus[] {
  return stacks.flatMap(stack => stack.apps.map(app => ({ ...app, stack: stack.name, stackType: stack.type })));
}

/** A node may host several stacks. Count each declared daemon endpoint once. */
export function stackNodes(stacks: readonly IStackInfo[]) {
  const endpoints = new Map<string, { name: string; connected: boolean | null }>();
  for (const stack of stacks) {
    if (!Array.isArray(stack.nodes)) return null;
    for (const node of stack.nodes) {
      const key = JSON.stringify([node.host, node.port]);
      const known = endpoints.get(key);
      if (!known) endpoints.set(key, { name: node.label || `${node.host}:${node.port}`, connected: node.connected });
      else if (known.connected !== node.connected) known.connected = null;
    }
  }
  return [...endpoints.values()];
}
