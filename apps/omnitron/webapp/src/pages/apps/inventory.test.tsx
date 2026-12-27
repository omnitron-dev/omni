// @vitest-environment happy-dom

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { ApplicationTrailProvider, useApplicationTrail } from 'src/components/application-trail';
import { useRealtimeStore } from 'src/stores/realtime.store';
import AppsListPage from './index';

const api = vi.hoisted(() => ({
  list: vi.fn(), restart: vi.fn(), denied: new Set<string>(), userId: 'operator',
}));
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ can: (key: string) => !api.denied.has(key), snapshot: { userId: api.userId } }),
}));
vi.mock('src/netron/client', () => ({
  project: { getProjectApps: api.list }, daemon: { restartApp: api.restart },
}));

const local = {
  name: 'api', stack: 'research', handleKey: 'archive/local/api', stackType: 'local',
  status: 'online', health: 'unhealthy', pid: 4521, instances: 1, cpu: 0, memory: 0, uptime: 120, restarts: 0,
};
const remote = {
  ...local, stack: 'edge', stackType: 'remote', handleKey: '', status: 'stopped', health: undefined, pid: null,
};
const theme = createTheme();
function page(search = '') {
  return <ThemeProvider theme={theme}>
    <MemoryRouter initialEntries={['/projects/sample/apps' + search]}><AppsListPage /></MemoryRouter>
  </ThemeProvider>;
}

const button = (name: string) => screen.getByRole('button', { name });
const refresh = () => fireEvent.click(button('Refresh applications'));
const event = { name: local.handleKey, pid: local.pid, status: 'online', timestamp: 1 };

beforeEach(() => {
  useRealtimeStore.setState({ initialize: () => () => undefined, connected: true, appEvents: [event], lastEvent: null });
  api.list.mockReset().mockResolvedValue([local, remote]);
  api.restart.mockReset();
  api.denied.clear();
  api.userId = 'operator';
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('distinguishes a slow first reading, a failed read, retained observations and revoked access', async () => {
  let reject!: (error: Error) => void;
  api.list.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  render(page());
  expect(screen.getByText(/Loading application inventory/)).toBeVisible();
  await act(async () => reject(new Error('Unavailable')));
  expect(screen.queryByText(/No applications reported/)).toBeNull();
  fireEvent.click(button('Retry'));
  expect(await screen.findByRole('button', { name: 'Restart archive/local/api' })).toBeEnabled();
  api.list.mockRejectedValueOnce(new Error(''));
  refresh();
  await screen.findByText(/Showing the last application inventory/);
  const restart = button('Restart archive/local/api');
  expect(restart).toBeDisabled();
  fireEvent.click(restart);
  expect(api.restart).not.toHaveBeenCalled();
  api.list.mockRejectedValueOnce(Object.assign(new Error('Access lost'), { status: 403 }));
  fireEvent.click(button('Retry'));
  await screen.findByText(/Access lost/);
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByText(local.handleKey)).toBeNull();
});

it('does not retain inventory across identities, and never fetches without a read grant', async () => {
  api.denied.add('OmnitronProject.getProjectApps');
  const view = render(page());
  expect(api.list).not.toHaveBeenCalled();
  api.denied.clear();
  view.rerender(page());
  await screen.findByText(local.handleKey);
  api.userId = 'observer';
  api.list.mockResolvedValueOnce([]);
  view.rerender(page());
  expect(screen.queryByText(local.handleKey)).toBeNull();
  await screen.findByText('No applications reported');
  expect(screen.getByRole('link', { name: 'Inspect stacks' })).toHaveAttribute('href', '/projects/sample/stacks');
});

it('only links directly to the logs of an unhealthy local deployment with both read grants', async () => {
  api.list.mockResolvedValueOnce([local, { ...remote, health: 'unhealthy' },
    { ...local, name: 'unresolved', handleKey: 'unresolved' }, { ...local, name: 'ok', handleKey: 'archive/local/ok', health: 'healthy' }]);
  const view = render(page());
  const logs = await screen.findByRole('link', { name: 'Open logs' });
  expect(logs).toHaveAttribute('href', '/projects/sample/apps/research/api?tab=logs');
  expect(logs).toHaveAttribute('aria-description', local.handleKey);
  for (const permission of ['OmnitronDaemon.getApp', 'OmnitronLogs.streamLogs']) {
    api.denied.add(permission);
    view.rerender(page());
    expect(screen.queryByRole('link', { name: 'Open logs' })).toBeNull();
    api.denied.clear();
  }
});

function Destination() {
  const { visit } = useApplicationTrail();
  const navigate = useNavigate();
  return <button onClick={() => navigate(-1)}>{visit ? 'Return to list' : 'No saved visit'}</button>;
}

function directory() {
  return <ThemeProvider theme={theme}>
    <MemoryRouter initialEntries={['/projects/sample/apps']}>
      <ApplicationTrailProvider>
        <Routes>
          <Route path="/projects/sample/apps" element={<AppsListPage />} />
          <Route path="/projects/sample/apps/:stack/:name" element={<Destination />} />
        </Routes>
      </ApplicationTrailProvider>
    </MemoryRouter>
  </ThemeProvider>;
}

it.each(['identity', 'OmnitronProject.getProjectApps', 'OmnitronDaemon.getApp'])(
  'discards the previous search when %s changes, even after access returns', async permission => {
    const view = render(directory());
    const input = await screen.findByLabelText('Search applications');
    fireEvent.change(input, { target: { value: 'archive' } });
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    expect(input).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByRole('button', { name: 'Return to list' });
    if (permission === 'identity') api.userId = 'observer';
    else api.denied.add(permission);
    view.rerender(directory());
    expect(button('No saved visit')).toBeVisible();
    api.userId = 'operator';
    api.denied.clear();
    view.rerender(directory());
    fireEvent.click(button('No saved visit'));
    expect(await screen.findByLabelText('Search applications')).toHaveValue('');
  }
);

it('offers a route back from a stack with no observations', async () => {
  render(page('?stack=empty'));
  expect(await screen.findByRole('link', { name: 'View all applications' })).toHaveAttribute('href', '/projects/sample/apps');
});

it('never offers commands for uncertain or changing processes, unqualified handles or a remote deployment', async () => {
  api.list.mockResolvedValueOnce([
    ...['starting', 'stopping', 'unknown'].map((status, index) => ({
      ...local, status, stack: 'zone-' + index, handleKey: 'sample/zone-' + index + '/api',
    })),
    { ...local, handleKey: 'api' },
    { ...remote, status: 'online', handleKey: local.handleKey },
  ]);
  render(page());
  const table = await screen.findByRole('table');
  expect(within(table).queryByRole('button')).toBeNull();
  expect(within(table).queryByText('Actions')).toBeNull();
  expect(within(table).getByText('unknown')).toBeVisible();
});

it('combines health, process, handle and PID filters locally and keeps the exact imported command target', async () => {
  render(page());
  const input = await screen.findByLabelText('Search applications');
  fireEvent.change(input, { target: { value: '  ARCHIVE/local   4521 ' } });
  fireEvent.click(button('Needs attention (1)'));
  expect(screen.getByText('Showing 1 of 2 applications')).toBeVisible();
  expect(screen.getByRole('link', { name: 'api' })).toHaveAttribute('href', '/projects/sample/apps/research/api');
  expect(screen.getByText('0.0%')).toBeVisible();
  expect(screen.getByText('0 B')).toBeVisible();
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(input).toHaveValue('');
  expect(input).toHaveFocus();
  expect(button('Needs attention (1)')).toHaveAttribute('aria-pressed', 'true');
  fireEvent.change(screen.getByLabelText('Process status'), { target: { value: 'stopped' } });
  expect(screen.getByText('No matching applications need attention.')).toBeVisible();
  fireEvent.click(button('Clear filters'));
  expect(input).toHaveFocus();
  expect(screen.getByText('Showing 2 of 2 applications')).toBeVisible();
  expect(api.list).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.click(button('Restart archive/local/api')); });
  expect(api.restart).toHaveBeenCalledExactlyOnceWith({ name: local.handleKey });
});

