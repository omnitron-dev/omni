// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { SnackbarProvider } from '@omnitron-dev/prism';
import type { ReactNode } from 'react';
import '@testing-library/jest-dom/vitest';

const rpc = vi.hoisted(() => ({
  listSshKeys: vi.fn(), listNodes: vi.fn(), addNode: vi.fn(), updateNode: vi.fn(), getMeshStatus: vi.fn(), getUptimeBar: vi.fn(), getCheckHistory: vi.fn(),
  streamLogs: vi.fn(), queryTraces: vi.fn(), getServiceMap: vi.fn(),
}));
vi.mock('src/netron/client', () => ({ nodes: rpc, logs: rpc, traces: rpc, daemon: {}, project: {}, infra: {} }));
const grants = new Set(['OmnitronNodes.getMeshStatus', 'OmnitronNodes.getUptimeBar',
  'OmnitronNodes.getCheckHistory', 'OmnitronLogs.streamLogs']);
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ can: (permission: string) => grants.has(permission) }),
  Can: ({ permission, children }: { permission: string; children: ReactNode }) => grants.has(permission) ? children : null,
}));
const realtime = { initialize: () => undefined, lastNodeEvent: null as null | { channel: string } };
vi.mock('src/stores/realtime.store', () => ({ useRealtimeStore: (select: (value: unknown) => unknown) => select(realtime) }));

const { default: NodesPage } = await import('../../webapp/src/pages/nodes.js');
const { default: TracesPage } = await import('../../webapp/src/pages/traces.js');
const { DetailPanel } = await import('../../webapp/src/components/topology/detail-panel.js');
const { useTopologyStore } = await import('../../webapp/src/components/topology/topology-store.js');

const theme = createTheme();
const view = (page: ReactNode) => (
  <ThemeProvider theme={theme}><SnackbarProvider><MemoryRouter>{page}</MemoryRouter></SnackbarProvider></ThemeProvider>
);
const denied = Object.assign(Error('Read denied'), { code: '403' });
const node = (name: string) => ({
  id: name, name, host: 'host.invalid', port: 9700, tags: [], sshUser: 'tester', isLocal: false,
  createdAt: '2026-01-01T00:00:00.000Z',
});
beforeEach(() => {
  vi.resetAllMocks();
  realtime.lastNodeEvent = null;
  rpc.listNodes.mockResolvedValue([node('alpha')]);
  rpc.getMeshStatus.mockResolvedValue([]);
  rpc.getUptimeBar.mockResolvedValue([]);
  rpc.getCheckHistory.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  grants.delete('OmnitronTraces.getServiceMap');
  grants.delete('OmnitronNodes.addNode');
  grants.delete('OmnitronNodes.updateNode');
  grants.delete('OmnitronNodes.listSshKeys');
});

it('denied node inventory clears the previous directory without claiming there are no nodes', async () => {
  render(view(<NodesPage />));
  await screen.findByText('alpha');
  rpc.listNodes.mockRejectedValueOnce(denied);
  fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
  await screen.findByText(/Read denied/);
  expect(screen.queryByText('alpha')).toBeNull();
  expect(screen.queryByText('No nodes registered')).toBeNull();
});

it('a denied reply from an earlier inventory request cannot clear a newer node reading', async () => {
  let reject!: (reason: unknown) => void;
  rpc.listNodes.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  const root = render(view(<NodesPage />));
  await waitFor(() => expect(rpc.listNodes).toHaveBeenCalledOnce());
  realtime.lastNodeEvent = { channel: 'node.changed' };
  root.rerender(view(<NodesPage />));
  await screen.findByText('alpha');
  await act(async () => { reject(denied); });
  expect(screen.queryByText(/Read denied/)).toBeNull();
  expect(screen.getByText('alpha')).toBeVisible();
});

