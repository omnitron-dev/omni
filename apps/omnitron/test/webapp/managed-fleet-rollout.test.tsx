// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { INodeWithStatus, KernelRollout } from '../../src/shared/dto/services.js';
import { FleetRollout } from '../../webapp/src/components/fleet-rollout.js';

const rpc = vi.hoisted(() => ({
  getKernelRollout: vi.fn(), listKernelBuilds: vi.fn(), planKernelRollout: vi.fn(), startKernelRollout: vi.fn(),
  reconcileKernelRollout: vi.fn(), getUpgradeProgress: vi.fn(),
}));
const daemonStatus = vi.hoisted(() => vi.fn());
const access = vi.hoisted(() => ({ granted: new Set<string>() }));
vi.mock('src/netron/client', () => ({ nodes: rpc, daemon: { status: daemonStatus } }));
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ can: (permission: string) => access.granted.has(permission), snapshot: { userId: 'reader' } }),
  Can: () => null,
}));

const commit = 'a'.repeat(40);
const report: KernelRollout = {
  id: 'plan-1', commit, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:03Z', state: 'planned', reason: null,
  targets: [{ nodeId: 'id-1', name: 'west', state: 'ready', previous: '2'.repeat(64), candidate: '3'.repeat(64), ownerId: 'owner-1', ownerPid: 33, reason: null }],
};
function Location() { return <output>{useLocation().search}</output>; }
function mount(url = '/nodes', nodes: INodeWithStatus[] = []) {
  return render(<MemoryRouter initialEntries={[url]}><FleetRollout nodes={nodes} /><Location /></MemoryRouter>);
}
const grant = (...methods: string[]) => methods.forEach(method => access.granted.add('OmnitronNodes.' + method));
beforeEach(() => { vi.resetAllMocks(); access.granted.clear(); rpc.getUpgradeProgress.mockResolvedValue([]); });
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

it('renders no inventory or actions and performs no poll without read access', () => {
  mount();
  expect(rpc.getKernelRollout).not.toHaveBeenCalled();
  expect(rpc.getUpgradeProgress).not.toHaveBeenCalled();
  expect(screen.queryByRole('button')).toBeNull();
});

it('restores a specific receipt read-only and shows the reason, owner and rollback target', async () => {
  grant('getKernelRollout', 'getUpgradeProgress');
  rpc.getKernelRollout.mockResolvedValue({ ...report, state: 'failed', targets: [
    { ...report.targets[0], state: 'rolled-back', reason: 'Previous backend resumed.' },
  ] });
  mount('/nodes?rollout=plan-1');
  await screen.findByText('Previous backend resumed.');
  expect(rpc.getKernelRollout).toHaveBeenCalledWith({ id: 'plan-1' });
  expect(screen.getByText('owner-1')).toBeTruthy();
  expect(screen.getByText('2'.repeat(64))).toBeTruthy();
  expect(screen.queryByRole('button', { name: /prepare|plan update|apply|reconcile/i })).toBeNull();
  expect(rpc.getUpgradeProgress).not.toHaveBeenCalled();
});

