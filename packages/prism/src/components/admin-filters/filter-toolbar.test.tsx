/**
 * FilterToolbar — the filter bar above every admin table.
 *
 * The property worth pinning hardest: the search box keeps local state so
 * typing stays responsive, which means it can disagree with the filters that
 * are actually applied. A box showing a term nobody is filtering by is a lie
 * the operator has no way to detect.
 */

import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { LocalizationProvider } from '@mui/x-date-pickers/LocalizationProvider';
import { AdapterDayjs } from '@mui/x-date-pickers/AdapterDayjs';

import { FilterToolbar } from './filter-toolbar.js';
import type { FilterConfig, FilterValues } from './filter-toolbar.js';

const filters: FilterConfig[] = [
  { key: 'search', type: 'search', label: 'Search', placeholder: 'Search orders...' },
  {
    key: 'status',
    type: 'select',
    label: 'Status',
    options: [
      { value: 'open', label: 'Open' },
      { value: 'closed', label: 'Closed' },
    ],
  },
];

function renderToolbar(values: FilterValues, onChange = vi.fn(), extra = {}) {
  const result = render(
    <FilterToolbar filters={filters} values={values} onChange={onChange} searchDebounce={20} {...extra} />
  );
  return { ...result, onChange };
}

describe('FilterToolbar', () => {
  it('restores a multi-select and emits arrays on the next change', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const filters: FilterConfig[] = [{
      key: 'state', label: 'State', type: 'multi-select',
      options: [{ value: 'new', label: 'New' }, { value: 'done', label: 'Done' }],
    }];
    render(<FilterToolbar filters={filters} values={{ state: 'new,new,done' }} onChange={onChange} />);
    const control = screen.getByRole('combobox', { name: 'State' });
    expect(control).toHaveTextContent('NewDone');
    await user.click(control);
    await user.click(await screen.findByRole('option', { name: 'Done' }));
    expect(onChange).toHaveBeenLastCalledWith({ state: ['new'] });
  });

  it('seeds the search box from the applied value', () => {
    renderToolbar({ search: 'widgets' });
    expect(screen.getByDisplayValue('widgets')).toBeInTheDocument();
  });

  it.each(['recipient', undefined])('discards a pending search when the field changes to %s', key => {
    vi.useFakeTimers();
    try {
      const onChange = vi.fn();
      const view = (field?: string) => <FilterToolbar
        filters={field ? [{ type: 'search', label: 'Query', key: field }] : []}
        values={{}} searchDebounce={100} onChange={onChange}
      />;
      const { rerender } = render(view('sender'));
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'old' } });
      rerender(view(key));
      act(() => { vi.advanceTimersByTime(150); });
      expect(onChange).not.toHaveBeenCalled();
      if (key) expect(screen.getByRole('textbox')).toHaveValue('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not send the old search after an external filter change and another render', () => {
    vi.useFakeTimers();
    try {
      const onChange = vi.fn();
      const view = (search: string, status: string) => <FilterToolbar
        filters={filters} values={{ search, status }} onChange={onChange} searchDebounce={100}
      />;
      const { rerender } = render(view('old', 'open'));
      rerender(view('new', 'open'));
      rerender(view('new', 'closed'));
      act(() => { vi.advanceTimersByTime(150); });
      expect(onChange).not.toHaveBeenCalled();
      expect(screen.getByDisplayValue('new')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('merges a pending search with the latest sibling filter and does not publish reset twice', () => {
    vi.useFakeTimers();
    try {
      const onChange = vi.fn();
      const view = (status: string) => <FilterToolbar
        filters={filters} values={{ search: 'old', status }} onChange={onChange} searchDebounce={100}
      />;
      const { rerender } = render(view('open'));
      fireEvent.change(screen.getByPlaceholderText('Search orders...'), { target: { value: 'new' } });
      act(() => { vi.advanceTimersByTime(75); });
      rerender(view('closed'));
      act(() => { vi.advanceTimersByTime(30); });
      expect(onChange).toHaveBeenCalledExactlyOnceWith({ search: 'new', status: 'closed' });
      fireEvent.click(screen.getByRole('button', { name: /reset/i }));
      act(() => { vi.advanceTimersByTime(150); });
      expect(onChange).toHaveBeenCalledTimes(2);
      expect(onChange).toHaveBeenLastCalledWith({ search: '', status: '' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates typed search after the debounce', async () => {
    const user = userEvent.setup();
    const { onChange } = renderToolbar({ search: '' });

    await user.type(screen.getByPlaceholderText('Search orders...'), 'abc');

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ search: 'abc' }));
    });
  });

  it('adopts an external search change', async () => {
    // A parent that resets or restores filters — switching tabs, clearing
    // programmatically, loading a saved view — used to leave the box showing
    // the old term while nothing filtered by it.
    const { rerender } = renderToolbar({ search: 'widgets' });
    expect(screen.getByDisplayValue('widgets')).toBeInTheDocument();

    rerender(
      <FilterToolbar filters={filters} values={{ search: '' }} onChange={vi.fn()} searchDebounce={20} />
    );

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Search orders...')).toHaveValue('');
    });
  });

  it('does not clobber in-progress typing when the parent echoes a value back', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { rerender } = renderToolbar({ search: '' }, onChange);

    const box = screen.getByPlaceholderText('Search orders...');
    await user.type(box, 'ab');

    await waitFor(() => expect(onChange).toHaveBeenCalled());

    // Parent applies what the toolbar just sent — the box must not reset.
    rerender(
      <FilterToolbar filters={filters} values={{ search: 'ab' }} onChange={onChange} searchDebounce={20} />
    );

    await user.type(box, 'c');
    expect(box).toHaveValue('abc');
  });

  it('clears the search box when reset is pressed', async () => {
    const user = userEvent.setup();
    const onReset = vi.fn();
    renderToolbar({ search: 'widgets', status: 'open' }, vi.fn(), { onReset });

    await user.click(screen.getByRole('button', { name: /reset/i }));

    expect(onReset).toHaveBeenCalledTimes(1);
    expect(screen.getByPlaceholderText('Search orders...')).toHaveValue('');
  });

  it('builds cleared values itself when no onReset is given', async () => {
    const user = userEvent.setup();
    const { onChange } = renderToolbar({ search: 'widgets', status: 'open' });

    await user.click(screen.getByRole('button', { name: /reset/i }));

    expect(onChange).toHaveBeenCalledWith({ search: '', status: '' });
  });

  it('reports a select change immediately, without debounce', async () => {
    const user = userEvent.setup();
    const { onChange } = renderToolbar({ search: '', status: '' });

    await user.click(screen.getByRole('combobox', { name: 'Status' }));
    await user.click(await screen.findByRole('option', { name: 'Closed' }));

    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ status: 'closed' }));
  });

  it('names its selects for assistive technology', () => {
    // The visible label is rendered as placeholder text inside the control,
    // which looks right and leaves the field with no accessible name: a
    // screen-reader user hears "combo box" and nothing about what it filters.
    renderToolbar({ search: '', status: '' });

    expect(screen.getByRole('combobox', { name: 'Status' })).toBeInTheDocument();
  });

  it('accepts a localized reset label', () => {
    renderToolbar({ search: 'x' }, vi.fn(), { resetLabel: 'Сбросить' });
    expect(screen.getByRole('button', { name: 'Сбросить' })).toBeInTheDocument();
  });
});