it('denied mesh and uptime reads remove their own values without hiding the node', async () => {
  rpc.getMeshStatus.mockResolvedValue([{ nodeId: 'alpha', connected: true, authenticated: true }]);
  rpc.getUptimeBar.mockResolvedValue([{ t: '2026-01-01T00:00:00Z', ping: 0.87, omnitron: 1, checks: 10 }]);
  render(view(<NodesPage />));
  await screen.findByText('Mesh');
  await screen.findByText('87%');
  rpc.getMeshStatus.mockRejectedValueOnce(denied);
  rpc.getUptimeBar.mockRejectedValueOnce(denied);
  fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
  await waitFor(() => expect(screen.queryByText('Mesh')).toBeNull());
  expect(screen.queryByText('87%')).toBeNull();
  expect(screen.getByText('alpha')).toBeVisible();
});

it('denied topology polling retires log rows after a transient error retained them', async () => {
  const app = 'sample/test/api';
  const store = useTopologyStore.getState();
  store.openDetail('app-1', 'app', {
    nodeType: 'app', name: app, label: 'api', stack: 'test', remote: true, status: 'online',
    port: null, pid: 42, cpu: 1, memory: 1024, uptime: 10, restarts: 0, instances: 1,
  });
  rpc.streamLogs.mockResolvedValueOnce([{ id: 'row', message: 'Previous line', level: 'info', timestamp: new Date() }])
    .mockRejectedValueOnce(Error('Temporary')).mockRejectedValueOnce(denied);
  render(view(<DetailPanel logTarget={{ app, nodeId: 'remote' }} />));
  fireEvent.click(await screen.findByRole('tab', { name: 'Logs' }));
  await screen.findByText('Previous line');
  const revisit = async () => {
    for (const value of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { value, configurable: true });
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    }
  };
  await revisit();
  expect(screen.getByText(/Temporary/)).toBeInTheDocument();
  expect(screen.getByText('Previous line')).toBeInTheDocument();
  await revisit();
  expect(screen.getByText(/Read denied/)).toBeInTheDocument();
  expect(screen.queryByText('Previous line')).toBeNull();
});

it('denied traces cannot survive a simultaneous map outage', async () => {
  grants.add('OmnitronTraces.getServiceMap');
  rpc.queryTraces.mockResolvedValueOnce([{ traceId: '1', serviceName: 'Previous service', spans: [],
    operationName: 'List', duration: 10, startTime: '2026-01-01T00:00:00Z' }]).mockRejectedValueOnce(denied);
  rpc.getServiceMap.mockResolvedValueOnce([]).mockRejectedValueOnce(Error('Map unavailable'));
  render(view(<TracesPage />));
  await screen.findByText('Previous service');
  expect(rpc.getServiceMap).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Service map' }));
  await screen.findByText('No service calls recorded');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh map' }));
  fireEvent.click(screen.getByTitle('Refresh'));
  await screen.findByText('Map unavailable');
  await waitFor(() => expect(rpc.queryTraces).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByText('Previous service')).toBeNull());
});

