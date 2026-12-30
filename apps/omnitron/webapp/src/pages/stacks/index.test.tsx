// @vitest-environment happy-dom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { IStackInfo } from '@omnitron-dev/omnitron/dto/services';
import { useProjectStore } from 'src/stores/project.store';
import { stackAppFixture, stackFixture } from '../../../../test/helpers/stack-fixture';
import StacksPage from './index';
import StackDetailPage from './detail';

const api = vi.hoisted(() => ({
  grants: new Set<string>(), fetch: vi.fn(), remove: vi.fn(), start: vi.fn(), invoke: vi.fn(),
}));
vi.mock('src/netron/client', () => ({ daemonClient: { invoke: api.invoke }, project: {} }));
vi.mock('src/netron/release-wire', () => ({ releaseApi: {} }));
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ can: (permission: string) => api.grants.has(permission) }),
  Can: ({ permission, children }: { permission: string; children: ReactNode }) => api.grants.has(permission) ? children : null,
}));

const idle = stackFixture('dev');
const running = stackFixture('prod', {
  status: 'running', apps: [stackAppFixture('api', { status: 'online' })],
  health: { status: 'healthy', observedAt: null, apps: [{ name: 'api', node: 'local', status: 'healthy', checks: [] }] },
});
const seed = (stacks: IStackInfo[]) => {
  useProjectStore.setState({
    stacksByProject: { sample: stacks, other: [idle] }, stackNotices: {}, stackReadErrors: {}, pendingOps: {},
    fetchStacks: api.fetch, deleteStack: api.remove, startStack: api.start,
  });
};
const open = (stacks: IStackInfo[], suffix = '') => {
  seed(stacks);
  return render(<MemoryRouter initialEntries={['/projects/sample/stacks' + suffix]}><StacksPage /></MemoryRouter>);
};
const card = (name: string) => within(screen.getByRole('article', { name }));
const update = (stacks: IStackInfo[]) => act(() => useProjectStore.setState({ stacksByProject: { sample: stacks } }));

beforeEach(() => { api.grants.clear(); });
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('checks the store before starting and keeps the stale stack available for inspection', () => {
  api.grants.add('OmnitronProject.startStack');
  open([idle]);
  const start = card('dev').getByRole('button', { name: 'Start' });
  act(() => {
    useProjectStore.setState({ stackReadErrors: { sample: 'Offline' } });
    fireEvent.click(start);
  });
  expect(api.start).not.toHaveBeenCalled();
  expect(card('dev').queryByRole('button', { name: 'Start' })).toBeNull();
  expect(card('dev').getByRole('link', { name: 'dev' })).toHaveAttribute('href', '/projects/sample/stacks/dev');
});

