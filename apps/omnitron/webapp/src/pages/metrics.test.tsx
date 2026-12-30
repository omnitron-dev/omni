// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { readMetricHistory } from 'src/hooks/use-dashboard-sources';
import MetricsPage from './metrics';

const { grants, processes, applications, stacks, series, nodes } = vi.hoisted(() => ({
  grants: new Set<string>(), processes: vi.fn(), applications: vi.fn(), stacks: vi.fn(), series: vi.fn(),
  nodes: vi.fn(),
}));
vi.mock('src/netron/client', () => ({
  daemon: { list: processes }, project: { getProjectApps: applications, listStacks: stacks },
  metrics: { querySeries: series }, nodes: { listNodes: nodes },
}));
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ snapshot: { userId: 'reader' }, can: (permission: string) => grants.has(permission) }),
}));
vi.mock('src/hooks/use-stack-context', () => ({
  useStackContext: () => ({ activeProject: 'catalog', activeStack: 'preview', namespacePrefix: 'catalog/preview/' }),
}));
vi.mock('@omnitron-dev/prism/components/chart', () => ({ Chart: () => null, useChart: () => ({}) }));

const view = () => <MemoryRouter><MetricsPage /></MemoryRouter>;
const app = { name: 'api', handleKey: 'catalog/preview/api', stack: 'preview', stackType: 'local', status: 'stopped', cpu: 0, memory: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  grants.clear();
  grants.add('OmnitronProject.getProjectApps').add('OmnitronDaemon.list').add('OmnitronMetrics.querySeries');
  applications.mockResolvedValue([app]);
  stacks.mockResolvedValue([{ name: 'preview', type: 'local', apps: [app], nodes: [] }]);
  series.mockResolvedValue([{ name: 'cpu_percent', app: app.handleKey, labels: {}, points: [{ timestamp: Date.now(), value: 9 }] }]);
});
afterEach(cleanup);

it('distinguishes daemon charts from global node comparisons and respects node grants', async () => {
  const query = { activeProject: null, activeStack: null, window: '5m', canNodes: true } as const;
  const local = { name: 'cpu_percent', app: 'api', labels: {}, points: [] };
  const remote = { ...local, labels: { node: 'east' } };
  series.mockResolvedValue([local, remote]);
  nodes.mockResolvedValue([{ id: 'east', name: 'Reporting node' }]);
  const dashboard = await readMetricHistory({ ...query, globalScope: 'daemon' });
  expect(dashboard.series).toEqual([local]);
  const limited = await readMetricHistory({ ...query, globalScope: 'all', canNodes: false });
  expect(limited.names).toEqual({});
  expect(nodes).not.toHaveBeenCalled();
  const all = await readMetricHistory({ ...query, globalScope: 'all' });
  expect(all.series).toEqual([local, remote]);
  expect(all.names).toEqual({ east: 'Reporting node' });
  expect(nodes).toHaveBeenCalledTimes(1);
  expect(stacks).not.toHaveBeenCalled();
});

it('does not ask for controller processes or unscoped history when only a project inventory can be verified', async () => {
  render(view());
  await screen.findByText('0/1');
  expect(screen.getAllByText('—')).toHaveLength(2);
  expect(screen.getByText(/history needs access to the stack inventory/)).toBeTruthy();
  applications.mockResolvedValue([{ ...app, status: 'online' }]);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh metrics' }));
  await screen.findByText('1/1');
  expect(screen.getByText('0.0%')).toBeTruthy();
  expect(screen.getByText('0 B')).toBeTruthy();
  expect(applications).toHaveBeenCalledTimes(2);
  expect(processes).not.toHaveBeenCalled();
  expect(stacks).not.toHaveBeenCalled();
  expect(series).not.toHaveBeenCalled();
});

it('clears a selected source and pending history immediately on loss of project scope', async () => {
  grants.add('OmnitronProject.listStacks');
  const rendered = render(view());
  const source = await screen.findByRole('button', { name: /catalog\/preview\/api/ });
  fireEvent.click(source);
  expect(source.getAttribute('aria-pressed')).toBe('true');
  let done!: () => void;
  const pending = new Promise<void>(resolve => { done = resolve; });
  series.mockImplementationOnce(async () => {
    await pending;
    return [{ name: 'cpu_percent', app: app.handleKey, labels: {}, points: [{ timestamp: Date.now(), value: 76 }] }];
  });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh metrics' }));
  await waitFor(() => expect(series).toHaveBeenCalledTimes(2));
  grants.delete('OmnitronProject.listStacks');
  rendered.rerender(view());
  expect(screen.queryByRole('group', { name: 'Sources on both charts' })).toBeNull();
  done();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh metrics' }).hasAttribute('disabled')).toBe(false));
  expect(screen.queryByText(/catalog\/preview\/api|76\.0%/)).toBeNull();
  expect(series).toHaveBeenCalledTimes(2);
});
