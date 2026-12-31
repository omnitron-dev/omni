// @vitest-environment happy-dom
import { type ReactNode } from 'react';
import { createRoutesFromElements, matchRoutes, MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ConsoleAccess } from '@omnitron-dev/omnitron/dto/services';
import type { LayoutNavData } from '@omnitron-dev/prism/layouts';
import { useAccess, type RpcPermission } from 'src/auth/access';
import { useAuthStore } from 'src/auth/store';
import { workspaceBookmark } from 'src/stores/project.store';
import { Router, protectedRoutes } from './index';
import { consoleNavigation, consoleRoute, mayOpen, workspaceLanding } from './navigation';
import { workspaceLocation } from './workspace';

const system = { project: null, stack: null };
const project = { project: 'Example', stack: 'East' };
const links = (nav: LayoutNavData) => nav.flatMap(section => section.items.map(item => item.path));

it('keeps the workspace visible and distinguishes every compact destination', () => {
  for (const scope of [system, project]) {
    const nav = consoleNavigation(scope, () => true);
    expect(nav.filter(section => !section.collapsible).map(section => section.id)).toEqual(['workspace']);
    const icons = nav.flatMap(section => section.items.map(item => (item.icon as React.ReactElement).type));
    expect(new Set(icons).size).toBe(icons.length);
  }
});

it.each([
  ['/projects/%45xample/Apps/?stack=East', 'apps', 'page'],
  ['/projects/Example/apps/East/api', 'apps', 'location'],
  ['/projects/Example/stacks/East', 'stacks', 'location'],
  ['/projects/Example/Releases/v1', 'releases', 'location'],
  ['/processes/Example%2FEast%2Fapi', 'dashboard', 'location'],
  ['/traces?trace=one', 'traces', 'location'],
  ['/METRICS?time=hour', 'metrics', 'page'],
  ['/nodes/not-found', null, null],
  ['/projects/Example/apps/East', null, null],
])('selects only a valid current destination at %s', (path, id, current) => {
  const location = new URL(path!, 'https://console.invalid');
  const nav = consoleNavigation(workspaceLocation(location), () => true, location.pathname, location.search);
  const selected = nav.flatMap(section => section.items.filter(item => item.current));
  expect(selected.map(item => [item.id, item.current])).toEqual(id ? [[id, current]] : []);
});

it('connects every list and overview to its own protected route in each workspace', () => {
  const routes = createRoutesFromElements(protectedRoutes);
  const children = routes[0]!.children!;
  const nested = children.find(route => route.path === 'projects/:project')!;
  for (const scope of [system, project]) {
    const pages = (scope.project ? nested.children! : children).filter(route => !route.path?.includes(':') && route.path !== '*');
    const matched = links(consoleNavigation(scope, () => true)).map(path => {
      const current = new URL(path!, 'https://console.invalid');
      expect(workspaceLocation(current)).toMatchObject(scope);
      const route = matchRoutes(routes, current)?.at(-1)?.route;
      expect(route, path).toBeDefined();
      if (route?.path !== 'settings') expect(consoleRoute(current.pathname).permission, path).toBeDefined();
      return route?.id;
    });
    expect(matched.sort()).toEqual(pages.map(page => page.id).sort());
  }
});

it('keeps detail-only grants on the exact resource without exposing its catalogue', () => {
  const details: [string, RpcPermission][] = [
    ['/processes/Example%2FEast%2Fapi', 'OmnitronDaemon.getApp'],
    ['/projects/Example/apps/East/api?tab=logs', 'OmnitronDaemon.getApp'],
    ['/projects/Example/releases/BuildOne', 'OmnitronRelease.get'],
    ['/traces?trace=abc%2F123', 'OmnitronTraces.getTrace'],
    ['/nodes?node=worker', 'OmnitronNodes.getNodeDaemonStatus'],
    ['/pipelines?view=runs&run=one', 'OmnitronPipelines.getRunStatus'],
    ['/projects/Example/flows?team=one&proposal=two', 'OmnitronStudio.flowProposal'],
  ];
  for (const [path, permission] of details) {
    const location = new URL(path, 'https://console.invalid');
    const matched = matchRoutes(createRoutesFromElements(protectedRoutes), location);
    expect(matched?.at(-1)?.route.path, path).not.toBe('*');
    expect(matched, path).not.toBeNull();
    const scope = workspaceLocation(location);
    const can = (grant: RpcPermission) => grant === permission;
    const nav = consoleNavigation(scope, can, location.pathname, location.search);
    expect(nav.flatMap(section => section.items.filter(item => item.current)), path)
      .toMatchObject([{ path, current: 'page' }]);
    expect(links(consoleNavigation(scope, can)), path).toEqual(scope.project ? [] : ['/settings']);
  }
});

