// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { MemoryRouter } from 'react-router-dom';
import type { IStackInfo } from '../../src/shared/dto/project.js';
import type { BuildRecord } from '../../src/shared/dto/releases.js';
import '@testing-library/jest-dom/vitest';
const mocks = vi.hoisted(() => ({ history: vi.fn(), starts: vi.fn(), progress: vi.fn(), deploy: vi.fn(), can: vi.fn(),
  listWorkspace: vi.fn(), getRunStatus: vi.fn(), build: vi.fn(), builds: vi.fn(), preflight: vi.fn(), preview: vi.fn(), get: vi.fn(), check: vi.fn(),
  state: { activeProject: 'sample', activeStack: null as string | null, fetchStacks: vi.fn(), startStack: vi.fn(),
    pendingOps: {}, stackReadErrors: {}, stacksByProject: {} as Record<string, Pick<IStackInfo, 'name' | 'deploymentOperation' | 'runtimeScope'>[]>,
    projects: [{ name: 'sample', configurations: [{ runtimeProject: 'sample-extra', stacks: { prodA: 'prod' } }] }] },
}));
vi.mock('src/netron/client', () => ({ deploy: { getHistory: mocks.history, deployApp: mocks.deploy }, project: { getDeployProgress: mocks.progress },
  releases: { build: mocks.build }, invokeStackLifecycle: mocks.check,
  pipelines: { listWorkspace: mocks.listWorkspace, getRunStatus: mocks.getRunStatus } }));
vi.mock('src/netron/release-wire', () => ({ releaseApi: { deployments: mocks.starts, builds: mocks.builds, preflight: mocks.preflight, previewTests: mocks.preview, get: mocks.get } }));
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ can: mocks.can }),
  Can: ({ permission, children }: { permission: string; children: React.ReactNode }) => mocks.can(permission) ? children : null,
}));
vi.mock('src/stores/project.store', () => ({ useProjectStore: Object.assign(
  (select: (state: typeof mocks.state) => unknown) => select(mocks.state), { getState: () => mocks.state }) }));
const { default: DeploymentsPage } = await import('../../webapp/src/pages/deployments');
const { useReleaseBuilds } = await import('../../webapp/src/hooks/use-release-builds');
const draw = () => render(<ThemeProvider theme={createTheme()}><MemoryRouter initialEntries={['/projects/sample/deployments' + (mocks.state.activeStack ? '?stack=' + mocks.state.activeStack : '')]}><DeploymentsPage /></MemoryRouter></ThemeProvider>);
const start = (project: string, stack: string, release: string) => ({ project, stack, release, releaseUnnamed: false, at: '2026-10-01T00:00:00Z', source: 'operator', actorId: 'operator', projectCommit: null, omniCommit: null });
beforeEach(() => { vi.resetAllMocks(); mocks.state.activeProject = 'sample'; mocks.state.activeStack = null;
  mocks.state.stacksByProject = {};
  mocks.state.stackReadErrors = {};
  mocks.can.mockReturnValue(true);
  mocks.builds.mockResolvedValue([]);
  mocks.history.mockResolvedValue([]); mocks.starts.mockResolvedValue({ known: true, deployments: [] }); mocks.progress.mockResolvedValue([]);
});
afterEach(cleanup);

