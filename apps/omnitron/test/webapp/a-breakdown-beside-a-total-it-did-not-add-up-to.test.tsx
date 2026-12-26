// @vitest-environment happy-dom

/**
 * A breakdown beside a total it did not add up to — the console's half.
 *
 * The log page printed the rows its filter matched beside `getLogStats`'s
 * levels: the whole table's, 9 159 730 rows, refetched on every change of
 * filter and narrowed by none — «Showing 100 of 48 991» beside «error: 42 650»
 * for an hour that held 149. The breakdown is now the query's own
 * (`queryLogs().byLevel`, whose sum is its total), and the whole table is
 * grouped once, for the list of apps that have logged.
 */

import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { Link, MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import userEvent from '@testing-library/user-event';


const { queryLogs, getLogStats, streamLogs } = vi.hoisted(() => {
  const entry = (i: number, level: string) => ({
    id: `l${i}`,
    timestamp: new Date(Date.now() - i * 1_000).toISOString(),
    nodeId: null,
    app: 'sample/dev/main',
    level,
    message: `line ${i}`,
    labels: null,
    traceId: null,
    spanId: null,
    metadata: null,
  });

  /** An hour: 149 errors among 48 991 rows, and a level no known one — as recorded. */
  const hour = {
    entries: [entry(1, 'info'), entry(2, 'error')],
    total: 48_991,
    byLevel: [
      { level: 'medium', count: 2 },
      { level: 'warn', count: 705 },
      { level: 'error', count: 149 },
      { level: 'info', count: 44_185 },
      { level: 'debug', count: 3_950 },
    ],
    hasMore: true,
  };

  /** The same hour, ERROR only. */
  const errors = { entries: [entry(2, 'error')], total: 149, byLevel: [{ level: 'error', count: 149 }], hasMore: true };

  /** The whole table — what the page used to print beside the hour's total. */
  const wholeTable = {
    byApp: [{ app: 'sample/dev/main', count: 9_159_730 }],
    byLevel: [
      { level: 'debug', count: 762_291 },
      { level: 'info', count: 8_215_811 },
      { level: 'warn', count: 138_116 },
      { level: 'error', count: 42_650 },
      { level: 'fatal', count: 1 },
    ],
    totalCount: 9_159_730,
    oldestEntry: null,
    newestEntry: null,
  };

  return {
    streamLogs: vi.fn(async (): Promise<ReturnType<typeof entry>[]> => []),
    queryLogs: vi.fn(async (filter: { level?: string[] }) => (filter.level?.includes('error') ? errors : hour)),
    getLogStats: vi.fn(async () => wholeTable),
  };
});

vi.mock('src/auth/access', () => ({ useAccess: () => ({ can: () => true }) }));
vi.mock('src/netron/client', () => ({
  logs: { queryLogs, getLogStats, streamLogs },
  daemon: { list: vi.fn(async () => []) },
  nodes: { listNodes: vi.fn(async () => []) },
  project: {},
}));

async function renderPage(initial = '/') {
  const { default: LogsPage } = await import('../../webapp/src/pages/logs.js');
  render(
    <ThemeProvider theme={createTheme()}>
      <MemoryRouter initialEntries={['/projects/sample/logs' + (initial.split('?')[1] ? '?' + initial.split('?')[1] : '')]}>
        <Link to="/projects/another/logs">Another workspace</Link>
        <LogsPage />
      </MemoryRouter>
    </ThemeProvider>
  );
  // Logs now opens in live mode. These assertions concern the explicit
  // paginated hour view and its total, not the live tail's retained rows.
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Filters/ })); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '1h' })); });
  await screen.findByText('Showing 2 of 48,991');
}

/** The breakdown as a reader sees it, in the order shown. */
const breakdown = () => screen.queryAllByText(/^[\w-]+: [\d,]+$/).map((node) => node.textContent);

