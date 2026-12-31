// @vitest-environment happy-dom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import '@testing-library/jest-dom/vitest';
import type { ManagedContainer, IStackInfo, StorageSnapshot } from '../../src/shared/dto/services.js';
import { stackFixture } from '../helpers/stack-fixture.js';

const rpc = vi.hoisted(() => ({
  observe: vi.fn(), readSpace: true,
  activity: vi.fn(), list: vi.fn(), stacks: vi.fn(), start: vi.fn(), stop: vi.fn(), remove: vi.fn(), logs: vi.fn(), readStacks: true, readLogs: true,
}));
vi.mock('src/netron/client', () => ({
  infra: { observeStorage: rpc.observe, storageActivity: rpc.activity, listContainers: rpc.list, startContainer: rpc.start,
    stopContainer: rpc.stop, removeContainer: rpc.remove, getContainerLogs: rpc.logs },
  project: { listStacks: rpc.stacks },
}));
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ can: (permission: string) =>
    (permission !== 'OmnitronInfra.observeStorage' || rpc.readSpace) &&
    (permission !== 'OmnitronProject.listStacks' || rpc.readStacks) && (permission !== 'OmnitronInfra.getContainerLogs' || rpc.readLogs) }),
}));
import ContainersPage from '../../webapp/src/pages/containers.js';
import { useProjectStore } from '../../webapp/src/stores/project.store.js';

const remote: IStackInfo = { name: 'test', type: 'remote', status: 'running', config: { type: 'remote' }, nodes: [], apps: [],
  infrastructure: { ready: true, services: {} }, portRange: null, startedAt: null, uptime: 0, attachedAt: null };
const containers: ManagedContainer[] = [
  { name: 'project-db', image: 'postgres', status: 'exited', health: 'none', project: 'sample', stack: 'dev',
    containerId: 'a'.repeat(64), supportsExpectedContainerId: true },
  { name: 'controller-db', image: 'postgres', status: 'running', lifecycleRestriction: 'Owned by the control plane.',
    containerId: 'b'.repeat(64), supportsExpectedContainerId: true, labels: { 'omnitron.internal': 'true' } },
  { name: 'unassigned-db', image: 'postgres', status: 'running', containerId: 'c'.repeat(64), supportsExpectedContainerId: true },
];
let navigate: ReturnType<typeof useNavigate>;
function Location() { navigate = useNavigate(); return null; }
const view = (path = '/projects/sample/containers') => <StrictMode><ThemeProvider theme={createTheme()}><MemoryRouter initialEntries={[path]}><Location /><ContainersPage /></MemoryRouter></ThemeProvider></StrictMode>;
beforeEach(() => {
  vi.clearAllMocks(); rpc.readStacks = true; rpc.readLogs = true; rpc.readSpace = true;
  rpc.observe.mockReset();
  rpc.activity.mockResolvedValue([]);
  rpc.list.mockResolvedValue(containers); rpc.stacks.mockResolvedValue([remote]); rpc.start.mockResolvedValue({ success: true });
  rpc.logs.mockResolvedValue({ logs: '' }); rpc.remove.mockResolvedValue({ success: true });
  useProjectStore.getState().setInventoryReaders(null, null);
  useProjectStore.getState().setInventoryReaders('reader', 'reader');
  useProjectStore.setState({ stacksByProject: {}, stackReadErrors: {}, projects: [] });
});
afterEach(() => { cleanup(); useProjectStore.getState().setInventoryReaders(null, null); });

it('loads unknown stack locations on direct entry and shares the existing reader with the status bar', async () => {
  let finish!: (value: IStackInfo[]) => void;
  rpc.stacks.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  render(view());
  expect(await screen.findByText('project-db')).toBeInTheDocument();
  expect(screen.getByText('Local node')).toBeInTheDocument();
  expect(screen.getByText('Local total')).toBeInTheDocument();
  expect(screen.getByText(/Loading stack locations/)).toBeInTheDocument();
  expect(screen.queryByText('Control plane')).not.toBeInTheDocument();
  expect(screen.queryByText('Unassigned')).not.toBeInTheDocument();
  const sameRequest = useProjectStore.getState().fetchStacks('sample');
  expect(rpc.stacks).toHaveBeenCalledTimes(1);
  await act(async () => { finish([remote]); await sameRequest; });
  expect(screen.getByRole('link', { name: 'test' })).toHaveAttribute('href', '/projects/sample/stacks/test');
  expect(screen.queryByText(/Loading stack locations/)).not.toBeInTheDocument();
  const row = within(screen.getByText('project-db').closest('tr')!);
  expect(row.getByText('Not reported')).toBeInTheDocument();
});