it('prepares without dispatch and applies exactly the reviewed ID after the controller reads it back', async () => {
  grant('getKernelRollout', 'planKernelRollout', 'startKernelRollout');
  let state: KernelRollout['state'] = 'planned';
  rpc.getKernelRollout.mockImplementation(async ({ id }) => id ? { ...report, id, state } : null);
  rpc.planKernelRollout.mockImplementation(async ({ requestId }) => ({ ...report, id: requestId }));
  rpc.startKernelRollout.mockImplementation(async () => { state = 'running'; return { ...report, state }; });
  mount('/nodes?scope=all');
  fireEvent.click(await screen.findByRole('button', { name: /Plan update/ }));
  expect(screen.getByRole('button', { name: 'Prepare plan' }).hasAttribute('disabled')).toBe(true);
  fireEvent.change(screen.getByRole('combobox', { name: /Target commit/ }), { target: { value: commit } });
  expect(screen.getByRole('button', { name: 'Prepare plan' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: 'All registered remote nodes' }));
  fireEvent.click(screen.getByRole('button', { name: 'Prepare plan' }));
  const apply = await screen.findByRole('button', { name: 'Apply reviewed plan' });
  const id = rpc.planKernelRollout.mock.calls[0]![0].requestId as string;
  expect(screen.getByText('?scope=all&rollout=' + id)).toBeTruthy();
  expect(rpc.planKernelRollout).toHaveBeenCalledWith({ commit, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  expect(rpc.getKernelRollout).toHaveBeenCalledWith({ id });
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
  fireEvent.click(apply);
  await screen.findByText('running');
  expect(rpc.startKernelRollout.mock.calls).toEqual([[{ id }]]);
});

it('holds an uncertain operation for reconciliation without re-dispatch', async () => {
  grant('getKernelRollout', 'startKernelRollout', 'reconcileKernelRollout');
  const targets = [report.targets[0]!, { ...report.targets[0]!, nodeId: 'id-2', name: 'east' }];
  rpc.getKernelRollout.mockResolvedValue({ ...report, targets, state: 'uncertain', reason: 'Acknowledgement lost' });
  rpc.reconcileKernelRollout.mockResolvedValue({ ...report, state: 'failed', reason: 'Candidate confirmed. Create a new plan for remaining targets.', targets: [{ ...targets[0]!, state: 'succeeded' }, targets[1]!] });
  mount('/nodes?rollout=plan-1');
  fireEvent.click(await screen.findByRole('button', { name: 'Reconcile node status' }));
  await waitFor(() => expect(rpc.reconcileKernelRollout).toHaveBeenCalledWith({ id: report.id }));
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
  await screen.findByText('Candidate confirmed. Create a new plan for remaining targets.');
  expect(screen.getByText('failed')).toBeTruthy();
  expect(screen.getByText('1/2 on target')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Reconcile node status' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Apply reviewed plan' })).toBeNull();
});

it('does not navigate to a previous reader’s late plan after access is revoked', async () => {
  grant('getKernelRollout', 'planKernelRollout');
  rpc.getKernelRollout.mockResolvedValue(null);
  let finish!: (plan: KernelRollout) => void;
  rpc.planKernelRollout.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const view = mount();
  fireEvent.click(await screen.findByRole('button', { name: /Plan update/ }));
  fireEvent.change(screen.getByRole('combobox', { name: /Target commit/ }), { target: { value: commit } });
  expect(screen.getByRole('button', { name: 'Prepare plan' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: 'All registered remote nodes' }));
  fireEvent.click(screen.getByRole('button', { name: 'Prepare plan' }));
  access.granted.clear();
  view.rerender(<MemoryRouter initialEntries={['/nodes']}><FleetRollout nodes={[]} /><Location /></MemoryRouter>);
  finish(report);
  await Promise.resolve();
  expect(screen.getByRole('status').textContent).toBe('');
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
});

