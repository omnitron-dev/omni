import type { InitialNodeInstall } from '../../../src/shared/dto/initial-node';
import type { PlatformUpdate } from '../../../src/shared/dto/platform-update';

let report: InitialNodeInstall | null = null;
let update: PlatformUpdate | null = null;
export const nodes = {
  async getPlatformUpdate({ nodeId }: { nodeId: string }) {
    return update ??= {
      id: '12345678-0000-4000-8000-123456789abc', nodeId, phase: 'ready',
      from: 'a'.repeat(40), commit: 'b'.repeat(40), review: 'c'.repeat(64), version: '1.2.3',
      stacks: ['example-app/preview'], updatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
  },
  async startPlatformUpdate({ id, nodeId, review }: { id: string; nodeId: string; review: string }) {
    if (!update || update.phase !== 'ready' || update.nodeId !== nodeId || update.review !== review || update.id !== id) {
      throw Error('Unexpected update');
    }
    update = { ...update, phase: 'accepted' };
    return update;
  },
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
