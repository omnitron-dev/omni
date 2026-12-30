// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, createMemoryRouter, RouterProvider } from 'react-router-dom';
import SettingsPage from './settings';

const { status, sessions, signOut, state, grants } = vi.hoisted(() => ({
  status: vi.fn(), sessions: vi.fn(), signOut: vi.fn(),
  grants: new Set<string>(),
  state: { user: { id: 'one', username: 'user', displayName: 'Operator', role: 'reader' } },
}));
vi.mock('src/auth/store', () => ({ useAuthStore: (select: (s: typeof state) => unknown) => select(state) }));
vi.mock('src/auth/access', () => ({ useAccess: () => ({ can: (method: string) => grants.has(method) }) }));
vi.mock('src/netron/client', () => ({
  backendRuntime: { status }, auth: { getActiveSessions: sessions, signOut },
}));

const view = (path = '/settings') => <MemoryRouter initialEntries={[path]}><SettingsPage /></MemoryRouter>;
const selectTab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));

beforeEach(() => {
  vi.resetAllMocks();
  grants.clear();
  grants.add('OmnitronBackend.status').add('OmnitronAuth.getActiveSessions')
    .add('OmnitronAuth.signOut').add('OmnitronAuth.changePassword');
  state.user.id = 'one';
  status.mockResolvedValue({ mode: 'resident' });
  sessions.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('opens linked sessions without polling General and follows browser history', async () => {
  const router = createMemoryRouter([{ path: '/settings', element: <SettingsPage /> }], {
    initialEntries: ['/settings?source=menu&tab=sessions#profile'],
  });
  render(<RouterProvider router={router} />);
  expect(screen.getByRole('tab', { name: 'Sessions', selected: true })).toBeTruthy();
  expect(status).not.toHaveBeenCalled();
  expect(sessions).toHaveBeenCalledTimes(1);
  selectTab('Notifications');
  await screen.findByRole('tab', { name: 'Notifications', selected: true });
  expect(router.state.location).toMatchObject({ search: '?source=menu&tab=notifications', hash: '#profile' });
  await act(() => router.navigate(-1));
  expect(screen.getByRole('tab', { name: 'Sessions', selected: true })).toBeTruthy();
  expect(sessions).toHaveBeenCalledTimes(2);
  await act(() => router.navigate(1));
  expect(screen.getByRole('tab', { name: 'Notifications', selected: true })).toBeTruthy();
  expect(status).not.toHaveBeenCalled();
  selectTab('General');
  await screen.findByRole('tab', { name: 'General', selected: true });
  expect(router.state.location.search).toBe('?source=menu');
});

it('grants session reading separately from revocation and does not read a forbidden tab', async () => {
  grants.clear();
  const path = '/settings?tab=sessions';
  const page = render(view(path));
  expect(screen.getByRole('tab', { name: 'General', selected: true })).toBeTruthy();
  expect(screen.queryByRole('tab', { name: 'Security' })).toBeNull();
  expect(screen.queryByRole('tab', { name: 'Sessions' })).toBeNull();
  expect(status).not.toHaveBeenCalled();
  expect(sessions).not.toHaveBeenCalled();
  grants.add('OmnitronAuth.getActiveSessions');
  sessions.mockResolvedValue(['first', 'second'].map(id => ({
    id, current: false, createdAt: new Date(), expiresAt: new Date(),
  })));
  page.rerender(view(path));
  await screen.findByText('2 active sessions');
  expect(screen.queryByRole('button', { name: /revoke/i })).toBeNull();
  grants.clear();
  page.rerender(view(path));
  expect(screen.queryByText('2 active sessions')).toBeNull();
  expect(status).not.toHaveBeenCalled();
  expect(sessions).toHaveBeenCalledTimes(1);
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

it('clears all password fields and restores masking on tab exit, but keeps the form on resize', () => {
  const observers = new Set<ResizeObserverCallback>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe() { observers.add(this.callback); }
    unobserve() { observers.delete(this.callback); }
    disconnect() { observers.delete(this.callback); }
  });
  const resize = (width: number) => act(() => {
    for (const callback of [...observers]) callback([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver);
  });
  render(view('/settings?tab=security'));
  const fields = () => ['Current Password', 'New Password', 'Confirm New Password']
    .map(label => screen.getByLabelText(label) as HTMLInputElement);
  const initial = fields();
  initial.forEach((input, index) => fireEvent.change(input, { target: { value: 'draft-' + index } }));
  fireEvent.click(screen.getByRole('button', { name: 'Show current password' }));
  fireEvent.click(screen.getByRole('button', { name: 'Show new passwords' }));
  resize(320);
  fields().forEach((input, index) => {
    expect(input).toBe(initial[index]);
    expect(input.value).toBe('draft-' + index);
    expect(input.type).toBe('text');
  });
  const picker = screen.getByRole('combobox', { name: 'Settings' });
  fireEvent.change(picker, { target: { value: 'notifications' } });
  expect(initial.every(input => !input.isConnected)).toBe(true);
  fireEvent.change(picker, { target: { value: 'security' } });
  fields().forEach(input => {
    expect(input.value).toBe('');
    expect(input.type).toBe('password');
  });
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