describe('a breakdown beside a total it did not add up to', () => {
  it("breaks down the rows the total counts — the query's own levels, not the whole table's", async () => {
    await renderPage();

    expect(breakdown()).toEqual(['debug: 3,950', 'info: 44,185', 'warn: 705', 'error: 149', 'medium: 2']);
    expect(screen.queryByText('error: 42,650')).not.toBeInTheDocument();
    // A message without structured metadata can still be expanded and read by keyboard.
    const row = screen.getByRole('button', { name: /sample\/dev\/main info: line 1/ });
    await act(async () => { row.focus(); });
    const keyboard = userEvent.setup();
    await keyboard.keyboard('{Enter}');
    expect(row).toHaveAttribute('aria-expanded', 'true');
    await keyboard.keyboard(' ');
    expect(row).toHaveAttribute('aria-expanded', 'false');
  });

  it('uses unknown and observed writer levels as exact shareable filters', async () => {
    await renderPage('/logs?level=unknown');
    const unknown = screen.getByRole('button', { name: 'unknown' });
    expect(unknown).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(queryLogs).toHaveBeenCalledWith(expect.objectContaining({ level: ['unknown'] })));
    const keyboard = userEvent.setup();
    const input = screen.getByRole('combobox', { name: 'Custom levels' });
    await keyboard.click(input);
    await keyboard.click(await screen.findByRole('option', { name: 'medium' }));
    await waitFor(() => expect(queryLogs).toHaveBeenCalledWith(expect.objectContaining({ level: ['unknown', 'medium'] })));
    await act(async () => { fireEvent.click(unknown); });
    await waitFor(() => expect(queryLogs).toHaveBeenCalledWith(expect.objectContaining({ level: ['medium'] })));
  });

  it('narrows with the filter, and does not group the whole table again for it', async () => {
    getLogStats.mockClear();
    await renderPage();
    const asked = getLogStats.mock.calls.length;

    // The level chip: `error` in the DOM, capitals by CSS.
    await act(async () => { fireEvent.click(screen.getByText('error', { selector: 'span' })); });

    await screen.findByText('Showing 1 of 149');
    await waitFor(() => expect(breakdown()).toEqual(['error: 149']));
    expect(getLogStats.mock.calls.length).toBe(asked);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Filters · 2' })); });
    await waitFor(() => expect(screen.queryByRole('button', { name: '1h' })).toBeNull());
    expect(screen.getByRole('button', { name: 'Filters · 2' })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('Showing 1 of 149')).toBeInTheDocument();
  });
});

it('drops the complete history page, its levels and pagination when access is denied', async () => {
  await renderPage();
  queryLogs.mockRejectedValueOnce(new Error('Brief outage'));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Load older/ })); });
  expect(await screen.findByText(/Brief outage/)).toBeVisible();
  expect(screen.getByText('Showing 2 of 48,991')).toBeVisible();
  queryLogs.mockRejectedValueOnce(Object.assign(new Error('History denied'), { details: { error: { code: '403' } } }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Load older/ })); });
  expect(await screen.findByText(/History denied/)).toBeVisible();
  expect(screen.queryByText('Showing 2 of 48,991')).toBeNull();
  expect(screen.queryByText('line 1')).toBeNull();
  expect(screen.queryByRole('button', { name: /Load older/ })).toBeNull();
  expect(breakdown()).toEqual([]);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh logs' })); });
  await screen.findByText('Showing 2 of 48,991');
  expect(queryLogs).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0 }));
});

it('withdraws the live tail after a denied refresh and starts the next read without a cursor', async () => {
  await renderPage();
  const record = {
    id: 'row', timestamp: '2026-01-01T00:00:00.000Z', app: 'sample/dev/main', level: 'warn',
    message: 'First live event', nodeId: null, traceId: null, spanId: null, metadata: null, labels: null,
  };
  streamLogs.mockResolvedValueOnce([record]);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Live' })); });
  await screen.findByText(record.message);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Pause streaming' })); });
  const refresh = screen.getByRole('button', { name: 'Refresh logs' });
  const pages = queryLogs.mock.calls.length;
  streamLogs.mockRejectedValueOnce(Object.assign(new Error('Live access revoked'), { status: 401 }));
  await act(async () => { fireEvent.click(refresh); });
  await screen.findByText(/Live access revoked/);
  expect(screen.queryByText(record.message)).toBeNull();
  expect(streamLogs).toHaveBeenLastCalledWith(expect.objectContaining({ since: record.timestamp }));
  await act(async () => { fireEvent.click(refresh); });
  expect(streamLogs).toHaveBeenLastCalledWith({ tail: 100, appPrefixes: ['sample/'] });
  expect(queryLogs.mock.calls.length).toBe(pages);
});

it('a failed read of another workspace cannot show the previous history or its level counts', async () => {
  await renderPage();
  const denied = Object.assign(new Error('This workspace is restricted'), { code: '403' });
  // Both API methods are refused. No result from the previous route is relevant.
  streamLogs.mockRejectedValueOnce(denied);
  queryLogs.mockRejectedValueOnce(denied);
  await act(async () => { fireEvent.click(screen.getByRole('link', { name: 'Another workspace' })); });
  await screen.findByText(/This workspace is restricted/);
  expect(breakdown()).toEqual([]);
  expect(screen.queryByText('line 1')).toBeNull();
  queryLogs.mockReset();
});
