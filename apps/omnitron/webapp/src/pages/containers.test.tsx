// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { MemoryRouter } from 'react-router-dom';
import { useProjectStore } from 'src/stores/project.store';
import ContainersPage from './containers';

const api = vi.hoisted(() => ({
  listContainers: vi.fn(), startContainer: vi.fn(), stopContainer: vi.fn(), removeContainer: vi.fn(),
}));
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ can: () => true, snapshot: { userId: 'operator' } }),
}));
vi.mock('src/netron/client', () => ({ infra: api }));

const running = { name: 'server', image: 'demo', containerId: 'a'.repeat(64), status: 'running', supportsExpectedContainerId: true };
const exited = { ...running, status: 'exited' };
const theme = createTheme();
const page = () => render(<ThemeProvider theme={theme}>
  <MemoryRouter initialEntries={['/containers']}><ContainersPage /></MemoryRouter>
</ThemeProvider>);
const button = (name: string) => screen.getByRole('button', { name });
const stop = 'Stop container server';
const start = 'Start container server';
const remove = 'Remove container server';
const refresh = () => fireEvent.click(button('Refresh container inventory'));
const lost = Object.assign(Error('disconnected'), { code: 'ECONNRESET' });

beforeEach(() => {
  useProjectStore.getState().setInventoryReaders(null, null, 'operator');
  api.listContainers.mockResolvedValue([running]);
});
afterEach(() => {
  cleanup();
  useProjectStore.getState().setInventoryReaders(null, null);
  vi.resetAllMocks();
});

it('keeps a lost stop bound to the native ID across navigation and access polling', async () => {
  api.stopContainer.mockRejectedValueOnce(lost);
  const view = page();
  fireEvent.click(await screen.findByRole('button', { name: stop }));
  await screen.findByText(/Commands are paused/);
  view.unmount();
  const { setInventoryReaders } = useProjectStore.getState();
  setInventoryReaders(null, null, null, 'operator');
  setInventoryReaders(null, null, 'operator');
  page();
  await screen.findByText(/Commands are paused/);
  expect(button(stop)).toHaveProperty('disabled', true);
  expect(button(remove)).toHaveProperty('disabled', true);
  expect(button('Logs for server')).toHaveProperty('disabled', false);
  fireEvent.click(button(stop));
  expect(api.stopContainer).toHaveBeenCalledTimes(1);
  api.listContainers.mockResolvedValueOnce([exited, { ...running, name: 'duplicate' }]);
  await act(async () => refresh());
  expect(screen.getByText(/duplicate container IDs/)).toBeTruthy();
  await act(async () => refresh());
  expect(button(stop)).toHaveProperty('disabled', true);
  api.listContainers.mockResolvedValue([exited]);
  await act(async () => refresh());
  expect(button(start)).toHaveProperty('disabled', false);
  expect(screen.queryByText(/Commands are paused/)).toBeNull();
});

it('ignores a detached read, then retires the old request on confirmed replacement', async () => {
  let resolveRead!: (rows: typeof exited[]) => void;
  api.stopContainer.mockRejectedValueOnce(lost);
  const view = page();
  const command = await screen.findByRole('button', { name: stop });
  api.listContainers.mockReturnValueOnce(new Promise(resolve => { resolveRead = resolve; }));
  fireEvent.click(command);
  await screen.findByText(/Commands are paused/);
  view.unmount();
  page();
  await screen.findByText(/Commands are paused/);
  await act(async () => resolveRead([exited]));
  expect(button(stop)).toHaveProperty('disabled', true);
  api.listContainers.mockResolvedValueOnce([{ ...running, containerId: 'b'.repeat(64) }]);
  await act(async () => refresh());
  expect(button(stop)).toHaveProperty('disabled', false);
  expect(useProjectStore.getState().containerOperations.size).toBe(0);
});

it('keeps a malformed stop receipt unresolved through failed reads and releases on dead', async () => {
  api.stopContainer.mockResolvedValueOnce({});
  page();
  const command = await screen.findByRole('button', { name: stop });
  api.listContainers.mockRejectedValueOnce(Error('runtime unavailable'));
  fireEvent.click(command);
  await screen.findByText(/Showing the last available containers/);
  await act(async () => refresh());
  expect(button(stop)).toHaveProperty('disabled', true);
  api.listContainers.mockResolvedValueOnce([{ ...running, status: 'dead' }]);
  await act(async () => refresh());
  expect(button(remove)).toHaveProperty('disabled', false);
  expect(useProjectStore.getState().containerOperations.size).toBe(0);
});

it('ignores a read already underway at the start timeout and waits for fresh running', async () => {
  let resolveRead!: (rows: typeof running[]) => void;
  let rejectStart!: (error: Error) => void;
  api.listContainers.mockResolvedValue([exited]);
  api.startContainer.mockReturnValueOnce(new Promise((_, fail) => { rejectStart = fail; }));
  page();
  fireEvent.click(await screen.findByRole('button', { name: start }));
  api.listContainers.mockReturnValueOnce(new Promise(resolve => { resolveRead = resolve; }));
  refresh();
  await act(async () => rejectStart(Object.assign(Error('timeout'), { code: 'TIMEOUT' })));
  await act(async () => resolveRead([running]));
  expect(button(start)).toHaveProperty('disabled', true);
  expect(api.startContainer).toHaveBeenCalledTimes(1);
  api.listContainers.mockResolvedValue([running]);
  await act(async () => refresh());
  expect(button(stop)).toHaveProperty('disabled', false);
});

it('requires an authoritative absence after a lost remove reply', async () => {
  api.removeContainer.mockRejectedValueOnce(lost);
  page();
  fireEvent.click(await screen.findByRole('button', { name: remove }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
  await screen.findByText(/Commands are paused/);
  expect(await screen.findByRole('button', { name: remove })).toHaveProperty('disabled', true);
  api.listContainers.mockResolvedValueOnce([{ ...running, containerId: undefined }]);
  await act(async () => refresh());
  await act(async () => refresh());
  expect(button(remove)).toHaveProperty('disabled', true);
  api.listContainers.mockResolvedValue([]);
  await act(async () => refresh());
  expect(useProjectStore.getState().containerOperations.size).toBe(0);
  expect(api.removeContainer).toHaveBeenCalledTimes(1);
});

it('does not let a late reply from another user release or lock the new request', async () => {
  let first!: () => void, second!: () => void;
  api.stopContainer.mockReturnValueOnce(new Promise((_, reject) => { first = () => reject(lost); }))
    .mockReturnValueOnce(new Promise(resolve => { second = () => resolve({ success: false }); }));
  const view = page();
  fireEvent.click(await screen.findByRole('button', { name: stop }));
  view.unmount();
  useProjectStore.getState().setInventoryReaders(null, null, 'other');
  page();
  fireEvent.click(await screen.findByRole('button', { name: stop }));
  await act(async () => first());
  expect(button(stop)).toHaveProperty('disabled', true);
  expect(useProjectStore.getState().containerOperations.get(running.containerId)?.state).toBe('pending');
  await act(async () => second());
  expect(button(stop)).toHaveProperty('disabled', false);
  expect(screen.getByText(/Stopping server was not confirmed/)).toBeTruthy();
});
