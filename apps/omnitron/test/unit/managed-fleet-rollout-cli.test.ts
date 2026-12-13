import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fleetRolloutCommand } from '../../src/commands/fleet-rollout.js';

const rpc = vi.hoisted(() => ({
  listNodes: vi.fn(), planKernelRollout: vi.fn(), startKernelRollout: vi.fn(), getKernelRollout: vi.fn(), reconcileKernelRollout: vi.fn(),
  inspectLegacyStageFence: vi.fn(), recoverLegacyStageFence: vi.fn(), reconcileSupersededKernelRollout: vi.fn(),
}));
const output = vi.hoisted(() => ({ emitJson: vi.fn(() => true), emitInfo: vi.fn(), emitError: vi.fn() }));
vi.mock('../../src/commands/output.js', () => output);
vi.mock('../../src/commands/daemon-required.js', () => ({ requireDaemon: async () => true }));
vi.mock('../../src/daemon/daemon-client.js', () => ({
  LONG_REQUEST_TIMEOUT: 60000,
  createDaemonClient: () => ({ service: async () => rpc, disconnect: async () => {} }),
}));
vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));

const commit = 'a'.repeat(40);
const id = '18ae7c6e-0b69-432a-9674-ff638528dfa5';
const plan = { id, commit, updatedAt: 'now', state: 'planned', targets: [] };
const originalExit = process.exitCode;
beforeEach(() => { vi.resetAllMocks(); output.emitJson.mockReturnValue(true); process.exitCode = 0; });
afterEach(() => { process.exitCode = originalExit; });

it('inspects only the chosen remote fence without creating or modifying a rollout', async () => {
  rpc.listNodes.mockResolvedValue([{ id, name: 'example' }]);
  const inspector = 'f'.repeat(64);
  const report = { state: 'unresolved-legacy-stage', nodeId: id, inspectorArtifact: inspector, endpointSha256: 'e'.repeat(64) };
  rpc.inspectLegacyStageFence.mockResolvedValue(report);
  await fleetRolloutCommand({ kind: 'inspect-stage-fence', node: 'example', inspector });
  expect(rpc.inspectLegacyStageFence).toHaveBeenCalledExactlyOnceWith({ nodeId: id, inspectorArtifact: inspector });
  expect(output.emitJson).toHaveBeenCalledWith(report);
  expect(rpc.planKernelRollout).not.toHaveBeenCalled();
  expect(rpc.reconcileKernelRollout).not.toHaveBeenCalled();
  const recordId = '120c2036-3b31-42ba-934e-eca027275570';
  rpc.inspectLegacyStageFence.mockResolvedValue({ ...report, record: { id: recordId, at: new Date().toISOString(), actorId: 'user' } });
  await fleetRolloutCommand({ kind: 'inspect-stage-fence', node: 'example', inspector, recordId });
  expect(rpc.inspectLegacyStageFence).toHaveBeenLastCalledWith({ nodeId: id, inspectorArtifact: inspector, recordId });
  rpc.inspectLegacyStageFence.mockResolvedValue(report);
  await fleetRolloutCommand({ kind: 'inspect-stage-fence', node: 'example', inspector, recordId });
  expect(output.emitError).toHaveBeenCalledWith(expect.stringContaining('requested machine fence'));
  rpc.inspectLegacyStageFence.mockResolvedValue({ ...report, nodeId: 'another-node' });
  await fleetRolloutCommand({ kind: 'inspect-stage-fence', node: 'example', inspector });
  expect(output.emitError).toHaveBeenCalledWith(expect.stringContaining('requested machine fence'));
});

it('requests cold recovery only for the selected remote and confirms the observation ID and inspector', async () => {
  const inspector = 'e'.repeat(64), recordId = '120c2036-3b31-42ba-934e-eca027275570';
  rpc.listNodes.mockResolvedValue([{ id, name: 'fixture' }]);
  const receipt = { recordId, nodeId: id, inspectorArtifact: inspector, record: { id:recordId }, state:'interrupted' };
  rpc.recoverLegacyStageFence.mockResolvedValue(receipt);
  const request = {kind:'recover-stage-fence' as const,action:'finish' as const,recordId,node:'fixture',inspector};
  await fleetRolloutCommand(request);
  expect(rpc.recoverLegacyStageFence).toHaveBeenCalledExactlyOnceWith({ action:'finish',recordId,nodeId:id,inspectorArtifact:inspector });
  expect(output.emitJson).toHaveBeenCalledWith(receipt);
  rpc.recoverLegacyStageFence.mockResolvedValue({...receipt, nodeId:'different'});
  await fleetRolloutCommand(request);
  expect(output.emitError).toHaveBeenCalledWith(expect.stringContaining('did not confirm stage recovery'));
});

