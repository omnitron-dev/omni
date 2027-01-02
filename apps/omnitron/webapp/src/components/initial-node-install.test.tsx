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
const grants = vi.hoisted(() => ({ role: 'admin', install: true, read: true }));
vi.mock('src/netron/client', () => ({ nodes: rpc }));
vi.mock('src/stores/realtime.store', () => ({
  useRealtimeStore: (selector: (value: object) => unknown) => selector({ initialize: () => undefined }),
}));
vi.mock('src/auth/access', () => ({
  Can: () => null,
  useAccess: () => ({
    snapshot: { userId: 'operator', role: grants.role },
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
const confirm = () => screen.findByRole('button', { name: 'Install Omnitron' });

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(grants, { role: 'admin', install: true, read: true });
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

it.each([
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
