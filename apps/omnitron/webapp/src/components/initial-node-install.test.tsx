// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { INodeWithStatus } from '@omnitron-dev/omnitron/dto/services';
import NodesPage from 'src/pages/nodes';
import { InitialInstallDialog, initialInstallCandidate } from './initial-node-install';

const rpc = vi.hoisted(() => ({
  listNodes: vi.fn(), getInitialNodeInstall: vi.fn(), installInitialNode: vi.fn(), getMeshStatus: vi.fn(),
}));
const grants = vi.hoisted(() => ({ userId: 'operator', role: 'admin', install: true, read: true }));
vi.mock('src/netron/client', () => ({ nodes: rpc }));
vi.mock('src/stores/realtime.store', () => ({
  useRealtimeStore: (selector: (value: object) => unknown) => selector({ initialize: () => undefined }),
}));
vi.mock('src/auth/access', () => ({
  Can: () => null,
  useAccess: () => ({
    snapshot: { userId: grants.userId, role: grants.role },
    can: (name: string) => name === 'OmnitronNodes.getMeshStatus' ||
      (name === 'OmnitronNodes.installInitialNode' && grants.install) ||
      (name === 'OmnitronNodes.getInitialNodeInstall' && grants.read),
  }),
}));
vi.mock('src/components/fleet-rollout', () => ({ FleetRollout: () => null }));
vi.mock('@omnitron-dev/prism/components/snackbar', () => ({ useSnackbar: () => ({}) }));

const target = {
  id: 'new', name: 'Linux node', host: 'remote.example', daemonPort: 9700, isLocal: false,
  createdAt: '2026-04-01T00:00:00Z', updatedAt: '2026-04-01T00:00:00Z', status: null, tags: [],
} as unknown as INodeWithStatus;
const ready = {
  nodeId: target.id, id: '12345678-0000-4000-8000-123456789abc', phase: 'ready',
  commit: 'a'.repeat(40), artifact: 'b'.repeat(64), startedAt: 100, updatedAt: 200,
  roles: { ownerPid: 41, guardianPid: 42, backendPid: 43 },
};
const blocked = { ...ready, phase: 'blocked', roles: undefined, commit: '', artifact: '', error: 'No compatible build.' };
const verified = vi.fn();
const page = () => <MemoryRouter><NodesPage /></MemoryRouter>;
const dialog = (available = true) => <InitialInstallDialog node={target} operator="operator" available={available}
  onClose={() => {}} onVerified={verified} />;
const action = () => screen.findByRole('button', { name: 'Install Omnitron on Linux node' });
const status = () => screen.findByRole('button', { name: 'Installation status for Linux node' });
const confirm = () => screen.findByRole('button', { name: 'Install Omnitron' });

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(grants, { userId: 'operator', role: 'admin', install: true, read: true });
  rpc.listNodes.mockResolvedValue([target]);
  rpc.getMeshStatus.mockResolvedValue([]);
  rpc.getInitialNodeInstall.mockResolvedValue(null);
  sessionStorage.clear();
});
afterEach(() => { cleanup(); sessionStorage.clear(); });

it('runs from the registered node card with one confirmation and no operator-supplied build or commands', async () => {
  render(page());
  const button = await action();
  expect(button.parentElement).toBe(screen.getByRole('button', { name: 'Diagnostics for Linux node' }).parentElement);
  expect(rpc.getInitialNodeInstall).not.toHaveBeenCalled();
  fireEvent.click(button);
  const content = within(await screen.findByRole('dialog', { name: 'Install Omnitron on Linux node' }));
  expect(content.getByText(/No applications will be installed/)).toBeTruthy();
  expect(content.queryByRole('textbox')).toBeNull();
  const send = await confirm();
  expect(rpc.installInitialNode).not.toHaveBeenCalled();
  rpc.installInitialNode.mockImplementation(async ({ id }) => {
    rpc.getInitialNodeInstall.mockResolvedValue({ ...ready, id });
    return { ...ready, id, phase: 'inspecting', artifact: '', roles: undefined, updatedAt: 100 };
  });
  act(() => { send.focus(); send.click(); send.click(); });
  expect(rpc.installInitialNode).toHaveBeenCalledTimes(1);
  expect(rpc.installInitialNode).toHaveBeenCalledWith({ nodeId: 'new', id: expect.stringMatching(/^[a-f0-9-]{36}$/) });
  expect((await screen.findByText(/Installation verified/)).textContent).toContain('Guardian PID 42');
  expect(document.activeElement).toBe(content.getByRole('heading'));
  expect(content.getByText(ready.artifact)).toBeTruthy();
  await waitFor(() => expect(rpc.listNodes).toHaveBeenCalledTimes(2));
});

