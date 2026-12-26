// @vitest-environment happy-dom

import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { MemoryRouter } from 'react-router-dom';
import { useRealtimeStore } from 'src/stores/realtime.store';
import AppsListPage from './index';

const { list, start, restart, stop } = vi.hoisted(() => ({
  list: vi.fn(), start: vi.fn(), restart: vi.fn(), stop: vi.fn(),
}));

vi.mock('src/auth/access', () => ({
  useAccess: () => ({ can: () => true }),
  Can: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('src/netron/client', () => ({
  daemon: { startApp: start, restartApp: restart, stopApp: stop },
  project: { getProjectApps: list },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

const app = (stack: string, status = 'online') => ({
  name: 'main', stack, status, handleKey: `sample/${stack}/main`, stackType: 'local',
  pid: status === 'online' ? 42 : null, instances: 1, cpu: 1, memory: 0, uptime: 0, restarts: 0, port: null,
});

const theme = createTheme();
const button = (name: string) => screen.getByRole('button', { name });
const show = () => render(
  <ThemeProvider theme={theme}>
    <MemoryRouter initialEntries={['/projects/sample/apps']}><AppsListPage /></MemoryRouter>
  </ThemeProvider>
);

beforeEach(() => {
  useRealtimeStore.setState({ initialize: () => () => undefined, connected: true, lastEvent: null });
  list.mockReset().mockResolvedValue([app('dev'), app('test')]);
  restart.mockReset();
  stop.mockReset();
  start.mockReset();
});

describe('Application commands by deployment handle', () => {
  it.each(['dev', 'test'])('holds each row until its own result when %s answers first', async first => {
    const a = deferred<unknown>();
    const b = deferred<unknown>();
    restart.mockReturnValueOnce(a.promise);
    stop.mockReturnValueOnce(b.promise);
    show();
    const dev = 'Restart sample/dev/main';
    const test = 'Stop sample/test/main';
    fireEvent.click(await screen.findByRole('button', { name: dev }));
    expect(button(test)).toBeEnabled();
    fireEvent.click(button(test));
    expect(button(dev)).toBeDisabled();
    expect(button('Stop sample/dev/main')).toBeDisabled();
    expect(button(test)).toBeDisabled();
    fireEvent.click(button(dev));
    const [early, late] = first === 'dev' ? [a, b] : [b, a];
    await act(async () => { early.resolve({ success: true }); });
    expect(button(first === 'dev' ? dev : test)).toBeEnabled();
    expect(button(first === 'dev' ? test : dev)).toBeDisabled();
    await act(async () => { late.resolve({ success: true }); });
    expect(button(dev)).toBeEnabled();
    expect(button(test)).toBeEnabled();
    expect(restart).toHaveBeenCalledExactlyOnceWith({ name: 'sample/dev/main' });
    expect(stop).toHaveBeenCalledExactlyOnceWith({ name: 'sample/test/main' });
  });

  it('rechecks the inventory after a lost start reply without replaying the command', async () => {
    const check = deferred<ReturnType<typeof app>[]>();
    list.mockResolvedValueOnce([app('dev', 'stopped')]).mockReturnValueOnce(check.promise);
    start.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'TIMEOUT' }));
    show();
    const name = 'Start sample/dev/main';
    fireEvent.click(await screen.findByRole('button', { name }));
    await screen.findByText(/Could not confirm start for sample\/dev\/main/);
    expect(button(name)).toBeDisabled();
    await act(async () => { check.resolve([app('dev')]); });
    await waitFor(() => expect(button('Restart sample/dev/main')).toBeEnabled());
    expect(start).toHaveBeenCalledExactlyOnceWith({ name: 'sample/dev/main' });
    expect(screen.queryByText(/Failed to start/)).not.toBeInTheDocument();
  });

  it('keeps independent failures visible until that deployment is retried or dismissed', async () => {
    stop.mockResolvedValueOnce({ success: false, error: 'owner refused stop' });
    restart.mockRejectedValueOnce(new Error('owner refused restart'));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Stop sample/dev/main' }));
    await screen.findByText(/owner refused stop/);
    fireEvent.click(button('Restart sample/test/main'));
    await screen.findByText(/owner refused restart/);
    expect(screen.getByText(/owner refused stop/)).toBeVisible();
  });
});