it('retires an open trace when an outstanding refresh is denied, even if the same ID returns', async () => {
  const rows = [{ traceId: 'same', serviceName: 'Billing', spans: [],
    operationName: 'Reserve', duration: 10, startTime: '2026-01-01T00:00:00Z' }];
  let reject!: (reason: unknown) => void;
  rpc.queryTraces.mockResolvedValueOnce(rows)
    .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
    .mockResolvedValue(rows);
  render(view(<TracesPage />));
  const inspect = await screen.findByRole('button', { name: /Inspect Billing/ });
  fireEvent.click(screen.getByTitle('Refresh'));
  await waitFor(() => expect(rpc.queryTraces).toHaveBeenCalledTimes(2));
  fireEvent.click(inspect);
  expect(await screen.findByRole('dialog', { name: 'Trace details' })).toBeTruthy();
  await act(async () => reject(denied));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.queryByText(/Trace ID · same/)).toBeNull();
  fireEvent.click(screen.getByTitle('Refresh'));
  await screen.findByText('Billing');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('denied SSH key discovery ignores a previous grant’s late reply and preserves a new node draft', async () => {
  grants.add('OmnitronNodes.addNode');
  grants.add('OmnitronNodes.listSshKeys');
  let release!: (rows: unknown[]) => void;
  rpc.listSshKeys.mockImplementationOnce(() => new Promise(resolve => { release = resolve; })).mockRejectedValueOnce(denied);
  const root = render(view(<NodesPage />));
  await screen.findByText('alpha');
  fireEvent.click(screen.getByRole('button', { name: 'Add Node' }));
  const name = await screen.findByRole('textbox', { name: 'Name' });
  fireEvent.change(name, { target: { value: 'in-progress' } });
  grants.delete('OmnitronNodes.listSshKeys');
  root.rerender(view(<NodesPage />));
  grants.add('OmnitronNodes.listSshKeys');
  root.rerender(view(<NodesPage />));
  await waitFor(() => expect(rpc.listSshKeys).toHaveBeenCalledTimes(2));
  await act(async () => { release([{ name: 'previous credential', path: '/example/identity', type: 'example' }]); });
  expect(screen.queryByText('previous credential')).toBeNull();
  expect(name).toHaveValue('in-progress');
  rpc.listNodes.mockRejectedValueOnce(denied);
  realtime.lastNodeEvent = { channel: 'node.changed' };
  root.rerender(view(<NodesPage />));
  await waitFor(() => expect(screen.queryByText('alpha')).toBeNull());
  expect(name).toBeVisible();
  expect(name).toHaveValue('in-progress');
});

const key = { name: 'Example key', path: '/example/identity', type: 'example' };
it('never attaches a discovered SSH key implicitly to a new node or carries it to a different destination', async () => {
  grants.add('OmnitronNodes.addNode');
  grants.add('OmnitronNodes.listSshKeys');
  rpc.listSshKeys.mockResolvedValue([key]);
  render(view(<NodesPage />));
  fireEvent.click(await screen.findByRole('button', { name: 'Add Node' }));
  const dialog = within(await screen.findByRole('dialog'));
  fireEvent.change(dialog.getByRole('textbox', { name: 'Name' }), { target: { value: 'beta' } });
  const host = dialog.getByRole('textbox', { name: 'Host' });
  fireEvent.change(host, { target: { value: 'one.invalid' } });
  const picker = dialog.getByRole('combobox', { name: 'SSH Private Key' });
  expect(picker).toHaveTextContent('No key selected');
  fireEvent.mouseDown(picker);
  fireEvent.click(await screen.findByRole('option', { name: /Example key/ }));
  await waitFor(() => expect(picker).toHaveTextContent('Example key'));
  fireEvent.change(host, { target: { value: 'two.invalid' } });
  expect(picker).toHaveTextContent('No key selected');
  fireEvent.click(dialog.getByRole('button', { name: 'Add Node' }));
  await waitFor(() => expect(rpc.addNode).toHaveBeenCalledTimes(1));
  expect(rpc.addNode.mock.calls[0]![0].host).toBe('two.invalid');
  expect(rpc.addNode.mock.calls[0]![0].sshPrivateKey).toBeUndefined();
});

async function editNode(method: 'password' | 'key' = 'key', hasPassphrase = false) {
  grants.add('OmnitronNodes.updateNode');
  grants.add('OmnitronNodes.listSshKeys');
  rpc.listSshKeys.mockResolvedValue([key]);
  rpc.listNodes.mockResolvedValue([{ ...node('alpha'), sshPort: 22, daemonPort: 9700, runtime: 'node',
    sshAuthMethod: method, sshPrivateKey: method === 'key' ? key.path : undefined,
    hasPassword: method === 'password', hasPassphrase }]);
  const root = render(view(<NodesPage />));
  fireEvent.click(await screen.findByRole('button', { name: 'Edit node alpha' }));
  await screen.findByDisplayValue('host.invalid');
  return root;
}

async function selectOption(field: string, name: RegExp) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: field }));
  fireEvent.click(await screen.findByRole('option', { name }));
  await screen.findByRole('button', { name: 'Save' });
}

it.each(['key', 'password'] as const)('keeps the existing %s binding on rename without resubmitting credentials', async method => {
  await editNode(method);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'renamed' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(rpc.updateNode).toHaveBeenCalledOnce());
  expect(rpc.updateNode.mock.calls[0]![0]).toMatchObject({ id: 'alpha', name: 'renamed', sshAuthMethod: method });
  for (const field of ['sshPrivateKey', 'sshPassword', 'sshPassphrase']) expect(rpc.updateNode.mock.calls[0]![0][field]).toBeUndefined();
});