it('sends the exact selected order and excludes the local controller from remote targets', async () => {
  grant('getKernelRollout', 'planKernelRollout');
  rpc.getKernelRollout.mockResolvedValue(null);
  rpc.planKernelRollout.mockImplementation(async ({ requestId }) => ({ ...report, id: requestId }));
  const nodes: INodeWithStatus[] = ['local', 'east', 'west'].map(name => ({
    id: name, name, host: name + '.example', sshPort: 22, sshUser: 'ops', sshAuthMethod: 'key', runtime: 'node',
    daemonPort: 9999, tags: [], isLocal: name === 'local', createdAt: '', updatedAt: '', status: null,
  }));
  mount('/nodes', nodes);
  fireEvent.click(await screen.findByRole('button', { name: /Plan update/ }));
  fireEvent.change(screen.getByRole('combobox', { name: /Target commit/ }), { target: { value: commit } });
  const picker = screen.getByRole('combobox', { name: 'Target nodes' });
  fireEvent.keyDown(picker, { key: 'ArrowDown' });
  expect(screen.queryByRole('option', { name: /local/ })).toBeNull();
  fireEvent.click(await screen.findByRole('option', { name: /west/ }));
  fireEvent.keyDown(picker, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: /east/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Prepare plan' }));
  await waitFor(() => expect(rpc.planKernelRollout).toHaveBeenCalledWith({ commit, nodeIds: ['west', 'east'], requestId: expect.any(String) }));
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
});

it.each([
  ['planned', 'Apply reviewed plan', 'startKernelRollout'],
  ['uncertain', 'Reconcile node status', 'reconcileKernelRollout'],
] as const)('keeps keyboard recovery on the same rollout after %s dispatch', async (state, name, method) => {
  const user = userEvent.setup();
  grant('getKernelRollout', 'planKernelRollout', method);
  rpc.getKernelRollout.mockResolvedValue({ ...report, state });
  let fail!: (reason: Error) => void;
  rpc[method].mockReturnValue(new Promise((_, reject) => { fail = reject; }));
  mount('/nodes?rollout=plan-1');
  const action = await screen.findByRole('button', { name });
  await act(async () => { action.focus(); });
  await user.keyboard('{Enter}');
  const panel = screen.getByRole('region', { name: 'Managed backend updates' });
  expect(panel.contains(document.activeElement) && !document.activeElement?.matches(':disabled')).toBe(true);
  const heading = screen.getByRole('heading', { name: 'Managed backend updates' });
  expect(document.activeElement === heading).toBe(true);
  expect(heading.tabIndex).toBe(-1);
  await user.keyboard('{Enter}');
  await act(async () => { fail(Error('Reply lost')); });
  await screen.findByText(/Reply lost/);
  expect(document.activeElement === heading).toBe(true);
  await user.tab();
  const check = screen.getByRole('button', { name: 'Check status' });
  expect(document.activeElement === check).toBe(true);
  rpc.getKernelRollout.mockResolvedValue({ ...report, state: 'failed', reason: 'Previous runtime restored' });
  await user.keyboard('{Enter}');
  await screen.findByText('Previous runtime restored');
  expect(document.activeElement === check).toBe(true);
  expect(rpc.getKernelRollout.mock.calls.every(([scope]) => scope.id === report.id)).toBe(true);
  expect(rpc[method].mock.calls).toEqual([[{ id: report.id }]]);
  expect(rpc.planKernelRollout).not.toHaveBeenCalled();
});

it('reads the receipt after a start timeout and does not re-send the operation', async () => {
  grant('getKernelRollout', 'startKernelRollout');
  rpc.getKernelRollout.mockResolvedValueOnce(report).mockResolvedValue({ ...report, state: 'running' });
  rpc.startKernelRollout.mockRejectedValue(new Error('Connection lost'));
  mount('/nodes?rollout=plan-1');
  fireEvent.click(await screen.findByRole('button', { name: 'Apply reviewed plan' }));
  await screen.findByText('running');
  expect(screen.getByText(/Connection lost/)).toBeTruthy();
  expect(rpc.startKernelRollout).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: 'Apply reviewed plan' })).toBeNull();
});

it('keeps the same review read-only after a lost start, a stale plan and a route remount', async () => {
  grant('getKernelRollout', 'startKernelRollout');
  rpc.getKernelRollout.mockResolvedValue(report);
  rpc.startKernelRollout.mockRejectedValue(new Error('Reply lost'));
  const view = mount('/nodes?rollout=plan-1');
  fireEvent.click(await screen.findByRole('button', { name: 'Apply reviewed plan' }));
  await screen.findByText(/Start has not been confirmed/);
  expect(screen.queryByRole('button', { name: 'Apply reviewed plan' })).toBeNull();
  view.unmount();

  const onSettled = vi.fn();
  render(<MemoryRouter initialEntries={['/nodes?rollout=plan-1']}><FleetRollout nodes={[]} onSettled={onSettled} /></MemoryRouter>);
  await screen.findByText('Last report · planned');
  expect(screen.queryByRole('button', { name: 'Apply reviewed plan' })).toBeNull();
  rpc.getKernelRollout.mockResolvedValue({ ...report, state: 'running', targets: [{ ...report.targets[0], state: 'running' }] });
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  await screen.findByText('Updating west');
  rpc.getKernelRollout.mockResolvedValue(report);
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  await screen.findByText(/earlier report/);
  expect(screen.queryByRole('button', { name: 'Apply reviewed plan' })).toBeNull();
  expect(onSettled).not.toHaveBeenCalled();
  rpc.getKernelRollout.mockResolvedValue({ ...report, state: 'succeeded', targets: [{ ...report.targets[0], state: 'succeeded' }] });
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  await screen.findByText('Backend update complete');
  expect(screen.getByRole('timer').textContent).toBe('Plan to result 3s');
  await waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Check status' })));
  expect(onSettled).toHaveBeenCalledOnce();
  expect(rpc.getKernelRollout.mock.calls.every(([scope]) => scope.id === 'plan-1')).toBe(true);
  expect(rpc.startKernelRollout.mock.calls).toEqual([[{ id: 'plan-1' }]]);
  expect(rpc.planKernelRollout).not.toHaveBeenCalled();
});