it('submits the reviewed plan in the requested node order', async () => {
  rpc.listNodes.mockResolvedValue([{ id: '1', name: 'test' }, { id: '2', name: 'production' }]);
  rpc.planKernelRollout.mockResolvedValue({ ...plan, state: 'planning' });
  rpc.getKernelRollout.mockResolvedValue(plan);
  rpc.startKernelRollout.mockResolvedValue({ ...plan, state: 'running' });
  await fleetRolloutCommand({ kind: 'plan', commit, nodes: ['production', 'test'], apply: true, requestId: id });
  expect(rpc.planKernelRollout).toHaveBeenCalledWith({ requestId: id, commit, nodeIds: ['2', '1'] });
  expect(rpc.startKernelRollout.mock.calls).toEqual([[{ id }]]);
  expect(rpc.getKernelRollout.mock.calls).toEqual([[{ id }]]);
  expect(output.emitJson).toHaveBeenCalledWith({ ...plan, state: 'running' });
});

it('reports blocked batch plans without submitting any server', async () => {
  rpc.planKernelRollout.mockResolvedValue({ ...plan, state: 'blocked' });
  await fleetRolloutCommand({ kind: 'plan', commit, nodes: [], apply: true, requestId: id });
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

it('follows the selected operation even when a newer plan becomes the default', async () => {
  rpc.getKernelRollout.mockResolvedValueOnce({ ...plan, state: 'running' })
    .mockResolvedValueOnce({ ...plan, state: 'uncertain' });
  await fleetRolloutCommand({ kind: 'status', id: undefined, wait: true });
  expect(rpc.getKernelRollout.mock.calls).toEqual([[{}], [{ id }]]);
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

it('waits for qualification without authorizing the update', async () => {
  rpc.planKernelRollout.mockResolvedValue({ ...plan, state: 'planning' });
  rpc.getKernelRollout.mockResolvedValue(plan);
  await fleetRolloutCommand({ kind: 'plan', commit, requestId: id, nodes: [], apply: false, wait: true });
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
  expect(output.emitJson).toHaveBeenCalledWith(plan);
});

it('finishes one combined submission with the confirmed terminal receipt', async () => {
  rpc.planKernelRollout.mockResolvedValue({ ...plan, state: 'planning' });
  rpc.getKernelRollout.mockResolvedValueOnce(plan).mockResolvedValueOnce({ ...plan, state: 'succeeded' });
  rpc.startKernelRollout.mockResolvedValue({ ...plan, state: 'running' });
  await fleetRolloutCommand({ kind: 'plan', commit, requestId: id, nodes: [], apply: true, wait: true });
  expect(rpc.startKernelRollout.mock.calls).toEqual([[{ id }]]);
  expect(output.emitJson).toHaveBeenCalledWith({ ...plan, state: 'succeeded' });
});

it('accepts only a replacement receipt for the exact commit and never falls back to activation or ordinary reconciliation', async () => {
  const replacement = 'b'.repeat(40);
  const receipt = { ...plan, state: 'failed', targets: [{ state: 'failed', supersession: { commit: replacement } }] };
  rpc.reconcileSupersededKernelRollout.mockResolvedValue(receipt);
  await fleetRolloutCommand({ kind: 'reconcile', id, supersededBy: replacement });
  expect(rpc.reconcileSupersededKernelRollout.mock.calls).toEqual([[{ id, commit: replacement }]]);
  expect(output.emitJson).toHaveBeenLastCalledWith(receipt);
  expect(process.exitCode).toBe(0);
  await fleetRolloutCommand({ kind: 'reconcile', id, supersededBy: commit });
  expect(output.emitError).toHaveBeenCalledWith(expect.stringContaining('requested replacement'), { rolloutId: id });
  await fleetRolloutCommand({ kind: 'reconcile', id, supersededBy: 'main' });
  expect(rpc.reconcileSupersededKernelRollout).toHaveBeenCalledTimes(2);
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
  expect(rpc.reconcileKernelRollout).not.toHaveBeenCalled();
});

it('reconciles without submitting or replaying a handoff', async () => {
  rpc.reconcileKernelRollout.mockResolvedValue({ ...plan, state: 'failed' });
  await fleetRolloutCommand({ kind: 'reconcile', id });
  expect(rpc.reconcileKernelRollout.mock.calls).toEqual([[{ id }]]);
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});

it('returns the request ID after a lost plan response and does not apply', async () => {
  rpc.planKernelRollout.mockRejectedValue(Error('connection lost'));
  await fleetRolloutCommand({ kind: 'plan', commit, nodes: [], apply: true });
  const requestId = rpc.planKernelRollout.mock.calls[0]![0].requestId;
  expect(requestId).toMatch(/^[a-f0-9-]{36}$/);
  expect(output.emitError).toHaveBeenCalledWith(expect.stringContaining(requestId), { rolloutId: requestId });
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
});


it.each(['status', 'apply', 'reconcile'] as const)('fences another receipt returned by an explicit %s request', async kind => {
  const other = { ...plan, id: 'different-operation', state: 'succeeded' };
  rpc.getKernelRollout.mockResolvedValue(other);
  rpc.startKernelRollout.mockResolvedValue(other);
  rpc.reconcileKernelRollout.mockResolvedValue(other);
  await fleetRolloutCommand(kind === 'status' ? { kind, id, wait: true } : { kind, id });
  expect(process.exitCode).toBe(1);
  expect(output.emitJson).not.toHaveBeenCalled();
  expect(output.emitError).toHaveBeenCalledWith(expect.stringContaining('another rollout receipt'), { rolloutId: id });
  if (kind !== 'apply') expect(rpc.startKernelRollout).not.toHaveBeenCalled();
});

it('resolves printed short IDs and case-insensitive node names in the requested order', async () => {
  rpc.listNodes.mockResolvedValue([{ id: 'abc12345-east', name: 'East' }, { id: 'def12345-west', name: 'West' }]);
  rpc.planKernelRollout.mockResolvedValue(plan);
  await fleetRolloutCommand({ kind: 'plan', commit, nodes: ['def12345', 'EAST'], apply: false, requestId: id });
  expect(rpc.planKernelRollout).toHaveBeenCalledWith({ requestId: id, commit, nodeIds: ['def12345-west', 'abc12345-east'] });
});

it.each([
  { names: ['east', 'abc12345'], entries: [{ id: 'abc12345-east', name: 'east' }], error: 'same target more than once' },
  { names: ['abc'], entries: [{ id: 'abc-east', name: 'east' }, { id: 'abc-west', name: 'west' }], error: 'ambiguous' },
  { names: ['local'], entries: [{ id: 'local', name: 'local', isLocal: true }], error: 'local controller' },
])('refuses unsafe target selection before planning: $error', async ({ names, entries, error }) => {
  rpc.listNodes.mockResolvedValue(entries);
  await fleetRolloutCommand({ kind: 'plan', commit, nodes: names, apply: true, requestId: id });
  expect(rpc.planKernelRollout).not.toHaveBeenCalled();
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
  expect(output.emitError).toHaveBeenCalledWith(expect.stringContaining(error));
  expect(process.exitCode).toBe(1);
});


it('prints the reviewed backup attempts without applying a status request', async () => {
  output.emitJson.mockReturnValue(false);
  rpc.getKernelRollout.mockResolvedValue({ ...plan, targets: [{ name: 'west', state: 'ready', previous: 'b'.repeat(64),
    candidate: 'c'.repeat(64), backupOperations: [{ id: 'backup-attempt-1', revision: 7,
      resources: [{ project: 'one', stack: 'dev', name: 'ledger' }] }] }] });
  await fleetRolloutCommand({ kind: 'status', id, wait: false });
  expect(output.emitInfo).toHaveBeenCalledWith(expect.stringContaining('backup-attempt-1 · revision 7 · one/dev/ledger'));
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
});
