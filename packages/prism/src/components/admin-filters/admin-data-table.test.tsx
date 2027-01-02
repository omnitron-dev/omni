/**
 * AdminDataTable — the table every admin screen in the portal is built on
 * (22 call sites) and, until now, untested.
 *
 * The properties pinned here are the ones whose failure is quiet: which row a
 * selection actually refers to, whether a sort request reaches the caller,
 * and whether pagination reports the page the operator asked for. A table
 * that renders correctly while mis-identifying its rows is worse than one
 * that renders wrong.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { AdminDataTable } from './admin-data-table.js';
import type { ColumnDef } from './admin-data-table.js';

interface Row {
  id: string;
  name: string;
  amount: string;
}

const columns: ColumnDef<Row>[] = [
  { key: 'name', header: 'Name', sortable: true, render: (row) => row.name },
  { key: 'amount', header: 'Amount', align: 'right', render: (row) => row.amount },
];

const rows: Row[] = [
  { id: 'a', name: 'Alpha', amount: '1.5' },
  { id: 'b', name: 'Beta', amount: '2.5' },
  { id: 'c', name: 'Gamma', amount: '3.5' },
];

function renderTable(props: Partial<React.ComponentProps<typeof AdminDataTable<Row>>> = {}) {
  return render(
    <AdminDataTable<Row>
      columns={columns}
      data={rows}
      total={rows.length}
      page={0}
      pageSize={10}
      onPageChange={() => {}}
      {...props}
    />
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

it('stripes the same rows when a style tag precedes the first row', () => {
  const { container } = renderTable();
  const body = container.querySelector('tbody')!;
  const colors = () => Array.from(body.querySelectorAll('tr'), row => getComputedStyle(row).backgroundColor);
  const second = body.querySelectorAll('tr')[1]!;
  const stripes = Array.from(document.styleSheets).flatMap(sheet => Array.from(sheet.cssRules))
    .filter((rule): rule is CSSStyleRule => 'selectorText' in rule && typeof rule.selectorText === 'string')
    .filter(rule => rule.selectorText.includes(':nth-') && second.matches(rule.selectorText));
  expect(stripes.some(rule => rule.selectorText.includes(':nth-of-type(even)'))).toBe(true);
  const original = colors();
  expect(original).toHaveLength(3);
  expect(original[0]).not.toBe(original[1]);
  expect(original[0]).toBe(original[2]);
  body.prepend(document.createElement('style'));
  expect(colors()).toEqual(original);
});

describe('AdminDataTable — empty versus unable', () => {
  /**
   * "No data found" and "we could not load this" looked identical, and the
   * first reads as a healthy answer. Not hypothetical: the omnitron console's
   * traces page had both of its queries failing against the database schema,
   * had never returned a row, and displayed "No traces collected yet" for as
   * long as the page had existed.
   */
  const nameColumns = [{ key: 'name', header: 'Name', render: (r: { name: string }) => r.name }];

  /**
   * The pagination props the component requires. Omitted here originally,
   * which the runtime tolerated and `tsc` did not — the suite was green while
   * the package's typecheck was red, because the build does not typecheck
   * tests. Two checks, one of them not consulted.
   */
  const paging = { total: 0, page: 1, pageSize: 25, onPageChange: () => {} };

  it('says there is nothing when there is nothing', () => {
    render(<AdminDataTable {...paging} data={[]} columns={nameColumns} emptyMessage="No orders yet" />);

    expect(screen.getByText('No orders yet')).toBeInTheDocument();
    expect(screen.queryByText(/could not load/i)).not.toBeInTheDocument();
  });

  it('says it could not load, and why, when the load failed', () => {
    render(
      <AdminDataTable
        {...paging}
        data={[]}
        columns={nameColumns}
        emptyMessage="No orders yet"
        loadError="column child.trace_id does not exist"
      />
    );

    expect(screen.getByText(/could not load/i)).toBeInTheDocument();
    expect(screen.getByText('column child.trace_id does not exist')).toBeInTheDocument();
    // The reassuring message must NOT also be on screen: an operator reading
    // both would take the calmer one.
    expect(screen.queryByText('No orders yet')).not.toBeInTheDocument();
  });

  it('shows the rows it got AND says the rest is missing', () => {
    // The partial failure, and the case that matters most. A list short
    // because one of its sources failed looks exactly like a list that is
    // short. This was originally treated as "rows are their own answer",
    // which left the defect intact in precisely the situation where an
    // operator is most likely to act on what they see.
    render(
      <AdminDataTable
        {...paging}
        total={1}
        data={[{ name: 'row' }]}
        columns={nameColumns}
        loadError="pending, processing"
      />
    );

    expect(screen.getByText('row')).toBeInTheDocument();
    expect(screen.getByText(/could not be loaded/i)).toBeInTheDocument();
    expect(screen.getByText('pending, processing')).toBeInTheDocument();
  });

  it('says nothing extra when the rows are all there', () => {
    render(<AdminDataTable {...paging} total={1} data={[{ name: 'row' }]} columns={nameColumns} />);

    expect(screen.getByText('row')).toBeInTheDocument();
    expect(screen.queryByText(/could not/i)).not.toBeInTheDocument();
  });

  it('announces the partial failure to a screen reader', () => {
    // A warning a sighted user can see and a screen-reader user cannot is
    // the same failure one level down.
    render(
      <AdminDataTable {...paging} total={1} data={[{ name: 'row' }]} columns={nameColumns} loadError="one source" />
    );

    expect(screen.getByRole('status')).toHaveTextContent('one source');
  });

  it('treats an empty error string as no error', () => {
    // A caller threading `error ?? ''` through must not flip the table into
    // its failure state with nothing to say.
    render(<AdminDataTable {...paging} data={[]} columns={nameColumns} emptyMessage="No orders yet" loadError="" />);

    expect(screen.getByText('No orders yet')).toBeInTheDocument();
  });

  it('lets the host name the failure, in both states', () => {
    // `loadError` is a reason the caller has already translated; the two
    // sentences AROUND it were English literals in this file. That was
    // invisible while one consumer passed `loadError` at all — and the moment
    // four Russian screens did, they would have grown an English heading.
    const labels = { empty: 'Не удалось загрузить данные', partial: 'Часть данных не загрузилась' };

    const { unmount } = render(
      <AdminDataTable
        {...paging}
        data={[]}
        columns={nameColumns}
        emptyMessage="No orders yet"
        loadError="backend unreachable"
        loadErrorLabels={labels}
      />
    );
    expect(screen.getByText(labels.empty)).toBeInTheDocument();
    expect(screen.queryByText('Could not load this data')).not.toBeInTheDocument();
    // The caller's own reason still shows beneath it.
    expect(screen.getByText('backend unreachable')).toBeInTheDocument();
    unmount();

    render(
      <AdminDataTable
        {...paging}
        total={1}
        data={[{ name: 'row' }]}
        columns={nameColumns}
        loadError="one source"
        loadErrorLabels={labels}
      />
    );
    expect(screen.getByRole('status')).toHaveTextContent(labels.partial);
    expect(screen.queryByText('Some of this data could not be loaded')).not.toBeInTheDocument();
  });

  it('still says something when the host names nothing', () => {
    // The control: the prop is optional, and every existing consumer omits
    // it. Defaulting to silence would be worse than defaulting to English.
    render(<AdminDataTable {...paging} data={[]} columns={nameColumns} loadError="down" />);

    expect(screen.getByText('Could not load this data')).toBeInTheDocument();
  });
});