it('keeps remote containers reachable through a project without granting the system inventory', () => {
  const stacks = (grant: RpcPermission) => grant === 'OmnitronProject.listStacks';
  const containers = (grant: RpcPermission) => grant === 'OmnitronInfra.listContainers';
  const path = '/projects/Example/containers';
  expect(mayOpen(consoleRoute('/containers').permission, stacks)).toBe(false);
  expect(links(consoleNavigation(system, stacks, '/containers'))).not.toContain('/containers');
  expect(workspaceLanding(system, stacks, '/containers')?.path).not.toBe('/containers');
  expect(mayOpen(consoleRoute(path, '?stack=East').permission, stacks)).toBe(true);
  expect(links(consoleNavigation(project, stacks))).toContain(path + '?stack=East');
  expect(workspaceLanding(project, stacks, '/containers')?.path).toBe(path + '?stack=East');
  expect(links(consoleNavigation(system, containers))).toContain('/containers');
  expect(links(consoleNavigation({ ...project, stack: null }, containers))).toContain(path);
});

it('does not offer global history as project history or a partially authorized audit trail', () => {
  const global = (grant: RpcPermission) => grant === 'OmnitronPipelines.listRuns' || grant === 'OmnitronPipelines.listPipelines';
  expect(links(consoleNavigation(system, global))).toContain('/pipelines');
  expect(links(consoleNavigation(project, global))).toEqual([]);
  expect(links(consoleNavigation(project, grant => grant === 'OmnitronPipelines.listWorkspace')))
    .toEqual(['/projects/Example/pipelines?stack=East']);
  for (const partial of ['OmnitronAudit.available', 'OmnitronAudit.list']) {
    expect(links(consoleNavigation(system, grant => grant === partial, '/audit'))).not.toContain('/audit');
  }
});

