// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReleasePreflightView } from '../../webapp/src/netron/release-wire';

const mocks = vi.hoisted(() => ({ build: vi.fn(), preview: vi.fn(), can: vi.fn(), fetchStacks: vi.fn(), snapshot: { role: 'admin' } as { role: string } | null }));
vi.mock('src/netron/client', () => ({ releases: { build: mocks.build, previewTests: mocks.preview } }));
vi.mock('src/auth/access', () => ({ useAccess: () => ({ snapshot: mocks.snapshot, can: mocks.can }) }));
vi.mock('src/stores/project.store', () => {
  const state = { projects: [{ name: 'sample' }], stacksByProject: { sample: [] }, fetchStacks: mocks.fetchStacks };
  return { useProjectStore: (select: (value: typeof state) => unknown) => select(state) };
});
const { default: BuildReleaseDialog } = await import('../../webapp/src/pages/releases/build-release-dialog');
const legacyPreflight: ReleasePreflightView = { root: '/private/releases', canBuild: true, missingTools: [], path: [], load: [0, 0, 0], cpus: 2, frameworkSource: 1 };
const preflight = { ...legacyPreflight, testSelection: 1 as const };
const props = () => ({ open: true, onClose: vi.fn(), onStarted: vi.fn(), defaultProject: 'sample', preflight });
beforeEach(() => {
  mocks.snapshot = { role: 'admin' };
  mocks.can.mockImplementation(permission => permission === 'OmnitronRelease.previewTests');
  mocks.build.mockResolvedValue({ buildId: 'private-build' });
});
afterEach(() => { cleanup(); vi.resetAllMocks(); });
const submit = () => screen.getByRole('button', { name: 'Build' });
function sourceOptions() { fireEvent.click(screen.getByRole('button', { name: /SDK source/ })); }
const selective = { ...preflight, publish: 1 as const };
const previewable = { ...selective, testPreview: 1 as const };
const preview = () => screen.getByRole('button', { name: 'Preview tests' });
const samplePreview = { projectCommit: 'f'.repeat(40), shallow: false, workspace: 'services', stackPolicy: 'declared',
  testPlan: { mode: 'affected', base: 'b'.repeat(40), selected: ['check', 'unit:api'], omitted: ['unit:site'] } };
async function chooseTests(name: string) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Application tests' }));
  fireEvent.click(await screen.findByRole('option', { name }));
}

it('defaults to required checks only when the controller advertises selection', async () => {
  render(<BuildReleaseDialog {...props()} preflight={previewable} />);
  fireEvent.click(submit());
  expect(mocks.preview).not.toHaveBeenCalled();
  await waitFor(() => expect(mocks.build).toHaveBeenCalledWith({ project: 'sample', tests: 'none' }));
});

it('previews just the selection and pins both resolved commits, preserving build-only settings', async () => {
  mocks.preview.mockResolvedValue({ ...samplePreview, shallow: true, stackPolicy: 'deferred' });
  render(<BuildReleaseDialog {...props()} pinned defaultStack="prod" preflight={previewable} />);
  await chooseTests('Affected tests');
  fireEvent.change(screen.getByLabelText('Framework commit'), { target: { value: 'd'.repeat(40) } });
  sourceOptions();
  fireEvent.change(screen.getByLabelText('Environment for the gates'), { target: { value: 'TEST_PORT=8020' } });
  fireEvent.click(screen.getByLabelText('Publish verified build to shared store'));
  fireEvent.click(preview());
  const display = await screen.findByRole('region', { name: 'Test preview' });
  expect(display.textContent).toContain(samplePreview.projectCommit);
  expect(display.textContent).toContain(samplePreview.testPlan.base);
  expect(display.textContent).toContain('Omitted · unit:site');
  expect(display.textContent).toContain('may require additional checks');
  expect(display.textContent).toContain('Git history is limited');
  expect(display.textContent).not.toContain('passed');
  expect(mocks.preview).toHaveBeenCalledExactlyOnceWith({ project: 'sample', forStack: 'prod', tests: 'affected' });
  expect(mocks.build).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(submit()); });
  expect(mocks.build).toHaveBeenCalledExactlyOnceWith({ project: 'sample', forStack: 'prod', tests: 'affected',
    testBase: samplePreview.testPlan.base, projectCommit: samplePreview.projectCommit, omniCommit: 'd'.repeat(40),
    publish: true, env: { TEST_PORT: '8020' } });
});

