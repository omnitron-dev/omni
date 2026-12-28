// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { telemetryResetKinds, type TelemetryResetPreview, type TelemetryResetScope } from '@omnitron-dev/omnitron/dto/services';
import LogsPage from 'src/pages/logs';
import MetricsPage from 'src/pages/metrics';
import { TelemetryResetAction } from './telemetry-reset-action';

const { grants, account, previewReset, resetHistory, resetReceipt, streamLogs, querySeries } = vi.hoisted(() => ({
  grants: new Set<string>(), account: { userId: 'test', role: 'admin' },
  previewReset: vi.fn(), resetHistory: vi.fn(), resetReceipt: vi.fn(), streamLogs: vi.fn(), querySeries: vi.fn(),
}));
vi.mock('src/auth/access', () => ({
  useAccess: () => ({ snapshot: account, can: (permission: string) => grants.has(permission) }),
}));
vi.mock('src/netron/client', () => ({
  telemetry: { previewReset, resetHistory, resetReceipt }, logs: { streamLogs }, metrics: { querySeries },
  daemon: {}, project: {}, nodes: {},
}));
vi.mock('@omnitron-dev/prism/components/chart', () => ({ Chart: () => null, useChart: () => ({}) }));

const identity = { controller: 'central', database: 'omnitron' };
const preview = (scope: TelemetryResetScope): TelemetryResetPreview => ({
  ...identity, scope, review: crypto.randomUUID(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
  targets: telemetryResetKinds(scope).map(kind => ({ kind, bytes: 2048 })),
});
const result = (scope: TelemetryResetScope) => ({
  ...identity, scope, completedAt: new Date().toISOString(),
  targets: telemetryResetKinds(scope).map(kind => ({ kind, beforeBytes: 2048, afterBytes: 0 })),
});
const refreshed = vi.fn();
const action = () => <TelemetryResetAction initialScope="logs" onReset={refreshed} />;
const button = (name: string) => screen.getByRole('button', { name });
const open = () => fireEvent.click(button('Reset history'));
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}
async function type(value: string) {
  fireEvent.change(await screen.findByRole('textbox', { name: /to confirm/ }), { target: { value } });
}

beforeEach(() => {
  vi.resetAllMocks();
  account.role = 'admin';
  grants.clear();
  grants.add('OmnitronTelemetry.previewReset').add('OmnitronTelemetry.resetHistory');
  previewReset.mockImplementation(async ({ scope }) => preview(scope));
  resetHistory.mockImplementation(async ({ scope }) => result(scope));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('requires an admin and both live grants, discarding any review on revocation', async () => {
  account.role = 'operator';
  const view = render(action());
  expect(screen.queryByRole('button')).toBeNull();
  account.role = 'admin';
  grants.delete('OmnitronTelemetry.previewReset');
  view.rerender(action());
  expect(button('Reset history')).toBeDisabled();
  expect(previewReset).not.toHaveBeenCalled();
  grants.add('OmnitronTelemetry.previewReset');
  view.rerender(action());
  open();
  await type('RESET LOGS');
  grants.delete('OmnitronTelemetry.resetHistory');
  view.rerender(action());
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(button('Reset history')).toBeDisabled();
  expect(resetHistory).not.toHaveBeenCalled();
});

it('rejects malformed, mismatched, failed and expired previews without attempting deletion', async () => {
  previewReset.mockResolvedValueOnce({ ...preview('logs'), review: '' })
    .mockResolvedValueOnce(preview('both')).mockRejectedValueOnce(new Error('Unavailable'))
    .mockResolvedValueOnce({ ...preview('logs'), expiresAt: new Date(0).toISOString() });
  render(action());
  open();
  for (let i = 0; i < 3; i++) {
    await screen.findByText(/valid preview/);
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(button('Refresh preview'));
  }
  await screen.findByText(/preview expired/);
  expect(resetHistory).not.toHaveBeenCalled();
});

it('checks expiry again at confirmation even when a background tab delayed its timer', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  render(action());
  open();
  await type('RESET LOGS');
  clock.mockReturnValue(now + 61_000);
  fireEvent.click(button('Delete logs'));
  await screen.findByText(/preview expired/);
  expect(resetHistory).not.toHaveBeenCalled();
});

it('requires fresh confirmation after scope changes and ignores a late preview', async () => {
  render(action());
  open();
  await type('RESET LOGS');
  expect(button('Delete logs')).toBeEnabled();
  const stale = deferred<TelemetryResetPreview>();
  const both = preview('both');
  previewReset.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(both);
  fireEvent.click(screen.getByRole('radio', { name: 'Metrics' }));
  expect(button('Delete metrics')).toBeDisabled();
  fireEvent.click(screen.getByRole('radio', { name: 'Both' }));
  expect(await screen.findByLabelText('Type RESET BOTH to confirm')).toHaveValue('');
  await act(async () => stale.resolve(preview('metrics')));
  expect(screen.getByText(/synchronized copies/)).toHaveTextContent(/regardless of filters/);
  expect(screen.getByText(/Audit records, files and other databases/)).toBeVisible();
  expect(screen.getByText('central')).toBeVisible();
  expect(screen.getByText('omnitron')).toBeVisible();
  await type('RESET LOGS');
  expect(button('Delete metrics and logs')).toBeDisabled();
  await type('RESET BOTH');
  fireEvent.click(button('Delete metrics and logs'));
  await screen.findByText(/History reset completed/);
  expect(screen.getAllByText(/2 KiB before · 0 B after/)).toHaveLength(2);
  expect(resetHistory).toHaveBeenCalledExactlyOnceWith({ scope: 'both', review: both.review });
  expect(refreshed).toHaveBeenCalledExactlyOnceWith('both');
});

it.each(['lost reply', 'wrong database'])('does not replay or claim success after %s', async reason => {
  const pending = deferred<unknown>();
  resetHistory.mockReturnValueOnce(pending.promise);
  render(action());
  open();
  await type('RESET LOGS');
  const remove = button('Delete logs');
  fireEvent.click(remove);
  fireEvent.click(remove);
  expect(button('Cancel')).toBeDisabled();
  if (reason === 'lost reply') pending.reject(new Error('timeout'));
  else pending.resolve({ ...result('logs'), database: 'another' });
  await screen.findByText(/did not confirm/);
  expect(button('Check audit record')).toBeDisabled();
  expect(resetReceipt).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Delete logs' })).toBeNull();
  expect(resetHistory).toHaveBeenCalledTimes(1);
  expect(refreshed).toHaveBeenCalledExactlyOnceWith('logs');
});

it('resolves a lost acknowledgement only through the matching audit receipt, even after preview expiry', async () => {
  grants.add('OmnitronTelemetry.resetReceipt');
  const plan = preview('logs');
  previewReset.mockResolvedValueOnce(plan);
  resetHistory.mockRejectedValueOnce(new Error('timeout'));
  resetReceipt.mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...result('logs'), controller: 'remote' })
    .mockResolvedValueOnce(result('metrics'))
    .mockResolvedValueOnce(result('logs'));
  render(action());
  open();
  await type('RESET LOGS');
  fireEvent.click(button('Delete logs'));
  await screen.findByText(/did not confirm/);
  expect(screen.getByText(plan.review)).toBeVisible();
  expect(resetReceipt).not.toHaveBeenCalled();
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(plan.expiresAt) + 125_000);
  for (let i = 0; i < 4; i++) {
    fireEvent.click(button('Check audit record'));
    await screen.findByText(i === 0 ? /No matching record is visible/ : /could not be verified/);
    expect(screen.queryByRole('button', { name: 'Delete logs' })).toBeNull();
    expect(screen.queryByText(/History reset completed/)).toBeNull();
  }
  fireEvent.click(button('Check audit record'));
  await screen.findByText(/History reset completed/);
  expect(screen.getByText(plan.review)).toBeVisible();
  expect(resetHistory).toHaveBeenCalledExactlyOnceWith({ scope: 'logs', review: plan.review });
  expect(resetReceipt.mock.calls).toEqual(Array(5).fill([{ scope: 'logs', review: plan.review }]));
  expect(previewReset).toHaveBeenCalledTimes(1);
  expect(refreshed.mock.calls).toEqual([['logs'], ['logs']]);
});

