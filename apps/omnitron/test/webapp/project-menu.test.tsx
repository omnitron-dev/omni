// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import type { IProjectInfo } from '../../src/shared/dto/project.js';
import { ProjectSwitcher } from '../../webapp/src/components/project-switcher.js';
import ProjectsPage from '../../webapp/src/pages/projects.js';
import { workspaceBookmark } from '../../webapp/src/stores/project.store.js';

const access = vi.hoisted(() => ({ allowed: true, grants: null as Set<string> | null }));
const rpc = vi.hoisted(() => ({ reviewProjectCreation: vi.fn(), createProject: vi.fn() }));
vi.mock('src/netron/client', () => ({ project: rpc, daemonClient: {} }));
const state = vi.hoisted(() => ({
  projects: [] as IProjectInfo[],
  activeProject: null as string | null,
  loading: false,
  error: null,
  fetchProjects: vi.fn(async () => undefined),
  clearError: vi.fn(),
  addProject: vi.fn(),
  updateProject: vi.fn(),
  removeProject: vi.fn(),
  workspaceRoutes: {} as Record<string, string>,
  stacksByProject: {} as Record<string, { name: string }[]>,
}));
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ can: (permission: string) => access.allowed && (!access.grants || access.grants.has(permission)) }),
  Can: ({ children, permission }: { children: React.ReactNode; permission: string }) =>
    access.allowed && (!access.grants || access.grants.has(permission)) ? children : null,
}));
vi.mock('src/stores/project.store', async importOriginal => ({
  ...await importOriginal<typeof import('../../webapp/src/stores/project.store.js')>(),
  useProjectStore: (selector: (value: typeof state) => unknown) => selector(state),
}));
vi.mock('src/hooks/use-polled-resource', () => ({ usePollingEffect: () => {} }));
vi.mock('@omnitron-dev/prism/components/snackbar', () => ({
  useSnackbar: () => ({ success: vi.fn(), error: vi.fn() }),
}));
beforeEach(() => {
  access.allowed = true;
  access.grants = null;
  state.workspaceRoutes = {};
  state.stacksByProject = {};
  state.projects = [];
  state.activeProject = null;
  vi.clearAllMocks();
});
afterEach(cleanup);