it.each(['all', 'none'] as const)('pins a reviewed %s selection without creating a comparison base', async mode => {
  mocks.preview.mockResolvedValue({ ...samplePreview, stackPolicy: 'unscoped',
    testPlan: { mode, selected: ['compile'], omitted: mode === 'all' ? [] : ['unit:web'] } });
  render(<BuildReleaseDialog {...props()} preflight={previewable} />);
  if (mode === 'all') await chooseTests('All tests');
  fireEvent.click(preview());
  await screen.findByText(samplePreview.projectCommit);
  expect(mocks.preview).toHaveBeenCalledExactlyOnceWith({ project: 'sample', tests: mode });
  await act(async () => { fireEvent.click(submit()); });
  expect(mocks.build).toHaveBeenCalledExactlyOnceWith({ project: 'sample', tests: mode, projectCommit: samplePreview.projectCommit });
});

it('shows producer requirements separately when local suites are omitted', async () => {
  mocks.preview.mockResolvedValue({ ...samplePreview, requiredProducerGates: ['test:issuer', 'build'],
    testPlan: { mode: 'none', selected: ['build'], omitted: ['unit:site'] } });
  render(<BuildReleaseDialog {...props()} pinned defaultStack="prod" preflight={previewable} />);
  await chooseTests('Required checks only');
  fireEvent.click(preview());
  const section = await screen.findByRole('region', { name: 'Required producer checks' });
  expect(section.textContent).toContain('test:issuer, build');
  expect(section.textContent).toContain('Import will check');
  expect(section.textContent).not.toContain('passed');
});

it('discards an older pending preview even when returning to the same selection', async () => {
  let late!: (value: unknown) => void;
  mocks.preview.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }))
    .mockResolvedValueOnce({ ...samplePreview, projectCommit: '9'.repeat(40) });
  render(<BuildReleaseDialog {...props()} pinned defaultStack="prod" preflight={previewable} />);
  await chooseTests('Affected tests');
  fireEvent.click(preview());
  expect(submit().hasAttribute('disabled')).toBe(true);
  await chooseTests('Required checks only');
  await chooseTests('Affected tests');
  fireEvent.click(preview());
  await screen.findByText('9'.repeat(40));
  await act(async () => late(samplePreview));
  expect(screen.queryByText(samplePreview.projectCommit)).toBeNull();
  await act(async () => { fireEvent.click(submit()); });
  expect(mocks.build).toHaveBeenCalledWith({ project: 'sample', forStack: 'prod', tests: 'affected',
    testBase: samplePreview.testPlan.base, projectCommit: '9'.repeat(40) });
});

it('invalidates the preview when editing the source and preserves explicit commits after clearing', async () => {
  mocks.preview.mockResolvedValue({ ...samplePreview, stackPolicy: 'unscoped' });
  render(<BuildReleaseDialog {...props()} preflight={previewable} />);
  await chooseTests('Affected tests');
  expect(preview().hasAttribute('disabled')).toBe(true);
  const project = screen.getByLabelText('Project commit');
  fireEvent.change(screen.getByPlaceholderText('Full Git commit'), { target: { value: samplePreview.testPlan.base } });
  fireEvent.change(project, { target: { value: 'bad' } });
  expect(preview().hasAttribute('disabled')).toBe(true);
  fireEvent.change(project, { target: { value: samplePreview.projectCommit } });
  fireEvent.click(preview());
  await screen.findByText(samplePreview.projectCommit);
  fireEvent.click(screen.getByRole('button', { name: 'Clear preview' }));
  expect((project as HTMLInputElement).value).toBe(samplePreview.projectCommit);
  fireEvent.click(preview());
  await screen.findByText(samplePreview.projectCommit);
  fireEvent.change(project, { target: { value: 'a'.repeat(40) } });
  expect(screen.queryByRole('region', { name: 'Test preview' })).toBeNull();
  await act(async () => { fireEvent.click(submit()); });
  expect(mocks.build).toHaveBeenCalledWith({ project: 'sample', tests: 'affected',
    testBase: samplePreview.testPlan.base, projectCommit: 'a'.repeat(40) });
});

it('keeps a full build available when an executable runner has no test catalog', async () => {
  mocks.preview.mockRejectedValue(Error('No declared catalog'));
  render(<BuildReleaseDialog {...props()} preflight={previewable} />);
  await chooseTests('All tests');
  fireEvent.click(preview());
  await screen.findByText(/No declared catalog/);
  await act(async () => { fireEvent.click(submit()); });
  expect(mocks.build).toHaveBeenCalledWith({ project: 'sample', tests: 'all' });
});

