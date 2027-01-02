// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import type { PipelineRun } from '../../src/shared/dto/pipelines.js';

const api = vi.hoisted(() => ({
  listPipelines: vi.fn(), listRuns: vi.fn(), getPipeline: vi.fn(), getRunStatus: vi.fn(),
  prepareRun: vi.fn(), startRun: vi.fn(), can: vi.fn(),
}));
vi.mock('src/netron/client', () => ({ pipelines: api, nodes: { listNodes: async () => [] } }));
vi.mock('src/auth/access', () => ({ Can: ({ children }: { children: React.ReactNode }) => children,
  useAccess: () => ({ can: api.can, snapshot: { userId: 'reviewer', role: 'admin' } }) }));
import PipelinesPage from '../../webapp/src/pages/pipelines.js';
import { PipelineRunDetail } from '../../webapp/src/components/pipeline-run-detail.js';
import { useRegisteredDeployment } from '../../webapp/src/components/registered-deployment.js';

const scope = { project: 'sample', stack: 'public', nodeId: 'ba0d15ea-a301-4cfe-933e-35fd98b61044' };
const target = { ...scope, revision: '1'.repeat(40), operator: '2'.repeat(40), artifact: '3'.repeat(64) };
const item = { id: 'deploy-id', name: 'Publish site', deployment: target, revision: '4'.repeat(64), stepCount: 1 };
const definition = {
  id: item.id, name: item.name, revision: item.revision,
  steps: [{ kind: 'xec', name: 'activate', nodeId: target.nodeId, run: 'console.log("ready")',
    env: { OMNITRON_DEPLOYMENT_TARGET: JSON.stringify(target) } }],
};
const digest = '5'.repeat(64);
const saved = (id: string): PipelineRun => ({
  id, pipelineId: item.id, deployment: target, startedAt: '2026-12-15T10:20:00.000Z', completedAt: null,
  triggeredBy: 'operator', status: 'awaiting-review', params: {},
  steps: [{ kind: 'xec', name: 'activate', nodeId: target.nodeId, status: 'pending', duration: 0 }],
  review: { protocol: 1, definitionRevision: item.revision, digest, parameterNames: [], projects: [] },
});
const currentUrl = () => screen.getByTestId('url').textContent;
function Location() {
  const { pathname, search } = useLocation();
  return <span data-testid="url">{pathname}{search}</span>;
}
const draw = (entry = '/pipelines') => render(
  <MemoryRouter initialEntries={[entry]}><Location /><PipelinesPage /></MemoryRouter>
);
const open = async () => fireEvent.click(await screen.findByRole('button', { name: 'Review deployment' }));
const deploy = async () => {
  const button = await screen.findByRole('button', { name: 'Deploy' });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
};
beforeEach(() => {
  vi.resetAllMocks();
  api.can.mockReturnValue(true);
  api.listPipelines.mockResolvedValue({ items: [item], total: 1 });
  api.listRuns.mockResolvedValue([]);
  api.getPipeline.mockResolvedValue(definition);
  api.prepareRun.mockImplementation(async ({ runId }) => saved(runId));
  api.startRun.mockImplementation(async ({ runId }) => ({ ...saved(runId), status: 'running' }));
  api.getRunStatus.mockImplementation(async ({ runId }) => ({ ...saved(runId), status: 'running',
    steps: [{ ...saved(runId).steps[0], status: 'running', output: 'Sending archive' }] }));
});
afterEach(cleanup);

