// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import SettingsPage from './settings';

const { status, sessions, signOut, state } = vi.hoisted(() => ({
  status: vi.fn(), sessions: vi.fn(), signOut: vi.fn(),
  state: { user: { id: 'one', username: 'user', displayName: 'Operator', role: 'reader' } },
}));
vi.mock('src/auth/store', () => ({ useAuthStore: (select: (s: typeof state) => unknown) => select(state) }));
vi.mock('src/auth/access', () => ({ useAccess: () => ({ can: () => false }) }));
vi.mock('src/netron/client', () => ({
  backendRuntime: { status }, auth: { getActiveSessions: sessions, signOut },
}));

const view = () => <MemoryRouter><SettingsPage /></MemoryRouter>;
const selectTab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));

beforeEach(() => {
  vi.resetAllMocks();
  state.user.id = 'one';
  status.mockResolvedValue({ mode: 'resident' });
  sessions.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('polls only visible execution control and loads sessions once per visit', async () => {
  vi.useFakeTimers();
  render(view());
  expect(screen.getByRole('tablist', { name: 'Settings' })).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(status).toHaveBeenCalledTimes(2);
  expect(sessions).not.toHaveBeenCalled();
  selectTab('Sessions');
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(status).toHaveBeenCalledTimes(2);
  expect(sessions).toHaveBeenCalledTimes(1);
  selectTab('General');
  expect(status).toHaveBeenCalledTimes(3);
  selectTab('Sessions');
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(sessions).toHaveBeenCalledTimes(2);
});

it('keeps password controls named and the draft private to the account', () => {
  const page = render(view());
  selectTab('Security');
  const field = () => screen.getByLabelText('Current Password') as HTMLInputElement;
  fireEvent.change(field(), { target: { value: 'draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Show current password' }));
  expect(field().type).toBe('text');
  expect(screen.getByRole('button', { name: 'Hide current password' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('button', { name: 'Show new passwords' })).toBeTruthy();
  selectTab('Notifications');
  selectTab('Security');
  expect(field().value).toBe('draft');
  state.user.id = 'two';
  page.rerender(view());
  expect(field().value).toBe('');
  expect(field().type).toBe('password');
});

it('does not show a failed read as an empty session list or retain another account’s response', async () => {
  let finish!: (rows: unknown[]) => void;
  sessions.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockRejectedValueOnce(new Error('Offline'));
  const page = render(view());
  selectTab('Sessions');
  state.user.id = 'two';
  page.rerender(view());
  await screen.findByText('Session list unavailable');
  await act(async () => { finish([{ id: 'previous', createdAt: new Date(), expiresAt: new Date(), current: true }]); });
  expect(screen.queryByText(/previous|No active sessions/)).toBeNull();
  expect(screen.getByText('Offline')).toBeTruthy();
});

it('excludes the current session and defers reconciliation when a bulk action finishes off screen', async () => {
  const session = { createdAt: new Date(), expiresAt: new Date(Date.now() + 60_000) };
  sessions.mockResolvedValueOnce([
    { ...session, id: 'current', current: true },
    { ...session, id: 'other-a', current: false },
    { ...session, id: 'other-b', current: false },
  ]);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  signOut.mockRejectedValueOnce(new Error('Unavailable')).mockReturnValueOnce(pending);
  render(view());
  selectTab('Sessions');
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke All Others' }));
  selectTab('Security');
  await act(async () => { finish(); });
  expect(signOut.mock.calls).toEqual([[{ sessionId: 'other-a' }], [{ sessionId: 'other-b' }]]);
  expect(sessions).toHaveBeenCalledTimes(1);
  selectTab('Sessions');
  await screen.findByText('Could not revoke 1 of 2 sessions.');
  expect(sessions).toHaveBeenCalledTimes(2);
});
