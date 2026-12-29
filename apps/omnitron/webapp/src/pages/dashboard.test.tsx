// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { MemoryRouter } from 'react-router-dom';
import type { IStackInfo } from '@omnitron-dev/omnitron/dto/services';
import { useProjectStore } from 'src/stores/project.store';
import { useRealtimeStore } from 'src/stores/realtime.store';
import Dashboard from './dashboard';

const { grants, list, getSnapshot } = vi.hoisted(() => ({
  grants: new Set<string>(),
  list: vi.fn(),
  getSnapshot: vi.fn(),
}));

vi.mock('src/netron/client', () => ({ daemon: { list }, metrics: { getSnapshot }, project: {} }));
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ snapshot: { userId: 'reader' }, can: (permission: string) => grants.has(permission) }),
}));

const theme = createTheme();
const show = (path = '/') => render(
  <ThemeProvider theme={theme}>
    <MemoryRouter initialEntries={[path]}><Dashboard /></MemoryRouter>
  </ThemeProvider>
);
const app = {
  name: 'search', handleKey: 'sample/dev/search', status: 'online' as const, pid: 1, instances: 1,
  cpu: 0, memory: 0, uptime: 0, restarts: 0, port: null,
};
const stack: IStackInfo = {
  name: 'dev', type: 'local', config: { type: 'local' }, status: 'running', apps: [app],
  infrastructure: { ready: true, services: {} }, nodes: [], portRange: null, startedAt: null, attachedAt: null, uptime: 0,
};

beforeEach(() => {
  grants.clear();
  useRealtimeStore.setState({ appEvents: [] });
  list.mockReset().mockResolvedValue([]);
  getSnapshot.mockReset().mockResolvedValue({ apps: {} });
  useProjectStore.setState({ projects: [], stacksByProject: { sample: [] }, stackReadErrors: {} });
});

