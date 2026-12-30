import 'reflect-metadata';
import { METADATA_KEYS } from '@omnitron-dev/titan/decorators';
import { validateAccessRequirements } from '@omnitron-dev/titan/netron/auth';
import { FleetRpcService } from '../../src/services/fleet.rpc-service.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fleetMembershipCommand } from '../../src/commands/fleet-membership.js';

const rpc = vi.hoisted(() => ({
  listNodes: vi.fn(),
  getNode: vi.fn(),
  drainNode: vi.fn(),
  resumeNode: vi.fn(),
  releaseOfflineNode: vi.fn(),
}));
const output = vi.hoisted(() => ({ emitJson: vi.fn(() => true), emitInfo: vi.fn(), emitError: vi.fn() }));
const client = vi.hoisted(() => ({ service: vi.fn(), disconnect: vi.fn() }));
vi.mock('../../src/commands/output.js', () => output);
vi.mock('../../src/commands/daemon-required.js', () => ({ requireDaemon: async () => true }));
vi.mock('../../src/daemon/daemon-client.js', () => ({ createDaemonClient: () => client }));

const nodeId = 'd79243db-fce6-4445-95fc-7a34ed9839fd';
const revision = '2026-11-04T10:11:12.345Z';
const held = {
  id: nodeId,
  address: 'worker.example',
  port: 9700,
  status: 'draining',
  lastHeartbeat: revision,
  heartbeatFresh: true,
  drainRevision: revision,
};
const online = { ...held, status: 'online', drainRevision: null };
const exit = process.exitCode;
beforeEach(() => {
  process.exitCode = 0;
  vi.resetAllMocks();
  client.service.mockResolvedValue(rpc);
  output.emitJson.mockReturnValue(true);
  rpc.getNode.mockResolvedValue(held);
});
afterEach(() => {
  process.exitCode = exit;
});

it('lists Fleet membership IDs and current decisions without registration metadata', async () => {
  rpc.listNodes.mockResolvedValue([{ ...held, metadata: { extra: true } }]);
  await fleetMembershipCommand({ kind: 'list' });
  expect(client.service).toHaveBeenCalledExactlyOnceWith('OmnitronFleet');
  expect(output.emitJson).toHaveBeenCalledExactlyOnceWith({ nodes: [held] });
  expect(client.disconnect).toHaveBeenCalledOnce();
});

it('reviews both operations without writing or inventing a revision', async () => {
  rpc.getNode.mockResolvedValueOnce(online);
  await fleetMembershipCommand({ kind: 'drain', nodeId, apply: false });
  await fleetMembershipCommand({ kind: 'resume', nodeId, apply: false });
  expect(output.emitJson).toHaveBeenNthCalledWith(1, { action: 'drain', applied: false, node: online });
  expect(output.emitJson).toHaveBeenNthCalledWith(2, { action: 'resume', applied: false, node: held });
  expect(rpc.drainNode).not.toHaveBeenCalled();
  expect(rpc.resumeNode).not.toHaveBeenCalled();
});

it('reads the exact member before applying, then sends the reviewed version exactly once', async () => {
  rpc.getNode.mockResolvedValueOnce(online);
  rpc.drainNode.mockResolvedValue({ success: true, drainRevision: revision });
  rpc.resumeNode.mockResolvedValue({ success: true });
  await fleetMembershipCommand({ kind: 'drain', nodeId, apply: true });
  expect(rpc.getNode).toHaveBeenCalledExactlyOnceWith({ nodeId });
  expect(rpc.getNode).toHaveBeenCalledBefore(rpc.drainNode);
  expect(rpc.drainNode).toHaveBeenCalledExactlyOnceWith({ nodeId });
  expect(output.emitJson).toHaveBeenCalledWith({ action: 'drain', applied: true, nodeId, drainRevision: revision });
  await fleetMembershipCommand({ kind: 'resume', nodeId, revision, apply: true });
  expect(rpc.getNode).toHaveBeenCalledTimes(2);
  expect(rpc.resumeNode).toHaveBeenCalledExactlyOnceWith({ nodeId, drainRevision: revision });
  expect(process.exitCode).toBe(0);
});

it.each([
  { node: held, reviewed: undefined },
  { node: held, reviewed: 'previous' },
  { node: { ...held, heartbeatFresh: false }, reviewed: revision },
  { node: { ...held, id: 'different' }, reviewed: revision },
  { node: online, reviewed: revision },
])('refuses an unconfirmed resume %# without sending the mutation', async ({ node, reviewed }) => {
  rpc.getNode.mockResolvedValue(node);
  await fleetMembershipCommand({ kind: 'resume', nodeId, revision: reviewed, apply: true });
  expect(rpc.resumeNode).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
  expect(output.emitError).toHaveBeenCalledOnce();
});

it('will not send a drain to an older controller or an unknown member', async () => {
  rpc.getNode.mockResolvedValueOnce({ id: nodeId, status: 'online' }).mockResolvedValueOnce(null);
  await fleetMembershipCommand({ kind: 'drain', nodeId, apply: true });
  await fleetMembershipCommand({ kind: 'drain', nodeId, apply: true });
  expect(rpc.drainNode).not.toHaveBeenCalled();
  expect(output.emitError).toHaveBeenCalledTimes(2);
});

it('does not retry or claim success if the hold changed between inspection and resume', async () => {
  rpc.resumeNode.mockRejectedValue(new Error('Decision changed'));
  await fleetMembershipCommand({ kind: 'resume', nodeId, revision, apply: true });
  expect(rpc.resumeNode).toHaveBeenCalledOnce();
  expect(output.emitError).toHaveBeenCalledWith('Decision changed');
  expect(output.emitJson).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
  expect(client.disconnect).toHaveBeenCalledOnce();
});

it('requires a separate reviewed offline release and never silently downgrades a resume', async () => {
  await fleetMembershipCommand({ kind: 'release-offline', nodeId, revision, apply: true });
  expect(process.exitCode).toBe(1);
  expect(rpc.releaseOfflineNode).not.toHaveBeenCalled();
  process.exitCode = 0;
  rpc.getNode.mockResolvedValue({ ...held, heartbeatFresh: false });
  rpc.releaseOfflineNode.mockResolvedValue({ success: true });
  await fleetMembershipCommand({ kind: 'release-offline', nodeId, apply: false });
  expect(rpc.releaseOfflineNode).not.toHaveBeenCalled();
  await fleetMembershipCommand({ kind: 'release-offline', nodeId, revision, apply: true });
  expect(rpc.releaseOfflineNode).toHaveBeenCalledExactlyOnceWith({ nodeId, drainRevision: revision });
  expect(rpc.resumeNode).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(0);
});

it.each(['drainNode', 'resumeNode', 'releaseOfflineNode'])('gates %s through Netron', (method) => {
  const requirement = Reflect.getMetadata(METADATA_KEYS.METHOD_AUTH, FleetRpcService.prototype, method);
  expect(requirement).toBeDefined();
  for (const role of ['admin', 'operator', 'viewer', 'service_role']) {
    const expected = role === 'admin' || (role === 'operator' && method !== 'releaseOfflineNode');
    expect(validateAccessRequirements({ roles: [role], permissions: [] }, requirement).allowed).toBe(expected);
  }
});
