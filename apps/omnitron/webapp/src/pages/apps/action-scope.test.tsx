// @vitest-environment happy-dom

import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { useRealtimeStore } from 'src/stores/realtime.store';
import AppsListPage from './index';

const { list, stop } = vi.hoisted(() => ({ list: vi.fn(), stop: vi.fn() }));
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ can: () => true }),
  Can: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('src/netron/client', () => ({
  daemon: { stopApp: stop },
  project: { getProjectApps: list },
}));

const theme = createTheme();
const original = '/projects/sample/apps?stack=dev';

function Address() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}

it.each([
  ['/projects/sample/apps?stack=test', 'runtime/test/main'],
  ['/projects/other/apps?stack=dev', 'runtime/dev/main'],
])('keeps a delayed stop failure out of %s without unlocking the same runtime', async (target, handle) => {
  useRealtimeStore.setState({ initialize: () => () => undefined, connected: true, lastEvent: null });
  list.mockResolvedValue(['dev', 'test'].map(stack => ({
    stack, stackType: 'local', name: 'main', handleKey: `runtime/${stack}/main`, status: 'online',
    instances: 1, pid: 42, cpu: 1, memory: 0, uptime: 0, restarts: 0, port: null,
  })));
  let reply!: (result: { success: boolean; error: string }) => void;
  stop.mockReset().mockReturnValueOnce(new Promise(resolve => { reply = resolve; }));
  render(
    <ThemeProvider theme={theme}>
      <MemoryRouter initialEntries={[original]}>
        <Address />
        <Link to={target}>Switch workspace</Link>
        <Link to={original}>Original workspace</Link>
        <AppsListPage />
      </MemoryRouter>
    </ThemeProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Stop runtime/dev/main' }));
  fireEvent.click(screen.getByText('Switch workspace'));
  await screen.findByText(target);
  const next = await screen.findByRole('button', { name: `Stop ${handle}` });
  if (handle === 'runtime/dev/main') expect(next).toBeDisabled();
  else expect(next).toBeEnabled();
  await act(async () => { reply({ success: false, error: 'original workspace refusal' }); });
  expect(screen.queryByText(/original workspace refusal/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('Original workspace'));
  expect(await screen.findByText(/original workspace refusal/)).toBeVisible();
  fireEvent.click(screen.getByText('Switch workspace'));
  await screen.findByText(target);
  await screen.findByRole('button', { name: `Stop ${handle}` });
  expect(screen.queryByText(/original workspace refusal/)).not.toBeInTheDocument();
  expect(stop).toHaveBeenCalledExactlyOnceWith({ name: 'runtime/dev/main' });
});