it('filters the same observation by application and health without confusing online with healthy', () => {
  const failure = stackFixture('edge', {
    status: 'running', apps: [stackAppFixture('indexer', { status: 'online' })],
    health: { status: 'unhealthy', observedAt: null, apps: [
      { name: 'indexer', node: 'local', status: 'unhealthy', checks: [{ status: 'fail', name: 'db', message: 'Read timed out' }] },
    ] },
  });
  open([idle, running, failure]);
  expect(card('edge').getByText('1/1 apps online')).toBeVisible();
  expect(card('edge').getByText('Unhealthy')).toBeVisible();
  expect(card('edge').getByText('indexer · Read timed out')).toBeVisible();
  const toggle = screen.getByRole('button', { name: 'Needs attention (1)' });
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getAllByRole('article')).toHaveLength(1);
  const input = screen.getByRole('textbox', { name: 'Search stacks' });
  fireEvent.change(input, { target: { value: 'api' } });
  expect(screen.getByText('No matching stacks need attention')).toBeVisible();
  fireEvent.change(input, { target: { value: 'INDEXER' } });
  expect(screen.getByRole('status')).toHaveTextContent('Showing 1 of 3 stacks');
  expect(card('edge').getByRole('link', { name: 'edge' })).toHaveAttribute('href', '/projects/sample/stacks/edge');
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(input).toHaveFocus();
  expect(input).toHaveValue('');
  update([idle, running]);
  expect(screen.getByRole('button', { name: 'Needs attention (0)' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  expect(screen.getAllByRole('article')).toHaveLength(2);
  expect(api.fetch).toHaveBeenCalledOnce();
  expect(api.invoke).not.toHaveBeenCalled();
});

it('uses placement evidence over connectivity and surfaces configuration drift on an answering peer', () => {
  const peer = { host: 'east', port: 9700, label: 'Cluster A', connected: true, daemonRole: 'slave' as const,
    role: 'app', lastSeen: null, syncStatus: null };
  const placement = { host: peer.host, port: peer.port, nodeKey: 'east:9700', label: null, observedAt: null,
    appsObserved: true, apps: [], infrastructureObserved: true, errors: [] };
  const remote = stackFixture('cluster', {
    type: 'cluster', status: 'running', config: { type: 'cluster' }, nodes: [peer, { ...peer, host: 'west' }],
    placements: [
      { ...placement, infrastructure: { ready: false, services: {},
        preservationIssues: [{ code: 'bind', state: 'blocked', resource: 'gateway', message: 'Changed bind' }] } },
      { ...placement, host: 'west', nodeKey: 'west:9700', appsObserved: false, infrastructureObserved: false, infrastructure: null },
    ],
  });
  open([idle, remote]);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'WEST' } });
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(card('cluster').getByText('Inventory incomplete · 1/2 nodes observed')).toBeVisible();
  expect(card('cluster').getByText('east:9700 / gateway: Changed bind')).toBeVisible();
  expect(card('cluster').queryByText(/0\/0|No applications reported/)).toBeNull();
});

it('reveals stopped imports while searching and retains the public name for navigation and actions', () => {
  api.grants.add('OmnitronProject.startStack');
  const imported = stackFixture('experiment', { runtimeScope: { project: 'subproject', stack: 'local' } });
  open([idle, imported]);
  const imports = () => screen.getByRole('button', { name: 'Imported stacks (1)' });
  expect(imports()).toHaveAttribute('aria-expanded', 'false');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'experiment' } });
  expect(imports()).toHaveAttribute('aria-expanded', 'true');
  expect(card('experiment').getByRole('link', { name: 'experiment' })).toHaveAttribute('href', '/projects/sample/stacks/experiment');
  fireEvent.click(card('experiment').getByRole('button', { name: 'Start' }));
  expect(api.start).toHaveBeenCalledExactlyOnceWith('sample', 'experiment');
});

it('provides a keyboard-accessible return from a missing stack without inventing an empty project', () => {
  open([idle], '?stack=absent');
  expect(screen.getByText('Stack unavailable')).toBeVisible();
  expect(screen.getByRole('link', { name: 'View all stacks' })).toHaveAttribute('href', '/projects/sample/stacks');
  expect(screen.queryByText('No stacks')).toBeNull();
});

it('exposes a read-only prerequisite review in the stack menu without issuing lifecycle actions', async () => {
  api.grants.add('OmnitronProject.diagnoseStack');
  api.invoke.mockResolvedValue({ status: 'ready', checkedAt: '2026-01-01T00:00:00Z', durationMs: 12, checks: [], deferred: [] });
  open([idle]);
  fireEvent.click(card('dev').getByRole('button', { name: 'More actions for dev' }));
  expect(screen.queryByRole('menuitem', { name: /Delete/ })).toBeNull();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Check start prerequisites' }));
  expect(await screen.findByText('Prerequisites verified')).toBeVisible();
  expect(api.invoke).toHaveBeenCalledExactlyOnceWith('daemon', 'OmnitronProject', 'diagnoseStack',
    [{ project: 'sample', stack: 'dev' }], { timeout: 120_000 });
  expect(api.start).not.toHaveBeenCalled();
});