it('requires a new preview or an explicit clear after a failed affected preview', async () => {
  mocks.preview.mockRejectedValueOnce(Error('Repository unavailable')).mockResolvedValueOnce(samplePreview);
  render(<BuildReleaseDialog {...props()} pinned defaultStack="prod" preflight={previewable} />);
  await chooseTests('Affected tests');
  fireEvent.click(preview());
  await screen.findByText(/Repository unavailable/);
  expect(submit().hasAttribute('disabled')).toBe(true);
  fireEvent.click(submit());
  expect(mocks.build).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Retry preview' }));
  await screen.findByRole('region', { name: 'Test preview' });
  expect(mocks.preview).toHaveBeenCalledTimes(2);
  await act(async () => { fireEvent.click(submit()); });
  expect(mocks.build).toHaveBeenCalledExactlyOnceWith({ project: 'sample', forStack: 'prod', tests: 'affected',
    projectCommit: samplePreview.projectCommit, testBase: samplePreview.testPlan.base });
});

it('keeps mandatory checks only after explicitly dismissing a mismatched preview', async () => {
  mocks.preview.mockResolvedValue(samplePreview);
  render(<BuildReleaseDialog {...props()} pinned defaultStack="prod" preflight={previewable} />);
  await chooseTests('Required checks only');
  fireEvent.click(preview());
  await screen.findByText(/mismatched test preview/);
  expect(submit().hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Clear preview' }));
  await act(async () => { fireEvent.click(submit()); });
  expect(mocks.build).toHaveBeenCalledExactlyOnceWith({ project: 'sample', forStack: 'prod', tests: 'none' });
});

it('requires both the capability and grant, and never silently drops a reviewed commit on loss of access', async () => {
  const p = props();
  const view = render(<BuildReleaseDialog {...p} preflight={selective} />);
  expect(screen.queryByRole('button', { name: 'Preview tests' })).toBeNull();
  mocks.can.mockReturnValue(false);
  view.rerender(<BuildReleaseDialog {...p} preflight={previewable} />);
  expect(screen.queryByRole('button', { name: 'Preview tests' })).toBeNull();
  mocks.can.mockReturnValue(true);
  view.rerender(<BuildReleaseDialog {...p} preflight={previewable} />);
  mocks.preview.mockResolvedValue({ ...samplePreview, stackPolicy: 'unscoped', testPlan: { mode: 'all', selected: ['compile'], omitted: [] } });
  await chooseTests('All tests');
  fireEvent.click(preview());
  await screen.findByText(samplePreview.projectCommit);
  view.rerender(<BuildReleaseDialog {...p} preflight={selective} />);
  expect(screen.getByText(/Preview access changed/)).toBeTruthy();
  expect(submit().hasAttribute('disabled')).toBe(true);
  expect(mocks.build).not.toHaveBeenCalled();
  mocks.preview.mockRejectedValue(Error('HEAD moved'));
  view.rerender(<BuildReleaseDialog {...p} preflight={previewable} />);
  expect(screen.getByText(samplePreview.projectCommit)).toBeTruthy();
  expect(mocks.preview).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.click(submit()); });
  expect(mocks.build).toHaveBeenCalledExactlyOnceWith({ project: 'sample', tests: 'all', projectCommit: samplePreview.projectCommit });
});

it('retains only the two reviewed commits when a grant returns for the same selection', async () => {
  const p = { ...props(), preflight: previewable, pinned: true, defaultStack: 'prod' };
  const view = render(<BuildReleaseDialog {...p} />);
  mocks.preview.mockResolvedValue(samplePreview);
  await chooseTests('Affected tests');
  fireEvent.click(preview());
  await screen.findByText(samplePreview.projectCommit);
  mocks.can.mockReturnValue(false);
  view.rerender(<BuildReleaseDialog {...p} />);
  expect(screen.queryByRole('region', { name: 'Test preview' })).toBeNull();
  expect(screen.queryByPlaceholderText(samplePreview.projectCommit)).toBeNull();
  expect(screen.queryByPlaceholderText(samplePreview.testPlan.base)).toBeNull();
  expect(submit().hasAttribute('disabled')).toBe(true);
  mocks.can.mockReturnValue(true);
  view.rerender(<BuildReleaseDialog {...p} />);
  const previewRegion = screen.getByRole('region', { name: 'Test preview' });
  expect(previewRegion.textContent).toContain(samplePreview.projectCommit);
  expect(previewRegion.textContent).toContain(samplePreview.testPlan.base);
  expect(previewRegion.textContent).not.toContain('unit:api');
  expect(mocks.preview).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.click(submit()); });
  expect(mocks.build).toHaveBeenCalledExactlyOnceWith({ project: 'sample', forStack: 'prod', tests: 'affected',
    projectCommit: samplePreview.projectCommit, testBase: samplePreview.testPlan.base });
});

