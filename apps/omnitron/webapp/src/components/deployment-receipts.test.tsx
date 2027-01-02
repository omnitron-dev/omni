// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PipelineRun, PipelineRunSummary } from '@omnitron-dev/omnitron/dto/services';
import { capturedBuild } from 'src/utils/deployment-activity';
import { PipelineRunDetail } from './pipeline-run-detail';
import { PrepareIssuerReleaseDialog } from './prepare-issuer-release-dialog';

const rpc = vi.hoisted(() => ({ read: vi.fn(), prepare: vi.fn() }));
vi.mock('src/netron/client', () => ({ pipelines: { getRunStatus: rpc.read }, invokeStackLifecycle: rpc.prepare }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const scope = { project: 'example', stack: 'prod' };
const artifact = { releaseId: 'release-1', captureFor: 'receiver', manifestSha256: 'c'.repeat(64), declarationsSha256: 'd'.repeat(64) };
const activity = { kind: 'build' as const, ...scope, ...artifact, nodeId: 'issuer', testScope: 'e'.repeat(64),
  projectCommit: 'a'.repeat(40), omniCommit: 'b'.repeat(40) };
const summary: PipelineRunSummary = { id: 'run-1', pipelineId: 'build', status: 'success', activity,
  startedAt: '2027-01-01', completedAt: '2027-01-02', triggeredBy: 'builder' };
const step = { name: 'build-release', status: 'success', exitCode: 0, duration: 1, completedAt: summary.completedAt! };

it.each(['projectCommit', 'omniCommit'])('requires a full lowercase Git object id for %s', key => {
  for (const value of ['a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), ['a'.repeat(40)]])
    expect(capturedBuild({ ...summary, activity: { ...activity, [key]: value } }, scope, 'receiver')).toBeNull();
});

function submit(source: NonNullable<ReturnType<typeof capturedBuild>>) {
  render(<PrepareIssuerReleaseDialog source={source} current={source} onClose={vi.fn()} onSettled={vi.fn()} />);
  fireEvent.change(screen.getByLabelText(/Source directory/), { target: { value: '/source' } });
  fireEvent.change(screen.getByLabelText(/Release store/), { target: { value: '/store' } });
  fireEvent.click(screen.getByRole('button', { name: 'Prepare' }));
}

function issuerBuild(project = 64, sdk = 64) {
  const commits = { projectCommit: 'a'.repeat(project), omniCommit: 'b'.repeat(sdk) };
  const build = { ...summary, activity: { ...activity, ...commits } };
  const run = { ...build, params: null, steps: [{ ...step, remoteOutcome: 'completed', releaseBuild: artifact }] };
  const receipt = { protocol: 1, digest: '9'.repeat(64), ...scope, nodeId: artifact.captureFor,
    release: artifact.releaseId, commit: commits.projectCommit, manifestSha256: artifact.manifestSha256,
    declarationsSha256: artifact.declarationsSha256 };
  return { run, receipt, source: capturedBuild(build, scope, 'receiver')! };
}

it.each([[40, 40], [64, 40], [40, 64], [64, 64]])('prepares the exact %i/%i issuer revisions', async (project, sdk) => {
  const { run, receipt, source } = issuerBuild(project, sdk);
  rpc.read.mockResolvedValue(run);
  rpc.prepare.mockResolvedValue(receipt);
  submit(source);
  await screen.findByText(/Release prepared/);
  expect(screen.getByText(run.activity.projectCommit)).toBeTruthy();
  expect(screen.getByText(run.activity.omniCommit)).toBeTruthy();
  expect(rpc.read).toHaveBeenCalledExactlyOnceWith({ runId: run.id });
  expect(rpc.prepare).toHaveBeenCalledExactlyOnceWith('prepareRemoteReleaseSource', {
    ...scope, release: artifact.releaseId, input: { nodeId: artifact.captureFor, sourceRoot: '/source', storeRoot: '/store',
      manifestSha256: artifact.manifestSha256, declarationsSha256: artifact.declarationsSha256 },
  });
});

it.each(['projectCommit', 'omniCommit'] as const)('rejects a changed final digit of the SHA-256 %s before dispatch', async key => {
  const { run, source } = issuerBuild();
  run.activity[key] = run.activity[key].slice(0, -1) + '0';
  rpc.read.mockResolvedValue(run);
  submit(source);
  await screen.findByText(/build or recipient changed/);
  expect(rpc.prepare).not.toHaveBeenCalled();
});

it('refuses a receipt reporting only the first 40 digits of a SHA-256 project commit', async () => {
  const { run, receipt, source } = issuerBuild();
  rpc.read.mockResolvedValue(run);
  rpc.prepare.mockResolvedValue({ ...receipt, commit: receipt.commit.slice(0, 40) });
  submit(source);
  await screen.findByText(/Check Registration/);
  expect(rpc.prepare).toHaveBeenCalledOnce();
  expect(screen.queryByText(/Release prepared/)).toBeNull();
});

it('does not prepare a captured build whose full journal reports an unconfirmed remote exit', async () => {
  const run: PipelineRun = { ...summary, params: null, steps: [{ ...step, remoteOutcome: 'unconfirmed', releaseBuild: artifact }] };
  rpc.read.mockResolvedValue(run);
  submit(capturedBuild(summary, scope, 'receiver')!);
  await screen.findByRole('alert');
  expect(rpc.read).toHaveBeenCalledExactlyOnceWith({ runId: summary.id });
  expect(rpc.prepare).not.toHaveBeenCalled();
  expect(capturedBuild(run, scope, 'receiver')).toBeNull();
});

it('does not confirm a deployment from matching stdout when the remote exit is unconfirmed', () => {
  const deployment = { ...scope, nodeId: 'ba0d15ea-a301-4cfe-933e-35fd98b61044',
    operator: '1'.repeat(40), revision: '2'.repeat(40), artifact: '3'.repeat(64) };
  const run: PipelineRun = { ...summary, deployment, activity: undefined, params: null,
    review: { protocol: 1, definitionRevision: '4'.repeat(64), digest: '5'.repeat(64), parameterNames: [], projects: [] },
    steps: [{ ...step, name: 'deploy', kind: 'xec', nodeId: deployment.nodeId, remoteOutcome: 'unconfirmed',
      output: JSON.stringify({ status: 'confirmed', deployment }) }] };
  const { rerender } = render(<PipelineRunDetail run={run} />);
  expect(screen.queryByText(/Deployment confirmed by/)).toBeNull();
  expect(screen.getByText(/Deployment unconfirmed/)).toBeTruthy();
  run.steps[0]!.remoteOutcome = 'completed';
  rerender(<PipelineRunDetail run={run} />);
  expect(screen.getByText(/Deployment confirmed by/)).toBeTruthy();
});

it('counts only build steps with a confirmed or legacy exit', () => {
  const run: PipelineRun = { ...summary, params: null, steps: [
    { ...step, name: 'check', kind: 'build-issuer' },
    { ...step, name: 'compile', completedAt: '2027-01-01' },
    { ...step, name: 'publish', remoteOutcome: 'unconfirmed' },
  ] };
  render(<PipelineRunDetail run={run} />);
  expect(screen.getByText(/Last completed build step · compile/)).toBeTruthy();
});
