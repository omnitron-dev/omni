import type { InitialNodeInstall } from '../../../src/shared/dto/initial-node';

let report: InitialNodeInstall | null = null;
export const nodes = {
  async getInitialNodeInstall() { return report; },
  async installInitialNode({ id, nodeId }: { id: string; nodeId: string }) {
    const startedAt = Date.now();
    const initial = { nodeId, id, phase: 'inspecting' as const, commit: 'a'.repeat(40), artifact: '', startedAt, updatedAt: startedAt };
    report = report === null
      ? { ...initial, phase: 'blocked', error: 'No verified Linux distribution matches this controller. Check the release catalog.', retryable: true }
      : { ...initial, phase: 'ready', artifact: 'b'.repeat(64), roles: { ownerPid: 101, guardianPid: 102, backendPid: 103 } };
    return initial;
  },
};