it('keeps unlabeled infrastructure in the controller workspace', async () => {
  render(view('/containers'));
  const protectedRow = within((await screen.findByText('controller-db')).closest('tr')!);
  expect(protectedRow.getByLabelText('Read only. Owned by the control plane.')).toHaveTextContent('Read only');
  expect(protectedRow.getByRole('button', { name: 'Logs for controller-db' })).toBeInTheDocument();
  expect(protectedRow.queryByRole('button', { name: 'Remove container controller-db' })).not.toBeInTheDocument();
  expect(screen.getByText('unassigned-db')).toBeInTheDocument();
  expect(screen.getByText('project-db')).toBeInTheDocument();
  expect(rpc.stacks).not.toHaveBeenCalled();
});

it('uses the public stack registration and discards an open removal when the stack changes', async () => {
  useProjectStore.setState({
    stacksByProject: { sample: [stackFixture('research'), remote] },
    projects: [{ name: 'sample', displayName: 'Sample', path: '/sample', registeredAt: '', enabledStacks: [], runningStacks: 2, totalStacks: 2,
      configurations: [{ name: 'research', path: '/sample/research', runtimeProject: 'sample-research', stacks: { local: 'research' } }] }],
  });
  rpc.list.mockResolvedValue([...containers, { ...containers[0]!, name: 'inherited-postgres', containerId: 'd'.repeat(64), project: 'sample-research', stack: 'local' }]);
  render(view('/projects/sample/containers?stack=research'));
  fireEvent.click(await screen.findByRole('button', { name: 'Remove container inherited-postgres' }));
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(screen.queryByText('project-db')).not.toBeInTheDocument();
  await act(async () => { void navigate('/projects/sample/containers?stack=test'); });
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Remove container inherited-postgres' })).not.toBeInTheDocument();
  expect(screen.queryByText('controller-db')).not.toBeInTheDocument();
});

it('reports a location read failure and retries through the same store', async () => {
  rpc.stacks.mockRejectedValueOnce(Error('inventory unavailable'));
  render(view());
  expect(await screen.findByText(/Stack locations unavailable: inventory unavailable/)).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'test' })).not.toBeInTheDocument();
  rpc.stacks.mockResolvedValue([remote]);
  fireEvent.click(screen.getByRole('button', { name: 'Retry stack locations' }));
  expect(await screen.findByRole('link', { name: 'test' })).toBeInTheDocument();
  expect(rpc.stacks).toHaveBeenCalledTimes(2);
});

it('reports an invalid runtime answer as unavailable instead of an empty inventory', async () => {
  rpc.list.mockResolvedValue({ containers: null });
  render(view());
  expect(await screen.findByText(/invalid container inventory/)).toBeInTheDocument();
  expect(screen.getAllByText('—')).toHaveLength(4);
});

it('does not read stack inventory without permission', async () => {
  rpc.readStacks = false;
  useProjectStore.getState().setInventoryReaders('reader', null);
  render(view());
  expect(await screen.findByText('project-db')).toBeInTheDocument();
  expect(screen.getByText(/Stack locations are unavailable with your current permissions/)).toBeInTheDocument();
  expect(rpc.stacks).not.toHaveBeenCalled();
});