it('ignores a delayed audit reading after the operator closes and starts another review', async () => {
  grants.add('OmnitronTelemetry.resetReceipt');
  const pending = deferred<unknown>();
  resetHistory.mockRejectedValueOnce(new Error('timeout'));
  resetReceipt.mockReturnValueOnce(pending.promise);
  render(action());
  open();
  await type('RESET LOGS');
  fireEvent.click(button('Delete logs'));
  fireEvent.click(await screen.findByRole('button', { name: 'Check audit record' }));
  expect(button('Check audit record')).toBeDisabled();
  fireEvent.click(button('Close'));
  open();
  await screen.findByRole('textbox');
  await act(async () => pending.resolve(result('logs')));
  expect(screen.queryByText(/History reset completed/)).toBeNull();
  expect(button('Delete logs')).toBeDisabled();
  expect(resetHistory).toHaveBeenCalledTimes(1);
  expect(resetReceipt).toHaveBeenCalledTimes(1);
});

it('opens from filtered logs and forgets the previous live cursor and rows even while paused', async () => {
  grants.add('OmnitronLogs.streamLogs');
  streamLogs.mockResolvedValueOnce([{ app: 'sample/dev/app', level: 'info', id: '1', timestamp: new Date(), message: 'older line' }])
    .mockResolvedValue([]);
  render(<MemoryRouter initialEntries={['/projects/sample/logs?app=sample/dev/app&stack=dev']}><LogsPage /></MemoryRouter>);
  await screen.findByText('older line');
  fireEvent.click(button('Pause streaming'));
  open();
  await type('RESET LOGS');
  fireEvent.click(button('Delete logs'));
  await screen.findByText(/History reset completed/);
  fireEvent.click(button('Close'));
  expect(previewReset).toHaveBeenCalledExactlyOnceWith({ scope: 'logs' });
  await waitFor(() => expect(streamLogs).toHaveBeenCalledTimes(2));
  expect(streamLogs.mock.lastCall?.[0]).not.toHaveProperty('since');
  expect(screen.queryByText('older line')).toBeNull();
  expect(button('Resume streaming')).toBeVisible();
});

it('opens from metrics, supports Escape without deleting and reads new history on success', async () => {
  grants.add('OmnitronMetrics.querySeries');
  querySeries.mockResolvedValue([]);
  render(<MemoryRouter initialEntries={['/metrics']}><MetricsPage /></MemoryRouter>);
  open();
  await type('RESET METRICS');
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(resetHistory).not.toHaveBeenCalled();
  open();
  expect(await screen.findByLabelText('Type RESET METRICS to confirm')).toHaveValue('');
  await type('RESET METRICS');
  fireEvent.click(button('Delete metrics'));
  await screen.findByText(/History reset completed/);
  expect(resetHistory).toHaveBeenCalledExactlyOnceWith({ scope: 'metrics', review: expect.any(String) });
  await waitFor(() => expect(querySeries).toHaveBeenCalledTimes(2));
});
