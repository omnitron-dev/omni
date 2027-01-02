// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { INodeWithStatus } from '@omnitron-dev/omnitron/dto/services';
import { FleetRollout } from './fleet-rollout';

const rpc = vi.hoisted(() => ({ getPlatformUpdate: vi.fn(), startPlatformUpdate: vi.fn() }));
const grants = vi.hoisted(() => ({ role: 'admin', userId: 'operator', read: true, write: true }));
vi.mock('src/netron/client', () => ({ nodes: rpc }));
vi.mock('src/auth/access', () => ({
  Can: () => null,
  useAccess: () => ({
    snapshot: { role: grants.role, userId: grants.userId },
    can: (method: string) => method === 'OmnitronNodes.getPlatformUpdate' && grants.read ||
      method === 'OmnitronNodes.startPlatformUpdate' && grants.write,
  }),
}));
vi.mock('./managed-fleet-rollout', () => ({ ManagedFleetRollout: () => null }));

const target: INodeWithStatus = {
  id: '083fe2c5-80c3-45ce-aeaf-fd55ecc69751', name: 'Example node', host: 'remote.example.invalid',
  sshAuthMethod: 'key', sshUser: 'admin', sshPort: 22, daemonPort: 9700, status: null, isLocal: false, tags: [],
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', runtime: 'node',
};
const ready = {
  id: '12345678-0000-4000-8000-123456789abc', nodeId: target.id, phase: 'ready',
  from: 'a'.repeat(40), commit: 'b'.repeat(40), review: 'c'.repeat(64), version: '1.2.3', stacks: [],
  updatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(),
};
const settled = vi.fn();
const fleet = (node = target) => <FleetRollout nodes={[{ ...target, isLocal: true, id: 'here', name: 'Local' }, node]} onSettled={settled} />;
const review = () => screen.getByRole('button', { name: 'Review update' });
const confirm = () => screen.queryByRole('button', { name: 'Update to 1.2.3' });
const open = async () => {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: /Remote node/ }));
  fireEvent.click(await screen.findByRole('option', { name: /Example node/ }));
  fireEvent.click(review());
};

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(grants, { role: 'admin', userId: 'operator', read: true, write: true });
  rpc.getPlatformUpdate.mockResolvedValue(ready);
  sessionStorage.clear();
});
afterEach(() => { cleanup(); sessionStorage.clear(); });

it('requires explicit remote selection, reviews the entire scope and verifies via a fresh read', async () => {
  render(fleet());
  expect(review().hasAttribute('disabled')).toBe(true);
  expect(rpc.getPlatformUpdate).not.toHaveBeenCalled();
  fireEvent.mouseDown(screen.getByRole('combobox'));
  expect(screen.queryByRole('option', { name: /Local/ })).toBeNull();
  fireEvent.click(await screen.findByRole('option', { name: /Example node/ }));
  expect(rpc.getPlatformUpdate).not.toHaveBeenCalled();
  fireEvent.click(review());
  await screen.findByText('No application stacks in scope.');
  expect(screen.getByRole('dialog', { name: /Update Omnitron on Example node/ })).toBeTruthy();
  expect(screen.getByText(/rollback target/)).toBeTruthy();
  expect(screen.getByRole('note').textContent).toContain('briefly unavailable');
  expect(rpc.getPlatformUpdate).toHaveBeenCalledWith({ nodeId: target.id });
  expect(rpc.startPlatformUpdate).not.toHaveBeenCalled();
  rpc.startPlatformUpdate.mockResolvedValue({ ...ready, phase: 'requested' });
  rpc.getPlatformUpdate.mockResolvedValue({ ...ready, phase: 'accepted' });
  const start = confirm()!;
  act(() => { fireEvent.click(start); fireEvent.click(start); });
  await screen.findByText('Update verified');
  expect(rpc.startPlatformUpdate).toHaveBeenCalledExactlyOnceWith({ nodeId: target.id, id: ready.id, review: ready.review });
  expect(settled).toHaveBeenCalledTimes(1);
  expect(confirm()).toBeNull();
  expect(sessionStorage.length).toBe(0);
});

it('keeps an unresolved request read-only after a missing reply, reload, stale status or replacement plan', async () => {
  rpc.startPlatformUpdate.mockRejectedValue(new Error('internal: unreachable'));
  const view = render(fleet());
  await open();
  fireEvent.click(await screen.findByRole('button', { name: 'Update to 1.2.3' }));
  await screen.findByText(/Waiting for confirmation/);
  expect(confirm()).toBeNull();
  expect(screen.queryByText(/internal/)).toBeNull();
  view.unmount();
  render(fleet());
  await open();
  await screen.findByText('Omnitron 1.2.3');
  expect(confirm()).toBeNull();
  rpc.getPlatformUpdate.mockResolvedValue({ ...ready, id: ready.id.replace(/^1/, '2'), phase: 'accepted' });
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  await screen.findByText(/does not match/);
  expect(settled).not.toHaveBeenCalled();
  rpc.getPlatformUpdate.mockResolvedValue({ ...ready, phase: 'rolled-back' });
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  await screen.findByText('Previous release restored');
  expect(rpc.startPlatformUpdate).toHaveBeenCalledTimes(1);
  expect(settled).toHaveBeenCalledTimes(1);
});

it('requires admin and read, separates start, and retires the dialog on grant or registration changes', async () => {
  grants.role = 'operator';
  const view = render(fleet());
  expect(screen.queryByRole('combobox')).toBeNull();
  grants.role = 'admin';
  grants.read = false;
  view.rerender(fleet());
  expect(screen.queryByRole('combobox')).toBeNull();
  grants.read = true;
  grants.write = false;
  view.rerender(fleet());
  await open();
  await screen.findByText(/read-only access/);
  expect(confirm()).toBeNull();
  grants.write = true;
  view.rerender(fleet());
  expect(screen.queryByRole('dialog')).toBeNull();
  await open();
  await screen.findByRole('button', { name: 'Update to 1.2.3' });
  view.rerender(fleet({ ...target, host: 'another.example.invalid' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(review().hasAttribute('disabled')).toBe(true);
  expect(rpc.startPlatformUpdate).not.toHaveBeenCalled();
});

it.each([
  [null, /No release has been prepared/],
  [{ ...ready, phase: 'unconfirmed' }, /has not confirmed/],
  [{ ...ready, expiresAt: new Date(0).toISOString() }, /plan has expired/],
  [{ ...ready, nodeId: 'other' }, /does not match/],
  [{ ...ready, review: 'invalid' }, /does not match/],
  [{ ...ready, phase: 'updating', stacks: ['app/dev'] }, /Updating Omnitron/],
] as const)('never offers a new start for non-actionable report %#', async (status, message) => {
  rpc.getPlatformUpdate.mockResolvedValue(status);
  render(fleet());
  await open();
  await screen.findByText(message);
  expect(confirm()).toBeNull();
  expect(rpc.startPlatformUpdate).not.toHaveBeenCalled();
});

it('masks transport errors and discards a late response when the review is closed', async () => {
  rpc.getPlatformUpdate.mockRejectedValue(new Error('internal: sensitive'));
  render(fleet());
  await open();
  await screen.findByText(/Cannot read/);
  expect(screen.queryByText(/sensitive/)).toBeNull();
  let finish!: (value: typeof ready) => void;
  rpc.getPlatformUpdate.mockReturnValue(new Promise<typeof ready>(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  await waitFor(() => expect(rpc.getPlatformUpdate).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await act(async () => { finish(ready); });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(settled).not.toHaveBeenCalled();
});