it('cannot replace a reviewed commit with another receipt carrying the same ID', async () => {
  grant('getKernelRollout', 'startKernelRollout');
  rpc.getKernelRollout.mockResolvedValueOnce(report).mockResolvedValue({ ...report, commit: 'b'.repeat(40), state: 'succeeded' });
  mount('/nodes?rollout=plan-1');
  await screen.findByRole('button', { name: 'Apply reviewed plan' });
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  await screen.findByText(/Controller returned another rollout receipt/);
  expect(screen.queryByText('Backend update complete')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Apply reviewed plan' }));
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
});

it('can follow an outstanding preflight ID without replay or a late route change', async () => {
  grant('getKernelRollout', 'planKernelRollout');
  let finish!: (value: KernelRollout) => void;
  rpc.planKernelRollout.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  rpc.getKernelRollout.mockImplementation(async ({ id }) => id ? { ...report, id } : null);
  mount();
  fireEvent.click(await screen.findByRole('button', { name: /Plan update/ }));
  fireEvent.change(screen.getByRole('combobox', { name: /Target commit/ }), { target: { value: commit } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'All registered remote nodes' }));
  fireEvent.click(screen.getByRole('button', { name: 'Prepare plan' }));
  const id = rpc.planKernelRollout.mock.calls[0]![0].requestId;
  fireEvent.click(await screen.findByRole('button', { name: 'Follow request' }));
  await screen.findByText('Plan ready for review');
  expect(rpc.getKernelRollout).toHaveBeenCalledWith({ id });
  fireEvent.click(screen.getByRole('button', { name: 'Latest rollout' }));
  await act(async () => { finish({ ...report, id }); });
  expect(screen.getByRole('status').textContent).toBe('');
  expect(rpc.planKernelRollout).toHaveBeenCalledOnce();
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
});

it('fences a mismatched read and a blocked receipt even for an administrator', async () => {
  grant('getKernelRollout', 'startKernelRollout');
  rpc.getKernelRollout.mockResolvedValue({ ...report, state: 'blocked', reason: 'Owner restart requires a maintenance window.' });
  const view = mount('/nodes?rollout=other');
  await screen.findByText(/Controller returned another rollout/);
  expect(screen.queryByRole('button', { name: /Apply|Review/ })).toBeNull();
  view.unmount();
  mount('/nodes?rollout=plan-1');
  await screen.findByText('Owner restart requires a maintenance window.');
  expect(screen.queryByRole('button', { name: /Apply|Review/ })).toBeNull();
});

it('uses the attested controller commit on demand and reuses the request ID only for unchanged preflight inputs', async () => {
  grant('getKernelRollout', 'planKernelRollout');
  access.granted.add('OmnitronDaemon.status');
  daemonStatus.mockResolvedValue({ build: { dirty: false, commit } });
  rpc.getKernelRollout.mockResolvedValue(null);
  rpc.planKernelRollout.mockRejectedValue(new Error('Lost acknowledgement'));
  mount();
  fireEvent.click(await screen.findByRole('button', { name: /Plan update/ }));
  fireEvent.click(await screen.findByRole('button', { name: /Use controller commit/ }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'All registered remote nodes' }));
  const submit = screen.getByRole('button', { name: 'Prepare plan' });
  fireEvent.click(submit);
  await screen.findByText('Lost acknowledgement');
  const first = rpc.planKernelRollout.mock.calls[0]![0];
  expect(first).toEqual({ commit, requestId: expect.any(String) });
  fireEvent.click(submit);
  await waitFor(() => expect(rpc.planKernelRollout).toHaveBeenCalledTimes(2));
  expect(rpc.planKernelRollout.mock.calls[1]![0]).toEqual(first);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Stage from controller catalog' }));
  fireEvent.click(submit);
  await waitFor(() => expect(rpc.planKernelRollout).toHaveBeenCalledTimes(3));
  const staged = rpc.planKernelRollout.mock.calls[2]![0];
  expect(staged).toEqual({ commit, requestId: expect.any(String), stage: true });
  expect(staged.requestId).not.toBe(first.requestId);
  fireEvent.click(await screen.findByRole('button', { name: 'Check last request' }));
  await waitFor(() => expect(rpc.getKernelRollout).toHaveBeenCalledWith({ id: staged.requestId }));
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
});

