// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { releaseApi } from 'src/netron/release-wire';
import BuildReleaseDialog from 'src/pages/releases/build-release-dialog';
import { DeployReleaseDialog } from './deploy-release-dialog';

const rpc = vi.hoisted(() => ({ check: vi.fn(), start: vi.fn(), preview: vi.fn(), build: vi.fn() }));
vi.mock('src/netron/client', () => ({
  invokeStackLifecycle: rpc.check, project: { getDeployProgress: async () => [] },
  releases: { previewTests: rpc.preview, build: rpc.build, list: async () => ({ releases: [] }) },
}));
vi.mock('src/auth/access', () => ({ useAccess: () => ({ can: () => true, snapshot: { userId: 'builder', role: 'admin' } }) }));
vi.mock('src/stores/project.store', () => {
  const state = { projects: [{ name: 'sample' }], stacksByProject: { sample: [
    { name: 'prod', type: 'remote', status: 'running', infrastructureMode: 'reconcile' },
  ] }, pendingOps: {}, stackReadErrors: {}, startStack: rpc.start, fetchStacks: vi.fn() };
  return { useProjectStore: Object.assign((select: (value: typeof state) => unknown) => select(state), { getState: () => state }) };
});
afterEach(() => { cleanup(); sessionStorage.clear(); vi.resetAllMocks(); });

const projectCommit = 'a'.repeat(64);
const testBase = 'b'.repeat(64);
const preview = { projectCommit, shallow: false, workspace: '', stackPolicy: 'declared',
  testPlan: { mode: 'affected', base: testBase, selected: ['compile'], omitted: [] } };
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

it('pins matching SHA-256 revisions through preview and build, rejecting a mixed-format comparison', async () => {
  rpc.preview.mockResolvedValue(preview);
  rpc.build.mockResolvedValue({ buildId: 'build-1' });
  render(<BuildReleaseDialog open pinned defaultProject="sample" defaultStack="prod" onClose={vi.fn()} onStarted={vi.fn()}
    preflight={{ root: '/releases', canBuild: true, missingTools: [], path: [], load: null, cpus: null, testPreview: 1, testSelection: 1 }} />);
  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Application tests' }));
  fireEvent.click(await screen.findByRole('option', { name: 'Affected tests' }));
  fill('Project commit', projectCommit);
  fill('Compare with', testBase.slice(0, 40));
  const review = screen.getByRole('button', { name: 'Preview tests' });
  expect(review.hasAttribute('disabled')).toBe(true);
  fill('Compare with', testBase);
  fireEvent.click(review);
  const panel = await screen.findByRole('region', { name: 'Test preview' });
  expect(panel.textContent).toContain(projectCommit);
  expect(panel.textContent).toContain(testBase);
  const request = { project: 'sample', forStack: 'prod', tests: 'affected', projectCommit, testBase };
  expect(rpc.preview).toHaveBeenCalledExactlyOnceWith(request);
  fireEvent.click(screen.getByRole('button', { name: 'Build' }));
  await waitFor(() => expect(rpc.build).toHaveBeenCalledExactlyOnceWith(request));
});

it('rejects an implicit preview base in another Git object format', async () => {
  rpc.preview.mockResolvedValue({ ...preview, testPlan: { ...preview.testPlan, base: testBase.slice(0, 40) } });
  await expect(releaseApi.previewTests({ project: 'sample', forStack: 'prod', tests: 'affected' })).rejects.toThrow(/mismatched/);
});

it('keeps the complete SHA-256 recovery probe through review and deployment', async () => {
  const recovery = { release: 'compatible', runId: '31f297a8-93eb-455f-8267-19cdf415bd3f', probeCommit: projectCommit };
  const digest = 'd'.repeat(64);
  rpc.start.mockResolvedValue({ state: 'confirmed' });
  rpc.check.mockResolvedValueOnce({ ok: false, state: 'replacement-unavailable', because: 'Choose a compatible return release',
    migrationHistory: { kind: 'added-migrations', total: 1, entries: ['003.sql'] } });
  rpc.check.mockResolvedValue({ ok: true, deployment: {
    digest, nodeId: 'receiver', stop: { applications: ['ledger'], containers: [] }, rollback: { release: recovery.release },
    postWriteRecovery: { incumbent: { release: 'previous' }, runId: recovery.runId, probeCommit: recovery.probeCommit, proofDigest: 'c'.repeat(64) },
  } });
  render(<MemoryRouter><DeployReleaseDialog open project="sample" stack="prod" release={null} onClose={vi.fn()} /></MemoryRouter>);
  fireEvent.change(screen.getByRole('combobox', { name: 'Release ID' }), { target: { value: 'candidate' } });
  await screen.findByLabelText('Recovery release ID');
  fill('Recovery release ID', recovery.release);
  fill('Recovery qualification run ID', recovery.runId);
  fill('Recovery probe commit', recovery.probeCommit.slice(0, 63));
  const review = screen.getByRole('button', { name: 'Review recovery release' });
  expect(review.hasAttribute('disabled')).toBe(true);
  fill('Recovery probe commit', recovery.probeCommit);
  fireEvent.click(review);
  await screen.findByText('Application probe commit · ' + recovery.probeCommit);
  expect(rpc.check).toHaveBeenLastCalledWith('checkRelease', { project: 'sample', stack: 'prod', release: 'candidate', recovery });
  fireEvent.click(screen.getByRole('button', { name: 'Stop and deploy' }));
  await waitFor(() => expect(rpc.start).toHaveBeenCalledExactlyOnceWith('sample', 'prod', { release: 'candidate', deploymentReview: digest, recovery }));
});
