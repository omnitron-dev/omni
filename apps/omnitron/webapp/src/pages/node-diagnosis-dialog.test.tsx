// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { INodeWithStatus } from '@omnitron-dev/omnitron/dto/services';
import { NodeDiagnosisDialog, NodeRelay, NodeSyncStatus } from './nodes';

const rpc = vi.hoisted(() => Object.fromEntries([
  'getCheckHistory', 'getNodeIndicators', 'getNodeSyncStatus', 'getNodeRelayStats', 'getNodeHealthSummaries',
  'getMeshStatus', 'getNodeDaemonStatus', 'getUpgradeProgress', 'getNodeDaemonHealth', 'triggerNodeCheck',
].map(name => [name, vi.fn()])));
vi.mock('src/netron/client', () => ({ nodes: rpc }));
const denied = vi.hoisted(() => new Set<string>());
vi.mock('src/auth/access', () => ({
  Can: ({ children, permission }: { children: React.ReactNode; permission: string }) => denied.has(permission) ? null : children,
  useAccess: () => ({ can: (permission: string) => !denied.has(permission) }),
}));
vi.mock('@omnitron-dev/prism/components/snackbar', () => ({ useSnackbar: () => ({ success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() }) }));

const node = (id: string) => ({ id, name: id, host: '127.0.0.1', daemonPort: 9700, isLocal: true }) as INodeWithStatus;
const indicators = (nodeId: string, message: string) => ({ nodeId, reachable: true, status: 'healthy', indicators: { memory: { status: 'healthy', message } } });
const view = (id: string) => <MemoryRouter><NodeDiagnosisDialog open node={node(id)} onClose={() => {}} /></MemoryRouter>;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  denied.clear();
  Object.values(rpc).forEach(fn => fn.mockReset());
  for (const name of ['getCheckHistory', 'getNodeHealthSummaries', 'getUpgradeProgress', 'getMeshStatus']) rpc[name]!.mockResolvedValue([]);
  for (const name of ['getNodeSyncStatus', 'getNodeRelayStats']) rpc[name]!.mockImplementation(async ({ nodeId }: { nodeId: string }) => ({ nodeId, reachable: false, error: 'not measured' }));
  rpc['getNodeDaemonStatus']!.mockImplementation(async ({ nodeId }: { nodeId: string }) => ({ nodeId, reachable: true, answer: { apps: [], totalCpu: 0, totalMemory: 0 } }));
  rpc['getNodeDaemonHealth']!.mockImplementation(async ({ nodeId }: { nodeId: string }) => ({ nodeId, reachable: true, answer: { apps: {}, overall: 'healthy' } }));
  rpc['triggerNodeCheck']!.mockResolvedValue([]);
});
afterEach(cleanup);

it('keeps the node’s three builds separate even when its application inventory is empty', async () => {
  const commit = 'a'.repeat(40), ownerCommit = 'b'.repeat(40);
  rpc['getNodeIndicators']!.mockResolvedValue(indicators('remote', 'healthy'));
  rpc['getNodeDaemonStatus']!.mockResolvedValue({ nodeId: 'remote', reachable: true, answer: {
    apps: [], pid: 101, version: '1.2.0', build: { commit, dirty: false },
    execution: { owner: { pid: 102 }, ownerVersion: '1.1.0', ownerBuild: { commit: ownerCommit, dirty: true },
      supervision: { guardianPid: 103 } },
  } });
  render(view('remote'));
  const roles = within(await screen.findByRole('table', { name: 'Omnitron roles' }));
  expect(roles.getByRole('row', { name: /backend/ }).textContent).toContain(commit);
  const owner = roles.getByRole('row', { name: /owner/ });
  expect(owner.textContent).toContain('1.1.0');
  expect(owner.textContent).toContain(ownerCommit);
  expect(owner.textContent).toContain('uncommitted changes');
  expect(within(roles.getByRole('row', { name: /guardian/ })).getAllByText('Not reported')).toHaveLength(2);
  expect(screen.getByText('The node answered and is running no applications.')).toBeTruthy();
});

it('clears another node’s readings immediately while the selected node is still loading', async () => {
  const pending = deferred<ReturnType<typeof indicators>>();
  rpc['getNodeIndicators']!.mockResolvedValueOnce(indicators('local', 'local-only measurement')).mockReturnValueOnce(pending.promise);
  const rendered = render(view('local'));
  await screen.findByText('local-only measurement');
  rendered.rerender(view('remote'));
  expect(screen.queryByText('local-only measurement')).toBeNull();
  expect(screen.getByRole('progressbar', { name: 'Loading node diagnostics' })).toBeTruthy();
  await act(async () => { pending.resolve(indicators('remote', 'remote-only measurement')); });
  await screen.findByText('remote-only measurement');
  expect(screen.queryByText('local-only measurement')).toBeNull();
});

