import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { Table } from './table.js';
import { AdminDataTable } from '../admin-filters/admin-data-table.js';

it('keeps group controls outside row navigation and retains original data indexes', () => {
  const click = vi.fn();
  const data = [{ id: 'one', project: 'a' }, { id: 'two', project: 'b' }, { id: 'three', project: 'a' }];
  render(<Table columns={[{ id: 'id', label: 'Item' }]} data={data} onRowClick={click} scrollLabel="Groups"
    rowGroup={{
      key: row => row.project, label: row => row.project,
      header: row => <button>{row.project}</button>, collapsed: row => row.project === 'b',
    }} />);
  const region = screen.getByRole('region', { name: 'Groups' });
  fireEvent.click(screen.getByRole('button', { name: 'a' }));
  expect(click).not.toHaveBeenCalled();
  expect(screen.queryByText('two')).not.toBeInTheDocument();
  fireEvent.keyDown(region, { key: 'Home' });
  expect(screen.getByText('one').closest('tr')).toHaveFocus();
  fireEvent.keyDown(region, { key: 'End' });
  expect(screen.getByText('three').closest('tr')).toHaveFocus();
  fireEvent.click(screen.getByText('three'));
  expect(click).toHaveBeenCalledWith(data[2], 2);
});

describe.each(['Table', 'AdminDataTable'])('%s workspace navigation', (kind) => {
  function mount() {
    const onRowClick = vi.fn();
    const data = [{ id: 'one', name: 'Worker' }];
    const cell = () => <button onClick={(event) => event.stopPropagation()}>Inspect</button>;
    render(
      kind === 'Table' ? (
        <Table
          columns={[
            { id: 'name', label: 'Name' },
            { id: 'action', label: 'Action', render: cell },
          ]}
          data={data}
          onRowClick={onRowClick}
          scrollLabel="Workers"
          paginated
          page={0}
          rowsPerPage={10}
          onPageChange={vi.fn()}
        />
      ) : (
        <AdminDataTable
          columns={[
            { key: 'name', header: 'Name', render: (row) => row.name },
            { key: 'action', header: 'Action', render: cell },
          ]}
          data={data}
          onRowClick={onRowClick}
          scrollLabel="Workers"
          total={1}
          page={0}
          pageSize={10}
          onPageChange={vi.fn()}
        />
      )
    );
    return onRowClick;
  }

  it('keeps pagination outside the named keyboard-scrollable table', () => {
    mount();
    const viewport = screen.getByRole('region', { name: 'Workers' });
    expect(viewport).toHaveAttribute('tabindex', '0');
    expect(within(viewport).getByRole('table')).toBeInTheDocument();
    expect(within(viewport).queryByRole('button', { name: /next page/i })).toBeNull();
    expect(screen.getByRole('button', { name: /next page/i })).toBeInTheDocument();
  });

  it('opens a focused row from the keyboard without intercepting its controls', () => {
    const onRowClick = mount();
    const row = screen.getByText('Worker').closest('tr')!;
    fireEvent.keyDown(row, { key: 'Enter' });
    fireEvent.keyDown(row, { key: ' ' });
    expect(onRowClick).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Inspect' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Inspect' }));
    expect(onRowClick).toHaveBeenCalledTimes(2);
  });
});

it('uses a native non-submitting sort button that respects an enclosing disabled fieldset', () => {
  const sort = vi.fn();
  const submit = vi.fn();
  const content = (disabled: boolean) => <form onSubmit={event => { event.preventDefault(); submit(); }}>
    <fieldset disabled={disabled}>
      <Table data={[{ id: 'worker', latency: 12 }]} columns={[{ id: 'latency', label: 'Latency' }]}
        sortable sortBy="latency" sortOrder="asc" onSortChange={sort} />
    </fieldset>
  </form>;
  const { rerender } = render(content(true));
  const control = screen.getByRole('button', { name: 'Latency' });
  expect(control.tagName).toBe('BUTTON');
  expect(control).toHaveAttribute('type', 'button');
  expect(control).toBeDisabled();
  expect(screen.getByRole('columnheader')).toHaveAttribute('aria-sort', 'ascending');
  rerender(content(false));
  expect(control).toBeEnabled();
  control.click();
  expect(sort).toHaveBeenCalledExactlyOnceWith('latency', 'desc');
  expect(submit).not.toHaveBeenCalled();
});

it('identifies the nominated row heading independently of its position', () => {
  render(<Table columns={[{ id: 'state', label: 'State' }, { id: 'name', label: 'Name', rowHeader: true }]}
    data={[{ id: '1', name: 'Storage', state: 'online' }]} />);
  expect(screen.getByRole('rowheader', { name: 'Storage' })).toHaveAttribute('scope', 'row');
  expect(screen.getByRole('cell', { name: 'online' })).toBeVisible();
});