describe('AdminDataTable', () => {
  it('renders a row per record and a cell per column', () => {
    renderTable();

    expect(screen.getByText('Alpha')).toBeInTheDocument();
    expect(screen.getByText('Beta')).toBeInTheDocument();
    expect(screen.getByText('Gamma')).toBeInTheDocument();
    expect(screen.getByText('Name')).toBeInTheDocument();
    expect(screen.getByText('Amount')).toBeInTheDocument();
  });

  it('shows the empty message instead of an empty grid', () => {
    renderTable({ data: [], total: 0, emptyMessage: 'Nothing here yet' });
    expect(screen.getByText('Nothing here yet')).toBeInTheDocument();
  });

  it('reports a row click with the row itself, not its index', () => {
    const onRowClick = vi.fn();
    renderTable({ onRowClick });

    screen.getByText('Beta').click();

    expect(onRowClick).toHaveBeenCalledTimes(1);
    expect(onRowClick).toHaveBeenCalledWith(rows[1]);
  });

  it('requests a sort by column key', async () => {
    const user = userEvent.setup();
    const onSort = vi.fn();
    renderTable({ onSort, sortBy: 'name', sortOrder: 'asc' });

    await user.click(screen.getByText('Name'));

    expect(onSort).toHaveBeenCalledWith('name');
  });

  it('does not offer sorting on columns that did not ask for it', async () => {
    const user = userEvent.setup();
    const onSort = vi.fn();
    renderTable({ onSort });

    await user.click(screen.getByText('Amount'));

    expect(onSort).not.toHaveBeenCalled();
  });

  // --- Selection identity -------------------------------------------------

  it('selects by row id, so the selection survives reordering', async () => {
    const user = userEvent.setup();
    const onSelectionChange = vi.fn();
    const { rerender } = renderTable({ selectable: true, selectedKeys: new Set<string>(), onSelectionChange });

    // Second data row (first checkbox is the header's select-all).
    const checkboxes = screen.getAllByRole('checkbox');
    await user.click(checkboxes[2]!);

    expect(onSelectionChange).toHaveBeenCalledTimes(1);
    expect([...onSelectionChange.mock.calls[0]![0]]).toEqual(['b']);

    // Reorder the data; the selected key must still point at Beta.
    const reordered = [rows[2]!, rows[1]!, rows[0]!];
    rerender(
      <AdminDataTable<Row>
        columns={columns}
        data={reordered}
        total={reordered.length}
        page={0}
        pageSize={10}
        onPageChange={() => {}}
        selectable
        selectedKeys={new Set(['b'])}
        onSelectionChange={onSelectionChange}
      />
    );

    const betaRow = screen.getByText('Beta').closest('tr')!;
    expect(within(betaRow).getByRole('checkbox')).toBeChecked();
  });

  it('warns when selection is enabled but rows have no stable key', () => {
    // Index-based keys make a selection positional: sort or page, and a bulk
    // action re-targets rows the operator never picked. Silence would let
    // that reach production; this is the one place it can still be caught.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <AdminDataTable<{ name: string }>
        columns={[{ key: 'name', header: 'Name', render: (row) => row.name }]}
        data={[{ name: 'Alpha' }, { name: 'Beta' }]}
        total={2}
        page={0}
        pageSize={10}
        onPageChange={() => {}}
        selectable
        selectedKeys={new Set<string>()}
        onSelectionChange={() => {}}
      />
    );

    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('no stable key'));
  });

  it('does not warn when rows carry an id', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    renderTable({ selectable: true, selectedKeys: new Set<string>(), onSelectionChange: () => {} });
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('localizes the page checkbox, row names and bulk selection count', async () => {
    const user = userEvent.setup();
    const onSelectionChange = vi.fn();
    renderTable({
      selectable: true,
      selectedKeys: new Set(['a']),
      onSelectionChange,
      selectionLabels: {
        selectAllOnPage: 'Выбрать все строки на странице',
        selectRow: (row, index) => `Выбрать ${index + 1}. ${row.name}`,
        selectedCount: count => `Выбрано строк — ${count}`,
      },
      bulkActions: () => <button type="button">Экспорт</button>,
    });
    expect(screen.getByText('Выбрано строк — 1')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Выбрать все строки на странице' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Выбрать 1. Alpha' })).toBeChecked();
    await user.click(screen.getByRole('checkbox', { name: 'Выбрать 2. Beta' }));
    expect(onSelectionChange).toHaveBeenCalledWith(new Set(['a', 'b']));
  });

  it('toggles every row on the page from the header checkbox', async () => {
    const user = userEvent.setup();
    const onSelectionChange = vi.fn();
    renderTable({ selectable: true, selectedKeys: new Set<string>(), onSelectionChange });

    expect(screen.getAllByRole('checkbox', { name: 'select row' })).toHaveLength(rows.length);
    await user.click(screen.getByRole('checkbox', { name: 'select all rows on page' }));

    expect([...onSelectionChange.mock.calls[0]![0]].sort()).toEqual(['a', 'b', 'c']);
  });

  it('renders bulk actions only while something is selected', () => {
    const bulkActions = (selected: ReadonlySet<string>) => <button type="button">Delete {selected.size}</button>;

    const { rerender } = renderTable({ selectable: true, selectedKeys: new Set<string>(), bulkActions });
    expect(screen.queryByRole('button', { name: /Delete/ })).not.toBeInTheDocument();

    rerender(
      <AdminDataTable<Row>
        columns={columns}
        data={rows}
        total={rows.length}
        page={0}
        pageSize={10}
        onPageChange={() => {}}
        selectable
        selectedKeys={new Set(['a', 'b'])}
        bulkActions={bulkActions}
      />
    );
    expect(screen.getByRole('button', { name: 'Delete 2' })).toBeInTheDocument();
  });

  it.each(['clear', 'delete all', 'refresh'])('returns lost bulk focus to the results on %s', reason => {
    const props = { columns, data: rows, total: rows.length, page: 0, pageSize: 25, onPageChange: vi.fn(),
      selectable: true, dense: true, selectedKeys: new Set(['a']), bulkActions: () => <button>Review</button> };
    const { rerender } = render(<AdminDataTable {...props} />);
    const viewport = screen.getByRole('region');
    screen.getByRole('button', { name: 'Review' }).focus();
    rerender(<AdminDataTable {...props} refreshing={reason === 'refresh'}
      {...(reason === 'clear' && { selectedKeys: new Set<string>() })}
      {...(reason === 'delete all' && { data: [], total: 0 })} />);
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
    expect(viewport).toHaveFocus();
    rerender(<AdminDataTable {...props} />);
    expect(viewport).toHaveFocus();
    expect(props.onPageChange).not.toHaveBeenCalled();
  });

  it.each(['filter', 'dialog'])('never steals focus from a %s on a late selection clear', destination => {
    const view = (selected: boolean) => <>
      <button>Filter</button>
      <AdminDataTable columns={columns} data={rows} total={rows.length} page={0} pageSize={25}
        onPageChange={() => {}} selectable selectedKeys={new Set(selected ? ['a'] : [])}
        bulkActions={() => <button>Review</button>} />
      {destination === 'dialog' && createPortal(
        <div role="dialog" aria-modal="true"><button>Cancel</button></div>, document.body
      )}
    </>;
    const { rerender } = render(view(true));
    screen.getByRole('button', { name: 'Review' }).focus();
    const target = screen.getByRole('button', { name: destination === 'dialog' ? 'Cancel' : 'Filter' });
    target.focus();
    rerender(view(false));
    expect(target).toHaveFocus();
  });

  it('leaves restoration to a portalled dialog rendered by a bulk action', () => {
    const props = { columns, data: rows, total: rows.length, page: 0, pageSize: 25, onPageChange: vi.fn(),
      selectable: true, selectedKeys: new Set(['a']), bulkActions: () => createPortal(
        <div role="dialog" aria-modal="true"><button>Cancel</button></div>, document.body
      ) };
    const { rerender } = render(<AdminDataTable {...props} />);
    screen.getByRole('button', { name: 'Cancel' }).focus();
    rerender(<AdminDataTable {...props} selectedKeys={new Set()} />);
    expect(screen.getByRole('region')).not.toHaveFocus();
  });

  // --- Pagination ---------------------------------------------------------

  it('keeps navigation but hides the size selector for a fixed page size', async () => {
    const user = userEvent.setup();
    const warn = vi.spyOn(console, 'warn');
    const onPageChange = vi.fn();
    const props = { data: rows, columns, total: 42, page: 0, pageSize: 20, onPageChange };
    const { rerender } = render(<AdminDataTable {...props} />);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByText('Rows per page:')).toBeNull();
    expect(screen.getByText('1–20 of 42')).toBeVisible();
    await user.click(screen.getByRole('button', { name: /next page/i }));
    expect(onPageChange).toHaveBeenCalledExactlyOnceWith(1);

    rerender(<AdminDataTable {...props} page={1} pageSizeOptions={[10, 20, 30]} refreshing />);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByText('21–40 of 42')).toBeVisible();
    expect(screen.getByRole('button', { name: /next page/i })).toBeDisabled();
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('out-of-range value'));
  });

  it('shows a controlled size outside the default options and keeps every default choice', async () => {
    const user = userEvent.setup();
    const warn = vi.spyOn(console, 'warn');
    const onPageChange = vi.fn();
    const onPageSizeChange = vi.fn();
    renderTable({ total: 80, page: 1, pageSize: 20, onPageChange, onPageSizeChange });
    const size = screen.getByRole('combobox');
    expect(size).toHaveTextContent('20');
    await user.click(size);
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['10', '25', '50', '100', '20']);
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent('20');
    await user.click(screen.getByRole('option', { name: '25' }));
    expect(onPageSizeChange).toHaveBeenCalledExactlyOnceWith(25);
    expect(onPageChange).toHaveBeenCalledExactlyOnceWith(0);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('out-of-range value'));
  });

  it('recomputes custom options on each read without retaining an old page size', async () => {
    const user = userEvent.setup();
    const warn = vi.spyOn(console, 'warn');
    const onPageSizeChange = vi.fn();
    const pageSizeOptions = [50, 5];
    const props = { columns, data: rows, total: 80, page: 0, onPageChange: vi.fn(), pageSizeOptions };
    const { rerender } = render(<AdminDataTable {...props} pageSize={20} onPageSizeChange={onPageSizeChange} />);
    expect(screen.getByRole('combobox')).toHaveTextContent('20');
    rerender(<AdminDataTable {...props} pageSize={7} onPageSizeChange={onPageSizeChange} refreshing />);
    expect(screen.getByRole('combobox')).toHaveTextContent('7');
    expect(screen.getByRole('combobox')).toHaveAttribute('aria-disabled', 'true');
    rerender(<AdminDataTable {...props} pageSize={5} onPageSizeChange={onPageSizeChange} />);
    await user.click(screen.getByRole('combobox'));
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['50', '5']);
    await user.keyboard('{Escape}');
    rerender(<AdminDataTable {...props} pageSize={5} />);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(pageSizeOptions).toEqual([50, 5]);
    expect(onPageSizeChange).not.toHaveBeenCalled();
    expect(props.onPageChange).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('out-of-range value'));
  });

  it('reports the requested page', async () => {
    const user = userEvent.setup();
    const onPageChange = vi.fn();
    renderTable({ total: 42, pageSize: 10, onPageChange });

    await user.click(screen.getByRole('button', { name: /next page/i }));

    expect(onPageChange).toHaveBeenCalledWith(1);
  });

  it('returns lost pagination focus to the results but never away from the filter', async () => {
    const user = userEvent.setup();
    const view = (total: number) => <>
      <input aria-label="Filter" />
      <AdminDataTable columns={columns} data={rows} total={total} page={0} pageSize={20} onPageChange={() => {}} />
    </>;
    const { rerender } = render(view(21));
    const next = screen.getByRole('button', { name: /next page/i });
    const filter = screen.getByRole('textbox');
    await user.click(next);
    expect(next).toHaveFocus();
    rerender(view(3));
    expect(screen.getByRole('region')).toHaveFocus();
    rerender(view(21));
    await user.click(next);
    await user.click(filter);
    rerender(view(3));
    expect(filter).toHaveFocus();
  });

  it('resumes keyboard paging after loading only while the reader stays on the results', async () => {
    const user = userEvent.setup();
    const onPageChange = vi.fn();
    const view = (page: number, loading = false) => <>
      <AdminDataTable columns={columns} data={rows} total={43} page={page} pageSize={20}
        loading={loading} onPageChange={onPageChange} />
      <input aria-label="Notes" />
    </>;
    const { rerender } = render(view(0));
    await user.tab();
    await user.tab();
    for (const page of [1, 2]) {
      expect(screen.getByRole('button', { name: /next page/i })).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(onPageChange).toHaveBeenLastCalledWith(page);
      rerender(view(page, true));
      expect(screen.getByRole('region')).toHaveFocus();
      rerender(view(page));
    }
    expect(screen.getByRole('button', { name: /previous page/i })).toHaveFocus();
    await user.keyboard(' ');
    rerender(view(1, true));
    await user.tab();
    rerender(view(1));
    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  it.each([true, false])('returns keyboard focus to the only way back on an empty last page (delay=%s)', async delayed => {
    const user = userEvent.setup();
    const onPageChange = vi.fn();
    const view = (page: number, loading = false) => <AdminDataTable columns={columns} data={page ? [] : rows}
      total={page ? 20 : 21} page={page} pageSize={20} loading={loading} onPageChange={onPageChange}
      paginationLabels={{ previousPage: 'Back to results' }} />;
    const { rerender } = render(view(0));
    await user.tab();
    await user.tab();
    expect(screen.getByRole('button', { name: /next page/i })).toHaveFocus();
    await user.keyboard('{Enter}');
    if (delayed) rerender(view(1, true));
    await act(async () => rerender(view(1)));
    expect(screen.getByRole('button', { name: 'Back to results' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onPageChange.mock.calls).toEqual([[1], [0]]);
    rerender(view(0, true));
    await act(async () => rerender(view(0)));
    expect(screen.getByRole('button', { name: /next page/i })).toHaveFocus();
  });

  it('does not move focus to the way back on errors or after leaving the results', async () => {
    const user = userEvent.setup();
    const view = (page: number, loading: boolean, loadError = '') => <>
      <AdminDataTable columns={columns} data={page ? [] : rows} total={page ? 20 : 21} page={page} pageSize={20}
        loading={loading} loadError={loadError} onPageChange={() => {}} />
      <input aria-label="Notes" />
    </>;
    const { rerender } = render(view(0, false));
    await user.tab();
    await user.tab();
    await user.keyboard('{Enter}');
    rerender(view(1, true));
    rerender(view(1, false, 'Offline'));
    expect(screen.getByRole('region')).toHaveFocus();
    rerender(view(0, false));
    await user.tab();
    await user.keyboard('{Enter}');
    rerender(view(1, true));
    await user.tab();
    rerender(view(1, false));
    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  it('shows a skeleton while loading rather than an empty state', () => {
    renderTable({ loading: true, data: [], total: 0, emptyMessage: 'Nothing here yet' });
    expect(screen.queryByText('Nothing here yet')).not.toBeInTheDocument();
  });
});

describe('AdminDataTable read states', () => {
  const table = { columns, page: 0, pageSize: 10, onPageChange: () => {}, data: [], total: 0 };

  it('exposes the same scroll region throughout loading, refresh, empty and error states', () => {
    const viewportRef = createRef<HTMLDivElement>();
    const props = { ...table, viewportRef, scrollLabel: 'Orders', maxHeight: 120 };
    const { rerender, unmount } = render(<AdminDataTable {...props} loading />);
    const region = screen.getByRole('region', { name: 'Orders' });
    expect(viewportRef.current).toBe(region);
    expect(region).toBeInstanceOf(HTMLDivElement);
    expect(region).toHaveStyle({ overflow: 'auto', maxHeight: '120px' });
    expect(region).toContainElement(screen.getByRole('table'));
    const loaded = { ...props, data: rows, total: rows.length };
    rerender(<AdminDataTable {...loaded} />);
    expect(viewportRef.current).toBe(region);
    expect(region).not.toContainElement(screen.getByRole('button', { name: /next page/i }));
    rerender(<AdminDataTable {...loaded} refreshing />);
    expect(viewportRef.current).toBe(region);
    rerender(<AdminDataTable {...props} />);
    expect(viewportRef.current).toBe(region);
    rerender(<AdminDataTable {...props} loadError="Unavailable" />);
    expect(viewportRef.current).toBe(region);
    viewportRef.current!.focus();
    expect(region).toHaveFocus();
    unmount();
    expect(viewportRef.current).toBeNull();
  });

  it('keeps row focus restoration independent of changes to the external viewport ref', () => {
    const first = createRef<HTMLDivElement>();
    const detach = vi.fn();
    const next = vi.fn((_node: HTMLDivElement | null) => detach);
    const props = { ...table, data: rows, total: rows.length, onRowClick: vi.fn() };
    const { rerender } = render(<AdminDataTable {...props} viewportRef={first} />);
    const region = first.current!;
    const row = screen.getByText('Alpha').closest('tr')!;
    row.focus();
    rerender(<AdminDataTable {...props} viewportRef={next} refreshing />);
    expect(first.current).toBeNull();
    expect(next).toHaveBeenCalledExactlyOnceWith(region);
    expect(region).toHaveFocus();
    rerender(<AdminDataTable {...props} viewportRef={next} refreshing />);
    expect(detach).not.toHaveBeenCalled();
    rerender(<AdminDataTable {...props} />);
    expect(detach).toHaveBeenCalledOnce();
    expect(row).toHaveFocus();
    fireEvent.keyDown(row, { key: 'Escape' });
    expect(region).toHaveFocus();
  });

  it('parks row focus during a refresh and follows only the same keyed element', async () => {
    const user = userEvent.setup();
    const props = { ...table, data: rows, total: 3, onRowClick: vi.fn() };
    const { rerender } = render(<AdminDataTable {...props} />);
    const region = screen.getByRole('region');
    await user.tab();
    await user.keyboard('{ArrowDown}');
    const alpha = screen.getByText('Alpha').closest('tr')!;
    expect(alpha).toHaveFocus();
    rerender(<AdminDataTable {...props} refreshing />);
    expect(region).toHaveFocus();
    rerender(<AdminDataTable {...props} refreshing />);
    rerender(<AdminDataTable {...props} data={[...rows].reverse()} />);
    expect(alpha).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(props.onRowClick).toHaveBeenCalledExactlyOnceWith(rows[0]);
  });

  it('restores a detail control only while its keyed row survives the refresh', async () => {
    const user = userEvent.setup();
    const edit = vi.fn();
    const props = {
      ...table, data: rows, total: rows.length,
      renderExpanded: (row: Row) => <button onClick={() => edit(row.id)}>Edit {row.name}</button>,
    };
    const { rerender } = render(<AdminDataTable {...props} />);
    const region = screen.getByRole('region');
    const detail = screen.getByRole('button', { name: 'Edit Alpha' });
    detail.focus();
    rerender(<AdminDataTable {...props} refreshing />);
    expect(region).toHaveFocus();

    const reordered = [...rows].reverse();
    rerender(<AdminDataTable {...props} data={reordered} />);
    expect(detail).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(edit).toHaveBeenCalledExactlyOnceWith('a');

    rerender(<AdminDataTable {...props} data={reordered} refreshing />);
    rerender(<AdminDataTable {...props} data={reordered.map(row => ({ ...row, id: row.id + '-new' }))} />);
    expect(region).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it('keeps expanded and ordinary row identities distinct for arbitrary row keys', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const edit = vi.fn();
      const props = {
        ...table, data: rows.slice(0, 2), total: 2,
        rowKey: (row: Row) => row.id === 'a' ? 'order' : 'order-group',
        renderExpanded: (row: Row) => row.id === 'a' ? <button onClick={() => edit(row.id)}>Edit item</button> : null,
      };
      const { rerender } = render(<AdminDataTable {...props} />);
      const detail = screen.getByRole('button', { name: 'Edit item' });
      detail.focus();
      rerender(<AdminDataTable {...props} refreshing />);
      rerender(<AdminDataTable {...props} data={[...props.data].reverse()} />);
      expect(detail).toHaveFocus();
      await userEvent.setup().keyboard('{Enter}');
      expect(edit).toHaveBeenCalledExactlyOnceWith('a');
      expect(errors.mock.calls.flat().join(' ')).not.toMatch(/same key/);
    } finally {
      errors.mockRestore();
    }
  });

  it('does not restore a positional detail control onto a different record', () => {
    const props = {
      ...table, total: 1, columns: [{ key: 'name', header: 'Name', render: (name: string) => name }],
      renderExpanded: (name: string) => <button>Edit {name}</button>,
    };
    const { rerender } = render(<AdminDataTable {...props} data={['First']} />);
    screen.getByRole('button', { name: 'Edit First' }).focus();
    rerender(<AdminDataTable {...props} data={['First']} refreshing />);
    rerender(<AdminDataTable {...props} data={['Other']} />);
    expect(screen.getByRole('region')).toHaveFocus();
  });

  it.each(['replaced', 'scope', 'page', 'sort', 'tab', 'pointer', 'wheel', 'error'])('cancels row focus restoration on %s', async reason => {
    const user = userEvent.setup();
    const props = { ...table, data: rows, total: 18, onRowClick: vi.fn() };
    const view = (options: Partial<React.ComponentProps<typeof AdminDataTable<Row>>> = {}) => (
      <><AdminDataTable {...props} {...options} /><button>Outside</button></>
    );
    const { rerender } = render(view());
    const region = screen.getByRole('region');
    await user.tab();
    await user.keyboard('{ArrowDown}');
    rerender(view({ refreshing: true }));
    expect(region).toHaveFocus();
    if (reason === 'tab') {
      await user.tab();
      expect(screen.getByRole('button', { name: 'Outside' })).toHaveFocus();
      await user.tab({ shift: true });
      expect(region).toHaveFocus();
    }
    if (reason === 'pointer') fireEvent.pointerDown(region);
    if (reason === 'wheel') fireEvent.wheel(region);
    if (reason === 'scope') rerender(view({ refreshing: true, loading: true }));
    rerender(view({
      ...(reason === 'replaced' && { data: rows.slice(1) }),
      ...(reason === 'page' && { page: 1 }),
      ...(reason === 'sort' && { sortBy: 'name' }),
      ...(reason === 'error' && { loadError: 'Unavailable' }),
    }));
    expect(region).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(props.onRowClick).not.toHaveBeenCalled();
  });

  it('never returns focus by position alone', async () => {
    const user = userEvent.setup();
    const props = { ...table, total: 1, columns: [{ key: 'name', header: 'Name', render: (item: string) => item }] };
    const { rerender } = render(<AdminDataTable {...props} data={['First']} />);
    await user.tab();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByText('First').closest('tr')).toHaveFocus();
    rerender(<AdminDataTable {...props} data={['First']} refreshing />);
    rerender(<AdminDataTable {...props} data={['Other']} />);
    expect(screen.getByRole('region')).toHaveFocus();
  });

  it('withholds the range until the first successful page and announces loading outside the busy table', () => {
    const displayedRows = vi.fn(({ from, to, count }) => `${from}–${to} из ${count}`);
    const props = { ...table, paginationLabels: { displayedRows }, loadingLabel: 'Загрузка списка' };
    const { rerender } = render(<AdminDataTable {...props} loading />);
    expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('Загрузка списка');
    expect(screen.getByRole('status').closest('[aria-busy="true"]')).toBeNull();
    expect(screen.getAllByRole('row')).toHaveLength(1);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByText('No data found')).toBeNull();
    expect(displayedRows).not.toHaveBeenCalled();

    rerender(<AdminDataTable {...props} data={rows} total={3} />);
    expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'false');
    expect(screen.getByText('1–3 из 3')).toBeVisible();
    expect(screen.queryByText('Загрузка списка')).toBeNull();
  });

  it('distinguishes an unsuccessful first read, a confirmed zero and a later empty page', async () => {
    const user = userEvent.setup();
    const onPageChange = vi.fn();
    const displayedRows = vi.fn(() => 'unconfirmed range');
    const props = { ...table, onPageChange, emptyMessage: 'Нет заказов',
      paginationLabels: { displayedRows, previousPage: 'Назад', emptyPage: 'На странице нет заказов' } };
    const { rerender } = render(<AdminDataTable {...props} loadError="Offline" />);
    expect(screen.getByRole('status')).toHaveTextContent('Offline');
    expect(screen.queryByText('Нет заказов')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Назад' })).toBeNull();

    rerender(<AdminDataTable {...props} />);
    expect(screen.getByRole('status')).toHaveTextContent('Нет заказов');
    expect(screen.queryByText('Offline')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Назад' })).toBeNull();

    rerender(<AdminDataTable {...props} page={1} total={15} loading />);
    expect(screen.queryByText('На странице нет заказов')).toBeNull();
    rerender(<AdminDataTable {...props} page={1} total={15} />);
    expect(screen.getByRole('status')).toHaveTextContent('На странице нет заказов');
    await user.tab();
    expect(screen.getByRole('region')).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Назад' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onPageChange).toHaveBeenCalledExactlyOnceWith(0);

    rerender(<AdminDataTable {...props} page={1} loadError="Retry later" />);
    expect(screen.getByRole('status')).toHaveTextContent('Retry later');
    expect(screen.getByRole('button', { name: 'Назад' })).toBeEnabled();
    expect(displayedRows).not.toHaveBeenCalled();
  });

  it('keeps the same result visible but disables all actions while refreshing, including keyboard and custom controls', async () => {
    const user = userEvent.setup();
    const act = vi.fn();
    const props = {
      ...table, data: rows, total: 15, pageSize: 3, pageSizeOptions: [3, 10], refreshingLabel: 'Обновление списка',
      selectable: true, selectedKeys: new Set(['a']),
      onSelectionChange: act, onRowClick: act, onPageChange: act, onPageSizeChange: act, onSort: act,
      columns: [...columns, { key: 'action', header: 'Action', render: () => <button onClick={act}>Inspect</button> }],
      bulkActions: () => <button onClick={act}>Delete</button>,
      renderExpanded: () => <button onClick={act}>Edit detail</button>,
    };
    const { rerender } = render(<AdminDataTable {...props} />);
    expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled();
    rerender(<AdminDataTable {...props} refreshing />);
    expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('Обновление списка');
    expect(screen.getByText('1–3 of 15')).toBeVisible();
    expect(screen.getByText('Alpha')).toBeVisible();
    expect(screen.getByText('Alpha').closest('tbody')).toHaveAttribute('inert');
    expect(screen.queryByText('Delete')).toBeNull();
    expect(screen.getByRole('button', { name: /next page/i })).toBeDisabled();
    expect(screen.getByRole('combobox')).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: 'Name' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /select all/i })).toBeDisabled();
    const region = screen.getByRole('region');
    region.focus();
    await user.keyboard('{ArrowDown}{Enter} ');
    expect(region).toHaveFocus();
    fireEvent.click(screen.getByText('Alpha'));
    fireEvent.click(screen.getAllByText('Inspect')[0]!);
    fireEvent.click(screen.getAllByText('Edit detail')[0]!);
    expect(act).not.toHaveBeenCalled();

    rerender(<AdminDataTable {...props} />);
    expect(screen.getByText('Alpha').closest('tbody')).not.toHaveAttribute('inert');
    expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled();
    await user.keyboard('{ArrowDown}{Enter}');
    expect(act).toHaveBeenCalledExactlyOnceWith(rows[0]);
  });

  it.each(['refreshing', 'loading'] as const)('drops an open size menu when %s interrupts a keyboard choice', async pending => {
    const user = userEvent.setup();
    const onPageChange = vi.fn(), onPageSizeChange = vi.fn();
    const props = { ...table, data: rows, total: 45, page: 1, pageSize: 20, pageSizeOptions: [20, 25],
      onPageChange, onPageSizeChange };
    const { rerender } = render(<AdminDataTable {...props} />);
    await user.click(screen.getByRole('combobox'));
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('option', { name: '25' })).toHaveFocus();
    rerender(<AdminDataTable {...props} loading={pending === 'loading'} refreshing={pending === 'refreshing'} />);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'true');
    if (pending === 'loading') expect(screen.queryByText('Alpha')).toBeNull();
    rerender(<AdminDataTable {...props} />);
    await user.keyboard('{Enter}');
    expect(onPageSizeChange).not.toHaveBeenCalled();
    expect(onPageChange).not.toHaveBeenCalled();
    expect(screen.getByRole('combobox')).toHaveTextContent('20');
  });

  it('blocks portalled row controls while their result is refreshing', async () => {
    const act = vi.fn();
    const user = userEvent.setup();
    const props = {
      ...table, data: rows.slice(0, 1), total: 1,
      renderExpanded: () => createPortal(<button onClick={act} onKeyDown={act}>Edit</button>, document.body),
    };
    const { rerender } = render(<AdminDataTable {...props} refreshing />);
    const edit = screen.getByRole('button', { name: 'Edit' });
    await user.click(edit);
    await user.keyboard('{Enter}');
    expect(act).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(edit, { key: 'Escape' })).toBe(true);
    expect(fireEvent.keyDown(edit, { key: 'Tab' })).toBe(true);
    act.mockClear();
    rerender(<AdminDataTable {...props} />);
    await user.click(edit);
    expect(act).toHaveBeenCalledOnce();
  });

  it('announces only progress if a refresh starts without a usable result', () => {
    const props = { ...table, page: 1, loadError: 'Earlier failure', refreshingLabel: 'Checking again' };
    const { rerender } = render(<AdminDataTable {...props} refreshing />);
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent('Checking again');
    expect(screen.queryByText('Earlier failure')).toBeNull();
    expect(screen.queryByText('No data found')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    rerender(<AdminDataTable {...props} />);
    expect(screen.getByRole('status')).toHaveTextContent('Earlier failure');
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeEnabled();
  });

  it('stops early activation and submission from a portalled editor during a refresh', () => {
    const act = vi.fn();
    const props = {
      ...table, data: rows.slice(0, 1), total: 1,
      renderExpanded: () => createPortal(
        <form aria-label="Edit row" onSubmit={event => { event.preventDefault(); act(); }}>
          <button type="submit" onPointerDown={act} onMouseDown={act} onTouchStart={act}
            onKeyUp={act} onContextMenu={act}>Confirm</button>
        </form>, document.body),
    };
    const { rerender } = render(<AdminDataTable {...props} refreshing />);
    const button = screen.getByRole('button', { name: 'Confirm' });
    fireEvent.pointerDown(button);
    fireEvent.mouseDown(button);
    fireEvent.touchStart(button);
    fireEvent.keyUp(button, { key: 'Enter' });
    fireEvent.contextMenu(button);
    fireEvent.submit(screen.getByRole('form', { name: 'Edit row' }));
    expect(act).not.toHaveBeenCalled();
    rerender(<AdminDataTable {...props} />);
    fireEvent.submit(screen.getByRole('form', { name: 'Edit row' }));
    expect(act).toHaveBeenCalledOnce();
  });

  it('never carries rows, selection, errors or totals into a different read, even with both flags set', () => {
    const bulkActions = vi.fn(() => <button>Delete</button>);
    const rowKey = vi.fn((row: Row) => row.id);
    const props = { ...table, data: rows, total: 3, selectable: true, selectedKeys: new Set(['a']),
      loadError: 'Old warning', bulkActions, rowKey, renderExpanded: () => 'Old details' };
    const { rerender } = render(<AdminDataTable {...props} />);
    expect(screen.getByText('Old warning')).toBeVisible();
    bulkActions.mockClear();
    rowKey.mockClear();
    rerender(<AdminDataTable {...props} loading refreshing />);
    expect(screen.queryByText('Alpha')).toBeNull();
    expect(screen.queryByText('Old warning')).toBeNull();
    expect(screen.queryByText('Old details')).toBeNull();
    expect(screen.queryByText('1–3 of 3')).toBeNull();
    expect(screen.queryByText('Delete')).toBeNull();
    expect(bulkActions).not.toHaveBeenCalled();
    expect(rowKey).not.toHaveBeenCalled();
    rerender(<AdminDataTable {...table} refreshing />);
    expect(screen.queryByText('Alpha')).toBeNull();
    expect(screen.queryByText('1–3 of 3')).toBeNull();
  });
});