it('shows pending container work, prevents duplicate start and recovers from refusal', async () => {
  let fail!: (error: Error) => void;
  rpc.start.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  render(view());
  const start = await screen.findByRole('button', { name: 'Start container project-db' });
  act(() => { fireEvent.click(start); fireEvent.click(start); });
  expect(rpc.start).toHaveBeenCalledTimes(1);
  expect(start).toBeDisabled();
  expect(screen.getByText('Starting…')).toHaveAttribute('role', 'status');
  expect(screen.getByRole('button', { name: 'Remove container project-db' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Logs for project-db' })).toBeDisabled();
  await act(async () => { fail(Error('fixture refused')); });
  expect(await screen.findByText(/Starting project-db failed: fixture refused/)).toBeInTheDocument();
  await waitFor(() => expect(start).toBeEnabled());
  expect(screen.queryByText('Starting…')).not.toBeInTheDocument();
  fireEvent.click(start);
  await waitFor(() => expect(rpc.start).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(start).toBeEnabled());
});

it.each([
  Object.assign(Error('Socket closed during RPC'), { code: 503 }),
  Object.assign(Error('Request timeout after 30000ms'), { code: 'TIMEOUT' }),
])('observes a stop after a lost acknowledgement without replaying it: %s', async (failure) => {
  const running = { ...containers[0]!, containerId: 'a'.repeat(64), status: 'running' as const };
  rpc.list.mockResolvedValue([running]);
  // Hold the follow-up read so the intermediate acknowledgement state is observable.
  let confirm!: () => void;
  const result = new Promise<ManagedContainer[]>(resolve => {
    confirm = () => resolve([{ ...running, status: 'exited' }]);
  });
  rpc.stop.mockImplementationOnce(async () => {
    rpc.list.mockReturnValue(result);
    throw failure;
  });
  render(view());
  fireEvent.click(await screen.findByRole('button', { name: 'Stop container project-db' }));
  expect(await screen.findByText(/acknowledgement unavailable/)).toBeInTheDocument();
  await act(async () => { confirm(); });
  const row = within(screen.getByText('project-db').closest('tr')!);
  expect(await row.findByText('exited')).toBeInTheDocument();
  expect(screen.queryByText(/Stopping project-db failed/)).not.toBeInTheDocument();
  expect(rpc.stop).toHaveBeenCalledTimes(1);
  expect(rpc.start).not.toHaveBeenCalled();
});

it('retains both an uncertain mutation and a failed observation instead of confirming stale state', async () => {
  rpc.start.mockImplementationOnce(async () => {
    rpc.list.mockRejectedValue(Error('container inventory unavailable'));
    throw Object.assign(Error('reply lost'), { code: 'ECONNRESET' });
  });
  render(view());
  fireEvent.click(await screen.findByRole('button', { name: 'Start container project-db' }));
  expect(await screen.findByText(/acknowledgement unavailable/)).toBeInTheDocument();
  expect(await screen.findByText(/Could not ask the container runtime: container inventory unavailable/)).toBeInTheDocument();
  expect(screen.getByText('project-db')).toBeInTheDocument();
  expect(rpc.start).toHaveBeenCalledTimes(1);
});

it('separates native health from failed setup and shows its actionable reason', async () => {
  rpc.list.mockResolvedValue([{ ...containers[0], status: 'running', health: 'healthy', provisioning: 'failed', error: 'Required bucket policy denied' }]);
  render(view());
  const row = within((await screen.findByText('project-db')).closest('tr')!);
  expect(row.getByText('healthy')).toBeInTheDocument();
  expect(row.getByText('failed')).toBeInTheDocument();
  expect(row.getByText('Required bucket policy denied')).toBeInTheDocument();
  expect(screen.getByText('Not ready')).toBeInTheDocument();
});

it.each([
  { containerId: 'f'.repeat(64) },
  { startedAt: '2026-01-10T12:00:00Z' },
  { status: 'running' },
  { lifecycleRestriction: 'The deployment is paused.' },
])('never applies a reviewed removal after the underlying observation changes: %s', async change => {
  render(view());
  fireEvent.click(await screen.findByRole('button', { name: 'Remove container project-db' }));
  const dialog = within(screen.getByRole('dialog'));
  expect(dialog.getByText(containers[0]!.containerId!)).toBeInTheDocument();
  rpc.list.mockResolvedValue([{ ...containers[0], ...change }]);
  fireEvent.click(screen.getByTitle('Refresh'));
  expect(await dialog.findByRole('alert')).toBeVisible();
  const remove = dialog.getByRole('button', { name: 'Remove' });
  expect(remove).toBeDisabled();
  fireEvent.click(remove);
  expect(rpc.remove).not.toHaveBeenCalled();
});

it('invalidates pending logs on account permission loss and on replacement by name', async () => {
  let reply!: (data: { logs: string }) => void;
  rpc.logs.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  const viewAt = view();
  const page = render(viewAt);
  fireEvent.click(await screen.findByRole('button', { name: 'Logs for project-db' }));
  expect(await screen.findByText('Loading container logs…')).toBeVisible();
  expect(rpc.logs).toHaveBeenCalledWith({ name: 'project-db', expectedContainerId: containers[0]!.containerId, tail: 200 });
  rpc.list.mockResolvedValue([{ ...containers[0], containerId: 'f'.repeat(64) }]);
  fireEvent.click(screen.getByTitle('Refresh'));
  expect(await screen.findByText(/removed, restarted or replaced/)).toBeVisible();
  await act(async () => { reply({ logs: 'retired output' }); });
  expect(screen.queryByText('retired output')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Refresh logs' })).toBeNull();
  rpc.readLogs = false;
  page.rerender(view());
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(await screen.findByText('project-db')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Logs for project-db' })).toBeNull();
});

it('keeps a last available log snapshot on transient failure and discards it on denial', async () => {
  rpc.logs.mockResolvedValueOnce({ logs: 'volume report\n' })
    .mockRejectedValueOnce(Error('Logs temporarily unavailable'))
    .mockRejectedValueOnce(Object.assign(Error('Cannot read logs'), { code: '403' }));
  render(view());
  fireEvent.click(await screen.findByRole('button', { name: 'Logs for project-db' }));
  expect(await screen.findByText('volume report')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh logs' }));
  expect(await screen.findByText(/Logs temporarily unavailable/)).toBeVisible();
  expect(screen.getByText('volume report')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh logs' }));
  expect(await screen.findByText(/Cannot read logs/)).toBeVisible();
  expect(screen.queryByText('volume report')).toBeNull();
});

it('keeps unverifiable containers readable without issuing name-only operations', async () => {
  rpc.list.mockResolvedValue([{ ...containers[0], supportsExpectedContainerId: undefined }]);
  render(view());
  expect(await screen.findByText('project-db')).toBeInTheDocument();
  expect(screen.getByText(/cannot verify the selected container/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Start container|Remove container|Logs for/ })).toBeNull();
  expect(rpc.start).not.toHaveBeenCalled();
  expect(rpc.logs).not.toHaveBeenCalled();
});

it('scopes admission warnings to the selected project without repeating probes', async () => {
  const paused = {
    phase: 'paused_capacity', measuredAt: '2026-06-01T12:00:00Z', job: 'index', batch: 'page-2',
    stack: 'dev', lastCommitted: 'page-1',
    pressure: { resource: 'db/postgres-wal', reason: 'insufficient', requiredBytes: 4096, availableBytes: 0 },
  };
  rpc.activity.mockResolvedValue([
    { ...paused, project: 'sample', batch: 'page-3', phase: 'submitted', pressure: undefined },
    { ...paused, project: 'sample' },
    { ...paused, project: 'unrelated', job: 'other-import' },
  ]);
  render(view());
  expect(await screen.findByText(/Storage admission paused/)).toBeInTheDocument();
  expect(screen.getByText(/4 KiB needed, 0 B available/)).toBeInTheDocument();
  expect(screen.getByText(/Batch page-2 · Last confirmed page-1/)).toBeInTheDocument();
  expect(screen.getByText(/Write pending confirmation/)).toBeInTheDocument();
  expect(screen.getByText(/Batch page-3 · Last confirmed page-1/)).toBeInTheDocument();
  expect(screen.queryByText(/other-import/)).toBeNull();
  expect(rpc.activity.mock.calls.length).toBe(rpc.list.mock.calls.length);
});

const checkSpace = () => screen.getByRole('button', { name: 'Check space' });
function storage(): StorageSnapshot {
  const measuredAt = new Date().toISOString(), expiresAt = new Date(Date.now() + 30_000).toISOString();
  const counters = { observedAt: measuredAt, totalBytes: 8192, availableBytes: 2048 };
  const use = { ...counters, project: 'sample-internal', stack: 'local', service: 'db', container: 'private-name',
    mount: '/private/mount', containerId: 'private-container', startedAt: measuredAt };
  return {
    measuredAt, expiresAt, owner: 'private-owner', id: 'private-snapshot', writeVerified: false,
    gaps: ['private-name: /private/failure'],
    host: (['vm', 'backing', 'scratch'] as const).map(role => ({ ...counters, device: 'private-device', role })),
    volumes: [{ ...counters, device: 'private-device', engine: 'private-engine', filesystemId: 'private-filesystem',
      capacityVaries: true, uses: [
        { ...use, role: 'postgres-data' },
        { ...use, role: 'postgres-wal', totalBytes: 4096, availableBytes: 0 },
        { ...use, role: 'minio-data', service: 'objects', totalBytes: 16384, availableBytes: 1024 },
        { ...use, role: 'minio-data', project: 'other', service: 'private-objects', availableBytes: 5000 },
      ] }],
  };
}

it('measures once by request, separates quotas and hides paths, owners and unrelated uses', async () => {
  rpc.stacks.mockResolvedValue([stackFixture('research', { runtimeScope: { project: 'sample-internal', stack: 'local' } })]);
  rpc.observe.mockResolvedValueOnce(storage()).mockRejectedValueOnce(Error('private-name: /private/failure'));
  render(view('/projects/sample/containers?stack=research'));
  await screen.findByRole('button', { name: 'Check space' });
  fireEvent.click(screen.getByTitle('Refresh'));
  expect(rpc.observe).not.toHaveBeenCalled();
  fireEvent.click(checkSpace());
  const dialog = within(await screen.findByRole('dialog', { name: 'Local storage' }));
  expect(await dialog.findByText('VM storage')).toBeVisible();
  for (const text of ['Backing disk', 'Scratch space', 'MinIO data', 'PostgreSQL data', 'PostgreSQL WAL',
    /Incomplete coverage/, /Writes were not tested/, /limits differ/, /Expires/]) expect(dialog.getByText(text)).toBeVisible();
  expect(dialog.getByText('PostgreSQL WAL').nextElementSibling).toHaveTextContent('0 B free of 4 KiB');
  expect(dialog.getByText('MinIO data').nextElementSibling).toHaveTextContent('1 KiB free of 16 KiB');
  expect(dialog.getByText('sample / research · objects')).toBeVisible();
  expect(dialog.queryByText(/private|sample-internal/)).toBeNull();
  expect(rpc.observe.mock.calls).toEqual([[]]);
  fireEvent.click(dialog.getByRole('button', { name: 'Check again' }));
  expect(await dialog.findByText('Local storage readings are unavailable.')).toBeVisible();
  expect(dialog.queryByText(/private|MinIO data/)).toBeNull();
  expect(rpc.observe).toHaveBeenCalledTimes(2);
});

const GiB = 1024 ** 3;
it('marks the smallest margin after reserves for the host and each visible filesystem', async () => {
  const snapshot = storage(), group = snapshot.volumes[0]!;
  snapshot.gaps = [];
  Object.assign(snapshot.host[0]!, { totalBytes: 64 * GiB, availableBytes: 4 * GiB });
  Object.assign(snapshot.host[1]!, { totalBytes: 512 * GiB, availableBytes: 10 * GiB });
  Object.assign(snapshot.host[2]!, { totalBytes: 64 * GiB, availableBytes: 12 * GiB });
  Object.assign(group.uses[0]!, { totalBytes: 64 * GiB, availableBytes: 5 * GiB });
  Object.assign(group.uses[1]!, { totalBytes: 550 * GiB, availableBytes: 9.5 * GiB });
  Object.assign(group.uses[2]!, { totalBytes: 64 * GiB, availableBytes: 6 * GiB });
  Object.assign(group.uses[3]!, { totalBytes: 4096 * GiB, availableBytes: 0 });
  rpc.stacks.mockResolvedValue([stackFixture('research', { runtimeScope: { project: 'sample-internal', stack: 'local' } })]);
  rpc.observe.mockResolvedValueOnce(snapshot);
  render(view('/projects/sample/containers?stack=research'));
  fireEvent.click(await screen.findByRole('button', { name: 'Check space' }));
  const host = (await screen.findByText('Backing disk')).parentElement!;
  const wal = screen.getByText('PostgreSQL WAL').parentElement!;
  expect(host).toHaveTextContent('2 GiB above the 8 GiB reserve');
  expect(wal).toHaveTextContent((1.5).toLocaleString() + ' GiB above the 8 GiB reserve');
  expect(wal.textContent).toContain((1.5 * GiB).toLocaleString() + ' bytes');
  expect(screen.getAllByText(/Lowest visible margin/)).toHaveLength(2);
  expect(screen.getByText(/before subtracting pending reservations/)).toHaveTextContent('This check reserves no space');
  expect(screen.queryByText(/private|4 TiB|MinIO write limit reached|No room for new/)).toBeNull();
  expect(rpc.observe).toHaveBeenCalledOnce();
});

it('honors the shared MinIO reserve without exposing a hidden quota or its mount', async () => {
  const snapshot = storage(), group = snapshot.volumes[0]!;
  snapshot.host = [];
  group.uses = [group.uses[0]!, group.uses[3]!];
  Object.assign(group.uses[0]!, { totalBytes: 100 * GiB, availableBytes: 3 * GiB + 2 });
  Object.assign(group.uses[1]!, { totalBytes: 4096 * GiB, availableBytes: 0 });
  rpc.stacks.mockResolvedValue([stackFixture('research', { runtimeScope: { project: 'sample-internal', stack: 'local' } })]);
  rpc.observe.mockResolvedValueOnce(snapshot);
  render(view('/projects/sample/containers?stack=research'));
  fireEvent.click(await screen.findByRole('button', { name: 'Check space' }));
  expect(await screen.findByText('1 B above the 3 GiB reserve')).toBeVisible();
  expect(screen.getByText(/Incomplete coverage/)).toBeVisible();
  expect(screen.queryByText(/private|4 TiB|MinIO|limits differ/)).toBeNull();
});

it.each([
  [GiB, 'MinIO write limit reached', null],
  [GiB + 1, 'A PUT of unknown size', 0],
  [2 * GiB, 'A PUT of unknown size', GiB / 2 - 1],
  [2 * GiB + 1, 'A 1 GiB upload part', GiB / 2],
  [3 * GiB, 'A 1 GiB upload part', GiB - 1],
  [3 * GiB + 1, null, null],
] as const)('uses the individual MinIO quota at %s free bytes without asserting PUT success', async (availableBytes, warning, max) => {
  const snapshot = storage(), group = snapshot.volumes[0]!;
  const service = 'objects' + 'w'.repeat(120);
  snapshot.gaps = [];
  // A second MinIO mount on this device has a different, ample quota.
  Object.assign(group.uses[2]!, { service, availableBytes, totalBytes: 100 * GiB });
  Object.assign(group.uses[3]!, { service: 'other', availableBytes: 5 * GiB, totalBytes: 64 * GiB });
  rpc.observe.mockResolvedValueOnce(snapshot);
  render(view('/containers'));
  fireEvent.click(checkSpace());
  const row = (await screen.findByText('sample-internal / local · ' + service)).closest('dt')!.parentElement!;
  expect(screen.getByText(/Writes were not tested/)).toBeVisible();
  expect(screen.queryAllByRole('alert')).toHaveLength(warning ? 1 : 0);
  if (warning) {
    const alert = within(row).getByRole('alert');
    expect(alert).toHaveTextContent(warning);
    // Preserve locale-specific separators, including non-breaking spaces.
    if (max !== null) expect(alert.textContent).toContain('is ' + max.toLocaleString() + ' bytes.');
  }
  expect(row).not.toHaveTextContent(/verified|succeeded|safe to write/i);
});

it('explains the background limit once per visible filesystem without a false MinIO failure', async () => {
  const snapshot = storage();
  snapshot.gaps = [];
  snapshot.host = [];
  const group = snapshot.volumes[0]!;
  for (const use of group.uses) Object.assign(use, { totalBytes: 550 * GiB, availableBytes: 8 * GiB - 1024 });
  Object.assign(group.uses[3]!, { availableBytes: 0 });
  rpc.stacks.mockResolvedValue([stackFixture('research', { runtimeScope: { project: 'sample-internal', stack: 'local' } })]);
  rpc.observe.mockResolvedValueOnce(snapshot);
  render(view('/projects/sample/containers?stack=research'));
  fireEvent.click(await screen.findByRole('button', { name: 'Check space' }));
  const note = await screen.findByText(/No room for new background writes/);
  expect(note).toHaveTextContent('1 KiB below the 8 GiB reserve');
  expect(screen.queryByText(/private|MinIO write limit reached/)).toBeNull();
  expect(rpc.observe).toHaveBeenCalledOnce();
});

it('retires a pending observation on a scope or permission change and never probes remote stacks', async () => {
  let reply!: (data: StorageSnapshot) => void;
  rpc.observe.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  const page = render(view('/containers'));
  fireEvent.click(checkSpace());
  expect(screen.getByRole('button', { name: 'Check again' })).toBeDisabled();
  await act(async () => { await navigate('/projects/sample/containers?stack=test'); });
  expect(screen.queryByRole('button', { name: 'Check space' })).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  await act(async () => { await navigate('/containers'); });
  rpc.observe.mockResolvedValueOnce({ ...storage(), host: [], volumes: [] });
  fireEvent.click(checkSpace());
  expect(await screen.findByText(/No MinIO or PostgreSQL/)).toBeVisible();
  await act(async () => reply(storage()));
  expect(screen.queryByText('VM storage')).toBeNull();
  rpc.readSpace = false;
  page.rerender(view('/containers'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Check space' })).toBeNull();
  expect(rpc.observe).toHaveBeenCalledTimes(2);
});

it('retires margins on expiry or controller clock skew without issuing another probe', async () => {
  render(view('/containers'));
  await screen.findByText('project-db');
  vi.useFakeTimers();
  try {
    const snapshot = storage();
    snapshot.gaps = [];
    const group = snapshot.volumes[0]!;
    group.uses = [{ ...group.uses[2]!, totalBytes: 100 * GiB, availableBytes: 3 * GiB }];
    snapshot.host = [{ ...snapshot.host[0]!, totalBytes: 64 * GiB, availableBytes: 3 * GiB }];
    const expectFresh = () => {
      expect(screen.getByText(/Expires/)).toBeInTheDocument();
      expect(screen.getByText(/2 GiB above the 1 GiB reserve/)).toBeVisible();
      expect(screen.getByText(/No room for new background writes/)).toHaveTextContent('1 B below the 3 GiB reserve');
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent('A 1 GiB upload part');
      expect(alert.textContent).toContain('Maximum known PUT or part by space alone is ' + (GiB - 1).toLocaleString() + ' bytes.');
      expect(alert).not.toHaveTextContent(/MinIO write limit reached|PUT failed/);
    };
    const expectHistorical = () => {
      expect(screen.getByText('MinIO data').nextElementSibling).toHaveTextContent('3 GiB free of 100 GiB');
      expect(screen.queryByText(/above the|below the|Lowest visible margin|Maximum known PUT/)).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
    };
    rpc.observe.mockResolvedValueOnce(snapshot);
    await act(async () => fireEvent.click(checkSpace()));
    expectFresh();
    await act(async () => vi.advanceTimersByTimeAsync(30_001));
    expect(screen.getByText(/Snapshot expired/)).toBeInTheDocument();
    expectHistorical();
    expect(rpc.observe).toHaveBeenCalledTimes(1);
    rpc.observe.mockResolvedValueOnce({ ...snapshot, measuredAt: new Date(Date.now() + 1_000).toISOString(),
      expiresAt: new Date(Date.now() + 31_000).toISOString() });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Check again' })));
    expect(screen.getByText(/Check controller clock/)).toBeVisible();
    expectHistorical();
    expect(rpc.observe).toHaveBeenCalledTimes(2);
    // A later reading in this same open dialog must use its own observation time.
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    rpc.observe.mockResolvedValueOnce({ ...snapshot, measuredAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 30_000).toISOString() });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Check again' })));
    expectFresh();
    expect(rpc.observe).toHaveBeenCalledTimes(3);
  } finally { vi.useRealTimers(); }
});

it('retires the physical scope behind a public stack name and formats the new reading in the local language', async () => {
  const local = (project: string) => stackFixture('dev', { runtimeScope: { project, stack: 'local' } });
  useProjectStore.setState({ stacksByProject: { sample: [local('previous')] } });
  let reply!: (data: StorageSnapshot) => void;
  rpc.observe.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
  render(view('/projects/sample/containers?stack=dev'));
  fireEvent.click(checkSpace());
  act(() => { useProjectStore.setState({ stacksByProject: { sample: [local('sample-internal')] } }); });
  expect(screen.queryByRole('dialog')).toBeNull();
  const fresh = storage();
  fresh.host[0]!.availableBytes = 1536;
  rpc.observe.mockResolvedValueOnce(fresh);
  fireEvent.click(checkSpace());
  const capacity = (await screen.findByText('VM storage')).nextElementSibling;
  await act(async () => reply(storage()));
  expect(capacity).toHaveTextContent((1.5).toLocaleString() + ' KiB free');
  expect(screen.getByText(new Date(fresh.measuredAt).toLocaleString())).toHaveAttribute('datetime', fresh.measuredAt);
});
