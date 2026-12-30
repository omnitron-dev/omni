import { stackFixture, stackAppFixture } from '../helpers/stack-fixture.js';
// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useNavigate, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IStackInfo } from '../../src/shared/dto/project.js';
const rpc = vi.hoisted(() => ({ stacks: vi.fn(), status: vi.fn(async () => ({ apps: [], uptime: 1 })), nodes: vi.fn(async () => []), summary: vi.fn(async () => ({ firing: 0 })) }));
const can = vi.hoisted(() => vi.fn((_grant: string) => true));
vi.mock('src/auth/access', () => ({ useAccess: () => ({ can, snapshot: { userId: 'reader' } }) }));
vi.mock('src/netron/client', () => ({
  daemon: { status: rpc.status }, project: { listStacks: (data: unknown) => rpc.stacks(data) },
  nodes: { listNodes: rpc.nodes }, alerts: { getSummary: rpc.summary },
}));
const initialize = () => () => undefined;
vi.mock('src/stores/realtime.store', () => ({ useRealtimeStore: (select: (state: unknown) => unknown) => select({ connected: true, lastEvent: null, initialize }) }));
import { StackSelector } from '../../webapp/src/components/stack-selector.js';
import { StatusBar } from '../../webapp/src/components/status-bar.js';
import { useProjectStore } from '../../webapp/src/stores/project.store.js';
const stack = (name: string, running: boolean): IStackInfo => stackFixture(name, {
  type: name === 'dev' ? 'local' : 'remote', status: running ? 'running' : 'stopped',
  apps: Array.from({ length: 6 }, (_, n) => stackAppFixture(`app${n}`, { status: running ? 'online' : 'stopped' })),
});
let navigate: ReturnType<typeof useNavigate>;
function Location() {
  navigate = useNavigate();
  const { pathname, search } = useLocation();
  return <output aria-label="Current location">{pathname + search}</output>;
}
function mount(withFilter = false) {
  return render(<MemoryRouter initialEntries={['/projects/sample']}><Location />{withFilter && <StackSelector />}<StatusBar /></MemoryRouter>);
}
beforeEach(() => {
  can.mockReturnValue(true);
  rpc.stacks.mockReset();
  rpc.nodes.mockClear();
  rpc.status.mockClear();
  rpc.summary.mockClear();
  rpc.summary.mockResolvedValue({ firing: 0 });
  useProjectStore.getState().setInventoryReaders('reader', 'reader');
  useProjectStore.setState({ stacksByProject: {}, projects: [] });
});
afterEach(cleanup);
describe('one observed inventory across the console', () => {
  it('includes stopped stacks and their applications in the same snapshot', async () => {
    rpc.stacks.mockResolvedValue([stack('dev', false), stack('test', true)]);
    mount();
    await waitFor(() => expect(screen.getByLabelText(/applications 6\/12,/)).toBeTruthy());
    expect(screen.getByText('(1/2 stacks)')).toBeTruthy(); expect(rpc.stacks).toHaveBeenCalledTimes(1);
    act(() => void navigate('/projects/sample?stack=dev'));
    await waitFor(() => expect(screen.getByLabelText(/applications 0\/6,/)).toBeTruthy());
    expect(screen.getByText('(0/1 stacks)')).toBeTruthy();
    expect(rpc.stacks).toHaveBeenCalledTimes(1);
    expect(rpc.summary).toHaveBeenCalledTimes(1);
    expect(rpc.status).not.toHaveBeenCalled();
  });
  it('counts only the selected deployments and names fleet alerts in a project', async () => {
    const local = { host: 'localhost', port: 9700, label: 'Local', role: 'app', daemonRole: 'master', connected: true, syncStatus: null, lastSeen: null } as const;
    const remote = { ...local, host: 'sample.test', label: 'Test node', daemonRole: 'slave', connected: false } as const;
    const dev = stackFixture('dev', { nodes: [local] });
    const test = stackFixture('test', { type: 'remote', runtimeScope: { project: 'imported', stack: 'deployed' }, nodes: [remote] });
    const shadow = stackFixture('shadow', { nodes: [remote] });
    rpc.stacks.mockResolvedValue([dev, test, shadow]);
    rpc.summary.mockResolvedValue({ firing: 1 });
    mount();
    await waitFor(() => expect(screen.getByLabelText(/nodes 1\/2, 1 fleet alert/)).toBeTruthy());
    expect(screen.getByText('1 fleet alert')).toBeTruthy();
    expect(screen.getByTitle('Local (connected), Test node (disconnected)')).toBeTruthy();
    act(() => void navigate('/projects/sample?stack=test'));
    await waitFor(() => expect(screen.getByLabelText(/nodes 0\/1,/)).toBeTruthy());
    expect(screen.getByTitle('Test node (disconnected)')).toBeTruthy();
    act(() => void navigate('/projects/sample?stack=dev'));
    await waitFor(() => expect(screen.getByLabelText(/nodes 1\/1,/)).toBeTruthy());
    expect(screen.getByTitle('Local (connected)')).toBeTruthy();
    expect(rpc.nodes).not.toHaveBeenCalled();
    act(() => useProjectStore.setState({ stackReadErrors: { sample: 'unreachable' } }));
    expect(screen.getByLabelText(/nodes 1\/1 stale/)).toBeTruthy();
    act(() => useProjectStore.setState({ stacksByProject: {} }));
    expect(screen.getByLabelText(/nodes unknown/)).toBeTruthy();
  });
  it('updates the footer when another page refreshes the shared inventory', async () => {
    rpc.stacks.mockResolvedValue([stack('dev', false), stack('test', true)]);
    mount();
    await waitFor(() => expect(screen.getByLabelText(/applications 6\/12,/)).toBeTruthy());
    rpc.stacks.mockResolvedValue([stack('dev', false), stack('test', false)]);
    await act(async () => { await useProjectStore.getState().fetchStacks('sample'); });
    expect(screen.getByLabelText(/applications 0\/12,/)).toBeTruthy();
    expect(screen.getByText('(0/2 stacks)')).toBeTruthy();
  });
  it('rejects a late previous workspace answer', async () => {
    let finish!: (value: IStackInfo[]) => void;
    rpc.stacks.mockImplementation(({ project }) => project === 'sample' ? new Promise(resolve => { finish = resolve; }) : Promise.resolve([stack('dev', false), stack('test', false)]));
    mount();
    act(() => void navigate('/projects/next'));
    await waitFor(() => expect(screen.getByLabelText(/applications 0\/12,/)).toBeTruthy());
    await act(async () => { finish([stack('dev', true), stack('test', true)]); });
    expect(screen.getByText('(0/2 stacks)')).toBeTruthy(); expect(screen.queryByLabelText(/applications 12\/12,/)).toBeNull();
  });
  it('coalesces concurrent inventory requests', async () => {
    let finish!: (value: IStackInfo[]) => void;
    rpc.stacks.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const first = useProjectStore.getState().fetchStacks('sample'); const second = useProjectStore.getState().fetchStacks('sample');
    expect(rpc.stacks).toHaveBeenCalledTimes(1);
    finish([stack('dev', false), stack('test', true)]);
    expect(await first).toEqual(await second);
  });
});