it('requires a choice after losing access during a pending preview, even for all tests', async () => {
  const p = { ...props(), preflight: previewable };
  const view = render(<BuildReleaseDialog {...p} />);
  let resolve!: (value: unknown) => void;
  mocks.preview.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await chooseTests('All tests');
  fireEvent.click(preview());
  mocks.can.mockReturnValue(false);
  view.rerender(<BuildReleaseDialog {...p} />);
  mocks.can.mockReturnValue(true);
  view.rerender(<BuildReleaseDialog {...p} />);
  await act(async () => resolve({ ...samplePreview, stackPolicy: 'unscoped', testPlan: { mode: 'all', selected: ['compile'], omitted: [] } }));
  expect(screen.queryByText(samplePreview.projectCommit)).toBeNull();
  expect(mocks.preview).toHaveBeenCalledTimes(1);
  expect(submit().hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Clear preview' }));
  expect(submit().hasAttribute('disabled')).toBe(false);
});

it('pins the deployment workspace and uses the selected release as the comparison base', async () => {
  render(<BuildReleaseDialog {...props()} pinned defaultStack="prod" preflight={selective} />);
  expect(screen.queryByRole('combobox', { name: 'Project' })).toBeNull();
  await chooseTests('Affected tests');
  expect(screen.getByPlaceholderText('Selected release on prod')).toBeTruthy();
  fireEvent.click(submit());
  await waitFor(() => expect(mocks.build).toHaveBeenCalledWith({ project: 'sample', forStack: 'prod', tests: 'affected' }));
});

it('requires the full comparison SHA when no release stack is chosen', async () => {
  render(<BuildReleaseDialog {...props()} preflight={selective} />);
  await chooseTests('Affected tests');
  expect(submit().hasAttribute('disabled')).toBe(true);
  const input = screen.getByPlaceholderText('Full Git commit');
  for (const invalid of ['01234567', 'X'.repeat(40), 'A'.repeat(40)]) {
    fireEvent.change(input, { target: { value: invalid } });
    expect(submit().hasAttribute('disabled')).toBe(true);
  }
  expect(mocks.build).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: ' ' + 'e'.repeat(40) + ' ' } });
  fireEvent.click(submit());
  await waitFor(() => expect(mocks.build).toHaveBeenCalledWith({ project: 'sample', tests: 'affected', testBase: 'e'.repeat(40) }));
});

it('ignores a late start reply after switching to another stack', async () => {
  const p = props();
  let finish!: (value: unknown) => void;
  mocks.build.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = render(<BuildReleaseDialog {...p} pinned defaultStack="prod" preflight={selective} />);
  fireEvent.click(submit());
  view.rerender(<BuildReleaseDialog {...p} pinned defaultStack="staging" preflight={selective} />);
  await act(async () => finish({ buildId: 'old' }));
  expect(p.onStarted).not.toHaveBeenCalled();
  expect(p.onClose).not.toHaveBeenCalled();
  expect(submit().hasAttribute('disabled')).toBe(false);
});

it('allows operator publication with required checks and omits the previous comparison base', async () => {
  mocks.snapshot = { role: 'operator' };
  render(<BuildReleaseDialog {...props()} preflight={selective} />);
  await chooseTests('Affected tests');
  fireEvent.change(screen.getByPlaceholderText('Full Git commit'), { target: { value: 'a'.repeat(40) } });
  await chooseTests('Required checks only');
  expect(screen.getByText(/Required checks still run/)).toBeTruthy();
  fireEvent.click(screen.getByLabelText('Publish verified build to shared store'));
  fireEvent.click(submit());
  await waitFor(() => expect(mocks.build).toHaveBeenCalledWith({ project: 'sample', tests: 'none', publish: true }));
});