describe('registered application deployments', () => {
  it('returns to the filtered history when a run finishes while its details are open', async () => {
    const run = { ...saved('run-1'), status: 'running', pipelineName: item.name };
    api.listRuns.mockResolvedValue([run]);
    const user = userEvent.setup();
    draw('/pipelines?view=runs');
    await screen.findByText(item.name);
    await user.selectOptions(screen.getByLabelText('Run status'), 'active');
    const history = screen.getByRole('region', { name: 'Automation run history' });
    history.getBoundingClientRect = () => new DOMRect(8, 180, 304, 230);
    // The table's paper clips the scrollable region. Happy DOM has no layout.
    const paper = history.parentElement!;
    paper.getBoundingClientRect = history.getBoundingClientRect;
    Object.defineProperties(paper, { clientWidth: { value: 304 }, clientHeight: { value: 230 } });
    act(() => history.focus());
    await user.keyboard('{ArrowDown}');
    const row = screen.getByRole('row', { name: /run-1/ });
    expect(row).toHaveFocus();
    await user.keyboard('{Enter}');
    const details = await screen.findByRole('dialog');
    const close = screen.getByTitle('Close run details');
    act(() => close.focus());
    api.listRuns.mockResolvedValue([{ ...run, status: 'success' }]);
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    try {
      for (const state of ['hidden', 'visible'] as const) {
        visibility.mockReturnValue(state);
        fireEvent(document, new Event('visibilitychange'));
      }
      await screen.findByText('No runs match these filters.');
      expect(row).not.toBeInTheDocument();
      expect(close).toHaveFocus();
      await user.keyboard('{Escape}');
      await waitFor(() => expect(details).not.toBeInTheDocument());
      expect(history).toHaveFocus();
      expect(screen.getByLabelText('Run status')).toHaveValue('active');
    } finally {
      visibility.mockRestore();
    }
  });

  it('uses one scoped catalog read, ignores wrong destinations and refuses to guess between candidates', async () => {
    api.listPipelines.mockResolvedValueOnce({ items: [{ ...item, deployment: { ...target, nodeId: 'another' } }], total: 1 });
    const { result, rerender } = renderHook(destination => useRegisteredDeployment(destination), { initialProps: scope });
    await waitFor(() => expect(api.listPipelines).toHaveBeenCalledWith({ deployment: scope, limit: 2 }));
    await waitFor(() => expect(result.current.error).toMatch(/update the controller/i));
    expect(result.current.selection).toBeNull();
    rerender({ ...scope });
    expect(api.listPipelines).toHaveBeenCalledTimes(1);
    const next = { ...scope, stack: 'another' };
    const match = { ...item, deployment: { ...target, stack: next.stack } };
    api.listPipelines.mockResolvedValueOnce({ items: [match, { ...match, id: 'another' }], total: 2 });
    rerender(next);
    await waitFor(() => expect(result.current.ambiguous).toBe(true));
    expect(result.current.selection).toBeNull();
    rerender(scope);
    await waitFor(() => expect(result.current.selection?.deployment).toEqual(target));
    api.can.mockReturnValue(false);
    rerender(scope);
    expect(result.current.selection).toBeNull();
    expect(api.listPipelines).toHaveBeenCalledTimes(3);
  });

  it('presents the exact deployment without a controller stack, follows the same run after both replies are lost', async () => {
    api.prepareRun.mockRejectedValue(new Error('response lost'));
    api.getRunStatus.mockImplementationOnce(async ({ runId }) => saved(runId));
    api.startRun.mockRejectedValue(new Error('response lost'));
    draw();
    await open();
    expect(api.startRun).not.toHaveBeenCalled();
    expect(await screen.findByText(target.revision)).toBeVisible();
    expect(screen.queryByLabelText('Parameters (JSON)')).not.toBeInTheDocument();
    await deploy();
    const runId = api.prepareRun.mock.calls[0]![0].runId;
    expect(api.prepareRun.mock.calls).toEqual([[{ id: item.id, runId, expectedRevision: item.revision }]]);
    expect(api.startRun.mock.calls).toEqual([[{ runId, expectedDigest: digest }]]);
    await waitFor(() => expect(currentUrl()).toBe('/pipelines?view=runs&run=' + runId));
    expect(await screen.findByLabelText('activate stdout')).toHaveTextContent('Sending archive');
    expect(api.getRunStatus.mock.calls.every(([query]) => query.runId === runId)).toBe(true);
  });

  it('does not repeat an ambiguous start if observation is unavailable', async () => {
    api.startRun.mockRejectedValue(new Error('connection closed'));
    api.getRunStatus.mockRejectedValue(new Error('reconnecting'));
    draw();
    await open();
    await deploy();
    expect(await screen.findByText(/Start could not be confirmed/)).toBeVisible();
    const runId = api.prepareRun.mock.calls[0]![0].runId;
    expect(screen.getByRole('link', { name: /Inspect run/ })).toHaveAttribute('href', '/pipelines?view=runs&run=' + runId);
    expect(screen.getByRole('button', { name: 'Deploy' })).toBeDisabled();
    expect(api.startRun).toHaveBeenCalledTimes(1);
  });

  it('continues only the original saved request after reloading', async () => {
    const runId = '1a7be4be-fe5e-4176-b318-e7c4fb73c5bb';
    api.getRunStatus.mockResolvedValue(saved(runId));
    draw('/pipelines?view=runs&run=' + runId);
    await open();
    await deploy();
    expect(api.prepareRun).not.toHaveBeenCalled();
    expect(api.startRun.mock.calls).toEqual([[{ runId, expectedDigest: digest }]]);
  });

  it('blocks a changed target before preparing a request', async () => {
    api.getPipeline.mockResolvedValue({ ...definition, steps: [{ ...definition.steps[0], nodeId: 'local' }] });
    draw();
    await open();
    expect(await screen.findByText(/deployment changed/)).toBeVisible();
    expect(api.prepareRun).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Deploy' })).toBeDisabled();
  });

  it('rejects an admission pinned to another revision', async () => {
    api.prepareRun.mockImplementation(async ({ runId }) => ({ ...saved(runId), deployment: { ...target, revision: '9'.repeat(40) } }));
    draw();
    await open();
    expect(await screen.findByText(/does not match this deployment/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Deploy' })).toBeDisabled();
    expect(api.startRun).not.toHaveBeenCalled();
  });

  it('will not fall back to general execution without deployment permissions', async () => {
    api.can.mockImplementation(permission => permission !== 'OmnitronPipelines.startRun');
    draw();
    expect(await screen.findByText('Deploy sample / public')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Review deployment|Run$/ })).not.toBeInTheDocument();
  });

  it('requires the matching final receipt even when the pipeline reports success', () => {
    const run = saved('result');
    run.status = 'success';
    const step = run.steps[0]!;
    Object.assign(step, { status: 'success', exitCode: 0, output: 'Staged successfully' });
    const { rerender } = render(<PipelineRunDetail run={run} />);
    expect(screen.getByText(/Deployment unconfirmed/)).toBeVisible();
    step.output += '\n' + JSON.stringify({ deployment: target, status: 'confirmed' });
    rerender(<PipelineRunDetail run={run} />);
    expect(screen.getByText(/Deployment confirmed by the workflow receipt/)).toBeVisible();
  });
});