describe('rowSx', () => {
  it('paints state that belongs to the whole row', () => {
    // omnitron's alerts page dims a disabled rule. Without this the choice is
    // between losing the signal and applying it cell by cell, which makes one
    // row look like six unrelated ones.
    const ruleRows = [
      { id: '1', name: 'cpu-high', enabled: true },
      { id: '2', name: 'disk-low', enabled: false },
    ];
    const { container } = render(
      <AdminDataTable
        columns={[{ key: 'name', header: 'Name', render: (r: (typeof ruleRows)[number]) => r.name }]}
        data={ruleRows}
        total={ruleRows.length}
        page={0}
        pageSize={10}
        onPageChange={() => {}}
        rowKey={(r) => r.id}
        rowSx={(r) => ({ opacity: r.enabled ? 1 : 0.5 })}
      />,
    );
    const bodyRows = container.querySelectorAll('tbody tr');
    expect(bodyRows).toHaveLength(2);
    expect(getComputedStyle(bodyRows[0]!).opacity).toBe('1');
    expect(getComputedStyle(bodyRows[1]!).opacity).toBe('0.5');
  });

  it('is optional — rows render unstyled without it', () => {
    const { container } = render(
      <AdminDataTable
        columns={[
          { key: 'name', header: 'Name', render: (r: { id: string; name: string }) => r.name },
        ]}
        data={[{ id: '1', name: 'only' }]}
        total={1}
        page={0}
        pageSize={10}
        onPageChange={() => {}}
        rowKey={(r) => r.id}
      />,
    );
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
  });
});

