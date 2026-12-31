// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { useTopologyStore } from 'src/components/topology/topology-store';
import { useProjectStore } from 'src/stores/project.store';
import TopologyPage from 'src/pages/topology';

const daemon = vi.hoisted(() => ({ restartApp: vi.fn(), stopApp: vi.fn(), list: vi.fn(), status: async () => ({}) }));
const denied = new Set<string>();
vi.mock('src/netron/client', () => ({ daemon, infra: { listContainers: async () => [] }, project: {
  getTopology: async () => ({ dependencies: [], warnings: [] }),
  getTopologyInventory: async () => ({ deployments: [], errors: [] }),
} }));
vi.mock('src/auth/access', () => ({ useAccess: () => ({ can: (permission: string) => !denied.has(permission) }) }));
vi.mock('react-apexcharts', () => ({ default: () => null }));

const name = 'example/dev/api';
const select = (status: string, remote = false) => useTopologyStore.getState().openDetail(name, 'app', {
  nodeType: 'app', name, generation: 'one', label: 'api', stack: 'dev', remote, status,
  port: null, pid: 4, cpu: 0, memory: 0, uptime: 1, restarts: 0, instances: 1,
});
const button = (label: string) => screen.getByRole('button', { name: label });
afterEach(() => {
  cleanup();
  denied.clear();
  useTopologyStore.setState(useTopologyStore.getInitialState());
  useProjectStore.setState({ appOperations: new Map() });
  vi.resetAllMocks();
});

it('only exposes local commands in an actionable state', async () => {
  daemon.list.mockResolvedValue([processRow('one', 'stopped')]);
  graph();
  await inspect();
  expect(button('Start')).toBeEnabled();
  for (const status of ['unknown', 'starting', 'stopping', 'online']) {
    act(() => select(status, status === 'online'));
    expect(screen.queryByRole('button', { name: /^(Start|Restart|Stop)$/ })).toBeNull();
  }
});

it('blocks overlapping commands after closing and reopening the drawer, then reports a structured stop failure', async () => {
  let done!: () => void;
  daemon.restartApp.mockReturnValueOnce(new Promise<void>(resolve => { done = resolve; }));
  daemon.stopApp.mockResolvedValueOnce({ success: false, error: 'stop declined' });
  daemon.list.mockResolvedValue([processRow('one')]);
  graph();
  await inspect();
  fireEvent.click(button('Restart'));
  fireEvent.click(button('Close node details'));
  await inspect();
  expect(button('Stop')).toBeDisabled();
  expect(button('Restart')).toBeDisabled();
  fireEvent.click(button('Stop'));
  expect(daemon.stopApp).not.toHaveBeenCalled();
  await act(async () => done());
  expect(daemon.restartApp).toHaveBeenCalledExactlyOnceWith({ name });
  fireEvent.click(button('Stop'));
  expect(await screen.findByRole('alert')).toHaveTextContent('stop declined');
  expect(daemon.list).toHaveBeenCalledTimes(2);
});

const graph = () => render(<ThemeProvider theme={createTheme()}>
  <MemoryRouter initialEntries={['/topology']}><TopologyPage /></MemoryRouter>
</ThemeProvider>);
const processRow = (generation: string, status = 'online') => ({
  name, generation, status, port: null, pid: 4, cpu: 0, memory: 0, uptime: 1, restarts: 0, instances: 1,
});
const node = () => document.querySelector('.react-flow__node-appNode');
const openMenu = async () => {
  await waitFor(() => expect(node()).toBeInTheDocument());
  fireEvent.contextMenu(node()!, { clientX: 50, clientY: 50 });
  await screen.findByRole('menu', { name: 'Node actions' });
};
const action = (label: string) => screen.getByRole('menuitem', { name: label });
const inspect = async () => {
  await openMenu();
  fireEvent.click(action('Inspect'));
};
const poll = () => act(async () => { await useTopologyStore.getState().fetchAll(); });