it('shows asynchronous preflight progress and holds application until the reviewed plan is ready', async () => {
  grant('getKernelRollout', 'planKernelRollout', 'startKernelRollout');
  const planning = { ...report, state: 'planning', targets: [{ ...report.targets[0], state: 'pending' }] };
  let finish!: (value: KernelRollout) => void;
  rpc.getKernelRollout.mockResolvedValueOnce(planning).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  mount('/nodes?rollout=plan-1');
  await screen.findByText('0/1 nodes checked');
  expect(screen.getByRole('button', { name: /Plan update/ }).hasAttribute('disabled')).toBe(true);
  expect(screen.queryByRole('button', { name: 'Apply reviewed plan' })).toBeNull();
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  await act(async () => { finish(report); });
  await screen.findByRole('button', { name: 'Apply reviewed plan' });
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
});

it('reads a resumed preflight on the same ID after the planning worker stopped', async () => {
  grant('getKernelRollout', 'planKernelRollout', 'startKernelRollout');
  const interrupted = { ...report, state: 'blocked', reason: 'The preflight worker stopped.',
    targets: [{ ...report.targets[0]!, state: 'blocked', reason: 'Preflight did not finish' }] };
  rpc.getKernelRollout.mockResolvedValueOnce(interrupted)
    .mockResolvedValue({ ...report, updatedAt: '2026-01-01T00:00:04Z' });
  mount('/nodes?rollout=plan-1');
  await screen.findByText('The preflight worker stopped.');
  expect(screen.getByText('0/1 passed preflight')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Apply reviewed plan' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  await screen.findByRole('button', { name: 'Apply reviewed plan' });
  expect(screen.getByText('1/1 passed preflight')).toBeTruthy();
  expect(screen.queryByText('Preflight did not finish')).toBeNull();
  expect(rpc.getKernelRollout.mock.calls.every(([scope]) => scope.id === report.id)).toBe(true);
  expect(rpc.planKernelRollout).not.toHaveBeenCalled();
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
});

it('keeps a blocked preflight read-only on stale time, changed staging or reordered recipients', async () => {
  grant('getKernelRollout', 'startKernelRollout');
  const targets = [report.targets[0]!, { ...report.targets[0]!, nodeId: 'id-2', name: 'east' }];
  const resumed = { ...report, targets, stage: false, updatedAt: '2026-01-01T00:00:04Z' };
  rpc.getKernelRollout.mockResolvedValueOnce({ ...report, targets, stage: false, state: 'blocked' })
    .mockResolvedValueOnce({ ...resumed, stage: true })
    .mockResolvedValueOnce({ ...resumed, updatedAt: report.updatedAt })
    .mockResolvedValueOnce({ ...resumed, targets: [...targets].reverse() });
  mount('/nodes?rollout=plan-1');
  await screen.findByText('Preflight blocked the update');
  for (const warning of [/another rollout receipt/, /earlier report/, /another rollout receipt/]) {
    fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
    await screen.findByText(warning);
    expect(screen.queryByRole('button', { name: 'Apply reviewed plan' })).toBeNull();
  }
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
});

it('does not mistake uncertain activation for an interrupted preflight', async () => {
  grant('getKernelRollout', 'startKernelRollout', 'reconcileKernelRollout');
  rpc.getKernelRollout.mockResolvedValueOnce({ ...report, state: 'uncertain' })
    .mockResolvedValue({ ...report, updatedAt: '2026-01-01T00:00:04Z', state: 'blocked' });
  mount('/nodes?rollout=plan-1');
  await screen.findByText('The controller has not confirmed the outcome');
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  await screen.findByText(/earlier report/);
  expect(screen.queryByText('Preflight blocked the update')).toBeNull();
  expect(screen.getByRole('button', { name: 'Reconcile node status' }).hasAttribute('disabled')).toBe(true);
  expect(rpc.reconcileKernelRollout).not.toHaveBeenCalled();
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
});

it('reads the catalog only for an authorized open dialog and offers one option per commit with every platform', async () => {
  grant('getKernelRollout', 'planKernelRollout', 'listKernelBuilds');
  rpc.getKernelRollout.mockResolvedValue(null);
  rpc.listKernelBuilds.mockResolvedValue(['x64', 'arm64'].map(arch => ({ commit, platform: 'linux', arch, nodeVersion: '24.13.0' })));
  mount();
  expect(rpc.listKernelBuilds).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: /Plan update/ }));
  const input = screen.getByRole('combobox', { name: /Target commit/ });
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  const option = await screen.findByRole('option', { name: /linux\/x64.*linux\/arm64/ });
  expect(screen.getAllByRole('option')).toHaveLength(1);
  fireEvent.click(option);
  expect((input as HTMLInputElement).value).toBe(commit);
  expect(rpc.planKernelRollout).not.toHaveBeenCalled();
  expect(daemonStatus).not.toHaveBeenCalled();
});


