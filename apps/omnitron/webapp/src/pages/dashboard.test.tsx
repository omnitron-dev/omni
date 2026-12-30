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
  it('groups by public owner, includes unassigned processes and reveals filtered rows without requests', async () => {
    grants.add('OmnitronDaemon.list').add('OmnitronDaemon.getApp');
    list.mockResolvedValue([
      { ...app, name: 'internal/local/api', workspace: { project: 'Amber', stack: 'dev' } },
      { ...app, name: 'Blue/test/api', workspace: { project: 'Blue', stack: 'test' } },
      { ...app, name: 'Amber/test/worker', workspace: { project: 'Amber', stack: 'test' }, status: 'crashed' },
      { ...app, name: 'Blue/test/other', workspace: null },
    ]);
    show();
    const table = within(await screen.findByRole('table', { name: 'Applications' }));
    const amber = within(table.getByRole('rowgroup', { name: 'Project Amber' }));
    expect(amber.getByRole('button')).toHaveTextContent('1/2 online');
    expect(amber.getByRole('button')).toHaveTextContent('1 issue');
    expect(amber.getByRole('link', { name: 'api' })).toHaveAttribute('href', '/projects/Amber/apps/dev/api');
    expect(within(table.getByRole('rowgroup', { name: 'Project Blue' })).getAllByRole('rowheader')).toHaveLength(1);
    expect(table.getByRole('rowgroup', { name: 'Unassigned processes' })).toHaveTextContent('other');
    fireEvent.click(amber.getByRole('button'));
    expect(amber.queryByRole('link')).not.toBeInTheDocument();
    expect(amber.getByRole('button')).toHaveAttribute('aria-expanded', 'false');
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter applications' }), { target: { value: 'amber dev' } });
    expect(amber.getByRole('link', { name: 'api' })).toBeVisible();
    expect(table.queryByRole('rowgroup', { name: 'Project Blue' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    expect(table.queryByRole('rowgroup', { name: 'Project Amber' })).not.toBeInTheDocument();
    expect(table.getAllByRole('rowheader')).toHaveLength(1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(getSnapshot).not.toHaveBeenCalled();
  });

  it('gives folded projects a single page slot and leaves incidents and unassigned processes open', async () => {
    grants.add('OmnitronDaemon.status').add('OmnitronDaemon.list').add('OmnitronProject.listStacks');
    const bulk = Array.from({ length: 61 }, (_, index) => ({
      ...app, name: 'internal/local/app-' + index, workspace: { project: 'West', stack: index ? 'dev' : 'test' },
    }));
    list.mockResolvedValue([
      ...bulk,
      { ...app, name: 'East/dev/zebra', workspace: { project: 'East', stack: 'dev' } },
      { ...app, name: 'Service/dev/worker', workspace: { project: 'Service', stack: 'dev' }, status: 'crashed' },
      { ...app, name: 'loose', workspace: null },
    ]);
    show();
    const table = within(await screen.findByRole('table', { name: 'Applications' }));
    const west = within(table.getByRole('rowgroup', { name: 'Project West' }));
    expect(west.getByRole('button')).toHaveAttribute('aria-expanded', 'false');
    expect(west.getByRole('button')).toHaveTextContent('dev · test');
    expect(west.getByRole('link', { name: 'Open project West' })).toHaveAttribute('href', '/projects/West');
    expect(table.getByRole('link', { name: 'Open project East' })).toBeVisible();
    expect(table.getAllByRole('rowheader').map(cell => cell.textContent)).toEqual([
      expect.stringContaining('worker'), expect.stringContaining('loose'),
    ]);
    expect(within(table.getByRole('rowgroup', { name: 'Unassigned processes' })).queryByRole('link')).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Application pages' })).toBeNull();

    fireEvent.click(west.getByRole('button'));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(west.getAllByRole('rowheader')).toHaveLength(30);
    fireEvent.click(west.getByRole('button'));
    expect(west.getByRole('button')).toHaveAttribute('aria-expanded', 'false');
    expect(table.getByRole('rowgroup', { name: 'Project East' })).toBeVisible();
    expect(screen.queryByRole('navigation', { name: 'Application pages' })).toBeNull();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('reveals search hits temporarily and restores manual folds after filtering or changing views', async () => {
    grants.add('OmnitronDaemon.list').add('OmnitronDaemon.getApp');
    list.mockResolvedValue([
      { ...app, name: 'internal/local/api', workspace: { project: 'Amber', stack: 'dev' } },
      { ...app, name: 'Blue/dev/jobs', workspace: { project: 'Blue', stack: 'dev' }, status: 'errored' },
    ]);
    show();
    const table = within(await screen.findByRole('table', { name: 'Applications' }));
    expect(table.queryByRole('link', { name: /Open project/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }));
    const search = screen.getByRole('textbox', { name: 'Filter applications' });
    fireEvent.change(search, { target: { value: 'amber' } });
    expect(table.getByRole('link', { name: 'api' })).toHaveAttribute('href', '/projects/Amber/apps/dev/api');
    fireEvent.click(table.getByRole('button', { name: /Amber/ }));
    expect(screen.queryByText(/Enter opens application/)).toBeNull();
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(search).toHaveFocus();
    expect(table.queryByRole('rowheader')).toBeNull();

    const attention = screen.getByRole('button', { name: 'Needs attention (1)' });
    fireEvent.click(attention);
    expect(table.getByRole('link', { name: 'jobs' })).toBeVisible();
    fireEvent.click(attention);
    expect(table.queryByRole('rowheader')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    expect(table.getAllByRole('rowheader')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'By project' }));
    expect(table.queryByRole('rowheader')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand all' }));
    expect(table.getAllByRole('rowheader')).toHaveLength(2);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('shows changes needing attention alongside the serving process, without per-app reads', async () => {
    grants.add('OmnitronDaemon.list');
    const watch = { observedAt: Date.now(), definitionRevision: 1, attempt: 5, accepted: 4 };
    list.mockResolvedValue(Array.from({ length: 14 }, (_, i) => {
      const project = i < 7 ? 'north' : i < 10 ? 'west' : 'east';
      return { ...app, name: project + '/dev/app-' + i, workspace: { project, stack: 'dev' }, generation: 'first',
        watch: { ...watch, state: i === 0 ? 'failed' : i === 9 ? 'pending' : 'disabled' } };
    }));
    show();
    const table = within(await screen.findByRole('table', { name: 'Applications' }));
    expect(table.getByRole('button', { name: /east/ })).toHaveAttribute('aria-expanded', 'false');
    expect(table.getByText(/Update pending/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Needs attention (1)' }));
    expect(table.getAllByRole('rowheader')).toHaveLength(1);
    expect(table.getByText(/Update failed/).closest('tr')).toHaveTextContent('online');
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('keeps every deployment reachable when a large project spans pages', async () => {
    grants.add('OmnitronDaemon.list');
    list.mockResolvedValue(Array.from({ length: 32 }, (_, index) => ({
      ...app, name: 'West/dev/app-' + String(index).padStart(2, '0'), workspace: { project: 'West', stack: 'dev' },
    })));
    show();
    const group = within(await screen.findByRole('rowgroup', { name: 'Project West' }));
    expect(group.getAllByRole('rowheader')).toHaveLength(30);
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(group.getAllByRole('rowheader')).toHaveLength(2);
    expect(group.getByText('app-31')).toBeVisible();
    expect(group.getByRole('button')).toHaveTextContent('32/32 online');
  });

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