it('preserves diagnostic requests from the legacy toggle without pretending to preview tests', async () => {
  render(<BuildReleaseDialog {...props()} preflight={legacyPreflight} />);
  fireEvent.click(screen.getByLabelText('Skip the gates'));
  expect(screen.queryByRole('button', { name: 'Preview tests' })).toBeNull();
  await act(async () => { fireEvent.click(submit()); });
  expect(mocks.build).toHaveBeenCalledExactlyOnceWith({ project: 'sample', skipGates: true });
});

it('keeps diagnostic builds separate from a release with required checks', async () => {
  render(<BuildReleaseDialog {...props()} preflight={previewable} />);
  await chooseTests('Diagnostic build · skip all gates');
  expect(screen.queryByRole('button', { name: 'Preview tests' })).toBeNull();
  expect(screen.getByLabelText('Publish verified build to shared store').hasAttribute('disabled')).toBe(true);
  fireEvent.click(submit());
  await waitFor(() => expect(mocks.build).toHaveBeenCalledWith({ project: 'sample', skipGates: true }));
});

it('refuses a stale fast-build selection when the controller loses the capability', async () => {
  const p = props();
  const view = render(<BuildReleaseDialog {...p} preflight={selective} />);
  await chooseTests('Required checks only');
  view.rerender(<BuildReleaseDialog {...p} preflight={legacyPreflight} />);
  expect(submit().hasAttribute('disabled')).toBe(true);
  expect(screen.getByText(/controller cannot select tests/)).toBeTruthy();
  fireEvent.click(submit());
  expect(mocks.build).not.toHaveBeenCalled();
});

it('shows the configured store destination and explains why publication is unavailable', () => {
  const p = props(), location = 's3://artifacts at http://127.0.0.1:9000 via SSH storage.example:22';
  const view = render(<BuildReleaseDialog {...p} preflight={{ ...preflight, publish: 1, store: { state: 'configured', location } }} />);
  expect(screen.getByText(location)).toBeTruthy();
  view.rerender(<BuildReleaseDialog {...p} preflight={{ ...preflight, store: { state: 'invalid' } }} />);
  expect(screen.getByText('Release store configuration is invalid.')).toBeTruthy();
  expect(screen.queryByLabelText('Publish verified build to shared store')).toBeNull();
});

it('requires explicit consent to all tests on a legacy controller and omits unsupported fields', async () => {
  const p = props();
  render(<BuildReleaseDialog {...p} preflight={legacyPreflight} />);
  expect(submit().hasAttribute('disabled')).toBe(true);
  fireEvent.click(submit());
  expect(mocks.build).not.toHaveBeenCalled();
  await chooseTests('All tests');
  fireEvent.click(submit());
  await waitFor(() => expect(p.onStarted).toHaveBeenCalled());
  expect(mocks.build).toHaveBeenCalledWith({ project: 'sample' });
});

it('only submits publication when the current controller advertises a shared store', async () => {
  const p = { ...props(), preflight: legacyPreflight };
  const view = render(<BuildReleaseDialog {...p} />);
  const name = /publish verified build to shared store/i;
  expect(screen.queryByLabelText(name)).toBeNull();
  view.rerender(<BuildReleaseDialog {...p} preflight={{ ...legacyPreflight, publish: 1 }} />);
  await chooseTests('All tests');
  fireEvent.click(screen.getByLabelText(name));
  expect(screen.getByLabelText('Skip the gates').hasAttribute('disabled')).toBe(true);
  view.rerender(<BuildReleaseDialog {...p} />);
  expect(submit().hasAttribute('disabled')).toBe(true);
  view.rerender(<BuildReleaseDialog {...p} preflight={{ ...legacyPreflight, publish: 1 }} />);
  fireEvent.click(submit());
  await waitFor(() => expect(mocks.build).toHaveBeenCalledWith({ project: 'sample', publish: true }));
});

it('sends an arbitrary Git host and its explicit ref through the shared build request', async () => {
  render(<BuildReleaseDialog {...props()} />);
  sourceOptions();
  fireEvent.change(screen.getByLabelText('SDK repository'), { target: { value: 'ssh://git@forge.example/platform/omni.git' } });
  fireEvent.change(screen.getByLabelText('Required source ref (optional)'), { target: { value: 'refs/heads/production' } });
  fireEvent.click(submit());
  await waitFor(() => expect(mocks.build).toHaveBeenCalledWith({ project: 'sample', tests: 'none', frameworkSource: { repository: 'ssh://git@forge.example/platform/omni.git', ref: 'refs/heads/production' } }));
});