function mount(path = '/') {
  return render(
    <ThemeProvider theme={createTheme()}>
      <MemoryRouter initialEntries={[path]}>
        <ProjectSwitcher />
        <Routes>
          <Route path="/projects/:project" element={<main />} />
          <Route path="/" element={<main />} />
          <Route path="/projects" element={<ProjectsPage />} />
        </Routes>
      </MemoryRouter>
    </ThemeProvider>
  );
}
describe('workspace menu commands', () => {
  it('offers the same readable stack list from the catalogue and menu after detail access is revoked', async () => {
    access.grants = new Set(['OmnitronProject.listProjects', 'OmnitronProject.getProjectApps']);
    state.projects = [{ name: 'Example', displayName: 'Example', path: '/example', runningStacks: 0, totalStacks: 1 } as IProjectInfo];
    state.workspaceRoutes = { Example: '/projects/Example/apps/East/api?tab=logs#private' };
    mount('/projects');
    const fallback = '/projects/Example/apps?stack=East';
    expect(screen.getByRole('link', { name: 'Example' }).getAttribute('href')).toBe(fallback);
    fireEvent.click(screen.getByRole('button', { name: 'Switch workspace: Omnitron' }));
    expect(screen.getByRole('menuitem', { name: /Example/ }).getAttribute('href')).toBe(fallback);
  });
  it('keeps the catalogue readable without linking to a denied workspace', () => {
    access.grants = new Set(['OmnitronProject.listProjects']);
    state.projects = [{ name: 'Example', displayName: 'Example', path: '/example', runningStacks: 0, totalStacks: 1 } as IProjectInfo];
    state.workspaceRoutes = { Example: '/projects/Example/logs?stack=East' };
    mount('/projects');
    expect(screen.getByRole('article', { name: 'Example' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Example' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Switch workspace: Omnitron' }));
    const item = screen.getByRole('menuitem', { name: /Example/ });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.hasAttribute('href')).toBe(false);
  });
  it('keeps an exact readable detail but discards an absent stack without probing the target', () => {
    const path = '/projects/Example/apps/East/api?tab=logs#tail';
    const saved = { Example: path };
    const detailOnly = (grant: string) => grant === 'OmnitronDaemon.getApp';
    expect(workspaceBookmark(saved, 'Example', detailOnly)).toBe(path);
    expect(workspaceBookmark(saved, 'Example', () => true, [{ name: 'East' }])).toBe(path);
    expect(workspaceBookmark(saved, 'Example', () => true, [{ name: 'West' }])).toBe('/projects/Example/stacks');
    expect(state.fetchProjects).not.toHaveBeenCalled();
  });
  it('rejects unknown, malformed, cross-project and controller-only destinations in a saved project', () => {
    for (const path of [
      '/projects/Example/backups', '/projects/Example/apps/East', '/projects/Example/logs/removed',
      '/projects/Example/obsolete', '/projects/example/logs', '/projects/Example/%2e%2e/logs',
      '/projects//Example/logs', '/projects/Example/stacks/A%2FB', '//other.invalid/projects/Example',
    ]) expect(workspaceBookmark({ Example: path }, 'Example', () => true), path).toBe('/projects/Example');
  });
  it('restores controller backup access for each independent reader, never for a project', () => {
    const routes = { __omnitron__: '/backups' };
    for (const method of ['listOperations', 'getBackupStatus', 'listBackups']) {
      const can = (grant: string) => grant === 'OmnitronBackups.' + method;
      expect(workspaceBookmark(routes, null, can)).toBe('/backups');
      expect(workspaceBookmark(routes, 'Example', can)).toBeNull();
    }
    expect(workspaceBookmark(routes, null, () => false)).toBe('/settings');
  });
  it('focuses the selected workspace and navigates directly between project menu items', async () => {
    state.projects = ['alpha', 'beta'].map((name) => ({
      name,
      displayName: name,
      path: `/projects/${name}`,
      registeredAt: '2026-01-01',
      enabledStacks: [],
      runningStacks: 0,
      totalStacks: 1,
    }));
    mount('/projects/beta');
    fireEvent.click(screen.getByRole('button', { name: 'Switch workspace: beta' }));
    const current = screen.getByRole('menuitem', { name: 'beta 0/1 stack' });
    await waitFor(() => expect(document.activeElement).toBe(current));
    fireEvent.keyDown(current, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'alpha 1 stack' }));
  });
  it('reviews the starter through the workspace menu and registers the exact reviewed project', async () => {
    const needs = { automation: false, persistence: 'none', service: 'node' };
    rpc.reviewProjectCreation.mockResolvedValue({ name: 'sample', path: '/workspace/sample', effects: [],
      manifest: { needs, commands: { start: 'node omnitron-worker.js' }, dependencies: {} },
      digest: 'a'.repeat(64), files: [{ path: 'omnitron.config.ts', content: 'configuration' }] });
    rpc.createProject.mockResolvedValue({ name: 'sample' });
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Switch workspace: Omnitron' }));
    const menu = screen.getByRole('menu');
    fireEvent.keyDown(menu, { key: 'End' });
    const add = screen.getByRole('menuitem', { name: 'Create project' });
    await waitFor(() => expect(document.activeElement).toBe(add));
    fireEvent.click(add);
    expect(await screen.findByRole('dialog', { name: 'Create project' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'sample' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review starter' }));
    await screen.findByText('/workspace/sample');
    expect(rpc.reviewProjectCreation).toHaveBeenCalledWith({ name: 'sample', needs });
    expect(rpc.createProject).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(state.fetchProjects).toHaveBeenCalled());
    expect(rpc.createProject).toHaveBeenCalledWith({ name: 'sample', needs, digest: 'a'.repeat(64) });
    expect(state.addProject).not.toHaveBeenCalled();
  });
  it('keeps existing directory registration separate from starter creation', () => {
    mount('/projects');
    fireEvent.click(screen.getByRole('button', { name: 'Add existing project' }));
    expect(screen.getByRole('dialog', { name: 'Add existing project' })).toBeTruthy();
    expect(screen.getByLabelText('Project Path')).toBeTruthy();
    expect(screen.getByText('omnitron init --existing --check')).toBeTruthy();
    expect(rpc.reviewProjectCreation).not.toHaveBeenCalled();
  });
  it('lets an administrator review suggested needs before any project is created', async () => {
    mount('/projects?create=1&name=notes&automation=1&persistence=sqlite&service=none');
    expect((screen.getByLabelText('Run automation with Xec') as HTMLInputElement).checked).toBe(true);
    expect(rpc.reviewProjectCreation).not.toHaveBeenCalled();
    rpc.reviewProjectCreation.mockRejectedValueOnce(Error('Review unavailable'));
    fireEvent.click(screen.getByRole('button', { name: 'Review starter' }));
    await screen.findByText('Review unavailable');
    expect(rpc.reviewProjectCreation).toHaveBeenCalledWith({ name: 'notes', needs: { automation: true, persistence: 'sqlite', service: 'none' } });
    expect(rpc.createProject).not.toHaveBeenCalled();
  });
  it('does not offer or open a registration form without permission', () => {
    access.allowed = false;
    mount('/projects?create=1');
    fireEvent.click(screen.getByRole('button', { name: 'Switch workspace: Omnitron' }));
    expect(screen.queryByRole('menuitem', { name: 'Create project' })).toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Create project' })).toBeNull();
  });
  it('does not query or reveal a retained project name without inventory access', () => {
    access.allowed = false;
    state.activeProject = 'private-workspace';
    state.projects = [{ name: state.activeProject, displayName: 'Private workspace' } as IProjectInfo];
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Switch workspace: Omnitron' }));
    expect(screen.queryByText('Private workspace')).toBeNull();
    expect(state.fetchProjects).not.toHaveBeenCalled();
  });
});
