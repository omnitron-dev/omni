// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { IOmnitronLogsService, LogEntryRow } from '@omnitron-dev/omnitron/dto/services';
import LogsPage from './logs';

const query = vi.hoisted(() => vi.fn<IOmnitronLogsService['queryLogs']>());
vi.mock('src/netron/client', () => ({ logs: { queryLogs: query }, project: {}, daemon: {}, nodes: {} }));
vi.mock('src/auth/access', () => ({
  Can: ({ permission, children }: { permission: string; children: React.ReactNode }) =>
    permission === 'OmnitronLogs.queryLogs' ? children : null,
  useAccess: () => ({ can: (permission: string) => permission === 'OmnitronLogs.queryLogs' }),
}));

const theme = createTheme();
const now = Date.parse('2026-01-01T12:00:00Z');
const entry = (id: number, time: number): LogEntryRow => ({
  id: String(id), timestamp: new Date(time), app: 'sample/dev/main', message: `event ${id}`, level: 'info',
  nodeId: null, labels: null, traceId: null, spanId: null, metadata: null,
});

function Address() {
  const { search } = useLocation();
  return <output aria-label="Log location">{search}</output>;
}

function show(path = '/projects/sample/logs?stack=dev') {
  render(
    <ThemeProvider theme={theme}>
      <MemoryRouter initialEntries={[path]}><Address /><LogsPage /></MemoryRouter>
    </ThemeProvider>
  );
}

// Model the existing descending timestamp/id query with a small page cap.
function history(rows: LogEntryRow[]) {
  query.mockImplementation(async ({ from, to, offset = 0, limit = 100 }) => {
    const visible = rows.filter(row => (!from || +row.timestamp >= Date.parse(from)) && (!to || +row.timestamp <= Date.parse(to)));
    const entries = visible.slice(offset, offset + Math.min(limit, 3));
    return {
      entries, total: visible.length, byLevel: [{ level: 'info', count: visible.length }],
      hasMore: offset + entries.length < visible.length,
    };
  });
}