it('revokes the open action when the account loses a required grant', async () => {
  const view = render(page());
  fireEvent.click(await action());
  await confirm();
  grants.read = false;
  view.rerender(page());
  expect(screen.queryByRole('dialog')).toBeNull();
  grants.read = true;
  grants.install = false;
  view.rerender(page());
  expect(screen.queryByRole('button', { name: /Install Omnitron/ })).toBeNull();
  grants.install = true;
  grants.role = 'operator';
  view.rerender(page());
  expect(screen.queryByRole('button', { name: /Install Omnitron/ })).toBeNull();
  expect(rpc.installInitialNode).not.toHaveBeenCalled();
});

it('keeps the verified request through stale diagnostics and reload, displaying only a freshly read receipt', async () => {
  const view = render(page());
  const trigger = await action();
  fireEvent.click(trigger);
  rpc.installInitialNode.mockImplementation(async ({ id }) => {
    rpc.listNodes.mockResolvedValue([{ ...target, status: { nodeId: target.id, checkedAt: new Date().toISOString(),
      sshConnected: true, omnitronConnected: false, omnitronError: 'omnitron: command not found' } }]);
    rpc.getInitialNodeInstall.mockResolvedValue({ ...ready, id });
    return { ...ready, id };
  });
  fireEvent.click(await confirm());
  await screen.findByText(/Installation verified/);
  expect(screen.getByText(/startup on reboot was enabled and no applications were registered/)).toBeTruthy();
  expect(screen.queryByText(/No applications will be installed/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(await status()).toBe(trigger);
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  expect(await screen.findByText('Not installed')).toBeTruthy();
  const { id } = rpc.installInitialNode.mock.calls[0]![0];
  view.unmount();

  let deliver!: (value: typeof ready) => void;
  rpc.getInitialNodeInstall.mockReturnValueOnce(new Promise(resolve => { deliver = resolve; }));
  render(page());
  const reopen = await status();
  expect(screen.queryByRole('button', { name: /Install Omnitron/ })).toBeNull();
  const reads = rpc.getInitialNodeInstall.mock.calls.length;
  fireEvent.click(reopen);
  expect(rpc.getInitialNodeInstall).toHaveBeenCalledTimes(reads + 1);
  expect(screen.queryByText(/Installation verified/)).toBeNull();
  expect(screen.queryByText(/Guardian PID/)).toBeNull();
  await act(async () => { deliver({ ...ready, id }); });
  await screen.findByText(/Installation verified/);
  expect(rpc.getInitialNodeInstall).toHaveBeenLastCalledWith({ nodeId: target.id });
  expect(rpc.installInitialNode).toHaveBeenCalledTimes(1);
});

it('remembers a discovered receipt without offering a repeat after an unavailable or contradictory read', async () => {
  rpc.getInitialNodeInstall.mockResolvedValueOnce(ready).mockRejectedValueOnce(new Error('connection lost'))
    .mockResolvedValueOnce(null).mockResolvedValueOnce({ ...blocked, retryable: true })
    .mockResolvedValueOnce({ ...ready, id: 'aaaaaaaa-0000-4000-8000-123456789abc' }).mockResolvedValue(ready);
  render(page());
  fireEvent.click(await action());
  await screen.findByText(/Installation verified/);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  fireEvent.click(await status());
  await screen.findByText(/Cannot read the installation status/);
  for (let i = 0; i < 3; i++) {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check status' })); });
    expect(screen.getByText(/does not match/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Install Omnitron|Retry installation/ })).toBeNull();
    expect(screen.queryByText(/Installation verified/)).toBeNull();
  }
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  await screen.findByText(/Installation verified/);
  expect(rpc.installInitialNode).not.toHaveBeenCalled();
});

it('scopes a verified request to the same operator and node registration', async () => {
  rpc.getInitialNodeInstall.mockResolvedValue(ready);
  const view = render(page());
  fireEvent.click(await action());
  await screen.findByText(/Installation verified/);
  grants.userId = 'other';
  view.rerender(page());
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(await action()).toBeTruthy();
  view.unmount();
  grants.userId = 'operator';
  rpc.listNodes.mockResolvedValue([{ ...target, createdAt: '2026-05-01T00:00:00Z' }]);
  render(page());
  expect(await action()).toBeTruthy();
  expect(rpc.getInitialNodeInstall).toHaveBeenCalledTimes(1);
});

it('excludes local, non-Linux and running targets including a live mesh peer', async () => {
  const observed = { nodeId: target.id, os: { platform: 'linux', arch: 'x64' } };
  const candidate = (status: object) => initialInstallCandidate({ ...target, status: { ...observed, ...status } } as INodeWithStatus, false);
  expect(candidate({ omnitronConnected: null })).toBe(true);
  for (const status of [{ nodeId: 'other' }, { omnitronConnected: true }, { omnitronPid: 42 },
    { omnitronVersion: '1.0.0' }, { omnitronUptime: 0 }, { os: { platform: 'darwin', arch: 'x64' } },
    { os: { platform: 'linux', arch: 'arm64' } }]) expect(candidate(status)).toBe(false);
  expect(initialInstallCandidate({ ...target, isLocal: true }, false)).toBe(false);
  rpc.getMeshStatus.mockResolvedValue([{ nodeId: target.id, status: 'connected', inMesh: true, authenticated: true }]);
  render(page());
  await screen.findByRole('article', { name: target.name });
  expect(screen.queryByRole('button', { name: /Install Omnitron/ })).toBeNull();
});

it('restores only the submitted ID after losing the reply and reopening while the daemon is already visible', async () => {
  rpc.installInitialNode.mockRejectedValue(new Error('lost after dispatch'));
  const view = render(page());
  fireEvent.click(await action());
  fireEvent.click(await confirm());
  await screen.findByText(/Waiting for the controller to confirm/);
  const { id } = rpc.installInitialNode.mock.calls[0]![0];
  view.unmount();
  rpc.listNodes.mockResolvedValue([{ ...target, status: { nodeId: 'new', omnitronConnected: true } }]);
  rpc.getInitialNodeInstall.mockResolvedValue(ready);
  render(page());
  fireEvent.click(await screen.findByRole('button', { name: 'Installation status for Linux node' }));
  await screen.findByText(/does not match/);
  expect(screen.queryByText(/Installation verified/)).toBeNull();
  rpc.getInitialNodeInstall.mockResolvedValue({ ...ready, id });
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  await screen.findByText(/Installation verified/);
  expect(rpc.installInitialNode).toHaveBeenCalledTimes(1);
  expect(rpc.getInitialNodeInstall).toHaveBeenLastCalledWith({ nodeId: 'new' });
});

it('polls automatically after lost dispatch and status replies, then stops at the verified result', async () => {
  rpc.installInitialNode.mockImplementation(async ({ id }) => {
    rpc.getInitialNodeInstall.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ...ready, id, phase: 'starting', roles: undefined })
      .mockResolvedValue({ ...ready, id });
    throw new Error('lost after dispatch');
  });
  render(dialog());
  const send = await confirm();
  vi.useFakeTimers();
  try {
    await act(async () => { fireEvent.click(send); });
    expect(screen.getByText(/Cannot read the installation status/)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByText('Starting the platform')).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByText(/Installation verified/)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(rpc.getInitialNodeInstall).toHaveBeenCalledTimes(4);
    expect(rpc.installInitialNode).toHaveBeenCalledTimes(1);
    expect(verified).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it('shows reported transfer milestones and one elapsed clock without issuing work', async () => {
  const transfer = { ...ready, phase: 'transferring', roles: undefined, startedAt: Date.now() - 60_000, updatedAt: Date.now() };
  rpc.getInitialNodeInstall.mockResolvedValue(transfer);
  vi.useFakeTimers();
  try {
    await act(async () => { render(dialog()); });
    expect(screen.getByText('Transferring and checking the software')).toBeTruthy();
    for (const [transferStep, label] of [
      ['archive', 'Transferring and checking the Linux package'],
      ['extract', 'Unpacking the Linux package'],
      ['copy', 'Preparing files for the service account'],
    ] as const) {
      rpc.getInitialNodeInstall.mockResolvedValue({ ...transfer, transferStep });
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(screen.getByText(label)).toBeTruthy();
      expect(screen.getByRole('timer').textContent).toMatch(/^Elapsed 1m/);
    }
    await act(() => vi.advanceTimersByTimeAsync(12_000));
    expect(screen.queryByText(/Still waiting/)).toBeNull();
    expect(rpc.installInitialNode).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it.each([
  { transferStep: 'archive' }, { phase: 'transferring', transferStep: 'constructor' },
  { nodeId: 'other' }, { id: '' }, { artifact: '' }, { commit: 'invalid' }, { roles: undefined },
  { roles: { ...ready.roles, ownerPid: 0 } }, { roles: { ...ready.roles, backendPid: 42 } },
  { roles: { ...ready.roles, guardianPid: 1.5 } }, { updatedAt: 99 }, { error: 'conflicting outcome' },
])('does not claim success for a malformed controller result %j', async patch => {
  rpc.getInitialNodeInstall.mockResolvedValue({ ...ready, ...patch });
  render(dialog());
  await screen.findByText(/does not match/);
  expect(screen.queryByText(/Installation verified/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Install Omnitron' })).toBeNull();
  expect(verified).not.toHaveBeenCalled();
});

it('keeps the build pinned to the accepted request and does not resubmit during status checks', async () => {
  rpc.installInitialNode.mockImplementation(async ({ id }) => {
    rpc.getInitialNodeInstall.mockResolvedValue({ ...ready, id, commit: 'c'.repeat(40) });
    return { ...ready, id, phase: 'verifying', roles: undefined };
  });
  render(dialog());
  fireEvent.click(await confirm());
  await screen.findByText(/does not match/);
  expect(screen.queryByText(/Installation verified/)).toBeNull();
  expect(verified).not.toHaveBeenCalled();
});

it('does not mistake an unavailable status for a fresh node and rechecks eligibility before dispatch', async () => {
  rpc.getInitialNodeInstall.mockRejectedValueOnce(new Error('private transport detail'));
  const view = render(dialog());
  await screen.findByText(/Cannot read the installation status/);
  expect(screen.queryByText(/private transport detail/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Install Omnitron' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  await confirm();
  view.rerender(dialog(false));
  expect(screen.queryByRole('button', { name: 'Install Omnitron' })).toBeNull();
  expect(rpc.installInitialNode).not.toHaveBeenCalled();
});

it('permits a new ID only for an explicitly retryable block and a fresh click', async () => {
  rpc.getInitialNodeInstall.mockResolvedValue(blocked);
  render(dialog());
  await screen.findByText(/No compatible build/);
  expect(screen.queryByRole('button', { name: 'Retry installation' })).toBeNull();
  rpc.getInitialNodeInstall.mockResolvedValue({ ...blocked, retryable: true });
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  const retry = await screen.findByRole('button', { name: 'Retry installation' });
  expect(rpc.installInitialNode).not.toHaveBeenCalled();
  fireEvent.click(retry);
  await screen.findByText(/does not match/);
  expect(rpc.installInitialNode).toHaveBeenCalledTimes(1);
  expect(rpc.installInitialNode.mock.calls[0]![0].id).not.toBe(blocked.id);
});