it('requires an explicit key for every changed SSH destination and drops choices after loss of discovery rights', async () => {
  const root = await editNode();
  const save = screen.getByRole('button', { name: 'Save' });
  for (const [label, value] of [['Host', 'next.invalid'], ['SSH Port', '2222'], ['SSH User', 'other']] as const) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    expect(save).toBeDisabled();
    expect(screen.queryByText('Keep stored key')).toBeNull();
    expect(screen.getByLabelText('Key Passphrase')).toHaveValue('');
    await selectOption('SSH Private Key', /Example key/);
    expect(save).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Key Passphrase'), { target: { value: 'draft' } });
  }
  grants.delete('OmnitronNodes.listSshKeys');
  root.rerender(view(<NodesPage />));
  expect(save).toBeDisabled();
  expect(screen.getByLabelText('Key Passphrase')).toHaveValue('');
  expect(rpc.updateNode).not.toHaveBeenCalled();
});

it('requires explicit removal of the old passphrase when choosing an unencrypted key for another host', async () => {
  await editNode('key', true);
  fireEvent.change(screen.getByLabelText('Host'), { target: { value: 'next.invalid' } });
  await selectOption('SSH Private Key', /Example key/);
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox', { name: /without a passphrase/ }));
  fireEvent.click(save);
  await waitFor(() => expect(rpc.updateNode).toHaveBeenCalledWith(expect.objectContaining({
    id: 'alpha', host: 'next.invalid', sshPrivateKey: key.path, sshPassphrase: '',
  })));
});

it('cannot swap a stored key for a blank password or reuse a draft after changing the SSH account', async () => {
  await editNode();
  await selectOption('Auth Method', /^Password$/);
  const save = screen.getByRole('button', { name: 'Save' });
  const password = screen.getByLabelText('SSH Password');
  expect(save).toBeDisabled();
  fireEvent.change(password, { target: { value: 'first draft' } });
  expect(save).toBeEnabled();
  fireEvent.change(screen.getByLabelText('SSH User'), { target: { value: 'other' } });
  expect(password).toHaveValue('');
  expect(save).toBeDisabled();
  fireEvent.change(password, { target: { value: 'replacement' } });
  fireEvent.click(save);
  await waitFor(() => expect(rpc.updateNode).toHaveBeenCalledWith(expect.objectContaining({
    id: 'alpha', sshAuthMethod: 'password', sshUser: 'other', sshPassword: 'replacement',
  })));
  expect(rpc.updateNode.mock.calls[0]![0].sshPrivateKey).toBeUndefined();
});

it('cannot replace a saved password with key authentication until a key is chosen', async () => {
  await editNode('password');
  await selectOption('Auth Method', /^SSH Key$/);
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save).toBeDisabled();
  await selectOption('SSH Private Key', /Example key/);
  fireEvent.click(save);
  await waitFor(() => expect(rpc.updateNode).toHaveBeenCalledWith(expect.objectContaining({
    id: 'alpha', sshAuthMethod: 'key', sshPrivateKey: key.path,
  })));
  expect(rpc.updateNode.mock.calls[0]![0].sshPassword).toBeUndefined();
});

it('denied history clears an old check time while leaving the readable uptime bar', async () => {
  rpc.getCheckHistory.mockResolvedValueOnce([{ checkedAt: new Date(Date.now() - 900_000).toISOString() }]).mockRejectedValueOnce(denied);
  rpc.getUptimeBar.mockResolvedValue([{ t: '2026-01-01T00:00:00Z', ping: 0.87, omnitron: 1, checks: 10 }]);
  render(view(<NodesPage />));
  await screen.findAllByText(/no checks for/);
  fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
  await screen.findByText(/Read denied/);
  expect(screen.queryAllByText(/no checks for/)).toHaveLength(0);
  expect(screen.getByText('87%')).toBeVisible();
});
