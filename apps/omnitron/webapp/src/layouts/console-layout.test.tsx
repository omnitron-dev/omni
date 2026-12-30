// @vitest-environment happy-dom
import { lazy, type ReactNode } from 'react';
import { Link, MemoryRouter, Route, Routes, useParams } from 'react-router-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConsoleLayout } from './console-layout';
import { reportCrash } from 'src/utils/report-crash';

// Keep the real router, update notice, layout and error boundaries. No daemon
// or terminal connections are needed to observe the lifetime of both panes.
vi.mock('@omnitron-dev/prism/layouts', () => ({
  DashboardLayout: ({ children, headerSlots }: { children: ReactNode; headerSlots: { bottomArea: ReactNode } }) =>
    <>{headerSlots.bottomArea}{children}</>,
}));
vi.mock('src/components/console-keyboard', () => ({
  ConsoleKeyboard: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('src/components/daemon-offline-banner', () => ({ DaemonOfflineBanner: () => null }));
vi.mock('src/hooks/use-alert-notifications', () => ({ useAlertNotifications: () => undefined }));
vi.mock('src/utils/report-crash', () => ({ reportCrash: vi.fn() }));
vi.mock('src/auth/access', () => {
  const allow = ({ children }: { children: ReactNode }) => children;
  return { useAccess: () => ({ can: () => true }), PageAccess: allow, AccessBoundary: allow };
});
vi.mock('src/pages/files', () => ({ default: () => <input aria-label="Draft" /> }));
vi.mock('src/pages/terminal', () => ({ default: () => <input aria-label="Terminal" /> }));

afterEach(cleanup);

it('keeps a healthy route mounted when only its parameter changes', async () => {
  function Editor() {
    const { tab } = useParams();
    return <input aria-label={tab} />;
  }
  render(
    <MemoryRouter initialEntries={['/editor/first']}>
      <Link to="/editor/next">Next</Link>
      <Routes>
        <Route element={<ConsoleLayout />}>
          <Route path="/editor/:tab" element={<Editor />} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'first' });
  fireEvent.change(input, { target: { value: 'draft' } });
  fireEvent.click(screen.getByRole('link', { name: 'Next' }));
  expect(await screen.findByRole('textbox', { name: 'next' })).toBe(input);
  expect(input.value).toBe('draft');
});

it('preserves a draft while showing a missing destination, without loading a replacement page', async () => {
  render(
    <MemoryRouter initialEntries={['/files']}>
      <Link to="/files">Files</Link>
      <Link to="/retired">Retired</Link>
      <Routes>
        <Route element={<ConsoleLayout />}>
          <Route path="/files" element={null} />
          <Route path="*" element={null} />
        </Route>
      </Routes>
    </MemoryRouter>
  );
  const draft = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Draft' });
  fireEvent.change(draft, { target: { value: 'unsaved' } });
  fireEvent.click(screen.getByRole('link', { name: 'Retired' }));
  await screen.findByRole('heading', { name: 'Page not found' });
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('link', { name: 'Files' }));
  expect(await screen.findByRole('textbox', { name: 'Draft' })).toBe(draft);
  expect(draft.value).toBe('unsaved');
});

it('preserves open files and terminal input when a lazy route fails during an update', async () => {
  const error = new Error('Route asset unavailable');
  const BrokenRoute = lazy(async () => {
    await Promise.resolve();
    window.dispatchEvent(new Event('vite:preloadError'));
    throw error;
  });
  render(
    <MemoryRouter initialEntries={['/files']}>
      <Link to="/files">Files</Link>
      <Link to="/terminal">Terminal</Link>
      <Link to="/broken">Broken</Link>
      <Link to="/working">Working</Link>
      <Routes>
        <Route element={<ConsoleLayout />}>
          <Route path="/files" element={null} />
          <Route path="/terminal" element={null} />
          <Route path="/broken" element={<BrokenRoute />} />
          <Route path="/working" element={<p>Recovered</p>} />
        </Route>
      </Routes>
    </MemoryRouter>,
    { onCaughtError: () => undefined }
  );
  const draft = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Draft' });
  fireEvent.change(draft, { target: { value: 'unsaved' } });
  fireEvent.click(screen.getByRole('link', { name: 'Terminal' }));
  const terminal = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Terminal' });
  fireEvent.change(terminal, { target: { value: 'pending command' } });

  fireEvent.click(screen.getByRole('link', { name: 'Broken' }));
  await screen.findByText(error.message);
  expect(reportCrash).toHaveBeenCalledTimes(1);
  expect(reportCrash).toHaveBeenCalledWith(error, expect.anything(), expect.anything());
  expect(screen.getByRole('status').textContent).toContain('This page could not load');
  expect(draft.isConnected).toBe(true);
  expect(terminal.isConnected).toBe(true);

  fireEvent.click(screen.getByRole('link', { name: 'Working' }));
  await screen.findByText('Recovered');
  fireEvent.click(screen.getByRole('link', { name: 'Files' }));
  expect(await screen.findByRole('textbox', { name: 'Draft' })).toBe(draft);
  expect(draft.value).toBe('unsaved');
  fireEvent.click(screen.getByRole('link', { name: 'Terminal' }));
  expect(await screen.findByRole('textbox', { name: 'Terminal' })).toBe(terminal);
  expect(terminal.value).toBe('pending command');
});
