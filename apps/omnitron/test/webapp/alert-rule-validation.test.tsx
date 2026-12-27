// @vitest-environment happy-dom

/**
 * Rejecting an alert expression before the rule exists.
 *
 * The evaluator answers an expression it cannot read with `firing: false` —
 * the same answer a healthy platform gives — so a rule outside the grammar
 * is created successfully, shows enabled and green, and catches nothing.
 * There is no later moment at which anybody finds out.
 *
 * The form's own placeholder used to read `cpu_percent > 90`, which is not a
 * supported form: the interface was suggesting an expression that could
 * never fire.
 */

import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { SnackbarProvider } from '@omnitron-dev/prism';
import '@testing-library/jest-dom/vitest';

import type { ActiveAlert, AlertEvent, AlertRule } from '../../src/shared/dto/alerts.js';

// These cases exercise an authorized operator's form; access revocation has
// separate coverage against the real provider in console-access.test.tsx.
vi.mock('src/auth/access', () => ({
  Can: ({ children }: { children: ReactNode }) => children,
  useAccess: () => ({ can: (permission: string) => !denied.has(permission) }),
}));

const denied = new Set<string>();
let firing: ActiveAlert[] = [];
const getActiveAlerts = vi.fn<(options: { limit: number }) => Promise<ActiveAlert[]>>();
const acknowledgeAlert = vi.fn<(input: { alertId: string }) => Promise<{ success: boolean }>>();
const getEvents = vi.fn<(options?: { limit?: number }) => Promise<AlertEvent[]>>();
const createRule = vi.fn();
const updateRule = vi.fn();
const deleteRule = vi.fn();
let listed: AlertRule[] = [];

// The client's own method names. This mock used to offer `listRules`,
// `listEvents`, `acknowledgeEvent` and `resolveEvent`, none of which the
// client has: the page's first read threw, and every case here ran against
// a page in its error state.
vi.mock('src/netron/client', () => ({
  alerts: {
    getRules: vi.fn(async () => listed),
    getActiveAlerts: (options: { limit: number }) => getActiveAlerts(options),
    getEvents: (options?: { limit?: number }) => getEvents(options),
    createRule: (...a: unknown[]) => createRule(...a),
    updateRule: (...a: unknown[]) => updateRule(...a),
    deleteRule: (input: { id: string }) => deleteRule(input),
    acknowledgeAlert: (input: { alertId: string }) => acknowledgeAlert(input),
  },
  daemon: {},
  logs: {},
}));

const theme = createTheme();
const render = (ui: ReactNode) =>
  rtlRender(
    <ThemeProvider theme={theme}>
      <MemoryRouter>
        <SnackbarProvider>{ui}</SnackbarProvider>
      </MemoryRouter>
    </ThemeProvider>
  );

beforeEach(() => {
  denied.clear();
  firing = [];
  getActiveAlerts.mockReset().mockImplementation(async () => firing);
  acknowledgeAlert.mockReset();
  getEvents.mockReset().mockResolvedValue([]);
  createRule.mockReset();
  updateRule.mockReset();
  deleteRule.mockReset();
  listed = [];
});