it('keeps Stop locked through the stale pre-command poll and one fresh reading', async () => {
  let stale!: () => void, fresh!: () => void;
  daemon.list.mockResolvedValueOnce([processRow('one')])
    .mockReturnValueOnce(new Promise(resolve => { stale = () => resolve([processRow('one')]); }))
    .mockReturnValueOnce(new Promise(resolve => { fresh = () => resolve([{ ...processRow('one', 'stopped'), pid: null }]); }));
  daemon.stopApp.mockResolvedValueOnce({ success: true });
  graph();
  await inspect();
  const { fetchAll, scope } = useTopologyStore.getState();
  const before = fetchAll();
  await act(async () => { fireEvent.click(button('Stop')); });
  const concurrent = fetchAll(scope, 'after-command');
  expect(daemon.list).toHaveBeenCalledTimes(2);
  expect(button('Restart')).toBeDisabled();
  await act(async () => { stale(); await before; });
  expect(daemon.list).toHaveBeenCalledTimes(3);
  expect(button('Stop')).toBeDisabled();
  expect(button('Restart')).toBeDisabled();
  const timer = fetchAll();
  await act(async () => { fresh(); await Promise.all([timer, concurrent]); });
  expect(button('Start')).toBeEnabled();
  expect(daemon.list).toHaveBeenCalledTimes(3);
});

it('keeps a late failure after the drawer closes and shows it only once when it reopens', async () => {
  let fail!: () => void;
  daemon.list.mockResolvedValue([processRow('one')]);
  daemon.stopApp.mockReturnValueOnce(new Promise(resolve => { fail = () => resolve({ success: false, error: 'stop declined' }); }));
  graph();
  await inspect();
  fireEvent.click(button('Stop'));
  fireEvent.click(button('Close node details'));
  await act(async () => fail());
  expect(screen.getByText(/stop declined/)).toBeVisible();
  await inspect();
  expect(screen.getByText(/stop declined/)).toBeVisible();
  fireEvent.click(screen.getByRole('tab', { name: 'Connections' }));
  expect(screen.getByText(/stop declined/)).toBeVisible();
  expect(daemon.list).toHaveBeenCalledTimes(1);
});

it('runs a right-click command against the latest generation and keeps its lost reply visible after the menu closes', async () => {
  daemon.list.mockResolvedValueOnce([processRow('one')]).mockResolvedValue([processRow('two')]);
  daemon.restartApp.mockRejectedValueOnce(Object.assign(Error('timed out'), { code: 'TIMEOUT' }));
  graph();
  await openMenu();
  await poll();
  fireEvent.click(action('Restart'));
  await screen.findByText(/Could not confirm restart/);
  expect(daemon.restartApp).toHaveBeenCalledExactlyOnceWith({ name });
  await openMenu();
  expect(action('Restart')).toHaveAttribute('aria-disabled', 'true');
  expect(action('Stop')).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(action('Stop'));
  expect(daemon.stopApp).not.toHaveBeenCalled();
  daemon.list.mockResolvedValue([processRow('three')]);
  await poll();
  expect(action('Restart')).not.toHaveAttribute('aria-disabled', 'true');
});

it('withdraws context actions on transition and respects grants on a degraded process', async () => {
  daemon.list.mockResolvedValue([processRow('one')]);
  graph();
  await openMenu();
  expect(action('Stop')).toBeVisible();
  daemon.list.mockResolvedValue([processRow('one', 'stopping')]);
  await poll();
  expect(screen.queryByRole('menuitem', { name: /^(Start|Restart|Stop)$/ })).toBeNull();
  denied.add('OmnitronDaemon.restartApp');
  daemon.list.mockResolvedValue([processRow('one', 'degraded')]);
  await poll();
  expect(screen.queryByRole('menuitem', { name: /^(Start|Restart)$/ })).toBeNull();
  daemon.stopApp.mockResolvedValueOnce({ success: false, error: 'stop declined' });
  fireEvent.click(action('Stop'));
  expect(await screen.findByText(/stop declined/)).toBeVisible();
});

it('retires the graph on exit and waits for a fresh reading when the same route reopens', async () => {
  daemon.list.mockResolvedValue([processRow('one')]);
  const first = graph();
  await openMenu();
  fireEvent.click(action('Inspect'));
  expect(button('Restart')).toBeEnabled();
  let finishOld!: () => void;
  daemon.list.mockReturnValueOnce(new Promise(resolve => { finishOld = () => resolve([processRow('one')]); }));
  const { scope, fetchAll } = useTopologyStore.getState();
  const pending = fetchAll();
  const waiting = fetchAll(scope, 'after-command');
  await Promise.resolve();
  first.unmount();
  let finish!: () => void;
  daemon.list.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve([processRow('two', 'stopped')]); }));
  graph();
  await act(async () => { finishOld(); await Promise.all([pending, waiting]); });
  expect(daemon.list).toHaveBeenCalledTimes(3);
  expect(node()).toBeNull();
  expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull();
  await act(async () => { await Promise.resolve(); finish(); });
  await openMenu();
  expect(action('Start')).toBeVisible();
});
