// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom';
import BackupsPage from './backups';

const { grants, backups } = vi.hoisted(() => ({
  grants: new Set<string>(),
  backups: { getBackupStatus: vi.fn(), listBackups: vi.fn(), listOperations: vi.fn() },
}));
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ snapshot: { userId: 'reader' }, can: (method: string) => grants.has(method) }),
}));
vi.mock('src/netron/client', () => ({ backups }));

beforeEach(() => {
  vi.resetAllMocks();
  grants.clear();
  backups.getBackupStatus.mockResolvedValue({ schedules: [], stacks: [] });
  backups.listBackups.mockResolvedValue([]);
  backups.listOperations.mockResolvedValue([]);
});
afterEach(cleanup);

it('opens a linked archive list and follows history without reading hidden tabs', async () => {
  grants.add('OmnitronBackups.listBackups').add('OmnitronBackups.listOperations').add('OmnitronBackups.getBackupStatus');
  const router = createMemoryRouter([{ path: '/backups', element: <BackupsPage /> }], {
    initialEntries: ['/backups?origin=server&tab=archives#records'],
  });
  render(<RouterProvider router={router} />);
  await screen.findByRole('searchbox');
  expect(backups.listOperations).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('tab', { name: 'Operations' }));
  await screen.findByRole('tab', { name: 'Operations', selected: true });
  expect(router.state.location).toMatchObject({ search: '?origin=server&tab=operations', hash: '#records' });
  await act(() => router.navigate(-1));
  expect(screen.getByRole('tab', { name: 'Archives', selected: true })).toBeTruthy();
  await act(() => router.navigate(1));
  expect(screen.getByRole('tab', { name: 'Operations', selected: true })).toBeTruthy();
  expect(backups.listOperations).toHaveBeenCalledTimes(2);
  expect(backups.listBackups).toHaveBeenCalledTimes(2);
  expect(backups.getBackupStatus).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('tab', { name: 'Coverage' }));
  await screen.findByRole('heading', { name: 'Schedules' });
  expect(router.state.location.search).toBe('?origin=server');
  expect(backups.getBackupStatus).toHaveBeenCalledTimes(1);
});

it('chooses only an allowed tab and discards a pending response when a grant is removed', async () => {
  const view = () => <MemoryRouter initialEntries={['/backups?tab=archives']}><BackupsPage /></MemoryRouter>;
  grants.add('OmnitronBackups.listOperations');
  const page = render(view());
  expect(screen.getByRole('tab', { name: 'Operations', selected: true })).toBeTruthy();
  expect(backups.listBackups).not.toHaveBeenCalled();
  let finish!: (rows: unknown[]) => void;
  backups.listBackups.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  grants.add('OmnitronBackups.listBackups');
  page.rerender(view());
  expect(screen.getByRole('tab', { name: 'Archives', selected: true })).toBeTruthy();
  grants.clear();
  page.rerender(view());
  await act(async () => { finish([{ id: 'old-record' }]); });
  expect(screen.queryByRole('tab')).toBeNull();
  expect(screen.queryByText('old-record')).toBeNull();
  expect(backups.listBackups).toHaveBeenCalledTimes(1);
  expect(backups.getBackupStatus).not.toHaveBeenCalled();
  expect(backups.listOperations).toHaveBeenCalledTimes(1);
});