// Keep the router, session guard, role checks, polling and page actions real.
// Replace the transport and the dashboard chrome, which makes unrelated reads.
const rpc = vi.hoisted(() => ({
  access: { describe: vi.fn<() => Promise<ConsoleAccess>>() },
  project: { getProjectApps: vi.fn() },
  daemon: { startApp: vi.fn(), getApp: vi.fn() },
  audit: { available: vi.fn(), list: vi.fn() },
  flows: { get: vi.fn(), list: vi.fn(), catalog: vi.fn() },
  studio: { workspace: vi.fn(), thread: vi.fn(), flowProposal: vi.fn() },
}));
vi.mock('src/netron/client', () => rpc);
vi.mock('src/stores/realtime.store', () => ({
  useRealtimeStore: (select: (state: object) => unknown) => select({ initialize: subscribe, appEvents: [] }),
}));
function subscribe() { return () => {}; }
vi.mock('@omnitron-dev/prism/layouts', () => ({
  DashboardLayout: ({ children }: { children: ReactNode }) => {
    const { refresh } = useAccess();
    return <><button onClick={() => void refresh()}>Check access</button>{children}</>;
  },
}));
vi.mock('src/components/console-keyboard', () => ({
  ConsoleKeyboard: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('src/pages/terminal', () => ({ default: () => <span>SSH pane</span> }));
vi.mock('src/pages/files', () => ({ default: () => <span>Files pane</span> }));

function grants(...allowed: RpcPermission[]): ConsoleAccess {
  return {
    userId: 'reader', role: 'admin', roles: [],
    capabilities: allowed.map(key => {
      const [service, method] = key.split('.');
      return { service: service!, method: method!, allowed: true, conditional: false, roles: ['admin'] };
    }),
  };
}

function visit(path: string) {
  render(<ThemeProvider theme={createTheme()}><MemoryRouter initialEntries={[path]}><Router /></MemoryRouter></ThemeProvider>);
}

beforeEach(() => {
  vi.resetAllMocks();
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  useAuthStore.setState({
    initialized: true, sessionId: 'session',
    user: { id: 'reader', username: 'reader', displayName: 'Reader', role: 'admin' },
  });
});
afterEach(cleanup);

it('waits for live grants, scopes the read and withdraws the exact handle action on revocation', async () => {
  let authorize!: (value: ConsoleAccess) => void;
  rpc.access.describe.mockReturnValueOnce(new Promise(resolve => { authorize = resolve; }));
  rpc.project.getProjectApps.mockResolvedValue([
    { name: 'api', stack: 'East', stackType: 'local', status: 'stopped', handleKey: 'Example/East/api' },
    { name: 'api', stack: 'West', stackType: 'local', status: 'stopped', handleKey: 'Example/West/api' },
  ]);
  visit('/PROjects/Ex%61mple/%41pps/?stack=East');
  expect(rpc.project.getProjectApps).not.toHaveBeenCalled();
  await act(async () => authorize(grants('OmnitronProject.getProjectApps', 'OmnitronDaemon.startApp')));
  const start = await screen.findByRole('button', { name: 'Start Example/East/api' }, { timeout: 10_000 });
  expect(rpc.project.getProjectApps).toHaveBeenCalledWith({ project: 'Example' });
  expect(screen.queryByRole('button', { name: 'Start Example/West/api' })).toBeNull();
  fireEvent.click(start);
  await waitFor(() => expect(rpc.daemon.startApp).toHaveBeenCalledWith({ name: 'Example/East/api' }));
  rpc.access.describe.mockResolvedValue(grants('OmnitronProject.getProjectApps'));
  fireEvent.click(screen.getByText('Check access'));
  await waitFor(() => expect(start.isConnected).toBe(false));
  expect(screen.getByText('api')).toBeTruthy();
  expect(rpc.daemon.startApp).toHaveBeenCalledTimes(1);
});

it.each(['?stack=East&stack=West', '?stack=East&stack=East', '?stack=&stack=West', '?stack=', '?stack=%20', '?stack=East%2Fapi'])(
  'rejects an ambiguous or invalid stack filter on project pages at %s', search => {
    for (const page of ['', '/apps', '/stacks', '/logs', '/containers', '/releases/v1', '/topology']) {
      expect(consoleRoute('/projects/Example' + page, search)).toMatchObject({ stack: null, invalid: true, stackFilter: false });
    }
    for (const detail of ['/stacks/East', '/apps/East/api']) {
      expect(consoleRoute('/projects/Example' + detail, search)).toMatchObject({ stack: 'East', invalid: false });
    }
    expect(consoleRoute('/logs', search)).toMatchObject({ stack: null, invalid: false });
  }
);

it('keeps commands and reads off an ambiguous address until a deliberate, permitted exit', async () => {
  const key = 'omnitron_workspace_routes:reader';
  const saved = JSON.stringify({ Example: '/projects/Example/apps?stack=West' });
  localStorage.setItem(key, saved);
  rpc.access.describe.mockResolvedValue(grants('OmnitronProject.listStacks', 'OmnitronProject.getProjectApps', 'OmnitronDaemon.startApp'));
  visit('/projects/Example/apps?stack=East&stack=West&app=one');
  const exit = await screen.findByRole('link', { name: 'Choose a stack' });
  expect(exit.getAttribute('href')).toBe('/projects/Example/stacks');
  expect(screen.queryByRole('button', { name: /^Start / })).toBeNull();
  expect(rpc.project.getProjectApps).not.toHaveBeenCalled();
  expect(rpc.daemon.startApp).not.toHaveBeenCalled();
  expect(localStorage.getItem(key)).toBe(saved);
});

it('offers the permitted parent without the bad filter when stack inventory is restricted', async () => {
  rpc.access.describe.mockResolvedValue(grants('OmnitronProject.getProjectApps'));
  visit('/projects/Example/apps?stack=&stack=West');
  const exit = await screen.findByRole('link', { name: 'Open Applications' });
  expect(exit.getAttribute('href')).toBe('/projects/Example/apps');
  expect(rpc.project.getProjectApps).not.toHaveBeenCalled();
});

it.each([
  ['/studio', 'team'], ['/studio', 'before'], ['/studio', 'tab'],
  ['/flows', 'flow'], ['/flows', 'new'], ['/flows', 'team'], ['/flows', 'proposal'], ['/flows', 'before'],
] as const)('rejects repeated %s parameters including identical or empty %s values', (path, key) => {
  for (const owner of ['', '/projects/Example']) {
    for (const values of ['one&' + key + '=two', 'one&' + key + '=one', '&' + key + '=two']) {
      const query = '?' + key + '=' + values;
      expect(consoleRoute(owner + path, query)).toMatchObject({ invalid: true, invalidParams: true, detail: false });
      const projectName = owner ? 'Example' : null;
      const saved = { [projectName ?? '__omnitron__']: owner + path + query };
      expect(workspaceBookmark(saved, projectName, () => true)).not.toBe(owner + path + query);
    }
  }
});

it.each([
  ['/projects/Example/%73tudio?team=a&t%65am=b&tab=chat&stack=East', 'Open Agent Studio', '/projects/Example/studio?stack=East'],
  ['/projects/Example/flows?team=a&proposal=b&proposal=c&stack=East#old', 'Open Flows', '/projects/Example/flows?stack=East'],
  ['/FLOWS?flow=a&flow=b', 'Open Flows', '/flows'],
] as const)('blocks ambiguous links before reading or replacing a saved route at %s', async (path, title, destination) => {
  const key = 'omnitron_workspace_routes:reader';
  const saved = JSON.stringify({ Example: '/projects/Example/studio?team=known', __omnitron__: '/flows?flow=known' });
  localStorage.setItem(key, saved);
  rpc.access.describe.mockResolvedValue(grants('OmnitronStudio.workspace', 'OmnitronStudio.thread',
    'OmnitronStudio.flowProposal', 'OmnitronFlows.list', 'OmnitronFlows.catalog', 'OmnitronFlows.get'));
  visit(path);
  const link = await screen.findByRole('link', { name: title });
  expect(link.getAttribute('href')).toBe(destination);
  expect(screen.getByText(/This link repeats a parameter/)).toBeTruthy();
  expect(localStorage.getItem(key)).toBe(saved);
  for (const read of [...Object.values(rpc.flows), ...Object.values(rpc.studio)]) expect(read).not.toHaveBeenCalled();
});

it('does not expose a detail-only link or confuse repeated levels and stack filters with repeated identifiers', () => {
  const can = (grant: RpcPermission) => grant === 'OmnitronFlows.get';
  expect(links(consoleNavigation(system, can, '/flows', '?flow=one&flow=two'))).toEqual(['/settings']);
  expect(consoleRoute('/flows', '?flow=one')).toMatchObject({ permission: 'OmnitronFlows.get', invalid: false });
  expect(consoleRoute('/projects/Example/logs', '?level=warn&level=error&stack=East')).toMatchObject({ invalid: false, stack: 'East' });
  expect(consoleRoute('/projects/Example/studio', '?team=a&team=b&stack=East&stack=West'))
    .toMatchObject({ invalid: true, invalidParams: false, invalidStackFilter: true, stack: null });
});

it('blocks a malformed project rather than reading a global inventory', async () => {
  rpc.access.describe.mockResolvedValue(grants('OmnitronProject.getProjectApps'));
  visit('/projects/Example%2FOther/apps');
  await screen.findByText('Invalid project or stack address.');
  expect(rpc.project.getProjectApps).not.toHaveBeenCalled();
});

it('offers a permitted exit from a revoked bookmark without fetching the detail or overwriting the last good URL', async () => {
  const key = 'omnitron_workspace_routes:reader';
  const last = { Example: '/projects/Example/apps?stack=West' };
  localStorage.setItem(key, JSON.stringify(last));
  rpc.access.describe.mockResolvedValue(grants('OmnitronProject.getProjectApps'));
  rpc.project.getProjectApps.mockResolvedValue([]);
  visit('/projects/Example/apps/East/api?tab=logs');
  const exit = await screen.findByRole('link', { name: 'Open Applications' });
  expect(exit.getAttribute('href')).toBe('/projects/Example/apps?stack=East');
  expect(localStorage.getItem(key)).toBe(JSON.stringify(last));
  expect(rpc.project.getProjectApps).not.toHaveBeenCalled();
  fireEvent.click(exit);
  await waitFor(() => expect(rpc.project.getProjectApps).toHaveBeenCalledWith({ project: 'Example' }), { timeout: 10_000 });
  expect(rpc.daemon.getApp).not.toHaveBeenCalled();
  expect(localStorage.getItem(key)).toBe(JSON.stringify({ Example: '/projects/Example/apps?stack=East' }));
});

it('keeps a broken project link in its workspace and offers only a readable parent', async () => {
  const key = 'omnitron_workspace_routes:reader';
  const saved = JSON.stringify({ Example: '/projects/Example/apps?stack=West' });
  localStorage.setItem(key, saved);
  rpc.access.describe.mockResolvedValue(grants('OmnitronProject.getProjectApps'));
  rpc.project.getProjectApps.mockResolvedValue([]);
  visit('/projects/Example/apps/old?tab=logs&stack=untrusted');
  const exit = await screen.findByRole('link', { name: 'Open Applications' });
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Page not found');
  expect(exit.getAttribute('href')).toBe('/projects/Example/apps');
  expect(screen.getAllByRole('link')).toEqual([exit]);
  expect(localStorage.getItem(key)).toBe(saved);
  expect(rpc.project.getProjectApps).not.toHaveBeenCalled();
  fireEvent.click(exit);
  await waitFor(() => expect(rpc.project.getProjectApps).toHaveBeenCalledWith({ project: 'Example' }));
});

it('does not promote an invalid detail URL into a link for a detail-only reader', () => {
  const can = (grant: RpcPermission) => grant === 'OmnitronNodes.getNodeDaemonStatus';
  expect(links(consoleNavigation(system, can, '/nodes/unrecognized', '?node=east'))).toEqual(['/settings']);
  expect(consoleRoute('/projects//stacks').invalid).toBe(true);
  expect(consoleRoute('/projects/Example/apps/old').stackFilter).toBe(false);
});

it('checks both audit capabilities before asking whether the ledger is available', async () => {
  rpc.access.describe.mockResolvedValue(grants('OmnitronAudit.list'));
  visit('/%41UDIT/');
  await screen.findByText(/does not have access/);
  expect(rpc.audit.available).not.toHaveBeenCalled();
  rpc.audit.available.mockResolvedValue({ available: true });
  rpc.audit.list.mockResolvedValue([]);
  rpc.access.describe.mockResolvedValue(grants('OmnitronAudit.available', 'OmnitronAudit.list'));
  fireEvent.click(screen.getByText('Check access'));
  await waitFor(() => expect(rpc.audit.list).toHaveBeenCalledTimes(1), { timeout: 10_000 });
  expect(rpc.audit.available).toHaveBeenCalledTimes(1);
});

it.each([['/FILES/', 'Files pane'], ['/term%69nal/', 'SSH pane']])('shows the retained pane at %s', async (path, expected) => {
  rpc.access.describe.mockResolvedValue(grants('OmnitronFiles.roots', 'OmnitronTerminal.open'));
  visit(path);
  await screen.findByText(expected);
});
