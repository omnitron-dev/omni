// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { IOmnitronFlowsService, IOmnitronAlertsService, ActiveAlert } from '@omnitron-dev/omnitron/dto/services';
import { useAlertNotifications } from 'src/hooks/use-alert-notifications';
import { ConsoleNotifications } from './console-notifications';

const grants = new Set<string>();
let account = 'sam', online = true;
type Pulse = { data: { source: 'alert' | 'flow' } };
const signals = new Set<(event: Pulse) => void>();
const connections = new Set<(connected: boolean) => void>();
const flows = vi.fn<IOmnitronFlowsService['notifications']>();
const alerts = vi.fn<IOmnitronAlertsService['getActiveAlerts']>();
const markAlerts = vi.fn<IOmnitronAlertsService['markNotificationsRead']>();
const markFlows = vi.fn<IOmnitronFlowsService['markNotificationsRead']>();
vi.mock('src/auth/access', () => ({ useAccess: () => ({
  snapshot: { userId: account }, can: (permission: string) => grants.has(permission),
}) }));
vi.mock('src/netron/ws-client', () => ({ getDaemonWsClient: () => ({
  connected: online,
  on(channel: string, listener: (event: Pulse) => void) {
    expect(channel).toBe('daemon.inbox_changed');
    signals.add(listener);
    return () => signals.delete(listener);
  },
  onConnection(listener: (connected: boolean) => void) {
    connections.add(listener);
    return () => connections.delete(listener);
  },
}) }));
vi.mock('src/netron/client', () => ({
  alerts: {
    getActiveAlerts: (input?: Parameters<typeof alerts>[0]) => alerts(input),
    markNotificationsRead: (input: Parameters<typeof markAlerts>[0]) => markAlerts(input),
  },
  flows: {
    notifications: (input: Parameters<typeof flows>[0]) => flows(input),
    markNotificationsRead: (input: Parameters<typeof markFlows>[0]) => markFlows(input),
  },
}));

const baseline = { cursor: 4, items: [] };
const notice = { id: 'private', flowId: 'sample', sequence: 5, title: 'Private notice', at: 1, inboxRead: false };
const delivery = { cursor: 5, items: [notice] };
const incident: ActiveAlert = {
  id: 'private', ruleId: 'r', ruleName: 'Disk space', severity: 'warning',
  message: 'Firing now', firedAt: new Date(0).toISOString(), resolvedAt: null, acknowledged: false, node: null, inboxRead: false,
};

function Header() {
  const reader = useAlertNotifications(grants.has('OmnitronAlerts.getActiveAlerts') ? account : null,
    grants.has('OmnitronAlerts.markNotificationsRead'));
  return (
    <MemoryRouter initialEntries={['/projects/sample?stack=dev']}>
      <ConsoleNotifications key={account} alerts={reader} />
    </MemoryRouter>
  );
}

const tick = (ms = 0) => act(async () => void await vi.advanceTimersByTimeAsync(ms));
const push = (source: Pulse['data']['source']) => act(async () => {
  for (const listener of signals) listener({ data: { source } });
});
const connect = (next: boolean) => act(async () => {
  online = next;
  for (const listener of connections) listener(next);
});
const open = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
  return within(screen.getByRole('dialog'));
};
const denial = () => Object.assign(new Error('denied'), { status: 403 });

beforeEach(() => {
  vi.useFakeTimers();
  account = 'sam';
  online = true;
  for (const permission of ['OmnitronAlerts.getActiveAlerts', 'OmnitronAlerts.markNotificationsRead',
    'OmnitronFlows.notifications', 'OmnitronFlows.markNotificationsRead', 'OmnitronFlows.get']) grants.add(permission);
  alerts.mockReset().mockResolvedValue([incident]);
  flows.mockReset().mockResolvedValue(baseline);
  markAlerts.mockReset();
  markFlows.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  grants.clear();
  expect(signals.size).toBe(0);
  expect(connections.size).toBe(0);
});

it('uses the authenticated snapshot, never polls, and catches up on a push and a reconnect', async () => {
  render(<Header />);
  await tick(90_000);
  expect(flows).toHaveBeenCalledTimes(1);
  expect(alerts).toHaveBeenCalledTimes(1);
  expect(alerts).toHaveBeenCalledWith({ inboxFor: 'sam' });
  expect(flows).toHaveBeenCalledWith({ inboxFor: 'sam', workspace: { project: 'sample', stack: 'dev' } });
  flows.mockResolvedValue(delivery);
  await push('flow');
  expect(screen.getByRole('alert').textContent).toContain('Private notice');
  expect(screen.getByRole('link', { name: 'Open flow' }).getAttribute('href')).toBe('/projects/sample/flows?flow=sample&stack=dev');
  const panel = open();
  expect(panel.getByRole('status').textContent).toBe('2 unread');
  expect(alerts).toHaveBeenCalledTimes(1);
  alerts.mockResolvedValue([{ ...incident, inboxRead: true }]);
  await push('alert');
  expect(panel.getByRole('status').textContent).toBe('1 unread');
  expect(flows).toHaveBeenCalledTimes(2);
  await connect(false);
  expect(panel.getByText('Manual updates')).toBeTruthy();
  flows.mockResolvedValue({ cursor: 5, items: [{ ...notice, inboxRead: true }] });
  await tick(60_000);
  expect(flows).toHaveBeenCalledTimes(2);
  await connect(true);
  expect(panel.getByText('Live updates')).toBeTruthy();
  expect(panel.getByRole('status').textContent).toBe('0 unread');
  expect(flows).toHaveBeenCalledTimes(3);
  expect(alerts).toHaveBeenCalledTimes(3);
  expect(markAlerts).not.toHaveBeenCalled();
});

