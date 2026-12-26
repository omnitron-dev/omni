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
});