describe('loading placeholders', () => {
  const cols = [
    { key: 'name', header: 'Name', render: (r: { id: string; name: string }) => r.name },
    { key: 'status', header: 'Status', render: (r: { id: string; name: string }) => r.name },
  ];

  const skeletons = (c: HTMLElement) => c.querySelectorAll('.MuiSkeleton-root').length;

  it('does not draw one placeholder per page slot', () => {
    // pageSize is a ceiling on what the table MAY hold, not a prediction of
    // what is coming. omnitron's /deployments has no deployments and drew 25.
    const { container } = render(
      <AdminDataTable
        columns={cols}
        data={[]}
        total={0}
        page={0}
        pageSize={25}
        onPageChange={() => {}}
        rowKey={(r) => r.id}
        loading
      />,
    );
    expect(skeletons(container)).toBe(5 * cols.length);
  });

  it('never overshoots a deliberately small page', () => {
    const { container } = render(
      <AdminDataTable
        columns={cols}
        data={[]}
        total={0}
        page={0}
        pageSize={2}
        onPageChange={() => {}}
        rowKey={(r) => r.id}
        loading
      />,
    );
    expect(skeletons(container)).toBe(2 * cols.length);
  });

  it('honours an explicit count', () => {
    const { container } = render(
      <AdminDataTable
        columns={cols}
        data={[]}
        total={0}
        page={0}
        pageSize={25}
        onPageChange={() => {}}
        rowKey={(r) => r.id}
        loading
        loadingRows={3}
      />,
    );
    expect(skeletons(container)).toBe(3 * cols.length);
  });
});