beforeEach(() => { query.mockReset(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('Log scope and history continuity', () => {
  it('clears only log filters while retaining the selected stack and other URL state', async () => {
    history([]);
    show('/projects/sample/logs?stack=dev&app=sample/dev/main&level=warn&level=error&node=east&view=logs');
    await waitFor(() => expect(query).toHaveBeenCalledWith(expect.objectContaining({
      appPrefixes: ['sample/dev/'], app: 'sample/dev/main', level: ['warn', 'error'], nodeId: 'east',
    })));
    fireEvent.click(screen.getByRole('button', { name: 'Clear all filters' }));
    await waitFor(() => expect(screen.getByLabelText('Log location')).toHaveTextContent('?stack=dev&view=logs'));
    await waitFor(() => expect(query.mock.calls.at(-1)?.[0]).toEqual({
      from: expect.any(String), to: expect.any(String), offset: 0, limit: 100, appPrefixes: ['sample/dev/'],
    }));
    expect(query.mock.calls.every(([filter]) => filter.appPrefixes?.join() === 'sample/dev/')).toBe(true);
  });

  it('still requests all applications after a global reset', async () => {
    history([]);
    show('/logs');
    await waitFor(() => expect(query).toHaveBeenCalledWith(expect.objectContaining({ app: 'omnitron' })));
    fireEvent.click(screen.getByRole('button', { name: 'Clear all filters' }));
    await waitFor(() => expect(query.mock.calls.at(-1)?.[0]).not.toHaveProperty('app'));
    expect(screen.getByLabelText('Log location')).toHaveTextContent('?app=');
  });

  it('keeps both time bounds and the last row across pages, and advances only on refresh', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const rows = [entry(4, now), entry(3, now - 1000), entry(2, now - 1000), entry(1, now - 3_599_000)];
    history(rows);
    show();
    const more = await screen.findByRole('button', { name: /Load older entries/ });
    clock.mockReturnValue(now + 2000);
    rows.unshift(entry(5, now + 1000));
    fireEvent.click(more);
    await screen.findByText('Showing 4 of 4');
    expect(screen.getAllByText(/^event \d+$/).map(node => node.textContent)).toEqual(['event 4', 'event 3', 'event 2', 'event 1']);
    expect(query.mock.calls.at(-1)?.[0]).toMatchObject({
      from: '2026-01-01T11:00:00.000Z', to: '2026-01-01T12:00:00.000Z', offset: 2,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh logs' }));
    await screen.findByText('event 5');
    expect(query.mock.calls.at(-1)?.[0]).toMatchObject({
      from: '2026-01-01T11:00:02.000Z', to: '2026-01-01T12:00:02.000Z', offset: 0,
    });
  });

  it('does not silently concatenate shifted pages even when retention keeps the count unchanged', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const rows = [entry(4, now), entry(3, now - 1000), entry(2, now - 2000), entry(1, now - 3000)];
    history(rows);
    show();
    const more = await screen.findByRole('button', { name: /Load older entries/ });
    rows.pop();
    rows.splice(1, 0, entry(5, now - 500));
    fireEvent.click(more);
    await screen.findByText(/Log history changed during pagination/);
    expect(screen.getAllByText('event 2')).toHaveLength(1);
    expect(screen.queryByText('event 5')).not.toBeInTheDocument();
    expect(screen.getByText('Showing 3 of 4')).toBeVisible();
  });

  it('treats unavailable history as an unknown count and distinguishes an empty retry', async () => {
    let fail!: (reason: Error) => void;
    query.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; })).mockResolvedValue({ entries: [], total: 0, byLevel: [], hasMore: false });
    show();
    const results = screen.getByRole('region', { name: 'Log entries' });
    expect(results).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('Reading logs…')).toBeVisible();
    expect(screen.queryByText('Showing 0 of 0')).not.toBeInTheDocument();
    fail(new Error('Storage unavailable'));
    await screen.findByText('Storage unavailable');
    expect(results).toHaveAttribute('aria-busy', 'false');
    expect(screen.queryByText('Showing 0 of 0')).not.toBeInTheDocument();
    expect(screen.queryByText('No entries in this window')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No entries in this window')).toBeVisible();
    expect(screen.getByText('Showing 0 of 0')).toBeVisible();
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('uses the full label value and rejects incomplete or conflicting predicates without a broader read', async () => {
    history([]);
    show();
    await screen.findByText('Showing 0 of 0');
    fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
    const labels = screen.getByRole('textbox', { name: 'Labels' });
    fireEvent.change(labels, { target: { value: 'region=east, queue' } });
    expect(screen.getByText(/Enter labels as/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Refresh logs' })).toBeDisabled();
    fireEvent.change(labels, { target: { value: 'region=west, region=east' } });
    expect(screen.getByText('Use each label name once.')).toBeVisible();
    expect(query).toHaveBeenCalledTimes(1);
    fireEvent.change(labels, { target: { value: 'region=west, route=run=x' } });
    await waitFor(() => expect(query).toHaveBeenLastCalledWith(expect.objectContaining({
      appPrefixes: ['sample/dev/'], labels: { region: 'west', route: 'run=x' },
    })));
    expect(query).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(labels, { key: 'Escape' });
    expect(screen.getByRole('button', { name: /^Filters/ })).toHaveFocus();
    expect(screen.getByLabelText('Log location')).not.toHaveTextContent('west');
    fireEvent.click(screen.getByRole('button', { name: 'Remove labels' }));
    await waitFor(() => expect(query.mock.calls.at(-1)?.[0]).not.toHaveProperty('labels'));
  });

  it('requires a usable custom window before sending the first request', async () => {
    history([]);
    show();
    await screen.findByText('Showing 0 of 0');
    fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
    expect(screen.getByText(/Choose a start or end/)).toBeVisible();
    expect(query).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2022-01-10T19:10' } });
    await waitFor(() => expect(query).toHaveBeenCalledTimes(2));
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2022-01-10T19:09' } });
    expect(screen.getByText(/end time precedes/)).toBeVisible();
    expect(query).toHaveBeenCalledTimes(2);
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2022-01-10T19:11' } });
    await waitFor(() => expect(query).toHaveBeenLastCalledWith(expect.objectContaining({
      from: new Date('2022-01-10T19:10').toISOString(), to: new Date('2022-01-10T19:11').toISOString(),
    })));
  });

  it('uses exact levels and takes keyboard readers to the first newly loaded event', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    history([entry(4, now), entry(3, now), entry(2, now), entry(1, now)]);
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Only info' }));
    await waitFor(() => expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ level: ['info'] })));
    expect(screen.getByRole('button', { name: 'Only info' })).toHaveAttribute('aria-pressed', 'true');
    const last = screen.getByRole('button', { name: /info: event 2/ });
    const more = screen.getByRole('button', { name: /Load older/ });
    expect(last.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    more.focus();
    fireEvent.click(more, { detail: 0 });
    expect(await screen.findByRole('button', { name: /info: event 1/ })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Only info' }));
    await waitFor(() => expect(query.mock.calls.at(-1)?.[0]).not.toHaveProperty('level'));
  });

  it('reads a trace in the same frozen workspace window and withdraws its identity on denial', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    history([{ ...entry(1, now), traceId: 'test-trace' }]);
    show('/projects/sample/logs?stack=dev&level=error&app=sample/dev/main&node=west');
    fireEvent.click(await screen.findByRole('button', { name: /info: event 1/ }));
    clock.mockReturnValue(now + 60000);
    expect(screen.queryByRole('link', { name: 'Open trace' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View trace logs' }));
    await screen.findByText('test-trace');
    expect(query.mock.calls.at(-1)?.[0]).toEqual({
      appPrefixes: ['sample/dev/'], app: 'sample/dev/main', nodeId: 'west', traceId: 'test-trace',
      from: '2026-01-01T11:00:00.000Z', to: '2026-01-01T12:00:00.000Z', limit: 100, offset: 0,
    });
    expect(screen.getByLabelText('Log location')).not.toHaveTextContent('test-trace');
    query.mockRejectedValueOnce(Object.assign(new Error('Read denied'), { status: 403 }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh logs' }));
    await screen.findByText(/Read denied/);
    expect(screen.queryByText('test-trace')).not.toBeInTheDocument();
    expect(screen.queryByText('event 1')).not.toBeInTheDocument();
    expect(screen.queryByText(/Showing/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to logs' }));
    await waitFor(() => expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ level: ['error'], nodeId: 'west' })));
    expect(query.mock.calls.at(-1)?.[0]).not.toHaveProperty('traceId');
  });
});