it('rejects credentials before the request and does not echo them in the error', () => {
  render(<BuildReleaseDialog {...props()} />);
  sourceOptions();
  fireEvent.change(screen.getByLabelText('SDK repository'), { target: { value: 'https://secret-token@git.example/omni.git' } });
  expect(submit().hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('alert').textContent).not.toContain('secret-token');
  fireEvent.click(submit());
  expect(mocks.build).not.toHaveBeenCalled();
});

it('never sends a source override to a controller that has not advertised support', () => {
  const p = props();
  const { frameworkSource: _capability, ...legacy } = preflight;
  const view = render(<BuildReleaseDialog {...p} preflight={legacy} />);
  sourceOptions();
  expect(screen.getByLabelText('SDK repository').hasAttribute('disabled')).toBe(true);
  view.rerender(<BuildReleaseDialog {...p} />);
  fireEvent.change(screen.getByLabelText('SDK repository'), { target: { value: '/srv/mirrors/omni.git' } });
  view.rerender(<BuildReleaseDialog {...p} preflight={legacy} />);
  expect(submit().hasAttribute('disabled')).toBe(true);
  fireEvent.click(submit());
  expect(mocks.build).not.toHaveBeenCalled();
});

it.each(['operator', 'viewer', null])('does not offer an SDK override without current administrator access (%s)', (role) => {
  mocks.snapshot = role ? { role } : null;
  render(<BuildReleaseDialog {...props()} />);
  sourceOptions();
  expect(screen.getByLabelText('SDK repository').hasAttribute('disabled')).toBe(true);
  expect(screen.getByText(/Selecting another SDK source requires administrator access/)).toBeTruthy();
});

it('keeps an operator build on the registered project defaults', async () => {
  mocks.snapshot = { role: 'operator' };
  render(<BuildReleaseDialog {...props()} />);
  fireEvent.click(submit());
  await waitFor(() => expect(mocks.build).toHaveBeenCalledWith({ project: 'sample', tests: 'none' }));
  expect(screen.getByLabelText('Environment for the gates').hasAttribute('disabled')).toBe(true);
});

it('allows an administrator to submit environment overrides', async () => {
  render(<BuildReleaseDialog {...props()} />);
  fireEvent.change(screen.getByLabelText('Environment for the gates'), { target: { value: 'TEST_PORT=45432' } });
  fireEvent.click(submit());
  await waitFor(() => expect(mocks.build).toHaveBeenCalledWith({ project: 'sample', tests: 'none', env: { TEST_PORT: '45432' } }));
});

it('refuses prepared environment overrides after role loss and resets them when reopened', async () => {
  const p = props();
  const view = render(<BuildReleaseDialog {...p} />);
  fireEvent.change(screen.getByLabelText('Environment for the gates'), { target: { value: 'TEST_PORT=45432' } });
  mocks.snapshot = { role: 'operator' };
  view.rerender(<BuildReleaseDialog {...p} />);
  expect(screen.getByLabelText('Environment for the gates').hasAttribute('disabled')).toBe(true);
  expect(submit().hasAttribute('disabled')).toBe(true);
  fireEvent.click(submit());
  expect(mocks.build).not.toHaveBeenCalled();
  view.rerender(<BuildReleaseDialog {...p} open={false} />);
  view.rerender(<BuildReleaseDialog {...p} />);
  fireEvent.click(submit());
  await waitFor(() => expect(mocks.build).toHaveBeenCalledWith({ project: 'sample', tests: 'none' }));
});

it.each(['operator', null])('refuses a prepared override when administrator access is lost (%s)', (role) => {
  const p = props();
  const view = render(<BuildReleaseDialog {...p} />);
  sourceOptions();
  fireEvent.change(screen.getByLabelText('SDK repository'), { target: { value: '/srv/mirrors/omni.git' } });
  mocks.snapshot = role ? { role } : null;
  view.rerender(<BuildReleaseDialog {...p} />);
  expect(screen.getByLabelText('SDK repository').hasAttribute('disabled')).toBe(true);
  expect(submit().hasAttribute('disabled')).toBe(true);
  // A DOM-state bypass must still meet the event handler's current authority.
  submit().removeAttribute('disabled');
  fireEvent.click(submit());
  expect(mocks.build).not.toHaveBeenCalled();
});
