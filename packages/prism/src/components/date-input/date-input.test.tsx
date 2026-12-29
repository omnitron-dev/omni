import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { LocalizationProvider } from '@mui/x-date-pickers/LocalizationProvider';
import { AdapterDayjs } from '@mui/x-date-pickers/AdapterDayjs';
import { PrismDatePicker, PrismDateTimePicker, PrismTimePicker, datePickerRuRU, datePickerEnUS } from './index.js';
function wrapper({ children }: { children: React.ReactNode }) {
  return (
    <LocalizationProvider
      dateAdapter={AdapterDayjs}
      adapterLocale="ru"
      localeText={datePickerRuRU.components.MuiLocalizationProvider.defaultProps.localeText}
    >
      {children}
    </LocalizationProvider>
  );
}
function mobilePointer() {
  const matchMedia = window.matchMedia.bind(window);
  return vi
    .spyOn(window, 'matchMedia')
    .mockImplementation((query) => matchMedia(query.includes('pointer') ? '(max-width: 0px)' : query));
}
describe('Prism calendar control', () => {
  it.each([
    ['2026-10-25', PrismDatePicker],
    ['13:45', PrismTimePicker],
    ['2026-10-25T13:45', PrismDateTimePicker],
  ] as const)('waits for the mobile dialog to unhide the opener for %s', async (value, Picker) => {
    const media = mobilePointer();
    try {
      const changed = vi.fn();
      render(<Picker label="Date" value={value} invalidText="Invalid" onChange={changed} />, { wrapper });
      const trigger = screen.getByRole('button', { name: /Выберите/ });
      act(() => trigger.focus());
      const focus = vi.spyOn(trigger, 'focus');
      fireEvent.click(trigger);
      const dialog = screen.getByRole('dialog');
      expect(trigger.closest('[aria-hidden="true"]')).not.toBeNull();
      fireEvent.keyDown(dialog, { key: 'Escape' });
      expect(focus).not.toHaveBeenCalled();
      expect(fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })).toBe(false);
      await waitFor(() => expect(document.activeElement).toBe(trigger));
      expect(trigger.closest('[aria-hidden="true"]')).toBeNull();
      expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
      expect(changed).not.toHaveBeenCalled();
    } finally {
      media.mockRestore();
    }
  });
  it.each([
    ['2026-10-25', PrismDatePicker, '2026-10-26'],
    ['13:45', PrismTimePicker, '14:45'],
    ['2026-10-25T13:45', PrismDateTimePicker, '2026-10-26T13:45'],
  ] as const)('ignores late mobile actions and accepts a new selection after reopening %s', async (value, Picker, next) => {
    const media = mobilePointer();
    try {
      const changed = vi.fn();
      render(
        <LocalizationProvider dateAdapter={AdapterDayjs}>
          <Picker label="Date" value={value} invalidText="Invalid" onChange={changed} />
        </LocalizationProvider>
      );
      const trigger = screen.getByRole('button', { name: /Choose/ });
      act(() => trigger.focus());
      for (const action of ['Cancel', 'Escape']) {
        fireEvent.click(trigger);
        const dialog = screen.getByRole('dialog');
        const buttons = within(dialog);
        const clear = buttons.getByRole('button', { name: 'Clear' });
        if (action === 'Cancel') fireEvent.click(buttons.getByRole('button', { name: action }));
        else fireEvent.keyDown(dialog, { key: 'Escape' });
        expect(dialog.isConnected).toBe(true);
        expect(fireEvent.click(clear)).toBe(false);
        await waitFor(() => expect(dialog.isConnected).toBe(false));
        expect(document.activeElement).toBe(trigger);
        expect(changed).not.toHaveBeenCalled();
      }
      fireEvent.click(trigger);
      const dialog = screen.getByRole('dialog');
      if (Picker === PrismTimePicker) fireEvent.keyDown(within(dialog).getByRole('listbox'), { key: 'ArrowUp' });
      else fireEvent.click(within(dialog).getByRole('gridcell', { name: '26' }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
      await waitFor(() => expect(dialog.isConnected).toBe(false));
      expect(changed).toHaveBeenCalledExactlyOnceWith(next);
      expect(document.activeElement).toBe(trigger);
    } finally {
      media.mockRestore();
    }
  });
  it('ignores a clock drag released outside the closing dialog', async () => {
    const media = mobilePointer();
    try {
      const changed = vi.fn();
      render(<PrismTimePicker label="Time" value="13:45" invalidText="Invalid" onChange={changed} />, { wrapper });
      fireEvent.click(screen.getByRole('button', { name: /Выберите/ }));
      const dialog = screen.getByRole('dialog');
      const mask = dialog.querySelector('.MuiClock-squareMask')!;
      fireEvent.pointerDown(mask, { pointerId: 1, isPrimary: true, clientX: 130, clientY: 15 });
      fireEvent.keyDown(dialog, { key: 'Escape' });
      fireEvent.pointerUp(document, { pointerId: 1, isPrimary: true, clientX: 232, clientY: 130 });
      expect(changed).not.toHaveBeenCalled();
      await waitFor(() => expect(dialog.isConnected).toBe(false));
    } finally {
      media.mockRestore();
    }
  });
  it('uses localized MUI segmented editing and clears explicitly', async () => {
    const changed = vi.fn();
    render(<PrismDatePicker label="Дата" invalidText="Некорректная дата" value="2026-10-25" onChange={changed} />, {
      wrapper,
    });
    expect(screen.getAllByRole('spinbutton').length).toBe(3);
    expect(screen.getByRole('button', { name: /Выберите дату/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Очистить значение' }));
    expect(changed).toHaveBeenLastCalledWith('');
  });
  it('keeps an incomplete draft visible and prevents submitting an old valid value', async () => {
    const changed = vi.fn();
    const { container } = render(
      <form>
        <PrismDatePicker
          name="date"
          label="Дата"
          invalidText="Некорректная дата"
          value="2026-10-25"
          onChange={changed}
        />
      </form>,
      { wrapper }
    );
    const day = screen.getByRole('spinbutton', { name: 'День' });
    fireEvent.click(day);
    fireEvent.keyDown(day, { key: 'Delete' });
    await waitFor(() => expect(changed).toHaveBeenLastCalledWith(''));
    const input = container.querySelector('input[name="date"]') as HTMLInputElement;
    expect(input.checkValidity()).toBe(false);
    expect(screen.getByRole('spinbutton', { name: 'Месяц' }).textContent).toBe('10');
    fireEvent.click(screen.getByRole('button', { name: 'Очистить значение' }));
    await waitFor(() => expect(input.checkValidity()).toBe(true));
  });
  it('switches accessible section labels and formatting without changing the stored date', () => {
    const changed = vi.fn();
    const field = <PrismDatePicker label="Date" invalidText="Invalid date" value="2026-10-25" onChange={changed} />;
    const { rerender } = render(
      <LocalizationProvider
        dateAdapter={AdapterDayjs}
        adapterLocale="ru"
        localeText={datePickerRuRU.components.MuiLocalizationProvider.defaultProps.localeText}
      >
        {field}
      </LocalizationProvider>
    );
    expect(screen.getByRole('spinbutton', { name: 'День' }).textContent).toBe('25');
    rerender(
      <LocalizationProvider
        dateAdapter={AdapterDayjs}
        adapterLocale="en"
        localeText={datePickerEnUS.components.MuiLocalizationProvider.defaultProps.localeText}
      >
        {field}
      </LocalizationProvider>
    );
    expect(screen.getByRole('spinbutton', { name: 'Day' }).textContent).toBe('25');
    expect(screen.getByRole('spinbutton', { name: 'Month' }).textContent).toBe('10');
    expect(changed).not.toHaveBeenCalled();
  });
  it('reports required-empty as invalid to programmatic form consumers', async () => {
    const validity = vi.fn();
    const { rerender, container } = render(
      <PrismDatePicker
        name="date"
        label="Дата"
        invalidText="Некорректная дата"
        value=""
        required
        onChange={() => {}}
        onValidityChange={validity}
      />,
      { wrapper }
    );
    await waitFor(() => expect(validity).toHaveBeenLastCalledWith(false));
    expect((container.querySelector('input[name="date"]') as HTMLInputElement).checkValidity()).toBe(false);
    rerender(
      <PrismDatePicker
        name="date"
        label="Дата"
        invalidText="Некорректная дата"
        value=""
        onChange={() => {}}
        onValidityChange={validity}
      />
    );
    await waitFor(() => expect(validity).toHaveBeenLastCalledWith(true));
    expect((container.querySelector('input[name="date"]') as HTMLInputElement).checkValidity()).toBe(true);
  });
  it.each([
    ['2026-10-25', '2026-10-26', '2026-10-27', PrismDatePicker],
    ['13:44', '13:45', '13:46', PrismTimePicker],
    ['2026-10-25T13:44', '2026-10-25T13:45', '2026-10-25T13:46', PrismDateTimePicker],
  ] as const)('publishes only current validity for %s on mount and changes to min, max or value', (low, mid, high, Picker) => {
    const changed = vi.fn();
    const reports: [boolean, boolean][] = [];
    const check = (expected: boolean) => {
      expect(reports.splice(0)).toEqual([[expected, expected]]);
    };
    const field = (value: string, min: string, max: string) => (
      <Picker
        name="limited"
        label="Date"
        invalidText="Invalid"
        value={value}
        min={min}
        max={max}
        onChange={changed}
        onValidityChange={(valid) => {
          const input = document.querySelector<HTMLInputElement>('input[name="limited"]')!;
          reports.push([valid, input.checkValidity()]);
        }}
      />
    );
    const { rerender } = render(field(mid, low, low), { wrapper });
    check(false);
    rerender(field(mid, low, mid));
    check(true);
    rerender(field(mid, high, high));
    check(false);
    rerender(field(mid, mid, high));
    check(true);
    rerender(field(low, mid, high));
    check(false);
    expect(changed).not.toHaveBeenCalled();
  });
  it('rejects an out-of-range value at the form boundary rather than submitting it silently', async () => {
    const valid = vi.fn();
    const { container } = render(
      <form>
        <PrismDatePicker
          label="Дата"
          name="date"
          invalidText="Некорректная дата"
          value="2026-10-25"
          max="2026-10-24"
          onChange={() => {}}
          onValidityChange={valid}
        />
      </form>,
      { wrapper }
    );
    await waitFor(() => expect(valid).toHaveBeenLastCalledWith(false));
    expect(screen.getByText('Некорректная дата')).toBeTruthy();
    const input = container.querySelector('input[name="date"]') as HTMLInputElement;
    expect(input.validationMessage).toBe('Некорректная дата');
    expect(input.checkValidity()).toBe(false);
  });
});
