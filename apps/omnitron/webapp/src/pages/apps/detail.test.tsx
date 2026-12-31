// @vitest-environment happy-dom

import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ProcessInfoDto } from '@omnitron-dev/omnitron/dto/services';
import AppDetailPage from './detail';

const api = vi.hoisted(() => ({
  grants: new Set<string>(), getApp: vi.fn(), inspect: vi.fn(), restartApp: vi.fn(), stopApp: vi.fn(), streamLogs: vi.fn(),
}));
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ can: (key: string) => api.grants.has(key), snapshot: { userId: 'operator' } }),
  Can: ({ permission, children }: { permission: string; children: ReactNode }) => api.grants.has(permission) ? children : null,
}));
vi.mock('src/netron/client', () => ({ daemon: api, logs: { streamLogs: api.streamLogs } }));
vi.mock('react-apexcharts', () => ({ default: () => null }));

const http = {
  name: 'http', type: 'server', pid: 10, status: 'online', instances: 1, declaredInstances: 1,
  cpu: 0, memory: 0, uptime: 5_000, restarts: 0,
} as const;
const app: ProcessInfoDto = {
  name: 'archive/local/api', generation: 'first', workspace: { project: 'sample', stack: 'preview' },
  status: 'online', mode: 'bootstrap', pid: 10, port: null, critical: false,
  cpu: 1, memory: 2048, uptime: 15_000, restarts: 0, instances: 1,
  processes: [
    http,
    { ...http, name: 'images', type: 'worker', instances: 2, declaredInstances: 4, pid: 11, memory: 2048, restarts: null },
    { ...http, name: 'stats', type: 'worker', instances: 3, declaredInstances: 2, pid: 22, restarts: null },
    { ...http, name: 'events', type: 'worker', instances: 0, status: 'crashed', pid: 33, restarts: 2 },
  ],
};
const pool = {
  name: 'images', declaredInstances: 4, rss: 2048, workers: [
    { pid: 11, processId: 'image-a', uptimeSeconds: 5 },
    { pid: null, processId: 'image-b' },
  ],
};
const inspection = { name: app.name, pid: app.pid, status: app.status, pools: [pool], children: [] };
const theme = createTheme();
it('does not infer recovery from a later stable response without owner history', async () => {
  const time = Date.now();
  api.getApp.mockResolvedValueOnce({ ...app, watch: {
    state: 'failed', observedAt: time - 1000, definitionRevision: 3, attempt: 5, accepted: 4,
  } }).mockResolvedValue({ ...app, generation: 'second', watch: {
    state: 'stable', observedAt: time, definitionRevision: 0, attempt: 6, accepted: 6,
  } });
  render(view());
  const details = within(await screen.findByRole('region', { name: 'Source updates' }));
  expect(details.getByText(/Update failed/)).toHaveTextContent('attempt 5 · accepted 4');
  expect(details.getByText(/still online/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh application' }));
  expect(await details.findByText(/Watch stable/)).toBeVisible();
  expect(details.queryByText(/still online/)).toBeNull();
  expect(details.queryByText(/recovered/)).toBeNull();
});

it('shows a missed failure and its first accepted recovery on return without an extra request', async () => {
  const now = Date.now();
  const failed = { reason: 'syntax', file: 'src/worker.ts', line: 42, generation: 'first', definitionRevision: 3,
    attempt: 5, at: now - 2000 } as const;
  const recovered = { generation: 'second', definitionRevision: 0, attempt: 6, at: now - 1000 };
  api.getApp.mockResolvedValueOnce({ ...app, watch: {
    state: 'failed', observedAt: now - 1000, definitionRevision: 3, attempt: 5, accepted: 4, incident: { failed },
  } }).mockResolvedValue({ ...app, generation: 'third', watch: {
    state: 'stable', observedAt: now, definitionRevision: 0, attempt: 9, accepted: 9, incident: { failed, recovered },
  } });
  const first = render(view());
  expect(await screen.findByText('src/worker.ts:42')).toBeVisible();
  expect(screen.getByText(/Last failure/)).toHaveTextContent('Syntax error');
  first.unmount();
  render(view());
  const details = within(await screen.findByRole('region', { name: 'Source updates' }));
  expect(details.getByText(/Watch stable/)).toHaveTextContent('9/9');
  const prior = details.getByText(/recovered on attempt 6/).closest('details');
  expect(prior).not.toHaveAttribute('open');
  fireEvent.click(details.getByText(/recovered on attempt 6/));
  expect(prior).toHaveTextContent('Syntax error · src/worker.ts:42');
  expect(prior).toHaveTextContent('generation first · definition 3');
  expect(prior).toHaveTextContent('First accepted recovery · Attempt 6 · generation second');
  expect(api.getApp).toHaveBeenCalledTimes(2);
  expect(api.inspect).not.toHaveBeenCalled();
});

it('labels old build observations and never infers availability from them', async () => {
  api.getApp.mockResolvedValue({ ...app, watch: {
    state: 'failed', observedAt: Date.now() - 45_000, definitionRevision: 3, attempt: 5, accepted: 4,
  } });
  render(view());
  expect(await screen.findByText(/out of date/)).toBeVisible();
  expect(screen.queryByText(/still online/)).toBeNull();
});

function view() {
  return <ThemeProvider theme={theme}>
    <MemoryRouter initialEntries={['/projects/sample/apps/preview/api']}>
      <Routes><Route path="/projects/:project/apps/:stack/:name" element={<AppDetailPage />} /></Routes>
    </MemoryRouter>
  </ThemeProvider>;
}

beforeEach(() => {
  api.grants.clear();
  api.grants.add('OmnitronDaemon.getApp');
  api.getApp.mockReset().mockResolvedValue(app);
  api.inspect.mockReset().mockResolvedValue(inspection);
  api.restartApp.mockReset();
  api.stopApp.mockReset();
  api.streamLogs.mockReset().mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('filters failed and off-target processes without confusing online state with the declared count', async () => {
  render(view());
  const table = within(await screen.findByRole('table', { name: 'Processes' }));
  expect(table.getAllByRole('columnheader')).toHaveLength(4);
  expect(table.getByRole('row', { name: /http/ })).toHaveTextContent('0.0%');
  const under = table.getByRole('row', { name: /images/ });
  expect(under).toHaveTextContent('online');
  expect(under).toHaveTextContent('2 / 4 instances');
  expect(under).toHaveTextContent('Below target');
  expect(under).toHaveTextContent('Restarts —');
  expect(table.getByRole('row', { name: /stats/ })).toHaveTextContent('Above target');
  const crashed = table.getByRole('row', { name: /events/ });
  expect(crashed).toHaveTextContent('Last PID 33');
  expect(crashed).toHaveTextContent('Restarts 2');
  expect(crashed).not.toHaveTextContent(/0 B|0.0%|5s/);
  const filter = screen.getByRole('button', { name: 'Needs attention (3)' });
  fireEvent.click(filter);
  expect(filter).toHaveAttribute('aria-pressed', 'true');
  expect(table.queryByRole('row', { name: /http/ })).toBeNull();
  expect(api.getApp).toHaveBeenCalledTimes(1);
  expect(api.inspect).not.toHaveBeenCalled();
});

it('keeps topology readings and keyboard row navigation in two columns on narrow displays', async () => {
  const match = window.matchMedia.bind(window);
  vi.spyOn(window, 'matchMedia').mockImplementation(query => match(query.includes('max-width: 799px') ? 'all' : query));
  render(view());
  const viewport = await screen.findByRole('region', { name: 'Process topology' });
  expect(within(viewport).getAllByRole('columnheader')).toHaveLength(2);
  const worker = within(viewport).getByRole('row', { name: /images/ });
  expect(worker).toHaveTextContent('PID 11');
  expect(worker).toHaveTextContent('Up 5s');
  expect(worker).toHaveTextContent('2 KiB');
  viewport.focus();
  fireEvent.keyDown(viewport, { key: 'Home' });
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
  expect(worker).toHaveFocus();
  fireEvent.keyDown(worker, { key: 'Escape' });
  expect(viewport).toHaveFocus();
});

it('reveals worker observations on demand and withdraws them when inspection access is lost', async () => {
  api.grants.add('OmnitronDaemon.inspect');
  const user = userEvent.setup();
  const page = render(view());
  const header = await screen.findByRole('button', { name: 'images · 2 reported / 4 declared' });
  expect(screen.queryByText('image-a')).toBeNull();
  header.focus();
  await user.keyboard('{Enter}');
  expect(header).toHaveAttribute('aria-expanded', 'true');
  const table = within(await screen.findByRole('table', { name: 'Workers in images' }));
  expect(table.getByRole('row', { name: /image-a/ })).toHaveTextContent('5s');
  expect(table.getByRole('row', { name: /image-b/ })).toHaveTextContent('PID —');
  expect(table.getByRole('row', { name: /image-b/ })).not.toHaveTextContent('5s');
  expect(screen.getByText('Pool RSS · 2 KiB')).toBeVisible();
  expect(api.inspect).toHaveBeenCalledExactlyOnceWith({ name: app.name });
  api.grants.delete('OmnitronDaemon.inspect');
  page.rerender(view());
  expect(screen.queryByText('image-a')).toBeNull();
  expect(screen.queryByText('Worker pools')).toBeNull();
  expect(screen.getByRole('table', { name: 'Processes' })).toBeVisible();
});

it('discards a delayed worker inspection when the launch changes but the PID is reused', async () => {
  api.grants.add('OmnitronDaemon.inspect');
  let release!: (data: typeof inspection) => void;
  api.inspect.mockReturnValueOnce(new Promise(resolve => { release = resolve; }))
    .mockResolvedValue({ ...inspection, pools: [{ ...pool, name: 'current' }] });
  api.getApp.mockResolvedValueOnce(app).mockResolvedValue({ ...app, generation: 'second' });
  render(view());
  await screen.findByText('first');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh application' }));
  await screen.findByRole('button', { name: /current · 2 reported/ });
  await act(async () => release(inspection));
  expect(screen.queryByRole('button', { name: /images · 2 reported/ })).toBeNull();
});

it('narrows a large pool by PID or process ID without another inspection', async () => {
  api.grants.add('OmnitronDaemon.inspect');
  const workers = Array.from({ length: 24 }, (_, index) => ({
    processId: 'image-' + index, pid: 700 + index, uptimeSeconds: index,
  }));
  api.inspect.mockResolvedValue({ ...inspection, pools: [{ ...pool, declaredInstances: 24, workers }] });
  render(view());
  fireEvent.click(await screen.findByRole('button', { name: /images · 24 reported/ }));
  const field = await screen.findByLabelText('Filter workers in images');
  fireEvent.change(field, { target: { value: '709' } });
  expect(screen.getByText('image-9')).toBeVisible();
  expect(screen.queryByText('image-10')).toBeNull();
  fireEvent.change(field, { target: { value: 'invalid' } });
  expect(screen.getByText('No workers match this filter.')).toBeVisible();
  fireEvent.change(field, { target: { value: 'IMAGE-22' } });
  expect(screen.getByText('PID 722')).toBeVisible();
  expect(api.inspect).toHaveBeenCalledTimes(1);
});

it('rejects diagnostics for another process and clears all readings when application access is revoked', async () => {
  api.grants.add('OmnitronDaemon.inspect');
  api.inspect.mockResolvedValue({ ...inspection, pid: 999 });
  const page = render(view());
  await screen.findByText(/reply did not match the current process/);
  expect(screen.queryByText('Worker pools')).toBeNull();
  api.grants.delete('OmnitronDaemon.getApp');
  page.rerender(view());
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByText(app.name)).toBeNull();
  expect(api.getApp).toHaveBeenCalledTimes(1);
  expect(api.inspect).toHaveBeenCalledTimes(1);
});

it('opens scoped logs from an unexpected exit and leaves stopped resource readings unavailable', async () => {
  api.grants.add('OmnitronDaemon.inspect').add('OmnitronLogs.streamLogs');
  api.getApp.mockResolvedValue({ ...app, pid: null, status: 'crashed', processes: [], restarts: 5, cpu: 0, memory: 0 });
  api.inspect.mockResolvedValue({
    ...inspection, pid: null, status: 'crashed', pools: [],
    lastExit: { atIso: '2026-01-18T09:00:00Z', expected: false, code: 3, signal: null, stderrTail: [] },
  });
  render(view());
  await screen.findByText(/Unexpected exit/);
  const readings = screen.getByLabelText('Application readings');
  expect(readings).not.toHaveTextContent(/0.0%|0 B|15s/);
  expect(readings).toHaveTextContent('Restarts5');
  expect(api.streamLogs).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'View logs' }));
  await screen.findByText(/No log entries from this application/);
  expect(screen.getByRole('tab', { name: 'Logs' })).toHaveFocus();
  expect(api.streamLogs).toHaveBeenCalledExactlyOnceWith({ app: app.name, tail: 200 });
});

it('rechecks a lost restart reply once without a replay and hides commands during transitions', async () => {
  api.grants.add('OmnitronDaemon.restartApp').add('OmnitronDaemon.stopApp');
  api.getApp.mockResolvedValueOnce(app).mockResolvedValue({ ...app, status: 'starting', processes: [] });
  api.restartApp.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'TIMEOUT' }));
  render(view());
  fireEvent.click(await screen.findByRole('button', { name: 'Restart' }));
  await screen.findByText('starting');
  expect(screen.getByText(/Could not confirm restart for archive\/local\/api/)).toBeVisible();
  expect(screen.queryByRole('button', { name: /^(Stop|Restart|Start)$/ })).toBeNull();
  expect(api.restartApp).toHaveBeenCalledExactlyOnceWith({ name: app.name });
  expect(api.getApp).toHaveBeenCalledTimes(2);
});