it('exposes a keyboard-operable bounded filter and returns from one stack to all stacks', async () => {
  rpc.stacks.mockResolvedValue([stack('dev', false), stack('test', true)]);
  mount(true);
  await waitFor(() => expect(screen.getByLabelText(/applications 6\/12,/)).toBeTruthy());
  const filter = screen.getByRole('combobox', { name: 'Stack filter' });
  expect(filter.textContent).toBe('All stacks');
  fireEvent.keyDown(filter, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: /test.*running/ }));
  await waitFor(() => expect(screen.getByLabelText(/applications 6\/6,/)).toBeTruthy());
  expect(filter.textContent).toBe('Stack: test');
  expect(screen.getByText('(1/1 stacks)')).toBeTruthy();
  expect(screen.getByLabelText('Current location').textContent).toBe('/projects/sample?stack=test');
  fireEvent.keyDown(filter, { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: 'All stacks' }));
  await waitFor(() => expect(screen.getByLabelText(/applications 6\/12,/)).toBeTruthy());
  expect(screen.getByText('(1/2 stacks)')).toBeTruthy();
  expect(screen.getByLabelText('Current location').textContent).toBe('/projects/sample');
});


it('uses a permitted destination when switching stacks from an app without list access', async () => {
  can.mockImplementation(grant => ['OmnitronDaemon.getApp', 'OmnitronProject.listStacks'].includes(grant));
  rpc.stacks.mockResolvedValue([stack('dev', false), stack('test', true)]);
  render(
    <MemoryRouter initialEntries={['/projects/sample/apps/dev/api?tab=logs#old-entry']}>
      <Location /><StackSelector /><StatusBar />
    </MemoryRouter>
  );
  await waitFor(() => expect(screen.getByLabelText(/applications 0\/6/)).toBeTruthy());
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Stack filter' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: /test.*running/ }));
  expect(screen.getByLabelText('Current location').textContent).toBe('/projects/sample/stacks?stack=test');
  expect(rpc.stacks).toHaveBeenCalledOnce();
  expect(rpc.status).not.toHaveBeenCalled();
  expect(rpc.summary).not.toHaveBeenCalled();
});

it('drops deployment activity from the previous stack and restores the bookmark with Back', async () => {
  rpc.stacks.mockResolvedValue([stack('dev', false), stack('test', true)]);
  const origin = '/projects/sample/deployments?stack=dev&activity=build%2Fabc&view=history';
  render(<MemoryRouter initialEntries={[origin]}><Location /><StackSelector /><StatusBar /></MemoryRouter>);
  await waitFor(() => expect(screen.getByLabelText(/applications 0\/6/)).toBeTruthy());
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Stack filter' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: /test.*running/ }));
  expect(screen.getByLabelText('Current location').textContent).toBe('/projects/sample/deployments?view=history&stack=test');
  await act(async () => { await navigate(-1); });
  expect(screen.getByLabelText('Current location').textContent).toBe(origin);
});

it('removes the filter tooltip before a pointer can select All stacks', async () => {
  rpc.stacks.mockResolvedValue([stack('dev', false), stack('test', true)]);
  mount(true);
  await waitFor(() => expect(screen.getByLabelText(/applications 6\/12,/)).toBeTruthy());
  act(() => void navigate('/projects/sample?stack=test'));
  const filter = screen.getByRole('combobox', { name: 'Stack filter' });
  fireEvent.mouseOver(filter);
  await screen.findByRole('tooltip');
  fireEvent.mouseDown(filter, { button: 0 });
  await screen.findByRole('listbox');
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  fireEvent.click(screen.getByRole('option', { name: 'All stacks' }));
  await waitFor(() => expect(screen.getByLabelText(/applications 6\/12,/)).toBeTruthy());
  expect(filter.textContent).toBe('All stacks');
  expect(screen.getByLabelText('Current location').textContent).toBe('/projects/sample');
});