it('never offers a local release selection on a managed allocation or deletion of a selected release', () => {
  api.grants.add('OmnitronProject.deleteStack').add('OmnitronProject.startStack');
  const managed = stackFixture('managed', { config: { type: 'local', managedOrigin: { project: 'sample', stack: 'cluster' },
    release: { mode: 'required' } } });
  const selected = stackFixture('pinned', { selectedRelease: { id: 'r1', manifestSha256: 'c'.repeat(64) } });
  open([managed, selected, stackFixture('new', { config: { type: 'local', release: { mode: 'required' } } })]);
  expect(card('managed').getByText('Deploy from sample/cluster')).toBeVisible();
  expect(card('managed').queryByRole('button', { name: /Deploy/ })).toBeNull();
  expect(card('pinned').getByRole('button', { name: 'Start' })).toBeVisible();
  expect(card('pinned').queryByRole('button', { name: /More actions/ })).toBeNull();
  expect(card('new').getByRole('button', { name: 'Deploy release…' })).toBeVisible();
});

it('rechecks deletion at confirmation when the inventory, ownership or state changes', async () => {
  api.grants.add('OmnitronProject.deleteStack');
  open([idle]);
  fireEvent.click(card('dev').getByRole('button', { name: 'More actions for dev' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete stack…' }));
  const confirm = within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete stack' });
  expect(confirm).toBeEnabled();
  update([{ ...idle, status: 'running' }]);
  expect(confirm).toBeDisabled();
  update([idle]);
  act(() => {
    useProjectStore.setState({ stacksByProject: { sample: [{ ...idle, runtimeScope: { project: 'another', stack: 'dev' } }] } });
    // The store already holds a new binding, but React has not rendered the disabled button yet.
    fireEvent.click(confirm);
  });
  expect(api.remove).not.toHaveBeenCalled();
  expect(confirm).toBeDisabled();
  expect(screen.getByText('The stack has changed or is no longer available.')).toBeVisible();
  update([idle]);
  act(() => useProjectStore.setState({ stackReadErrors: { sample: 'Offline' } }));
  expect(confirm).toBeDisabled();
  fireEvent.click(confirm);
  expect(api.remove).not.toHaveBeenCalled();
});

function projectRouter(path: string) {
  api.grants.add('OmnitronProject.deleteStack');
  seed([idle]);
  const router = createMemoryRouter([
    { path: '/projects/:project/stacks', element: <StacksPage /> },
    { path: '/projects/:project/stacks/:name', element: <StackDetailPage /> },
  ], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

it('drops the open confirmation when switching to a project with the same stack name', async () => {
  const router = projectRouter('/projects/sample/stacks');
  fireEvent.click(card('dev').getByRole('button', { name: 'More actions for dev' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete stack…' }));
  const button = within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete stack' });
  await act(() => router.navigate('/projects/other/stacks'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(card('dev').getByRole('link')).toHaveAttribute('href', '/projects/other/stacks/dev');
  fireEvent.click(button);
  expect(api.remove).not.toHaveBeenCalled();
});

it('does not navigate back to the old project when an earlier delete completes in another workspace', async () => {
  let finish!: () => void;
  api.remove.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
  const router = projectRouter('/projects/sample/stacks/dev');
  fireEvent.click(screen.getByRole('tab', { name: 'Configuration & actions' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete stack…' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete stack' }));
  expect(api.remove).toHaveBeenCalledExactlyOnceWith('sample', 'dev');
  await act(() => router.navigate('/projects/other/stacks/dev'));
  await act(async () => { finish(); });
  expect(router.state.location.pathname).toBe('/projects/other/stacks/dev');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps an in-flight delete single while the confirmation is pending', async () => {
  api.grants.add('OmnitronProject.deleteStack');
  api.remove.mockReturnValue(new Promise(() => {}));
  open([idle]);
  fireEvent.click(card('dev').getByRole('button', { name: 'More actions for dev' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete stack…' }));
  const confirm = within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete stack' });
  fireEvent.click(confirm);
  expect(confirm).toBeDisabled();
  fireEvent.click(confirm);
  expect(api.remove).toHaveBeenCalledExactlyOnceWith('sample', 'dev');
});
