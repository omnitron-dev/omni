// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { IOmnitronFlowsService, ActiveAlert } from '@omnitron-dev/omnitron/dto/services';
import { useAlertNotifications } from 'src/hooks/use-alert-notifications';
import { ConsoleNotifications } from './console-notifications';

const grants = new Set<string>();
const flows = vi.fn<IOmnitronFlowsService['notifications']>();
const alerts = vi.fn<() => Promise<ActiveAlert[]>>();
vi.mock('src/auth/access', () => ({ useAccess: () => ({ can: (permission: string) => grants.has(permission) }) }));
vi.mock('src/netron/client', () => ({
  alerts: { getActiveAlerts: () => alerts() },
  flows: { notifications: (input: Parameters<typeof flows>[0]) => flows(input) },
}));

const baseline = { cursor: 4, items: [] };
const notice = { id: 'private', flowId: 'sample', sequence: 5, title: 'Private notice', at: 1 };
const incident: ActiveAlert = {
  id: 'private', ruleId: 'r', ruleName: 'Disk space', severity: 'warning',
  message: 'Firing now', firedAt: new Date(0).toISOString(), resolvedAt: null, acknowledged: false, node: null,
};

function Header({ id = 'sam' }: { id?: string }) {
  const reader = useAlertNotifications(grants.has('OmnitronAlerts.getActiveAlerts') ? id : null);
  return (
    <MemoryRouter initialEntries={['/projects/sample?stack=dev']}>
      <ConsoleNotifications key={id} alerts={reader} />
    </MemoryRouter>
  );
}

const tick = (ms = 5000) => act(async () => void await vi.advanceTimersByTimeAsync(ms));
const open = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
  return within(screen.getByRole('dialog'));
};
const denial = () => Object.assign(new Error('denied'), { status: 403 });

beforeEach(() => {
  vi.useFakeTimers();
  grants.add('OmnitronAlerts.getActiveAlerts');
  grants.add('OmnitronFlows.notifications');
  grants.add('OmnitronFlows.get');
  alerts.mockReset().mockResolvedValue([incident]);
  flows.mockReset().mockResolvedValue(baseline);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  grants.clear();
});

it('retires the cursor on 403 and keeps other authorized notifications separate', async () => {
  flows.mockResolvedValueOnce(baseline).mockResolvedValueOnce({ cursor: 5, items: [notice] }).mockRejectedValueOnce(denial());
  render(<Header />);
  await tick();
  const panel = open();
  expect(panel.getByText('Private notice')).toBeTruthy();
  expect(panel.getByText('Disk space')).toBeTruthy();
  await tick();
  expect(panel.queryByText('Private notice')).toBeNull();
  expect(panel.getByRole('alert').textContent).toContain('Flow notifications unavailable');
  expect(panel.getByText('Disk space')).toBeTruthy();
  await tick();
  expect(flows.mock.calls.map(([request]) => request.after)).toEqual([undefined, 4, 5, undefined]);
  expect(panel.queryByText('Private notice')).toBeNull();
  expect(panel.getByRole('status').textContent).toBe('0 unread');
});

it('cannot restore a dropped workspace grant or a previous account from a late reply', async () => {
  let resolve!: (value: Awaited<ReturnType<typeof flows>>) => void;
  const reply = new Promise<Awaited<ReturnType<typeof flows>>>(complete => { resolve = complete; });
  flows.mockResolvedValueOnce(baseline).mockReturnValueOnce(reply);
  const view = render(<Header />);
  await tick();
  expect(flows).toHaveBeenCalledTimes(2);
  grants.delete('OmnitronFlows.notifications');
  view.rerender(<Header />);
  const panel = open();
  expect(panel.queryByRole('group', { name: 'Notification sources' })).toBeNull();
  await act(async () => resolve({ cursor: 5, items: [notice] }));
  expect(screen.queryByText('Private notice')).toBeNull();
  await tick();
  expect(flows).toHaveBeenCalledTimes(2);
  grants.add('OmnitronFlows.notifications');
  grants.delete('OmnitronAlerts.getActiveAlerts');
  view.rerender(<Header id="new-account" />);
  await tick(0);
  expect(flows.mock.calls.at(-1)?.[0]).not.toHaveProperty('after');
  expect(screen.queryByText('Disk space')).toBeNull();
  expect(open().getByText('No current notifications in this view.')).toBeTruthy();
});

it('keeps only the latest 64 flow deliveries, even when the server repeats a boundary', async () => {
  grants.delete('OmnitronAlerts.getActiveAlerts');
  flows.mockImplementation(async ({ after }) => {
    const cursor = after === undefined ? 0 : Math.min(after + 31, 65);
    const items = Array.from({ length: cursor ? cursor - (after ?? 0) + 1 : 0 }, (_, offset) => {
      const sequence = (after ?? 0) + offset;
      return { ...notice, sequence, at: sequence, id: String(sequence), title: 'Run ' + sequence };
    });
    return { items, cursor };
  });
  render(<Header />);
  await tick(0);
  const panel = open();
  await tick(15000);
  expect(panel.getByRole('status').textContent).toBe('64 unread');
  expect(panel.queryByText('Run 1')).toBeNull();
  expect(panel.getByText('Run 2')).toBeTruthy();
  expect(panel.getByText('Run 65')).toBeTruthy();
  expect(panel.getByText(/Latest 64/)).toBeTruthy();
  expect(alerts).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
});