it('does not replay a toast from a delayed reply, a repeated pulse, or a read on another device', async () => {
  render(<Header />);
  await tick();
  let finish!: (rows: typeof delivery) => void;
  flows.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await push('flow');
  await connect(false);
  flows.mockResolvedValue({ cursor: 5, items: [{ ...notice, inboxRead: true }] });
  await connect(true);
  await act(async () => finish(delivery));
  await tick();
  await push('flow');
  expect(screen.queryByRole('alert')).toBeNull();
  const next = { ...notice, id: 'new', sequence: 6, title: 'New report' };
  flows.mockResolvedValue({ cursor: 6, items: [next] });
  await push('flow');
  expect(screen.getByRole('alert').textContent).toContain('New report');
  flows.mockResolvedValue({ cursor: 6, items: [{ ...next, inboxRead: true }] });
  await push('flow');
  await tick(600);
  expect(screen.queryByRole('alert')).toBeNull();
  await connect(false);
  await connect(true);
  await push('flow');
  expect(screen.queryByRole('alert')).toBeNull();
});

it('marks exactly the filtered source and never claims a failed write succeeded', async () => {
  flows.mockResolvedValue(delivery);
  markFlows.mockRejectedValueOnce(new Error('lost response')).mockImplementationOnce(async ({ ids }) => {
    flows.mockResolvedValue({ cursor: 5, items: [{ ...notice, inboxRead: true }] });
    return { ids };
  });
  render(<Header />);
  await tick();
  const panel = open();
  fireEvent.click(panel.getByRole('button', { name: 'Flows (1)' }));
  const mark = panel.getByRole('button', { name: 'Mark visible as read' });
  fireEvent.click(mark);
  await tick();
  expect(panel.getByRole('alert').textContent).toContain('could not be confirmed');
  expect(panel.getByRole('status').textContent).toBe('2 unread');
  expect(markAlerts).not.toHaveBeenCalled();
  expect(markFlows).toHaveBeenCalledExactlyOnceWith({
    inboxFor: 'sam', ids: ['private'], workspace: { project: 'sample', stack: 'dev' },
  });
  fireEvent.click(mark);
  await tick();
  expect(panel.queryByRole('alert')).toBeNull();
  expect(panel.getByRole('status').textContent).toBe('1 unread');
});

it('retires a revoked projection and keeps the other authorized source available', async () => {
  flows.mockResolvedValueOnce(delivery).mockRejectedValueOnce(denial());
  render(<Header />);
  await tick();
  const panel = open();
  expect(panel.getByText('Private notice')).toBeTruthy();
  await push('flow');
  expect(panel.queryByText('Private notice')).toBeNull();
  expect(panel.getByRole('alert').textContent).toContain('Flow notifications unavailable');
  expect(panel.getByText('Disk space')).toBeTruthy();
  await push('flow');
  expect(panel.queryByText('Private notice')).toBeNull();
  expect(panel.getByRole('status').textContent).toBe('1 unread');
});

it('cannot restore a dropped grant or a previous account from a late reply', async () => {
  let resolve!: (value: Awaited<ReturnType<typeof flows>>) => void;
  const reply = new Promise<Awaited<ReturnType<typeof flows>>>(complete => { resolve = complete; });
  flows.mockResolvedValueOnce(baseline).mockReturnValueOnce(reply);
  const view = render(<Header />);
  await tick();
  await push('flow');
  expect(flows).toHaveBeenCalledTimes(2);
  grants.delete('OmnitronFlows.notifications');
  view.rerender(<Header />);
  const panel = open();
  expect(panel.queryByRole('group', { name: 'Notification sources' })).toBeNull();
  await act(async () => resolve(delivery));
  expect(screen.queryByText('Private notice')).toBeNull();
  await push('flow');
  expect(flows).toHaveBeenCalledTimes(2);
  grants.add('OmnitronFlows.notifications');
  grants.delete('OmnitronAlerts.getActiveAlerts');
  account = 'second';
  view.rerender(<Header />);
  await tick();
  expect(flows.mock.calls.at(-1)?.[0]).toMatchObject({ inboxFor: 'second' });
  expect(screen.queryByText('Disk space')).toBeNull();
  expect(open().getByText('No current notifications in this view.')).toBeTruthy();
});

it('reads a legacy cursor only on request and retains the latest 64 entries without duplicates', async () => {
  grants.delete('OmnitronAlerts.getActiveAlerts');
  grants.delete('OmnitronFlows.markNotificationsRead');
  flows.mockImplementation(async ({ after }) => {
    const cursor = after === undefined ? 0 : Math.min(after + 31, 65);
    const items = Array.from({ length: cursor ? cursor - (after ?? 0) + 1 : 0 }, (_, offset) => {
      const sequence = (after ?? 0) + offset;
      return { ...notice, sequence, at: sequence, id: String(sequence), title: 'Run ' + sequence };
    });
    return { items, cursor };
  });
  render(<Header />);
  await tick(60_000);
  expect(flows).toHaveBeenCalledTimes(1);
  const panel = open();
  await tick();
  for (let index = 0; index < 2; index++) {
    fireEvent.click(panel.getByRole('button', { name: 'Refresh notifications' }));
    await tick();
  }
  expect(panel.getByRole('status').textContent).toBe('64 unread');
  expect(panel.queryByText('Run 1')).toBeNull();
  expect(panel.getByText('Run 2')).toBeTruthy();
  expect(panel.getByText('Run 65')).toBeTruthy();
  expect(panel.getByText(/Latest 64/)).toBeTruthy();
  expect(alerts).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
});