describe('deployment operations workspace', () => {
  const prepareBuild = (): BuildRecord => {
    mocks.state.activeStack = 'prod';
    mocks.state.stacksByProject.sample = [{ name: 'prod', runtimeScope: { project: 'sample-extra', stack: 'prodA' } }];
    mocks.can.mockImplementation(permission => ['OmnitronProject.listStacks', 'OmnitronRelease.builds', 'OmnitronRelease.build',
      'OmnitronRelease.preflight', 'OmnitronRelease.get', 'OmnitronProject.startStack'].includes(permission));
    mocks.preflight.mockResolvedValue({ canBuild: true, testSelection: 1 });
    return {
      request: { project: 'sample-extra', forStack: 'prodA', tests: 'all' },
      state: 'queued', buildId: 'my-build', startedAt: '2026-01-02T03:04:05Z', phase: 'Waiting for builder', percent: 0,
      durationMs: 0, history: [], gates: [], error: null, releaseId: null, finishedAt: null, requestedBy: null,
    };
  };

  it('polls fast only while the build runs and never resurrects the queued row after completion', async () => {
    vi.useFakeTimers();
    try {
      const queued = prepareBuild();
      const { result } = renderHook(() => useReleaseBuilds(true));
      const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
      await tick(0);
      act(() => result.current.started(queued));
      expect(result.current.records).toEqual([queued]);
      mocks.builds.mockResolvedValue([{ ...queued, state: 'running' }]);
      await tick(3_000);
      expect(result.current.records[0]?.state).toBe('running');
      mocks.builds.mockResolvedValue([{ ...queued, state: 'done' }]);
      await tick(3_000);
      expect(result.current.records[0]?.state).toBe('done');
      const after = mocks.builds.mock.calls.length;
      mocks.builds.mockResolvedValue([]);
      await tick(19_999);
      expect(mocks.builds).toHaveBeenCalledTimes(after);
      await tick(1);
      expect(result.current.records).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('retires the optimistic job if the controller never reports it again after submission', async () => {
    const job = prepareBuild();
    const { result } = renderHook(() => useReleaseBuilds(true, { project: 'sample', stack: 'prod' }));
    await act(async () => result.current.started(job));
    expect(result.current.records).toEqual([job]);
    await act(async () => { await result.current.refresh(); await result.current.refresh(); });
    expect(result.current.records).toEqual([]);
  });

  it('drops a pending build immediately when the visible stack or permissions change', async () => {
    const job = prepareBuild();
    const { result, rerender } = renderHook(({ enabled, stack }) => useReleaseBuilds(enabled, { project: 'sample', stack }),
      { initialProps: { enabled: true, stack: 'prod' } });
    await act(async () => result.current.started(job));
    expect(result.current.records).toEqual([job]);
    rerender({ enabled: true, stack: 'other' });
    expect(result.current.records).toEqual([]);
    await act(async () => result.current.started({ ...job, request: { project: 'sample', forStack: 'other' } }));
    expect(result.current.records).toHaveLength(1);
    rerender({ enabled: false, stack: 'other' });
    expect(result.current.records).toEqual([]);
  });

  it('starts a scoped controller build and shows the returned job before the next poll, then accepts its manifest', async () => {
    const job = prepareBuild();
    mocks.build.mockResolvedValue(job);
    draw();
    expect(mocks.preflight).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Build release' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Build' }));
    expect(await screen.findByText(job.phase)).toBeVisible();
    expect(mocks.build).toHaveBeenCalledWith({ project: 'sample', forStack: 'prod', tests: 'none' });
    expect(mocks.builds).toHaveBeenCalledWith({ project: 'sample', stack: 'prod' });
    const complete = { ...job, state: 'done', releaseId: 'tracked', manifestSha256: 'a'.repeat(64), phase: 'Ready for review', percent: 100 };
    mocks.builds.mockResolvedValue([{ ...complete, buildId: 'other', releaseId: 'more-recent', phase: 'Other activity', startedAt: '2026-02-02' }, complete]);
    mocks.get.mockResolvedValue({ id: 'tracked', complete: true, manifestSha256: complete.manifestSha256, project: job.request.project,
      gates: { total: 0 }, gateList: [], artifacts: { count: 1 }, onRemote: { project: true, omni: true } });
    mocks.check.mockResolvedValue({ ok: false, because: 'Missing verified return' });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh deployments' }));
    expect(await screen.findByText(complete.phase)).toBeVisible();
    expect(screen.queryByText('Other activity')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Deploy…' }));
    expect(await screen.findByText('Missing verified return')).toBeVisible();
    expect(mocks.get).toHaveBeenCalledWith('tracked');
    expect(mocks.check).toHaveBeenCalledWith('checkRelease', { project: 'sample', stack: 'prod', release: 'tracked' });
    expect(screen.getByRole('button', { name: 'Deploy' })).toBeDisabled();
    expect(mocks.state.startStack).not.toHaveBeenCalled();
  });

  it('keeps the stack pinned during review and refreshes the same activity after confirmation', async () => {
    const done = { ...prepareBuild(), state: 'done', releaseId: 'tracked', manifestSha256: 'a'.repeat(64), phase: 'Completed tracked build' };
    mocks.builds.mockResolvedValue([done]);
    mocks.get.mockResolvedValue({ id: 'tracked', complete: true, manifestSha256: done.manifestSha256, project: done.request.project,
      gates: { total: 0 }, gateList: [], artifacts: { count: 1 }, onRemote: { project: true, omni: true } });
    mocks.check.mockResolvedValue({ ok: true, because: 'Checks passed' });
    mocks.state.startStack.mockResolvedValue({ state: 'confirmed' });
    draw();
    fireEvent.click(await screen.findByRole('button', { name: 'Deploy…' }));
    expect(await screen.findByText('Checks passed')).toBeVisible();
    expect(screen.getByRole('combobox', { name: 'Stack' })).toHaveAttribute('aria-disabled', 'true');
    expect(mocks.state.startStack).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    expect(await screen.findByRole('button', { name: 'Refresh deployments' })).toBeVisible();
    expect(screen.getByText(done.phase)).toBeVisible();
    expect(mocks.state.startStack).toHaveBeenCalledExactlyOnceWith('sample', 'prod', { release: 'tracked' });
    expect(mocks.state.fetchStacks).toHaveBeenCalledWith('sample');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('blocks a changed manifest before requesting deployment admission', async () => {
    const done = { ...prepareBuild(), state: 'done', releaseId: 'tracked', manifestSha256: 'a'.repeat(64) };
    mocks.builds.mockResolvedValue([done]);
    mocks.get.mockResolvedValue({ id: 'tracked', complete: true, project: done.request.project, manifestSha256: 'b'.repeat(64) });
    draw();
    fireEvent.click(await screen.findByRole('button', { name: 'Deploy…' }));
    expect(await screen.findByText(/no longer matches this build/)).toBeVisible();
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it('keeps the workspace readable when controller build preflight is unavailable', async () => {
    prepareBuild();
    mocks.preflight.mockRejectedValue(Error('Controller disconnected'));
    draw();
    fireEvent.click(screen.getByRole('button', { name: 'Build release' }));
    expect(await screen.findByText(/Controller disconnected/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Build' })).not.toBeInTheDocument();
    expect(mocks.build).not.toHaveBeenCalled();
  });

  it('retains an affected preview through a failed poll and follows a submitted build through another outage', async () => {
    vi.useFakeTimers();
    try {
      const job = prepareBuild();
      mocks.can.mockReturnValue(true);
      mocks.preflight.mockResolvedValue({ canBuild: true, testSelection: 1, testPreview: 1 });
      const projectCommit = 'a'.repeat(40), base = 'b'.repeat(40);
      mocks.preview.mockResolvedValue({ projectCommit, testPlan: { mode: 'affected', base, selected: ['compile'], omitted: [] } });
      let finish!: (job: BuildRecord) => void;
      mocks.build.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
      draw();
      fireEvent.click(screen.getByRole('button', { name: 'Build release' }));
      await tick(0);
      fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Application tests' }));
      fireEvent.click(screen.getByRole('option', { name: 'Affected tests' }));
      await tick(500);
      fireEvent.click(screen.getByRole('button', { name: 'Preview tests' }));
      await tick(0);
      mocks.preflight.mockRejectedValueOnce(Error('Connection lost'));
      await tick(20_000);
      expect(screen.getByText(/Connection lost/)).toBeVisible();
      expect(screen.getByText(projectCommit)).toBeVisible();
      expect(screen.getByRole('button', { name: 'Build' })).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'Retry checks' }));
      await tick(0);
      expect(screen.getByRole('button', { name: 'Build' })).toBeEnabled();
      mocks.state.stackReadErrors = { sample: 'Stack unavailable' };
      await tick(10_000);
      expect(screen.getByRole('dialog')).toHaveTextContent('Stack unavailable');
      expect(screen.getByRole('button', { name: 'Build' })).toBeDisabled();
      mocks.state.fetchStacks.mockImplementation(() => { mocks.state.stackReadErrors = {}; });
      fireEvent.click(screen.getByRole('button', { name: 'Retry checks' }));
      await tick(0);
      expect(mocks.state.fetchStacks).toHaveBeenCalledWith('sample');
      expect(mocks.preview).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'Build' }));
      expect(mocks.build).toHaveBeenCalledExactlyOnceWith({ project: 'sample', forStack: 'prod', tests: 'affected', testBase: base, projectCommit });
      mocks.preflight.mockRejectedValueOnce(Error('Connection lost'));
      await tick(10_000);
      expect(screen.getByRole('dialog')).toBeVisible();
      await act(async () => finish(job));
      await tick(500);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.getByText(job.phase)).toBeVisible();
    } finally { vi.useRealTimers(); }
  });

  it('shows the registered builder and the requested test base without claiming any passed tests', async () => {
    mocks.state.activeStack = 'prod';
    mocks.can.mockImplementation(permission => permission === 'OmnitronPipelines.listWorkspace');
    const activity = { kind: 'build', project: 'sample', stack: 'prod', nodeId: 'issuer',
      projectCommit: 'd'.repeat(40), omniCommit: 'c'.repeat(40), tests: 'affected', testBase: 'e'.repeat(40) };
    mocks.listWorkspace.mockResolvedValue({ definitions: [], runs: [{ id: 'pinned', pipelineId: 'build', activity, status: 'running',
      triggeredBy: 'operator', startedAt: '2026-01-02T03:04:05.000Z' }] });
    draw();
    expect(await screen.findByText('Builder · issuer')).toBeVisible();
    expect(screen.getByText('Requested · Affected tests · from ' + activity.testBase.slice(0, 12))).toBeVisible();
    expect(screen.queryByText(/checks passed/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Build release' })).not.toBeInTheDocument();
  });

  it('shows an offline workflow builder, the pinned revisions and the original journal in Deployments', async () => {
    mocks.state.activeStack = 'prod';
    mocks.can.mockImplementation(permission => ['OmnitronPipelines.listWorkspace', 'OmnitronPipelines.getRunStatus'].includes(permission));
    const observedAt = '2026-01-02T03:04:05.000Z';
    const activity = { kind: 'build-workflow', project: 'sample', stack: 'prod', nodeId: 'local', issuer: 'builder',
      projectCommit: 'c'.repeat(40), omniCommit: 'd'.repeat(40) };
    const run = { id: '6493669a-9596-45f2-adea-20fb5a4bbbdb', pipelineId: 'build', activity, status: 'failed',
      triggeredBy: 'operator', startedAt: observedAt, completedAt: observedAt, issuerObservation: { status: 'unavailable', observedAt } };
    mocks.listWorkspace.mockResolvedValue({ definitions: [], runs: [run] });
    mocks.getRunStatus.mockResolvedValue({ ...run, steps: [{ name: 'check-issuer', kind: 'build-issuer', status: 'failed', duration: 5000,
      issuerObservation: run.issuerObservation }, { name: 'compile', kind: 'xec', status: 'skipped', duration: 0 }] });
    draw();
    expect(await screen.findByRole('tab', { name: 'Build · Builder unavailable' })).toBeVisible();
    expect(screen.getByText('Project commit · ' + activity.projectCommit)).toBeVisible();
    expect(screen.getByText('SDK commit · ' + activity.omniCommit)).toBeVisible();
    expect(await screen.findByText('No build step has completed.')).toBeVisible();
    expect(screen.getByRole('link', { name: run.id })).toHaveAttribute('href', '/pipelines?view=runs&run=' + run.id);
  });
  it('reports healthy local applications alongside the failed infrastructure review without a release receipt', () => {
    mocks.state.activeStack = 'prod';
    mocks.can.mockImplementation(permission => permission === 'OmnitronProject.listStacks');
    const issue = { code: 'infrastructure.preservation-drift', state: 'blocked' as const, resource: 'sample-prod-cache',
      message: 'Container generation or configuration changed since the preservation review.' };
    const reason = issue.resource + ': ' + issue.message;
    const local = { name: 'prod', type: 'local', status: 'degraded', notUp: [reason],
      infrastructure: { ready: false, services: {}, preservationIssues: [issue] },
      health: { status: 'healthy', observedAt: '2026-01-02T03:04:05Z',
        apps: ['api', 'mail', 'queue', 'search'].map(name => ({ name, node: 'local', status: 'healthy' as const, checks: [] })) },
    } satisfies Partial<IStackInfo>;
    mocks.state.stacksByProject.sample = [local];
    draw();
    expect(screen.getByRole('alert')).toHaveTextContent('Stack degraded · Infrastructure not ready');
    expect(screen.getAllByText(reason)).toHaveLength(1);
    expect(screen.getByText('Applications · 4/4 healthy')).toBeVisible();
    expect(screen.queryByText(/Launch confirmed/)).toBeNull();
    expect(mocks.state.startStack).not.toHaveBeenCalled();
  });

  it('reads a saved stack receipt from the existing inventory for a viewer without Pipeline access', async () => {
    mocks.state.activeStack = 'prod';
    mocks.can.mockImplementation(permission => permission === 'OmnitronProject.listStacks');
    mocks.state.stacksByProject.sample = [{ name: 'prod', deploymentOperation: {
      phase: 'stopping', review: 'a'.repeat(64), nodeId: 'edge', release: 'target', rollbackRelease: 'previous',
      recoveryRunId: 'qualified-run', error: 'The receiver could not confirm the stop',
    } }];
    draw();
    expect(screen.getByRole('alert')).toHaveTextContent('The receiver could not confirm the stop');
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /Rehearsal|Recovery/ })); });
    expect(screen.getByText(/qualified-run/)).toBeVisible();
    expect(screen.queryByRole('link', { name: 'qualified-run' })).not.toBeInTheDocument();
    expect(mocks.progress).not.toHaveBeenCalled();
    expect(mocks.starts).not.toHaveBeenCalled();
  });
  it('points to the actual release workflow and makes history coverage explicit', async () => {
    draw();
    expect(await screen.findByText('No stack start recorded for this workspace')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Deploy a release' })).toHaveAttribute('href', '/projects/sample/releases');
    expect(screen.getByRole('link', { name: 'Audit' })).toHaveAttribute('href', '/audit');
    expect(screen.getByText(/Latest recorded start per stack/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deploy' })).not.toBeInTheDocument();
    expect(mocks.deploy).not.toHaveBeenCalled();
  });
  it('scopes stack and app history through the project configuration aliases', async () => {
    mocks.starts.mockResolvedValue({ known: true, deployments: [start('sample-extra', 'prodA', 'sample-release'), start('foreign', 'prod', 'foreign-release')] });
    mocks.history.mockResolvedValue([
      { id: '1', app: 'sample-extra/prodA/api', version: 'old-label', strategy: 'rolling', status: 'success', startedAt: '2026-01-01', completedAt: null, deployedBy: null },
      { id: '2', app: 'foreign/prod/api', version: 'foreign-label', strategy: 'rolling', status: 'success', startedAt: '2026-01-01', completedAt: null, deployedBy: null },
    ]);
    draw();
    expect(await screen.findByRole('link', { name: 'sample-release' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'prod' })).toHaveAttribute('href', '/projects/sample/stacks/prod');
    expect(screen.queryByText('foreign-release')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /App history/ })); });
    expect(await screen.findByText('old-label')).toBeInTheDocument();
    expect(screen.queryByText('foreign-label')).not.toBeInTheDocument();
    expect(screen.getByText('Requested label')).toBeInTheDocument();
    expect(screen.getByText(/do not prove an artifact was installed/)).toBeInTheDocument();
  });
  it('keeps unscoped progress accessible without claiming it belongs to this project', async () => {
    mocks.progress.mockResolvedValue([{ node: 'node.example:9700', app: 'api', status: 'installing', progress: 50, message: 'Unscoped transfer', at: new Date().toISOString() }]);
    draw();
    const toggle = await screen.findByRole('button', { name: /Show unscoped observations/ });
    await act(async () => { fireEvent.click(toggle); });
    expect(screen.getByText(/no recorded project or stack/)).toBeInTheDocument();
    expect(await screen.findByText('Unscoped transfer')).toBeVisible();
  });
  it('shows only the selected stack including an imported configuration and a shared node/app', async () => {
    mocks.state.activeStack = 'prod';
    mocks.starts.mockResolvedValue({ known: true, deployments: [start('sample', 'prod', 'public-stack-record')] });
    const row = { node: 'shared:9700', app: 'api', status: 'installing', progress: 50, at: new Date().toISOString() };
    mocks.progress.mockResolvedValue([
      { ...row, project: 'sample-extra', stack: 'prodA', operationId: 'scope-a', releaseId: 'release-a', message: 'Selected transfer' },
      { ...row, project: 'foreign', stack: 'prodA', operationId: 'scope-b', message: 'Foreign transfer' },
      { ...row, project: 'sample', stack: 'dev', operationId: 'scope-c', message: 'Other stack' },
    ]);
    draw();
    await act(async () => { fireEvent.click(screen.getByText('Transfers and deployment history', { exact: true })); });
    expect(await screen.findByText('Selected transfer')).toBeVisible();
    expect(await screen.findByRole('link', { name: 'public-stack-record' })).toBeVisible();
    expect(mocks.progress).toHaveBeenCalledWith({ project: 'sample', stack: 'prod' });
    expect(screen.queryByText('Foreign transfer')).not.toBeInTheDocument();
    expect(screen.queryByText('Other stack')).not.toBeInTheDocument();
    expect(screen.getByText('scope-a')).toBeInTheDocument();
    expect(screen.getByText('release-a')).toBeInTheDocument();
  });
  it('a transfer-only viewer polls only the permitted service and sees no deploy action', async () => {
    mocks.can.mockImplementation(permission => permission === 'OmnitronProject.getDeployProgress');
    draw();
    expect(await screen.findByText('No attributed transfer observations for this workspace.')).toBeVisible();
    expect(mocks.history).not.toHaveBeenCalled();
    expect(mocks.starts).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: 'Deploy a release' })).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh deployments' })); });
    expect(mocks.progress).toHaveBeenCalledTimes(2);
    expect(mocks.history).not.toHaveBeenCalled();
    expect(mocks.starts).not.toHaveBeenCalled();
  });
  it('shows progress read failure separately from readable stack history', async () => {
    mocks.progress.mockRejectedValue(new Error('peer unavailable'));
    mocks.starts.mockResolvedValue({ known: true, deployments: [start('sample', 'prod', 'sample-release')] });
    draw();
    expect(await screen.findByText(/Transfer observations unavailable: peer unavailable/)).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'sample-release' })).toBeInTheDocument();
    expect(screen.queryByText('No transfer observations retained by this controller.')).not.toBeInTheDocument();
  });
  it('does not turn unavailable audit history into a claim of no deployments', async () => {
    mocks.starts.mockResolvedValue({ known: false, why: 'Audit unavailable' });
    draw();
    expect(await screen.findByText(/Audit unavailable/)).toBeInTheDocument();
    expect(screen.queryByText('No stack start recorded for this workspace')).not.toBeInTheDocument();
  });
  it('retains the last known stack record when the next audit read is unavailable', async () => {
    mocks.starts.mockResolvedValueOnce({ known: true, deployments: [start('sample', 'prod', 'sample-release')] })
      .mockResolvedValue({ known: false, why: 'Audit unavailable' });
    draw();
    expect(await screen.findByRole('link', { name: 'sample-release' })).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh deployments' })); });
    expect(await screen.findByText(/Audit unavailable/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'sample-release' })).toBeInTheDocument();
  });
  it('retains a transfer report without animating it as live after polling fails', async () => {
    mocks.progress.mockResolvedValueOnce([{ node: 'node.example:9700', app: 'api', status: 'installing', progress: 50, message: 'Last transfer report', at: new Date().toISOString() }])
      .mockRejectedValue(new Error('peer unavailable'));
    draw();
    const toggle = await screen.findByRole('button', { name: /Show unscoped observations/ });
    await act(async () => { fireEvent.click(toggle); });
    expect(screen.getByText('Last transfer report')).toBeVisible();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh deployments' })); });
    expect(await screen.findByText(/Transfer observations unavailable: peer unavailable/)).toBeInTheDocument();
    expect(screen.getByText('Last transfer report')).toBeVisible();
    expect(screen.getByText(/completion is unknown/)).toBeVisible();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
    expect(screen.queryByText('1 in flight')).not.toBeInTheDocument();
  });
});