it('does not overwrite a newer manual check with an older in-flight response', async () => {
  const older = deferred<ReturnType<typeof indicators>>();
  rpc['getNodeIndicators']!.mockReturnValueOnce(older.promise).mockResolvedValueOnce(indicators('local', 'latest measurement'));
  render(view('local'));
  await waitFor(() => expect(rpc['getNodeIndicators']).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
  await screen.findByText('latest measurement');
  await act(async () => { older.resolve(indicators('local', 'obsolete measurement')); });
  expect(screen.getByText('latest measurement')).toBeTruthy();
  expect(screen.queryByText('obsolete measurement')).toBeNull();
});

it('requires an explicit relay capability and keeps missing services distinct from a supported replication path', () => {
  const rendered = render(<NodeRelay data={{ nodeId: 'remote', reachable: true, relay: { state: 'not-applicable', reason: 'worker-uses-durable-replication' }, error: null }} />);
  expect(screen.getByText('not applicable')).toBeTruthy();
  expect(screen.getByText(/durable replication outbox/)).toBeTruthy();
  rendered.rerender(<NodeRelay data={{ nodeId: 'remote', reachable: false, relay: null, error: "Service 'OmnitronTelemetry' not found" }} />);
  expect(screen.getByText('unavailable')).toBeTruthy();
  expect(screen.getByText("Service 'OmnitronTelemetry' not found")).toBeTruthy();
  expect(screen.queryByText(/durable replication outbox/)).toBeNull();
  rendered.rerender(<NodeRelay data={{ nodeId: 'remote', reachable: false, relay: null, error: 'Missing required role' }} />);
  expect(screen.getByText('Missing required role')).toBeTruthy();
  expect(screen.getByText('unavailable')).toBeTruthy();
  expect(screen.queryByText(/durable replication outbox/)).toBeNull();
});

it('uses delivery acknowledgements instead of the unused push-connection flag', () => {
  const data = { nodeId: 'remote', reachable: true, error: null, sync: { connected: false, oldestPendingAgeMs: 1000, pendingItems: 30, bufferSize: 4096, lastSyncAt: Date.now(), lastError: null, failedAttempts: 0 } };
  const rendered = render(<NodeSyncStatus data={data} />);
  expect(screen.getByText('keeping up')).toBeTruthy();
  rendered.rerender(<NodeSyncStatus data={{ ...data, sync: { ...data.sync, lastSyncAt: Date.now() - 120000 } }} />);
  expect(screen.getByText('behind')).toBeTruthy();
  rendered.rerender(<NodeSyncStatus data={{ nodeId: 'remote', reachable: false, error: 'Heartbeat timeout', sync: null }} />);
  expect(screen.getByText('unavailable')).toBeTruthy();
  expect(screen.getByText('Heartbeat timeout')).toBeTruthy();
  expect(screen.queryByText('behind')).toBeNull();
});

it('retires readings immediately on a permission change without repeating them on a directory poll', async () => {
  rpc['getNodeIndicators']!.mockResolvedValue(indicators('local', 'local-only measurement'));
  const rendered = render(view('local'));
  await screen.findByText('local-only measurement');
  rendered.rerender(view('local'));
  expect(rpc['getNodeIndicators']).toHaveBeenCalledTimes(1);
  for (const name of Object.keys(rpc)) denied.add('OmnitronNodes.' + name);
  rendered.rerender(view('local'));
  expect(screen.queryByText('local-only measurement')).toBeNull();
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.queryByText('History')).toBeNull();
  expect(screen.getByText('This node has never been checked.')).toBeTruthy();
  for (const [name, read] of Object.entries(rpc)) expect(read).toHaveBeenCalledTimes(name === 'triggerNodeCheck' ? 0 : 1);
});

it('rejects diagnostics for another node while retaining independently verified application data', async () => {
  rpc['getNodeIndicators']!.mockResolvedValue(indicators('other', 'unrelated memory'));
  rpc['getCheckHistory']!.mockResolvedValue([{ nodeId: 'other', checkedAt: '2025-01-10T00:00:00Z' }]);
  render(view('local'));
  await screen.findByText('The node answered and is running no applications.');
  expect(screen.getAllByText(/returned a reading for a different node/)).toHaveLength(2);
  expect(screen.queryByText('unrelated memory')).toBeNull();
  expect(screen.queryByText(/No checks recorded/)).toBeNull();
});
