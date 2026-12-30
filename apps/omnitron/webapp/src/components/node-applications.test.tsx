// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AggregatedHealthDto, DaemonStatusDto, ProcessInfoDto } from '@omnitron-dev/omnitron/dto/services';
import { NodeApps } from './node-applications';

const denied = vi.hoisted(() => new Set<string>());
vi.mock('src/auth/access', () => ({ useAccess: () => ({ can: (grant: string) => !denied.has(grant) }) }));

const name = 'sample/staging/api';
const app: ProcessInfoDto = { name, generation: 'generation-2', pid: 300, status: 'online', port: 3000,
  cpu: 0, memory: 0, uptime: 6000, instances: 1, restarts: 0, mode: 'bootstrap', critical: false };
const status: DaemonStatusDto = { version: '1', pid: 142, uptime: 8000, totalCpu: 0, totalMemory: 1000, apps: [app] };
const reading = <T,>(answer: T, nodeId = 'worker') => ({ nodeId, reachable: true, error: null, answer });
function health(generation?: string, timestamp = Date.now()): AggregatedHealthDto {
  return { timestamp, overall: 'healthy', apps: { [name]: {
    ...(generation && { generation }), status: 'healthy', checks: [{ name: 'readiness', status: 'pass', message: 'bound to launch' }],
  } } };
}
function view(report: AggregatedHealthDto, node = 'worker', inventory = status) {
  return <MemoryRouter><NodeApps data={reading(inventory)} health={reading(report, node)} /></MemoryRouter>;
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  denied.clear();
});

it('withdraws a verified report, including expanded details, even if a refresh never completes', () => {
  vi.useFakeTimers();
  render(view(health(app.generation)));
  fireEvent.click(screen.getByRole('button', { name: 'Checks for ' + name }));
  expect(screen.getByText('bound to launch')).toBeTruthy();
  act(() => vi.advanceTimersByTime(30_000));
  expect(screen.getByText('Health: unverified')).toBeTruthy();
  expect(screen.queryByText('bound to launch')).toBeNull();
  expect(screen.getByRole('button', { name: 'Needs attention (1)' })).toBeTruthy();
});

it('expires each owner reading separately with one timer even when the envelope is new', () => {
  vi.useFakeTimers();
  const now = Date.now();
  const report = health(app.generation, now);
  const sample = report.apps[name]!;
  const times = [now - 45_000, now - 29_000, now - 15_000, now + 60_000, undefined];
  const apps = times.map((observedAt, index) => {
    const key = 'worker-' + index;
    report.apps[key] = { ...sample, ...(observedAt !== undefined && { observedAt }) };
    return { ...app, name: key };
  });
  const inventory = { ...status, apps };
  const { unmount, rerender } = render(view(health(app.generation, now - 45_000), 'worker', inventory));
  const baseline = vi.getTimerCount();
  rerender(view(report, 'worker', inventory));
  const checks = (index: number) => screen.queryByRole('button', { name: 'Checks for worker-' + index });
  expect(checks(0)).toBeNull();
  expect(checks(1)).toBeTruthy();
  expect(checks(2)).toBeTruthy();
  expect(checks(3)).toBeNull();
  expect(checks(4)).toBeTruthy();
  expect(vi.getTimerCount()).toBe(baseline + 1);
  fireEvent.click(checks(1)!);
  expect(screen.getByText('bound to launch')).toBeTruthy();
  act(() => vi.advanceTimersByTime(1_000));
  expect(screen.queryByText('bound to launch')).toBeNull();
  expect(checks(1)).toBeNull();
  expect(checks(2)).toBeTruthy();
  expect(vi.getTimerCount()).toBe(1);
  act(() => vi.advanceTimersByTime(14_000));
  expect(checks(2)).toBeNull();
  expect(checks(4)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Needs attention (4)' })).toBeTruthy();
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it('never accepts a different node, launch, missing generation or a clock far in the future', () => {
  const { rerender } = render(view(health(app.generation), 'other'));
  expect(screen.getByText('Health: unverified')).toBeTruthy();
  for (const report of [health('generation-1'), health(), health(app.generation, Date.now() + 60_000)]) {
    rerender(view(report));
    expect(screen.getByText('Health: unverified')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Checks for/ })).toBeNull();
  }
  const legacy = { ...status, apps: [{ ...app, generation: undefined }] };
  rerender(view(health(app.generation), 'worker', legacy));
  expect(screen.getByText('Health: unverified')).toBeTruthy();
  rerender(view(health(), 'worker', legacy));
  expect(screen.getByText('Health: healthy')).toBeTruthy();
});

it('removes checks, filtering of private check names and log links on permission loss', () => {
  const report = health(app.generation);
  const { rerender } = render(view(report));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'readiness' } });
  fireEvent.click(screen.getByRole('button', { name: /Checks for/ }));
  expect(screen.getByText('bound to launch')).toBeTruthy();
  expect(screen.getByRole('link', { name: /View logs/ })).toBeTruthy();
  denied.add('OmnitronNodes.getNodeDaemonHealth');
  denied.add('OmnitronLogs.queryLogs');
  rerender(view(report));
  expect(screen.getByText('No applications match this search.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  expect(screen.getByText(name)).toBeTruthy();
  expect(screen.queryByText(/Health:|bound to launch/)).toBeNull();
  expect(screen.queryByRole('link', { name: /View logs/ })).toBeNull();
  expect(screen.getByRole('button', { name: 'Needs attention (0)' })).toBeTruthy();
});

it('searches across pages, highlights crashed processes and omits stopped PID and placeholder metrics', () => {
  denied.add('OmnitronNodes.getNodeDaemonHealth');
  const apps: ProcessInfoDto[] = Array.from({ length: 25 }, (_, i) => ({ ...app, name: 'worker-' + i, pid: 300 + i }));
  apps.push({ ...app, name: 'consumer', pid: 6767, status: 'stopped' }, { ...app, name: 'indexer', status: 'crashed' });
  render(view(health(), 'worker', { ...status, apps }));
  expect(screen.queryByText('consumer')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /next page/i }));
  const stopped = within(screen.getByRole('row', { name: /consumer/ }));
  expect(stopped.queryByText(/6767|0%|0 B|Restarts 0/)).toBeNull();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'worker-0 300' } });
  expect(screen.getByText('worker-0')).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '6767' } });
  expect(screen.queryByText('consumer')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  fireEvent.click(screen.getByRole('button', { name: 'Needs attention (1)' }));
  expect(screen.getByText('indexer')).toBeTruthy();
  expect(screen.queryByText('consumer')).toBeNull();
});
