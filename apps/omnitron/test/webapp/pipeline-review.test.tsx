// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';

const { definition, prepare, execute, readRun, cancel } = vi.hoisted(() => ({
  definition: {
    id: 'definition',
    name: 'inspect',
    description: '',
    revision: 'a'.repeat(64),
    triggers: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    steps: [
      {
        name: 'check',
        run: 'echo ready',
        nodeId: 'node-id',
        cwd: '/srv/app',
        retries: 2,
        condition: 'params.enabled',
        env: { MODE: 'inspect' },
      },
      { name: 'observe', kind: 'xec', run: 'console.log(params)', nodeId: 'node-id' },
    ],
  },
  prepare: vi.fn(async ({ runId }: { runId: string }) => ({ id: runId, status: 'awaiting-review',
    review: { protocol: 1, digest: 'b'.repeat(64), projects: [], parameterNames: [] } })),
  execute: vi.fn(async ({ runId }: { runId: string }) => ({ id: runId, status: 'running' })),
  readRun: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock('src/netron/client', () => ({
  pipelines: {
    listPipelines: async () => ({ items: [{ id: definition.id, name: definition.name, revision: definition.revision, stepCount: definition.steps.length }], total: 1 }),
    getPipeline: async () => definition,
    listRuns: async () => [],
    prepareRun: prepare,
    startRun: execute,
    getRunStatus: readRun,
    cancelRun: cancel,
  },
  nodes: { listNodes: async () => [{ id: 'node-id', name: 'edge-a' }] },
}));
vi.mock('src/auth/access', () => ({ Can: ({ children }: { children: React.ReactNode }) => children,
  useAccess: () => ({ can: () => true }) }));
import PipelinesPage from '../../webapp/src/pages/pipelines.js';
import { PipelineRunDetail } from '../../webapp/src/components/pipeline-run-detail.js';

describe('automation review', () => {
  it.each([
    ['running', { status: 'running' }, 'running'],
    ['cancelled', { status: 'cancelled' }, 'cancelled'],
    ['missing', null, null],
    ['missing ID', { id: undefined }, null],
    ['another ID', { id: 'foreign-run' }, null],
    ['another pipeline', { pipelineId: 'foreign-definition' }, null],
    ['read denied', Object.assign(Error('private-denial'), { code: 403 }), null],
    ['read failed', Error('private-failure'), null],
  ] as const)('checks the same run once without asserting cancellation after a lost reply (%s)', async (_, result, expected) => {
    const run = { id: 'copy-id', pipelineId: definition.id, startedAt: definition.createdAt,
      status: 'running', triggeredBy: 'operator', steps: [] };
    readRun.mockResolvedValueOnce(run);
    if (result instanceof Error) readRun.mockRejectedValueOnce(result);
    else readRun.mockResolvedValueOnce(result && { ...run, ...result, params: { source: 'private-input' },
      steps: [{ name: 'Copy', status: 'running', duration: 10, output: 'private-output' }] });
    cancel.mockRejectedValueOnce(Error('private-reply'));
    try {
      render(<MemoryRouter initialEntries={['/pipelines?view=runs&run=copy-id']}><PipelinesPage /></MemoryRouter>);
      fireEvent.click(await screen.findByRole('button', { name: 'Cancel run' }));
      const warning = await screen.findByText(expected ? `Observed run status: ${expected}.` : 'Current run status unavailable.', { exact: false });
      expect(warning).toHaveTextContent('Cancellation was not confirmed');
      expect(warning).not.toHaveTextContent(/private-|foreign-|acknowledged/);
      expect(screen.queryByText(/private-reply|foreign-run|foreign-definition|private-denial|private-failure/)).toBeNull();
      if (!expected) expect(screen.queryByText('private-output')).toBeNull();
      expect(readRun.mock.calls).toEqual([[{ runId: run.id }], [{ runId: run.id }]]);
      expect(cancel).toHaveBeenCalledExactlyOnceWith({ runId: run.id });
      expect(execute).not.toHaveBeenCalled();
    } finally {
      readRun.mockReset();
      cancel.mockReset();
    }
  });

  it('retires the lost-reply notice and late status when the operator changes runs', async () => {
    const first = { id: 'copy-id', pipelineId: definition.id, startedAt: definition.createdAt,
      status: 'running', triggeredBy: 'operator', steps: [] };
    let finish!: () => void;
    readRun.mockResolvedValueOnce(first)
      .mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ ...first, status: 'cancelled', steps: [{ name: 'Late response', status: 'cancelled' }] });
      }))
      .mockResolvedValueOnce({ ...first, id: 'second-id' });
    cancel.mockRejectedValueOnce(Error('Lost reply'));
    const router = createMemoryRouter([{ path: '/pipelines', element: <PipelinesPage /> }],
      { initialEntries: ['/pipelines?view=runs&run=copy-id'] });
    try {
      render(<RouterProvider router={router} />);
      const button = await screen.findByRole('button', { name: 'Cancel run' });
      fireEvent.click(button);
      await screen.findByText(/Checking run status/);
      expect(button).toBeDisabled();
      fireEvent.click(button);
      await act(async () => { await router.navigate('/pipelines?view=runs&run=second-id'); });
      await screen.findByText('second-id');
      await act(async () => { finish(); });
      expect(screen.queryByText(/Cancellation was not confirmed|Late response/)).toBeNull();
      expect(screen.getByText('second-id')).toBeVisible();
      expect(cancel).toHaveBeenCalledExactlyOnceWith({ runId: first.id });
      expect(readRun.mock.calls.map(([arg]) => arg.runId)).toEqual([first.id, first.id, 'second-id']);
    } finally {
      router.dispose();
      readRun.mockReset();
      cancel.mockReset();
    }
  });

  it('warns before cancellation and identifies the remote command still needing verification afterwards', async () => {
    const run = { id: 'copy-id', pipelineId: definition.id, status: 'running', startedAt: definition.createdAt,
      triggeredBy: 'operator', steps: [{ name: 'Copy', status: 'running', nodeId: 'node-id', duration: 10, remoteOutcome: 'unconfirmed' }] };
    readRun.mockResolvedValue(run);
    cancel.mockImplementationOnce(async () => {
      readRun.mockResolvedValue({ ...run, status: 'interrupted',
        steps: [{ ...run.steps[0], status: 'interrupted', error: 'Remote completion was not confirmed.' }] });
      return { success: true, status: 'interrupted', unconfirmed: ['Copy'] };
    });
    try {
      render(<MemoryRouter initialEntries={['/pipelines?view=runs&run=copy-id']}><PipelinesPage /></MemoryRouter>);
      const control = await screen.findByRole('button', { name: 'Cancel run' });
      expect(control).toHaveAccessibleDescription(/remote process can continue after cancellation/);
      expect(screen.queryByText(/Remote command unconfirmed/)).toBeNull();
      fireEvent.click(control);
      expect(await screen.findByText(/edge-a.*Remote command unconfirmed/)).toBeInTheDocument();
      expect(screen.getByText('Remote completion was not confirmed.')).toBeInTheDocument();
      expect(screen.getByText(/Remote work may still be running/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Cancel run' })).toBeNull();
      expect(cancel).toHaveBeenCalledExactlyOnceWith({ runId: run.id });
    } finally {
      readRun.mockReset();
      cancel.mockReset();
    }
  });
  it.each(['cancelling', 'cancelled'] as const)('warns on reopening a %s run from an older controller', status => {
    render(<PipelineRunDetail run={{ id: 'copy-id', pipelineId: definition.id, status,
      startedAt: definition.createdAt, completedAt: null, triggeredBy: 'operator', params: {}, steps: [],
    }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Check the process and its result on the remote node before retrying');
  });
  it('shows a release attempt identity and unconfirmed effects in the existing run detail', () => {
    render(<PipelineRunDetail run={{ id: 'release-run', pipelineId: 'definition', status: 'failed',
      startedAt: '2026-11-12T00:00:00Z', completedAt: '2026-11-12T00:00:01Z', triggeredBy: 'operator', params: {},
      steps: [{ name: 'publish', kind: 'release', status: 'failed', duration: 1000, executions: [{ attempt: 1, state: 'unconfirmed',
        artifact: { releaseId: 'publication-1', manifestSha256: 'a'.repeat(64), artifactSha256: 'b'.repeat(64), producerApp: 'publisher', projectCommit: 'c'.repeat(40), frameworkCommit: 'd'.repeat(40) },
        consumer: { releaseId: 'consumer-1', manifestSha256: 'e'.repeat(64), app: 'publisher' },
        installationRoot: '/installed/verified', treeSha256: 'f'.repeat(64), entry: '/installed/verified/dist/publish.mjs', executable: '/runtime/node',
        cwd: '/operator', environmentSha256: '3'.repeat(64),
        target: { platform: 'linux', arch: 'arm64', node: 'v24.13.0', abi: '137', executableSha256: '1'.repeat(64), libc: '2.39' },
        owner: { id: 'owner-id', pid: 41, epoch: 3, lifetime: 'boot:birth', frameworkCommit: '2'.repeat(40) }, pid: 42,
      }] }],
    }} />);
    expect(screen.getByText(/unconfirmed effects/)).toBeInTheDocument();
    const evidence = screen.getByLabelText('publish release attempt 1');
    expect(evidence).toHaveTextContent('owner-id');
    expect(evidence).toHaveTextContent('boot:birth');
    expect(evidence).toHaveTextContent('/runtime/node');
    expect(evidence).toHaveTextContent('"pid": 42');
  });
  it('distinguishes retained, pending and unresolved work in recovery review', () => {
    render(<PipelineRunDetail run={{ id: 'checkpoint', pipelineId: 'definition', status: 'interrupted',
      startedAt: '2026-11-17T00:00:00Z', completedAt: null, triggeredBy: 'operator', params: {}, steps: [],
      recovery: { digest: 'd'.repeat(64), completed: ['build'], pending: ['verify'], blocked: ['deploy'] },
    }} />);
    expect(screen.getByText(/1 confirmed · 1 awaiting dispatch/)).toHaveTextContent('Continuation blocked by deploy');
  });
  it('shows the target and execution settings and submits the reviewed revision', async () => {
    render(
      <MemoryRouter>
        <PipelinesPage />
      </MemoryRouter>
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Run' }));
    await waitFor(() => expect(screen.getByText(/check · shell · edge-a/)).toBeInTheDocument());
    const settings = screen.getByLabelText('check execution settings');
    expect(screen.getByLabelText('observe execution settings')).toHaveTextContent('Private controller workspace');
    expect(settings).toHaveTextContent('/srv/app');
    expect(settings).toHaveTextContent('node-id');
    expect(settings).toHaveTextContent('"retries": 2');
    expect(settings).toHaveTextContent('params.enabled');
    expect(settings).toHaveTextContent('"MODE": "inspect"');
    fireEvent.click(screen.getByRole('button', { name: 'Prepare request' }));
    await waitFor(() => expect(prepare).toHaveBeenCalledWith({ runId: expect.any(String),
      id: definition.id, expectedRevision: definition.revision, params: {} }));
    expect(execute).not.toHaveBeenCalled();
    const runId = prepare.mock.calls.at(-1)![0].runId;
    fireEvent.click(await screen.findByRole('button', { name: 'Run automation' }));
    await waitFor(() => expect(execute).toHaveBeenCalledWith({ runId, expectedDigest: 'b'.repeat(64), params: {} }));
  });
});