describe('alert history', () => {
  const incident: AlertEvent = {
    id: 'closed', ruleId: 'capacity', status: 'resolved', node: 'worker-2',
    value: 'TEST: Omnitron critical delivery drill', annotations: { node: 'untrusted-label' },
    firedAt: '2026-09-24T10:00:00.000Z', resolvedAt: '2026-09-24T10:01:30.000Z',
    acknowledgedAt: null, acknowledgedBy: null,
  };

  it('shows an incident first seen after recovery, using the enrolled origin and both event times', async () => {
    listed = [{
      id: 'capacity', name: 'Disk capacity', severity: 'critical', type: 'metric', enabled: true,
      expression: 'host.disk.free < 300', summary: 'Local threshold', forDuration: 60,
      lastEvaluatedAt: null, createdAt: incident.firedAt, updatedAt: incident.firedAt,
    }];
    getEvents.mockResolvedValue([incident]);
    const { default: AlertsPage } = await import('../../webapp/src/pages/alerts.js');
    render(<AlertsPage />);
    const panel = within(screen.getByRole('region', { name: 'Alert history' }));
    expect(await panel.findByText('Node · worker-2')).toBeVisible();
    expect(await panel.findByText('Disk capacity')).toBeVisible();
    expect(panel.getByText('Resolved')).toBeVisible();
    expect(panel.getByText('TEST')).toBeVisible();
    expect(panel.getByText(incident.value!)).toBeVisible();
    expect(panel.getByText(incident.firedAt)).toHaveAttribute('datetime', incident.firedAt);
    expect(panel.getByText(incident.resolvedAt!)).toHaveAttribute('datetime', incident.resolvedAt);
    expect(panel.queryByText(/untrusted-label|Local threshold|host.disk.free/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ack' })).not.toBeInTheDocument();
  });

  it('shows a remote condition independently of editable local rules', async () => {
    const sourceRule = { name: 'Remote critical level', expression: 'host.disk.free < 5000' };
    getEvents.mockResolvedValue([{ ...incident, sourceRule, ruleId: 'remote-only' }]);
    const { default: AlertsPage } = await import('../../webapp/src/pages/alerts.js');
    render(<AlertsPage />);
    expect(await screen.findByText(sourceRule.name)).toBeVisible();
    expect(screen.getByText(sourceRule.expression)).toBeVisible();
  });

  it('never labels a legacy event as local or uses the node in its annotations', async () => {
    const legacy = { ...incident, value: '17.5 GiB free' };
    delete legacy.node;
    getEvents.mockResolvedValue([legacy]);
    const { default: AlertsPage } = await import('../../webapp/src/pages/alerts.js');
    render(<AlertsPage />);
    expect(await screen.findByText('Origin unavailable')).toBeVisible();
    expect(screen.getByText('17.5 GiB free')).toBeVisible();
    expect(screen.queryByText(/untrusted-label|Connected daemon|TEST/)).not.toBeInTheDocument();
  });

  it('skips event polling and manual history refresh without read permission', async () => {
    denied.add('OmnitronAlerts.getEvents');
    const { default: AlertsPage } = await import('../../webapp/src/pages/alerts.js');
    render(<AlertsPage />);
    await userEvent.setup().click(screen.getByTitle('Refresh'));
    expect(getEvents).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Alert history' })).not.toBeInTheDocument();
  });
});

describe('incident triage', () => {
  const first: ActiveAlert = {
    id: 'event-1', ruleId: 'disk', ruleName: 'Disk warning', node: 'worker-2',
    severity: 'warning', message: 'Volume near capacity', firedAt: '2026-09-24T10:00:00.000Z',
    resolvedAt: null, acknowledged: false,
  };

  it('reads bounded prefixes and searches older incidents without treating the newest hundred as the fleet', async () => {
    const limits: number[] = [];
    const rows = Array.from({ length: 510 }, (_, n) => ({ ...first, id: `event-${n}`, ruleName: `Disk ${n}` }));
    getActiveAlerts.mockImplementation(async ({ limit }) => {
      limits.push(limit);
      return rows.slice(0, limit);
    });
    const { default: AlertsPage } = await import('../../webapp/src/pages/alerts.js');
    const user = userEvent.setup();
    render(<AlertsPage />);
    const panel = within(screen.getByRole('region', { name: 'Active alerts across all workspaces' }));
    await panel.findByText('Disk 0');
    expect(panel.getAllByRole('listitem')).toHaveLength(10);
    await user.click(panel.getByRole('button', { name: 'Show more matches' }));
    expect(panel.getAllByRole('listitem')).toHaveLength(20);
    expect(panel.getAllByRole('listitem')[10]).toHaveFocus();
    await user.type(panel.getByLabelText('Search firing alerts'), 'Disk 499');
    expect(panel.getByRole('status')).toHaveTextContent('No matching alerts in the loaded list.');
    expect(panel.getByRole('status')).toHaveTextContent('Filters and counts cover loaded alerts only.');
    expect(limits).toEqual([101]);
    for (const visible of [200, 300, 400, 500]) {
      await user.click(panel.getByRole('button', { name: 'Load older firing alerts' }));
      expect(await screen.findByText(`Firing · ${visible}+`)).toBeVisible();
    }
    expect(limits).toEqual([101, 201, 301, 401, 500]);
    expect(panel.getByText('Disk 499')).toBeVisible();
    expect(panel.queryByRole('button', { name: 'Load older firing alerts' })).toBeNull();
    expect(panel.getByText('Only the latest 500 firing alerts are available.')).toBeVisible();
  });

  it('shows a lost race as a no-op, rereads the winner and never repeats the write', async () => {
    firing = [first];
    acknowledgeAlert.mockImplementation(async () => {
      firing = [{ ...first, acknowledged: true }];
      return { success: false };
    });
    const { default: AlertsPage } = await import('../../webapp/src/pages/alerts.js');
    const user = userEvent.setup();
    render(<AlertsPage />);
    await user.click(await screen.findByRole('button', { name: /Acknowledge Disk warning/ }));
    expect(await screen.findByText(/No change to Disk warning/)).toBeVisible();
    expect(await screen.findByText('Acknowledged')).toBeVisible();
    expect(screen.queryByText(/Acknowledged Disk warning/)).toBeNull();
    expect(acknowledgeAlert.mock.calls).toEqual([[{ alertId: first.id }]]);
    expect(getActiveAlerts).toHaveBeenCalledTimes(2);
    expect(getEvents).toHaveBeenCalledTimes(2);
  });

  it('blocks stale acknowledgements after a lost response, then discards the reading on permission loss', async () => {
    getActiveAlerts.mockResolvedValueOnce([first]).mockRejectedValueOnce(Error('Current reading unavailable'))
      .mockRejectedValueOnce(Object.assign(Error('Read denied'), { code: '403' }));
    acknowledgeAlert.mockRejectedValueOnce(Error('Receipt timeout'));
    const { default: AlertsPage } = await import('../../webapp/src/pages/alerts.js');
    const user = userEvent.setup();
    render(<AlertsPage />);
    const button = await screen.findByRole('button', { name: /Acknowledge Disk warning/ });
    await user.click(button);
    expect(await screen.findByText(/Acknowledgement of Disk warning not confirmed/)).toBeVisible();
    expect(await screen.findByText(/Current reading unavailable/)).toBeVisible();
    expect(button).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Retry firing alerts' }));
    expect(await screen.findByText(/Read denied/)).toBeVisible();
    expect(screen.queryByText(/Disk warning|No alerts are currently firing/)).toBeNull();
    expect(acknowledgeAlert).toHaveBeenCalledTimes(1);
  });

  it('keeps earlier history after a failed expansion and retries the same range', async () => {
    const events: AlertEvent[] = Array.from({ length: 6 }, (_, n) => ({
      id: `incident-${n}`, ruleId: 'disk', status: 'resolved', node: 'worker-2', annotations: null,
      firedAt: first.firedAt, value: `Reading ${n}`, acknowledgedAt: null, acknowledgedBy: null, resolvedAt: first.firedAt,
    }));
    getEvents.mockResolvedValueOnce(events).mockRejectedValueOnce(Error('History load failed')).mockResolvedValue(events);
    const { default: AlertsPage } = await import('../../webapp/src/pages/alerts.js');
    const user = userEvent.setup();
    render(<AlertsPage />);
    await user.click(await screen.findByRole('button', { name: 'Load older incidents' }));
    expect(await screen.findByText(/History load failed/)).toBeVisible();
    expect(screen.getByText('Reading 4')).toBeVisible();
    expect(screen.queryByText('Reading 5')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Retry history' }));
    expect(await screen.findByText('Reading 5')).toBeVisible();
    expect(getEvents.mock.calls).toEqual([[{ limit: 6 }], [{ limit: 11 }], [{ limit: 11 }]]);
    expect(getActiveAlerts).toHaveBeenCalledTimes(1);
  });
});

describe('rule changes', () => {
  const rule: AlertRule = {
    id: 'r-limit', revision: 'a'.repeat(64), name: 'CPU limit', type: 'metric', enabled: true, severity: 'warning',
    expression: 'app.main.cpu > 90', forDuration: 10, summary: null,
    lastEvaluatedAt: null, createdAt: '2026-09-24T10:00:00.000Z', updatedAt: '2026-09-24T10:00:00.000Z',
  };

  it('warns that removing a rule removes its events and keeps a failed receipt in the dialog', async () => {
    listed = [rule];
    deleteRule.mockResolvedValueOnce({ success: false });
    const { default: AlertsPage } = await import('../../webapp/src/pages/alerts.js');
    const user = userEvent.setup();
    render(<AlertsPage />);
    await user.click(await screen.findByRole('button', { name: 'Delete rule CPU limit' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText(/permanently removes its firing and resolved alerts/)).toBeVisible();
    expect(deleteRule).not.toHaveBeenCalled();
    await user.click(dialog.getByRole('button', { name: 'Delete' }));
    expect(await dialog.findByText('Rule removal not confirmed')).toBeVisible();
    expect(deleteRule.mock.calls).toEqual([[{ id: rule.id, expectedRevision: rule.revision }]]);
  });

  it('leaves older daemons readable without silently writing unreviewed rules', async () => {
    listed = [{ ...rule }];
    delete listed[0]!.revision;
    const { default: AlertsPage } = await import('../../webapp/src/pages/alerts.js');
    render(<AlertsPage />);
    expect(await screen.findByText(/Update the daemon before editing/)).toBeVisible();
    expect(screen.getByText('CPU limit')).toBeVisible();
    expect(screen.getByLabelText('Enabled · CPU limit')).toBeDisabled();
    for (const action of ['Edit', 'Delete']) {
      expect(screen.getByRole('button', { name: `${action} rule CPU limit` })).toBeDisabled();
    }
  });

  it.each(['Edit', 'Delete'])('blocks %s when a poll replaces the rule being reviewed', async action => {
    listed = [rule];
    const { default: AlertsPage } = await import('../../webapp/src/pages/alerts.js');
    const user = userEvent.setup();
    render(<AlertsPage />);
    await user.click(await screen.findByRole('button', { name: `${action} rule CPU limit` }));
    const dialog = within(screen.getByRole('dialog'));
    listed = [{ ...rule, expression: 'app.main.cpu > 95', revision: 'b'.repeat(64) }];
    // Drive the polling runner while the modal is open, without waiting for its timer.
    fireEvent.click(screen.getByTitle('Refresh'));
    expect(await dialog.findByText(/The rule changed/)).toBeVisible();
    expect(dialog.getByRole('button', { name: action === 'Edit' ? 'Save Rule' : 'Delete' })).toBeDisabled();
    expect(updateRule).not.toHaveBeenCalled();
    expect(deleteRule).not.toHaveBeenCalled();
  });
});

describe('hardware incidents', () => {
  it.each([true, false])('attributes the incident when remote inspection is allowed=%s', async (allowed) => {
    denied.add('OmnitronAlerts.getRules');
    if (!allowed) denied.add('OmnitronNodes.getNodeSystemSnapshot');
    firing = [{
      id: 'event-1', ruleId: 'rule-1', ruleName: 'Linux storage degraded', severity: 'critical',
      subject: 'host.storage', node: 'node-2', message: 'md0 has one in-sync member',
      firedAt: new Date().toISOString(), resolvedAt: null, acknowledged: false,
    }];
    const { default: AlertsPage } = await import('../../webapp/src/pages/alerts.js');
    render(<AlertsPage />);
    expect(await screen.findByText('md0 has one in-sync member')).toBeVisible();
    if (allowed) {
      expect(screen.getByRole('link', { name: 'Inspect storage · node-2' })).toHaveAttribute(
        'href', '/system?view=storage&node=node-2'
      );
    } else {
      expect(screen.getByText('Node · node-2')).toBeVisible();
      expect(screen.queryByRole('link', { name: /Inspect storage/ })).not.toBeInTheDocument();
    }
  });

  it('displays a historical origin label without making it a navigation target', async () => {
    firing = [{
      id: 'legacy-event', ruleId: 'legacy-rule', ruleName: 'Disk capacity', severity: 'critical',
      node: null, reportedNode: 'previous-label', message: 'Low capacity',
      firedAt: new Date().toISOString(), resolvedAt: null, acknowledged: false,
    }];
    const { default: AlertsPage } = await import('../../webapp/src/pages/alerts.js');
    render(<AlertsPage />);
    expect(await screen.findByText('Reported origin (unverified) · previous-label')).toBeVisible();
    expect(screen.queryByRole('link', { name: /previous-label/ })).not.toBeInTheDocument();
  });
});

async function openForm() {
  const { default: AlertsPage } = await import('../../webapp/src/pages/alerts.js');
  const user = userEvent.setup();
  render(<AlertsPage />);
  await user.click(await screen.findByRole('button', { name: /new rule|add rule|new alert/i }));
  return user;
}

describe('the new-rule form', () => {
  it('refuses an expression the evaluator cannot read, and says what it accepts', async () => {
    const user = await openForm();

    await user.type(screen.getByLabelText(/name/i), 'Disk pressure');
    await user.type(screen.getByLabelText(/expression/i), 'disk.usage > 90');
    await user.click(screen.getByRole('button', { name: /create|save/i }));

    // In the daemon's words: the form runs the same check (`readAlertRuleFields`).
    expect(await screen.findByText(/not one the evaluator reads/i)).toBeInTheDocument();
    // And nothing was stored. A rejected rule that still reaches the daemon
    // is the same defect one layer down.
    expect(createRule).not.toHaveBeenCalled();
  });

  it('accepts a supported expression', async () => {
    createRule.mockResolvedValue({ id: 'r1', name: 'App down', expression: 'app.main.status != online' });
    const user = await openForm();

    await user.type(screen.getByLabelText(/name/i), 'App down');
    await user.type(screen.getByLabelText(/expression/i), 'app.main.status != online');
    await user.click(screen.getByRole('button', { name: /create|save/i }));

    await waitFor(() => expect(createRule).toHaveBeenCalledTimes(1));
    expect(createRule.mock.calls[0]![0]).toMatchObject({ expression: 'app.main.status != online' });
    // What a rule watches is read off its expression, never sent.
    expect(createRule.mock.calls[0]![0]).not.toHaveProperty('type');
  });

  it('sends the wait and the summary, and refuses a wait that is not whole seconds', async () => {
    createRule.mockResolvedValue({ id: 'r2' });
    const user = await openForm();

    await user.type(screen.getByLabelText(/name/i), 'CPU hot');
    await user.type(screen.getByLabelText(/expression/i), 'app.*.cpu > 90');
    await user.type(screen.getByLabelText(/fire after/i), '1.5');
    await user.click(screen.getByRole('button', { name: /create|save/i }));
    expect(await screen.findByText(/forDuration: whole seconds/i)).toBeInTheDocument();
    expect(createRule).not.toHaveBeenCalled();

    await user.clear(screen.getByLabelText(/fire after/i));
    await user.type(screen.getByLabelText(/fire after/i), '300');
    await user.type(screen.getByLabelText(/summary/i), 'CPU above 90% for five minutes');
    await user.click(screen.getByRole('button', { name: /create|save/i }));

    await waitFor(() => expect(createRule).toHaveBeenCalledTimes(1));
    expect(createRule.mock.calls[0]![0]).toMatchObject({ forDuration: 300, summary: 'CPU above 90% for five minutes' });
  });

  it('suggests a form that actually works', async () => {
    // The placeholder is the first thing an operator copies. It used to
    // suggest `cpu_percent > 90`, which the evaluator cannot read.
    await openForm();

    const field = screen.getByLabelText(/expression/i);
    const placeholder = field.getAttribute('placeholder') ?? '';
    const { isAlertExpressionParseable } = await import('../../src/shared/alert-expression.js');

    expect(placeholder).not.toBe('');
    expect(isAlertExpressionParseable(placeholder.replace(/^e\.g\.\s*/, ''))).toBe(true);
  });
});

describe('a rule opened for editing', () => {
  it('fills the form with its fields, and saves what the daemon reads', async () => {
    listed = [
      {
        id: 'r9',
        revision: 'd'.repeat(64),
        name: 'CPU above 90%',
        expression: 'app.*.cpu > 90',
        type: 'metric',
        severity: 'warning',
        forDuration: 300,
        summary: 'Hot for five minutes',
        enabled: true,
        lastEvaluatedAt: null,
        createdAt: '2026-09-24T10:00:00.000Z',
        updatedAt: '2026-09-24T10:00:00.000Z',
      },
    ];
    updateRule.mockResolvedValue(listed[0]);
    const { default: AlertsPage } = await import('../../webapp/src/pages/alerts.js');
    const user = userEvent.setup();
    render(<AlertsPage />);

    await user.click(await screen.findByRole('button', { name: /edit rule/i }));
    expect(screen.getByLabelText(/fire after/i)).toHaveValue('300');
    expect(screen.getByLabelText(/summary/i)).toHaveValue('Hot for five minutes');

    await user.clear(screen.getByLabelText(/fire after/i));
    await user.type(screen.getByLabelText(/fire after/i), '600');
    await user.click(screen.getByRole('button', { name: /save rule/i }));

    await waitFor(() => expect(updateRule).toHaveBeenCalledTimes(1));
    expect(updateRule.mock.calls[0]![0]).toEqual({
      id: 'r9',
      expectedRevision: 'd'.repeat(64),
      name: 'CPU above 90%',
      expression: 'app.*.cpu > 90',
      severity: 'warning',
      forDuration: 600,
      summary: 'Hot for five minutes',
      enabled: true,
    });
    expect(createRule).not.toHaveBeenCalled();
  });
});