it('does not accept another operation returned by reconciliation', async () => {
  grant('getKernelRollout', 'reconcileKernelRollout');
  rpc.getKernelRollout.mockResolvedValue({ ...report, state: 'uncertain' });
  rpc.reconcileKernelRollout.mockResolvedValue({ ...report, id: 'another-plan', state: 'succeeded' });
  mount('/nodes?rollout=plan-1');
  fireEvent.click(await screen.findByRole('button', { name: 'Reconcile node status' }));
  await screen.findByText(/Controller returned another rollout receipt/);
  expect(screen.queryByText('succeeded')).toBeNull();
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
});

it('retains a confirmed reconciliation outcome when the follow-up read fails', async () => {
  grant('getKernelRollout', 'reconcileKernelRollout');
  rpc.getKernelRollout.mockResolvedValueOnce({ ...report, state: 'uncertain' }).mockRejectedValue(Error('Read unavailable'));
  rpc.reconcileKernelRollout.mockResolvedValue({ ...report, state: 'failed', reason: 'Previous runtime confirmed', targets: [{ ...report.targets[0], state: 'rolled-back' }] });
  mount('/nodes?rollout=plan-1');
  fireEvent.click(await screen.findByRole('button', { name: 'Reconcile node status' }));
  await screen.findByText('Previous runtime confirmed');
  await screen.findByText(/Read unavailable/);
  expect(screen.getByText('rolled-back')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Reconcile node status' })).toBeNull();
});


it('shows the exact backup cancellation scope before applying the selected plan', async () => {
  grant('getKernelRollout', 'startKernelRollout');
  rpc.getKernelRollout.mockResolvedValue({ ...report, targets: [{ ...report.targets[0], backupOperations: [{
    protocol: 1, id: 'backup-attempt-1', revision: 7, state: 'running', kind: 'backup',
    resources: [{ kind: 'database', project: 'one', stack: 'dev', name: 'ledger' }],
    inputDigest: 'f'.repeat(64), createdAt: report.createdAt, updatedAt: report.updatedAt,
  }] }] });
  mount('/nodes?rollout=plan-1');
  await screen.findByText(/one\/dev\/ledger.*backup-attempt-1.*revision 7/);
  expect(screen.getByText(/Completed backup archives are retained/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Apply reviewed plan' })).toBeTruthy();
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
});

it('does not count a later preflight match as verified after the first node rolled back', async () => {
  grant('getKernelRollout');
  rpc.getKernelRollout.mockResolvedValue({ ...report, state: 'failed', targets: [
    { ...report.targets[0]!, state: 'rolled-back', preflightSelectionRevision: 17 },
    { ...report.targets[0]!, nodeId: 'id-2', name: 'east', previous: report.targets[0]!.candidate, state: 'current' },
  ] });
  mount('/nodes?rollout=plan-1');
  await screen.findByText('rolled-back');
  expect(screen.getByText('0/2 on target')).toBeTruthy();
  expect(screen.getByText('Current at preflight')).toBeTruthy();
  expect(screen.getByText(/west returned to the previous runtime/)).toBeTruthy();
  expect(screen.getByText(/Selection at preflight/).textContent).toContain('17');
  expect(screen.queryByRole('button', { name: /Apply|Reconcile/ })).toBeNull();
});

it('does not replace an acknowledged start with a preflight report while reading the result', async () => {
  grant('getKernelRollout', 'startKernelRollout');
  rpc.getKernelRollout.mockResolvedValueOnce(report).mockResolvedValue({ ...report, state: 'blocked' });
  rpc.startKernelRollout.mockResolvedValue({ ...report, state: 'running', targets: [{ ...report.targets[0]!, state: 'running' }] });
  const onSettled = vi.fn();
  render(<MemoryRouter initialEntries={['/nodes?rollout=plan-1']}><FleetRollout nodes={[]} onSettled={onSettled} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Apply reviewed plan' }));
  await screen.findByText(/earlier report/);
  expect(screen.getByText('Updating west')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Apply reviewed plan' })).toBeNull();
  expect(onSettled).not.toHaveBeenCalled();
  expect(rpc.startKernelRollout).toHaveBeenCalledOnce();
});

it('keeps a submitted rollout fenced across a stale blocked report, remount and latest view', async () => {
  grant('getKernelRollout', 'startKernelRollout', 'planKernelRollout');
  rpc.getKernelRollout.mockResolvedValue(report);
  rpc.startKernelRollout.mockRejectedValue(Error('Reply lost'));
  const first = mount('/nodes?rollout=plan-1');
  fireEvent.click(await screen.findByRole('button', { name: 'Apply reviewed plan' }));
  await screen.findByText(/Start has not been confirmed/);
  first.unmount();

  rpc.getKernelRollout.mockResolvedValue({ ...report, state: 'blocked' });
  const onSettled = vi.fn();
  render(<MemoryRouter initialEntries={['/nodes?rollout=plan-1']}><FleetRollout nodes={[]} onSettled={onSettled} /></MemoryRouter>);
  await screen.findByText(/earlier report/);
  expect(screen.queryByText('Preflight blocked the update')).toBeNull();
  expect(onSettled).not.toHaveBeenCalled();

  rpc.getKernelRollout.mockResolvedValue(report);
  fireEvent.click(screen.getByRole('button', { name: 'Latest rollout' }));
  const follow = await screen.findByRole('button', { name: 'Follow request' });
  expect(screen.queryByRole('button', { name: 'Review plan' })).toBeNull();
  expect(screen.getByRole('button', { name: /Plan update/ }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(follow);
  await screen.findByText('Last report · planned');
  expect(screen.queryByRole('button', { name: 'Apply reviewed plan' })).toBeNull();
  rpc.getKernelRollout.mockResolvedValue({ ...report, state: 'succeeded', targets: [{ ...report.targets[0]!, state: 'succeeded' }] });
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  await screen.findByText('Backend update complete');
  await waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
  expect(rpc.startKernelRollout).toHaveBeenCalledOnce();
  expect(rpc.planKernelRollout).not.toHaveBeenCalled();
});

it('rejects an ambiguous rollout link before selecting a receipt or enabling actions', async () => {
  grant('getKernelRollout', 'startKernelRollout', 'planKernelRollout');
  rpc.getKernelRollout.mockResolvedValue(report);
  mount('/nodes?scope=all&rollout=plan-1&rollout=plan-2');
  expect(rpc.getKernelRollout).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: /Apply|Plan update/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Latest rollout' }));
  await screen.findByRole('button', { name: 'Review plan' });
  expect(screen.getByText('?scope=all')).toBeTruthy();
  expect(rpc.getKernelRollout.mock.calls).toEqual([[{}]]);
  expect(rpc.startKernelRollout).not.toHaveBeenCalled();
});
