// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { LAYOUT_KEY, blankBoard, matchesPanel, type DashboardPanel } from 'src/utils/dashboard-layout';
import DashboardBuilderPage from './dashboard-builder';

const { scope, grants, rpc } = vi.hoisted(() => ({
  scope: { activeProject: null as string | null, activeStack: null, namespacePrefix: '' },
  grants: new Set<string>(),
  rpc: { status: vi.fn(), series: vi.fn(), nodes: vi.fn(), stacks: vi.fn() },
}));
vi.mock('src/hooks/use-stack-context', () => ({ useStackContext: () => scope }));
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ can: (grant: string) => grants.has(grant), snapshot: { userId: 'reader' } }),
}));
vi.mock('src/netron/client', () => ({
  daemon: { status: rpc.status }, metrics: { querySeries: rpc.series },
  project: { listStacks: rpc.stacks }, nodes: { listNodes: rpc.nodes },
}));
vi.mock('@omnitron-dev/prism/components/chart', () => ({ Chart: () => null, useChart: () => ({}) }));

const panel: DashboardPanel = { id: 'cpu', type: 'stat', title: 'Traffic', size: 'small', config: { metric: 'total_cpu' } };
const layout = (panels: DashboardPanel[]) => JSON.stringify([{ ...blankBoard('My workspace'), panels }]);
const view = () => <MemoryRouter><DashboardBuilderPage /></MemoryRouter>;
beforeEach(() => {
  vi.clearAllMocks();
  grants.clear();
  scope.activeProject = null;
  grants.add('OmnitronDaemon.status');
  rpc.status.mockResolvedValue({ apps: [] });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

it('searches titles, metric names, app filters and widths together without changing the layout', () => {
  const input = { ...panel, config: { ...panel.config, app: 'indexer' } };
  expect(matchesPanel(input, 'indexer CPU compact tRaFfic')).toBe(true);
  expect(matchesPanel(input, 'worker CPU')).toBe(false);
  expect(input.title).toBe('Traffic');
});

it('keeps missing CPU and memory distinct from measured zero and an absent named app distinct from no errors', async () => {
  localStorage.setItem(LAYOUT_KEY, layout([panel,
    { ...panel, id: 'ram', title: 'RAM', config: { metric: 'total_memory' } },
    { ...panel, id: 'errors', title: 'Restarts', type: 'recent-errors', config: { app: 'worker' } },
  ]));
  const app = { name: 'catalog/dev/api', status: 'stopped', cpu: 0, memory: 0, restarts: 0 };
  rpc.status.mockResolvedValueOnce({ apps: [app] }).mockResolvedValue({ apps: [{ ...app, status: 'online' }] });
  render(view());
  await screen.findByText('No matching application in this scope.');
  expect(screen.getAllByText('—')).toHaveLength(2);
  expect(screen.queryByText('0.0%')).toBeNull();
  expect(screen.queryByText(/No observed failures/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh dashboard' }));
  await screen.findByText('0.0%');
  expect(rpc.status).toHaveBeenCalledTimes(2);
});

it('reads local history once without a node grant and removes it when stack access disappears', async () => {
  grants.add('OmnitronProject.listStacks').add('OmnitronMetrics.querySeries');
  scope.activeProject = 'catalog';
  localStorage.setItem(LAYOUT_KEY, layout([
    { ...panel, type: 'cpu-chart', config: {} },
    { ...panel, id: 'ram', title: 'RAM', type: 'memory-chart', config: {} },
  ]));
  rpc.stacks.mockResolvedValue([{ name: 'dev', type: 'local', apps: [], nodes: [] }]);
  rpc.series.mockResolvedValue([
    { name: 'cpu_percent', app: 'catalog/dev/api', labels: {}, points: [{ timestamp: Date.now(), value: 18 }] },
    { name: 'cpu_percent', app: 'catalog/dev/agent', labels: { node: 'remote' }, points: [{ timestamp: Date.now(), value: 46 }] },
  ]);
  const rendered = render(view());
  await screen.findByRole('button', { name: /api, 18\.0%/ });
  expect(screen.queryByRole('button', { name: /agent, 46\.0%/ })).toBeNull();
  expect(rpc.series).toHaveBeenCalledTimes(1);
  expect(rpc.nodes).not.toHaveBeenCalled();
  expect(rpc.status).not.toHaveBeenCalled();
  grants.delete('OmnitronProject.listStacks');
  rendered.rerender(view());
  expect(screen.queryByRole('button', { name: /api, 18\.0%/ })).toBeNull();
  expect(screen.getAllByText(/no permission to read this source/)).toHaveLength(2);
});

it('blocks replacement even when another layout was written before the storage event arrived', async () => {
  localStorage.setItem(LAYOUT_KEY, layout([panel]));
  render(view());
  fireEvent.click(screen.getByRole('button', { name: 'Edit layout' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Edit layout' }));
  fireEvent.click(dialog.getByRole('button', { name: /Remove Traffic/ }));
  const updated = layout([{ ...panel, title: 'External' }]);
  localStorage.setItem(LAYOUT_KEY, updated);
  fireEvent.click(dialog.getByRole('button', { name: 'Save layout' }));
  await dialog.findByText(/Layouts changed in another tab/);
  expect(localStorage.getItem(LAYOUT_KEY)).toBe(updated);
  expect(JSON.parse((dialog.getByLabelText('Draft layout JSON') as HTMLTextAreaElement).value).board.panels).toEqual([]);
});

it('applies a storage clear and never overwrites a malformed external layout', async () => {
  const old = layout([panel]);
  localStorage.setItem(LAYOUT_KEY, old);
  render(view());
  await screen.findByText('Traffic');
  act(() => {
    localStorage.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
  });
  await waitFor(() => expect(screen.queryByText('Traffic')).toBeNull());
  act(() => {
    localStorage.setItem(LAYOUT_KEY, 'broken');
    window.dispatchEvent(new StorageEvent('storage', { key: LAYOUT_KEY, newValue: 'broken' }));
  });
  await screen.findByText(/Unable to read changed layouts/);
  fireEvent.click(screen.getByRole('button', { name: 'Edit layout' }));
  expect(within(await screen.findByRole('dialog', { name: 'Edit layout' })).getByRole('button', { name: 'Save layout' }).hasAttribute('disabled')).toBe(true);
  expect(localStorage.getItem(LAYOUT_KEY)).toBe('broken');
});