describe('Overview inventory and readings', () => {
  it('sorts measured zeros ahead of stopped placeholders and breaks ties by name', () => {
    grants.add('OmnitronProject.listStacks');
    useProjectStore.setState({ stacksByProject: { sample: [{ ...stack, apps: [
      { ...app, name: 'beta', handleKey: 'sample/dev/beta', cpu: 7, memory: 0 },
      { ...app, name: 'alpha', handleKey: 'sample/dev/alpha', cpu: 99, memory: 99, pid: null, instances: 0, status: 'stopped', restarts: 9 },
      { ...app, name: 'gamma', handleKey: 'sample/dev/gamma', cpu: 7, memory: 50, health: 'degraded' },
    ] }] } });
    show('/projects/sample');
    const selector = screen.getByRole('combobox', { name: 'Sort applications' });
    const order = () => screen.getAllByRole('rowheader').map(cell => cell.textContent?.match(/alpha|beta|gamma/)?.[0]);
    expect(order()).toEqual(['gamma', 'alpha', 'beta']);
    for (const [value, expected] of [
      ['cpu', ['beta', 'gamma', 'alpha']],
      ['memory', ['gamma', 'beta', 'alpha']],
      ['name', ['alpha', 'beta', 'gamma']],
      ['restarts', ['alpha', 'beta', 'gamma']],
    ]) {
      fireEvent.change(selector, { target: { value } });
      expect(order()).toEqual(expected);
    }
    expect(list).not.toHaveBeenCalled();
    expect(getSnapshot).not.toHaveBeenCalled();
  });

  it('surfaces only in-scope issues and labels the last known readings', () => {
    grants.add('OmnitronProject.listStacks');
    useProjectStore.setState({ stacksByProject: { sample: [
      { ...stack, apps: [{ ...app, health: 'unhealthy' }] },
      { ...stack, name: 'other', notUp: ['Unrelated warning'] },
    ] } });
    show('/projects/sample?stack=dev');
    const issues = screen.getByRole('region', { name: 'Stack issues (1)' });
    expect(issues).toHaveTextContent('search · Unhealthy');
    expect(within(issues).getByRole('link', { name: 'Inspect stack dev' })).toHaveAttribute('href', '/projects/sample/stacks/dev');
    expect(screen.queryByText('Unrelated warning')).not.toBeInTheDocument();
    act(() => { useProjectStore.setState({ stackReadErrors: { sample: 'No response' } }); });
    expect(screen.getByRole('region', { name: 'Last known stack issues (1)' })).toBeVisible();
    act(() => { useProjectStore.setState({ stacksByProject: { sample: [stack] }, stackReadErrors: {} }); });
    expect(screen.queryByText(/stack issues/i)).not.toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();
    expect(getSnapshot).not.toHaveBeenCalled();
  });

  it('bounds issue rows and keeps intentionally stopped stacks quiet', () => {
    grants.add('OmnitronProject.listStacks');
    useProjectStore.setState({ stacksByProject: { sample: [
      ...['one', 'two', 'three', 'four'].map(name => ({ ...stack, name, apps: [], notUp: ['Storage unavailable'] })),
      { ...stack, name: 'paused', status: 'stopped', apps: [] },
    ] } });
    show('/projects/sample');
    const issues = within(screen.getByRole('region', { name: 'Stack issues (4)' }));
    expect(issues.getAllByRole('listitem')).toHaveLength(3);
    expect(issues.getAllByText('Storage unavailable')).toHaveLength(3);
    expect(screen.getByRole('link', { name: 'View all stacks' })).toHaveAttribute('href', '/projects/sample/stacks');
  });

  it('hides inventory and tools when the viewer cannot read them', () => {
    show();
    expect(screen.getByText(/unavailable with your current access/)).toBeVisible();
    expect(screen.queryByLabelText('Workspace summary')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Metrics' })).not.toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();
    expect(getSnapshot).not.toHaveBeenCalled();
  });

  it('reads once when arriving after a burst of lifecycle events and refreshes on a fresh event', async () => {
    grants.add('OmnitronDaemon.list');
    const event = { name: app.handleKey, pid: 1, status: 'online', timestamp: 1 };
    useRealtimeStore.setState({ appEvents: [event] });
    show();
    await screen.findByText('No applications on this daemon.');
    expect(list).toHaveBeenCalledTimes(1);
    await act(async () => useRealtimeStore.setState({ appEvents: [{ ...event, timestamp: 2 }] }));
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('does not turn an empty read into zero CPU and memory measurements', async () => {
    grants.add('OmnitronDaemon.list').add('OmnitronMetrics.getSnapshot');
    show();
    await screen.findByText('No applications on this daemon.');
    expect(screen.queryByText('0.0%')).not.toBeInTheDocument();
    expect(screen.queryByText('0 B')).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(getSnapshot).not.toHaveBeenCalled();
  });

  it('keeps observed zeros without assigning a standalone process to a fictional stack', async () => {
    grants.add('OmnitronDaemon.list');
    list.mockResolvedValue([{ ...app, workspace: null }]);
    show();
    const summary = within(await screen.findByLabelText('Workspace summary'));
    expect(summary.getByRole('heading', { name: '0' })).toHaveAccessibleDescription('Known stacks');
    expect(summary.getByText('0.0%')).toBeVisible();
    expect(summary.getByText('0 B')).toBeVisible();
    expect(screen.queryByRole('link', { name: 'search' })).not.toBeInTheDocument();
    expect(getSnapshot).not.toHaveBeenCalled();
  });

  it('distinguishes a missing stack from an empty inventory and offers an authorized way out', () => {
    grants.add('OmnitronProject.listStacks');
    show('/projects/sample?stack=missing');
    expect(screen.getByText(/selected stack is missing/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'View all stacks' })).toHaveAttribute('href', '/projects/sample/stacks');
    expect(screen.queryByText('No applications in this selection.')).not.toBeInTheDocument();
    expect(list).not.toHaveBeenCalled();
  });

  it('keeps restart history but suppresses stopped placeholders and unused metric reads', () => {
    grants.add('OmnitronProject.listStacks').add('OmnitronMetrics.getSnapshot');
    const stopped = { ...app, status: 'stopped' as const, pid: null, instances: 0, restarts: 7 };
    useProjectStore.setState({ stacksByProject: { sample: [{ ...stack, status: 'stopped', apps: [stopped] }] } });
    show('/projects/sample?stack=dev');
    expect(screen.getByRole('link', { name: 'Metrics' })).toHaveAttribute('href', '/projects/sample/metrics?stack=dev');
    expect(screen.getByRole('row', { name: /search/ })).toHaveTextContent('7');
    expect(screen.queryByText('0.0%')).not.toBeInTheDocument();
    expect(screen.queryByText('0 B')).not.toBeInTheDocument();
    expect(screen.queryByText('Resource distribution')).not.toBeInTheDocument();
    expect(getSnapshot).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('intersects public stack and health filters locally and keeps totals scoped to the workspace', () => {
    grants.add('OmnitronProject.listStacks');
    const remote: IStackInfo = {
      ...stack, name: 'staging', type: 'remote', config: { type: 'remote' },
      apps: [{ ...app, handleKey: 'internal/test/search', health: 'unhealthy' }],
    };
    useProjectStore.setState({ stacksByProject: { sample: [stack, remote] } });
    show('/projects/sample');
    const filter = screen.getByRole('textbox', { name: 'Filter applications' });
    fireEvent.change(filter, { target: { value: ' DEV ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Needs attention (0)' }));
    expect(screen.getByText('No matching applications need attention.')).toBeVisible();
    fireEvent.keyDown(filter, { key: 'Escape' });
    expect(filter).toHaveFocus();
    expect(screen.getByText('Showing 1 of 2 applications')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open stack staging for search' })).toHaveAttribute('href', '/projects/sample/stacks/staging');
    expect(screen.getAllByRole('heading', { name: '2/2' })).toHaveLength(2);
    expect(list).not.toHaveBeenCalled();
    expect(getSnapshot).not.toHaveBeenCalled();
  });
});