it('keeps a remote row keyboard-readable without a route, commands or placeholder resources', async () => {
  api.denied.add('OmnitronProject.listStacks');
  render(page());
  const table = await screen.findByRole('region', { name: 'Applications' });
  const row = screen.getByRole('cell', { name: 'edge · remote' }).closest('tr')!;
  expect(within(row).queryByRole('link')).toBeNull();
  expect(within(row).queryByRole('button')).toBeNull();
  expect(within(row).queryByText('0 B')).toBeNull();
  table.focus();
  fireEvent.keyDown(table, { key: 'End' });
  expect(row).toHaveFocus();
});

it('keeps stack navigation, process identity and local controls in two columns on a phone', async () => {
  const match = window.matchMedia.bind(window);
  vi.spyOn(window, 'matchMedia').mockImplementation(query => match(query.includes('max-width: 799px') ? 'all' : query));
  render(page());
  await screen.findByRole('table');
  expect(screen.getAllByRole('columnheader')).toHaveLength(2);
  expect(screen.getByRole('link', { name: 'Open stack edge for api' })).toHaveAttribute('href', '/projects/sample/stacks/edge');
  expect(screen.getByText('PID 4521')).toBeVisible();
  expect(button('Restart archive/local/api')).toBeEnabled();
});

it('skips event history, unrelated pushes and hidden tabs, refreshing once on return', async () => {
  const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  render(page());
  await screen.findByText(local.handleKey);
  await act(async () => useRealtimeStore.setState({ lastEvent: { channel: 'metrics.collected', timestamp: 1, data: {} } }));
  expect(api.list).toHaveBeenCalledTimes(1);
  await act(async () => useRealtimeStore.setState({ appEvents: [{ ...event, timestamp: 2 }] }));
  expect(api.list).toHaveBeenCalledTimes(2);
  visible.mockReturnValue('hidden');
  fireEvent(document, new Event('visibilitychange'));
  await act(async () => useRealtimeStore.setState({ appEvents: [{ ...event, timestamp: 3 }] }));
  expect(api.list).toHaveBeenCalledTimes(2);
  visible.mockReturnValue('visible');
  await act(async () => { fireEvent(document, new Event('visibilitychange')); });
  expect(api.list).toHaveBeenCalledTimes(3);
});

it('returns to the last valid page when a new observation shrinks the inventory', async () => {
  api.list.mockResolvedValueOnce(Array.from({ length: 31 }, (_, i) => ({ ...remote, name: 'worker-' + i })));
  render(page());
  fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
  expect(screen.getByText('worker-30')).toBeVisible();
  expect(screen.queryByText('worker-0')).toBeNull();
  refresh();
  await screen.findByText(local.handleKey);
  expect(screen.queryByRole('navigation', { name: 'Application pages' })).toBeNull();
});
