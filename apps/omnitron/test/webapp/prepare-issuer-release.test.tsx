// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PipelineRun } from '../../src/shared/dto/pipelines.js';

const rpc = vi.hoisted(() => ({ read: vi.fn(), prepare: vi.fn(), close: vi.fn(), refresh: vi.fn() }));
vi.mock('src/netron/client', () => ({ invokeStackLifecycle: rpc.prepare, pipelines: { getRunStatus: rpc.read } }));
const { PrepareIssuerReleaseDialog } = await import('../../webapp/src/components/prepare-issuer-release-dialog');
const { capturedBuild } = await import('../../webapp/src/utils/deployment-activity');

const workspace = { project: 'example', stack: 'prod' };
const artifact = { releaseId: 'release-1', captureFor: 'receiver', manifestSha256: 'c'.repeat(64), declarationsSha256: 'd'.repeat(64) };
const activity = { kind: 'build' as const, ...workspace, ...artifact, nodeId: 'issuer', testScope: 'e'.repeat(64),
  projectCommit: 'a'.repeat(40), omniCommit: 'b'.repeat(40) };
function run(changes = {}): PipelineRun {
  return { id: 'run-1', pipelineId: 'build', status: 'success', triggeredBy: 'builder', params: null,
    activity: { ...activity, ...changes }, startedAt: '2026-01-01', completedAt: '2026-01-02',
    steps: [{ name: 'build-release', status: 'success', exitCode: 0, duration: 10, releaseBuild: { ...artifact, ...changes } }] };
}
const source = capturedBuild(run(), workspace, 'receiver')!;
const props = { source, current: source, onClose: rpc.close, onSettled: rpc.refresh };
const submit = () => screen.getByRole('button', { name: 'Prepare' });
const receipt = { protocol: 1, digest: '9'.repeat(64), ...workspace, nodeId: 'receiver', release: artifact.releaseId,
  commit: activity.projectCommit, manifestSha256: artifact.manifestSha256, declarationsSha256: artifact.declarationsSha256 };
function fill() {
  const view = render(<PrepareIssuerReleaseDialog {...props} />);
  fireEvent.change(screen.getByLabelText(/Source directory/), { target: { value: '/source' } });
  fireEvent.change(screen.getByLabelText(/Release store/), { target: { value: '/store' } });
  return view;
}
afterEach(() => { cleanup(); vi.resetAllMocks(); });

it('limits preparation to successful releases for this exact workspace and recipient', () => {
  expect(capturedBuild(run(), workspace, 'issuer')).toBeNull();
  expect(capturedBuild(run(), { ...workspace, stack: 'dev' }, 'receiver')).toBeNull();
  expect(capturedBuild({ ...run(), status: 'failed' }, workspace, 'receiver')).toBeNull();
  expect(capturedBuild(run({ declarationsSha256: undefined }), workspace, 'receiver')).toBeNull();
});

it('reads the full run immediately before preparation and never starts the release', async () => {
  rpc.read.mockResolvedValue(run());
  rpc.prepare.mockResolvedValue(receipt);
  fill();
  expect(screen.getByText(activity.projectCommit)).toBeTruthy();
  expect(screen.getByText('receiver')).toBeTruthy();
  expect(screen.getByText(artifact.declarationsSha256)).toBeTruthy();
  expect(rpc.prepare).not.toHaveBeenCalled();
  fireEvent.click(submit());
  await screen.findByText(receipt.digest);
  expect(rpc.read).toHaveBeenCalledExactlyOnceWith({ runId: 'run-1' });
  expect(rpc.prepare).toHaveBeenCalledExactlyOnceWith('prepareRemoteReleaseSource', { ...workspace, release: artifact.releaseId,
    input: { nodeId: 'receiver', sourceRoot: '/source', storeRoot: '/store', manifestSha256: artifact.manifestSha256,
      declarationsSha256: artifact.declarationsSha256 } });
  expect(rpc.refresh).toHaveBeenCalledOnce();
  expect(rpc.close).not.toHaveBeenCalled();
});

it.each(['manifestSha256', 'declarationsSha256', 'projectCommit', 'omniCommit', 'captureFor', 'testScope', 'nodeId'] as const)(
  'refuses a different %s even when summary and step now agree', async field => {
    rpc.read.mockResolvedValue(run({ [field]: '0'.repeat(activity[field].length) }));
    fill();
    fireEvent.click(submit());
    await screen.findByText(/build or recipient changed/);
    expect(rpc.prepare).not.toHaveBeenCalled();
  });

it('blocks a stale submission if the workspace changes while reading the issuer', async () => {
  let finish!: (value: PipelineRun) => void;
  rpc.read.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const view = fill();
  fireEvent.click(submit());
  view.rerender(<PrepareIssuerReleaseDialog {...props} current={null} />);
  view.rerender(<PrepareIssuerReleaseDialog {...props} />);
  await act(async () => finish(run()));
  expect(rpc.prepare).not.toHaveBeenCalled();
});

it.each([{ commit: '3'.repeat(40) }, { publication: { fileTransferId: 'other' } }, { digest: 'bad' }])(
  'rejects an inconsistent receipt and does not replay the operation %o', async mismatch => {
    rpc.read.mockResolvedValue(run());
    rpc.prepare.mockResolvedValue({ ...receipt, ...mismatch });
    fill();
    fireEvent.click(submit());
    await screen.findByText(/Check Registration/);
    expect(screen.queryByRole('button', { name: 'Prepare' })).toBeNull();
    expect(rpc.prepare).toHaveBeenCalledOnce();
    expect(rpc.refresh).toHaveBeenCalledOnce();
  });