describe('FilterToolbar date ranges', () => {
  const filter: FilterConfig = { key: 'date', type: 'date-range', label: 'Дата' };
  const theme = createTheme();

  it('prefers the individual placeholder over the shared or default text on the server', () => {
    const html = (placeholder?: string) =>
      renderToStaticMarkup(
        <ThemeProvider theme={theme}>
          <FilterToolbar
            filters={[filter, { ...filter, key: 'delivery', label: 'Доставка', placeholder: 'Период доставки' }]}
            values={{}}
            onChange={vi.fn()}
            dateRangeTranslations={{ placeholder }}
          />
        </ThemeProvider>
      );
    const localized = html('Выберите даты');
    expect(localized).toContain('placeholder="Выберите даты"');
    expect(localized).toContain('placeholder="Период доставки"');
    expect(localized).not.toContain('Select dates...');
    expect(html()).toContain('placeholder="Select dates..."');
  });

  it('updates field and dialog translations without changing the applied dates', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const props = { filters: [filter], values: { dateFrom: '2026-01-12' }, onChange };
    const { rerender } = render(<FilterToolbar {...props} />, {
      wrapper: ({ children }) => (
        <ThemeProvider theme={theme}>
          <LocalizationProvider dateAdapter={AdapterDayjs}>{children}</LocalizationProvider>
        </ThemeProvider>
      ),
    });
    const field = screen.getByRole('textbox', { name: 'Дата' });
    expect(field).toHaveValue('From 12 Jan 2026');
    rerender(
      <FilterToolbar
        {...props}
        dateRangeTranslations={{ placeholder: 'Выберите даты', from: 'С', clear: 'Очистить даты' }}
        dateRangePickerTranslations={{ title: 'Период', cancel: 'Отмена', apply: 'Применить' }}
      />
    );
    expect(field).toHaveAttribute('placeholder', 'Выберите даты');
    expect(screen.getByDisplayValue(/^С 12 /)).toBe(field);
    expect(screen.getByRole('button', { name: 'Очистить даты' })).toBeInTheDocument();
    await user.click(field);
    expect(screen.getByRole('dialog', { name: 'Период' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Применить' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Отмена' }));
    expect(onChange).not.toHaveBeenCalled();
  });
});