describe('renderExpanded', () => {
  const cols = [{ key: 'name', header: 'Name', render: (r: { id: string; name: string }) => r.name }];
  const expandableRows = [
    { id: '1', name: 'nightly' },
    { id: '2', name: 'release' },
  ];

  it('keeps the same focused toggle and unsaved edit through expansion, sorting and collapse', async () => {
    const user = userEvent.setup();
    function Jobs({ reversed = false }) {
      const [open, setOpen] = useState<string | null>(null);
      return <AdminDataTable
        data={reversed ? [...expandableRows].reverse() : expandableRows}
        total={expandableRows.length} page={0} pageSize={10} onPageChange={() => {}}
        sortBy="name" sortOrder={reversed ? 'desc' : 'asc'}
        columns={[{ key: 'name', header: 'Name', render: row => <>
          <input aria-label={row.name} />
          <button type="button" aria-expanded={open === row.id}
            onClick={() => setOpen(open === row.id ? null : row.id)}>Details for {row.name}</button>
        </> }]}
        renderExpanded={row => open === row.id ? `Steps for ${row.name}` : null}
      />;
    }
    const { rerender } = render(<Jobs />);
    const input = screen.getByRole('textbox', { name: 'nightly' });
    const toggle = screen.getByRole('button', { name: 'Details for nightly' });
    await user.type(input, 'draft');
    await user.tab();
    expect(toggle).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    rerender(<Jobs reversed />);
    expect(toggle).toHaveFocus();
    expect(toggle.closest('tr')!.nextElementSibling).toHaveTextContent('Steps for nightly');
    expect(screen.getByRole('textbox', { name: 'release' })).toHaveValue('');
    await user.keyboard('{Enter}');
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Steps for nightly')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'nightly' })).toBe(input);
    expect(input).toHaveValue('draft');
  });

  it('puts the detail in a full-width row under the row it belongs to', () => {
    const { container } = render(
      <AdminDataTable
        columns={cols}
        data={expandableRows}
        total={expandableRows.length}
        page={0}
        pageSize={10}
        onPageChange={() => {}}
        rowKey={(r) => r.id}
        renderExpanded={(r) => (r.id === '1' ? <div data-testid="detail">steps</div> : null)}
      />,
    );
    expect(screen.getByTestId('detail')).toBeTruthy();
    const bodyRows = container.querySelectorAll('tbody tr');
    // two data rows plus one detail row, and the detail follows ITS row
    expect(bodyRows).toHaveLength(3);
    expect(bodyRows[1]!.querySelector('[data-testid="detail"]')).toBeTruthy();
    expect(bodyRows[1]!.querySelector('td')!.getAttribute('colspan')).toBe('1');
  });

  it('spans the checkbox column too when selectable', () => {
    const { container } = render(
      <AdminDataTable
        columns={cols}
        data={[expandableRows[0]!]}
        total={1}
        page={0}
        pageSize={10}
        onPageChange={() => {}}
        rowKey={(r) => r.id}
        selectable
        renderExpanded={() => <span>detail</span>}
      />,
    );
    const detailCell = container.querySelectorAll('tbody tr')[1]!.querySelector('td')!;
    expect(detailCell.getAttribute('colspan')).toBe('2');
  });

  it('adds nothing when no row is expanded', () => {
    const { container } = render(
      <AdminDataTable
        columns={cols}
        data={expandableRows}
        total={expandableRows.length}
        page={0}
        pageSize={10}
        onPageChange={() => {}}
        rowKey={(r) => r.id}
        renderExpanded={() => null}
      />,
    );
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
  });

  it('is optional', () => {
    const { container } = render(
      <AdminDataTable
        columns={cols}
        data={expandableRows}
        total={expandableRows.length}
        page={0}
        pageSize={10}
        onPageChange={() => {}}
        rowKey={(r) => r.id}
      />,
    );
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
  });
});
